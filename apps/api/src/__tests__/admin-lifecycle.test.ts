import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sign } from 'hono/jwt';

import workerDefault from '../index';
import authApp from '../routes/admin/auth';
import appsApp from '../routes/admin/apps';
import updatesApp from '../routes/admin/updates';
import settingsApp from '../routes/admin/settings';
import publicApp from '../routes/public';
import { hashPassword, sha256Hex } from '../utils/crypto';
import { generateEs256KeyPair } from '../foundation/delegation-jwt';
import { signReleaseDescriptor } from '../foundation/manifest-validator';
import {
  dispatchApprovedOperation,
  signOperationReceipt,
  signOperatorAdapterPlan,
} from '../foundation/registry-repo';
import type { Env } from '../bindings';

const MIGRATION_0017_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0017_foundation_registry.sql');
const MIGRATION_0018_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0018_keys_and_replay.sql');

const JWT_SECRET = 'admin-lifecycle-test-secret-minimum-32-chars!';
const INSTANCE_ID = 'inst-lifecycle-test-01';
const EXECUTOR_ISSUER = 'https://executor.example.org';
const EXECUTOR_TOKEN = 'wb_exec_tok_test_only_1234567890abcdef';
const API_KEY_RAW = 'wb_sk_test_admin_wildcard_key_123456';
const DIGEST_API_V1 = '1'.repeat(64);
const DIGEST_DASH_V1 = '2'.repeat(64);
const DIGEST_API_V2 = '3'.repeat(64);
const DIGEST_DASH_V2 = '4'.repeat(64);
const DIGEST_DASH_DRIFT = '5'.repeat(64);
const DIGEST_CRM_V1 = 'a'.repeat(64);
const DIGEST_CRM_V11 = 'b'.repeat(64);
const DIGEST_CRM_V12 = 'c'.repeat(64);
const DIGEST_REPAIR_V1 = 'd'.repeat(64);
const DIGEST_CORE_V2 = 'e'.repeat(64);

function createSqliteD1(): { db: D1Database; raw: DatabaseSync; executedSql: string[] } {
  const raw = new DatabaseSync(':memory:');
  const executedSql: string[] = [];
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(`
    CREATE TABLE wb_roles (
      id text PRIMARY KEY NOT NULL,
      name text NOT NULL,
      slug text NOT NULL UNIQUE,
      description text,
      is_system integer NOT NULL DEFAULT 0,
      created_at text NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_permissions (
      id text PRIMARY KEY NOT NULL,
      name text NOT NULL,
      slug text NOT NULL UNIQUE,
      group_name text NOT NULL,
      description text,
      sort_order integer NOT NULL DEFAULT 0,
      translations text DEFAULT '{}'
    );
    CREATE TABLE wb_role_permissions (
      role_id text NOT NULL REFERENCES wb_roles(id) ON DELETE CASCADE,
      permission_id text NOT NULL REFERENCES wb_permissions(id) ON DELETE CASCADE,
      PRIMARY KEY (role_id, permission_id)
    );
    CREATE TABLE wb_user_permissions (
      user_id text NOT NULL,
      permission_id text NOT NULL,
      PRIMARY KEY (user_id, permission_id)
    );
    CREATE TABLE wb_users (
      id text PRIMARY KEY NOT NULL,
      email text UNIQUE,
      phone text,
      username text UNIQUE,
      password_hash text NOT NULL,
      first_name text,
      last_name text,
      avatar_url text,
      dob text,
      gender text,
      role_id text NOT NULL REFERENCES wb_roles(id),
      status text NOT NULL DEFAULT 'active',
      last_login_at text,
      created_at text NOT NULL DEFAULT (datetime('now')),
      updated_at text NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_sessions (
      id text PRIMARY KEY NOT NULL,
      user_id text NOT NULL REFERENCES wb_users(id) ON DELETE CASCADE,
      refresh_token text UNIQUE NOT NULL,
      user_agent text,
      ip_address text,
      expires_at text NOT NULL,
      created_at text NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_api_keys (
      id text PRIMARY KEY NOT NULL,
      name text NOT NULL,
      secret_hash text UNIQUE NOT NULL,
      secret_prefix text NOT NULL,
      scopes text NOT NULL DEFAULT '[]',
      status text NOT NULL DEFAULT 'active',
      created_by text NOT NULL REFERENCES wb_users(id),
      expires_at text,
      last_used_at text,
      request_count integer DEFAULT 0,
      created_at text NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_media (
      id text PRIMARY KEY NOT NULL,
      parent_id text,
      filename text NOT NULL,
      r2_key text NOT NULL UNIQUE,
      mime_type text,
      size integer,
      created_at text NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_settings (
      key text PRIMARY KEY NOT NULL,
      value text NOT NULL,
      group_name text NOT NULL DEFAULT 'general',
      created_at text NOT NULL DEFAULT (datetime('now')),
      updated_at text NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_menus (
      id text PRIMARY KEY NOT NULL,
      parent_id text,
      label text NOT NULL,
      icon text,
      path text,
      app_slug text,
      sort_order integer DEFAULT 0,
      is_visible integer DEFAULT 1,
      permission_slug text
    );
    CREATE TABLE wb_audit_logs (
      id text PRIMARY KEY NOT NULL,
      user_id text,
      action text NOT NULL,
      resource_type text NOT NULL,
      resource_id text,
      resource_title text,
      changes text,
      ip_address text,
      user_agent text,
      route text,
      created_at text NOT NULL DEFAULT (datetime('now'))
    );
  `);
  raw.exec(fs.readFileSync(MIGRATION_0017_PATH, 'utf8'));
  raw.exec(fs.readFileSync(MIGRATION_0018_PATH, 'utf8'));

  const normalizeParams = (params: unknown[]) =>
    params.map((v) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v));

  const db = {
    prepare(query: string) {
      let params: unknown[] = [];
      const stmtApi: any = {
        bind(...args: unknown[]) {
          params = normalizeParams(args);
          return stmtApi;
        },
        async first() {
          executedSql.push(query);
          const row = raw.prepare(query).get(...(params as any[]));
          return row ? { ...row } : null;
        },
        async all() {
          executedSql.push(query);
          const results = raw.prepare(query).all(...(params as any[])).map((r: any) => ({ ...r }));
          return { results, success: true, meta: {} };
        },
        async raw() {
          executedSql.push(query);
          const rows = raw.prepare(query).all(...(params as any[]));
          return rows.map((r: any) => Object.values(r));
        },
        async run() {
          executedSql.push(query);
          const info = raw.prepare(query).run(...(params as any[]));
          return { success: true, meta: { changes: Number(info.changes ?? 0) } };
        },
        _execSync() {
          executedSql.push(query);
          const info = raw.prepare(query).run(...(params as any[]));
          return { success: true, meta: { changes: Number(info.changes ?? 0) } };
        },
      };
      return stmtApi;
    },
    async batch(stmts: any[]) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const results = stmts.map((s) => s._execSync());
        raw.exec('COMMIT');
        return results;
      } catch (err) {
        raw.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(sqlText: string) {
      executedSql.push(sqlText);
      raw.exec(sqlText);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;

  return { db, raw, executedSql };
}

function makeAppManifestV2(opts: {
  slug: string;
  name: string;
  version: string;
  coreRange?: string;
  requiredDeps?: Array<{ slug: string; contractId: string; versionRange: string }>;
  exports?: Array<{ contractId: string; version: string }>;
}) {
  return {
    schemaVersion: '2.0.0',
    identity: {
      slug: opts.slug,
      name: opts.name,
      version: opts.version,
      publisher: 'first-party',
      license: 'AGPL-3.0-only',
    },
    compatibility: {
      core: opts.coreRange ?? '>=2.1.0-rc.1 <3.0.0',
      sdk: '>=2.0.0-rc.1 <3.0.0',
      ui: '>=2.0.0-rc.1 <3.0.0',
      minInfraProfile: 'free',
    },
    dependencies: {
      required: opts.requiredDeps ?? [],
      optional: [],
    },
    backend: {
      workerEntry: 'api/dist/index.js',
      transportCapabilities: ['https-custom-domain'],
      readinessPath: '/_internal/ready',
      routes: {
        public: [],
        admin: [{ method: 'GET', path: '/v1/items', requiredScopes: [`${opts.slug}.items.read`] }],
      },
    },
    permissions: [{ slug: `${opts.slug}.items.read`, description: `Read ${opts.slug} items` }],
    capabilities: ['inter-app.broker'],
    menus: [
      {
        id: `${opts.slug}-home`,
        labelKey: `${opts.slug}.menu.home`,
        route: `/apps/${opts.slug}`,
        icon: 'Box',
      },
    ],
    resources: { d1: [{ logicalName: 'primary_db', required: true }] },
    migrations: { engine: 'd1-sqlite', ordered: [] },
    lifecycle: {
      disablePolicy: 'block-traffic',
      uninstallDataPolicy: 'retain',
      readinessPath: '/_internal/ready',
    },
    exports: opts.exports ?? [],
  };
}

async function setupFixture() {
  const { db, raw, executedSql } = createSqliteD1();
  const publisherKp = { ...(await generateEs256KeyPair()), kid: 'pub-key-1' };
  const adapterKp = { ...(await generateEs256KeyPair()), kid: 'adp-key-1' };
  const untrustedKp = { ...(await generateEs256KeyPair()), kid: 'evil-key-1' };
  const execTokenHash = await sha256Hex(EXECUTOR_TOKEN);
  const apiKeyHash = await sha256Hex(API_KEY_RAW);
  const ownerPwHash = await hashPassword('CorrectHorseBatteryStaple!2026');

  raw.prepare(`INSERT INTO wb_roles (id, name, slug, is_system) VALUES ('r_owner', 'Owner', 'owner', 1)`).run();
  raw.prepare(`INSERT INTO wb_roles (id, name, slug, is_system) VALUES ('r_staff', 'Staff', 'staff', 1)`).run();
  raw.prepare(
    `INSERT INTO wb_users (id, email, password_hash, first_name, last_name, role_id, status)
     VALUES ('u_owner', 'owner@example.org', ?, 'Owner', 'One', 'r_owner', 'active')`
  ).run(ownerPwHash);
  raw.prepare(
    `INSERT INTO wb_users (id, email, password_hash, first_name, last_name, role_id, status)
     VALUES ('u_owner_b', 'owner-b@example.org', ?, 'Owner', 'Two', 'r_owner', 'active')`
  ).run(ownerPwHash);
  raw.prepare(
    `INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at)
     VALUES ('sid_owner', 'u_owner', 'rt_initial_owner', '2099-01-01T00:00:00.000Z')`
  ).run();
  raw.prepare(
    `INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at)
     VALUES ('sid_owner_b', 'u_owner_b', 'rt_initial_owner_b', '2099-01-01T00:00:00.000Z')`
  ).run();
  raw.prepare(
    `INSERT INTO wb_api_keys (id, name, secret_hash, secret_prefix, scopes, status, created_by)
     VALUES ('k_admin', 'Automation', ?, 'wb_sk_te', '["*"]', 'active', 'u_owner')`
  ).run(apiKeyHash);

  const exp = Math.floor(Date.now() / 1000) + 3600;
  const ownerJwt = await sign({ sub: 'u_owner', sid: 'sid_owner', role: 'owner', exp }, JWT_SECRET);
  const ownerBJwt = await sign({ sub: 'u_owner_b', sid: 'sid_owner_b', role: 'owner', exp }, JWT_SECRET);

  const env: Env = {
    DB: db,
    STORAGE: {} as R2Bucket,
    JWT_SECRET,
    CORE_INSTANCE_ID: INSTANCE_ID,
    CORE_DOMAIN_MODE: 'custom_domain',
    CORE_DOMAIN_READINESS: 'verified',
    CORE_ADMIN_ORIGIN: 'https://admin.example.org',
    CORE_API_ORIGIN: 'https://api.example.org',
    CORE_RELEASE_VERSION: '2.1.0-rc.1',
    CORE_API_VERSION: '2.1.0-rc.1',
    CORE_API_RELEASE_DIGEST: DIGEST_API_V1,
    CORE_DASHBOARD_VERSION: '2.1.0-rc.1',
    CORE_DASHBOARD_RELEASE_DIGEST: DIGEST_DASH_V1,
    CORE_OVERLAY_CONFIG_VERSION: '1',
    CORE_OVERLAY_DIGEST: '9'.repeat(64),
    GATEWAY_ALLOWED_ZONE_SUFFIX: '.example.org',
    RELEASE_PUBLISHER_JWKS_JSON: JSON.stringify({ keys: [{ ...publisherKp.publicJwk, kid: publisherKp.kid }] }),
    ADAPTER_SIGNING_JWKS_JSON: JSON.stringify({ keys: [{ ...adapterKp.publicJwk, kid: adapterKp.kid }] }),
    EXECUTOR_ISSUER,
    EXECUTOR_CLAIM_TOKEN_HASH: execTokenHash,
  };

  const signDesc = async (params: {
    artifactType: 'core' | 'app';
    slug: string;
    version: string;
    bundleSha256: string;
    releaseId?: string;
  }) => {
    const nowSec = Math.floor(Date.now() / 1000);
    return signReleaseDescriptor(
      {
        schemaVersion: '1.0.0',
        artifactType: params.artifactType,
        releaseId: params.releaseId ?? `rel_${params.slug}_${params.version}`,
        slug: params.slug,
        version: params.version,
        bundleSha256: params.bundleSha256,
        migrationsDigests: [],
        assetIntegrityManifest: { 'api/dist/index.js': params.bundleSha256 },
        issuedAt: nowSec,
        publisher: 'first-party',
      },
      publisherKp.kid,
      publisherKp.privateKey
    );
  };

  return { db, raw, executedSql, env, ownerJwt, ownerBJwt, publisherKp, adapterKp, untrustedKp, signDesc };
}

test('F-FIN-02: login, logout revokes exact session, atomic refresh rotation stops concurrent replay, change-password revokes all sessions', async () => {
  const { raw, env } = await setupFixture();

  // 1. Login yields accessToken + refreshToken
  const loginRes = await authApp.fetch(
    new Request('https://api.example.org/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@example.org', password: 'CorrectHorseBatteryStaple!2026' }),
    }),
    env
  );
  assert.equal(loginRes.status, 200);
  const loginBody: any = await loginRes.json();
  assert.ok(loginBody.accessToken);
  assert.ok(loginBody.refreshToken);

  // 2. Concurrent refresh with same refresh token -> strictly one succeeds (200), replay fails (401)
  const makeRefreshReq = (rt: string) =>
    authApp.fetch(
      new Request('https://api.example.org/refresh-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: rt }),
      }),
      env
    );
  const [r1, r2] = await Promise.all([makeRefreshReq(loginBody.refreshToken), makeRefreshReq(loginBody.refreshToken)]);
  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 401], 'Atomic refresh rotation must permit only one single-use consumption');
  const winnerBody: any = r1.status === 200 ? await r1.json() : await r2.json();
  assert.ok(winnerBody.accessToken);
  assert.notEqual(winnerBody.refreshToken, loginBody.refreshToken);

  // 3. Replaying old token again fails closed
  const rReplay = await makeRefreshReq(loginBody.refreshToken);
  assert.equal(rReplay.status, 401);

  // 4. API key cannot call /logout (403 HUMAN_SESSION_REQUIRED)
  const apiKeyLogout = await authApp.fetch(
    new Request('https://api.example.org/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${API_KEY_RAW}` },
    }),
    env
  );
  assert.equal(apiKeyLogout.status, 403);

  // 5. Human JWT /logout revokes only that exact session (sid_owner remains intact)
  const logoutRes = await authApp.fetch(
    new Request('https://api.example.org/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${winnerBody.accessToken}` },
    }),
    env
  );
  assert.equal(logoutRes.status, 200);
  const meAfterLogout = await authApp.fetch(
    new Request('https://api.example.org/me', {
      headers: { Authorization: `Bearer ${winnerBody.accessToken}` },
    }),
    env
  );
  assert.equal(meAfterLogout.status, 401);
  const untouched = raw.prepare(`SELECT id FROM wb_sessions WHERE id = 'sid_owner'`).get();
  assert.ok(untouched, 'Logging out one session must not erase another active session');

  // 6. Login twice and call /change-password -> revokes ALL sessions for u_owner
  const lA: any = await (
    await authApp.fetch(
      new Request('https://api.example.org/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'owner@example.org', password: 'CorrectHorseBatteryStaple!2026' }),
      }),
      env
    )
  ).json();

  const chgRes = await authApp.fetch(
    new Request('https://api.example.org/change-password', {
      method: 'POST',
      headers: { Authorization: `Bearer ${lA.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        currentPassword: 'CorrectHorseBatteryStaple!2026',
        newPassword: 'BrandNewStrongPassword!2027',
      }),
    }),
    env
  );
  assert.equal(chgRes.status, 200);
  const remainingOwnerSessions: any = raw
    .prepare(`SELECT COUNT(*) AS cnt FROM wb_sessions WHERE user_id = 'u_owner'`)
    .get();
  assert.equal(Number(remainingOwnerSessions.cnt), 0);
  const otherUserSession = raw.prepare(`SELECT id FROM wb_sessions WHERE user_id = 'u_owner_b'`).get();
  assert.ok(otherUserSession, 'Changing password must not revoke another user session');
});

test('R2-IR-03 settings isolation, atomic PUT rollback, reserved prefix filtering, cross-user domain guidance dismissal, and public metadata', async () => {
  const { raw, env, ownerJwt, ownerBJwt } = await setupFixture();
  const freeEnv: Env = {
    ...env,
    CORE_DOMAIN_MODE: 'free_domain',
    CORE_DOMAIN_READINESS: 'pending',
    CORE_ADMIN_ORIGIN: `https://demo.${['pages', 'dev'].join('.')}`,
    CORE_API_ORIGIN: `https://demo.acct.${['workers', 'dev'].join('.')}`,
  };

  // Seed reserved internal key + normal key
  raw.prepare(`INSERT INTO wb_settings (key, value) VALUES ('site_title', '"Initial"')`).run();
  raw.prepare(
    `INSERT INTO wb_settings (key, value) VALUES ('instance.runtime.observed_core', ?)`
  ).run(JSON.stringify({ coreReleaseVersion: '2.1.0-rc.1', apiVersion: '2.1.0-rc.1', apiReleaseDigest: DIGEST_API_V1, dashboardVersion: '2.1.0-rc.1', dashboardReleaseDigest: DIGEST_DASH_V1 }));
  raw.prepare(`INSERT INTO wb_settings (key, value) VALUES ('cloudflare.internal', '"hidden"')`).run();

  // Legacy wiki deploy status disabled fail-closed 503
  const wikiRes = await settingsApp.fetch(
    new Request('https://api.example.org/wiki-deploy-status/job_1', {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    freeEnv
  );
  assert.equal(wikiRes.status, 503);

  // GET / filters out all reserved prefixes
  const getRes = await settingsApp.fetch(
    new Request('https://api.example.org/', { headers: { Authorization: `Bearer ${ownerJwt}` } }),
    freeEnv
  );
  assert.equal(getRes.status, 200);
  const getBody: any = await getRes.json();
  const dataObj = getBody.data ?? getBody;
  assert.equal(dataObj.site_title, 'Initial');
  assert.equal(dataObj['instance.runtime.observed_core'], undefined);
  assert.equal(dataObj['cloudflare.internal'], undefined);

  // PUT / with 1 valid key + 1 reserved key MUST reject (403) with ZERO writes to site_title
  const badPut = await settingsApp.fetch(
    new Request('https://api.example.org/', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ site_title: 'ShouldNotWrite', 'instance.runtime.spoof': 'bad' }),
    }),
    freeEnv
  );
  assert.equal(badPut.status, 403);
  const afterBadPut: any = raw.prepare(`SELECT value FROM wb_settings WHERE key = 'site_title'`).get();
  assert.equal(afterBadPut.value, '"Initial"');

  // GET /domain-status shows basic_t2 and not dismissed for both owner A and owner B
  const dsA1: any = await (
    await settingsApp.fetch(
      new Request('https://api.example.org/domain-status', { headers: { Authorization: `Bearer ${ownerJwt}` } }),
      freeEnv
    )
  ).json();
  assert.equal(dsA1.data.domainMode, 'free_domain');
  assert.equal(dsA1.data.transportProfile, 'basic_t2');
  assert.equal(dsA1.data.dismissed, false);
  assert.equal(dsA1.data.shouldShowBanner, true);

  // API key blocked from dismissing (403)
  const keyDismiss = await settingsApp.fetch(
    new Request('https://api.example.org/domain-guidance/dismiss', {
      method: 'POST',
      headers: { Authorization: `Bearer ${API_KEY_RAW}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capabilitiesFingerprint: dsA1.data.capabilitiesFingerprint }),
    }),
    freeEnv
  );
  assert.equal(keyDismiss.status, 403);

  // Stale fingerprint rejected (409)
  const staleDismiss = await settingsApp.fetch(
    new Request('https://api.example.org/domain-guidance/dismiss', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capabilitiesFingerprint: '0'.repeat(64) }),
    }),
    freeEnv
  );
  assert.equal(staleDismiss.status, 409);

  // Owner A dismisses with matching fingerprint (idempotent)
  const okDismiss = await settingsApp.fetch(
    new Request('https://api.example.org/domain-guidance/dismiss', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capabilitiesFingerprint: dsA1.data.capabilitiesFingerprint }),
    }),
    freeEnv
  );
  assert.equal(okDismiss.status, 200);

  const dsA2: any = await (
    await settingsApp.fetch(
      new Request('https://api.example.org/domain-status', { headers: { Authorization: `Bearer ${ownerJwt}` } }),
      freeEnv
    )
  ).json();
  assert.equal(dsA2.data.dismissed, true);

  // Owner B remains unaffected (strict per-user isolation)
  const dsB: any = await (
    await settingsApp.fetch(
      new Request('https://api.example.org/domain-status', { headers: { Authorization: `Bearer ${ownerBJwt}` } }),
      freeEnv
    )
  ).json();
  assert.equal(dsB.data.dismissed, false);
  assert.equal(dsB.data.shouldShowBanner, true);

  // Public instance-metadata: 503 when unconfigured, 200 no-store when configured
  const uncfgMeta = await publicApp.fetch(
    new Request('https://api.example.org/instance-metadata'),
    { ...env, CORE_INSTANCE_ID: undefined }
  );
  assert.equal(uncfgMeta.status, 503);

  const cfgMeta = await publicApp.fetch(new Request('https://api.example.org/instance-metadata'), env);
  assert.equal(cfgMeta.status, 200);
  assert.ok((cfgMeta.headers.get('cache-control') || '').includes('no-store'));
  const metaJson: any = await cfgMeta.json();
  assert.equal(metaJson.configured, true);
  assert.equal(metaJson.instanceId, INSTANCE_ID);
  assert.equal(metaJson.apiReleaseDigest, DIGEST_API_V1);
  assert.equal(metaJson.dashboardReleaseDigest, DIGEST_DASH_V1);

  // Root / exposes honest unverified-local marker when CORE_RELEASE_VERSION/CORE_API_VERSION omitted
  const rootRes = await workerDefault.fetch(
    new Request('https://api.example.org/'),
    { ...env, CORE_RELEASE_VERSION: undefined, CORE_API_VERSION: undefined },
    {} as any
  );
  const rootBody: any = await rootRes.json();
  assert.equal(rootBody.version, 'unverified-local');
  assert.equal(rootBody.versionObserved, false);
});

test('D-LC-01/02/04, DP-04 & LC-06: full app plan -> approve -> claim -> receipt lifecycle, quiesce, recovery_required, reconcile, reverse deps & retained resources', async () => {
  const { db, raw, executedSql, env, ownerJwt, adapterKp, untrustedKp, signDesc } = await setupFixture();
  const crmDescV1 = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.0.0', bundleSha256: DIGEST_CRM_V1 });
  const crmManifestV1 = makeAppManifestV2({
    slug: 'crm',
    name: 'CRM',
    version: '1.0.0',
    exports: [{ contractId: 'crm.contacts', version: '1.0.0' }],
  });

  // 1. T2 Basic Mode (free_domain) blocks creating app install plan (409 CUSTOM_DOMAIN_REQUIRED)
  const freePlanRes = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'install',
        signedDescriptorJwt: crmDescV1,
        manifest: crmManifestV1,
        targetOriginHost: 'crm.example.org',
      }),
    }),
    { ...env, CORE_DOMAIN_MODE: 'free_domain' }
  );
  assert.equal(freePlanRes.status, 409);
  assert.equal(((await freePlanRes.json()) as any).error_code, 'CUSTOM_DOMAIN_REQUIRED');

  // 2. API key rejected on plan creation (403 HUMAN_SESSION_REQUIRED)
  const keyPlanRes = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${API_KEY_RAW}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'install',
        signedDescriptorJwt: crmDescV1,
        manifest: crmManifestV1,
        targetOriginHost: 'crm.example.org',
      }),
    }),
    env
  );
  assert.equal(keyPlanRes.status, 403);

  // 3. Human JWT creates immutable install plan for crm@1.0.0
  const planRes = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'install',
        signedDescriptorJwt: crmDescV1,
        manifest: crmManifestV1,
        targetOriginHost: 'crm.example.org',
        resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-crm-logical-ref-1' }],
      }),
    }),
    env
  );
  assert.equal(planRes.status, 201, `planRes failed: ${await planRes.clone().text()}`);
  const planBody: any = await planRes.json();
  const opId = planBody.data.opId;
  const planHash = planBody.data.planHash;
  assert.equal(planBody.data.state, 'planned');

  // 4. Approve plan -> state stays 'approved' (even if dispatch hook returns HTTP 200)
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('accepted', { status: 200 })) as typeof fetch;
  try {
    const dispatchCheck = await dispatchApprovedOperation({
      enabled: true,
      dispatchUrl: 'https://executor.example.org/dispatch',
      dispatchToken: 'tok-dispatch',
      instanceId: INSTANCE_ID,
      opId,
      planHash,
      nowIso: new Date().toISOString(),
    });
    assert.equal(dispatchCheck.accepted, true);
    assert.equal(dispatchCheck.httpStatus, 200);
  } finally {
    globalThis.fetch = origFetch;
  }

  const approveRes = await appsApp.fetch(
    new Request(`https://api.example.org/plans/${opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: planHash }),
    }),
    env
  );
  assert.equal(approveRes.status, 200);
  const approvedBody: any = await approveRes.json();
  assert.equal(approvedBody.data.state, 'approved');

  // 5. Executor boundary rejects wrong bearer token (401)
  const badExecClaim = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${opId}/claim`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: planHash, claimId: 'claim_1', claimNonce: 'nonce_1' }),
    }),
    env
  );
  assert.equal(badExecClaim.status, 401);

  // 6. Valid one-time claim succeeds once and rejects replay (409)
  const claimRes = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${opId}/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: planHash, claimId: 'claim_1', claimNonce: 'nonce_1', claimedBy: 'exec-ci' }),
    }),
    env
  );
  assert.equal(claimRes.status, 200);
  const claimReplay = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${opId}/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: planHash, claimId: 'claim_2', claimNonce: 'nonce_2' }),
    }),
    env
  );
  assert.equal(claimReplay.status, 409);

  // Move to verifying
  const verifyRes = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${opId}/verifying`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ claimId: 'claim_1', planHash }),
    }),
    env
  );
  assert.equal(verifyRes.status, 200);

  const nowSec = Math.floor(Date.now() / 1000);
  const adapterPlanJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: `ap_${opId}`,
      slug: 'crm',
      instanceId: INSTANCE_ID,
      originHost: 'crm.example.org',
      workerScriptId: 'wb-app-crm',
      releaseDigest: DIGEST_CRM_V1,
      installationEpoch: 1,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'u_owner',
      approvedAt: nowSec,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );

  // 7. Untrusted receipt signature rejected (401)
  const badReceiptJwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId,
      planHash,
      claimId: 'claim_1',
      receiptNonce: 'rcpt_bad',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date(nowSec * 1000).toISOString(),
      deploymentId: 'dep_crm_1',
      observedAppVersion: '1.0.0',
      observedAppDigest: DIGEST_CRM_V1,
      signedAdapterPlanJwt: adapterPlanJwt,
      iat: nowSec,
      exp: nowSec + 600,
    },
    untrustedKp.kid,
    untrustedKp.privateKey
  );
  const badRcptRes = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${opId}/receipt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ receiptJwt: badReceiptJwt }),
    }),
    env
  );
  assert.equal(badRcptRes.status, 401);

  // 8. Valid signed receipt commits crm@1.0.0 to 'active', replay rejected (409)
  const goodReceiptJwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId,
      planHash,
      claimId: 'claim_1',
      receiptNonce: 'rcpt_ok_1',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date(nowSec * 1000).toISOString(),
      deploymentId: 'dep_crm_1',
      observedAppVersion: '1.0.0',
      observedAppDigest: DIGEST_CRM_V1,
      signedAdapterPlanJwt: adapterPlanJwt,
      iat: nowSec,
      exp: nowSec + 600,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const okRcptRes = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${opId}/receipt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ receiptJwt: goodReceiptJwt }),
    }),
    env
  );
  assert.equal(okRcptRes.status, 200);
  const crmRow1: any = raw.prepare(`SELECT status, observed_version, revocation_epoch FROM wb_local_installations WHERE slug = 'crm'`).get();
  assert.equal(crmRow1.status, 'active');
  assert.equal(crmRow1.observed_version, '1.0.0');

  // Verify bound logical resource from plan was automatically registered as 'active' on receipt commit
  const activeRes: any = raw
    .prepare(`SELECT status, physical_ref FROM wb_local_resources WHERE slug = 'crm' AND logical_name = 'primary_db'`)
    .get();
  assert.equal(activeRes?.status, 'active');
  assert.equal(activeRes?.physical_ref, 'd1-crm-logical-ref-1');

  // Replay receipt fails closed (409)
  const replayRcptRes = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${opId}/receipt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ receiptJwt: goodReceiptJwt }),
    }),
    env
  );
  assert.equal(replayRcptRes.status, 409);

  // 9. Update with quiesceOnDeploy (D-LC-02) + pre-side-effect failure -> 'failed' (not recovery_required)
  const crmDescV11 = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.1.0', bundleSha256: DIGEST_CRM_V11 });
  const crmManifestV11 = makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.1.0' });
  const p11: any = await (
    await appsApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: 'update',
          signedDescriptorJwt: crmDescV11,
          manifest: crmManifestV11,
          targetOriginHost: 'crm.example.org',
          quiesceOnDeploy: true,
        }),
      }),
      env
    )
  ).json();
  await appsApp.fetch(
    new Request(`https://api.example.org/plans/${p11.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: p11.data.planHash }),
    }),
    env
  );
  const claim11 = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${p11.data.opId}/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: p11.data.planHash, claimId: 'claim_11', claimNonce: 'nonce_11' }),
    }),
    env
  );
  assert.equal(claim11.status, 200);
  const crmQuiesced: any = raw.prepare(`SELECT status, revocation_epoch FROM wb_local_installations WHERE slug = 'crm'`).get();
  assert.equal(crmQuiesced.status, 'disabled', 'quiesceOnDeploy must disable active app on claim');
  assert.ok(crmQuiesced.revocation_epoch > crmRow1.revocation_epoch, 'quiesceOnDeploy must bump revocation_epoch');

  const preSideEffectFailJwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: p11.data.opId,
      planHash: p11.data.planHash,
      claimId: 'claim_11',
      receiptNonce: 'rcpt_fail_11',
      outcome: 'failed',
      sideEffectsStarted: false,
      readinessVerified: false,
      readinessCheckedAt: null,
      deploymentId: null,
      failureCode: 'PREFLIGHT_ABORTED',
      failureMessage: 'Artifact download aborted before mutation',
      iat: nowSec,
      exp: nowSec + 600,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const fail11Res: any = await (
    await updatesApp.fetch(
      new Request(`https://api.example.org/operations/${p11.data.opId}/receipt`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ receiptJwt: preSideEffectFailJwt }),
      }),
      env
    )
  ).json();
  assert.equal(fail11Res.finalState, 'failed');

  // 10. Failure AFTER sideEffectsStarted -> 'recovery_required', blocks new plans, human reconcile -> 'compensated' + 'disabled' (never 'active')
  const crmDescV12 = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.2.0', bundleSha256: DIGEST_CRM_V12 });
  const crmManifestV12 = makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.2.0' });
  const p12: any = await (
    await appsApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: 'update',
          signedDescriptorJwt: crmDescV12,
          manifest: crmManifestV12,
          targetOriginHost: 'crm.example.org',
        }),
      }),
      env
    )
  ).json();
  await appsApp.fetch(
    new Request(`https://api.example.org/plans/${p12.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: p12.data.planHash }),
    }),
    env
  );
  await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${p12.data.opId}/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: p12.data.planHash, claimId: 'claim_12', claimNonce: 'nonce_12' }),
    }),
    env
  );
  const postSideEffectFailJwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: p12.data.opId,
      planHash: p12.data.planHash,
      claimId: 'claim_12',
      receiptNonce: 'rcpt_fail_12',
      outcome: 'failed',
      sideEffectsStarted: true,
      readinessVerified: false,
      readinessCheckedAt: null,
      deploymentId: 'dep_partial_12',
      failureCode: 'READINESS_FAILED',
      failureMessage: 'Health check failed post-upload',
      iat: nowSec,
      exp: nowSec + 600,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const fail12Res: any = await (
    await updatesApp.fetch(
      new Request(`https://api.example.org/operations/${p12.data.opId}/receipt`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ receiptJwt: postSideEffectFailJwt }),
      }),
      env
    )
  ).json();
  assert.equal(fail12Res.finalState, 'recovery_required');

  // Direct enable while in recovery_required is blocked
  const blockedEnable = await appsApp.fetch(
    new Request('https://api.example.org/crm/enable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(blockedEnable.status, 409);

  // Human reconcile moves journal to 'compensated' and app to 'disabled' (never directly 'active')
  const recRes = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${p12.data.opId}/reconcile`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resolutionNote: 'Verified worker deployment stayed on version 1.0.0 cleanly.',
        resetAppToDisabled: true,
      }),
    }),
    env
  );
  assert.equal(recRes.status, 200);
  const crmAfterRec: any = raw.prepare(`SELECT status FROM wb_local_installations WHERE slug = 'crm'`).get();
  assert.equal(crmAfterRec.status, 'disabled');
  const opAfterRec: any = raw.prepare(`SELECT state FROM wb_operation_journal WHERE op_id = ?`).get(p12.data.opId);
  assert.equal(opAfterRec.state, 'compensated');

  // Re-enable crm atomically & confirm conditional wb_audit_logs entry inserted
  const auditBefore: any = raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_audit_logs WHERE resource_id = 'crm' AND action = 'enable'`).get();
  const enableRes = await appsApp.fetch(
    new Request('https://api.example.org/crm/enable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(enableRes.status, 200);
  const auditAfter: any = raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_audit_logs WHERE resource_id = 'crm' AND action = 'enable'`).get();
  assert.equal(Number(auditAfter.cnt), Number(auditBefore.cnt) + 1);

  // 11. DP-04 reverse-dependency guard: active repair-service depends on crm -> cannot disable/uninstall crm
  const repairManifest = makeAppManifestV2({
    slug: 'repair-service',
    name: 'Repair Service',
    version: '1.0.0',
    requiredDeps: [{ slug: 'crm', contractId: 'crm.contacts', versionRange: '^1.0.0' }],
  });
  const repairDesc = await signDesc({ artifactType: 'app', slug: 'repair-service', version: '1.0.0', bundleSha256: DIGEST_REPAIR_V1 });
  const pRep: any = await (
    await appsApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: 'install',
          signedDescriptorJwt: repairDesc,
          manifest: repairManifest,
          targetOriginHost: 'repair.example.org',
        }),
      }),
      env
    )
  ).json();
  await appsApp.fetch(
    new Request(`https://api.example.org/plans/${pRep.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: pRep.data.planHash }),
    }),
    env
  );
  await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${pRep.data.opId}/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: pRep.data.planHash, claimId: 'claim_rep', claimNonce: 'nonce_rep' }),
    }),
    env
  );
  const repAdapterJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: `ap_${pRep.data.opId}`,
      slug: 'repair-service',
      instanceId: INSTANCE_ID,
      originHost: 'repair.example.org',
      workerScriptId: 'wb-app-repair',
      releaseDigest: DIGEST_REPAIR_V1,
      installationEpoch: 1,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'u_owner',
      approvedAt: nowSec,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const repRcptJwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: pRep.data.opId,
      planHash: pRep.data.planHash,
      claimId: 'claim_rep',
      receiptNonce: 'rcpt_rep',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date(nowSec * 1000).toISOString(),
      deploymentId: 'dep_rep_1',
      observedAppVersion: '1.0.0',
      observedAppDigest: DIGEST_REPAIR_V1,
      signedAdapterPlanJwt: repAdapterJwt,
      iat: nowSec,
      exp: nowSec + 600,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const repCommit = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${pRep.data.opId}/receipt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ receiptJwt: repRcptJwt }),
    }),
    env
  );
  assert.equal(repCommit.status, 200);

  const blockedDisable = await appsApp.fetch(
    new Request('https://api.example.org/crm/disable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(blockedDisable.status, 409);
  const blockedDisableBody: any = await blockedDisable.json();
  assert.equal(blockedDisableBody.error_code, 'REVERSE_DEPENDENCY_ACTIVE');
  assert.ok(blockedDisableBody.dependents.includes('repair-service'));

  const blockedUninstall = await appsApp.fetch(
    new Request('https://api.example.org/crm', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(blockedUninstall.status, 409);

  // 12. LC-06: uninstall repair-service then crm -> retained resources + tombstone + 0 DROP TABLE; reinstall validates matching ref
  const unRep = await appsApp.fetch(
    new Request('https://api.example.org/repair-service', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(unRep.status, 200);
  const unCrm = await appsApp.fetch(
    new Request('https://api.example.org/crm', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(unCrm.status, 200);
  assert.equal(executedSql.some((s) => /DROP\s+TABLE/i.test(s)), false);
  const retainedRes: any = raw.prepare(`SELECT status, physical_ref FROM wb_local_resources WHERE slug = 'crm' AND logical_name = 'primary_db'`).get();
  assert.equal(retainedRes.status, 'retained');

  // Reinstall with mismatched resource ref is rejected
  const badReinstall = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'reinstall',
        signedDescriptorJwt: crmDescV1,
        manifest: crmManifestV1,
        targetOriginHost: 'crm.example.org',
        resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'wrong-d1-ref' }],
      }),
    }),
    env
  );
  assert.equal(badReinstall.status, 409);

  // Reinstall with exact retained ref succeeds
  const okReinstall = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'reinstall',
        signedDescriptorJwt: crmDescV1,
        manifest: crmManifestV1,
        targetOriginHost: 'crm.example.org',
        resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-crm-logical-ref-1' }],
      }),
    }),
    env
  );
  assert.equal(okReinstall.status, 201);
});

test('Core updates: canonical webbios-core slug, stable 503, downgrade block, app compat block & intermediate API/Dashboard mismatch recovery', async () => {
  const { raw, env, ownerJwt, adapterKp, signDesc } = await setupFixture();

  // stable channel explicitly deferred (503)
  const stableCheck = await updatesApp.fetch(
    new Request('https://api.example.org/check?channel=stable', {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(stableCheck.status, 503);

  // Reserved legacy slug 'core' rejected (400)
  const legacySlugDesc = await signDesc({ artifactType: 'core', slug: 'core', version: '2.1.0-rc.2', bundleSha256: DIGEST_CORE_V2 });
  const badSlugRes = await updatesApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedDescriptorJwt: legacySlugDesc }),
    }),
    env
  );
  assert.equal(badSlugRes.status, 400);

  // Downgrade 2.1.0-rc.1 -> 2.1.0-rc.0 blocked (409)
  const downgradeDesc = await signDesc({ artifactType: 'core', slug: 'webbios-core', version: '2.1.0-rc.0', bundleSha256: DIGEST_CORE_V2 });
  const dgRes = await updatesApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedDescriptorJwt: downgradeDesc }),
    }),
    env
  );
  assert.equal(dgRes.status, 409);
  assert.equal(((await dgRes.json()) as any).error_code, 'DOWNGRADE_BLOCKED');

  // Insert active app only compatible with 2.1.0-rc.1 -> blocks 2.1.0-rc.2
  const coreV2Desc = await signDesc({ artifactType: 'core', slug: 'webbios-core', version: '2.1.0-rc.2', bundleSha256: DIGEST_CORE_V2 });
  const pinnedManifest = makeAppManifestV2({ slug: 'pinned-app', name: 'Pinned', version: '1.0.0', coreRange: '=2.1.0-rc.1' });
  raw.prepare(
    `INSERT INTO wb_local_installations (
       slug, release_id, desired_version, observed_version, desired_digest, observed_digest,
       status, revocation_epoch, manifest_json
     ) VALUES ('pinned-app', 'rel_pinned_1', '1.0.0', '1.0.0', ?, ?, 'active', 1, ?)`
  ).run('1'.repeat(64), '1'.repeat(64), JSON.stringify(pinnedManifest));

  const incompatRes = await updatesApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedDescriptorJwt: coreV2Desc }),
    }),
    env
  );
  assert.equal(incompatRes.status, 409);
  assert.equal(((await incompatRes.json()) as any).error_code, 'INCOMPATIBLE_INSTALLED_APP');

  // Mark pinned app uninstalled -> Core update plan 2.1.0-rc.2 succeeds
  raw.prepare(`UPDATE wb_local_installations SET status = 'uninstalled' WHERE slug = 'pinned-app'`).run();
  const planRes: any = await (
    await updatesApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signedDescriptorJwt: coreV2Desc,
          coreApiVersion: '2.1.0-rc.2',
          coreApiReleaseDigest: DIGEST_API_V2,
          coreDashboardVersion: '2.1.0-rc.2',
          coreDashboardReleaseDigest: DIGEST_DASH_V2,
          expectedOverlayConfigVersion: 2,
        }),
      }),
      env
    )
  ).json();
  assert.equal(planRes.success, true);

  await updatesApp.fetch(
    new Request(`https://api.example.org/plans/${planRes.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: planRes.data.planHash }),
    }),
    env
  );
  await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${planRes.data.opId}/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: planRes.data.planHash, claimId: 'claim_core_2', claimNonce: 'nonce_core_2' }),
    }),
    env
  );

  // Receipt reports API upgraded to V2 while Dashboard digest drifted -> intermediate_mismatch + recovery_required (R2-IR-01)
  const nowSec = Math.floor(Date.now() / 1000);
  const mismatchRcptJwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: planRes.data.opId,
      planHash: planRes.data.planHash,
      claimId: 'claim_core_2',
      receiptNonce: 'rcpt_core_mismatch',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date(nowSec * 1000).toISOString(),
      deploymentId: 'dep_core_partial',
      observedCoreReleaseVersion: '2.1.0-rc.2',
      observedApiVersion: '2.1.0-rc.2',
      observedApiDigest: DIGEST_API_V2,
      observedDashboardVersion: '2.1.0-rc.1',
      observedDashboardDigest: DIGEST_DASH_DRIFT,
      overlayConfigVersion: 2,
      iat: nowSec,
      exp: nowSec + 600,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const commitRes = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${planRes.data.opId}/receipt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ receiptJwt: mismatchRcptJwt }),
    }),
    env
  );
  const commitBody: any = await commitRes.json();
  assert.equal(commitBody.finalState, 'recovery_required');

  const statusBody: any = await (
    await updatesApp.fetch(
      new Request('https://api.example.org/status', {
        headers: { Authorization: `Bearer ${ownerJwt}` },
      }),
      env
    )
  ).json();
  assert.equal(statusBody.data.versionState, 'intermediate_mismatch');
});
