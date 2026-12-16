import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Request, Response, NextFunction } from 'express'

process.env.API_BEARER_TOKEN = 'test-token-xyz'
process.env.LOG_LEVEL = 'silent'

const { mockVerify, mockTokenLookup } = vi.hoisted(() => {
  const mockVerify = vi.fn()
  return { mockVerify, mockTokenLookup: vi.fn() }
})

vi.mock('../../../src/services/dynamodb.js', () => ({ getApiTokenByHash: mockTokenLookup }))

vi.mock('../../../src/config.js', () => ({
  config: {
    cognitoUserPoolId: 'us-east-1_TestPool',
    cognitoClientId: 'test-client-id',
    cognitoRegion: 'us-east-1',
    apiBearerToken: 'test-token-xyz',
    logLevel: 'silent',
  }
}))

vi.mock('aws-jwt-verify', () => ({
  CognitoJwtVerifier: {
    create: vi.fn().mockReturnValue({ verify: mockVerify })
  }
}))

import { authMiddleware, resetVerifier } from '../../../src/middleware/auth.js'
import { logger } from '../../../src/middleware/logger.js'

function mockReqRes(opts: { auth?: string; cookie?: string } = {}) {
  const req = { headers: { authorization: opts.auth, cookie: opts.cookie } } as any as Request
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn() } as any as Response
  const next = vi.fn() as NextFunction
  return { req, res, next }
}

describe('authMiddleware', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetVerifier()
    mockVerify.mockRejectedValue(new Error('Invalid token'))
    mockTokenLookup.mockResolvedValue(null)
  })

  it('rejects missing Authorization header', async () => {
    const { req, res, next } = mockReqRes()
    await authMiddleware(req, res, next)
    expect(res.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('rejects non-Bearer auth', async () => {
    const { req, res, next } = mockReqRes({ auth: 'Basic abc123' })
    await authMiddleware(req, res, next)
    expect(res.status).toHaveBeenCalledWith(401)
  })

  it('accepts valid Cognito JWT', async () => {
    mockVerify.mockResolvedValueOnce({ sub: 'user-123', email: 'test@test.com' })
    const { req, res, next } = mockReqRes({ auth: 'Bearer valid-jwt' })
    await authMiddleware(req, res, next)
    expect(next).toHaveBeenCalled()
    expect(req.user).toEqual({ sub: 'user-123', email: 'test@test.com', type: 'cognito' })
  })

  it('falls back to bearer token when JWT fails', async () => {
    mockVerify.mockRejectedValueOnce(new Error('bad jwt'))
    const { req, res, next } = mockReqRes({ auth: 'Bearer test-token-xyz' })
    await authMiddleware(req, res, next)
    expect(next).toHaveBeenCalled()
    expect(req.user).toEqual({ sub: 'api-token', type: 'm2m' })
  })

  it('rejects invalid token', async () => {
    mockVerify.mockRejectedValueOnce(new Error('bad'))
    const { req, res, next } = mockReqRes({ auth: 'Bearer wrong-token' })
    await authMiddleware(req, res, next)
    expect(res.status).toHaveBeenCalledWith(401)
    expect(next).not.toHaveBeenCalled()
  })

  it('rejects empty bearer token', async () => {
    const { req, res, next } = mockReqRes({ auth: 'Bearer ' })
    await authMiddleware(req, res, next)
    expect(res.status).toHaveBeenCalledWith(401)
  })

  // Cookie auth tests
  it('accepts Cognito JWT from HttpOnly cookie', async () => {
    mockVerify.mockResolvedValueOnce({ sub: 'cookie-user', email: 'cookie@test.com' })
    const { req, res, next } = mockReqRes({ cookie: 'reposwarm-ui-auth=valid-jwt-from-cookie; other=val' })
    await authMiddleware(req, res, next)
    expect(next).toHaveBeenCalled()
    expect(req.user).toEqual({ sub: 'cookie-user', email: 'cookie@test.com', type: 'cognito' })
  })

  it('prefers Authorization header over cookie', async () => {
    mockVerify.mockRejectedValue(new Error('bad'))
    const { req, res, next } = mockReqRes({ auth: 'Bearer test-token-xyz', cookie: 'reposwarm-ui-auth=some-jwt' })
    await authMiddleware(req, res, next)
    expect(next).toHaveBeenCalled()
    expect(req.user).toEqual({ sub: 'api-token', type: 'm2m' })
  })

  it('rejects when cookie has invalid JWT', async () => {
    mockVerify.mockRejectedValueOnce(new Error('bad jwt'))
    const { req, res, next } = mockReqRes({ cookie: 'reposwarm-ui-auth=bad-jwt' })
    await authMiddleware(req, res, next)
    expect(res.status).toHaveBeenCalledWith(401)
  })
})

describe('auth log lines carry the request id', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    resetVerifier()
    mockVerify.mockRejectedValue(new Error('Invalid token'))
  })

  function withId() {
    const r = mockReqRes({ auth: 'Bearer wrong-token-value' })
    ;(r.req as any).id = 'req-id-1234'
    return r
  }

  it("'Authentication failed' has requestId", async () => {
    mockTokenLookup.mockResolvedValue(null)
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any)
    const { req, res, next } = withId()
    await authMiddleware(req, res, next)
    expect(res.status).toHaveBeenCalledWith(401)
    expect(warn).toHaveBeenCalledWith({ requestId: 'req-id-1234' }, 'Authentication failed: invalid token')
  })

  it("'DynamoDB token lookup failed' has requestId, and the token is scrubbed", async () => {
    mockTokenLookup.mockRejectedValue(new Error('lookup of wrong-token-value failed'))
    const debug = vi.spyOn(logger, 'debug').mockImplementation((() => undefined) as any)
    vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as any)
    const { req, res, next } = withId()
    await authMiddleware(req, res, next)
    const line = debug.mock.calls.find(([, msg]) => msg === 'DynamoDB token lookup failed')
    expect(line?.[0]).toMatchObject({ requestId: 'req-id-1234' })
    expect(JSON.stringify(line)).not.toContain('wrong-token-value')
  })
})
