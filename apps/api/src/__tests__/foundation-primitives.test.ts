import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  MAX_DELEGATION_TTL_SECONDS,
  MAX_BROKER_ASSERTION_TTL_SECONDS,
  DELEGATION_JWT_TYP,
  BROKER_ASSERTION_TYP,
  assertNoUntrustedSubjectHeaders,
  canonicalizeBrokerRequestTarget,
  createAnonymousPublicPrincipal,
  createServiceOnlyPrincipal,
  createVerifiedUserPrincipal,
  generateEs256KeyPair,
  isVerifiedCorePrincipal,
  mintDelegationJwt,
  sha256HexString,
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
  markInstallationRecoveryRequired,
  registerTrustedProvisionedHost,
  resolveActiveRouteTarget,
  revokeProvisionedHost,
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

async function stageAndProvisionApp(params: {
  db: D1Database;
  slug?: string;
  version?: string;
  digest: string;
  instanceId: string;
  originHost?: string;
  planId?: string;
  approvedAt?: number;
  publisherKp: Awaited<ReturnType<typeof generateEs256KeyPair>>;
  adapterKp: Awaited<ReturnType<typeof generateEs256KeyPair>>;
}) {
  const slug = params.slug ?? 'sample-app';
  const version = params.version ?? '1.0.0';
  const originHost = params.originHost ?? 'app-sample-demo.example.com';
  const staged = await createOrStageLocalInstallation(params.db, {
    slug,
    releaseId: `rel_${slug}_${version}`,
    version,
    digest: params.digest,
    manifestJson: JSON.stringify(makeSampleManifest({ identity: { slug, name: 'Sample', version, publisher: 'first-party', license: 'AGPL-3.0-only' } })),
    routesAllowlistJson: '{"public":[],"admin":[{"method":"*","path":"/v1/items/*"}]}',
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
      bundleSha256: params.digest,
      migrationsDigests: [{ id: '0001_init', sha256: 'b'.repeat(64) }],
      assetIntegrityManifest: { 'remoteEntry.js': 'sha256-test' },
      issuedAt: params.approvedAt ?? 1765000000,
      publisher: 'first-party',
    },
    'pub-k1',
    params.publisherKp.privateKey
  );

  const planJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: params.planId ?? `plan_${staged.revocation_epoch}`,
      slug,
      instanceId: params.instanceId,
      originHost,
      workerScriptId: `wb-app-${slug}`,
      releaseDigest: params.digest,
      installationEpoch: staged.revocation_epoch,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'owner-1',
      approvedAt: params.approvedAt ?? 1765000010,
    },
    'adapter-k1',
    params.adapterKp.privateKey
  );

  const regRes = await registerTrustedProvisionedHost(params.db, {
    signedDescriptorJwt: descJwt,
    signedAdapterPlanJwt: planJwt,
    expectedInstanceId: params.instanceId,
    allowedZoneSuffix: 'example.com',
    resolvePublisherKey: async (kid) => (kid === 'pub-k1' ? params.publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === 'adapter-k1' ? params.adapterKp.publicJwk : null),
  });
  assert.equal(regRes.ok, true);
  return { staged, descJwt, planJwt };
}

test('Migrations 0017/0018: additive-only (0 DROP), wb_media.visibility defaults to private, active operation lock enforced', async () => {
  const sql17 = fs.readFileSync(MIGRATION_0017_PATH, 'utf8');
  const sql18 = fs.readFileSync(MIGRATION_0018_PATH, 'utf8');
  assert.equal(/\bDROP\s+(TABLE|INDEX|TRIGGER|VIEW|COLUMN)\b/i.test(sql17), false);
  assert.equal(/\bDROP\s+(TABLE|INDEX|TRIGGER|VIEW|COLUMN)\b/i.test(sql18), false);

  const { raw } = createIsolatedSqliteD1();

  raw.prepare(
    `INSERT INTO wb_media (id, filename, r2_key, url, mime_type, size)
     VALUES ('m1', 'doc.pdf', 'uploads/doc.pdf', '/media/doc.pdf', 'application/pdf', 1024)`
  ).run();
  const row = raw.prepare(`SELECT visibility FROM wb_media WHERE id = 'm1'`).get() as { visibility: string };
  assert.equal(row.visibility, 'private');

  assert.throws(() => {
    raw.prepare(
      `INSERT INTO wb_media (id, filename, r2_key, url, visibility)
       VALUES ('m2', 'x.png', 'uploads/x.png', '/media/x.png', 'unlisted')`
    ).run();
  }, /CHECK/i);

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
      installationEpoch: 1,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'owner-1',
      approvedAt: 1765000010,
    },
    'adapter-k1',
    adapterKp.privateKey
  );

  // Refuses host registration when no staged installation exists
  const noInstallRes = await registerTrustedProvisionedHost(db, {
    signedDescriptorJwt: validDescJwt,
    signedAdapterPlanJwt: validPlanJwt,
    expectedInstanceId: 'inst-demo-01',
    allowedZoneSuffix: 'example.com',
    resolvePublisherKey: async (kid) => (kid === 'pub-k1' ? publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === 'adapter-k1' ? adapterKp.publicJwk : null),
  });
  assert.equal(noInstallRes.ok, false);
  if (!noInstallRes.ok) assert.equal(noInstallRes.code, 'INSTALLATION_NOT_FOUND');

  // Stage installation first
  await createOrStageLocalInstallation(db, {
    slug: 'sample-app',
    releaseId: 'rel_sample_100',
    version: '1.0.0',
    digest,
    manifestJson: JSON.stringify(validManifest),
    routesAllowlistJson: '{"public":[],"admin":[{"method":"*","path":"/v1/items/*"}]}',
    dependenciesJson: '{"required":[],"optional":[]}',
    assetIntegrityJson: '{}',
  });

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
      installationEpoch: 1,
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
      installationEpoch: 1,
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
      installationEpoch: 1,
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
  const publisherKp = await generateEs256KeyPair();
  const adapterKp = await generateEs256KeyPair();

  await registerCoreSigningKey(db, { kid: 'core-k1', publicJwk: coreKp.publicJwk });
  await activateCoreSigningKey(db, { kid: 'core-k1' });

  const { staged } = await stageAndProvisionApp({
    db,
    digest,
    instanceId: 'inst-01',
    publisherKp,
    adapterKp,
  });
  assert.equal(staged.revocation_epoch, 1);

  const actRes = await activateLocalInstallation(db, {
    slug: 'sample-app',
    expectedInstanceId: 'inst-01',
    observedVersion: '1.0.0',
    observedDigest: digest,
    expectedRevocationEpoch: 1,
    expectedCurrentStatus: 'installed_inactive',
  });
  assert.equal(actRes.ok, true);

  raw.prepare(
    `INSERT INTO wb_local_resources (id, slug, logical_name, resource_type, physical_ref, retention_policy, status)
     VALUES ('res-1', 'sample-app', 'primary', 'd1', 'app-sample-d1', 'retain', 'active')`
  ).run();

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

  const sameEpochRes = await bumpRevocationEpoch(db, { slug: 'sample-app', expectedCurrentEpoch: 1, nextEpoch: 1 });
  assert.equal(sameEpochRes.ok, false);
  const lowerEpochRes = await bumpRevocationEpoch(db, { slug: 'sample-app', expectedCurrentEpoch: 2, nextEpoch: 1 });
  assert.equal(lowerEpochRes.ok, false);

  const [c1, c2] = await Promise.all([
    bumpRevocationEpoch(db, { slug: 'sample-app', expectedCurrentEpoch: 1, nextEpoch: 2 }),
    bumpRevocationEpoch(db, { slug: 'sample-app', expectedCurrentEpoch: 1, nextEpoch: 2 }),
  ]);
  const successes = [c1, c2].filter((r) => r.ok).length;
  const conflicts = [c1, c2].filter((r) => !r.ok && r.code === 'EPOCH_CONFLICT').length;
  assert.equal(successes, 1);
  assert.equal(conflicts, 1);

  assert.throws(() => {
    raw.prepare(`UPDATE wb_local_installations SET revocation_epoch = 1 WHERE slug = 'sample-app'`).run();
  }, /ERR_MONOTONIC_EPOCH_VIOLATION/);
  assert.throws(() => {
    raw.prepare(`UPDATE wb_local_installations SET revocation_epoch = 2 WHERE slug = 'sample-app'`).run();
  }, /ERR_MONOTONIC_EPOCH_VIOLATION/);
  assert.throws(() => {
    raw.prepare(`DELETE FROM wb_local_installations WHERE slug = 'sample-app'`).run();
  }, /ERR_TOMBSTONE_DELETE_FORBIDDEN/);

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

  const unRes = await uninstallLocalInstallationRetainData(db, 'sample-app');
  assert.equal(unRes.ok, true);
  if (unRes.ok) {
    assert.equal(unRes.revocationEpoch, 4);
    assert.equal(unRes.dataRetained, true);
  }
  const retainedRes = raw.prepare(`SELECT status FROM wb_local_resources WHERE id = 'res-1'`).get() as { status: string };
  assert.equal(retainedRes.status, 'retained');
  assert.equal(await resolveActiveRouteTarget(db, { slug: 'sample-app', expectedInstanceId: 'inst-01' }), null);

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

  await assert.rejects(
    () =>
      registerCoreSigningKey(db, {
        kid: 'bad-priv',
        publicJwk: { ...k1.publicJwk, d: 'private-scalar' } as any,
      }),
    /private ES256 JWK/i
  );

  const headerCheck = assertNoUntrustedSubjectHeaders({ 'X-Poc-Subject': 'admin-fake', Authorization: 'Bearer x' });
  assert.equal(headerCheck.ok, false);
  const headerCheck2 = assertNoUntrustedSubjectHeaders({ 'x-user-id': 'u1' });
  assert.equal(headerCheck2.ok, false);
  assert.equal(assertNoUntrustedSubjectHeaders({ 'content-type': 'application/json' }).ok, true);

  const baseMs = 1765002000 * 1000;
  const baseSec = 1765002000;

  await registerCoreSigningKey(db, { kid: 'core-k1', publicJwk: k1.publicJwk, nowMs: baseMs });
  assert.equal(await resolveVerifiableCoreKey(db, 'core-k1', baseMs), null);
  await activateCoreSigningKey(db, { kid: 'core-k1', nowMs: baseMs });

  const userPrincipal = createVerifiedUserPrincipal({
    userId: 'usr_real_01',
    grantedScopes: ['sample-app.items.read'],
  });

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

  const retiredCount = await retireExpiredCoreVerifyKeys(db, baseMs + 400_000);
  assert.equal(retiredCount, 1);
  assert.equal(await resolveVerifiableCoreKey(db, 'core-k1', baseMs + 400_000), null);

  assert.throws(() => {
    raw.prepare(`UPDATE wb_signing_keys SET state = 'active' WHERE kid = 'core-k1'`).run();
  }, /ERR_REVOKED_KEY_IMMUTABLE/);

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

  const pruned = await pruneExpiredBrokerJtis(db, baseMs + 60_000, 50);
  assert.equal(pruned, 1);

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

test('Activation State Machine & Concurrency: forbids activating uninstalled/recovery_required, enforces version/digest/host/CAS guards', async () => {
  const { db } = createIsolatedSqliteD1();
  const publisherKp = await generateEs256KeyPair();
  const adapterKp = await generateEs256KeyPair();
  const digestV1 = '1'.repeat(64);
  const digestV2 = '2'.repeat(64);

  // 1. Staged app WITHOUT trusted provisioned host MUST NOT activate
  await createOrStageLocalInstallation(db, {
    slug: 'sample-app',
    releaseId: 'rel_v1',
    version: '1.0.0',
    digest: digestV1,
    manifestJson: JSON.stringify(makeSampleManifest()),
    routesAllowlistJson: '{"public":[],"admin":[]}',
    dependenciesJson: '{"required":[],"optional":[]}',
    assetIntegrityJson: '{}',
  });
  const noHostAct = await activateLocalInstallation(db, {
    slug: 'sample-app',
    expectedInstanceId: 'inst-01',
    observedVersion: '1.0.0',
    observedDigest: digestV1,
    expectedRevocationEpoch: 1,
    expectedCurrentStatus: 'installed_inactive',
  });
  assert.equal(noHostAct.ok, false);
  if (!noHostAct.ok) assert.equal(noHostAct.code, 'MISSING_OR_STALE_PROVISIONED_HOST');

  // Register trusted provisioned host for inst-01 & digestV1
  await stageAndProvisionApp({
    db,
    digest: digestV1,
    instanceId: 'inst-01',
    publisherKp,
    adapterKp,
  });

  // 2. Version mismatch rejected fail-closed
  const badVer = await activateLocalInstallation(db, {
    slug: 'sample-app',
    expectedInstanceId: 'inst-01',
    observedVersion: '1.0.1',
    observedDigest: digestV1,
    expectedRevocationEpoch: 1,
  });
  assert.equal(badVer.ok, false);
  if (!badVer.ok) assert.equal(badVer.code, 'VERSION_OR_DIGEST_MISMATCH');

  // 3. Wrong instance trust rejected fail-closed
  const wrongInst = await activateLocalInstallation(db, {
    slug: 'sample-app',
    expectedInstanceId: 'inst-other',
    observedVersion: '1.0.0',
    observedDigest: digestV1,
    expectedRevocationEpoch: 1,
  });
  assert.equal(wrongInst.ok, false);
  if (!wrongInst.ok) assert.equal(wrongInst.code, 'MISSING_OR_STALE_PROVISIONED_HOST');

  // 4. Stale expectedRevocationEpoch rejected fail-closed
  const staleEpoch = await activateLocalInstallation(db, {
    slug: 'sample-app',
    expectedInstanceId: 'inst-01',
    observedVersion: '1.0.0',
    observedDigest: digestV1,
    expectedRevocationEpoch: 99,
  });
  assert.equal(staleEpoch.ok, false);
  if (!staleEpoch.ok) assert.equal(staleEpoch.code, 'EPOCH_CONFLICT');

  // 5. Concurrency race: disable bumps epoch while concurrent activation tries epoch 1 -> CAS blocks stale activation
  const [disRace, actRace] = await Promise.all([
    disableLocalInstallation(db, 'sample-app'),
    activateLocalInstallation(db, {
      slug: 'sample-app',
      expectedInstanceId: 'inst-01',
      observedVersion: '1.0.0',
      observedDigest: digestV1,
      expectedRevocationEpoch: 1,
      expectedCurrentStatus: 'installed_inactive',
    }),
  ]);
  assert.equal(disRace.ok, true);
  assert.equal(actRace.ok, false);
  if (!actRace.ok) {
    assert.ok(actRace.code === 'EPOCH_CONFLICT' || actRace.code === 'STATE_CONFLICT');
  }

  // 6. Direct activation from recovery_required MUST be blocked
  await markInstallationRecoveryRequired(db, 'sample-app');
  const fromRecovery = await activateLocalInstallation(db, {
    slug: 'sample-app',
    expectedInstanceId: 'inst-01',
    observedVersion: '1.0.0',
    observedDigest: digestV1,
    expectedRevocationEpoch: 3,
  });
  assert.equal(fromRecovery.ok, false);
  if (!fromRecovery.ok) assert.equal(fromRecovery.code, 'INVALID_STATE_TRANSITION');

  // 7. Direct activation from uninstalled MUST be blocked
  const unRes = await uninstallLocalInstallationRetainData(db, 'sample-app');
  assert.equal(unRes.ok, true);
  const unEpoch = unRes.ok ? unRes.revocationEpoch : 4;
  const fromUninstalled = await activateLocalInstallation(db, {
    slug: 'sample-app',
    expectedInstanceId: 'inst-01',
    observedVersion: '1.0.0',
    observedDigest: digestV1,
    expectedRevocationEpoch: unEpoch,
  });
  assert.equal(fromUninstalled.ok, false);
  if (!fromUninstalled.ok) assert.equal(fromUninstalled.code, 'INVALID_STATE_TRANSITION');

  // 8. Clean reinstall -> fresh provisioned host for v2 -> valid activation succeeds
  const { staged: v2Staged } = await stageAndProvisionApp({
    db,
    version: '2.0.0',
    digest: digestV2,
    instanceId: 'inst-01',
    planId: 'plan_v2_fresh',
    approvedAt: Math.floor(Date.now() / 1000) + 60,
    publisherKp,
    adapterKp,
  });
  const okV2 = await activateLocalInstallation(db, {
    slug: 'sample-app',
    expectedInstanceId: 'inst-01',
    observedVersion: '2.0.0',
    observedDigest: digestV2,
    expectedRevocationEpoch: v2Staged.revocation_epoch,
    expectedCurrentStatus: 'installed_inactive',
  });
  assert.equal(okV2.ok, true);
});

test('Route Resolution Trust & Stale Signed Plan Anti-Resurrection: rejects mismatched digest/instance, revoked host, and replayed plans', async () => {
  const { db, raw } = createIsolatedSqliteD1();
  const publisherKp = await generateEs256KeyPair();
  const adapterKp = await generateEs256KeyPair();
  const digestV1 = '3'.repeat(64);
  const digestV2 = '4'.repeat(64);

  const { descJwt: descV1, planJwt: planV1 } = await stageAndProvisionApp({
    db,
    version: '1.0.0',
    digest: digestV1,
    instanceId: 'inst-prod-a',
    planId: 'plan_initial_v1',
    approvedAt: 1765005000,
    publisherKp,
    adapterKp,
  });

  const actV1 = await activateLocalInstallation(db, {
    slug: 'sample-app',
    expectedInstanceId: 'inst-prod-a',
    observedVersion: '1.0.0',
    observedDigest: digestV1,
    expectedRevocationEpoch: 1,
  });
  assert.equal(actV1.ok, true);

  // 1. Exact active/provisioned/matching instance & digest resolves cleanly
  const targetOk = await resolveActiveRouteTarget(db, {
    slug: 'sample-app',
    expectedInstanceId: 'inst-prod-a',
    allowedZoneSuffix: 'example.com',
  });
  assert.ok(targetOk);
  assert.equal(targetOk.observedDigest, digestV1);

  // 2. Wrong instanceId returns null (fail-closed)
  assert.equal(
    await resolveActiveRouteTarget(db, { slug: 'sample-app', expectedInstanceId: 'inst-other-b' }),
    null
  );

  // 3. Stale/mismatched release digest on wb_provisioned_hosts returns null
  raw.prepare(`UPDATE wb_provisioned_hosts SET release_digest = ?1 WHERE slug = 'sample-app'`).run(digestV2);
  assert.equal(
    await resolveActiveRouteTarget(db, { slug: 'sample-app', expectedInstanceId: 'inst-prod-a' }),
    null
  );
  raw.prepare(`UPDATE wb_provisioned_hosts SET release_digest = ?1 WHERE slug = 'sample-app'`).run(digestV1);

  // 4. Staged desired version drift (desired != observed) returns null until verified active
  await createOrStageLocalInstallation(db, {
    slug: 'sample-app',
    releaseId: 'rel_v2',
    version: '2.0.0',
    digest: digestV2,
    manifestJson: JSON.stringify(makeSampleManifest()),
    routesAllowlistJson: '{"public":[],"admin":[]}',
    dependenciesJson: '{"required":[],"optional":[]}',
    assetIntegrityJson: '{}',
  });
  assert.equal(
    await resolveActiveRouteTarget(db, { slug: 'sample-app', expectedInstanceId: 'inst-prod-a' }),
    null
  );

  // Restore desired to v1 to test host revocation + stale signed plan replay
  await createOrStageLocalInstallation(db, {
    slug: 'sample-app',
    releaseId: 'rel_v1',
    version: '1.0.0',
    digest: digestV1,
    manifestJson: JSON.stringify(makeSampleManifest()),
    routesAllowlistJson: '{"public":[],"admin":[]}',
    dependenciesJson: '{"required":[],"optional":[]}',
    assetIntegrityJson: '{}',
  });

  // 5. Revoke provisioned host -> route returns null AND epoch bumps (1 -> 2)
  const revTimeIso = new Date(1765006000 * 1000).toISOString();
  const revHost = await revokeProvisionedHost(db, { slug: 'sample-app', nowIso: revTimeIso });
  assert.equal(revHost.ok, true);
  if (revHost.ok) assert.equal(revHost.revocationEpoch, 2);
  assert.equal(
    await resolveActiveRouteTarget(db, { slug: 'sample-app', expectedInstanceId: 'inst-prod-a' }),
    null
  );

  // 6. Replaying the stale signed planV1 (epoch 1, pre-revocation) MUST fail closed!
  const replayOldPlan = await registerTrustedProvisionedHost(db, {
    signedDescriptorJwt: descV1,
    signedAdapterPlanJwt: planV1,
    expectedInstanceId: 'inst-prod-a',
    allowedZoneSuffix: 'example.com',
    resolvePublisherKey: async (kid) => (kid === 'pub-k1' ? publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === 'adapter-k1' ? adapterKp.publicJwk : null),
  });
  assert.equal(replayOldPlan.ok, false);
  if (!replayOldPlan.ok) assert.equal(replayOldPlan.code, 'STALE_PLAN_EPOCH');

  // 7. Reusing the exact revoked planId even with bumped epoch MUST fail closed!
  const reusedPlanIdJwt = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'plan_initial_v1',
      slug: 'sample-app',
      instanceId: 'inst-prod-a',
      originHost: 'app-sample-demo.example.com',
      workerScriptId: 'wb-app-sample-app',
      releaseDigest: digestV1,
      installationEpoch: 2,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'owner-1',
      approvedAt: 1765007000,
    },
    'adapter-k1',
    adapterKp.privateKey
  );
  const reusedIdRes = await registerTrustedProvisionedHost(db, {
    signedDescriptorJwt: descV1,
    signedAdapterPlanJwt: reusedPlanIdJwt,
    expectedInstanceId: 'inst-prod-a',
    allowedZoneSuffix: 'example.com',
    resolvePublisherKey: async (kid) => (kid === 'pub-k1' ? publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === 'adapter-k1' ? adapterKp.publicJwk : null),
  });
  assert.equal(reusedIdRes.ok, false);
  if (!reusedIdRes.ok) assert.equal(reusedIdRes.code, 'STALE_REVOKED_PLAN_REPLAY');

  // 8. Uninstall blocks registering ANY host mapping until reinstalled
  await uninstallLocalInstallationRetainData(db, 'sample-app', revTimeIso);
  const planWhileUninstalled = await signOperatorAdapterPlan(
    {
      schemaVersion: '1.0.0',
      planId: 'plan_while_uninstalled',
      slug: 'sample-app',
      instanceId: 'inst-prod-a',
      originHost: 'app-sample-demo.example.com',
      workerScriptId: 'wb-app-sample-app',
      releaseDigest: digestV1,
      installationEpoch: 3,
      workersDevDisabled: true,
      previewUrlsDisabled: true,
      approvedBy: 'owner-1',
      approvedAt: 1765008000,
    },
    'adapter-k1',
    adapterKp.privateKey
  );
  const unHostReg = await registerTrustedProvisionedHost(db, {
    signedDescriptorJwt: descV1,
    signedAdapterPlanJwt: planWhileUninstalled,
    expectedInstanceId: 'inst-prod-a',
    allowedZoneSuffix: 'example.com',
    resolvePublisherKey: async (kid) => (kid === 'pub-k1' ? publisherKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === 'adapter-k1' ? adapterKp.publicJwk : null),
  });
  assert.equal(unHostReg.ok, false);
  if (!unHostReg.ok) assert.equal(unHostReg.code, 'INVALID_LIFECYCLE_STATE');
});

test('VerifiedCorePrincipal Hardening: rejects forged plain objects, cloned handles, invalid sources & privilege escalation', async () => {
  const coreKp = await generateEs256KeyPair();
  const legit = createVerifiedUserPrincipal({
    userId: 'usr_legit',
    source: 'core-session-jwt',
    grantedScopes: ['sample-app.items.read'],
  });
  assert.equal(isVerifiedCorePrincipal(legit), true);

  // 1. Plain object mimicking marker/fields MUST be rejected
  const fakePlain = {
    verifiedBy: 'core-auth-middleware',
    source: 'core-session-jwt',
    authCtx: 'user_delegated',
    sub: 'usr_owner',
    callerService: 'core-gateway',
    grantedScopes: ['sample-app.items.write'],
    authenticatedAtSec: 1765000000,
  };
  assert.equal(isVerifiedCorePrincipal(fakePlain), false);

  // 2. Shallow clone / Object.assign copy of legitimate handle MUST be rejected (not in module WeakMap)
  const cloned = Object.assign({}, legit);
  assert.equal(isVerifiedCorePrincipal(cloned), false);

  // 3. Forged Symbol with same description MUST be rejected
  const fakeSymObj = {
    [Symbol('webbios.verifiedCorePrincipal')]: true,
    source: 'core-session-jwt',
    authCtx: 'user_delegated',
    sub: 'usr_owner',
    callerService: 'core-gateway',
    grantedScopes: ['sample-app.items.write'],
    authenticatedAtSec: 1765000000,
  };
  assert.equal(isVerifiedCorePrincipal(fakeSymObj), false);

  for (const badPrincipal of [fakePlain, cloned, fakeSymObj]) {
    await assert.rejects(
      () =>
        mintDelegationJwt({
          principal: badPrincipal as any,
          issuer: 'wb-inst:inst-01',
          instanceId: 'inst-01',
          targetSlug: 'sample-app',
          targetAudience: 'app-sample.example.com',
          requestedScopes: ['sample-app.items.write'],
          revocationEpoch: 1,
          kid: 'core-k1',
          privateKey: coreKp.privateKey,
        }),
      /sealed VerifiedCorePrincipal/
    );
  }

  // 4. Factory rejects wildcard scopes & non-public scopes in anonymous_public
  assert.throws(
    () => createVerifiedUserPrincipal({ userId: 'u1', grantedScopes: ['sample-app.*'] }),
    /wildcard/i
  );
  assert.throws(
    () => createAnonymousPublicPrincipal(['sample-app.items.write']),
    /public\./i
  );

  // 5. Scope escalation attempt (requesting write when only read was granted) fails closed
  await assert.rejects(
    () =>
      mintDelegationJwt({
        principal: legit,
        issuer: 'wb-inst:inst-01',
        instanceId: 'inst-01',
        targetSlug: 'sample-app',
        targetAudience: 'app-sample.example.com',
        requestedScopes: ['sample-app.items.write'],
        revocationEpoch: 1,
        kid: 'core-k1',
        privateKey: coreKp.privateKey,
      }),
    /at least one explicit scope/
  );
});

test('Broker Assertion Method Allowlist, Canonical Request Target (Path + Query) & Mutation Replay Guards', async () => {
  const { db } = createIsolatedSqliteD1();
  const appKp = await generateEs256KeyPair();
  const baseMs = 1765009000 * 1000;
  const baseSec = 1765009000;

  await registerAppClientKey(db, { slug: 'app-alpha', kid: 'alpha-k1', publicJwk: appKp.publicJwk, nowMs: baseMs });
  await activateAppClientKey(db, { slug: 'app-alpha', kid: 'alpha-k1', nowMs: baseMs });

  // 1. Canonical target helper rejects ambiguity, fragments, dot segments, encoded slashes, and dual query
  for (const bad of [
    ['v1/orders', undefined],
    ['//evil.example.com/v1/orders', undefined],
    ['/v1/orders#frag', undefined],
    ['/v1/orders?', undefined],
    ['/v1/orders?a=1?b=2', undefined],
    ['/v1/orders?a=1', 'b=2'],
    ['/v1/../admin/orders', undefined],
    ['/v1/orders/%2e%2e/secret', undefined],
    ['/v1/orders%2fadmin', undefined],
    ['/v1\\orders', undefined],
  ] as const) {
    assert.equal(canonicalizeBrokerRequestTarget(bad[0], bad[1]).ok, false, `Expected reject for ${JSON.stringify(bad)}`);
  }

  // 2. Unsupported HTTP methods (OPTIONS, TRACE, CONNECT, CUSTOM) rejected at BOTH signer and verifier
  for (const badMethod of ['OPTIONS', 'TRACE', 'CONNECT', 'PURGE', 'CUSTOM']) {
    await assert.rejects(
      () =>
        signBrokerClientAssertion({
          callerAppSlug: 'app-alpha',
          instanceId: 'inst-01',
          targetAppSlug: 'app-beta',
          method: badMethod,
          path: '/v1/orders',
          kid: 'alpha-k1',
          privateKey: appKp.privateKey,
          nowSec: baseSec,
        }),
      /Unsupported HTTP method/
    );
  }

  const getWithQuery = await signBrokerClientAssertion({
    callerAppSlug: 'app-alpha',
    instanceId: 'inst-01',
    targetAppSlug: 'app-beta',
    method: 'GET',
    path: '/v1/orders',
    query: 'status=open&page=1',
    kid: 'alpha-k1',
    privateKey: appKp.privateKey,
    nowSec: baseSec,
  });
  assert.equal(getWithQuery.canonicalTarget, '/v1/orders?status=open&page=1');

  // Verifier rejects unsupported HTTP method (405)
  const badMethodVerify = await verifyAndConsumeBrokerAssertion(db, {
    assertionJwt: getWithQuery.token,
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'app-beta',
    method: 'TRACE',
    path: '/v1/orders?status=open&page=1',
    nowMs: baseMs + 1000,
  });
  assert.equal(badMethodVerify.ok, false);
  if (!badMethodVerify.ok) {
    assert.equal(badMethodVerify.status, 405);
    assert.equal(badMethodVerify.code, 'UNSUPPORTED_HTTP_METHOD');
  }

  // 3. Query string mismatch (status=closed vs status=open, or missing query) MUST fail closed
  const queryMismatch = await verifyAndConsumeBrokerAssertion(db, {
    assertionJwt: getWithQuery.token,
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'app-beta',
    method: 'GET',
    path: '/v1/orders?status=closed&page=1',
    nowMs: baseMs + 1000,
  });
  assert.equal(queryMismatch.ok, false);
  if (!queryMismatch.ok) assert.equal(queryMismatch.code, 'PATH_HASH_MISMATCH');

  const missingQueryMismatch = await verifyAndConsumeBrokerAssertion(db, {
    assertionJwt: getWithQuery.token,
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'app-beta',
    method: 'GET',
    path: '/v1/orders',
    nowMs: baseMs + 1000,
  });
  assert.equal(missingQueryMismatch.ok, false);
  if (!missingQueryMismatch.ok) assert.equal(missingQueryMismatch.code, 'PATH_HASH_MISMATCH');

  // 4. Unified canonical target: signed via (path, query) verifies identically against inline path?query
  const unifiedMatch = await verifyAndConsumeBrokerAssertion(db, {
    assertionJwt: getWithQuery.token,
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'app-beta',
    method: 'GET',
    path: '/v1/orders?status=open&page=1',
    nowMs: baseMs + 1000,
  });
  assert.equal(unifiedMatch.ok, true);
  if (unifiedMatch.ok) assert.equal(unifiedMatch.canonicalTarget, '/v1/orders?status=open&page=1');

  // 5. Mutating DELETE with empty body still enforces body_sha256 AND mandatory atomic replay guard
  //    even if caller passes enforceReplayOnReads: false
  const delAssertion = await signBrokerClientAssertion({
    callerAppSlug: 'app-alpha',
    instanceId: 'inst-01',
    targetAppSlug: 'app-beta',
    method: 'DELETE',
    path: '/v1/orders/ord-1?force=false',
    kid: 'alpha-k1',
    privateKey: appKp.privateKey,
    nowSec: baseSec + 2,
  });
  assert.ok(delAssertion.claims.body_sha256);

  const delOk = await verifyAndConsumeBrokerAssertion(db, {
    assertionJwt: delAssertion.token,
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'app-beta',
    method: 'DELETE',
    path: '/v1/orders/ord-1',
    query: 'force=false',
    enforceReplayOnReads: false,
    nowMs: baseMs + 3000,
  });
  assert.equal(delOk.ok, true);

  const delReplay = await verifyAndConsumeBrokerAssertion(db, {
    assertionJwt: delAssertion.token,
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'app-beta',
    method: 'DELETE',
    path: '/v1/orders/ord-1?force=false',
    enforceReplayOnReads: false,
    nowMs: baseMs + 4000,
  });
  assert.equal(delReplay.ok, false);
  if (!delReplay.ok) {
    assert.equal(delReplay.status, 409);
    assert.equal(delReplay.code, 'REPLAY_DETECTED');
  }

  // 6. Manually crafted mutating assertion omitting body_sha256 MUST fail closed
  const noBodyHashJwt = await signEs256CompactJwt(
    { alg: 'ES256', typ: BROKER_ASSERTION_TYP, kid: 'alpha-k1' },
    {
      iss: 'app-alpha',
      aud: 'wb-core-broker',
      inst: 'inst-01',
      target: 'app-beta',
      method: 'POST',
      path_hash: await sha256HexString('/v1/orders'),
      iat: baseSec + 5,
      exp: baseSec + 25,
      jti: 'jti-missing-body-hash',
    },
    appKp.privateKey
  );
  const missingBodyRes = await verifyAndConsumeBrokerAssertion(db, {
    assertionJwt: noBodyHashJwt,
    expectedInstanceId: 'inst-01',
    expectedTargetSlug: 'app-beta',
    method: 'POST',
    path: '/v1/orders',
    nowMs: baseMs + 6000,
  });
  assert.equal(missingBodyRes.ok, false);
  if (!missingBodyRes.ok) assert.equal(missingBodyRes.code, 'MISSING_BODY_HASH');
});
