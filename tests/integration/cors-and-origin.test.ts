// API-1: CORS headers only for CORS_ORIGINS (none by default), cross-site
// cookie writes refused through the real app, bad auth config stops createApp.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import supertest from 'supertest'

vi.hoisted(() => {
  process.env.API_BEARER_TOKEN = 'fake-api-token-cors-0123456789'
  process.env.LOG_LEVEL = 'silent'
  delete process.env.COGNITO_USER_POOL_ID
  delete process.env.COGNITO_CLIENT_ID
  delete process.env.CORS_ORIGINS
})

const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }))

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
vi.mock('../../src/services/temporal.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  healthCheck: vi.fn().mockResolvedValue(true)
}))

import { createApp } from '../../src/app.js'
import { config } from '../../src/config.js'

const TOKEN = 'fake-api-token-cors-0123456789'
const UI = 'https://ui.example.com'
const EVIL = 'https://evil.example'

beforeEach(() => {
  mockSend.mockReset().mockResolvedValue({ Items: [] })
  config.corsOrigins = ''
  config.cognitoUserPoolId = ''
  config.cognitoClientId = ''
})

describe('CORS, default (CORS_ORIGINS unset)', () => {
  it.each([UI, EVIL, 'null'])('GET /health from %s: no Access-Control-Allow-Origin', async origin => {
    const res = await supertest(createApp()).get('/health').set('Origin', origin)
    expect(res.status).toBe(200)
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
  })

  it('preflight OPTIONS from another site: no CORS headers', async () => {
    const res = await supertest(createApp()).options('/v1/repos')
      .set('Origin', EVIL).set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type')
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
    expect(res.headers['access-control-allow-methods']).toBeUndefined()
    expect(res.headers['access-control-allow-headers']).toBeUndefined()
  })

  it('same-origin and non-browser calls work as before', async () => {
    const res = await supertest(createApp()).get('/v1/repos').set('Authorization', `Bearer ${TOKEN}`)
    expect(res.status).toBe(200)
  })
})

describe('CORS with CORS_ORIGINS set', () => {
  beforeEach(() => { config.corsOrigins = `${UI},http://localhost:3001` })

  it('a listed origin gets Access-Control-Allow-Origin', async () => {
    const res = await supertest(createApp()).get('/health').set('Origin', UI)
    expect(res.headers['access-control-allow-origin']).toBe(UI)
  })

  it('preflight from a listed origin: 204 with CORS headers', async () => {
    const res = await supertest(createApp()).options('/v1/repos')
      .set('Origin', 'http://localhost:3001').set('Access-Control-Request-Method', 'POST')
    expect(res.status).toBe(204)
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:3001')
  })

  it.each([EVIL, 'null', `${UI}, ${EVIL}`, `${UI}/`, UI.toUpperCase()])('%j: no Access-Control-Allow-Origin', async origin => {
    const res = await supertest(createApp()).get('/health').set('Origin', origin)
    expect(res.headers['access-control-allow-origin']).toBeUndefined()
    const pre = await supertest(createApp()).options('/v1/repos')
      .set('Origin', origin).set('Access-Control-Request-Method', 'POST')
    expect(pre.headers['access-control-allow-origin']).toBeUndefined()
  })
})

describe('cookie-signed writes through the app', () => {
  it('cross-site POST with only the cookie -> 403, nothing written', async () => {
    const res = await supertest(createApp()).post('/v1/repos')
      .set('Origin', EVIL).set('Cookie', 'reposwarm-ui-auth=fake-cookie-jwt')
      .send({ name: 'x', url: 'https://example.com/x' })
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('Cross-origin request refused')
    expect(mockSend).not.toHaveBeenCalled()
  })

  it('same cookie, same host -> reaches token check (401 here, no Cognito)', async () => {
    const app = createApp()
    const res = await supertest(app).post('/v1/repos')
      .set('Host', 'reposwarm.example.com').set('Origin', 'https://reposwarm.example.com')
      .set('Cookie', 'reposwarm-ui-auth=fake-cookie-jwt')
      .send({ name: 'x', url: 'https://example.com/x' })
    expect(res.status).toBe(401)
  })
})

describe('createApp refuses bad auth config', () => {
  it('COGNITO_USER_POOL_ID without COGNITO_CLIENT_ID', () => {
    config.cognitoUserPoolId = 'us-east-1_FakePool'
    expect(() => createApp()).toThrow(/COGNITO_CLIENT_ID/)
    config.cognitoClientId = 'fake-client'
    expect(() => createApp()).not.toThrow()
  })

  it.each(['*', 'null', `${UI}/`])('CORS_ORIGINS=%j', entry => {
    config.corsOrigins = entry
    expect(() => createApp()).toThrow(/CORS_ORIGINS/)
  })
})
