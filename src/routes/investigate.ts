import { Router } from 'express'
import * as temporal from '../services/temporal.js'
import * as dynamodb from '../services/dynamodb.js'

const router = Router()

// Payloads must match the worker's request models, field for field
// (reposwarm/reposwarm src/models/workflows.py). Pydantic drops unknown keys,
// so a misplaced field is lost silently. tests/contract/ checks the shapes
// against a copy of the worker's field list.
//
// The ranges below are the worker's own (pydantic Field limits and
// WorkflowConfig.validate_*), so a bad value gets a 400 here instead of a
// failed workflow run.

type Check = { value?: unknown; error?: string }

function optionalModel(raw: unknown): Check {
  if (raw === undefined || raw === null || raw === '') return {}
  if (typeof raw !== 'string' || raw.trim() !== raw || /\s/.test(raw) || raw.length > 200) {
    return { error: 'model must be a model ID string without spaces, e.g. claude-sonnet-5-5' }
  }
  return { value: raw }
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

function optionalBoolean(name: string, raw: unknown): Check {
  if (raw === undefined || raw === null) return { value: false }
  if (typeof raw !== 'boolean') return { error: `${name} must be true or false` }
  return { value: raw }
}

router.post('/investigate/single', async (req, res) => {
  console.log(`[INVESTIGATE] POST /investigate/single called at ${Date.now()} from ${req.ip} body=${JSON.stringify(req.body)}`)
  // Accept both snake_case (CLI) and camelCase (UI) parameter formats
  const { repo_name, repoName, repo_url, repoUrl, model, chunk_size, chunkSize, force } = req.body || {}
  const resolvedRepoName = repo_name || repoName
  const resolvedRepoUrl = repo_url || repoUrl

  if (!resolvedRepoName) { res.status(400).json({ error: 'repo_name is required' }); return }

  const checks = { model: optionalModel(model), force: optionalBoolean('force', force) }
  const bad = Object.values(checks).find(c => c.error)
  if (bad) { res.status(400).json({ error: bad.error }); return }

  let url = resolvedRepoUrl
  if (!url) {
    // If repo_name looks like a URL, use it directly
    if (resolvedRepoName.startsWith('http://') || resolvedRepoName.startsWith('https://') || resolvedRepoName.startsWith('git@')) {
      url = resolvedRepoName
    } else {
      const repo = await dynamodb.getRepo(resolvedRepoName)
      if (repo) url = repo.url
    }
  }
  // The worker refuses an empty or non-http(s) URL.
  if (!url) {
    res.status(400).json({ error: `repo_url is required: no repo named '${resolvedRepoName}' is registered` }); return
  }
  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
    res.status(400).json({ error: 'repo_url must start with http:// or https://' }); return
  }

  // InvestigateSingleRepoRequest: repo_name, repo_url, repo_type, force,
  // config_overrides { claude_model, max_tokens, temperature, sleep_hours,
  // chunk_size, force_section }. No model: the worker uses its own configured
  // model (ANTHROPIC_MODEL), so no override is sent.
  const workflowInput: Record<string, unknown> = {
    repo_name: resolvedRepoName,
    repo_url: url,
    force: checks.force.value,
  }
  if (checks.model.value) workflowInput.config_overrides = { claude_model: checks.model.value }

  // chunk_size is how many repos run in parallel; a single-repo run has no
  // use for it and the worker ignores it there. Clients (CLI, UI) still send
  // it, so it is accepted, not forwarded, and named in the response.
  const ignored = (chunk_size ?? chunkSize) !== undefined ? ['chunk_size'] : []

  // Use a deterministic workflow ID to prevent duplicates
  // Temporal will reject if a workflow with this ID is already running
  const ts = Math.floor(Date.now() / 1000) // 1-second granularity prevents rapid double-submits
  const workflowId = `investigate-single-${resolvedRepoName}-${ts}`
  try {
    await temporal.startWorkflow('InvestigateSingleRepoWorkflow', workflowId, [workflowInput])
    res.status(202).json({ data: { workflowId, status: 'started', ...(ignored.length ? { ignored } : {}) } })
  } catch (err: any) {
    if (err?.message?.includes('already exists') || err?.code === 6) {
      res.status(409).json({ error: 'workflow already running for this repo', workflowId })
    } else {
      throw err
    }
  }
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
  } = body

  // The worker's batch run always covers every enabled repo; it cannot take
  // a repo list. Refuse it rather than run all repos when a few were picked.
  if (body.repos !== undefined) {
    res.status(400).json({ error: 'repos is not supported: the daily run covers all enabled repos. Start /investigate/single per repo instead.' })
    return
  }

  const checks = {
    sleep_hours: optionalNumber('sleep_hours', sleep_hours ?? sleepHours ?? 24, 0.1, 168, false),
    chunk_size: optionalNumber('chunk_size', chunk_size ?? chunkSize ?? 10, 1, 20, true),
    max_tokens: optionalNumber('max_tokens', max_tokens ?? maxTokens, 100, 21000, true),
    model: optionalModel(model),
    force: optionalBoolean('force', force),
  }
  const bad = Object.values(checks).find(c => c.error)
  if (bad) { res.status(400).json({ error: bad.error }); return }

  const workflowId = `investigate-daily-${Date.now()}`

  // InvestigateReposRequest: force, claude_model, max_tokens, sleep_hours,
  // chunk_size, iteration_count
  const workflowInput: Record<string, unknown> = {
    force: checks.force.value,
    sleep_hours: checks.sleep_hours.value,
    chunk_size: checks.chunk_size.value,
    iteration_count: 0,
  }
  if (checks.model.value) workflowInput.claude_model = checks.model.value
  if (checks.max_tokens.value !== undefined) workflowInput.max_tokens = checks.max_tokens.value

  await temporal.startWorkflow('InvestigateReposWorkflow', workflowId, [workflowInput])
  res.status(202).json({
    data: {
      workflowId,
      status: 'started',
      sleepHours: checks.sleep_hours.value,
      chunkSize: checks.chunk_size.value,
      force: checks.force.value,
    }
  })
})

export default router
