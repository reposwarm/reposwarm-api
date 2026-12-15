/**
 * Decide which model override, if any, a run request may send to the worker.
 *
 * Released CLIs and UIs always send a model, and their defaults are stale or
 * Bedrock-shaped (for example us.anthropic.claude-sonnet-4-6 on a Claude API
 * worker). The worker refuses those and the run fails. A run that would have
 * used the worker's own model must not fail because of such a value, so:
 *
 * - a model from the agreed table (src/providers.json) in the right shape for
 *   the worker's provider is sent as the override;
 * - the same model in the other provider's shape is mapped to the right one
 *   (us.anthropic.claude-sonnet-4-6 -> claude-sonnet-4-6 on the Claude API);
 * - anything else (retired, unknown, wrong shape) is not sent: the worker
 *   uses its own model, and the reply carries a warning saying so.
 *
 * It never picks a different model.
 *
 * Callers' built-in defaults are not a choice. The API cannot tell a default
 * from a real pick, so it decides by value: us.anthropic.claude-sonnet-4-6
 * (every released CLI up to v1.3.186, and the UI) is never sent, and
 * claude-sonnet-5-5 (CLI v1.3.187) is not sent when the worker's provider is
 * unknown or a proxy. On main these were dropped too, so the worker's own
 * model runs, as before.
 */
import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { readWorkerEnv } from './inference.js'

export type WorkerProvider = 'anthropic' | 'bedrock' | 'litellm' | 'unknown'

interface ProviderModels { models: Record<string, string> }

// The bundled table, not ~/.reposwarm/providers.json: an old local copy
// there must not decide what is current.
const bundle: { providers: Record<string, ProviderModels> } = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'providers.json'), 'utf-8'),
)
const PLAIN = bundle.providers.anthropic.models
const BEDROCK = bundle.providers.bedrock.models
const PLAIN_IDS = new Set(Object.values(PLAIN))
const BEDROCK_TO_PLAIN = new Map(Object.keys(BEDROCK).map(alias => [BEDROCK[alias], PLAIN[alias]]))
// Bedrock cross-region prefixes the worker accepts (src/model_ids.py).
const BEDROCK_PREFIX = /^(us|us-gov|eu|apac|jp|au|ca|in|global)\.anthropic\./
const BEDROCK_ARN = /^arn:aws[a-z-]*:bedrock:/
const OLD_CALLER_DEFAULT = 'us.anthropic.claude-sonnet-4-6'
const CLI_DEFAULT = 'claude-sonnet-5-5'
// Echoed values in warnings and logs are cut to this length.
const MAX_ECHO = 100

export function shortModel(model: string): string {
  return model.length > MAX_ECHO ? `${model.slice(0, MAX_ECHO)}...` : model
}

/**
 * The provider the worker uses, read the way the worker reads it
 * (CLAUDE_PROVIDER=bedrock or CLAUDE_CODE_USE_BEDROCK=1, else
 * ANTHROPIC_BASE_URL for a proxy, else the Claude API) from the worker's
 * .env. Without that file (for example a worker in another container) the
 * API cannot know, and says 'unknown'.
 */
export function workerProvider(env: Record<string, string> = readWorkerEnv()): WorkerProvider {
  if (Object.keys(env).length === 0) return 'unknown'
  if (env.CLAUDE_PROVIDER === 'bedrock' || env.CLAUDE_CODE_USE_BEDROCK === '1') return 'bedrock'
  if (env.ANTHROPIC_BASE_URL) return 'litellm'
  return 'anthropic'
}

export interface ModelChoice { model?: string; warning?: string }

export function chooseModel(raw: string, provider: WorkerProvider): ModelChoice {
  const asked = raw.trim()
  if (!asked) return {}
  // An alias from the table (sonnet, opus, ...) means that table entry.
  const shown = shortModel(asked)
  if (asked === OLD_CALLER_DEFAULT || (asked === CLI_DEFAULT && (provider === 'unknown' || provider === 'litellm'))) {
    return { warning: `model '${shown}' is a caller's built-in default, so it is not sent; the run uses the worker's own model (ANTHROPIC_MODEL). To pick a model on purpose, set ANTHROPIC_MODEL on the worker or pass another model ID` }
  }
  const id = PLAIN[asked] ?? asked
  const plain = PLAIN_IDS.has(id) ? id : BEDROCK_TO_PLAIN.get(id)
  const keep = (model: string): ModelChoice => (model === asked ? { model } : {
    model, warning: `model '${shown}' sent as '${model}', the same model in the form this worker takes`,
  })
  const skip = (why: string): ModelChoice => ({
    warning: `model '${shown}' not sent (${why}); the run uses the worker's own model`,
  })

  if (provider === 'bedrock') {
    // Plain IDs are mapped by the worker; Bedrock IDs and ARNs are the
    // user's own choice of region or profile.
    if (PLAIN_IDS.has(id) || BEDROCK_TO_PLAIN.has(id) || BEDROCK_ARN.test(id)) return keep(id)
    if (BEDROCK_PREFIX.test(id) && BEDROCK_TO_PLAIN.has(id.replace(BEDROCK_PREFIX, 'us.anthropic.'))) return keep(id)
    return skip('not a current model in the table')
  }
  if (provider === 'litellm') {
    // The proxy names its own models. Only Claude-shaped names can be judged.
    if (!/claude|anthropic/.test(id)) return keep(id)
    return plain ? keep(plain) : skip('not a current model in the table')
  }
  if (provider === 'anthropic') {
    return plain ? keep(plain) : skip('not a current Claude API model in the table')
  }
  // Unknown provider: a plain table ID works on the Claude API and on Bedrock
  // (the worker maps it to the us. profile, the same ID as the table's).
  return plain ? keep(plain) : skip("the worker's provider is unknown here and this is not a current model in the table")
}
