import { Hono } from 'hono'
import { Env } from '../../bindings'
import { getDb } from '../../db'
import { wbLanguages, wbPermissions, wbRolePermissions, wbUserPermissions, wbSettings, wbUsers } from '@webbios/db/src/schema'
import { eq } from 'drizzle-orm'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'
import { createBodyLimitMiddleware } from '../../middlewares/body-limit'
import { logAuditAction } from '../../utils/auditLogger'
import { sha256HexString } from '../../foundation/delegation-jwt'
import {
  DOMAIN_GUIDANCE_SEEN_PREFIX,
  canonicalJsonSerialize,
  isAccountScopedWorkersDevSuffix,
  isReservedSettingKey,
} from '../../foundation/registry-repo'

const MAX_SETTINGS_BODY_BYTES = 64 * 1024
const MAX_SETTINGS_KEYS = 50
const MAX_SETTING_VALUE_BYTES = 16 * 1024
const SAFE_SETTING_KEY_RE = /^[a-zA-Z][a-zA-Z0-9._-]{0,95}$/
const FINGERPRINT_RE = /^[a-f0-9]{16,64}$/
const SAFE_USER_SUB_RE = /^[a-zA-Z0-9._:-]{1,128}$/

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
} as const

export interface DomainCapabilityItem {
  id: string
  status: 'available' | 'requires_custom_domain' | 'unavailable_in_current_release' | 'not_ratified_blocked'
  label: string
}

async function resolveCallerPermissions(
  c: any
): Promise<{ canViewDomains: boolean; canManageDomains: boolean }> {
  const principal = c.get('user')
  if (!principal) return { canViewDomains: false, canManageDomains: false }
  const isHumanJwt = principal.authType === 'jwt' && typeof principal.sid === 'string' && principal.sid.trim().length > 0

  if (principal.authType === 'api_key') {
    const scopes = Array.isArray(principal.scopes) ? principal.scopes : []
    return {
      canViewDomains: scopes.includes('settings:view'),
      canManageDomains: false, // Domain mutations strictly require verified human JWT sessions
    }
  }

  if (principal.role === 'owner') {
    return { canViewDomains: true, canManageDomains: isHumanJwt }
  }

  const db = getDb(c.env.DB)
  const roleRows = await db
    .select({ slug: wbPermissions.slug })
    .from(wbUsers)
    .innerJoin(wbRolePermissions, eq(wbUsers.roleId, wbRolePermissions.roleId))
    .innerJoin(wbPermissions, eq(wbRolePermissions.permissionId, wbPermissions.id))
    .where(eq(wbUsers.id, principal.sub))

  const directRows = await db
    .select({ slug: wbPermissions.slug })
    .from(wbUserPermissions)
    .innerJoin(wbPermissions, eq(wbUserPermissions.permissionId, wbPermissions.id))
    .where(eq(wbUserPermissions.userId, principal.sub))

  const permSet = new Set([...roleRows.map((r) => r.slug), ...directRows.map((r) => r.slug)])
  return {
    canViewDomains: permSet.has('settings:view') || permSet.has('settings:edit'),
    canManageDomains: isHumanJwt && permSet.has('settings:edit'),
  }
}

async function buildDomainStatusCore(env: Env) {
  const instanceId = (env.CORE_INSTANCE_ID || '').trim() || null
  const rawMode = (env.CORE_DOMAIN_MODE || 'free_domain').trim()
  const domainMode: 'free_domain' | 'custom_domain' = rawMode === 'custom_domain' ? 'custom_domain' : 'free_domain'
  const rawReadiness = (env.CORE_DOMAIN_READINESS || (domainMode === 'free_domain' ? 'verified' : 'pending')).trim()
  const readinessStatus: 'verified' | 'pending' | 'failed' =
    rawReadiness === 'verified' || rawReadiness === 'pending' || rawReadiness === 'failed'
      ? rawReadiness
      : 'pending'
  // Account-scoped Free Domain App transport (ADR-TRANSPORT-001 v1.1.0)
  const freeDomainAppTransportReady =
    domainMode === 'free_domain' && isAccountScopedWorkersDevSuffix(env.GATEWAY_ALLOWED_ZONE_SUFFIX)
  const transportProfile: 'custom_domain' | 'basic_t2' =
    domainMode === 'custom_domain' && readinessStatus === 'verified' ? 'custom_domain' : 'basic_t2'

  const capabilities: DomainCapabilityItem[] = [
    { id: 'core_admin', status: 'available', label: 'Core Admin Dashboard & RBAC' },
    { id: 'core_api', status: 'available', label: 'Core API & Signed Update Planning' },
    {
      id: 'app_custom_domain_transport',
      status: transportProfile === 'custom_domain' ? 'available' : 'requires_custom_domain',
      label: 'Registry-Driven Per-App Custom Domain Gateway',
    },
    {
      id: 'domainless_app_transport',
      status: freeDomainAppTransportReady ? 'available' : 'unavailable_in_current_release',
      label: 'Account-Scoped Free Domain App Transport (workers.dev)',
    },
    {
      id: 'domain_connect_flow',
      status: 'unavailable_in_current_release',
      label: 'Self-Service Custom Domain Connect Flow',
    },
  ]

  const fingerprintInput = canonicalJsonSerialize({
    instanceId,
    domainMode,
    readinessStatus,
    transportProfile,
    capabilities: capabilities.map((cap) => ({ id: cap.id, status: cap.status })),
  })
  const capabilitiesFingerprint = (await sha256HexString(fingerprintInput)).slice(0, 32)

  return {
    instanceId,
    domainMode,
    readinessStatus,
    transportProfile,
    adminOrigin: (env.CORE_ADMIN_ORIGIN || '').trim() || null,
    apiOrigin: (env.CORE_API_ORIGIN || '').trim() || null,
    planNotice: 'cloudflare_free_plan_distinct_from_free_hostname' as const,
    capabilities,
    capabilitiesFingerprint,
  }
}

const settingsApp = new Hono<{ Bindings: Env }>()

settingsApp.use('*', authMiddleware)

// Scoped read-only domain mode, verified capabilities, RBAC flags, and caller-only dismissal state (R2-IR-03)
settingsApp.get('/domain-status', async (c) => {
  const principal = c.get('user')
  if (!principal || typeof principal.sub !== 'string' || !SAFE_USER_SUB_RE.test(principal.sub)) {
    return c.json({ success: false, error: 'Unauthorized' }, 401, NO_STORE_HEADERS)
  }

  try {
    const core = await buildDomainStatusCore(c.env)
    const { canViewDomains, canManageDomains } = await resolveCallerPermissions(c)
    const isHumanJwt = principal.authType === 'jwt' && typeof principal.sid === 'string' && principal.sid.trim().length > 0

    let dismissed = false
    let dismissedAt: string | null = null
    if (isHumanJwt) {
      const seenKey = `${DOMAIN_GUIDANCE_SEEN_PREFIX}${principal.sub}`
      const row = (await c.env.DB.prepare(`SELECT value FROM wb_settings WHERE key = ?1 LIMIT 1`)
        .bind(seenKey)
        .first()) as { value: unknown } | null
      if (row) {
        try {
          const parsed = (typeof row.value === 'string' ? JSON.parse(row.value) : row.value) as {
            capabilitiesFingerprint?: string
            dismissedAt?: string
          }
          if (parsed && parsed.capabilitiesFingerprint === core.capabilitiesFingerprint) {
            dismissed = true
            dismissedAt = typeof parsed.dismissedAt === 'string' ? parsed.dismissedAt : null
          }
        } catch {
          dismissed = false
        }
      }
    }

    const shouldShowBanner =
      isHumanJwt &&
      ((core.domainMode === 'free_domain' && !dismissed) ||
        (core.domainMode === 'custom_domain' && core.readinessStatus !== 'verified'))

    return c.json(
      {
        success: true,
        data: {
          ...core,
          canViewDomains,
          canManageDomains,
          dismissed,
          dismissedAt,
          shouldShowBanner,
          dismissible: core.domainMode === 'free_domain',
        },
      },
      200,
      NO_STORE_HEADERS
    )
  } catch {
    return c.json({ success: false, error: 'Failed to load domain status' }, 500, NO_STORE_HEADERS)
  }
})

// Idempotent caller-scoped dismissal of first-login Free Domain Mode guidance (human JWT only, R2-IR-03)
settingsApp.post(
  '/domain-guidance/dismiss',
  createBodyLimitMiddleware({
    maxBytes: 1024,
    mode: 'json',
    maxJsonDepth: 2,
    requireNonEmptyJson: true,
  }),
  async (c) => {
    const principal = c.get('user')
    const isHumanJwt =
      principal &&
      principal.authType === 'jwt' &&
      typeof principal.sid === 'string' &&
      principal.sid.trim().length > 0 &&
      typeof principal.sub === 'string' &&
      SAFE_USER_SUB_RE.test(principal.sub)

    if (!isHumanJwt) {
      return c.json(
        {
          success: false,
          error_code: 'HUMAN_SESSION_REQUIRED',
          error: 'Only authenticated human sessions may dismiss domain onboarding guidance.',
        },
        403,
        NO_STORE_HEADERS
      )
    }

    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' }, 400, NO_STORE_HEADERS)
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ success: false, error_code: 'INVALID_PAYLOAD', error: 'Body must be a JSON object' }, 400, NO_STORE_HEADERS)
    }
    const keys = Object.keys(body as Record<string, unknown>)
    if (keys.length !== 1 || keys[0] !== 'capabilitiesFingerprint') {
      return c.json(
        { success: false, error_code: 'UNKNOWN_FIELDS', error: 'Body must contain only capabilitiesFingerprint' },
        400,
        NO_STORE_HEADERS
      )
    }
    const rawFp = (body as Record<string, unknown>).capabilitiesFingerprint
    if (typeof rawFp !== 'string' || !FINGERPRINT_RE.test(rawFp.trim())) {
      return c.json(
        { success: false, error_code: 'INVALID_FINGERPRINT', error: 'Invalid capabilitiesFingerprint format' },
        400,
        NO_STORE_HEADERS
      )
    }

    const core = await buildDomainStatusCore(c.env)
    if (rawFp.trim() !== core.capabilitiesFingerprint) {
      return c.json(
        {
          success: false,
          error_code: 'CAPABILITIES_FINGERPRINT_MISMATCH',
          error: 'Domain capabilities have changed; refresh status before dismissing.',
          currentFingerprint: core.capabilitiesFingerprint,
        },
        409,
        NO_STORE_HEADERS
      )
    }

    const seenKey = `${DOMAIN_GUIDANCE_SEEN_PREFIX}${principal.sub}`
    const nowIso = new Date().toISOString()
    const payload = JSON.stringify({
      instanceId: core.instanceId,
      userId: principal.sub,
      capabilitiesFingerprint: core.capabilitiesFingerprint,
      dismissedAt: nowIso,
    })

    await c.env.DB.prepare(
      `INSERT INTO wb_settings (key, value, group_name, created_at, updated_at)
       VALUES (?1, ?2, 'ui', ?3, ?3)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
      .bind(seenKey, payload, nowIso)
      .run()

    return c.json(
      {
        success: true,
        dismissed: true,
        capabilitiesFingerprint: core.capabilitiesFingerprint,
        dismissedAt: nowIso,
      },
      200,
      NO_STORE_HEADERS
    )
  }
)

// Get non-reserved settings list (filters out internal runtime, per-user dismissal, executor, and credential prefixes)
settingsApp.get('/', checkPermission('settings:view'), async (c) => {
  const db = getDb(c.env.DB)
  const group = c.req.query('group')

  try {
    const query = group
      ? db.select().from(wbSettings).where(eq(wbSettings.groupName, group))
      : db.select().from(wbSettings)

    const settings = await query.all()
    const result: Record<string, unknown> = {}
    for (const s of settings) {
      if (isReservedSettingKey(s.key)) continue
      result[s.key] = s.value
    }

    return c.json({ success: true, data: result }, 200, NO_STORE_HEADERS)
  } catch {
    return c.json({ success: false, error: 'Failed to load settings' }, 500, NO_STORE_HEADERS)
  }
})

// Atomic validated upsert (validates ALL keys & rejects reserved prefixes BEFORE any DB write, R2-IR-03)
settingsApp.put(
  '/',
  checkPermission('settings:edit'),
  createBodyLimitMiddleware({
    maxBytes: MAX_SETTINGS_BODY_BYTES,
    mode: 'json',
    maxJsonDepth: 4,
    requireNonEmptyJson: true,
  }),
  async (c) => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' }, 400, NO_STORE_HEADERS)
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ success: false, error_code: 'INVALID_SETTINGS_PAYLOAD', error: 'Body must be a JSON object' }, 400, NO_STORE_HEADERS)
    }

    const entries = Object.entries(body as Record<string, unknown>)
    if (entries.length === 0) {
      return c.json({ success: true }, 200, NO_STORE_HEADERS)
    }
    if (entries.length > MAX_SETTINGS_KEYS) {
      return c.json(
        { success: false, error_code: 'TOO_MANY_SETTINGS_KEYS', error: `Maximum ${MAX_SETTINGS_KEYS} keys allowed per request` },
        400,
        NO_STORE_HEADERS
      )
    }

    const validated: Array<{ key: string; serializedValue: string; groupName: string }> = []
    for (const [rawKey, val] of entries) {
      if (!SAFE_SETTING_KEY_RE.test(rawKey) || rawKey.includes('..')) {
        return c.json(
          { success: false, error_code: 'INVALID_SETTING_KEY', error: `Invalid setting key: "${rawKey}"` },
          400,
          NO_STORE_HEADERS
        )
      }
      if (isReservedSettingKey(rawKey)) {
        return c.json(
          {
            success: false,
            error_code: 'RESERVED_SETTING_KEY_FORBIDDEN',
            error: `Setting key "${rawKey}" belongs to a reserved internal namespace and cannot be modified via generic settings API.`,
          },
          403,
          NO_STORE_HEADERS
        )
      }
      // K16(a): Do not allow settings API to overwrite system.cdn_url while PUBLIC_STORAGE is bound
      if (rawKey === 'system.cdn_url' && c.env.PUBLIC_STORAGE) {
        return c.json(
          {
            success: false,
            error_code: 'CDN_URL_MANAGED_BY_STORAGE',
            error: 'Public image address is managed by image storage while storage is on.',
          },
          409,
          NO_STORE_HEADERS
        )
      }
      let serializedValue: string
      try {
        serializedValue = JSON.stringify(val === undefined ? null : val)
      } catch {
        return c.json(
          { success: false, error_code: 'INVALID_SETTING_VALUE', error: `Setting value for "${rawKey}" is not JSON-serializable` },
          400,
          NO_STORE_HEADERS
        )
      }
      if (new TextEncoder().encode(serializedValue).byteLength > MAX_SETTING_VALUE_BYTES) {
        return c.json(
          { success: false, error_code: 'SETTING_VALUE_TOO_LARGE', error: `Setting value for "${rawKey}" exceeds size limit` },
          400,
          NO_STORE_HEADERS
        )
      }
      validated.push({
        key: rawKey,
        serializedValue,
        groupName: rawKey.split('.')[0] || 'general',
      })
    }

    try {
      const nowIso = new Date().toISOString()
      const stmts = validated.map((item) =>
        c.env.DB.prepare(
          `INSERT INTO wb_settings (key, value, group_name, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?4)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        ).bind(item.key, item.serializedValue, item.groupName, nowIso)
      )
      await c.env.DB.batch(stmts)
      await logAuditAction(c, {
        action: 'update',
        resourceType: 'setting',
        resourceTitle: validated.map((item) => item.key).join(', '),
        changes: { keys: validated.map((item) => item.key), updatedCount: validated.length },
      })
      return c.json({ success: true, message: 'Settings updated successfully', updatedCount: validated.length }, 200, NO_STORE_HEADERS)
    } catch {
      return c.json({ success: false, error: 'Failed to persist settings' }, 500, NO_STORE_HEADERS)
    }
  }
)

// Legacy Platform Wiki deploy status proxy is disabled fail-closed
settingsApp.get('/wiki-deploy-status/:jobId', checkPermission('settings:view'), (c) => {
  return c.json(
    {
      success: false,
      deferred: true,
      error_code: 'LEGACY_ENDPOINT_DISABLED',
      error: 'Legacy Wiki deployment status polling is disabled fail-closed.',
    },
    503,
    NO_STORE_HEADERS
  )
})

// Get active system languages
settingsApp.get('/languages', checkPermission('dashboard:view'), async (c) => {
  const db = getDb(c.env.DB)
  try {
    const languages = await db.select().from(wbLanguages).where(eq(wbLanguages.isActive, true)).all()
    return c.json({ success: true, data: languages }, 200, NO_STORE_HEADERS)
  } catch {
    return c.json({ success: false, error: 'Failed to load languages' }, 500, NO_STORE_HEADERS)
  }
})

export default settingsApp
