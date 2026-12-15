import { randomUUID } from 'node:crypto'
import pino from 'pino'
import pinoHttp from 'pino-http'
import { config } from '../config.js'

export const logger = pino({
  level: config.logLevel,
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

const options = { logger, genReqId, autoLogging: { ignore: (req: any) => req.url === '/health' } }
export const httpLogger = (pinoHttp as any).default
  ? (pinoHttp as any).default(options)
  : (pinoHttp as any)(options)
