import { Hono } from 'hono'
import { ulid } from 'ulid'
import { getDb } from '../db'
import { wbMedia, wbSettings } from '@webbios/db/src/schema'
import { and, eq, inArray, ne } from 'drizzle-orm'
import { Env } from '../bindings'
import { getObservedCoreState, verifyAdminMutationOrigin } from '../foundation/registry-repo'
import { createBodyLimitMiddleware } from '../middlewares/body-limit'
import { hashPassword, sha256Hex, timingSafeEqualStrings } from '../utils/crypto'
import { ensureDefaultRolesAndPermissionsSeeded } from '../foundation/account-permissions'

declare const __WEBBIOS_CORE_BUILD_LABEL__: string | undefined
const CORE_API_BUILD_LABEL =
  typeof __WEBBIOS_CORE_BUILD_LABEL__ === 'string' && __WEBBIOS_CORE_BUILD_LABEL__.trim()
    ? __WEBBIOS_CORE_BUILD_LABEL__.trim()
    : '1.0.0-rc.6'

const RESERVED_PUBLIC_FOLDERS = new Set([
  'webbios-apps',
  'webbios-themes',
  'private',
  'backups',
  'system',
  'folders',
  'internal',
])

const SAFE_INLINE_MEDIA_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'video/mp4',
  'video/webm',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
])

const PUBLIC_ASSET_FOLDERS = new Set(['public'])

const PUBLIC_MEDIA_SETTING_KEYS = ['site.logo', 'site.favicon']

function normalizeMediaSettingPath(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  let val = raw.trim()
  if (val.startsWith('"') && val.endsWith('"')) {
    try {
      const parsed = JSON.parse(val)
      if (typeof parsed === 'string') val = parsed.trim()
    } catch {
      // keep raw
    }
  }
  return val.replace(/^\/+/, '')
}

export function isExplicitlyPublicMedia(
  folder: string,
  objectKey: string,
  publicSettingValues: string[]
): boolean {
  if (PUBLIC_ASSET_FOLDERS.has(folder.toLowerCase())) {
    return true
  }
  return publicSettingValues.some((v) => {
    const normalized = normalizeMediaSettingPath(v)
    return normalized.length > 0 && normalized === objectKey
  })
}

/**
 * F-R5-04 PA-B strict public media authorization:
 * Requires BOTH explicit `visibility === 'public'` on the authoritative `wb_media` row
 * AND matching the existing explicit public asset policy (`Public/` folder or `site.logo` / `site.favicon`).
 * Denies `'private'`, `null`, missing, or any unknown visibility value fail-closed (zero fallback).
 */
export function isAuthorizedPublicMediaRecord(
  media: { visibility?: unknown } | null | undefined,
  folder: string,
  objectKey: string,
  publicSettingValues: string[]
): boolean {
  if (!media || media.visibility !== 'public') {
    return false
  }
  return isExplicitlyPublicMedia(folder, objectKey, publicSettingValues)
}

export function isValidPublicMediaKey(folder: string, file: string): boolean {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(folder)) return false
  if (RESERVED_PUBLIC_FOLDERS.has(folder.toLowerCase())) return false
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(file)) return false
  if (file.includes('..') || file.startsWith('.')) return false
  return true
}

function normalizeConfiguredOrigin(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null
    if (parsed.pathname !== '/' && parsed.pathname !== '') return null
    const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) return null
    return parsed.origin
  } catch {
    return null
  }
}

const publicApp = new Hono<{ Bindings: Env }>()

const BOOTSTRAP_NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
} as const

/**
 * Single-use, fail-closed initial Owner bootstrap for fresh installations.
 *
 * Security invariants:
 * - Legacy `/setup-owner` remains permanently 403 disabled.
 * - Enforces bounded JSON body (`<= 4 KiB`) and strict `verifyAdminMutationOrigin` against `CORE_ADMIN_ORIGIN`.
 * - Fails closed 403 unless BOTH `OWNER_BOOTSTRAP_TOKEN_HASH` (64-hex SHA-256) AND a valid finite unexpired
 *   `OWNER_BOOTSTRAP_EXPIRES_AT` ISO timestamp are configured.
 * - Fails closed 403 if ANY user already exists in `wb_users` (existing instances always preserve identities).
 * - Atomically commits burn marker, owner role, and initial Owner user inside ONE `DB.batch(...)` transaction
 *   so transient D1 failures never permanently burn the token on a zero-user instance.
 */
publicApp.post(
  '/bootstrap-owner',
  createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', maxJsonDepth: 2, requireNonEmptyJson: true }),
  async (c) => {
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env?.CORE_ADMIN_ORIGIN, c.req.url)
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string }
      return c.json({ success: false, error_code: err.code, error: err.error }, err.status, BOOTSTRAP_NO_STORE_HEADERS)
    }
    const expectedHash = (c.env?.OWNER_BOOTSTRAP_TOKEN_HASH ?? '').trim().toLowerCase()
    if (!/^[a-f0-9]{64}$/.test(expectedHash)) {
      return c.json(
        { success: false, error_code: 'OWNER_BOOTSTRAP_DISABLED', error: 'Owner bootstrap is not enabled on this instance.' },
        403,
        BOOTSTRAP_NO_STORE_HEADERS
      )
    }
    const expiresAtRaw = (c.env?.OWNER_BOOTSTRAP_EXPIRES_AT ?? '').trim()
    if (!expiresAtRaw) {
      return c.json(
        { success: false, error_code: 'OWNER_BOOTSTRAP_EXPIRY_REQUIRED', error: 'Owner bootstrap requires a finite expiration timestamp.' },
        403,
        BOOTSTRAP_NO_STORE_HEADERS
      )
    }
    const expMs = Date.parse(expiresAtRaw)
    if (!Number.isFinite(expMs) || expMs <= Date.now()) {
      return c.json(
        { success: false, error_code: 'OWNER_BOOTSTRAP_EXPIRED', error: 'Owner bootstrap link has expired.' },
        403,
        BOOTSTRAP_NO_STORE_HEADERS
      )
    }
    if (!c.env?.DB) {
      return c.json(
        { success: false, error_code: 'DB_UNAVAILABLE', error: 'Database binding unavailable.' },
        503,
        BOOTSTRAP_NO_STORE_HEADERS
      )
    }

    let body: Record<string, unknown>
    try {
      const parsed = await c.req.json()
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return c.json({ success: false, error_code: 'INVALID_BODY', error: 'JSON object body required.' }, 400, BOOTSTRAP_NO_STORE_HEADERS)
      }
      body = parsed as Record<string, unknown>
    } catch {
      return c.json({ success: false, error_code: 'INVALID_JSON', error: 'Malformed JSON body.' }, 400, BOOTSTRAP_NO_STORE_HEADERS)
    }

    const bootstrapToken = typeof body.bootstrapToken === 'string' ? body.bootstrapToken.trim() : ''
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
    const password = typeof body.password === 'string' ? body.password : ''
    const firstName = typeof body.firstName === 'string' ? body.firstName.trim().slice(0, 64) : 'Owner'
    const lastName = typeof body.lastName === 'string' ? body.lastName.trim().slice(0, 64) : ''

    if (!bootstrapToken || bootstrapToken.length < 16 || bootstrapToken.length > 256) {
      return c.json({ success: false, error_code: 'INVALID_BOOTSTRAP_TOKEN', error: 'Valid bootstrap token is required.' }, 403, BOOTSTRAP_NO_STORE_HEADERS)
    }
    const providedHash = await sha256Hex(bootstrapToken)
    if (!timingSafeEqualStrings(providedHash, expectedHash)) {
      return c.json({ success: false, error_code: 'INVALID_BOOTSTRAP_TOKEN', error: 'Invalid bootstrap token.' }, 403, BOOTSTRAP_NO_STORE_HEADERS)
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
      return c.json({ success: false, error_code: 'INVALID_EMAIL', error: 'Please provide a valid email address.' }, 400, BOOTSTRAP_NO_STORE_HEADERS)
    }
    if (password.length < 10 || password.length > 128) {
      return c.json(
        { success: false, error_code: 'WEAK_PASSWORD', error: 'Password must be between 10 and 128 characters.' },
        400,
        BOOTSTRAP_NO_STORE_HEADERS
      )
    }

    const existingUsers = (await c.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM wb_users`).first()) as { cnt?: number } | null
    if (Number(existingUsers?.cnt ?? 0) > 0) {
      return c.json(
        { success: false, error_code: 'OWNER_ALREADY_EXISTS', error: 'An administrator account already exists on this instance.' },
        403,
        BOOTSTRAP_NO_STORE_HEADERS
      )
    }

    const nowIso = new Date().toISOString()
    const burnValue = JSON.stringify({ consumedAt: nowIso, nonce: ulid() })
    const fallbackRoleId = `role_${ulid()}`
    const userId = ulid()
    const passwordHash = await hashPassword(password)

    // Single atomic D1 batch transaction: burn marker + conditional owner role + initial user insert.
    // Any transient SQL failure rolls back the entire batch so the bootstrap token is never permanently burned on a 0-user DB.
    const batchRes = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO wb_settings (key, value, group_name, created_at, updated_at)
         SELECT 'security.owner_bootstrap.consumed_at', ?1, 'security', ?2, ?2
         WHERE NOT EXISTS (SELECT 1 FROM wb_users)
           AND NOT EXISTS (SELECT 1 FROM wb_settings WHERE key = 'security.owner_bootstrap.consumed_at')`
      ).bind(burnValue, nowIso),
      c.env.DB.prepare(
        `INSERT OR IGNORE INTO wb_roles (id, name, slug, description, is_system, created_at)
         SELECT ?1, 'Owner', 'owner', 'Instance owner role', 1, ?2
         WHERE NOT EXISTS (SELECT 1 FROM wb_roles WHERE slug = 'owner')
           AND EXISTS (SELECT 1 FROM wb_settings WHERE key = 'security.owner_bootstrap.consumed_at' AND value = ?3)`
      ).bind(fallbackRoleId, nowIso, burnValue),
      c.env.DB.prepare(
        `INSERT INTO wb_users (id, email, password_hash, first_name, last_name, role_id, status, created_at, updated_at)
         SELECT ?1, ?2, ?3, ?4, ?5,
                (SELECT id FROM wb_roles WHERE slug = 'owner' LIMIT 1),
                'active', ?6, ?6
         WHERE NOT EXISTS (SELECT 1 FROM wb_users)
           AND EXISTS (SELECT 1 FROM wb_settings WHERE key = 'security.owner_bootstrap.consumed_at' AND value = ?7)`
      ).bind(userId, email, passwordHash, firstName || 'Owner', lastName, nowIso, burnValue),
    ])

    const burnChanges = Number(batchRes[0]?.meta?.changes ?? 0)
    const userChanges = Number(batchRes[2]?.meta?.changes ?? 0)
    if (burnChanges !== 1) {
      const checkUsers = (await c.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM wb_users`).first()) as { cnt?: number } | null
      if (Number(checkUsers?.cnt ?? 0) > 0) {
        return c.json(
          { success: false, error_code: 'OWNER_ALREADY_EXISTS', error: 'An administrator account already exists on this instance.' },
          403,
          BOOTSTRAP_NO_STORE_HEADERS
        )
      }
      return c.json(
        { success: false, error_code: 'BOOTSTRAP_ALREADY_CONSUMED', error: 'Owner bootstrap token has already been used.' },
        409,
        BOOTSTRAP_NO_STORE_HEADERS
      )
    }
    if (userChanges !== 1) {
      return c.json(
        { success: false, error_code: 'OWNER_ALREADY_EXISTS', error: 'An administrator account already exists on this instance.' },
        403,
        BOOTSTRAP_NO_STORE_HEADERS
      )
    }

    await ensureDefaultRolesAndPermissionsSeeded(c.env.DB).catch((err) => {
      console.error('Failed to seed default roles and permissions:', err)
    })

    return c.json(
      {
        success: true,
        data: {
          userId,
          email,
          created: true,
        },
      },
      201,
      BOOTSTRAP_NO_STORE_HEADERS
    )
  }
)

/**
 * Non-secret informational instance metadata for Dashboard pre-auth cross-binding check (R2-IR-01).
 * NOTE: Same-origin Pages deployment boundary is the trust anchor; this unauthenticated endpoint
 * serves strictly as a defense-in-depth mismatch detector and never exposes secrets or tokens.
 */
publicApp.get('/instance-metadata', async (c) => {
  const securityHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'X-WebbiOS-Core-Build': CORE_API_BUILD_LABEL,
  } as const

  const instanceId = (c.env?.CORE_INSTANCE_ID || '').trim()
  const adminOrigin = normalizeConfiguredOrigin(c.env?.CORE_ADMIN_ORIGIN)
  const apiOrigin = normalizeConfiguredOrigin(c.env?.CORE_API_ORIGIN)
  if (!instanceId || !adminOrigin || !apiOrigin) {
    return new Response(
      JSON.stringify({
        configured: false,
        error_code: 'INSTANCE_METADATA_UNCONFIGURED',
        error: 'Instance runtime metadata is not configured on Core API.',
      }),
      { status: 503, headers: securityHeaders }
    )
  }

  const rawMode = (c.env?.CORE_DOMAIN_MODE || 'free_domain').trim()
  const domainMode: 'free_domain' | 'custom_domain' = rawMode === 'custom_domain' ? 'custom_domain' : 'free_domain'
  const rawReadiness = (c.env?.CORE_DOMAIN_READINESS || (domainMode === 'free_domain' ? 'verified' : 'pending')).trim()
  const domainReadiness: 'verified' | 'pending' | 'failed' =
    rawReadiness === 'verified' || rawReadiness === 'pending' || rawReadiness === 'failed'
      ? rawReadiness
      : 'pending'
  const transportProfile: 'custom_domain' | 'basic_t2' =
    domainMode === 'custom_domain' && domainReadiness === 'verified' ? 'custom_domain' : 'basic_t2'

  if (!c.env?.DB) {
    return new Response(
      JSON.stringify({
        configured: false,
        error_code: 'INSTANCE_METADATA_DB_UNAVAILABLE',
        recoveryRequired: true,
        versionState: 'db_error',
        error: 'Core API D1 binding is required to verify observed instance runtime state.',
      }),
      { status: 503, headers: securityHeaders }
    )
  }

  const observed = await getObservedCoreState(c.env.DB, c.env)

  const sha256HexRe = /^[a-f0-9]{64}$/
  if (observed.versionState === 'db_error' || observed.versionState === 'corrupt_state') {
    return new Response(
      JSON.stringify({
        configured: false,
        error_code: observed.errorCode || (observed.versionState === 'db_error' ? 'OBSERVED_CORE_DB_READ_FAILED' : 'OBSERVED_CORE_STATE_CORRUPT'),
        recoveryRequired: true,
        versionState: observed.versionState,
        error: 'Core API failed to verify persisted runtime state fail-closed.',
      }),
      { status: 503, headers: securityHeaders }
    )
  }
  if (observed.versionState === 'intermediate_mismatch') {
    let mismatchVersionState: 'updating' | 'intermediate_mismatch' = 'intermediate_mismatch'
    try {
      const activeCore = (await c.env.DB.prepare(
        `SELECT steps_json FROM wb_operation_journal
         WHERE operation_type = 'core_update'
           AND state IN ('locked_executing', 'verifying')
         ORDER BY created_at DESC LIMIT 1`
      ).first()) as { steps_json?: string } | null
      if (activeCore?.steps_json) {
        const parsedEnv = JSON.parse(activeCore.steps_json) as { claim?: { leaseExpiresAt?: string } }
        const leaseMs = parsedEnv?.claim?.leaseExpiresAt ? Date.parse(parsedEnv.claim.leaseExpiresAt) : NaN
        if (Number.isFinite(leaseMs) && leaseMs > Date.now()) {
          mismatchVersionState = 'updating'
        }
      }
    } catch {
      // Fail closed as intermediate_mismatch if active lease lookup fails
    }
    return new Response(
      JSON.stringify({
        configured: false,
        error_code: 'CORE_INTERMEDIATE_MISMATCH',
        recoveryRequired: true,
        instanceId,
        domainMode,
        adminOrigin,
        apiOrigin,
        apiBaseUrl: `${apiOrigin}/v1/admin`,
        versionState: mismatchVersionState,
        error: 'Core API reports an intermediate version mismatch between API and Dashboard components.',
      }),
      { status: 503, headers: securityHeaders }
    )
  }

  const hasCompleteAlignedMetadata = Boolean(
    observed.versionState === 'aligned' &&
      observed.coreReleaseVersion &&
      observed.apiVersion &&
      observed.dashboardVersion &&
      typeof observed.apiReleaseDigest === 'string' &&
      sha256HexRe.test(observed.apiReleaseDigest) &&
      typeof observed.dashboardReleaseDigest === 'string' &&
      sha256HexRe.test(observed.dashboardReleaseDigest) &&
      typeof observed.overlayConfigVersion === 'number' &&
      Number.isInteger(observed.overlayConfigVersion) &&
      observed.overlayConfigVersion >= 1 &&
      typeof observed.overlayDigest === 'string' &&
      sha256HexRe.test(observed.overlayDigest)
  )

  if (!hasCompleteAlignedMetadata) {
    return new Response(
      JSON.stringify({
        configured: false,
        error_code: 'INSTANCE_METADATA_INCOMPLETE',
        versionState: observed.versionState,
        error: 'Core API instance release and overlay metadata are incomplete or unverified.',
      }),
      { status: 503, headers: securityHeaders }
    )
  }

  return new Response(
    JSON.stringify({
      configured: true,
      schemaVersion: '1.0.0',
      instanceId,
      domainMode,
      domainReadiness,
      transportProfile,
      adminOrigin,
      apiOrigin,
      apiBaseUrl: `${apiOrigin}/v1/admin`,
      coreReleaseVersion: observed.coreReleaseVersion,
      apiVersion: observed.apiVersion,
      apiReleaseDigest: observed.apiReleaseDigest,
      dashboardVersion: observed.dashboardVersion,
      dashboardReleaseDigest: observed.dashboardReleaseDigest,
      overlayConfigVersion: observed.overlayConfigVersion,
      overlayDigest: observed.overlayDigest,
      versionState: 'aligned',
      trustBoundaryNote: 'informational-cross-binding-only',
    }),
    { status: 200, headers: securityHeaders }
  )
})

// Get public settings list (used for Login page, global Storefront)
publicApp.get('/settings', async (c) => {
  const db = getDb(c.env.DB)
  
  try {
    // Only expose safe keys
    const publicKeys = ['site.language', 'site.name', 'site.logo', 'site.favicon', 'site.maintenance', 'system.cdn_url']
    
    const settings = await db.select()
      .from(wbSettings)
      .where(inArray(wbSettings.key, publicKeys))
    
    // Format as object { "key": "value" }
    const result: Record<string, any> = {}
    for (const s of settings) {
      result[s.key] = s.value
    }
    
    return c.json({ success: true, data: result }, 200, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  } catch {
    return c.json({ success: false, error: 'Failed to load public settings' }, 500, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
  }
})

// Resolve Wiki URL by Document ID
publicApp.get('/wiki-resolve', async (c) => {
  const docId = c.req.query('id') || '';
  const langCode = c.req.query('lang') || 'vi';

  if (!docId) {
    return c.json({ success: false, error: 'Missing document ID' }, 400);
  }

  try {
    const result = await c.env.DB.prepare(`
      SELECT 
        target.slug as documentSlug, 
        f.slug as folderSlug
      FROM wiki_documents target
      JOIN wiki_documents origin ON origin.translation_group_id = target.translation_group_id
      JOIN wiki_folders f ON target.folder_id = f.id
      WHERE origin.id = ? AND target.language_code = ? AND target.visibility = 'public' AND target.status = 'published'
    `).bind(docId, langCode).first();

    if (!result) {
      return c.json({ success: false, error: 'Document not found' }, 404);
    }

    return c.json({ success: true, data: result });
  } catch {
    return c.json({ success: false, error: 'Failed to resolve public document' }, 500, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  }
});

// Get Wiki Public Data
publicApp.get('/wiki-data', async (c) => {
  const currentSlug = c.req.query('slug') || '';
  const requestedLang = c.req.query('lang') || '';
  
  try {
    let langCode = requestedLang;
    
    let defaultLang = 'vi';
    const settingsResult = await c.env.DB.prepare(
      `SELECT value FROM wb_settings WHERE key = 'site.language'`
    ).first();
    if (settingsResult && settingsResult.value) {
      try {
        defaultLang = JSON.parse(settingsResult.value as string);
      } catch (e) {
        defaultLang = String(settingsResult.value);
      }
    }

    // 1. Determine active language
    if (!langCode) {
      langCode = defaultLang;
    }

    // 2. Fetch available languages
    const { results: activeLanguages } = await c.env.DB.prepare(
      `SELECT code, name, native_name as nativeName FROM wb_languages WHERE is_active = 1`
    ).all();

    // 3. Fetch folders and process JSON translations
    const { results: folders } = await c.env.DB.prepare(
      `SELECT id, name, slug, position as 'order', translations FROM wiki_folders WHERE visibility = 'public' ORDER BY position ASC`
    ).all();

    const processedFolders = (folders || []).map(f => {
      let localizedName = f.name;
      if (f.translations) {
        try {
          const trans = JSON.parse(f.translations as string);
          if (trans[langCode]) {
            localizedName = trans[langCode];
          }
        } catch (e) {}
      }
      return {
        id: f.id,
        name: localizedName,
        slug: f.slug,
        order: f.order
      };
    });

    // 4. Fetch documents for the specific language
    const { results: documents } = await c.env.DB.prepare(
      `SELECT id, folder_id as folderId, title, slug, translation_group_id as translationGroupId, language_code as languageCode FROM wiki_documents WHERE visibility = 'public' AND status = 'published' AND language_code = ?`
    ).bind(langCode).all();

    // 5. Fetch current document and its translations
    let currentDocument = null;
    let documentTranslations: Record<string, unknown>[] = [];
    
    if (currentSlug) {
      currentDocument = await c.env.DB.prepare(
        `SELECT id, title, slug, content_html as contentHtml, updated_at as updatedAt, translation_group_id as translationGroupId, language_code as languageCode FROM wiki_documents WHERE visibility = 'public' AND status = 'published' AND slug = ? AND language_code = ?`
      ).bind(currentSlug, langCode).first();
      
      if (currentDocument && currentDocument.translationGroupId) {
        const { results: transList } = await c.env.DB.prepare(
          `SELECT language_code as languageCode, slug FROM wiki_documents WHERE translation_group_id = ? AND visibility = 'public' AND status = 'published'`
        ).bind(currentDocument.translationGroupId).all();
        documentTranslations = transList || [];
      }
    }

    return c.json({
      success: true,
      data: {
        folders: processedFolders,
        documents: documents || [],
        currentDocument: currentDocument || null,
        currentLanguage: langCode,
        defaultLanguage: defaultLang,
        availableLanguages: activeLanguages || [],
        documentTranslations: documentTranslations
      }
    });
  } catch {
    return c.json({ success: false, error: 'Failed to load public document data' }, 500, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  }
});

// Serve ONLY strictly public-authorized media files from R2 (F-R5-04 PA-B: visibility === 'public' AND explicit public asset policy)
publicApp.get('/:folder/:file', async (c) => {
  const folder = c.req.param('folder')
  const file = c.req.param('file')

  if (!isValidPublicMediaKey(folder, file)) {
    return new Response('Forbidden', {
      status: 403,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  }

  const objectKey = `${folder}/${file}`

  try {
    // 1. Verify the requested key is an existing non-folder record in wb_media (including authoritative visibility)
    const db = getDb(c.env.DB)
    const mediaRows = await db
      .select({
        id: wbMedia.id,
        filename: wbMedia.filename,
        mimeType: wbMedia.mimeType,
        visibility: wbMedia.visibility,
      })
      .from(wbMedia)
      .where(and(eq(wbMedia.r2Key, objectKey), ne(wbMedia.mimeType, 'folder')))
      .limit(1)

    if (mediaRows.length === 0) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }

    const media = mediaRows[0]

    // 2. F-R5-04 PA-B strict fail-closed visibility check (zero fallback for missing/null/unknown/private)
    if (media.visibility !== 'public') {
      return new Response('Forbidden', {
        status: 403,
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }

    // 3. Preserve existing explicit public asset policy (AND condition — never widens public policy)
    const settingRows = await db
      .select({ value: wbSettings.value })
      .from(wbSettings)
      .where(inArray(wbSettings.key, PUBLIC_MEDIA_SETTING_KEYS))

    const publicSettingValues = settingRows
      .map((r) => (typeof r.value === 'string' ? r.value : ''))
      .filter(Boolean)

    if (!isAuthorizedPublicMediaRecord(media, folder, objectKey, publicSettingValues)) {
      return new Response('Forbidden', {
        status: 403,
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }

    const object = await c.env.STORAGE.get(objectKey)

    if (object === null) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }

    const headers = new Headers()
    object.writeHttpMetadata(headers)
    headers.set('etag', object.httpEtag)
    headers.set('X-Content-Type-Options', 'nosniff')
    headers.set('Content-Security-Policy', "default-src 'none'; sandbox")

    const effectiveMime = (media.mimeType || headers.get('content-type') || 'application/octet-stream').toLowerCase()
    if (!SAFE_INLINE_MEDIA_TYPES.has(effectiveMime)) {
      const safeName = (media.filename || file).replace(/["\r\n\\]/g, '_')
      headers.set('Content-Type', 'application/octet-stream')
      headers.set('Content-Disposition', `attachment; filename="${safeName}"`)
    } else {
      headers.set('Content-Type', effectiveMime)
    }

    // Mutable public media MUST use no-store (never claim retroactive revocation of external caches/copies)
    headers.set('Cache-Control', 'no-store')
    headers.set('Pragma', 'no-cache')

    return new Response(object.body, { headers })
  } catch {
    return new Response('Error retrieving file', {
      status: 500,
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  }
})

export default publicApp
