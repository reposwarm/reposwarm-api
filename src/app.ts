import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import { httpLogger } from './middleware/logger.js'
import { errorHandler, notFound, requestIdInErrors } from './middleware/error-handler.js'
import { authMiddleware, assertAuthConfig, allowedOrigins } from './middleware/auth.js'
import { refuseUnreadBody } from './middleware/unread-body.js'
import healthRouter from './routes/health.js'
import reposRouter from './routes/repos.js'
import workflowsRouter from './routes/workflows.js'
import investigateRouter from './routes/investigate.js'
import wikiRouter from './routes/wiki.js'
import promptsRouter from './routes/prompts.js'
import configRouter from './routes/config.js'
import tokensRouter from './routes/tokens.js'
import workersRouter from './routes/workers.js'
import servicesRouter from './routes/services.js'
import askRouter from './routes/ask.js'
import infrastructureRouter from './routes/infrastructure.js'

export function createApp() {
  assertAuthConfig()
  const app = express()

  // First, so every answer (including a bad-JSON 400) has a request id.
  app.use(httpLogger)
  app.use(requestIdInErrors)
  app.use(helmet())
  // CORS headers only for the CORS_ORIGINS list; with none set, browsers may
  // call the API from its own origin only (the shipped UI calls it through
  // its own /v1 proxy or the same host).
  const origins = allowedOrigins()
  app.use(cors({ origin: origins.length > 0 ? origins : false }))
  app.use(express.json())

  // Health at root (no auth, no prefix) — for ALB health checks
  app.use(healthRouter)

  // All API routes under /v1 with auth
  const v1 = express.Router()
  v1.use(healthRouter) // health before auth
  v1.use(authMiddleware)
  v1.use(refuseUnreadBody)
  v1.use(reposRouter)
  v1.use(workflowsRouter)
  v1.use(investigateRouter)
  v1.use(wikiRouter)
  v1.use(promptsRouter)
  v1.use(configRouter)
  v1.use(tokensRouter)
  v1.use(workersRouter)
  v1.use(servicesRouter)
  v1.use(askRouter)
  v1.use(infrastructureRouter)
  app.use('/v1', v1)

  // Also mount at root for backward compat
  const root = express.Router()
  root.use(authMiddleware)
  root.use(refuseUnreadBody)
  root.use(reposRouter)
  root.use(workflowsRouter)
  root.use(investigateRouter)
  root.use(wikiRouter)
  root.use(promptsRouter)
  root.use(configRouter)
  root.use(tokensRouter)
  root.use(workersRouter)
  root.use(servicesRouter)
  root.use(askRouter)
  root.use(infrastructureRouter)
  app.use(root)
  app.use(notFound)
  app.use(errorHandler)

  return app
}
