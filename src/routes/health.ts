import { Router } from 'express'
import * as dynamodb from '../services/dynamodb.js'
import * as temporal from '../services/temporal.js'
import { config } from '../config.js'

const router = Router()

router.get('/health', async (_req, res) => {
  const [dynHealth, tempHealth] = await Promise.all([
    dynamodb.healthCheck(),
    temporal.healthCheck()
  ])
  res.json({
    data: {
      status: dynHealth && tempHealth ? 'healthy' : 'degraded',
      version: config.version,
      api: dynHealth && tempHealth ? 'healthy' : 'degraded',
      temporal: {
        connected: tempHealth,
        namespace: config.temporalNamespace,
        taskQueue: config.temporalTaskQueue
      },
      // startLease: whether starts can use the shared lease (one run per
      // repo across API copies); false means each copy guards only itself.
      dynamodb: { connected: dynHealth, startLease: { ...dynamodb.startLease } },
      worker: {
        connected: tempHealth,
        count: tempHealth ? 1 : 0
      }
    }
  })
})

export default router
