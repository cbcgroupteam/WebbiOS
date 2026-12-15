import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import { validateAppManifestV2 } from '../foundation/manifest-validator';
import { createGatewayApp } from '../routes/gateway';
import { sanitizeUpstreamResponse } from '../gateway/app-transport';
import adminAppsRoute from '../routes/admin/apps';

const JWT_SECRET = 'test-mfe-foundation-jwt-secret-0123456789abcdef';
const INSTANCE_ID = 'inst_mfe_test_01';
const CORE_ISSUER = 'https://api.example.test';
const CORE_ADMIN_ORIGIN = 'https://admin.example.test';

function sha256Hex(input: string | Uint8Array): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function createMockD1(raw: DatabaseSync): D1Database {
  const wrapStmt = (sql: string, boundArgs: unknown[] = []) => ({
    bind(...args: unknown[]) {
      return wrapStmt(sql, args);
    },
    async first<T = Record<string, unknown>>(): Promise<T | null> {
      const stmt = raw.prepare(sql);
      const row = stmt.get(...(boundArgs as any[]));
      return (row as T | undefined) ?? null;
    },
    async all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: true; meta: Record<string, unknown> }> {
      const stmt = raw.prepare(sql);
      const rows = stmt.all(...(boundArgs as any[])) as T[];
      return { results: rows, success: true, meta: {} };
    },
    async raw<T = unknown[]>(): Promise<T[]> {
      const stmt = raw.prepare(sql);
      const rows = stmt.all(...(boundArgs as any[])) as Record<string, unknown>[];
      return rows.map((r) => Object.values(r)) as unknown as T[];
    },
    async run(): Promise<{ success: true; meta: { changes: number } }> {
      const stmt = raw.prepare(sql);
      const res = stmt.run(...(boundArgs as any[]));
      return { success: true, meta: { changes: Number(res.changes ?? 0) } };
    },
    _sql: sql,
    _args: boundArgs,
  });

  return {
    prepare(sql: string) {
      return wrapStmt(sql) as unknown as D1PreparedStatement;
    },
    async batch(stmts: D1PreparedStatement[]) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const results: any[] = [];
        for (const s of stmts as any[]) {
          results.push(await s.run());
        }
        raw.exec('COMMIT');
        return results;
      } catch (err) {
        raw.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(sql: string) {
      raw.exec(sql);
      return { count: 1, duration: 0 };
    },
    async dump() {
      return new ArrayBuffer(0);
    },
  } as unknown as D1Database;
}

function setupCoreDb(): { raw: DatabaseSync; db: D1Database } {
  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    CREATE TABLE wb_roles (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE
    );
    CREATE TABLE wb_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      role_id TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      session_version INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE wb_sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      refresh_token TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_permissions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      group_name TEXT,
      description TEXT,
      sort_order INTEGER DEFAULT 0,
      translations TEXT DEFAULT '{}'
    );
    CREATE TABLE wb_role_permissions (
      role_id TEXT NOT NULL,
      permission_id TEXT NOT NULL,
      PRIMARY KEY (role_id, permission_id)
    );
    CREATE TABLE wb_user_permissions (
      user_id TEXT NOT NULL,
      permission_id TEXT NOT NULL,
      PRIMARY KEY (user_id, permission_id)
    );
    CREATE TABLE wb_menus (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      icon TEXT,
      path TEXT,
      parent_id TEXT,
      permission_slug TEXT,
      app_slug TEXT,
      is_visible INTEGER NOT NULL DEFAULT 1,
      is_system INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0,
      translations TEXT DEFAULT '{}'
    );
    CREATE TABLE wb_local_installations (
      slug TEXT PRIMARY KEY,
      release_id TEXT NOT NULL,
      desired_version TEXT NOT NULL,
      observed_version TEXT,
      desired_digest TEXT NOT NULL,
      observed_digest TEXT,
      status TEXT NOT NULL DEFAULT 'installed_inactive',
      revocation_epoch INTEGER NOT NULL DEFAULT 1,
      manifest_json TEXT NOT NULL,
      routes_allowlist_json TEXT NOT NULL DEFAULT '{"public":[],"admin":[]}',
      dependencies_json TEXT NOT NULL DEFAULT '{"required":[],"optional":[]}',
      asset_integrity_json TEXT NOT NULL DEFAULT '{}',
      last_readiness_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_provisioned_hosts (
      slug TEXT PRIMARY KEY,
      origin_host TEXT NOT NULL,
      instance_id TEXT NOT NULL,
      worker_script_id TEXT NOT NULL,
      release_digest TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'provisioned'
    );
    CREATE TABLE wb_signing_keys (
      kid TEXT PRIMARY KEY,
      alg TEXT NOT NULL DEFAULT 'ES256',
      public_jwk_json TEXT NOT NULL,
      state TEXT NOT NULL,
      activated_at TEXT,
      retire_after TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  return { raw, db: createMockD1(raw) };
}

function makeSampleManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: '2.0.0',
    identity: {
      slug: 'sample-app',
      name: 'Sample App',
      version: '1.0.0',
      publisher: 'first-party',
      license: 'AGPL-3.0-only',
    },
    compatibility: {
      core: '>=1.0.0-rc.1 <2.0.0-0',
      sdk: '>=2.0.0-rc.1 <4.0.0',
      ui: '>=1.0.0-rc.1 <4.0.0',
      minInfraProfile: 'free',
    },
    dependencies: { required: [], optional: [] },
    frontend: {
      mode: 'single-bundle-sri',
      entryAssetPath: 'frontend/remoteEntry.js',
      publicEntryPath: '/_mfe/remoteEntry.js',
      contractVersion: '1.0.0',
    },
    backend: {
      workerEntry: 'src/index.ts',
      transportCapabilities: ['https-custom-domain'],
      readinessPath: '/_internal/ready',
      routes: {
        public: [
          {
            method: 'GET',
            path: '/_mfe/remoteEntry.js',
            requiredScopes: ['sample-app.public.mfe'],
          },
        ],
        admin: [
          {
            method: 'GET',
            path: '/v2/items',
            requiredScopes: ['sample-app.items.read'],
          },
        ],
      },
    },
    permissions: [
      { slug: 'sample-app.items.read', description: 'Read sample items' },
      { slug: 'sample-app.public.mfe', description: 'Serve verified first-party MFE bundle' },
    ],
    capabilities: [],
    menus: [
      {
        id: 'items',
        labelKey: 'sample.items',
        route: '/apps/sample-app/items',
        icon: 'Box',
        permissionSlug: 'sample-app.items.read',
        translations: { vi: 'Danh sách mẫu', en: 'Sample Items' },
      },
    ],
    resources: { d1: null, r2: [], kv: [], queues: [] },
    migrations: { engine: 'd1-sqlite', ordered: [] },
    lifecycle: {
      readinessPath: '/_internal/ready',
      readinessTimeoutMs: 5000,
      disablePolicy: 'block-traffic',
      uninstallDataPolicy: 'retain',
    },
    exports: [],
    ...overrides,
  };
}

test('Manifest v2.0.0 validates optional single-bundle-sri frontend & menu translations and rejects unsafe declarations', () => {
  const valid = validateAppManifestV2(makeSampleManifest());
  assert.equal(valid.ok, true);

  // Backward-compatible backend-only v2.0.0 manifest without frontend or translations
  const backendOnly = makeSampleManifest();
  delete (backendOnly as any).frontend;
  backendOnly.backend.routes.public = [];
  backendOnly.menus = [];
  assert.equal(validateAppManifestV2(backendOnly).ok, true);

  // Reject single-bundle-sri missing public GET /_mfe/remoteEntry.js route
  const missingPubRoute = makeSampleManifest();
  missingPubRoute.backend.routes.public = [];
  const resMissing = validateAppManifestV2(missingPubRoute);
  assert.equal(resMissing.ok, false);

  // Reject menu referencing undeclared permission (no implicit privilege grant)
  const badPermMenu = makeSampleManifest({
    menus: [
      {
        id: 'items',
        labelKey: 'sample.items',
        route: '/apps/sample-app',
        icon: 'Box',
        permissionSlug: 'apps:manage',
      },
    ],
  });
  assert.equal(validateAppManifestV2(badPermMenu).ok, false);

  // Reject menu route escaping /apps/:slug or HTML in translations
  const badRouteMenu = makeSampleManifest({
    menus: [
      {
        id: 'items',
        labelKey: 'sample.items',
        route: '/apps/other-app/items',
        icon: 'Box',
        permissionSlug: 'sample-app.items.read',
        translations: { vi: '<script>x</script>', en: 'Ok' },
      },
    ],
  });
  assert.equal(validateAppManifestV2(badRouteMenu).ok, false);
});

test('GET /v1/admin/apps/:slug/runtime enforces least-privilege app-use auth without broadening apps:view and fails closed on inactive/tampered state', async () => {
  const { raw, db } = setupCoreDb();
  const mfeSha = sha256Hex('console.log("sample-mfe");');
  const releaseDigest = sha256Hex('release-v1');
  const manifest = makeSampleManifest();

  raw.exec(`
    INSERT INTO wb_roles (id, name, slug) VALUES
      ('role_owner', 'Owner', 'owner'),
      ('role_staff_app', 'App Staff', 'app_staff'),
      ('role_staff_none', 'No Access Staff', 'no_access');
    INSERT INTO wb_users (id, email, role_id, status) VALUES
      ('u_owner', 'owner@example.test', 'role_owner', 'active'),
      ('u_staff_app', 'staff@example.test', 'role_staff_app', 'active'),
      ('u_staff_none', 'other@example.test', 'role_staff_none', 'active');
    INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at) VALUES
      ('sid_owner', 'u_owner', 'rt_owner', '2099-01-01T00:00:00Z'),
      ('sid_staff_app', 'u_staff_app', 'rt_staff_app', '2099-01-01T00:00:00Z'),
      ('sid_staff_none', 'u_staff_none', 'rt_staff_none', '2099-01-01T00:00:00Z');
    INSERT INTO wb_permissions (id, name, slug) VALUES
      ('p_app_read', 'Sample Read', 'sample-app.items.read');
    INSERT INTO wb_role_permissions (role_id, permission_id) VALUES
      ('role_staff_app', 'p_app_read');
  `);

  raw
    .prepare(
      `INSERT INTO wb_local_installations
       (slug, release_id, desired_version, observed_version, desired_digest, observed_digest, status, revocation_epoch, manifest_json, routes_allowlist_json, asset_integrity_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      'sample-app',
      'rel_sample_1',
      '1.0.0',
      '1.0.0',
      releaseDigest,
      releaseDigest,
      'active',
      1,
      JSON.stringify(manifest),
      JSON.stringify(manifest.backend.routes),
      JSON.stringify({ 'frontend/remoteEntry.js': mfeSha })
    );

  const root = new Hono<{ Bindings: any }>();
  root.route('/v1/admin/apps', adminAppsRoute);
  const env = {
    DB: db,
    JWT_SECRET,
    CORE_INSTANCE_ID: INSTANCE_ID,
  };

  const makeJwt = (sub: string, sid: string, role: string) =>
    sign(
      { sub, sid, role, authType: 'jwt', exp: Math.floor(Date.now() / 1000) + 3600 },
      JWT_SECRET,
      'HS256'
    );

  // 1. Staff with app permission (WITHOUT apps:view) succeeds on /:slug/runtime
  const staffToken = await makeJwt('u_staff_app', 'sid_staff_app', 'app_staff');
  const resStaffRuntime = await root.request(
    '/v1/admin/apps/sample-app/runtime',
    { headers: { Authorization: `Bearer ${staffToken}` } },
    env
  );
  assert.equal(resStaffRuntime.status, 200);
  const bodyStaff = (await resStaffRuntime.json()) as any;
  assert.equal(bodyStaff.success, true);
  assert.equal(bodyStaff.data.slug, 'sample-app');
  assert.equal(bodyStaff.data.mfe.integritySha256, mfeSha);
  assert.ok(bodyStaff.data.mfe.integritySri.startsWith('sha256-'));
  assert.equal(resStaffRuntime.headers.get('cache-control'), 'private, no-store');

  // 2. Same staff STILL denied 403 on GET /v1/admin/apps (apps:view NOT broadened!)
  const resStaffList = await root.request(
    '/v1/admin/apps',
    { headers: { Authorization: `Bearer ${staffToken}` } },
    env
  );
  assert.equal(resStaffList.status, 403);

  // 3. Staff without app permission or apps:view denied 403 on /:slug/runtime
  const noAccessToken = await makeJwt('u_staff_none', 'sid_staff_none', 'no_access');
  const resDenied = await root.request(
    '/v1/admin/apps/sample-app/runtime',
    { headers: { Authorization: `Bearer ${noAccessToken}` } },
    env
  );
  assert.equal(resDenied.status, 403);

  // 4. Disabled app fails closed 409 APP_NOT_ACTIVE
  raw.prepare(`UPDATE wb_local_installations SET status = 'disabled' WHERE slug = 'sample-app'`).run();
  const ownerToken = await makeJwt('u_owner', 'sid_owner', 'owner');
  const resDisabled = await root.request(
    '/v1/admin/apps/sample-app/runtime',
    { headers: { Authorization: `Bearer ${ownerToken}` } },
    env
  );
  assert.equal(resDisabled.status, 409);

  // 5. Out-of-sync app fails closed 409 APP_OUT_OF_SYNC
  raw
    .prepare(`UPDATE wb_local_installations SET status = 'active', observed_digest = ? WHERE slug = 'sample-app'`)
    .run(sha256Hex('different'));
  const resOutOfSync = await root.request(
    '/v1/admin/apps/sample-app/runtime',
    { headers: { Authorization: `Bearer ${ownerToken}` } },
    env
  );
  assert.equal(resOutOfSync.status, 409);

  // 6. Non-first-party publisher fails closed 403 MFE_PUBLISHER_NOT_ALLOWED
  const thirdPartyManifest = makeSampleManifest({
    identity: { ...manifest.identity, publisher: 'community' },
  });
  raw
    .prepare(
      `UPDATE wb_local_installations SET observed_digest = ?, manifest_json = ? WHERE slug = 'sample-app'`
    )
    .run(releaseDigest, JSON.stringify(thirdPartyManifest));
  const resThirdParty = await root.request(
    '/v1/admin/apps/sample-app/runtime',
    { headers: { Authorization: `Bearer ${ownerToken}` } },
    env
  );
  assert.equal(resThirdParty.status, 403);
});

test('Core Gateway serves verified MFE script with double SHA-256 + no-store + strict CORS, blocks tampered MFE, and preserves UNSAFE_EXECUTABLE_MIME_TYPES on generic routes', async () => {
  const { raw, db } = setupCoreDb();
  const mfeScript = 'window.__WEBBIOS_MFE_REGISTRY__?.register("sample-app","deadbeef",{contractVersion:"1.0.0",mount(){}});\n';
  const mfeSha = sha256Hex(mfeScript);
  const releaseDigest = sha256Hex('release-gw-v1');
  const manifest = makeSampleManifest();

  const kp = await crypto.webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const privJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.privateKey);
  const pubJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey);
  const kid = 'core-test-kid-1';

  raw
    .prepare(`INSERT INTO wb_signing_keys (kid, alg, public_jwk_json, state) VALUES (?, 'ES256', ?, 'active')`)
    .run(kid, JSON.stringify({ ...pubJwk, kid, alg: 'ES256', use: 'sig' }));

  raw
    .prepare(
      `INSERT INTO wb_local_installations
       (slug, release_id, desired_version, observed_version, desired_digest, observed_digest, status, revocation_epoch, manifest_json, routes_allowlist_json, asset_integrity_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      'sample-app',
      'rel_gw_1',
      '1.0.0',
      '1.0.0',
      releaseDigest,
      releaseDigest,
      'active',
      1,
      JSON.stringify(manifest),
      JSON.stringify(manifest.backend.routes),
      JSON.stringify({ 'frontend/remoteEntry.js': mfeSha })
    );

  raw
    .prepare(
      `INSERT INTO wb_provisioned_hosts (slug, origin_host, instance_id, worker_script_id, release_digest, status)
       VALUES (?, ?, ?, ?, ?, 'provisioned')`
    )
    .run('sample-app', 'sample-app.apps.example.test', INSTANCE_ID, 'wk_sample_1', releaseDigest);

  let upstreamBody = mfeScript;
  const gateway = createGatewayApp({
    transport: {
      async invoke() {
        return new Response(upstreamBody, {
          status: 200,
          headers: { 'Content-Type': 'application/javascript; charset=utf-8' },
        });
      },
    },
  });

  const env = {
    DB: db,
    JWT_SECRET,
    CORE_INSTANCE_ID: INSTANCE_ID,
    CORE_ISSUER,
    CORE_ADMIN_ORIGIN,
    CORE_SIGNING_PRIVATE_KEY_JWK: JSON.stringify(privJwk),
    CORE_SIGNING_KEY_ID: kid,
  };

  // 1. Authentic bytes + matching CORE_ADMIN_ORIGIN -> 200 JS + no-store + strict CORS
  const okRes = await gateway.request(
    `/v1/public/apps/sample-app/_mfe/remoteEntry.js?v=${mfeSha.slice(0, 12)}`,
    { headers: { Origin: CORE_ADMIN_ORIGIN } },
    env
  );
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('content-type'), 'application/javascript; charset=utf-8');
  assert.equal(okRes.headers.get('cache-control'), 'no-store');
  assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(okRes.headers.get('access-control-allow-origin'), CORE_ADMIN_ORIGIN);
  assert.equal(await okRes.text(), mfeScript);

  // 2. Untrusted Origin receives NO Access-Control-Allow-Origin header
  const untrustedOriginRes = await gateway.request(
    `/v1/public/apps/sample-app/_mfe/remoteEntry.js?v=${mfeSha.slice(0, 12)}`,
    { headers: { Origin: 'https://evil.example' } },
    env
  );
  assert.equal(untrustedOriginRes.status, 200);
  assert.equal(untrustedOriginRes.headers.get('access-control-allow-origin'), null);

  // 3. Tampered upstream bytes -> 502 MFE_INTEGRITY_MISMATCH fail-closed
  upstreamBody = mfeScript + '// tampered';
  const tamperedRes = await gateway.request(
    `/v1/public/apps/sample-app/_mfe/remoteEntry.js?v=${mfeSha.slice(0, 12)}`,
    { headers: { Origin: CORE_ADMIN_ORIGIN } },
    env
  );
  assert.equal(tamperedRes.status, 502);
  const tamperedJson = (await tamperedRes.json()) as any;
  assert.equal(tamperedJson.error_code, 'MFE_INTEGRITY_MISMATCH');

  // 4. Generic sanitizeUpstreamResponse WITHOUT verifiedMfeScript STILL rejects application/javascript
  await assert.rejects(
    () =>
      sanitizeUpstreamResponse({
        upstreamResponse: new Response('alert(1)', {
          status: 200,
          headers: { 'Content-Type': 'application/javascript' },
        }),
        method: 'GET',
        isAuthenticated: false,
        correlationId: 'corr_generic_js_block',
        serverTiming: 'reg;dur=0',
      }),
    /Upstream returned disallowed active document content type/
  );
});
