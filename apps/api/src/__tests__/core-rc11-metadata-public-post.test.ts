import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createGatewayApp, MAX_PUBLIC_POST_REQUEST_BYTES } from '../routes/gateway';
import {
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
  FIRST_PARTY_DEVELOPER_DISPLAY_NAME,
  MANIFEST_SCHEMA_V2,
  extractVerifiedAppPresentationMetadata,
  signReleaseDescriptor,
  validateAppManifestV2,
} from '../foundation/manifest-validator';
import {
  activateLocalInstallation,
  createOrStageLocalInstallation,
  registerTrustedProvisionedHost,
  signOperatorAdapterPlan,
} from '../foundation/registry-repo';
import { sha256Hex } from '../utils/crypto';

const MIGRATION_0017_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0017_foundation_registry.sql');
const MIGRATION_0018_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0018_keys_and_replay.sql');
const TEST_INSTANCE_ID = 'inst-rc11-01';
const TEST_ISSUER = `wb-inst:${TEST_INSTANCE_ID}`;

function createTestD1(): D1Database {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec('CREATE TABLE wb_media (id text PRIMARY KEY, r2_key text);');
  raw.exec(fs.readFileSync(MIGRATION_0017_PATH, 'utf8'));
  raw.exec(fs.readFileSync(MIGRATION_0018_PATH, 'utf8'));

  const prepare = (sql: string) => {
    const stmt = raw.prepare(sql);
    let boundArgs: unknown[] = [];
    const statement = {
      bind: (...args: unknown[]) => {
        boundArgs = args;
        return statement;
      },
      first: async <T = Record<string, unknown>>() => {
        const row = stmt.get(...(boundArgs as any[]));
        return (row ?? null) as T | null;
      },
      all: async <T = Record<string, unknown>>() => {
        const rows = stmt.all(...(boundArgs as any[]));
        return { results: rows as T[], success: true, meta: {} };
      },
      run: async () => {
        const info = stmt.run(...(boundArgs as any[]));
        return { success: true, meta: { changes: Number(info.changes ?? 0) } };
      },
    };
    return statement;
  };

  return {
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
  } as unknown as D1Database;
}

function makeBaseManifest(overrides?: {
  slug?: string;
  name?: string;
  publisher?: string;
  identityExtra?: Record<string, unknown>;
  publicRoutes?: Array<{ method: string; path: string; requiredScopes: string[] }>;
}) {
  const slug = overrides?.slug ?? 'repair-service';
  return {
    schemaVersion: MANIFEST_SCHEMA_V2,
    identity: {
      slug,
      name: overrides?.name ?? 'Repair Service',
      version: '1.0.0-rc.4',
      publisher: overrides?.publisher ?? 'first-party',
      license: 'AGPL-3.0-only',
      ...(overrides?.identityExtra ?? {}),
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
        public: overrides?.publicRoutes ?? [
          {
            method: 'POST',
            path: '/v1/public/requests',
            requiredScopes: [`${slug}.public.intake`],
          },
          {
            method: 'POST',
            path: '/v1/public/lookup',
            requiredScopes: [`${slug}.public.lookup`],
          },
        ],
        admin: [],
        broker: [],
      },
    },
    permissions: [
      { slug: `${slug}.public.intake`, description: 'Public repair intake' },
      { slug: `${slug}.public.lookup`, description: 'Public warranty lookup' },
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

test('RC.11-META-01: validateAppManifestV2 accepts valid optional presentation metadata and rejects malformed fields', () => {
  const valid = makeBaseManifest({
    identityExtra: {
      developerName: 'WebbiOS Team',
      icon: 'wrench',
      iconBgColor: '#EA580C',
      description: 'Repair intake, tickets, and electronic warranty management.',
      descriptions: {
        en: 'Repair intake, tickets, and electronic warranty management.',
        vi: 'Tiếp nhận sửa chữa, phiếu sửa chữa và bảo hành điện tử.',
      },
    },
  });
  const okRes = validateAppManifestV2(valid);
  assert.equal(okRes.ok, true);

  // Backward compatibility: omitting all optional presentation fields still passes
  const legacyRes = validateAppManifestV2(makeBaseManifest());
  assert.equal(legacyRes.ok, true);

  // Reject invalid hex color
  const badColor = validateAppManifestV2(makeBaseManifest({ identityExtra: { iconBgColor: 'red' } }));
  assert.equal(badColor.ok, false);

  // Reject unlisted icon token
  const badIcon = validateAppManifestV2(makeBaseManifest({ identityExtra: { icon: 'evil-svg' } }));
  assert.equal(badIcon.ok, false);

  // Reject control chars in developerName
  const badDev = validateAppManifestV2(makeBaseManifest({ identityExtra: { developerName: 'Team\nInject' } }));
  assert.equal(badDev.ok, false);

  // Reject malformed descriptions map
  const badDesc = validateAppManifestV2(makeBaseManifest({ identityExtra: { descriptions: { 'en-us-invalid': 'x' } } }));
  assert.equal(badDesc.ok, false);
});

test('RC.11-META-02: extractVerifiedAppPresentationMetadata preserves publisher trust separation and safe fallbacks', () => {
  const firstPartyDefault = extractVerifiedAppPresentationMetadata({
    identity: { name: 'AI Catalog', publisher: 'first-party' },
  });
  assert.equal(firstPartyDefault.publisher, 'first-party');
  assert.equal(firstPartyDefault.developerName, FIRST_PARTY_DEVELOPER_DISPLAY_NAME);

  // Third-party developerName never alters publisher trust class
  const thirdParty = extractVerifiedAppPresentationMetadata({
    identity: {
      name: 'Partner Billing',
      publisher: 'third-party-partner',
      developerName: 'WebbiOS Team',
      icon: 'boxes',
      iconBgColor: '#0d9488',
    },
  });
  assert.equal(thirdParty.publisher, 'third-party-partner');
  assert.equal(thirdParty.developerName, 'WebbiOS Team');
  assert.equal(thirdParty.icon, 'boxes');
  assert.equal(thirdParty.iconBgColor, '#0D9488');
});

async function setupPublicPostGatewayFixture(params?: {
  publisher?: string;
  publicRoutes?: Array<{ method: string; path: string; requiredScopes: string[] }>;
}) {
  const db = createTestD1();
  const coreKeys = await generateEs256KeyPair();
  const publisherKeys = await generateEs256KeyPair();
  const adapterKeys = await generateEs256KeyPair();

  const nowMs = Date.now();
  await registerCoreSigningKey(db, {
    kid: 'core-k1',
    publicJwk: coreKeys.publicJwk,
    nowMs,
  });
  await activateCoreSigningKey(db, { kid: 'core-k1', nowMs });

  const slug = 'repair-service';
  const version = '1.0.0-rc.4';
  const originHost = 'repair-service.apps.thodientu.vn';
  const manifest = makeBaseManifest({
    slug,
    publisher: params?.publisher ?? 'first-party',
    publicRoutes: params?.publicRoutes,
  });
  const manifestJson = JSON.stringify(manifest);
  const manifestSha256 = await sha256Hex(manifestJson);
  const bundleSha256 = await sha256Hex('bundle-rc4');
  const routesAllowlistJson = JSON.stringify(manifest.backend.routes);

  const staged = await createOrStageLocalInstallation(db, {
    slug,
    releaseId: `rel_${slug}_${version}`,
    version,
    digest: bundleSha256,
    manifestJson,
    routesAllowlistJson,
    dependenciesJson: JSON.stringify(manifest.dependencies),
    assetIntegrityJson: JSON.stringify({ 'app.manifest.json': manifestSha256 }),
  });

  const descriptorJwt = await signReleaseDescriptor(
    {
      schemaVersion: '1.0.0',
      releaseId: staged.release_id,
      artifactType: 'app',
      slug,
      version,
      bundleSha256,
      migrationsDigests: [],
      assetIntegrityManifest: { 'app.manifest.json': manifestSha256 },
      issuedAt: Math.floor(nowMs / 1000) - 60,
      publisher: params?.publisher ?? 'first-party',
    },
    'pub-k1',
    publisherKeys.privateKey
  );

  const planJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'plan_repair_rc4',
      slug,
      instanceId: TEST_INSTANCE_ID,
      originHost,
      workerScriptId: 'wb-repair-service',
      releaseDigest: bundleSha256,
      installationEpoch: staged.revocation_epoch,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'usr-owner',
      approvedAt: Math.floor(nowMs / 1000) - 30,
    },
    'adp-k1',
    adapterKeys.privateKey
  );

  const reg = await registerTrustedProvisionedHost(db, {
    signedDescriptorJwt: descriptorJwt,
    signedAdapterPlanJwt: planJwt,
    expectedInstanceId: TEST_INSTANCE_ID,
    allowedZoneSuffix: 'apps.thodientu.vn',
    resolvePublisherKey: async () => publisherKeys.publicJwk,
    resolveAdapterKey: async () => adapterKeys.publicJwk,
  });
  assert.equal(reg.ok, true);

  const act = await activateLocalInstallation(db, {
    slug,
    expectedInstanceId: TEST_INSTANCE_ID,
    observedVersion: version,
    observedDigest: bundleSha256,
    expectedRevocationEpoch: staged.revocation_epoch,
  });
  assert.equal(act.ok, true);

  let capturedRequest: { url: string; method: string; bodyText: string; delegationJwt: string | null } | null = null;
  const transport: AppTransport = {
    invoke: async (_target, req) => {
      capturedRequest = {
        url: req.url,
        method: req.method,
        bodyText: await req.text(),
        delegationJwt: req.headers.get(GATEWAY_DELEGATION_HEADER),
      };
      return new Response(JSON.stringify({ success: true, request_code: 'REQ-DEMO1' }), {
        status: 201,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
      });
    },
  };

  const corePrivateJwk = (await crypto.subtle.exportKey('jwk', coreKeys.privateKey)) as JsonWebKey;
  const gateway = createGatewayApp({ transport, nowMs: () => nowMs, testClientIpFallback: '203.0.113.10' });
  const env = {
    DB: db,
    CORE_INSTANCE_ID: TEST_INSTANCE_ID,
    CORE_ISSUER: TEST_ISSUER,
    CORE_SIGNING_KEY_ID: 'core-k1',
    CORE_SIGNING_PRIVATE_KEY_JWK: JSON.stringify({ ...corePrivateJwk, kid: 'core-k1' }),
    GATEWAY_ALLOWED_ZONE_SUFFIX: 'apps.thodientu.vn',
  } as any;

  return {
    gateway,
    env,
    corePublicJwk: coreKeys.publicJwk,
    getCaptured: () => capturedRequest,
  };
}

test('RC.11-PUBPOST-01: declared first-party public POST forwards anonymous_public JWT and bounded JSON body', async () => {
  const { gateway, env, corePublicJwk, getCaptured } = await setupPublicPostGatewayFixture();
  const res = await gateway.fetch(
    new Request('https://api.thodientu.vn/v1/public/apps/repair-service/v1/public/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contact_phone: '0901234567', device_description_free: 'Test device' }),
    }),
    env
  );

  assert.equal(res.status, 201, `Unexpected status ${res.status}: ${await res.clone().text()}`);
  const body = (await res.json()) as { success?: boolean; request_code?: string };
  assert.equal(body.success, true);
  assert.equal(body.request_code, 'REQ-DEMO1');

  const captured = getCaptured();
  assert.ok(captured);
  assert.equal(captured.method, 'POST');
  assert.ok(captured.delegationJwt);

  const verified = await verifyDelegationJwt({
    token: captured.delegationJwt,
    expectedIssuer: TEST_ISSUER,
    expectedInstanceId: TEST_INSTANCE_ID,
    expectedAudience: 'repair-service.apps.thodientu.vn',
    expectedTargetSlug: 'repair-service',
    minRevocationEpoch: 1,
    resolvePublicKey: async () => corePublicJwk,
  });
  assert.equal(verified.ok, true);
  if (verified.ok) {
    assert.equal(verified.claims.auth_ctx, 'anonymous_public');
    assert.equal(verified.claims.sub, null);
    assert.deepEqual(verified.claims.scope, ['repair-service.public.intake']);
  }
});

test('RC.11-PUBPOST-02: public POST enforces deny-by-default route allowlist, first-party gate, JSON content-type, non-empty body, and 32 KiB limit', async () => {
  const { gateway, env } = await setupPublicPostGatewayFixture();

  // 1. Undeclared POST route blocked fail-closed
  const undeclared = await gateway.fetch(
    new Request('https://api.thodientu.vn/v1/public/apps/repair-service/v1/public/undeclared', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ test: true }),
    }),
    env
  );
  assert.equal(undeclared.status, 403);

  // 2. Non-JSON Content-Type rejected fail-closed (415)
  const wrongMime = await gateway.fetch(
    new Request('https://api.thodientu.vn/v1/public/apps/repair-service/v1/public/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'not json',
    }),
    env
  );
  assert.equal(wrongMime.status, 415);

  // 3. Empty body rejected fail-closed (400)
  const emptyBody = await gateway.fetch(
    new Request('https://api.thodientu.vn/v1/public/apps/repair-service/v1/public/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '',
    }),
    env
  );
  assert.equal(emptyBody.status, 400);

  // 4. Oversize body (> 32 KiB) rejected fail-closed (413)
  const oversizePayload = JSON.stringify({ pad: 'x'.repeat(MAX_PUBLIC_POST_REQUEST_BYTES + 256) });
  const oversize = await gateway.fetch(
    new Request('https://api.thodientu.vn/v1/public/apps/repair-service/v1/public/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: oversizePayload,
    }),
    env
  );
  assert.equal(oversize.status, 413);

  // 5. Third-party publisher blocked fail-closed (403 PUBLIC_POST_PUBLISHER_NOT_ALLOWED)
  const thirdPartyFixture = await setupPublicPostGatewayFixture({ publisher: 'third-party-vendor' });
  const thirdPartyRes = await thirdPartyFixture.gateway.fetch(
    new Request('https://api.thodientu.vn/v1/public/apps/repair-service/v1/public/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contact_phone: '0901234567' }),
    }),
    thirdPartyFixture.env
  );
  assert.equal(thirdPartyRes.status, 403);
  const thirdPartyJson = (await thirdPartyRes.json()) as { error_code?: string };
  assert.equal(thirdPartyJson.error_code, 'PUBLIC_POST_PUBLISHER_NOT_ALLOWED');
});
