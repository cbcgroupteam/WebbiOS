import { Hono } from 'hono'
import { getDb } from '../../db'
import { wbApiKeys } from '@webbios/db/src/schema'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'
import { eq, desc, count } from 'drizzle-orm'
import { ulid } from 'ulid'
import { logAuditAction } from '../../utils/auditLogger'
import {
  generateCryptoRandomToken,
  resolveCallerPermissionContext,
  verifyCallerHoldsPermissionSlugs,
} from '../../foundation/account-permissions'

type Bindings = {
  DB: D1Database
  JWT_SECRET: string
}

const apiKeysApp = new Hono<{ Bindings: Bindings }>()

apiKeysApp.use('*', authMiddleware)

async function hashSecret(secret: string): Promise<string> {
  const msgUint8 = new TextEncoder().encode(secret)
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgUint8)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')
}

apiKeysApp.get('/', checkPermission('api_keys:view'), async (c) => {
  const db = getDb(c.env.DB)
  const url = new URL(c.req.url)
  const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1)
  const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') || '20', 10) || 20))
  const offset = (page - 1) * limit

  // Explicitly omit secretHash from list responses
  const keys = await db
    .select({
      id: wbApiKeys.id,
      name: wbApiKeys.name,
      secretPrefix: wbApiKeys.secretPrefix,
      scopes: wbApiKeys.scopes,
      status: wbApiKeys.status,
      expiresAt: wbApiKeys.expiresAt,
      lastUsedAt: wbApiKeys.lastUsedAt,
      createdBy: wbApiKeys.createdBy,
      createdAt: wbApiKeys.createdAt,
    })
    .from(wbApiKeys)
    .orderBy(desc(wbApiKeys.createdAt))
    .limit(limit)
    .offset(offset)

  const totalRes = await db.select({ value: count() }).from(wbApiKeys)
  const total = Number(totalRes[0]?.value ?? 0)
  const nowMs = Date.now()
  const enriched = keys.map((k) => {
    const expMs = k.expiresAt ? Date.parse(k.expiresAt) : NaN
    const effectiveStatus =
      k.status === 'active' && Number.isFinite(expMs) && expMs <= nowMs ? 'expired' : k.status
    return { ...k, status: effectiveStatus }
  })

  return c.json({ data: enriched, meta: { total, page, limit } })
})

apiKeysApp.post('/', checkPermission('api_keys:manage'), async (c) => {
  const caller = await resolveCallerPermissionContext(c)
  if (!caller.actorId || !caller.isHuman) {
    return c.json({ success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Creating API keys requires an authenticated user session.' }, 403)
  }

  const db = getDb(c.env.DB)
  const body = await c.req.json()

  const name = typeof body.name === 'string' ? body.name.trim() : ''
  if (!name) {
    return c.json({ success: false, error_code: 'INVALID_NAME', error: 'API key name is required.' }, 400)
  }

  const rawScopes: unknown[] = Array.isArray(body.scopes) ? body.scopes : []
  const scopes = Array.from(
    new Set(rawScopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim()))
  )
  if (scopes.length === 0) {
    return c.json({ success: false, error_code: 'SCOPES_REQUIRED', error: 'At least one permission scope is required.' }, 400)
  }
  if (scopes.includes('*')) {
    return c.json({ success: false, error_code: 'WILDCARD_SCOPE_FORBIDDEN', error: 'Full-access wildcard scope is not allowed.' }, 400)
  }

  const scopeCheck = await verifyCallerHoldsPermissionSlugs(c.env.DB, caller, scopes)
  if (!scopeCheck.ok) {
    return c.json(
      {
        success: false,
        error_code: 'FORBIDDEN_PERMISSION_GRANT',
        error: 'Cannot create an API key with permissions that you do not hold.',
        missingPermissions: scopeCheck.missingSlugs,
      },
      403
    )
  }

  let expiresAt: string | null = null
  if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== '') {
    const rawExp = String(body.expiresAt).trim()
    const parsedMs = Date.parse(rawExp)
    if (!Number.isFinite(parsedMs) || parsedMs <= Date.now()) {
      return c.json({ success: false, error_code: 'INVALID_EXPIRY', error: 'Expiration date must be a valid future timestamp.' }, 400)
    }
    expiresAt = new Date(parsedMs).toISOString()
  }

  const id = ulid()
  const rawSecret = `wb_sk_${generateCryptoRandomToken(36)}`
  const secretPrefix = rawSecret.substring(0, 14)
  const secretHash = await hashSecret(rawSecret)
  const createdAt = new Date().toISOString()

  const newKey = {
    id,
    name,
    secretHash,
    secretPrefix,
    scopes,
    status: 'active',
    expiresAt,
    createdBy: caller.actorId,
    createdAt,
  }

  try {
    await db.insert(wbApiKeys).values(newKey)

    await logAuditAction(c, {
      userId: caller.actorId,
      action: 'create',
      resourceType: 'api_key',
      resourceId: id,
      resourceTitle: name,
      changes: { scopes, expiresAt },
    })

    // Return rawSecret ONLY ONCE; never return secretHash
    const { secretHash: _, ...keyData } = newKey
    return c.json({ success: true, data: { ...keyData, rawSecret } })
  } catch (err: any) {
    console.error('Failed to update API key:', err)
    return c.json({ success: false, error: 'Failed to process API key request' }, 500)
  }
})

apiKeysApp.post('/:id/revoke', checkPermission('api_keys:manage'), async (c) => {
  const caller = await resolveCallerPermissionContext(c)
  const db = getDb(c.env.DB)
  const id = c.req.param('id')

  const existing = await db.select({ id: wbApiKeys.id, name: wbApiKeys.name }).from(wbApiKeys).where(eq(wbApiKeys.id, id)).limit(1)
  if (existing.length === 0) {
    return c.json({ success: false, error: 'API key not found' }, 404)
  }

  await db.update(wbApiKeys).set({ status: 'revoked' }).where(eq(wbApiKeys.id, id))
  await logAuditAction(c, {
    userId: caller.actorId ?? undefined,
    action: 'revoke',
    resourceType: 'api_key',
    resourceId: id,
    resourceTitle: existing[0].name,
  })
  return c.json({ success: true })
})

apiKeysApp.delete('/:id', checkPermission('api_keys:manage'), async (c) => {
  const caller = await resolveCallerPermissionContext(c)
  const db = getDb(c.env.DB)
  const id = c.req.param('id')

  const existing = await db.select({ id: wbApiKeys.id, name: wbApiKeys.name }).from(wbApiKeys).where(eq(wbApiKeys.id, id)).limit(1)
  if (existing.length === 0) {
    return c.json({ success: false, error: 'API key not found' }, 404)
  }

  try {
    await db.delete(wbApiKeys).where(eq(wbApiKeys.id, id))

    await logAuditAction(c, {
      userId: caller.actorId ?? undefined,
      action: 'delete',
      resourceType: 'api_key',
      resourceId: id,
      resourceTitle: existing[0].name,
    })

    return c.json({ success: true })
  } catch (err: any) {
    console.error('Failed to update API key:', err)
    return c.json({ success: false, error: 'Failed to process API key request' }, 500)
  }
})

export default apiKeysApp
