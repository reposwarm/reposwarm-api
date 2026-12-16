import { randomUUID } from 'node:crypto'
import { STATUS_CODES } from 'node:http'
import { Request, Response, NextFunction } from 'express'
import { logger } from './logger.js'
import { scrub, scrubError } from './scrub.js'

export { scrub }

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
/**
 * A 503 the API means to give (Temporal or the table busy, slow or down: a
 * PublicError, see expectedOutage) is an expected answer, not a fault: one
 * warn line with the reason, no stack. Anything else is logged by logError,
 * at error level.
 */
function logExpected(req: Request, err: PublicError, status: number): string {
  const requestId = requestIdOf(req)
  const cause: any = err.cause
  logger.warn({
    requestId, status, error: err.message,
    ...(cause ? { cause: scrub(String(cause?.message ?? cause), req).slice(0, 300) } : {}),
  }, 'Answered 503: a service the API needs is busy or not answering')
  return requestId
}

/**
 * Whether a 503's cause is an expected outage: a rate limit (429), 503, 504,
 * a timeout or a refused or dropped connection (no HTTP status). An upstream
 * 500 or other 5xx is a fault in that service and is logged as an error.
 */
export function expectedOutage(cause: any): boolean {
  const http = Number(cause?.httpStatus ?? cause?.$metadata?.httpStatusCode)
  return !(http >= 500 && http !== 503 && http !== 504)
}

export function sendError(req: Request, res: Response, status: number, message: string, err?: unknown) {
  const requestId = err === undefined ? requestIdOf(req)
    : status === 503 && err instanceof PublicError && expectedOutage(err.cause) ? logExpected(req, err, status)
      : logError(req, err)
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
  // A retryable answer may say when (seconds), e.g. Temporal's rate limit.
  if (err instanceof PublicError && Number.isInteger((err as any).retryAfter)) res.set('Retry-After', String((err as any).retryAfter))
  sendError(req, res, status, publicMessage(err, status), err)
}

/**
 * Every JSON error answer (4xx/5xx with a string `error`) also carries `requestId`,
 * the same id as the X-Request-Id header. Status and message are left alone.
 */
export function requestIdInErrors(req: Request, res: Response, next: NextFunction) {
  const json = res.json.bind(res)
  res.json = (body?: any) => {
    if (res.statusCode >= 400 && body && typeof body === 'object' && !Array.isArray(body) &&
        typeof body.error === 'string' && body.requestId === undefined) {
      body = { ...body, requestId: requestIdOf(req) }
    }
    return json(body)
  }
  next()
}

/** Unknown route: JSON 404 instead of Express's HTML page. */
export function notFound(req: Request, res: Response) {
  res.status(404).json({ error: 'Not found', requestId: requestIdOf(req) })
}
