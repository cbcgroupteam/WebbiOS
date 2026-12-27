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
import executorApp from '../routes/executor';
import marketplaceApp from '../routes/admin/marketplace';
import settingsApp from '../routes/admin/settings';
import menusApp from '../routes/admin/menus';
import publicApp from '../routes/public';
import { CORE_SYSTEM_MENUS, ensureCoreSystemMenus } from '../foundation/system-menus';
import { hashPassword, sha256Hex } from '../utils/crypto';
import { generateEs256KeyPair, signEs256CompactJwt } from '../foundation/delegation-jwt';
import { satisfiesSemVerRange, signReleaseDescriptor } from '../foundation/manifest-validator';
import {
  APP_MANIFEST_ASSET_KEY,
  CORE_API_ARTIFACT_KEY,
  CORE_DASHBOARD_ARTIFACT_KEY,
  EXECUTOR_ASSERTION_TYP,
  MANIFEST_SIGNER_ASSERTION_TYP,
  MANIFEST_SIGNER_REQUIRED_ROLE,
  approveOperationPlan,
  canonicalJsonSerialize,
  claimOperationPlan,
  commitOperationReceipt,
  createOperationPlan,
  dispatchApprovedOperation,
  fenceInterruptedOperationToRecovery,
  getObservedCoreState,
  parseOperationEnvelope,
  reconcileOperationRecovery,
  resolveInstanceBindingSnapshot,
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
      position integer NOT NULL DEFAULT 0,
      is_visible integer DEFAULT 1,
      is_system integer NOT NULL DEFAULT 0,
      is_category integer NOT NULL DEFAULT 0,
      translations text DEFAULT '{}',
      permission_slug text,
      created_at text NOT NULL DEFAULT (datetime('now'))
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
  resources?: {
    d1?: { logicalName: string; required: boolean } | null;
    r2?: Array<{ logicalName: string; access?: 'public' | 'private' }>;
    kv?: Array<{ logicalName: string }>;
    queues?: Array<{ logicalName: string }>;
  };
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
    resources: opts.resources ?? { d1: { logicalName: 'primary_db', required: true }, r2: [], kv: [], queues: [] },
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
    apiDigest?: string;
    dashboardDigest?: string;
    manifestSource?: string;
    migrationsDigests?: Array<{ id: string; sha256: string }>;
    assetIntegrityManifest?: Record<string, string>;
  }) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const defaultManifest: Record<string, string> =
      params.artifactType === 'core'
        ? {
            [CORE_API_ARTIFACT_KEY]: params.apiDigest ?? DIGEST_API_V2,
            [CORE_DASHBOARD_ARTIFACT_KEY]: params.dashboardDigest ?? DIGEST_DASH_V2,
          }
        : {
            'api/dist/index.js': params.bundleSha256,
            ...(params.manifestSource !== undefined
              ? { [APP_MANIFEST_ASSET_KEY]: await sha256Hex(params.manifestSource) }
              : {}),
          };
    return signReleaseDescriptor(
      {
        schemaVersion: '1.0.0',
        artifactType: params.artifactType,
        releaseId: params.releaseId ?? `rel_${params.slug}_${params.version}`,
        slug: params.slug,
        version: params.version,
        bundleSha256: params.bundleSha256,
        migrationsDigests: params.migrationsDigests ?? [],
        assetIntegrityManifest: params.assetIntegrityManifest ?? defaultManifest,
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
  ).run(
    JSON.stringify({
      coreReleaseVersion: '2.1.0-rc.1',
      apiVersion: '2.1.0-rc.1',
      apiReleaseDigest: DIGEST_API_V1,
      dashboardVersion: '2.1.0-rc.1',
      dashboardReleaseDigest: DIGEST_DASH_V1,
      overlayConfigVersion: 1,
      overlayDigest: '9'.repeat(64),
      versionState: 'aligned',
    })
  );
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
  const crmManifestV1 = JSON.stringify(
    makeAppManifestV2({
      slug: 'crm',
      name: 'CRM',
      version: '1.0.0',
      exports: [{ contractId: 'crm.contacts', version: '1.0.0' }],
    }),
    null,
    2
  );
  const crmDescV1 = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.0.0', bundleSha256: DIGEST_CRM_V1, manifestSource: crmManifestV1 });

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
  const crmManifestV11 = JSON.stringify(makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.1.0' }), null, 2);
  const crmDescV11 = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.1.0', bundleSha256: DIGEST_CRM_V11, manifestSource: crmManifestV11 });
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
  const crmManifestV12 = JSON.stringify(makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.2.0' }), null, 2);
  const crmDescV12 = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.2.0', bundleSha256: DIGEST_CRM_V12, manifestSource: crmManifestV12 });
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

  // Seed server-verified stopped execution observation (Section 5.6: legacy reconcile requires server observation)
  {
    const row: any = raw.prepare(`SELECT plan_hash, steps_json FROM wb_operation_journal WHERE op_id = ?`).get(p12.data.opId);
    const envJson = JSON.parse(row.steps_json);
    envJson.serverObservation = {
      checkedAt: new Date(Date.now() + 1000).toISOString(),
      planHash: row.plan_hash,
      claimId: envJson.claim?.claimId ?? null,
      execution: 'stopped',
      executionSource: 'executor_api',
      executionStatus: 'complete',
    };
    raw.prepare(`UPDATE wb_operation_journal SET steps_json = ? WHERE op_id = ?`).run(JSON.stringify(envJson), p12.data.opId);
  }

  // Human reconcile moves journal to 'compensated' and app to 'disabled' (never directly 'active')
  const recRes = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${p12.data.opId}/reconcile`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resolutionNote: 'Verified worker deployment stayed on version 1.0.0 cleanly.',
        resetAppToDisabled: true,
        confirmExternalExecutorStopped: true,
        stoppedExecutorEvidence: {
          observedStatus: 'complete',
          claimId: 'claim_12',
          verifiedAt: new Date(Date.now() + 5000).toISOString(),
        },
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
  const repairManifest = JSON.stringify(
    makeAppManifestV2({
      slug: 'repair-service',
      name: 'Repair Service',
      version: '1.0.0',
      requiredDeps: [{ slug: 'crm', contractId: 'crm.contacts', versionRange: '^1.0.0' }],
    }),
    null,
    2
  );
  const repairDesc = await signDesc({ artifactType: 'app', slug: 'repair-service', version: '1.0.0', bundleSha256: DIGEST_REPAIR_V1, manifestSource: repairManifest });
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

  // Mark pinned app uninstalled -> Core update plan 2.1.0-rc.2 succeeds using strictly publisher-signed component digests
  raw.prepare(`UPDATE wb_local_installations SET status = 'uninstalled' WHERE slug = 'pinned-app'`).run();
  const planRes: any = await (
    await updatesApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signedDescriptorJwt: coreV2Desc,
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

test('LC-F01: mandatory expectedPlanHash on approval, stale dual-approved install/update/reinstall/core plans, epoch/dep/reverse-dep drift, expiry & publisher key revocation', async () => {
  const { db, raw, env, ownerJwt, publisherKp, adapterKp, signDesc } = await setupFixture();
  const nowSec = Math.floor(Date.now() / 1000);
  const OVERLAY_V2 = '8'.repeat(64);
  const OVERLAY_V3 = '7'.repeat(64);
  const DIGEST_API_V3 = '6'.repeat(64);
  const DIGEST_DASH_V3 = '5'.repeat(64);
  const DIGEST_CORE_V3 = 'f'.repeat(64);

  const createAppPlan = async (payload: Record<string, unknown>) => {
    const res = await appsApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      env
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  const approveApp = async (opId: string, body: Record<string, unknown>) => {
    const res = await appsApp.fetch(
      new Request(`https://api.example.org/plans/${opId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
      env
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  const claimOp = async (opId: string, planHash: string, claimId: string, overrideEnv: Env = env) => {
    const res = await updatesApp.fetch(
      new Request(`https://api.example.org/operations/${opId}/claim`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedPlanHash: planHash, claimId, claimNonce: `n_${claimId}` }),
      }),
      overrideEnv
    );
    return { status: res.status, body: (await res.json()) as any };
  };
  const commitAppOk = async (opId: string, planHash: string, claimId: string, slug: string, host: string, version: string, digest: string, epoch: number, approvedAtSec = nowSec) => {
    const apJwt = await signOperatorAdapterPlan(
      {
        schemaVersion: '1.0.0',
        planId: `ap_${opId}_${claimId}`,
        slug,
        instanceId: INSTANCE_ID,
        originHost: host,
        workerScriptId: `wb-app-${slug}`,
        releaseDigest: digest,
        installationEpoch: epoch,
        workersDevDisabled: true,
        previewUrlsDisabled: true,
        approvedBy: 'u_owner',
        approvedAt: approvedAtSec,
      },
      adapterKp.kid,
      adapterKp.privateKey
    );
    const rcptJwt = await signOperationReceipt(
      {
        schemaVersion: '1.0.0',
        iss: EXECUTOR_ISSUER,
        aud: INSTANCE_ID,
        opId,
        planHash,
        claimId,
        receiptNonce: `rc_${claimId}`,
        outcome: 'succeeded',
        sideEffectsStarted: true,
        readinessVerified: true,
        readinessCheckedAt: new Date(nowSec * 1000).toISOString(),
        deploymentId: `dep_${claimId}`,
        observedAppVersion: version,
        observedAppDigest: digest,
        signedAdapterPlanJwt: apJwt,
        iat: nowSec,
        exp: nowSec + 600,
      },
      adapterKp.kid,
      adapterKp.privateKey
    );
    const res = await updatesApp.fetch(
      new Request(`https://api.example.org/operations/${opId}/receipt`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ receiptJwt: rcptJwt }),
      }),
      env
    );
    return { status: res.status, body: (await res.json()) as any };
  };

  // 1. Two install plans approved before either claims; blind approval without expectedPlanHash rejected 400
  const crmV1Man = JSON.stringify(
    makeAppManifestV2({
      slug: 'crm',
      name: 'CRM',
      version: '1.0.0',
      exports: [{ contractId: 'crm.contacts', version: '1.0.0' }],
    }),
    null,
    2
  );
  const crmV1Desc = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.0.0', bundleSha256: DIGEST_CRM_V1, manifestSource: crmV1Man });
  const instA = await createAppPlan({
    operationType: 'install',
    signedDescriptorJwt: crmV1Desc,
    manifest: crmV1Man,
    targetOriginHost: 'crm.example.org',
    resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-crm-ref' }],
  });
  const instB = await createAppPlan({
    operationType: 'install',
    signedDescriptorJwt: crmV1Desc,
    manifest: crmV1Man,
    targetOriginHost: 'crm.example.org',
    resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-crm-ref' }],
  });
  assert.equal(instA.status, 201);
  assert.equal(instB.status, 201);

  const blindApprove = await approveApp(instA.body.data.opId, {});
  assert.equal(blindApprove.status, 400);
  assert.equal(blindApprove.body.error_code, 'MISSING_EXPECTED_PLAN_HASH');

  assert.equal((await approveApp(instA.body.data.opId, { expectedPlanHash: instA.body.data.planHash })).status, 200);
  assert.equal((await approveApp(instB.body.data.opId, { expectedPlanHash: instB.body.data.planHash })).status, 200);

  // Domain mode downgrade blocks claim fail-closed with zero side effects
  const freeClaim = await claimOp(instA.body.data.opId, instA.body.data.planHash, 'cl_free', { ...env, CORE_DOMAIN_MODE: 'free_domain' });
  assert.equal(freeClaim.status, 409);
  assert.equal(freeClaim.body.error_code, 'CUSTOM_DOMAIN_REQUIRED');

  // Plan expiry & approval expiry checked directly on claimOperationPlan
  const futureIso = new Date(Date.now() + 7200 * 1000).toISOString();
  const expiredPlanClaim = await claimOperationPlan(db, {
    opId: instA.body.data.opId,
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: instA.body.data.planHash,
    claimId: 'cl_exp',
    claimedBy: 'exec',
    claimNonce: 'n_exp',
    resolvePublisherKey: async () => publisherKp.publicJwk,
    coreEnv: env,
    customDomainReady: true,
    nowIso: futureIso,
  });
  assert.equal(expiredPlanClaim.ok, false);
  assert.equal((expiredPlanClaim as { ok: false; code: string }).code, 'PLAN_EXPIRED');

  // Revoked/removed publisher key blocks claim immediately
  const revokedKeyClaim = await claimOperationPlan(db, {
    opId: instA.body.data.opId,
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: instA.body.data.planHash,
    claimId: 'cl_revkey',
    claimedBy: 'exec',
    claimNonce: 'n_revkey',
    resolvePublisherKey: async () => null,
    coreEnv: env,
    customDomainReady: true,
  });
  assert.equal(revokedKeyClaim.ok, false);
  assert.match((revokedKeyClaim as { ok: false; code: string }).code, /^DESCRIPTOR_TRUST_FAILED_/);

  // First install succeeds -> stale second install plan B rejected 409 STALE_PLAN_STATE_DRIFT with zero side effects
  assert.equal((await claimOp(instA.body.data.opId, instA.body.data.planHash, 'cl_inst_a')).status, 200);
  assert.equal((await commitAppOk(instA.body.data.opId, instA.body.data.planHash, 'cl_inst_a', 'crm', 'crm.example.org', '1.0.0', DIGEST_CRM_V1, 1)).body.finalState, 'succeeded');

  const staleInstB = await claimOp(instB.body.data.opId, instB.body.data.planHash, 'cl_inst_b');
  assert.equal(staleInstB.status, 409);
  assert.equal(staleInstB.body.error_code, 'STALE_PLAN_STATE_DRIFT');
  const opBState: any = raw.prepare(`SELECT state FROM wb_operation_journal WHERE op_id = ?`).get(instB.body.data.opId);
  assert.equal(opBState.state, 'approved');

  // 2. Two update plans (1.1.0 & 1.2.0) approved concurrently -> 1.2.0 wins; stale 1.1.0 rejected 409 (no downgrade/drift)
  const crmV11Man = JSON.stringify(makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.1.0', exports: [{ contractId: 'crm.contacts', version: '1.1.0' }] }), null, 2);
  const crmV11Desc = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.1.0', bundleSha256: DIGEST_CRM_V11, manifestSource: crmV11Man });
  const crmV12Man = JSON.stringify(makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.2.0', exports: [{ contractId: 'crm.contacts', version: '1.2.0' }] }), null, 2);
  const crmV12Desc = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.2.0', bundleSha256: DIGEST_CRM_V12, manifestSource: crmV12Man });
  const upd11 = await createAppPlan({ operationType: 'update', signedDescriptorJwt: crmV11Desc, manifest: crmV11Man, targetOriginHost: 'crm.example.org' });
  const upd12 = await createAppPlan({ operationType: 'update', signedDescriptorJwt: crmV12Desc, manifest: crmV12Man, targetOriginHost: 'crm.example.org' });
  assert.equal((await approveApp(upd11.body.data.opId, { expectedPlanHash: upd11.body.data.planHash })).status, 200);
  assert.equal((await approveApp(upd12.body.data.opId, { expectedPlanHash: upd12.body.data.planHash })).status, 200);
  assert.equal((await claimOp(upd12.body.data.opId, upd12.body.data.planHash, 'cl_u12')).status, 200);
  assert.equal((await commitAppOk(upd12.body.data.opId, upd12.body.data.planHash, 'cl_u12', 'crm', 'crm.example.org', '1.2.0', DIGEST_CRM_V12, 1)).body.finalState, 'succeeded');

  const staleUpd11 = await claimOp(upd11.body.data.opId, upd11.body.data.planHash, 'cl_u11');
  assert.equal(staleUpd11.status, 409);
  assert.equal(staleUpd11.body.error_code, 'STALE_PLAN_STATE_DRIFT');

  // 3. Epoch bump between approval and claim blocks stale update AND skips quiesceOnDeploy (zero side effects)
  const crmV13Man = JSON.stringify(makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.3.0', exports: [{ contractId: 'crm.contacts', version: '1.3.0' }] }), null, 2);
  const crmV13Desc = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.3.0', bundleSha256: '4'.repeat(64), manifestSource: crmV13Man });
  const upd13 = await createAppPlan({ operationType: 'update', signedDescriptorJwt: crmV13Desc, manifest: crmV13Man, targetOriginHost: 'crm.example.org', quiesceOnDeploy: true });
  assert.equal((await approveApp(upd13.body.data.opId, { expectedPlanHash: upd13.body.data.planHash })).status, 200);
  await appsApp.fetch(new Request('https://api.example.org/crm/disable', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}` } }), env);
  await appsApp.fetch(new Request('https://api.example.org/crm/enable', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}` } }), env);
  const epochBefore: any = raw.prepare(`SELECT status, revocation_epoch FROM wb_local_installations WHERE slug = 'crm'`).get();
  const staleEpochClaim = await claimOp(upd13.body.data.opId, upd13.body.data.planHash, 'cl_u13');
  assert.equal(staleEpochClaim.status, 409);
  assert.equal(staleEpochClaim.body.error_code, 'STALE_PLAN_STATE_DRIFT');
  const epochAfter: any = raw.prepare(`SELECT status, revocation_epoch FROM wb_local_installations WHERE slug = 'crm'`).get();
  assert.deepEqual(epochAfter, epochBefore, 'Rejected stale claim must not quiesce app or bump revocation_epoch');

  // 4. Reverse dependent installed after quiesce update plan approval blocks claim with 409 REVERSE_DEPENDENCY_ACTIVE
  const upd13Fresh = await createAppPlan({ operationType: 'update', signedDescriptorJwt: crmV13Desc, manifest: crmV13Man, targetOriginHost: 'crm.example.org', quiesceOnDeploy: true });
  assert.equal((await approveApp(upd13Fresh.body.data.opId, { expectedPlanHash: upd13Fresh.body.data.planHash })).status, 200);

  const repMan = JSON.stringify(
    makeAppManifestV2({
      slug: 'repair-service',
      name: 'Repair',
      version: '1.0.0',
      requiredDeps: [{ slug: 'crm', contractId: 'crm.contacts', versionRange: '^1.0.0' }],
    }),
    null,
    2
  );
  const repDesc = await signDesc({ artifactType: 'app', slug: 'repair-service', version: '1.0.0', bundleSha256: DIGEST_REPAIR_V1, manifestSource: repMan });
  const repPlan = await createAppPlan({ operationType: 'install', signedDescriptorJwt: repDesc, manifest: repMan, targetOriginHost: 'repair.example.org' });
  const repPlanStale = await createAppPlan({ operationType: 'install', signedDescriptorJwt: repDesc, manifest: repMan, targetOriginHost: 'repair.example.org' });
  assert.equal((await approveApp(repPlan.body.data.opId, { expectedPlanHash: repPlan.body.data.planHash })).status, 200);
  assert.equal((await approveApp(repPlanStale.body.data.opId, { expectedPlanHash: repPlanStale.body.data.planHash })).status, 200);
  assert.equal((await claimOp(repPlan.body.data.opId, repPlan.body.data.planHash, 'cl_rep1')).status, 200);
  assert.equal((await commitAppOk(repPlan.body.data.opId, repPlan.body.data.planHash, 'cl_rep1', 'repair-service', 'repair.example.org', '1.0.0', DIGEST_REPAIR_V1, 1)).body.finalState, 'succeeded');

  const revBlocked = await claimOp(upd13Fresh.body.data.opId, upd13Fresh.body.data.planHash, 'cl_revblk');
  assert.equal(revBlocked.status, 409);
  assert.equal(revBlocked.body.error_code, 'REVERSE_DEPENDENCY_ACTIVE');

  // 5. Reinstall: dual-approved plans -> first succeeds, second fails 409 STALE_PLAN_STATE_DRIFT
  await appsApp.fetch(new Request('https://api.example.org/repair-service', { method: 'DELETE', headers: { Authorization: `Bearer ${ownerJwt}` } }), env);
  await appsApp.fetch(new Request('https://api.example.org/crm', { method: 'DELETE', headers: { Authorization: `Bearer ${ownerJwt}` } }), env);
  const crmRowUn: any = raw.prepare(`SELECT revocation_epoch FROM wb_local_installations WHERE slug = 'crm'`).get();
  const reinA = await createAppPlan({
    operationType: 'reinstall',
    signedDescriptorJwt: crmV12Desc,
    manifest: crmV12Man,
    targetOriginHost: 'crm.example.org',
    resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-crm-ref' }],
  });
  const reinB = await createAppPlan({
    operationType: 'reinstall',
    signedDescriptorJwt: crmV12Desc,
    manifest: crmV12Man,
    targetOriginHost: 'crm.example.org',
    resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-crm-ref' }],
  });
  assert.equal((await approveApp(reinA.body.data.opId, { expectedPlanHash: reinA.body.data.planHash })).status, 200);
  assert.equal((await approveApp(reinB.body.data.opId, { expectedPlanHash: reinB.body.data.planHash })).status, 200);
  assert.equal((await claimOp(reinA.body.data.opId, reinA.body.data.planHash, 'cl_rein_a')).status, 200);
  const reinCommit = await commitAppOk(
    reinA.body.data.opId,
    reinA.body.data.planHash,
    'cl_rein_a',
    'crm',
    'crm.example.org',
    '1.2.0',
    DIGEST_CRM_V12,
    crmRowUn.revocation_epoch + 1,
    nowSec + 60
  );
  assert.equal(reinCommit.body.finalState, 'succeeded');
  const staleReinB = await claimOp(reinB.body.data.opId, reinB.body.data.planHash, 'cl_rein_b');
  assert.equal(staleReinB.status, 409);
  assert.equal(staleReinB.body.error_code, 'STALE_PLAN_STATE_DRIFT');

  // 6. Core update: dual-approved plans -> 2.1.0-rc.3 succeeds; stale 2.1.0-rc.2 rejected 409 STALE_CORE_STATE_DRIFT
  const coreV2Desc = await signDesc({ artifactType: 'core', slug: 'webbios-core', version: '2.1.0-rc.2', bundleSha256: DIGEST_CORE_V2, apiDigest: DIGEST_API_V2, dashboardDigest: DIGEST_DASH_V2 });
  const coreV3Desc = await signDesc({ artifactType: 'core', slug: 'webbios-core', version: '2.1.0-rc.3', bundleSha256: DIGEST_CORE_V3, apiDigest: DIGEST_API_V3, dashboardDigest: DIGEST_DASH_V3 });
  const cp2: any = await (await updatesApp.fetch(new Request('https://api.example.org/plans', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ signedDescriptorJwt: coreV2Desc }) }), env)).json();
  const cp3: any = await (await updatesApp.fetch(new Request('https://api.example.org/plans', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ signedDescriptorJwt: coreV3Desc }) }), env)).json();

  // Blind Core approval rejected 400
  const blindCoreApp = await updatesApp.fetch(new Request(`https://api.example.org/plans/${cp2.data.opId}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({}) }), env);
  assert.equal(blindCoreApp.status, 400);

  // Approval TTL clamped <= plan expiresAt
  const appCp2 = await approveOperationPlan(db, {
    opId: cp2.data.opId,
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: cp2.data.planHash,
    expectedArtifactType: 'core',
    approvedBySub: 'u_owner',
    approvedBySid: 'sid_owner',
    approvalNonce: 'an_cp2',
    approvalTtlSeconds: 3600,
  });
  assert.equal(appCp2.ok, true);
  if (appCp2.ok) {
    assert.ok(Date.parse(appCp2.envelope.approval!.approvalExpiresAt) <= Date.parse(appCp2.envelope.plan.expiresAt));
  }
  await updatesApp.fetch(new Request(`https://api.example.org/plans/${cp3.data.opId}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: cp3.data.planHash }) }), env);

  // Approval expiry before plan expiry rejected with APPROVAL_EXPIRED
  const envRow2: any = raw.prepare(`SELECT steps_json FROM wb_operation_journal WHERE op_id = ?`).get(cp2.data.opId);
  const parsedEnv2 = JSON.parse(envRow2.steps_json);
  const shortApprovalIso = new Date(Date.now() + 120 * 1000).toISOString();
  const appCp3Short = await claimOperationPlan(db, {
    opId: cp2.data.opId,
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: cp2.data.planHash,
    claimId: 'cl_short',
    claimedBy: 'exec',
    claimNonce: 'n_short',
    resolvePublisherKey: async () => publisherKp.publicJwk,
    coreEnv: env,
    expectedInstanceBinding: resolveInstanceBindingSnapshot(env),
    nowIso: new Date(Date.parse(parsedEnv2.approval.approvalExpiresAt) + 1000).toISOString(),
  });
  assert.equal(appCp3Short.ok, false);
  assert.ok(shortApprovalIso.length > 0);

  // Installed app status drift after Core approval blocks claim 409 STALE_INSTALLED_APPS_DRIFT
  await appsApp.fetch(new Request('https://api.example.org/crm/disable', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}` } }), env);
  const driftAppCoreClaim = await claimOp(cp3.data.opId, cp3.data.planHash, 'cl_cp3_drift');
  assert.equal(driftAppCoreClaim.status, 409);
  assert.equal(driftAppCoreClaim.body.error_code, 'STALE_INSTALLED_APPS_DRIFT');

  // Re-create & complete core 2.1.0-rc.3 at current epoch -> stale cp2 rejected 409 STALE_CORE_STATE_DRIFT
  const cp3Fresh: any = await (await updatesApp.fetch(new Request('https://api.example.org/plans', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ signedDescriptorJwt: coreV3Desc }) }), env)).json();
  await updatesApp.fetch(new Request(`https://api.example.org/plans/${cp3Fresh.data.opId}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: cp3Fresh.data.planHash }) }), env);
  assert.equal((await claimOp(cp3Fresh.data.opId, cp3Fresh.data.planHash, 'cl_cp3_ok')).status, 200);
  const okCore3Rcpt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: cp3Fresh.data.opId,
      planHash: cp3Fresh.data.planHash,
      claimId: 'cl_cp3_ok',
      receiptNonce: 'rc_core_3',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date(nowSec * 1000).toISOString(),
      deploymentId: 'dep_core_3',
      observedCoreReleaseVersion: '2.1.0-rc.3',
      observedApiVersion: '2.1.0-rc.3',
      observedApiDigest: DIGEST_API_V3,
      observedDashboardVersion: '2.1.0-rc.3',
      observedDashboardDigest: DIGEST_DASH_V3,
      overlayConfigVersion: 2,
      overlayDigest: OVERLAY_V3,
      observedInstanceId: INSTANCE_ID,
      observedDomainMode: 'custom_domain',
      observedAdminOrigin: 'https://admin.example.org',
      observedApiOrigin: 'https://api.example.org',
      observedApiBaseUrl: 'https://api.example.org/v1/admin',
      iat: nowSec,
      exp: nowSec + 600,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const c3Res: any = await (await updatesApp.fetch(new Request(`https://api.example.org/operations/${cp3Fresh.data.opId}/receipt`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ receiptJwt: okCore3Rcpt }) }), env)).json();
  assert.equal(c3Res.finalState, 'succeeded');

  const envAtV3: Env = { ...env, CORE_RELEASE_VERSION: '2.1.0-rc.3', CORE_API_VERSION: '2.1.0-rc.3', CORE_API_RELEASE_DIGEST: DIGEST_API_V3, CORE_DASHBOARD_VERSION: '2.1.0-rc.3', CORE_DASHBOARD_RELEASE_DIGEST: DIGEST_DASH_V3, CORE_OVERLAY_CONFIG_VERSION: '2', CORE_OVERLAY_DIGEST: OVERLAY_V3 };
  const staleCp2 = await claimOp(cp2.data.opId, cp2.data.planHash, 'cl_cp2_stale', envAtV3);
  assert.equal(staleCp2.status, 409);
  assert.equal(staleCp2.body.error_code, 'STALE_CORE_STATE_DRIFT');
  assert.ok(OVERLAY_V2.length === 64);
});

test('LC-F02: durable single-winner receipt reservation stops concurrent conflicting/duplicate receipts, mid-batch crashes enter recovery_required with zero active route, and reconcile race wins once', async () => {
  const nowSec = Math.floor(Date.now() / 1000);

  const stageClaimedApp = async () => {
    const fx = await setupFixture();
    const man = JSON.stringify(makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.0.0' }), null, 2);
    const desc = await fx.signDesc({ artifactType: 'app', slug: 'crm', version: '1.0.0', bundleSha256: DIGEST_CRM_V1, manifestSource: man });
    const p: any = await (await appsApp.fetch(new Request('https://api.example.org/plans', { method: 'POST', headers: { Authorization: `Bearer ${fx.ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ operationType: 'install', signedDescriptorJwt: desc, manifest: man, targetOriginHost: 'crm.example.org', resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-ref-1' }] }) }), fx.env)).json();
    await appsApp.fetch(new Request(`https://api.example.org/plans/${p.data.opId}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${fx.ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash }) }), fx.env);
    await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/claim`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash, claimId: 'cl_race', claimNonce: 'n_race' }) }), fx.env);
    const apJwt = await signOperatorAdapterPlan(
      { schemaVersion: '1.0.0', planId: 'ap_race_1', slug: 'crm', instanceId: INSTANCE_ID, originHost: 'crm.example.org', workerScriptId: 'wb-app-crm', releaseDigest: DIGEST_CRM_V1, installationEpoch: 1, workersDevDisabled: true, previewUrlsDisabled: true, approvedBy: 'u_owner', approvedAt: nowSec },
      fx.adapterKp.kid,
      fx.adapterKp.privateKey
    );
    const winRcpt = await signOperationReceipt(
      { schemaVersion: '1.0.0', iss: EXECUTOR_ISSUER, aud: INSTANCE_ID, opId: p.data.opId, planHash: p.data.planHash, claimId: 'cl_race', receiptNonce: 'rc_win', outcome: 'succeeded', sideEffectsStarted: true, readinessVerified: true, readinessCheckedAt: new Date(nowSec * 1000).toISOString(), deploymentId: 'dep_win', observedAppVersion: '1.0.0', observedAppDigest: DIGEST_CRM_V1, signedAdapterPlanJwt: apJwt, iat: nowSec, exp: nowSec + 600 },
      fx.adapterKp.kid,
      fx.adapterKp.privateKey
    );
    const conflictFailRcpt = await signOperationReceipt(
      { schemaVersion: '1.0.0', iss: EXECUTOR_ISSUER, aud: INSTANCE_ID, opId: p.data.opId, planHash: p.data.planHash, claimId: 'cl_race', receiptNonce: 'rc_fail_conflict', outcome: 'failed', sideEffectsStarted: true, readinessVerified: false, readinessCheckedAt: null, deploymentId: 'dep_fail', failureCode: 'CONFLICT', failureMessage: 'Conflicting receipt', iat: nowSec, exp: nowSec + 600 },
      fx.adapterKp.kid,
      fx.adapterKp.privateKey
    );
    return { ...fx, opId: p.data.opId as string, planHash: p.data.planHash as string, winRcpt, conflictFailRcpt };
  };

  // Helper forcing two concurrent callers to pass initial SELECT before either runs Phase 1 UPDATE
  const wrapWithReadBarrier = (db: D1Database, matchSql: string, parties: number): D1Database => {
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return {
      prepare(sql: string) {
        const inner = db.prepare(sql) as any;
        const wrapped: any = {
          bind(...args: unknown[]) {
            inner.bind(...args);
            return wrapped;
          },
          async first() {
            const res = await inner.first();
            if (sql.includes(matchSql) && arrived < parties) {
              arrived += 1;
              if (arrived === parties) release();
              await gate;
            }
            return res;
          },
          all: () => inner.all(),
          raw: () => inner.raw(),
          run: () => inner.run(),
          _execSync: () => inner._execSync(),
        };
        return wrapped;
      },
      batch: (stmts: any[]) => db.batch(stmts),
      exec: (s: string) => db.exec(s),
    } as unknown as D1Database;
  };

  // 1. Concurrent conflicting signed receipts (succeeded vs failed) with read barrier -> strictly [200, 409], zero loser write
  {
    const fx = await stageClaimedApp();
    const barrierDb = wrapWithReadBarrier(fx.db, 'SELECT * FROM wb_operation_journal WHERE op_id = ?1', 2);
    const call = (receiptJwt: string) =>
      commitOperationReceipt(barrierDb, {
        opId: fx.opId,
        receiptJwt,
        expectedIssuer: EXECUTOR_ISSUER,
        expectedInstanceId: INSTANCE_ID,
        allowedZoneSuffix: '.example.org',
        resolvePublisherKey: async () => fx.publisherKp.publicJwk,
        resolveAdapterKey: async () => fx.adapterKp.publicJwk,
      });
    const [rA, rB] = await Promise.all([call(fx.winRcpt), call(fx.conflictFailRcpt)]);
    const oks = [rA, rB].filter((r) => r.ok);
    const fails = [rA, rB].filter((r) => !r.ok) as Array<{ ok: false; status: number; code: string }>;
    assert.equal(oks.length, 1, 'Exactly one conflicting receipt may win reservation');
    assert.equal(fails.length, 1);
    assert.equal(fails[0].status, 409);
    assert.equal(fails[0].code, 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE');
    const jRow: any = fx.raw.prepare(`SELECT state FROM wb_operation_journal WHERE op_id = ?`).get(fx.opId);
    const appRow: any = fx.raw.prepare(`SELECT status FROM wb_local_installations WHERE slug = 'crm'`).get();
    if ((oks[0] as any).finalState === 'succeeded') {
      assert.equal(jRow.state, 'succeeded');
      assert.equal(appRow?.status, 'active');
    } else {
      assert.equal(jRow.state, 'recovery_required');
      assert.notEqual(appRow?.status, 'active');
    }
  }

  // 2. Concurrent duplicate signed receipts with read barrier -> strictly one winner, one 409
  {
    const fx = await stageClaimedApp();
    const barrierDb = wrapWithReadBarrier(fx.db, 'SELECT * FROM wb_operation_journal WHERE op_id = ?1', 2);
    const call = () =>
      commitOperationReceipt(barrierDb, {
        opId: fx.opId,
        receiptJwt: fx.winRcpt,
        expectedIssuer: EXECUTOR_ISSUER,
        expectedInstanceId: INSTANCE_ID,
        allowedZoneSuffix: '.example.org',
        resolvePublisherKey: async () => fx.publisherKp.publicJwk,
        resolveAdapterKey: async () => fx.adapterKp.publicJwk,
      });
    const [d1, d2] = await Promise.all([call(), call()]);
    assert.equal([d1, d2].filter((r) => r.ok).length, 1);
    assert.equal([d1, d2].filter((r) => !r.ok).length, 1);
  }

  // 3. Injected failure at EVERY critical statement index (0..5) inside Phase 2 real SQLite db.batch() -> rolls back atomically & commits recovery_required with zero active route
  for (let failIdx = 0; failIdx <= 5; failIdx += 1) {
    const fx = await stageClaimedApp();
    let batchCount = 0;
    const faultDb: D1Database = {
      prepare: (sql: string) => fx.db.prepare(sql),
      exec: (s: string) => fx.db.exec(s),
      async batch(stmts: any[]) {
        batchCount += 1;
        if (batchCount === 1) {
          // Simulate failure inside SQLite transaction right after executing statements 0..failIdx-1
          fx.raw.exec('BEGIN IMMEDIATE');
          try {
            for (let i = 0; i < stmts.length; i += 1) {
              if (i === failIdx) throw new Error(`INJECTED_BATCH_FAULT_AT_${failIdx}`);
              stmts[i]._execSync();
            }
            fx.raw.exec('COMMIT');
            return [];
          } catch (err) {
            fx.raw.exec('ROLLBACK');
            throw err;
          }
        }
        return fx.db.batch(stmts);
      },
    } as unknown as D1Database;

    const res = await commitOperationReceipt(faultDb, {
      opId: fx.opId,
      receiptJwt: fx.winRcpt,
      expectedIssuer: EXECUTOR_ISSUER,
      expectedInstanceId: INSTANCE_ID,
      allowedZoneSuffix: '.example.org',
      resolvePublisherKey: async () => fx.publisherKp.publicJwk,
      resolveAdapterKey: async () => fx.adapterKp.publicJwk,
    });
    assert.equal(res.ok, true);
    assert.equal((res as any).finalState, 'recovery_required', `Fault at index ${failIdx} must yield recovery_required`);
    const appRow: any = fx.raw.prepare(`SELECT status FROM wb_local_installations WHERE slug = 'crm'`).get();
    const hostRow: any = fx.raw.prepare(`SELECT status FROM wb_provisioned_hosts WHERE slug = 'crm'`).get();
    assert.notEqual(appRow?.status, 'active', `Fault at index ${failIdx} must never expose active app`);
    assert.notEqual(hostRow?.status, 'provisioned', `Fault at index ${failIdx} must never leave active provisioned host`);
  }

  // 4. Total crash right after Phase 1 durable reservation -> lock stays held in verifying, blocks replay/conflict/reconcile/new plans
  {
    const fx = await stageClaimedApp();
    const crashDb: D1Database = {
      prepare: (sql: string) => fx.db.prepare(sql),
      exec: (s: string) => fx.db.exec(s),
      async batch() {
        throw new Error('TOTAL_DB_OUTAGE_POST_RESERVE');
      },
    } as unknown as D1Database;

    await assert.rejects(
      () =>
        commitOperationReceipt(crashDb, {
          opId: fx.opId,
          receiptJwt: fx.winRcpt,
          expectedIssuer: EXECUTOR_ISSUER,
          expectedInstanceId: INSTANCE_ID,
          allowedZoneSuffix: '.example.org',
          resolvePublisherKey: async () => fx.publisherKp.publicJwk,
          resolveAdapterKey: async () => fx.adapterKp.publicJwk,
        }),
      /TOTAL_DB_OUTAGE_POST_RESERVE/
    );
    const jRow: any = fx.raw.prepare(`SELECT state, steps_json FROM wb_operation_journal WHERE op_id = ?`).get(fx.opId);
    assert.equal(jRow.state, 'verifying');
    assert.ok(JSON.parse(jRow.steps_json).receiptReservation !== null);
    assert.equal(fx.raw.prepare(`SELECT * FROM wb_local_installations WHERE slug = 'crm'`).get(), undefined);
    // Subsequent conflicting/duplicate receipts rejected 409
    const afterCrash = await commitOperationReceipt(fx.db, {
      opId: fx.opId,
      receiptJwt: fx.conflictFailRcpt,
      expectedIssuer: EXECUTOR_ISSUER,
      expectedInstanceId: INSTANCE_ID,
      allowedZoneSuffix: '.example.org',
      resolvePublisherKey: async () => fx.publisherKp.publicJwk,
      resolveAdapterKey: async () => fx.adapterKp.publicJwk,
    });
    assert.equal(afterCrash.ok, false);
    assert.equal((afterCrash as { ok: false; status: number }).status, 409);
    // Reconcile cannot interrupt a reserved verifying op
    const badRec = await reconcileOperationRecovery(fx.db, {
      opId: fx.opId,
      expectedInstanceId: INSTANCE_ID,
      actorSub: 'u_owner',
      actorSid: 'sid_owner',
      resolutionNote: 'Attempt premature reconcile while verifying.',
    });
    assert.equal(badRec.ok, false);
  }

  // 5. Concurrent reconcile race on recovery_required -> strictly one winner, single epoch bump (+1)
  {
    const fx = await stageClaimedApp();
    fx.raw.prepare(`INSERT INTO wb_local_installations (slug, release_id, desired_version, observed_version, desired_digest, observed_digest, status, revocation_epoch, manifest_json) VALUES ('crm', 'r1', '0.9.0', '0.9.0', ?, ?, 'disabled', 2, '{}')`).run(DIGEST_CRM_V1, DIGEST_CRM_V1);
    const failCommit = await commitOperationReceipt(fx.db, {
      opId: fx.opId,
      receiptJwt: fx.conflictFailRcpt,
      expectedIssuer: EXECUTOR_ISSUER,
      expectedInstanceId: INSTANCE_ID,
      resolvePublisherKey: async () => fx.publisherKp.publicJwk,
      resolveAdapterKey: async () => fx.adapterKp.publicJwk,
    });
    assert.equal((failCommit as any).finalState, 'recovery_required');
    const epochInRec: any = fx.raw.prepare(`SELECT revocation_epoch FROM wb_local_installations WHERE slug = 'crm'`).get();

    // Seed server-verified stopped observation (Section 5.6)
    {
      const jRow: any = fx.raw.prepare(`SELECT plan_hash, steps_json FROM wb_operation_journal WHERE op_id = ?`).get(fx.opId);
      const envJson = JSON.parse(jRow.steps_json);
      envJson.serverObservation = {
        checkedAt: new Date(Date.now() + 1000).toISOString(),
        planHash: jRow.plan_hash,
        claimId: envJson.claim?.claimId ?? null,
        execution: 'stopped',
        executionSource: 'executor_api',
        executionStatus: 'errored',
      };
      fx.raw.prepare(`UPDATE wb_operation_journal SET steps_json = ? WHERE op_id = ?`).run(JSON.stringify(envJson), fx.opId);
    }

    const recBarrierDb = wrapWithReadBarrier(fx.db, 'SELECT * FROM wb_operation_journal WHERE op_id = ?1', 2);
    const stopEv = { observedStatus: 'errored' as const, claimId: 'cl_race', verifiedAt: new Date(Date.now() + 5000).toISOString() };
    const [rec1, rec2] = await Promise.all([
      reconcileOperationRecovery(recBarrierDb, { opId: fx.opId, expectedInstanceId: INSTANCE_ID, actorSub: 'u_owner', actorSid: 'sid_owner', resolutionNote: 'Operator A confirmed state cleanly.', resetAppToDisabled: true, confirmExternalExecutorStopped: true, stoppedExecutorEvidence: stopEv }),
      reconcileOperationRecovery(recBarrierDb, { opId: fx.opId, expectedInstanceId: INSTANCE_ID, actorSub: 'u_owner_b', actorSid: 'sid_owner_b', resolutionNote: 'Operator B confirmed state cleanly.', resetAppToDisabled: true, confirmExternalExecutorStopped: true, stoppedExecutorEvidence: stopEv }),
    ]);
    assert.equal([rec1, rec2].filter((r) => r.ok).length, 1);
    assert.equal([rec1, rec2].filter((r) => !r.ok).length, 1);
    const epochAfterRec: any = fx.raw.prepare(`SELECT status, revocation_epoch FROM wb_local_installations WHERE slug = 'crm'`).get();
    assert.equal(epochAfterRec.status, 'disabled');
    assert.equal(epochAfterRec.revocation_epoch, epochInRec.revocation_epoch + 1);
  }
});

test('LC-F03: Core update forbids caller-supplied component identities, defers unsigned component contract (503), rejects omitted/mismatched/stale receipt fields & config drift, succeeds on complete proof', async () => {
  const { raw, env, ownerJwt, adapterKp, signDesc } = await setupFixture();
  const nowSec = Math.floor(Date.now() / 1000);
  const OVERLAY_V2 = '8'.repeat(64);
  raw.prepare(`INSERT INTO wb_settings (key, value, group_name) VALUES ('site.title', '"Preserved Instance"', 'site')`).run();

  const coreV2Desc = await signDesc({ artifactType: 'core', slug: 'webbios-core', version: '2.1.0-rc.2', bundleSha256: DIGEST_CORE_V2, apiDigest: DIGEST_API_V2, dashboardDigest: DIGEST_DASH_V2 });

  // 1. Caller-supplied component digests/versions/overlay version rejected fail-closed (400)
  for (const field of ['coreApiVersion', 'coreApiReleaseDigest', 'coreDashboardVersion', 'coreDashboardReleaseDigest', 'expectedOverlayConfigVersion']) {
    const r = await updatesApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ signedDescriptorJwt: coreV2Desc, [field]: field === 'expectedOverlayConfigVersion' ? 99 : DIGEST_API_V2 }),
      }),
      env
    );
    assert.equal(r.status, 400, `Field ${field} must be rejected`);
    assert.equal(((await r.json()) as any).error_code, 'CALLER_SUPPLIED_COMPONENT_IDENTITY_FORBIDDEN');
  }

  // 2. Descriptor missing publisher-signed Core API/Dashboard component digests defers fail-closed (503)
  const incompleteDesc = await signDesc({
    artifactType: 'core',
    slug: 'webbios-core',
    version: '2.1.0-rc.2',
    bundleSha256: DIGEST_CORE_V2,
    assetIntegrityManifest: { 'bundle.tar.gz': DIGEST_CORE_V2 },
  });
  const missingCompRes = await updatesApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedDescriptorJwt: incompleteDesc }),
    }),
    env
  );
  assert.equal(missingCompRes.status, 503);
  assert.equal(((await missingCompRes.json()) as any).error_code, 'CORE_SIGNED_COMPONENT_CONTRACT_ABSENT');

  // 3. Incomplete baseline instance config rejected (503 INSTANCE_CONFIG_INCOMPLETE)
  const noOriginRes = await updatesApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedDescriptorJwt: coreV2Desc }),
    }),
    { ...env, CORE_ADMIN_ORIGIN: undefined }
  );
  assert.equal(noOriginRes.status, 503);
  assert.equal(((await noOriginRes.json()) as any).error_code, 'INSTANCE_CONFIG_INCOMPLETE');

  // 4. Every omission, stale overlay digest, or preserved instance-config drift in receipt -> recovery_required (never succeeded)
  const badVariants: Array<{ label: string; patch: Record<string, unknown>; mapCommitEnv?: (baseEnv: Env) => Env }> = [
    { label: 'missing-api-digest', patch: { observedApiDigest: null } },
    { label: 'missing-dashboard-digest', patch: { observedDashboardDigest: null } },
    { label: 'missing-api-version', patch: { observedApiVersion: null } },
    { label: 'missing-dashboard-version', patch: { observedDashboardVersion: null } },
    { label: 'missing-overlay-version', patch: { overlayConfigVersion: null } },
    { label: 'wrong-overlay-version', patch: { overlayConfigVersion: 1 } },
    { label: 'missing-overlay-digest', patch: { overlayDigest: null } },
    { label: 'stale-v1-overlay-digest', patch: { overlayDigest: '9'.repeat(64) } },
    { label: 'drifted-admin-origin-receipt', patch: { observedAdminOrigin: 'https://evil-admin.example.org' } },
    { label: 'omitted-domain-mode-receipt', patch: { observedDomainMode: null } },
    { label: 'live-env-config-drift', patch: {}, mapCommitEnv: (baseEnv) => ({ ...baseEnv, CORE_ADMIN_ORIGIN: 'https://changed.example.org' }) },
  ];

  for (const variant of badVariants) {
    const fx = await setupFixture();
    const desc = await fx.signDesc({ artifactType: 'core', slug: 'webbios-core', version: '2.1.0-rc.2', bundleSha256: DIGEST_CORE_V2, apiDigest: DIGEST_API_V2, dashboardDigest: DIGEST_DASH_V2 });
    const p: any = await (await updatesApp.fetch(new Request('https://api.example.org/plans', { method: 'POST', headers: { Authorization: `Bearer ${fx.ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ signedDescriptorJwt: desc }) }), fx.env)).json();
    assert.equal(p.success, true, `Plan failed for ${variant.label}`);
    await updatesApp.fetch(new Request(`https://api.example.org/plans/${p.data.opId}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${fx.ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash }) }), fx.env);
    await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/claim`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash, claimId: 'cl_v', claimNonce: 'n_v' }) }), fx.env);
    const rcptJwt = await signOperationReceipt(
      {
        schemaVersion: '1.0.0',
        iss: EXECUTOR_ISSUER,
        aud: INSTANCE_ID,
        opId: p.data.opId,
        planHash: p.data.planHash,
        claimId: 'cl_v',
        receiptNonce: 'rc_v',
        outcome: 'succeeded',
        sideEffectsStarted: true,
        readinessVerified: true,
        readinessCheckedAt: new Date(nowSec * 1000).toISOString(),
        deploymentId: 'dep_v',
        observedCoreReleaseVersion: '2.1.0-rc.2',
        observedApiVersion: '2.1.0-rc.2',
        observedApiDigest: DIGEST_API_V2,
        observedDashboardVersion: '2.1.0-rc.2',
        observedDashboardDigest: DIGEST_DASH_V2,
        overlayConfigVersion: 2,
        overlayDigest: OVERLAY_V2,
        observedInstanceId: INSTANCE_ID,
        observedDomainMode: 'custom_domain',
        observedAdminOrigin: 'https://admin.example.org',
        observedApiOrigin: 'https://api.example.org',
        observedApiBaseUrl: 'https://api.example.org/v1/admin',
        iat: nowSec,
        exp: nowSec + 600,
        ...variant.patch,
      } as any,
      fx.adapterKp.kid,
      fx.adapterKp.privateKey
    );
    const commitEnv = variant.mapCommitEnv ? variant.mapCommitEnv(fx.env) : fx.env;
    const cRes: any = await (await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/receipt`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ receiptJwt: rcptJwt }) }), commitEnv)).json();
    assert.equal(cRes.finalState, 'recovery_required', `Variant "${variant.label}" must fail closed to recovery_required`);
  }

  // 5. Claim rejects live instance config drift (409 INSTANCE_CONFIG_DRIFT)
  const pOk: any = await (await updatesApp.fetch(new Request('https://api.example.org/plans', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ signedDescriptorJwt: coreV2Desc }) }), env)).json();
  await updatesApp.fetch(new Request(`https://api.example.org/plans/${pOk.data.opId}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: pOk.data.planHash }) }), env);
  const driftClaim = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${pOk.data.opId}/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: pOk.data.planHash, claimId: 'cl_drift', claimNonce: 'n_drift' }),
    }),
    { ...env, CORE_API_ORIGIN: 'https://api-drifted.example.org' }
  );
  assert.equal(driftClaim.status, 409);
  assert.equal(((await driftClaim.json()) as any).error_code, 'INSTANCE_CONFIG_DRIFT');

  // 6. Valid complete Core update succeeds & preserves existing instance wb_settings
  assert.equal((await updatesApp.fetch(new Request(`https://api.example.org/operations/${pOk.data.opId}/claim`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: pOk.data.planHash, claimId: 'cl_ok', claimNonce: 'n_ok' }) }), env)).status, 200);
  const validRcpt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: pOk.data.opId,
      planHash: pOk.data.planHash,
      claimId: 'cl_ok',
      receiptNonce: 'rc_ok',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date(nowSec * 1000).toISOString(),
      deploymentId: 'dep_ok',
      observedCoreReleaseVersion: '2.1.0-rc.2',
      observedApiVersion: '2.1.0-rc.2',
      observedApiDigest: DIGEST_API_V2,
      observedDashboardVersion: '2.1.0-rc.2',
      observedDashboardDigest: DIGEST_DASH_V2,
      overlayConfigVersion: 2,
      overlayDigest: OVERLAY_V2,
      observedInstanceId: INSTANCE_ID,
      observedDomainMode: 'custom_domain',
      observedAdminOrigin: 'https://admin.example.org',
      observedApiOrigin: 'https://api.example.org',
      observedApiBaseUrl: 'https://api.example.org/v1/admin',
      iat: nowSec,
      exp: nowSec + 600,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const okCommit: any = await (await updatesApp.fetch(new Request(`https://api.example.org/operations/${pOk.data.opId}/receipt`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ receiptJwt: validRcpt }) }), env)).json();
  assert.equal(okCommit.finalState, 'succeeded');
  const preserved: any = raw.prepare(`SELECT value FROM wb_settings WHERE key = 'site.title'`).get();
  assert.equal(preserved?.value, '"Preserved Instance"');
});

test('LC-F04: indivisible refresh rotation invalidates old sid, blocks stale concurrent login/refresh across change-password & logout, handles dual change-password race & rolls back on injected DB crash', async () => {
  // 1. Atomic refresh invalidates old access token sid immediately
  {
    const { env } = await setupFixture();
    const l: any = await (await authApp.fetch(new Request('https://api.example.org/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.org', password: 'CorrectHorseBatteryStaple!2026' }) }), env)).json();
    const r: any = await (await authApp.fetch(new Request('https://api.example.org/refresh-token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: l.refreshToken }) }), env)).json();
    assert.equal((await authApp.fetch(new Request('https://api.example.org/me', { headers: { Authorization: `Bearer ${l.accessToken}` } }), env)).status, 401);
    assert.equal((await authApp.fetch(new Request('https://api.example.org/me', { headers: { Authorization: `Bearer ${r.accessToken}` } }), env)).status, 200);
  }

  // 2. Concurrent /login paused right before INSERT wb_sessions while /change-password commits -> stale login gets 401, 0 sessions left
  {
    const { db, raw, env, ownerJwt } = await setupFixture();
    let hitPause!: () => void;
    const paused = new Promise<void>((resolve) => {
      hitPause = resolve;
    });
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const loginDb: D1Database = {
      prepare: (sql: string) => db.prepare(sql),
      exec: (s: string) => db.exec(s),
      async batch(stmts: any[]) {
        hitPause();
        await gate;
        return db.batch(stmts);
      },
    } as unknown as D1Database;

    const loginPromise = authApp.fetch(
      new Request('https://api.example.org/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'owner@example.org', password: 'CorrectHorseBatteryStaple!2026' }) }),
      { ...env, DB: loginDb }
    );
    await paused;

    const chgRes = await authApp.fetch(
      new Request('https://api.example.org/change-password', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword: 'CorrectHorseBatteryStaple!2026', newPassword: 'RotatedStrongPassword!2028' }) }),
      env
    );
    assert.equal(chgRes.status, 200);
    resume();

    const loginRes = await loginPromise;
    assert.equal(loginRes.status, 401);
    const cnt: any = raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_sessions WHERE user_id = 'u_owner'`).get();
    assert.equal(Number(cnt.cnt), 0, 'Stale concurrent login must leave 0 sessions after password change');
  }

  // 3. Concurrent /refresh-token paused right before UPDATE wb_sessions while /change-password commits -> 401, 0 replacement sessions
  {
    const { db, raw, env, ownerJwt } = await setupFixture();
    let hitPause!: () => void;
    const paused = new Promise<void>((resolve) => {
      hitPause = resolve;
    });
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const refreshDb: D1Database = {
      prepare(sql: string) {
        const inner = db.prepare(sql) as any;
        const w: any = {
          bind(...a: unknown[]) {
            inner.bind(...a);
            return w;
          },
          first: () => inner.first(),
          all: () => inner.all(),
          raw: () => inner.raw(),
          async run() {
            if (sql.includes('UPDATE wb_sessions')) {
              hitPause();
              await gate;
            }
            return inner.run();
          },
        };
        return w;
      },
      batch: (s: any[]) => db.batch(s),
      exec: (s: string) => db.exec(s),
    } as unknown as D1Database;

    const refPromise = authApp.fetch(
      new Request('https://api.example.org/refresh-token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: 'rt_initial_owner' }) }),
      { ...env, DB: refreshDb }
    );
    await paused;
    assert.equal(
      (await authApp.fetch(new Request('https://api.example.org/change-password', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword: 'CorrectHorseBatteryStaple!2026', newPassword: 'RotatedStrongPassword!2029' }) }), env)).status,
      200
    );
    resume();
    assert.equal((await refPromise).status, 401);
    const cnt: any = raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_sessions WHERE user_id = 'u_owner'`).get();
    assert.equal(Number(cnt.cnt), 0);
  }

  // 4. Concurrent /refresh-token paused right before UPDATE wb_sessions while /logout commits -> 401, 0 replacement sessions, user B untouched
  {
    const { db, raw, env, ownerJwt } = await setupFixture();
    let hitPause!: () => void;
    const paused = new Promise<void>((resolve) => {
      hitPause = resolve;
    });
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const refreshDb: D1Database = {
      prepare(sql: string) {
        const inner = db.prepare(sql) as any;
        const w: any = {
          bind(...a: unknown[]) {
            inner.bind(...a);
            return w;
          },
          first: () => inner.first(),
          all: () => inner.all(),
          raw: () => inner.raw(),
          async run() {
            if (sql.includes('UPDATE wb_sessions')) {
              hitPause();
              await gate;
            }
            return inner.run();
          },
        };
        return w;
      },
      batch: (s: any[]) => db.batch(s),
      exec: (s: string) => db.exec(s),
    } as unknown as D1Database;

    const refPromise = authApp.fetch(
      new Request('https://api.example.org/refresh-token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: 'rt_initial_owner' }) }),
      { ...env, DB: refreshDb }
    );
    await paused;
    assert.equal((await authApp.fetch(new Request('https://api.example.org/logout', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}` } }), env)).status, 200);
    resume();
    assert.equal((await refPromise).status, 401);
    assert.equal(Number((raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_sessions WHERE user_id = 'u_owner'`).get() as any).cnt), 0);
    assert.equal(Number((raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_sessions WHERE user_id = 'u_owner_b'`).get() as any).cnt), 1);
  }

  // 5. Dual concurrent /change-password -> strictly [200, 409]
  {
    const { env, ownerJwt } = await setupFixture();
    const call = (np: string) =>
      authApp.fetch(
        new Request('https://api.example.org/change-password', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword: 'CorrectHorseBatteryStaple!2026', newPassword: np }) }),
        env
      );
    const [c1, c2] = await Promise.all([call('NewPasswordAlpha!2028'), call('NewPasswordBeta!2028')]);
    assert.deepEqual([c1.status, c2.status].sort((a, b) => a - b), [200, 409]);
  }

  // 6. Injected DB crash between UPDATE wb_users and DELETE wb_sessions inside change-password batch -> full rollback, old hash kept, 500 sanitized
  {
    const { db, raw, env, ownerJwt } = await setupFixture();
    const beforeHash: any = raw.prepare(`SELECT password_hash FROM wb_users WHERE id = 'u_owner'`).get();
    const faultDb: D1Database = {
      prepare: (sql: string) => db.prepare(sql),
      exec: (s: string) => db.exec(s),
      async batch(stmts: any[]) {
        raw.exec('BEGIN IMMEDIATE');
        try {
          stmts[0]._execSync();
          throw new Error('SECRET_INTERNAL_CRASH_DELETE_SESSIONS');
        } catch (err) {
          raw.exec('ROLLBACK');
          throw err;
        }
      },
    } as unknown as D1Database;
    const res = await authApp.fetch(
      new Request('https://api.example.org/change-password', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword: 'CorrectHorseBatteryStaple!2026', newPassword: 'ShouldRollBack!2028' }) }),
      { ...env, DB: faultDb }
    );
    assert.equal(res.status, 500);
    const bodyText = await res.text();
    assert.equal(bodyText.includes('SECRET_INTERNAL_CRASH'), false);
    const afterHash: any = raw.prepare(`SELECT password_hash FROM wb_users WHERE id = 'u_owner'`).get();
    assert.equal(afterHash.password_hash, beforeHash.password_hash, 'Password update must roll back if session revocation fails');
  }

  // 7. Injected DB failure on /refresh-token UPDATE -> 500, no token leaked, original session intact (not deleted without replacement)
  {
    const { db, raw, env } = await setupFixture();
    const faultDb: D1Database = {
      prepare(sql: string) {
        const inner = db.prepare(sql) as any;
        const w: any = {
          bind(...a: unknown[]) {
            inner.bind(...a);
            return w;
          },
          first: () => inner.first(),
          all: () => inner.all(),
          raw: () => inner.raw(),
          async run() {
            if (sql.includes('UPDATE wb_sessions')) throw new Error('INJECTED_ROTATE_FAIL');
            return inner.run();
          },
        };
        return w;
      },
      batch: (s: any[]) => db.batch(s),
      exec: (s: string) => db.exec(s),
    } as unknown as D1Database;
    const res = await authApp.fetch(
      new Request('https://api.example.org/refresh-token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refreshToken: 'rt_initial_owner' }) }),
      { ...env, DB: faultDb }
    );
    assert.equal(res.status, 500);
    const body: any = await res.json();
    assert.equal(body.accessToken, undefined);
    assert.ok(raw.prepare(`SELECT id FROM wb_sessions WHERE id = 'sid_owner'`).get());
  }
});

test('Interrupted claim & receipt reservation fenced recovery: fences stale executor/Phase-2 CAS, preserves instance block until verified reconcile, marks Core generic catch intermediate_mismatch, and enforces strict instance-metadata proof', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const OVERLAY_V2 = '7'.repeat(64);

  // 1. Abandoned locked_executing app claim -> human-authenticated fence -> recovery_required (mutex still held, stale executor fenced) -> reconcile requires confirmExternalExecutorStopped
  {
    const { db, raw, env, ownerJwt, adapterKp, signDesc } = await setupFixture();
    const crmMan = JSON.stringify(makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.0.0' }), null, 2);
    const crmDesc = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.0.0', bundleSha256: DIGEST_CRM_V1, manifestSource: crmMan });
    const p: any = await (await appsApp.fetch(new Request('https://api.example.org/plans', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ operationType: 'install', signedDescriptorJwt: crmDesc, manifest: crmMan, targetOriginHost: 'crm.example.org' }) }), env)).json();
    assert.equal((await appsApp.fetch(new Request(`https://api.example.org/plans/${p.data.opId}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash }) }), env)).status, 200);
    assert.equal((await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/claim`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash, claimId: 'cl_stuck_1', claimNonce: 'n_stuck_1' }) }), env)).status, 200);

    // Non-human API key rejected 403; missing confirmPhysicalAmbiguity rejected 400; wrong claimId rejected 409
    const apiKeyFence = await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/fence-recovery`, { method: 'POST', headers: { Authorization: `Bearer ${API_KEY_RAW}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash, expectedClaimId: 'cl_stuck_1', resolutionNote: 'Operator verified executor crashed.', confirmPhysicalAmbiguity: true }) }), env);
    assert.equal(apiKeyFence.status, 403);

    const noConfirmFence = await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/fence-recovery`, { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash, expectedClaimId: 'cl_stuck_1', resolutionNote: 'Operator verified executor crashed.', confirmPhysicalAmbiguity: false }) }), env);
    assert.equal(noConfirmFence.status, 400);

    const badClaimFence = await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/fence-recovery`, { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash, expectedClaimId: 'cl_wrong', resolutionNote: 'Operator verified executor crashed.', confirmPhysicalAmbiguity: true }) }), env);
    assert.equal(badClaimFence.status, 409);

    // Fencing while lease is still active is refused (Section 5.5)
    const activeLeaseFence = await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/fence-recovery`, { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash, expectedClaimId: 'cl_stuck_1', resolutionNote: 'Attempt fence while lease still active.', confirmPhysicalAmbiguity: true }) }), env);
    assert.equal(activeLeaseFence.status, 409);
    assert.equal(((await activeLeaseFence.json()) as any).error_code, 'LEASE_STILL_ACTIVE');

    // Expire lease to simulate abandoned executor before human fence
    {
      const jRow: any = raw.prepare(`SELECT steps_json FROM wb_operation_journal WHERE op_id = ?`).get(p.data.opId);
      const envJson = JSON.parse(jRow.steps_json);
      envJson.claim.leaseExpiresAt = new Date(Date.now() - 60_000).toISOString();
      raw.prepare(`UPDATE wb_operation_journal SET steps_json = ? WHERE op_id = ?`).run(JSON.stringify(envJson), p.data.opId);
    }

    // Human-authenticated fence succeeds -> recovery_required (NOT unlocked!)
    const okFenceRes = await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/fence-recovery`, { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash, expectedClaimId: 'cl_stuck_1', resolutionNote: 'Executor worker died after claim; quarantining before manual check.', confirmPhysicalAmbiguity: true }) }), env);
    assert.equal(okFenceRes.status, 200);
    const fencedJson: any = await okFenceRes.json();
    assert.equal(fencedJson.data.state, 'recovery_required');
    assert.equal(fencedJson.data.interruptionFence.claimId, 'cl_stuck_1');

    // Instance recovery gate STILL blocks new plans (zero auto-unlock)
    const blockedNewPlan = await appsApp.fetch(new Request('https://api.example.org/plans', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ operationType: 'install', signedDescriptorJwt: crmDesc, manifest: crmMan, targetOriginHost: 'crm.example.org' }) }), env);
    assert.equal(blockedNewPlan.status, 409);

    // Stale executor verifying & receipt calls are permanently fenced (409, zero mutations)
    const staleVerify = await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/verifying`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ claimId: 'cl_stuck_1', planHash: p.data.planHash }) }), env);
    assert.equal(staleVerify.status, 409);

    const apJwt = await signOperatorAdapterPlan({ schemaVersion: '1.0.0', planId: 'ap_stale_1', slug: 'crm', instanceId: INSTANCE_ID, originHost: 'crm.example.org', workerScriptId: 'wb-app-crm', releaseDigest: DIGEST_CRM_V1, installationEpoch: 1, workersDevDisabled: true, previewUrlsDisabled: true, approvedBy: 'u_owner', approvedAt: nowSec }, adapterKp.kid, adapterKp.privateKey);
    const staleRcpt = await signOperationReceipt({ schemaVersion: '1.0.0', iss: EXECUTOR_ISSUER, aud: INSTANCE_ID, opId: p.data.opId, planHash: p.data.planHash, claimId: 'cl_stuck_1', receiptNonce: 'rc_stale_1', outcome: 'succeeded', sideEffectsStarted: true, readinessVerified: true, readinessCheckedAt: new Date(nowSec * 1000).toISOString(), deploymentId: 'dep_stale', observedAppVersion: '1.0.0', observedAppDigest: DIGEST_CRM_V1, signedAdapterPlanJwt: apJwt, iat: nowSec, exp: nowSec + 600 }, adapterKp.kid, adapterKp.privateKey);
    const staleRcptRes = await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/receipt`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ receiptJwt: staleRcpt }) }), env);
    assert.equal(staleRcptRes.status, 409);
    assert.equal(raw.prepare(`SELECT status FROM wb_local_installations WHERE slug = 'crm'`).get(), undefined);

    // Seed server-verified stopped observation (Section 5.6) before legacy reconcile checks
    {
      const jRow: any = raw.prepare(`SELECT plan_hash, steps_json FROM wb_operation_journal WHERE op_id = ?`).get(p.data.opId);
      const envJson = JSON.parse(jRow.steps_json);
      envJson.serverObservation = {
        checkedAt: new Date(Date.now() + 1000).toISOString(),
        planHash: jRow.plan_hash,
        claimId: envJson.claim?.claimId ?? null,
        execution: 'stopped',
        executionSource: 'executor_api',
        executionStatus: 'errored',
      };
      raw.prepare(`UPDATE wb_operation_journal SET steps_json = ? WHERE op_id = ?`).run(JSON.stringify(envJson), p.data.opId);
    }

    // Reconciling a fenced operation WITHOUT confirmExternalExecutorStopped fails 400
    const recMissingConfirm = await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/reconcile`, { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ resolutionNote: 'Checked Cloudflare account manually.' }) }), env);
    assert.equal(recMissingConfirm.status, 400);
    assert.equal(((await recMissingConfirm.json()) as any).error_code, 'EXTERNAL_EXECUTOR_STOP_CONFIRMATION_REQUIRED');

    // Reconcile WITH explicit confirmExternalExecutorStopped: true + bound stoppedExecutorEvidence succeeds -> compensated
    const recOk = await updatesApp.fetch(
      new Request(`https://api.example.org/operations/${p.data.opId}/reconcile`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          resolutionNote: 'Verified external executor stopped and Cloudflare account clean.',
          confirmExternalExecutorStopped: true,
          stoppedExecutorEvidence: {
            observedStatus: 'errored',
            claimId: 'cl_stuck_1',
            verifiedAt: new Date(Date.now() + 5000).toISOString(),
          },
        }),
      }),
      env
    );
    assert.equal(recOk.status, 200);
    assert.equal(((await recOk.json()) as any).data.state, 'compensated');

    // Post-reconciliation: old op can NEVER be re-claimed or receive a late receipt (zero competing execution)
    const lateClaimAfterRec = await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/claim`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash, claimId: 'cl_retry_after_rec', claimNonce: 'n_retry' }) }), env);
    assert.equal(lateClaimAfterRec.status, 409);
    const lateRcptAfterRec = await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/receipt`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ receiptJwt: staleRcpt }) }), env);
    assert.equal(lateRcptAfterRec.status, 409);
  }

  // 2. Worker stall / death BETWEEN Phase 1 receipt reservation and Phase 2 batch:
  //    Human fence runs while Phase 2 is stalled -> Phase 2 wakes up -> fails CAS cleanly (409) with ZERO domain writes!
  {
    const { db, raw, env, ownerJwt, publisherKp, adapterKp, signDesc } = await setupFixture();
    const crmMan = JSON.stringify(makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.0.0' }), null, 2);
    const crmDesc = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.0.0', bundleSha256: DIGEST_CRM_V1, manifestSource: crmMan });
    const p: any = await (await appsApp.fetch(new Request('https://api.example.org/plans', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ operationType: 'install', signedDescriptorJwt: crmDesc, manifest: crmMan, targetOriginHost: 'crm.example.org' }) }), env)).json();
    await appsApp.fetch(new Request(`https://api.example.org/plans/${p.data.opId}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash }) }), env);
    await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/claim`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash, claimId: 'cl_p1_stall', claimNonce: 'n_p1_stall' }) }), env);
    const apJwt = await signOperatorAdapterPlan({ schemaVersion: '1.0.0', planId: 'ap_stall', slug: 'crm', instanceId: INSTANCE_ID, originHost: 'crm.example.org', workerScriptId: 'wb-app-crm', releaseDigest: DIGEST_CRM_V1, installationEpoch: 1, workersDevDisabled: true, previewUrlsDisabled: true, approvedBy: 'u_owner', approvedAt: nowSec }, adapterKp.kid, adapterKp.privateKey);
    const okRcpt = await signOperationReceipt({ schemaVersion: '1.0.0', iss: EXECUTOR_ISSUER, aud: INSTANCE_ID, opId: p.data.opId, planHash: p.data.planHash, claimId: 'cl_p1_stall', receiptNonce: 'rc_stall', outcome: 'succeeded', sideEffectsStarted: true, readinessVerified: true, readinessCheckedAt: new Date(nowSec * 1000).toISOString(), deploymentId: 'dep_stall', observedAppVersion: '1.0.0', observedAppDigest: DIGEST_CRM_V1, signedAdapterPlanJwt: apJwt, iat: nowSec, exp: nowSec + 600 }, adapterKp.kid, adapterKp.privateKey);

    let phase1Reserved!: () => void;
    const phase1ReservedPromise = new Promise<void>((r) => { phase1Reserved = r; });
    let releasePhase2!: () => void;
    const phase2Gate = new Promise<void>((r) => { releasePhase2 = r; });

    const pausedDb: D1Database = {
      prepare(sql: string) {
        const inner = db.prepare(sql) as any;
        const w: any = {
          bind(...a: unknown[]) { inner.bind(...a); return w; },
          first: () => inner.first(),
          all: () => inner.all(),
          raw: () => inner.raw(),
          async run() {
            const res = await inner.run();
            if (sql.includes("SET state = 'verifying'") && sql.includes('$.receiptReservation')) {
              phase1Reserved();
              await phase2Gate;
            }
            return res;
          },
          _execSync: () => inner._execSync(),
        };
        return w;
      },
      batch: (s: any[]) => db.batch(s),
      exec: (s: string) => db.exec(s),
    } as unknown as D1Database;

    const stalledCommitPromise = commitOperationReceipt(pausedDb, {
      opId: p.data.opId,
      receiptJwt: okRcpt,
      expectedIssuer: EXECUTOR_ISSUER,
      expectedInstanceId: INSTANCE_ID,
      allowedZoneSuffix: '.example.org',
      resolvePublisherKey: async () => publisherKp.publicJwk,
      resolveAdapterKey: async () => adapterKp.publicJwk,
    });

    await phase1ReservedPromise;

    // Duplicate retry while reservation is orphaned returns 409
    const retryWhileReserved = await commitOperationReceipt(db, {
      opId: p.data.opId,
      receiptJwt: okRcpt,
      expectedIssuer: EXECUTOR_ISSUER,
      expectedInstanceId: INSTANCE_ID,
      allowedZoneSuffix: '.example.org',
      resolvePublisherKey: async () => publisherKp.publicJwk,
      resolveAdapterKey: async () => adapterKp.publicJwk,
    });
    assert.equal(retryWhileReserved.ok, false);
    assert.equal((retryWhileReserved as any).status, 409);

    // Human fences the orphaned reservation after lease expiry -> recovery_required
    const fenceRes = await fenceInterruptedOperationToRecovery(db, {
      opId: p.data.opId,
      expectedInstanceId: INSTANCE_ID,
      expectedPlanHash: p.data.planHash,
      expectedClaimId: 'cl_p1_stall',
      actorSub: 'u_owner',
      actorSid: 'sid_owner',
      resolutionNote: 'Worker crashed between Phase 1 reservation and Phase 2 commit.',
      confirmPhysicalAmbiguity: true,
      nowIso: new Date(Date.now() + 10 * 60_000).toISOString(),
    });
    assert.equal(fenceRes.ok, true);

    // Wake up stalled Phase 2 -> must NOT mutate domain tables and must return 409 OPERATION_FENCED_OR_RECONCILED
    releasePhase2();
    const stalledRes = await stalledCommitPromise;
    assert.equal(stalledRes.ok, false);
    assert.equal((stalledRes as any).status, 409);
    assert.equal((stalledRes as any).code, 'OPERATION_FENCED_OR_RECONCILED');
    assert.equal(raw.prepare(`SELECT status FROM wb_local_installations WHERE slug = 'crm'`).get(), undefined);
    assert.equal(raw.prepare(`SELECT status FROM wb_provisioned_hosts WHERE slug = 'crm'`).get(), undefined);
    const jRow: any = raw.prepare(`SELECT state FROM wb_operation_journal WHERE op_id = ?`).get(p.data.opId);
    assert.equal(jRow.state, 'recovery_required');
  }

  // 3. Concurrent race: commitOperationReceipt vs fenceInterruptedOperationToRecovery with read barrier -> strictly one winner
  {
    const { db, raw, env, ownerJwt, publisherKp, adapterKp, signDesc } = await setupFixture();
    const crmMan = JSON.stringify(makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.0.0' }), null, 2);
    const crmDesc = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.0.0', bundleSha256: DIGEST_CRM_V1, manifestSource: crmMan });
    const p: any = await (await appsApp.fetch(new Request('https://api.example.org/plans', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ operationType: 'install', signedDescriptorJwt: crmDesc, manifest: crmMan, targetOriginHost: 'crm.example.org' }) }), env)).json();
    await appsApp.fetch(new Request(`https://api.example.org/plans/${p.data.opId}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash }) }), env);
    await updatesApp.fetch(new Request(`https://api.example.org/operations/${p.data.opId}/claim`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: p.data.planHash, claimId: 'cl_race_f', claimNonce: 'n_race_f' }) }), env);
    const apJwt = await signOperatorAdapterPlan({ schemaVersion: '1.0.0', planId: 'ap_race_f', slug: 'crm', instanceId: INSTANCE_ID, originHost: 'crm.example.org', workerScriptId: 'wb-app-crm', releaseDigest: DIGEST_CRM_V1, installationEpoch: 1, workersDevDisabled: true, previewUrlsDisabled: true, approvedBy: 'u_owner', approvedAt: nowSec }, adapterKp.kid, adapterKp.privateKey);
    const okRcpt = await signOperationReceipt({ schemaVersion: '1.0.0', iss: EXECUTOR_ISSUER, aud: INSTANCE_ID, opId: p.data.opId, planHash: p.data.planHash, claimId: 'cl_race_f', receiptNonce: 'rc_race_f', outcome: 'succeeded', sideEffectsStarted: true, readinessVerified: true, readinessCheckedAt: new Date(nowSec * 1000).toISOString(), deploymentId: 'dep_race_f', observedAppVersion: '1.0.0', observedAppDigest: DIGEST_CRM_V1, signedAdapterPlanJwt: apJwt, iat: nowSec, exp: nowSec + 600 }, adapterKp.kid, adapterKp.privateKey);

    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrierGate = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    const barrierDb: D1Database = {
      prepare(sql: string) {
        const inner = db.prepare(sql) as any;
        const wrapped: any = {
          bind(...args: unknown[]) { inner.bind(...args); return wrapped; },
          async first() {
            const res = await inner.first();
            if (sql.includes('SELECT * FROM wb_operation_journal WHERE op_id = ?1') && arrived < 2) {
              arrived += 1;
              if (arrived === 2) releaseBarrier();
              await barrierGate;
            }
            return res;
          },
          all: () => inner.all(),
          raw: () => inner.raw(),
          run: () => inner.run(),
          _execSync: () => inner._execSync(),
        };
        return wrapped;
      },
      batch: (stmts: any[]) => db.batch(stmts),
      exec: (s: string) => db.exec(s),
    } as unknown as D1Database;
    const [rCommit, rFence] = await Promise.all([
      commitOperationReceipt(barrierDb, {
        opId: p.data.opId,
        receiptJwt: okRcpt,
        expectedIssuer: EXECUTOR_ISSUER,
        expectedInstanceId: INSTANCE_ID,
        allowedZoneSuffix: '.example.org',
        resolvePublisherKey: async () => publisherKp.publicJwk,
        resolveAdapterKey: async () => adapterKp.publicJwk,
      }),
      fenceInterruptedOperationToRecovery(barrierDb, {
        opId: p.data.opId,
        expectedInstanceId: INSTANCE_ID,
        expectedPlanHash: p.data.planHash,
        expectedClaimId: 'cl_race_f',
        actorSub: 'u_owner',
        actorSid: 'sid_owner',
        resolutionNote: 'Concurrent operator fence during late receipt arrival.',
        confirmPhysicalAmbiguity: true,
        nowIso: new Date(Date.now() + 10 * 60_000).toISOString(),
      }),
    ]);
    assert.equal([rCommit.ok, rFence.ok].filter(Boolean).length, 1, 'Exactly one of commit or fence may win');
    const jFinal: any = raw.prepare(`SELECT state FROM wb_operation_journal WHERE op_id = ?`).get(p.data.opId);
    assert.ok(jFinal.state === 'succeeded' || jFinal.state === 'recovery_required');
  }

  // 4. Core update generic catch persists intermediate_mismatch AND /v1/public/instance-metadata fails closed 503
  {
    const { db, raw, env, ownerJwt, publisherKp, adapterKp, signDesc } = await setupFixture();
    const coreDesc = await signDesc({ artifactType: 'core', slug: 'webbios-core', version: '2.1.0-rc.2', bundleSha256: DIGEST_CORE_V2, apiDigest: DIGEST_API_V2, dashboardDigest: DIGEST_DASH_V2 });
    const pCore: any = await (await updatesApp.fetch(new Request('https://api.example.org/plans', { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ signedDescriptorJwt: coreDesc }) }), env)).json();
    await updatesApp.fetch(new Request(`https://api.example.org/plans/${pCore.data.opId}/approve`, { method: 'POST', headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: pCore.data.planHash }) }), env);
    await updatesApp.fetch(new Request(`https://api.example.org/operations/${pCore.data.opId}/claim`, { method: 'POST', headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ expectedPlanHash: pCore.data.planHash, claimId: 'cl_core_err', claimNonce: 'n_core_err' }) }), env);
    const coreRcpt = await signOperationReceipt({ schemaVersion: '1.0.0', iss: EXECUTOR_ISSUER, aud: INSTANCE_ID, opId: pCore.data.opId, planHash: pCore.data.planHash, claimId: 'cl_core_err', receiptNonce: 'rc_core_err', outcome: 'succeeded', sideEffectsStarted: true, readinessVerified: true, readinessCheckedAt: new Date(nowSec * 1000).toISOString(), deploymentId: 'dep_core_err', observedCoreReleaseVersion: '2.1.0-rc.2', observedApiVersion: '2.1.0-rc.2', observedApiDigest: DIGEST_API_V2, observedDashboardVersion: '2.1.0-rc.2', observedDashboardDigest: DIGEST_DASH_V2, overlayConfigVersion: 2, overlayDigest: OVERLAY_V2, observedInstanceId: INSTANCE_ID, observedDomainMode: 'custom_domain', observedAdminOrigin: 'https://admin.example.org', observedApiOrigin: 'https://api.example.org', observedApiBaseUrl: 'https://api.example.org/v1/admin', iat: nowSec, exp: nowSec + 600 }, adapterKp.kid, adapterKp.privateKey);

    let batchCalls = 0;
    const coreFaultDb: D1Database = {
      prepare: (sql: string) => db.prepare(sql),
      exec: (s: string) => db.exec(s),
      async batch(stmts: any[]) {
        batchCalls += 1;
        if (batchCalls === 1) {
          throw new Error('INJECTED_CORE_COMMIT_ERROR');
        }
        return db.batch(stmts);
      },
    } as unknown as D1Database;

    const errRes = await commitOperationReceipt(coreFaultDb, {
      opId: pCore.data.opId,
      receiptJwt: coreRcpt,
      expectedIssuer: EXECUTOR_ISSUER,
      expectedInstanceId: INSTANCE_ID,
      expectedInstanceBinding: resolveInstanceBindingSnapshot(env),
      resolvePublisherKey: async () => publisherKp.publicJwk,
      resolveAdapterKey: async () => adapterKp.publicJwk,
    });
    assert.equal(errRes.ok, true);
    assert.equal((errRes as any).finalState, 'recovery_required');

    // Persisted observed Core state MUST be marked intermediate_mismatch (never left aligned!)
    const storedCoreRow: any = raw.prepare(`SELECT value FROM wb_settings WHERE key = 'instance.runtime.observed_core'`).get();
    assert.ok(storedCoreRow, 'Observed Core state must be persisted on generic catch');
    const storedCore = JSON.parse(storedCoreRow.value);
    assert.equal(storedCore.versionState, 'intermediate_mismatch');

    // Public /instance-metadata must fail closed 503 CORE_INTERMEDIATE_MISMATCH
    const mismatchMetaRes = await publicApp.fetch(new Request('https://api.example.org/instance-metadata'), env);
    assert.equal(mismatchMetaRes.status, 503);
    const mismatchMeta: any = await mismatchMetaRes.json();
    assert.equal(mismatchMeta.configured, false);
    assert.equal(mismatchMeta.error_code, 'CORE_INTERMEDIATE_MISMATCH');
    assert.equal(mismatchMeta.recoveryRequired, true);
  }

  // 5. Public /instance-metadata never returns configured:true when digests or overlay metadata are missing
  {
    const { env } = await setupFixture();
    const missingDigestMeta = await publicApp.fetch(
      new Request('https://api.example.org/instance-metadata'),
      { ...env, CORE_DASHBOARD_RELEASE_DIGEST: undefined }
    );
    assert.equal(missingDigestMeta.status, 503);
    const body1: any = await missingDigestMeta.json();
    assert.equal(body1.configured, false);
    assert.equal(body1.error_code, 'INSTANCE_METADATA_INCOMPLETE');

    const missingOverlayVer = await publicApp.fetch(
      new Request('https://api.example.org/instance-metadata'),
      { ...env, CORE_OVERLAY_CONFIG_VERSION: undefined }
    );
    assert.equal(missingOverlayVer.status, 503);
    assert.equal(((await missingOverlayVer.json()) as any).error_code, 'INSTANCE_METADATA_INCOMPLETE');
  }
});

test('Server /logout honest 409 on concurrent session rotation while preserving unrelated user sessions', async () => {
  const { db, raw, env, ownerJwt } = await setupFixture();
  const futureExp = new Date(Date.now() + 86400 * 1000).toISOString();

  // Add an independent second session (Session B) for the SAME user
  raw
    .prepare(
      `INSERT INTO wb_sessions (id, user_id, refresh_token, user_agent, ip_address, expires_at)
       VALUES ('sid_owner_second', 'u_owner', 'rt_owner_second', 'browser-b', '127.0.0.2', ?)`
    )
    .run(futureExp);
  const ownerJwtB = await sign(
    { sub: 'u_owner', sid: 'sid_owner_second', role: 'owner', exp: Math.floor(Date.now() / 1000) + 3600 },
    JWT_SECRET
  );

  // Inject rotation of Session A right AFTER authMiddleware verifies sid_owner and BEFORE /logout DELETE runs
  let rotatedDuringLogout = false;
  const raceDb: D1Database = {
    prepare(sql: string) {
      const inner = db.prepare(sql) as any;
      const w: any = {
        bind(...a: unknown[]) { inner.bind(...a); return w; },
        first: () => inner.first(),
        all: () => inner.all(),
        raw: () => inner.raw(),
        async run() {
          if (sql.includes('DELETE FROM wb_sessions WHERE id = ?1') && !rotatedDuringLogout) {
            rotatedDuringLogout = true;
            const rotRes = await authApp.fetch(
              new Request('https://api.example.org/refresh-token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ refreshToken: 'rt_initial_owner' }),
              }),
              env
            );
            assert.equal(rotRes.status, 200);
          }
          return inner.run();
        },
      };
      return w;
    },
    batch: (s: any[]) => db.batch(s),
    exec: (s: string) => db.exec(s),
  } as unknown as D1Database;

  const logoutRes = await authApp.fetch(
    new Request('https://api.example.org/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    { ...env, DB: raceDb }
  );
  // Must return honest 409 (never fake 200 success) when exact session was concurrently rotated
  assert.equal(logoutRes.status, 409);
  const logoutJson: any = await logoutRes.json();
  assert.equal(logoutJson.success, false);
  assert.equal(logoutJson.revoked, false);
  assert.equal(logoutJson.error_code, 'SESSION_ALREADY_ROTATED_OR_REVOKED');

  // Unrelated Session B for the same user MUST remain completely intact and valid
  const meSessionB = await authApp.fetch(
    new Request('https://api.example.org/me', { headers: { Authorization: `Bearer ${ownerJwtB}` } }),
    env
  );
  assert.equal(meSessionB.status, 200);

  // Explicit logout of Session B revokes ONLY Session B (200 revoked:true)
  const logoutB = await authApp.fetch(
    new Request('https://api.example.org/logout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwtB}` },
    }),
    env
  );
  assert.equal(logoutB.status, 200);
  assert.equal(((await logoutB.json()) as any).revoked, true);
  // Session A's rotated row still exists (logout B never deleted other sessions)
  const remainingRows: any = raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_sessions WHERE user_id = 'u_owner'`).get();
  assert.equal(Number(remainingRows.cnt), 1);
});

test('WP-LC-02 Stage 1 (LC-R3-01 & LC-AUD-01..10): fail-closed observed_core errors, cross-type approve block, Core recovery exit, quiesce effectiveEpoch, receipt resource/migration/key/perm/menu sync & /v1/executor ES256 auth', async () => {
  const { db, raw, env, ownerJwt, publisherKp, adapterKp, signDesc } = await setupFixture();
  const nowSec = Math.floor(Date.now() / 1000);

  // 1. LC-R3-01: D1 query failure & corrupt JSON in wb_settings MUST fail closed (never fall back to env aligned)
  const failingDb = {
    prepare() {
      return {
        bind() {
          return {
            async first() {
              throw new Error('D1_SQLITE_BUSY');
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  const dbErrState = await getObservedCoreState(failingDb, env);
  assert.equal(dbErrState.versionState, 'db_error');
  assert.equal(dbErrState.errorCode, 'OBSERVED_CORE_DB_READ_FAILED');
  const dbErrMeta = await publicApp.fetch(new Request('https://api.example.org/instance-metadata'), { ...env, DB: failingDb });
  assert.equal(dbErrMeta.status, 503);
  assert.equal(((await dbErrMeta.json()) as any).error_code, 'OBSERVED_CORE_DB_READ_FAILED');

  // Absent DB binding on /instance-metadata MUST fail closed 503 (no inline aligned fallback)
  const noDbMeta = await publicApp.fetch(new Request('https://api.example.org/instance-metadata'), { ...env, DB: undefined as any });
  assert.equal(noDbMeta.status, 503);
  assert.equal(((await noDbMeta.json()) as any).error_code, 'INSTANCE_METADATA_DB_UNAVAILABLE');

  // Corrupt JSON in wb_settings['instance.runtime.observed_core'] MUST fail closed corrupt_state (even with valid env)
  raw.prepare(`INSERT OR REPLACE INTO wb_settings (key, value, group_name) VALUES ('instance.runtime.observed_core', '{corrupt', 'system')`).run();
  const corruptState = await getObservedCoreState(db, env);
  assert.equal(corruptState.versionState, 'corrupt_state');
  const corruptMeta = await publicApp.fetch(new Request('https://api.example.org/instance-metadata'), env);
  assert.equal(corruptMeta.status, 503);
  assert.equal(((await corruptMeta.json()) as any).error_code, 'OBSERVED_CORE_STATE_CORRUPT');
  // Clean up corrupt row for remaining assertions
  raw.prepare(`DELETE FROM wb_settings WHERE key = 'instance.runtime.observed_core'`).run();

  // SemVer union range with malformed trailing branch MUST fail closed
  assert.equal(satisfiesSemVerRange('2.1.0', '^2.0.0 || not-a-semver'), false);

  // 2. LC-AUD-01: Cross-type approval MUST be rejected 403 at RBAC & CAS boundary
  const coreDesc = await signDesc({
    artifactType: 'core',
    slug: 'webbios-core',
    version: '2.1.0-rc.2',
    bundleSha256: DIGEST_CORE_V2,
    apiDigest: DIGEST_API_V2,
    dashboardDigest: DIGEST_DASH_V2,
  });
  const corePlanRes = await updatesApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedDescriptorJwt: coreDesc }),
    }),
    env
  );
  assert.equal(corePlanRes.status, 201);
  const corePlan: any = await corePlanRes.json();

  // Attempting to approve a core_update plan via /v1/admin/apps/plans/:opId/approve -> 403 CROSS_OPERATION_TYPE_FORBIDDEN
  const crossApproveCoreViaApps = await appsApp.fetch(
    new Request(`https://api.example.org/plans/${corePlan.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: corePlan.data.planHash }),
    }),
    env
  );
  assert.equal(crossApproveCoreViaApps.status, 403);
  assert.equal(((await crossApproveCoreViaApps.json()) as any).error_code, 'CROSS_OPERATION_TYPE_FORBIDDEN');

  // 3. LC-AUD-02: Core recovery_required -> safe verified reconcile restores aligned state without fabricating arbitrary digests
  const approveCoreOk = await updatesApp.fetch(
    new Request(`https://api.example.org/plans/${corePlan.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: corePlan.data.planHash }),
    }),
    env
  );
  assert.equal(approveCoreOk.status, 200);

  // Dedicated /v1/executor/* with rotatable ES256 assertion + pull queue + heartbeat
  const execKp = { ...(await generateEs256KeyPair()), kid: 'exec-auth-k1' };
  const execEnv: Env = {
    ...env,
    EXECUTOR_AUTH_JWKS_JSON: JSON.stringify({ keys: [{ ...execKp.publicJwk, kid: execKp.kid }] }),
  };
  const signExecAssertion = async (method: string, pathname: string) =>
    signEs256CompactJwt(
      { alg: 'ES256', typ: EXECUTOR_ASSERTION_TYP, kid: execKp.kid },
      {
        iss: EXECUTOR_ISSUER,
        aud: INSTANCE_ID,
        sub: 'native-executor-01',
        jti: `ea_${crypto.randomUUID().slice(0, 12)}`,
        htm: method,
        htu: pathname,
        iat: nowSec,
        exp: nowSec + 45,
      },
      execKp.privateKey
    );

  // Pull queue lists approved core plan
  const pullPath = '/operations';
  const pullRes = await executorApp.fetch(
    new Request(`https://api.example.org${pullPath}?state=approved`, {
      headers: { 'X-WebbiOS-Executor-Assertion': await signExecAssertion('GET', pullPath) },
    }),
    execEnv
  );
  assert.equal(pullRes.status, 200);
  const pullJson: any = await pullRes.json();
  assert.equal(pullJson.data.length, 1);
  assert.equal(pullJson.data[0].opId, corePlan.data.opId);

  // Claim via /v1/executor/operations/:opId/claim using ES256 assertion + heartbeat
  const claimPath = `/operations/${corePlan.data.opId}/claim`;
  const claimRes = await executorApp.fetch(
    new Request(`https://api.example.org${claimPath}`, {
      method: 'POST',
      headers: {
        'X-WebbiOS-Executor-Assertion': await signExecAssertion('POST', claimPath),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expectedPlanHash: corePlan.data.planHash, claimId: 'cl_core_rec_1', claimNonce: 'cn_core_1' }),
    }),
    execEnv
  );
  assert.equal(claimRes.status, 200);
  const claimJson: any = await claimRes.json();
  assert.equal(claimJson.authMode, 'es256_assertion');
  assert.ok(claimJson.leaseExpiresAt);

  const hbPath = `/operations/${corePlan.data.opId}/heartbeat`;
  const hbRes = await executorApp.fetch(
    new Request(`https://api.example.org${hbPath}`, {
      method: 'POST',
      headers: {
        'X-WebbiOS-Executor-Assertion': await signExecAssertion('POST', hbPath),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ claimId: 'cl_core_rec_1', planHash: corePlan.data.planHash }),
    }),
    execEnv
  );
  assert.equal(hbRes.status, 200);

  // Expire lease before fencing stuck core update (Section 5.5)
  {
    const jRow: any = raw.prepare(`SELECT steps_json FROM wb_operation_journal WHERE op_id = ?`).get(corePlan.data.opId);
    const envJson = JSON.parse(jRow.steps_json);
    envJson.claim.leaseExpiresAt = new Date(Date.now() - 60_000).toISOString();
    raw.prepare(`UPDATE wb_operation_journal SET steps_json = ? WHERE op_id = ?`).run(JSON.stringify(envJson), corePlan.data.opId);
  }

  // Fence stuck core update -> intermediate_mismatch -> blocks app plans (LC-AUD-07)
  const fenceCore = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${corePlan.data.opId}/fence-recovery`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        expectedPlanHash: corePlan.data.planHash,
        expectedClaimId: 'cl_core_rec_1',
        resolutionNote: 'Core workflow crashed mid-rollout; fencing before recovery.',
        confirmPhysicalAmbiguity: true,
      }),
    }),
    execEnv
  );
  assert.equal(fenceCore.status, 200);

  // Seed server-verified stopped observation (Section 5.6) before legacy reconcile checks
  {
    const jRow: any = raw.prepare(`SELECT plan_hash, steps_json FROM wb_operation_journal WHERE op_id = ?`).get(corePlan.data.opId);
    const envJson = JSON.parse(jRow.steps_json);
    envJson.serverObservation = {
      checkedAt: new Date(Date.now() + 1000).toISOString(),
      planHash: jRow.plan_hash,
      claimId: envJson.claim?.claimId ?? null,
      execution: 'stopped',
      executionSource: 'executor_api',
      executionStatus: 'errored',
    };
    raw.prepare(`UPDATE wb_operation_journal SET steps_json = ? WHERE op_id = ?`).run(JSON.stringify(envJson), corePlan.data.opId);
  }

  // Reconcile with fabricated/unmatched restoreObservedCore -> 409 CORE_RESTORE_IDENTITY_UNVERIFIED
  const fakeRestore = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${corePlan.data.opId}/reconcile`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resolutionNote: 'Attempting invalid arbitrary Core restore.',
        confirmExternalExecutorStopped: true,
        stoppedExecutorEvidence: { observedStatus: 'errored', claimId: 'cl_core_rec_1', verifiedAt: new Date(Date.now() + 5000).toISOString() },
        restoreObservedCore: {
          coreReleaseVersion: '9.9.9',
          apiVersion: '9.9.9',
          apiReleaseDigest: 'f'.repeat(64),
          dashboardVersion: '9.9.9',
          dashboardReleaseDigest: 'e'.repeat(64),
          overlayConfigVersion: 99,
          overlayDigest: 'd'.repeat(64),
          verifiedAt: new Date(Date.now() + 5000).toISOString(),
        },
      }),
    }),
    execEnv
  );
  assert.equal(fakeRestore.status, 409);
  assert.equal(((await fakeRestore.json()) as any).error_code, 'CORE_RESTORE_IDENTITY_UNVERIFIED');

  // Reconcile with verified baseline matching pre-plan Core state -> 200 & restores /instance-metadata to aligned!
  const validRestore = await updatesApp.fetch(
    new Request(`https://api.example.org/operations/${corePlan.data.opId}/reconcile`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resolutionNote: 'Verified Core Worker & Pages remain cleanly on 2.1.0-rc.1 baseline.',
        confirmExternalExecutorStopped: true,
        stoppedExecutorEvidence: { observedStatus: 'errored', claimId: 'cl_core_rec_1', verifiedAt: new Date(Date.now() + 5000).toISOString() },
        restoreObservedCore: {
          coreReleaseVersion: env.CORE_RELEASE_VERSION!,
          apiVersion: env.CORE_API_VERSION!,
          apiReleaseDigest: env.CORE_API_RELEASE_DIGEST!,
          dashboardVersion: env.CORE_DASHBOARD_VERSION!,
          dashboardReleaseDigest: env.CORE_DASHBOARD_RELEASE_DIGEST!,
          overlayConfigVersion: Number(env.CORE_OVERLAY_CONFIG_VERSION),
          overlayDigest: env.CORE_OVERLAY_DIGEST!,
          verifiedAt: new Date(Date.now() + 5000).toISOString(),
        },
      }),
    }),
    execEnv
  );
  assert.equal(validRestore.status, 200);
  const metaRestored = await publicApp.fetch(new Request('https://api.example.org/instance-metadata'), execEnv);
  assert.equal(metaRestored.status, 200);

  // 4. LC-AUD-03 + LC-AUD-04 + LC-AUD-05: Mandatory targetOriginHost/zoneSuffix, signed provisionedResources/migrations/clientKey/perms/menus, and quiesceOnDeploy effectiveInstallationEpoch!
  const crmManV1Obj = makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.0.0' });
  crmManV1Obj.menus = [{ id: 'crm-home', labelKey: 'CRM', route: '/apps/crm', icon: 'users', permissionSlug: 'crm.items.read' } as any];
  const crmManV1 = JSON.stringify(crmManV1Obj, null, 2);
  const crmManV1Sha = await sha256Hex(crmManV1);
  const crmMigSha = '7'.repeat(64);
  const crmDescV1 = await signReleaseDescriptor(
    {
      schemaVersion: '1.0.0',
      releaseId: 'rel_crm_100',
      artifactType: 'app',
      slug: 'crm',
      version: '1.0.0',
      bundleSha256: DIGEST_CRM_V1,
      migrationsDigests: [{ id: '0001_init', sha256: crmMigSha }],
      assetIntegrityManifest: { 'dist/index.js': DIGEST_CRM_V1, [APP_MANIFEST_ASSET_KEY]: crmManV1Sha },
      issuedAt: nowSec,
      publisher: 'first-party',
    },
    publisherKp.kid,
    publisherKp.privateKey
  );

  // Omitting targetOriginHost rejected 400 (LC-AUD-05)
  const missingHostPlan = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ operationType: 'install', signedDescriptorJwt: crmDescV1, manifest: crmManV1 }),
    }),
    execEnv
  );
  assert.equal(missingHostPlan.status, 400);
  assert.equal(((await missingHostPlan.json()) as any).error_code, 'TARGET_ORIGIN_HOST_REQUIRED');

  // Valid install plan (NO pre-provisioned resourceRefs supplied by human!)
  const pCrm1: any = await (
    await appsApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationType: 'install', signedDescriptorJwt: crmDescV1, manifest: crmManV1, targetOriginHost: 'crm.example.org' }),
      }),
      execEnv
    )
  ).json();
  // Cross-type approval of app plan via /updates/plans/:opId/approve -> 403
  const crossApproveAppViaUpdates = await updatesApp.fetch(
    new Request(`https://api.example.org/plans/${pCrm1.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: pCrm1.data.planHash }),
    }),
    execEnv
  );
  assert.equal(crossApproveAppViaUpdates.status, 403);

  await appsApp.fetch(
    new Request(`https://api.example.org/plans/${pCrm1.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: pCrm1.data.planHash }),
    }),
    execEnv
  );
  const c1Res: any = await (
    await executorApp.fetch(
      new Request(`https://api.example.org/operations/${pCrm1.data.opId}/claim`, {
        method: 'POST',
        headers: { 'X-WebbiOS-Executor-Assertion': await signExecAssertion('POST', `/operations/${pCrm1.data.opId}/claim`), 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedPlanHash: pCrm1.data.planHash, claimId: 'cl_crm_1', claimNonce: 'cn_crm_1' }),
      }),
      execEnv
    )
  ).json();
  assert.equal(c1Res.effectiveInstallationEpoch, 1);

  const crmClientKp = { ...(await generateEs256KeyPair()), kid: 'crm-client-k1' };
  const ap1Jwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'ap_crm_100',
      slug: 'crm',
      instanceId: INSTANCE_ID,
      originHost: 'crm.example.org',
      workerScriptId: 'wb-dev-crm',
      releaseDigest: DIGEST_CRM_V1,
      installationEpoch: c1Res.effectiveInstallationEpoch,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'u_owner',
      approvedAt: nowSec,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const r1Jwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: pCrm1.data.opId,
      planHash: pCrm1.data.planHash,
      claimId: 'cl_crm_1',
      receiptNonce: 'rc_crm_100',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date(nowSec * 1000).toISOString(),
      deploymentId: 'dep_crm_100',
      observedAppVersion: '1.0.0',
      observedAppDigest: DIGEST_CRM_V1,
      signedAdapterPlanJwt: ap1Jwt,
      provisionedResources: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-crm-real-uuid' }],
      appliedMigrations: [{ id: '0001_init', sha256: crmMigSha }],
      appClientPublicKey: { kid: crmClientKp.kid, publicJwk: crmClientKp.publicJwk },
      iat: nowSec,
      exp: nowSec + 600,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const rc1Res = await executorApp.fetch(
    new Request(`https://api.example.org/operations/${pCrm1.data.opId}/receipt`, {
      method: 'POST',
      headers: { 'X-WebbiOS-Executor-Assertion': await signExecAssertion('POST', `/operations/${pCrm1.data.opId}/receipt`), 'Content-Type': 'application/json' },
      body: JSON.stringify({ receiptJwt: r1Jwt }),
    }),
    execEnv
  );
  assert.equal(rc1Res.status, 200);
  assert.equal(((await rc1Res.json()) as any).finalState, 'succeeded');

  // Verify atomic persistence of resource, migration journal, client key, permissions & menus!
  assert.equal((raw.prepare(`SELECT physical_ref FROM wb_local_resources WHERE slug='crm' AND logical_name='primary_db'`).get() as any)?.physical_ref, 'd1-crm-real-uuid');
  assert.equal((raw.prepare(`SELECT sha256 FROM wb_migration_journal WHERE owner_slug='crm' AND migration_id='0001_init'`).get() as any)?.sha256, crmMigSha);
  assert.equal((raw.prepare(`SELECT state FROM wb_app_client_keys WHERE slug='crm' AND kid=?`).get(crmClientKp.kid) as any)?.state, 'active');
  assert.equal((raw.prepare(`SELECT slug FROM wb_permissions WHERE slug='crm.items.read'`).get() as any)?.slug, 'crm.items.read');
  assert.equal((raw.prepare(`SELECT app_slug, is_visible FROM wb_menus WHERE id='crm:crm-home'`).get() as any)?.is_visible, 1);

  // LC-AUD-03: Update with quiesceOnDeploy: true -> claim returns effectiveInstallationEpoch = 2 -> receipt activates cleanly!
  const crmManV2 = JSON.stringify(makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.1.0' }), null, 2);
  const crmDescV2 = await signDesc({ artifactType: 'app', slug: 'crm', version: '1.1.0', bundleSha256: DIGEST_CRM_V11, manifestSource: crmManV2 });
  const pCrm2: any = await (
    await appsApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationType: 'update', signedDescriptorJwt: crmDescV2, manifest: crmManV2, targetOriginHost: 'crm.example.org', quiesceOnDeploy: true }),
      }),
      execEnv
    )
  ).json();
  await appsApp.fetch(
    new Request(`https://api.example.org/plans/${pCrm2.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: pCrm2.data.planHash }),
    }),
    execEnv
  );
  const c2Res: any = await (
    await executorApp.fetch(
      new Request(`https://api.example.org/operations/${pCrm2.data.opId}/claim`, {
        method: 'POST',
        headers: { 'X-WebbiOS-Executor-Assertion': await signExecAssertion('POST', `/operations/${pCrm2.data.opId}/claim`), 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedPlanHash: pCrm2.data.planHash, claimId: 'cl_crm_2', claimNonce: 'cn_crm_2' }),
      }),
      execEnv
    )
  ).json();
  assert.equal(c2Res.effectiveInstallationEpoch, 2, 'quiesceOnDeploy must return post-quiesce epoch = 2');

  const ap2Jwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'ap_crm_110',
      slug: 'crm',
      instanceId: INSTANCE_ID,
      originHost: 'crm.example.org',
      workerScriptId: 'wb-dev-crm',
      releaseDigest: DIGEST_CRM_V11,
      installationEpoch: c2Res.effectiveInstallationEpoch,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'u_owner',
      approvedAt: nowSec + 1,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const r2Jwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: pCrm2.data.opId,
      planHash: pCrm2.data.planHash,
      claimId: 'cl_crm_2',
      receiptNonce: 'rc_crm_110',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date((nowSec + 1) * 1000).toISOString(),
      deploymentId: 'dep_crm_110',
      observedAppVersion: '1.1.0',
      observedAppDigest: DIGEST_CRM_V11,
      signedAdapterPlanJwt: ap2Jwt,
      iat: nowSec + 1,
      exp: nowSec + 601,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const rc2Res = await executorApp.fetch(
    new Request(`https://api.example.org/operations/${pCrm2.data.opId}/receipt`, {
      method: 'POST',
      headers: { 'X-WebbiOS-Executor-Assertion': await signExecAssertion('POST', `/operations/${pCrm2.data.opId}/receipt`), 'Content-Type': 'application/json' },
      body: JSON.stringify({ receiptJwt: r2Jwt }),
    }),
    execEnv
  );
  assert.equal(rc2Res.status, 200);
  assert.equal(((await rc2Res.json()) as any).finalState, 'succeeded');
  const crmFinalRow: any = raw.prepare(`SELECT status, observed_version, revocation_epoch FROM wb_local_installations WHERE slug='crm'`).get();
  assert.equal(crmFinalRow.status, 'active');
  assert.equal(crmFinalRow.observed_version, '1.1.0');
  assert.equal(crmFinalRow.revocation_epoch, 2);

  // LC-AUD-06: Atomic disable/enable/uninstall syncs wb_menus visibility & cleanup
  const disableCrm = await appsApp.fetch(
    new Request('https://api.example.org/crm/disable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    execEnv
  );
  assert.equal(disableCrm.status, 200);
  assert.equal((raw.prepare(`SELECT is_visible FROM wb_menus WHERE id='crm:crm-home'`).get() as any)?.is_visible, 0);

  const enableCrm = await appsApp.fetch(
    new Request('https://api.example.org/crm/enable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    execEnv
  );
  assert.equal(enableCrm.status, 200);
  assert.equal((raw.prepare(`SELECT is_visible FROM wb_menus WHERE id='crm:crm-home'`).get() as any)?.is_visible, 1);

  // Guarded per-App client key rotation via /v1/executor/apps/:slug/client-keys
  const crmClientKp2 = { ...(await generateEs256KeyPair()), kid: 'crm-client-k2' };
  const keyRegPath = '/apps/crm/client-keys';
  const keyRegRes = await executorApp.fetch(
    new Request(`https://api.example.org${keyRegPath}`, {
      method: 'POST',
      headers: {
        'X-WebbiOS-Executor-Assertion': await signExecAssertion('POST', keyRegPath),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ kid: crmClientKp2.kid, publicJwk: crmClientKp2.publicJwk, activate: true }),
    }),
    execEnv
  );
  assert.equal(keyRegRes.status, 201);
  assert.equal((raw.prepare(`SELECT state FROM wb_app_client_keys WHERE slug='crm' AND kid=?`).get(crmClientKp2.kid) as any)?.state, 'active');

  const uninstallCrm = await appsApp.fetch(
    new Request('https://api.example.org/crm', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    execEnv
  );
  assert.equal(uninstallCrm.status, 200);
  assert.equal(raw.prepare(`SELECT id FROM wb_menus WHERE app_slug='crm'`).get(), undefined);
  // Retained D1 resource survives uninstall
  assert.equal((raw.prepare(`SELECT status FROM wb_local_resources WHERE slug='crm' AND logical_name='primary_db'`).get() as any)?.status, 'retained');

  // LC-AUD-08: wb_user_permissions overrides merged cleanly in /auth/me & /settings
  raw.prepare(`INSERT INTO wb_users (id, email, password_hash, first_name, last_name, role_id, status) VALUES ('u_staff', 'staff@example.org', 'hash', 'Staff', 'User', 'r_staff', 'active')`).run();
  raw.prepare(`INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at) VALUES ('sid_staff', 'u_staff', 'rt_staff', '2099-01-01T00:00:00.000Z')`).run();
  raw.prepare(`INSERT INTO wb_permissions (id, name, slug, group_name, description) VALUES ('p_settings_view', 'View settings', 'settings:view', 'settings', 'View settings')`).run();
  raw.prepare(`INSERT INTO wb_user_permissions (user_id, permission_id) VALUES ('u_staff', 'p_settings_view')`).run();
  const staffJwt = await sign({ sub: 'u_staff', sid: 'sid_staff', role: 'staff', exp: nowSec + 3600 }, JWT_SECRET);
  const meStaffRes = await authApp.fetch(
    new Request('https://api.example.org/me', { headers: { Authorization: `Bearer ${staffJwt}` } }),
    execEnv
  );
  assert.equal(meStaffRes.status, 200);
  assert.equal(meStaffRes.headers.get('cache-control'), 'private, no-store');
  const meStaffJson: any = await meStaffRes.json();
  assert.ok(Array.isArray(meStaffJson.permissions) && meStaffJson.permissions.includes('settings:view'));
  const settingsStaffRes = await settingsApp.fetch(
    new Request('https://api.example.org/domain-status', { headers: { Authorization: `Bearer ${staffJwt}` } }),
    execEnv
  );
  assert.equal(settingsStaffRes.status, 200);
  const settingsStaffJson: any = await settingsStaffRes.json();
  assert.equal(settingsStaffJson.data.canViewDomains, true);
  assert.equal(settingsStaffJson.data.canManageDomains, false);
});

test('LC2-R7-02 (Real Core A->B precommit candidate observation): A persisted -> B live keeps public 503 mismatch -> authorized candidate-observation verifies B -> receipt commits -> public 200 aligned; partial failure stays 503', async () => {
  const { db, raw, env, ownerJwt, adapterKp, signDesc } = await setupFixture();
  const nowSec = Math.floor(Date.now() / 1000);
  const OVERLAY_V1 = '9'.repeat(64);
  const OVERLAY_V2 = '8'.repeat(64);

  // Persist aligned Core A (2.1.0-rc.1) into wb_settings['instance.runtime.observed_core']
  raw
    .prepare(
      `INSERT OR REPLACE INTO wb_settings (key, value, group_name) VALUES ('instance.runtime.observed_core', ?, 'system')`
    )
    .run(
      JSON.stringify({
        coreReleaseVersion: '2.1.0-rc.1',
        apiVersion: '2.1.0-rc.1',
        apiReleaseDigest: DIGEST_API_V1,
        dashboardVersion: '2.1.0-rc.1',
        dashboardReleaseDigest: DIGEST_DASH_V1,
        sdkCompatVersion: '2.0.0-rc.1',
        overlayConfigVersion: 1,
        overlayDigest: OVERLAY_V1,
        versionState: 'aligned',
        lastDeploymentId: 'dep_core_a',
        lastOpId: 'op_init_a',
        observedAt: new Date(nowSec * 1000).toISOString(),
        source: 'receipt_verified',
      })
    );

  const execKp = { ...(await generateEs256KeyPair()), kid: 'exec-ab-k1' };
  const envA: Env = {
    ...env,
    EXECUTOR_AUTH_JWKS_JSON: JSON.stringify({ keys: [{ ...execKp.publicJwk, kid: execKp.kid }] }),
  };
  const envB: Env = {
    ...envA,
    CORE_RELEASE_VERSION: '2.1.0-rc.2',
    CORE_API_VERSION: '2.1.0-rc.2',
    CORE_API_RELEASE_DIGEST: DIGEST_API_V2,
    CORE_DASHBOARD_VERSION: '2.1.0-rc.2',
    CORE_DASHBOARD_RELEASE_DIGEST: DIGEST_DASH_V2,
    CORE_OVERLAY_CONFIG_VERSION: '2',
    CORE_OVERLAY_DIGEST: OVERLAY_V2,
  };

  const signExecAssertion = async (method: string, pathname: string) =>
    signEs256CompactJwt(
      { alg: 'ES256', typ: EXECUTOR_ASSERTION_TYP, kid: execKp.kid },
      {
        iss: EXECUTOR_ISSUER,
        aud: INSTANCE_ID,
        sub: 'native-executor-ab',
        jti: `ea_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
        htm: method,
        htu: pathname,
        iat: nowSec,
        exp: nowSec + 45,
      },
      execKp.privateKey
    );

  // Baseline A: public metadata is 200 aligned
  const metaA = await publicApp.fetch(new Request('https://api.example.org/instance-metadata'), envA);
  assert.equal(metaA.status, 200);
  assert.equal(((await metaA.json()) as any).versionState, 'aligned');

  // Plan -> Approve -> Claim Core B (2.1.0-rc.2)
  const coreDescB = await signDesc({
    artifactType: 'core',
    slug: 'webbios-core',
    version: '2.1.0-rc.2',
    bundleSha256: DIGEST_CORE_V2,
    apiDigest: DIGEST_API_V2,
    dashboardDigest: DIGEST_DASH_V2,
  });
  const planRes = await updatesApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedDescriptorJwt: coreDescB }),
    }),
    envA
  );
  assert.equal(planRes.status, 201);
  const planJson: any = await planRes.json();
  const opId = planJson.data.opId;
  const planHash = planJson.data.planHash;

  const approveRes = await updatesApp.fetch(
    new Request(`https://api.example.org/plans/${opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: planHash }),
    }),
    envA
  );
  assert.equal(approveRes.status, 200);

  const claimPath = `/operations/${opId}/claim`;
  const claimRes = await executorApp.fetch(
    new Request(`https://api.example.org${claimPath}`, {
      method: 'POST',
      headers: { 'X-WebbiOS-Executor-Assertion': await signExecAssertion('POST', claimPath), 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: planHash, claimId: 'cl_core_ab_1', claimNonce: 'cn_core_ab_1' }),
    }),
    envA
  );
  assert.equal(claimRes.status, 200);
  const claimBody: any = await claimRes.json();
  assert.equal(claimBody.plan.targetDigest, DIGEST_CORE_V2);
  assert.equal(claimBody.approval.approvedBySub, 'u_owner');

  // 1. Before Worker B deploys (Worker still running envA), candidate-observation reports candidateReady: false
  const candPath = `/operations/${opId}/candidate-observation`;
  const candStillA = await executorApp.fetch(
    new Request(`https://api.example.org${candPath}?claimId=cl_core_ab_1&planHash=${planHash}`, {
      headers: { 'X-WebbiOS-Executor-Assertion': await signExecAssertion('GET', candPath) },
    }),
    envA
  );
  assert.equal(candStillA.status, 200);
  const candStillAJson: any = await candStillA.json();
  assert.equal(candStillAJson.data.candidateReady, false);
  assert.ok(candStillAJson.data.mismatchReasons.includes('running_core_version_mismatch'));

  // 2. Worker B is now deployed (envB live), persisted D1 is STILL A!
  //    Public /v1/public/instance-metadata MUST remain fail-closed 503 CORE_INTERMEDIATE_MISMATCH!
  const metaMid = await publicApp.fetch(new Request('https://api.example.org/instance-metadata'), envB);
  assert.equal(metaMid.status, 503);
  assert.equal(((await metaMid.json()) as any).error_code, 'CORE_INTERMEDIATE_MISMATCH');

  //    Wrong claimId rejected 409; unauthorized rejected 401
  const candUnauth = await executorApp.fetch(
    new Request(`https://api.example.org${candPath}?claimId=cl_core_ab_1&planHash=${planHash}`),
    envB
  );
  assert.equal(candUnauth.status, 401);
  const candWrongClaim = await executorApp.fetch(
    new Request(`https://api.example.org${candPath}?claimId=cl_wrong&planHash=${planHash}`, {
      headers: { 'X-WebbiOS-Executor-Assertion': await signExecAssertion('GET', candPath) },
    }),
    envB
  );
  assert.equal(candWrongClaim.status, 409);

  //    Authorized candidate-observation on Worker B reports candidateReady: true & publicAlignedBeforeCommit: false!
  const candLiveB = await executorApp.fetch(
    new Request(`https://api.example.org${candPath}?claimId=cl_core_ab_1&planHash=${planHash}`, {
      headers: { 'X-WebbiOS-Executor-Assertion': await signExecAssertion('GET', candPath) },
    }),
    envB
  );
  assert.equal(candLiveB.status, 200);
  const candLiveBJson: any = await candLiveB.json();
  assert.equal(candLiveBJson.data.candidateReady, true);
  assert.equal(candLiveBJson.data.publicAlignedBeforeCommit, false);
  assert.equal(candLiveBJson.data.runningCandidate.coreReleaseVersion, '2.1.0-rc.2');
  assert.equal(candLiveBJson.data.runningCandidate.apiReleaseDigest, DIGEST_API_V2);
  assert.equal(candLiveBJson.data.runningCandidate.dashboardReleaseDigest, DIGEST_DASH_V2);
  assert.equal(candLiveBJson.data.runningCandidate.overlayConfigVersion, 2);
  assert.equal(candLiveBJson.data.runningCandidate.overlayDigest, OVERLAY_V2);

  //    Public /instance-metadata STILL 503 before receipt commit (zero side effects from observation!)
  const metaStillMid = await publicApp.fetch(new Request('https://api.example.org/instance-metadata'), envB);
  assert.equal(metaStillMid.status, 503);

  // 3. Commit signed receipt B with complete Core fields -> atomic flip to aligned B!
  const verifyPath = `/operations/${opId}/verifying`;
  assert.equal(
    (
      await executorApp.fetch(
        new Request(`https://api.example.org${verifyPath}`, {
          method: 'POST',
          headers: { 'X-WebbiOS-Executor-Assertion': await signExecAssertion('POST', verifyPath), 'Content-Type': 'application/json' },
          body: JSON.stringify({ claimId: 'cl_core_ab_1', planHash }),
        }),
        envB
      )
    ).status,
    200
  );

  const receiptB = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId,
      planHash,
      claimId: 'cl_core_ab_1',
      receiptNonce: 'rc_core_ab_2',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date(nowSec * 1000).toISOString(),
      deploymentId: 'dep_core_b',
      observedCoreReleaseVersion: '2.1.0-rc.2',
      observedApiVersion: '2.1.0-rc.2',
      observedApiDigest: DIGEST_API_V2,
      observedDashboardVersion: '2.1.0-rc.2',
      observedDashboardDigest: DIGEST_DASH_V2,
      overlayConfigVersion: 2,
      overlayDigest: OVERLAY_V2,
      observedInstanceId: INSTANCE_ID,
      observedDomainMode: 'custom_domain',
      observedAdminOrigin: 'https://admin.example.org',
      observedApiOrigin: 'https://api.example.org',
      observedApiBaseUrl: 'https://api.example.org/v1/admin',
      iat: nowSec,
      exp: nowSec + 600,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const rcPath = `/operations/${opId}/receipt`;
  const rcRes = await executorApp.fetch(
    new Request(`https://api.example.org${rcPath}`, {
      method: 'POST',
      headers: { 'X-WebbiOS-Executor-Assertion': await signExecAssertion('POST', rcPath), 'Content-Type': 'application/json' },
      body: JSON.stringify({ receiptJwt: receiptB }),
    }),
    envB
  );
  assert.equal(rcRes.status, 200);
  const rcJson: any = await rcRes.json();
  assert.equal(rcJson.finalState, 'succeeded');

  // 4. Post-commit: public /v1/public/instance-metadata NOW returns 200 aligned with exact B identities!
  const metaB = await publicApp.fetch(new Request('https://api.example.org/instance-metadata'), envB);
  assert.equal(metaB.status, 200);
  const metaBJson: any = await metaB.json();
  assert.equal(metaBJson.versionState, 'aligned');
  assert.equal(metaBJson.coreReleaseVersion, '2.1.0-rc.2');
  assert.equal(metaBJson.apiReleaseDigest, DIGEST_API_V2);
  assert.equal(metaBJson.dashboardReleaseDigest, DIGEST_DASH_V2);
  assert.equal(metaBJson.overlayConfigVersion, 2);
  assert.equal(metaBJson.overlayDigest, OVERLAY_V2);

  // 5. Partial failure case (B -> C fails before commit): stays 503 intermediate_mismatch!
  const envC: Env = { ...envB, CORE_RELEASE_VERSION: '2.1.0-rc.3', CORE_API_VERSION: '2.1.0-rc.3', CORE_API_RELEASE_DIGEST: '6'.repeat(64) };
  const metaPartialC = await publicApp.fetch(new Request('https://api.example.org/instance-metadata'), envC);
  assert.equal(metaPartialC.status, 503);
  assert.equal(((await metaPartialC.json()) as any).error_code, 'CORE_INTERMEDIATE_MISMATCH');
  void db;
});

test('LC2-R9-02 (Read-only GET /v1/executor/operations/:opId): strict ES256+htm+htu auth (no bearer fallback), zero D1 mutations, observes active/expired/reserved/fenced/terminal Core & App states', async () => {
  const { raw, executedSql, env, ownerJwt, adapterKp, signDesc } = await setupFixture();
  const nowSec = Math.floor(Date.now() / 1000);
  const execKp = { ...(await generateEs256KeyPair()), kid: 'exec-obs-k1' };
  const evilKp = { ...(await generateEs256KeyPair()), kid: 'exec-obs-k1' };
  const OVERLAY_V1 = '9'.repeat(64);
  const OVERLAY_V2 = '8'.repeat(64);

  raw
    .prepare(
      `INSERT OR REPLACE INTO wb_settings (key, value, group_name) VALUES ('instance.runtime.observed_core', ?, 'system')`
    )
    .run(
      JSON.stringify({
        coreReleaseVersion: '2.1.0-rc.1',
        apiVersion: '2.1.0-rc.1',
        apiReleaseDigest: DIGEST_API_V1,
        dashboardVersion: '2.1.0-rc.1',
        dashboardReleaseDigest: DIGEST_DASH_V1,
        sdkCompatVersion: '2.0.0-rc.1',
        overlayConfigVersion: 1,
        overlayDigest: OVERLAY_V1,
        versionState: 'aligned',
        lastDeploymentId: 'dep_core_a',
        lastOpId: 'op_init_a',
        observedAt: new Date(nowSec * 1000).toISOString(),
        source: 'receipt_verified',
      })
    );

  // Env explicitly configures BOTH ES256 JWKS AND legacy bearer hash to prove bearer fallback is STRICTLY DENIED on GET /operations/:opId
  const execEnv: Env = {
    ...env,
    EXECUTOR_AUTH_JWKS_JSON: JSON.stringify({ keys: [{ ...execKp.publicJwk, kid: execKp.kid }] }),
    EXECUTOR_CLAIM_TOKEN_HASH: await sha256Hex(EXECUTOR_TOKEN),
  };

  const signCustomAssertion = async (
    claims: Record<string, unknown>,
    keyPair: { kid: string; privateKey: CryptoKey } = execKp
  ) =>
    signEs256CompactJwt(
      { alg: 'ES256', typ: EXECUTOR_ASSERTION_TYP, kid: keyPair.kid },
      claims,
      keyPair.privateKey
    );

  const signValidAssertion = (method: string, pathname: string) =>
    signCustomAssertion({
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      sub: 'native-executor-obs',
      jti: `ea_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
      htm: method,
      htu: pathname,
      iat: nowSec,
      exp: nowSec + 45,
    });

  const assertZeroMutations = async <T>(fn: () => Promise<T>): Promise<T> => {
    const before = executedSql.length;
    const out = await fn();
    const ran = executedSql.slice(before);
    const mutations = ran.filter((sql) => /^\s*(INSERT|UPDATE|DELETE|REPLACE|ALTER|DROP|CREATE)\b/i.test(sql));
    assert.equal(mutations.length, 0, `Expected 0 D1 mutations during read-only observation, saw: ${mutations.join(' | ')}`);
    return out;
  };

  // --- A. App install lifecycle observation (crm) ---
  const crmManV1 = JSON.stringify(makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '3.0.0-rc.1' }), null, 2);
  const crmDesc = await signDesc({
    artifactType: 'app',
    slug: 'crm',
    version: '3.0.0-rc.1',
    bundleSha256: DIGEST_CRM_V1,
    manifestSource: crmManV1,
  });
  const appPlanRes = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'install',
        signedDescriptorJwt: crmDesc,
        manifest: crmManV1,
        targetOriginHost: 'crm.example.org',
      }),
    }),
    execEnv
  );
  assert.equal(appPlanRes.status, 201);
  const appPlan = ((await appPlanRes.json()) as any).data;
  const appOpId = appPlan.opId as string;
  const appPlanHash = appPlan.planHash as string;

  assert.equal(
    (
      await appsApp.fetch(
        new Request(`https://api.example.org/plans/${appOpId}/approve`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedPlanHash: appPlanHash }),
        }),
        execEnv
      )
    ).status,
    200
  );

  const appClaimPath = `/operations/${appOpId}/claim`;
  const appClaimRes = await executorApp.fetch(
    new Request(`https://api.example.org${appClaimPath}`, {
      method: 'POST',
      headers: {
        'X-WebbiOS-Executor-Assertion': await signValidAssertion('POST', appClaimPath),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expectedPlanHash: appPlanHash, claimId: 'cl_app_obs_1', claimNonce: 'cn_app_obs_1' }),
    }),
    execEnv
  );
  assert.equal(appClaimRes.status, 200);
  const appClaimBody: any = await appClaimRes.json();
  const appObsPath = `/operations/${appOpId}`;
  const appObsUrl = `https://api.example.org${appObsPath}?claimId=cl_app_obs_1&planHash=${appPlanHash}`;

  // 1. Strict ES256+htm+htu negative auth matrix (0 bearer fallback, 0 admin fallback, 0 D1 writes)
  await assertZeroMutations(async () => {
    // Missing auth
    const rMissing = await executorApp.fetch(new Request(appObsUrl), execEnv);
    assert.equal(rMissing.status, 401);
    assert.equal(((await rMissing.json()) as any).error_code, 'EXECUTOR_ASSERTION_REQUIRED');
    assert.equal(rMissing.headers.get('cache-control'), 'private, no-store');

    // Valid legacy bearer token MUST BE DENIED on GET /operations/:opId!
    const rBearer = await executorApp.fetch(
      new Request(appObsUrl, { headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}` } }),
      execEnv
    );
    assert.equal(rBearer.status, 401);
    assert.equal(((await rBearer.json()) as any).error_code, 'EXECUTOR_ASSERTION_REQUIRED');

    // Admin JWT & wb_sk_* MUST BE DENIED!
    const rAdmin = await executorApp.fetch(
      new Request(appObsUrl, { headers: { Authorization: `Bearer ${ownerJwt}` } }),
      execEnv
    );
    assert.equal(rAdmin.status, 401);
    const rApiKey = await executorApp.fetch(
      new Request(appObsUrl, { headers: { Authorization: `Bearer ${API_KEY_RAW}` } }),
      execEnv
    );
    assert.equal(rApiKey.status, 401);

    // Forged signature
    const rForged = await executorApp.fetch(
      new Request(appObsUrl, {
        headers: {
          'X-WebbiOS-Executor-Assertion': await signCustomAssertion(
            {
              iss: EXECUTOR_ISSUER,
              aud: INSTANCE_ID,
              sub: 'native-executor-obs',
              jti: 'ea_forged_1',
              htm: 'GET',
              htu: appObsPath,
              iat: nowSec,
              exp: nowSec + 45,
            },
            evilKp
          ),
        },
      }),
      execEnv
    );
    assert.equal(rForged.status, 401);

    // Expired assertion
    const rExpired = await executorApp.fetch(
      new Request(appObsUrl, {
        headers: {
          'X-WebbiOS-Executor-Assertion': await signCustomAssertion({
            iss: EXECUTOR_ISSUER,
            aud: INSTANCE_ID,
            sub: 'native-executor-obs',
            jti: 'ea_exp_1',
            htm: 'GET',
            htu: appObsPath,
            iat: nowSec - 120,
            exp: nowSec - 80,
          }),
        },
      }),
      execEnv
    );
    assert.equal(rExpired.status, 401);

    // Wrong audience (wrong instance)
    const rWrongAud = await executorApp.fetch(
      new Request(appObsUrl, {
        headers: {
          'X-WebbiOS-Executor-Assertion': await signCustomAssertion({
            iss: EXECUTOR_ISSUER,
            aud: 'other-instance-id',
            sub: 'native-executor-obs',
            jti: 'ea_aud_1',
            htm: 'GET',
            htu: appObsPath,
            iat: nowSec,
            exp: nowSec + 45,
          }),
        },
      }),
      execEnv
    );
    assert.equal(rWrongAud.status, 401);

    // Missing htm claim MUST BE DENIED (mandatory exact method!)
    const rNoHtm = await executorApp.fetch(
      new Request(appObsUrl, {
        headers: {
          'X-WebbiOS-Executor-Assertion': await signCustomAssertion({
            iss: EXECUTOR_ISSUER,
            aud: INSTANCE_ID,
            sub: 'native-executor-obs',
            jti: 'ea_nohtm_1',
            htu: appObsPath,
            iat: nowSec,
            exp: nowSec + 45,
          }),
        },
      }),
      execEnv
    );
    assert.equal(rNoHtm.status, 401);
    assert.equal(((await rNoHtm.json()) as any).error_code, 'EXECUTOR_METHOD_MISMATCH');

    // Wrong htm claim (POST instead of GET)
    const rWrongHtm = await executorApp.fetch(
      new Request(appObsUrl, {
        headers: { 'X-WebbiOS-Executor-Assertion': await signValidAssertion('POST', appObsPath) },
      }),
      execEnv
    );
    assert.equal(rWrongHtm.status, 401);
    assert.equal(((await rWrongHtm.json()) as any).error_code, 'EXECUTOR_METHOD_MISMATCH');

    // Missing htu claim MUST BE DENIED (mandatory exact path!)
    const rNoHtu = await executorApp.fetch(
      new Request(appObsUrl, {
        headers: {
          'X-WebbiOS-Executor-Assertion': await signCustomAssertion({
            iss: EXECUTOR_ISSUER,
            aud: INSTANCE_ID,
            sub: 'native-executor-obs',
            jti: 'ea_nohtu_1',
            htm: 'GET',
            iat: nowSec,
            exp: nowSec + 45,
          }),
        },
      }),
      execEnv
    );
    assert.equal(rNoHtu.status, 401);
    assert.equal(((await rNoHtu.json()) as any).error_code, 'EXECUTOR_PATH_MISMATCH');

    // Wrong htu claim
    const rWrongHtu = await executorApp.fetch(
      new Request(appObsUrl, {
        headers: { 'X-WebbiOS-Executor-Assertion': await signValidAssertion('GET', '/operations/op_other') },
      }),
      execEnv
    );
    assert.equal(rWrongHtu.status, 401);
    assert.equal(((await rWrongHtu.json()) as any).error_code, 'EXECUTOR_PATH_MISMATCH');

    // Unexpected query param (no secret in URL!)
    const rExtraParam = await executorApp.fetch(
      new Request(`${appObsUrl}&token=leak`, {
        headers: { 'X-WebbiOS-Executor-Assertion': await signValidAssertion('GET', appObsPath) },
      }),
      execEnv
    );
    assert.equal(rExtraParam.status, 400);
    assert.equal(((await rExtraParam.json()) as any).error_code, 'UNSUPPORTED_QUERY_PARAMETER');

    // Wrong claimId / wrong planHash / absent opId
    const rWrongClaim = await executorApp.fetch(
      new Request(`https://api.example.org${appObsPath}?claimId=cl_wrong&planHash=${appPlanHash}`, {
        headers: { 'X-WebbiOS-Executor-Assertion': await signValidAssertion('GET', appObsPath) },
      }),
      execEnv
    );
    assert.equal(rWrongClaim.status, 409);
    assert.equal(((await rWrongClaim.json()) as any).error_code, 'OPERATION_CLAIM_MISMATCH');

    const rWrongPlan = await executorApp.fetch(
      new Request(`https://api.example.org${appObsPath}?claimId=cl_app_obs_1&planHash=${'0'.repeat(64)}`, {
        headers: { 'X-WebbiOS-Executor-Assertion': await signValidAssertion('GET', appObsPath) },
      }),
      execEnv
    );
    assert.equal(rWrongPlan.status, 409);
    assert.equal(((await rWrongPlan.json()) as any).error_code, 'OPERATION_PLAN_MISMATCH');

    const rAbsent = await executorApp.fetch(
      new Request(`https://api.example.org/operations/op_nonexistent_1?claimId=cl_app_obs_1&planHash=${appPlanHash}`, {
        headers: { 'X-WebbiOS-Executor-Assertion': await signValidAssertion('GET', '/operations/op_nonexistent_1') },
      }),
      execEnv
    );
    assert.equal(rAbsent.status, 404);
    assert.equal(((await rAbsent.json()) as any).error_code, 'OPERATION_NOT_FOUND');
  });

  // 2. Observe active uncommitted App op (0 D1 mutations, no raw JWTs)
  const obsUncommitted = await assertZeroMutations(async () => {
    const r = await executorApp.fetch(
      new Request(appObsUrl, { headers: { 'X-WebbiOS-Executor-Assertion': await signValidAssertion('GET', appObsPath) } }),
      execEnv
    );
    assert.equal(r.status, 200);
    return (await r.json()) as any;
  });
  assert.equal(obsUncommitted.data.state, 'locked_executing');
  assert.equal(obsUncommitted.data.receiptStatus, 'uncommitted');
  assert.equal(obsUncommitted.data.receipt, null);
  assert.equal(obsUncommitted.data.receiptReservation, null);
  assert.equal(obsUncommitted.data.claim.leaseExpired, false);
  assert.equal(obsUncommitted.data.artifactType, 'app');
  assert.equal('descriptorJwt' in obsUncommitted.data, false);

  // 3. Simulate expired lease + reserved_pending_finalize (crash between Phase 1 reserve and Phase 2 finalize)
  const savedRow = raw.prepare(`SELECT steps_json FROM wb_operation_journal WHERE op_id = ?`).get(appOpId) as { steps_json: string };
  const parsedEnv = JSON.parse(savedRow.steps_json);
  const expiredLeaseIso = new Date((nowSec - 600) * 1000).toISOString();
  const crashedReserveEnv = {
    ...parsedEnv,
    claim: { ...parsedEnv.claim, leaseExpiresAt: expiredLeaseIso },
    receiptReservation: {
      kid: adapterKp.kid,
      receiptNonce: 'rc_reserved_crash_1',
      receiptSha256: '7'.repeat(64),
      reservedAt: new Date((nowSec - 10) * 1000).toISOString(),
    },
  };
  raw.prepare(`UPDATE wb_operation_journal SET state = 'verifying', steps_json = ? WHERE op_id = ?`).run(
    JSON.stringify(crashedReserveEnv),
    appOpId
  );

  const obsReserved = await assertZeroMutations(async () => {
    const r = await executorApp.fetch(
      new Request(appObsUrl, { headers: { 'X-WebbiOS-Executor-Assertion': await signValidAssertion('GET', appObsPath) } }),
      execEnv
    );
    assert.equal(r.status, 200);
    return (await r.json()) as any;
  });
  assert.equal(obsReserved.data.state, 'verifying');
  assert.equal(obsReserved.data.receiptStatus, 'reserved_pending_finalize');
  assert.equal(obsReserved.data.claim.leaseExpired, true);
  assert.equal(obsReserved.data.receiptReservation.receiptNonce, 'rc_reserved_crash_1');
  assert.equal(obsReserved.data.receiptReservation.receiptSha256, '7'.repeat(64));
  assert.equal(obsReserved.data.receipt, null);

  // 4. Restore unreserved state, commit real App succeeded receipt, and observe terminal committed state with exact receiptSha256 + observedApp!
  raw.prepare(`UPDATE wb_operation_journal SET state = 'verifying', steps_json = ? WHERE op_id = ?`).run(
    savedRow.steps_json,
    appOpId
  );
  const signedAdapterPlanJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: `ap_${appOpId}`,
      slug: 'crm',
      instanceId: INSTANCE_ID,
      originHost: 'crm.example.org',
      workerScriptId: 'wb-dev-crm',
      releaseDigest: DIGEST_CRM_V1,
      installationEpoch: appClaimBody.effectiveInstallationEpoch,
      approvedBy: 'u_owner',
      approvedAt: nowSec,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const appReceiptJwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: appOpId,
      planHash: appPlanHash,
      claimId: 'cl_app_obs_1',
      receiptNonce: 'rc_app_obs_ok',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date(nowSec * 1000).toISOString(),
      deploymentId: 'dep_crm_obs_1',
      observedAppVersion: '3.0.0-rc.1',
      observedAppDigest: DIGEST_CRM_V1,
      signedAdapterPlanJwt,
      iat: nowSec,
      exp: nowSec + 600,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const expectedAppReceiptSha = await sha256Hex(appReceiptJwt);
  const appRcPath = `/operations/${appOpId}/receipt`;
  const appRcRes = await executorApp.fetch(
    new Request(`https://api.example.org${appRcPath}`, {
      method: 'POST',
      headers: {
        'X-WebbiOS-Executor-Assertion': await signValidAssertion('POST', appRcPath),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ receiptJwt: appReceiptJwt }),
    }),
    execEnv
  );
  assert.equal(appRcRes.status, 200);
  assert.equal(((await appRcRes.json()) as any).finalState, 'succeeded');

  const obsCommittedApp = await assertZeroMutations(async () => {
    const r = await executorApp.fetch(
      new Request(appObsUrl, { headers: { 'X-WebbiOS-Executor-Assertion': await signValidAssertion('GET', appObsPath) } }),
      execEnv
    );
    assert.equal(r.status, 200);
    return (await r.json()) as any;
  });
  assert.equal(obsCommittedApp.data.state, 'succeeded');
  assert.equal(obsCommittedApp.data.receiptStatus, 'committed_succeeded');
  assert.equal(obsCommittedApp.data.receiptReservation.receiptSha256, expectedAppReceiptSha);
  assert.equal(obsCommittedApp.data.receipt.receiptNonce, 'rc_app_obs_ok');
  assert.equal(obsCommittedApp.data.receipt.outcome, 'succeeded');
  assert.equal(obsCommittedApp.data.observedApp.status, 'active');
  assert.equal(obsCommittedApp.data.observedApp.observedVersion, '3.0.0-rc.1');
  assert.equal(obsCommittedApp.data.observedApp.observedDigest, DIGEST_CRM_V1);
  assert.equal(obsCommittedApp.data.observedApp.provisionedHostStatus, 'provisioned');
  assert.equal(obsCommittedApp.data.observedApp.provisionedReleaseDigest, DIGEST_CRM_V1);

  // --- B. Core update observation: fenced + terminal + corrupt journal state ---
  const coreDescB = await signDesc({
    artifactType: 'core',
    slug: 'webbios-core',
    version: '2.1.0-rc.2',
    bundleSha256: DIGEST_CORE_V2,
    apiDigest: DIGEST_API_V2,
    dashboardDigest: DIGEST_DASH_V2,
  });
  const corePlanRes = await updatesApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ signedDescriptorJwt: coreDescB }),
    }),
    execEnv
  );
  assert.equal(corePlanRes.status, 201);
  const corePlan = ((await corePlanRes.json()) as any).data;
  const coreOpId = corePlan.opId as string;
  const corePlanHash = corePlan.planHash as string;
  assert.equal(
    (
      await updatesApp.fetch(
        new Request(`https://api.example.org/plans/${coreOpId}/approve`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedPlanHash: corePlanHash }),
        }),
        execEnv
      )
    ).status,
    200
  );
  const coreClaimPath = `/operations/${coreOpId}/claim`;
  assert.equal(
    (
      await executorApp.fetch(
        new Request(`https://api.example.org${coreClaimPath}`, {
          method: 'POST',
          headers: {
            'X-WebbiOS-Executor-Assertion': await signValidAssertion('POST', coreClaimPath),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ expectedPlanHash: corePlanHash, claimId: 'cl_core_obs_1', claimNonce: 'cn_core_obs_1' }),
        }),
        execEnv
      )
    ).status,
    200
  );

  // Fence Core op after lease expiry and verify observation reports fenced_recovery_required with 0 admin sub/sid leak
  const fenceRes = await fenceInterruptedOperationToRecovery(execEnv.DB, {
    opId: coreOpId,
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: corePlanHash,
    expectedClaimId: 'cl_core_obs_1',
    actorSub: 'u_owner',
    actorSid: 'sid_owner',
    resolutionNote: 'Simulated interrupted executor during test',
    confirmPhysicalAmbiguity: true,
    nowIso: new Date(Date.now() + 10 * 60_000).toISOString(),
  });
  assert.equal(fenceRes.ok, true);

  const coreObsPath = `/operations/${coreOpId}`;
  const coreObsUrl = `https://api.example.org${coreObsPath}?claimId=cl_core_obs_1&planHash=${corePlanHash}`;
  const obsFenced = await assertZeroMutations(async () => {
    const r = await executorApp.fetch(
      new Request(coreObsUrl, { headers: { 'X-WebbiOS-Executor-Assertion': await signValidAssertion('GET', coreObsPath) } }),
      execEnv
    );
    assert.equal(r.status, 200);
    return (await r.json()) as any;
  });
  assert.equal(obsFenced.data.state, 'recovery_required');
  assert.equal(obsFenced.data.receiptStatus, 'fenced_recovery_required');
  assert.equal(obsFenced.data.fenced, true);
  assert.equal('fencedBySub' in (obsFenced.data.interruptionFence ?? {}), false);
  assert.equal(obsFenced.data.observedCore.versionState, 'intermediate_mismatch');

  // Corrupt steps_json MUST return 503 CORRUPT_OPERATION_STATE
  raw.prepare(`UPDATE wb_operation_journal SET steps_json = '{not-json' WHERE op_id = ?`).run(coreOpId);
  const rCorrupt = await assertZeroMutations(async () =>
    executorApp.fetch(
      new Request(coreObsUrl, { headers: { 'X-WebbiOS-Executor-Assertion': await signValidAssertion('GET', coreObsPath) } }),
      execEnv
    )
  );
  assert.equal(rCorrupt.status, 503);
  assert.equal(((await rCorrupt.json()) as any).error_code, 'CORRUPT_OPERATION_STATE');
  void OVERLAY_V2;
});

test('LC2-R11-OBS-02: Publisher-bound UTF-8 app.manifest.json source verification at plan, claim & receipt (rejects object-only, missing digest, altered scopes/routes, whitespace drift & legacy unbound plans)', async () => {
  const { db, raw, env, ownerJwt, publisherKp, adapterKp, signDesc } = await setupFixture();
  const nowSec = Math.floor(Date.now() / 1000);

  const genuineObj = makeAppManifestV2({
    slug: 'crm',
    name: 'CRM',
    version: '1.0.0',
    exports: [{ contractId: 'crm.contacts', version: '1.0.0' }],
  });
  genuineObj.menus = [{ id: 'crm-home', labelKey: 'CRM', route: '/apps/crm', icon: 'users', permissionSlug: 'crm.items.read' } as any];
  // Genuine publisher source bytes (pretty-printed with trailing newline, exactly as packaged from app.manifest.json)
  const genuineSource = `${JSON.stringify(genuineObj, null, 2)}\n`;
  const genuineSha = await sha256Hex(genuineSource);
  const signedDesc = await signDesc({
    artifactType: 'app',
    slug: 'crm',
    version: '1.0.0',
    bundleSha256: DIGEST_CRM_V1,
    manifestSource: genuineSource,
  });

  // 1. Object-only manifest input MUST be rejected fail-closed (400 APP_MANIFEST_SOURCE_STRING_REQUIRED)
  const objOnlyRes = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'install',
        signedDescriptorJwt: signedDesc,
        manifest: genuineObj,
        targetOriginHost: 'crm.example.org',
      }),
    }),
    env
  );
  assert.equal(objOnlyRes.status, 400);
  assert.equal(((await objOnlyRes.json()) as any).error_code, 'APP_MANIFEST_SOURCE_STRING_REQUIRED');

  // 2. Descriptor missing assetIntegrityManifest['app.manifest.json'] MUST fail closed (400 SIGNED_MANIFEST_DIGEST_MISSING)
  const descMissingManifestDigest = await signReleaseDescriptor(
    {
      schemaVersion: '1.0.0',
      artifactType: 'app',
      releaseId: 'rel_crm_no_man_digest',
      slug: 'crm',
      version: '1.0.0',
      bundleSha256: DIGEST_CRM_V1,
      migrationsDigests: [],
      assetIntegrityManifest: { 'dist/index.js': DIGEST_CRM_V1 },
      issuedAt: nowSec,
      publisher: 'first-party',
    },
    publisherKp.kid,
    publisherKp.privateKey
  );
  const missingDigestRes = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'install',
        signedDescriptorJwt: descMissingManifestDigest,
        manifest: genuineSource,
        targetOriginHost: 'crm.example.org',
      }),
    }),
    env
  );
  assert.equal(missingDigestRes.status, 400);
  assert.equal(((await missingDigestRes.json()) as any).error_code, 'SIGNED_MANIFEST_DIGEST_MISSING');

  // 3. Altered same-slug/same-version manifest (expanded routes & extra privileged permission) -> 400 SIGNED_MANIFEST_DIGEST_MISMATCH
  const alteredObj = structuredClone(genuineObj);
  alteredObj.permissions.push({ slug: 'crm.admin.escalated', description: 'Unauthorized extra scope' });
  alteredObj.backend.routes.public.push({ path: '/public/leak', methods: ['GET'] } as any);
  const alteredSource = `${JSON.stringify(alteredObj, null, 2)}\n`;
  const alteredRes = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'install',
        signedDescriptorJwt: signedDesc,
        manifest: alteredSource,
        targetOriginHost: 'crm.example.org',
      }),
    }),
    env
  );
  assert.equal(alteredRes.status, 400);
  const alteredBody: any = await alteredRes.json();
  assert.equal(alteredBody.error_code, 'SIGNED_MANIFEST_DIGEST_MISMATCH');
  assert.equal(JSON.stringify(alteredBody).includes('crm.admin.escalated'), false, 'Error must not leak raw manifest content');

  // 4. Exact same logical JSON but different whitespace/newline serialization -> 400 SIGNED_MANIFEST_DIGEST_MISMATCH
  const compactSameObj = JSON.stringify(genuineObj);
  assert.notEqual(compactSameObj, genuineSource);
  const wsMismatchRes = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'install',
        signedDescriptorJwt: signedDesc,
        manifest: compactSameObj,
        targetOriginHost: 'crm.example.org',
      }),
    }),
    env
  );
  assert.equal(wsMismatchRes.status, 400);
  assert.equal(((await wsMismatchRes.json()) as any).error_code, 'SIGNED_MANIFEST_DIGEST_MISMATCH');

  // 5. Malformed JSON bytes even with matching publisher signature -> 400 MALFORMED_APP_MANIFEST_JSON
  const badJsonSource = '{ "broken": true ';
  const badJsonDesc = await signDesc({
    artifactType: 'app',
    slug: 'crm',
    version: '1.0.0',
    bundleSha256: DIGEST_CRM_V1,
    manifestSource: badJsonSource,
  });
  const badJsonRes = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'install',
        signedDescriptorJwt: badJsonDesc,
        manifest: badJsonSource,
        targetOriginHost: 'crm.example.org',
      }),
    }),
    env
  );
  assert.equal(badJsonRes.status, 400);
  assert.equal(((await badJsonRes.json()) as any).error_code, 'MALFORMED_APP_MANIFEST_JSON');

  // 6. Genuine publisher-signed UTF-8 bytes succeed: exact source stored in plan.manifestJson, exact SHA-256 in plan.manifestSha256, canonical outer planHash preserved
  const okPlanRes = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'install',
        signedDescriptorJwt: signedDesc,
        manifest: genuineSource,
        targetOriginHost: 'crm.example.org',
      }),
    }),
    env
  );
  assert.equal(okPlanRes.status, 201);
  const okPlanBody: any = await okPlanRes.json();
  const persistedRow: any = raw.prepare(`SELECT plan_hash, steps_json FROM wb_operation_journal WHERE op_id = ?`).get(okPlanBody.data.opId);
  const persistedEnv = parseOperationEnvelope(persistedRow.steps_json)!;
  assert.equal(persistedEnv.plan.manifestJson, genuineSource, 'Exact UTF-8 publisher source must be persisted verbatim');
  assert.equal(persistedEnv.plan.manifestSha256, genuineSha, 'Exact UTF-8 SHA-256 must be persisted in plan.manifestSha256');
  assert.equal(
    await sha256Hex(canonicalJsonSerialize(persistedEnv.plan)),
    persistedRow.plan_hash,
    'Canonical outer planHash contract must be preserved'
  );

  // 7. Legacy / unbound persisted approved plan (missing app.manifest.json digest) MUST fail closed at claim (zero rewrite/rollback!)
  const legacyOpId = 'op_legacy_unbound_claim';
  const legacyCanonical = canonicalJsonSerialize(genuineObj);
  const legacyCreated = await createOperationPlan(db, {
    schemaVersion: '1.0.0',
    opId: legacyOpId,
    instanceId: INSTANCE_ID,
    instanceLockKey: `instance:${INSTANCE_ID}`,
    operationType: 'install',
    artifactType: 'app',
    targetSlug: 'crm',
    targetReleaseId: 'rel_crm_no_man_digest',
    targetVersion: '1.0.0',
    targetDigest: DIGEST_CRM_V1,
    manifestSha256: await sha256Hex(legacyCanonical),
    manifestJson: legacyCanonical,
    routesAllowlistJson: canonicalJsonSerialize(genuineObj.backend.routes),
    dependenciesJson: canonicalJsonSerialize(genuineObj.dependencies),
    assetIntegrityJson: canonicalJsonSerialize({ 'dist/index.js': DIGEST_CRM_V1 }),
    descriptorJwt: descMissingManifestDigest,
    targetOriginHost: 'crm.example.org',
    resourceRefs: [],
    coreApiVersion: '2.1.0-rc.1',
    coreApiReleaseDigest: DIGEST_API_V1,
    coreDashboardVersion: '2.1.0-rc.1',
    coreDashboardReleaseDigest: DIGEST_DASH_V1,
    expectedOverlayConfigVersion: 1,
    expectedStatus: 'not_installed',
    expectedRevocationEpoch: null,
    expectedDesiredVersion: null,
    expectedObservedVersion: null,
    expectedObservedDigest: null,
    expectedCoreReleaseVersion: '2.1.0-rc.1',
    expectedDependencySnapshot: [],
    quiesceOnDeploy: false,
    createdBySub: 'u_owner',
    createdBySid: 'sid_owner',
    nonce: 'nonce_legacy_claim',
    createdAt: new Date(nowSec * 1000).toISOString(),
    expiresAt: new Date((nowSec + 900) * 1000).toISOString(),
  });
  assert.equal(legacyCreated.ok, true);
  const legacyApproved = await approveOperationPlan(db, {
    opId: legacyOpId,
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: (legacyCreated as any).planHash,
    expectedArtifactType: 'app',
    approvedBySub: 'u_owner',
    approvedBySid: 'sid_owner',
    approvalNonce: 'an_legacy_1',
  });
  assert.equal(legacyApproved.ok, true);
  const legacyClaim = await claimOperationPlan(db, {
    opId: legacyOpId,
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: (legacyCreated as any).planHash,
    claimId: 'cl_legacy_1',
    claimedBy: 'exec',
    claimNonce: 'cn_legacy_1',
    resolvePublisherKey: async () => publisherKp.publicJwk,
    coreEnv: env,
    customDomainReady: true,
  });
  assert.equal(legacyClaim.ok, false);
  assert.equal((legacyClaim as { ok: false; code: string }).code, 'SIGNED_MANIFEST_DIGEST_MISSING');
  assert.equal((raw.prepare(`SELECT state FROM wb_operation_journal WHERE op_id = ?`).get(legacyOpId) as any).state, 'approved');

  // 8. Stale / unbound persisted claimed plan reaching receipt commit MUST fail closed to recovery_required BEFORE any activation!
  const staleReceiptOpId = 'op_legacy_unbound_receipt';
  const staleCreated = await createOperationPlan(db, {
    schemaVersion: '1.0.0',
    opId: staleReceiptOpId,
    instanceId: INSTANCE_ID,
    instanceLockKey: `instance:${INSTANCE_ID}`,
    operationType: 'install',
    artifactType: 'app',
    targetSlug: 'crm',
    targetReleaseId: 'rel_crm_1.0.0',
    targetVersion: '1.0.0',
    targetDigest: DIGEST_CRM_V1,
    manifestSha256: await sha256Hex(alteredSource),
    manifestJson: alteredSource,
    routesAllowlistJson: canonicalJsonSerialize(alteredObj.backend.routes),
    dependenciesJson: canonicalJsonSerialize(alteredObj.dependencies),
    assetIntegrityJson: canonicalJsonSerialize({ 'api/dist/index.js': DIGEST_CRM_V1, [APP_MANIFEST_ASSET_KEY]: genuineSha }),
    descriptorJwt: signedDesc,
    targetOriginHost: 'crm.example.org',
    resourceRefs: [],
    coreApiVersion: '2.1.0-rc.1',
    coreApiReleaseDigest: DIGEST_API_V1,
    coreDashboardVersion: '2.1.0-rc.1',
    coreDashboardReleaseDigest: DIGEST_DASH_V1,
    expectedOverlayConfigVersion: 1,
    expectedStatus: 'not_installed',
    expectedRevocationEpoch: null,
    expectedDesiredVersion: null,
    expectedObservedVersion: null,
    expectedObservedDigest: null,
    expectedCoreReleaseVersion: '2.1.0-rc.1',
    expectedDependencySnapshot: [],
    quiesceOnDeploy: false,
    createdBySub: 'u_owner',
    createdBySid: 'sid_owner',
    nonce: 'nonce_stale_rcpt',
    createdAt: new Date(nowSec * 1000).toISOString(),
    expiresAt: new Date((nowSec + 900) * 1000).toISOString(),
  });
  assert.equal(staleCreated.ok, true);
  const staleApproved = await approveOperationPlan(db, {
    opId: staleReceiptOpId,
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: (staleCreated as any).planHash,
    expectedArtifactType: 'app',
    approvedBySub: 'u_owner',
    approvedBySid: 'sid_owner',
    approvalNonce: 'an_stale_rcpt',
  });
  assert.equal(staleApproved.ok, true);
  // Simulate pre-existing locked_executing row from prior code before R11 claim guard existed
  const staleRowBefore: any = raw.prepare(`SELECT steps_json FROM wb_operation_journal WHERE op_id = ?`).get(staleReceiptOpId);
  const staleEnv = parseOperationEnvelope(staleRowBefore.steps_json)!;
  staleEnv.claim = {
    claimId: 'cl_stale_rcpt',
    claimedBy: 'exec',
    claimedAt: new Date(nowSec * 1000).toISOString(),
    claimNonce: 'cn_stale_rcpt',
    leaseExpiresAt: new Date((nowSec + 600) * 1000).toISOString(),
    effectiveInstallationEpoch: 1,
  };
  raw.prepare(`UPDATE wb_operation_journal SET state = 'verifying', steps_json = ? WHERE op_id = ?`).run(
    JSON.stringify(staleEnv),
    staleReceiptOpId
  );

  const apStaleJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'ap_stale_manifest',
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
  const rcptStaleJwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: staleReceiptOpId,
      planHash: (staleCreated as any).planHash,
      claimId: 'cl_stale_rcpt',
      receiptNonce: 'rc_stale_manifest',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date(nowSec * 1000).toISOString(),
      deploymentId: 'dep_stale_man',
      observedAppVersion: '1.0.0',
      observedAppDigest: DIGEST_CRM_V1,
      signedAdapterPlanJwt: apStaleJwt,
      iat: nowSec,
      exp: nowSec + 600,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const staleCommit = await commitOperationReceipt(db, {
    opId: staleReceiptOpId,
    receiptJwt: rcptStaleJwt,
    expectedIssuer: EXECUTOR_ISSUER,
    expectedInstanceId: INSTANCE_ID,
    allowedZoneSuffix: '.example.org',
    resolvePublisherKey: async () => publisherKp.publicJwk,
    resolveAdapterKey: async () => adapterKp.publicJwk,
  });
  assert.equal(staleCommit.ok, true);
  assert.equal((staleCommit as any).finalState, 'recovery_required');
  assert.equal(raw.prepare(`SELECT status FROM wb_local_installations WHERE slug = 'crm'`).get(), undefined, 'Tampered manifest must never activate installation');
  assert.equal(raw.prepare(`SELECT slug FROM wb_permissions WHERE slug = 'crm.admin.escalated'`).get(), undefined, 'Tampered scope must never be written to wb_permissions');
});

test('LC2-R11-OBS-03: Exact unique signed migration ID/digest set attestation (rejects missing list without provisionedResources, duplicate receipt/descriptor IDs, omissions & wrong digest; preserves zero-migration)', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const MIG_1_SHA = '1'.repeat(64);
  const MIG_2_SHA = '2'.repeat(64);
  const MIG_BAD_SHA = 'f'.repeat(64);

  const stageClaimedWithMigrations = async (migrationsDigests: Array<{ id: string; sha256: string }>) => {
    const fx = await setupFixture();
    const manSource = `${JSON.stringify(makeAppManifestV2({ slug: 'crm', name: 'CRM', version: '1.0.0' }), null, 2)}\n`;
    const desc = await fx.signDesc({
      artifactType: 'app',
      slug: 'crm',
      version: '1.0.0',
      bundleSha256: DIGEST_CRM_V1,
      manifestSource: manSource,
      migrationsDigests,
    });
    const pRes = await appsApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx.ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: 'install',
          signedDescriptorJwt: desc,
          manifest: manSource,
          targetOriginHost: 'crm.example.org',
        }),
      }),
      fx.env
    );
    assert.equal(pRes.status, 201);
    const p: any = await pRes.json();
    assert.equal(
      (
        await appsApp.fetch(
          new Request(`https://api.example.org/plans/${p.data.opId}/approve`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${fx.ownerJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ expectedPlanHash: p.data.planHash }),
          }),
          fx.env
        )
      ).status,
      200
    );
    assert.equal(
      (
        await updatesApp.fetch(
          new Request(`https://api.example.org/operations/${p.data.opId}/claim`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ expectedPlanHash: p.data.planHash, claimId: 'cl_mig', claimNonce: 'cn_mig' }),
          }),
          fx.env
        )
      ).status,
      200
    );
    const submitReceipt = async (opts: {
      appliedMigrations?: Array<{ id: string; sha256: string }> | null;
      includeProvisionedResources?: boolean;
    }) => {
      const apJwt = await signOperatorAdapterPlan(
        {
          schemaVersion: '1.0.0',
          planId: `ap_${p.data.opId}`,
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
        fx.adapterKp.kid,
        fx.adapterKp.privateKey
      );
      const rcptJwt = await signOperationReceipt(
        {
          schemaVersion: '1.0.0',
          iss: EXECUTOR_ISSUER,
          aud: INSTANCE_ID,
          opId: p.data.opId,
          planHash: p.data.planHash,
          claimId: 'cl_mig',
          receiptNonce: 'rc_mig_1',
          outcome: 'succeeded',
          sideEffectsStarted: true,
          readinessVerified: true,
          readinessCheckedAt: new Date(nowSec * 1000).toISOString(),
          deploymentId: 'dep_mig_1',
          observedAppVersion: '1.0.0',
          observedAppDigest: DIGEST_CRM_V1,
          signedAdapterPlanJwt: apJwt,
          ...(opts.includeProvisionedResources
            ? { provisionedResources: [{ logicalName: 'primary_db', resourceType: 'd1' as const, physicalRef: 'd1-crm-ref' }] }
            : {}),
          ...(opts.appliedMigrations !== undefined ? { appliedMigrations: opts.appliedMigrations } : {}),
          iat: nowSec,
          exp: nowSec + 600,
        },
        fx.adapterKp.kid,
        fx.adapterKp.privateKey
      );
      return commitOperationReceipt(fx.db, {
        opId: p.data.opId,
        receiptJwt: rcptJwt,
        expectedIssuer: EXECUTOR_ISSUER,
        expectedInstanceId: INSTANCE_ID,
        allowedZoneSuffix: '.example.org',
        resolvePublisherKey: async () => fx.publisherKp.publicJwk,
        resolveAdapterKey: async () => fx.adapterKp.publicJwk,
      });
    };
    return { ...fx, opId: p.data.opId as string, submitReceipt };
  };

  const twoSignedMigs = [
    { id: '0001_init', sha256: MIG_1_SHA },
    { id: '0002_indexes', sha256: MIG_2_SHA },
  ];

  // 1. Missing appliedMigrations when signed migrations exist — EVEN WITHOUT provisionedResources! -> recovery_required
  {
    const fx = await stageClaimedWithMigrations(twoSignedMigs);
    const res = await fx.submitReceipt({ includeProvisionedResources: false });
    assert.equal(res.ok, true);
    assert.equal((res as any).finalState, 'recovery_required');
    assert.equal(fx.raw.prepare(`SELECT status FROM wb_local_installations WHERE slug = 'crm'`).get(), undefined);
    assert.equal(fx.executedSql.some((s) => /DROP\s+TABLE/i.test(s)), false);
  }

  // 2. Duplicate receipt IDs matching array length (['0001_init', '0001_init']) -> rejected fail-closed!
  {
    const fx = await stageClaimedWithMigrations(twoSignedMigs);
    const res = await fx.submitReceipt({
      appliedMigrations: [
        { id: '0001_init', sha256: MIG_1_SHA },
        { id: '0001_init', sha256: MIG_1_SHA },
      ],
    });
    assert.equal(res.ok, true);
    assert.equal((res as any).finalState, 'recovery_required');
    assert.equal(fx.raw.prepare(`SELECT status FROM wb_local_installations WHERE slug = 'crm'`).get(), undefined);
  }

  // 3. Incomplete subset (1 of 2) -> rejected fail-closed
  {
    const fx = await stageClaimedWithMigrations(twoSignedMigs);
    const res = await fx.submitReceipt({ appliedMigrations: [{ id: '0001_init', sha256: MIG_1_SHA }] });
    assert.equal(res.ok, true);
    assert.equal((res as any).finalState, 'recovery_required');
  }

  // 4. Wrong digest -> rejected fail-closed
  {
    const fx = await stageClaimedWithMigrations(twoSignedMigs);
    const res = await fx.submitReceipt({
      appliedMigrations: [
        { id: '0001_init', sha256: MIG_1_SHA },
        { id: '0002_indexes', sha256: MIG_BAD_SHA },
      ],
    });
    assert.equal(res.ok, true);
    assert.equal((res as any).finalState, 'recovery_required');
  }

  // 5. Extra undeclared migration ID -> rejected fail-closed
  {
    const fx = await stageClaimedWithMigrations(twoSignedMigs);
    const res = await fx.submitReceipt({
      appliedMigrations: [
        { id: '0001_init', sha256: MIG_1_SHA },
        { id: '0002_indexes', sha256: MIG_2_SHA },
        { id: '0003_rogue', sha256: MIG_BAD_SHA },
      ],
    });
    assert.equal(res.ok, true);
    assert.equal((res as any).finalState, 'recovery_required');
  }

  // 6. Duplicate descriptor migration IDs -> rejected fail-closed even when receipt attests unique entry
  {
    const fx = await stageClaimedWithMigrations([
      { id: '0001_init', sha256: MIG_1_SHA },
      { id: '0001_init', sha256: MIG_1_SHA },
    ]);
    const res = await fx.submitReceipt({ appliedMigrations: [{ id: '0001_init', sha256: MIG_1_SHA }] });
    assert.equal(res.ok, true);
    assert.equal((res as any).finalState, 'recovery_required');
    assert.equal(fx.raw.prepare(`SELECT status FROM wb_local_installations WHERE slug = 'crm'`).get(), undefined);
  }

  // 7. Valid exact unique set -> activates cleanly and records both rows in wb_migration_journal
  {
    const fx = await stageClaimedWithMigrations(twoSignedMigs);
    const res = await fx.submitReceipt({
      appliedMigrations: [
        { id: '0002_indexes', sha256: MIG_2_SHA },
        { id: '0001_init', sha256: MIG_1_SHA },
      ],
    });
    assert.equal(res.ok, true);
    assert.equal((res as any).finalState, 'succeeded');
    const migRows = fx.raw.prepare(`SELECT migration_id, sha256 FROM wb_migration_journal WHERE owner_slug = 'crm' ORDER BY migration_id ASC`).all() as any[];
    assert.deepEqual(
      migRows.map((r) => ({ id: r.migration_id, sha256: r.sha256 })),
      twoSignedMigs
    );
  }

  // 8. Zero-migration descriptor preserves zero-migration semantics (omitted appliedMigrations succeeds; undeclared migration fails closed)
  {
    const fxZero = await stageClaimedWithMigrations([]);
    const okZero = await fxZero.submitReceipt({ includeProvisionedResources: false });
    assert.equal(okZero.ok, true);
    assert.equal((okZero as any).finalState, 'succeeded');

    const fxZeroBad = await stageClaimedWithMigrations([]);
    const badZero = await fxZeroBad.submitReceipt({ appliedMigrations: [{ id: '0001_unexpected', sha256: MIG_1_SHA }] });
    assert.equal(badZero.ok, true);
    assert.equal((badZero as any).finalState, 'recovery_required');
  }
});

test('App resource ownership isolation: rejects stateless D1 refs, undeclared/duplicate refs, active & retained cross-owner D1 conflicts at plan, claim & receipt while allowing valid same-owner reinstall', async () => {
  const { db, raw, env, publisherKp, adapterKp, ownerJwt } = await setupFixture();
  const appsApp = (await import('../routes/admin/apps')).default;

  const signAppBundle = async (manifestObj: Record<string, unknown>, releaseId: string, bundleDigest: string) => {
    const manifestSource = JSON.stringify(manifestObj, null, 2);
    const manifestSha = await sha256Hex(manifestSource);
    const slug = (manifestObj.identity as { slug: string }).slug;
    const version = (manifestObj.identity as { version: string }).version;
    const descriptorJwt = await signReleaseDescriptor(
      {
        schemaVersion: '1.0.0',
        releaseId,
        artifactType: 'app',
        slug,
        version,
        bundleSha256: bundleDigest,
        migrationsDigests: [],
        assetIntegrityManifest: {
          'api/dist/index.js': bundleDigest,
          'app.manifest.json': manifestSha,
        },
        issuedAt: Math.floor(Date.now() / 1000),
        publisher: 'first-party',
      },
      publisherKp.kid,
      publisherKp.privateKey
    );
    return { manifestSource, descriptorJwt };
  };

  // 1. Stateless app (resources.d1 = null, r2 = [], kv = []) MUST reject ANY resourceRef at plan creation
  const statelessManifest = makeAppManifestV2({
    slug: 'stateless-app',
    name: 'Stateless App',
    version: '1.0.0',
    resources: { d1: null, r2: [], kv: [], queues: [] },
  });
  const statelessBundle = await signAppBundle(statelessManifest, 'rel_stateless_1', 'a'.repeat(64));

  const statelessPlanBad = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'install',
        signedDescriptorJwt: statelessBundle.descriptorJwt,
        manifest: statelessBundle.manifestSource,
        targetOriginHost: 'stateless.example.org',
        resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-rogue-stateless' }],
      }),
    }),
    env
  );
  assert.equal(statelessPlanBad.status, 400);
  assert.equal(((await statelessPlanBad.json()) as any).error_code, 'STATELESS_APP_RESOURCE_FORBIDDEN');

  // 2. Stateless app with valid empty resourceRefs MUST still reject provisionedResources at receipt commit!
  const statelessPlanOk: any = await (
    await appsApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: 'install',
          signedDescriptorJwt: statelessBundle.descriptorJwt,
          manifest: statelessBundle.manifestSource,
          targetOriginHost: 'stateless.example.org',
          resourceRefs: [],
        }),
      }),
      env
    )
  ).json();
  assert.equal(statelessPlanOk.success, true);
  await appsApp.fetch(
    new Request(`https://api.example.org/plans/${statelessPlanOk.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: statelessPlanOk.data.planHash }),
    }),
    env
  );
  const stClaim = await claimOperationPlan(db, {
    opId: statelessPlanOk.data.opId,
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: statelessPlanOk.data.planHash,
    claimId: 'cl_stateless_1',
    claimedBy: 'executor-1',
    claimNonce: 'cn_stateless_1',
    customDomainReady: true,
    coreEnv: env,
    resolvePublisherKey: async (kid) => (kid === publisherKp.kid ? publisherKp.publicJwk : null),
  });
  assert.equal(stClaim.ok, true);

  const stAdapterJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'ap_stateless_1',
      slug: 'stateless-app',
      instanceId: INSTANCE_ID,
      originHost: 'stateless.example.org',
      workerScriptId: 'wb-stateless-1',
      releaseDigest: 'a'.repeat(64),
      installationEpoch: 1,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'u_owner',
      approvedAt: Math.floor(Date.now() / 1000),
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const stBadReceiptJwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: statelessPlanOk.data.opId,
      planHash: statelessPlanOk.data.planHash,
      claimId: 'cl_stateless_1',
      receiptNonce: 'rc_stateless_1',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date().toISOString(),
      deploymentId: 'dep_stateless_1',
      observedAppVersion: '1.0.0',
      observedAppDigest: 'a'.repeat(64),
      signedAdapterPlanJwt: stAdapterJwt,
      provisionedResources: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-injected-stateless' }],
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
    },
    adapterKp.kid,
    adapterKp.privateKey
  );
  const stCommit = await commitOperationReceipt(db, {
    opId: statelessPlanOk.data.opId,
    expectedIssuer: EXECUTOR_ISSUER,
    expectedInstanceId: INSTANCE_ID,
    receiptJwt: stBadReceiptJwt,
    allowedZoneSuffix: 'example.org',
    resolvePublisherKey: async (kid) => (kid === publisherKp.kid ? publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === adapterKp.kid ? adapterKp.publicJwk : null),
  });
  assert.equal(stCommit.ok, true);
  assert.equal((stCommit as any).finalState, 'recovery_required');
  assert.equal(raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_local_resources WHERE slug = 'stateless-app'`).get()?.cnt, 0);

  // Clear recovery_required lock for subsequent owner isolation tests (fresh fixture)
  const fx2 = await setupFixture();
  const alphaManifest = makeAppManifestV2({
    slug: 'alpha-app',
    name: 'Alpha App',
    version: '1.0.0',
    resources: {
      d1: { logicalName: 'primary_db', required: true },
      r2: [{ logicalName: 'uploads', access: 'private' }],
      kv: [{ logicalName: 'cache_a' }, { logicalName: 'cache_b' }],
      queues: [],
    },
  });
  const alphaBundle = await (async () => {
    const manifestSource = JSON.stringify(alphaManifest, null, 2);
    const manifestSha = await sha256Hex(manifestSource);
    const descriptorJwt = await signReleaseDescriptor(
      {
        schemaVersion: '1.0.0',
        releaseId: 'rel_alpha_1',
        artifactType: 'app',
        slug: 'alpha-app',
        version: '1.0.0',
        bundleSha256: 'b'.repeat(64),
        migrationsDigests: [],
        assetIntegrityManifest: { 'api/dist/index.js': 'b'.repeat(64), 'app.manifest.json': manifestSha },
        issuedAt: Math.floor(Date.now() / 1000),
        publisher: 'first-party',
      },
      fx2.publisherKp.kid,
      fx2.publisherKp.privateKey
    );
    return { manifestSource, descriptorJwt };
  })();

  // 3. Undeclared resourceRef, duplicate logicalName, and duplicate physicalRef MUST be rejected at plan creation
  for (const tc of [
    {
      refs: [{ logicalName: 'rogue_db', resourceType: 'd1', physicalRef: 'd1-alpha-01' }],
      code: 'UNDECLARED_RESOURCE_REF',
    },
    {
      refs: [
        { logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-alpha-01' },
        { logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-alpha-02' },
      ],
      code: 'DUPLICATE_RESOURCE_LOGICAL_REF',
    },
    {
      refs: [
        { logicalName: 'cache_a', resourceType: 'kv', physicalRef: 'kv-shared-01' },
        { logicalName: 'cache_b', resourceType: 'kv', physicalRef: 'kv-shared-01' },
      ],
      code: 'DUPLICATE_RESOURCE_PHYSICAL_REF',
    },
  ]) {
    const badRes = await appsApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx2.ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: 'install',
          signedDescriptorJwt: alphaBundle.descriptorJwt,
          manifest: alphaBundle.manifestSource,
          targetOriginHost: 'alpha.example.org',
          resourceRefs: tc.refs,
        }),
      }),
      fx2.env
    );
    assert.equal(badRes.status, 400);
    assert.equal(((await badRes.json()) as any).error_code, tc.code);
  }

  // 4. Install alpha-app cleanly owning `d1-alpha-01`
  const alphaPlan: any = await (
    await appsApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx2.ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: 'install',
          signedDescriptorJwt: alphaBundle.descriptorJwt,
          manifest: alphaBundle.manifestSource,
          targetOriginHost: 'alpha.example.org',
          resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-alpha-01' }],
        }),
      }),
      fx2.env
    )
  ).json();
  assert.equal(alphaPlan.success, true);
  await appsApp.fetch(
    new Request(`https://api.example.org/plans/${alphaPlan.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx2.ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: alphaPlan.data.planHash }),
    }),
    fx2.env
  );
  const alphaClaim = await claimOperationPlan(fx2.db, {
    opId: alphaPlan.data.opId,
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: alphaPlan.data.planHash,
    claimId: 'cl_alpha_1',
    claimedBy: 'executor-1',
    claimNonce: 'cn_alpha_1',
    customDomainReady: true,
    coreEnv: fx2.env,
    resolvePublisherKey: async (kid) => (kid === fx2.publisherKp.kid ? fx2.publisherKp.publicJwk : null),
  });
  assert.equal(alphaClaim.ok, true);
  const alphaAdp = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'ap_alpha_1',
      slug: 'alpha-app',
      instanceId: INSTANCE_ID,
      originHost: 'alpha.example.org',
      workerScriptId: 'wb-alpha-1',
      releaseDigest: 'b'.repeat(64),
      installationEpoch: 1,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'u_owner',
      approvedAt: Math.floor(Date.now() / 1000),
    },
    fx2.adapterKp.kid,
    fx2.adapterKp.privateKey
  );
  const alphaRcpt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: alphaPlan.data.opId,
      planHash: alphaPlan.data.planHash,
      claimId: 'cl_alpha_1',
      receiptNonce: 'rc_alpha_1',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date().toISOString(),
      deploymentId: 'dep_alpha_1',
      observedAppVersion: '1.0.0',
      observedAppDigest: 'b'.repeat(64),
      signedAdapterPlanJwt: alphaAdp,
      provisionedResources: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-alpha-01' }],
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
    },
    fx2.adapterKp.kid,
    fx2.adapterKp.privateKey
  );
  const alphaCommit = await commitOperationReceipt(fx2.db, {
    opId: alphaPlan.data.opId,
    expectedIssuer: EXECUTOR_ISSUER,
    expectedInstanceId: INSTANCE_ID,
    receiptJwt: alphaRcpt,
    allowedZoneSuffix: 'example.org',
    resolvePublisherKey: async (kid) => (kid === fx2.publisherKp.kid ? fx2.publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === fx2.adapterKp.kid ? fx2.adapterKp.publicJwk : null),
  });
  assert.equal(alphaCommit.ok, true);
  assert.equal((alphaCommit as any).finalState, 'succeeded');

  // 5. Cross-owner conflict against ACTIVE owner (`alpha-app`) -> beta-app MUST be rejected at plan creation AND at receipt commit!
  const betaManifest = makeAppManifestV2({
    slug: 'beta-app',
    name: 'Beta App',
    version: '1.0.0',
    resources: { d1: { logicalName: 'primary_db', required: true }, r2: [], kv: [], queues: [] },
  });
  const betaSource = JSON.stringify(betaManifest, null, 2);
  const betaDescJwt = await signReleaseDescriptor(
    {
      schemaVersion: '1.0.0',
      releaseId: 'rel_beta_1',
      artifactType: 'app',
      slug: 'beta-app',
      version: '1.0.0',
      bundleSha256: 'c'.repeat(64),
      migrationsDigests: [],
      assetIntegrityManifest: { 'api/dist/index.js': 'c'.repeat(64), 'app.manifest.json': await sha256Hex(betaSource) },
      issuedAt: Math.floor(Date.now() / 1000),
      publisher: 'first-party',
    },
    fx2.publisherKp.kid,
    fx2.publisherKp.privateKey
  );

  const betaConflictActive = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx2.ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'install',
        signedDescriptorJwt: betaDescJwt,
        manifest: betaSource,
        targetOriginHost: 'beta.example.org',
        resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-alpha-01' }],
      }),
    }),
    fx2.env
  );
  assert.equal(betaConflictActive.status, 409);
  assert.equal(((await betaConflictActive.json()) as any).error_code, 'CROSS_OWNER_RESOURCE_CONFLICT');

  // 6. Uninstall alpha-app (retains `d1-alpha-01` as status='retained').
  //    beta-app MUST STILL be rejected against RETAINED cross-owner ownership at plan creation, claim, AND receipt commit!
  const uninst = await appsApp.fetch(
    new Request('https://api.example.org/alpha-app', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${fx2.ownerJwt}` },
    }),
    fx2.env
  );
  assert.equal(uninst.status, 200);
  assert.equal(
    (fx2.raw.prepare(`SELECT status FROM wb_local_resources WHERE slug = 'alpha-app' AND logical_name = 'primary_db'`).get() as any)?.status,
    'retained'
  );

  // 6a. Plan creation with retained cross-owner D1 -> 409 CROSS_OWNER_RESOURCE_CONFLICT
  const betaConflictRetained = await appsApp.fetch(
    new Request('https://api.example.org/plans', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx2.ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        operationType: 'install',
        signedDescriptorJwt: betaDescJwt,
        manifest: betaSource,
        targetOriginHost: 'beta.example.org',
        resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-alpha-01' }],
      }),
    }),
    fx2.env
  );
  assert.equal(betaConflictRetained.status, 409);
  assert.equal(((await betaConflictRetained.json()) as any).error_code, 'CROSS_OWNER_RESOURCE_CONFLICT');

  // 6b. Claim-time race: plan approved for beta-app with `d1-race-shared` BEFORE gamma-app claims/retains it -> claim MUST fail closed 409!
  const betaRacePlan: any = await (
    await appsApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx2.ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: 'install',
          signedDescriptorJwt: betaDescJwt,
          manifest: betaSource,
          targetOriginHost: 'beta.example.org',
          resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-race-shared' }],
        }),
      }),
      fx2.env
    )
  ).json();
  assert.equal(betaRacePlan.success, true);
  await appsApp.fetch(
    new Request(`https://api.example.org/plans/${betaRacePlan.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx2.ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: betaRacePlan.data.planHash }),
    }),
    fx2.env
  );
  // Concurrent other owner registers `d1-race-shared` (retained) before claim
  fx2.raw
    .prepare(
      `INSERT INTO wb_local_resources (id, slug, logical_name, resource_type, physical_ref, retention_policy, status, created_at, updated_at)
       VALUES ('gamma-app:d1:primary_db', 'gamma-app', 'primary_db', 'd1', 'd1-race-shared', 'retain', 'retained', datetime('now'), datetime('now'))`
    )
    .run();
  const betaRaceClaim = await claimOperationPlan(fx2.db, {
    opId: betaRacePlan.data.opId,
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: betaRacePlan.data.planHash,
    claimId: 'cl_beta_race',
    claimedBy: 'executor-1',
    claimNonce: 'cn_beta_race',
    customDomainReady: true,
    coreEnv: fx2.env,
    resolvePublisherKey: async (kid) => (kid === fx2.publisherKp.kid ? fx2.publisherKp.publicJwk : null),
  });
  assert.equal(betaRaceClaim.ok, false);
  assert.equal((betaRaceClaim as any).code, 'CROSS_OWNER_RESOURCE_CONFLICT');

  // 6c. Receipt-time cross-owner hijack attempt (plan had empty resourceRefs, receipt tries to claim alpha-app's retained `d1-alpha-01`) -> recovery_required!
  const betaEmptyPlan: any = await (
    await appsApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx2.ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: 'install',
          signedDescriptorJwt: betaDescJwt,
          manifest: betaSource,
          targetOriginHost: 'beta.example.org',
          resourceRefs: [],
        }),
      }),
      fx2.env
    )
  ).json();
  assert.equal(betaEmptyPlan.success, true);
  await appsApp.fetch(
    new Request(`https://api.example.org/plans/${betaEmptyPlan.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx2.ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: betaEmptyPlan.data.planHash }),
    }),
    fx2.env
  );
  const betaEmptyClaim = await claimOperationPlan(fx2.db, {
    opId: betaEmptyPlan.data.opId,
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: betaEmptyPlan.data.planHash,
    claimId: 'cl_beta_hijack',
    claimedBy: 'executor-1',
    claimNonce: 'cn_beta_hijack',
    customDomainReady: true,
    coreEnv: fx2.env,
    resolvePublisherKey: async (kid) => (kid === fx2.publisherKp.kid ? fx2.publisherKp.publicJwk : null),
  });
  assert.equal(betaEmptyClaim.ok, true);
  const betaAdp = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'ap_beta_hijack',
      slug: 'beta-app',
      instanceId: INSTANCE_ID,
      originHost: 'beta.example.org',
      workerScriptId: 'wb-beta-1',
      releaseDigest: 'c'.repeat(64),
      installationEpoch: 1,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'u_owner',
      approvedAt: Math.floor(Date.now() / 1000),
    },
    fx2.adapterKp.kid,
    fx2.adapterKp.privateKey
  );
  const betaHijackRcpt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: betaEmptyPlan.data.opId,
      planHash: betaEmptyPlan.data.planHash,
      claimId: 'cl_beta_hijack',
      receiptNonce: 'rc_beta_hijack',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date().toISOString(),
      deploymentId: 'dep_beta_1',
      observedAppVersion: '1.0.0',
      observedAppDigest: 'c'.repeat(64),
      signedAdapterPlanJwt: betaAdp,
      provisionedResources: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-alpha-01' }],
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
    },
    fx2.adapterKp.kid,
    fx2.adapterKp.privateKey
  );
  const betaHijackCommit = await commitOperationReceipt(fx2.db, {
    opId: betaEmptyPlan.data.opId,
    expectedIssuer: EXECUTOR_ISSUER,
    expectedInstanceId: INSTANCE_ID,
    receiptJwt: betaHijackRcpt,
    allowedZoneSuffix: 'example.org',
    resolvePublisherKey: async (kid) => (kid === fx2.publisherKp.kid ? fx2.publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === fx2.adapterKp.kid ? fx2.adapterKp.publicJwk : null),
  });
  assert.equal(betaHijackCommit.ok, true);
  assert.equal((betaHijackCommit as any).finalState, 'recovery_required');
  // alpha-app's retained resource MUST remain untouched and owned exclusively by alpha-app!
  const alphaRetainedRow = fx2.raw
    .prepare(`SELECT slug, status FROM wb_local_resources WHERE physical_ref = 'd1-alpha-01'`)
    .all() as any[];
  assert.deepEqual(
    alphaRetainedRow.map((r) => ({ slug: r.slug, status: r.status })),
    [{ slug: 'alpha-app', status: 'retained' }]
  );

  // 7. Valid same-owner reinstall of alpha-app reusing its OWN retained `d1-alpha-01` succeeds cleanly on a clean lock
  const fx3 = await setupFixture();
  fx3.raw
    .prepare(
      `INSERT INTO wb_local_installations (slug, release_id, desired_version, observed_version, desired_digest, observed_digest, status, revocation_epoch, manifest_json, routes_allowlist_json, dependencies_json, asset_integrity_json, created_at, updated_at)
       VALUES ('alpha-app', 'rel_alpha_1', '1.0.0', '1.0.0', ?, ?, 'uninstalled', 2, '{}', '{}', '{}', '{}', datetime('now'), datetime('now'))`
    )
    .run('b'.repeat(64), 'b'.repeat(64));
  fx3.raw
    .prepare(
      `INSERT INTO wb_local_resources (id, slug, logical_name, resource_type, physical_ref, retention_policy, status, created_at, updated_at)
       VALUES ('alpha-app:d1:primary_db', 'alpha-app', 'primary_db', 'd1', 'd1-alpha-01', 'retain', 'retained', datetime('now'), datetime('now'))`
    )
    .run();
  const alpha3Source = JSON.stringify(alphaManifest, null, 2);
  const alpha3Desc = await signReleaseDescriptor(
    {
      schemaVersion: '1.0.0',
      releaseId: 'rel_alpha_1',
      artifactType: 'app',
      slug: 'alpha-app',
      version: '1.0.0',
      bundleSha256: 'b'.repeat(64),
      migrationsDigests: [],
      assetIntegrityManifest: { 'api/dist/index.js': 'b'.repeat(64), 'app.manifest.json': await sha256Hex(alpha3Source) },
      issuedAt: Math.floor(Date.now() / 1000),
      publisher: 'first-party',
    },
    fx3.publisherKp.kid,
    fx3.publisherKp.privateKey
  );
  const alphaReinstallPlan: any = await (
    await appsApp.fetch(
      new Request('https://api.example.org/plans', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx3.ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: 'reinstall',
          signedDescriptorJwt: alpha3Desc,
          manifest: alpha3Source,
          targetOriginHost: 'alpha.example.org',
          resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-alpha-01' }],
        }),
      }),
      fx3.env
    )
  ).json();
  assert.equal(alphaReinstallPlan.success, true);
  assert.equal(alphaReinstallPlan.retainedResources.length, 1);
  await appsApp.fetch(
    new Request(`https://api.example.org/plans/${alphaReinstallPlan.data.opId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx3.ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedPlanHash: alphaReinstallPlan.data.planHash }),
    }),
    fx3.env
  );
  const alphaReinstallClaim = await claimOperationPlan(fx3.db, {
    opId: alphaReinstallPlan.data.opId,
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: alphaReinstallPlan.data.planHash,
    claimId: 'cl_alpha_reinstall',
    claimedBy: 'executor-1',
    claimNonce: 'cn_alpha_reinstall',
    customDomainReady: true,
    coreEnv: fx3.env,
    resolvePublisherKey: async (kid) => (kid === fx3.publisherKp.kid ? fx3.publisherKp.publicJwk : null),
  });
  assert.equal(alphaReinstallClaim.ok, true);
  assert.equal((alphaReinstallClaim as any).effectiveInstallationEpoch, 3);
  const alphaReAdp = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'ap_alpha_reinstall',
      slug: 'alpha-app',
      instanceId: INSTANCE_ID,
      originHost: 'alpha.example.org',
      workerScriptId: 'wb-alpha-1',
      releaseDigest: 'b'.repeat(64),
      installationEpoch: 3,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'u_owner',
      approvedAt: Math.floor(Date.now() / 1000),
    },
    fx3.adapterKp.kid,
    fx3.adapterKp.privateKey
  );
  const alphaReRcpt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: alphaReinstallPlan.data.opId,
      planHash: alphaReinstallPlan.data.planHash,
      claimId: 'cl_alpha_reinstall',
      receiptNonce: 'rc_alpha_reinstall',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date().toISOString(),
      deploymentId: 'dep_alpha_reinstall',
      observedAppVersion: '1.0.0',
      observedAppDigest: 'b'.repeat(64),
      signedAdapterPlanJwt: alphaReAdp,
      provisionedResources: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-alpha-01' }],
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
    },
    fx3.adapterKp.kid,
    fx3.adapterKp.privateKey
  );
  const alphaReCommit = await commitOperationReceipt(fx3.db, {
    opId: alphaReinstallPlan.data.opId,
    expectedIssuer: EXECUTOR_ISSUER,
    expectedInstanceId: INSTANCE_ID,
    receiptJwt: alphaReRcpt,
    allowedZoneSuffix: 'example.org',
    resolvePublisherKey: async (kid) => (kid === fx3.publisherKp.kid ? fx3.publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === fx3.adapterKp.kid ? fx3.adapterKp.publicJwk : null),
  });
  assert.equal(alphaReCommit.ok, true);
  assert.equal((alphaReCommit as any).finalState, 'succeeded');
  assert.equal(
    (fx3.raw.prepare(`SELECT status, physical_ref FROM wb_local_resources WHERE slug = 'alpha-app' AND logical_name = 'primary_db'`).get() as any)?.status,
    'active'
  );
});

test('R14 combined local suite (signer role isolation, approved-plan reader, from-catalog, policy binding, CSRF Origin, redispatch, marketplace sanitization, legacy 503)', async () => {
  const fx = await setupFixture();
  const execKp = { ...(await generateEs256KeyPair()), kid: 'exec-iso-kid-1' };
  const signerKp = { ...(await generateEs256KeyPair()), kid: 'signer-iso-kid-1' };
  const feedBase = 'https://feed.example.org';
  const feedReadToken = 'wb_feed_read_test_token_1234567890';
  const dispatchToken = 'wb_dispatch_test_token_1234567890';
  const signerIssuer = 'https://signer.example.org';
  const signerPrincipal = 'tdt-manifest-signer';
  const crmHost = 'crm.example.org';
  const crmD1 = 'd1-crm-retained-01';

  const crmManifestV1 = JSON.stringify(
    makeAppManifestV2({
      slug: 'crm',
      name: 'CRM Foundation',
      version: '1.0.0-rc.1',
      coreRange: '>=1.0.0-rc.1 <2.0.0-0',
      resources: { d1: { logicalName: 'primary_db', required: true }, r2: [], kv: [], queues: [] },
    })
  );
  const crmManifestV2 = JSON.stringify(
    makeAppManifestV2({
      slug: 'crm',
      name: 'CRM Foundation',
      version: '1.0.0-rc.2',
      coreRange: '>=1.0.0-rc.1 <2.0.0-0',
      resources: { d1: { logicalName: 'primary_db', required: true }, r2: [], kv: [], queues: [] },
    })
  );
  const coreDescRc2 = await fx.signDesc({
    artifactType: 'core',
    slug: 'webbios-core',
    version: '1.0.0-rc.2',
    bundleSha256: DIGEST_CORE_V2,
    apiDigest: DIGEST_API_V2,
    dashboardDigest: DIGEST_DASH_V2,
  });
  const crmDescV1 = await fx.signDesc({
    artifactType: 'app',
    slug: 'crm',
    version: '1.0.0-rc.1',
    bundleSha256: DIGEST_CRM_V1,
    manifestSource: crmManifestV1,
  });
  const crmDescV2 = await fx.signDesc({
    artifactType: 'app',
    slug: 'crm',
    version: '1.0.0-rc.2',
    bundleSha256: DIGEST_CRM_V11,
    manifestSource: crmManifestV2,
  });

  // 1. Legacy SemVer compat range blocks 2.0.0-rc.1 and accepts 1.0.0-rc.1 / 1.0.0-rc.2
  assert.equal(satisfiesSemVerRange('1.0.0-rc.1', '>=1.0.0-rc.1 <2.0.0-0'), true);
  assert.equal(satisfiesSemVerRange('1.0.0-rc.2', '>=1.0.0-rc.1 <2.0.0-0'), true);
  assert.equal(satisfiesSemVerRange('2.0.0-rc.1', '>=1.0.0-rc.1 <2.0.0-0'), false);

  const env: Env = {
    ...fx.env,
    CORE_RELEASE_VERSION: '1.0.0-rc.1',
    CORE_API_VERSION: '1.0.0-rc.1',
    CORE_DASHBOARD_VERSION: '1.0.0-rc.1',
    PLATFORM_CONTROL_PLANE_URL: feedBase,
    PLATFORM_RELEASE_READ_TOKEN: feedReadToken,
    EXECUTOR_DISPATCH_ENABLED: 'true',
    EXECUTOR_DISPATCH_URL: 'https://exec.example.org/v1/dispatch/approved',
    EXECUTOR_DISPATCH_TOKEN: dispatchToken,
    EXECUTOR_AUTH_JWKS_JSON: JSON.stringify({ keys: [{ ...execKp.publicJwk, kid: execKp.kid }] }),
    MANIFEST_SIGNER_AUTH_JWKS_JSON: JSON.stringify({ keys: [{ ...signerKp.publicJwk, kid: signerKp.kid }] }),
    MANIFEST_SIGNER_ISSUER: signerIssuer,
    MANIFEST_SIGNER_PRINCIPAL: signerPrincipal,
    APP_PROVISIONING_POLICY_JSON: JSON.stringify({
      schemaVersion: '1.0.0',
      apps: {
        crm: {
          targetOriginHost: crmHost,
          resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: crmD1 }],
        },
      },
    }),
  };

  // 2. Legacy unsafe endpoints fail closed 503 with zero CRM tables written in Core D1
  const beforeTables = (fx.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name);
  const legInstall = await appsApp.fetch(
    new Request('https://api.example.org/install', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx.ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'crm' }),
    }),
    env
  );
  assert.equal(legInstall.status, 503);
  assert.equal(((await legInstall.json()) as any).error_code, 'LEGACY_APP_INSTALL_DISABLED');
  const legUpdate = await appsApp.fetch(
    new Request('https://api.example.org/update', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx.ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'crm' }),
    }),
    env
  );
  assert.equal(legUpdate.status, 503);
  assert.equal(((await legUpdate.json()) as any).error_code, 'LEGACY_APP_UPDATE_DISABLED');
  const legCoreInstall = await updatesApp.fetch(
    new Request('https://api.example.org/install', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx.ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ shopId: INSTANCE_ID, targetId: 'webbios-core', type: 'core', version: '1.0.0-rc.2' }),
    }),
    env
  );
  assert.equal(legCoreInstall.status, 503);
  assert.equal(((await legCoreInstall.json()) as any).error_code, 'CORE_UPDATE_DISPATCH_DEFERRED');
  const afterTables = (fx.raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as Array<{ name: string }>).map((r) => r.name);
  assert.deepEqual(afterTables, beforeTables);

  // Stub global fetch for authenticated release-feed and dispatch webhook
  let dispatchCalls = 0;
  let dispatchShouldAccept = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    if (u.origin === feedBase) {
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${feedReadToken}`);
      if (u.pathname === '/api/v1/control-plane/channels/core/webbios-core/preview') {
        return Response.json({
          success: true,
          data: {
            version: '1.0.0-rc.2',
            releaseId: 'rel_core_1.0.0-rc.2',
            bundleSha256: DIGEST_CORE_V2,
            descriptorJwt: coreDescRc2,
            availableReleases: [
              { version: '1.0.0-rc.2', releaseId: 'rel_core_1.0.0-rc.2', bundleSha256: DIGEST_CORE_V2, descriptorJwt: coreDescRc2 },
            ],
          },
        });
      }
      if (u.pathname === '/api/v1/control-plane/catalog') {
        return Response.json({
          success: true,
          items: [
            {
              slug: 'crm',
              name: 'CRM Foundation',
              publisher: 'first-party',
              description: 'CRM app',
              version: '1.0.0-rc.2',
              latestVersion: '1.0.0-rc.2',
              status: 'published',
              descriptorJwt: crmDescV2,
              manifestJson: crmManifestV2,
              internalSecretField: 'must-be-stripped',
              availableReleases: [
                { version: '1.0.0-rc.2', releaseId: 'rel_crm_2', bundleSha256: DIGEST_CRM_V11, status: 'published', descriptorJwt: crmDescV2, manifestJson: crmManifestV2 },
                { version: '1.0.0-rc.1', releaseId: 'rel_crm_1', bundleSha256: DIGEST_CRM_V1, status: 'published', descriptorJwt: crmDescV1, manifestJson: crmManifestV1 },
              ],
            },
          ],
        });
      }
    }
    if (u.origin === 'https://exec.example.org' && u.pathname === '/v1/dispatch/approved') {
      dispatchCalls += 1;
      assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${dispatchToken}`);
      return dispatchShouldAccept
        ? new Response(JSON.stringify({ success: true }), { status: 202, headers: { 'x-dispatch-id': `run_test_${dispatchCalls}` } })
        : new Response(JSON.stringify({ success: false }), { status: 503 });
    }
    throw new Error(`Unexpected outbound fetch: ${u.toString()}`);
  }) as typeof fetch;

  try {
    // 3. Marketplace projection strips raw descriptorJwt, manifestJson & unknown upstream fields
    const mktRes = await marketplaceApp.fetch(
      new Request('https://api.example.org/apps?channel=preview', { headers: { Authorization: `Bearer ${fx.ownerJwt}` } }),
      env
    );
    assert.equal(mktRes.status, 200);
    const mktBody = (await mktRes.json()) as { data: Array<Record<string, unknown>> };
    assert.equal(mktBody.data.length, 1);
    assert.equal(mktBody.data[0].slug, 'crm');
    assert.equal(mktBody.data[0].planReady, true);
    assert.equal('descriptorJwt' in mktBody.data[0], false);
    assert.equal('manifestJson' in mktBody.data[0], false);
    assert.equal('internalSecretField' in mktBody.data[0], false);
    assert.deepEqual(mktBody.data[0].availableVersions, ['1.0.0-rc.2', '1.0.0-rc.1']);

    // 4. Cross-origin Origin header rejected 403 CSRF_ORIGIN_MISMATCH
    const csrfRes = await updatesApp.fetch(
      new Request('https://api.example.org/plans/from-catalog', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx.ownerJwt}`, Origin: 'https://evil.example.org', 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'preview', targetVersion: '1.0.0-rc.2' }),
      }),
      env
    );
    assert.equal(csrfRes.status, 403);
    assert.equal(((await csrfRes.json()) as any).error_code, 'CSRF_ORIGIN_MISMATCH');

    const nullOriginRes = await appsApp.fetch(
      new Request('https://api.example.org/plans/from-catalog', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx.ownerJwt}`, Origin: 'null', 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationType: 'install', slug: 'crm', channel: 'preview', targetVersion: '1.0.0-rc.1' }),
      }),
      env
    );
    assert.equal(nullOriginRes.status, 403);

    // 5. Core check exposes ES256-verified availableReleases without descriptorJwt; Core from-catalog creates & approves plan
    const checkRes = await updatesApp.fetch(
      new Request('https://api.example.org/check?channel=preview', { headers: { Authorization: `Bearer ${fx.ownerJwt}` } }),
      env
    );
    assert.equal(checkRes.status, 200);
    const checkJson = (await checkRes.json()) as any;
    assert.equal(checkJson.data.planEligible, true);
    assert.equal(checkJson.data.availableReleases.length, 1);
    assert.equal('descriptorJwt' in checkJson.data.availableReleases[0], false);

    const corePlanRes = await updatesApp.fetch(
      new Request('https://api.example.org/plans/from-catalog', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx.ownerJwt}`, Origin: 'https://admin.example.org', 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'preview', targetVersion: '1.0.0-rc.2' }),
      }),
      env
    );
    assert.equal(corePlanRes.status, 201);
    const corePlan = (await corePlanRes.json()) as any;
    const opId: string = corePlan.data.opId;
    const planHash: string = corePlan.data.planHash;

    // 6. Signer role isolation & pre-claim approved-plan reader
    const signSignerJwt = async (pathname: string, overrides: Record<string, unknown> = {}, key = signerKp, hdrOverrides: Record<string, unknown> = {}) => {
      const now = Math.floor(Date.now() / 1000);
      return signEs256CompactJwt(
        { alg: 'ES256', typ: MANIFEST_SIGNER_ASSERTION_TYP, kid: key.kid, ...hdrOverrides },
        {
          iss: signerIssuer,
          aud: INSTANCE_ID,
          sub: signerPrincipal,
          role: MANIFEST_SIGNER_REQUIRED_ROLE,
          jti: `sj_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
          htm: 'GET',
          htu: pathname,
          iat: now,
          exp: now + 45,
          ...overrides,
        },
        key.privateKey
      );
    };
    const signExecJwt = async (method: string, pathname: string, key = execKp) => {
      const now = Math.floor(Date.now() / 1000);
      return signEs256CompactJwt(
        { alg: 'ES256', typ: EXECUTOR_ASSERTION_TYP, kid: key.kid },
        {
          iss: EXECUTOR_ISSUER,
          aud: INSTANCE_ID,
          sub: 'exec-worker',
          jti: `ej_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`,
          htm: method,
          htu: pathname,
          iat: now,
          exp: now + 45,
        },
        key.privateKey
      );
    };

    const approvedPath = `/operations/${opId}/approved-plan`;
    // Planned (not yet approved) -> 409 OPERATION_NOT_APPROVED
    const preAppRes = await executorApp.fetch(
      new Request(`https://api.example.org${approvedPath}?planHash=${planHash}`, {
        headers: { 'X-WebbiOS-Signer-Assertion': await signSignerJwt(approvedPath) },
      }),
      env
    );
    assert.equal(preAppRes.status, 409);
    assert.equal(((await preAppRes.json()) as any).error_code, 'OPERATION_NOT_APPROVED');

    // Approve plan
    const approveCoreRes = await updatesApp.fetch(
      new Request(`https://api.example.org/plans/${opId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx.ownerJwt}`, Origin: 'https://admin.example.org', 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedPlanHash: planHash }),
      }),
      env
    );
    assert.equal(approveCoreRes.status, 200);

    // Valid signer JWT succeeds once and leaves state = 'approved' (no implicit claim)
    const singleUseJwt = await signSignerJwt(approvedPath);
    const okRead = await executorApp.fetch(
      new Request(`https://api.example.org${approvedPath}?planHash=${planHash}`, {
        headers: { 'X-WebbiOS-Signer-Assertion': singleUseJwt },
      }),
      env
    );
    assert.equal(okRead.status, 200);
    const okReadJson = (await okRead.json()) as any;
    assert.equal(okReadJson.data.state, 'approved');
    assert.equal(okReadJson.data.targetVersion, '1.0.0-rc.2');
    assert.equal(okReadJson.data.expectedOverlayConfigVersion, 2);

    // Replay same jti -> 401 SIGNER_ASSERTION_REPLAYED
    const replayRead = await executorApp.fetch(
      new Request(`https://api.example.org${approvedPath}?planHash=${planHash}`, {
        headers: { 'X-WebbiOS-Signer-Assertion': singleUseJwt },
      }),
      env
    );
    assert.equal(replayRead.status, 401);
    assert.equal(((await replayRead.json()) as any).error_code, 'SIGNER_ASSERTION_REPLAYED');

    // Executor JWT, bearer token, and mixed headers are all rejected 401 on /approved-plan
    assert.equal(
      (await executorApp.fetch(
        new Request(`https://api.example.org${approvedPath}?planHash=${planHash}`, {
          headers: { 'X-WebbiOS-Executor-Assertion': await signExecJwt('GET', approvedPath) },
        }),
        env
      )).status,
      401
    );
    assert.equal(
      (await executorApp.fetch(
        new Request(`https://api.example.org${approvedPath}?planHash=${planHash}`, {
          headers: { Authorization: `Bearer ${EXECUTOR_TOKEN}` },
        }),
        env
      )).status,
      401
    );
    assert.equal(
      (await executorApp.fetch(
        new Request(`https://api.example.org${approvedPath}?planHash=${planHash}`, {
          headers: {
            'X-WebbiOS-Signer-Assertion': await signSignerJwt(approvedPath),
            Authorization: `Bearer ${EXECUTOR_TOKEN}`,
          },
        }),
        env
      )).status,
      401
    );

    // Wrong role / iss / sub / aud / htu rejected 401
    for (const bad of [
      { role: 'executor' },
      { iss: EXECUTOR_ISSUER },
      { sub: 'wrong-principal' },
      { aud: 'wrong-instance' },
      { htu: '/operations/other/approved-plan' },
    ]) {
      const r = await executorApp.fetch(
        new Request(`https://api.example.org${approvedPath}?planHash=${planHash}`, {
          headers: { 'X-WebbiOS-Signer-Assertion': await signSignerJwt(approvedPath, bad) },
        }),
        env
      );
      assert.equal(r.status, 401);
    }

    // Key overlap (same kid OR same (x,y) coordinates under renamed kid) fails closed 503 on BOTH endpoints
    const overlapCoordEnv: Env = {
      ...env,
      MANIFEST_SIGNER_AUTH_JWKS_JSON: JSON.stringify({ keys: [{ ...execKp.publicJwk, kid: 'renamed-kid-99' }] }),
    };
    const overlapSignerRes = await executorApp.fetch(
      new Request(`https://api.example.org${approvedPath}?planHash=${planHash}`, {
        headers: { 'X-WebbiOS-Signer-Assertion': await signSignerJwt(approvedPath) },
      }),
      overlapCoordEnv
    );
    assert.equal(overlapSignerRes.status, 503);
    assert.equal(((await overlapSignerRes.json()) as any).error_code, 'SIGNER_EXECUTOR_KEY_OVERLAP');

    const overlapExecRes = await executorApp.fetch(
      new Request('https://api.example.org/operations', {
        headers: { 'X-WebbiOS-Executor-Assertion': await signExecJwt('GET', '/operations') },
      }),
      overlapCoordEnv
    );
    assert.equal(overlapExecRes.status, 503);
    assert.equal(((await overlapExecRes.json()) as any).error_code, 'SIGNER_EXECUTOR_KEY_OVERLAP');

    // Signer key rejected 401 on EVERY existing executor endpoint (even if masquerading as wb-executor-auth+jwt)
    const executorRoutes: Array<{ method: 'GET' | 'POST'; path: string; body?: Record<string, unknown> }> = [
      { method: 'GET', path: '/operations' },
      { method: 'GET', path: `/operations/${opId}?claimId=cl_1&planHash=${planHash}` },
      { method: 'GET', path: `/operations/${opId}/candidate-observation?claimId=cl_1&planHash=${planHash}` },
      { method: 'POST', path: `/operations/${opId}/claim`, body: { expectedPlanHash: planHash, claimId: 'cl_1', claimNonce: 'cn_1' } },
      { method: 'POST', path: `/operations/${opId}/heartbeat`, body: { claimId: 'cl_1', planHash } },
      { method: 'POST', path: `/operations/${opId}/verifying`, body: { claimId: 'cl_1', planHash } },
      { method: 'POST', path: `/operations/${opId}/receipt`, body: { receiptJwt: 'a.b.c' } },
      { method: 'POST', path: '/apps/crm/client-keys', body: { kid: 'k-1', publicJwk: signerKp.publicJwk } },
    ];
    for (const rt of executorRoutes) {
      const pathnameOnly = rt.path.split('?')[0];
      const forgedExec = await signExecJwt(rt.method, pathnameOnly, signerKp);
      const r = await executorApp.fetch(
        new Request(`https://api.example.org${rt.path}`, {
          method: rt.method,
          headers: {
            'X-WebbiOS-Executor-Assertion': forgedExec,
            'X-WebbiOS-Signer-Assertion': await signSignerJwt(pathnameOnly),
            ...(rt.body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: rt.body ? JSON.stringify(rt.body) : undefined,
        }),
        env
      );
      assert.equal(r.status, 401, `Signer key must be rejected 401 on ${rt.method} ${rt.path}, got ${r.status}`);
    }

    // 7. App from-catalog rejects missing policy (503), unlisted slug (403), caller host/resource injection (400)
    const noPol = await appsApp.fetch(
      new Request('https://api.example.org/plans/from-catalog', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx.ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationType: 'install', slug: 'crm', channel: 'preview', targetVersion: '1.0.0-rc.1' }),
      }),
      { ...env, APP_PROVISIONING_POLICY_JSON: undefined }
    );
    assert.equal(noPol.status, 503);

    const unlisted = await appsApp.fetch(
      new Request('https://api.example.org/plans/from-catalog', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx.ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationType: 'install', slug: 'repair-service', channel: 'preview', targetVersion: '1.0.0-rc.1' }),
      }),
      env
    );
    assert.equal(unlisted.status, 403);

    const injectedField = await appsApp.fetch(
      new Request('https://api.example.org/plans/from-catalog', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx.ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationType: 'install', slug: 'crm', channel: 'preview', targetVersion: '1.0.0-rc.1', targetOriginHost: 'evil.example.org' }),
      }),
      env
    );
    assert.equal(injectedField.status, 400);

    // 8. App from-catalog install plan succeeds with policy-bound host + D1, approve records dispatch failure, redispatch succeeds
    const appPlanRes = await appsApp.fetch(
      new Request('https://api.example.org/plans/from-catalog', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx.ownerJwt}`, Origin: 'https://admin.example.org', 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationType: 'install', slug: 'crm', channel: 'preview', targetVersion: '1.0.0-rc.1' }),
      }),
      env
    );
    assert.equal(appPlanRes.status, 201);
    const appPlan = (await appPlanRes.json()) as any;
    assert.equal(appPlan.data.targetOriginHost, crmHost);

    dispatchShouldAccept = false;
    const appApproveRes = await appsApp.fetch(
      new Request(`https://api.example.org/plans/${appPlan.data.opId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx.ownerJwt}`, Origin: 'https://admin.example.org', 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedPlanHash: appPlan.data.planHash }),
      }),
      env
    );
    assert.equal(appApproveRes.status, 200);
    assert.equal(((await appApproveRes.json()) as any).dispatch.accepted, false);

    dispatchShouldAccept = true;
    const redispRes = await appsApp.fetch(
      new Request(`https://api.example.org/plans/${appPlan.data.opId}/redispatch`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx.ownerJwt}`, Origin: 'https://admin.example.org' },
      }),
      env
    );
    assert.equal(redispRes.status, 200);
    const redispJson = (await redispRes.json()) as any;
    assert.equal(redispJson.dispatch.accepted, true);
    assert.ok(redispJson.dispatch.externalRef);

    // 9. Commit CRM v1.0.0-rc.1, disable, enable, verify check-updates shows 1.0.0-rc.2, uninstall (retain), check-updates?includeUninstalled=true shows reinstall candidate
    const claimCrm = await claimOperationPlan(fx.db, {
      opId: appPlan.data.opId,
      expectedInstanceId: INSTANCE_ID,
      expectedPlanHash: appPlan.data.planHash,
      claimId: 'cl_crm_r14_1',
      claimedBy: 'exec-worker',
      claimNonce: 'cn_crm_r14_1',
      customDomainReady: true,
      coreEnv: env,
      resolvePublisherKey: async (kid) => (kid === fx.publisherKp.kid ? fx.publisherKp.publicJwk : null),
    });
    assert.equal(claimCrm.ok, true);
    const adpCrm = await signOperatorAdapterPlan(
      {
        schemaVersion: '1.0.0',
        planId: 'ap_crm_r14_1',
        slug: 'crm',
        instanceId: INSTANCE_ID,
        originHost: crmHost,
        workerScriptId: 'wb-tdt-app-crm',
        releaseDigest: DIGEST_CRM_V1,
        installationEpoch: 1,
        workersDevDisabled: true,
        previewUrlsDisabled: true,
        approvedBy: 'u_owner',
        approvedAt: Math.floor(Date.now() / 1000),
      },
      fx.adapterKp.kid,
      fx.adapterKp.privateKey
    );
    const rcptCrm = await signOperationReceipt(
      {
        schemaVersion: '1.0.0',
        iss: EXECUTOR_ISSUER,
        aud: INSTANCE_ID,
        opId: appPlan.data.opId,
        planHash: appPlan.data.planHash,
        claimId: 'cl_crm_r14_1',
        receiptNonce: 'rc_crm_r14_1',
        outcome: 'succeeded',
        sideEffectsStarted: true,
        readinessVerified: true,
        readinessCheckedAt: new Date().toISOString(),
        deploymentId: 'dep_crm_r14_1',
        observedAppVersion: '1.0.0-rc.1',
        observedAppDigest: DIGEST_CRM_V1,
        signedAdapterPlanJwt: adpCrm,
        provisionedResources: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: crmD1 }],
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 300,
      },
      fx.adapterKp.kid,
      fx.adapterKp.privateKey
    );
    assert.equal(
      (await commitOperationReceipt(fx.db, {
        opId: appPlan.data.opId,
        expectedIssuer: EXECUTOR_ISSUER,
        expectedInstanceId: INSTANCE_ID,
        receiptJwt: rcptCrm,
        allowedZoneSuffix: '.example.org',
        resolvePublisherKey: async (kid) => (kid === fx.publisherKp.kid ? fx.publisherKp.publicJwk : null),
        resolveAdapterKey: async (kid) => (kid === fx.adapterKp.kid ? fx.adapterKp.publicJwk : null),
      })).ok,
      true
    );

    const updChk = await appsApp.fetch(
      new Request('https://api.example.org/check-updates?channel=preview', { headers: { Authorization: `Bearer ${fx.ownerJwt}` } }),
      env
    );
    assert.equal(updChk.status, 200);
    const updChkJson = (await updChk.json()) as any;
    assert.equal(updChkJson.data[0].slug, 'crm');
    assert.equal(updChkJson.data[0].candidateVersion, '1.0.0-rc.2');

    // Disable -> Enable -> Uninstall (retain D1) -> check-updates?includeUninstalled=true
    assert.equal(
      (await appsApp.fetch(
        new Request('https://api.example.org/crm/disable', {
          method: 'POST',
          headers: { Authorization: `Bearer ${fx.ownerJwt}`, Origin: 'https://admin.example.org' },
        }),
        env
      )).status,
      200
    );
    assert.equal(
      (await appsApp.fetch(
        new Request('https://api.example.org/crm/enable', {
          method: 'POST',
          headers: { Authorization: `Bearer ${fx.ownerJwt}`, Origin: 'https://admin.example.org' },
        }),
        env
      )).status,
      200
    );
    assert.equal(
      (await appsApp.fetch(
        new Request('https://api.example.org/crm', {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${fx.ownerJwt}`, Origin: 'https://admin.example.org' },
        }),
        env
      )).status,
      200
    );
    const retainedRow = fx.raw.prepare(`SELECT status, physical_ref FROM wb_local_resources WHERE slug = 'crm' AND logical_name = 'primary_db'`).get() as any;
    assert.equal(retainedRow.status, 'retained');
    assert.equal(retainedRow.physical_ref, crmD1);

    const reinstChk = await appsApp.fetch(
      new Request('https://api.example.org/check-updates?channel=preview&includeUninstalled=true', {
        headers: { Authorization: `Bearer ${fx.ownerJwt}` },
      }),
      env
    );
    assert.equal(reinstChk.status, 200);
    const reinstChkJson = (await reinstChk.json()) as any;
    assert.equal(reinstChkJson.reinstallCandidates[0].slug, 'crm');
    assert.equal(reinstChkJson.reinstallCandidates[0].candidateVersion, '1.0.0-rc.2');

    // Create reinstall plan via from-catalog preserving the same policy-bound retained D1
    const reinstPlanRes = await appsApp.fetch(
      new Request('https://api.example.org/plans/from-catalog', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fx.ownerJwt}`, Origin: 'https://admin.example.org', 'Content-Type': 'application/json' },
        body: JSON.stringify({ operationType: 'reinstall', slug: 'crm', channel: 'preview', targetVersion: '1.0.0-rc.2' }),
      }),
      env
    );
    assert.equal(reinstPlanRes.status, 201);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ============================================================================
// WP-TDT-02 (Option M1): Additive Idempotent Core System Menu Bootstrap Tests
// ============================================================================

test('WP-TDT-02 M1-1: Authorized human Owner GET /menus seeds exact 22 system nodes, is idempotent on repeat/concurrent calls, and preserves unrelated tables', async () => {
  const fx = await setupFixture();
  const nowSec = Math.floor(Date.now() / 1000);
  // Seed an existing installed app & setting to prove zero unrelated mutations
  fx.raw.prepare(`INSERT OR REPLACE INTO wb_settings (key, value, group_name) VALUES ('site.name', '"Test Site"', 'site')`).run();
  fx.raw.prepare(`INSERT INTO wb_local_installations (slug, release_id, desired_version, observed_version, desired_digest, observed_digest, status, revocation_epoch, manifest_json, routes_allowlist_json, dependencies_json, asset_integrity_json) VALUES ('crm', 'rel_crm_1.0.0-rc.2', '1.0.0-rc.2', '1.0.0-rc.2', ?, ?, 'active', 4, '{"identity":{"name":"WebbiOS AI CRM"}}', '[]', '[]', '{}')`).run(DIGEST_CRM_V12, DIGEST_CRM_V12);

  assert.equal((fx.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_menus`).get() as any).cnt, 0);

  // Concurrent Owner GET calls must race-safely yield exact 22 nodes with 0 duplicates
  const [r1, r2] = await Promise.all([
    menusApp.fetch(new Request('https://api.example.org/', { headers: { Authorization: `Bearer ${fx.ownerJwt}` } }), fx.env),
    menusApp.fetch(new Request('https://api.example.org/', { headers: { Authorization: `Bearer ${fx.ownerJwt}` } }), fx.env),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const body1: any = await r1.json();
  assert.ok(Array.isArray(body1.data) && body1.data.length === 5); // Dashboard + 4 top-level categories

  const dbRows = fx.raw.prepare(`SELECT id, parent_id, label, path, is_system, is_category, permission_slug, translations FROM wb_menus`).all() as any[];
  assert.equal(dbRows.length, CORE_SYSTEM_MENUS.length);
  assert.equal(dbRows.length, 22);
  assert.equal(dbRows.filter((r) => r.is_system === 1).length, 22);
  assert.equal(dbRows.filter((r) => r.is_category === 1).length, 3);

  // Verify bilingual translations & exact parent graph
  const updatesRow = dbRows.find((r) => r.id === 'sys_menu_updates');
  assert.ok(updatesRow);
  assert.equal(updatesRow.parent_id, 'sys_menu_cat_webbios');
  assert.equal(updatesRow.path, '/webbios/updates');
  const updatesTrans = JSON.parse(updatesRow.translations);
  assert.equal(updatesTrans.vi, 'Cập nhật');
  assert.equal(updatesTrans.en, 'Updates');

  // Steady-state repeat call performs ZERO INSERT/UPDATE/DELETE writes
  const sqlBeforeRepeat = fx.executedSql.length;
  const r3 = await menusApp.fetch(new Request('https://api.example.org/', { headers: { Authorization: `Bearer ${fx.ownerJwt}` } }), fx.env);
  assert.equal(r3.status, 200);
  const repeatWrites = fx.executedSql.slice(sqlBeforeRepeat).filter((s) => /^\s*(INSERT|UPDATE|DELETE)/i.test(s));
  assert.equal(repeatWrites.length, 0);

  // Unrelated tables untouched
  assert.equal((fx.raw.prepare(`SELECT value FROM wb_settings WHERE key='site.name'`).get() as any).value, '"Test Site"');
  const crmRow = fx.raw.prepare(`SELECT observed_version, revocation_epoch, status FROM wb_local_installations WHERE slug='crm'`).get() as any;
  assert.equal(crmRow.observed_version, '1.0.0-rc.2');
  assert.equal(crmRow.revocation_epoch, 4);
  assert.equal(crmRow.status, 'active');

  // Staff with single permission sees only permitted / null-permission menus (RBAC preserved)
  fx.raw.prepare(`INSERT INTO wb_users (id, email, password_hash, first_name, last_name, role_id, status) VALUES ('u_staff_menu', 'staff-menu@example.org', 'h', 'S', 'M', 'r_staff', 'active')`).run();
  fx.raw.prepare(`INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at) VALUES ('sid_staff_menu', 'u_staff_menu', 'rt_sm', '2099-01-01T00:00:00.000Z')`).run();
  fx.raw.prepare(`INSERT OR IGNORE INTO wb_permissions (id, name, slug, group_name) VALUES ('p_dash', 'View dash', 'dashboard:view', 'dashboard')`).run();
  fx.raw.prepare(`INSERT OR IGNORE INTO wb_role_permissions (role_id, permission_id) VALUES ('r_staff', 'p_dash')`).run();
  const staffJwt = await sign({ sub: 'u_staff_menu', sid: 'sid_staff_menu', role: 'staff', exp: nowSec + 3600 }, JWT_SECRET);
  const rStaff = await menusApp.fetch(new Request('https://api.example.org/', { headers: { Authorization: `Bearer ${staffJwt}` } }), fx.env);
  assert.equal(rStaff.status, 200);
  const staffBody: any = await rStaff.json();
  const flatPaths: string[] = [];
  const collect = (nodes: any[]) => { for (const n of nodes) { if (n.path) flatPaths.push(n.path); if (n.children) collect(n.children); } };
  collect(staffBody.data);
  assert.ok(flatPaths.includes('/'));
  assert.ok(!flatPaths.includes('/users'));
});

test('WP-TDT-02 M1-2: Unauthenticated, non-owner (staff/admin), API key, missing user, or downgraded DB role NEVER triggers writes', async () => {
  const fx = await setupFixture();
  const nowSec = Math.floor(Date.now() / 1000);
  fx.raw.prepare(`INSERT OR IGNORE INTO wb_roles (id, name, slug, is_system) VALUES ('r_admin_m', 'Admin', 'admin', 1)`).run();
  fx.raw.prepare(`INSERT INTO wb_users (id, email, password_hash, first_name, last_name, role_id, status) VALUES ('u_staff_ro', 'staff-ro@example.org', 'h', 'S', 'R', 'r_staff', 'active')`).run();
  fx.raw.prepare(`INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at) VALUES ('sid_staff_ro', 'u_staff_ro', 'rt_sro', '2099-01-01T00:00:00.000Z')`).run();
  fx.raw.prepare(`INSERT INTO wb_users (id, email, password_hash, first_name, last_name, role_id, status) VALUES ('u_admin_ro', 'admin-ro@example.org', 'h', 'A', 'R', 'r_admin_m', 'active')`).run();
  fx.raw.prepare(`INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at) VALUES ('sid_admin_ro', 'u_admin_ro', 'rt_aro', '2099-01-01T00:00:00.000Z')`).run();

  // 1. Unauthenticated -> 401, 0 rows
  const rUnauth = await menusApp.fetch(new Request('https://api.example.org/'), fx.env);
  assert.equal(rUnauth.status, 401);

  // 2. Staff -> 200, 0 writes
  const staffJwt = await sign({ sub: 'u_staff_ro', sid: 'sid_staff_ro', role: 'staff', exp: nowSec + 3600 }, JWT_SECRET);
  const rStaff = await menusApp.fetch(new Request('https://api.example.org/', { headers: { Authorization: `Bearer ${staffJwt}` } }), fx.env);
  assert.equal(rStaff.status, 200);

  // 3. Admin (non-owner) -> 200, 0 writes
  const adminJwt = await sign({ sub: 'u_admin_ro', sid: 'sid_admin_ro', role: 'admin', exp: nowSec + 3600 }, JWT_SECRET);
  const rAdmin = await menusApp.fetch(new Request('https://api.example.org/', { headers: { Authorization: `Bearer ${adminJwt}` } }), fx.env);
  assert.equal(rAdmin.status, 200);

  // 4. Stale JWT claiming role='owner' for a user whose DB role is actually 'staff' -> 0 writes!
  const spoofedRoleJwt = await sign({ sub: 'u_staff_ro', sid: 'sid_staff_ro', role: 'owner', exp: nowSec + 3600 }, JWT_SECRET);
  const rDowngraded = await menusApp.fetch(new Request('https://api.example.org/', { headers: { Authorization: `Bearer ${spoofedRoleJwt}` } }), fx.env);
  assert.equal(rDowngraded.status, 200);

  // 5. API Key -> 0 writes (existing menus.ts fails closed 401 on non-user api_key principal, 0 DB writes)
  const menuApiKey = 'wb_sk_test_menus_readonly_key_123456';
  const keyHash = await sha256Hex(menuApiKey);
  fx.raw.prepare(`INSERT INTO wb_api_keys (id, name, secret_prefix, secret_hash, created_by, scopes, status) VALUES ('ak_menu_1', 'Test Key', 'wb_sk_te', ?, 'u_owner', '["menus:view"]', 'active')`).run(keyHash);
  const rApiKey = await menusApp.fetch(new Request('https://api.example.org/', { headers: { Authorization: `Bearer ${menuApiKey}` } }), fx.env);
  assert.equal(rApiKey.status, 401);

  // 6. Missing DB user -> 401, 0 writes
  const ghostJwt = await sign({ sub: 'u_missing_ghost', sid: 'sid_ghost', role: 'owner', exp: nowSec + 3600 }, JWT_SECRET);
  const rGhost = await menusApp.fetch(new Request('https://api.example.org/', { headers: { Authorization: `Bearer ${ghostJwt}` } }), fx.env);
  assert.equal(rGhost.status, 401);

  assert.equal((fx.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_menus`).get() as any).cnt, 0);
});

test('WP-TDT-02 M1-3: Complete legacy random-ULID tree preserved with 0 writes; custom menus preserved alongside seed; partial/conflict fails closed; failed batch retries cleanly', async () => {
  // A. Complete legacy random-ULID tree with customized label/visibility -> 0 writes, 100% preserved
  const fxLegacy = await setupFixture();
  const idMap = new Map<string, string>();
  for (let i = 0; i < CORE_SYSTEM_MENUS.length; i++) {
    idMap.set(CORE_SYSTEM_MENUS[i].id, `01LEGACYULID00000000000${String(i).padStart(2, '0')}`);
  }
  for (const node of CORE_SYSTEM_MENUS) {
    const legId = idMap.get(node.id)!;
    const legParent = node.parentId ? idMap.get(node.parentId)! : null;
    const customLabel = node.id === 'sys_menu_dashboard' ? 'Custom Home Label' : node.labelVi;
    fxLegacy.raw.prepare(
      `INSERT INTO wb_menus (id, label, icon, path, parent_id, permission_slug, position, is_visible, is_system, is_category, translations) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?)`
    ).run(legId, customLabel, node.icon, node.path, legParent, node.permissionSlug, node.position, node.isCategory, JSON.stringify({ vi: customLabel, en: node.labelEn, isCategory: node.isCategory === 1 }));
  }
  const sqlBeforeLegacy = fxLegacy.executedSql.length;
  const legacyRes = await ensureCoreSystemMenus(fxLegacy.db, 'u_owner');
  assert.equal(legacyRes.action, 'noop_complete');
  assert.equal(legacyRes.inserted, 0);
  assert.equal(fxLegacy.executedSql.slice(sqlBeforeLegacy).filter((s) => /^\s*(INSERT|UPDATE|DELETE)/i.test(s)).length, 0);
  assert.equal((fxLegacy.raw.prepare(`SELECT label FROM wb_menus WHERE path='/'`).get() as any).label, 'Custom Home Label');

  // B. Empty system tree + non-conflicting custom menu -> seeds 22 system nodes + preserves custom menu
  const fxCustom = await setupFixture();
  fxCustom.raw.prepare(`INSERT INTO wb_menus (id, label, path, position, is_visible, is_system, is_category) VALUES ('custom_01', 'My Custom Link', '/custom/page', 99, 1, 0, 0)`).run();
  const customRes = await ensureCoreSystemMenus(fxCustom.db, 'u_owner');
  assert.equal(customRes.action, 'seeded');
  assert.equal(customRes.inserted, 22);
  assert.equal((fxCustom.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_menus`).get() as any).cnt, 23);
  assert.equal((fxCustom.raw.prepare(`SELECT label FROM wb_menus WHERE id='custom_01'`).get() as any).label, 'My Custom Link');

  // C. Partial system tree (3 of 24) -> FAIL CLOSED, 0 writes
  const fxPartial = await setupFixture();
  for (const node of CORE_SYSTEM_MENUS.slice(0, 3)) {
    fxPartial.raw.prepare(`INSERT INTO wb_menus (id, label, path, parent_id, position, is_visible, is_system, is_category) VALUES (?, ?, ?, ?, ?, 1, 1, ?)`).run(node.id, node.labelVi, node.path, node.parentId, node.position, node.isCategory);
  }
  const partialRes = await ensureCoreSystemMenus(fxPartial.db, 'u_owner');
  assert.equal(partialRes.action, 'fail_closed');
  assert.equal(partialRes.reason, 'PARTIAL_OR_AMBIGUOUS_SYSTEM_MENU_TREE');
  assert.equal((fxPartial.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_menus`).get() as any).cnt, 3);

  // D. Reserved ID collision by custom row -> FAIL CLOSED, 0 writes
  const fxConflict = await setupFixture();
  fxConflict.raw.prepare(`INSERT INTO wb_menus (id, label, path, position, is_visible, is_system, is_category) VALUES ('sys_menu_dashboard', 'Collision', '/other', 1, 1, 0, 0)`).run();
  const conflictRes = await ensureCoreSystemMenus(fxConflict.db, 'u_owner');
  assert.equal(conflictRes.action, 'fail_closed');
  assert.match(conflictRes.reason, /^RESERVED_SYSTEM_MENU_ID_CONFLICT:/);
  assert.equal((fxConflict.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_menus`).get() as any).cnt, 1);

  // E. Failed atomic INSERT statement rollback does NOT mask failure; subsequent retry succeeds cleanly
  const fxRetry = await setupFixture();
  let failOnce = true;
  const flakyDb = new Proxy(fxRetry.db, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (/INSERT INTO wb_menus/i.test(sql) && failOnce) {
            return new Proxy(stmt, {
              get(sTarget, sProp, sReceiver) {
                if (sProp === 'bind') {
                  return (...args: unknown[]) => {
                    const bound = sTarget.bind(...args);
                    return new Proxy(bound, {
                      get(bTarget, bProp, bReceiver) {
                        if (bProp === 'run') {
                          return async () => {
                            if (failOnce) {
                              failOnce = false;
                              throw new Error('SIMULATED_TRANSIENT_D1_STATEMENT_ERROR');
                            }
                            return bTarget.run();
                          };
                        }
                        return Reflect.get(bTarget, bProp, bReceiver);
                      },
                    });
                  };
                }
                return Reflect.get(sTarget, sProp, sReceiver);
              },
            });
          }
          return stmt;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const flakyEnv: Env = { ...fxRetry.env, DB: flakyDb };
  const firstGet = await menusApp.fetch(new Request('https://api.example.org/', { headers: { Authorization: `Bearer ${fxRetry.ownerJwt}` } }), flakyEnv);
  assert.equal(firstGet.status, 200);
  assert.equal((fxRetry.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_menus`).get() as any).cnt, 0);
  const retryGet = await menusApp.fetch(new Request('https://api.example.org/', { headers: { Authorization: `Bearer ${fxRetry.ownerJwt}` } }), flakyEnv);
  assert.equal(retryGet.status, 200);
  assert.equal((fxRetry.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_menus`).get() as any).cnt, 22);
});

test('WP-TDT-02 M1-4 (IR-TDT02-M1-01 P1 Regression): Intervening conflicting writer (reserved parent ID, app-owned reserved path, partial system row, or concurrent owner downgrade) between SELECT and atomic INSERT commits ZERO bootstrap rows', async () => {
  const makeInterveningDb = (fx: Awaited<ReturnType<typeof setupFixture>>, injectBeforeInsert: () => void) => {
    let injected = false;
    return new Proxy(fx.db, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (/INSERT INTO wb_menus/i.test(sql) && !injected) {
              injected = true;
              injectBeforeInsert();
            }
            return target.prepare(sql);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  };

  // Case 1: Intervening custom row with reserved parent ID `sys_menu_cat_system` (exact IR-TDT02-M1-01 reproducer!)
  const fx1 = await setupFixture();
  const db1 = makeInterveningDb(fx1, () => {
    fx1.raw.prepare(`INSERT INTO wb_menus (id, label, path, position, is_visible, is_system, is_category) VALUES ('sys_menu_cat_system', 'Intervening Custom', '/custom-system', 1, 1, 0, 0)`).run();
  });
  const res1 = await ensureCoreSystemMenus(db1, 'u_owner');
  assert.equal(res1.action, 'fail_closed');
  assert.equal(res1.inserted, 0);
  assert.equal(res1.reason, 'ATOMIC_GUARD_REJECTED_CONCURRENT_CONFLICT_OR_REVOCATION');
  const rows1 = fx1.raw.prepare(`SELECT id, is_system FROM wb_menus`).all() as any[];
  assert.equal(rows1.length, 1);
  assert.equal(rows1[0].id, 'sys_menu_cat_system');
  assert.equal(rows1[0].is_system, 0);

  // Case 2: Intervening app-owned row occupying reserved Core path `/apps/store`
  const fx2 = await setupFixture();
  const db2 = makeInterveningDb(fx2, () => {
    fx2.raw.prepare(`INSERT INTO wb_menus (id, label, path, app_slug, position, is_visible, is_system, is_category) VALUES ('app_crm_conflict', 'App Conflict', '/apps/store', 'crm', 1, 1, 0, 0)`).run();
  });
  const res2 = await ensureCoreSystemMenus(db2, 'u_owner');
  assert.equal(res2.action, 'fail_closed');
  assert.equal(res2.inserted, 0);
  const rows2 = fx2.raw.prepare(`SELECT id, is_system FROM wb_menus`).all() as any[];
  assert.equal(rows2.length, 1);
  assert.equal(rows2[0].id, 'app_crm_conflict');

  // Case 3: Intervening partial system row (`is_system = 1`)
  const fx3 = await setupFixture();
  const db3 = makeInterveningDb(fx3, () => {
    fx3.raw.prepare(`INSERT INTO wb_menus (id, label, path, position, is_visible, is_system, is_category) VALUES ('legacy_partial_1', 'Partial', '/', 1, 1, 1, 0)`).run();
  });
  const res3 = await ensureCoreSystemMenus(db3, 'u_owner');
  assert.equal(res3.action, 'fail_closed');
  assert.equal(res3.inserted, 0);
  const rows3 = fx3.raw.prepare(`SELECT id FROM wb_menus`).all() as any[];
  assert.equal(rows3.length, 1);
  assert.equal(rows3[0].id, 'legacy_partial_1');

  // Case 4: Concurrent Owner role downgrade between SELECT and atomic INSERT -> 0 rows inserted!
  const fx4 = await setupFixture();
  const db4 = makeInterveningDb(fx4, () => {
    fx4.raw.prepare(`UPDATE wb_users SET role_id = 'r_staff' WHERE id = 'u_owner'`).run();
  });
  const res4 = await ensureCoreSystemMenus(db4, 'u_owner');
  assert.equal(res4.action, 'fail_closed');
  assert.equal(res4.inserted, 0);
  assert.equal((fx4.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_menus`).get() as any).cnt, 0);
});

test('WB-LIFECYCLE-UX-01 R3 Option A: authoritative materialPreview & materialSummary parity, legacy incomplete fail-closed, zero raw descriptor/physicalRef leak, and rc.2 backward compatibility', async () => {
  const fx = await setupFixture();
  const feedBase = 'https://feed.example.org';
  const feedReadToken = 'wb_feed_read_r3_test_token_1234567890';
  const crmHost = 'crm.example.org';
  const crmSecretD1Uuid = 'd1-phys-uuid-private-should-never-leak-9999';
  const mig0001Sha = '1f5df4bd5421573c4f4ac73e71566c6cd3000986f363e51f7e730bfb5a903d69';
  const overlayDigestV1 = 'e'.repeat(64);

  const crmManifestRc3 = JSON.stringify(
    makeAppManifestV2({
      slug: 'crm',
      name: 'WebbiOS AI CRM',
      version: '1.0.0-rc.3',
      coreRange: '>=1.0.0-rc.1 <2.0.0-0',
      resources: { d1: { logicalName: 'primary_db', required: true }, r2: [], kv: [], queues: [] },
    })
  );

  const coreDescRc3 = await fx.signDesc({
    artifactType: 'core',
    slug: 'webbios-core',
    version: '1.0.0-rc.3',
    bundleSha256: DIGEST_CORE_V2,
    apiDigest: DIGEST_API_V2,
    dashboardDigest: DIGEST_DASH_V2,
    migrationsDigests: [],
  });
  const crmDescRc3 = await fx.signDesc({
    artifactType: 'app',
    slug: 'crm',
    version: '1.0.0-rc.3',
    bundleSha256: DIGEST_CRM_V11,
    manifestSource: crmManifestRc3,
    migrationsDigests: [{ id: '0001_init', sha256: mig0001Sha }],
  });

  const env: Env = {
    ...fx.env,
    CORE_INSTANCE_ID: 'inst-r3-opt-a',
    CORE_DOMAIN_MODE: 'custom_domain',
    CORE_DOMAIN_READINESS: 'verified',
    CORE_ADMIN_ORIGIN: 'https://admin.example.org',
    CORE_API_ORIGIN: 'https://api.example.org',
    GATEWAY_ALLOWED_ZONE_SUFFIX: 'example.org',
    CORE_RELEASE_VERSION: '1.0.0-rc.2',
    CORE_API_VERSION: '1.0.0-rc.2',
    CORE_DASHBOARD_VERSION: '1.0.0-rc.2',
    CORE_API_RELEASE_DIGEST: DIGEST_API_V1,
    CORE_DASHBOARD_RELEASE_DIGEST: DIGEST_DASH_V1,
    CORE_OVERLAY_CONFIG_VERSION: '2',
    CORE_OVERLAY_DIGEST: overlayDigestV1,
    PLATFORM_CONTROL_PLANE_URL: feedBase,
    PLATFORM_RELEASE_READ_TOKEN: feedReadToken,
    APP_PROVISIONING_POLICY_JSON: JSON.stringify({
      schemaVersion: '1.0.0',
      apps: {
        crm: {
          targetOriginHost: crmHost,
          resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: crmSecretD1Uuid }],
        },
      },
    }),
  };

  // Seed aligned rc.2 Core state
  fx.raw
    .prepare(`INSERT OR REPLACE INTO wb_settings (key, value, updated_at) VALUES (?1, ?2, ?3)`)
    .run(
      'core_observed_state',
      JSON.stringify({
        coreReleaseVersion: '1.0.0-rc.2',
        apiVersion: '1.0.0-rc.2',
        apiReleaseDigest: DIGEST_API_V1,
        dashboardVersion: '1.0.0-rc.2',
        dashboardReleaseDigest: DIGEST_DASH_V1,
        overlayConfigVersion: 2,
        overlayDigest: overlayDigestV1,
        source: 'receipt_verified',
        versionState: 'aligned',
      }),
      '2026-12-14T12:00:00Z'
    );

  // Seed a legacy pre-R3 journal row (no materialMetadata) to verify legacy plans are NEVER treated as empty effects
  fx.raw
    .prepare(
      `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
       VALUES ('op_legacy_pre_r3', 'inst-r3-opt-a:global', 'core_update', 'webbios-core', ?1, 'planned', ?2, '2026-12-14T11:00:00Z', '2026-12-14T11:00:00Z')`
    )
    .run(
      'a'.repeat(64),
      JSON.stringify({
        envelopeVersion: '1.0.0',
        plan: {
          schemaVersion: '1.0.0',
          opId: 'op_legacy_pre_r3',
          artifactType: 'core',
          targetSlug: 'webbios-core',
          targetReleaseId: 'rel_legacy',
          targetVersion: '1.0.0-rc.2',
          targetDigest: 'd'.repeat(64),
          createdBySub: 'u_owner',
          expiresAt: '2026-12-14T14:00:00Z',
        },
        steps: [],
      })
    );

  const origFetch = globalThis.fetch;
  let tamperCatalogManifest = false;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/api/v1/control-plane/channels/core/webbios-core/preview')) {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            version: '1.0.0-rc.3',
            releaseId: 'rel_webbios-core_1.0.0-rc.3',
            bundleSha256: DIGEST_CORE_V2,
            descriptorJwt: coreDescRc3,
            availableReleases: [
              {
                version: '1.0.0-rc.3',
                releaseId: 'rel_webbios-core_1.0.0-rc.3',
                bundleSha256: DIGEST_CORE_V2,
                descriptorJwt: coreDescRc3,
              },
            ],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/api/v1/control-plane/catalog?artifactType=app')) {
      return new Response(
        JSON.stringify({
          success: true,
          items: [
            {
              slug: 'crm',
              name: 'WebbiOS AI CRM',
              version: '1.0.0-rc.3',
              latestVersion: '1.0.0-rc.3',
              status: 'published',
              releaseId: 'rel_crm_1.0.0-rc.3',
              bundleSha256: DIGEST_CRM_V11,
              descriptorJwt: crmDescRc3,
              manifestJson: tamperCatalogManifest ? '{"tampered":true}' : crmManifestRc3,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected external fetch in R3 Option A test: ${url}`);
  }) as typeof fetch;

  try {
    const ownerHeaders = {
      Authorization: `Bearer ${fx.ownerJwt}`,
      Origin: 'https://admin.example.org',
      'Content-Type': 'application/json',
    };

    // 1. Core GET /updates/check returns complete materialPreview + backward-compatible rc.2 fields
    const chkRes = await updatesApp.fetch(
      new Request('https://api.example.org/check?channel=preview', { headers: ownerHeaders }),
      env
    );
    assert.equal(chkRes.status, 200);
    const chkJson = (await chkRes.json()) as any;
    assert.equal(chkJson.success, true);
    assert.equal(chkJson.data.candidateVersion, '1.0.0-rc.3');
    assert.equal(chkJson.data.planEligible, true);
    assert.equal(chkJson.data.materialPreview.complete, true);
    assert.equal(chkJson.data.materialPreview.targetDigest, DIGEST_CORE_V2);
    assert.equal(chkJson.data.materialPreview.coreApiReleaseDigest, DIGEST_API_V2);
    assert.equal(chkJson.data.materialPreview.coreDashboardReleaseDigest, DIGEST_DASH_V2);
    assert.equal(chkJson.data.materialPreview.expectedOverlayConfigVersion, 3);
    assert.deepEqual(chkJson.data.materialPreview.migrations, []);
    assert.equal(chkJson.data.materialPreview.resourceDiff.length, 3);
    assert.equal(JSON.stringify(chkJson).includes(coreDescRc3), false, 'Must never expose raw descriptorJwt');

    // 2. Core POST /updates/plans/from-catalog returns exact matching materialSummary
    const corePlanRes = await updatesApp.fetch(
      new Request('https://api.example.org/plans/from-catalog', {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ channel: 'preview', targetVersion: '1.0.0-rc.3' }),
      }),
      env
    );
    assert.equal(corePlanRes.status, 201);
    const corePlanJson = (await corePlanRes.json()) as any;
    assert.equal(corePlanJson.data.materialSummary.complete, true);
    assert.deepEqual(corePlanJson.data.materialSummary, chkJson.data.materialPreview);
    assert.equal(JSON.stringify(corePlanJson).includes(coreDescRc3), false);

    // 3. GET /updates/operations exposes complete materialSummary for R3 plan AND fail-closed incomplete for legacy plan!
    const opsRes = await updatesApp.fetch(
      new Request('https://api.example.org/operations', { headers: ownerHeaders }),
      env
    );
    assert.equal(opsRes.status, 200);
    const opsJson = (await opsRes.json()) as any;
    const legacyRow = opsJson.data.find((o: any) => o.opId === 'op_legacy_pre_r3');
    assert.ok(legacyRow);
    assert.equal(legacyRow.materialSummary.complete, false);
    assert.equal(legacyRow.materialSummary.reason, 'LEGACY_PLAN_MATERIAL_UNAVAILABLE');
    assert.equal(legacyRow.materialSummary.migrations, null, 'Legacy incomplete plan MUST NOT coerce migrations to []');
    assert.equal(legacyRow.materialSummary.resourceDiff, null);
    assert.equal(legacyRow.materialSummary.compatibilityReport, null);

    // 4. App Marketplace GET /marketplace/apps returns complete ES256-verified materialPreview with zero secret/physicalRef leak
    const mktRes = await marketplaceApp.fetch(
      new Request('https://api.example.org/apps?channel=preview', { headers: ownerHeaders }),
      env
    );
    assert.equal(mktRes.status, 200);
    const mktJson = (await mktRes.json()) as any;
    const crmStore = mktJson.data.find((i: any) => i.slug === 'crm');
    assert.ok(crmStore);
    assert.equal(crmStore.planReady, true);
    assert.equal(crmStore.materialPreview.complete, true);
    assert.equal(crmStore.materialPreview.targetDigest, DIGEST_CRM_V11);
    assert.equal(crmStore.materialPreview.targetOriginHost, crmHost);
    assert.deepEqual(crmStore.materialPreview.migrations, [{ id: '0001_init', sha256: mig0001Sha }]);
    assert.equal(crmStore.materialPreview.compatibilityReport.allCompatible, true);
    assert.equal(JSON.stringify(mktJson).includes(crmSecretD1Uuid), false, 'Must NEVER expose raw D1 physicalRef UUID');
    assert.equal(JSON.stringify(mktJson).includes(crmDescRc3), false, 'Must NEVER expose raw descriptorJwt');
    assert.equal(JSON.stringify(mktJson).includes(crmManifestRc3), false, 'Must NEVER expose raw manifestJson');

    // 5. App POST /apps/plans/from-catalog (install) produces materialSummary 100% identical to marketplace materialPreview!
    const appPlanRes = await appsApp.fetch(
      new Request('https://api.example.org/plans/from-catalog', {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ operationType: 'install', slug: 'crm', channel: 'preview', targetVersion: '1.0.0-rc.3' }),
      }),
      env
    );
    assert.equal(appPlanRes.status, 201);
    const appPlanJson = (await appPlanRes.json()) as any;
    assert.equal(appPlanJson.data.materialSummary.complete, true);
    assert.deepEqual(appPlanJson.data.materialSummary, crmStore.materialPreview);
    assert.equal(JSON.stringify(appPlanJson).includes(crmSecretD1Uuid), false);

    // 6. App Update parity: seed installed crm@1.0.0-rc.2 -> GET /apps/check-updates materialPreview === POST /apps/plans/from-catalog (update) materialSummary
    fx.raw
      .prepare(
        `INSERT INTO wb_local_installations
          (slug, release_id, desired_version, observed_version, desired_digest, observed_digest, status, revocation_epoch, manifest_json, created_at, updated_at)
         VALUES ('crm', 'rel_crm_1.0.0-rc.2', '1.0.0-rc.2', '1.0.0-rc.2', ?1, ?1, 'active', 1, ?2, '2026-12-14T11:30:00Z', '2026-12-14T11:30:00Z')`
      )
      .run(DIGEST_CRM_V1, crmManifestRc3);
    fx.raw
      .prepare(
        `INSERT INTO wb_local_resources
          (id, slug, logical_name, resource_type, physical_ref, retention_policy, status, created_at, updated_at)
         VALUES ('res_crm_db_1', 'crm', 'primary_db', 'd1', ?1, 'retain', 'active', '2026-12-14T11:30:00Z', '2026-12-14T11:30:00Z')`
      )
      .run(crmSecretD1Uuid);

    const appChkRes = await appsApp.fetch(
      new Request('https://api.example.org/check-updates?channel=preview', { headers: ownerHeaders }),
      env
    );
    assert.equal(appChkRes.status, 200);
    const appChkJson = (await appChkRes.json()) as any;
    const crmUpd = appChkJson.data.find((u: any) => u.slug === 'crm');
    assert.ok(crmUpd);
    assert.equal(crmUpd.materialPreview.complete, true);
    assert.equal(crmUpd.materialPreview.targetDigest, DIGEST_CRM_V11);
    assert.equal(JSON.stringify(appChkJson).includes(crmSecretD1Uuid), false, 'check-updates must NEVER leak physicalRef UUID');

    const appUpdPlanRes = await appsApp.fetch(
      new Request('https://api.example.org/plans/from-catalog', {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ operationType: 'update', slug: 'crm', channel: 'preview', targetVersion: '1.0.0-rc.3' }),
      }),
      env
    );
    assert.equal(appUpdPlanRes.status, 201);
    const appUpdPlanJson = (await appUpdPlanRes.json()) as any;
    assert.equal(appUpdPlanJson.data.materialSummary.complete, true);
    assert.deepEqual(appUpdPlanJson.data.materialSummary, crmUpd.materialPreview);
    assert.equal(JSON.stringify(appUpdPlanJson).includes(crmSecretD1Uuid), false);

    // 7. Tampered catalog manifest -> materialPreview fails closed (complete: false, migrations: null)!
    tamperCatalogManifest = true;
    const mktTamperRes = await marketplaceApp.fetch(
      new Request('https://api.example.org/apps?channel=preview', { headers: ownerHeaders }),
      env
    );
    assert.equal(mktTamperRes.status, 200);
    const mktTamperJson = (await mktTamperRes.json()) as any;
    assert.equal(mktTamperJson.data[0].materialPreview.complete, false);
    assert.equal(mktTamperJson.data[0].materialPreview.migrations, null);
  } finally {
    globalThis.fetch = origFetch;
  }
});
