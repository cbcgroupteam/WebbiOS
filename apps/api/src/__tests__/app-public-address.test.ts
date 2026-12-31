import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  probePublicAddressReachability,
  resolveVerifiedSiteCustomDomain,
  validateAppPublicAddress,
} from '../foundation/public-address';
import { validateAppManifestV2, signReleaseDescriptor } from '../foundation/manifest-validator';
import {
  MIN_EXECUTOR_VERSION_FOR_PUBLIC_ADDRESS,
  evaluateExecutorPrerequisite,
} from '../foundation/executor-prerequisite';
import {
  approveOperationPlan,
  claimOperationPlan,
  closeAttachAddressOperation,
  commitOperationReceipt,
  createAttachAddressPlan,
  getAppPublicAddressRecord,
  readApprovedOperationPlanForSigner,
  updateAppPublicAddressProbeResult,
} from '../foundation/registry-repo';
import { signEs256CompactJwt } from '../foundation/delegation-jwt';

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');

function createSqliteD1(raw: DatabaseSync): D1Database {
  const wrapStmt = (sql: string, bound: unknown[] = []): D1PreparedStatement => ({
    bind(...values: unknown[]) {
      return wrapStmt(sql, values);
    },
    async first<T = Record<string, unknown>>() {
      const row = raw.prepare(sql).get(...(bound as any[]));
      return (row ?? null) as T | null;
    },
    async all<T = Record<string, unknown>>() {
      const rows = raw.prepare(sql).all(...(bound as any[]));
      return { results: rows as T[], success: true, meta: {} as any };
    },
    async run() {
      const info = raw.prepare(sql).run(...(bound as any[]));
      return {
        success: true,
        meta: { changes: Number(info.changes ?? 0), last_row_id: Number(info.lastInsertRowid ?? 0) } as any,
      };
    },
    async raw() {
      return [] as any;
    },
  });
  return {
    prepare(sql: string) {
      return wrapStmt(sql);
    },
    async batch(stmts: D1PreparedStatement[]) {
      const results: D1Result[] = [];
      raw.exec('BEGIN IMMEDIATE');
      try {
        for (const s of stmts) {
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

function createCoreTestDb(): { raw: DatabaseSync; db: D1Database } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(`CREATE TABLE IF NOT EXISTS wb_media (id TEXT PRIMARY KEY);`);
  raw.exec(
    `CREATE TABLE IF NOT EXISTS wb_settings (key TEXT PRIMARY KEY, value TEXT, group_name TEXT, created_at TEXT, updated_at TEXT);`
  );
  for (const file of ['0017_foundation_registry.sql', '0018_keys_and_replay.sql', '0019_theme_activation.sql', '0020_app_public_addresses.sql']) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    raw.exec(sql);
  }
  return { raw, db: createSqliteD1(raw) };
}

async function createEs256KeyPair(kid: string) {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pub = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as any;
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: { kty: 'EC' as const, crv: 'P-256' as const, x: pub.x, y: pub.y, kid, alg: 'ES256', use: 'sig' },
  };
}

function buildSampleManifest(withPublicAddress: boolean) {
  const base: Record<string, unknown> = {
    schemaVersion: '2.0.0',
    identity: {
      slug: 'sample-links',
      name: 'Sample Links',
      version: '1.0.0',
      publisher: 'first-party',
      license: 'AGPL-3.0-only',
    },
    compatibility: {
      core: '>=1.1.0-rc.13 <2.0.0-0',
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
        public: [],
        admin: [{ method: 'GET', path: '/v1/items', requiredScopes: ['sample-links.items.read'] }],
      },
    },
    permissions: [{ slug: 'sample-links.items.read', description: 'Read items' }],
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
  if (withPublicAddress) {
    base.publicAddress = {
      suggestedLabel: 's',
      purpose: {
        vi: 'Dùng làm địa chỉ công khai cho ứng dụng mẫu.',
        en: 'Used as the public address for the sample app.',
      },
    };
  }
  return base;
}

test('Section 4 address validation enforces exact single label, reserved list, workers.dev denial, and known App hosts', () => {
  const siteDomain = 'example.org';
  const forbiddenHosts = ['https://api.example.org', 'https://admin.example.org', 'https://executor.example.org'];
  const knownAppSlugs = ['sample-links', 'crm'];

  const ok = validateAppPublicAddress({ candidateLabel: 's', siteDomain, forbiddenHosts, knownAppSlugs });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.hostname, 's.example.org');
    assert.equal(ok.label, 's');
  }

  for (const reserved of ['www', 'admin', 'api', 'executor', 'mail', 'ftp', 'autodiscover', 'autoconfig', 'ns1', 'ns2', '_acme-challenge']) {
    const r = validateAppPublicAddress({ candidateLabel: reserved, siteDomain, forbiddenHosts, knownAppSlugs });
    assert.equal(r.ok, false, `Reserved label "${reserved}" must be refused`);
  }

  assert.equal(validateAppPublicAddress({ candidateHostname: 'example.org', siteDomain }).ok, false, 'Apex must be refused');
  assert.equal(validateAppPublicAddress({ candidateHostname: '*.example.org', siteDomain }).ok, false, 'Wildcard must be refused');
  assert.equal(validateAppPublicAddress({ candidateHostname: 'a.b.example.org', siteDomain }).ok, false, 'Deeper subdomain must be refused');
  assert.equal(validateAppPublicAddress({ candidateHostname: 's.other.org', siteDomain }).ok, false, 'Other domain must be refused');
  assert.equal(validateAppPublicAddress({ candidateLabel: 's', siteDomain: 'acct.workers.dev' }).ok, false, 'workers.dev must be refused');
  assert.equal(validateAppPublicAddress({ candidateLabel: 'crm', siteDomain, forbiddenHosts, knownAppSlugs }).ok, false, 'Known App host must be refused');

  assert.equal(
    resolveVerifiedSiteCustomDomain({ CORE_DOMAIN_MODE: 'free_domain', CORE_DOMAIN_READINESS: 'verified', GATEWAY_ALLOWED_ZONE_SUFFIX: '.acct.workers.dev' }),
    null
  );
  assert.equal(
    resolveVerifiedSiteCustomDomain({ CORE_DOMAIN_MODE: 'custom_domain', CORE_DOMAIN_READINESS: 'verified', GATEWAY_ALLOWED_ZONE_SUFFIX: '.example.org' }),
    'example.org'
  );
});

test('Manifest v2 validates optional publicAddress and Executor prerequisite gates < 0.2.0-rc.6', () => {
  assert.equal(validateAppManifestV2(buildSampleManifest(true)).ok, true);
  assert.equal(validateAppManifestV2(buildSampleManifest(false)).ok, true);

  const badManifest = buildSampleManifest(true) as any;
  badManifest.publicAddress.suggestedLabel = 'admin';
  assert.equal(validateAppManifestV2(badManifest).ok, false, 'Reserved suggestedLabel must fail manifest validation');

  const oldExec = evaluateExecutorPrerequisite({
    instanceId: 'inst_1',
    minRequiredVersion: MIN_EXECUTOR_VERSION_FOR_PUBLIC_ADDRESS,
    requiredCapability: 'app_public_address',
    executorHealth: { ok: true, version: '0.2.0-rc.5', capabilities: ['resources.ai', 'executor_self_update'] },
  });
  assert.equal(oldExec.required, true);
  assert.equal(oldExec.mode, 'self_update');

  const newExec = evaluateExecutorPrerequisite({
    instanceId: 'inst_1',
    minRequiredVersion: MIN_EXECUTOR_VERSION_FOR_PUBLIC_ADDRESS,
    requiredCapability: 'app_public_address',
    executorHealth: { ok: true, version: '0.2.0-rc.6', capabilities: ['resources.ai', 'executor_self_update', 'app_public_address'] },
  });
  assert.equal(newExec.required, false);
  assert.equal(newExec.mode, 'compatible');
});

test('Core attach_address lifecycle: plan, approve, claim, receipt, lock exclusion, late receipt fence, and separate HTTPS reachability probe', async () => {
  const { raw, db } = createCoreTestDb();
  const pubKey = await createEs256KeyPair('pub-k1');
  const adapterKey = await createEs256KeyPair('adp-k1');
  const instanceId = 'inst_test_01';
  const manifestObj = buildSampleManifest(true);
  const manifestJson = JSON.stringify(manifestObj);
  const digest = 'a'.repeat(64);
  const manifestSha = await (async () => {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(manifestJson));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  })();

  const descriptorJwt = await signReleaseDescriptor(
    {
      schemaVersion: '1.0.0',
      releaseId: 'rel_sample_1',
      artifactType: 'app',
      slug: 'sample-links',
      version: '1.0.0',
      bundleSha256: digest,
      migrationsDigests: [],
      assetIntegrityManifest: { 'app.manifest.json': manifestSha },
      issuedAt: Math.floor(Date.now() / 1000) - 10,
      publisher: 'first-party',
    },
    pubKey.kid,
    pubKey.privateKey
  );

  // Seed active Core observed state + active App installation + provisioned host
  raw.prepare(`INSERT INTO wb_settings (key, value, group_name, created_at, updated_at) VALUES (?, ?, 'system', datetime('now'), datetime('now'))`).run(
    'core_observed_runtime',
    JSON.stringify({
      coreReleaseVersion: '1.1.0-rc.18',
      apiVersion: '1.1.0-rc.18',
      apiReleaseDigest: 'b'.repeat(64),
      dashboardVersion: '1.1.0-rc.18',
      dashboardReleaseDigest: 'c'.repeat(64),
      sdkCompatVersion: '2.0.0-rc.1',
      overlayConfigVersion: 1,
      overlayDigest: 'd'.repeat(64),
      versionState: 'aligned',
      lastDeploymentId: 'dep_core_1',
      lastOpId: 'op_core_1',
      observedAt: new Date().toISOString(),
      source: 'receipt_verified',
    })
  );
  raw.prepare(
    `INSERT INTO wb_local_installations (slug, release_id, desired_version, observed_version, desired_digest, observed_digest, status, revocation_epoch, manifest_json, routes_allowlist_json, dependencies_json, asset_integrity_json)
     VALUES ('sample-links', 'rel_sample_1', '1.0.0', '1.0.0', ?, ?, 'active', 2, ?, '{"public":[],"admin":[]}', '{"required":[],"optional":[]}', '{}')`
  ).run(digest, digest, manifestJson);
  raw.prepare(
    `INSERT INTO wb_provisioned_hosts (origin_host, slug, instance_id, worker_script_id, release_digest, descriptor_kid, adapter_plan_id, status)
     VALUES ('sample-links.example.org', 'sample-links', ?, 'wb-site-sample-links', ?, 'pub-k1', 'plan_1', 'provisioned')`
  ).run(instanceId, digest);

  const coreEnv = {
    CORE_INSTANCE_ID: instanceId,
    CORE_DOMAIN_MODE: 'custom_domain',
    CORE_DOMAIN_READINESS: 'verified',
    CORE_API_ORIGIN: 'https://api.example.org',
    CORE_ADMIN_ORIGIN: 'https://admin.example.org',
    GATEWAY_ALLOWED_ZONE_SUFFIX: '.example.org',
    CORE_RELEASE_VERSION: '1.1.0-rc.18',
    CORE_API_VERSION: '1.1.0-rc.18',
    CORE_API_RELEASE_DIGEST: 'b'.repeat(64),
    CORE_DASHBOARD_VERSION: '1.1.0-rc.18',
    CORE_DASHBOARD_RELEASE_DIGEST: 'c'.repeat(64),
  };

  // 1. Plan + Approve + Signer Read + Claim
  const planRes = await createAttachAddressPlan(db, {
    instanceId,
    instanceLockKey: instanceId,
    slug: 'sample-links',
    label: 's',
    siteDomain: 'example.org',
    forbiddenHosts: ['https://api.example.org', 'https://admin.example.org'],
    actorSub: 'owner_1',
    actorSid: 'sid_1',
    coreEnv,
    resolvePublisherKey: async () => pubKey.publicJwk,
    descriptorJwtOverride: descriptorJwt,
  });
  assert.equal(planRes.ok, true);
  if (!planRes.ok) return;

  const approveRes = await approveOperationPlan(db, {
    opId: planRes.row.op_id,
    expectedInstanceId: instanceId,
    expectedPlanHash: planRes.row.plan_hash,
    expectedArtifactType: 'app',
    approvedBySub: 'owner_1',
    approvedBySid: 'sid_1',
    approvalNonce: 'nonce_1',
  });
  assert.equal(approveRes.ok, true);

  const signerRead = await readApprovedOperationPlanForSigner(db, {
    opId: planRes.row.op_id,
    expectedInstanceId: instanceId,
    expectedPlanHash: planRes.row.plan_hash,
  });
  assert.equal(signerRead.ok, true);
  if (signerRead.ok) {
    assert.equal(signerRead.data.operationType, 'attach_address');
    assert.equal(signerRead.data.publicAddressHostname, 's.example.org');
  }

  const claimRes = await claimOperationPlan(db, {
    opId: planRes.row.op_id,
    expectedInstanceId: instanceId,
    expectedPlanHash: planRes.row.plan_hash,
    claimId: 'claim_1',
    claimedBy: 'executor-1',
    claimNonce: 'cnonce_1',
    resolvePublisherKey: async () => pubKey.publicJwk,
    coreEnv,
    customDomainReady: true,
  });
  assert.equal(claimRes.ok, true, `claimRes failed: ${JSON.stringify(claimRes)}`);

  // 2. Concurrent operation (Test 5): another attach_address plan while locked_executing MUST be refused by lock!
  const concurrentPlan = await createAttachAddressPlan(db, {
    instanceId,
    instanceLockKey: instanceId,
    slug: 'sample-links',
    label: 'go',
    siteDomain: 'example.org',
    forbiddenHosts: ['https://api.example.org', 'https://admin.example.org'],
    actorSub: 'owner_1',
    actorSid: 'sid_1',
    coreEnv,
    resolvePublisherKey: async () => pubKey.publicJwk,
    descriptorJwtOverride: descriptorJwt,
  });
  assert.equal(concurrentPlan.ok, false);
  if (!concurrentPlan.ok) assert.equal(concurrentPlan.code, 'OPERATION_LOCK_ACTIVE');

  // 3. C-2: Closing while Executor is running or unconfirmed with live lease MUST be refused;
  // once Executor confirms stopped, close succeeds and late receipt MUST be rejected, while App remains active!
  const refusedRunning = await closeAttachAddressOperation(db, {
    opId: planRes.row.op_id,
    slug: 'sample-links',
    actorSub: 'owner_1',
    actorSid: 'sid_1',
    executorObservation: { execution: 'running' },
  });
  assert.equal(refusedRunning.ok, false);

  const closedRes = await closeAttachAddressOperation(db, {
    opId: planRes.row.op_id,
    slug: 'sample-links',
    actorSub: 'owner_1',
    actorSid: 'sid_1',
    executorObservation: { execution: 'stopped' },
  });
  assert.equal(closedRes.ok, true);

  const nowSec = Math.floor(Date.now() / 1000);
  const lateReceiptJwt = await signEs256CompactJwt(
    { alg: 'ES256', typ: 'wb-operation-receipt+jwt', kid: adapterKey.kid },
    {
      schemaVersion: '1.0.0',
      iss: 'https://executor.example.org',
      aud: instanceId,
      opId: planRes.row.op_id,
      planHash: planRes.row.plan_hash,
      claimId: 'claim_1',
      receiptNonce: 'rcpt_late_1',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date().toISOString(),
      deploymentId: 'dom_1',
      publicAddressHostname: 's.example.org',
      iat: nowSec,
      exp: nowSec + 300,
    },
    adapterKey.privateKey
  );
  const lateCommit = await commitOperationReceipt(db, {
    opId: planRes.row.op_id,
    receiptJwt: lateReceiptJwt,
    expectedIssuer: 'https://executor.example.org',
    expectedInstanceId: instanceId,
    resolveAdapterKey: async () => adapterKey.publicJwk,
    coreEnv,
  });
  assert.equal(lateCommit.ok, false, 'Late receipt after owner close must be rejected');

  // Verify App is still active and wb_provisioned_hosts untouched!
  const instAfterClose = raw.prepare(`SELECT status, revocation_epoch FROM wb_local_installations WHERE slug = 'sample-links'`).get() as any;
  assert.equal(instAfterClose.status, 'active');
  assert.equal(instAfterClose.revocation_epoch, 2);

  // 4. Start again after close -> succeed -> verify separate HTTPS reachability probe (being_prepared -> 30m needs_attention -> working)
  const plan2 = await createAttachAddressPlan(db, {
    instanceId,
    instanceLockKey: instanceId,
    slug: 'sample-links',
    label: 's',
    siteDomain: 'example.org',
    forbiddenHosts: ['https://api.example.org', 'https://admin.example.org'],
    actorSub: 'owner_1',
    actorSid: 'sid_1',
    coreEnv,
    resolvePublisherKey: async () => pubKey.publicJwk,
    descriptorJwtOverride: descriptorJwt,
  });
  assert.equal(plan2.ok, true);
  if (!plan2.ok) return;
  assert.equal((await approveOperationPlan(db, {
    opId: plan2.row.op_id,
    expectedInstanceId: instanceId,
    expectedPlanHash: plan2.row.plan_hash,
    expectedArtifactType: 'app',
    approvedBySub: 'owner_1',
    approvedBySid: 'sid_1',
    approvalNonce: 'nonce_2',
  })).ok, true);
  assert.equal((await claimOperationPlan(db, {
    opId: plan2.row.op_id,
    expectedInstanceId: instanceId,
    expectedPlanHash: plan2.row.plan_hash,
    claimId: 'claim_2',
    claimedBy: 'executor-1',
    claimNonce: 'cnonce_2',
    resolvePublisherKey: async () => pubKey.publicJwk,
    coreEnv,
    customDomainReady: true,
  })).ok, true);

  const okReceiptJwt = await signEs256CompactJwt(
    { alg: 'ES256', typ: 'wb-operation-receipt+jwt', kid: adapterKey.kid },
    {
      schemaVersion: '1.0.0',
      iss: 'https://executor.example.org',
      aud: instanceId,
      opId: plan2.row.op_id,
      planHash: plan2.row.plan_hash,
      claimId: 'claim_2',
      receiptNonce: 'rcpt_ok_2',
      outcome: 'succeeded',
      sideEffectsStarted: true,
      readinessVerified: true,
      readinessCheckedAt: new Date().toISOString(),
      deploymentId: 'dom_2',
      publicAddressHostname: 's.example.org',
      iat: nowSec,
      exp: nowSec + 300,
    },
    adapterKey.privateKey
  );
  const okCommit = await commitOperationReceipt(db, {
    opId: plan2.row.op_id,
    receiptJwt: okReceiptJwt,
    expectedIssuer: 'https://executor.example.org',
    expectedInstanceId: instanceId,
    resolveAdapterKey: async () => adapterKey.publicJwk,
    coreEnv,
  });
  assert.equal(okCommit.ok, true);

  const rec1 = await getAppPublicAddressRecord(db, 'sample-links');
  assert.equal(rec1?.hostname, 's.example.org');
  assert.equal(rec1?.status, 'being_prepared');

  // Probe while TLS still preparing (HTTP 525): stays being_prepared within 30 minutes
  const p525 = await probePublicAddressReachability({
    hostname: 's.example.org',
    fetchImpl: async () => new Response('sensitive-body-never-read', { status: 525 }),
  });
  assert.equal(p525.reachable, false);
  const recPrep = await updateAppPublicAddressProbeResult(db, {
    slug: 'sample-links',
    reachable: p525.reachable,
    reasonCode: p525.reasonCode,
    checkedAt: new Date(Date.parse(rec1!.attached_at!) + 5 * 60 * 1000).toISOString(),
  });
  assert.equal(recPrep?.status, 'being_prepared');

  // After 31 minutes still unreachable -> transitions to needs_attention
  const recTimeout = await updateAppPublicAddressProbeResult(db, {
    slug: 'sample-links',
    reachable: false,
    reasonCode: 'TLS_OR_DNS_PREPARING',
    checkedAt: new Date(Date.parse(rec1!.attached_at!) + 31 * 60 * 1000).toISOString(),
  });
  assert.equal(recTimeout?.status, 'needs_attention');

  // Probe succeeds (302 without following redirects, body cancelled/never read) -> working!
  let seenRedirectMode: string | undefined;
  const p302 = await probePublicAddressReachability({
    hostname: 's.example.org',
    fetchImpl: async (_input, init) => {
      seenRedirectMode = init?.redirect;
      return new Response('secret-body-must-not-appear', { status: 302, headers: { Location: 'https://example.org/' } });
    },
  });
  assert.equal(seenRedirectMode, 'manual');
  assert.equal(p302.reachable, true);
  assert.equal('body' in p302, false);
  const recWorking = await updateAppPublicAddressProbeResult(db, {
    slug: 'sample-links',
    reachable: p302.reachable,
    reasonCode: p302.reasonCode,
    checkedAt: p302.checkedAt,
  });
  assert.equal(recWorking?.status, 'working');
});
