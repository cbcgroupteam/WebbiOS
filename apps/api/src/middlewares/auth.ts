import { Context, Next } from 'hono'
import { verify } from 'hono/jwt'
import { getDb } from '../db'
import { wbApiKeys, wbRoles, wbSessions, wbUsers } from '@webbios/db/src/schema'
import { and, eq, gt } from 'drizzle-orm'
import { sha256Hex } from '../utils/crypto'

export async function authMiddleware(c: Context, next: Next) {
  const authHeader = c.req.header('Authorization')

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ error: 'Unauthorized: Missing or invalid token' }, 401)
  }

  const token = authHeader.slice(7).trim()
  if (!token) {
    return c.json({ error: 'Unauthorized: Missing or invalid token' }, 401)
  }

  // 1. API Key authentication (fail-closed, status + expiration + scope verified in D1)
  if (token.startsWith('wb_sk_')) {
    if (!c.env?.DB) {
      return c.json({ error: 'Unauthorized: Authentication storage unavailable' }, 500)
    }

    try {
      const secretHash = await sha256Hex(token)
      const db = getDb(c.env.DB)
      const records = await db
        .select({
          id: wbApiKeys.id,
          scopes: wbApiKeys.scopes,
          status: wbApiKeys.status,
          expiresAt: wbApiKeys.expiresAt,
        })
        .from(wbApiKeys)
        .where(and(eq(wbApiKeys.secretHash, secretHash), eq(wbApiKeys.status, 'active')))
        .limit(1)

      const keyRecord = records[0]
      if (!keyRecord) {
        return c.json({ error: 'Unauthorized: Invalid or revoked API key' }, 401)
      }

      if (keyRecord.expiresAt && new Date(keyRecord.expiresAt) <= new Date()) {
        return c.json({ error: 'Unauthorized: API key expired' }, 401)
      }

      let scopes: string[] = []
      try {
        const parsed = typeof keyRecord.scopes === 'string' ? JSON.parse(keyRecord.scopes) : keyRecord.scopes
        if (!Array.isArray(parsed)) {
          return c.json({ error: 'Unauthorized: Malformed API key scopes' }, 401)
        }
        scopes = parsed.filter((s): s is string => typeof s === 'string')
      } catch {
        return c.json({ error: 'Unauthorized: Malformed API key scopes' }, 401)
      }

      c.set('user', {
        sub: keyRecord.id,
        role: 'api_client',
        authType: 'api_key',
        scopes,
      })
      return await next()
    } catch {
      return c.json({ error: 'Unauthorized: API key verification failed' }, 401)
    }
  }

  // 2. JWT authentication (strict fail-closed: no default secret, no decode fallback)
  const secret = c.env?.JWT_SECRET
  if (!secret || typeof secret !== 'string' || secret.trim().length === 0) {
    return c.json({ error: 'Authentication service misconfigured' }, 500)
  }

  let payload: Record<string, any>
  try {
    payload = (await verify(token, secret, 'HS256')) as Record<string, any>
  } catch {
    return c.json({ error: 'Unauthorized: Invalid or expired token' }, 401)
  }

  const nowSec = Math.floor(Date.now() / 1000)
  if (!payload || typeof payload.sub !== 'string' || !payload.sub || typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    return c.json({ error: 'Unauthorized: Invalid or expired token' }, 401)
  }

  // 3. Verify active user & non-revoked session in Core D1
  if (!c.env?.DB) {
    return c.json({ error: 'Authentication service misconfigured' }, 500)
  }

  try {
    const db = getDb(c.env.DB)
    const userRecords = await db
      .select({
        id: wbUsers.id,
        status: wbUsers.status,
        roleSlug: wbRoles.slug,
      })
      .from(wbUsers)
      .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
      .where(eq(wbUsers.id, payload.sub))
      .limit(1)

    const user = userRecords[0]
    if (!user || user.status !== 'active') {
      return c.json({ error: 'Unauthorized: Account inactive or revoked' }, 401)
    }

    const nowIso = new Date().toISOString()
    if (typeof payload.sid === 'string' && payload.sid.length > 0) {
      const sessionRecords = await db
        .select({ id: wbSessions.id })
        .from(wbSessions)
        .where(
          and(
            eq(wbSessions.id, payload.sid),
            eq(wbSessions.userId, user.id),
            gt(wbSessions.expiresAt, nowIso)
          )
        )
        .limit(1)

      if (sessionRecords.length === 0) {
        return c.json({ error: 'Unauthorized: Session revoked or expired' }, 401)
      }
    } else {
      // Legacy JWT without sid: require at least one active non-expired session for the user
      const activeSessions = await db
        .select({ id: wbSessions.id })
        .from(wbSessions)
        .where(and(eq(wbSessions.userId, user.id), gt(wbSessions.expiresAt, nowIso)))
        .limit(1)

      if (activeSessions.length === 0) {
        return c.json({ error: 'Unauthorized: No active session' }, 401)
      }
    }

    c.set('user', {
      ...payload,
      sub: user.id,
      role: user.roleSlug || null,
      authType: 'jwt',
    })
  } catch {
    return c.json({ error: 'Unauthorized: Session verification failed' }, 401)
  }

  await next()
}
