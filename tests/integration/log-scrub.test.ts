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
