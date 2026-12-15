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
  Client: vi.fn().mockImplementation(function () { return { workflow: { start: mockWorkflowStart } } })
}))
vi.stubGlobal('fetch', mockFetch)

import supertest from 'supertest'
import { createApp } from '../../src/app.js'
import { logger } from '../../src/middleware/logger.js'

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
  for (const level of ['error', 'warn', 'info', 'debug'] as const) {
    vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => { logged.push(JSON.stringify(args)) }) as any)
  }
})
afterEach(() => { vi.restoreAllMocks(); delete process.env.GITHUB_TOKEN })

describe('central error handler', () => {
  it('Temporal start failure: generic 500 with a request id, no message/stack/token (NH-5)', async () => {
    mockSend.mockResolvedValue({ Item: undefined })
    mockWorkflowStart.mockRejectedValueOnce(poisoned())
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

  it('Temporal HTTP down: generic 500, the upstream body is not echoed', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 503, text: async () => `upstream said token=${UPSTREAM_TOKEN}` })
    const res = await request.get('/workflows').set(AUTH)
    expect(res.status).toBe(500)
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
    expect(res.body).toEqual({ error: 'name and url are required' })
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
    const res = await request.post('/services/api/upgrade').set(AUTH)
    expect(res.status).toBe(404)
    expect(res.body.error).toBe('Service directory not found for api')
    expectNoLeak(res)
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
