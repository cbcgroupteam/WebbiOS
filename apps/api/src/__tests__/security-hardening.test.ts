import test from 'node:test'
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { sign } from 'hono/jwt'
import { authMiddleware } from '../middlewares/auth'
import { checkPermission } from '../middlewares/rbac'
import workerDefault, { resolveAllowedOrigin } from '../index'
import { sanitizeMediaFolder, validateMediaUpload, MAX_UPLOAD_BYTES } from '../routes/admin/media'
import { isValidPublicMediaKey } from '../routes/public'
import publicApp from '../routes/public'
import appsApp from '../routes/admin/apps'
import authApp from '../routes/admin/auth'
import { hashPassword, verifyPassword, timingSafeEqualStrings, sha256Hex } from '../utils/crypto'
import { encryptSecret, decryptSecret } from '../utils/encryption'

const TEST_SECRET = 'test-only-local-jwt-secret-32-chars-minimum'

/**
 * Lightweight in-memory D1 mock supporting Drizzle queries & raw SQL prepare()
 * without any remote bindings or filesystem side effects.
 */
function createMockD1(handlers: {
  onQuery: (sql: string, params: any[]) => any[]
  onExec?: (sql: string) => void
}) {
  const executedSql: string[] = []
  return {
    executedSql,
    prepare(sql: string) {
      let bound: any[] = []
      const stmt: any = {
        bind(...args: any[]) {
          bound = args
          return stmt
        },
        async all() {
          executedSql.push(sql)
          return { results: handlers.onQuery(sql, bound), success: true, meta: { changes: 1 } }
        },
        async raw() {
          executedSql.push(sql)
          const rows = handlers.onQuery(sql, bound)
          return rows.map((r: any) => Object.values(r))
        },
        async first() {
          executedSql.push(sql)
          const rows = handlers.onQuery(sql, bound)
          return rows[0] ?? null
        },
        async run() {
          executedSql.push(sql)
          handlers.onQuery(sql, bound)
          return { success: true, meta: { changes: 1 } }
        },
      }
      return stmt
    },
    async exec(sql: string) {
      executedSql.push(sql)
      handlers.onExec?.(sql)
      return { count: 1, duration: 1 }
    },
    async batch(stmts: any[]) {
      return Promise.all(stmts.map((s) => s.all()))
    },
  } as any
}

test('crypto & encryption: timing-safe compare and fail-closed secret validation', async () => {
  assert.equal(timingSafeEqualStrings('abcdef', 'abcdef'), true)
  assert.equal(timingSafeEqualStrings('abcdef', 'abcdeg'), false)
  assert.equal(timingSafeEqualStrings('short', 'longer'), false)

  const hash = await hashPassword('StrongPass!123')
  assert.equal(await verifyPassword('StrongPass!123', hash), true)
  assert.equal(await verifyPassword('WrongPass!123', hash), false)

  await assert.rejects(() => encryptSecret('secret-val', ''), /JWT_SECRET/)
  await assert.rejects(() => encryptSecret('secret-val', 'too-short'), /JWT_SECRET/)

  const cipher = await encryptSecret('dummy-provider-key', TEST_SECRET)
  const plain = await decryptSecret(cipher, TEST_SECRET)
  assert.equal(plain, 'dummy-provider-key')
})

test('Bootstrap endpoints: /seed and /setup-owner are locked (403/404) at runtime', async () => {
  const resSeed = await workerDefault.fetch(
    new Request('https://api.webbios.dev/seed', { method: 'POST' }),
    { DB: {} as any, JWT_SECRET: TEST_SECRET, STORAGE: {} as any },
    {} as any
  )
  assert.equal(resSeed.status, 403)

  const resSetup = await workerDefault.fetch(
    new Request('https://api.webbios.dev/setup-owner', { method: 'POST' }),
    { DB: {} as any, JWT_SECRET: TEST_SECRET, STORAGE: {} as any },
    {} as any
  )
  assert.equal(resSetup.status, 403)

  // Non-api hostname trying to hit /seed -> 404 (not routed to API)
  const resNonApiSeed = await workerDefault.fetch(
    new Request('https://example.com/seed', { method: 'POST' }),
    { DB: {} as any, JWT_SECRET: TEST_SECRET, STORAGE: {} as any },
    {} as any
  )
  assert.equal(resNonApiSeed.status, 404)
})

test('CORS: fail-closed with zero default developer origins, explicit localhost opt-in, and scoped public origins (R2-IR-01)', () => {
  // No implicit hardcoded default origin and no implicit localhost when unconfigured
  assert.equal(resolveAllowedOrigin('https://admin.webbios.dev'), '')
  assert.equal(resolveAllowedOrigin('http://localhost:5173'), '')
  assert.equal(resolveAllowedOrigin('https://evil.example.com'), '')
  assert.equal(
    resolveAllowedOrigin('https://custom.example.org', 'https://custom.example.org'),
    'https://custom.example.org'
  )
  assert.equal(
    resolveAllowedOrigin('https://admin.webbios.dev', 'https://custom.example.org'),
    ''
  )
  // Explicit CORE_ADMIN_ORIGIN and ALLOWED_LOCAL_DEV_ORIGINS
  assert.equal(
    resolveAllowedOrigin('https://admin.example.org', undefined, { adminOrigin: 'https://admin.example.org' }),
    'https://admin.example.org'
  )
  assert.equal(
    resolveAllowedOrigin('http://localhost:5173', undefined, { allowedLocalDevOrigins: 'http://localhost:5173' }),
    'http://localhost:5173'
  )
  // Non-localhost entry inside allowedLocalDevOrigins is ignored fail-closed
  assert.equal(
    resolveAllowedOrigin('https://evil.example.com', undefined, { allowedLocalDevOrigins: 'https://evil.example.com' }),
    ''
  )
  // PUBLIC_ALLOWED_ORIGINS applies strictly to /v1/public/* routes, never /v1/admin/*
  assert.equal(
    resolveAllowedOrigin('https://store.example.org', undefined, {
      pathname: '/v1/public/instance-metadata',
      publicAllowedOrigins: 'https://store.example.org',
    }),
    'https://store.example.org'
  )
  assert.equal(
    resolveAllowedOrigin('https://store.example.org', undefined, {
      pathname: '/v1/admin/apps',
      publicAllowedOrigins: 'https://store.example.org',
    }),
    ''
  )
})

test('Core authMiddleware: fail-closed on missing JWT_SECRET, invalid/expired JWT, inactive user, revoked session', async () => {
  const testApp = new Hono<{ Bindings: any }>()
  testApp.get('/protected', authMiddleware, (c) => c.json({ ok: true, user: c.get('user') }))

  const futureExp = Math.floor(Date.now() / 1000) + 3600
  const pastExp = Math.floor(Date.now() / 1000) - 60

  const validToken = await sign({ sub: 'u_active', sid: 'sess_1', role: 'staff', exp: futureExp }, TEST_SECRET)
  const noSidToken = await sign({ sub: 'u_active', role: 'staff', exp: futureExp }, TEST_SECRET)
  const wrongSigToken = await sign({ sub: 'u_active', sid: 'sess_1', role: 'owner', exp: futureExp }, 'wrong-secret-key')
  const expiredToken = await sign({ sub: 'u_active', sid: 'sess_1', role: 'staff', exp: pastExp }, TEST_SECRET)

  const activeDb = createMockD1({
    onQuery(sql, params) {
      if (sql.includes('wb_users')) {
        if (params.includes('u_active')) return [{ id: 'u_active', status: 'active', roleSlug: 'staff' }]
        return []
      }
      if (sql.includes('wb_sessions')) {
        if (params.includes('sess_1')) return [{ id: 'sess_1' }]
        return []
      }
      return []
    },
  })

  // Missing JWT_SECRET -> 500 fail-closed
  const resMissingSecret = await testApp.fetch(
    new Request('https://api.webbios.dev/protected', {
      headers: { Authorization: `Bearer ${validToken}` },
    }),
    { DB: activeDb }
  )
  assert.equal(resMissingSecret.status, 500)

  // Invalid signature -> 401 (no decode fallback)
  const resBadSig = await testApp.fetch(
    new Request('https://api.webbios.dev/protected', {
      headers: { Authorization: `Bearer ${wrongSigToken}` },
    }),
    { DB: activeDb, JWT_SECRET: TEST_SECRET }
  )
  assert.equal(resBadSig.status, 401)
  const badSigJson: any = await resBadSig.json()
  assert.equal(badSigJson.details, undefined)

  // Expired token -> 401
  const resExpired = await testApp.fetch(
    new Request('https://api.webbios.dev/protected', {
      headers: { Authorization: `Bearer ${expiredToken}` },
    }),
    { DB: activeDb, JWT_SECRET: TEST_SECRET }
  )
  assert.equal(resExpired.status, 401)

  // Revoked session -> 401
  const revokedSessionDb = createMockD1({
    onQuery(sql) {
      if (sql.includes('wb_users')) return [{ id: 'u_active', status: 'active', roleSlug: 'staff' }]
      if (sql.includes('wb_sessions')) return []
      return []
    },
  })
  const resRevoked = await testApp.fetch(
    new Request('https://api.webbios.dev/protected', {
      headers: { Authorization: `Bearer ${validToken}` },
    }),
    { DB: revokedSessionDb, JWT_SECRET: TEST_SECRET }
  )
  assert.equal(resRevoked.status, 401)

  // Missing sid (legacy token without session binding) -> 401 even when user has active sessions (SEC-R2A-02)
  const resNoSid = await testApp.fetch(
    new Request('https://api.webbios.dev/protected', {
      headers: { Authorization: `Bearer ${noSidToken}` },
    }),
    { DB: activeDb, JWT_SECRET: TEST_SECRET }
  )
  assert.equal(resNoSid.status, 401)

  // Valid token + active user + active session -> 200
  const resOk = await testApp.fetch(
    new Request('https://api.webbios.dev/protected', {
      headers: { Authorization: `Bearer ${validToken}` },
    }),
    { DB: activeDb, JWT_SECRET: TEST_SECRET }
  )
  assert.equal(resOk.status, 200)
})

test('Core authMiddleware & RBAC: API key scope/revocation & caller-specific RBAC (no .where overwrite)', async () => {
  const testApp = new Hono<{ Bindings: any }>()
  testApp.get('/settings', authMiddleware, checkPermission('settings:edit'), (c) => c.json({ ok: true }))

  const validKey = 'wb_sk_test_valid_key_123'
  const validKeyHash = await sha256Hex(validKey)
  const expiredKey = 'wb_sk_test_expired_key_456'
  const expiredKeyHash = await sha256Hex(expiredKey)

  const db = createMockD1({
    onQuery(sql, params) {
      if (sql.includes('wb_api_keys')) {
        if (params.includes(validKeyHash)) {
          return [{ id: 'key_1', scopes: JSON.stringify(['media:view']), status: 'active', expiresAt: null }]
        }
        if (params.includes(expiredKeyHash)) {
          return [{ id: 'key_2', scopes: JSON.stringify(['settings:edit']), status: 'active', expiresAt: '2020-01-01T00:00:00.000Z' }]
        }
        return []
      }
      if (sql.includes('wb_role_permissions') || sql.includes('wb_user_permissions')) {
        // Verify BOTH caller id AND permission slug are bound in WHERE (regression against .where overwrite)
        assert.ok(params.includes('u_low'), 'RBAC query must bind caller user ID')
        assert.ok(params.includes('settings:edit'), 'RBAC query must bind required permission slug')
        return []
      }
      if (sql.includes('wb_users')) {
        return [{ id: 'u_low', status: 'active', roleSlug: 'staff' }]
      }
      if (sql.includes('wb_sessions')) {
        return [{ id: 'sess_low' }]
      }
      return []
    },
  })

  // API key lacking required scope -> 403
  const resKeyDenied = await testApp.fetch(
    new Request('https://api.webbios.dev/settings', {
      headers: { Authorization: `Bearer ${validKey}` },
    }),
    { DB: db, JWT_SECRET: TEST_SECRET }
  )
  assert.equal(resKeyDenied.status, 403)

  // Expired API key -> 401
  const resKeyExpired = await testApp.fetch(
    new Request('https://api.webbios.dev/settings', {
      headers: { Authorization: `Bearer ${expiredKey}` },
    }),
    { DB: db, JWT_SECRET: TEST_SECRET }
  )
  assert.equal(resKeyExpired.status, 401)

  // Low-privilege user claiming role='owner' in JWT -> still denied (403) because DB says staff
  const forgedOwnerClaimToken = await sign(
    { sub: 'u_low', sid: 'sess_low', role: 'owner', exp: Math.floor(Date.now() / 1000) + 3600 },
    TEST_SECRET
  )
  const resLowUser = await testApp.fetch(
    new Request('https://api.webbios.dev/settings', {
      headers: { Authorization: `Bearer ${forgedOwnerClaimToken}` },
    }),
    { DB: db, JWT_SECRET: TEST_SECRET }
  )
  assert.equal(resLowUser.status, 403)
})

test('Uninstall app: requires auth+apps:manage, retains D1 data (zero DROP TABLE), never leaks JWT_SECRET', async () => {
  const ownerToken = await sign(
    { sub: 'u_owner', sid: 'sess_owner', role: 'owner', exp: Math.floor(Date.now() / 1000) + 3600 },
    TEST_SECRET
  )

  let fetchCalled = false
  const origFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    fetchCalled = true
    return new Response('should not be called', { status: 500 })
  }) as any

  try {
    const db = createMockD1({
      onQuery(sql) {
        if (sql.includes('wb_users')) return [{ id: 'u_owner', status: 'active', roleSlug: 'owner' }]
        if (sql.includes('wb_sessions')) return [{ id: 'sess_owner' }]
        if (sql.includes('wb_local_installations') && sql.toLowerCase().includes('select')) {
          if (sql.includes('status = ?')) return []
          return [{
            id: 'app_1',
            slug: 'crm',
            name: 'CRM',
            channel: 'preview',
            desired_version: '1.0.0',
            observed_version: '1.0.0',
            status: 'active',
            manifest_json: '{}',
            manifest_hash: 'a'.repeat(64),
            descriptor_hash: 'b'.repeat(64),
            bundle_sha256: 'c'.repeat(64),
            required_deps_json: '[]',
            optional_deps_json: '[]',
            revocation_epoch: 1,
            installed_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
          }]
        }
        if (sql.includes('wb_operation_journal') && sql.toLowerCase().includes('select')) return []
        if (sql.includes('wb_local_resources') && sql.toLowerCase().includes('select')) return []
        return []
      },
    })

    // Unauthenticated -> 401
    const resUnauth = await appsApp.fetch(new Request('https://api.webbios.dev/app_1', { method: 'DELETE' }), {
      DB: db,
      JWT_SECRET: TEST_SECRET,
    })
    assert.equal(resUnauth.status, 401)

    // Authorized owner -> 200, zero DROP TABLE, zero fetch leaking JWT_SECRET
    const resOk = await appsApp.fetch(
      new Request('https://api.webbios.dev/crm', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerToken}` },
      }),
      { DB: db, JWT_SECRET: TEST_SECRET, CORE_INSTANCE_ID: 'inst-sec-test' }
    )
    assert.equal(resOk.status, 200)
    const body: any = await resOk.json()
    assert.equal(body.dataRetained, true)
    assert.equal(fetchCalled, false, 'Uninstall must not call external worker with JWT_SECRET')
    assert.equal(
      db.executedSql.some((s: string) => /DROP\s+TABLE/i.test(s)),
      false,
      'Uninstall must never execute DROP TABLE'
    )

    // Legacy direct install/update endpoints & static CRM proxy remain fail-closed 503 (RPL-03)
    const resLegacyInstall = await appsApp.fetch(
      new Request('https://api.webbios.dev/install', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'crm' }),
      }),
      { DB: db, JWT_SECRET: TEST_SECRET }
    )
    assert.equal(resLegacyInstall.status, 503)

    const resLegacyUpdate = await appsApp.fetch(
      new Request('https://api.webbios.dev/update', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'crm' }),
      }),
      { DB: db, JWT_SECRET: TEST_SECRET }
    )
    assert.equal(resLegacyUpdate.status, 503)

    // Legacy static CRM proxy is permanently disabled fail-closed (503 regardless of CRM_API binding, zero outbound fetch)
    const resLegacyCrm = await workerDefault.fetch(
      new Request('https://api.webbios.dev/v1/admin/crm/leads', {
        method: 'GET',
        headers: { Authorization: `Bearer ${ownerToken}` },
      }),
      { DB: db, JWT_SECRET: TEST_SECRET, STORAGE: {} as any },
      {} as any
    )
    assert.equal(resLegacyCrm.status, 503)
    assert.equal(((await resLegacyCrm.json()) as any).error_code, 'LEGACY_CRM_PROXY_DISABLED')

    let legacyCrmBindingCalled = false
    const resLegacyCrmBound = await workerDefault.fetch(
      new Request('https://api.webbios.dev/v1/admin/crm/leads', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ lead: 'blocked' }),
      }),
      {
        DB: db,
        JWT_SECRET: TEST_SECRET,
        STORAGE: {} as any,
        CRM_API: {
          fetch: async () => {
            legacyCrmBindingCalled = true
            return new Response('should-not-run', { status: 200 })
          },
        } as any,
      },
      {} as any
    )
    assert.equal(resLegacyCrmBound.status, 503)
    assert.equal(((await resLegacyCrmBound.json()) as any).error_code, 'LEGACY_CRM_PROXY_DISABLED')
    assert.equal(legacyCrmBindingCalled, false)
  } finally {
    globalThis.fetch = origFetch
  }
})

test('Media upload & public serving: strict folder/MIME/size validation, blocks reserved R2 prefixes & unregistered objects', async () => {
  // Folder sanitization
  assert.equal(sanitizeMediaFolder('Uploads'), 'Uploads')
  assert.equal(sanitizeMediaFolder('UserProfiles'), 'UserProfiles')
  assert.equal(sanitizeMediaFolder('../etc'), null)
  assert.equal(sanitizeMediaFolder('webbios-apps'), null)
  assert.equal(sanitizeMediaFolder('webbios-themes'), null)
  assert.equal(sanitizeMediaFolder('private'), null)

  // Upload validation
  assert.equal(validateMediaUpload({ name: 'ok.png', type: 'image/png', size: 1024 }).ok, true)
  const htmlRes = validateMediaUpload({ name: 'xss.html', type: 'text/html', size: 100 })
  assert.equal(htmlRes.ok, false)
  const svgRes = validateMediaUpload({ name: 'xss.svg', type: 'image/svg+xml', size: 100 })
  assert.equal(svgRes.ok, false)
  const hugeRes = validateMediaUpload({ name: 'big.png', type: 'image/png', size: MAX_UPLOAD_BYTES + 1 })
  assert.equal(hugeRes.ok, false)
  if (!hugeRes.ok) assert.equal(hugeRes.status, 413)

  // Public key validation
  assert.equal(isValidPublicMediaKey('Uploads', 'photo-1.png'), true)
  assert.equal(isValidPublicMediaKey('webbios-apps', 'crm-1.0.0.zip'), false)
  assert.equal(isValidPublicMediaKey('private', 'secret.pdf'), false)
  assert.equal(isValidPublicMediaKey('Uploads', '../secret.txt'), false)

  // Public media route (SEC-R2A-03 + F-R5-04 PA-B strict visibility):
  // - reserved prefix -> 403
  // - unregistered key -> 404
  // - registered wb_media under Uploads/ without explicit public authorization -> 403 (deny-by-default)
  // - registered wb_media under Public/ with visibility='private' or missing visibility -> 403 (no fallback)
  // - registered wb_media under Public/ with visibility='public' -> 200 with Cache-Control: no-store, nosniff, CSP, attachment
  // - registered wb_media referenced by site.logo with visibility='public' -> 200 with Cache-Control: no-store
  const mockStorage = {
    async get(key: string) {
      if (key === 'Public/doc.pdf' || key === 'Public/private-doc.pdf' || key === 'Public/missing-vis.pdf') {
        return {
          body: new ReadableStream(),
          httpEtag: '"etag-1"',
          writeHttpMetadata(h: Headers) {
            h.set('content-type', 'application/pdf')
          },
        }
      }
      if (key === 'Uploads/logo.png') {
        return {
          body: new ReadableStream(),
          httpEtag: '"etag-logo"',
          writeHttpMetadata(h: Headers) {
            h.set('content-type', 'image/png')
          },
        }
      }
      return null
    },
  }
  const db = createMockD1({
    onQuery(sql, params) {
      if (sql.includes('wb_media')) {
        if (params.includes('Public/doc.pdf')) {
          return [{ id: 'm_1', filename: 'doc.pdf', mimeType: 'application/pdf', visibility: 'public' }]
        }
        if (params.includes('Public/private-doc.pdf')) {
          return [{ id: 'm_1p', filename: 'private-doc.pdf', mimeType: 'application/pdf', visibility: 'private' }]
        }
        if (params.includes('Public/missing-vis.pdf')) {
          return [{ id: 'm_1m', filename: 'missing-vis.pdf', mimeType: 'application/pdf' }]
        }
        if (params.includes('Uploads/internal-note.pdf')) {
          return [{ id: 'm_2', filename: 'internal-note.pdf', mimeType: 'application/pdf', visibility: 'private' }]
        }
        if (params.includes('Uploads/logo.png')) {
          return [{ id: 'm_3', filename: 'logo.png', mimeType: 'image/png', visibility: 'public' }]
        }
      }
      if (sql.includes('wb_settings')) {
        return [{ value: '"/Uploads/logo.png"' }]
      }
      return []
    },
  })

  const resReserved = await publicApp.fetch(new Request('https://api.webbios.dev/webbios-apps/crm.zip'), {
    DB: db,
    STORAGE: mockStorage,
  })
  assert.equal(resReserved.status, 403)

  const resUnregistered = await publicApp.fetch(new Request('https://api.webbios.dev/Public/untracked.png'), {
    DB: db,
    STORAGE: mockStorage,
  })
  assert.equal(resUnregistered.status, 404)

  // Registered in wb_media under Uploads/ but NOT confirmed public -> 403 deny-by-default
  const resUnconfirmedPrivate = await publicApp.fetch(new Request('https://api.webbios.dev/Uploads/internal-note.pdf'), {
    DB: db,
    STORAGE: mockStorage,
  })
  assert.equal(resUnconfirmedPrivate.status, 403)

  // F-R5-04 PA-B: Private or missing visibility even under Public/ MUST fail closed 403 (zero fallback)
  const resPublicFolderPrivate = await publicApp.fetch(new Request('https://api.webbios.dev/Public/private-doc.pdf'), {
    DB: db,
    STORAGE: mockStorage,
  })
  assert.equal(resPublicFolderPrivate.status, 403)

  const resPublicFolderMissingVis = await publicApp.fetch(new Request('https://api.webbios.dev/Public/missing-vis.pdf'), {
    DB: db,
    STORAGE: mockStorage,
  })
  assert.equal(resPublicFolderMissingVis.status, 403)

  // Registered in wb_media under Public/ with visibility='public' -> 200 with no-store + security headers
  const resPdf = await publicApp.fetch(new Request('https://api.webbios.dev/Public/doc.pdf'), {
    DB: db,
    STORAGE: mockStorage,
  })
  assert.equal(resPdf.status, 200)
  assert.equal(resPdf.headers.get('X-Content-Type-Options'), 'nosniff')
  assert.ok(resPdf.headers.get('Content-Security-Policy')?.includes('sandbox'))
  assert.ok(resPdf.headers.get('Content-Disposition')?.includes('attachment'))
  assert.equal(resPdf.headers.get('Cache-Control'), 'no-store')

  // Registered in wb_media referenced by site.logo with visibility='public' -> 200 with no-store
  const resLogo = await publicApp.fetch(new Request('https://api.webbios.dev/Uploads/logo.png'), {
    DB: db,
    STORAGE: mockStorage,
  })
  assert.equal(resLogo.status, 200)
  assert.equal(resLogo.headers.get('Cache-Control'), 'no-store')
})

test('Regression: login/refresh fail-closed without JWT_SECRET & work with valid secret; public wiki-data/wiki-resolve intact', async () => {
  const pwdHash = await hashPassword('ValidPass!2026')
  const db = createMockD1({
    onQuery(sql) {
      if (sql.includes('wb_users')) {
        return [{
          id: 'u_1',
          email: 'user@example.com',
          passwordHash: pwdHash,
          firstName: 'Test',
          lastName: 'User',
          avatarUrl: null,
          status: 'active',
          roleId: 'r_1',
          roleSlug: 'owner',
          roleName: 'Owner',
        }]
      }
      if (sql.includes('wb_settings')) return [{ value: '"vi"' }]
      if (sql.includes('wb_languages')) return [{ code: 'vi', name: 'Vietnamese', nativeName: 'Tiếng Việt' }]
      if (sql.includes('wiki_folders')) return [{ id: 'f_1', name: 'Docs', slug: 'docs', order: 1, translations: null }]
      if (sql.includes('wiki_documents')) return [{ id: 'd_1', folderId: 'f_1', title: 'Intro', slug: 'intro', documentSlug: 'intro', folderSlug: 'docs' }]
      return []
    },
  })

  // Login without JWT_SECRET -> 500 fail-closed
  const resNoSecret = await authApp.fetch(
    new Request('https://api.webbios.dev/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'user@example.com', password: 'ValidPass!2026' }),
    }),
    { DB: db } as any
  )
  assert.equal(resNoSecret.status, 500)

  // Login with valid secret -> 200 with accessToken + refreshToken
  const resLogin = await authApp.fetch(
    new Request('https://api.webbios.dev/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'user@example.com', password: 'ValidPass!2026' }),
    }),
    { DB: db, JWT_SECRET: TEST_SECRET }
  )
  assert.equal(resLogin.status, 200)
  const loginBody: any = await resLogin.json()
  assert.ok(loginBody.accessToken)
  assert.ok(loginBody.refreshToken)

  // Legacy public wiki-data & wiki-resolve contracts preserved
  const resWikiData = await publicApp.fetch(new Request('https://api.webbios.dev/wiki-data?lang=vi'), {
    DB: db,
    STORAGE: {} as any,
  })
  assert.equal(resWikiData.status, 200)

  const resWikiResolve = await publicApp.fetch(new Request('https://api.webbios.dev/wiki-resolve?id=d_1&lang=vi'), {
    DB: db,
    STORAGE: {} as any,
  })
  assert.equal(resWikiResolve.status, 200)
})

test('R2-B / R16 Core Update safety & anti-recreation: updates.ts removes CRM DDL/seeds & auto-Vectorize; wrangler.toml & deploy scripts fail closed', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')

  const updatesSrc = readFileSync(resolve('apps/api/src/routes/admin/updates.ts'), 'utf8')
  assert.equal(updatesSrc.includes('crm_shops'), false)
  assert.equal(updatesSrc.includes('crm_order_sources'), false)
  assert.equal(updatesSrc.includes('crm_payment_methods'), false)
  assert.equal(updatesSrc.includes('Gian hàng mặc định'), false)
  assert.equal(updatesSrc.includes('CREATE TABLE'), false)
  assert.equal(updatesSrc.includes('INSERT OR IGNORE'), false)
  assert.equal(updatesSrc.includes('vectorize/v2/indexes'), false)
  assert.equal(updatesSrc.includes('webbios_rag_data_vectors'), false)
  assert.equal(updatesSrc.includes('platform.webbios.dev'), false)
  assert.ok(updatesSrc.includes('CORE_UPDATE_DISPATCH_DEFERRED'))
  assert.ok(updatesSrc.includes('HTTP_SCHEMA_UPGRADE_DISABLED'))

  const wranglerSrc = readFileSync(resolve('apps/api/wrangler.toml'), 'utf8')
  assert.equal(wranglerSrc.includes('name = "webbios-api"'), false)
  assert.equal(wranglerSrc.includes('crons ='), false)
  assert.equal(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(wranglerSrc), false)
  assert.equal(/\bid\s*=\s*"[0-9a-f]{32}"/i.test(wranglerSrc), false)

  const apiPkg = JSON.parse(readFileSync(resolve('apps/api/package.json'), 'utf8'))
  assert.ok(apiPkg.scripts.typecheck)
  assert.ok(apiPkg.scripts.deploy.includes('deploy-guard.mjs api'))

  const rootPkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'))
  assert.ok(rootPkg.scripts.typecheck)
  assert.ok(rootPkg.scripts['deploy:dashboard'].includes('deploy-guard.mjs dashboard'))

  const releaseYml = readFileSync(resolve('.github/workflows/release-core.yml'), 'utf8')
  assert.ok(releaseYml.includes('permissions:'))
  assert.ok(releaseYml.includes('contents: read'))
  assert.ok(releaseYml.includes('persist-credentials: false'))
  assert.ok(releaseYml.includes('SEMVER_RC_REGEX'))
  assert.ok(releaseYml.includes('pnpm install --frozen-lockfile'))
  assert.equal(releaseYml.includes('PLATFORM_ADMIN_SECRET'), false)
  assert.equal(releaseYml.includes('PLATFORM_REGISTER_URL'), false)
  assert.equal(/\bcurl\b/.test(releaseYml), false)
})

test('WP-LC-02 Stage 1 static security guard: public Core API exposes zero private identifiers, mounts /v1/executor fail-closed, and blocks cross-type approvals', async () => {
  const { readFileSync } = await import('node:fs')
  const { resolve } = await import('node:path')

  const execSrc = readFileSync(resolve('apps/api/src/routes/executor.ts'), 'utf8')
  const indexSrc = readFileSync(resolve('apps/api/src/index.ts'), 'utf8')
  const regSrc = readFileSync(resolve('apps/api/src/foundation/registry-repo.ts'), 'utf8')

  assert.ok(indexSrc.includes("app.route('/v1/executor', executorApp)"))
  assert.ok(execSrc.includes('authenticateExecutorRequest'))
  assert.ok(execSrc.includes('validatePublicEs256Jwk'))
  assert.ok(regSrc.includes('CROSS_OPERATION_TYPE_FORBIDDEN'))
  assert.ok(regSrc.includes('OBSERVED_CORE_DB_READ_FAILED'))
  assert.ok(regSrc.includes('OBSERVED_CORE_STATE_CORRUPT'))
  assert.ok(regSrc.includes('STOPPED_EXECUTOR_EVIDENCE_REQUIRED'))
  const genericHex32InfraId = /\b[0-9a-f]{32}\b/i
  const genericUuidInfraId = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
  const genericInfraAssignment = /\b(?:account_id|zone_id|database_id|namespace_id)\s*[:=]\s*['"][0-9a-f-]{16,}['"]/i
  const syntheticHex32Fixture = 'a1b2c3d4'.repeat(4)
  const syntheticUuidFixture = ['00000000', '0000', '4000', '8000', '000000000001'].join('-')
  assert.equal(genericHex32InfraId.test(syntheticHex32Fixture), true)
  assert.equal(genericUuidInfraId.test(syntheticUuidFixture), true)
  assert.equal(genericInfraAssignment.test(`account_id = "${syntheticHex32Fixture}"`), true)
  const runtimePublicSources = `${execSrc}\n${indexSrc}\n${regSrc}`
  assert.equal(genericHex32InfraId.test(runtimePublicSources), false)
  assert.equal(genericUuidInfraId.test(runtimePublicSources), false)
  assert.equal(genericInfraAssignment.test(runtimePublicSources), false)
})
