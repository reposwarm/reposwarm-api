import { Router } from 'express'
import * as temporal from '../services/temporal.js'
import { answerScrubber, scrubAnswer } from '../middleware/scrub.js'

const router = Router()

// Base64 (standard or URL-safe), at most 4096 characters.
const PAGE_TOKEN = /^[A-Za-z0-9+/_-]{1,4096}={0,2}$/

router.get('/workflows', async (req, res) => {
  const limit = parseInt(req.query.pageSize as string || req.query.limit as string) || 50
  const enrichFailed = req.query.enrichFailed === 'true'
  // nextPageToken: the token of an earlier answer, for the next page. Temporal
  // sends it as base64; anything else is refused here, before Temporal.
  // The UI sends it back as pageToken, the API's own answer names it nextPageToken: both are taken.
  if (req.query.nextPageToken !== undefined && req.query.pageToken !== undefined) {
    res.status(400).json({ error: 'Send nextPageToken or pageToken, not both' }); return
  }
  const token = req.query.nextPageToken ?? req.query.pageToken
  if (token !== undefined && (typeof token !== 'string' || !PAGE_TOKEN.test(token))) {
    res.status(400).json({ error: 'nextPageToken is not valid: pass back the nextPageToken of an earlier answer, unchanged' }); return
  }
  const result = await temporal.listWorkflows(limit, enrichFailed, token)
  // nextPageToken is Temporal's own cursor (no run data), sent back unchanged.
  res.json({ data: { ...result, executions: scrubAnswer(result.executions, req) } })
})

router.get('/workflows/status', async (req, res) => {
  const id = req.query.id as string | undefined
  if (!id) { res.status(400).json({ error: 'Missing workflow id query parameter' }); return }
  const runId = req.query.runId as string | undefined
  const workflow = await temporal.getWorkflow(id, runId)
  if (!workflow) { res.status(404).json({ error: 'Workflow not found' }); return }
  res.json({ data: scrubAnswer(workflow, req) })
})

router.get('/workflows/:id', async (req, res) => {
  const runId = req.query.runId as string | undefined
  const workflow = await temporal.getWorkflow(req.params.id, runId)
  if (!workflow) { res.status(404).json({ error: 'Workflow not found' }); return }
  res.json({ data: scrubAnswer(workflow, req) })
})

router.get('/workflows/:id/history', async (req, res) => {
  const runId = req.query.runId as string | undefined
  // Temporal payloads hold the run's input (a repo URL with its password): masked here.
  const scrub = answerScrubber(req)
  res.json({ data: await temporal.getWorkflowHistory(req.params.id, runId, events => scrub({ events }).events) })
})

router.post('/workflows/:id/terminate', async (req, res) => {
  // Optional runId (body or query): end only that run, and refuse it once closed.
  const runId = req.body?.runId ?? req.query.runId
  if (runId !== undefined && (typeof runId !== 'string' || !runId.trim() || runId.length > 100)) {
    res.status(400).json({ error: 'runId must be a non-empty string' }); return
  }
  await temporal.terminateWorkflow(req.params.id, req.body?.reason, runId?.trim())
  res.json({ data: { terminated: true } })
})

export default router
