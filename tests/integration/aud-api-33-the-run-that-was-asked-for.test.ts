// AUD-API-33: the API sent a run id to Temporal's HTTP API as `runId`. Temporal's name is
// `execution.runId`; it ignores any other, so every read of an older run was answered with the newest one.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { AUTH_TOKEN, mockFetch, connect } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'api33-test-bearer-0123456789'
  process.env.LOG_LEVEL = 'silent'
  return { AUTH_TOKEN: 'api33-test-bearer-0123456789', mockFetch: vi.fn(), connect: vi.fn() }
})

vi.mock('@temporalio/client', async (original) => ({ ...await original<object>(), Connection: { connect } }))
vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: vi.fn().mockReturnValue({ verify: vi.fn().mockRejectedValue(new Error('Invalid')) }) }
}))
vi.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: vi.fn().mockImplementation(function () { return {} }) }))
vi.mock('@aws-sdk/lib-dynamodb', () => ({ DynamoDBDocumentClient: { from: () => ({ send: async () => ({}) }) } }))
vi.stubGlobal('fetch', mockFetch)

import supertest from 'supertest'
import { createApp } from '../../src/app.js'
import { resetClient } from '../../src/services/temporal.js'

const request = supertest(createApp())
const get = (path: string) => request.get(path).set({ Authorization: `Bearer ${AUTH_TOKEN}` })

const ID = 'investigate-single-repo-payments'
const NEWER = 'aaaaaaaa-0000-4000-8000-000000000002'
const OLDER = 'aaaaaaaa-0000-4000-8000-000000000001'
const UNKNOWN = 'aaaaaaaa-0000-4000-8000-000000000009'
const RUNS = [[NEWER, 'COMPLETED'], [OLDER, 'FAILED']].map(([runId, status]) => ({
  execution: { workflowId: ID, runId }, type: { name: 'T' }, status: `WORKFLOW_EXECUTION_STATUS_${status}`, startTime: '2026-12-25T10:00:00Z',
}))

// The answers and texts of a real server (Temporal 1.33.0): it reads `execution.runId` and nothing else.
async function temporalHttp(raw: string) {
  const answer = (status: number, body: object) => ({ ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) })
  const url = new URL(raw)
  if (url.pathname.endsWith('/workflows')) return answer(200, { executions: RUNS })
  const asked = url.searchParams.get('execution.runId')
  if (asked && !/^[0-9a-f-]{36}$/.test(asked)) return answer(400, { code: 3, message: 'Invalid RunId.' })
  const run = asked ? RUNS.find(r => r.execution.runId === asked) : RUNS[0]
  if (!run) return answer(404, { code: 5, message: `workflow execution not found for workflow ID "${ID}" and run ID "${asked}"` })
  if (!url.pathname.endsWith('/history')) return answer(200, { workflowExecutionInfo: run })
  return answer(200, { history: { events: [{ eventId: '1', workflowExecutionStartedEventAttributes: { originalExecutionRunId: run.execution.runId } }] } })
}

// The gRPC code a describe fails with: 3 is INVALID_ARGUMENT, 14 is UNAVAILABLE.
let describeFails = 3

const READS: [string, (q: string) => string, (data: any) => string][] = [
  ['details', q => `/v1/workflows/${ID}?${q}`, data => data.runId],
  ['details by query', q => `/v1/workflows/status?id=${ID}&${q}`, data => data.runId],
  ['history', q => `/v1/workflows/${ID}/history?${q}`, data => data.events[0].details.originalExecutionRunId],
]

describe('AUD-API-33: two runs of one workflow id', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetClient()
    describeFails = 3
    mockFetch.mockImplementation(temporalHttp)
    connect.mockResolvedValue({ workflowService: {
      getWorkflowExecutionHistory: async (asked: any) => ({ history: { events: [{ workflowExecutionFailedEventAttributes: { failure: { message: `why ${asked.execution.runId} failed`, applicationFailureInfo: {} } } }] } }),
      describeWorkflowExecution: async () => { throw Object.assign(new Error('Invalid RunId.'), { code: describeFails, details: 'Invalid RunId.', metadata: { get: () => [] } }) },
    } })
  })

  describe.each(READS)('%s', (_name, path, runOf) => {
    it.each([['the older run', `runId=${OLDER}`, OLDER], ['the newer run', `runId=${NEWER}`, NEWER], ['no run id: the newest', '', NEWER], ['an empty run id: the newest', 'runId=', NEWER]])('%s', async (_case, query, runId) => {
      const res = await get(path(query))
      expect(res.status).toBe(200)
      expect(runOf(res.body.data)).toBe(runId)
    })

    it.each([['unknown', UNKNOWN], ['no run id at all by its form', 'nope']])('a run id that is %s: 404, not another run', async (_case, runId) => {
      const res = await get(path(`runId=${runId}`))
      expect(res.status).toBe(404)
      expect(res.body.error).toBe('Workflow not found')
    })
  })

  it('Temporal is down, whatever its text says: 503, not 404', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 503, text: async () => 'Invalid RunId.' })
    for (const [, path] of READS) expect((await get(path(`runId=${OLDER}`))).status).toBe(503)
  })

  it('the list says why the older run failed', async () => {
    const res = await get('/v1/workflows?enrichFailed=true')
    expect(res.body.data.executions.map((e: any) => e.failure?.message)).toEqual([undefined, `why ${OLDER} failed`])
  })

  it.each([['Terminate with a run id Temporal cannot read: 404', 3, 404], ['Terminate while Temporal is down: 503', 14, 503]])('%s', async (_case, code, status) => {
    describeFails = code
    const res = await request.post(`/v1/workflows/${ID}/terminate`).set({ Authorization: `Bearer ${AUTH_TOKEN}` }).send({ runId: 'nope' })
    expect(res.status).toBe(status)
  })
})
