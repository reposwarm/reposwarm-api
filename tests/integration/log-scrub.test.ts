// What the real logger writes, captured: no token from an upstream error, the
// request or the env may reach a log line, and the request log has no query string.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { lines, AUTH_TOKEN, ENV_SECRET, SHAPED, mockFetch } = vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'plainBearerValue0123456789' // no token shape: only the exact-value scrub can catch it
  process.env.MY_SERVICE_TOKEN = 'plainEnvValue0123456789'
  process.env.LOG_LEVEL = 'info'
  return {
    lines: [] as string[],
    AUTH_TOKEN: 'plainBearerValue0123456789',
    ENV_SECRET: 'plainEnvValue0123456789',
    SHAPED: 'ghp_FAKEFAKEFAKEFAKE1234',
    mockFetch: vi.fn(),
  }
})

// The real pino, writing into `lines` instead of stdout.
vi.mock('pino', async (importOriginal) => {
  const real: any = await importOriginal()
  const create = (opts: any) => real.default(opts, { write: (s: string) => { lines.push(s) } })
  return { default: Object.assign(create, real.default) }
})
vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: vi.fn().mockReturnValue({ verify: vi.fn().mockRejectedValue(new Error('Invalid')) }) }
}))
vi.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: vi.fn().mockImplementation(function () { return {} }) }))
vi.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: vi.fn().mockReturnValue({ send: vi.fn().mockRejectedValue(new Error(`dynamo said ${SHAPED}`)) }) },
  ScanCommand: vi.fn(), GetCommand: vi.fn(), PutCommand: vi.fn(), DeleteCommand: vi.fn(), QueryCommand: vi.fn(), UpdateCommand: vi.fn()
}))
vi.stubGlobal('fetch', mockFetch)

import supertest from 'supertest'
import { createApp } from '../../src/app.js'
import { healthCheck } from '../../src/services/temporal.js'
import { scrub, scrubError } from '../../src/middleware/scrub.js'

const request = supertest(createApp())
const log = () => lines.join('')

beforeEach(() => { lines.length = 0; mockFetch.mockReset() })

describe('log scrubbing at the logger', () => {
  it('a token-shaped value in an upstream error never reaches the log (Temporal health check)', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, text: async () => `upstream said ${SHAPED}` })
    expect(await healthCheck()).toBe(false)
    expect(log()).toContain('Temporal health check failed')
    expect(log()).toContain('upstream said')
    expect(log()).not.toContain(SHAPED)
  })

  it.each([
    ['one backslash', '{"code":13,"message":"rpc said {\\"api_key\\":\\"ZZJSONKEY-a1b2c3d4\\"} and token=ZZTOKVAL-9f8e7d6c"}'],
    ['two backslashes', '{"message":"outer {\\\\"api_key\\\\":\\\\"ZZJSONKEY-a1b2c3d4\\\\"}"}'],
    ['three backslashes', 'x {\\\\\\"client_secret\\\\\\": \\\\\\"ZZJSONKEY-a1b2c3d4\\\\\\"}'],
  ])('a secret pair inside an escaped JSON string is scrubbed (%s)', async (_label, body) => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, text: async () => body })
    expect(await healthCheck()).toBe(false)
    expect(log()).toContain('Temporal health check failed')
    expect(log()).not.toContain('ZZJSONKEY')
    expect(log()).not.toContain('ZZTOKVAL')
  })

  it("this request's bearer and a secret env value are scrubbed by exact value", async () => {
    mockFetch.mockRejectedValueOnce(new Error(`askbox refused ${AUTH_TOKEN} and ${ENV_SECRET}`))
    const res = await request.post('/ask/arch').set('Authorization', `Bearer ${AUTH_TOKEN}`).send({ question: 'q' })
    expect(res.status).toBe(200)
    expect(log()).toContain('askbox refused')
    expect(log()).not.toContain(AUTH_TOKEN)
    expect(log()).not.toContain(ENV_SECRET)
  })

  it('?access_token= never reaches the request log', async () => {
    await request.get('/repos?access_token=qsFakeValue0123456789').set('Authorization', `Bearer ${AUTH_TOKEN}`)
    expect(log()).toContain('"url":"/repos"')
    expect(log()).not.toContain('qsFakeValue0123456789')
    expect(log()).not.toContain('access_token')
    expect(log()).not.toContain(SHAPED)
  })
})

// Hostile text: keyword-like words with no `:`/`=`, which made the old pattern backtrack for minutes.
const HOSTILE: Record<string, string> = {
  'keykeykey-': 'keykeykey-'.repeat(10_000),
  'key run': 'key'.repeat(33_334),
  'token run': 'token'.repeat(20_000),
  'password run': 'password'.repeat(12_500),
  'dashes': '-'.repeat(100_000),
  'underscores': '_'.repeat(100_000),
  'mixed words': 'api_key token-secret_'.repeat(4_762),
  'backslashes': 'key\\\\\\\\ '.repeat(9_000),
}

describe('scrubber cost stays bounded', () => {
  it.each(Object.entries(HOSTILE))('scrub() on 100 KB of %s is fast', (_name, text) => {
    const t = performance.now()
    const out = scrub(text)
    expect(performance.now() - t).toBeLessThan(250)
    expect(out).toMatch(/…\[truncated \d+ chars\]$/)
  })

  it('the error walker keeps at most 50 keys or items per level', () => {
    const wide = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`k${i}`, 'v']))
    const out = scrubError({ wide, list: Array(500).fill('x') }) as any
    expect(Object.keys(out.wide)).toHaveLength(51)
    expect(out.list).toHaveLength(51)
  })

  it.each([
    ['without a token', {}],
    ['with a token', { Authorization: `Bearer ${AUTH_TOKEN}` }],
  ])('a 100 KB hostile bad-JSON body answers 400 fast %s, the server stays responsive, the body is not logged', async (_label, headers) => {
    for (const text of [HOSTILE['keykeykey-'], HOSTILE['dashes'], HOSTILE['mixed words']]) {
      lines.length = 0
      const body = `{"name":"${text.slice(0, 99_000)}" x`
      const t = performance.now()
      const res = await request.post('/repos').set(headers).set('Content-Type', 'application/json').send(body)
      expect(res.status).toBe(400)
      expect(performance.now() - t).toBeLessThan(1000)
      expect(log()).not.toContain(text.slice(0, 200))
      const h = performance.now()
      await request.get('/health')
      expect(performance.now() - h).toBeLessThan(1000)
    }
  })
})

describe('request log holds a fixed set of fields, never credentials', () => {
  const FAKE = 'zzFakeCredValue0123456789'
  const places: Array<[string, Record<string, string>, string]> = [
    ['Authorization (valid bearer)', { Authorization: `Bearer ${AUTH_TOKEN}` }, ''],
    ['Authorization (unknown bearer)', { Authorization: `Bearer ${FAKE}` }, ''],
    ['Cookie', { Cookie: `reposwarm-ui-auth=${FAKE}; other=${FAKE}` }, ''],
    ['x-api-key', { 'x-api-key': FAKE }, ''],
    ['api-key', { 'api-key': FAKE }, ''],
    ['x-auth-token', { 'x-auth-token': FAKE }, ''],
    ['proxy-authorization', { 'Proxy-Authorization': `Basic ${FAKE}` }, ''],
    ['query string', {}, `?access_token=${FAKE}&token=${FAKE}&api_key=${FAKE}`],
  ]
  // success (200), refused (401) and server error (500) paths, request log and error log
  const paths = ['/v1/health', '/repos', '/v1/nosuch']

  it.each(places)('a token in %s appears nowhere in the log', async (_where, headers, query) => {
    for (const path of paths) {
      lines.length = 0
      const res = await request.get(`${path}${query}`).set(headers)
      expect([200, 401, 404, 500]).toContain(res.status)
      const out = log()
      expect(out).toContain(`"url":"${path}"`)
      expect(out).not.toContain(FAKE)
      expect(out).not.toContain(AUTH_TOKEN)
    }
  })

  it('a request line has method, path, status, duration and requestId only', async () => {
    lines.length = 0
    const res = await request.get('/v1/health?x=1').set('Authorization', `Bearer ${AUTH_TOKEN}`)
    const entry = lines.map(l => JSON.parse(l)).find(l => l.req?.url === '/v1/health')
    expect(entry.req).toEqual({ id: res.headers['x-request-id'], method: 'GET', url: '/v1/health' })
    expect(entry.res).toEqual({ statusCode: 200 })
    expect(typeof entry.responseTime).toBe('number')
  })
})
