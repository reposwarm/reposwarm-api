// A start that Temporal refuses because the workflow is already running answers
// 409 on every start route (e2e run 2, N4: it answered 500). Other Temporal
// errors keep their old answers. The errors are the real @temporalio/client
// classes, thrown from the client's workflow.start as the SDK does.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { AUTH_TOKEN } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'fake-api-token-0123456789abcdef'
  process.env.LOG_LEVEL = 'silent'
  process.env.NODE_ENV = 'development'
  process.env.REPOSWARM_INSTALL_DIR = '/nonexistent/reposwarm-install-dir'
  return { AUTH_TOKEN: 'fake-api-token-0123456789abcdef' }
})

const { mockSend, mockWorkflowStart } = vi.hoisted(() => ({ mockSend: vi.fn(), mockWorkflowStart: vi.fn() }))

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
// Real error classes; only the connection and the client are fakes.
vi.mock('@temporalio/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Connection: { connect: vi.fn().mockResolvedValue({}) },
  Client: vi.fn().mockImplementation(function () { return { withDeadline: (_d: unknown, fn: () => unknown) => fn(), workflow: {
    start: mockWorkflowStart,
    getHandle: () => ({ describe: async () => ({ status: { name: 'COMPLETED' }, startTime: new Date('2026-12-15T10:00:00Z') }) }), // status: so a start remembered by an earlier test counts as closed
  } } })
}))
// Safety on a shared host: nothing here may signal or spawn a real process.
vi.mock('child_process', () => ({
  execSync: vi.fn(() => { throw new Error('execSync is stubbed in tests') }),
  execFileSync: vi.fn(() => { throw new Error('execFileSync is stubbed in tests') }),
  spawn: vi.fn(() => { throw new Error('spawn is stubbed in tests') }),
}))

// Temporal's visibility list: nothing open.
vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ executions: [] }) })))

import supertest from 'supertest'
import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError, NamespaceNotFoundError, ServiceError } from '@temporalio/client'
import { createApp } from '../../src/app.js'
import { logger } from '../../src/middleware/logger.js'

const request = supertest(createApp())
const AUTH = { Authorization: `Bearer ${AUTH_TOKEN}` }

/** What the client throws when the server answers ALREADY_EXISTS. */
const alreadyStarted = () => new WorkflowExecutionAlreadyStartedError('Workflow execution already started', 'wf', 'T')
/** What the client throws for another gRPC error: ServiceError with the gRPC error as cause. */
function grpc(code: number, name: string) {
  const cause = Object.assign(new Error(`${code} ${name}: fake detail at /app/dist/services/temporal.js:200`), { code })
  return new ServiceError('Failed to start Workflow', { cause })
}

function expectNoInternals(res: supertest.Response) {
  expect(res.text).not.toContain(AUTH_TOKEN)
  expect(res.text).not.toMatch(/\bat \S+ \(|\.js:\d+|\/app\/|node_modules|fake detail|Workflow execution already started|ServiceError|WorkflowExecution/)
}

let logged: string[] = []
beforeEach(() => {
  vi.clearAllMocks()
  logged = []
  // every repo is registered with a URL
  mockSend.mockImplementation(async (cmd: any) => cmd._type === 'Get'
    ? { Item: { repository_name: cmd.Key.repository_name, url: `https://github.com/o/${cmd.Key.repository_name}` } }
    : { Items: ['is-obj', 'a', 'b'].map(n => ({ repository_name: n, analysis_timestamp: 0, url: `https://github.com/o/${n}` })) })
  mockWorkflowStart.mockResolvedValue({ workflowId: 'wf', firstExecutionRunId: 'r1' })
  vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('process.kill is stubbed in tests') })
  for (const level of ['error', 'warn', 'info', 'debug'] as const) {
    // The request logger is a child of this one and inherits the spy (pino 10): keep only this logger's own calls.
    vi.spyOn(logger, level).mockImplementation(function (this: unknown, ...args: unknown[]) { if (this === logger) logged.push(JSON.stringify(args)) } as any)
  }
})
afterEach(() => {
  expect(logged.join('\n')).not.toContain(AUTH_TOKEN)
  vi.restoreAllMocks()
})

const single = (body: object = { repo_name: 'is-obj' }) => request.post('/v1/investigate/single').set(AUTH).send(body)
const dailyList = (repos: string[]) => request.post('/v1/investigate/daily').set(AUTH).send({ repos })
const dailyBatch = () => request.post('/v1/investigate/daily').set(AUTH).send({})

describe('duplicate start: 409 on every start route (N4)', () => {
  it('POST /investigate/single', async () => {
    mockWorkflowStart.mockRejectedValueOnce(alreadyStarted())
    const res = await single()
    expect(res.status).toBe(409)
    expect(Object.keys(res.body).sort()).toEqual(['error', 'requestId', 'workflowId'])
    expect(res.body.error).toMatch(/^an investigation of 'is-obj' is already running \(investigate-single-is-obj-\d+\)$/)
    expect(res.body.workflowId).toMatch(/^investigate-single-is-obj-\d+$/)
    expectNoInternals(res)
  })

  it('POST /investigate/single, root mount (no /v1)', async () => {
    mockWorkflowStart.mockRejectedValueOnce(alreadyStarted())
    const res = await request.post('/investigate/single').set(AUTH).send({ repo_name: 'is-obj' })
    expect(res.status).toBe(409)
  })

  it('POST /investigate/daily with repos, all already running', async () => {
    mockWorkflowStart.mockRejectedValue(alreadyStarted())
    const res = await dailyList(['a', 'b'])
    expect(res.status).toBe(409)
    expect(res.body.error).toMatch(/^no run started: an investigation of 'a' is already running .*; an investigation of 'b' is already running/)
    expect(res.body.data.runs.map((r: any) => r.status)).toEqual(['already_running', 'already_running'])
    expectNoInternals(res)
  })

  it('POST /investigate/daily with repos, one started and one already running: 202 as before', async () => {
    mockWorkflowStart.mockImplementation(async (_type: string, opts: any) => {
      if (opts.workflowId.includes('-b-')) throw alreadyStarted()
      return { workflowId: opts.workflowId }
    })
    const res = await dailyList(['a', 'b'])
    expect(res.status).toBe(202)
    expect(res.body.data.runs.map((r: any) => r.status)).toEqual(['started', 'already_running'])
  })

  it('POST /investigate/daily (batch run)', async () => {
    mockWorkflowStart.mockRejectedValueOnce(alreadyStarted())
    const res = await dailyBatch()
    expect(res.status).toBe(409)
    expect(res.body.error).toMatch(/^a daily investigation is already running \(investigate-daily-\d+\)$/)
    expectNoInternals(res)
  })

  it('a raw gRPC ALREADY_EXISTS (code 6) as the cause also answers 409', async () => {
    mockWorkflowStart.mockRejectedValueOnce(grpc(6, 'ALREADY_EXISTS'))
    expect((await single()).status).toBe(409)
  })
})

describe('a normal start keeps its old answer', () => {
  it('single: 202 started', async () => {
    const res = await single()
    expect(res.status).toBe(202)
    expect(res.body.data).toMatchObject({ status: 'started' })
  })
  it('daily batch: 202 started', async () => {
    const res = await dailyBatch()
    expect(res.status).toBe(202)
    expect(res.body.data).toMatchObject({ status: 'started' })
  })
  it('daily list: 202 started', async () => {
    const res = await dailyList(['a'])
    expect(res.status).toBe(202)
    expect(res.body.data).toMatchObject({ status: 'started', started: 1 })
  })
})

// Nearby inputs that reach the same catch: each keeps its old answer, with no internal text.
const OTHER: Array<[string, () => Error]> = [
  ['NOT_FOUND (WorkflowNotFoundError)', () => new WorkflowNotFoundError('fake detail at /app/x.js:1', 'wf', undefined)],
  ['namespace not found (NamespaceNotFoundError)', () => new NamespaceNotFoundError('fake-namespace')],
  ['plain Error', () => new Error('fake detail at /app/dist/services/temporal.js:200')],
]

// Temporal down or too slow on the start itself: a plain 503. The start may
// have landed (a deadline passed, or the connection dropped after it), and
// the answer says so.
const DOWN: Array<[string, () => Error, RegExp]> = [
  ['DEADLINE_EXCEEDED (code 4)', () => grpc(4, 'DEADLINE_EXCEEDED'), /did not answer in time; the run may have started/],
  ['UNAVAILABLE (code 14)', () => grpc(14, 'UNAVAILABLE'), /did not answer in time; the run may have started/],
]

describe('Temporal down on start: 503 with a plain message', () => {
  it.each(DOWN)('%s: single and daily batch answer 503', async (_name, make, text) => {
    mockWorkflowStart.mockRejectedValue(make())
    for (const res of [await single(), await dailyBatch()]) {
      expect(res.status).toBe(503)
      expect(res.body.error).toMatch(text)
      expectNoInternals(res)
    }
  })
})

describe('other Temporal errors: unchanged answers', () => {
  it.each(OTHER)('%s: single and daily batch answer 500 Internal server error', async (_name, make) => {
    mockWorkflowStart.mockRejectedValue(make())
    for (const res of [await single(), await dailyBatch()]) {
      expect(res.status).toBe(500)
      expect(Object.keys(res.body).sort()).toEqual(['error', 'requestId'])
      expect(res.body.error).toBe('Internal server error')
      expectNoInternals(res)
    }
  })

  it.each([...OTHER, ...DOWN.map(([n, m]) => [n, m] as [string, () => Error])])('%s: daily list answers 503 with each repo failed', async (_name, make) => {
    mockWorkflowStart.mockRejectedValue(make())
    const res = await dailyList(['a'])
    expect(res.status).toBe(503)
    // A start of unknown outcome keeps its own text; anything else the generic one.
    const unknown = ['DEADLINE_EXCEEDED (code 4)', 'UNAVAILABLE (code 14)'].includes(_name)
    expect(res.body.data.runs).toEqual([unknown
      ? { repo: 'a', status: 'failed', error: expect.stringMatching(/the run may have started/), mayExist: true }
      : { repo: 'a', status: 'failed', error: 'could not start the run (workflow service error); retry this repo' }])
    expectNoInternals(res)
  })
})
