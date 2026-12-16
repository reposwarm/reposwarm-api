import { Router } from 'express'
import * as dynamodb from '../services/dynamodb.js'
import * as temporal from '../services/temporal.js'
import { config } from '../config.js'
import { workerEvidence } from '../services/worker-evidence.js'

const router = Router()

router.get('/health', async (_req, res) => {
  const [dynHealth, tempHealth, seen] = await Promise.all([
    dynamodb.healthCheck(),
    temporal.healthCheck(),
    workerEvidence(),
  ])
  // Workers: only those Temporal saw poll lately (R3-8). Unread: unknown, no count.
  // Workers listed but none with a recent poll (an old poll, clock skew) is unknown, as on /workers, not stopped.
  const alive = seen.workers.filter(w => w.status === 'healthy').length
  const worker = !seen.read || (alive === 0 && seen.workers.length > 0)
    ? { connected: false, count: null, status: 'unknown', ...(seen.read ? { listed: seen.workers.length } : {}) }
    : { connected: alive > 0, count: alive, status: alive > 0 ? 'healthy' : 'stopped', ...(seen.complete ? {} : { complete: false }) }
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
      worker
    }
  })
})

export default router
