import { randomUUID } from 'node:crypto'
import pino from 'pino'
import pinoHttp from 'pino-http'
import { config } from '../config.js'
import { scrubError } from './scrub.js'

// Every logged error goes through the scrubber here, once, whoever logs it.
const scrubbed = (value: unknown) => scrubError(value)
export const logSerializers = { err: scrubbed, error: scrubbed, detail: scrubbed }

export const logger = pino({
  level: config.logLevel,
  serializers: logSerializers,
  // Credentials in request and response headers never reach the log.
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-api-key"]',
      'res.headers["set-cookie"]',
    ],
    censor: '[redacted]',
  },
})

// Every request gets a fresh id (never one taken from the request), sent back
// as X-Request-Id and in error answers, so a user can quote it and an operator
// can find the log line.
function genReqId(_req: unknown, res: { setHeader(name: string, value: string): unknown }) {
  const id = randomUUID()
  res.setHeader('X-Request-Id', id)
  return id
}

// Request log: method, path and a few plain headers only. The query string and
// every other header (proxy-authorization, x-auth-token, ...) can carry tokens.
const SAFE_HEADERS = ['host', 'user-agent', 'content-type', 'content-length', 'accept', 'origin', 'referer']
function serializeReq(req: any) {
  const headers: Record<string, unknown> = {}
  for (const name of SAFE_HEADERS) if (req.headers?.[name] !== undefined) headers[name] = req.headers[name]
  if (typeof headers.referer === 'string') headers.referer = headers.referer.split('?')[0]
  return { id: req.id, method: req.method, url: String(req.url ?? '').split('?')[0], headers, remoteAddress: req.remoteAddress }
}

const httpLoggerOptions = {
  genReqId,
  serializers: { req: serializeReq },
  autoLogging: { ignore: (req: any) => req.url === '/health' },
}
const createHttpLogger = (pinoHttp as any).default ?? pinoHttp
export const httpLogger = createHttpLogger({ ...httpLoggerOptions, logger })
