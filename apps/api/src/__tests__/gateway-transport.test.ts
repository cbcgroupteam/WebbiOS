import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sign } from 'hono/jwt';

import workerDefault from '../index';
import { createGatewayApp } from '../routes/gateway';
import {
  GATEWAY_DELEGATION_HEADER,
  HttpsCustomDomainTransport,
  MAX_GATEWAY_REQUEST_BYTES,
  MAX_GATEWAY_RESPONSE_BYTES,
  resolveGatewayTimeoutMs,
} from '../gateway/app-transport';
import { canonicalizeGatewayRequestTarget } from '../gateway/route-policy';
import {
  DELEGATION_JWT_TYP,
  MAX_DELEGATION_TTL_SECONDS,
  generateEs256KeyPair,
  parseCompactJwtUnverified,
  verifyDelegationJwt,
} from '../foundation/delegation-jwt';
import {
  activateCoreSigningKey,
  registerCoreSigningKey,
  resolveVerifiableCoreKey,
  revokeCoreSigningKey,
} from '../foundation/key-lifecycle';
import {
  MANIFEST_SCHEMA_V2,
  signReleaseDescriptor,
} from '../foundation/manifest-validator';
import {
  activateLocalInstallation,
  createOrStageLocalInstallation,
  disableLocalInstallation,
  registerTrustedProvisionedHost,
  revokeProvisionedHost,
  signOperatorAdapterPlan,
  uninstallLocalInstallationRetainData,
} from '../foundation/registry-repo';
import { sha256Hex } from '../utils/crypto';

const MIGRATION_0017_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0017_foundation_registry.sql');
const MIGRATION_0018_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0018_keys_and_replay.sql');
const TEST_JWT_SECRET = 'test-only-gateway-jwt-secret-32-chars-min';
const TEST_INSTANCE_ID = 'inst-gw-01';
const TEST_ISSUER = `wb-inst:${TEST_INSTANCE_ID}`;

/**
 * Isolated real SQLite-backed D1Database adapter using Node's built-in node:sqlite.
 * Loads real migrations 0017/0018 + Core auth/RBAC/settings tables for Drizzle & raw SQL queries.
 */
function createGatewayTestSqliteD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');

  raw.exec(`
    CREATE TABLE wb_roles (
      id text PRIMARY KEY NOT NULL,
      name text NOT NULL,
      slug text NOT NULL UNIQUE,
      description text,
      is_system integer DEFAULT 0,
      created_at text DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_users (
      id text PRIMARY KEY NOT NULL,
      email text NOT NULL UNIQUE,
      password_hash text NOT NULL,
      name text NOT NULL,
      avatar_url text,
      role_id text REFERENCES wb_roles(id),
      status text DEFAULT 'active' NOT NULL,
      last_login_at text,
      created_at text DEFAULT (datetime('now')),
      updated_at text DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_sessions (
      id text PRIMARY KEY NOT NULL,
      user_id text NOT NULL REFERENCES wb_users(id) ON DELETE CASCADE,
      token_hash text NOT NULL UNIQUE,
      refresh_token_hash text UNIQUE,
      ip_address text,
      user_agent text,
      expires_at text NOT NULL,
      created_at text DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_permissions (
      id text PRIMARY KEY NOT NULL,
      slug text NOT NULL UNIQUE,
      name text NOT NULL,
      module text NOT NULL,
      description text
    );
    CREATE TABLE wb_role_permissions (
      role_id text NOT NULL REFERENCES wb_roles(id) ON DELETE CASCADE,
      permission_id text NOT NULL REFERENCES wb_permissions(id) ON DELETE CASCADE,
      PRIMARY KEY (role_id, permission_id)
    );
    CREATE TABLE wb_user_permissions (
      user_id text NOT NULL REFERENCES wb_users(id) ON DELETE CASCADE,
      permission_id text NOT NULL REFERENCES wb_permissions(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, permission_id)
    );
    CREATE TABLE wb_api_keys (
      id text PRIMARY KEY NOT NULL,
      name text NOT NULL,
      key_prefix text NOT NULL,
      secret_hash text NOT NULL UNIQUE,
      scopes text NOT NULL,
      status text DEFAULT 'active' NOT NULL,
      last_used_at text,
      expires_at text,
      created_by text REFERENCES wb_users(id),
      created_at text DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_settings (
      key text PRIMARY KEY NOT NULL,
      value text NOT NULL,
      group_name text DEFAULT 'general' NOT NULL,
      created_at text DEFAULT (datetime('now')) NOT NULL,
      updated_at text DEFAULT (datetime('now')) NOT NULL
    );
    CREATE TABLE wb_media (
      id text PRIMARY KEY NOT NULL,
      parent_id text,
      filename text NOT NULL,
      r2_key text NOT NULL UNIQUE,
      url text NOT NULL,
      mime_type text,
      size integer,
      created_at text NOT NULL DEFAULT (datetime('now'))
    );
  `);

  raw.exec(fs.readFileSync(MIGRATION_0017_PATH, 'utf8'));
  raw.exec(fs.readFileSync(MIGRATION_0018_PATH, 'utf8'));

  const db = {
    prepare(query: string) {
      let params: unknown[] = [];
      const stmtApi: any = {
        bind(...args: unknown[]) {
          params = args;
          return stmtApi;
        },
        async first() {
          const stmt = raw.prepare(query);
          const row = stmt.get(...(params as any[]));
          return row ?? null;
        },
        async all() {
          const stmt = raw.prepare(query);
          const results = stmt.all(...(params as any[]));
          return { results, success: true, meta: {} };
        },
        async raw() {
          const stmt = raw.prepare(query);
          const rows = stmt.all(...(params as any[])) as Record<string, unknown>[];
          return rows.map((r) => Object.values(r));
        },
        async run() {
          const stmt = raw.prepare(query);
          const info = stmt.run(...(params as any[]));
          return { success: true, meta: { changes: Number(info.changes ?? 0) } };
        },
        _execSync() {
          const stmt = raw.prepare(query);
          const info = stmt.run(...(params as any[]));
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
      raw.exec(sqlText);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;

  return { db, raw };
}

async function generateExportableEs256KeyPair() {
  const kp = await generateEs256KeyPair();
  const privJwk = (await crypto.subtle.exportKey('jwk', kp.privateKey)) as JsonWebKey;
  return { ...kp, privateJwk: privJwk };
}

function makeV2Manifest(overrides: Record<string, unknown> = {}) {
  const routes = {
    public: [
      { method: 'GET', path: '/v1/public/catalog', requiredScopes: ['sample-app.public.read'] },
      { method: 'HEAD', path: '/v1/public/status', requiredScopes: ['sample-app.public.read'] },
    ],
    admin: [
      { method: 'GET', path: '/v1/items', requiredScopes: ['sample-app.items.read'] },
      { method: 'GET', path: '/v1/items/:id', requiredScopes: ['sample-app.items.read'] },
      { method: 'POST', path: '/v1/items', requiredScopes: ['sample-app.items.write'] },
      { method: 'PUT', path: '/v1/items/:id', requiredScopes: ['sample-app.items.read', 'sample-app.items.write'] },
      { method: 'DELETE', path: '/v1/items/:id', requiredScopes: ['sample-app.items.write'] },
    ],
  };

  return {
    schemaVersion: MANIFEST_SCHEMA_V2,
    identity: {
      slug: 'sample-app',
      name: 'Sample App',
      version: '2.0.0',
      publisher: 'first-party',
      license: 'AGPL-3.0-only',
    },
    compatibility: {
      core: '>=3.0.0 <4.0.0',
      sdk: '>=3.0.0 <4.0.0',
      ui: '>=3.0.0 <4.0.0',
      minInfraProfile: 'free',
    },
    dependencies: { required: [], optional: [] },
    backend: {
      workerEntry: 'api/dist/index.js',
      transportCapabilities: ['https-custom-domain'],
      readinessPath: '/_internal/ready',
      routes,
    },
    permissions: [
      { slug: 'sample-app.items.read', description: 'Read items' },
      { slug: 'sample-app.items.write', description: 'Write items' },
      { slug: 'sample-app.public.read', description: 'Read public catalog' },
    ],
    capabilities: [],
    menus: [],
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

async function setupGatewayFixture(opts?: {
  manifest?: Record<string, unknown>;
  routesAllowlistJson?: string;
  originHost?: string;
}) {
  const { db, raw } = createGatewayTestSqliteD1();
  const coreK1 = await generateExportableEs256KeyPair();
  const publisherKp = await generateEs256KeyPair();
  const adapterKp = await generateEs256KeyPair();

  let currentNowMs = Date.now();
  const nowMs = () => currentNowMs;
  const setNowMs = (ms: number) => {
    currentNowMs = ms;
  };

  // Register & activate Core ES256 signing key
  await registerCoreSigningKey(db, { kid: 'core-k1', publicJwk: coreK1.publicJwk, nowMs: currentNowMs });
  const actKey = await activateCoreSigningKey(db, { kid: 'core-k1', nowMs: currentNowMs });
  assert.equal(actKey.ok, true);

  // Seed active roles, permissions, users, sessions, and API keys
  raw.exec(`
    INSERT INTO wb_roles (id, name, slug, is_system) VALUES
      ('role-owner', 'Owner', 'owner', 1),
      ('role-reader', 'Reader', 'reader', 0),
      ('role-editor', 'Editor', 'editor', 0);

    INSERT INTO wb_permissions (id, slug, name, module) VALUES
      ('perm-read', 'sample-app.items.read', 'Read Items', 'sample-app'),
      ('perm-write', 'sample-app.items.write', 'Write Items', 'sample-app'),
      ('perm-apps-view', 'apps:view', 'Apps View', 'core');

    INSERT INTO wb_role_permissions (role_id, permission_id) VALUES
      ('role-reader', 'perm-read'),
      ('role-editor', 'perm-read');

    INSERT INTO wb_users (id, email, password_hash, name, role_id, status) VALUES
      ('usr-owner', 'owner@example.com', 'hash', 'Owner User', 'role-owner', 'active'),
      ('usr-reader', 'reader@example.com', 'hash', 'Reader User', 'role-reader', 'active'),
      ('usr-editor', 'editor@example.com', 'hash', 'Editor User', 'role-editor', 'active'),
      ('usr-inactive', 'inactive@example.com', 'hash', 'Inactive User', 'role-owner', 'suspended');

    INSERT INTO wb_user_permissions (user_id, permission_id) VALUES
      ('usr-editor', 'perm-write');
  `);

  const futureExpiry = new Date(currentNowMs + 3_600_000).toISOString();
  const pastExpiry = new Date(currentNowMs - 60_000).toISOString();
  raw
    .prepare(
      `INSERT INTO wb_sessions (id, user_id, token_hash, expires_at) VALUES
        ('sid-owner', 'usr-owner', 'th-owner', ?1),
        ('sid-reader', 'usr-reader', 'th-reader', ?1),
        ('sid-editor', 'usr-editor', 'th-editor', ?1),
        ('sid-inactive', 'usr-inactive', 'th-inactive', ?1),
        ('sid-expired', 'usr-reader', 'th-expired', ?2)`
    )
    .run(futureExpiry, pastExpiry);

  const apiKeyReadPlain = 'wb_sk_test_read_only_key_0001';
  const apiKeyWildcardPlain = 'wb_sk_test_wildcard_key_0002';
  const apiKeyExpiredPlain = 'wb_sk_test_expired_key_0003';

  raw
    .prepare(
      `INSERT INTO wb_api_keys (id, name, key_prefix, secret_hash, scopes, status, expires_at) VALUES
        ('key-read', 'Read Key', 'wb_sk_read', ?1, '["sample-app.items.read"]', 'active', ?4),
        ('key-wild', 'Wild Key', 'wb_sk_wild', ?2, '["*"]', 'active', ?4),
        ('key-exp', 'Exp Key', 'wb_sk_exp', ?3, '["sample-app.items.read"]', 'active', ?5)`
    )
    .run(
      await sha256Hex(apiKeyReadPlain),
      await sha256Hex(apiKeyWildcardPlain),
      await sha256Hex(apiKeyExpiredPlain),
      futureExpiry,
      pastExpiry
    );

  // Stage, provision & activate Manifest v2.0.0 app in Local Registry
  const manifest = opts?.manifest ?? makeV2Manifest();
  const slug = String((manifest.identity as any).slug);
  const version = String((manifest.identity as any).version);
  const digest = 'a'.repeat(64);
  const originHost = opts?.originHost ?? 'app-sample.example.com';
  const routesAllowlistJson =
    opts?.routesAllowlistJson ?? JSON.stringify((manifest.backend as any)?.routes ?? { public: [], admin: [] });

  const staged = await createOrStageLocalInstallation(db, {
    slug,
    releaseId: `rel_${slug}_${version}`,
    version,
    digest,
    manifestJson: JSON.stringify(manifest),
    routesAllowlistJson,
    dependenciesJson: '{"required":[],"optional":[]}',
    assetIntegrityJson: '{}',
  });

  const descJwt = await signReleaseDescriptor(
    {
      schemaVersion: '1.0.0',
      releaseId: staged.release_id,
      artifactType: 'app',
      slug,
      version,
      bundleSha256: digest,
      migrationsDigests: [],
      assetIntegrityManifest: {},
      issuedAt: Math.floor(currentNowMs / 1000) - 60,
      publisher: 'first-party',
    },
    'pub-k1',
    publisherKp.privateKey
  );
  const planJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'plan_init_1',
      slug,
      instanceId: TEST_INSTANCE_ID,
      originHost,
      workerScriptId: `wb-app-${slug}`,
      releaseDigest: digest,
      installationEpoch: staged.revocation_epoch,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'usr-owner',
      approvedAt: Math.floor(currentNowMs / 1000) - 30,
    },
    'adapter-k1',
    adapterKp.privateKey
  );
  const reg = await registerTrustedProvisionedHost(db, {
    signedDescriptorJwt: descJwt,
    signedAdapterPlanJwt: planJwt,
    expectedInstanceId: TEST_INSTANCE_ID,
    allowedZoneSuffix: 'example.com',
    resolvePublisherKey: async (kid) => (kid === 'pub-k1' ? publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === 'adapter-k1' ? adapterKp.publicJwk : null),
  });
  assert.equal(reg.ok, true);

  const act = await activateLocalInstallation(db, {
    slug,
    expectedInstanceId: TEST_INSTANCE_ID,
    observedVersion: version,
    observedDigest: digest,
    expectedRevocationEpoch: staged.revocation_epoch,
  });
  assert.equal(act.ok, true);

  const signUserJwt = async (sub: string, sid: string) =>
    sign(
      {
        sub,
        sid,
        exp: Math.floor(currentNowMs / 1000) + 1800,
      },
      TEST_JWT_SECRET,
      'HS256'
    );

  const baseEnv: Record<string, any> = {
    DB: db,
    JWT_SECRET: TEST_JWT_SECRET,
    STORAGE: {} as R2Bucket,
    CORE_INSTANCE_ID: TEST_INSTANCE_ID,
    CORE_ISSUER: TEST_ISSUER,
    CORE_SIGNING_PRIVATE_KEY_JWK: JSON.stringify({ ...coreK1.privateJwk, kid: 'core-k1' }),
    CORE_SIGNING_KEY_ID: 'core-k1',
    GATEWAY_ALLOWED_ZONE_SUFFIX: 'example.com',
    GATEWAY_REQUEST_TIMEOUT_MS: '5000',
  };

  return {
    db,
    raw,
    coreK1,
    publisherKp,
    adapterKp,
    originHost,
    digest,
    baseEnv,
    nowMs,
    setNowMs,
    signUserJwt,
    tokens: {
      ownerJwt: await signUserJwt('usr-owner', 'sid-owner'),
      readerJwt: await signUserJwt('usr-reader', 'sid-reader'),
      editorJwt: await signUserJwt('usr-editor', 'sid-editor'),
      inactiveJwt: await signUserJwt('usr-inactive', 'sid-inactive'),
      expiredSessionJwt: await signUserJwt('usr-reader', 'sid-expired'),
      apiKeyReadPlain,
      apiKeyWildcardPlain,
      apiKeyExpiredPlain,
    },
  };
}

test('WP-P2-02A Auth, RBAC (owner vs non-owner read/write), API key (no wildcard) & Foundation Delegation JWT contract', async () => {
  const fx = await setupGatewayFixture();
  const capturedCalls: Array<{ url: string; init?: RequestInit }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    capturedCalls.push({ url: String(input), init });
    return new Response(JSON.stringify({ ok: true, items: [1, 2] }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': 'evil=1; Path=/',
        'X-Internal-Debug': 'should-strip',
        ETag: '"v1"',
      },
    });
  };

  const app = createGatewayApp({ fetchImpl: mockFetch, nowMs: fx.nowMs });

  // 1. Missing auth / revoked session / inactive user -> 401
  const noAuthRes = await app.fetch(new Request('https://api.example.com/v1/apps/sample-app/v1/items'), fx.baseEnv as any);
  assert.equal(noAuthRes.status, 401);

  const expSessRes = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.expiredSessionJwt}` },
    }),
    fx.baseEnv as any
  );
  assert.equal(expSessRes.status, 401);

  const inactiveRes = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.inactiveJwt}` },
    }),
    fx.baseEnv as any
  );
  assert.equal(inactiveRes.status, 401);

  // 2. Non-owner reader: GET passes with least-privilege scope; POST (write) and PUT (read+write) fail 403!
  const readerGet = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items?page=1', {
      headers: {
        Authorization: `Bearer ${fx.tokens.readerJwt}`,
        Cookie: 'session=secret-cookie',
        'X-Forwarded-Host': 'evil.attacker.com',
        'X-Correlation-Id': 'corr-read-01',
      },
    }),
    fx.baseEnv as any
  );
  assert.equal(readerGet.status, 200);
  assert.equal(readerGet.headers.get('cache-control'), 'private, no-store');
  assert.equal(readerGet.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(readerGet.headers.get('set-cookie'), null);
  assert.equal(readerGet.headers.get('x-internal-debug'), null);
  assert.equal(readerGet.headers.get('etag'), '"v1"');
  assert.equal(readerGet.headers.get('x-correlation-id'), 'corr-read-01');
  assert.ok(readerGet.headers.get('server-timing')?.includes('reg;dur='));

  assert.equal(capturedCalls.length, 1);
  assert.equal(capturedCalls[0].url, 'https://app-sample.example.com/v1/items?page=1');
  assert.equal(capturedCalls[0].init?.redirect, 'manual');
  const outHeaders = new Headers(capturedCalls[0].init?.headers);
  assert.equal(outHeaders.get('authorization'), null);
  assert.equal(outHeaders.get('cookie'), null);
  assert.equal(outHeaders.get('x-forwarded-host'), null);
  const delegationJwt = outHeaders.get(GATEWAY_DELEGATION_HEADER) || '';
  assert.ok(delegationJwt);

  const parsedRaw = parseCompactJwtUnverified(delegationJwt);
  assert.ok(parsedRaw);
  assert.equal(parsedRaw.header.typ, DELEGATION_JWT_TYP);
  assert.equal('sid' in parsedRaw.payload, false); // F-R5-01: no invented sid claim
  assert.equal('actor_type' in parsedRaw.payload, false);

  const verified = await verifyDelegationJwt({
    token: delegationJwt,
    expectedIssuer: TEST_ISSUER,
    expectedAudience: fx.originHost,
    expectedInstanceId: TEST_INSTANCE_ID,
    expectedTargetSlug: 'sample-app',
    minRevocationEpoch: 1,
    resolvePublicKey: (kid) => resolveVerifiableCoreKey(fx.db, kid, fx.nowMs()),
    requiredScope: 'sample-app.items.read',
    nowSec: Math.floor(fx.nowMs() / 1000),
  });
  assert.equal(verified.ok, true);
  if (verified.ok) {
    assert.equal(verified.claims.caller_service, 'core-gateway');
    assert.equal(verified.claims.auth_ctx, 'user_delegated');
    assert.equal(verified.claims.sub, 'usr-reader');
    assert.deepEqual(verified.claims.scope, ['sample-app.items.read']);
    assert.equal(verified.claims.exp - verified.claims.iat, 45);
    assert.ok(verified.claims.exp - verified.claims.iat <= MAX_DELEGATION_TTL_SECONDS);
  }

  // Non-owner reader CANNOT POST (write) or PUT (requires both read & write) — non-empty scope set is NOT enough!
  const readerPost = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx.tokens.readerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'nope' }),
    }),
    fx.baseEnv as any
  );
  assert.equal(readerPost.status, 403);

  const readerPut = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items/42', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${fx.tokens.readerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'nope' }),
    }),
    fx.baseEnv as any
  );
  assert.equal(readerPut.status, 403);

  // 3. Editor (role read + direct user write override) succeeds on PUT with BOTH required scopes
  const editorPut = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items/42', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${fx.tokens.editorJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'ok' }),
    }),
    fx.baseEnv as any
  );
  assert.equal(editorPut.status, 200);
  const editorJwt = new Headers(capturedCalls[1].init?.headers).get(GATEWAY_DELEGATION_HEADER) || '';
  const editorVer = await verifyDelegationJwt({
    token: editorJwt,
    expectedIssuer: TEST_ISSUER,
    expectedAudience: fx.originHost,
    expectedInstanceId: TEST_INSTANCE_ID,
    expectedTargetSlug: 'sample-app',
    minRevocationEpoch: 1,
    resolvePublicKey: (kid) => resolveVerifiableCoreKey(fx.db, kid, fx.nowMs()),
    nowSec: Math.floor(fx.nowMs() / 1000),
  });
  assert.equal(editorVer.ok, true);
  if (editorVer.ok) {
    assert.deepEqual(editorVer.claims.scope, ['sample-app.items.read', 'sample-app.items.write']);
  }

  // 4. Owner receives explicit non-wildcard least-privilege scope (NEVER `*`), and still blocked on undeclared route
  const ownerPost = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'owner-created' }),
    }),
    fx.baseEnv as any
  );
  assert.equal(ownerPost.status, 200);
  const ownerDelegation = new Headers(capturedCalls[2].init?.headers).get(GATEWAY_DELEGATION_HEADER) || '';
  const ownerVer = await verifyDelegationJwt({
    token: ownerDelegation,
    expectedIssuer: TEST_ISSUER,
    expectedAudience: fx.originHost,
    expectedInstanceId: TEST_INSTANCE_ID,
    expectedTargetSlug: 'sample-app',
    minRevocationEpoch: 1,
    resolvePublicKey: (kid) => resolveVerifiableCoreKey(fx.db, kid, fx.nowMs()),
    nowSec: Math.floor(fx.nowMs() / 1000),
  });
  assert.equal(ownerVer.ok, true);
  if (ownerVer.ok) {
    assert.deepEqual(ownerVer.claims.scope, ['sample-app.items.write']); // Least privilege, no wildcard
  }

  const ownerUndeclared = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/internal-secret', {
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
    }),
    fx.baseEnv as any
  );
  assert.equal(ownerUndeclared.status, 403);

  // 5. API key: wildcard `*` is NEVER expanded (403); explicit read key passes GET and fails POST (403); expired key fails 401
  const wildKeyRes = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.apiKeyWildcardPlain}` },
    }),
    fx.baseEnv as any
  );
  assert.equal(wildKeyRes.status, 403);

  const readKeyGet = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.apiKeyReadPlain}` },
    }),
    fx.baseEnv as any
  );
  assert.equal(readKeyGet.status, 200);

  const readKeyPost = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx.tokens.apiKeyReadPlain}`, 'Content-Type': 'application/json' },
      body: '{}',
    }),
    fx.baseEnv as any
  );
  assert.equal(readKeyPost.status, 403);

  const expKeyRes = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.apiKeyExpiredPlain}` },
    }),
    fx.baseEnv as any
  );
  assert.equal(expKeyRes.status, 401);
});

test('WP-P2-02A Public anonymous routes: GET/HEAD allowlist, no implicit HEAD fallback, no public mutations, anonymous_public JWT', async () => {
  const fx = await setupGatewayFixture();
  const captured: Array<{ url: string; method?: string; headers: Headers }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    captured.push({ url: String(input), method: init?.method, headers: new Headers(init?.headers) });
    return new Response(JSON.stringify({ catalog: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=120' },
    });
  };

  const app = createGatewayApp({ fetchImpl: mockFetch, nowMs: fx.nowMs });

  // 1. Declared GET public route succeeds with anonymous_public delegation JWT (sub === null)
  const pubGet = await app.fetch(
    new Request('https://api.example.com/v1/public/apps/sample-app/v1/public/catalog?limit=10'),
    fx.baseEnv as any
  );
  assert.equal(pubGet.status, 200);
  // F-R6-03: Public App Gateway ALWAYS forces Cache-Control: no-store regardless of upstream cache headers
  assert.equal(pubGet.headers.get('cache-control'), 'no-store');
  assert.equal(pubGet.headers.get('pragma'), 'no-cache');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, 'https://app-sample.example.com/v1/public/catalog?limit=10');

  const pubToken = captured[0].headers.get(GATEWAY_DELEGATION_HEADER) || '';
  const pubVer = await verifyDelegationJwt({
    token: pubToken,
    expectedIssuer: TEST_ISSUER,
    expectedAudience: fx.originHost,
    expectedInstanceId: TEST_INSTANCE_ID,
    expectedTargetSlug: 'sample-app',
    minRevocationEpoch: 1,
    resolvePublicKey: (kid) => resolveVerifiableCoreKey(fx.db, kid, fx.nowMs()),
    requiredScope: 'sample-app.public.read',
    nowSec: Math.floor(fx.nowMs() / 1000),
  });
  assert.equal(pubVer.ok, true);
  if (pubVer.ok) {
    assert.equal(pubVer.claims.auth_ctx, 'anonymous_public');
    assert.equal(pubVer.claims.sub, null);
    assert.equal(pubVer.claims.caller_service, 'core-gateway');
    assert.deepEqual(pubVer.claims.scope, ['sample-app.public.read']);
  }

  // 2. NO implicit HEAD fallback when only GET is declared
  const implicitHead = await app.fetch(
    new Request('https://api.example.com/v1/public/apps/sample-app/v1/public/catalog', { method: 'HEAD' }),
    fx.baseEnv as any
  );
  assert.equal(implicitHead.status, 403);

  // 3. Explicitly declared HEAD succeeds with empty body
  const explicitHead = await app.fetch(
    new Request('https://api.example.com/v1/public/apps/sample-app/v1/public/status', { method: 'HEAD' }),
    fx.baseEnv as any
  );
  assert.equal(explicitHead.status, 200);
  assert.equal(await explicitHead.text(), '');

  // 4. Undeclared public POST fails closed 403; disallowed public DELETE fails closed 405; admin route via public prefix fails closed 403
  const pubPost = await app.fetch(
    new Request('https://api.example.com/v1/public/apps/sample-app/v1/public/catalog', {
      method: 'POST',
      body: '{}',
    }),
    fx.baseEnv as any
  );
  assert.equal(pubPost.status, 403);

  const pubDelete = await app.fetch(
    new Request('https://api.example.com/v1/public/apps/sample-app/v1/public/catalog', {
      method: 'DELETE',
    }),
    fx.baseEnv as any
  );
  assert.equal(pubDelete.status, 405);

  const adminViaPublic = await app.fetch(
    new Request('https://api.example.com/v1/public/apps/sample-app/v1/items'),
    fx.baseEnv as any
  );
  assert.equal(adminViaPublic.status, 403);
});

test('WP-P2-02A Fail-closed policy & registry checks: v1 rejection, unknown schema, drift, inactive/revoked/mismatch', async () => {
  const fx = await setupGatewayFixture();
  let fetchCount = 0;
  const app = createGatewayApp({
    fetchImpl: async () => {
      fetchCount++;
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    nowMs: fx.nowMs,
  });

  const callGet = (env = fx.baseEnv) =>
    app.fetch(
      new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
        headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
      }),
      env as any
    );

  // 1. Manifest v1.0.0 MUST fail closed at Generic Gateway v2 (zero auto-conversion)
  const v1Manifest = {
    ...makeV2Manifest(),
    schemaVersion: '1.0.0',
    backend: {
      workerEntry: 'api/dist/index.js',
      transportCapabilities: ['https-custom-domain'],
      readinessPath: '/_internal/ready',
      routes: { public: [], admin: [{ method: '*', path: '/v1/items/*' }] },
    },
  };
  fx.raw.prepare(`UPDATE wb_local_installations SET manifest_json = ?1 WHERE slug = 'sample-app'`).run(JSON.stringify(v1Manifest));
  const v1Res = await callGet();
  assert.equal(v1Res.status, 503);
  assert.equal((await v1Res.json() as any).error_code, 'INELIGIBLE_MANIFEST_VERSION');

  // 2. Unknown schemaVersion -> 503
  fx.raw
    .prepare(`UPDATE wb_local_installations SET manifest_json = ?1 WHERE slug = 'sample-app'`)
    .run(JSON.stringify(makeV2Manifest({ schemaVersion: '9.9.9' })));
  assert.equal((await callGet()).status, 503);

  // 3. Manifest identity.version drift from observed_version -> 503
  fx.raw
    .prepare(`UPDATE wb_local_installations SET manifest_json = ?1 WHERE slug = 'sample-app'`)
    .run(JSON.stringify(makeV2Manifest({ identity: { ...makeV2Manifest().identity, version: '2.9.9' } })));
  const driftVerRes = await callGet();
  assert.equal(driftVerRes.status, 503);
  assert.equal((await driftVerRes.json() as any).error_code, 'MANIFEST_RELEASE_MISMATCH');

  // 4. Restore valid v2 manifest, then corrupt routes_allowlist_json -> 503
  fx.raw
    .prepare(`UPDATE wb_local_installations SET manifest_json = ?1, routes_allowlist_json = '{"public":[],"admin":[]}' WHERE slug = 'sample-app'`)
    .run(JSON.stringify(makeV2Manifest()));
  const policyDrift = await callGet();
  assert.equal(policyDrift.status, 503);
  assert.equal((await policyDrift.json() as any).error_code, 'POLICY_MANIFEST_MISMATCH');

  // Restore exact routes_allowlist_json
  fx.raw
    .prepare(`UPDATE wb_local_installations SET routes_allowlist_json = ?1 WHERE slug = 'sample-app'`)
    .run(JSON.stringify(makeV2Manifest().backend.routes));

  // 5. Wrong CORE_INSTANCE_ID -> 404
  assert.equal((await callGet({ ...fx.baseEnv, CORE_INSTANCE_ID: 'inst-other' })).status, 404);

  // 6. Mismatched provisioned host release_digest -> 404
  fx.raw.prepare(`UPDATE wb_provisioned_hosts SET release_digest = ?1 WHERE slug = 'sample-app'`).run('b'.repeat(64));
  assert.equal((await callGet()).status, 404);
  fx.raw.prepare(`UPDATE wb_provisioned_hosts SET release_digest = ?1 WHERE slug = 'sample-app'`).run(fx.digest);

  // 7. Disabled / revoked host / uninstalled -> immediate 404 (authoritative D1, no isolate cache)
  await disableLocalInstallation(fx.db, 'sample-app');
  assert.equal((await callGet()).status, 404);

  // Re-activate at bumped epoch=2, verify revokeProvisionedHost & uninstallLocalInstallationRetainData
  const react = await activateLocalInstallation(fx.db, {
    slug: 'sample-app',
    expectedInstanceId: TEST_INSTANCE_ID,
    observedVersion: '2.0.0',
    observedDigest: fx.digest,
    expectedRevocationEpoch: 2,
  });
  assert.equal(react.ok, true);
  assert.equal((await callGet()).status, 200);
  assert.equal(fetchCount, 1);

  await revokeProvisionedHost(fx.db, { slug: 'sample-app' });
  assert.equal((await callGet()).status, 404);

  await uninstallLocalInstallationRetainData(fx.db, 'sample-app');
  assert.equal((await callGet()).status, 404);
  assert.equal(fetchCount, 1);
});

test('WP-P2-02A Signing key verification & /v1/public/jwks filtering (F-R5-05)', async () => {
  const fx = await setupGatewayFixture();
  const otherKey = await generateExportableEs256KeyPair();
  const pendingKey = await generateExportableEs256KeyPair();
  const retiredKey = await generateExportableEs256KeyPair();

  // Register pending + rotate core-k2 so core-k1 enters verify_only (300s overlap), and add expired verify_only
  await registerCoreSigningKey(dbRef(fx), { kid: 'core-pending', publicJwk: pendingKey.publicJwk, nowMs: fx.nowMs() });
  await registerCoreSigningKey(dbRef(fx), { kid: 'core-k2', publicJwk: otherKey.publicJwk, nowMs: fx.nowMs() });
  await registerCoreSigningKey(dbRef(fx), { kid: 'core-expired-vo', publicJwk: retiredKey.publicJwk, nowMs: fx.nowMs() });
  fx.raw
    .prepare(
      `UPDATE wb_signing_keys SET state = 'verify_only', retire_after = ?1 WHERE kid = 'core-expired-vo'`
    )
    .run(new Date(fx.nowMs() - 10_000).toISOString());

  let fetchCalls = 0;
  const app = createGatewayApp({
    fetchImpl: async () => {
      fetchCalls++;
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    nowMs: fx.nowMs,
  });

  // 1. Mismatched private key (different keypair) -> 503 SIGNING_KEY_MISMATCH
  const mismatchKeyRes = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
    }),
    {
      ...fx.baseEnv,
      CORE_SIGNING_PRIVATE_KEY_JWK: JSON.stringify({ ...otherKey.privateJwk, kid: 'core-k1' }),
    } as any
  );
  assert.equal(mismatchKeyRes.status, 503);
  assert.equal((await mismatchKeyRes.json() as any).error_code, 'SIGNING_KEY_MISMATCH');

  // 2. Tampered scalar `d` (public x/y copied from active core-k1, private `d` taken from otherKey!) -> caught by live signature self-check!
  const tamperedPrivateJwk = {
    ...fx.coreK1.privateJwk,
    d: otherKey.privateJwk.d,
    kid: 'core-k1',
  };
  const tamperedRes = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
    }),
    {
      ...fx.baseEnv,
      CORE_SIGNING_PRIVATE_KEY_JWK: JSON.stringify(tamperedPrivateJwk),
    } as any
  );
  assert.equal(tamperedRes.status, 503);
  assert.equal((await tamperedRes.json() as any).error_code, 'SIGNING_KEY_MISMATCH');
  assert.equal(fetchCalls, 0);

  // 3. Rotate to core-k2 -> core-k1 is now verify_only (unexpired); /v1/public/jwks returns ONLY active core-k2 + unexpired verify_only core-k1
  const rot = await activateCoreSigningKey(fx.db, { kid: 'core-k2', overlapSeconds: 300, nowMs: fx.nowMs() });
  assert.equal(rot.ok, true);

  const jwksRes = await app.fetch(new Request('https://api.example.com/v1/public/jwks'), fx.baseEnv as any);
  assert.equal(jwksRes.status, 200);
  assert.equal(jwksRes.headers.get('cache-control'), 'public, max-age=30, must-revalidate');
  assert.equal(jwksRes.headers.get('x-content-type-options'), 'nosniff');
  const jwksBody = (await jwksRes.json()) as { keys: Array<Record<string, unknown>> };
  const kids = jwksBody.keys.map((k) => k.kid);
  assert.deepEqual(kids, ['core-k2', 'core-k1']);
  for (const k of jwksBody.keys) {
    assert.equal('d' in k, false);
    assert.deepEqual(Object.keys(k).sort(), ['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y']);
  }

  // 4. Revoke active core-k2 -> disappears immediately from JWKS and Gateway refuses to sign (503)
  await revokeCoreSigningKey(fx.db, { kid: 'core-k2', nowMs: fx.nowMs() });
  const jwksAfterRevoke = (await (
    await app.fetch(new Request('https://api.example.com/v1/public/jwks'), fx.baseEnv as any)
  ).json()) as { keys: Array<{ kid: string }> };
  assert.deepEqual(jwksAfterRevoke.keys.map((k) => k.kid), ['core-k1']);

  const afterRevokeRes = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
    }),
    {
      ...fx.baseEnv,
      CORE_SIGNING_PRIVATE_KEY_JWK: JSON.stringify({ ...otherKey.privateJwk, kid: 'core-k2' }),
      CORE_SIGNING_KEY_ID: 'core-k2',
    } as any
  );
  assert.equal(afterRevokeRes.status, 503);
  assert.equal(fetchCalls, 0);
});

function dbRef(fx: { db: D1Database }): D1Database {
  return fx.db;
}

test('WP-P2-02A Ambiguity, spoofed headers, redirect blocking, stream byte limits, timeout cancellation & unsafe HTML/SVG blocking (F-R5-06)', async () => {
  const fx = await setupGatewayFixture();
  assert.equal(resolveGatewayTimeoutMs(undefined), 8000);
  assert.equal(resolveGatewayTimeoutMs('200'), 1000);
  assert.equal(resolveGatewayTimeoutMs('99999'), 15000);
  assert.equal(resolveGatewayTimeoutMs('4500'), 4500);

  // Direct canonicalizer catches raw dot-segments and single-encoded %2e%2e before WHATWG URL collapsing
  assert.equal(
    canonicalizeGatewayRequestTarget({
      rawRequestUrl: 'https://api.example.com/v1/apps/sample-app/v1/../secret',
      mountPrefix: '/v1/apps/sample-app',
    }).ok,
    false
  );
  assert.equal(
    canonicalizeGatewayRequestTarget({
      rawRequestUrl: 'https://api.example.com/v1/apps/sample-app/v1/%2e%2e/items',
      mountPrefix: '/v1/apps/sample-app',
    }).ok,
    false
  );

  let fetchCalls = 0;
  const app = createGatewayApp({
    fetchImpl: async () => {
      fetchCalls++;
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    nowMs: fx.nowMs,
  });

  // 1. Double-encoded traversal / encoded slash & backslash / null byte / double slash / trailing slash / empty or nested query -> 400
  const badUrls = [
    'https://api.example.com/v1/apps/sample-app/v1/%252e%252e/items',
    'https://api.example.com/v1/apps/sample-app/v1/%2f/items',
    'https://api.example.com/v1/apps/sample-app/v1/%5c/items',
    'https://api.example.com/v1/apps/sample-app/v1/%00/items',
    'https://api.example.com/v1/apps/sample-app/v1/items//1',
    'https://api.example.com/v1/apps/sample-app/v1/items/',
    'https://api.example.com/v1/apps/sample-app/v1/items?',
    'https://api.example.com/v1/apps/sample-app/v1/items?a=1?b=2',
  ];
  for (const badUrl of badUrls) {
    const r = await app.fetch(
      new Request(badUrl, { headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` } }),
      fx.baseEnv as any
    );
    assert.equal(r.status, 400, `Expected 400 for ambiguous URL: ${badUrl}`);
  }

  // Disallowed HTTP method (OPTIONS without CORS preflight) -> 405
  const optionsRes = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      method: 'OPTIONS',
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
    }),
    fx.baseEnv as any
  );
  assert.equal(optionsRes.status, 405);

  // 2. Spoofed identity / delegation / broker headers -> 400 on BOTH authenticated and public routes
  const spoofHeaders = [
    ['X-User-Id', 'usr-owner'],
    ['X-Poc-Subject', 'admin'],
    ['X-WebbiOS-Delegation', 'forged.jwt.token'],
    ['X-WebbiOS-Internal-Token', 'forged'],
    ['X-WebbiOS-Broker-Assertion', 'forged'],
    ['X-Forwarded-User', 'root'],
  ] as const;
  for (const [hdr, val] of spoofHeaders) {
    const rAuth = await app.fetch(
      new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
        headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}`, [hdr]: val },
      }),
      fx.baseEnv as any
    );
    assert.equal(rAuth.status, 400, `Expected 400 for spoofed header ${hdr} on auth route`);

    const rPub = await app.fetch(
      new Request('https://api.example.com/v1/public/apps/sample-app/v1/public/catalog', {
        headers: { [hdr]: val },
      }),
      fx.baseEnv as any
    );
    assert.equal(rPub.status, 400, `Expected 400 for spoofed header ${hdr} on public route`);
  }
  assert.equal(fetchCalls, 0);

  // 3. Upstream 3xx redirect blocked fail-closed (502, sanitized without leaking Location/host)
  const redirectApp = createGatewayApp({
    fetchImpl: async (_input, init) => {
      assert.equal(init?.redirect, 'manual');
      return new Response(null, {
        status: 302,
        headers: { Location: 'http://169.254.169.254/latest/meta-data' },
      });
    },
    nowMs: fx.nowMs,
  });
  const redirRes = await redirectApp.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
    }),
    fx.baseEnv as any
  );
  assert.equal(redirRes.status, 502);
  const redirText = await redirRes.text();
  assert.equal(redirText.includes('169.254.169.254'), false);
  assert.equal(redirText.includes('app-sample.example.com'), false);
  assert.equal(JSON.parse(redirText).error_code, 'GATEWAY_REDIRECT_BLOCKED');

  // 4. Unsafe executable HTML / SVG / XML / JS / CSS responses blocked fail-closed (502)
  for (const badMime of ['text/html; charset=utf-8', 'image/svg+xml', 'application/xml', 'application/javascript', 'text/css']) {
    const unsafeApp = createGatewayApp({
      fetchImpl: async () => new Response('<script>alert(1)</script>', { status: 200, headers: { 'Content-Type': badMime } }),
      nowMs: fx.nowMs,
    });
    const unsafeRes = await unsafeApp.fetch(
      new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
        headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
      }),
      fx.baseEnv as any
    );
    assert.equal(unsafeRes.status, 502, `Expected 502 for unsafe MIME ${badMime}`);
    assert.equal((await unsafeRes.json() as any).error_code, 'UNSAFE_UPSTREAM_CONTENT_TYPE');
  }

  // 5. Request body > 256 KiB enforced on actual streamed bytes EVEN WITH falsified small Content-Length (and cancels stream!)
  let reqStreamCancelled = false;
  let reqChunksEmitted = 0;
  const oversizedReqStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      reqChunksEmitted++;
      controller.enqueue(new Uint8Array(64 * 1024));
      if (reqChunksEmitted >= 10) controller.close();
    },
    cancel() {
      reqStreamCancelled = true;
    },
  });
  const reqLimitInit: any = {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${fx.tokens.ownerJwt}`,
      'Content-Type': 'application/json',
      'Content-Length': '16', // Falsified tiny Content-Length
    },
    body: oversizedReqStream,
    duplex: 'half',
  };
  const reqLimitRes = await app.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', reqLimitInit),
    fx.baseEnv as any
  );
  assert.equal(reqLimitRes.status, 413);
  assert.equal(reqStreamCancelled, true);
  assert.ok(MAX_GATEWAY_REQUEST_BYTES === 256 * 1024);

  // 6. Response body > 2 MiB enforced on actual streamed bytes EVEN WITH missing / falsified Content-Length (and cancels upstream stream!)
  let respStreamCancelled = false;
  const oversizedRespApp = createGatewayApp({
    fetchImpl: async () => {
      let emitted = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          emitted++;
          controller.enqueue(new Uint8Array(512 * 1024));
          if (emitted >= 8) controller.close();
        },
        cancel() {
          respStreamCancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '16' },
      });
    },
    nowMs: fx.nowMs,
  });
  const respLimitRes = await oversizedRespApp.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
    }),
    fx.baseEnv as any
  );
  assert.equal(respLimitRes.status, 502);
  assert.equal((await respLimitRes.json() as any).error_code, 'UPSTREAM_RESPONSE_TOO_LARGE');
  assert.equal(respStreamCancelled, true);
  assert.ok(MAX_GATEWAY_RESPONSE_BYTES === 2 * 1024 * 1024);

  // 7. Timeout cancels BOTH stalled headers AND stalled response body read (using 1000ms clamped floor)
  let bodyCancelOnTimeout = false;
  const stalledBodyTransport = new HttpsCustomDomainTransport({
    allowedZoneSuffix: 'example.com',
    fetchImpl: async () => {
      const stalledStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([123])); // sends 1 byte then stalls forever
        },
        cancel() {
          bodyCancelOnTimeout = true;
        },
      });
      return new Response(stalledStream, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  const stalledApp = createGatewayApp({ transport: stalledBodyTransport, nowMs: fx.nowMs });
  const timeoutRes = await stalledApp.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
    }),
    { ...fx.baseEnv, GATEWAY_REQUEST_TIMEOUT_MS: '1000' } as any
  );
  assert.equal(timeoutRes.status, 504);
  assert.equal((await timeoutRes.json() as any).error_code, 'GATEWAY_TIMEOUT');
  assert.equal(bodyCancelOnTimeout, true);

  // 8. Timeout cancels stalled upstream headers (fetchImpl signal aborted)
  let headerSignalAborted = false;
  const stalledHeadersApp = createGatewayApp({
    fetchImpl: (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          headerSignalAborted = true;
          const abortErr = new Error('aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
      }),
    nowMs: fx.nowMs,
  });
  const headerTimeoutRes = await stalledHeadersApp.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
    }),
    { ...fx.baseEnv, GATEWAY_REQUEST_TIMEOUT_MS: '1000' } as any
  );
  assert.equal(headerTimeoutRes.status, 504);
  assert.equal((await headerTimeoutRes.json() as any).error_code, 'GATEWAY_TIMEOUT');
  assert.equal(headerSignalAborted, true);
});

test('WP-P2-02A Route precedence & legacy containment via workerDefault.fetch(): JWKS/Gateway mounted before public catch-all; Wiki & /seed preserved; legacy CRM proxy disabled fail-closed', async () => {
  const fx = await setupGatewayFixture();
  fx.raw.prepare(`INSERT INTO wb_settings (key, value) VALUES ('site.name', '"WebbiOS"')`).run();

  let crmBindingCalled = false;
  let crmForwardedBytes = 0;
  const legacyEnv: any = {
    ...fx.baseEnv,
    CRM_API: {
      fetch: async (_url: string, init?: RequestInit) => {
        crmBindingCalled = true;
        if (init?.body) {
          const buf = await new Response(init.body as BodyInit).arrayBuffer();
          crmForwardedBytes = buf.byteLength;
        }
        return new Response(JSON.stringify({ legacy: 'crm-ok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    },
  };

  // 1. /v1/public/jwks hits Gateway JWKS (NOT publicApp /:folder/:file catch-all!)
  const jwksRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/public/jwks'),
    legacyEnv,
    {} as any
  );
  assert.equal(jwksRes.status, 200);
  const jwksData = (await jwksRes.json()) as { keys: Array<{ kid: string }> };
  assert.deepEqual(jwksData.keys.map((k) => k.kid), ['core-k1']);

  // 2. /v1/public/apps/:slug/* hits Gateway Public route (NOT publicApp /:folder/:file!)
  const pubAppBlocked = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/public/apps/sample-app/v1/items'),
    legacyEnv,
    {} as any
  );
  assert.equal(pubAppBlocked.status, 403);
  assert.equal((await pubAppBlocked.json() as any).error_code, 'ROUTE_NOT_ALLOWLISTED');

  // 3. Legacy /v1/public/settings & /v1/public/wiki-resolve still served by publicApp
  const settingsRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/public/settings'),
    legacyEnv,
    {} as any
  );
  assert.equal(settingsRes.status, 200);

  const wikiResolveRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/public/wiki-resolve'),
    legacyEnv,
    {} as any
  );
  assert.equal(wikiResolveRes.status, 400); // publicApp's own "Missing host parameter" validation

  // 4. Legacy /v1/admin/crm/* is permanently disabled fail-closed: preserves 401/403 auth/RBAC,
  // returns 503 for authorized callers regardless of CRM_API binding, and never calls CRM_API.fetch (even on large body)
  const crmUnauth = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/admin/crm/leads', { method: 'GET' }),
    legacyEnv,
    {} as any
  );
  assert.equal(crmUnauth.status, 401);
  assert.equal(crmBindingCalled, false);

  const crmForbidden = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/admin/crm/leads', {
      method: 'GET',
      headers: { Authorization: `Bearer ${fx.tokens.readerJwt}` },
    }),
    legacyEnv,
    {} as any
  );
  assert.equal(crmForbidden.status, 403);
  assert.equal(crmBindingCalled, false);

  const largeLegacyBody = 'x'.repeat(300 * 1024);
  const crmBoundRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/admin/crm/leads', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fx.tokens.ownerJwt}`,
        Cookie: 'session=do-not-forward',
        'Content-Type': 'text/plain',
      },
      body: largeLegacyBody,
    }),
    legacyEnv,
    {} as any
  );
  assert.equal(crmBoundRes.status, 503);
  assert.equal((await crmBoundRes.json() as any).error_code, 'LEGACY_CRM_PROXY_DISABLED');
  assert.equal(crmBoundRes.headers.get('cache-control'), 'no-store');
  assert.equal(crmBoundRes.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(crmBindingCalled, false);
  assert.equal(crmForwardedBytes, 0);

  const crmRootBoundRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/admin/crm', {
      method: 'GET',
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
    }),
    legacyEnv,
    {} as any
  );
  assert.equal(crmRootBoundRes.status, 503);
  assert.equal((await crmRootBoundRes.json() as any).error_code, 'LEGACY_CRM_PROXY_DISABLED');
  assert.equal(crmBindingCalled, false);

  const crmUnboundRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/admin/crm/leads', {
      method: 'GET',
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
    }),
    fx.baseEnv as any,
    {} as any
  );
  assert.equal(crmUnboundRes.status, 503);
  assert.equal((await crmUnboundRes.json() as any).error_code, 'LEGACY_CRM_PROXY_DISABLED');
  assert.equal(crmBindingCalled, false);

  // 5. Runtime bootstrap /seed remains locked 403
  const seedRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/seed', { method: 'POST' }),
    legacyEnv,
    {} as any
  );
  assert.equal(seedRes.status, 403);
});

test('R6-REV1-A1 (F-R6-01): Single shared I/O deadline across inbound body, upstream headers/body, injectable transport & client abort (no remaining-budget re-clamp, no truncated 200)', async () => {
  const fx = await setupGatewayFixture();

  // 1. Stalled inbound request body hits shared 1000ms deadline -> 504 with ZERO upstream calls and inbound cancel invoked
  let upstreamCalls = 0;
  let inboundCancelCalled = false;
  const app1 = createGatewayApp({
    fetchImpl: async () => {
      upstreamCalls++;
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    nowMs: fx.nowMs,
  });
  const stalledInbound = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"partial":'));
    },
    cancel() {
      inboundCancelCalled = true;
    },
  });
  const inboundTimeoutInit: any = {
    method: 'POST',
    headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}`, 'Content-Type': 'application/json' },
    body: stalledInbound,
    duplex: 'half',
  };
  const tStart1 = Date.now();
  const inboundTimeoutRes = await app1.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', inboundTimeoutInit),
    { ...fx.baseEnv, GATEWAY_REQUEST_TIMEOUT_MS: '1000' } as any
  );
  const elapsed1 = Date.now() - tStart1;
  assert.equal(inboundTimeoutRes.status, 504);
  assert.equal((await inboundTimeoutRes.json() as any).error_code, 'GATEWAY_TIMEOUT');
  assert.equal(upstreamCalls, 0);
  assert.equal(inboundCancelCalled, true);
  assert.ok(elapsed1 < 2500, `Inbound timeout took too long: ${elapsed1}ms`);

  // 2. Shared budget across phases (NO reset / NO re-clamp upward of remaining budget!):
  //    Inbound body ~450ms + upstream headers ~350ms + upstream body ~450ms = ~1250ms > 1000ms total budget -> 504!
  const makeDelayedStream = (delayMs: number, payload: string, onCancel?: () => void) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload.slice(0, 2)));
        setTimeout(() => {
          try {
            controller.enqueue(new TextEncoder().encode(payload.slice(2)));
            controller.close();
          } catch {
            // Stream may already be cancelled on timeout
          }
        }, delayMs);
      },
      cancel() {
        onCancel?.();
      },
    });

  let sharedBodyCancelled = false;
  const appShared = createGatewayApp({
    fetchImpl: async (_input, init) => {
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(resolve, 350);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(t);
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
      return new Response(makeDelayedStream(450, '{"done":true}', () => { sharedBodyCancelled = true; }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
    nowMs: fx.nowMs,
  });

  const sharedInit: any = {
    method: 'POST',
    headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}`, 'Content-Type': 'application/json' },
    body: makeDelayedStream(450, '{"name":"slow"}'),
    duplex: 'half',
  };
  const tStartShared = Date.now();
  const sharedRes = await appShared.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', sharedInit),
    { ...fx.baseEnv, GATEWAY_REQUEST_TIMEOUT_MS: '1000' } as any
  );
  const elapsedShared = Date.now() - tStartShared;
  assert.equal(sharedRes.status, 504);
  assert.equal((await sharedRes.json() as any).error_code, 'GATEWAY_TIMEOUT');
  assert.equal(sharedBodyCancelled, true);
  // Must terminate near the single 1000ms total budget (NOT 450 + 1000 = 1450ms+ from re-clamping!)
  assert.ok(elapsedShared < 1400, `Shared budget appeared re-clamped/extended: ${elapsedShared}ms`);

  // 3. Injectable custom AppTransport ignoring timeoutMs & signal:
  //    a) invoke() hangs forever -> still times out at 1000ms with 504
  const hangingInjectedApp = createGatewayApp({
    transport: {
      invoke: () => new Promise<Response>(() => {}),
    },
    nowMs: fx.nowMs,
  });
  const tStartInjA = Date.now();
  const injARes = await hangingInjectedApp.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
    }),
    { ...fx.baseEnv, GATEWAY_REQUEST_TIMEOUT_MS: '1000' } as any
  );
  assert.equal(injARes.status, 504);
  assert.ok(Date.now() - tStartInjA < 2000);

  //    b) Injected transport resolves immediately with streaming body that stalls -> sanitizeUpstreamResponse enforces shared deadline -> 504 (NO truncated 200!)
  let injectedStreamCancelled = false;
  const streamingInjectedApp = createGatewayApp({
    transport: {
      invoke: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"partial":'));
            },
            cancel() {
              injectedStreamCancelled = true;
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        ),
    },
    nowMs: fx.nowMs,
  });
  const injBRes = await streamingInjectedApp.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
    }),
    { ...fx.baseEnv, GATEWAY_REQUEST_TIMEOUT_MS: '1000' } as any
  );
  assert.equal(injBRes.status, 504);
  assert.equal(injectedStreamCancelled, true);

  // 4. Client abort propagation:
  //    a) Client aborts during inbound read -> 499 CLIENT_ABORTED and ZERO upstream calls
  let abortUpstreamCalls = 0;
  const abortClientCtrlA = new AbortController();
  const abortAppA = createGatewayApp({
    fetchImpl: async () => {
      abortUpstreamCalls++;
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
    nowMs: fx.nowMs,
  });
  setTimeout(() => abortClientCtrlA.abort(), 50);
  const abortReqAInit: any = {
    method: 'POST',
    headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}`, 'Content-Type': 'application/json' },
    body: new ReadableStream<Uint8Array>({ start() {} }),
    duplex: 'half',
    signal: abortClientCtrlA.signal,
  };
  const abortResA = await abortAppA.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', abortReqAInit),
    { ...fx.baseEnv, GATEWAY_REQUEST_TIMEOUT_MS: '8000' } as any
  );
  assert.equal(abortResA.status, 499);
  assert.equal((await abortResA.json() as any).error_code, 'CLIENT_ABORTED');
  assert.equal(abortUpstreamCalls, 0);

  //    b) Client aborts during upstream fetch -> upstream AbortSignal immediately aborted, returns 499 well before 8s timeout
  let upstreamAbortedByClient = false;
  const abortClientCtrlB = new AbortController();
  const abortAppB = createGatewayApp({
    fetchImpl: (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          upstreamAbortedByClient = true;
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      }),
    nowMs: fx.nowMs,
  });
  setTimeout(() => abortClientCtrlB.abort(), 50);
  const tAbortB = Date.now();
  const abortResB = await abortAppB.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
      signal: abortClientCtrlB.signal,
    }),
    { ...fx.baseEnv, GATEWAY_REQUEST_TIMEOUT_MS: '8000' } as any
  );
  assert.equal(abortResB.status, 499);
  assert.equal(upstreamAbortedByClient, true);
  assert.ok(Date.now() - tAbortB < 1000);
});

test('R6-REV1-A1 (F-R6-02): Bounded best-effort cancellation on stalled/rejecting cancel() promises, late fetch response cleanup & zero unhandledRejection', async () => {
  const fx = await setupGatewayFixture();
  const unhandledErrors: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandledErrors.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  const makeHangingCancelStream = (opts: {
    chunks?: Uint8Array[];
    neverClose?: boolean;
    rejectCancel?: boolean;
    onCancel: () => void;
  }) => {
    let idx = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (opts.chunks && idx < opts.chunks.length) {
          controller.enqueue(opts.chunks[idx++]);
        } else if (!opts.neverClose) {
          controller.close();
        }
      },
      cancel() {
        opts.onCancel();
        if (opts.rejectCancel) {
          return new Promise((_, reject) => setTimeout(() => reject(new Error('cancel-rejected-late')), 5));
        }
        return new Promise(() => {}); // Intentionally never settles!
      },
    });
  };

  try {
    // 1. Inbound request overflow (413) with NEVER-SETTLING cancel() completes promptly
    let c1 = false;
    const appNoop = createGatewayApp({
      fetchImpl: async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      nowMs: fx.nowMs,
    });
    const reqOverChunks = Array.from({ length: 6 }, () => new Uint8Array(64 * 1024));
    const t1 = Date.now();
    const r1Init: any = {
      method: 'POST',
      headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}`, 'Content-Type': 'application/json' },
      body: makeHangingCancelStream({ chunks: reqOverChunks, onCancel: () => { c1 = true; } }),
      duplex: 'half',
    };
    const r1 = await appNoop.fetch(new Request('https://api.example.com/v1/apps/sample-app/v1/items', r1Init), fx.baseEnv as any);
    assert.equal(r1.status, 413);
    assert.equal(c1, true);
    assert.ok(Date.now() - t1 < 500, 'Overflow cancel hung!');

    // 2. Upstream response overflow (502) with NEVER-SETTLING cancel() completes promptly
    let c2 = false;
    const respOverChunks = Array.from({ length: 6 }, () => new Uint8Array(512 * 1024));
    const appRespOver = createGatewayApp({
      fetchImpl: async () =>
        new Response(makeHangingCancelStream({ chunks: respOverChunks, onCancel: () => { c2 = true; } }), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        }),
      nowMs: fx.nowMs,
    });
    const t2 = Date.now();
    const r2 = await appRespOver.fetch(
      new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
        headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
      }),
      fx.baseEnv as any
    );
    assert.equal(r2.status, 502);
    assert.equal(c2, true);
    assert.ok(Date.now() - t2 < 500);

    // 3. Upstream 302 redirect (502) with NEVER-SETTLING cancel() completes promptly
    let c3 = false;
    const appRedir = createGatewayApp({
      fetchImpl: async () =>
        new Response(makeHangingCancelStream({ chunks: [new Uint8Array([1])], onCancel: () => { c3 = true; } }), {
          status: 302,
          headers: { Location: 'https://evil.example.com' },
        }),
      nowMs: fx.nowMs,
    });
    const t3 = Date.now();
    const r3 = await appRedir.fetch(
      new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
        headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
      }),
      fx.baseEnv as any
    );
    assert.equal(r3.status, 502);
    assert.equal(c3, true);
    assert.ok(Date.now() - t3 < 500);

    // 4. Unsafe MIME text/html (502) with REJECTING cancel() completes promptly with 0 unhandledRejection
    let c4 = false;
    const appUnsafe = createGatewayApp({
      fetchImpl: async () =>
        new Response(makeHangingCancelStream({ chunks: [new Uint8Array([60])], rejectCancel: true, onCancel: () => { c4 = true; } }), {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
      nowMs: fx.nowMs,
    });
    const t4 = Date.now();
    const r4 = await appUnsafe.fetch(
      new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
        headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
      }),
      fx.baseEnv as any
    );
    assert.equal(r4.status, 502);
    assert.equal(c4, true);
    assert.ok(Date.now() - t4 < 500);

    // 5. Suppressed body (HEAD) with NEVER-SETTLING cancel() completes promptly
    let c5 = false;
    const appHead = createGatewayApp({
      fetchImpl: async () =>
        new Response(makeHangingCancelStream({ chunks: [new Uint8Array([1, 2])], onCancel: () => { c5 = true; } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      nowMs: fx.nowMs,
    });
    const t5 = Date.now();
    const r5 = await appHead.fetch(
      new Request('https://api.example.com/v1/public/apps/sample-app/v1/public/status', { method: 'HEAD' }),
      fx.baseEnv as any
    );
    assert.equal(r5.status, 200);
    assert.equal(c5, true);
    assert.ok(Date.now() - t5 < 500);

    // 6. Late fetch response arriving AFTER client abort: cancels late body cleanly with 0 unhandledRejection
    let lateBodyCancelled = false;
    const lateAbortCtrl = new AbortController();
    const appLate = createGatewayApp({
      fetchImpl: () =>
        new Promise<Response>((resolve) => {
          // Ignores signal and resolves late with a streaming body
          setTimeout(() => {
            resolve(
              new Response(
                makeHangingCancelStream({
                  chunks: [new Uint8Array([1, 2, 3])],
                  rejectCancel: true,
                  onCancel: () => { lateBodyCancelled = true; },
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              )
            );
          }, 80);
        }),
      nowMs: fx.nowMs,
    });
    setTimeout(() => lateAbortCtrl.abort(), 20);
    const r6 = await appLate.fetch(
      new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
        headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
        signal: lateAbortCtrl.signal,
      }),
      fx.baseEnv as any
    );
    assert.equal(r6.status, 499);
    // Allow late fetch resolution + late cancel rejection timers to settle
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(lateBodyCancelled, true);
    assert.equal(unhandledErrors.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('R6-REV1-A1 (F-R6-03): Public App Gateway ALWAYS forces Cache-Control: no-store regardless of upstream; Auth private,no-store & JWKS max-age=30 unchanged', async () => {
  const fx = await setupGatewayFixture();

  for (const upstreamCache of [
    'public, max-age=3600, immutable',
    'public, s-maxage=600, max-age=300',
    'public, max-age=60',
    'max-age=120',
  ]) {
    const app = createGatewayApp({
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': upstreamCache,
          },
        }),
      nowMs: fx.nowMs,
    });

    const pubRes = await app.fetch(
      new Request('https://api.example.com/v1/public/apps/sample-app/v1/public/catalog'),
      fx.baseEnv as any
    );
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.headers.get('cache-control'), 'no-store', `Failed to force no-store for upstream "${upstreamCache}"`);
    assert.equal(pubRes.headers.get('pragma'), 'no-cache');

    const authRes = await app.fetch(
      new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
        headers: { Authorization: `Bearer ${fx.tokens.ownerJwt}` },
      }),
      fx.baseEnv as any
    );
    assert.equal(authRes.status, 200);
    assert.equal(authRes.headers.get('cache-control'), 'private, no-store');
    assert.equal(authRes.headers.get('vary'), 'Authorization');
  }

  const jwksApp = createGatewayApp({ nowMs: fx.nowMs });
  const jwksRes = await jwksApp.fetch(new Request('https://api.example.com/v1/public/jwks'), fx.baseEnv as any);
  assert.equal(jwksRes.status, 200);
  assert.equal(jwksRes.headers.get('cache-control'), 'public, max-age=30, must-revalidate');
});

test('EX-69-CORE-01 (WP-69-02A): Core Gateway forwards If-Match, exposes ETag, preserves 412 error mapping, and enforces fail-closed CORS preflight', async () => {
  const fx = await setupGatewayFixture();
  const capturedCalls: Array<{ method: string; url: string; headers: Headers }> = [];

  const mockFetch: typeof fetch = async (input, init) => {
    const reqHeaders = new Headers(init?.headers);
    capturedCalls.push({ method: init?.method || 'GET', url: String(input), headers: reqHeaders });
    const ifMatch = reqHeaders.get('if-match');
    if (ifMatch === '"rev_1"') {
      return new Response(JSON.stringify({ ok: true, revision_id: 'rev_2' }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          ETag: '"rev_2"',
        },
      });
    }
    return new Response(
      JSON.stringify({ success: false, error_code: 'PRECONDITION_FAILED', error: 'Revision mismatch' }),
      {
        status: 412,
        headers: {
          'Content-Type': 'application/json',
          ETag: '"rev_2"',
        },
      }
    );
  };

  const gwApp = createGatewayApp({ fetchImpl: mockFetch, nowMs: fx.nowMs });

  // 1. Matching If-Match forwarded cleanly; forbidden headers stripped; strong ETag returned
  const okPatch = await gwApp.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items/item-1', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${fx.tokens.ownerJwt}`,
        'Content-Type': 'application/json',
        'If-Match': '"rev_1"',
        'Idempotency-Key': 'idem-if-match-01',
        Cookie: 'secret=must-strip',
        'X-Forwarded-Host': 'evil.example.com',
      },
      body: JSON.stringify({ title: 'Updated' }),
    }),
    fx.baseEnv as any
  );
  assert.equal(okPatch.status, 200);
  assert.equal(okPatch.headers.get('etag'), '"rev_2"');
  assert.equal(okPatch.headers.get('cache-control'), 'private, no-store');
  assert.equal(capturedCalls.length, 1);
  assert.equal(capturedCalls[0].headers.get('if-match'), '"rev_1"');
  assert.equal(capturedCalls[0].headers.get('idempotency-key'), 'idem-if-match-01');
  assert.equal(capturedCalls[0].headers.get('cookie'), null);
  assert.equal(capturedCalls[0].headers.get('x-forwarded-host'), null);

  // 2. Stale If-Match forwarded and upstream 412 Precondition Failed preserved accurately
  const stalePatch = await gwApp.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items/item-1', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${fx.tokens.ownerJwt}`,
        'Content-Type': 'application/json',
        'If-Match': '"rev_stale"',
      },
      body: JSON.stringify({ title: 'Stale' }),
    }),
    fx.baseEnv as any
  );
  assert.equal(stalePatch.status, 412);
  assert.equal(stalePatch.headers.get('etag'), '"rev_2"');
  assert.equal(capturedCalls[1].headers.get('if-match'), '"rev_stale"');

  // 3. Full Core API CORS preflight & response exposure verification (permitted vs untrusted origin)
  const { default: coreApp } = await import('../index');
  const corsEnv = {
    ...fx.baseEnv,
    ALLOWED_ORIGINS: 'https://admin.example.com',
  };

  const preflightAllowed = await coreApp.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://admin.example.com',
        'Access-Control-Request-Method': 'PATCH',
        'Access-Control-Request-Headers': 'Authorization, Content-Type, Idempotency-Key, If-Match',
      },
    }),
    corsEnv as any
  );
  assert.equal(preflightAllowed.status, 204);
  assert.equal(preflightAllowed.headers.get('access-control-allow-origin'), 'https://admin.example.com');
  const allowHeaders = (preflightAllowed.headers.get('access-control-allow-headers') || '').toLowerCase();
  assert.ok(allowHeaders.includes('if-match'), `Expected If-Match in CORS allowHeaders, got: ${allowHeaders}`);
  assert.ok(allowHeaders.includes('idempotency-key'));

  const preflightUntrusted = await coreApp.fetch(
    new Request('https://api.example.com/v1/apps/sample-app/v1/items', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://evil.attacker.example',
        'Access-Control-Request-Method': 'PATCH',
        'Access-Control-Request-Headers': 'If-Match',
      },
    }),
    corsEnv as any
  );
  assert.equal(preflightUntrusted.headers.get('access-control-allow-origin'), null);

  const exposedRes = await coreApp.fetch(
    new Request('https://api.example.com/health', {
      method: 'GET',
      headers: { Origin: 'https://admin.example.com' },
    }),
    corsEnv as any
  );
  const exposeHeaders = (exposedRes.headers.get('access-control-expose-headers') || '').toLowerCase();
  assert.ok(exposeHeaders.includes('etag'), `Expected ETag in CORS exposeHeaders, got: ${exposeHeaders}`);
});
