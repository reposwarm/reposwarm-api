import { randomUUID } from 'node:crypto'
import { STATUS_CODES } from 'node:http'
import { Request, Response, NextFunction } from 'express'
import { logger } from './logger.js'

/**
 * An error whose message was written for callers: no upstream body, path,
 * stack or request value in it. Put anything else in `cause`; it goes to
 * the server log only.
 */
export class PublicError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'PublicError'
  }
}

// body-parser sets err.type. Its own messages can quote the body or a
// header (e.g. the charset), so callers get fixed text instead.
const BODY_ERRORS: Record<string, string> = {
  'entity.parse.failed': 'Request body is not valid JSON',
  'entity.too.large': 'Request body is too large',
  'entity.verify.failed': 'Request body could not be verified',
  'encoding.unsupported': 'Unsupported content encoding',
  'charset.unsupported': 'Unsupported charset',
  'request.aborted': 'Request aborted',
  'request.size.invalid': 'Request size did not match Content-Length',
  'stream.encoding.set': 'Request stream encoding should not be set',
  'stream.not.readable': 'Request stream is not readable',
  'parameters.too.many': 'Too many parameters',
}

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
    .replace(/\b([\w-]*(?:key|token|secret|password|passwd|pat|credential)[\w-]*"?\s*[:=]\s*"?)[^\s"',;&}]{4,}/gi, `$1${REDACTED}`)
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|glpat-[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{12,}|ASIA[A-Z0-9]{12,})/g, REDACTED)
}

/** A log-safe copy of an error: message, stack and cause chain with secrets scrubbed. */
function scrubError(err: unknown, req?: Request, depth = 0): unknown {
  if (err instanceof Error) {
    const e = err as Error & { code?: unknown; type?: unknown; status?: unknown }
    return {
      type: e.name,
      message: scrub(e.message ?? '', req),
      stack: e.stack ? scrub(e.stack, req) : undefined,
      code: e.code,
      bodyType: e.type,
      status: e.status,
      cause: depth < 3 && e.cause !== undefined ? scrubError(e.cause, req, depth + 1) : undefined,
    }
  }
  if (err === undefined || err === null) return err
  return scrub(typeof err === 'string' ? err : safeJson(err), req)
}

function safeJson(value: unknown): string {
  try { return JSON.stringify(value) } catch { return String(value) }
}

export function requestIdOf(req: Request): string {
  const id = (req as any).id
  return id === undefined || id === null ? randomUUID() : String(id)
}

/** Log `err` (scrubbed) with the request id and return it, so routes can reply in their own shape. */
export function logError(req: Request, err: unknown, msg = 'Request failed'): string {
  const requestId = requestIdOf(req)
  logger.error({ err: scrubError(err, req), requestId }, msg)
  return requestId
}

/** Reply `{ error, requestId }` with a message chosen by the caller; detail goes to the log only. */
export function sendError(req: Request, res: Response, status: number, message: string, err?: unknown) {
  const requestId = err === undefined ? requestIdOf(req) : logError(req, err)
  res.status(status).json({ error: message, requestId })
}

/** The message a caller may see for `err` at `status`. */
export function publicMessage(err: any, status: number): string {
  if (err instanceof PublicError) return err.message
  if (typeof err?.type === 'string' && BODY_ERRORS[err.type]) return BODY_ERRORS[err.type]
  if (status >= 500 || status < 400) return 'Internal server error'
  return STATUS_CODES[status] || 'Request failed'
}

export function errorHandler(err: any, req: Request, res: Response, _next: NextFunction) {
  // Same fallback as before (status || statusCode || 500); only an invalid code becomes 500.
  const raw = Number(err?.status || err?.statusCode || 500)
  const status = Number.isInteger(raw) && raw >= 100 && raw <= 599 ? raw : 500
  if (res.headersSent) {
    logError(req, err, 'Error after response started')
    // Not next(err): Express's default handler prints the raw stack to stderr.
    return res.end()
  }
  sendError(req, res, status, publicMessage(err, status), err)
}
