import { Router, Request, Response } from 'express'
import { logger } from '../middleware/logger.js'
import { logError, requestIdOf, scrub } from '../middleware/error-handler.js'
import { infer } from '../utils/inference.js'
import { readFileSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const router = Router()

// Load providers bundle for context
function loadProvidersBundle(): any {
  const paths = [
    join(__dirname, 'providers.json'),
    join(__dirname, '..', 'src', 'providers.json'),
  ]
  for (const p of paths) {
    if (existsSync(p)) {
      return JSON.parse(readFileSync(p, 'utf-8'))
    }
  }
  return null
}

// Build system prompt with RepoSwarm knowledge
function buildSystemPrompt(): string {
  const bundle = loadProvidersBundle()
  
  const providerList = bundle?.providers
    ? Object.entries(bundle.providers).map(([k, v]: [string, any]) => 
        `  - ${k}: ${v.label || k}`).join('\n')
    : '  - anthropic, bedrock, litellm'

  const gitProviderList = bundle?.gitProviders
    ? Object.entries(bundle.gitProviders).map(([k, v]: [string, any]) =>
        `  - ${k}: ${v.label || k}`).join('\n')
    : '  - github, codecommit, gitlab, azure, bitbucket'

  return `You are the RepoSwarm CLI help assistant. Answer questions about RepoSwarm concisely and helpfully.

RepoSwarm is an AI-powered multi-repo architecture discovery platform. It consists of:
- **CLI** (Go binary): manages repos, investigations, results, config, diagnostics
- **API Server** (Node.js/TypeScript): orchestrates workflows, manages workers
- **Worker** (Python): runs investigations using LLMs
- **Temporal**: workflow engine for reliable investigation execution
- **Web UI**: visual dashboard for results

## Key CLI Commands

### Setup & Diagnostics
- \`reposwarm new [--local|--remote]\` — Bootstrap a new installation
- \`reposwarm config init\` — Configure API connection (URL + token)
- \`reposwarm status\` — Check connection and service health
- \`reposwarm doctor [--fix]\` — Full health diagnosis with auto-remediation
- \`reposwarm preflight [repo]\` — Pre-flight readiness check
- \`reposwarm upgrade [cli|api|ui|all]\` — Upgrade components
- \`reposwarm changelog [version]\` — View release notes
- \`reposwarm show ui\` — Open the web UI
- \`reposwarm tunnel\` — Get SSH tunnel command for remote access
- \`reposwarm uninstall\` — Remove installation

### Configuration
- \`reposwarm config show\` — Display current config
- \`reposwarm config set <key> <value>\` — Set a config value
- \`reposwarm config provider setup\` — Interactive LLM provider config
- \`reposwarm config provider show\` — Show provider config
- \`reposwarm config provider set <name> [--check]\` — Set provider (with optional inference check)
- \`reposwarm config git setup\` — Interactive git provider config
- \`reposwarm config git show\` — Show git provider config
- \`reposwarm config git set <provider>\` — Set git provider
- \`reposwarm config model list\` — List model aliases
- \`reposwarm config model pin\` — Pin model versions
- \`reposwarm config worker-env list\` — List worker env vars
- \`reposwarm config worker-env set <KEY> <VALUE>\` — Set worker env var

### Repository Management
- \`reposwarm repos list\` — List tracked repos
- \`reposwarm repos add <name> --url <url>\` — Add a repo
- \`reposwarm repos show <name>\` — Show repo details
- \`reposwarm repos remove <name>\` — Remove a repo
- \`reposwarm repos discover\` — Auto-discover CodeCommit repos

### Investigations
- \`reposwarm investigate <repo> [--replace] [--model <id>]\` — Start investigation
- \`reposwarm investigate --all [--parallel N]\` — Investigate all repos
- \`reposwarm dashboard [--repo <name>]\` — Live TUI progress monitor
- \`reposwarm wf progress\` — Show workflow progress
- \`reposwarm wf status <id> [-v]\` — Workflow detail
- \`reposwarm wf history <id>\` — Event timeline
- \`reposwarm wf retry <id> [--model <id>]\` — Retry failed workflow
- \`reposwarm errors\` — Show recent errors and stuck workflows

### Results
- \`reposwarm results list\` — List documented repos
- \`reposwarm results sections <repo>\` — List sections
- \`reposwarm results read <repo> [section]\` — Read investigation output
- \`reposwarm results diff <repo>\` — Diff latest vs previous
- \`reposwarm report <repo> [--format md|html]\` — Generate full report

### Services
- \`reposwarm services\` — List service statuses
- \`reposwarm restart <service>\` — Restart a service (worker, api, temporal, ui)
- \`reposwarm logs <service> [-f]\` — Tail service logs
- \`reposwarm workers\` — List connected workers

### Prompts
- \`reposwarm prompts list\` — List investigation prompts
- \`reposwarm prompts show <name>\` — Show prompt content
- \`reposwarm prompts create/update/delete\` — Manage prompts

## LLM Providers
${providerList}

## Git Providers
${gitProviderList}

## Common Issues
- "ANTHROPIC_API_KEY missing" for Bedrock users → Run \`reposwarm config provider setup\` and select bedrock
- Worker not starting → Check \`reposwarm doctor\`, then \`reposwarm restart worker\`
- Preflight failures → Run \`reposwarm doctor --fix\` for auto-remediation
- Stuck investigations → \`reposwarm errors\` then \`reposwarm wf retry <id>\`

## Global Flags
- \`--json\` — JSON output
- \`--for-agent\` — Plain text (no colors)
- \`--api-url <url>\` — Override API URL
- \`--api-token <token>\` — Override bearer token
- \`--verbose\` — Debug info

Be concise. Give command examples. If you don't know something specific, say so.`
}

// POST /ask
router.post('/ask', async (req: Request, res: Response) => {
  const { question } = req.body
  if (!question || typeof question !== 'string') {
    return res.status(400).json({ data: { success: false, error: 'question is required' } })
  }

  const result = await infer({
    system: buildSystemPrompt(),
    prompt: question,
    maxTokens: 1024,
  })

  logger.info(
    { question: question.substring(0, 100), model: result.model, latencyMs: result.latencyMs },
    result.success ? 'Ask completed' : 'Ask failed'
  )

  return res.json({ data: result })
})

// ---------------------------------------------------------------------------
// Architecture Ask — proxy to askbox HTTP server
// ---------------------------------------------------------------------------
const ASKBOX_URL = process.env['ASKBOX_URL'] || 'http://localhost:8082'

// The askbox decides which models it runs (its table and ASKBOX_ALLOWED_MODELS,
// which this API cannot see); the API only refuses what no model ID can be,
// and passes the rest on unchanged. 200: the askbox's own limit.
const MAX_MODEL_CHARS = 200
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const BAD_MODEL_CHAR = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/

/** Why `model` cannot be sent to the askbox, or undefined when it can (or is absent). */
export function askModelError(model: unknown): string | undefined {
  if (model === undefined || model === null) return undefined
  if (typeof model !== 'string') return 'model must be a string (a model ID or alias)'
  if (model.length > MAX_MODEL_CHARS) return `model must be at most ${MAX_MODEL_CHARS} characters`
  if (BAD_MODEL_CHAR.test(model)) return 'model must not hold control characters or line breaks'
  return undefined
}

// POST /ask/arch — submit architecture question
router.post('/ask/arch', async (req: Request, res: Response) => {
  const { question, repos, adapter, model } = req.body
  if (!question || typeof question !== 'string') {
    return res.status(400).json({ data: { success: false, error: 'question is required' } })
  }
  const modelError = askModelError(model)
  if (modelError) return res.status(400).json({ data: { success: false, error: modelError } })

  try {
    const body: Record<string, any> = { question }
    if (repos) body.repos = typeof repos === 'string' ? repos.split(',') : repos
    if (adapter) body.adapter = adapter
    // Empty or blank: no model, as the askbox reads it (its default runs).
    if (typeof model === 'string' && model.trim()) body.model = model

    const response = await fetch(`${ASKBOX_URL}/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      // The askbox answers 400 only for a model it does not run: the caller's
      // to fix, so one warn line (no stack), not a server error.
      if (response.status === 400 && body.model !== undefined) {
        const requestId = requestIdOf(req)
        logger.warn({ requestId, status: 400, askboxStatus: response.status, cause: scrub(detail, req).slice(0, 300) }, 'Arch ask refused: the askbox does not run the model asked for')
        return res.status(400).json({ data: { success: false, error: 'the askbox does not run this model; use a model alias (sonnet, opus, haiku, ...) or an ID it allows', requestId } })
      }
      const requestId = logError(req, new Error(`askbox returned ${response.status}`, { cause: detail }), 'Arch ask rejected')
      return res.json({ data: { success: false, error: `askbox returned ${response.status}`, requestId } })
    }

    const data = await response.json() as any
    logger.info({ askId: data.id, question: question.substring(0, 100) }, 'Arch ask submitted')
    return res.json({ data: { success: true, askId: data.id, status: data.status } })
  } catch (error: any) {
    const requestId = logError(req, error, 'Arch ask proxy failed')
    return res.json({ data: { success: false, error: 'Cannot reach askbox', requestId } })
  }
})

// GET /ask/arch/:id — poll architecture question status
router.get('/ask/arch/:id', async (req: Request, res: Response) => {
  const { id } = req.params

  try {
    const response = await fetch(`${ASKBOX_URL}/ask/${encodeURIComponent(id as string)}`)
    if (!response.ok) {
      if (response.status === 404) {
        return res.status(404).json({ data: { success: false, error: `Job ${id} not found` } })
      }
      return res.json({ data: { success: false, error: `askbox returned ${response.status}` } })
    }

    const job = await response.json() as any
    // A failed job's own error text can hold a traceback, paths or secrets: log it, answer generically.
    const jobRequestId = job.error ? logError(req, new Error('askbox job failed', { cause: job.error }), 'Arch ask job failed') : undefined
    return res.json({
      data: {
        success: true,
        askId: job.id,
        status: job.status,
        // The model asked for (or the askbox default); once answered, the one it really used.
        model: typeof job.model === 'string' ? job.model : undefined,
        detail: job.status === 'running' ? `Tool calls: ${job.tool_calls}` : undefined,
        answer: job.answer || undefined,
        error: job.error ? 'Ask failed' : undefined,
        requestId: jobRequestId,
        chars: job.answer ? job.answer.length : 0,
      }
    })
  } catch (error: any) {
    const requestId = logError(req, error, 'Arch ask poll failed')
    return res.json({ data: { success: false, error: 'Cannot reach askbox', requestId } })
  }
})

// GET /ask/arch — list architecture questions
router.get('/ask/arch', async (_req: Request, res: Response) => {
  try {
    const response = await fetch(`${ASKBOX_URL}/ask`)
    if (!response.ok) {
      return res.json({ data: { success: false, error: `askbox returned ${response.status}` } })
    }
    const raw = await response.json() as any[]
    // Known fields only; a failed job's error text stays out (see GET /ask/arch/:id).
    const jobs = (Array.isArray(raw) ? raw : []).map(j => ({
      id: j.id, question: j.question, status: j.status, adapter: j.adapter, model: typeof j.model === 'string' ? j.model : null, answer: j.answer ?? null,
      error: j.error ? 'Ask failed' : null, created_at: j.created_at, started_at: j.started_at ?? null,
      completed_at: j.completed_at ?? null, tool_calls: j.tool_calls ?? 0,
    }))
    return res.json({ data: { success: true, jobs } })
  } catch (error: any) {
    const requestId = logError(_req, error, 'Arch ask list failed')
    return res.json({ data: { success: false, error: 'Cannot reach askbox', requestId } })
  }
})

export default router
