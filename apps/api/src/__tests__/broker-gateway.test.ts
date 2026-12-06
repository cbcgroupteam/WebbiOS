import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sign } from 'hono/jwt';

import workerDefault from '../index';
import { createGatewayApp } from '../routes/gateway';
import { createBrokerApp } from '../routes/broker';
import {
  GATEWAY_DELEGATION_HEADER,
  MAX_GATEWAY_REQUEST_BYTES,
  MAX_GATEWAY_RESPONSE_BYTES,
} from '../gateway/app-transport';
import {
  BROKER_ASSERTION_HEADER,
  BROKER_USER_PROOF_HEADER,
  BROKER_USER_PROOF_TYP,
  buildIsolatedProofReplayKey,
  mintBrokerUserProof,
} from '../gateway/broker-proof';
import {
  DELEGATION_JWT_TYP,
  createVerifiedUserPrincipal,
  generateEs256KeyPair,
  mintDelegationJwt,
  parseCompactJwtUnverified,
  signBrokerClientAssertion,
  verifyDelegationJwt,
} from '../foundation/delegation-jwt';
import {
  activateAppClientKey,
  activateCoreSigningKey,
  registerAppClientKey,
  registerCoreSigningKey,
  resolveVerifiableCoreKey,
  revokeAppClientKey,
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
  signOperatorAdapterPlan,
} from '../foundation/registry-repo';
import { sha256Hex } from '../utils/crypto';

const MIGRATION_0017_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0017_foundation_registry.sql');
const MIGRATION_0018_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0018_keys_and_replay.sql');
const TEST_JWT_SECRET = 'test-only-broker-jwt-secret-32-chars-min';
const TEST_INSTANCE_ID = 'inst-brk-01';
const TEST_ISSUER = `wb-inst:${TEST_INSTANCE_ID}`;

function createBrokerTestSqliteD1(): { db: D1Database; raw: DatabaseSync } {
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
    CREATE TABLE wb_audit_logs (
      id text PRIMARY KEY NOT NULL,
      user_id text REFERENCES wb_users(id),
      action text NOT NULL,
      resource_type text NOT NULL,
      resource_id text,
      resource_title text,
      changes text,
      route text,
      method text,
      ip_address text,
      user_agent text,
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

function makeShopAppManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: MANIFEST_SCHEMA_V2,
    identity: {
      slug: 'shop-app',
      name: 'Shop App',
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
    dependencies: {
      required: [
        {
          slug: 'billing-app',
          contractId: 'billing.orders.v1',
          versionRange: '^1.0.0',
          serviceScopes: ['billing-app.orders.read', 'billing-app.orders.write'],
        },
        {
          slug: 'core',
          contractId: 'core.audit.v1',
          versionRange: '^1.0.0',
          serviceScopes: ['core.audit.write'],
        },
      ],
      optional: [],
    },
    backend: {
      workerEntry: 'api/dist/index.js',
      transportCapabilities: ['https-custom-domain'],
      readinessPath: '/_internal/ready',
      routes: {
        public: [{ method: 'GET', path: '/v1/public/catalog', requiredScopes: ['shop-app.public.read'] }],
        admin: [
          {
            method: 'POST',
            path: '/v1/checkout',
            requiredScopes: ['shop-app.checkout.write'],
            delegatedBrokerGrants: [
              {
                target: 'billing-app',
                method: 'POST',
                path: '/v1/orders',
                scopes: ['billing-app.orders.write'],
              },
            ],
          },
          {
            method: 'GET',
            path: '/v1/orders-view',
            requiredScopes: ['shop-app.checkout.read'],
            delegatedBrokerGrants: [
              {
                target: 'billing-app',
                method: 'GET',
                path: '/v1/orders/:id',
                scopes: ['billing-app.orders.read'],
              },
            ],
          },
          {
            method: 'POST',
            path: '/v1/audit-action',
            requiredScopes: ['shop-app.checkout.write'],
            delegatedBrokerGrants: [
              {
                target: 'core',
                method: 'POST',
                path: '/audit/events',
                scopes: ['core.audit.write'],
              },
            ],
          },
          {
            method: 'GET',
            path: '/v1/plain-route',
            requiredScopes: ['shop-app.checkout.read'],
          },
        ],
      },
    },
    permissions: [
      { slug: 'shop-app.public.read', description: 'Read catalog' },
      { slug: 'shop-app.checkout.read', description: 'Read checkout' },
      { slug: 'shop-app.checkout.write', description: 'Create checkout' },
    ],
    capabilities: ['inter-app.broker'],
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

function makeBillingAppManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: MANIFEST_SCHEMA_V2,
    identity: {
      slug: 'billing-app',
      name: 'Billing App',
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
      routes: {
        public: [],
        admin: [{ method: 'GET', path: '/v1/orders', requiredScopes: ['billing-app.orders.read'] }],
        broker: [
          {
            method: 'POST',
            path: '/v1/orders',
            requiredScopes: ['billing-app.orders.write'],
            authModes: ['service_only', 'user_delegated'],
          },
          {
            method: 'GET',
            path: '/v1/orders/:id',
            requiredScopes: ['billing-app.orders.read'],
            authModes: ['service_only', 'user_delegated'],
          },
          {
            method: 'POST',
            path: '/v1/orders/user-only',
            requiredScopes: ['billing-app.orders.write'],
            authModes: ['user_delegated'],
          },
          {
            method: 'GET',
            path: '/v1/orders/service-only/status',
            requiredScopes: ['billing-app.orders.read'],
            authModes: ['service_only'],
          },
          {
            method: 'POST',
            path: '/v1/orders/high-priv',
            requiredScopes: ['billing-app.orders.admin'],
            authModes: ['service_only'],
          },
          {
            method: 'GET',
            path: '/v1/private/secret',
            requiredScopes: ['billing-app.orders.read'],
            authModes: ['service_only'],
          },
        ],
      },
    },
    permissions: [
      { slug: 'billing-app.orders.read', description: 'Read orders' },
      { slug: 'billing-app.orders.write', description: 'Write orders' },
      { slug: 'billing-app.orders.admin', description: 'Admin orders' },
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
    exports: [{ contractId: 'billing.orders.v1', version: '1.0.0', routePrefix: '/v1/orders' }],
    ...overrides,
  };
}

function makeRogueAppManifest() {
  return {
    schemaVersion: MANIFEST_SCHEMA_V2,
    identity: {
      slug: 'rogue-app',
      name: 'Rogue App',
      version: '2.0.0',
      publisher: 'third-party',
      license: 'AGPL-3.0-only',
    },
    compatibility: {
      core: '>=3.0.0 <4.0.0',
      sdk: '>=3.0.0 <4.0.0',
      ui: '>=3.0.0 <4.0.0',
      minInfraProfile: 'free',
    },
    dependencies: {
      required: [
        {
          slug: 'billing-app',
          contractId: 'billing.orders.v1',
          versionRange: '^1.0.0',
          serviceScopes: ['billing-app.orders.read'],
        },
      ],
      optional: [],
    },
    backend: {
      workerEntry: 'api/dist/index.js',
      transportCapabilities: ['https-custom-domain'],
      readinessPath: '/_internal/ready',
      routes: {
        public: [],
        admin: [{ method: 'GET', path: '/v1/ping', requiredScopes: ['rogue-app.ping.read'] }],
      },
    },
    permissions: [{ slug: 'rogue-app.ping.read', description: 'Ping' }],
    capabilities: ['inter-app.broker'],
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
  };
}

async function installAndActivateApp(params: {
  db: D1Database;
  manifest: Record<string, any>;
  originHost: string;
  publisherKp: Awaited<ReturnType<typeof generateEs256KeyPair>>;
  adapterKp: Awaited<ReturnType<typeof generateEs256KeyPair>>;
  nowMs: number;
}) {
  const slug = params.manifest.identity.slug as string;
  const version = params.manifest.identity.version as string;
  const manifestJson = JSON.stringify(params.manifest);
  const routesAllowlistJson = JSON.stringify(params.manifest.backend.routes);
  const digest = await sha256Hex(`${slug}-bundle-${version}`);

  const staged = await createOrStageLocalInstallation(params.db, {
    slug,
    releaseId: `rel_${slug}_${version}`,
    version,
    digest,
    manifestJson,
    routesAllowlistJson,
    dependenciesJson: JSON.stringify(params.manifest.dependencies ?? { required: [], optional: [] }),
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
      issuedAt: Math.floor(params.nowMs / 1000) - 60,
      publisher: 'first-party',
    },
    'pub-k1',
    params.publisherKp.privateKey
  );

  const planJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: `plan_${slug}_1`,
      slug,
      instanceId: TEST_INSTANCE_ID,
      originHost: params.originHost,
      workerScriptId: `wb-app-${slug}`,
      releaseDigest: digest,
      installationEpoch: staged.revocation_epoch,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'usr-owner',
      approvedAt: Math.floor(params.nowMs / 1000) - 30,
    },
    'adapter-k1',
    params.adapterKp.privateKey
  );

  const regHost = await registerTrustedProvisionedHost(params.db, {
    signedDescriptorJwt: descJwt,
    signedAdapterPlanJwt: planJwt,
    expectedInstanceId: TEST_INSTANCE_ID,
    allowedZoneSuffix: 'apps.example.com',
    resolvePublisherKey: async (kid) => (kid === 'pub-k1' ? params.publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === 'adapter-k1' ? params.adapterKp.publicJwk : null),
  });
  assert.equal(regHost.ok, true);

  const act = await activateLocalInstallation(params.db, {
    slug,
    expectedInstanceId: TEST_INSTANCE_ID,
    observedVersion: version,
    observedDigest: digest,
    expectedRevocationEpoch: staged.revocation_epoch,
  });
  assert.equal(act.ok, true);
}

async function setupBrokerFixture(opts?: {
  shopManifest?: Record<string, any>;
  billingManifest?: Record<string, any>;
  shortSessionSeconds?: number;
}) {
  const { db, raw } = createBrokerTestSqliteD1();
  const coreK1 = await generateExportableEs256KeyPair();
  const shopKey = await generateEs256KeyPair();
  const rogueKey = await generateEs256KeyPair();
  const publisherKp = await generateEs256KeyPair();
  const adapterKp = await generateEs256KeyPair();

  let currentNowMs = Date.now();
  const nowMs = () => currentNowMs;
  const setNowMs = (ms: number) => {
    currentNowMs = ms;
  };
  const advanceMs = (delta: number) => {
    currentNowMs += delta;
  };

  await registerCoreSigningKey(db, { kid: 'core-k1', publicJwk: coreK1.publicJwk, nowMs: currentNowMs });
  const actKey = await activateCoreSigningKey(db, { kid: 'core-k1', nowMs: currentNowMs });
  assert.equal(actKey.ok, true);

  await registerAppClientKey(db, {
    slug: 'shop-app',
    kid: 'shop-k1',
    publicJwk: shopKey.publicJwk,
    nowMs: currentNowMs,
  });
  assert.equal((await activateAppClientKey(db, { slug: 'shop-app', kid: 'shop-k1', nowMs: currentNowMs })).ok, true);

  await registerAppClientKey(db, {
    slug: 'rogue-app',
    kid: 'rogue-k1',
    publicJwk: rogueKey.publicJwk,
    nowMs: currentNowMs,
  });
  assert.equal((await activateAppClientKey(db, { slug: 'rogue-app', kid: 'rogue-k1', nowMs: currentNowMs })).ok, true);

  raw.exec(`
    INSERT INTO wb_roles (id, name, slug, is_system) VALUES
      ('role-owner', 'Owner', 'owner', 1),
      ('role-editor', 'Editor', 'editor', 0),
      ('role-shop-only', 'Shop Only', 'shop-only', 0);

    INSERT INTO wb_permissions (id, slug, name, module) VALUES
      ('perm-shop-read', 'shop-app.checkout.read', 'Shop Read', 'shop-app'),
      ('perm-shop-write', 'shop-app.checkout.write', 'Shop Write', 'shop-app'),
      ('perm-bill-read', 'billing-app.orders.read', 'Billing Read', 'billing-app'),
      ('perm-bill-write', 'billing-app.orders.write', 'Billing Write', 'billing-app'),
      ('perm-core-audit', 'core.audit.write', 'Core Audit Write', 'core'),
      ('perm-apps-view', 'apps:view', 'Apps View', 'core');

    INSERT INTO wb_role_permissions (role_id, permission_id) VALUES
      ('role-editor', 'perm-shop-read'),
      ('role-editor', 'perm-shop-write'),
      ('role-editor', 'perm-bill-read'),
      ('role-editor', 'perm-bill-write'),
      ('role-editor', 'perm-core-audit'),
      ('role-shop-only', 'perm-shop-read'),
      ('role-shop-only', 'perm-shop-write');

    INSERT INTO wb_users (id, email, password_hash, name, role_id, status) VALUES
      ('usr-owner', 'owner@example.com', 'hash', 'Owner User', 'role-owner', 'active'),
      ('usr-editor', 'editor@example.com', 'hash', 'Editor User', 'role-editor', 'active'),
      ('usr-shop-only', 'shoponly@example.com', 'hash', 'Shop Only User', 'role-shop-only', 'active');
  `);

  const longExpiry = new Date(currentNowMs + 3_600_000).toISOString();
  const shortExpiry = new Date(currentNowMs + (opts?.shortSessionSeconds ?? 12) * 1000).toISOString();
  raw
    .prepare(
      `INSERT INTO wb_sessions (id, user_id, token_hash, expires_at) VALUES
        ('sid-owner', 'usr-owner', 'th-owner', ?1),
        ('sid-editor', 'usr-editor', 'th-editor', ?1),
        ('sid-editor-short', 'usr-editor', 'th-editor-short', ?2),
        ('sid-shop-only', 'usr-shop-only', 'th-shop-only', ?1)`
    )
    .run(longExpiry, shortExpiry);

  const apiKeyPlain = 'wb_sk_broker_test_key_0001';
  const apiKeyHash = await sha256Hex(apiKeyPlain);
  raw
    .prepare(
      `INSERT INTO wb_api_keys (id, name, key_prefix, secret_hash, scopes, status, created_by)
       VALUES ('key-shop-1', 'Shop API Key', 'wb_sk_br', ?1, ?2, 'active', 'usr-owner')`
    )
    .run(apiKeyHash, JSON.stringify(['shop-app.checkout.write', 'billing-app.orders.write']));

  await installAndActivateApp({
    db,
    manifest: opts?.shopManifest ?? makeShopAppManifest(),
    originHost: 'shop-app.apps.example.com',
    publisherKp,
    adapterKp,
    nowMs: currentNowMs,
  });
  await installAndActivateApp({
    db,
    manifest: opts?.billingManifest ?? makeBillingAppManifest(),
    originHost: 'billing-app.apps.example.com',
    publisherKp,
    adapterKp,
    nowMs: currentNowMs,
  });
  await installAndActivateApp({
    db,
    manifest: makeRogueAppManifest(),
    originHost: 'rogue-app.apps.example.com',
    publisherKp,
    adapterKp,
    nowMs: currentNowMs,
  });

  const makeSessionJwt = async (userId: string, sid: string, roleSlug: string, expOffsetSec = 3600) =>
    sign(
      {
        sub: userId,
        sid,
        role: roleSlug,
        exp: Math.floor(currentNowMs / 1000) + expOffsetSec,
      },
      TEST_JWT_SECRET,
      'HS256'
    );

  const env = {
    DB: db,
    JWT_SECRET: TEST_JWT_SECRET,
    CORE_INSTANCE_ID: TEST_INSTANCE_ID,
    CORE_ISSUER: TEST_ISSUER,
    CORE_SIGNING_PRIVATE_KEY_JWK: JSON.stringify(coreK1.privateJwk),
    CORE_SIGNING_KEY_ID: 'core-k1',
    GATEWAY_ALLOWED_ZONE_SUFFIX: 'apps.example.com',
    GATEWAY_REQUEST_TIMEOUT_MS: '8000',
  } as any;

  const signShopAssertion = async (params: {
    targetSlug: string;
    method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    path: string;
    query?: string;
    bodyBytes?: Uint8Array;
    jti?: string;
    ttlSeconds?: number;
    callerSlug?: string;
    kid?: string;
    privateKey?: CryptoKey;
    instanceId?: string;
  }) => {
    const res = await signBrokerClientAssertion({
      callerAppSlug: params.callerSlug ?? 'shop-app',
      instanceId: params.instanceId ?? TEST_INSTANCE_ID,
      targetAppSlug: params.targetSlug,
      method: params.method,
      path: params.path,
      query: params.query,
      bodyBytes: params.bodyBytes,
      kid: params.kid ?? 'shop-k1',
      privateKey: params.privateKey ?? shopKey.privateKey,
      jti: params.jti ?? `jti-${crypto.randomUUID()}`,
      ttlSeconds: params.ttlSeconds ?? 20,
      nowSec: Math.floor(currentNowMs / 1000),
    });
    return res.token;
  };

  return {
    db,
    raw,
    env,
    coreK1,
    shopKey,
    rogueKey,
    publisherKp,
    adapterKp,
    apiKeyPlain,
    nowMs,
    setNowMs,
    advanceMs,
    makeSessionJwt,
    signShopAssertion,
  };
}

// ============================================================================
// Suite 1: End-to-End Gateway -> App A -> Broker -> Target App B (user_delegated)
// ============================================================================
test('Broker E2E: Gateway issues proof ONLY for Core Session JWT + explicit grant; Broker verifies, mints clamped wb-delegation+jwt, strips broker headers, prevents multi-hop proof', async () => {
  const fix = await setupBrokerFixture();
  const capturedShopHeaders: Headers[] = [];
  const capturedBillingReqs: Request[] = [];

  const gateway = createGatewayApp({
    nowMs: fix.nowMs,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      capturedShopHeaders.push(new Headers(req.headers));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  });

  const broker = createBrokerApp({
    nowMs: fix.nowMs,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      capturedBillingReqs.push(req);
      return new Response(JSON.stringify({ order_id: 'ord-101' }), {
        status: 201,
        headers: {
          'Content-Type': 'application/json',
          'Set-Cookie': 'internal=should-strip; HttpOnly',
        },
      });
    }) as typeof fetch,
  });

  // 1. User with Core Session JWT calls Gateway POST /v1/apps/shop-app/v1/checkout
  const editorJwt = await fix.makeSessionJwt('usr-editor', 'sid-editor', 'editor');
  const gwRes = await gateway.fetch(
    new Request('https://api.example.com/v1/apps/shop-app/v1/checkout', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${editorJwt}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ cartId: 'c-1' }),
    }),
    fix.env
  );
  assert.equal(gwRes.status, 200);
  // Client response MUST NEVER contain broker proof header
  assert.equal(gwRes.headers.get(BROKER_USER_PROOF_HEADER), null);
  assert.equal(capturedShopHeaders.length, 1);

  const issuedProof = capturedShopHeaders[0].get(BROKER_USER_PROOF_HEADER);
  assert.ok(issuedProof, 'Gateway must issue X-WebbiOS-Broker-Proof for explicit delegatedBrokerGrants');
  const parsedProof = parseCompactJwtUnverified(issuedProof!);
  assert.equal(parsedProof?.header.typ, BROKER_USER_PROOF_TYP);
  assert.equal(parsedProof?.payload.auth_src, 'core-session-jwt');
  assert.equal(parsedProof?.payload.caller, 'shop-app');
  assert.equal(parsedProof?.payload.target, 'billing-app');
  assert.equal(parsedProof?.payload.target_method, 'POST');
  assert.equal(parsedProof?.payload.target_route, '/v1/orders');

  // 2. Shop App forwards authorized broker call to Billing App with assertion + Core-issued proof
  const orderBody = new TextEncoder().encode(JSON.stringify({ amount: 500 }));
  const assertion = await fix.signShopAssertion({
    targetSlug: 'billing-app',
    method: 'POST',
    path: '/v1/orders',
    bodyBytes: orderBody,
  });

  const brkRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-order-101',
        [BROKER_ASSERTION_HEADER]: assertion,
        [BROKER_USER_PROOF_HEADER]: issuedProof!,
      },
      body: orderBody,
    }),
    fix.env
  );

  assert.equal(brkRes.status, 201);
  assert.equal(brkRes.headers.get('cache-control'), 'private, no-store');
  assert.equal(brkRes.headers.get('set-cookie'), null);
  assert.equal(brkRes.headers.get(BROKER_USER_PROOF_HEADER), null);
  assert.equal(brkRes.headers.get(BROKER_ASSERTION_HEADER), null);
  assert.equal(capturedBillingReqs.length, 1);

  const billingReq = capturedBillingReqs[0];
  assert.equal(billingReq.url, 'https://billing-app.apps.example.com/v1/orders');
  assert.equal(billingReq.headers.get('idempotency-key'), 'idem-order-101');
  // Target App B MUST NOT receive caller's assertion or proof (no multi-hop proof forwarding!)
  assert.equal(billingReq.headers.get(BROKER_ASSERTION_HEADER), null);
  assert.equal(billingReq.headers.get(BROKER_USER_PROOF_HEADER), null);

  const outboundJwt = billingReq.headers.get(GATEWAY_DELEGATION_HEADER);
  assert.ok(outboundJwt);
  const verifiedOut = await verifyDelegationJwt({
    token: outboundJwt!,
    expectedIssuer: TEST_ISSUER,
    expectedInstanceId: TEST_INSTANCE_ID,
    expectedAudience: 'billing-app.apps.example.com',
    expectedTargetSlug: 'billing-app',
    minRevocationEpoch: 1,
    resolvePublicKey: (kid) => resolveVerifiableCoreKey(fix.db, kid, fix.nowMs()),
    nowSec: Math.floor(fix.nowMs() / 1000),
  });
  assert.equal(verifiedOut.ok, true);
  if (verifiedOut.ok) {
    assert.equal(verifiedOut.claims.auth_ctx, 'user_delegated');
    assert.equal(verifiedOut.claims.sub, 'usr-editor');
    assert.equal(verifiedOut.claims.caller_service, 'shop-app');
    assert.deepEqual(verifiedOut.claims.scope, ['billing-app.orders.write']);
    assert.ok(verifiedOut.claims.exp - verifiedOut.claims.iat <= 30, 'Outbound TTL clamped to proof TTL <= 30s');
  }

  // 3. Gateway omits proof (fail-closed) when route has no delegatedBrokerGrants OR user lacks target scope
  const shopOnlyJwt = await fix.makeSessionJwt('usr-shop-only', 'sid-shop-only', 'shop-only');
  const gwNoScopeRes = await gateway.fetch(
    new Request('https://api.example.com/v1/apps/shop-app/v1/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${shopOnlyJwt}`, 'Content-Type': 'application/json' },
      body: '{}',
    }),
    fix.env
  );
  assert.equal(gwNoScopeRes.status, 200);
  assert.equal(capturedShopHeaders[1].get(BROKER_USER_PROOF_HEADER), null);

  const gwPlainRes = await gateway.fetch(
    new Request('https://api.example.com/v1/apps/shop-app/v1/plain-route', {
      method: 'GET',
      headers: { Authorization: `Bearer ${editorJwt}` },
    }),
    fix.env
  );
  assert.equal(gwPlainRes.status, 200);
  assert.equal(capturedShopHeaders[2].get(BROKER_USER_PROOF_HEADER), null);
});

// ============================================================================
// Suite 2: F-R8-01 Forged/Substituted/Mismatched Proof, Policy Drift & No Fallback
// ============================================================================
test('Broker F-R8-01: rejects forged/substituted/mismatched proof, spoofed headers, policy drift, and NEVER falls back to service_only', async () => {
  const fix = await setupBrokerFixture();
  let upstreamCalls = 0;

  const broker = createBrokerApp({
    nowMs: fix.nowMs,
    fetchImpl: (async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  });

  const body = new TextEncoder().encode(JSON.stringify({ amount: 99 }));

  const mintValidCoreProof = async (overrides: Partial<Parameters<typeof mintBrokerUserProof>[0]> = {}) =>
    (
      await mintBrokerUserProof({
        issuer: TEST_ISSUER,
        instanceId: TEST_INSTANCE_ID,
        callerSlug: 'shop-app',
        callerEpoch: 1,
        targetSlug: 'billing-app',
        targetMethod: 'POST',
        targetRoutePattern: '/v1/orders',
        userId: 'usr-editor',
        sessionId: 'sid-editor',
        sessionExpiresAtIso: new Date(fix.nowMs() + 3_600_000).toISOString(),
        scopes: ['billing-app.orders.write'],
        kid: 'core-k1',
        privateKey: fix.coreK1.privateKey,
        activePublicKey: fix.coreK1.publicKey,
        ttlSeconds: 25,
        nowMs: fix.nowMs(),
        ...overrides,
      })
    ).token;

  const sendPostOrder = async (proofHeader: string | null, extraHeaders: Record<string, string> = {}, caller: 'shop' | 'rogue' = 'shop') => {
    const assertion = await fix.signShopAssertion({
      callerSlug: caller === 'shop' ? 'shop-app' : 'rogue-app',
      kid: caller === 'shop' ? 'shop-k1' : 'rogue-k1',
      privateKey: caller === 'shop' ? fix.shopKey.privateKey : fix.rogueKey.privateKey,
      targetSlug: 'billing-app',
      method: 'POST',
      path: '/v1/orders',
      bodyBytes: body,
    });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'Idempotency-Key': `idem-${crypto.randomUUID()}`,
      [BROKER_ASSERTION_HEADER]: assertion,
      ...extraHeaders,
    };
    if (proofHeader !== null) {
      headers[BROKER_USER_PROOF_HEADER] = proofHeader;
    }
    return broker.fetch(
      new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders', {
        method: 'POST',
        headers,
        body,
      }),
      fix.env
    );
  };

  // NOTE: /v1/orders permits BOTH service_only AND user_delegated, and shop-app HAS billing-app.orders.write serviceScope!
  // Every single invalid proof below MUST fail closed and NEVER fall back to service_only (upstreamCalls MUST stay 0!).

  // 1. Empty proof header
  assert.equal((await sendPostOrder('')).status, 401);

  // 2. Malformed proof
  assert.equal((await sendPostOrder('not-a-jwt')).status, 401);

  // 3. Token substitution: App assertion AND Core-signed wb-delegation+jwt placed in proof header
  const subAssertion = await fix.signShopAssertion({ targetSlug: 'billing-app', method: 'POST', path: '/v1/orders', bodyBytes: body });
  assert.equal((await sendPostOrder(subAssertion)).status, 401);

  const subDelegation = await mintDelegationJwt({
    principal: createVerifiedUserPrincipal({
      userId: 'usr-editor',
      grantedScopes: ['billing-app.orders.write'],
      source: 'core-session-jwt',
      callerService: 'core-gateway',
      authenticatedAtSec: Math.floor(fix.nowMs() / 1000),
    }),
    issuer: TEST_ISSUER,
    instanceId: TEST_INSTANCE_ID,
    targetSlug: 'billing-app',
    targetAudience: 'billing-app.apps.example.com',
    requestedScopes: ['billing-app.orders.write'],
    revocationEpoch: 1,
    kid: 'core-k1',
    privateKey: fix.coreK1.privateKey,
    ttlSeconds: 30,
    nowSec: Math.floor(fix.nowMs() / 1000),
  });
  assert.equal((await sendPostOrder(subDelegation.token)).status, 401);

  // 3b. Mismatched user <-> session binding (usr-owner claiming sid-editor) -> 401
  const mismatchedUserSessProof = await mintValidCoreProof({ userId: 'usr-owner', sessionId: 'sid-editor' });
  assert.equal((await sendPostOrder(mismatchedUserSessProof)).status, 401);

  // 4. Forged proof signed with App's own key claiming Core kid
  const forgedProof = await mintBrokerUserProof({
    issuer: TEST_ISSUER,
    instanceId: TEST_INSTANCE_ID,
    callerSlug: 'shop-app',
    callerEpoch: 1,
    targetSlug: 'billing-app',
    targetMethod: 'POST',
    targetRoutePattern: '/v1/orders',
    userId: 'usr-editor',
    sessionId: 'sid-editor',
    sessionExpiresAtIso: new Date(fix.nowMs() + 3_600_000).toISOString(),
    scopes: ['billing-app.orders.write'],
    kid: 'core-k1',
    privateKey: fix.shopKey.privateKey,
    nowMs: fix.nowMs(),
  });
  assert.equal((await sendPostOrder(forgedProof.token)).status, 401);

  // 5. Cross-app confused deputy: rogue-app presents proof minted for shop-app
  const shopProof = await mintValidCoreProof();
  assert.equal((await sendPostOrder(shopProof, {}, 'rogue')).status, 403);

  // 6. Cross-instance mismatch
  const wrongInstProof = await mintValidCoreProof({ instanceId: 'inst-other-99' });
  assert.equal((await sendPostOrder(wrongInstProof)).status, 403);

  // 7. Target mismatch (proof for core used against billing-app)
  const wrongTargetProof = await mintValidCoreProof({
    targetSlug: 'core',
    targetRoutePattern: '/audit/events',
    scopes: ['core.audit.write'],
  });
  assert.equal((await sendPostOrder(wrongTargetProof)).status, 403);

  // 8. Read-to-mutation widening (GET proof used on POST /v1/orders)
  const getProof = await mintValidCoreProof({
    targetMethod: 'GET',
    targetRoutePattern: '/v1/orders/:id',
    scopes: ['billing-app.orders.read'],
  });
  assert.equal((await sendPostOrder(getProof)).status, 403);

  // 9. Target route pattern mismatch
  const wrongRouteProof = await mintValidCoreProof({ targetRoutePattern: '/v1/orders/user-only' });
  assert.equal((await sendPostOrder(wrongRouteProof)).status, 403);

  // 10. Scope mismatch (proof lacks required billing-app.orders.write)
  const wrongScopeProof = await mintValidCoreProof({ scopes: ['billing-app.orders.read'] });
  assert.equal((await sendPostOrder(wrongScopeProof)).status, 403);

  // 11. Stale caller_epoch mismatch
  const staleEpochProof = await mintValidCoreProof({ callerEpoch: 99 });
  assert.equal((await sendPostOrder(staleEpochProof)).status, 403);

  // 12. Spoofed identity/subject headers rejected 400
  const spoofRes = await sendPostOrder(null, { 'X-WebbiOS-User-Id': 'usr-owner' });
  assert.equal(spoofRes.status, 400);
  const spoofDelegRes = await sendPostOrder(null, { 'X-WebbiOS-Delegation': 'forged.jwt.here' });
  assert.equal(spoofDelegRes.status, 400);

  // 13. Policy drift WITHOUT epoch bump: remove delegatedBrokerGrants from shop-app manifest in D1
  const driftedShop = makeShopAppManifest();
  delete (driftedShop.backend.routes.admin[0] as any).delegatedBrokerGrants;
  fix.raw
    .prepare(
      `UPDATE wb_local_installations
       SET manifest_json = ?1, routes_allowlist_json = ?2
       WHERE slug = 'shop-app'`
    )
    .run(JSON.stringify(driftedShop), JSON.stringify(driftedShop.backend.routes));

  const driftRes = await sendPostOrder(shopProof);
  assert.equal(driftRes.status, 403);
  const driftBody = (await driftRes.json()) as any;
  assert.equal(driftBody.error_code, 'CALLER_DELEGATION_GRANT_REVOKED');

  // 14. Target policy drift: routes_allowlist_json out of sync with manifest_json -> 503 fail closed
  fix.raw
    .prepare(`UPDATE wb_local_installations SET routes_allowlist_json = '{"public":[],"admin":[],"broker":[]}' WHERE slug = 'billing-app'`)
    .run();
  const targetDriftRes = await sendPostOrder(null);
  assert.equal(targetDriftRes.status, 503);

  // Verify zero fallback to service_only occurred across ALL 14 rejected cases
  assert.equal(upstreamCalls, 0);
});

// ============================================================================
// Suite 3: F-R8-02 TTL Clamping, Expiry Re-Check & Revocation (User/Session/Keys/App)
// ============================================================================
test('Broker F-R8-02: clamps outbound user-delegated TTL to min(45s, proof, session), refuses expired before dispatch, enforces revocations', async () => {
  const fix = await setupBrokerFixture({ shortSessionSeconds: 11 });
  const capturedTokens: string[] = [];

  const broker = createBrokerApp({
    nowMs: fix.nowMs,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const tok = req.headers.get(GATEWAY_DELEGATION_HEADER);
      if (tok) capturedTokens.push(tok);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  });

  // Case A: Session has 11s left (< proof 25s < 45s cap) => outbound JWT TTL <= 11s
  const proofShortSess = await mintBrokerUserProof({
    issuer: TEST_ISSUER,
    instanceId: TEST_INSTANCE_ID,
    callerSlug: 'shop-app',
    callerEpoch: 1,
    targetSlug: 'billing-app',
    targetMethod: 'GET',
    targetRoutePattern: '/v1/orders/:id',
    userId: 'usr-editor',
    sessionId: 'sid-editor-short',
    sessionExpiresAtIso: new Date(fix.nowMs() + 11_000).toISOString(),
    scopes: ['billing-app.orders.read'],
    kid: 'core-k1',
    privateKey: fix.coreK1.privateKey,
    ttlSeconds: 25,
    nowMs: fix.nowMs(),
  });

  const resA = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/ord-1', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/ord-1',
        }),
        [BROKER_USER_PROOF_HEADER]: proofShortSess.token,
      },
    }),
    fix.env
  );
  assert.equal(resA.status, 200);
  const parsedA = parseCompactJwtUnverified(capturedTokens[0]);
  assert.equal(parsedA?.header.typ, DELEGATION_JWT_TYP);
  const ttlA = Number(parsedA?.payload.exp) - Number(parsedA?.payload.iat);
  assert.ok(ttlA >= 1 && ttlA <= 11, `Expected TTL clamped <= 11s, got ${ttlA}s`);

  // Case B: Proof has 7s left (< long session 3600s < 45s cap) => outbound JWT TTL <= 7s
  const proofShortTtl = await mintBrokerUserProof({
    issuer: TEST_ISSUER,
    instanceId: TEST_INSTANCE_ID,
    callerSlug: 'shop-app',
    callerEpoch: 1,
    targetSlug: 'billing-app',
    targetMethod: 'GET',
    targetRoutePattern: '/v1/orders/:id',
    userId: 'usr-editor',
    sessionId: 'sid-editor',
    sessionExpiresAtIso: new Date(fix.nowMs() + 3_600_000).toISOString(),
    scopes: ['billing-app.orders.read'],
    kid: 'core-k1',
    privateKey: fix.coreK1.privateKey,
    ttlSeconds: 7,
    nowMs: fix.nowMs(),
  });

  const resB = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/ord-2', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/ord-2',
        }),
        [BROKER_USER_PROOF_HEADER]: proofShortTtl.token,
      },
    }),
    fix.env
  );
  assert.equal(resB.status, 200);
  const parsedB = parseCompactJwtUnverified(capturedTokens[1]);
  const ttlB = Number(parsedB?.payload.exp) - Number(parsedB?.payload.iat);
  assert.ok(ttlB >= 1 && ttlB <= 7, `Expected TTL clamped <= 7s, got ${ttlB}s`);

  // Case C: Advance clock past proofShortTtl expiry -> 401 refused before dispatch
  fix.advanceMs(9_000);
  const resExpiredProof = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/ord-3', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/ord-3',
        }),
        [BROKER_USER_PROOF_HEADER]: proofShortTtl.token,
      },
    }),
    fix.env
  );
  assert.equal(resExpiredProof.status, 401);

  // Case D: Session revoked in D1 after proof issuance -> 401
  const proofFresh = await mintBrokerUserProof({
    issuer: TEST_ISSUER,
    instanceId: TEST_INSTANCE_ID,
    callerSlug: 'shop-app',
    callerEpoch: 1,
    targetSlug: 'billing-app',
    targetMethod: 'GET',
    targetRoutePattern: '/v1/orders/:id',
    userId: 'usr-editor',
    sessionId: 'sid-editor',
    sessionExpiresAtIso: new Date(fix.nowMs() + 3_600_000).toISOString(),
    scopes: ['billing-app.orders.read'],
    kid: 'core-k1',
    privateKey: fix.coreK1.privateKey,
    ttlSeconds: 25,
    nowMs: fix.nowMs(),
  });
  fix.raw.prepare(`DELETE FROM wb_sessions WHERE id = 'sid-editor'`).run();
  const resRevokedSess = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/ord-4', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/ord-4',
        }),
        [BROKER_USER_PROOF_HEADER]: proofFresh.token,
      },
    }),
    fix.env
  );
  assert.equal(resRevokedSess.status, 401);

  // Restore session, then deactivate user -> 401
  fix.raw
    .prepare(`INSERT INTO wb_sessions (id, user_id, token_hash, expires_at) VALUES ('sid-editor', 'usr-editor', 'th-ed2', ?1)`)
    .run(new Date(fix.nowMs() + 3_600_000).toISOString());
  fix.raw.prepare(`UPDATE wb_users SET status = 'suspended' WHERE id = 'usr-editor'`).run();
  const resInactiveUser = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/ord-5', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/ord-5',
        }),
        [BROKER_USER_PROOF_HEADER]: proofFresh.token,
      },
    }),
    fix.env
  );
  assert.equal(resInactiveUser.status, 401);

  // Restore user, then revoke target permission in D1 -> 403
  fix.raw.prepare(`UPDATE wb_users SET status = 'active' WHERE id = 'usr-editor'`).run();
  fix.raw.prepare(`DELETE FROM wb_role_permissions WHERE role_id = 'role-editor' AND permission_id = 'perm-bill-read'`).run();
  const resRevokedPerm = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/ord-6', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/ord-6',
        }),
        [BROKER_USER_PROOF_HEADER]: proofFresh.token,
      },
    }),
    fix.env
  );
  assert.equal(resRevokedPerm.status, 403);

  // Restore permission, then revoke Core signing key -> proof fails 401
  fix.raw.prepare(`INSERT INTO wb_role_permissions (role_id, permission_id) VALUES ('role-editor', 'perm-bill-read')`).run();
  await revokeCoreSigningKey(fix.db, { kid: 'core-k1', nowMs: fix.nowMs() });
  const resRevokedCoreKey = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/ord-7', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/ord-7',
        }),
        [BROKER_USER_PROOF_HEADER]: proofFresh.token,
      },
    }),
    fix.env
  );
  assert.equal(resRevokedCoreKey.status, 401);

  // Revoke App client key -> assertion fails 401
  await revokeAppClientKey(fix.db, { slug: 'shop-app', kid: 'shop-k1', nowMs: fix.nowMs() });
  const resRevokedAppKey = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/service-only/status', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/service-only/status',
        }),
      },
    }),
    fix.env
  );
  assert.equal(resRevokedAppKey.status, 401);

  assert.equal(capturedTokens.length, 2, 'No upstream calls allowed after expiry or revocation');
});

// ============================================================================
// Suite 4: F-R8-04 API Key & Anonymous Deny + service_only Privilege Control
// ============================================================================
test('Broker F-R8-04: denies proof for API keys & anonymous while preserving Gateway API key; enforces strict service_only, self-call & reserved slugs', async () => {
  const fix = await setupBrokerFixture();
  const capturedGwHeaders: Headers[] = [];
  const capturedBrkReqs: Request[] = [];

  const gateway = createGatewayApp({
    nowMs: fix.nowMs,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      capturedGwHeaders.push(new Headers(req.headers));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  });

  const broker = createBrokerApp({
    nowMs: fix.nowMs,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      capturedBrkReqs.push(req);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  });

  // 1. Gateway API key succeeds on App route but NEVER gets X-WebbiOS-Broker-Proof
  const gwApiKeyRes = await gateway.fetch(
    new Request('https://api.example.com/v1/apps/shop-app/v1/checkout', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${fix.apiKeyPlain}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ cartId: 'api-key-cart' }),
    }),
    fix.env
  );
  assert.equal(gwApiKeyRes.status, 200);
  assert.ok(capturedGwHeaders[0].get(GATEWAY_DELEGATION_HEADER));
  assert.equal(capturedGwHeaders[0].get(BROKER_USER_PROOF_HEADER), null);

  // 2. Gateway public anonymous route NEVER gets X-WebbiOS-Broker-Proof
  const gwPubRes = await gateway.fetch(
    new Request('https://api.example.com/v1/public/apps/shop-app/v1/public/catalog', { method: 'GET' }),
    fix.env
  );
  assert.equal(gwPubRes.status, 200);
  assert.equal(capturedGwHeaders[1].get(BROKER_USER_PROOF_HEADER), null);

  // 3. service_only authorized route succeeds with sub=svc:shop-app, auth_ctx=service_only (no user impersonation)
  const svcOkRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/service-only/status', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/service-only/status',
        }),
      },
    }),
    fix.env
  );
  assert.equal(svcOkRes.status, 200);
  const svcOutJwt = capturedBrkReqs[0].headers.get(GATEWAY_DELEGATION_HEADER)!;
  const svcParsed = parseCompactJwtUnverified(svcOutJwt);
  assert.equal(svcParsed?.payload.auth_ctx, 'service_only');
  assert.equal(svcParsed?.payload.sub, null);
  assert.equal(svcParsed?.payload.caller_service, 'shop-app');
  assert.deepEqual(svcParsed?.payload.scope, ['billing-app.orders.read']);

  // 4. service_only DENIED on user_delegated-only route
  const userOnlyBody = new TextEncoder().encode(JSON.stringify({ x: 1 }));
  const svcOnUserOnlyRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/user-only', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-user-only-1',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'POST',
          path: '/v1/orders/user-only',
          bodyBytes: userOnlyBody,
        }),
      },
      body: userOnlyBody,
    }),
    fix.env
  );
  assert.equal(svcOnUserOnlyRes.status, 403);

  // 5. service_only DENIED when caller lacks required serviceScope (billing-app.orders.admin)
  const highPrivBody = new TextEncoder().encode(JSON.stringify({ force: true }));
  const svcMissingScopeRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/high-priv', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-high-priv-1',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'POST',
          path: '/v1/orders/high-priv',
          bodyBytes: highPrivBody,
        }),
      },
      body: highPrivBody,
    }),
    fix.env
  );
  assert.equal(svcMissingScopeRes.status, 403);

  // 6. service_only DENIED when route is outside exported contract routePrefix (/v1/private/secret vs /v1/orders)
  const wrongPrefixRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/private/secret', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/private/secret',
        }),
      },
    }),
    fix.env
  );
  assert.equal(wrongPrefixRes.status, 403);

  // 7. Self-call shop-app -> shop-app blocked 403
  const selfCallRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/shop-app/v1/plain-route', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'shop-app',
          method: 'GET',
          path: '/v1/plain-route',
        }),
      },
    }),
    fix.env
  );
  assert.equal(selfCallRes.status, 403);

  // 8. Reserved slugs (/v1/broker/apps/core/..., /admin/..., /broker/...) blocked 400
  for (const reserved of ['core', 'admin', 'system', 'broker', 'gateway']) {
    const resResv = await broker.fetch(
      new Request(`https://api.example.com/v1/broker/apps/${reserved}/v1/test`, { method: 'GET' }),
      fix.env
    );
    assert.equal(resResv.status, 400);
  }

  // 9. Disabled target app fails closed 404
  await disableLocalInstallation(fix.db, 'billing-app', new Date(fix.nowMs()).toISOString());
  const disabledTargetRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/service-only/status', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/service-only/status',
        }),
      },
    }),
    fix.env
  );
  assert.equal(disabledTargetRes.status, 404);
  assert.equal(capturedBrkReqs.length, 1);
});

// ============================================================================
// Suite 5: F-R8-03 Concurrent Mutation Proof + Adversarial JTI Collision + Reads
// ============================================================================
test('Broker F-R8-03: concurrent mutation proof allows at most 1 side effect; adversarial assertion JTI cannot collide with proof namespace; Idempotency-Key mandatory', async () => {
  const fix = await setupBrokerFixture();
  let upstreamMutations = 0;
  let upstreamReads = 0;

  const broker = createBrokerApp({
    nowMs: fix.nowMs,
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      if (req.method === 'POST') upstreamMutations += 1;
      else upstreamReads += 1;
      return new Response(JSON.stringify({ ok: true }), {
        status: req.method === 'POST' ? 201 : 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  });

  // 1. Concurrent 3x identical mutations with SAME proof + 3 DIFFERENT fresh assertion JTIs => strictly 1x 201 and 2x 409!
  const orderBody = new TextEncoder().encode(JSON.stringify({ order: 'race-1' }));
  const sharedProof = await mintBrokerUserProof({
    issuer: TEST_ISSUER,
    instanceId: TEST_INSTANCE_ID,
    callerSlug: 'shop-app',
    callerEpoch: 1,
    targetSlug: 'billing-app',
    targetMethod: 'POST',
    targetRoutePattern: '/v1/orders',
    userId: 'usr-editor',
    sessionId: 'sid-editor',
    sessionExpiresAtIso: new Date(fix.nowMs() + 3_600_000).toISOString(),
    scopes: ['billing-app.orders.write'],
    kid: 'core-k1',
    privateKey: fix.coreK1.privateKey,
    ttlSeconds: 25,
    nowMs: fix.nowMs(),
  });

  const assertions = await Promise.all([
    fix.signShopAssertion({ targetSlug: 'billing-app', method: 'POST', path: '/v1/orders', bodyBytes: orderBody, jti: 'race-assert-jti-001' }),
    fix.signShopAssertion({ targetSlug: 'billing-app', method: 'POST', path: '/v1/orders', bodyBytes: orderBody, jti: 'race-assert-jti-002' }),
    fix.signShopAssertion({ targetSlug: 'billing-app', method: 'POST', path: '/v1/orders', bodyBytes: orderBody, jti: 'race-assert-jti-003' }),
  ]);

  const concurrentResults = await Promise.all(
    assertions.map((a, idx) =>
      broker.fetch(
        new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': `idem-race-${idx}-1234`,
            [BROKER_ASSERTION_HEADER]: a,
            [BROKER_USER_PROOF_HEADER]: sharedProof.token,
          },
          body: orderBody,
        }),
        fix.env
      )
    )
  );

  const statuses = concurrentResults.map((r) => r.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [201, 409, 409], 'Exactly 1 mutation succeeds and 2 fail 409 PROOF_REPLAY_DETECTED');
  assert.equal(upstreamMutations, 1, 'At most one upstream mutation side effect may execute');

  // 2. Adversarial JTI collision test: App A deliberately sends an assertion whose jti === proof.jti FIRST!
  const targetProof = await mintBrokerUserProof({
    issuer: TEST_ISSUER,
    instanceId: TEST_INSTANCE_ID,
    callerSlug: 'shop-app',
    callerEpoch: 1,
    targetSlug: 'billing-app',
    targetMethod: 'POST',
    targetRoutePattern: '/v1/orders',
    userId: 'usr-editor',
    sessionId: 'sid-editor',
    sessionExpiresAtIso: new Date(fix.nowMs() + 3_600_000).toISOString(),
    scopes: ['billing-app.orders.write'],
    kid: 'core-k1',
    privateKey: fix.coreK1.privateKey,
    ttlSeconds: 25,
    nowMs: fix.nowMs(),
  });
  const collisionJti = targetProof.claims.jti;

  // Step 2a: App A uses collisionJti as an assertion jti on a service_only read (occupies caller_service='shop-app', jti=collisionJti)
  const preOccupyRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/service-only/status', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/service-only/status',
          jti: collisionJti,
        }),
      },
    }),
    fix.env
  );
  assert.equal(preOccupyRes.status, 200);

  // Step 2b: Proof consumption MUST STILL SUCCEED because proof replay uses disjoint namespace `__wb_user_proof__:shop-app`
  const postAfterCollision = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-collision-ok-1',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'POST',
          path: '/v1/orders',
          bodyBytes: orderBody,
          jti: 'fresh-assert-after-collision',
        }),
        [BROKER_USER_PROOF_HEADER]: targetProof.token,
      },
      body: orderBody,
    }),
    fix.env
  );
  assert.equal(postAfterCollision.status, 201);
  assert.equal(upstreamMutations, 2);

  // Verify both disjoint rows coexist in wb_broker_jti_replay
  const replayKey = buildIsolatedProofReplayKey('shop-app');
  const rows = fix.raw
    .prepare(`SELECT caller_service, jti FROM wb_broker_jti_replay WHERE jti = ?1 ORDER BY caller_service`)
    .all(collisionJti) as Array<{ caller_service: string; jti: string }>;
  assert.deepEqual(
    rows.map((r) => r.caller_service),
    [replayKey, 'shop-app']
  );

  // 3. Missing or invalid Idempotency-Key on mutation fails 400 before consuming proof
  const missingIdemRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'POST',
          path: '/v1/orders',
          bodyBytes: orderBody,
        }),
      },
      body: orderBody,
    }),
    fix.env
  );
  assert.equal(missingIdemRes.status, 400);

  // 4. Safe reads within proof TTL allow multiple reads with fresh assertion JTIs, while replayed assertion JTI -> 409!
  const readProof = await mintBrokerUserProof({
    issuer: TEST_ISSUER,
    instanceId: TEST_INSTANCE_ID,
    callerSlug: 'shop-app',
    callerEpoch: 1,
    targetSlug: 'billing-app',
    targetMethod: 'GET',
    targetRoutePattern: '/v1/orders/:id',
    userId: 'usr-editor',
    sessionId: 'sid-editor',
    sessionExpiresAtIso: new Date(fix.nowMs() + 3_600_000).toISOString(),
    scopes: ['billing-app.orders.read'],
    kid: 'core-k1',
    privateKey: fix.coreK1.privateKey,
    ttlSeconds: 25,
    nowMs: fix.nowMs(),
  });

  const readAssertion1 = await fix.signShopAssertion({
    targetSlug: 'billing-app',
    method: 'GET',
    path: '/v1/orders/ord-10',
    jti: 'read-jti-unique-001',
  });
  const read1 = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/ord-10', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: readAssertion1,
        [BROKER_USER_PROOF_HEADER]: readProof.token,
      },
    }),
    fix.env
  );
  assert.equal(read1.status, 200);

  // Replaying SAME readAssertion1 MUST fail 409 REPLAY_DETECTED!
  const read1Replay = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/ord-10', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: readAssertion1,
        [BROKER_USER_PROOF_HEADER]: readProof.token,
      },
    }),
    fix.env
  );
  assert.equal(read1Replay.status, 409);

  // Second read with FRESH assertion JTI + same valid readProof succeeds within TTL!
  const read2 = await broker.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/ord-11', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/ord-11',
          jti: 'read-jti-unique-002',
        }),
        [BROKER_USER_PROOF_HEADER]: readProof.token,
      },
    }),
    fix.env
  );
  assert.equal(read2.status, 200);
  assert.equal(upstreamReads, 3);
});

// ============================================================================
// Suite 6: F-R8-05 Core Capability POST /v1/broker/core/audit/events & Deferred Core Routes
// ============================================================================
test('Broker F-R8-05: POST /v1/broker/core/audit/events enforces actor, namespace, redaction, 4 KiB cap, single-use proof; core/me & users/:id deferred 404', async () => {
  const fix = await setupBrokerFixture();
  const broker = createBrokerApp({ nowMs: fix.nowMs });

  // 1. service_only audit write with embedded secrets/JWT/API-key/PII -> 201 & deep redaction
  const secretPayload = new TextEncoder().encode(
    JSON.stringify({
      action: 'order.synced',
      resourceType: 'order',
      resourceId: 'ord-777',
      resourceTitle: 'Customer alice@example.com bearer Bearer supersecrettoken12345',
      metadata: {
        status: 'ok',
        password: 'plain-password',
        apiKey: 'wb_sk_live_999999',
        note: 'token eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1c3IifQ.signature12345678 and wb_sk_abc12345',
        nested: {
          email: 'bob@example.com',
          safeCount: 42,
        },
      },
    })
  );

  const svcAuditRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/core/audit/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-audit-svc-01',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'core',
          method: 'POST',
          path: '/audit/events',
          bodyBytes: secretPayload,
        }),
      },
      body: secretPayload,
    }),
    fix.env
  );
  assert.equal(svcAuditRes.status, 201);
  assert.equal(svcAuditRes.headers.get('cache-control'), 'private, no-store');
  const svcAuditJson = (await svcAuditRes.json()) as any;
  assert.equal(svcAuditJson.event_source, 'app_declared');
  assert.equal(svcAuditJson.resource_type, 'app:shop-app:order');
  assert.equal(svcAuditJson.action, 'app_event:order.synced');

  const row1 = fix.raw
    .prepare(`SELECT user_id, action, resource_type, resource_title, changes FROM wb_audit_logs WHERE id = ?1`)
    .get(svcAuditJson.event_id) as Record<string, any>;
  assert.equal(row1.user_id, null);
  assert.equal(row1.action, 'app_event:order.synced');
  assert.equal(row1.resource_type, 'app:shop-app:order');
  assert.ok(!String(row1.resource_title).includes('alice@example.com'));
  assert.ok(!String(row1.resource_title).includes('supersecrettoken12345'));
  const storedChanges1 = String(row1.changes);
  assert.ok(!storedChanges1.includes('plain-password'));
  assert.ok(!storedChanges1.includes('wb_sk_live_999999'));
  assert.ok(!storedChanges1.includes('wb_sk_abc12345'));
  assert.ok(!storedChanges1.includes('eyJhbGciOiJFUzI1NiJ9'));
  assert.ok(!storedChanges1.includes('bob@example.com'));
  const parsedChanges1 = JSON.parse(storedChanges1);
  assert.equal(parsedChanges1.event_source, 'app_declared');
  assert.equal(parsedChanges1.auth_ctx, 'service_only');
  assert.equal(parsedChanges1.metadata.nested.safeCount, 42);

  // 2. user_delegated audit write -> Core sets user_id from verified proof + single-use replay blocks 2nd write
  const auditProof = await mintBrokerUserProof({
    issuer: TEST_ISSUER,
    instanceId: TEST_INSTANCE_ID,
    callerSlug: 'shop-app',
    callerEpoch: 1,
    targetSlug: 'core',
    targetMethod: 'POST',
    targetRoutePattern: '/audit/events',
    userId: 'usr-editor',
    sessionId: 'sid-editor',
    sessionExpiresAtIso: new Date(fix.nowMs() + 3_600_000).toISOString(),
    scopes: ['core.audit.write'],
    kid: 'core-k1',
    privateKey: fix.coreK1.privateKey,
    ttlSeconds: 25,
    nowMs: fix.nowMs(),
  });
  const userAuditPayload = new TextEncoder().encode(
    JSON.stringify({ action: 'invoice.exported', resourceType: 'invoice', resourceId: 'inv-1' })
  );

  const userAudit1 = await broker.fetch(
    new Request('https://api.example.com/v1/broker/core/audit/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-audit-usr-01',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'core',
          method: 'POST',
          path: '/audit/events',
          bodyBytes: userAuditPayload,
        }),
        [BROKER_USER_PROOF_HEADER]: auditProof.token,
      },
      body: userAuditPayload,
    }),
    fix.env
  );
  assert.equal(userAudit1.status, 201);
  const userAudit1Json = (await userAudit1.json()) as any;
  const row2 = fix.raw
    .prepare(`SELECT user_id, changes FROM wb_audit_logs WHERE id = ?1`)
    .get(userAudit1Json.event_id) as Record<string, any>;
  assert.equal(row2.user_id, 'usr-editor');
  assert.equal(JSON.parse(row2.changes).auth_ctx, 'user_delegated');

  // Reusing same auditProof with fresh assertion JTI -> 409 PROOF_REPLAY_DETECTED
  const userAuditReplay = await broker.fetch(
    new Request('https://api.example.com/v1/broker/core/audit/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-audit-usr-02',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'core',
          method: 'POST',
          path: '/audit/events',
          bodyBytes: userAuditPayload,
        }),
        [BROKER_USER_PROOF_HEADER]: auditProof.token,
      },
      body: userAuditPayload,
    }),
    fix.env
  );
  assert.equal(userAuditReplay.status, 409);

  // 3. Invalid proof on audit MUST NOT fall back to service_only
  const badProofAudit = await broker.fetch(
    new Request('https://api.example.com/v1/broker/core/audit/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-audit-bad-proof',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'core',
          method: 'POST',
          path: '/audit/events',
          bodyBytes: userAuditPayload,
        }),
        [BROKER_USER_PROOF_HEADER]: 'forged.invalid.proof',
      },
      body: userAuditPayload,
    }),
    fix.env
  );
  assert.equal(badProofAudit.status, 401);

  // 4. Reject reserved security actions, spoofed actor fields, > 4 KiB payload, non-POST, and unauthorized caller
  const reservedBody = new TextEncoder().encode(JSON.stringify({ action: 'auth.login', resourceType: 'session' }));
  const reservedRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/core/audit/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-audit-resv-1',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'core',
          method: 'POST',
          path: '/audit/events',
          bodyBytes: reservedBody,
        }),
      },
      body: reservedBody,
    }),
    fix.env
  );
  assert.equal(reservedRes.status, 403);

  const spoofActorBody = new TextEncoder().encode(
    JSON.stringify({ action: 'item.created', resourceType: 'item', userId: 'usr-owner' })
  );
  const spoofActorRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/core/audit/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-audit-actor-1',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'core',
          method: 'POST',
          path: '/audit/events',
          bodyBytes: spoofActorBody,
        }),
      },
      body: spoofActorBody,
    }),
    fix.env
  );
  assert.equal(spoofActorRes.status, 400);

  const oversizedBody = new TextEncoder().encode(
    JSON.stringify({ action: 'big.event', resourceType: 'blob', metadata: { pad: 'x'.repeat(5000) } })
  );
  const oversizedRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/core/audit/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-audit-big-1',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'core',
          method: 'POST',
          path: '/audit/events',
          bodyBytes: oversizedBody,
        }),
      },
      body: oversizedBody,
    }),
    fix.env
  );
  assert.equal(oversizedRes.status, 413);

  const getAuditRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/core/audit/events', { method: 'GET' }),
    fix.env
  );
  assert.equal(getAuditRes.status, 405);

  // Rogue app lacks core.audit.v1 dependency -> 403
  const rogueAuditRes = await broker.fetch(
    new Request('https://api.example.com/v1/broker/core/audit/events', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-audit-rogue-1',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          callerSlug: 'rogue-app',
          kid: 'rogue-k1',
          privateKey: fix.rogueKey.privateKey,
          targetSlug: 'core',
          method: 'POST',
          path: '/audit/events',
          bodyBytes: userAuditPayload,
        }),
      },
      body: userAuditPayload,
    }),
    fix.env
  );
  assert.equal(rogueAuditRes.status, 403);

  // 5. Deferred & forbidden Core Broker capabilities fail closed 404 (core/me, users/:id, sql, r2, d1)
  for (const deferredPath of [
    '/v1/broker/core/me',
    '/v1/broker/core/users/usr-editor',
    '/v1/broker/core/sql',
    '/v1/broker/core/d1/query',
    '/v1/broker/core/r2/bucket',
  ]) {
    const res = await broker.fetch(new Request(`https://api.example.com${deferredPath}`, { method: 'GET' }), fix.env);
    assert.equal(res.status, 404, `Expected 404 on deferred/forbidden core route ${deferredPath}`);
  }
});

// ============================================================================
// Suite 7: Canonical Binding & Transport Hardening (Stream Limits, Deadline, Cancel, Redirect, MIME)
// ============================================================================
test('Broker transport hardening: canonical binding, safe-read body reject, 256KiB/2MiB stream caps, shared deadline/cancel, redirect & unsafe MIME block', async () => {
  const fix = await setupBrokerFixture();

  // 1. Canonical query mismatch & body SHA-256 mismatch & path traversal
  const brokerBasic = createBrokerApp({
    nowMs: fix.nowMs,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch,
  });

  // Query mismatch: assertion signed for ?a=1, request sends ?a=2 -> 403
  const qMismatchRes = await brokerBasic.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/ord-9?a=2', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/ord-9',
          query: 'a=1',
        }),
      },
    }),
    fix.env
  );
  assert.equal(qMismatchRes.status, 403);

  // Body SHA-256 mismatch: assertion signed for {a:1}, request sends {a:2} -> 403
  const b1 = new TextEncoder().encode(JSON.stringify({ a: 1 }));
  const b2 = new TextEncoder().encode(JSON.stringify({ a: 2 }));
  const bodyMismatchRes = await brokerBasic.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'idem-body-mismatch-1',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'POST',
          path: '/v1/orders',
          bodyBytes: b1,
        }),
      },
      body: b2,
    }),
    fix.env
  );
  assert.equal(bodyMismatchRes.status, 403);

  // Encoded slash %2f and double-encoded %252e%252e -> 400 AMBIGUOUS_REQUEST_TARGET
  const traversalRes = await brokerBasic.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/%2fsecret', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: 'ignored-before-canon',
      },
    }),
    fix.env
  );
  assert.equal(traversalRes.status, 400);

  const doubleEncodedRes = await brokerBasic.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/%252e%252e/secret', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: 'ignored-before-canon',
      },
    }),
    fix.env
  );
  assert.equal(doubleEncodedRes.status, 400);

  // Unsupported HTTP method (PROPFIND) -> 405
  const propfindRes = await brokerBasic.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/service-only/status', {
      method: 'PROPFIND',
    }),
    fix.env
  );
  assert.equal(propfindRes.status, 405);

  // Safe GET with non-empty body (Content-Length: 5) -> 400 UNEXPECTED_READ_BODY
  const getWithBodyRes = await brokerBasic.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/service-only/status', {
      method: 'GET',
      headers: {
        'Content-Length': '5',
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/service-only/status',
        }),
      },
    }),
    fix.env
  );
  assert.equal(getWithBodyRes.status, 400);

  // 2. Actual streamed request body > 256 KiB (without Content-Length!) -> 413 PAYLOAD_TOO_LARGE
  const overReqStream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new Uint8Array(MAX_GATEWAY_REQUEST_BYTES + 64));
      ctrl.close();
    },
  });
  const overReq = new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': 'idem-over-req-256k',
      [BROKER_ASSERTION_HEADER]: 'unused-stops-at-body-read',
    },
    body: overReqStream,
    // @ts-expect-error Node fetch requires duplex for ReadableStream request body
    duplex: 'half',
  });
  const overReqRes = await brokerBasic.fetch(overReq, fix.env);
  assert.equal(overReqRes.status, 413);

  // 3. Actual streamed response body > 2 MiB (without Content-Length!) -> 502 UPSTREAM_RESPONSE_TOO_LARGE + stream cancelled
  let respStreamCancelled = false;
  const brokerOverResp = createBrokerApp({
    nowMs: fix.nowMs,
    fetchImpl: (async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          ctrl.enqueue(new Uint8Array(512 * 1024));
        },
        cancel() {
          respStreamCancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch,
  });
  const overRespRes = await brokerOverResp.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/service-only/status', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/service-only/status',
        }),
      },
    }),
    fix.env
  );
  assert.equal(overRespRes.status, 502);
  assert.equal(respStreamCancelled, true);
  assert.ok(MAX_GATEWAY_RESPONSE_BYTES === 2 * 1024 * 1024);

  // 4. Upstream 302 redirect blocked 502
  const brokerRedirect = createBrokerApp({
    nowMs: fix.nowMs,
    fetchImpl: (async () =>
      new Response(null, { status: 302, headers: { Location: 'https://evil.example.com/' } })) as typeof fetch,
  });
  const redirRes = await brokerRedirect.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/service-only/status', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/service-only/status',
        }),
      },
    }),
    fix.env
  );
  assert.equal(redirRes.status, 502);

  // 5. Unsafe MIME (text/html & image/svg+xml) blocked 502
  for (const unsafeMime of ['text/html; charset=utf-8', 'image/svg+xml']) {
    const brokerUnsafe = createBrokerApp({
      nowMs: fix.nowMs,
      fetchImpl: (async () =>
        new Response('<svg onload=alert(1)/>', { status: 200, headers: { 'Content-Type': unsafeMime } })) as typeof fetch,
    });
    const unsafeRes = await brokerUnsafe.fetch(
      new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/service-only/status', {
        method: 'GET',
        headers: {
          [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
            targetSlug: 'billing-app',
            method: 'GET',
            path: '/v1/orders/service-only/status',
          }),
        },
      }),
      fix.env
    );
    assert.equal(unsafeRes.status, 502);
  }

  // 6. Shared I/O deadline timeout + bounded cancellation (non-cooperative transport aborted cleanly -> 504)
  let lateResponseCancelled = false;
  const brokerTimeout = createBrokerApp({
    nowMs: fix.nowMs,
    transport: {
      async invoke() {
        await new Promise((resolve) => setTimeout(resolve, 1300));
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new Uint8Array([1, 2, 3]));
            },
            cancel() {
              lateResponseCancelled = true;
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      },
    },
  });
  const timeoutRes = await brokerTimeout.fetch(
    new Request('https://api.example.com/v1/broker/apps/billing-app/v1/orders/service-only/status', {
      method: 'GET',
      headers: {
        [BROKER_ASSERTION_HEADER]: await fix.signShopAssertion({
          targetSlug: 'billing-app',
          method: 'GET',
          path: '/v1/orders/service-only/status',
        }),
      },
    }),
    { ...fix.env, GATEWAY_REQUEST_TIMEOUT_MS: '1000' } // clamp min 1000ms
  );
  assert.equal(timeoutRes.status, 504);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(lateResponseCancelled, true);
});

// ============================================================================
// Suite 8: Full Worker Mount Regression — CORS Isolation, Legacy Routes, JWKS & Gateway
// ============================================================================
test('Broker full worker mount: browser CORS never exposes broker headers; Wiki/Settings/CRM/JWKS/Gateway/Bootstrap remain intact', async () => {
  const fix = await setupBrokerFixture();
  const mockCtx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

  // 1. Browser CORS preflight MUST NOT expose X-WebbiOS-Broker-Assertion or X-WebbiOS-Broker-Proof
  const corsRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/broker/apps/billing-app/v1/orders', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://admin.webbios.dev',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'X-WebbiOS-Broker-Assertion, X-WebbiOS-Broker-Proof',
      },
    }),
    fix.env,
    mockCtx
  );
  const allowHeaders = (corsRes.headers.get('access-control-allow-headers') || '').toLowerCase();
  assert.ok(!allowHeaders.includes('x-webbios-broker-assertion'), 'Browser CORS must not allow X-WebbiOS-Broker-Assertion');
  assert.ok(!allowHeaders.includes('x-webbios-broker-proof'), 'Browser CORS must not allow X-WebbiOS-Broker-Proof');

  // 2. Mounted /v1/broker/core/* & /v1/broker/apps/* reachable through workerDefault without colliding with public catch-all
  const deferredMeRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/broker/core/me', { method: 'GET' }),
    fix.env,
    mockCtx
  );
  assert.equal(deferredMeRes.status, 404);
  const deferredMeJson = (await deferredMeRes.json()) as any;
  assert.equal(deferredMeJson.error_code, 'CORE_CAPABILITY_NOT_FOUND');

  const unauthBrokerAppRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/broker/apps/billing-app/v1/orders/service-only/status', { method: 'GET' }),
    fix.env,
    mockCtx
  );
  assert.equal(unauthBrokerAppRes.status, 401);
  assert.equal(((await unauthBrokerAppRes.json()) as any).error_code, 'MISSING_BROKER_ASSERTION');

  // 3. Existing Core JWKS intact
  const jwksRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/public/jwks', { method: 'GET' }),
    fix.env,
    mockCtx
  );
  assert.equal(jwksRes.status, 200);
  const jwksBody = (await jwksRes.json()) as any;
  assert.equal(jwksBody.keys.length, 1);
  assert.equal(jwksBody.keys[0].kid, 'core-k1');

  // 4. Existing Wiki resolve & Public settings intact
  fix.raw
    .prepare(`INSERT INTO wb_settings (key, value, group_name) VALUES ('site.name', '"WebbiOS"', 'site')`)
    .run();
  const pubSettingsRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/public/settings', { method: 'GET' }),
    fix.env,
    mockCtx
  );
  assert.equal(pubSettingsRes.status, 200);

  const wikiRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/public/wiki-resolve', { method: 'GET' }),
    fix.env,
    mockCtx
  );
  assert.equal(wikiRes.status, 400);
  assert.equal(((await wikiRes.json()) as any).error, 'Missing document ID');

  // 5. Existing CRM route remains auth-protected (401 unauth, 404 unbound when auth)
  const crmUnauth = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/admin/crm/leads', { method: 'GET' }),
    fix.env,
    mockCtx
  );
  assert.equal(crmUnauth.status, 401);

  const ownerJwt = await fix.makeSessionJwt('usr-owner', 'sid-owner', 'owner');
  const crmAuth = await workerDefault.fetch(
    new Request('https://api.webbios.dev/v1/admin/crm/leads', {
      method: 'GET',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    fix.env,
    mockCtx
  );
  assert.equal(crmAuth.status, 404);

  // 6. Runtime bootstrap endpoints remain disabled 403
  const seedRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/seed', { method: 'POST' }),
    fix.env,
    mockCtx
  );
  assert.equal(seedRes.status, 403);

  const setupRes = await workerDefault.fetch(
    new Request('https://api.webbios.dev/setup-owner', { method: 'POST' }),
    fix.env,
    mockCtx
  );
  assert.equal(setupRes.status, 403);
});
