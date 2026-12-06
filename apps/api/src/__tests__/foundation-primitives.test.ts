import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  MAX_DELEGATION_TTL_SECONDS,
  MAX_BROKER_ASSERTION_TTL_SECONDS,
  DELEGATION_JWT_TYP,
  assertNoUntrustedSubjectHeaders,
  createAnonymousPublicPrincipal,
  createServiceOnlyPrincipal,
  createVerifiedUserPrincipal,
  generateEs256KeyPair,
  mintDelegationJwt,
  signBrokerClientAssertion,
  signEs256CompactJwt,
  utf8Encode,
  verifyDelegationJwt,
} from '../foundation/delegation-jwt';
import {
  activateAppClientKey,
  activateCoreSigningKey,
  registerAppClientKey,
  registerCoreSigningKey,
  resolveVerifiableCoreKey,
  retireExpiredCoreVerifyKeys,
  revokeAppClientKey,
  revokeCoreSigningKey,
} from '../foundation/key-lifecycle';
import {
  signReleaseDescriptor,
  validateAppManifestV1,
  verifySignedReleaseDescriptor,
} from '../foundation/manifest-validator';
import {
  activateLocalInstallation,
  bumpRevocationEpoch,
  createOrStageLocalInstallation,
  disableLocalInstallation,
  registerTrustedProvisionedHost,
  resolveActiveRouteTarget,
  signOperatorAdapterPlan,
  uninstallLocalInstallationRetainData,
} from '../foundation/registry-repo';
import {
  pruneExpiredBrokerJtis,
  verifyAndConsumeBrokerAssertion,
} from '../foundation/broker-replay';

const MIGRATION_0017_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0017_foundation_registry.sql');
const MIGRATION_0018_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0018_keys_and_replay.sql');

/**
 * Isolated real SQLite-backed D1Database adapter using Node's built-in node:sqlite.
 * Executes real SQLite DDL, CHECK constraints, UNIQUE indexes, and BEFORE UPDATE/DELETE triggers.
 */
function createIsolatedSqliteD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');

  // Minimal prerequisite wb_media table matching existing Core schema before 0017 ALTER TABLE
  raw.exec(`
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

  const m17 = fs.readFileSync(MIGRATION_0017_PATH, 'utf8');
  const m18 = fs.readFileSync(MIGRATION_0018_PATH, 'utf8');
  raw.exec(m17);
  raw.exec(m18);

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

function makeSampleManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: '1.0.0',
    identity: {
      slug: 'sample-app',
      name: 'Sample App',
      version: '1.0.0',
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
        public: [{ method: 'GET', path: '/v1/public/catalog' }],
        admin: [{ method: '*', path: '/v1/items/*' }],
      },
    },
    permissions: [
      { slug: 'sample-app.items.read', description: 'Read items' },
      { slug: 'sample-app.public.read', description: 'Public catalog read' },
    ],
    capabilities: ['inter-app.broker'],
    menus: [
      {
        id: 'sample-items',
        labelKey: 'sample.menu.items',
        route: '/apps/sample-app',
        icon: 'Box',
        permissionSlug: 'sample-app.items.read',
      },
    ],
    resources: { d1: { logicalName: 'primary', required: true }, r2: [], kv: [], queues: [] },
    migrations: { engine: 'd1-sqlite', ordered: [{ id: '0001_init', path: 'migrations/0001_init.sql' }] },
    lifecycle: {
      readinessPath: '/_internal/ready',
      readinessTimeoutMs: 5000,
      disablePolicy: 'block-traffic',
      uninstallDataPolicy: 'retain',
    },
    exports: [{ contractId: 'sample-app.items.v1', version: '1.0.0', routePrefix: '/v1/items', schemaRef: 'items.json' }],
    ...overrides,
  };
}

test('Migrations 0017/0018: additive-only (0 DROP), wb_media.visibility defaults to private, active operation lock enforced', async () => {
  const sql17 = fs.readFileSync(MIGRATION_0017_PATH, 'utf8');
  const sql18 = fs.readFileSync(MIGRATION_0018_PATH, 'utf8');
  assert.equal(/\bDROP\s+(TABLE|INDEX|TRIGGER|VIEW|COLUMN)\b/i.test(sql17), false);
  assert.equal(/\bDROP\s+(TABLE|INDEX|TRIGGER|VIEW|COLUMN)\b/i.test(sql18), false);

  const { raw } = createIsolatedSqliteD1();

  // Existing/new media row without explicit visibility defaults to 'private' (deny-by-default)
  raw.prepare(
    `INSERT INTO wb_media (id, filename, r2_key, url, mime_type, size)
     VALUES ('m1', 'doc.pdf', 'uploads/doc.pdf', '/media/doc.pdf', 'application/pdf', 1024)`
  ).run();
  const row = raw.prepare(`SELECT visibility FROM wb_media WHERE id = 'm1'`).get() as { visibility: string };
  assert.equal(row.visibility, 'private');

  // Invalid visibility rejected by SQL CHECK constraint
  assert.throws(() => {
    raw.prepare(
      `INSERT INTO wb_media (id, filename, r2_key, url, visibility)
       VALUES ('m2', 'x.png', 'uploads/x.png', '/media/x.png', 'unlisted')`
    ).run();
  }, /CHECK/i);

  // Per-instance mutex lock prevents concurrent locked_executing operations
  raw.prepare(
    `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state)
     VALUES ('op1', 'inst-1', 'install', 'sample-app', 'hash1', 'locked_executing')`
  ).run();
  assert.throws(() => {
    raw.prepare(
      `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state)
       VALUES ('op2', 'inst-1', 'update', 'other-app', 'hash2', 'locked_executing')`
    ).run();
  }, /UNIQUE/i);
});

test('Manifest Validator & OBS-01: rejects forbidden fields, mutable channel, raw/forged host mappings; accepts dual-signed trusted mapping', async () => {
  const validManifest = makeSampleManifest();
  assert.equal(validateAppManifestV1(validManifest).ok, true);

  // Forbidden manifest fields fail closed
  assert.equal(validateAppManifestV1(makeSampleManifest({ originHost: 'evil.example.com' })).ok, false);
  assert.equal(
    validateAppManifestV1(
      makeSampleManifest({ resources: { d1: { logicalName: 'primary', databaseId: '0123456789abcdef0123456789abcdef' } } })
    ).ok,
    false
  );
  assert.equal(
    validateAppManifestV1(
      makeSampleManifest({ permissions: [{ slug: 'other-app.admin.write', description: 'cross-namespace' }] })
    ).ok,
    false
  );
  assert.equal(
    validateAppManifestV1(
      makeSampleManifest({
        lifecycle: {
          readinessPath: '/_internal/ready',
          readinessTimeoutMs: 5000,
          disablePolicy: 'block-traffic',
          uninstallDataPolicy: 'purge',
        },
      })
    ).ok,
    false
  );

  const { db } = createIsolatedSqliteD1();
  const publisherKp = await generateEs256KeyPair();
  const adapterKp = await generateEs256KeyPair();
  const attackerKp = await generateEs256KeyPair();
  const digest = 'a'.repeat(64);

  const descriptorPayload = {
    schemaVersion: '1.0.0' as const,
    releaseId: 'rel_sample_100',
    artifactType: 'app' as const,
    slug: 'sample-app',
    version: '1.0.0',
    bundleSha256: digest,
    migrationsDigests: [{ id: '0001_init', sha256: 'b'.repeat(64) }],
    assetIntegrityManifest: { 'remoteEntry.js': 'sha256-test', 'chunk-a.js': 'sha256-chunk' },
    issuedAt: 1765000000,
    publisher: 'first-party',
  };

  // Layer 2A descriptor with mutable channel field MUST be rejected
  const forgedChannelJwt = await signEs256CompactJwt(
    { alg: 'ES256', typ: 'wb-release-descriptor+jwt', kid: 'pub-k1' },
    { ...descriptorPayload, channel: 'stable' },
    publisherKp.privateKey
  );
  const channelCheck = await verifySignedReleaseDescriptor({
    descriptorJwt: forgedChannelJwt,
    resolvePublisherKey: async (kid) => (kid === 'pub-k1' ? publisherKp.publicJwk : null),
  });
  assert.equal(channelCheck.ok, false);
  if (!channelCheck.ok) assert.equal(channelCheck.code, 'MUTABLE_CHANNEL_FORBIDDEN');

  const validDescJwt = await signReleaseDescriptor(descriptorPayload, 'pub-k1', publisherKp.privateKey);
  const validPlanJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'plan_001',
      slug: 'sample-app',
      instanceId: 'inst-demo-01',
      originHost: 'app-sample-demo.example.com',
      workerScriptId: 'wb-app-sample-demo',
      releaseDigest: digest,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'owner-1',
      approvedAt: 1765000010,
    },
    'adapter-k1',
    adapterKp.privateKey
  );

  // Forged adapter signature rejected
  const forgedPlanJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'plan_forged',
      slug: 'sample-app',
      instanceId: 'inst-demo-01',
      originHost: 'app-sample-demo.example.com',
      workerScriptId: 'wb-app-sample-demo',
      releaseDigest: digest,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'attacker',
      approvedAt: 1765000010,
    },
    'adapter-k1',
    attackerKp.privateKey
  );
  const forgedRes = await registerTrustedProvisionedHost(db, {
    signedDescriptorJwt: validDescJwt,
    signedAdapterPlanJwt: forgedPlanJwt,
    expectedInstanceId: 'inst-demo-01',
    allowedZoneSuffix: 'example.com',
    resolvePublisherKey: async (kid) => (kid === 'pub-k1' ? publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === 'adapter-k1' ? adapterKp.publicJwk : null),
  });
  assert.equal(forgedRes.ok, false);

  // Cross-binding digest mismatch rejected
  const wrongDigestPlanJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'plan_bad_digest',
      slug: 'sample-app',
      instanceId: 'inst-demo-01',
      originHost: 'app-sample-demo.example.com',
      workerScriptId: 'wb-app-sample-demo',
      releaseDigest: 'c'.repeat(64),
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'owner-1',
      approvedAt: 1765000010,
    },
    'adapter-k1',
    adapterKp.privateKey
  );
  const mismatchRes = await registerTrustedProvisionedHost(db, {
    signedDescriptorJwt: validDescJwt,
    signedAdapterPlanJwt: wrongDigestPlanJwt,
    expectedInstanceId: 'inst-demo-01',
    allowedZoneSuffix: 'example.com',
    resolvePublisherKey: async (kid) => (kid === 'pub-k1' ? publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === 'adapter-k1' ? adapterKp.publicJwk : null),
  });
  assert.equal(mismatchRes.ok, false);
  if (!mismatchRes.ok) assert.equal(mismatchRes.code, 'DIGEST_BINDING_MISMATCH');

  // workers.dev host rejected
  const workersDevPlanJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'plan_wdev',
      slug: 'sample-app',
      instanceId: 'inst-demo-01',
      originHost: 'app-sample.example.workers.dev',
      workerScriptId: 'wb-app-sample-demo',
      releaseDigest: digest,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'owner-1',
      approvedAt: 1765000010,
    },
    'adapter-k1',
    adapterKp.privateKey
  );
  const wdevRes = await registerTrustedProvisionedHost(db, {
    signedDescriptorJwt: validDescJwt,
    signedAdapterPlanJwt: workersDevPlanJwt,
    expectedInstanceId: 'inst-demo-01',
    resolvePublisherKey: async (kid) => (kid === 'pub-k1' ? publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === 'adapter-k1' ? adapterKp.publicJwk : null),
  });
  assert.equal(wdevRes.ok, false);

  // Valid dual-signed registration succeeds and honestly marks liveProvisionVerification NOT_VERIFIED
  const okRes = await registerTrustedProvisionedHost(db, {
    signedDescriptorJwt: validDescJwt,
    signedAdapterPlanJwt: validPlanJwt,
    expectedInstanceId: 'inst-demo-01',
    allowedZoneSuffix: 'example.com',
    resolvePublisherKey: async (kid) => (kid === 'pub-k1' ? publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === 'adapter-k1' ? adapterKp.publicJwk : null),
  });
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.host.origin_host, 'app-sample-demo.example.com');
    assert.equal(okRes.host.worker_script_id, 'wb-app-sample-demo');
    assert.equal(okRes.liveProvisionVerification, 'NOT_VERIFIED');
  }
});

test('OBS-02: monotonic revocation_epoch (guarded CAS + SQL trigger), tombstone delete blocked, uninstall/reinstall & stale token rejected', async () => {
  const { db, raw } = createIsolatedSqliteD1();
  const digest = 'd'.repeat(64);
  const coreKp = await generateEs256KeyPair();
  await registerCoreSigningKey(db, { kid: 'core-k1', publicJwk: coreKp.publicJwk });
  await activateCoreSigningKey(db, { kid: 'core-k1' });

  const staged = await createOrStageLocalInstallation(db, {
    slug: 'sample-app',
    releaseId: 'rel_1',
    version: '1.0.0',
    digest,
    manifestJson: JSON.stringify(makeSampleManifest()),
    routesAllowlistJson: '{"public":[],"admin":[{"method":"*","path":"/v1/items/*"}]}',
    dependenciesJson: '{"required":[],"optional":[]}',
    assetIntegrityJson: '{}',
  });
  assert.equal(staged.revocation_epoch, 1);

  const actRes = await activateLocalInstallation(db, {
    slug: 'sample-app',
    observedVersion: '1.0.0',
    observedDigest: digest,
  });
  assert.equal(actRes.ok, true);

  // Register a retained D1 resource
  raw.prepare(
    `INSERT INTO wb_local_resources (id, slug, logical_name, resource_type, physical_ref, retention_policy, status)
     VALUES ('res-1', 'sample-app', 'primary', 'd1', 'app-sample-d1', 'retain', 'active')`
  ).run();

  // Mint token at epoch 1
  const nowSec = 1765001000;
  const principal = createVerifiedUserPrincipal({
    userId: 'usr_123',
    grantedScopes: ['sample-app.items.read'],
  });
  const tokenEpoch1 = await mintDelegationJwt({
    principal,
    issuer: 'wb-inst:inst-01',
    instanceId: 'inst-01',
    targetSlug: 'sample-app',
    targetAudience: 'app-sample.example.com',
    requestedScopes: ['sample-app.items.read'],
    revocationEpoch: 1,
    kid: 'core-k1',
    privateKey: coreKp.privateKey,
    ttlSeconds: 60,
    nowSec,
  });

  // App-layer guarded bump rejects nextEpoch <= currentEpoch
  const sameEpochRes = await bumpRevocationEpoch(db, { slug: 'sample-app', expectedCurrentEpoch: 1, nextEpoch: 1 });
  assert.equal(sameEpochRes.ok, false);
  const lowerEpochRes = await bumpRevocationEpoch(db, { slug: 'sample-app', expectedCurrentEpoch: 2, nextEpoch: 1 });
  assert.equal(lowerEpochRes.ok, false);

  // Concurrent CAS update: two callers reading epoch=1 attempt 1 -> 2
  const [c1, c2] = await Promise.all([
    bumpRevocationEpoch(db, { slug: 'sample-app', expectedCurrentEpoch: 1, nextEpoch: 2 }),
    bumpRevocationEpoch(db, { slug: 'sample-app', expectedCurrentEpoch: 1, nextEpoch: 2 }),
  ]);
  const successes = [c1, c2].filter((r) => r.ok).length;
  const conflicts = [c1, c2].filter((r) => !r.ok && r.code === 'EPOCH_CONFLICT').length;
  assert.equal(successes, 1);
  assert.equal(conflicts, 1);

  // Direct SQL trigger rejects decreasing AND non-increasing revocation_epoch
  assert.throws(() => {
    raw.prepare(`UPDATE wb_local_installations SET revocation_epoch = 1 WHERE slug = 'sample-app'`).run();
  }, /ERR_MONOTONIC_EPOCH_VIOLATION/);
  assert.throws(() => {
    raw.prepare(`UPDATE wb_local_installations SET revocation_epoch = 2 WHERE slug = 'sample-app'`).run();
  }, /ERR_MONOTONIC_EPOCH_VIOLATION/);

  // Direct SQL trigger forbids deleting installation tombstone
  assert.throws(() => {
    raw.prepare(`DELETE FROM wb_local_installations WHERE slug = 'sample-app'`).run();
  }, /ERR_TOMBSTONE_DELETE_FORBIDDEN/);

  // Disable bumps epoch (2 -> 3) and token from epoch 1 is rejected as STALE_EPOCH
  const disRes = await disableLocalInstallation(db, 'sample-app');
  assert.equal(disRes.ok, true);
  if (disRes.ok) assert.equal(disRes.revocationEpoch, 3);

  const staleVerify = await verifyDelegationJwt({
    token: tokenEpoch1.token,
    expectedIssuer: 'wb-inst:inst-01',
    expectedAudience: 'app-sample.example.com',
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'sample-app',
    minRevocationEpoch: 3,
    resolvePublicKey: (kid) => resolveVerifiableCoreKey(db, kid, nowSec * 1000),
    nowSec: nowSec + 5,
  });
  assert.equal(staleVerify.ok, false);
  if (!staleVerify.ok) assert.equal(staleVerify.code, 'STALE_EPOCH');

  // Non-destructive uninstall retains tombstone + resources and increments epoch (3 -> 4)
  const unRes = await uninstallLocalInstallationRetainData(db, 'sample-app');
  assert.equal(unRes.ok, true);
  if (unRes.ok) {
    assert.equal(unRes.revocationEpoch, 4);
    assert.equal(unRes.dataRetained, true);
  }
  const retainedRes = raw.prepare(`SELECT status FROM wb_local_resources WHERE id = 'res-1'`).get() as { status: string };
  assert.equal(retainedRes.status, 'retained');
  assert.equal(await resolveActiveRouteTarget(db, 'sample-app'), null);

  // Reinstall preserves tombstone and increments epoch (4 -> 5), NEVER resets to 1
  const reinstalled = await createOrStageLocalInstallation(db, {
    slug: 'sample-app',
    releaseId: 'rel_2',
    version: '1.1.0',
    digest: 'e'.repeat(64),
    manifestJson: JSON.stringify(makeSampleManifest()),
    routesAllowlistJson: '{"public":[],"admin":[{"method":"*","path":"/v1/items/*"}]}',
    dependenciesJson: '{"required":[],"optional":[]}',
    assetIntegrityJson: '{}',
  });
  assert.equal(reinstalled.status, 'installed_inactive');
  assert.equal(reinstalled.revocation_epoch, 5);
});

test('OBS-03 & OBS-04: ES256 strict TTL (60s/30s), rotation overlap, emergency revocation, atomic broker jti replay & no spoofed subject', async () => {
  const { db, raw } = createIsolatedSqliteD1();
  const k1 = await generateEs256KeyPair();
  const k2 = await generateEs256KeyPair();
  const appAK1 = await generateEs256KeyPair();

  // Private key material in public JWK rejected fail-closed
  await assert.rejects(
    () =>
      registerCoreSigningKey(db, {
        kid: 'bad-priv',
        publicJwk: { ...k1.publicJwk, d: 'private-scalar' } as any,
      }),
    /private ES256 JWK/i
  );

  // OBS-04: Reject client-supplied subject headers and unverified principal objects
  const headerCheck = assertNoUntrustedSubjectHeaders({ 'X-Poc-Subject': 'admin-fake', Authorization: 'Bearer x' });
  assert.equal(headerCheck.ok, false);
  const headerCheck2 = assertNoUntrustedSubjectHeaders({ 'x-user-id': 'u1' });
  assert.equal(headerCheck2.ok, false);
  assert.equal(assertNoUntrustedSubjectHeaders({ 'content-type': 'application/json' }).ok, true);

  await assert.rejects(
    () =>
      mintDelegationJwt({
        principal: { verifiedBy: 'client-header' } as any,
        issuer: 'wb-inst:inst-01',
        instanceId: 'inst-01',
        targetSlug: 'sample-app',
        targetAudience: 'app-sample.example.com',
        requestedScopes: ['sample-app.items.read'],
        revocationEpoch: 1,
        kid: 'core-k1',
        privateKey: k1.privateKey,
      }),
    /VerifiedCorePrincipal/
  );

  const baseMs = 1765002000 * 1000;
  const baseSec = 1765002000;

  await registerCoreSigningKey(db, { kid: 'core-k1', publicJwk: k1.publicJwk, nowMs: baseMs });
  // Pending key MUST NOT verify
  assert.equal(await resolveVerifiableCoreKey(db, 'core-k1', baseMs), null);
  await activateCoreSigningKey(db, { kid: 'core-k1', nowMs: baseMs });

  const userPrincipal = createVerifiedUserPrincipal({
    userId: 'usr_real_01',
    grantedScopes: ['sample-app.items.read'],
  });

  // Strict TTL <= 60s (120s MUST be rejected on both mint and verify)
  assert.equal(MAX_DELEGATION_TTL_SECONDS, 60);
  await assert.rejects(
    () =>
      mintDelegationJwt({
        principal: userPrincipal,
        issuer: 'wb-inst:inst-01',
        instanceId: 'inst-01',
        targetSlug: 'sample-app',
        targetAudience: 'app-sample.example.com',
        requestedScopes: ['sample-app.items.read'],
        revocationEpoch: 1,
        kid: 'core-k1',
        privateKey: k1.privateKey,
        ttlSeconds: 120,
        nowSec: baseSec,
      }),
    /between 1 and 60s/
  );

  // Manually signed 120s token rejected by verifier fail-closed
  const overTtlJwt = await signEs256CompactJwt(
    { alg: 'ES256', typ: DELEGATION_JWT_TYP, kid: 'core-k1' },
    {
      iss: 'wb-inst:inst-01',
      aud: 'app-sample.example.com',
      inst: 'inst-01',
      caller_service: 'core-gateway',
      auth_ctx: 'user_delegated',
      sub: 'usr_real_01',
      scope: ['sample-app.items.read'],
      epoch: 1,
      iat: baseSec,
      exp: baseSec + 120,
      jti: 'jti-over-ttl',
    },
    k1.privateKey
  );
  const overTtlRes = await verifyDelegationJwt({
    token: overTtlJwt,
    expectedIssuer: 'wb-inst:inst-01',
    expectedAudience: 'app-sample.example.com',
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'sample-app',
    minRevocationEpoch: 1,
    resolvePublicKey: (kid) => resolveVerifiableCoreKey(db, kid, baseMs),
    nowSec: baseSec + 5,
  });
  assert.equal(overTtlRes.ok, false);
  if (!overTtlRes.ok) assert.equal(overTtlRes.code, 'TTL_EXCEEDED');

  // Public route token enforces anonymous_public + sub=null + <slug>.public.* scope
  const pubPrincipal = createAnonymousPublicPrincipal(['sample-app.public.read']);
  const pubMint = await mintDelegationJwt({
    principal: pubPrincipal,
    issuer: 'wb-inst:inst-01',
    instanceId: 'inst-01',
    targetSlug: 'sample-app',
    targetAudience: 'app-sample.example.com',
    requestedScopes: ['sample-app.public.read'],
    revocationEpoch: 1,
    kid: 'core-k1',
    privateKey: k1.privateKey,
    ttlSeconds: 60,
    nowSec: baseSec,
  });
  assert.equal(pubMint.claims.sub, null);
  assert.equal(pubMint.claims.auth_ctx, 'anonymous_public');

  // Service-only principal works with sub=null and explicit callerService
  const svcPrincipal = createServiceOnlyPrincipal('caller-app', ['sample-app.items.read']);
  const svcMint = await mintDelegationJwt({
    principal: svcPrincipal,
    issuer: 'wb-inst:inst-01',
    instanceId: 'inst-01',
    targetSlug: 'sample-app',
    targetAudience: 'app-sample.example.com',
    requestedScopes: ['sample-app.items.read'],
    revocationEpoch: 1,
    kid: 'core-k1',
    privateKey: k1.privateKey,
    ttlSeconds: 60,
    nowSec: baseSec,
  });
  assert.equal(svcMint.claims.caller_service, 'caller-app');
  assert.equal(svcMint.claims.sub, null);

  // Key rotation with controlled overlap (300s)
  const mintedK1 = await mintDelegationJwt({
    principal: userPrincipal,
    issuer: 'wb-inst:inst-01',
    instanceId: 'inst-01',
    targetSlug: 'sample-app',
    targetAudience: 'app-sample.example.com',
    requestedScopes: ['sample-app.items.read'],
    revocationEpoch: 1,
    kid: 'core-k1',
    privateKey: k1.privateKey,
    ttlSeconds: 60,
    nowSec: baseSec,
  });

  await registerCoreSigningKey(db, { kid: 'core-k2', publicJwk: k2.publicJwk, nowMs: baseMs + 1000 });
  const rotRes = await activateCoreSigningKey(db, { kid: 'core-k2', overlapSeconds: 300, nowMs: baseMs + 2000 });
  assert.equal(rotRes.ok, true);

  // Within overlap: k1 token STILL verifies
  const k1DuringOverlap = await verifyDelegationJwt({
    token: mintedK1.token,
    expectedIssuer: 'wb-inst:inst-01',
    expectedAudience: 'app-sample.example.com',
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'sample-app',
    minRevocationEpoch: 1,
    resolvePublicKey: (kid) => resolveVerifiableCoreKey(db, kid, baseMs + 10_000),
    requiredScope: 'sample-app.items.read',
    nowSec: baseSec + 10,
  });
  assert.equal(k1DuringOverlap.ok, true);

  // After overlap retires: k1 is rejected
  const retiredCount = await retireExpiredCoreVerifyKeys(db, baseMs + 400_000);
  assert.equal(retiredCount, 1);
  assert.equal(await resolveVerifiableCoreKey(db, 'core-k1', baseMs + 400_000), null);

  // SQL trigger prevents un-revoking a revoked key
  assert.throws(() => {
    raw.prepare(`UPDATE wb_signing_keys SET state = 'active' WHERE kid = 'core-k1'`).run();
  }, /ERR_REVOKED_KEY_IMMUTABLE/);

  // Emergency revocation of k2 fails closed immediately
  const mintedK2 = await mintDelegationJwt({
    principal: userPrincipal,
    issuer: 'wb-inst:inst-01',
    instanceId: 'inst-01',
    targetSlug: 'sample-app',
    targetAudience: 'app-sample.example.com',
    requestedScopes: ['sample-app.items.read'],
    revocationEpoch: 1,
    kid: 'core-k2',
    privateKey: k2.privateKey,
    ttlSeconds: 60,
    nowSec: baseSec + 10,
  });
  await revokeCoreSigningKey(db, { kid: 'core-k2', nowMs: baseMs + 15_000 });
  const k2AfterRevoke = await verifyDelegationJwt({
    token: mintedK2.token,
    expectedIssuer: 'wb-inst:inst-01',
    expectedAudience: 'app-sample.example.com',
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'sample-app',
    minRevocationEpoch: 1,
    resolvePublicKey: (kid) => resolveVerifiableCoreKey(db, kid, baseMs + 16_000),
    nowSec: baseSec + 16,
  });
  assert.equal(k2AfterRevoke.ok, false);
  if (!k2AfterRevoke.ok) assert.equal(k2AfterRevoke.code, 'KEY_UNTRUSTED_OR_REVOKED');

  // Broker client assertion: strict max TTL 30s + body_sha256 + atomic jti replay guard
  assert.equal(MAX_BROKER_ASSERTION_TTL_SECONDS, 30);
  await registerAppClientKey(db, { slug: 'app-alpha', kid: 'alpha-k1', publicJwk: appAK1.publicJwk, nowMs: baseMs });
  await activateAppClientKey(db, { slug: 'app-alpha', kid: 'alpha-k1', nowMs: baseMs });

  const body = utf8Encode(JSON.stringify({ action: 'create', amount: 100 }));
  await assert.rejects(
    () =>
      signBrokerClientAssertion({
        callerAppSlug: 'app-alpha',
        instanceId: 'inst-01',
        targetAppSlug: 'app-beta',
        method: 'POST',
        path: '/v1/orders',
        bodyBytes: body,
        kid: 'alpha-k1',
        privateKey: appAK1.privateKey,
        ttlSeconds: 31,
        nowSec: baseSec,
      }),
    /between 1 and 30s/
  );

  const assertion = await signBrokerClientAssertion({
    callerAppSlug: 'app-alpha',
    instanceId: 'inst-01',
    targetAppSlug: 'app-beta',
    method: 'POST',
    path: '/v1/orders',
    bodyBytes: body,
    kid: 'alpha-k1',
    privateKey: appAK1.privateKey,
    ttlSeconds: 30,
    nowSec: baseSec,
  });

  // Tampered body rejected
  const tamperedRes = await verifyAndConsumeBrokerAssertion(db, {
    assertionJwt: assertion.token,
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'app-beta',
    method: 'POST',
    path: '/v1/orders',
    bodyBytes: utf8Encode(JSON.stringify({ action: 'create', amount: 999999 })),
    nowMs: baseMs + 2000,
  });
  assert.equal(tamperedRes.ok, false);
  if (!tamperedRes.ok) assert.equal(tamperedRes.code, 'BODY_HASH_MISMATCH');

  // First valid call succeeds and consumes jti atomically
  const firstCall = await verifyAndConsumeBrokerAssertion(db, {
    assertionJwt: assertion.token,
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'app-beta',
    method: 'POST',
    path: '/v1/orders',
    bodyBytes: body,
    nowMs: baseMs + 3000,
  });
  assert.equal(firstCall.ok, true);

  // Replay of exact same jti fails closed with 409 REPLAY_DETECTED
  const replayCall = await verifyAndConsumeBrokerAssertion(db, {
    assertionJwt: assertion.token,
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'app-beta',
    method: 'POST',
    path: '/v1/orders',
    bodyBytes: body,
    nowMs: baseMs + 4000,
  });
  assert.equal(replayCall.ok, false);
  if (!replayCall.ok) {
    assert.equal(replayCall.status, 409);
    assert.equal(replayCall.code, 'REPLAY_DETECTED');
  }

  // Lazy pruning cleans up expired jti entries cleanly
  const pruned = await pruneExpiredBrokerJtis(db, baseMs + 60_000, 50);
  assert.equal(pruned, 1);

  // Emergency revoke of app client key blocks subsequent assertions
  await revokeAppClientKey(db, { slug: 'app-alpha', kid: 'alpha-k1', nowMs: baseMs + 5000 });
  const freshAssertion = await signBrokerClientAssertion({
    callerAppSlug: 'app-alpha',
    instanceId: 'inst-01',
    targetAppSlug: 'app-beta',
    method: 'POST',
    path: '/v1/orders',
    bodyBytes: body,
    kid: 'alpha-k1',
    privateKey: appAK1.privateKey,
    ttlSeconds: 30,
    nowSec: baseSec + 6,
  });
  const revokedAppRes = await verifyAndConsumeBrokerAssertion(db, {
    assertionJwt: freshAssertion.token,
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'app-beta',
    method: 'POST',
    path: '/v1/orders',
    bodyBytes: body,
    nowMs: baseMs + 6000,
  });
  assert.equal(revokedAppRes.ok, false);
  if (!revokedAppRes.ok) assert.equal(revokedAppRes.code, 'KEY_UNTRUSTED_OR_REVOKED');
});
