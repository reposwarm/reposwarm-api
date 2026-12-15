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

/**
 * Remove secrets from text bound for a log: this request's credentials, secret-named
 * values in process.env and in `env` (e.g. the worker .env), URL userinfo, and
 * anything shaped like `Bearer x`, `token=x`, `"api_key": "x"`.
 */
export function scrub(text: string, req?: Request, env?: Record<string, string | undefined>): string {
  let out = text
  for (const secret of secretsFor(req, env)) out = out.split(secret).join(REDACTED)
  return out
    .replace(/\/\/[^\s/@:]*:[^\s/@]*@/g, `//${REDACTED}@`)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`)
    // `\\*` before each quote: the pair may sit inside an escaped JSON string (\", \\\", ...).
    .replace(/\b([\w-]*(?:key|token|secret|password|passwd|pat|credential)[\w-]*\\*"?\s*[:=]\s*\\*"?)[^\s"'\\,;&}]{4,}/gi, `$1${REDACTED}`)
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{12,}|ASIA[A-Z0-9]{12,})/g, REDACTED)
}

/**
 * A log-safe copy of an error (or any value logged as one): every string in it,
 * including message, stack and the cause chain, goes through scrub().
 * The base logger runs this on every `err`, `error` and `detail` field.
 */
export function scrubError(err: unknown, req?: Request, depth = 0): unknown {
  if (typeof err === 'string') return scrub(err, req)
  if (err === null || typeof err !== 'object') return err
  if (depth > 4) return '[truncated]'
  if (Array.isArray(err)) return err.map(v => scrubError(v, req, depth + 1))
  const out: Record<string, unknown> = {}
  if (err instanceof Error) {
    out.type = err.name
    out.message = scrub(err.message ?? '', req)
    if (err.stack) out.stack = scrub(err.stack, req)
  }
  for (const [key, value] of Object.entries(err)) {
    if (key === 'type' && 'type' in out) out.bodyType = scrubError(value, req, depth + 1)
    else out[key] = scrubError(value, req, depth + 1)
  }
  if (err instanceof Error && err.cause !== undefined) out.cause = scrubError(err.cause, req, depth + 1)
  return out
}
