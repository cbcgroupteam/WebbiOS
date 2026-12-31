import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sign } from 'hono/jwt';

import appsApp from '../routes/admin/apps';
import updatesApp from '../routes/admin/updates';
import { generateEs256KeyPair } from '../foundation/delegation-jwt';
import { signReleaseDescriptor } from '../foundation/manifest-validator';
import {
  approveOperationPlan,
  canonicalJsonSerialize,
  claimOperationPlan,
  commitOperationReceipt,
  createOperationPlan,
  disableLocalInstallationGuarded,
  enableLocalInstallationGuarded,
  resolveInstanceBindingSnapshot,
  signOperationReceipt,
  uninstallLocalInstallationGuarded,
} from '../foundation/registry-repo';
import { computeLifecycleView, resolveRecoveryOperation } from '../foundation/recovery-engine';
import type { Env } from '../bindings';

const MIGRATION_0017_PATH = path.resolve(process.cwd(), 'migrations/0017_foundation_registry.sql');
const MIGRATION_0018_PATH = path.resolve(process.cwd(), 'migrations/0018_keys_and_replay.sql');
const JWT_SECRET = 'b6-return-test-secret-minimum-32-chars!!';
const INSTANCE_ID = 'inst-b6-return-01';
const EXECUTOR_ISSUER = 'https://executor.example.org';
const D_OLD = '1'.repeat(64);
const D_NEW = '2'.repeat(64);
const D_B = '3'.repeat(64);
const D_CORE_API_OLD = '4'.repeat(64);
const D_CORE_DASH_OLD = '5'.repeat(64);
const D_CORE_API_NEW = '6'.repeat(64);
const D_CORE_DASH_NEW = '7'.repeat(64);
const D_OVERLAY_OLD = '8'.repeat(64);

function createSqliteD1() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');
  const migDir = fs.existsSync(path.resolve(process.cwd(), 'migrations'))
    ? path.resolve(process.cwd(), 'migrations')
    : path.resolve(process.cwd(), 'apps/api/migrations');
  for (const f of fs.readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
    raw.exec(fs.readFileSync(path.join(migDir, f), 'utf8'));
  }
  const now = new Date().toISOString();
  const futureExp = new Date(Date.now() + 3600_000).toISOString();
  raw.exec(`
    INSERT OR IGNORE INTO wb_roles (id, name, slug, is_system) VALUES ('role_owner', 'Owner', 'owner', 1);
    INSERT OR IGNORE INTO wb_permissions (id, name, slug, group_name) VALUES ('p_se', 'Settings Edit', 'settings:edit', 'settings'), ('p_sv', 'Settings View', 'settings:view', 'settings'), ('p_am', 'Apps Manage', 'apps:manage', 'apps');
    INSERT OR IGNORE INTO wb_role_permissions (role_id, permission_id) VALUES ('role_owner', 'p_se'), ('role_owner', 'p_sv'), ('role_owner', 'p_am');
    INSERT OR IGNORE INTO wb_users (id, email, password_hash, first_name, role_id, status) VALUES ('usr_owner', 'owner@example.test', 'x', 'Owner', 'role_owner', 'active');
    INSERT OR IGNORE INTO wb_sessions (id, user_id, refresh_token, expires_at) VALUES ('sid_1', 'usr_owner', 'rt_1', '${futureExp}');
  `);
  const wrap = (sql: string, args: unknown[] = []): D1PreparedStatement => ({
    bind: (...v: unknown[]) => wrap(sql, v.map((x) => (x === undefined ? null : x))),
    first: async <T = Record<string, unknown>>() => ((raw.prepare(sql).get(...(args as any[])) ?? null) as T | null),
    all: async <T = Record<string, unknown>>() => ({
      results: raw.prepare(sql).all(...(args as any[])) as T[],
      success: true,
      meta: {} as any,
    }),
    run: async () => {
      const r = raw.prepare(sql).run(...(args as any[]));
      return { success: true, results: [], meta: { changes: Number(r.changes ?? 0) } as any };
    },
    raw: async () => {
      const rows = raw.prepare(sql).all(...(args as any[])) as Array<Record<string, unknown>>;
      return rows.map((r) => Object.values(r));
    },
  });
  const db = {
    prepare: (s: string) => wrap(s),
    batch: async (stmts: D1PreparedStatement[]) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    exec: async (s: string) => {
      raw.exec(s);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;
  return { raw, db, now };
}

test('[B.6] One failed App in recovery_required does NOT block Core update, Executor upgrade, or App B disable/enable/uninstall; Core recovery_required still blocks Apps', async () => {
  const { raw, db, now } = createSqliteD1();
  const pubKp = await generateEs256KeyPair('pub-k1');
  const lockKey = `instance:${INSTANCE_ID}`;

  // Seed App A in recovery_required with an active journal row in recovery_required + intact host
  raw
    .prepare(
      `INSERT INTO wb_local_installations
        (slug, release_id, status, desired_version, desired_digest, observed_version, observed_digest, manifest_json, revocation_epoch, created_at, updated_at)
       VALUES ('app-a', 'rel_appa_1', 'recovery_required', '1.0.1', ?1, '1.0.0', ?2, '{"compatibility":{"core":">=1.0.0-rc.1 <2.0.0"}}', 2, ?3, ?3)`
    )
    .run(D_NEW, D_OLD, now);
  raw
    .prepare(
      `INSERT INTO wb_provisioned_hosts
        (slug, instance_id, origin_host, worker_script_id, release_digest, descriptor_kid, adapter_plan_id, status, provisioned_at)
       VALUES ('app-a', ?1, 'app-a.example.test', 'wb-app-a', ?2, 'pub-k1', 'ap_a1', 'provisioned', ?3)`
    )
    .run(INSTANCE_ID, D_OLD, now);
  raw
    .prepare(
      `INSERT INTO wb_operation_journal
        (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
       VALUES ('op_appa_rec', ?1, 'update', 'app-a', ?2, 'recovery_required', '{}', ?3, ?3)`
    )
    .run(lockKey, D_NEW, now);

  // Seed App B active + provisioned host
  raw
    .prepare(
      `INSERT INTO wb_local_installations
        (slug, release_id, status, desired_version, desired_digest, observed_version, observed_digest, manifest_json, revocation_epoch, created_at, updated_at)
       VALUES ('app-b', 'rel_appb_1', 'active', '1.0.0', ?1, '1.0.0', ?1, '{}', 1, ?2, ?2)`
    )
    .run(D_B, now);
  raw
    .prepare(
      `INSERT INTO wb_provisioned_hosts
        (slug, instance_id, origin_host, worker_script_id, release_digest, descriptor_kid, adapter_plan_id, status, provisioned_at)
       VALUES ('app-b', ?1, 'app-b.example.test', 'wb-app-b', ?2, 'pub-k1', 'ap_b1', 'provisioned', ?3)`
    )
    .run(INSTANCE_ID, D_B, now);

  // Seed aligned Core state
  raw
    .prepare(`INSERT INTO wb_settings (key, value, group_name) VALUES ('core.runtime.observed', ?1, 'system')`)
    .run(
      JSON.stringify({
        coreReleaseVersion: '1.1.0-rc.15',
        apiVersion: '1.1.0-rc.15',
        apiReleaseDigest: D_CORE_API_OLD,
        dashboardVersion: '1.1.0-rc.15',
        dashboardReleaseDigest: D_CORE_DASH_OLD,
        overlayConfigVersion: 1,
        overlayDigest: D_OVERLAY_OLD,
        versionState: 'aligned',
        observedAt: now,
        source: 'receipt_verified',
      })
    );

  // 1. Disable App B succeeds while App A is in recovery_required (B6-2)
  const disRes = await disableLocalInstallationGuarded(db, {
    slug: 'app-b',
    instanceLockKey: lockKey,
    actorSub: 'usr_owner',
    actorSid: 'sid_1',
    auditId: 'aud_dis_b',
  });
  assert.equal(disRes.ok, true, `Disable App B must succeed: ${JSON.stringify(disRes)}`);

  // 2. Enable App B succeeds while App A is in recovery_required (B6-2)
  const enRes = await enableLocalInstallationGuarded(db, {
    slug: 'app-b',
    instanceLockKey: lockKey,
    expectedInstanceId: INSTANCE_ID,
    actorSub: 'usr_owner',
    actorSid: 'sid_1',
    auditId: 'aud_en_b',
  });
  assert.equal(enRes.ok, true, `Enable App B must succeed: ${JSON.stringify(enRes)}`);

  // 3. Uninstall App B succeeds while App A is in recovery_required (B6-2)
  const unRes = await uninstallLocalInstallationGuarded(db, {
    slug: 'app-b',
    instanceLockKey: lockKey,
    actorSub: 'usr_owner',
    actorSid: 'sid_1',
    auditId: 'aud_un_b',
  });
  assert.equal(unRes.ok, true, `Uninstall App B must succeed: ${JSON.stringify(unRes)}`);

  // 4. Plan a Core update through real HTTP route POST /plans succeeds while App A is in recovery_required (B6-1)
  const coreDescJwt = await signReleaseDescriptor(
    {
      schemaVersion: '1.0.0',
      releaseId: 'rel_core_rc16',
      artifactType: 'core',
      slug: 'webbios-core',
      version: '1.1.0-rc.16',
      bundleSha256: D_CORE_API_NEW,
      migrationsDigests: [],
      assetIntegrityManifest: {
        'apps/api/dist/index.js': D_CORE_API_NEW,
        'apps/dashboard/dist/index.html': D_CORE_DASH_NEW,
      },
      rollbackCompatibleFrom: ['1.1.0-rc.15'],
      issuedAt: Math.floor(Date.now() / 1000),
      publisher: 'first-party',
    },
    'pub-k1',
    pubKp.privateKey
  );
  const humanJwt = await sign(
    { id: 'usr_owner', sub: 'usr_owner', sid: 'sid_1', role: 'owner', permissions: ['*'], exp: Math.floor(Date.now() / 1000) + 3600 },
    JWT_SECRET,
    'HS256'
  );
  const env: Partial<Env> = {
    DB: db,
    JWT_SECRET,
    CORE_INSTANCE_ID: INSTANCE_ID,
    CORE_ADMIN_ORIGIN: 'https://admin.example.test',
    CORE_API_ORIGIN: 'https://api.example.test',
    CORE_RELEASE_VERSION: '1.1.0-rc.15',
    CORE_API_VERSION: '1.1.0-rc.15',
    CORE_API_RELEASE_DIGEST: D_CORE_API_OLD,
    CORE_DASHBOARD_VERSION: '1.1.0-rc.15',
    CORE_DASHBOARD_RELEASE_DIGEST: D_CORE_DASH_OLD,
    CORE_OVERLAY_CONFIG_VERSION: '1',
    CORE_OVERLAY_DIGEST: D_OVERLAY_OLD,
    RELEASE_PUBLISHER_JWKS_JSON: JSON.stringify({ keys: [{ ...pubKp.publicJwk, kid: 'pub-k1', alg: 'ES256', use: 'sig' }] }),
    EXECUTOR_DISPATCH_URL: 'https://executor.example.org/v1/dispatch/approved',
    EXECUTOR_DISPATCH_TOKEN: 'exec_tok_test_123456',
  };

  const planResp = await updatesApp.request(
    'https://api.example.test/plans',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${humanJwt}`,
        Origin: 'https://admin.example.test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ signedDescriptorJwt: coreDescJwt }),
    },
    env as Env
  );
  assert.equal(planResp.status, 201, `Core plan HTTP route must succeed (got ${planResp.status}: ${await planResp.clone().text()})`);

  // 5. Executor prerequisite-upgrade route is NOT blocked by App A in recovery_required (B6-1)
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (u: RequestInfo | URL) => {
    const s = String(u);
    if (s.includes('/v1/self-update')) {
      return new Response(JSON.stringify({ success: true, upgraded: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  }) as typeof fetch;
  try {
    const execResp = await updatesApp.request(
      'https://api.example.test/executor/prerequisite-upgrade',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${humanJwt}`,
          Origin: 'https://admin.example.test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          signedDescriptorJwt: coreDescJwt,
          signedDeployIndexJwt: 'hdr.pay.sig',
          artifactBaseUrl: 'https://releases.example.org/core/webbios-executor/0.2.0',
          targetVersion: '0.2.0',
        }),
      },
      env as Env
    );
    assert.notEqual(execResp.status, 409, `Executor upgrade must NOT be blocked with 409 by App A recovery_required`);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 6. App A row and provisioned host remained 100% UNCHANGED after every operation!
  const appARow = raw.prepare(`SELECT status, observed_version, observed_digest FROM wb_local_installations WHERE slug = 'app-a'`).get() as any;
  const appAHost = raw.prepare(`SELECT status, release_digest FROM wb_provisioned_hosts WHERE slug = 'app-a'`).get() as any;
  assert.equal(appARow.status, 'recovery_required');
  assert.equal(appARow.observed_version, '1.0.0');
  assert.equal(appARow.observed_digest, D_OLD);
  assert.equal(appAHost.status, 'provisioned');
  assert.equal(appAHost.release_digest, D_OLD);

  // 7. Conversely, a Core operation in recovery_required STILL blocks Apps!
  raw
    .prepare(
      `INSERT INTO wb_operation_journal
        (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
       VALUES ('op_core_rec', ?1, 'core_update', 'webbios-core', ?2, 'recovery_required', '{}', ?3, ?3)`
    )
    .run(lockKey, D_CORE_API_NEW, now);
  raw
    .prepare(`UPDATE wb_local_installations SET status = 'active' WHERE slug = 'app-b'`)
    .run();
  const blockedByCore = await disableLocalInstallationGuarded(db, {
    slug: 'app-b',
    instanceLockKey: lockKey,
    actorSub: 'usr_owner',
    actorSid: 'sid_1',
    auditId: 'aud_dis_b_blocked',
  });
  assert.equal(blockedByCore.ok, false);
  assert.equal(blockedByCore.status, 409);
  assert.equal(blockedByCore.code, 'INSTANCE_RECOVERY_REQUIRED');
});

test('[5.5 & 5.6] Core commitOperationReceipt handles signed returned proof atomically (RETURNED_TO_PREVIOUS + audit log) and recovery-engine offers & resolves return_previous', async () => {
  const { raw, db, now } = createSqliteD1();
  const pubKp = await generateEs256KeyPair('pub-ret');
  const adapterKp = await generateEs256KeyPair('adp-ret');
  const lockKey = `instance:${INSTANCE_ID}`;

  // Seed aligned Core state + active App before update
  raw
    .prepare(`INSERT INTO wb_settings (key, value, group_name) VALUES ('core.runtime.observed', ?1, 'system')`)
    .run(
      JSON.stringify({
        coreReleaseVersion: '1.1.0-rc.15',
        apiVersion: '1.1.0-rc.15',
        apiReleaseDigest: D_CORE_API_OLD,
        dashboardVersion: '1.1.0-rc.15',
        dashboardReleaseDigest: D_CORE_DASH_OLD,
        overlayConfigVersion: 1,
        overlayDigest: D_OVERLAY_OLD,
        versionState: 'aligned',
        observedAt: now,
        source: 'receipt_verified',
      })
    );
  raw
    .prepare(
      `INSERT INTO wb_local_installations
        (slug, release_id, status, desired_version, desired_digest, observed_version, observed_digest, manifest_json, revocation_epoch, created_at, updated_at)
       VALUES ('ai-content', 'rel_aic_7', 'active', '1.0.0-rc.7', ?1, '1.0.0-rc.7', ?1, '{"compatibility":{"core":">=1.0.0 <2.0.0"}}', 1, ?2, ?2)`
    )
    .run(D_OLD, now);
  raw
    .prepare(
      `INSERT INTO wb_provisioned_hosts
        (slug, instance_id, origin_host, worker_script_id, release_digest, descriptor_kid, adapter_plan_id, status, provisioned_at)
       VALUES ('ai-content', ?1, 'ai-content.example.test', 'wb-ai-content', ?2, 'pub-ret', 'ap_aic1', 'provisioned', ?3)`
    )
    .run(INSTANCE_ID, D_OLD, now);

  const appManifestJson = JSON.stringify({
    schemaVersion: '2.0.0',
    identity: {
      slug: 'ai-content',
      name: 'AI Content',
      version: '1.0.0-rc.8',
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
      workerEntry: 'dist/index.js',
      transportCapabilities: ['https-custom-domain'],
      readinessPath: '/_internal/ready',
      routes: {
        public: [],
        admin: [{ method: 'GET', path: '/v1/articles', requiredScopes: ['ai-content.articles.read'] }],
      },
    },
    permissions: [{ slug: 'ai-content.articles.read', description: 'Read articles' }],
    capabilities: ['inter-app.broker'],
    menus: [{ id: 'ai-content-home', labelKey: 'ai-content.menu.home', route: '/apps/ai-content', icon: 'Box' }],
    resources: { d1: null, r2: [], kv: [], queues: [] },
    migrations: { engine: 'd1-sqlite', ordered: [] },
    lifecycle: {
      disablePolicy: 'block-traffic',
      uninstallDataPolicy: 'retain',
      readinessPath: '/_internal/ready',
    },
    exports: [],
  });
  const appManifestSha = await (await import('../utils/crypto')).sha256Hex(appManifestJson);
  const appDescJwt = await signReleaseDescriptor(
    {
      schemaVersion: '1.0.0',
      releaseId: 'rel_aic_rc8',
      artifactType: 'app',
      slug: 'ai-content',
      version: '1.0.0-rc.8',
      bundleSha256: D_NEW,
      migrationsDigests: [],
      assetIntegrityManifest: { 'dist/index.js': D_NEW, 'app.manifest.json': appManifestSha },
      rollbackCompatibleFrom: ['1.0.0-rc.7'],
      issuedAt: Math.floor(Date.now() / 1000),
      publisher: 'first-party',
    },
    'pub-ret',
    pubKp.privateKey
  );

  const planRes = await createOperationPlan(db, {
    schemaVersion: '1.0.0',
    opId: 'op_ret_app_01',
    instanceId: INSTANCE_ID,
    instanceLockKey: lockKey,
    operationType: 'update',
    artifactType: 'app',
    targetSlug: 'ai-content',
    targetReleaseId: 'rel_aic_rc8',
    targetVersion: '1.0.0-rc.8',
    targetDigest: D_NEW,
    manifestSha256: appManifestSha,
    manifestJson: appManifestJson,
    routesAllowlistJson: canonicalJsonSerialize(JSON.parse(appManifestJson).backend.routes),
    dependenciesJson: canonicalJsonSerialize(JSON.parse(appManifestJson).dependencies),
    descriptorJwt: appDescJwt,
    resourceRefs: [],
    targetOriginHost: 'ai-content.example.test',
    expectedStatus: 'active',
    expectedRevocationEpoch: 1,
    expectedObservedVersion: '1.0.0-rc.7',
    expectedObservedDigest: D_OLD,
    quiesceOnDeploy: false,
    createdBySub: 'usr_owner',
    createdBySid: 'sid_1',
    nonce: 'nonce001',
    createdAt: now,
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
  });
  assert.equal(planRes.ok, true);
  if (!planRes.ok) return;

  const appRes = await approveOperationPlan(db, {
    opId: 'op_ret_app_01',
    expectedInstanceId: INSTANCE_ID,
    expectedArtifactType: 'app',
    expectedPlanHash: planRes.planHash,
    approvedBySub: 'usr_owner',
    approvedBySid: 'sid_1',
  });
  assert.equal(appRes.ok, true, `appRes failed: ${JSON.stringify(appRes)}`);

  const claimRes = await claimOperationPlan(db, {
    opId: 'op_ret_app_01',
    expectedInstanceId: INSTANCE_ID,
    expectedPlanHash: planRes.planHash,
    claimId: 'claim_ret_01',
    claimedBy: 'executor-1',
    claimNonce: 'cn_ret_01',
    resolvePublisherKey: async (kid) => (kid === 'pub-ret' ? pubKp.publicJwk : null),
    coreEnv: {
      CORE_INSTANCE_ID: INSTANCE_ID,
      CORE_RELEASE_VERSION: '1.1.0-rc.15',
      CORE_API_VERSION: '1.1.0-rc.15',
      CORE_API_RELEASE_DIGEST: D_CORE_API_OLD,
      CORE_DASHBOARD_VERSION: '1.1.0-rc.15',
      CORE_DASHBOARD_RELEASE_DIGEST: D_CORE_DASH_OLD,
      CORE_OVERLAY_CONFIG_VERSION: '1',
      CORE_OVERLAY_DIGEST: D_OVERLAY_OLD,
    } as Env,
    customDomainReady: true,
    expectedInstanceBinding: resolveInstanceBindingSnapshot({ CORE_INSTANCE_ID: INSTANCE_ID } as Env),
    leaseTtlSeconds: 300,
  });
  assert.equal(claimRes.ok, true, `claimRes failed: ${JSON.stringify(claimRes)}`);

  // 1. Receipt with valid `returned` matching old version & digest -> finishes as `failed` with event `RETURNED_TO_PREVIOUS`, App stays active, audit log written!
  const receiptJwt = await signOperationReceipt(
    {
      schemaVersion: '1.0.0',
      iss: EXECUTOR_ISSUER,
      aud: INSTANCE_ID,
      opId: 'op_ret_app_01',
      planHash: planRes.planHash,
      claimId: 'claim_ret_01',
      receiptNonce: 'rc_ret_01',
      outcome: 'recovery_required',
      sideEffectsStarted: true,
      readinessVerified: true,
      errorCode: 'RETURNED_TO_PREVIOUS',
      errorDetail: 'Returned cleanly to 1.0.0-rc.7',
      returned: {
        previousVersion: '1.0.0-rc.7',
        previousDigest: D_OLD,
        workerVersionId: '11111111-1111-4111-8111-111111111111',
        pagesDeploymentId: null,
        verifiedAt: now,
      },
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
    },
    'adp-ret',
    adapterKp.privateKey
  );

  const commitRes = await commitOperationReceipt(db, {
    opId: 'op_ret_app_01',
    receiptJwt,
    expectedIssuer: EXECUTOR_ISSUER,
    expectedInstanceId: INSTANCE_ID,
    expectedInstanceBinding: resolveInstanceBindingSnapshot({ CORE_INSTANCE_ID: INSTANCE_ID } as Env),
    resolvePublisherKey: async (kid) => (kid === 'pub-ret' ? pubKp.publicJwk : null),
    resolveAdapterKey: async (kid) => (kid === 'adp-ret' ? adapterKp.publicJwk : null),
  });
  assert.equal(commitRes.ok, true);
  if (!commitRes.ok) return;
  assert.equal(commitRes.finalState, 'failed');
  assert.equal(commitRes.detail, 'RETURNED_TO_PREVIOUS');

  const instRow = raw.prepare(`SELECT status, observed_version, observed_digest FROM wb_local_installations WHERE slug = 'ai-content'`).get() as any;
  assert.equal(instRow.status, 'active', '5.5.3: App must stay active on old version after returned receipt');
  assert.equal(instRow.observed_version, '1.0.0-rc.7');
  assert.equal(instRow.observed_digest, D_OLD);
  const hostRow = raw.prepare(`SELECT status FROM wb_provisioned_hosts WHERE slug = 'ai-content'`).get() as any;
  assert.equal(hostRow.status, 'provisioned', '5.5.3: Old App host must stay active');
  const auditRow = raw.prepare(`SELECT user_id, action, resource_id, changes FROM wb_audit_logs WHERE action = 'return_to_previous'`).get() as any;
  assert.ok(auditRow, '5.5.4: Audit log entry must be written with FK ON');
  assert.equal(auditRow.user_id, null, 'R-2: audit log user_id must be NULL for system:executor');
  assert.equal(JSON.parse(auditRow.changes).actor, 'system:executor');
  assert.equal(auditRow.resource_id, 'ai-content');

  // 2. computeLifecycleView marks RETURNED_TO_PREVIOUS as closed + returnedToPrevious: true (NOT an error state!)
  const opRow = raw.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = 'op_ret_app_01'`).get() as any;
  const snap = computeLifecycleView({
    row: opRow,
    envelope: JSON.parse(opRow.steps_json),
    observedCore: {
      coreReleaseVersion: '1.1.0-rc.15',
      apiVersion: '1.1.0-rc.15',
      apiReleaseDigest: D_CORE_API_OLD,
      dashboardVersion: '1.1.0-rc.15',
      dashboardReleaseDigest: D_CORE_DASH_OLD,
      sdkCompatVersion: null,
      overlayConfigVersion: 1,
      overlayDigest: D_OVERLAY_OLD,
      versionState: 'aligned',
      lastDeploymentId: null,
      lastOpId: null,
      observedAt: now,
      source: 'env_fallback',
    },
    liveApiDigest: D_CORE_API_OLD,
    observation: null,
    nowMs: Date.now(),
  });
  assert.equal(snap.view, 'closed');
  assert.equal(snap.returnedToPrevious, true);

  // 3. R-4(a): Actually call resolveRecoveryOperation with action='return_previous' on an App in recovery_app!
  raw
    .prepare(`UPDATE wb_operation_journal SET state = 'recovery_required' WHERE op_id = 'op_ret_app_01'`)
    .run();
  raw
    .prepare(`UPDATE wb_local_installations SET status = 'recovery_required' WHERE slug = 'ai-content'`)
    .run();
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          opId: 'op_ret_app_01',
          planHash: opRow.plan_hash,
          execution: 'stopped',
          chainStatus: 'failed',
          claimId: 'claim_ret_01',
          ledgerRunMatched: true,
          checkedAt: now,
          returnRecord: {
            state: 'failed',
            previousVersion: '1.0.0-rc.7',
            previousDigest: D_OLD,
            previousHasR2Binding: false,
            hasNewWorkerVersionId: true,
            failureCode: null,
            reason: null,
            requestedBy: 'automatic',
          },
          returnEligibility: {
            reserveRemainingOk: true,
            liveDriftDetected: false,
            imageStorageBlocked: false,
          },
          live: { dashboard: { status: 'unknown' } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const resolveRes = await resolveRecoveryOperation(db, {
      CORE_INSTANCE_ID: INSTANCE_ID,
      EXECUTOR_DISPATCH_URL: 'https://executor.example.org/v1/dispatch/approved',
      EXECUTOR_DISPATCH_TOKEN: 'tok_disp_123456',
      RELEASE_PUBLISHER_JWKS_JSON: JSON.stringify({ keys: [{ ...pubKp.publicJwk, kid: 'pub-ret', alg: 'ES256', use: 'sig' }] }),
    } as unknown as Env, {
      instanceId: INSTANCE_ID,
      opId: 'op_ret_app_01',
      expectedPlanHash: opRow.plan_hash,
      expectedView: 'recovery_app',
      action: 'return_previous',
      actorSub: 'usr_owner',
      actorSid: 'sid_1',
    });
    assert.equal(resolveRes.ok, true, `R-4(a): resolveRecoveryOperation(return_previous) must succeed, got: ${JSON.stringify(resolveRes)}`);
    if (resolveRes.ok) {
      assert.ok(resolveRes.returnPlan?.opId);
      assert.equal(resolveRes.returnPlan?.sourceOpId, 'op_ret_app_01');
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});
