import { Router, Request, Response } from 'express'
import { config } from '../config.js'
import { logger } from '../middleware/logger.js'
import { sendError } from '../middleware/error-handler.js'
import { scrub } from '../middleware/scrub.js'
import { WorkerInfo, EnvEntry } from '../types/index.js'
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs'
import { join, dirname, basename } from 'path'
import { fileURLToPath } from 'url'
import os from 'os'
import { infer } from '../utils/inference.js'
import * as temporalService from '../services/temporal.js'
import { workerEvidence, freshPoll } from '../services/worker-evidence.js'
import { INSTALL_DIR, WORKER_IDS, UNSAFE_ENV_VALUE, requireHostControl, hostControlEnabled, keepEnv, ownedPid, isRunning, stopOwned, startDetached } from '../utils/host-control.js'

const router = Router()

// ─── Providers Bundle ───────────────────────────────────────────

interface EnvVarDef {
  key: string
  desc: string
  required: boolean
  value?: string
  alts?: string[]
  secret?: boolean
}

interface AuthMethodDef {
  label: string
  envVars: EnvVarDef[]
}

interface ProviderBundle {
  label: string
  envVars: {
    always: EnvVarDef[]
    authMethods?: Record<string, AuthMethodDef>
    defaultAuthMethod?: string
  }
  models: Record<string, string>
  defaultModel: string
  defaultSmallModel: string
  pinVars?: Record<string, string>
}

interface GitProviderBundle {
  label: string
  envVars: EnvVarDef[]
  authNote?: string
  hint?: string
}

interface ProvidersFile {
  providers: Record<string, ProviderBundle>
  commonEnvVars: EnvVarDef[]
  gitProviders: Record<string, GitProviderBundle>
  knownEnvVars: string[]
}

function loadProvidersBundle(): ProvidersFile {
  // Try external file first (~/.reposwarm/providers.json)
  const extPath = join(os.homedir(), '.reposwarm', 'providers.json')
  if (existsSync(extPath)) {
    try {
      return JSON.parse(readFileSync(extPath, 'utf-8'))
    } catch { /* fall through */ }
  }

  // Fall back to bundled
  const __dirname = dirname(fileURLToPath(import.meta.url))
  const bundledPath = join(__dirname, '..', 'providers.json')
  if (existsSync(bundledPath)) {
    return JSON.parse(readFileSync(bundledPath, 'utf-8'))
  }

  // Hardcoded minimal fallback
  return {
    providers: {},
    commonEnvVars: [],
    gitProviders: {},
    knownEnvVars: ['ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_USE_BEDROCK', 'AWS_REGION']
  }
}

let _providersBundle: ProvidersFile | null = null
function getProvidersBundle(): ProvidersFile {
  if (!_providersBundle) {
    _providersBundle = loadProvidersBundle()
  }
  return _providersBundle
}

// Eagerly load bundle at module init (before any mocks in tests)
try {
  _providersBundle = loadProvidersBundle()
} catch { /* fallback is handled in loadProvidersBundle */ }

// Dynamic required env vars based on provider — driven by providers.json
interface RequiredEnvVar {
  key: string
  desc: string
  alts: string[]
}

function getRequiredEnvVars(envVars: Record<string, string>): RequiredEnvVar[] {
  const bundle = getProvidersBundle()
  const isBedrock = envVars['CLAUDE_CODE_USE_BEDROCK'] === '1'
  const isLiteLLM = !!envVars['ANTHROPIC_BASE_URL'] && !isBedrock
  const providerKey = isBedrock ? 'bedrock' : (isLiteLLM ? 'litellm' : 'anthropic')

  const reqs: RequiredEnvVar[] = []

  // Common env vars
  for (const ev of bundle.commonEnvVars) {
    if (ev.required) {
      reqs.push({ key: ev.key, desc: ev.desc, alts: ev.alts || [] })
    }
  }

  // Provider-specific
  const provider = bundle.providers[providerKey]
  if (provider) {
    for (const ev of provider.envVars.always) {
      if (ev.required) {
        reqs.push({ key: ev.key, desc: ev.desc, alts: ev.alts || [] })
      }
    }

    // Auth-method specific (Bedrock)
    if (provider.envVars.authMethods) {
      // Detect auth method from env
      let authKey = provider.envVars.defaultAuthMethod || 'iam-role'
      if (envVars['AWS_ACCESS_KEY_ID'] || process.env['AWS_ACCESS_KEY_ID']) {
        authKey = 'long-term-keys'
      } else if (envVars['AWS_BEARER_TOKEN_BEDROCK'] || process.env['AWS_BEARER_TOKEN_BEDROCK']) {
        authKey = 'api-key'
      } else if (envVars['AWS_PROFILE'] || process.env['AWS_PROFILE']) {
        authKey = 'profile'
      }
      const authMethod = provider.envVars.authMethods[authKey]
      if (authMethod) {
        for (const ev of authMethod.envVars) {
          if (ev.required) {
            reqs.push({ key: ev.key, desc: ev.desc, alts: ev.alts || [] })
          }
        }
      }
    }
  }

  return reqs
}

function getKnownEnvVars(): string[] {
  const bundle = getProvidersBundle()
  return bundle.knownEnvVars
}

// ─── Helpers ────────────────────────────────────────────────────

function workerEnvPath(): string {
  return join(INSTALL_DIR, 'worker', '.env')
}

function readEnvFile(path: string): Record<string, string> {
  const vars: Record<string, string> = {}
  if (!existsSync(path)) return vars
  const content = readFileSync(path, 'utf-8')
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx > 0) {
      vars[trimmed.slice(0, eqIdx)] = trimmed.slice(eqIdx + 1).trim()
    }
  }
  return vars
}

function writeEnvFile(path: string, vars: Record<string, string>): void {
  const dir = dirname(path)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })

  // Preserve comments and order from existing file
  const lines: string[] = []
  const written = new Set<string>()

  if (existsSync(path)) {
    for (const line of readFileSync(path, 'utf-8').split('\n')) {
      const trimmed = line.trim()
      if (trimmed.startsWith('#') || !trimmed) {
        lines.push(line)
        continue
      }
      const eqIdx = trimmed.indexOf('=')
      if (eqIdx > 0) {
        const key = trimmed.slice(0, eqIdx)
        if (key in vars) {
          lines.push(`${key}=${vars[key]}`)
          written.add(key)
        }
        // else: key was unset, skip it
      }
    }
  }

  // Append new keys
  for (const [key, val] of Object.entries(vars)) {
    if (!written.has(key)) {
      lines.push(`${key}=${val}`)
    }
  }

  // Clean trailing empty lines
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
  writeFileSync(path, lines.join('\n') + '\n', { mode: 0o600 })
}

function readLogTail(service: string, lines: number): string[] {
  const candidates = [
    join(INSTALL_DIR, 'logs', `${service}.log`),
    join(INSTALL_DIR, service, `${service}.log`),
  ]
  for (const logFile of candidates) {
    if (!existsSync(logFile)) continue
    const content = readFileSync(logFile, 'utf-8')
    const allLines = content.split('\n').filter(l => l.trim())
    return allLines.slice(-lines)
  }
  return []
}

// The API runs as an ECS task or a Kubernetes pod (the platform sets these)
// and has no worker .env: the worker runs in its own task or pod, so this
// host's files, processes and env say nothing about it. Docker Compose and
// local installs never set these, so they keep the checks below.
function remoteWorker(): boolean {
  const orchestrated = !!(process.env.ECS_CONTAINER_METADATA_URI_V4 || process.env.ECS_CONTAINER_METADATA_URI || process.env.KUBERNETES_SERVICE_HOST)
  return orchestrated && !existsSync(workerEnvPath())
}

const REMOTE_ENV = 'not visible (remote worker)'

// Remote workers as far as the API can see them: one row per worker process
// Temporal lists as a poller (worker-1, worker-2, ... by identity). Healthy
// only with a recent poll. When no poller is listed, one 'stopped' worker-1;
// when Temporal cannot be read, one 'unknown' worker-1 and no counts.
interface RemoteWorkers { workers: WorkerInfo[]; total: number | null; healthy: number | null; complete: boolean }

async function remoteWorkers(): Promise<RemoteWorkers> {
  const seen = await workerEvidence()
  const row = (i: number, status: WorkerInfo['status'], identity = `investigate-worker-${i}`): WorkerInfo => ({
    name: `worker-${i}`, identity, status, taskQueue: config.temporalTaskQueue, envStatus: REMOTE_ENV, envErrors: [], remote: true,
  })
  if (!seen.read) return { workers: [row(1, 'unknown')], total: null, healthy: null, complete: false }
  if (seen.workers.length === 0) return { workers: [row(1, 'stopped')], total: 0, healthy: 0, complete: seen.complete }
  const workers = seen.workers.map((w, i) => ({
    ...row(i + 1, w.status, scrub(w.identity)),
    ...(w.lastPoll ? { lastActivity: w.lastPoll } : {}),
    queues: w.queues,
  }))
  // Listed but none polled lately: healthy is unknown (null), as /health says.
  const healthy = workers.filter(w => w.status === 'healthy').length
  return { workers, total: workers.length, healthy: healthy > 0 ? healthy : null, complete: seen.complete }
}

async function gatherWorkers(): Promise<WorkerInfo[]> {
  if (remoteWorker()) return (await remoteWorkers()).workers
  const envPath = workerEnvPath()
  const envVars = readEnvFile(envPath)
  const hostname = os.hostname()

  // Check env validation using dynamic requirements
  const envErrors: string[] = []
  const requiredEnvVars = getRequiredEnvVars(envVars)
  for (const req of requiredEnvVars) {
    const found = envVars[req.key] || process.env[req.key] ||
      req.alts.some(alt => envVars[alt] || process.env[alt])
    if (!found) envErrors.push(req.key)
  }

  const pid = ownedPid('worker')
  let status: WorkerInfo['status'] = 'stopped'
  if (pid > 0 && isRunning(pid)) {
    status = envErrors.length > 0 ? 'failed' : 'healthy'
  }

  // Docker-aware health check: when pid=0 in Docker, use Temporal pollers instead.
  // Healthy only with a recent poll (freshPoll): Temporal keeps a stopped
  // worker listed ~5 min. Listed without a recent poll, or Temporal not read: unknown.
  if (pid === 0) {
    const isDocker = existsSync('/.dockerenv') || process.env.DOCKER_COMPOSE === '1'
    if (isDocker) {
      try {
        const pollers = await temporalService.queuePollers(config.temporalTaskQueue, 'workflow')
        if (pollers.some(p => freshPoll(p.lastAccessTime))) {
          status = envErrors.length > 0 ? 'failed' : 'healthy'
        } else if (pollers.length > 0) {
          status = 'unknown'
        }
      } catch (e) {
        // The message only (TemporalUnavailable and shape errors hold no secret); the logger scrubs err fields too.
        logger.warn({ err: e instanceof Error ? e.message : String(e), taskQueue: config.temporalTaskQueue }, 'Failed to get task queue pollers')
        status = 'unknown'
      }
    }
  }

  // Check logs for validation errors
  if (status === 'healthy') {
    const recentLogs = readLogTail('worker', 20)
    const hasValidationError = recentLogs.some(l =>
      l.toLowerCase().includes('validation failed') || l.toLowerCase().includes('critical'))
    if (hasValidationError) status = 'degraded'
  }

  // Detect model
  const model = envVars['ANTHROPIC_MODEL'] || envVars['CLAUDE_MODEL'] || envVars['MODEL_ID'] || ''

  const worker: WorkerInfo = {
    name: 'worker-1',
    identity: 'investigate-worker-1',
    status,
    taskQueue: config.temporalTaskQueue,
    envStatus: envErrors.length > 0 ? `${envErrors.length} errors` : 'OK',
    envErrors,
    pid: pid || undefined,
    host: hostname,
    model,
  }

  return [worker]
}

// ─── Routes ─────────────────────────────────────────────────────

// GET /providers — serve the providers bundle (single source of truth)
router.get('/providers', async (_req: Request, res: Response) => {
  const bundle = getProvidersBundle()
  res.json({ data: bundle })
})

// GET /providers/validation — return exactly what env vars to validate for current config
// The worker fetches this at startup to know what to check
router.get('/providers/validation', async (req: Request, res: Response) => {
  const bundle = getProvidersBundle()

  // Read current config from query params or worker env
  const provider = (req.query.provider as string) || process.env.PROVIDER || 'bedrock'
  const authMethod = (req.query.authMethod as string) || process.env.BEDROCK_AUTH || ''
  const gitProvider = (req.query.gitProvider as string) || process.env.GIT_PROVIDER || ''

  const required: Array<{ key: string; desc: string; required: boolean; alts?: string[] }> = []

  // Provider env vars
  const providerBundle = bundle.providers?.[provider]
  if (providerBundle?.envVars) {
    if (providerBundle.envVars.always) {
      required.push(...providerBundle.envVars.always)
    }
    if (providerBundle.envVars.authMethods) {
      const auth = authMethod || providerBundle.envVars.defaultAuthMethod || ''
      const am = providerBundle.envVars.authMethods[auth]
      if (am?.envVars) {
        required.push(...am.envVars)
      }
    }
  }

  // Git provider env vars
  const gitBundle = bundle.gitProviders?.[gitProvider]
  if (gitBundle?.envVars) {
    required.push(...gitBundle.envVars)
  }

  // Common env vars
  if (bundle.commonEnvVars) {
    required.push(...bundle.commonEnvVars)
  }

  res.json({
    data: {
      provider,
      authMethod,
      gitProvider,
      envVars: required,
      gitHint: gitBundle?.hint || null,
      gitAuthNote: gitBundle?.authNote || null,
    }
  })
})

// GET /workers
router.get('/workers', async (_req: Request, res: Response) => {
  if (remoteWorker()) {
    const r = await remoteWorkers()
    res.json({ data: { workers: r.workers, total: r.total, healthy: r.healthy, remote: true, complete: r.complete } })
    return
  }
  const workers = await gatherWorkers()
  const healthy = workers.filter(w => w.status === 'healthy').length
  res.json({ data: { workers, total: workers.length, healthy } })
})

// GET /workers/:id
router.get('/workers/:id', async (req: Request, res: Response) => {
  const workers = await gatherWorkers()
  const id = req.params.id as string
  const worker = workers.find(w => w.name === id || w.identity === id)
  if (!worker) return res.status(404).json({ error: `Worker '${id}' not found` })
  res.json({ data: worker })
})

// A RepoSwarm worker setting that is not a credential: a known key (see
// workerEnvKeyAllowed) without a secret-looking name, whose value holds no
// URL userinfo (`//...@`, any chars) and nothing the log scrubber would hide
// (`?api_key=`, `ghp_...`, `sk-...`). Any other key in the file counts as a secret.
const SECRET_ENV_KEY = /TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|CREDENTIAL|_PAT$/i
function plainSetting(key: string, value: string): boolean {
  return workerEnvKeyAllowed(key) && !SECRET_ENV_KEY.test(key) && !/\/\/\S*@/.test(value) && scrub(value) === value
}

// GET /workers/:id/env
// Values are masked. ?reveal=true shows every value in full only to an
// authenticated caller on a host where ENABLE_HOST_CONTROL is on (the same flag
// as the host-control routes). Without that, ?reveal=true shows settings in
// full (model IDs, CLAUDE_CODE_USE_BEDROCK, AWS_REGION: the CLI's doctor reads
// them) but keeps credentials masked. `revealed` says whether secrets were shown.
router.get('/workers/:id/env', async (req: Request, res: Response) => {
  if (remoteWorker()) {
    // This API's own env is not the worker's: show the known keys as not
    // visible instead of reading process.env.
    const entries: EnvEntry[] = [...new Set(getKnownEnvVars())].map(key => ({ key, value: REMOTE_ENV, source: 'remote worker', set: false }))
    res.json({ data: { envFile: null, entries, revealed: false, remote: true } })
    return
  }
  const askedReveal = req.query.reveal === 'true'
  const revealSecrets = askedReveal && !!req.user && hostControlEnabled()
  const envPath = workerEnvPath()
  const fileVars = readEnvFile(envPath)

  const seen = new Set<string>()
  const entries: EnvEntry[] = []

  const addEntry = (key: string) => {
    if (seen.has(key)) return
    seen.add(key)

    let value = '', source = '—', set = false
    if (fileVars[key]) {
      value = fileVars[key]; source = '.env'; set = true
    } else if (process.env[key]) {
      value = process.env[key]!; source = 'environment'; set = true
    }

    const reveal = revealSecrets || (askedReveal && plainSetting(key, value))
    if (!reveal && set && value.length > 8) {
      value = value.slice(0, 4) + '...' + value.slice(-4)
    } else if (!reveal && set) {
      value = '***'
    }
    if (!set) value = '(not set)'

    entries.push({ key, value, source, set })
  }

  for (const k of getKnownEnvVars()) addEntry(k)
  for (const k of Object.keys(fileVars)) addEntry(k)

  res.json({ data: { envFile: basename(envPath), entries, revealed: revealSecrets } })
})

// One line in a .env file per key: a key with '=' or a value with a newline
// would write extra variables.
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

// Worker settings the worker itself reads, beyond the providers bundle:
// reposwarm/reposwarm src/**/*.py os.environ/os.getenv reads and its
// .env.example / env.example / env.local.example (main aee9e2d). Left out on
// purpose: keys the platform or the worker sets itself (GIT_CONFIG_COUNT,
// AWS_CONTAINER_CREDENTIALS_RELATIVE_URI, AWS_EXECUTION_ENV, ECS_CONTAINER_METADATA_URI).
const WORKER_SETTINGS = [
  'ARCH_HUB_BASE_URL', 'ARCH_HUB_FILES_DIR', 'ARCH_HUB_LOCAL_PATH', 'ARCH_HUB_MODE', 'ARCH_HUB_REPO_NAME',
  'AZURE_DEVOPS_ENABLED', 'AZURE_DEVOPS_PROJECT', 'BITBUCKET_ENABLED', 'BITBUCKET_HOST', 'BITBUCKET_WORKSPACE',
  'CODECOMMIT_ENABLED', 'CODECOMMIT_PASSWORD', 'CODECOMMIT_USERNAME', 'GITLAB_ENABLED', 'GITLAB_HOST',
  'DEFAULT_ORG_NAME', 'DEFAULT_REPO_URL', 'DYNAMODB_ENDPOINT', 'DYNAMODB_ENDPOINT_URL', 'DYNAMODB_TABLE',
  'GIT_USER_EMAIL', 'GIT_USER_NAME', 'LOCAL_TESTING', 'LOG_LEVEL', 'MAX_TOKENS',
  'PROMPT_CONTEXT_STORAGE', 'PROMPT_CONTEXT_STORAGE_DIR', 'PYTHONUNBUFFERED', 'SKIP_DYNAMODB_CHECK',
  'TEMPORAL_API_KEY', 'TEMPORAL_IDENTITY', 'TEMPORAL_NAMESPACE', 'TEMPORAL_SERVER_URL', 'TEMPORAL_TASK_QUEUE',
  'TEMPORAL_WORKER', 'WORKFLOW_CHUNK_SIZE', 'WORKFLOW_SLEEP_HOURS',
]

// Every key RepoSwarm defines for the worker: the providers bundle (known,
// common, provider, auth-method, pin and git-provider vars, with alts) plus
// WORKER_SETTINGS. Only these may be written to the worker .env or passed from
// it to a worker we start; anything else (GIT_*, HOME, EDITOR, ...) could make
// the worker's tools run a command.
export function workerEnvKeyAllowed(key: string): boolean {
  const b = getProvidersBundle()
  const keys = new Set<string>([...WORKER_SETTINGS, ...(b.knownEnvVars || [])])
  const add = (evs?: EnvVarDef[]) => { for (const ev of evs || []) { keys.add(ev.key); for (const a of ev.alts || []) keys.add(a) } }
  add(b.commonEnvVars)
  for (const p of Object.values(b.providers || {})) {
    add(p.envVars?.always)
    for (const am of Object.values(p.envVars?.authMethods || {})) add(am.envVars)
    for (const v of Object.values(p.pinVars || {})) keys.add(v)
  }
  for (const g of Object.values(b.gitProviders || {})) add(g.envVars)
  return keys.has(key)
}

export function workerEnv(vars: Record<string, string>): Record<string, string> {
  return keepEnv('worker', vars, (k, v) => workerEnvKeyAllowed(k) && !UNSAFE_ENV_VALUE.test(v))
}

function unknownWorker(id: string, res: Response): boolean {
  if (WORKER_IDS.includes(id)) return false
  res.status(404).json({ error: `Worker '${id}' not found` })
  return true
}

// PUT /workers/:id/env/:key
router.put('/workers/:id/env/:key', async (req: Request, res: Response) => {
  const key = req.params.key as string
  if (unknownWorker(req.params.id as string, res)) return
  const { value } = req.body
  if (!value) return res.status(400).json({ error: 'value is required' })
  if (!ENV_KEY.test(key) || !workerEnvKeyAllowed(key)) {
    return res.status(400).json({ error: `${key} is not a RepoSwarm worker setting. Only keys from GET /providers and the worker's documented settings can be set.` })
  }
  if (typeof value !== 'string' || UNSAFE_ENV_VALUE.test(value)) {
    return res.status(400).json({ error: 'value must be a single-line string with no control characters or line breaks' })
  }

  const envPath = workerEnvPath()
  const vars = readEnvFile(envPath)
  vars[key] = value
  writeEnvFile(envPath, vars)

  const masked = value.length > 8 ? value.slice(0, 4) + '...' + value.slice(-4) : '***'
  logger.info({ key, envPath }, 'Worker env var set')
  res.json({ data: { key, value: masked, envFile: basename(envPath) } })
})

// DELETE /workers/:id/env/:key
router.delete('/workers/:id/env/:key', async (req: Request, res: Response) => {
  const key = req.params.key as string
  if (unknownWorker(req.params.id as string, res)) return
  if (!ENV_KEY.test(key)) return res.status(400).json({ error: 'key must match [A-Za-z_][A-Za-z0-9_]*' })
  const envPath = workerEnvPath()
  const vars = readEnvFile(envPath)
  delete vars[key]
  writeEnvFile(envPath, vars)

  logger.info({ key, envPath }, 'Worker env var removed')
  res.json({ data: { key, removed: true, envFile: basename(envPath) } })
})

// POST /workers/:id/restart
router.post('/workers/:id/restart', requireHostControl, async (req: Request, res: Response) => {
  if (unknownWorker(req.params.id as string, res)) return
  await stopOwned('worker')

  // Start worker
  const workerDir = join(INSTALL_DIR, 'worker')
  const envVars = readEnvFile(join(workerDir, '.env'))

  try {
    const newPid = startDetached('worker', 'python3', ['-m', 'src.worker'], workerEnv(envVars))
    if (newPid < 0) return res.status(409).json({ error: 'worker is still running' })
    logger.info({ pid: newPid }, 'Worker restarted')
    res.json({ data: { service: 'worker', status: 'restarted', pid: newPid } })
  } catch (err: any) {
    sendError(req, res, 500, 'Failed to start worker', err)
  }
})

// POST /workers/:id/inference-check
router.post('/workers/:id/inference-check', async (req: Request, res: Response) => {
  // Use shared inference client — all provider/auth logic in one place
  const result = await infer({
    prompt: 'Say OK',
    maxTokens: 10,
  })

  logger.info({ provider: result.provider, model: result.model, authMethod: result.authMethod, latencyMs: result.latencyMs }, 
    result.success ? 'Inference check passed' : 'Inference check failed')

  return res.json({ data: result })
})

export default router
