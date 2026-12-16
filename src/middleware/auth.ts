import { Request, Response, NextFunction } from 'express'
import { CognitoJwtVerifier } from 'aws-jwt-verify'
import crypto from 'node:crypto'
import { config } from '../config.js'
import * as dynamodb from '../services/dynamodb.js'
import { logger } from './logger.js'
import { scrub, requestIdOf } from './error-handler.js'

let cognitoVerifier: ReturnType<typeof CognitoJwtVerifier.create> | null = null

function getVerifier() {
  if (!cognitoVerifier) {
    cognitoVerifier = CognitoJwtVerifier.create({
      userPoolId: config.cognitoUserPoolId,
      tokenUse: 'id',
      clientId: config.cognitoClientId
    })
  }
  return cognitoVerifier
}

function getBearerToken(): string {
  return process.env.API_BEARER_TOKEN || config.apiBearerToken || ''
}

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest()
}

// Compares fixed-length digests, so the time taken does not depend on how
// much of the token is right or on its length. An empty expected token
// matches nothing.
export function tokenMatches(given: string, expected: string): boolean {
  if (!expected) return false
  return crypto.timingSafeEqual(sha256(given), sha256(expected))
}

// Origins from CORS_ORIGINS. Each entry must be a bare origin such as
// https://ui.example.com (no path, no trailing slash); '*' and 'null' are refused.
export function allowedOrigins(): string[] {
  const entries = String(config.corsOrigins ?? '').split(',').map(s => s.trim()).filter(Boolean)
  for (const entry of entries) {
    let ok = false
    try { ok = new URL(entry).origin === entry } catch { ok = false }
    if (!ok) {
      throw new Error(`CORS_ORIGINS entry "${entry}" is not an origin like https://ui.example.com (no path, no trailing slash; '*' and 'null' are not allowed)`)
    }
  }
  return entries
}

// Fails at start instead of accepting Cognito tokens issued to any app client.
export function assertAuthConfig(): void {
  if (config.cognitoUserPoolId && !config.cognitoClientId) {
    throw new Error('COGNITO_USER_POOL_ID is set but COGNITO_CLIENT_ID is not. Set COGNITO_CLIENT_ID to the app client id, so only tokens issued to that client are accepted, or unset COGNITO_USER_POOL_ID.')
  }
  allowedOrigins()
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

// A browser sends the sign-in cookie on any site's request, so a write that
// is signed in by the cookie alone must come from this host or an allowed
// origin. No Origin header means no browser sent it (or a same-origin proxy,
// such as the UI's /v1 proxy, that does not forward Origin).
function crossOriginCookieWrite(req: Request): boolean {
  if (SAFE_METHODS.has(req.method)) return false
  const origin = req.headers.origin
  if (origin === undefined) return false
  if (allowedOrigins().includes(origin)) return false
  const host = req.headers.host?.toLowerCase()
  try {
    const url = new URL(origin)
    return !host || url.origin !== origin || url.host !== host
  } catch {
    return true // 'null', several values, anything that is not one origin
  }
}

function parseCookies(cookieHeader: string): Record<string, string> {
  const cookies: Record<string, string> = {}
  for (const part of cookieHeader.split(';')) {
    const [k, ...v] = part.trim().split('=')
    if (k) cookies[k] = v.join('=')
  }
  return cookies
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  let token: string | null = null

  // 1. Check Authorization header
  const authHeader = req.headers.authorization
  if (authHeader?.startsWith('Bearer ')) {
    token = authHeader.slice(7) || null
  }

  // 2. Fallback: check HttpOnly cookie from Lambda@Edge auth
  if (!token && req.headers.cookie) {
    const cookies = parseCookies(req.headers.cookie)
    const cookieName = process.env.AUTH_COOKIE_NAME || 'reposwarm-ui-auth'
    token = cookies[cookieName] || null
    if (token && crossOriginCookieWrite(req)) {
      logger.warn({ requestId: requestIdOf(req) }, 'Cross-origin cookie write refused')
      res.status(403).json({ error: 'Cross-origin request refused' })
      return
    }
  }

  if (!token) {
    res.status(401).json({ error: 'Missing or invalid Authorization header' })
    return
  }

  // Try Cognito JWT first (only if configured with an app client, see assertAuthConfig)
  if (config.cognitoUserPoolId && config.cognitoClientId) {
    try {
      const payload = await getVerifier().verify(token)
      req.user = {
        sub: payload.sub,
        email: payload.email as string | undefined,
        type: 'cognito'
      }
      return next()
    } catch (err) {
      logger.debug({ err: scrub(String(err), req), requestId: requestIdOf(req) }, 'Cognito JWT verification failed')
    }
  }

  // Try static bearer token
  const bearerToken = getBearerToken()
  if (tokenMatches(token, bearerToken)) {
    req.user = { sub: 'api-token', type: 'm2m' }
    return next()
  }

  // Try DynamoDB-stored API tokens
  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex')
    const apiToken = await dynamodb.getApiTokenByHash(tokenHash)
    if (apiToken) {
      req.user = { sub: `token:${apiToken.id}`, type: 'm2m' }
      return next()
    }
  } catch (err) {
    logger.debug({ err: scrub(String(err), req), requestId: requestIdOf(req) }, 'DynamoDB token lookup failed')
  }

  logger.warn({ requestId: requestIdOf(req) }, 'Authentication failed: invalid token')
  res.status(401).json({ error: 'Invalid or expired token' })
}

export function resetVerifier() {
  cognitoVerifier = null
}
