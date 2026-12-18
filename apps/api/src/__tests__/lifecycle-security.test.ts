/**
 * Core API Unified Lifecycle, Bootstrap, Cloudflare OAuth Delegation & Recovery Reconciliation Tests.
 * Uses real Node SQLite (`node:sqlite`) against production Core schemas and Hono routes.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sign } from 'hono/jwt';

import workerDefault from '../index';
import { sha256Hex } from '../utils/crypto';
import { generateEs256KeyPair } from '../foundation/delegation-jwt';
import { signReleaseDescriptor } from '../foundation/manifest-validator';
import {
  APP_MANIFEST_ASSET_KEY,
  approveOperationPlan,
  canonicalJsonSerialize,
  claimOperationPlan,
  commitOperationReceipt,
  createOperationPlan,
  parseOperationEnvelope,
  signOperationReceipt,
  signOperatorAdapterPlan,
} from '../foundation/registry-repo';
import type { Env } from '../bindings';

const JWT_SECRET = 'core-lifecycle-security-test-secret-32chars!';
const INSTANCE_ID = 'inst-core-sec-01';
const ADMIN_ORIGIN = 'https://admin.example.org';
const API_ORIGIN = 'https://api.example.org';
const EXECUTOR_ISSUER = 'https://executor.example.org';

const MIGRATION_0017_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0017_foundation_registry.sql');
const MIGRATION_0018_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0018_keys_and_replay.sql');

function createRealSqliteD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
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
      group_name text NOT NULL,
      created_at text NOT NULL DEFAULT (datetime('now')),
      updated_at text NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_menus (
      id text PRIMARY KEY NOT NULL,
      parent_id text,
      label text NOT NULL,
      icon text,
      path text,
      permission_slug text,
      sort_order integer NOT NULL DEFAULT 0,
      is_visible integer NOT NULL DEFAULT 1,
      is_system integer NOT NULL DEFAULT 0,
      app_slug text,
      translations text DEFAULT '{}'
    );
  `);
  raw.exec(fs.readFileSync(MIGRATION_0017_PATH, 'utf8'));
  raw.exec(fs.readFileSync(MIGRATION_0018_PATH, 'utf8'));

  const makeStmt = (sql: string, bound: unknown[] = []): any => ({
    bind(...args: unknown[]) {
      return makeStmt(sql, args);
    },
    async first() {
      const row = raw.prepare(sql).get(...(bound as any[]));
      return row === undefined ? null : { ...row };
    },
    async all() {
      const rows = raw.prepare(sql).all(...(bound as any[]));
      return { results: rows.map((r: any) => ({ ...r })), success: true };
    },
    async raw() {
      const rows = raw.prepare(sql).all(...(bound as any[]));
      return rows.map((r: any) => Object.values(r));
    },
    async run() {
      const info = raw.prepare(sql).run(...(bound as any[]));
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
    _sql: sql,
    _bound: bound,
  });

  const db = {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(stmts: any[]) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const out = [];
        for (const s of stmts) {
          const info = raw.prepare(s._sql).run(...(s._bound as any[]));
          out.push({ success: true, meta: { changes: Number(info.changes ?? 0) } });
        }
        raw.exec('COMMIT');
        return out;
      } catch (err) {
        raw.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(sql: string) {
      raw.exec(sql);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;

  return { db, raw };
}

async function seedHumanOwner(raw: DatabaseSync): Promise<{ jwt: string; apiKey: string; userId: string }> {
  const now = new Date().toISOString();
  raw.prepare(`INSERT INTO wb_roles (id, name, slug, is_system, created_at) VALUES ('r_owner', 'Owner', 'owner', 1, ?)`).run(now);
  raw.prepare(`INSERT INTO wb_users (id, email, password_hash, first_name, role_id, status, created_at, updated_at) VALUES ('u_owner', 'owner@example.org', 'hash', 'Owner', 'r_owner', 'active', ?, ?)`).run(now, now);
  raw.prepare(`INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at, created_at) VALUES ('s_owner', 'u_owner', 'rt_1', '2099-01-01T00:00:00Z', ?)`).run(now);
  const apiKey = 'wb_sk_test_non_human_key_1234567890';
  const keyHash = await sha256Hex(apiKey);
  raw
    .prepare(
      `INSERT INTO wb_api_keys (id, name, secret_hash, secret_prefix, scopes, status, created_by, created_at)
       VALUES ('k_1', 'Automation', ?, 'wb_sk_te', '["*"]', 'active', 'u_owner', ?)`
    )
    .run(keyHash, now);
  const jwt = await sign(
    { sub: 'u_owner', sid: 's_owner', role: 'owner', exp: Math.floor(Date.now() / 1000) + 3600 },
    JWT_SECRET
  );
  return { jwt, apiKey, userId: 'u_owner' };
}

test('POST /v1/public/bootstrap-owner: enforces origin, finite expiry, atomic batch rollback, and single-use burn while /setup-owner stays 403', async () => {
  const { db, raw } = createRealSqliteD1();
  const token = 'wbb_single_use_bootstrap_secret_123456';
  const tokenHash = await sha256Hex(token);
  const env: Env = {
    DB: db,
    JWT_SECRET,
    CORE_ADMIN_ORIGIN: ADMIN_ORIGIN,
    OWNER_BOOTSTRAP_TOKEN_HASH: tokenHash,
    OWNER_BOOTSTRAP_EXPIRES_AT: '2099-01-01T00:00:00Z',
  };

  // Legacy /setup-owner MUST stay permanently 403
  const legacyRes = await workerDefault.fetch(new Request(`${API_ORIGIN}/setup-owner`, { method: 'POST' }), env, {} as any);
  assert.equal(legacyRes.status, 403);

  // Untrusted Origin (e.g. public storefront) MUST be rejected fail-closed
  const badOriginRes = await workerDefault.fetch(
    new Request(`${API_ORIGIN}/v1/public/bootstrap-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://storefront.example.org' },
      body: JSON.stringify({ bootstrapToken: token, email: 'admin@example.org', password: 'StrongPassword!123' }),
    }),
    env,
    {} as any
  );
  assert.equal(badOriginRes.status, 403);

  // Missing OWNER_BOOTSTRAP_EXPIRES_AT MUST fail closed 403
  const missingExpiryRes = await workerDefault.fetch(
    new Request(`${API_ORIGIN}/v1/public/bootstrap-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ADMIN_ORIGIN },
      body: JSON.stringify({ bootstrapToken: token, email: 'admin@example.org', password: 'StrongPassword!123' }),
    }),
    { DB: db, JWT_SECRET, CORE_ADMIN_ORIGIN: ADMIN_ORIGIN, OWNER_BOOTSTRAP_TOKEN_HASH: tokenHash },
    {} as any
  );
  assert.equal(missingExpiryRes.status, 403);
  assert.equal(((await missingExpiryRes.json()) as any).error_code, 'OWNER_BOOTSTRAP_EXPIRY_REQUIRED');

  // Disabled when hash unset
  const disabledRes = await workerDefault.fetch(
    new Request(`${API_ORIGIN}/v1/public/bootstrap-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ADMIN_ORIGIN },
      body: JSON.stringify({ bootstrapToken: token, email: 'admin@example.org', password: 'StrongPassword!123' }),
    }),
    { DB: db, JWT_SECRET, CORE_ADMIN_ORIGIN: ADMIN_ORIGIN },
    {} as any
  );
  assert.equal(disabledRes.status, 403);

  // Wrong token rejected
  const wrongRes = await workerDefault.fetch(
    new Request(`${API_ORIGIN}/v1/public/bootstrap-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ADMIN_ORIGIN },
      body: JSON.stringify({ bootstrapToken: 'wbb_wrong_token_1234567890', email: 'admin@example.org', password: 'StrongPassword!123' }),
    }),
    env,
    {} as any
  );
  assert.equal(wrongRes.status, 403);

  // Atomic D1 batch rollback check: transient failure during user insert must NOT leave token burned on 0-user DB!
  let failOnce = true;
  const origBatch = db.batch.bind(db);
  const flakyDb = {
    prepare: db.prepare.bind(db),
    exec: db.exec.bind(db),
    async batch(stmts: any[]) {
      if (failOnce) {
        failOnce = false;
        raw.exec('BEGIN IMMEDIATE');
        try {
          raw.prepare(stmts[0]._sql).run(...(stmts[0]._bound as any[]));
          throw new Error('SQLITE_BUSY_SIMULATED');
        } catch (err) {
          raw.exec('ROLLBACK');
          throw err;
        }
      }
      return origBatch(stmts);
    },
  } as unknown as D1Database;

  const transientRes = await workerDefault.fetch(
    new Request(`${API_ORIGIN}/v1/public/bootstrap-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ADMIN_ORIGIN },
      body: JSON.stringify({ bootstrapToken: token, email: 'admin@example.org', password: 'StrongPassword!123', firstName: 'Jane' }),
    }),
    { ...env, DB: flakyDb },
    {} as any
  );
  assert.equal(transientRes.status, 500);
  const burnAfterRollback = raw.prepare(`SELECT key FROM wb_settings WHERE key = 'security.owner_bootstrap.consumed_at'`).get();
  assert.equal(burnAfterRollback, undefined, 'Rolled-back batch must NOT permanently burn bootstrap token');

  // Retry succeeds cleanly (201) on empty wb_users
  const okRes = await workerDefault.fetch(
    new Request(`${API_ORIGIN}/v1/public/bootstrap-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ADMIN_ORIGIN },
      body: JSON.stringify({ bootstrapToken: token, email: 'admin@example.org', password: 'StrongPassword!123', firstName: 'Jane' }),
    }),
    env,
    {} as any
  );
  assert.equal(okRes.status, 201);
  const userCount = raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_users`).get() as { cnt: number };
  assert.equal(userCount.cnt, 1);
  const burnRow = raw
    .prepare(`SELECT key, group_name FROM wb_settings WHERE key = 'security.owner_bootstrap.consumed_at'`)
    .get() as { key: string; group_name: string } | undefined;
  assert.equal(burnRow?.group_name, 'security', 'Bootstrap burn marker must populate NOT NULL wb_settings.group_name');

  // Second attempt fails closed (403 OWNER_ALREADY_EXISTS)
  const replayRes = await workerDefault.fetch(
    new Request(`${API_ORIGIN}/v1/public/bootstrap-owner`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: ADMIN_ORIGIN },
      body: JSON.stringify({ bootstrapToken: token, email: 'second@example.org', password: 'StrongPassword!123' }),
    }),
    env,
    {} as any
  );
  assert.equal(replayRes.status, 403);
});

test('CSRF origin guard, human-session enforcement & Executor OAuth delegation on /v1/admin/cloudflare/oauth/* and /v1/admin/updates/plans/:opId/cancel', async () => {
  const { db, raw } = createRealSqliteD1();
  const { jwt, apiKey } = await seedHumanOwner(raw);

  const origFetch = globalThis.fetch;
  let revokeMode: 'fail' | 'ok' = 'fail';
  let sawCsrfNonce = '';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === 'https://executor.example.org/v1/oauth/start') {
      const body = JSON.parse(String(init?.body)) as { csrfNonce: string };
      sawCsrfNonce = body.csrfNonce;
      return new Response(
        JSON.stringify({
          success: true,
          data: { authorizeUrl: 'https://dash.cloudflare.com/oauth2/auth?state=st_exec_1', state: 'st_exec_1', expiresAt: '2099-01-01T00:00:00Z' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://executor.example.org/v1/oauth/complete') {
      const body = JSON.parse(String(init?.body)) as { code: string; state: string; csrfNonce: string };
      if (body.csrfNonce !== sawCsrfNonce) {
        return new Response(
          JSON.stringify({ success: false, error_code: 'OAUTH_CSRF_MISMATCH', error: 'Session-bound CSRF mismatch' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ success: true, data: { cfAccountName: 'Isolated Acct', lastVerifiedAt: '2026-12-18T00:00:00Z', status: 'connected' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://executor.example.org/v1/oauth/revoke') {
      if (revokeMode === 'fail') {
        return new Response(JSON.stringify({ success: false, error_code: 'OAUTH_REMOTE_REVOKE_FAILED', error: 'Remote error' }), { status: 502 });
      }
      return new Response(JSON.stringify({ success: true, data: { revoked: true, remoteRevoked: true } }), { status: 200 });
    }
    return new Response('unexpected', { status: 404 });
  }) as typeof fetch;

  try {
    const env: Env = {
      DB: db,
      JWT_SECRET,
      CORE_INSTANCE_ID: INSTANCE_ID,
      CORE_ADMIN_ORIGIN: ADMIN_ORIGIN,
      CORE_API_ORIGIN: API_ORIGIN,
      EXECUTOR_DISPATCH_ENABLED: 'true',
      EXECUTOR_DISPATCH_URL: 'https://executor.example.org/v1/dispatch/approved',
      EXECUTOR_DISPATCH_TOKEN: 'exec_dispatch_secret',
    };

    // 1. Cross-origin POST /updates/plans/:opId/cancel rejected fail-closed (403)
    const badCancelOrigin = await workerDefault.fetch(
      new Request(`${API_ORIGIN}/v1/admin/updates/plans/op_missing/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, Origin: 'https://evil.example' },
      }),
      env,
      {} as any
    );
    assert.equal(badCancelOrigin.status, 403);

    // 2. Cross-origin POST /cloudflare/oauth/start rejected (403)
    const badOAuthOrigin = await workerDefault.fetch(
      new Request(`${API_ORIGIN}/v1/admin/cloudflare/oauth/start`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, Origin: 'https://evil.example' },
      }),
      env,
      {} as any
    );
    assert.equal(badOAuthOrigin.status, 403);

    // 3. API-key caller (non-human) rejected on POST /cloudflare/oauth/start (403 HUMAN_SESSION_REQUIRED)
    const apiKeyOAuth = await workerDefault.fetch(
      new Request(`${API_ORIGIN}/v1/admin/cloudflare/oauth/start`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, Origin: ADMIN_ORIGIN },
      }),
      env,
      {} as any
    );
    assert.equal(apiKeyOAuth.status, 403);

    // 4. Human cross-origin POST /cloudflare/oauth/start succeeds with cookie-free session-bound csrfNonce
    //    Works identically across custom_domain (admin.example.org -> api.example.org) and free_domain (*.pages.dev -> *.workers.dev)!
    const startRes = await workerDefault.fetch(
      new Request(`${API_ORIGIN}/v1/admin/cloudflare/oauth/start`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, Origin: ADMIN_ORIGIN },
      }),
      env,
      {} as any
    );
    assert.equal(startRes.status, 200);
    const startBody = (await startRes.json()) as { data: { csrfNonce?: string; state?: string } };
    assert.ok(startBody.data.csrfNonce && startBody.data.csrfNonce.startsWith('cfcsrf_'));
    assert.equal(startRes.headers.get('set-cookie'), null, 'Cookie-free session-bound OAuth must not depend on cross-site Set-Cookie');

    // 5. Callback without csrfNonce fails closed (403 OAUTH_CSRF_NONCE_REQUIRED)
    const cbNoNonce = await workerDefault.fetch(
      new Request(`${API_ORIGIN}/v1/admin/cloudflare/oauth/callback`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, Origin: ADMIN_ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'c1', state: 'st_exec_1' }),
      }),
      env,
      {} as any
    );
    assert.equal(cbNoNonce.status, 403);

    // 5b. Stolen csrfNonce replayed from a DIFFERENT human session (different sid) fails closed 403!
    raw.prepare(`INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at, created_at) VALUES ('s_other', 'u_owner', 'rt_2', '2099-01-01T00:00:00Z', '2026-12-18T00:00:00Z')`).run();
    const otherSessionJwt = await sign(
      { sub: 'u_owner', sid: 's_other', role: 'owner', exp: Math.floor(Date.now() / 1000) + 3600 },
      JWT_SECRET
    );
    const cbCrossSession = await workerDefault.fetch(
      new Request(`${API_ORIGIN}/v1/admin/cloudflare/oauth/callback`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${otherSessionJwt}`, Origin: ADMIN_ORIGIN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'c1', state: 'st_exec_1', csrfNonce: startBody.data.csrfNonce }),
      }),
      env,
      {} as any
    );
    assert.equal(cbCrossSession.status, 403);

    // 6. Callback with matching human session + csrfNonce (ZERO Cookie header needed!) succeeds and persists metadata
    const cbOk = await workerDefault.fetch(
      new Request(`${API_ORIGIN}/v1/admin/cloudflare/oauth/callback`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${jwt}`,
          Origin: ADMIN_ORIGIN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code: 'c1', state: 'st_exec_1', csrfNonce: startBody.data.csrfNonce }),
      }),
      env,
      {} as any
    );
    assert.equal(cbOk.status, 200);

    // 7. Disconnect FAILS CLOSED 502 without clearing status when remote revoke fails
    const discFail = await workerDefault.fetch(
      new Request(`${API_ORIGIN}/v1/admin/cloudflare/oauth/disconnect`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, Origin: ADMIN_ORIGIN },
      }),
      env,
      {} as any
    );
    assert.equal(discFail.status, 502);
    const statusAfterFail = raw.prepare(`SELECT value FROM wb_settings WHERE key = 'cloudflare.oauth.status'`).get() as { value: string };
    assert.equal(statusAfterFail.value, '"connected"');

    // 8. Disconnect succeeds 200 once Executor confirms remote revoke
    revokeMode = 'ok';
    const discOk = await workerDefault.fetch(
      new Request(`${API_ORIGIN}/v1/admin/cloudflare/oauth/disconnect`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, Origin: ADMIN_ORIGIN },
      }),
      env,
      {} as any
    );
    assert.equal(discOk.status, 200);
    const statusAfterOk = raw.prepare(`SELECT value FROM wb_settings WHERE key = 'cloudflare.oauth.status'`).get() as { value: string };
    assert.equal(statusAfterOk.value, '"revoked"');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Readiness reconciliation receipt transitions recovery_required -> succeeded preserving prior receipt append-only', async () => {
  const { db } = createRealSqliteD1();
  const pubKey = await generateEs256KeyPair();
  const adapterKey = await generateEs256KeyPair();
  const nowSec = Math.floor(Date.now() / 1000);
  const nowIso = new Date(nowSec * 1000).toISOString();

  const manifestObj = {
    schemaVersion: '2.0.0',
    identity: {
      slug: 'catalog',
      name: 'Catalog',
      version: '1.0.0-rc.1',
      publisher: 'first-party',
      license: 'AGPL-3.0-only',
    },
    compatibility: {
      core: '>=1.0.0-rc.1 <2.0.0',
      sdk: '>=1.0.0-rc.1 <2.0.0',
      ui: '>=1.0.0-rc.1 <2.0.0',
      minInfraProfile: 'free',
    },
    dependencies: { required: [], optional: [] },
    backend: {
      workerEntry: 'api/dist/index.js',
      transportCapabilities: ['https-custom-domain'],
      readinessPath: '/_internal/ready',
      routes: {
        public: [],
        admin: [{ method: 'GET', path: '/v1/items', requiredScopes: ['catalog.items.read'] }],
      },
    },
    permissions: [{ slug: 'catalog.items.read', description: 'View catalog' }],
    capabilities: ['inter-app.broker'],
    menus: [],
    resources: { d1: null, r2: [], kv: [], queues: [] },
    migrations: { engine: 'd1-sqlite', ordered: [] },
    lifecycle: {
      disablePolicy: 'block-traffic',
      uninstallDataPolicy: 'retain',
      readinessPath: '/_internal/ready',
    },
    exports: [],
  };
  const manifestJson = JSON.stringify(manifestObj);
  const manifestSha = await sha256Hex(manifestJson);
  const bundleDigest = 'a'.repeat(64);
  const descriptorJwt = await signReleaseDescriptor(
    {
      schemaVersion: '1.0.0',
      artifactType: 'app',
      releaseId: 'rel_catalog_1.0.0-rc.1',
      slug: 'catalog',
      version: '1.0.0-rc.1',
      bundleSha256: bundleDigest,
      assetIntegrityManifest: { 'api/dist/index.js': bundleDigest, [APP_MANIFEST_ASSET_KEY]: manifestSha },
      migrationsDigests: [],
      issuedAt: nowSec,
      publisher: 'first-party',
    },
    'pub-1',
    pubKey.privateKey
  );

  const expiresIso = new Date((nowSec + 3600) * 1000).toISOString();
  const planRes = await createOperationPlan(db, {
    schemaVersion: '1.0.0',
    opId: 'op_rec_app_1',
    instanceId: INSTANCE_ID,
    instanceLockKey: `lock:${INSTANCE_ID}`,
    operationType: 'install',
    artifactType: 'app',
    targetSlug: 'catalog',
    targetReleaseId: 'rel_catalog_1.0.0-rc.1',
    targetVersion: '1.0.0-rc.1',
    targetDigest: bundleDigest,
    descriptorJwt,
    manifestJson,
    manifestSha256: manifestSha,
    routesAllowlistJson: canonicalJsonSerialize(manifestObj.backend.routes),
    dependenciesJson: canonicalJsonSerialize(manifestObj.dependencies),
    assetIntegrityJson: null,
    targetOriginHost: 'catalog.example.org',
    resourceRefs: [],
    coreApiVersion: null,
    coreApiReleaseDigest: null,
    coreDashboardVersion: null,
    coreDashboardReleaseDigest: null,
    expectedOverlayConfigVersion: null,
    expectedStatus: 'not_installed',
    expectedRevocationEpoch: null,
    expectedObservedVersion: null,
    expectedObservedDigest: null,
    quiesceOnDeploy: false,
    createdBySub: 'u_owner',
    createdBySid: 's_owner',
    nonce: 'nonce_plan_rec_1',
    createdAt: nowIso,
    expiresAt: expiresIso,
  });
  assert.equal(planRes.ok, true);
  if (!planRes.ok) return;

  const appRes = await approveOperationPlan(db, {
    opId: 'op_rec_app_1',
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: planRes.row.plan_hash,
    expectedArtifactType: 'app',
    approvedBySub: 'u_owner',
    approvedBySid: 's_owner',
    approvalNonce: 'nonce_app_rec_1',
    nowIso: new Date((nowSec + 1) * 1000).toISOString(),
  });
  assert.equal(appRes.ok, true);

  const claimRes = await claimOperationPlan(db, {
    opId: 'op_rec_app_1',
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: planRes.row.plan_hash,
    claimId: 'claim_rec_1',
    claimedBy: 'native-executor',
    claimNonce: 'nonce_claim_rec_1',
    resolvePublisherKey: async () => pubKey.publicJwk,
    coreEnv: {
      CORE_RELEASE_VERSION: '1.0.0-rc.6',
      CORE_API_VERSION: '1.0.0-rc.6',
      CORE_API_RELEASE_DIGEST: '1'.repeat(64),
      CORE_DASHBOARD_VERSION: '1.0.0-rc.6',
      CORE_DASHBOARD_RELEASE_DIGEST: '2'.repeat(64),
      CORE_OVERLAY_CONFIG_VERSION: '1',
      CORE_OVERLAY_DIGEST: '3'.repeat(64),
    },
    customDomainReady: true,
    leaseTtlSeconds: 300,
    nowIso: new Date((nowSec + 2) * 1000).toISOString(),
  });
  assert.equal(claimRes.ok, true, claimRes.ok ? '' : JSON.stringify(claimRes));

  // Initial receipt fails pre-commit readiness with HTTP 530 -> enters recovery_required
  const recReceiptJwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: 'op_rec_app_1',
      planHash: planRes.row.plan_hash,
      claimId: 'claim_rec_1',
      receiptNonce: 'rc_initial_530',
      outcome: 'recovery_required',
      sideEffectsStarted: true,
      readinessVerified: false,
      readinessCheckedAt: null,
      deploymentId: 'dep_1',
      failureCode: 'APP_READINESS_NOT_200',
      failureMessage: 'HTTP 530 edge propagating',
      iat: nowSec + 3,
      exp: nowSec + 300,
    },
    'adp-1',
    adapterKey.privateKey
  );
  const firstCommit = await commitOperationReceipt(db, {
    opId: 'op_rec_app_1',
    receiptJwt: recReceiptJwt,
    expectedIssuer: EXECUTOR_ISSUER,
    expectedInstanceId: INSTANCE_ID,
    resolvePublisherKey: async () => pubKey.publicJwk,
    resolveAdapterKey: async () => adapterKey.publicJwk,
    nowIso: new Date((nowSec + 3) * 1000).toISOString(),
  });
  assert.equal(firstCommit.ok, true);
  if (firstCommit.ok) assert.equal(firstCommit.finalState, 'recovery_required');

  const adapterPlanJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'plan_rec_1',
      instanceId: INSTANCE_ID,
      slug: 'catalog',
      originHost: 'catalog.example.org',
      workerScriptId: 'wb-catalog',
      releaseDigest: bundleDigest,
      installationEpoch: 1,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'u_owner',
      approvedAt: nowSec + 1,
      exp: nowSec + 300,
    },
    'adp-1',
    adapterKey.privateKey
  );

  // Non-reconciliation receipt MUST still be rejected (409)
  const normalReplayJwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: 'op_rec_app_1',
      planHash: planRes.row.plan_hash,
      claimId: 'claim_rec_1',
      receiptNonce: 'rc_unauthorized_second',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date((nowSec + 5) * 1000).toISOString(),
      deploymentId: 'dep_1',
      observedAppVersion: '1.0.0-rc.1',
      observedAppDigest: bundleDigest,
      signedAdapterPlanJwt: adapterPlanJwt,
      iat: nowSec + 5,
      exp: nowSec + 300,
    },
    'adp-1',
    adapterKey.privateKey
  );
  const blockedNormal = await commitOperationReceipt(db, {
    opId: 'op_rec_app_1',
    receiptJwt: normalReplayJwt,
    expectedIssuer: EXECUTOR_ISSUER,
    expectedInstanceId: INSTANCE_ID,
    resolvePublisherKey: async () => pubKey.publicJwk,
    resolveAdapterKey: async () => adapterKey.publicJwk,
    nowIso: new Date((nowSec + 5) * 1000).toISOString(),
  });
  assert.equal(blockedNormal.ok, false);

  // Authorized reconciliation receipt (reconcileFromRecovery=true + fresh nonce) transitions recovery_required -> succeeded
  const reconcileReceiptJwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: 'op_rec_app_1',
      planHash: planRes.row.plan_hash,
      claimId: 'claim_rec_1',
      receiptNonce: 'rc_reconciled_verified_1',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date((nowSec + 6) * 1000).toISOString(),
      deploymentId: 'dep_1',
      observedAppVersion: '1.0.0-rc.1',
      observedAppDigest: bundleDigest,
      signedAdapterPlanJwt: adapterPlanJwt,
      appliedMigrations: [],
      reconcileFromRecovery: true,
      iat: nowSec + 6,
      exp: nowSec + 300,
    },
    'adp-1',
    adapterKey.privateKey
  );
  const reconciledCommit = await commitOperationReceipt(db, {
    opId: 'op_rec_app_1',
    receiptJwt: reconcileReceiptJwt,
    expectedIssuer: EXECUTOR_ISSUER,
    expectedInstanceId: INSTANCE_ID,
    resolvePublisherKey: async () => pubKey.publicJwk,
    resolveAdapterKey: async () => adapterKey.publicJwk,
    nowIso: new Date((nowSec + 6) * 1000).toISOString(),
  });
  assert.equal(reconciledCommit.ok, true, reconciledCommit.ok ? '' : JSON.stringify(reconciledCommit));
  if (!reconciledCommit.ok) return;
  assert.equal(reconciledCommit.finalState, 'succeeded');

  const finalEnv = parseOperationEnvelope(reconciledCommit.row.steps_json);
  assert.equal(finalEnv?.receipt?.receiptNonce, 'rc_reconciled_verified_1');
  assert.equal(finalEnv?.historicalReceipts?.length, 1);
  assert.equal(finalEnv?.historicalReceipts?.[0]?.receiptNonce, 'rc_initial_530');
});

test('RC-7 lazy expiry on GET /operations and /reconcile-readiness calls Executor /v1/reconcile-readiness', async () => {
  const { db, raw } = createRealSqliteD1();
  const { jwt } = await seedHumanOwner(raw);
  const pubKey = await generateEs256KeyPair();
  const pastIso = '2025-01-01T00:00:00.000Z';
  const manifestObj = {
    schemaVersion: '2.0.0',
    identity: { slug: 'catalog', name: 'Catalog', version: '1.0.0-rc.1', publisher: 'first-party', license: 'AGPL-3.0-only' },
    compatibility: { core: '>=1.0.0-rc.1 <2.0.0', sdk: '>=1.0.0-rc.1 <2.0.0', ui: '>=1.0.0-rc.1 <2.0.0', minInfraProfile: 'free' },
    dependencies: { required: [], optional: [] },
    backend: { workerEntry: 'api/dist/index.js', transportCapabilities: ['https-custom-domain'], readinessPath: '/_internal/ready', routes: { public: [], admin: [] } },
    permissions: [],
    capabilities: [],
    menus: [],
    resources: { d1: null, r2: [], kv: [], queues: [] },
    migrations: { engine: 'd1-sqlite', ordered: [] },
    lifecycle: { disablePolicy: 'block-traffic', uninstallDataPolicy: 'retain', readinessPath: '/_internal/ready' },
    exports: [],
  };
  const manifestJson = JSON.stringify(manifestObj);
  const manifestSha = await sha256Hex(manifestJson);
  const bundleDigest = 'b'.repeat(64);
  const descriptorJwt = await signReleaseDescriptor(
    {
      schemaVersion: '1.0.0',
      artifactType: 'app',
      releaseId: 'rel_cat_exp',
      slug: 'catalog',
      version: '1.0.0-rc.1',
      bundleSha256: bundleDigest,
      assetIntegrityManifest: { 'api/dist/index.js': bundleDigest, [APP_MANIFEST_ASSET_KEY]: manifestSha },
      migrationsDigests: [],
      issuedAt: Math.floor(Date.parse(pastIso) / 1000),
      publisher: 'first-party',
    },
    'pub-1',
    pubKey.privateKey
  );

  const pastExpiresIso = '2025-01-01T00:30:00.000Z';
  const planRes = await createOperationPlan(db, {
    schemaVersion: '1.0.0',
    opId: 'op_exp_unclaimed_1',
    instanceId: INSTANCE_ID,
    instanceLockKey: `lock:${INSTANCE_ID}`,
    operationType: 'install',
    artifactType: 'app',
    targetSlug: 'catalog',
    targetReleaseId: 'rel_cat_exp',
    targetVersion: '1.0.0-rc.1',
    targetDigest: bundleDigest,
    descriptorJwt,
    manifestJson,
    manifestSha256: manifestSha,
    routesAllowlistJson: canonicalJsonSerialize(manifestObj.backend.routes),
    dependenciesJson: canonicalJsonSerialize(manifestObj.dependencies),
    assetIntegrityJson: null,
    targetOriginHost: 'catalog.example.org',
    resourceRefs: [],
    coreApiVersion: null,
    coreApiReleaseDigest: null,
    coreDashboardVersion: null,
    coreDashboardReleaseDigest: null,
    expectedOverlayConfigVersion: null,
    expectedStatus: 'not_installed',
    expectedRevocationEpoch: null,
    expectedObservedVersion: null,
    expectedObservedDigest: null,
    quiesceOnDeploy: false,
    createdBySub: 'u_owner',
    createdBySid: 's_owner',
    nonce: 'nonce_exp_1',
    createdAt: pastIso,
    expiresAt: pastExpiresIso,
  });
  assert.equal(planRes.ok, true);
  if (!planRes.ok) return;

  const appRes = await approveOperationPlan(db, {
    opId: 'op_exp_unclaimed_1',
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: planRes.row.plan_hash,
    expectedArtifactType: 'app',
    approvedBySub: 'u_owner',
    approvedBySid: 's_owner',
    approvalNonce: 'nonce_app_exp_1',
    approvalTtlSeconds: 60,
    nowIso: pastIso,
  });
  assert.equal(appRes.ok, true);

  const env: Env = {
    DB: db,
    JWT_SECRET,
    CORE_INSTANCE_ID: INSTANCE_ID,
    CORE_ADMIN_ORIGIN: ADMIN_ORIGIN,
    CORE_API_ORIGIN: API_ORIGIN,
    EXECUTOR_DISPATCH_ENABLED: 'true',
    EXECUTOR_DISPATCH_URL: 'https://executor.example.org/v1/dispatch/approved',
    EXECUTOR_DISPATCH_TOKEN: 'exec_dispatch_secret',
  };

  // GET /v1/admin/apps/operations lazily transitions expired unclaimed approved -> failed
  const opsRes = await workerDefault.fetch(
    new Request(`${API_ORIGIN}/v1/admin/apps/operations`, { headers: { Authorization: `Bearer ${jwt}` } }),
    env,
    {} as any
  );
  assert.equal(opsRes.status, 200);
  const opsJson = (await opsRes.json()) as { data: Array<{ opId: string; state: string }> };
  const expiredRow = opsJson.data.find((r) => r.opId === 'op_exp_unclaimed_1');
  assert.equal(expiredRow?.state, 'failed');

  // Verify /reconcile-readiness invokes Executor /v1/reconcile-readiness with ZERO unverified appliedMigrations
  raw.prepare(`UPDATE wb_operation_journal SET state = 'recovery_required' WHERE op_id = 'op_exp_unclaimed_1'`).run();
  const origFetch = globalThis.fetch;
  let calledUrl = '';
  let forwardedPayload: Record<string, unknown> | null = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calledUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    forwardedPayload = JSON.parse(String(init?.body ?? '{}'));
    return new Response(JSON.stringify({ success: true, data: { finalState: 'succeeded', readinessVerified: true } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const recRes = await workerDefault.fetch(
      new Request(`${API_ORIGIN}/v1/admin/apps/operations/op_exp_unclaimed_1/reconcile-readiness`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, Origin: ADMIN_ORIGIN },
      }),
      env,
      {} as any
    );
    assert.equal(recRes.status, 200);
    assert.equal(calledUrl, 'https://executor.example.org/v1/reconcile-readiness');
    assert.equal('appliedMigrations' in (forwardedPayload ?? {}), false, 'Core must NOT forward unverified appliedMigrations');
    assert.equal('workerScriptId' in (forwardedPayload ?? {}), false, 'Core must NOT fabricate workerScriptId');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Dynamic App Store v2 policy & Free Domain Mode account-scoped workers.dev transport: installs 4th app without Core redeploy and fails closed on legacy/foreign hosts', async () => {
  const { db, raw } = createRealSqliteD1();
  const { jwt } = await seedHumanOwner(raw);
  const pubKey = await generateEs256KeyPair();
  const nowSec = Math.floor(Date.now() / 1000);

  const freeApiOrigin = 'https://wb-demo-core.acct-demo.workers.dev';
  const freeAdminOrigin = 'https://wb-demo-admin.pages.dev';
  const pubJwksJson = JSON.stringify({ keys: [{ ...pubKey.publicJwk, kid: 'pub-dyn-1' }] });
  const dynamicFreePolicyJson = JSON.stringify({
    schemaVersion: '2.0.0',
    mode: 'dynamic_instance_namespace',
    instanceSlug: 'demo',
    domainMode: 'free_domain',
    zoneSuffix: 'acct-demo.workers.dev',
  });

  const makeSignedAppRelease = async (slug: string, version: string, transportCapabilities: string[]) => {
    const manifestObj = {
      schemaVersion: '2.0.0',
      identity: {
        slug,
        name: `App ${slug}`,
        version,
        publisher: 'first-party',
        license: 'AGPL-3.0-only',
      },
      compatibility: {
        core: '>=1.0.0-rc.1 <2.0.0',
        sdk: '>=2.0.0-rc.1 <4.0.0',
        ui: '>=1.0.0-rc.1 <4.0.0',
        minInfraProfile: 'free',
      },
      dependencies: { required: [], optional: [] },
      backend: {
        workerEntry: 'dist/index.js',
        transportCapabilities,
        readinessPath: '/_internal/ready',
        routes: {
          public: [],
          admin: [{ method: 'GET', path: '/v1/notes', requiredScopes: [`${slug}.notes.read`] }],
        },
      },
      permissions: [{ slug: `${slug}.notes.read`, description: 'Read notes' }],
      capabilities: [],
      menus: [],
      resources: { d1: { logicalName: 'app_primary_db', required: true }, r2: [], kv: [], queues: [] },
      migrations: { engine: 'd1-sqlite', ordered: [] },
      lifecycle: {
        disablePolicy: 'block-traffic',
        uninstallDataPolicy: 'retain',
        readinessPath: '/_internal/ready',
      },
      exports: [],
    };
    const manifestJson = JSON.stringify(manifestObj);
    const manifestSha = await sha256Hex(manifestJson);
    const bundleDigest = await sha256Hex(`bundle:${slug}:${version}`);
    const descriptorJwt = await signReleaseDescriptor(
      {
        schemaVersion: '1.0.0',
        artifactType: 'app',
        releaseId: `rel_${slug}_${version}`,
        slug,
        version,
        bundleSha256: bundleDigest,
        assetIntegrityManifest: { 'dist/index.js': bundleDigest, [APP_MANIFEST_ASSET_KEY]: manifestSha },
        migrationsDigests: [],
        issuedAt: nowSec,
        publisher: 'first-party',
      },
      'pub-dyn-1',
      pubKey.privateKey
    );
    return { manifestObj, manifestJson, manifestSha, bundleDigest, descriptorJwt };
  };

  const feedOrigin = 'https://releases.webbios.test';
  const freeEnv: Env = {
    DB: db,
    JWT_SECRET,
    CORE_INSTANCE_ID: INSTANCE_ID,
    CORE_ADMIN_ORIGIN: freeAdminOrigin,
    CORE_API_ORIGIN: freeApiOrigin,
    CORE_DOMAIN_MODE: 'free_domain',
    CORE_DOMAIN_READINESS: 'verified',
    CORE_RELEASE_VERSION: '1.0.0-rc.6',
    CORE_API_VERSION: '1.0.0-rc.6',
    CORE_API_RELEASE_DIGEST: 'a'.repeat(64),
    CORE_DASHBOARD_VERSION: '1.0.0-rc.6',
    CORE_DASHBOARD_RELEASE_DIGEST: 'b'.repeat(64),
    CORE_OVERLAY_CONFIG_VERSION: '1',
    CORE_OVERLAY_DIGEST: 'c'.repeat(64),
    CORE_SDK_COMPAT_VERSION: '2.0.0',
    GATEWAY_ALLOWED_ZONE_SUFFIX: 'acct-demo.workers.dev',
    APP_PROVISIONING_POLICY_JSON: dynamicFreePolicyJson,
    RELEASE_PUBLISHER_JWKS_JSON: pubJwksJson,
    PLATFORM_CONTROL_PLANE_URL: feedOrigin,
    PLATFORM_RELEASE_READ_TOKEN: 'tok_rel_read_free_test',
    ALLOWED_ORIGINS: freeAdminOrigin,
  };

  // Seed canonical observed Core runtime state in wb_settings so Core is aligned
  raw
    .prepare(
      `INSERT OR REPLACE INTO wb_settings (key, value, group_name, created_at, updated_at)
       VALUES ('system.observed_core_runtime', ?1, 'system', '2026-12-18T00:00:00Z', '2026-12-18T00:00:00Z')`
    )
    .run(
      JSON.stringify({
        schemaVersion: '1.0.0',
        instanceId: INSTANCE_ID,
        coreReleaseVersion: '1.0.0-rc.6',
        apiVersion: '1.0.0-rc.6',
        apiReleaseDigest: 'a'.repeat(64),
        dashboardVersion: '1.0.0-rc.6',
        dashboardReleaseDigest: 'b'.repeat(64),
        overlayConfigVersion: 1,
        overlayDigest: 'c'.repeat(64),
        versionState: 'aligned',
      })
    );

  // 1. /v1/admin/settings/domain-status truthfully reports account-scoped Free Domain App transport available
  const dsRes = await workerDefault.fetch(
    new Request(`${freeApiOrigin}/v1/admin/settings/domain-status`, { headers: { Authorization: `Bearer ${jwt}` } }),
    freeEnv,
    {} as any
  );
  assert.equal(dsRes.status, 200);
  const dsBody = (await dsRes.json()) as { data: { capabilities: Array<{ id: string; status: string }> } };
  const freeCap = dsBody.data.capabilities.find((c) => c.id === 'domainless_app_transport');
  assert.equal(freeCap?.status, 'available');

  const legacyOnly = await makeSignedAppRelease('notes', '1.0.0-rc.1', ['https-custom-domain']);
  const dynNotes = await makeSignedAppRelease('notes', '1.0.0-rc.2', ['https-custom-domain', 'workers-dev-account-bound']);
  const reservedApp = await makeSignedAppRelease('executor', '1.0.0-rc.1', ['https-custom-domain', 'workers-dev-account-bound']);

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (u.startsWith(`${feedOrigin}/api/v1/control-plane/catalog`)) {
      return new Response(
        JSON.stringify({
          success: true,
          items: [
            {
              slug: 'notes',
              status: 'published',
              latestVersion: '1.0.0-rc.2',
              availableReleases: [
                {
                  version: '1.0.0-rc.1',
                  status: 'published',
                  descriptorJwt: legacyOnly.descriptorJwt,
                  manifestJson: legacyOnly.manifestJson,
                },
                {
                  version: '1.0.0-rc.2',
                  status: 'published',
                  descriptorJwt: dynNotes.descriptorJwt,
                  manifestJson: dynNotes.manifestJson,
                },
              ],
            },
            {
              slug: 'executor',
              status: 'published',
              latestVersion: '1.0.0-rc.1',
              availableReleases: [
                {
                  version: '1.0.0-rc.1',
                  status: 'published',
                  descriptorJwt: reservedApp.descriptorJwt,
                  manifestJson: reservedApp.manifestJson,
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected fetch in dynamic catalog test: ${u}`);
  }) as typeof fetch;

  try {
    // 2. Legacy custom-domain-only manifest is rejected fail-closed in Free Domain Mode (409 FREE_DOMAIN_TRANSPORT_UNSUPPORTED)
    const badPlanRes = await workerDefault.fetch(
      new Request(`${freeApiOrigin}/v1/admin/apps/plans/from-catalog`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, Origin: freeAdminOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: 'install',
          slug: 'notes',
          channel: 'preview',
          targetVersion: '1.0.0-rc.1',
        }),
      }),
      freeEnv,
      {} as any
    );
    assert.equal(badPlanRes.status, 409);
    const badPlanJson = (await badPlanRes.json()) as { error_code?: string };
    assert.equal(badPlanJson.error_code, 'FREE_DOMAIN_TRANSPORT_UNSUPPORTED');

    // 3. Brand-new 4th app (`notes`) declaring `workers-dev-account-bound` plans dynamically with deterministic host & D1 ref!
    const okPlanRes = await workerDefault.fetch(
      new Request(`${freeApiOrigin}/v1/admin/apps/plans/from-catalog`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, Origin: freeAdminOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: 'install',
          slug: 'notes',
          channel: 'preview',
          targetVersion: '1.0.0-rc.2',
        }),
      }),
      freeEnv,
      {} as any
    );
    assert.equal(okPlanRes.status, 201);
    const okPlanJson = (await okPlanRes.json()) as {
      data: { opId: string; planHash: string; targetOriginHost: string };
    };
    assert.equal(okPlanJson.data.targetOriginHost, 'wb-demo-notes.acct-demo.workers.dev');
    const storedRow = raw
      .prepare(`SELECT steps_json FROM wb_operation_journal WHERE op_id = ?1`)
      .get(okPlanJson.data.opId) as { steps_json: string };
    const storedEnvelope = JSON.parse(storedRow.steps_json) as {
      plan: { targetOriginHost: string; resourceRefs: unknown[] };
    };
    assert.equal(storedEnvelope.plan.targetOriginHost, 'wb-demo-notes.acct-demo.workers.dev');
    assert.deepEqual(storedEnvelope.plan.resourceRefs, [
      { logicalName: 'app_primary_db', resourceType: 'd1', physicalRef: 'wb-demo-notes-db' },
    ]);

    // 4. Reserved slug (`executor`) is rejected fail-closed by dynamic provisioning policy
    const reservedRes = await workerDefault.fetch(
      new Request(`${freeApiOrigin}/v1/admin/apps/plans/from-catalog`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, Origin: freeAdminOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: 'install',
          slug: 'executor',
          channel: 'preview',
          targetVersion: '1.0.0-rc.1',
        }),
      }),
      freeEnv,
      {} as any
    );
    assert.equal(reservedRes.status, 403);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 5. Provisioned origin validator still rejects foreign workers.dev and pages.dev hosts
  const { isValidProvisionedOriginHost } = await import('../foundation/registry-repo');
  assert.equal(isValidProvisionedOriginHost('wb-demo-notes.acct-demo.workers.dev', 'acct-demo.workers.dev').ok, true);
  assert.equal(isValidProvisionedOriginHost('evil.workers.dev', 'acct-demo.workers.dev').ok, false);
  assert.equal(isValidProvisionedOriginHost('wb-demo-notes.other-acct.workers.dev', 'acct-demo.workers.dev').ok, false);
  assert.equal(isValidProvisionedOriginHost('wb-demo-admin.pages.dev', 'acct-demo.workers.dev').ok, false);
  assert.equal(isValidProvisionedOriginHost('wb-demo-notes.acct-demo.workers.dev', 'example.org').ok, false);
});
