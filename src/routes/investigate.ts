import { Router } from 'express'
import * as temporal from '../services/temporal.js'
import * as dynamodb from '../services/dynamodb.js'
import { logger } from '../middleware/logger.js'
import { logError } from '../middleware/error-handler.js'
import { chooseModel, shortModel, workerProvider } from '../utils/model-choice.js'

const router = Router()

// Payloads must match the worker's request models, field for field
// (reposwarm/reposwarm src/models/workflows.py). Pydantic drops unknown keys,
// so a misplaced field is lost silently. tests/contract/ checks the shapes
// against a copy of the worker's field list.
//
// The ranges below are the worker's own (pydantic Field limits and
// WorkflowConfig.validate_*), so a bad value gets a 400 here instead of a
// failed workflow run. Nothing is refused that the worker would take.

type Check = { value?: unknown; error?: string }

function optionalModel(raw: unknown): Check {
  if (raw === undefined || raw === null) return {}
  if (typeof raw !== 'string') return { error: 'model must be a string, e.g. claude-sonnet-5-5' }
  return { value: raw.trim() || undefined }
}

function optionalNumber(name: string, raw: unknown, min: number, max: number, integer: boolean): Check {
  if (raw === undefined || raw === null) return {}
  // Numeric strings were accepted before (Number(...)); keep them working.
  if (typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw)) raw = Number(raw)
  if (typeof raw !== 'number' || !Number.isFinite(raw) || (integer && !Number.isInteger(raw)) || raw < min || raw > max) {
    return { error: `${name} must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}` }
  }
  return { value: raw }
}

// The values pydantic's lax bool takes, so "false" means false.
const TRUE = new Set(['true', '1', 'yes', 'y', 'on', 't'])
const FALSE = new Set(['false', '0', 'no', 'n', 'off', 'f'])

function optionalBoolean(name: string, raw: unknown): Check {
  if (raw === undefined || raw === null) return { value: false }
  if (typeof raw === 'boolean') return { value: raw }
  if (raw === 1 || raw === 0) return { value: raw === 1 }
  if (typeof raw === 'string' && TRUE.has(raw.trim().toLowerCase())) return { value: true }
  if (typeof raw === 'string' && FALSE.has(raw.trim().toLowerCase())) return { value: false }
  return { error: `${name} must be true or false` }
}

// Temporal's default workflow ID limit is 1000 characters.
const MAX_REPO_NAME = 500
// A repos list on /investigate/daily starts one run per repo; cap the count.
const MAX_REPOS = 50

function repoNameError(name: unknown): string | undefined {
  if (name === undefined || name === null || name === '') return 'repo_name is required'
  if (typeof name !== 'string') return 'repo_name must be a string'
  if (!name.trim()) return 'repo_name must not be blank'
  if (name.length > MAX_REPO_NAME) return `repo_name must be at most ${MAX_REPO_NAME} characters`
}

/** The model override to send, and a warning when the asked model is not sent as given. */
function modelOverride(asked: unknown, warnings: string[]): string | undefined {
  if (typeof asked !== 'string' || !asked) return undefined
  const provider = workerProvider()
  const choice = chooseModel(asked, provider)
  if (choice.warning) {
    warnings.push(choice.warning)
    logger.warn({ asked: shortModel(asked), sent: choice.model ?? null, provider }, choice.warning)
  }
  return choice.model
}

interface RunOptions { model?: string; maxTokens?: number; force: boolean; registered: () => Promise<Map<string, string>> }

/**
 * One key per repository, whatever it was called: host and path, lower case,
 * NFC, no scheme, user, port, query, trailing '/' or '.git'. Lower-casing the
 * path can join two repos that differ only by case on a case-sensitive host;
 * that costs a wrong 409, never a second run.
 */
export function repoKey(url: string): string {
  let host = '', path = url
  try {
    const u = new URL(url)
    host = u.hostname
    path = u.pathname
  } catch { /* keep the raw text */ }
  path = decodeURIComponentSafe(path).replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '')
  return `${host}${path}`.normalize('NFC').toLowerCase()
}

function decodeURIComponentSafe(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

/** Registered repos by repoKey(url) -> name (the first name in sort order when two share a URL). Loaded once per request. */
function registeredRepos(): () => Promise<Map<string, string>> {
  let loaded: Promise<Map<string, string>> | undefined
  return () => (loaded ??= dynamodb.listRepos().then(repos => {
    const byKey = new Map<string, string>()
    for (const r of [...repos].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (r.url && !byKey.has(repoKey(r.url))) byKey.set(repoKey(r.url), r.name)
    }
    return byKey
  }))
}
interface RunResult { repo: string; status: 'started' | 'already_running' | 'rejected' | 'failed'; workflowId?: string; runId?: string; error?: string }

/** Start one InvestigateSingleRepoWorkflow. Never throws for bad input or a duplicate. */
async function startSingleRun(repoName: string, repoUrl: unknown, opts: RunOptions): Promise<RunResult> {
  const repo = repoName.trim()
  let url = repoUrl
  if (!url) {
    // If repo_name looks like a URL, use it directly
    if (repo.startsWith('http://') || repo.startsWith('https://') || repo.startsWith('git@')) {
      url = repo
    } else {
      const found = await dynamodb.getRepo(repo)
      if (found) url = found.url
    }
  }
  // The worker refuses an empty or non-http(s) URL.
  if (!url) return { repo, status: 'rejected', error: `repo_url is required: no repo named '${repo}' is registered` }
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
    return { repo, status: 'rejected', error: 'repo_url must start with http:// or https://' }
  }

  // InvestigateSingleRepoRequest: repo_name, repo_url, repo_type, force,
  // config_overrides { claude_model, max_tokens, temperature, sleep_hours,
  // chunk_size, force_section }. No override: the worker uses its own
  // configured model (ANTHROPIC_MODEL) and max tokens.
  const workflowInput: Record<string, unknown> = { repo_name: repo, repo_url: url, force: opts.force }
  const overrides: Record<string, unknown> = {}
  if (opts.model) overrides.claude_model = opts.model
  if (opts.maxTokens !== undefined) overrides.max_tokens = opts.maxTokens
  if (Object.keys(overrides).length) workflowInput.config_overrides = overrides

  // One run per repo: the id is the same for every start of this repo, and
  // Temporal never runs two workflows with one id (conflict policy FAIL). Once
  // that run has closed (completed, failed, terminated, timed out) the id may
  // be used again (reuse policy ALLOW_DUPLICATE), so the next start works.
  // The id is keyed on the repository, not on how it was named: the
  // registered name for its URL, else the URL key. So "foo", its URL, the URL
  // with '/' or '.git', or another name with the same repo_url all get one id.
  const key = repoKey(url)
  const registeredName = (await opts.registered()).get(key)
  const workflowId = singleRunId(registeredName ?? key)
  // The daily batch starts its child runs under another id
  // (investigate-single-repo-<repo>, reposwarm src/workflows/investigate_repos_workflow.py).
  // shortcut: this check and the start below are two calls, so a child the
  // batch starts between them still runs alongside; upgrade when the worker
  // starts its children under singleRunId(repo).
  const childId = `investigate-single-repo-${registeredName ?? repo}`
  if (await temporal.isWorkflowRunning(childId)) {
    return { repo, status: 'already_running', workflowId: childId, error: `an investigation of '${repo}' is already running (${childId})` }
  }
  try {
    const runId = await temporal.startWorkflow('InvestigateSingleRepoWorkflow', workflowId, [workflowInput])
    return { repo, status: 'started', workflowId, ...(typeof runId === 'string' ? { runId } : {}) }
  } catch (err: any) {
    if (alreadyStarted(err)) {
      return { repo, status: 'already_running', workflowId, error: `an investigation of '${repo}' is already running (${workflowId})` }
    }
    throw err
  }
}

// The UI and the CLI read the repo back from the id by dropping a trailing
// "-<8 or more digits>" (the old start time). A fixed run of digits keeps
// that working; it is not a time.
const SINGLE_ID_SUFFIX = '0000000000'
export function singleRunId(repo: string): string {
  return `investigate-single-${repo}-${SINGLE_ID_SUFFIX}`
}
// The batch run loops for good (sleep, then continue-as-new under the same
// id), so one id means one batch loop at a time.
export const DAILY_RUN_ID = 'investigate-daily'

// Temporal refuses a start whose workflow ID is already running. The client
// throws WorkflowExecutionAlreadyStartedError (no `code`); a raw gRPC error
// carries code 6 (ALREADY_EXISTS), on itself or as the cause.
function alreadyStarted(err: any): boolean {
  return err?.name === 'WorkflowExecutionAlreadyStartedError' || err?.code === 6 || err?.cause?.code === 6
}

function firstError(checks: Record<string, Check>): string | undefined {
  return Object.values(checks).find(c => c.error)?.error
}

router.post('/investigate/single', async (req, res) => {
  // Accept both snake_case (CLI) and camelCase (UI) parameter formats
  const { repo_name, repoName, repo_url, repoUrl, model, chunk_size, chunkSize, max_tokens, maxTokens, force } = req.body || {}
  const name = repo_name || repoName

  const nameError = repoNameError(name)
  if (nameError) { res.status(400).json({ error: nameError }); return }
  const checks = {
    model: optionalModel(model),
    max_tokens: optionalNumber('max_tokens', max_tokens ?? maxTokens, 100, 21000, true),
    force: optionalBoolean('force', force),
  }
  const error = firstError(checks)
  if (error) { res.status(400).json({ error }); return }

  const warnings: string[] = []
  const result = await startSingleRun(name, repo_url || repoUrl, {
    registered: registeredRepos(),
    model: modelOverride(checks.model.value, warnings),
    maxTokens: checks.max_tokens.value as number | undefined,
    force: checks.force.value as boolean,
  })
  if (result.status === 'rejected') { res.status(400).json({ error: result.error }); return }
  if (result.status === 'already_running') { res.status(409).json({ error: result.error, workflowId: result.workflowId }); return }

  // chunk_size is how many repos run in parallel; a single-repo run has no
  // use for it and the worker ignores it there. Clients (CLI, UI) still send
  // it, so it is accepted, not forwarded, and named in the response.
  const ignored = (chunk_size ?? chunkSize) !== undefined ? ['chunk_size'] : []
  res.status(202).json({ data: {
    workflowId: result.workflowId, status: 'started',
    ...(result.runId ? { runId: result.runId } : {}),
    ...(ignored.length ? { ignored } : {}),
    ...(warnings.length ? { warnings } : {}),
  } })
})

router.post('/investigate/daily', async (req, res) => {
  // Accept both snake_case (CLI) and camelCase (UI) parameter formats
  const body = req.body || {}
  const {
    sleep_hours, sleepHours,
    chunk_size, chunkSize,
    model,
    max_tokens, maxTokens,
    force,
    repos,
  } = body

  const checks = {
    sleep_hours: optionalNumber('sleep_hours', sleep_hours ?? sleepHours ?? 24, 0.1, 168, false),
    chunk_size: optionalNumber('chunk_size', chunk_size ?? chunkSize ?? 10, 1, 20, true),
    max_tokens: optionalNumber('max_tokens', max_tokens ?? maxTokens, 100, 21000, true),
    model: optionalModel(model),
    force: optionalBoolean('force', force),
  }
  const error = firstError(checks)
  if (error) { res.status(400).json({ error }); return }
  const warnings: string[] = []
  const chosenModel = modelOverride(checks.model.value, warnings)

  // A repos list (the UI's custom trigger): the worker's batch run cannot
  // take one and would run every enabled repo, so start one single-repo run
  // per listed repo instead. null and [] mean no list.
  if (repos !== undefined && repos !== null && !(Array.isArray(repos) && repos.length === 0)) {
    if (!Array.isArray(repos)) { res.status(400).json({ error: 'repos must be a list of repo names' }); return }
    const badIndex = repos.findIndex(r => repoNameError(r))
    if (badIndex >= 0) {
      res.status(400).json({ error: `repos[${badIndex}]: ${repoNameError(repos[badIndex])!.replace('repo_name ', '')}` }); return
    }
    const trimmed = repos.map((r: string) => r.trim())
    const names = [...new Set(trimmed)]
    const duplicates = [...new Set(trimmed.filter((r, i) => trimmed.indexOf(r) !== i))]
    if (names.length > MAX_REPOS) {
      res.status(400).json({ error: `repos may list at most ${MAX_REPOS} repos; got ${names.length}` }); return
    }
    const runs: RunResult[] = []
    const registered = registeredRepos()
    for (const name of names) {
      try {
        runs.push(await startSingleRun(name, undefined, {
          registered,
          model: chosenModel,
          maxTokens: checks.max_tokens.value as number | undefined,
          force: checks.force.value as boolean,
        }))
      } catch (err) {
        // Keep going: report the runs that did start, and this one as failed.
        logError(req, err, `fan-out: could not start the run for ${name}`)
        runs.push({ repo: name, status: 'failed', error: 'could not start the run (workflow service error); retry this repo' })
      }
    }
    const started = runs.filter(r => r.status === 'started').length
    // sleep_hours and chunk_size belong to the batch run; one run per repo has no use for them.
    const ignored = [
      ...((sleep_hours ?? sleepHours) !== undefined ? ['sleep_hours'] : []),
      ...((chunk_size ?? chunkSize) !== undefined ? ['chunk_size'] : []),
    ]
    const data = {
      status: started ? 'started' : 'not_started',
      mode: 'per_repo',
      started,
      runs,
      ...(duplicates.length ? { duplicates_removed: duplicates } : {}),
      ...(ignored.length ? { ignored } : {}),
      ...(warnings.length ? { warnings } : {}),
    }
    if (started) { res.status(202).json({ data }); return }
    if (runs.some(r => r.status === 'failed')) {
      res.status(503).json({ error: 'no run started: the workflow service failed', data }); return
    }
    if (runs.some(r => r.status === 'already_running')) {
      res.status(409).json({ error: 'no run started: ' + runs.filter(r => r.status === 'already_running').map(r => r.error).join('; '), data }); return
    }
    res.status(400).json({ error: 'no run started: ' + runs.map(r => `${r.repo}: ${r.error}`).join('; '), data })
    return
  }

  const workflowId = DAILY_RUN_ID

  // InvestigateReposRequest: force, claude_model, max_tokens, sleep_hours,
  // chunk_size, iteration_count
  const workflowInput: Record<string, unknown> = {
    force: checks.force.value,
    sleep_hours: checks.sleep_hours.value,
    chunk_size: checks.chunk_size.value,
    iteration_count: 0,
  }
  if (chosenModel) workflowInput.claude_model = chosenModel
  if (checks.max_tokens.value !== undefined) workflowInput.max_tokens = checks.max_tokens.value

  let runId: unknown
  try {
    runId = await temporal.startWorkflow('InvestigateReposWorkflow', workflowId, [workflowInput])
  } catch (err) {
    if (!alreadyStarted(err)) throw err
    res.status(409).json({ error: `a daily investigation is already running (${workflowId})`, workflowId }); return
  }
  res.status(202).json({
    data: {
      workflowId,
      ...(typeof runId === 'string' ? { runId } : {}),
      status: 'started',
      sleepHours: checks.sleep_hours.value,
      chunkSize: checks.chunk_size.value,
      force: checks.force.value,
      ...(warnings.length ? { warnings } : {}),
    }
  })
})

export default router
