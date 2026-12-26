// e2e run 3: R3-4 (missing workflow -> 404, not 500), R3-6 (PUT /config
// refuses unknown keys), R3-8 (a remote worker is not reported as a stopped
// local one, and its env is not the API's own). Temporal's HTTP API is a fetch
// stub; the gRPC client throws the real @temporalio/client error classes.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { AUTH_TOKEN } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'fake-api-token-0123456789abcdef'
  process.env.LOG_LEVEL = 'silent'
  process.env.NODE_ENV = 'development'
  process.env.REPOSWARM_INSTALL_DIR = '/nonexistent/reposwarm-install-dir'
  return { AUTH_TOKEN: 'fake-api-token-0123456789abcdef' }
})

const { mockSend, mockFetch, mockTerminate, mockDescribe } = vi.hoisted(() => ({ mockSend: vi.fn(), mockFetch: vi.fn(), mockTerminate: vi.fn(), mockDescribe: vi.fn() }))

vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: vi.fn().mockReturnValue({ verify: vi.fn().mockRejectedValue(new Error('Invalid')) }) }
}))
vi.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: vi.fn().mockImplementation(function () { return {} }) }))
vi.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: vi.fn().mockReturnValue({ send: mockSend }) },
  ScanCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Scan', ...p } }),
  GetCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Get', ...p } }),
  PutCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Put', ...p } }),
  DeleteCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Delete', ...p } }),
  QueryCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Query', ...p } }),
  UpdateCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Update', ...p } })
}))
vi.mock('@temporalio/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Connection: { connect: vi.fn().mockResolvedValue({}) },
  Client: vi.fn().mockImplementation(function () { return { withDeadline: (_d: unknown, fn: () => unknown) => fn(), workflow: { getHandle: () => ({ terminate: mockTerminate, describe: mockDescribe }) } } })
}))
vi.mock('child_process', () => ({
  execSync: vi.fn(() => { throw new Error('execSync is stubbed in tests') }),
  execFileSync: vi.fn(() => { throw new Error('execFileSync is stubbed in tests') }),
  spawn: vi.fn(() => { throw new Error('spawn is stubbed in tests') }),
}))
vi.stubGlobal('fetch', mockFetch)

import supertest from 'supertest'
import { WorkflowNotFoundError } from '@temporalio/client'
import { createApp } from '../../src/app.js'
import { forgetWorkerEvidence } from '../../src/services/worker-evidence.js'
import { logger } from '../../src/middleware/logger.js'

const request = supertest(createApp())
const AUTH = { Authorization: `Bearer ${AUTH_TOKEN}` }

/** Temporal's HTTP API answer for an unknown workflow (frontend 404, gRPC NOT_FOUND body). */
const temporal404 = () => ({ ok: false, status: 404, text: async () => '{"code":5,"message":"workflow not found for ID: nope at /temporal/service/history.go:120"}' })
const temporal500 = () => ({ ok: false, status: 500, text: async () => 'internal at /temporal/service/frontend.go:9' })

function expectNoInternals(res: supertest.Response) {
  expect(res.text).not.toContain(AUTH_TOKEN)
  expect(res.text).not.toMatch(/\bat \S+ \(|\.go:\d+|\.js:\d+|\/app\/|\/temporal\/|node_modules|workflow not found for ID|Temporal HTTP/)
}

const SAVED_ENV = { ...process.env }
let logged: string[] = []
beforeEach(() => {
  vi.clearAllMocks()
  mockFetch.mockReset()
  mockSend.mockReset()
  mockDescribe.mockReset().mockResolvedValue({ runId: 'r1', status: { name: 'RUNNING' }, startTime: new Date('2026-12-15T10:00:00Z') })
  logged = []
  vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('process.kill is stubbed in tests') })
  for (const level of ['error', 'warn', 'info', 'debug'] as const) {
    // The request logger is a child of this one and inherits the spy (pino 10): keep only this logger's own calls.
    vi.spyOn(logger, level).mockImplementation(function (this: unknown, ...args: unknown[]) { if (this === logger) logged.push(JSON.stringify(args)) } as any)
  }
})
afterEach(() => {
  expect(logged.join('\n')).not.toContain(AUTH_TOKEN)
  process.env = { ...SAVED_ENV }
  vi.restoreAllMocks()
})

describe('R3-4: a workflow Temporal does not know answers 404', () => {
  it.each([
    ['/v1/workflows/nope/history'],
    ['/v1/workflows/nope/history?runId=0f0f0f0f-0000-0000-0000-000000000000'],
    ['/workflows/nope/history'],
    ['/v1/workflows/nope'],
    ['/v1/workflows/status?id=nope'],
  ])('GET %s -> 404', async (path) => {
    mockFetch.mockResolvedValue(temporal404())
    const res = await request.get(path).set(AUTH)
    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: 'Workflow not found', requestId: expect.any(String) })
    expectNoInternals(res)
  })

  it('POST /v1/workflows/nope/terminate -> 404 (WorkflowNotFoundError)', async () => {
    mockDescribe.mockRejectedValue(new WorkflowNotFoundError('workflow not found', 'nope', undefined))
    const res = await request.post('/v1/workflows/nope/terminate').set(AUTH).send({})
    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: 'Workflow not found', requestId: expect.any(String) })
    expectNoInternals(res)
  })

  it('R4-8: terminate of a closed workflow with no runId answers 409, as with a runId', async () => {
    mockDescribe.mockResolvedValue({ runId: 'r9', status: { name: 'COMPLETED' }, startTime: new Date('2026-12-15T10:00:00Z') })
    for (const body of [{}, { runId: 'r9' }]) {
      const res = await request.post('/v1/workflows/done-1/terminate').set(AUTH).send(body)
      expect(res.status).toBe(409)
      expect(res.body.error).toBe('Workflow run is not running (completed); nothing to terminate')
    }
    expect(mockTerminate).not.toHaveBeenCalled()
  })

  it.each(['/v1/workflows/x/history', '/v1/workflows/x'])('a Temporal server error on GET %s answers 503, not 404', async (path) => {
    mockFetch.mockResolvedValue(temporal500())
    const res = await request.get(path).set(AUTH)
    expect(res.status).toBe(503)
    // A read route does not talk about starts (R4-8).
    expect(res.body).toEqual({ error: 'The workflow service (Temporal) did not answer. Try again.', requestId: expect.any(String) })
    expectNoInternals(res)
  })

  it('a runId is sent encoded, as one query value', async () => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ history: { events: [] } }) })
    await request.get('/v1/workflows/x/history').query({ runId: 'r&namespace=other' }).set(AUTH)
    expect(String(mockFetch.mock.calls[0][0])).toMatch(/\/workflows\/x\/history\?execution\.runId=r%26namespace%3Dother$/)
  })

  it('an old timestamp id still resolves', async () => {
    const id = 'investigate-single-is-odd-1765792800'
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ workflowExecutionInfo: { execution: { workflowId: id, runId: 'r1' }, type: { name: 'InvestigateSingleRepoWorkflow' }, status: 'WORKFLOW_EXECUTION_STATUS_COMPLETED', startTime: '2026-12-15T10:00:00Z' } }) })
    const res = await request.get(`/v1/workflows/${id}`).set(AUTH)
    expect(res.status).toBe(200)
    expect(res.body.data.workflowId).toBe(id)
  })
})

describe('R3-6: PUT /config takes only known keys', () => {
  const stored = { repository_name: '_config', analysis_timestamp: 0, defaultModel: 'm', chunkSize: 10, sleepDuration: 2000, parallelLimit: 3, tokenLimit: 200000, scheduleExpression: 'rate(6 hours)' }

  it.each([
    [{ x: 1 }, /^unknown config key "x"; allowed keys: defaultModel, chunkSize, sleepDuration, parallelLimit, tokenLimit, scheduleExpression$/],
    [{ defaultModel: 'm', repository_name: 'is-odd' }, /^unknown config key "repository_name"; allowed keys: /],
    [{ analysis_timestamp: 5, y: 2 }, /^unknown config keys "analysis_timestamp", "y"; allowed keys: /],
    [{ __proto__x: 1 }, /^unknown config key "__proto__x"/],
    [[1, 2], /^config must be a JSON object; allowed keys: /],
  ])('PUT %j -> 400', async (body, message) => {
    const res = await request.put('/v1/config').set(AUTH).send(body as object)
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(message)
    expect(mockSend.mock.calls.filter(c => c[0]._type === 'Put')).toHaveLength(0)
  })

  it('a key holding a token is not echoed back in full', async () => {
    const res = await request.put('/v1/config').set(AUTH).send({ [AUTH_TOKEN]: 1 })
    expect(res.status).toBe(400)
    expectNoInternals(res)
  })

  it('known keys still save', async () => {
    mockSend.mockResolvedValue({ Item: stored })
    const res = await request.put('/v1/config').set(AUTH).send({ defaultModel: 'claude-opus-5-5', chunkSize: 5 })
    expect(res.status).toBe(200)
    const put = mockSend.mock.calls.find(c => c[0]._type === 'Put')![0]
    expect(put.Item).toMatchObject({ repository_name: '_config', analysis_timestamp: 0, defaultModel: 'claude-opus-5-5', chunkSize: 5 })
  })

  it('an empty object is a no-op save', async () => {
    mockSend.mockResolvedValue({ Item: stored })
    expect((await request.put('/v1/config').set(AUTH).send({})).status).toBe(200)
  })
})

describe('R3-8: /workers on a remote worker (ECS, Kubernetes)', () => {
  beforeEach(() => forgetWorkerEvidence())
  const pollers = (n: number, at = new Date().toISOString()) => ({ ok: true, json: async () => ({ pollers: Array.from({ length: n }, (_, i) => ({ identity: `w${i}@ip-10-0-1-2`, lastAccessTime: at })) }) })

  it.each([
    ['ECS_CONTAINER_METADATA_URI_V4', 'http://169.254.170.2/v4/abc'],
    ['ECS_CONTAINER_METADATA_URI', 'http://169.254.170.2/v3/abc'],
    ['KUBERNETES_SERVICE_HOST', '10.100.0.1'],
  ])('%s set, no worker .env, a poller on the queue: healthy remote worker, no env errors', async (key, value) => {
    process.env[key] = value
    delete process.env.ANTHROPIC_API_KEY
    delete process.env.ANTHROPIC_MODEL
    mockFetch.mockResolvedValue(pollers(1))
    const res = await request.get('/v1/workers').set(AUTH)
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({
      total: 1, healthy: 1, remote: true, complete: true,
      workers: [{ name: 'worker-1', identity: 'w0@ip-10-0-1-2', status: 'healthy', taskQueue: expect.any(String), envStatus: 'not visible (remote worker)', envErrors: [], remote: true, lastActivity: expect.any(String), queues: expect.any(Array) }],
    })
    expect(String(mockFetch.mock.calls[0][0])).toMatch(/\/task-queues\/.*taskQueueType=1$/)
  })

  it('no poller on the queue: stopped, still no env errors', async () => {
    process.env.ECS_CONTAINER_METADATA_URI_V4 = 'http://169.254.170.2/v4/abc'
    mockFetch.mockResolvedValue(pollers(0))
    const res = await request.get('/v1/workers').set(AUTH)
    expect(res.body.data.workers[0]).toMatchObject({ status: 'stopped', envErrors: [], remote: true })
    expect(res.body.data.healthy).toBe(0)
    expect(res.body.data.total).toBe(0)
  })

  it('GET /workers/worker-1 answers the same remote worker', async () => {
    process.env.ECS_CONTAINER_METADATA_URI_V4 = 'http://169.254.170.2/v4/abc'
    mockFetch.mockResolvedValue(pollers(1))
    const res = await request.get('/v1/workers/worker-1').set(AUTH)
    expect(res.body.data).toMatchObject({ name: 'worker-1', status: 'healthy', remote: true })
  })

  it('GET /workers/worker-1/env does not show the API\'s own env as the worker\'s', async () => {
    process.env.ECS_CONTAINER_METADATA_URI_V4 = 'http://169.254.170.2/v4/abc'
    process.env.ANTHROPIC_MODEL = 'api-own-model'
    process.env.GITHUB_TOKEN = 'ghp_apiownvalue0123456789abcdef0123'
    for (const q of ['', '?reveal=true']) {
      const res = await request.get(`/v1/workers/worker-1/env${q}`).set(AUTH)
      expect(res.status).toBe(200)
      expect(res.body.data.remote).toBe(true)
      expect(res.body.data.revealed).toBe(false)
      expect(res.body.data.envFile).toBeNull()
      expect(res.body.data.entries.length).toBeGreaterThan(0)
      for (const e of res.body.data.entries) {
        expect(e).toEqual({ key: expect.any(String), value: 'not visible (remote worker)', source: 'remote worker', set: false })
      }
      expect(res.text).not.toMatch(/api-own-model|ghp_|fake-api/)
    }
  })

  it('local install (no orchestrator env): unchanged, the API judges from its own host', async () => {
    delete process.env.ECS_CONTAINER_METADATA_URI_V4
    delete process.env.ECS_CONTAINER_METADATA_URI
    delete process.env.KUBERNETES_SERVICE_HOST
    delete process.env.DOCKER_COMPOSE
    process.env.ANTHROPIC_MODEL = 'local-model'
    const res = await request.get('/v1/workers').set(AUTH)
    expect(res.body.data.workers[0].remote).toBeUndefined()
    expect(res.body.data.workers[0].status).toBe('stopped')
    expect(res.body.data.workers[0].host).toBeDefined()
    const env = await request.get('/v1/workers/worker-1/env?reveal=true').set(AUTH)
    expect(env.body.data.remote).toBeUndefined()
    expect(env.body.data.entries.find((e: any) => e.key === 'ANTHROPIC_MODEL')).toMatchObject({ value: 'local-model', source: 'environment', set: true })
  })
})
