import { randomUUID } from 'node:crypto'
import pino from 'pino'
import pinoHttp from 'pino-http'
import { config } from '../config.js'
import { scrub, scrubError } from './scrub.js'

// Every logged error goes through the scrubber here, once, whoever logs it.
const scrubbed = (value: unknown) => scrubError(value)
export const logSerializers = { err: scrubbed, error: scrubbed, detail: scrubbed }

export const logger = pino({
  level: config.logLevel,
  serializers: logSerializers,
})

// Every request gets a fresh id (never one taken from the request), sent back
// as X-Request-Id and in error answers, so a user can quote it and an operator
// can find the log line.
function genReqId(_req: unknown, res: { setHeader(name: string, value: string): unknown }) {
  const id = randomUUID()
  res.setHeader('X-Request-Id', id)
  return id
}

// Request log: a fixed, small set of fields. No headers (Authorization, Cookie,
// Set-Cookie, x-api-key, ... can all carry credentials) and no query string.
// pino-http adds `responseTime` (ms) and the message; the id is our requestId.
// The path can hold a percent-encoded URL with a token in its userinfo (a
// wiki lookup by URL): it is logged decoded and scrubbed when that changes it.
// A run that is not valid UTF-8 (e.g. '%ff%40'): decode its ASCII bytes only.
const asciiOnly = (run: string) => run.replace(/%([0-7][0-9a-f])/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)))
function logPath(raw: string): string {
  // Scrubbed, then decoded and scrubbed again until it stops changing (at
  // most 3 rounds), so a token encoded up to 3 times is caught, and a
  // password's encoded '/' or '@' is scrubbed before decoding can split it.
  // Each run of %XX is decoded on its own, so a broken sequence elsewhere
  // ('%zz', a lone '%') does not stop the decode.
  let out = scrub(raw)
  for (let i = 0; i < 3; i++) {
    const next = scrub(out.replace(/(?:%[0-9a-f]{2})+/gi, run => { try { return decodeURIComponent(run) } catch { return asciiOnly(run) } }))
    if (next === out) break
    out = next
  }
  return out === raw ? raw : out
}
function serializeReq(req: any) {
  return { id: req.id, method: req.method, url: logPath(String(req.url ?? '').split('?')[0]) }
}
function serializeRes(res: any) {
  return { statusCode: res.statusCode }
}

// For a 5xx answer with no thrown error, pino-http makes one ('failed with
// status code 503') with a stack into its own code. The route already logged
// why (sendError), so the request line keeps only the status (R5-6).
export function requestErrorObject(_req: any, res: any, err: any, val: Record<string, unknown>) {
  if (err?.message === `failed with status code ${res.statusCode}` && !res.err) {
    const rest = { ...val }
    delete rest.err
    return rest
  }
  return val
}

const httpLoggerOptions = {
  genReqId,
  customErrorObject: requestErrorObject,
  serializers: { req: serializeReq, res: serializeRes },
  autoLogging: { ignore: (req: any) => req.url === '/health' },
}
const createHttpLogger = (pinoHttp as any).default ?? pinoHttp
export const httpLogger = createHttpLogger({ ...httpLoggerOptions, logger })
