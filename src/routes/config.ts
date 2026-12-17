import { Router } from 'express'
import * as dynamodb from '../services/dynamodb.js'
import { RepoSwarmConfig } from '../types/index.js'
import { scrub } from '../middleware/scrub.js'

const router = Router()

// The settings the config record holds (RepoSwarmConfig). Anything else is
// refused: it was stored as given, and repository_name or analysis_timestamp
// would move the record to another key.
const CONFIG_KEYS: (keyof RepoSwarmConfig)[] = ['defaultModel', 'chunkSize', 'sleepDuration', 'parallelLimit', 'tokenLimit', 'scheduleExpression']
const ALLOWED = `allowed keys: ${CONFIG_KEYS.join(', ')}`

router.get('/config', async (_req, res) => {
  const cfg = await dynamodb.getConfig()
  res.json({ data: cfg })
})

router.put('/config', async (req, res) => {
  const body = req.body
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    res.status(400).json({ error: `config must be a JSON object; ${ALLOWED}` }); return
  }
  const unknown = Object.keys(body).filter(k => !(CONFIG_KEYS as string[]).includes(k))
  if (unknown.length) {
    // Names only, cut short and scrubbed: a key is caller text.
    const names = unknown.slice(0, 5).map(k => JSON.stringify(scrub(k.slice(0, 64)))).join(', ')
    res.status(400).json({ error: `unknown config key${unknown.length > 1 ? 's' : ''} ${names}${unknown.length > 5 ? ', ...' : ''}; ${ALLOWED}` }); return
  }
  // Values keep their type, so GET /config keeps its shape.
  const bad = (Object.keys(body) as (keyof RepoSwarmConfig)[]).find(k => !dynamodb.configValueOk(k, body[k]))
  if (bad) { res.status(400).json({ error: `config key "${bad}" must be a ${dynamodb.configType(bad)}` }); return }
  await dynamodb.putConfig(body)
  const cfg = await dynamodb.getConfig()
  res.json({ data: cfg })
})

export default router
