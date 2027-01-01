import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import workspaceApp, { classifyWorkspaceActionRisk } from '../routes/admin/workspace';
import permissionsApp from '../routes/admin/permissions';
import { generateEs256KeyPair } from '../foundation/delegation-jwt';
import { signReleaseDescriptor } from '../foundation/manifest-validator';
import {
  approveOperationPlan,
  canonicalJsonSerialize,
  claimOperationPlan,
  commitOperationReceipt,
  createOperationPlan,
  signOperationReceipt,
  signOperatorAdapterPlan,
} from '../foundation/registry-repo';
import { sha256Hex } from '../utils/crypto';

const MIGRATION_0017_PATH = path.resolve(process.cwd(), 'migrations/0017_foundation_registry.sql');
const MIGRATION_0018_PATH = path.resolve(process.cwd(), 'migrations/0018_keys_and_replay.sql');

function createSqliteD1(): { db: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE wb_roles (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE);
    CREATE TABLE wb_users (id TEXT PRIMARY KEY, status TEXT NOT NULL, role_id TEXT);
    CREATE TABLE wb_permissions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      group_name TEXT NOT NULL,
      description TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      translations TEXT DEFAULT '{}',
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE wb_role_permissions (role_id TEXT NOT NULL, permission_id TEXT NOT NULL, PRIMARY KEY (role_id, permission_id));
    CREATE TABLE wb_user_permissions (user_id TEXT NOT NULL, permission_id TEXT NOT NULL, PRIMARY KEY (user_id, permission_id));
    CREATE TABLE wb_local_installations (
      slug TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      desired_version TEXT NOT NULL,
      observed_version TEXT,
      desired_digest TEXT NOT NULL,
      observed_digest TEXT,
      manifest_json TEXT NOT NULL
    );
    CREATE TABLE wb_provisioned_hosts (
      slug TEXT PRIMARY KEY,
      instance_id TEXT NOT NULL,
      status TEXT NOT NULL
    );
  `);

  const wrap = (sql: string, bound: unknown[] = []) => ({
    bind(...args: unknown[]) {
      return wrap(sql, args);
    },
    async first<T = Record<string, unknown>>() {
      const row = sqlite.prepare(sql).get(...(bound as never[]));
      return (row ?? null) as T | null;
    },
    async all<T = Record<string, unknown>>() {
      const results = sqlite.prepare(sql).all(...(bound as never[])) as T[];
      return { success: true, results, meta: { changes: 0 } };
    },
    async raw() {
      const results = sqlite.prepare(sql).all(...(bound as never[])) as Array<Record<string, unknown>>;
      return results.map((r) => Object.values(r));
    },
    async run() {
      const res = sqlite.prepare(sql).run(...(bound as never[]));
      return { success: true, results: [], meta: { changes: Number(res.changes ?? 0) } };
    },
  });

  const db = {
    prepare(sql: string) {
      return wrap(sql);
    },
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  } as unknown as D1Database;

  return { db, sqlite };
}

test('[CAPABILITIES] aiBlocked true or wrong type always fails closed', () => {
  const blockedTrue = classifyWorkspaceActionRisk({
    method: 'POST',
    risk: 'write_low',
    aiBlocked: true,
  });
  assert.equal(blockedTrue.aiBlocked, true);
  assert.equal(blockedTrue.aiExecutionAllowed, false);
  assert.equal(blockedTrue.requiresHumanApproval, true);

  for (const badVal of ['false', 0, {}, [], null]) {
    const blockedWrongType = classifyWorkspaceActionRisk({
      method: 'GET',
      risk: 'read_only',
      aiReadable: true,
      aiBlocked: badVal,
    });
    assert.equal(blockedWrongType.aiBlocked, true, `Expected aiBlocked=true for ${JSON.stringify(badVal)}`);
    assert.equal(blockedWrongType.aiExecutionAllowed, false);
  }

  const allowedRead = classifyWorkspaceActionRisk({
    method: 'GET',
    risk: 'read_only',
    aiReadable: true,
    aiBlocked: false,
  });
  assert.equal(Boolean(allowedRead.aiBlocked), false);
  assert.equal(allowedRead.aiExecutionAllowed, true);
});

test('[G11 & B12] Real commitOperationReceipt upserts permissions keeping id/slug/grants, hides dropped permissions without deleting/revoking, handles invalid legacy JSON translations, and is idempotent on repeat', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec(`
    CREATE TABLE wb_roles (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, description TEXT, is_system INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE wb_users (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active', role_id TEXT NOT NULL REFERENCES wb_roles(id));
    CREATE TABLE wb_permissions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      group_name TEXT NOT NULL,
      description TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      translations TEXT DEFAULT '{}'
    );
    CREATE TABLE wb_role_permissions (role_id TEXT NOT NULL, permission_id TEXT NOT NULL, PRIMARY KEY (role_id, permission_id));
    CREATE TABLE wb_user_permissions (user_id TEXT NOT NULL, permission_id TEXT NOT NULL, PRIMARY KEY (user_id, permission_id));
    CREATE TABLE wb_menus (
      id TEXT PRIMARY KEY NOT NULL,
      parent_id TEXT,
      label TEXT NOT NULL,
      icon TEXT,
      path TEXT,
      app_slug TEXT,
      sort_order INTEGER DEFAULT 0,
      position INTEGER NOT NULL DEFAULT 0,
      is_visible INTEGER DEFAULT 1,
      is_system INTEGER NOT NULL DEFAULT 0,
      is_category INTEGER NOT NULL DEFAULT 0,
      translations TEXT DEFAULT '{}',
      permission_slug TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_audit_logs (id TEXT PRIMARY KEY, user_id TEXT, api_key_id TEXT, action TEXT NOT NULL, resource TEXT NOT NULL, resource_id TEXT, details TEXT, ip_address TEXT, user_agent TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE wb_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE wb_media (id TEXT PRIMARY KEY);
  `);
  const mig0017 = fs.existsSync(MIGRATION_0017_PATH)
    ? MIGRATION_0017_PATH
    : path.resolve(process.cwd(), 'apps/api/migrations/0017_foundation_registry.sql');
  const mig0018 = fs.existsSync(MIGRATION_0018_PATH)
    ? MIGRATION_0018_PATH
    : path.resolve(process.cwd(), 'apps/api/migrations/0018_keys_and_replay.sql');
  sqlite.exec(fs.readFileSync(mig0017, 'utf8'));
  sqlite.exec(fs.readFileSync(mig0018, 'utf8'));

  const wrap = (sql: string, bound: unknown[] = []) => ({
    bind(...args: unknown[]) {
      return wrap(sql, args);
    },
    async first<T = Record<string, unknown>>() {
      const row = sqlite.prepare(sql).get(...(bound as never[]));
      return (row ?? null) as T | null;
    },
    async all<T = Record<string, unknown>>() {
      const results = sqlite.prepare(sql).all(...(bound as never[])) as T[];
      return { success: true, results, meta: { changes: 0 } };
    },
    async raw() {
      const results = sqlite.prepare(sql).all(...(bound as never[])) as Array<Record<string, unknown>>;
      return results.map((r) => Object.values(r));
    },
    async run() {
      const res = sqlite.prepare(sql).run(...(bound as never[]));
      return { success: true, results: [], meta: { changes: Number(res.changes ?? 0) } };
    },
  });
  const db = {
    prepare(sql: string) {
      return wrap(sql);
    },
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      sqlite.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        sqlite.exec('COMMIT');
        return out;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
  } as unknown as D1Database;

  // Seed existing role + permission + grant + a legacy dropped permission with invalid JSON in `translations`
  sqlite.exec(`
    INSERT INTO wb_roles (id, name, slug) VALUES ('r_ed', 'Editor', 'editor'), ('r_own', 'Owner', 'owner');
    INSERT INTO wb_users (id, status, role_id) VALUES ('u_owner', 'active', 'r_own');
    INSERT INTO wb_permissions (id, name, slug, group_name, description, sort_order, translations)
    VALUES ('perm_old_id_keep', 'demo.items.read', 'demo.items.read', 'demo', 'Old desc', 0, '{}'),
           ('perm_legacy_drop', 'demo.legacy.old', 'demo.legacy.old', 'demo', 'Legacy', 0, 'NOT-VALID-JSON');
    INSERT INTO wb_role_permissions (role_id, permission_id) VALUES ('r_ed', 'perm_old_id_keep'), ('r_ed', 'perm_legacy_drop');
  `);

  const publisherKp = { ...(await generateEs256KeyPair()), kid: 'pub-g11-1' };
  const adapterKp = { ...(await generateEs256KeyPair()), kid: 'exec-g11-1' };
  const nowSec = Math.floor(Date.now() / 1000);
  const instanceId = 'inst_g11_01';
  const executorIssuer = 'https://executor.example.org';
  const bundleSha = 'a'.repeat(64);

  const manifestObj = {
    schemaVersion: '2.0.0',
    identity: {
      slug: 'demo',
      name: 'Demo App',
      version: '1.0.0',
      publisher: 'first-party',
      license: 'AGPL-3.0-only',
      developerName: 'WebbiOS Official',
      descriptions: { vi: 'Ứng dụng thử nghiệm.', en: 'Demo app.' },
    },
    compatibility: {
      core: '>=1.1.0-rc.1 <3.0.0',
      sdk: '>=2.0.0-rc.1 <3.0.0',
      ui: '>=2.0.0-rc.1 <3.0.0',
      minInfraProfile: 'free',
    },
    dependencies: { required: [], optional: [] },
    permissions: [
      {
        slug: 'demo.items.read',
        description: 'Read items list.',
        names: { vi: 'Xem mục', en: 'Read items' },
        descriptions: { vi: 'Xem danh sách mục.', en: 'Read items list.' },
        audience: 'person',
      },
    ],
    backend: {
      workerEntry: 'dist/index.js',
      transportCapabilities: ['https-custom-domain'],
      readinessPath: '/_internal/ready',
      routes: {
        public: [],
        admin: [
          {
            method: 'GET',
            path: '/v1/items',
            requiredScopes: ['demo.items.read'],
            risk: 'read_only',
            aiReadable: true,
            summary: { vi: 'Xem danh sách mục.', en: 'List items.' },
          },
        ],
      },
    },
    capabilities: [],
    menus: [],
    resources: { d1: { logicalName: 'primary_db', required: true }, r2: [], kv: [], queues: [] },
    migrations: { engine: 'd1-sqlite', ordered: [] },
    lifecycle: {
      disablePolicy: 'block-traffic',
      uninstallDataPolicy: 'retain',
      readinessPath: '/_internal/ready',
    },
    exports: [],
  };
  const manifestSource = JSON.stringify(manifestObj, null, 2);
  const manifestSha = await sha256Hex(manifestSource);

  const runRealReceipt = async (opType: 'install' | 'update', version: string, suffix: string) => {
    const verManifest = manifestSource.replace('"1.0.0"', `"${version}"`);
    const verSha = await sha256Hex(verManifest);
    const descJwt = await signReleaseDescriptor(
      {
        schemaVersion: '1.0.0',
        artifactType: 'app',
        releaseId: `rel_demo_${version}`,
        slug: 'demo',
        version,
        bundleSha256: bundleSha,
        migrationsDigests: [],
        assetIntegrityManifest: { 'app.manifest.json': verSha },
        issuedAt: nowSec,
        publisher: 'first-party',
      },
      publisherKp.kid,
      publisherKp.privateKey
    );

    const createdAtIso = new Date(nowSec * 1000).toISOString();
    const expiresAtIso = new Date((nowSec + 600) * 1000).toISOString();
    const opId = `op_g11_${suffix}`;
    const planRes = await createOperationPlan(db, {
      schemaVersion: '1.0.0',
      opId,
      instanceId,
      instanceLockKey: instanceId,
      operationType: opType,
      artifactType: 'app',
      targetSlug: 'demo',
      targetReleaseId: `rel_demo_${version}`,
      targetVersion: version,
      targetDigest: bundleSha,
      manifestSha256: verSha,
      manifestJson: verManifest,
      routesAllowlistJson: canonicalJsonSerialize(manifestObj.backend.routes),
      dependenciesJson: canonicalJsonSerialize(manifestObj.dependencies),
      assetIntegrityJson: JSON.stringify({ 'app.manifest.json': verSha }),
      descriptorJwt: descJwt,
      descriptorKid: publisherKp.kid,
      targetOriginHost: 'demo.example.org',
      resourceRefs: [{ logicalName: 'primary_db', resourceType: 'd1', physicalRef: 'd1-demo-1' }],
      coreApiVersion: '1.1.0-rc.21',
      coreApiReleaseDigest: null,
      coreDashboardVersion: null,
      coreDashboardReleaseDigest: null,
      expectedOverlayConfigVersion: null,
      expectedStatus: opType === 'install' ? 'not_installed' : 'active',
      expectedRevocationEpoch: opType === 'install' ? null : 1,
      expectedObservedVersion: opType === 'install' ? null : '1.0.0',
      expectedObservedDigest: opType === 'install' ? null : bundleSha,
      createdBy: 'u_owner',
      createdAt: createdAtIso,
      expiresAt: expiresAtIso,
    } as any);
    assert.equal(planRes.ok, true, `createOperationPlan (${suffix}) failed: ${JSON.stringify(planRes)}`);
    if (!planRes.ok) return;

    const appRes = await approveOperationPlan(db, {
      opId: planRes.opId,
      expectedInstanceId: instanceId,
      expectedPlanHash: planRes.planHash,
      expectedArtifactType: 'app',
      approvedBySub: 'u_owner',
      approvedBySid: 'sid_g11',
      approvalNonce: `an_${suffix}`,
      nowIso: createdAtIso,
    });
    assert.equal(appRes.ok, true, `approveOperationPlan (${suffix}) failed: ${JSON.stringify(appRes)}`);

    const claimRes = await claimOperationPlan(db, {
      opId: planRes.opId,
      expectedInstanceId: instanceId,
      expectedPlanHash: planRes.planHash,
      claimId: `cl_${suffix}`,
      claimedBy: executorIssuer,
      claimNonce: `n_${suffix}`,
      resolvePublisherKey: async () => publisherKp.publicJwk,
      customDomainReady: true,
      coreEnv: {
        CORE_RELEASE_VERSION: '1.1.0-rc.21',
        CORE_API_VERSION: '1.1.0-rc.21',
        CORE_API_RELEASE_DIGEST: '1'.repeat(64),
        CORE_DASHBOARD_VERSION: '1.1.0-rc.21',
        CORE_DASHBOARD_RELEASE_DIGEST: '2'.repeat(64),
        CORE_OVERLAY_CONFIG_VERSION: '1',
        CORE_OVERLAY_DIGEST: '3'.repeat(64),
      },
      nowIso: createdAtIso,
    });
    assert.equal(claimRes.ok, true, `claimOperationPlan (${suffix}) failed: ${JSON.stringify(claimRes)}`);

    const apJwt = await signOperatorAdapterPlan(
      {
        schemaVersion: '1.0.0',
        planId: `ap_${suffix}`,
        slug: 'demo',
        instanceId,
        originHost: 'demo.example.org',
        workerScriptId: 'wb-app-demo',
        releaseDigest: bundleSha,
        installationEpoch: 1,
        workersDevDisabled: true,
        previewUrlsDisabled: true,
        approvedBy: 'u_owner',
        approvedAt: nowSec,
      },
      adapterKp.kid,
      adapterKp.privateKey
    );

    const receiptJwt = await signOperationReceipt(
      {
        schemaVersion: '1.0.0',
        iss: executorIssuer,
        aud: instanceId,
        opId: planRes.opId,
        planHash: planRes.planHash,
        claimId: `cl_${suffix}`,
        receiptNonce: `rc_${suffix}`,
        outcome: 'succeeded',
        sideEffectsStarted: true,
        readinessVerified: true,
        readinessCheckedAt: createdAtIso,
        deploymentId: `dep_${suffix}`,
        observedAppVersion: version,
        observedAppDigest: bundleSha,
        signedAdapterPlanJwt: apJwt,
        iat: nowSec,
        exp: nowSec + 600,
      },
      adapterKp.kid,
      adapterKp.privateKey
    );

    const commitRes = await commitOperationReceipt(db, {
      opId: planRes.opId,
      receiptJwt,
      expectedIssuer: executorIssuer,
      expectedInstanceId: instanceId,
      allowedZoneSuffix: '.example.org',
      resolvePublisherKey: async () => publisherKp.publicJwk,
      resolveAdapterKey: async () => adapterKp.publicJwk,
    });
    assert.equal(commitRes.ok, true, `commitOperationReceipt (${suffix}) failed: ${JSON.stringify(commitRes)}`);
    if (commitRes.ok) {
      assert.equal(commitRes.finalState, 'succeeded', `commitOperationReceipt (${suffix}) did not succeed: ${JSON.stringify(commitRes)}`);
    }
  };

  assert.ok(manifestSha.length === 64);
  // Run real commitOperationReceipt TWICE (install 1.0.0, then update 1.0.1) to prove idempotency & zero duplicates
  await runRealReceipt('install', '1.0.0', 'r1');
  await runRealReceipt('update', '1.0.1', 'r2');

  const updated = sqlite.prepare(`SELECT id, name, description, translations FROM wb_permissions WHERE slug = 'demo.items.read'`).get() as {
    id: string;
    name: string;
    description: string;
    translations: string;
  };
  assert.equal(updated.id, 'perm_old_id_keep', 'Existing permission id must be preserved');
  assert.equal(updated.name, 'Read items');
  assert.equal(updated.description, 'Read items list.');
  assert.equal(JSON.parse(updated.translations).names.vi, 'Xem mục');

  const dropped = sqlite.prepare(`SELECT id, translations FROM wb_permissions WHERE slug = 'demo.legacy.old'`).get() as {
    id: string;
    translations: string;
  };
  assert.ok(dropped, 'Dropped permission must NOT be deleted');
  assert.equal(JSON.parse(dropped.translations).declared, false);

  const grantsCount = sqlite.prepare(`SELECT COUNT(*) AS cnt FROM wb_role_permissions WHERE role_id = 'r_ed'`).get() as {
    cnt: number;
  };
  assert.equal(grantsCount.cnt, 2, 'Existing role grants must remain unchanged');

  // Verify GET /v1/admin/permissions hides dropped permission by default
  const app = new Hono<any>();
  app.use('*', async (c, next) => {
    c.set('user', { sub: 'u_owner', sid: 's1', role: 'owner' });
    await next();
  });
  const getHandler = permissionsApp.routes.filter((r) => r.method === 'GET' && r.path === '/').at(-1)?.handler;
  assert.ok(getHandler);
  app.get('/permissions', getHandler as any);

  const res = await app.fetch(new Request('https://api.example.com/permissions'), { DB: db } as any);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { data: Array<{ slug: string }> };
  assert.ok(body.data.some((p) => p.slug === 'demo.items.read'));
  assert.ok(!body.data.some((p) => p.slug === 'demo.legacy.old'), 'Dropped permission must be hidden from new-grant list');
});

test('[G11] GET /v1/admin/workspace/capabilities returns localized summary and hides ownerOnly routes from non-owners', async () => {
  const { db, sqlite } = createSqliteD1();
  const manifest = JSON.stringify({
    identity: { slug: 'demo-app', name: 'Demo App' },
    permissions: [
      { slug: 'demo-app.items.read' },
      { slug: 'demo-app.owner.secret' },
    ],
    backend: {
      routes: {
        admin: [
          {
            method: 'GET',
            path: '/v1/items',
            requiredScopes: ['demo-app.items.read'],
            risk: 'read_only',
            aiReadable: true,
            summary: { vi: 'Xem danh sách mục.', en: 'List items.' },
          },
          {
            method: 'POST',
            path: '/v1/owner-only',
            requiredScopes: ['demo-app.owner.secret'],
            ownerOnly: true,
            risk: 'write_consequential',
            aiBlocked: true,
            summary: { vi: 'Chỉ chủ sở hữu.', en: 'Owner only action.' },
          },
        ],
      },
    },
  });

  sqlite.exec(`
    INSERT INTO wb_roles (id, name, slug) VALUES ('r_own', 'Owner', 'owner'), ('r_staff', 'Staff', 'staff');
    INSERT INTO wb_users (id, status, role_id) VALUES ('u_own', 'active', 'r_own'), ('u_staff', 'active', 'r_staff');
    INSERT INTO wb_permissions (id, name, slug, group_name) VALUES ('p1', 'read', 'demo-app.items.read', 'demo-app'), ('p2', 'secret', 'demo-app.owner.secret', 'demo-app');
    INSERT INTO wb_role_permissions (role_id, permission_id) VALUES ('r_staff', 'p1'), ('r_staff', 'p2');
    INSERT INTO wb_local_installations (slug, status, desired_version, observed_version, desired_digest, observed_digest, manifest_json)
    VALUES ('demo-app', 'active', '1.0.0', '1.0.0', 'd1', 'd1', '${manifest.replace(/'/g, "''")}');
    INSERT INTO wb_provisioned_hosts (slug, instance_id, status) VALUES ('demo-app', 'inst_A', 'provisioned');
  `);

  const handler = workspaceApp.routes.find((r) => r.method === 'GET' && r.path === '/capabilities')?.handler;
  assert.ok(handler);

  const callAs = async (sub: string) => {
    const app = new Hono<any>();
    app.use('*', async (c, next) => {
      c.set('user', { sub, sid: 'sid_1' });
      await next();
    });
    app.get('/capabilities', handler as any);
    const r = await app.fetch(new Request('https://api.example.com/capabilities'), {
      DB: db,
      CORE_INSTANCE_ID: 'inst_A',
    } as any);
    assert.equal(r.status, 200);
    return (await r.json()) as {
      data: { apps: Array<{ slug: string; actions: Array<{ path: string; summary?: { vi: string; en: string }; aiBlocked: boolean }> }> };
    };
  };

  // Staff holds both scopes, but MUST NOT see ownerOnly route!
  const staffCaps = await callAs('u_staff');
  const staffActions = staffCaps.data.apps[0]?.actions ?? [];
  assert.equal(staffActions.length, 1);
  assert.equal(staffActions[0]?.path, '/v1/items');
  assert.deepEqual(staffActions[0]?.summary, { vi: 'Xem danh sách mục.', en: 'List items.' });

  // Owner sees both routes
  const ownerCaps = await callAs('u_own');
  const ownerActions = ownerCaps.data.apps[0]?.actions ?? [];
  assert.equal(ownerActions.length, 2);
  assert.equal(ownerActions.find((a) => a.path === '/v1/owner-only')?.aiBlocked, true);
});
