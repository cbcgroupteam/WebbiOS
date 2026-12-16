import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import { signReleaseDescriptor, validateAppManifestV2 } from '../foundation/manifest-validator';
import {
  APP_MANIFEST_ASSET_KEY,
  signOperationReceipt,
  signOperatorAdapterPlan,
} from '../foundation/registry-repo';
import { createGatewayApp } from '../routes/gateway';
import { checkSingleBundleMfeClosure, sanitizeUpstreamResponse } from '../gateway/app-transport';
import adminAppsRoute from '../routes/admin/apps';
import updatesRoute from '../routes/admin/updates';
import { sha256Hex as appSha256Hex } from '../utils/crypto';

const JWT_SECRET = 'test-mfe-foundation-jwt-secret-0123456789abcdef';
const INSTANCE_ID = 'inst_mfe_test_01';
const CORE_ISSUER = 'https://api.example.test';
const CORE_ADMIN_ORIGIN = 'https://admin.example.test';
const EXECUTOR_ISSUER = 'https://executor.example.test';
const MIGRATIONS_DIR = path.resolve(process.cwd(), 'apps/api/migrations');

function sha256Hex(input: string | Uint8Array): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function b64u(buf: Uint8Array | string): string {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function generateEs256Keypair(kid: string) {
  const kp = await crypto.webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const pubJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey);
  const privJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.privateKey);
  return {
    kid,
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    publicJwk: { ...pubJwk, kid, alg: 'ES256', use: 'sig' } as any,
    privateJwk: privJwk,
  };
}

async function signEs256Jwt(
  typ: string,
  payload: Record<string, unknown>,
  kid: string,
  privateKey: CryptoKey
): Promise<string> {
  const header = b64u(JSON.stringify({ alg: 'ES256', typ, kid }));
  const body = b64u(JSON.stringify(payload));
  const input = `${header}.${body}`;
  const sig = await crypto.webcrypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(input)
  );
  return `${input}.${b64u(new Uint8Array(sig))}`;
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
    CREATE TABLE wb_api_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      secret_prefix TEXT NOT NULL,
      secret_hash TEXT NOT NULL UNIQUE,
      created_by TEXT,
      scopes TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active',
      expires_at TEXT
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
      is_category INTEGER NOT NULL DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0,
      translations TEXT DEFAULT '{}'
    );
    CREATE TABLE wb_audit_logs (
      id TEXT PRIMARY KEY NOT NULL,
      user_id TEXT,
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT,
      resource_title TEXT,
      changes TEXT,
      ip_address TEXT,
      user_agent TEXT,
      route TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_media (
      id TEXT PRIMARY KEY
    );
    CREATE TABLE wb_settings (
      key TEXT PRIMARY KEY NOT NULL,
      value TEXT NOT NULL,
      group_name TEXT NOT NULL DEFAULT 'general',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  raw.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '0017_foundation_registry.sql'), 'utf8'));
  raw.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, '0018_keys_and_replay.sql'), 'utf8'));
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

test('[UNIT] Manifest v2.0.0 validates optional single-bundle-sri frontend & menu translations and preserves backward compatibility', () => {
  assert.equal(validateAppManifestV2(makeSampleManifest()).ok, true);

  // Backward-compatible backend-only v2.0.0 manifest without frontend or translations
  const backendOnly = makeSampleManifest();
  delete (backendOnly as any).frontend;
  backendOnly.backend.routes.public = [];
  backendOnly.menus = [
    {
      id: 'legacy-entry',
      labelKey: 'sample.legacy',
      route: '/sample',
      icon: 'Box',
      permissionSlug: 'sample-app.items.read',
    },
  ];
  assert.equal(validateAppManifestV2(backendOnly).ok, true);

  // Reject single-bundle-sri missing public GET /_mfe/remoteEntry.js route
  const missingPubRoute = makeSampleManifest();
  missingPubRoute.backend.routes.public = [];
  assert.equal(validateAppManifestV2(missingPubRoute).ok, false);

  // Reject menu referencing undeclared permission for single-bundle-sri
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

test('[INTEGRATED-API] GET /v1/admin/apps/:slug/runtime enforces least-privilege auth, session transitions, explicit frontend contract & provisioned host parity', async () => {
  const { raw, db } = setupCoreDb();
  const mfeSha = sha256Hex('window.__WEBBIOS_MFE_REGISTRY__?.register("sample-app",{contractVersion:"1.0.0",mount(){}});');
  const releaseDigest = sha256Hex('release-v1');
  const manifest = makeSampleManifest();

  const rawApiKey = 'wb_sk_test_runtime_denied_key_123456';
  const apiKeyHash = await appSha256Hex(rawApiKey);

  raw.exec(`
    INSERT INTO wb_roles (id, name, slug) VALUES
      ('role_owner', 'Owner', 'owner'),
      ('role_staff_app', 'App Staff', 'app_staff'),
      ('role_staff_direct', 'Direct Grant Staff', 'direct_staff'),
      ('role_staff_none', 'No Access Staff', 'no_access');
    INSERT INTO wb_users (id, email, role_id, status) VALUES
      ('u_owner', 'owner@example.test', 'role_owner', 'active'),
      ('u_staff_app', 'staff@example.test', 'role_staff_app', 'active'),
      ('u_staff_direct', 'direct@example.test', 'role_staff_direct', 'active'),
      ('u_staff_none', 'other@example.test', 'role_staff_none', 'active');
    INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at) VALUES
      ('sid_owner', 'u_owner', 'rt_owner', '2099-01-01T00:00:00Z'),
      ('sid_staff_app', 'u_staff_app', 'rt_staff_app', '2099-01-01T00:00:00Z'),
      ('sid_staff_direct', 'u_staff_direct', 'rt_staff_direct', '2099-01-01T00:00:00Z'),
      ('sid_staff_none', 'u_staff_none', 'rt_staff_none', '2099-01-01T00:00:00Z');
    INSERT INTO wb_permissions (id, name, slug) VALUES
      ('p_app_read', 'Sample Read', 'sample-app.items.read');
    INSERT INTO wb_role_permissions (role_id, permission_id) VALUES
      ('role_staff_app', 'p_app_read');
    INSERT INTO wb_user_permissions (user_id, permission_id) VALUES
      ('u_staff_direct', 'p_app_read');
  `);
  raw
    .prepare(
      `INSERT INTO wb_api_keys (id, name, secret_prefix, secret_hash, created_by, scopes, status)
       VALUES ('ak_1', 'Test Key', 'wb_sk_te', ?, 'u_owner', '["*"]', 'active')`
    )
    .run(apiKeyHash);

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
  raw
    .prepare(
      `INSERT INTO wb_provisioned_hosts (slug, origin_host, instance_id, worker_script_id, release_digest, descriptor_kid, adapter_plan_id, status)
       VALUES (?, ?, ?, ?, ?, 'kid_pub_1', 'ap_1', 'provisioned')`
    )
    .run('sample-app', 'sample-app.apps.example.test', INSTANCE_ID, 'wk_sample_1', releaseDigest);

  const root = new Hono<{ Bindings: any }>();
  root.route('/v1/admin/apps', adminAppsRoute);
  const env = { DB: db, JWT_SECRET, CORE_INSTANCE_ID: INSTANCE_ID };

  const makeJwt = (sub: string, sid: string, role: string) =>
    sign({ sub, sid, role, authType: 'jwt', exp: Math.floor(Date.now() / 1000) + 3600 }, JWT_SECRET, 'HS256');

  // 1. API key with "*" scope STILL rejected 403 HUMAN_SESSION_REQUIRED
  const resApiKey = await root.request(
    '/v1/admin/apps/sample-app/runtime',
    { headers: { Authorization: `Bearer ${rawApiKey}` } },
    env
  );
  assert.equal(resApiKey.status, 403);
  assert.equal(((await resApiKey.json()) as any).error_code, 'HUMAN_SESSION_REQUIRED');

  // 2. Staff with role-based app permission (WITHOUT apps:view) gets 200 on /:slug/runtime but 403 on GET /v1/admin/apps
  const staffToken = await makeJwt('u_staff_app', 'sid_staff_app', 'app_staff');
  const resStaffRuntime = await root.request(
    '/v1/admin/apps/sample-app/runtime',
    { headers: { Authorization: `Bearer ${staffToken}` } },
    env
  );
  assert.equal(resStaffRuntime.status, 200);
  const bodyStaff = (await resStaffRuntime.json()) as any;
  assert.equal(bodyStaff.data.mfe.integritySha256, mfeSha);
  assert.equal(resStaffRuntime.headers.get('cache-control'), 'private, no-store');

  const resStaffList = await root.request(
    '/v1/admin/apps',
    { headers: { Authorization: `Bearer ${staffToken}` } },
    env
  );
  assert.equal(resStaffList.status, 403);

  // 3. Staff with direct wb_user_permissions grant gets 200, then revoking permission mid-session yields 403
  const directToken = await makeJwt('u_staff_direct', 'sid_staff_direct', 'direct_staff');
  const resDirectOk = await root.request(
    '/v1/admin/apps/sample-app/runtime',
    { headers: { Authorization: `Bearer ${directToken}` } },
    env
  );
  assert.equal(resDirectOk.status, 200);
  raw.prepare(`DELETE FROM wb_user_permissions WHERE user_id = 'u_staff_direct'`).run();
  const resDirectRevoked = await root.request(
    '/v1/admin/apps/sample-app/runtime',
    { headers: { Authorization: `Bearer ${directToken}` } },
    env
  );
  assert.equal(resDirectRevoked.status, 403);

  // 4. Mid-session user deactivation fails closed 401
  raw.prepare(`UPDATE wb_users SET status = 'inactive' WHERE id = 'u_staff_app'`).run();
  const resInactiveUser = await root.request(
    '/v1/admin/apps/sample-app/runtime',
    { headers: { Authorization: `Bearer ${staffToken}` } },
    env
  );
  assert.equal(resInactiveUser.status, 401);

  // 5. Missing explicit frontend declaration fails closed 404 MFE_NOT_DECLARED even if asset_integrity_json has digest
  const ownerToken = await makeJwt('u_owner', 'sid_owner', 'owner');
  const noFrontendManifest = makeSampleManifest();
  delete (noFrontendManifest as any).frontend;
  raw
    .prepare(`UPDATE wb_local_installations SET manifest_json = ? WHERE slug = 'sample-app'`)
    .run(JSON.stringify(noFrontendManifest));
  const resNoFrontend = await root.request(
    '/v1/admin/apps/sample-app/runtime',
    { headers: { Authorization: `Bearer ${ownerToken}` } },
    env
  );
  assert.equal(resNoFrontend.status, 404);
  assert.equal(((await resNoFrontend.json()) as any).error_code, 'MFE_NOT_DECLARED');

  // Restore valid manifest, then revoke provisioned host -> 409 APP_HOST_NOT_PROVISIONED
  raw
    .prepare(`UPDATE wb_local_installations SET manifest_json = ? WHERE slug = 'sample-app'`)
    .run(JSON.stringify(manifest));
  raw.prepare(`UPDATE wb_provisioned_hosts SET status = 'revoked' WHERE slug = 'sample-app'`).run();
  const resNoHost = await root.request(
    '/v1/admin/apps/sample-app/runtime',
    { headers: { Authorization: `Bearer ${ownerToken}` } },
    env
  );
  assert.equal(resNoHost.status, 409);
  assert.equal(((await resNoHost.json()) as any).error_code, 'APP_HOST_NOT_PROVISIONED');
});

test('[INTEGRATED-GATEWAY] Core Gateway enforces explicit frontend declaration, double SHA-256, single-bundle closure, strict CORS, and preserves UNSAFE_EXECUTABLE_MIME_TYPES', async () => {
  const { raw, db } = setupCoreDb();
  const mfeScript = 'window.__WEBBIOS_MFE_REGISTRY__?.register("sample-app",{contractVersion:"1.0.0",mount(){}});\n';
  const mfeSha = sha256Hex(mfeScript);
  const releaseDigest = sha256Hex('release-gw-v1');
  const manifest = makeSampleManifest();

  const signingKp = await generateEs256Keypair('core-test-kid-1');
  raw
    .prepare(`INSERT INTO wb_signing_keys (kid, alg, public_jwk_json, state) VALUES (?, 'ES256', ?, 'active')`)
    .run(signingKp.kid, JSON.stringify(signingKp.publicJwk));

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
      `INSERT INTO wb_provisioned_hosts (slug, origin_host, instance_id, worker_script_id, release_digest, descriptor_kid, adapter_plan_id, status)
       VALUES (?, ?, ?, ?, ?, 'kid_pub_1', 'ap_1', 'provisioned')`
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
    CORE_SIGNING_PRIVATE_KEY_JWK: JSON.stringify(signingKp.privateJwk),
    CORE_SIGNING_KEY_ID: signingKp.kid,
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
  assert.equal(okRes.headers.get('access-control-allow-origin'), CORE_ADMIN_ORIGIN);

  // 2. Untrusted Origin receives NO Access-Control-Allow-Origin
  const untrustedRes = await gateway.request(
    `/v1/public/apps/sample-app/_mfe/remoteEntry.js?v=${mfeSha.slice(0, 12)}`,
    { headers: { Origin: 'https://evil.example' } },
    env
  );
  assert.equal(untrustedRes.status, 200);
  assert.equal(untrustedRes.headers.get('access-control-allow-origin'), null);

  // 3. Tampered bytes -> 502 MFE_INTEGRITY_MISMATCH
  upstreamBody = mfeScript + '// tampered';
  const tamperedRes = await gateway.request(
    `/v1/public/apps/sample-app/_mfe/remoteEntry.js?v=${mfeSha.slice(0, 12)}`,
    { headers: { Origin: CORE_ADMIN_ORIGIN } },
    env
  );
  assert.equal(tamperedRes.status, 502);
  assert.equal(((await tamperedRes.json()) as any).error_code, 'MFE_INTEGRITY_MISMATCH');

  // 4. Secondary import chunk violation (even if SHA-256 matched!) -> 502 MFE_SINGLE_BUNDLE_CLOSURE_VIOLATION
  const badClosureScript = 'import x from "./secondary-chunk.js"; window.__WEBBIOS_MFE_REGISTRY__?.register("sample-app",{contractVersion:"1.0.0",mount(){}});\n';
  const badClosureSha = sha256Hex(badClosureScript);
  upstreamBody = badClosureScript;
  raw
    .prepare(`UPDATE wb_local_installations SET asset_integrity_json = ? WHERE slug = 'sample-app'`)
    .run(JSON.stringify({ 'frontend/remoteEntry.js': badClosureSha }));
  const badClosureRes = await gateway.request(
    `/v1/public/apps/sample-app/_mfe/remoteEntry.js?v=${badClosureSha.slice(0, 12)}`,
    { headers: { Origin: CORE_ADMIN_ORIGIN } },
    env
  );
  assert.equal(badClosureRes.status, 502);
  assert.equal(((await badClosureRes.json()) as any).error_code, 'MFE_SINGLE_BUNDLE_CLOSURE_VIOLATION');

  // 5. Generic sanitizeUpstreamResponse WITHOUT verifiedMfeScript STILL blocks application/javascript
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

test('[UNIT] Conservative fail-closed single-bundle closure validator rejects grammar bypasses and accepts valid self-registering bundles', () => {
  const enc = (s: string) => new TextEncoder().encode(s);

  // Positive: valid self-registering bundle with Vietnamese strings, templates, regexes, division & property access
  const validBundle = `(() => {
    const label = "Ứng dụng mẫu — import('./not-code.js') không chạy";
    const re = /^\\/apps\\/[a-z0-9-]+$/i;
    const ratio = (100 + 20) / 3;
    const tpl = \`Tổng: \${ratio} — \${re.test("/apps/sample-app")}\`;
    const helper = { import: "ok", export: "ok" };
    void helper.import;
    window.__WEBBIOS_MFE_REGISTRY__?.register("sample-app", {
      contractVersion: "1.0.0",
      mount(container) {
        container.textContent = label + " | " + tpl;
      },
    });
  })();\n`;
  // Note: object key `{ import: ... }` is conservatively rejected; use quoted key `{"import":"ok"}`
  assert.equal(checkSingleBundleMfeClosure(enc(validBundle)).ok, false);

  const strictValidBundle = validBundle.replace('{ import: "ok", export: "ok" }', '{ "import": "ok", "export": "ok" }');
  assert.deepEqual(checkSingleBundleMfeClosure(enc(strictValidBundle)), { ok: true });

  // Negatives: nested template ${import(...)}, unicode escape, comment-split import, import.meta, export, regex trick, HTML comment, BOM, NUL, ASI slash, missing hook
  const forbiddenCases: Array<[string, Uint8Array, string]> = [
    ['nested template dynamic import', enc('const s = `a ${import("./chunk.js")}`; window.__WEBBIOS_MFE_REGISTRY__.register("a",{});'), 'MFE_SINGLE_BUNDLE_CLOSURE_VIOLATION'],
    ['double-nested template dynamic import', enc('const s = `a ${`b ${import("./chunk.js")}`}`; window.__WEBBIOS_MFE_REGISTRY__.register("a",{});'), 'MFE_SINGLE_BUNDLE_CLOSURE_VIOLATION'],
    ['unicode escaped import', enc('\\u0069mport("./chunk.js"); window.__WEBBIOS_MFE_REGISTRY__.register("a",{});'), 'MFE_UNVERIFIABLE_BUNDLE_SYNTAX'],
    ['comment-split dynamic import', enc('import /* split */ ("./chunk.js"); window.__WEBBIOS_MFE_REGISTRY__.register("a",{});'), 'MFE_SINGLE_BUNDLE_CLOSURE_VIOLATION'],
    ['import.meta access', enc('const u = import.meta.url; window.__WEBBIOS_MFE_REGISTRY__.register("a",{});'), 'MFE_SINGLE_BUNDLE_CLOSURE_VIOLATION'],
    ['export default statement', enc('export default {}; window.__WEBBIOS_MFE_REGISTRY__.register("a",{});'), 'MFE_SINGLE_BUNDLE_CLOSURE_VIOLATION'],
    ['regex containing quote before import', enc('const r = /foo"bar/; import("./chunk.js"); window.__WEBBIOS_MFE_REGISTRY__.register("a",{});'), 'MFE_SINGLE_BUNDLE_CLOSURE_VIOLATION'],
    ['control-paren regex before import', enc('if (true) /foo"bar/; import("./chunk.js"); window.__WEBBIOS_MFE_REGISTRY__.register("a",{});'), 'MFE_SINGLE_BUNDLE_CLOSURE_VIOLATION'],
    ['HTML comment delimiter', enc('<!-- comment\nwindow.__WEBBIOS_MFE_REGISTRY__.register("a",{});'), 'MFE_UNVERIFIABLE_BUNDLE_SYNTAX'],
    ['ASI-ambiguous leading slash', enc('const a = 1\n/foo/g; window.__WEBBIOS_MFE_REGISTRY__.register("a",{});'), 'MFE_UNVERIFIABLE_BUNDLE_SYNTAX'],
    ['unterminated block comment', enc('/* unterminated window.__WEBBIOS_MFE_REGISTRY__.register("a",{});'), 'MFE_UNVERIFIABLE_BUNDLE_SYNTAX'],
    ['UTF-8 BOM', new Uint8Array([0xef, 0xbb, 0xbf, ...enc('window.__WEBBIOS_MFE_REGISTRY__.register("a",{});')]), 'MFE_UNVERIFIABLE_BUNDLE_SYNTAX'],
    ['NUL byte', new Uint8Array([...enc('window.__WEBBIOS_MFE_REGISTRY__.register("a",{});'), 0x00]), 'MFE_UNVERIFIABLE_BUNDLE_SYNTAX'],
    ['missing registry hook in code', enc('// window.__WEBBIOS_MFE_REGISTRY__\nconsole.log("hi");'), 'MFE_REGISTRATION_HOOK_MISSING'],
  ];

  for (const [label, payload, expectedCode] of forbiddenCases) {
    const res = checkSingleBundleMfeClosure(payload);
    assert.equal(res.ok, false, `Expected "${label}" to fail closed`);
    assert.equal((res as { ok: false; code: string }).code, expectedCode, `Wrong error code for "${label}"`);
  }
});

test('[INTEGRATED-LIFECYCLE] Real commitOperationReceipt syncs wb_menus.translations on install, deletes stale app menus on update (preserving system menus), and handles disable/enable/uninstall', async () => {
  const { raw, db } = setupCoreDb();
  const pubKp = await generateEs256Keypair('pub-mfe-1');
  const adapterKp = await generateEs256Keypair('adp-mfe-1');
  const nowSec = Math.floor(Date.now() / 1000);
  const nowIso = new Date(nowSec * 1000).toISOString();
  const execToken = 'wb_exec_test_token_mfe_0123456789';
  const execTokenHash = await appSha256Hex(execToken);

  // Seed owner session + one Core system menu that MUST never be deleted by app updates/uninstalls
  raw.exec(`
    INSERT INTO wb_roles (id, name, slug) VALUES ('role_owner', 'Owner', 'owner');
    INSERT INTO wb_users (id, email, role_id, status) VALUES ('u_owner', 'owner@example.test', 'role_owner', 'active');
    INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at) VALUES ('sid_owner', 'u_owner', 'rt_owner', '2099-01-01T00:00:00Z');
    INSERT INTO wb_menus (id, label, icon, path, permission_slug, app_slug, is_visible, is_system, translations)
    VALUES ('sys_dashboard', 'Dashboard', 'Home', '/', NULL, NULL, 1, 1, '{"vi":"Tổng quan","en":"Dashboard"}');
  `);

  const ownerJwt = await sign(
    { sub: 'u_owner', sid: 'sid_owner', role: 'owner', authType: 'jwt', exp: nowSec + 3600 },
    JWT_SECRET,
    'HS256'
  );

  const env: any = {
    DB: db,
    JWT_SECRET,
    CORE_INSTANCE_ID: INSTANCE_ID,
    CORE_DOMAIN_MODE: 'custom_domain',
    CORE_DOMAIN_READINESS: 'verified',
    CORE_ADMIN_ORIGIN: CORE_ADMIN_ORIGIN,
    CORE_API_ORIGIN: CORE_ISSUER,
    CORE_RELEASE_VERSION: '1.0.0-rc.3',
    CORE_API_VERSION: '1.0.0-rc.3',
    CORE_API_RELEASE_DIGEST: '1'.repeat(64),
    CORE_DASHBOARD_VERSION: '1.0.0-rc.3',
    CORE_DASHBOARD_RELEASE_DIGEST: '2'.repeat(64),
    CORE_OVERLAY_CONFIG_VERSION: '1',
    CORE_OVERLAY_DIGEST: '9'.repeat(64),
    GATEWAY_ALLOWED_ZONE_SUFFIX: '.example.test',
    RELEASE_PUBLISHER_JWKS_JSON: JSON.stringify({ keys: [{ ...pubKp.publicJwk, kid: pubKp.kid }] }),
    ADAPTER_SIGNING_JWKS_JSON: JSON.stringify({ keys: [{ ...adapterKp.publicJwk, kid: adapterKp.kid }] }),
    EXECUTOR_ISSUER,
    EXECUTOR_CLAIM_TOKEN_HASH: execTokenHash,
  };

  const mfeV1Sha = sha256Hex('window.__WEBBIOS_MFE_REGISTRY__?.register("sample-app",{contractVersion:"1.0.0",mount(){}});');
  const mfeV2Sha = sha256Hex('window.__WEBBIOS_MFE_REGISTRY__?.register("sample-app",{contractVersion:"1.0.0",mount(){return 2;}});');
  const digestV1 = sha256Hex('bundle-v1');
  const digestV2 = sha256Hex('bundle-v2');

  const manifestV1 = makeSampleManifest({
    identity: { slug: 'sample-app', name: 'Sample App', version: '1.0.0', publisher: 'first-party', license: 'AGPL-3.0-only' },
    menus: [
      {
        id: 'items',
        labelKey: 'sample.items',
        route: '/apps/sample-app/items',
        icon: 'Box',
        permissionSlug: 'sample-app.items.read',
        translations: { vi: 'Danh mục v1', en: 'Items v1' },
      },
      {
        id: 'legacy-tab',
        labelKey: 'sample.legacyTab',
        route: '/apps/sample-app/legacy',
        icon: 'Archive',
        permissionSlug: 'sample-app.items.read',
        translations: { vi: 'Tab cũ', en: 'Legacy Tab' },
      },
    ],
  });

  const manifestV2 = makeSampleManifest({
    identity: { slug: 'sample-app', name: 'Sample App', version: '1.1.0', publisher: 'first-party', license: 'AGPL-3.0-only' },
    menus: [
      {
        id: 'items',
        labelKey: 'sample.items',
        route: '/apps/sample-app/items',
        icon: 'Box',
        permissionSlug: 'sample-app.items.read',
        translations: { vi: 'Danh mục v2', en: 'Items v2' },
      },
    ],
  });

  async function executeLifecycleOp(
    opType: 'install' | 'update',
    version: string,
    digest: string,
    mfeSha: string,
    manifestObj: any,
    suffix: string,
    expectedEpoch: number
  ) {
    const manifestSource = JSON.stringify(manifestObj, null, 2);
    const descJwt = await signReleaseDescriptor(
      {
        schemaVersion: '1.0.0',
        releaseId: `rel_sample_${suffix}`,
        artifactType: 'app',
        slug: 'sample-app',
        version,
        bundleSha256: digest,
        migrationsDigests: [],
        assetIntegrityManifest: {
          'api/dist/index.js': digest,
          [APP_MANIFEST_ASSET_KEY]: await appSha256Hex(manifestSource),
          'frontend/remoteEntry.js': mfeSha,
        },
        issuedAt: nowSec,
        publisher: 'first-party',
      },
      pubKp.kid,
      pubKp.privateKey
    );

    const planRes = await adminAppsRoute.fetch(
      new Request('https://api.example.test/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: opType,
          signedDescriptorJwt: descJwt,
          manifest: manifestSource,
          targetOriginHost: 'sample-app.apps.example.test',
          resourceRefs: [],
        }),
      }),
      env
    );
    const planJson: any = await planRes.json();
    assert.equal(planRes.status, 201, `plan ${suffix} failed: ${JSON.stringify(planJson)}`);
    const opId = planJson.data.opId as string;
    const planHash = planJson.data.planHash as string;

    const appRes = await adminAppsRoute.fetch(
      new Request(`https://api.example.test/plans/${opId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedPlanHash: planHash }),
      }),
      env
    );
    assert.equal(appRes.status, 200, `approve ${suffix} failed: ${await appRes.clone().text()}`);

    const claimRes = await updatesRoute.fetch(
      new Request(`https://api.example.test/operations/${opId}/claim`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${execToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedPlanHash: planHash, claimId: `cl_${suffix}`, claimNonce: `cn_${suffix}` }),
      }),
      env
    );
    const claimJson: any = await claimRes.json();
    assert.equal(claimRes.status, 200, `claim ${suffix} failed: ${JSON.stringify(claimJson)}`);
    const effectiveEpoch = Number(claimJson.data?.effectiveInstallationEpoch ?? expectedEpoch);

    const adapterPlanJwt = await signOperatorAdapterPlan(
      {
        schemaVersion: '1.0.0',
        planId: `ap_${suffix}`,
        slug: 'sample-app',
        instanceId: INSTANCE_ID,
        originHost: 'sample-app.apps.example.test',
        workerScriptId: 'wb-app-sample-app',
        releaseDigest: digest,
        installationEpoch: effectiveEpoch,
        workersDevDisabled: true,
        previewUrlsDisabled: true,
        approvedBy: 'u_owner',
        approvedAt: nowSec,
      },
      adapterKp.kid,
      adapterKp.privateKey
    );

    const receiptJwt = await signOperationReceipt(
      {
        schemaVersion: '1.0.0',
        iss: EXECUTOR_ISSUER,
        aud: INSTANCE_ID,
        opId,
        planHash,
        claimId: `cl_${suffix}`,
        receiptNonce: `rcpt_${suffix}`,
        outcome: 'succeeded',
        sideEffectsStarted: true,
        readinessVerified: true,
        readinessCheckedAt: nowIso,
        deploymentId: `dep_${suffix}`,
        observedAppVersion: version,
        observedAppDigest: digest,
        signedAdapterPlanJwt: adapterPlanJwt,
        iat: nowSec,
        exp: nowSec + 600,
      },
      adapterKp.kid,
      adapterKp.privateKey
    );

    const commitRes = await updatesRoute.fetch(
      new Request(`https://api.example.test/operations/${opId}/receipt`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${execToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ receiptJwt }),
      }),
      env
    );
    const commitJson: any = await commitRes.json();
    assert.equal(commitRes.status, 200, `receipt ${suffix} failed: ${JSON.stringify(commitJson)}`);
    assert.equal(commitJson.finalState, 'succeeded');
  }

  // 1. Install v1.0.0 -> 2 menus persisted with exact VI/EN translations JSON
  await executeLifecycleOp('install', '1.0.0', digestV1, mfeV1Sha, manifestV1, 'v1', 1);
  const menusAfterV1 = raw.prepare(`SELECT id, translations, is_visible FROM wb_menus WHERE app_slug = 'sample-app' ORDER BY id`).all() as any[];
  assert.equal(menusAfterV1.length, 2);
  assert.deepEqual(JSON.parse(menusAfterV1[0].translations), { vi: 'Danh mục v1', en: 'Items v1' });
  assert.deepEqual(JSON.parse(menusAfterV1[1].translations), { vi: 'Tab cũ', en: 'Legacy Tab' });

  // 2. Disable -> is_visible = 0; Enable -> is_visible = 1
  const disRes = await adminAppsRoute.fetch(
    new Request('https://api.example.test/sample-app/disable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(disRes.status, 200);
  assert.equal((raw.prepare(`SELECT COUNT(*) AS c FROM wb_menus WHERE app_slug = 'sample-app' AND is_visible = 0`).get() as any).c, 2);

  const enRes = await adminAppsRoute.fetch(
    new Request('https://api.example.test/sample-app/enable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(enRes.status, 200);
  assert.equal((raw.prepare(`SELECT COUNT(*) AS c FROM wb_menus WHERE app_slug = 'sample-app' AND is_visible = 1`).get() as any).c, 2);

  // 3. Update v1.0.0 -> v1.1.0: stale menu 'sample-app:legacy-tab' DELETED, 'sample-app:items' translations UPDATED, system menu UNTOUCHED
  await executeLifecycleOp('update', '1.1.0', digestV2, mfeV2Sha, manifestV2, 'v2', 2);
  const menusAfterV2 = raw.prepare(`SELECT id, translations, is_visible FROM wb_menus WHERE app_slug = 'sample-app' ORDER BY id`).all() as any[];
  assert.equal(menusAfterV2.length, 1);
  assert.equal(menusAfterV2[0].id, 'sample-app:items');
  assert.deepEqual(JSON.parse(menusAfterV2[0].translations), { vi: 'Danh mục v2', en: 'Items v2' });
  assert.equal((raw.prepare(`SELECT COUNT(*) AS c FROM wb_menus WHERE id = 'sys_dashboard'`).get() as any).c, 1);

  // 4. Uninstall -> all app menus DELETED, system menu STILL preserved
  const uninstRes = await adminAppsRoute.fetch(
    new Request('https://api.example.test/sample-app', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(uninstRes.status, 200);
  assert.equal((raw.prepare(`SELECT COUNT(*) AS c FROM wb_menus WHERE app_slug = 'sample-app'`).get() as any).c, 0);
  assert.equal((raw.prepare(`SELECT COUNT(*) AS c FROM wb_menus WHERE id = 'sys_dashboard'`).get() as any).c, 1);
});

test('HttpsCustomDomainTransport allows JS MIME strictly for verified MFE routes and still blocks non-JS MFE & non-MFE JS', async () => {
  const { HttpsCustomDomainTransport, GatewayTransportError, sanitizeUpstreamResponse } = await import(
    '../gateway/app-transport'
  );

  const mfeSource = `(function(){'use strict';window.__WEBBIOS_MFE_REGISTRY__?.register('sample-app',{contractVersion:'1.0.0',mount(){}});})();\n`;
  const mfeBytes = new TextEncoder().encode(mfeSource);
  const hashBuf = await crypto.subtle.digest('SHA-256', mfeBytes);
  const mfeSha = Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  // 1. Real HttpsCustomDomainTransport with allowVerifiedMfeJsContentType: true passes JS to sanitizeUpstreamResponse
  const jsTransport = new HttpsCustomDomainTransport({
    fetchImpl: async () =>
      new Response(mfeSource, {
        status: 200,
        headers: { 'Content-Type': 'application/javascript; charset=utf-8' },
      }),
  });
  const upstreamMfe = await jsTransport.invoke(
    {
      appSlug: 'sample-app',
      instanceId: 'inst_1',
      releaseVersion: '1.0.0',
      transportType: 'https-custom-domain',
      endpoint: 'sample-app.example.test',
      allowVerifiedMfeJsContentType: true,
    },
    new Request('https://sample-app.example.test/_mfe/remoteEntry.js', { method: 'GET' }),
    5000
  );
  assert.equal(upstreamMfe.status, 200);
  const sanitized = await sanitizeUpstreamResponse({
    upstreamResponse: upstreamMfe,
    method: 'GET',
    isAuthenticated: false,
    correlationId: 'corr-mfe-real-transport-1',
    serverTiming: 'up;dur=1.0',
    verifiedMfeScript: {
      expectedSha256: mfeSha,
      allowCorsOrigin: 'https://admin.example.test',
    },
  });
  assert.equal(sanitized.status, 200);
  assert.equal(sanitized.headers.get('access-control-allow-origin'), 'https://admin.example.test');
  assert.equal(sanitized.headers.get('content-type'), 'application/javascript; charset=utf-8');
  assert.equal(await sanitized.text(), mfeSource);

  // 2. Verified MFE route returning text/html STILL fails closed (502 MFE_INVALID_CONTENT_TYPE)
  const htmlTransport = new HttpsCustomDomainTransport({
    fetchImpl: async () =>
      new Response('<html><body>evil</body></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      }),
  });
  await assert.rejects(
    () =>
      htmlTransport.invoke(
        {
          appSlug: 'sample-app',
          instanceId: 'inst_1',
          releaseVersion: '1.0.0',
          transportType: 'https-custom-domain',
          endpoint: 'sample-app.example.test',
          allowVerifiedMfeJsContentType: true,
        },
        new Request('https://sample-app.example.test/_mfe/remoteEntry.js', { method: 'GET' }),
        5000
      ),
    (err: unknown) => err instanceof GatewayTransportError && err.status === 502 && err.code === 'MFE_INVALID_CONTENT_TYPE'
  );

  // 3. Non-MFE route returning application/javascript STILL fails closed (502 UNSAFE_UPSTREAM_CONTENT_TYPE)
  await assert.rejects(
    () =>
      jsTransport.invoke(
        {
          appSlug: 'sample-app',
          instanceId: 'inst_1',
          releaseVersion: '1.0.0',
          transportType: 'https-custom-domain',
          endpoint: 'sample-app.example.test',
        },
        new Request('https://sample-app.example.test/v2/customers', { method: 'GET' }),
        5000
      ),
    (err: unknown) =>
      err instanceof GatewayTransportError && err.status === 502 && err.code === 'UNSAFE_UPSTREAM_CONTENT_TYPE'
  );
});
