// No error answer may carry a stack, a file path, an upstream body or a
// value from the request's headers, whatever NODE_ENV is. Detail goes to the
// server log, and the log must not carry tokens either.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const { AUTH_TOKEN, UPSTREAM_TOKEN } = vi.hoisted(() => {
  // hoisted so src/config.ts reads these at import time
  process.env.API_BEARER_TOKEN = 'fake-api-token-0123456789abcdef'
  process.env.LOG_LEVEL = 'silent'
  process.env.NODE_ENV = 'development' // the leak showed only outside production
  process.env.ECS_CLUSTER_NAME = 'fake-cluster'
  process.env.REPOSWARM_INSTALL_DIR = '/nonexistent/reposwarm-install-dir'
  return { AUTH_TOKEN: 'fake-api-token-0123456789abcdef', UPSTREAM_TOKEN: 'ghp_fakeUpstreamToken0123456789' }
})

const { mockSend, mockWorkflowStart, mockFetch, mockEcsSend } = vi.hoisted(() => ({
  mockSend: vi.fn(),
  mockWorkflowStart: vi.fn(),
  mockFetch: vi.fn(),
  mockEcsSend: vi.fn()
}))

vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: vi.fn().mockReturnValue({ verify: vi.fn().mockRejectedValue(new Error('Invalid')) }) }
}))
vi.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: vi.fn().mockImplementation(function () { return {} })
}))
vi.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: vi.fn().mockReturnValue({ send: mockSend }) },
  ScanCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Scan', ...p } }),
  GetCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Get', ...p } }),
  PutCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Put', ...p } }),
  DeleteCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Delete', ...p } }),
  QueryCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Query', ...p } }),
  UpdateCommand: vi.fn().mockImplementation(function (p) { return { _type: 'Update', ...p } })
}))
vi.mock('@aws-sdk/client-ecs', () => ({
  ECSClient: vi.fn().mockImplementation(function () { return { send: mockEcsSend } }),
  ListServicesCommand: vi.fn(),
  DescribeServicesCommand: vi.fn(),
  DescribeTaskDefinitionCommand: vi.fn()
}))
vi.mock('@temporalio/client', () => ({
  Connection: { connect: vi.fn().mockResolvedValue({}) },
  Client: vi.fn().mockImplementation(function () { return { withDeadline: (_d: unknown, fn: () => unknown) => fn(), workflow: { start: mockWorkflowStart, getHandle: () => ({ describe: async () => { throw Object.assign(new Error('not found'), { name: 'WorkflowNotFoundError' }) } }) } } })
}))
vi.stubGlobal('fetch', mockFetch)
// Safety on a shared host: nothing here may signal or spawn a real process.
vi.mock('child_process', () => ({
  execSync: vi.fn(() => { throw new Error('execSync is stubbed in tests') }),
  execFileSync: vi.fn(() => { throw new Error('execFileSync is stubbed in tests') }),
  spawn: vi.fn(() => { throw new Error('spawn is stubbed in tests') }),
}))

import supertest from 'supertest'
import { createApp } from '../../src/app.js'
import { logger } from '../../src/middleware/logger.js'
import { scrub, errorHandler } from '../../src/middleware/error-handler.js'

const request = supertest(createApp())
const AUTH = { Authorization: `Bearer ${AUTH_TOKEN}` }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** An error like the ones that leaked: our token in the message, a stack with file paths. */
function poisoned(msg = 'upstream said') {
  const err = new Error(`${msg}: Authorization: Bearer ${AUTH_TOKEN} at /app/dist/services/temporal.js`)
  err.stack = `Error: ${err.message}\n    at startWorkflow (/app/dist/services/temporal.js:200:11)`
  return err
}

function expectNoLeak(res: supertest.Response) {
  const text = res.text
  expect(text).not.toContain(AUTH_TOKEN)
  expect(text).not.toContain(UPSTREAM_TOKEN)
  expect(text).not.toMatch(/\bat \S+ \(|\.js:\d+|\/app\/|\/nonexistent\/|node_modules/)
  expect(text).not.toContain('details')
  expect(text).not.toContain('upstream said')
}

let logged: string[] = []
beforeEach(() => {
  vi.clearAllMocks()
  mockSend.mockReset()
  mockFetch.mockReset()
  logged = []
  vi.spyOn(process, 'kill').mockImplementation(() => { throw new Error('process.kill is stubbed in tests') })
  for (const level of ['error', 'warn', 'info', 'debug'] as const) {
    // The request logger is a child of this one and inherits the spy (pino 10): keep only this logger's own calls.
    vi.spyOn(logger, level).mockImplementation(function (this: unknown, ...args: unknown[]) { if (this === logger) logged.push(JSON.stringify(args)) } as any)
  }
})
afterEach(() => { vi.restoreAllMocks(); delete process.env.GITHUB_TOKEN })

describe('central error handler', () => {
  it('Temporal start failure: generic 500 with a request id, no message/stack/token (NH-5)', async () => {
    mockSend.mockResolvedValue({ Item: undefined })
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ executions: [] }) }) // nothing open
    mockWorkflowStart.mockRejectedValueOnce(poisoned()) // and Temporal has no such run (describe: not found)
    const res = await request.post('/investigate/single').set(AUTH).send({ repo_name: 'r', repo_url: 'https://example.com/r.git' })
    expect(res.status).toBe(500)
    expect(Object.keys(res.body).sort()).toEqual(['error', 'requestId'])
    expect(res.body.error).toBe('Internal server error')
    expect(res.body.requestId).toMatch(UUID)
    expect(res.headers['x-request-id']).toBe(res.body.requestId)
    expectNoLeak(res)
    // the detail is in the log, under the same request id, with the token scrubbed
    const log = logged.join('\n')
    expect(log).toContain(res.body.requestId)
    expect(log).toContain('upstream said')
    expect(log).not.toContain(AUTH_TOKEN)
  })

  it('DynamoDB failure: generic 500', async () => {
    mockSend.mockRejectedValueOnce(poisoned())
    const res = await request.get('/repos').set(AUTH)
    expect(res.status).toBe(500)
    expect(res.body.error).toBe('Internal server error')
    expectNoLeak(res)
  })

  it('Temporal HTTP down: plain 503, the upstream body is not echoed', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 503, text: async () => `upstream said token=${UPSTREAM_TOKEN}` })
    const res = await request.get('/workflows').set(AUTH)
    expect(res.status).toBe(503)
    expect(res.body.error).toMatch(/Temporal\) did not answer/)
    expectNoLeak(res)
  })

  it('malformed JSON: 400 with fixed text, the body is not quoted', async () => {
    const res = await request.post('/repos').set(AUTH).set('Content-Type', 'application/json').send(`{"token":"${UPSTREAM_TOKEN}`)
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'Request body is not valid JSON', requestId: expect.stringMatching(UUID) })
    expectNoLeak(res)
  })

  it('oversized body: 413 with fixed text', async () => {
    const res = await request.post('/repos').set(AUTH).set('Content-Type', 'application/json')
      .send(JSON.stringify({ name: 'x'.repeat(200_000) }))
    expect(res.status).toBe(413)
    expect(res.body.error).toBe('Request body is too large')
    expectNoLeak(res)
  })

  it('unsupported charset: the header value is not echoed', async () => {
    const res = await request.post('/repos').set(AUTH).set('Content-Type', `application/json; charset=${UPSTREAM_TOKEN}`).send('{}')
    expect(res.status).toBe(415)
    expect(res.body.error).toBe('Unsupported charset')
    expectNoLeak(res)
  })

  it('ignores a caller-sent X-Request-Id', async () => {
    mockSend.mockRejectedValueOnce(new Error('boom'))
    const res = await request.get('/repos').set(AUTH).set('X-Request-Id', UPSTREAM_TOKEN)
    expect(res.body.requestId).toMatch(UUID)
    expect(res.headers['x-request-id']).toBe(res.body.requestId)
    expectNoLeak(res)
  })

  it('keeps useful validation messages unchanged', async () => {
    const res = await request.post('/repos').set(AUTH).send({})
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ error: 'name and url are required', requestId: expect.stringMatching(UUID) })
  })

  it('401 keeps its message and gains a request id', async () => {
    const res = await request.get('/repos')
    expect(res.status).toBe(401)
    expect(res.body).toEqual({ error: 'Missing or invalid Authorization header', requestId: expect.stringMatching(UUID) })
    expect(res.body.requestId).toBe(res.headers['x-request-id'])
  })

  it('unknown route: JSON 404, not an HTML page', async () => {
    const res = await request.post('/v1/nosuch/route').set(AUTH)
    expect(res.status).toBe(404)
    expect(res.headers['content-type']).toMatch(/application\/json/)
    expect(res.body).toEqual({ error: 'Not found', requestId: expect.stringMatching(UUID) })
    expect(res.body.requestId).toBe(res.headers['x-request-id'])
  })

  it('/ask keeps its main shape for a 400', async () => {
    const res = await request.post('/ask').set(AUTH).send({})
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ data: { success: false, error: 'question is required' } })
  })
})

describe('per-route catches', () => {
  it('repo discovery: provider status only, not the upstream body', async () => {
    process.env.GITHUB_TOKEN = UPSTREAM_TOKEN
    mockFetch.mockResolvedValueOnce({ ok: false, status: 401, text: async () => `upstream said bad credentials ${UPSTREAM_TOKEN}` })
    const res = await request.post('/repos/discover').set(AUTH).send({ source: 'github', org: 'o' })
    expect(res.status).toBe(500)
    expect(res.body.error).toBe('GitHub API error 401')
    expect(res.body.requestId).toMatch(UUID)
    expectNoLeak(res)
    expect(logged.join('\n')).not.toContain(UPSTREAM_TOKEN)
  })

  it('repo discovery: our own setup hint still shows', async () => {
    const res = await request.post('/repos/discover').set(AUTH).send({ source: 'gitlab' })
    expect(res.status).toBe(500)
    expect(res.body.error).toBe('GITLAB_TOKEN not set. Run: reposwarm config git setup')
  })

  it('infrastructure: ECS error text stays out of the answer', async () => {
    mockEcsSend.mockRejectedValueOnce(poisoned())
    const res = await request.get('/infrastructure').set(AUTH)
    expect(res.status).toBe(500)
    expect(res.body.data).toEqual({ services: [], source: 'error', error: 'Could not read ECS services', requestId: expect.stringMatching(UUID) })
    expectNoLeak(res)
  })

  it('services upgrade: no server path in a 404', async () => {
    // Host control must be on to reach the directory check (child_process and process.kill are stubbed above).
    process.env.ENABLE_HOST_CONTROL = 'true'
    try {
      const res = await request.post('/services/api/upgrade').set(AUTH)
      expect(res.status).toBe(404)
      expect(res.body.error).toBe('Service directory not found for api')
      expectNoLeak(res)
    } finally { delete process.env.ENABLE_HOST_CONTROL }
  })

  it('ask/arch: askbox error body is not relayed', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ detail: 'upstream said' }), text: async () => 'upstream said' })
    const res = await request.post('/ask/arch').set(AUTH).send({ question: 'q' })
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual({ success: false, error: 'askbox returned 500', requestId: expect.stringMatching(UUID) })
    expectNoLeak(res)
  })

  it.each([
    ['post', '/ask/arch'],
    ['get', '/ask/arch/abc'],
    ['get', '/ask/arch'],
  ] as const)('ask/arch %s %s: network error text is not relayed', async (method, path) => {
    mockFetch.mockRejectedValueOnce(poisoned())
    const res = await request[method](path).set(AUTH).send({ question: 'q' })
    expect(res.status).toBe(200)
    expect(res.body.data.error).toBe('Cannot reach askbox')
    expectNoLeak(res)
  })
})

describe('askbox job data', () => {
  const failedJob = { id: 'j1', question: 'q', status: 'failed', adapter: 'a', error: `Traceback\n  File "/srv/askbox/app.py", line 12\nupstream said ${UPSTREAM_TOKEN}`, created_at: 1, tool_calls: 0 }

  it('GET /ask/arch/:id: a failed job says "Ask failed", the traceback goes to the log', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => failedJob })
    const res = await request.get('/ask/arch/j1').set(AUTH)
    expect(res.status).toBe(200)
    expect(res.body.data.error).toBe('Ask failed')
    expect(res.body.data.requestId).toMatch(UUID)
    expectNoLeak(res)
    expect(logged.join('\n')).not.toContain(UPSTREAM_TOKEN)
  })

  it('GET /ask/arch/:id: the id cannot steer the askbox path', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 404 })
    await request.get('/ask/arch/..%2F..%2Fx%3Fq%3D1').set(AUTH)
    expect(String(mockFetch.mock.calls[0][0])).toMatch(/\/ask\/\.\.%2F\.\.%2Fx%3Fq%3D1$/)
  })

  it('GET /ask/arch: the list carries known fields only, no job error text', async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => [{ ...failedJob, extra: '/srv/secret/path' }] })
    const res = await request.get('/ask/arch').set(AUTH)
    expect(res.body.data.jobs[0]).toMatchObject({ id: 'j1', status: 'failed', error: 'Ask failed' })
    expect(res.body.data.jobs[0].extra).toBeUndefined()
    expectNoLeak(res)
    expect(res.text).not.toContain('/srv/')
  })
})

describe('log scrubbing', () => {
  it('removes secrets passed in (e.g. the worker .env), URL userinfo and key=value tokens', () => {
    const env = { ANTHROPIC_API_KEY: 'workerEnvKeyValue123' }
    const out = scrub('Invalid key: workerEnvKeyValue123 at http://svc:hunter2pass@proxy:4000/v1 token=abcd1234efgh "api_key": "zzzz9999"', undefined, env)
    expect(out).not.toContain('workerEnvKeyValue123')
    expect(out).not.toContain('hunter2pass')
    expect(out).not.toContain('abcd1234efgh')
    expect(out).not.toContain('zzzz9999')
  })

  it('removes well-known token shapes even when nothing names them', () => {
    const out = scrub('failed with sk-ant-fakekey0123456789 and ghp_fakeToken0123456789')
    expect(out).not.toMatch(/sk-ant-fake|ghp_fake/)
  })
})

describe('investigate logging', () => {
  it('does not print the request body (a repo_url can carry userinfo)', async () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
    mockSend.mockResolvedValue({ Item: undefined })
    mockWorkflowStart.mockResolvedValueOnce({})
    await request.post('/investigate/single').set(AUTH).send({ repo_name: 'r', repo_url: `https://x:${UPSTREAM_TOKEN}@github.com/o/r.git` })
    const printed = JSON.stringify(consoleLog.mock.calls) + logged.join('\n')
    expect(printed).not.toContain(UPSTREAM_TOKEN)
  })
})

describe('status codes', () => {
  it.each([
    [{ status: 0, statusCode: 404 }, 404],
    [{ status: 409 }, 409],
    [{ statusCode: 503 }, 503],
    [{}, 500],
    [{ status: 'nonsense' }, 500],
  ])('%j answers %i, as before', (err, code) => {
    const res: any = { headersSent: false, status: vi.fn().mockReturnThis(), json: vi.fn() }
    errorHandler(Object.assign(new Error('x'), err), { headers: {} } as any, res, vi.fn())
    expect(res.status).toHaveBeenCalledWith(code)
  })
})
