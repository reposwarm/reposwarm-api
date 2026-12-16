// API-1: constant-time bearer compare, no Cognito check without an app
// client, cookie-signed writes only from this host or CORS_ORIGINS.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import crypto from 'node:crypto'
import { Request, Response, NextFunction } from 'express'

const { mockVerify, mockTokenLookup, mockConfig } = vi.hoisted(() => {
  process.env.LOG_LEVEL = 'silent'
  delete process.env.API_BEARER_TOKEN
  return {
    mockVerify: vi.fn(),
    mockTokenLookup: vi.fn(),
    mockConfig: {
      cognitoUserPoolId: '',
      cognitoClientId: '',
      cognitoRegion: 'us-east-1',
      apiBearerToken: 'fake-static-token-0123456789',
      corsOrigins: '',
      logLevel: 'silent',
    } as Record<string, string>
  }
})

vi.mock('../../../src/services/dynamodb.js', () => ({ getApiTokenByHash: mockTokenLookup }))
vi.mock('../../../src/config.js', () => ({ config: mockConfig }))
vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: { create: vi.fn().mockReturnValue({ verify: mockVerify }) }
}))

import { authMiddleware, resetVerifier, tokenMatches, allowedOrigins, assertAuthConfig } from '../../../src/middleware/auth.js'

const TOKEN = 'fake-static-token-0123456789'
const COOKIE = 'reposwarm-ui-auth=fake-cookie-jwt'

function call(opts: { method?: string; auth?: string; cookie?: string; origin?: string; host?: string } = {}) {
  const headers: Record<string, string | undefined> = {
    authorization: opts.auth, cookie: opts.cookie, origin: opts.origin, host: 'host' in opts ? opts.host : 'api.example.com'
  }
  for (const k of Object.keys(headers)) if (headers[k] === undefined) delete headers[k]
  const req = { method: opts.method ?? 'GET', headers } as any as Request
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any as Response
  const next = vi.fn() as NextFunction
  return { req, res, next, run: () => authMiddleware(req, res, next) }
}

beforeEach(() => {
  vi.restoreAllMocks()
  mockVerify.mockReset().mockRejectedValue(new Error('bad jwt'))
  mockTokenLookup.mockReset().mockResolvedValue(null)
  resetVerifier()
  Object.assign(mockConfig, { cognitoUserPoolId: '', cognitoClientId: '', apiBearerToken: TOKEN, corsOrigins: '' })
  delete process.env.API_BEARER_TOKEN
})
afterEach(() => { delete process.env.API_BEARER_TOKEN })

describe('tokenMatches', () => {
  it('compares two 32-byte digests with timingSafeEqual, whatever the lengths', () => {
    const spy = vi.spyOn(crypto, 'timingSafeEqual')
    for (const given of ['x', TOKEN.slice(0, -1) + 'X', TOKEN + 'x', 'a'.repeat(100_000), TOKEN]) {
      spy.mockClear()
      tokenMatches(given, TOKEN)
      expect(spy).toHaveBeenCalledTimes(1)
      const [a, b] = spy.mock.calls[0] as [Buffer, Buffer]
      expect(a.length).toBe(32)
      expect(b.length).toBe(32)
    }
  })

  it.each([
    ['right token', TOKEN, true],
    ['one char wrong', TOKEN.slice(0, -1) + 'X', false],
    ['prefix', TOKEN.slice(0, 5), false],
    ['token plus extra', TOKEN + 'x', false],
    ['leading space', ' ' + TOKEN, false],
    ['trailing space', TOKEN + ' ', false],
    ['other case', TOKEN.toUpperCase(), false],
    ['1 MB', 'a'.repeat(1_000_000), false],
    ['empty', '', false],
  ])('%s -> %s', (_name, given, want) => {
    expect(tokenMatches(given as string, TOKEN)).toBe(want)
  })

  it('an empty configured token matches nothing, not even an empty one', () => {
    expect(tokenMatches('', '')).toBe(false)
    expect(tokenMatches('anything', '')).toBe(false)
  })
})

describe('static bearer token in the middleware', () => {
  it('the middleware compares through timingSafeEqual', async () => {
    const spy = vi.spyOn(crypto, 'timingSafeEqual')
    const c = call({ auth: `Bearer wrong-${TOKEN}` })
    await c.run()
    expect(spy).toHaveBeenCalled()
    expect(c.res.status).toHaveBeenCalledWith(401)
  })

  it('accepts the right token', async () => {
    const c = call({ auth: `Bearer ${TOKEN}` })
    await c.run()
    expect(c.next).toHaveBeenCalled()
    expect(c.req.user).toEqual({ sub: 'api-token', type: 'm2m' })
  })

  it.each([
    ['lower-case scheme', `bearer ${TOKEN}`],
    ['two spaces', `Bearer  ${TOKEN}`],
    ['trailing space', `Bearer ${TOKEN} `],
    ['very long', `Bearer ${'a'.repeat(200_000)}`],
  ])('%s -> 401', async (_name, auth) => {
    const c = call({ auth })
    await c.run()
    expect(c.next).not.toHaveBeenCalled()
    expect(c.res.status).toHaveBeenCalledWith(401)
  })

  it('no configured token: no bearer value signs in', async () => {
    mockConfig.apiBearerToken = ''
    process.env.API_BEARER_TOKEN = ''
    for (const auth of ['Bearer x', 'Bearer undefined', 'Bearer null']) {
      const c = call({ auth })
      await c.run()
      expect(c.next).not.toHaveBeenCalled()
      expect(c.res.status).toHaveBeenCalledWith(401)
    }
  })
})

describe('Cognito needs an app client', () => {
  it('pool set, client unset: assertAuthConfig throws', () => {
    mockConfig.cognitoUserPoolId = 'us-east-1_FakePool'
    expect(() => assertAuthConfig()).toThrow(/COGNITO_CLIENT_ID/)
  })

  it('pool and client set: assertAuthConfig passes', () => {
    mockConfig.cognitoUserPoolId = 'us-east-1_FakePool'
    mockConfig.cognitoClientId = 'fake-client'
    expect(() => assertAuthConfig()).not.toThrow()
  })

  it('pool set, client unset: the middleware never accepts a JWT', async () => {
    mockConfig.cognitoUserPoolId = 'us-east-1_FakePool'
    mockVerify.mockResolvedValue({ sub: 'user-1' })
    const c = call({ auth: 'Bearer some-jwt' })
    await c.run()
    expect(mockVerify).not.toHaveBeenCalled()
    expect(c.res.status).toHaveBeenCalledWith(401)
  })

  it('pool and client set: a JWT signs in', async () => {
    mockConfig.cognitoUserPoolId = 'us-east-1_FakePool'
    mockConfig.cognitoClientId = 'fake-client'
    mockVerify.mockResolvedValue({ sub: 'user-1' })
    const c = call({ auth: 'Bearer some-jwt' })
    await c.run()
    expect(c.next).toHaveBeenCalled()
  })
})

describe('allowedOrigins (CORS_ORIGINS)', () => {
  it('empty by default', () => {
    expect(allowedOrigins()).toEqual([])
  })
  it('reads a comma-separated list', () => {
    mockConfig.corsOrigins = ' https://ui.example.com ,http://localhost:3001,'
    expect(allowedOrigins()).toEqual(['https://ui.example.com', 'http://localhost:3001'])
  })
  it.each(['*', 'null', 'https://ui.example.com/', 'https://ui.example.com/app', 'ui.example.com', 'https://a.com https://b.com'])(
    'refuses %j', entry => {
      mockConfig.corsOrigins = entry
      expect(() => allowedOrigins()).toThrow(/CORS_ORIGINS/)
      expect(() => assertAuthConfig()).toThrow(/CORS_ORIGINS/)
    })
})

describe('writes signed in by the cookie alone', () => {
  // The cookie is a Cognito JWT; with no Cognito set here it fails at 401 after
  // the origin check, so "not refused" = 401, refused = 403.
  async function status(opts: Parameters<typeof call>[0]) {
    const c = call({ cookie: COOKIE, ...opts })
    await c.run()
    return (c.res.status as any).mock.calls[0]?.[0] ?? 'next'
  }

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s from another site -> 403', async method => {
    expect(await status({ method, origin: 'https://evil.example' })).toBe(403)
  })

  it.each([
    ['Origin null', 'null'],
    ['two Origin values', 'https://api.example.com, https://evil.example'],
    ['Origin with a path', 'https://api.example.com/x'],
    ['same host other port', 'https://api.example.com:8443'],
    ['empty Origin', ''],
  ])('%s -> 403', async (_name, origin) => {
    expect(await status({ method: 'POST', origin })).toBe(403)
  })

  it('Origin present, no Host header -> 403', async () => {
    expect(await status({ method: 'POST', origin: 'https://api.example.com', host: undefined })).toBe(403)
  })

  it('refused before any token check', async () => {
    mockConfig.cognitoUserPoolId = 'us-east-1_FakePool'
    mockConfig.cognitoClientId = 'fake-client'
    mockVerify.mockResolvedValue({ sub: 'user-1' })
    expect(await status({ method: 'POST', origin: 'https://evil.example' })).toBe(403)
    expect(mockVerify).not.toHaveBeenCalled()
  })

  it.each([
    ['same origin', { method: 'POST', origin: 'https://api.example.com' }],
    ['same origin, upper-case Host', { method: 'POST', origin: 'https://api.example.com', host: 'API.example.com' }],
    ['no Origin (UI proxy, curl)', { method: 'POST' }],
    ['GET from another site', { method: 'GET', origin: 'https://evil.example' }],
    ['preflight OPTIONS', { method: 'OPTIONS', origin: 'https://evil.example' }],
  ])('%s: not refused', async (_name, opts) => {
    expect(await status(opts)).toBe(401)
  })

  it('an origin listed in CORS_ORIGINS may write', async () => {
    mockConfig.corsOrigins = 'https://ui.example.com'
    expect(await status({ method: 'POST', origin: 'https://ui.example.com' })).toBe(401)
    expect(await status({ method: 'POST', origin: 'https://other.example.com' })).toBe(403)
  })

  it('a cookie-signed write from this host still signs in', async () => {
    mockConfig.cognitoUserPoolId = 'us-east-1_FakePool'
    mockConfig.cognitoClientId = 'fake-client'
    mockVerify.mockResolvedValue({ sub: 'user-1' })
    expect(await status({ method: 'POST', origin: 'https://api.example.com' })).toBe('next')
  })

  it('a write with the Authorization header is not origin-checked', async () => {
    const c = call({ method: 'POST', auth: `Bearer ${TOKEN}`, cookie: COOKIE, origin: 'https://evil.example' })
    await c.run()
    expect(c.next).toHaveBeenCalled()
  })
})
