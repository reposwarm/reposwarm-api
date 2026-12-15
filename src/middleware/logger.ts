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
function serializeReq(req: any) {
  return { id: req.id, method: req.method, url: String(req.url ?? '').split('?')[0] }
}
function serializeRes(res: any) {
  return { statusCode: res.statusCode }
}

const httpLoggerOptions = {
  genReqId,
  serializers: { req: serializeReq, res: serializeRes },
  autoLogging: { ignore: (req: any) => req.url === '/health' },
}
const createHttpLogger = (pinoHttp as any).default ?? pinoHttp
export const httpLogger = createHttpLogger({ ...httpLoggerOptions, logger })
