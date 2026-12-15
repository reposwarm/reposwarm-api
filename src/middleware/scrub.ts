import type { Request } from 'express'

const REDACTED = '[redacted]'
const SECRET_ENV = /TOKEN|SECRET|PASSWORD|API_KEY|ACCESS_KEY|_PAT$/i

/** Values that must never reach a log line: this request's credentials and secret env values. */
function secretsFor(req?: Request, env: Record<string, string | undefined> = {}): string[] {
  const out: string[] = []
  const auth = req?.headers?.authorization
  if (typeof auth === 'string') {
    const token = auth.replace(/^\S+\s+/, '')
    if (token) out.push(token)
  }
  const cookie = req?.headers?.cookie
  if (typeof cookie === 'string') {
    for (const part of cookie.split(';')) {
      const value = part.slice(part.indexOf('=') + 1).trim()
      if (value) out.push(value)
    }
  }
  for (const source of [process.env, env]) {
    for (const [key, value] of Object.entries(source)) {
      if (value && SECRET_ENV.test(key)) out.push(value)
    }
  }
  // shortcut: values under 8 chars are not scrubbed (too many false hits); fine for real tokens.
  return out.filter(v => v.length >= 8)
}

// Limits that keep scrubbing cheap whatever a caller sends.
export const MAX_SCRUB_CHARS = 8192
const MAX_WIDTH = 50
const MAX_DEPTH = 4

const SECRET_WORD = /key|token|secret|password|passwd|pat|credential/i
// `name<sep>value`, every repeat bounded so the cost stays linear in the text length.
// `\\{0,8}` before each quote: the pair may sit inside an escaped JSON string (\", \\\", ...).
// The name is matched first and checked for a secret word in the replacer, so the
// regex never backtracks around the keyword.
const PAIR = /([\w-]{1,64})(\\{0,8}"?[ \t]{0,8}[:=][ \t]{0,8}\\{0,8}"?)([^\s"'\\,;&}]{4,512})/g

/**
 * Remove secrets from text bound for a log, best-effort: this request's credentials,
 * secret-named values in process.env and in `env` (e.g. the worker .env), URL userinfo,
 * and anything shaped like `Bearer x`, `token=x`, `"api_key": "x"`. Text past
 * MAX_SCRUB_CHARS is cut off (with a marker) before scrubbing.
 */
export function scrub(text: string, req?: Request, env?: Record<string, string | undefined>): string {
  let out = text.length > MAX_SCRUB_CHARS
    ? `${text.slice(0, MAX_SCRUB_CHARS)}…[truncated ${text.length - MAX_SCRUB_CHARS} chars]`
    : text
  for (const secret of secretsFor(req, env)) out = out.split(secret).join(REDACTED)
  return out
    .replace(/\/\/[^\s/@:]{0,256}:[^\s/@]{0,256}@/g, `//${REDACTED}@`)
    .replace(/\b(Bearer|Basic)[ \t]{1,8}[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`)
    .replace(PAIR, (all, name: string, sep: string) => SECRET_WORD.test(name) ? `${name}${sep}${REDACTED}` : all)
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{12,}|ASIA[A-Z0-9]{12,})/g, REDACTED)
}

/**
 * A log-safe copy of an error (or any value logged as one): every string in it,
 * including message, stack and the cause chain, goes through scrub().
 * The base logger runs this on every `err`, `error` and `detail` field.
 * At most MAX_DEPTH levels and MAX_WIDTH keys or items per level are kept.
 * A body-parser error's `body` (the raw request body) is never logged.
 */
export function scrubError(err: unknown, req?: Request, depth = 0): unknown {
  if (typeof err === 'string') return scrub(err, req)
  if (err === null || typeof err !== 'object') return err
  if (depth > MAX_DEPTH) return '[truncated]'
  if (Array.isArray(err)) {
    const items = err.slice(0, MAX_WIDTH).map(v => scrubError(v, req, depth + 1))
    if (err.length > MAX_WIDTH) items.push(`[truncated ${err.length - MAX_WIDTH} items]`)
    return items
  }
  const out: Record<string, unknown> = {}
  if (err instanceof Error) {
    out.type = err.name
    out.message = scrub(err.message ?? '', req)
    if (err.stack) out.stack = scrub(err.stack, req)
  }
  const isBodyParserError = err instanceof Error && typeof (err as any).type === 'string' && 'body' in err
  const entries = Object.entries(err).filter(([key]) => !(isBodyParserError && key === 'body'))
  for (const [key, value] of entries.slice(0, MAX_WIDTH)) {
    if (key === 'type' && 'type' in out) out.bodyType = scrubError(value, req, depth + 1)
    else out[key] = scrubError(value, req, depth + 1)
  }
  if (entries.length > MAX_WIDTH) out.truncated = `${entries.length - MAX_WIDTH} more keys`
  if (err instanceof Error && err.cause !== undefined) out.cause = scrubError(err.cause, req, depth + 1)
  return out
}
