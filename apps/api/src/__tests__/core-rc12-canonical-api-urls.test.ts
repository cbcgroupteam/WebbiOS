import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sign } from 'hono/jwt';

import {
  createCanonicalAdminGatewayApp,
  createGatewayApp,
} from '../routes/gateway';
import {
  GATEWAY_CLIENT_ID_HEADER,
  GATEWAY_DELEGATION_HEADER,
  type AppTransport,
} from '../gateway/app-transport';
import {
  generateEs256KeyPair,
  verifyDelegationJwt,
} from '../foundation/delegation-jwt';
import {
  activateCoreSigningKey,
  registerCoreSigningKey,
} from '../foundation/key-lifecycle';
import {
  MANIFEST_SCHEMA_V2,
  signReleaseDescriptor,
} from '../foundation/manifest-validator';
import {
  activateLocalInstallation,
  createOrStageLocalInstallation,
  registerTrustedProvisionedHost,
  signOperatorAdapterPlan,
} from '../foundation/registry-repo';
import {
  resolveCanonicalGatewayRouteV2,
  loadVerifiedGatewayPolicyV2,
} from '../gateway/route-policy';
import { sha256Hex } from '../utils/crypto';

const MIGRATION_0017_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0017_foundation_registry.sql');
const MIGRATION_0018_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0018_keys_and_replay.sql');
const TEST_INSTANCE_ID = 'inst-rc12-std-01';
const TEST_ISSUER = `wb-inst:${TEST_INSTANCE_ID}`;
const TEST_JWT_SECRET = 'test-only-rc12-canonical-jwt-secret-32-min';

function createRc12TestD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(`
    CREATE TABLE wb_media (id text PRIMARY KEY, r2_key text);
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
      description text,
      module text
    );
    CREATE TABLE wb_role_permissions (
      role_id text NOT NULL REFERENCES wb_roles(id) ON DELETE CASCADE,
      permission_id text NOT NULL REFERENCES wb_permissions(id) ON DELETE CASCADE,
      PRIMARY KEY (role_id, permission_id)
    );
    CREATE TABLE wb_user_permissions (
      user_id text NOT NULL REFERENCES wb_users(id) ON DELETE CASCADE,
      permission_id text NOT NULL REFERENCES wb_permissions(id) ON DELETE CASCADE,
      granted integer DEFAULT 1 NOT NULL,
      PRIMARY KEY (user_id, permission_id)
    );
  `);
  raw.exec(fs.readFileSync(MIGRATION_0017_PATH, 'utf8'));
  raw.exec(fs.readFileSync(MIGRATION_0018_PATH, 'utf8'));

  const prepare = (sql: string) => {
    let boundArgs: unknown[] = [];
    const statement = {
      bind: (...args: unknown[]) => {
        boundArgs = args;
        return statement;
      },
      first: async <T = Record<string, unknown>>(col?: string) => {
        const stmt = raw.prepare(sql);
        const row = stmt.get(...(boundArgs as any[])) as Record<string, unknown> | undefined;
        if (!row) return null;
        return (col ? row[col] : row) as T;
      },
      all: async <T = Record<string, unknown>>() => {
        const stmt = raw.prepare(sql);
        const rows = stmt.all(...(boundArgs as any[]));
        return { results: rows as T[], success: true, meta: {} };
      },
      raw: async () => {
        const stmt = raw.prepare(sql);
        const rows = stmt.all(...(boundArgs as any[])) as Record<string, unknown>[];
        return rows.map((r) => Object.values(r));
      },
      run: async () => {
        const stmt = raw.prepare(sql);
        const info = stmt.run(...(boundArgs as any[]));
        return { success: true, meta: { changes: Number(info.changes ?? 0) } };
      },
    };
    return statement;
  };

  return {
    raw,
    db: {
      prepare,
      batch: async (stmts: any[]) => {
        raw.exec('BEGIN');
        try {
          const out = [];
          for (const s of stmts) out.push(await s.run());
          raw.exec('COMMIT');
          return out;
        } catch (err) {
          raw.exec('ROLLBACK');
          throw err;
        }
      },
      exec: async (sql: string) => {
        raw.exec(sql);
        return { count: 1, duration: 1 };
      },
    } as unknown as D1Database,
  };
}

function makeRepairManifest() {
  return {
    schemaVersion: MANIFEST_SCHEMA_V2,
    identity: {
      slug: 'repair-service',
      name: 'Repair Service',
      version: '1.0.0-rc.4',
      publisher: 'first-party',
      developerName: 'WebbiOS Team',
      license: 'AGPL-3.0-only',
    },
    compatibility: {
      core: '>=1.0.0-rc.11 <2.0.0-0',
      sdk: '>=2.0.0-rc.1 <4.0.0',
      ui: '>=1.0.0-rc.1 <4.0.0',
      minInfraProfile: 'free',
    },
    dependencies: { required: [], optional: [] },
    backend: {
      workerEntry: 'src/index.ts',
      transportCapabilities: ['https-custom-domain'],
      readinessPath: '/_internal/ready',
      routes: {
        public: [
          { method: 'POST', path: '/v1/public/requests', requiredScopes: ['repair-service.public.intake'] },
          { method: 'POST', path: '/v1/public/lookup', requiredScopes: ['repair-service.public.lookup'] },
        ],
        admin: [
          { method: 'GET', path: '/v1/requests', requiredScopes: ['repair-service.requests.read'] },
          { method: 'GET', path: '/v1/tickets/:id', requiredScopes: ['repair-service.tickets.read'] },
        ],
        broker: [],
      },
    },
    permissions: [
      { slug: 'repair-service.public.intake', description: 'Public intake' },
      { slug: 'repair-service.public.lookup', description: 'Public lookup' },
      { slug: 'repair-service.requests.read', description: 'Read requests' },
      { slug: 'repair-service.tickets.read', description: 'Read tickets' },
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
  };
}

test('RC.12-API-01: Canonical Public & Legacy Public alias map to exact same internal route, auth, and security invariants', async () => {
  const { db, raw } = createRc12TestD1();
  const coreKeys = await generateEs256KeyPair();
  const corePrivateJwk = (await crypto.subtle.exportKey('jwk', coreKeys.privateKey)) as JsonWebKey;
  const pubKeys = await generateEs256KeyPair();
  const adpKeys = await generateEs256KeyPair();
  const nowMs = Date.now();

  await registerCoreSigningKey(db, { kid: 'core-k1', publicJwk: coreKeys.publicJwk, nowMs });
  await activateCoreSigningKey(db, { kid: 'core-k1', nowMs });

  const manifest = makeRepairManifest();
  const manifestJson = JSON.stringify(manifest);
  const manifestSha = await sha256Hex(manifestJson);
  const bundleSha = await sha256Hex('rc12-repair');
  const originHost = 'repair-service.apps.example.com';

  const staged = await createOrStageLocalInstallation(db, {
    slug: 'repair-service',
    releaseId: 'rel_repair-service_1.0.0-rc.4',
    version: '1.0.0-rc.4',
    digest: bundleSha,
    manifestJson,
    routesAllowlistJson: JSON.stringify(manifest.backend.routes),
    dependenciesJson: JSON.stringify(manifest.dependencies),
    assetIntegrityJson: JSON.stringify({ 'app.manifest.json': manifestSha }),
  });
  const descJwt = await signReleaseDescriptor(
    {
      schemaVersion: '1.0.0',
      releaseId: staged.release_id,
      artifactType: 'app',
      slug: 'repair-service',
      version: '1.0.0-rc.4',
      bundleSha256: bundleSha,
      migrationsDigests: [],
      assetIntegrityManifest: { 'app.manifest.json': manifestSha },
      issuedAt: Math.floor(nowMs / 1000) - 60,
      publisher: 'first-party',
    },
    'pub-k1',
    pubKeys.privateKey
  );
  const planJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'plan_rc12_1',
      slug: 'repair-service',
      instanceId: TEST_INSTANCE_ID,
      originHost,
      workerScriptId: 'wb-repair-service',
      releaseDigest: bundleSha,
      installationEpoch: staged.revocation_epoch,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'usr-owner',
      approvedAt: Math.floor(nowMs / 1000) - 30,
    },
    'adp-k1',
    adpKeys.privateKey
  );
  assert.equal(
    (await registerTrustedProvisionedHost(db, {
      signedDescriptorJwt: descJwt,
      signedAdapterPlanJwt: planJwt,
      expectedInstanceId: TEST_INSTANCE_ID,
      allowedZoneSuffix: 'apps.example.com',
      resolvePublisherKey: async () => pubKeys.publicJwk,
      resolveAdapterKey: async () => adpKeys.publicJwk,
    })).ok,
    true
  );
  assert.equal(
    (await activateLocalInstallation(db, {
      slug: 'repair-service',
      expectedInstanceId: TEST_INSTANCE_ID,
      observedVersion: '1.0.0-rc.4',
      observedDigest: bundleSha,
      expectedRevocationEpoch: staged.revocation_epoch,
    })).ok,
    true
  );

  // Seed owner session with exact SHA-256 token_hash matching authMiddleware
  raw.exec(`
    INSERT INTO wb_roles (id, name, slug, is_system) VALUES ('role-owner', 'Owner', 'owner', 1);
    INSERT INTO wb_users (id, email, password_hash, name, role_id, status) VALUES ('usr-owner', 'owner@example.com', 'hash', 'Owner', 'role-owner', 'active');
  `);
  const ownerJwt = await sign(
    { sub: 'usr-owner', sid: 'sess-1', role: 'owner', exp: Math.floor(nowMs / 1000) + 3600 },
    TEST_JWT_SECRET,
    'HS256'
  );
  const ownerTokenHash = await sha256Hex(ownerJwt);
  raw.prepare(`INSERT INTO wb_sessions (id, user_id, token_hash, expires_at) VALUES ('sess-1', 'usr-owner', ?, '2099-01-01T00:00:00.000Z')`).run(ownerTokenHash);

  const seenUrls: string[] = [];
  const seenJwts: string[] = [];
  const seenClientIds: Array<string | null> = [];
  const transport: AppTransport = {
    invoke: async (_target, req) => {
      seenUrls.push(req.url);
      seenJwts.push(req.headers.get(GATEWAY_DELEGATION_HEADER) || '');
      seenClientIds.push(req.headers.get(GATEWAY_CLIENT_ID_HEADER));
      return new Response(JSON.stringify({ success: true, upstream: new URL(req.url).pathname }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    },
  };

  const publicAndLegacyGw = createGatewayApp({ transport, nowMs: () => nowMs });
  const canonicalAdminGw = createCanonicalAdminGatewayApp({ transport, nowMs: () => nowMs });
  const env: any = {
    DB: db,
    JWT_SECRET: TEST_JWT_SECRET,
    CORE_INSTANCE_ID: TEST_INSTANCE_ID,
    CORE_ISSUER: TEST_ISSUER,
    CORE_SIGNING_KEY_ID: 'core-k1',
    CORE_SIGNING_PRIVATE_KEY_JWK: JSON.stringify({ ...corePrivateJwk, kid: 'core-k1' }),
    GATEWAY_ALLOWED_ZONE_SUFFIX: 'apps.example.com',
  };

  // 1. Canonical Public POST: /v1/public/apps/repair-service/lookup -> upstream /v1/public/lookup + trusted X-WebbiOS-Client-Id
  const canonPub = await publicAndLegacyGw.fetch(
    new Request('https://api.example.com/v1/public/apps/repair-service/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.42' },
      body: JSON.stringify({ code: 'RPK-1', phone: '0901234567' }),
    }),
    env
  );
  assert.equal(canonPub.status, 200);
  assert.equal(canonPub.headers.get('deprecation'), null);
  assert.equal(canonPub.headers.get('cache-control'), 'no-store');
  assert.equal(seenUrls[0], 'https://repair-service.apps.example.com/v1/public/lookup');
  assert.match(seenClientIds[0] || '', /^[a-f0-9]{32}$/);

  const verCanon = await verifyDelegationJwt({
    token: seenJwts[0],
    expectedIssuer: TEST_ISSUER,
    expectedInstanceId: TEST_INSTANCE_ID,
    expectedAudience: originHost,
    expectedTargetSlug: 'repair-service',
    minRevocationEpoch: 1,
    resolvePublicKey: async () => coreKeys.publicJwk,
  });
  assert.equal(verCanon.ok, true);
  if (verCanon.ok) {
    assert.equal(verCanon.claims.auth_ctx, 'anonymous_public');
    assert.equal(verCanon.claims.sub, null);
    assert.deepEqual(verCanon.claims.scope, ['repair-service.public.lookup']);
  }

  // 2. Legacy Public POST alias: SAME upstream + SAME X-WebbiOS-Client-Id for same IP + Deprecation: true
  const legacyPub = await publicAndLegacyGw.fetch(
    new Request('https://api.example.com/v1/public/apps/repair-service/v1/public/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.42' },
      body: JSON.stringify({ code: 'RPK-1', phone: '0901234567' }),
    }),
    env
  );
  assert.equal(legacyPub.status, 200);
  assert.equal(legacyPub.headers.get('deprecation'), 'true');
  assert.equal(seenUrls[1], 'https://repair-service.apps.example.com/v1/public/lookup');
  assert.equal(seenClientIds[1], seenClientIds[0], 'Canonical and legacy aliases MUST share identical trusted client ID');

  // 2b. F-1: Spoofed X-WebbiOS-Client-Id rejected fail-closed 400; missing CF-Connecting-IP fails closed 503
  const spoofClientId = await publicAndLegacyGw.fetch(
    new Request('https://api.example.com/v1/public/apps/repair-service/lookup', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.42',
        'X-WebbiOS-Client-Id': 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      },
      body: JSON.stringify({ code: 'RPK-1', phone: '0901234567' }),
    }),
    env
  );
  assert.equal(spoofClientId.status, 400);
  const missingCfIp = await publicAndLegacyGw.fetch(
    new Request('https://api.example.com/v1/public/apps/repair-service/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '1.2.3.4' },
      body: JSON.stringify({ code: 'RPK-1', phone: '0901234567' }),
    }),
    env
  );
  assert.equal(missingCfIp.status, 503);
  assert.equal(((await missingCfIp.json()) as { error_code?: string }).error_code, 'CLIENT_IDENTITY_UNAVAILABLE');

  // 2c. F-1: Different CF-Connecting-IP derives distinct X-WebbiOS-Client-Id (no shared-bucket collapse)
  const otherClientPub = await publicAndLegacyGw.fetch(
    new Request('https://api.example.com/v1/public/apps/repair-service/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.99' },
      body: JSON.stringify({ code: 'RPK-1', phone: '0901234567' }),
    }),
    env
  );
  assert.equal(otherClientPub.status, 200);
  assert.notEqual(seenClientIds[2], seenClientIds[0]);

  // 3. Cross-scope isolation: admin route via public prefix fails closed 403
  const crossScope = await publicAndLegacyGw.fetch(
    new Request('https://api.example.com/v1/public/apps/repair-service/tickets/123'),
    env
  );
  assert.equal(crossScope.status, 403);

  // 4. Double-encoded traversal & trailing slash rejected fail-closed 400
  const traversal = await publicAndLegacyGw.fetch(
    new Request('https://api.example.com/v1/public/apps/repair-service/%252e%252e/lookup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'RPK-1', phone: '4567' }),
    }),
    env
  );
  assert.equal(traversal.status, 400);
  const trailingSlash = await publicAndLegacyGw.fetch(
    new Request('https://api.example.com/v1/public/apps/repair-service/lookup/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'RPK-1', phone: '4567' }),
    }),
    env
  );
  assert.equal(trailingSlash.status, 400);

  // 5. Canonical Admin GET: /v1/admin/apps/repair-service/tickets/t1?limit=5 -> upstream /v1/tickets/t1?limit=5
  const canonAdmin = await canonicalAdminGw.fetch(
    new Request('https://api.example.com/v1/admin/apps/repair-service/tickets/t1?limit=5', {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(canonAdmin.status, 200, `canonAdmin ${canonAdmin.status}: ${await canonAdmin.clone().text()}`);
  assert.equal(canonAdmin.headers.get('deprecation'), null);
  assert.equal(seenUrls[3], 'https://repair-service.apps.example.com/v1/tickets/t1?limit=5');

  // 6. Reserved Core lifecycle slug/subpath rejected fail-closed on canonical Admin Gateway
  const reservedSlug = await canonicalAdminGw.fetch(
    new Request('https://api.example.com/v1/admin/apps/plans/op_123', {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(reservedSlug.status, 400);
  const reservedSubpath = await canonicalAdminGw.fetch(
    new Request('https://api.example.com/v1/admin/apps/repair-service/runtime', {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(reservedSubpath.status, 403);

  // 7. Legacy Admin alias: /v1/apps/repair-service/v1/tickets/t1 -> SAME upstream /v1/tickets/t1 + Deprecation: true
  const legacyAdmin = await publicAndLegacyGw.fetch(
    new Request('https://api.example.com/v1/apps/repair-service/v1/tickets/t1', {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    env
  );
  assert.equal(legacyAdmin.status, 200);
  assert.equal(legacyAdmin.headers.get('deprecation'), 'true');
  assert.equal(seenUrls[4], 'https://repair-service.apps.example.com/v1/tickets/t1');
});

test('RC.12-API-02: resolveCanonicalGatewayRouteV2 fails closed 503 on ambiguous direct + version-mapped policy', () => {
  const ambiguousManifest = makeRepairManifest();
  ambiguousManifest.backend.routes.public.push({
    method: 'POST',
    path: '/lookup',
    requiredScopes: ['repair-service.public.lookup'],
  });
  const pol = loadVerifiedGatewayPolicyV2({
    slug: 'repair-service',
    observedVersion: '1.0.0-rc.4',
    manifestJson: JSON.stringify(ambiguousManifest),
    routesAllowlistJson: JSON.stringify(ambiguousManifest.backend.routes),
  });
  assert.equal(pol.ok, true);
  if (pol.ok) {
    const res = resolveCanonicalGatewayRouteV2({
      policy: pol.policy,
      group: 'public',
      method: 'POST',
      apiVersion: 'v1',
      canonicalPathname: '/lookup',
      isLegacyMount: false,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.status, 503);
      assert.equal(res.code, 'AMBIGUOUS_ROUTE_POLICY');
    }
  }
});
