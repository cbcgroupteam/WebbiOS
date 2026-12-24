import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import {
  MIN_EXECUTOR_VERSION_FOR_AI_BINDING,
  deriveMinExecutorVersion,
  evaluateExecutorPrerequisite,
} from '../foundation/executor-prerequisite';
import updatesRoute from '../routes/admin/updates';
import marketplaceRoute from '../routes/admin/marketplace';
import appsRoute from '../routes/admin/apps';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_0017 = path.resolve(__dirname, '../../migrations/0017_foundation_registry.sql');
const JWT_SECRET = 'wp-ex-03-test-jwt-secret-0123456789abcdef';

function createRealMigratedD1() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    CREATE TABLE wb_roles (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE);
    CREATE TABLE wb_users (id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT, role_id TEXT, status TEXT NOT NULL DEFAULT 'active', session_version INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE wb_sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, refresh_token TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE wb_api_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, secret_prefix TEXT NOT NULL, secret_hash TEXT NOT NULL UNIQUE, created_by TEXT, scopes TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active', expires_at TEXT);
    CREATE TABLE wb_permissions (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, group_name TEXT, description TEXT, sort_order INTEGER DEFAULT 0, translations TEXT DEFAULT '{}');
    CREATE TABLE wb_role_permissions (role_id TEXT NOT NULL, permission_id TEXT NOT NULL, PRIMARY KEY (role_id, permission_id));
    CREATE TABLE wb_user_permissions (user_id TEXT NOT NULL, permission_id TEXT NOT NULL, PRIMARY KEY (user_id, permission_id));
    CREATE TABLE wb_media (id TEXT PRIMARY KEY);
    CREATE TABLE wb_audit_logs (id TEXT PRIMARY KEY NOT NULL, user_id TEXT, action TEXT NOT NULL, resource_type TEXT NOT NULL, resource_id TEXT, resource_title TEXT, changes TEXT, ip_address TEXT, user_agent TEXT, route TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  `);
  raw.exec(fs.readFileSync(MIGRATION_0017, 'utf8'));
  raw.exec(`
    INSERT INTO wb_roles (id, name, slug) VALUES ('role_owner', 'Owner', 'owner');
    INSERT INTO wb_users (id, email, name, role_id, status, session_version) VALUES ('u_owner', 'owner@demo.example', 'Owner', 'role_owner', 'active', 1);
    INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at) VALUES ('sid_owner', 'u_owner', 'rt_owner', '2099-01-01T00:00:00Z');
  `);

  const wrap = (sql: string, params: unknown[] = []) => ({
    bind: (...p: unknown[]) => wrap(sql, p),
    first: async <T>() => (raw.prepare(sql).get(...(params as any[])) as T | undefined) ?? null,
    all: async <T>() => ({ results: raw.prepare(sql).all(...(params as any[])) as T[], success: true, meta: {} }),
    raw: async () => raw.prepare(sql).all(...(params as any[])).map((r: any) => Object.values(r)),
    run: async () => {
      const info = raw.prepare(sql).run(...(params as any[]));
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
  });

  return {
    raw,
    db: {
      prepare: (sql: string) => wrap(sql),
      batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => Promise.all(stmts.map((s) => s.run())),
    },
  };
}

/**
 * Pinned legacy `webbios-executor@0.1.0-rc.7` `/v1/health` fixture
 * (reports hardcoded `version: "0.1.0-rc.2"` per `IV-FIN-02` and has no `capabilities` array).
 */
const PINNED_LEGACY_RC7_HEALTH = Object.freeze({
  ok: true,
  version: '0.1.0-rc.2',
  oauthVaultBound: true,
  workflowBound: true,
});

test('[WP-EX-03] Non-circular legacy migration: pinned Executor 0.1.0-rc.7 can install transitional Core update without requiring new Executor first', () => {
  const minForCore = deriveMinExecutorVersion({ operationType: 'core_update' });
  assert.equal(minForCore, null, 'Standard Core update must not require a newer Executor');

  const res = evaluateExecutorPrerequisite({
    instanceId: 'inst_legacy_pilot',
    minRequiredVersion: minForCore,
    executorHealth: PINNED_LEGACY_RC7_HEALTH,
    platformBootstrapOrigin: 'https://api.webbios.dev',
    adminReturnOrigin: 'https://admin.demo.example',
  });

  assert.equal(res.required, false);
  assert.equal(res.mode, 'compatible');
  assert.equal(res.supportsSelfUpdate, false);
});

test('[WP-EX-03] Legacy Executor 0.1.0-rc.7 attempting ai-services (resources.ai) triggers one-time customer-initiated UI OAuth bootstrap with zero tokens', () => {
  const minForAi = deriveMinExecutorVersion({
    operationType: 'install',
    manifestRequiresAiBinding: true,
  });
  assert.equal(minForAi, MIN_EXECUTOR_VERSION_FOR_AI_BINDING);

  const res = evaluateExecutorPrerequisite({
    instanceId: 'inst_legacy_pilot',
    minRequiredVersion: minForAi,
    executorHealth: PINNED_LEGACY_RC7_HEALTH,
    platformBootstrapOrigin: 'https://api.webbios.dev',
    adminReturnOrigin: 'https://admin.demo.example',
  });

  assert.equal(res.required, true);
  assert.equal(res.mode, 'legacy_oauth_bootstrap');
  assert.ok(res.bootstrapUrl?.startsWith('https://api.webbios.dev/v1/onboarding/executor-upgrade/start?'));
  assert.ok(!res.bootstrapUrl?.includes('token='), 'Bootstrap URL must never carry credentials');
});

test('[WP-EX-03] Upgraded Executor 0.2.0-rc.1 satisfies ai-services immediately and triggers zero-OAuth self_update for future 0.2.0-rc.2 prerequisites', () => {
  const upgradedHealth = {
    ok: true,
    version: '0.2.0-rc.1',
    capabilities: ['resources.ai', 'executor_self_update'],
    oauthVaultBound: true,
    workflowBound: true,
  };

  // 1. ai-services (requires 0.2.0-rc.1) -> compatible immediately
  const aiRes = evaluateExecutorPrerequisite({
    instanceId: 'inst_modern',
    minRequiredVersion: '0.2.0-rc.1',
    executorHealth: upgradedHealth,
  });
  assert.equal(aiRes.required, false);
  assert.equal(aiRes.mode, 'compatible');

  // 2. Future app requiring 0.2.0-rc.2 -> seamless self_update (zero OAuth popup!)
  const futureRes = evaluateExecutorPrerequisite({
    instanceId: 'inst_modern',
    minRequiredVersion: '0.2.0-rc.2',
    executorHealth: upgradedHealth,
  });
  assert.equal(futureRes.required, true);
  assert.equal(futureRes.mode, 'self_update');
  assert.equal(futureRes.bootstrapUrl, undefined);
});

test('[WP-EX-03] Unreachable Executor fails closed and rejects unsafe non-HTTPS bootstrap origins', () => {
  const unreachable = evaluateExecutorPrerequisite({
    instanceId: 'inst_down',
    minRequiredVersion: '0.2.0-rc.1',
    executorHealth: null,
  });
  assert.equal(unreachable.required, true);
  assert.equal(unreachable.mode, 'unreachable');

  const unsafeOrigin = evaluateExecutorPrerequisite({
    instanceId: 'inst_legacy',
    minRequiredVersion: '0.2.0-rc.1',
    executorHealth: PINNED_LEGACY_RC7_HEALTH,
    platformBootstrapOrigin: 'http://evil.example',
    adminReturnOrigin: 'https://admin.demo.example',
  });
  assert.equal(unsafeOrigin.mode, 'legacy_oauth_bootstrap');
  assert.equal(unsafeOrigin.bootstrapUrl, undefined, 'Non-HTTPS bootstrap origin must be rejected');
});

test('[F-EX-05, F-EX-07] POST /executor/prerequisite-upgrade uses canonical wb_operation_journal atomic lock, resolves Control Plane artifacts, and fences active operations', async () => {
  const { raw, db } = createRealMigratedD1();
  const app = new Hono();
  app.route('/v1/admin/updates', updatesRoute as any);

  const ownerJwt = await sign(
    {
      sub: 'u_owner',
      sid: 'sid_owner',
      role: 'owner',
      authType: 'jwt',
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    JWT_SECRET,
    'HS256'
  );

  const dispatchedUrls: string[] = [];
  let executorShouldFail = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/api/v1/control-plane/catalog?artifactType=core')) {
      return new Response(
        JSON.stringify({
          items: [
            {
              slug: 'webbios-executor',
              version: '0.2.0-rc.2',
              status: 'published',
              descriptorJwt: 'signed.desc.jwt',
              deployIndexJwt: 'signed.index.jwt',
              artifactBaseUrl: 'https://api.webbios.dev/artifacts/core/webbios-executor/0.2.0-rc.2',
              availableReleases: [
                {
                  version: '0.2.0-rc.2',
                  status: 'published',
                  descriptorJwt: 'signed.desc.jwt',
                  deployIndexJwt: 'signed.index.jwt',
                  artifactBaseUrl: 'https://api.webbios.dev/artifacts/core/webbios-executor/0.2.0-rc.2',
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('/v1/executor/self-update')) {
      dispatchedUrls.push(url);
      if (executorShouldFail) {
        return new Response(JSON.stringify({ ok: false, error: 'HEALTH_ROLLBACK' }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, upgradedToVersion: '0.2.0-rc.2' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return origFetch(input, init);
  }) as typeof fetch;

  const env = {
    DB: db,
    JWT_SECRET,
    CORE_INSTANCE_ID: 'inst_fex05_01',
    CORE_ADMIN_ORIGIN: 'https://admin.demo.example',
    EXECUTOR_DISPATCH_URL: 'https://executor.demo.example/v1/dispatch/approved',
    EXECUTOR_DISPATCH_TOKEN: 'exec-dispatch-secret',
    PLATFORM_CONTROL_PLANE_URL: 'https://api.webbios.dev',
    PLATFORM_RELEASE_READ_TOKEN: 'rel-read-token',
  };

  try {
    // 1. Happy path: browser omits raw JWTs -> server resolves from Control Plane, acquires & releases wb_operation_journal lock
    const okRes = await app.request(
      'https://core.demo.example/v1/admin/updates/executor/prerequisite-upgrade',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          Origin: 'https://admin.demo.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ channel: 'preview', targetVersion: '0.2.0-rc.2' }),
      },
      env as any
    );
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as any;
    assert.equal(okBody.success, true);
    assert.ok(okBody.opId.startsWith('op_'));
    assert.equal(dispatchedUrls.length, 1);

    const journalRow = raw
      .prepare(`SELECT state, target_slug, instance_lock_key FROM wb_operation_journal WHERE op_id = ?`)
      .get(okBody.opId) as any;
    assert.equal(journalRow.state, 'succeeded');
    assert.equal(journalRow.target_slug, 'webbios-executor');
    assert.equal(journalRow.instance_lock_key, 'instance:inst_fex05_01');

    // 2. Active conflicting operation in wb_operation_journal blocks Executor upgrade with 409
    raw.exec(`
      INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json)
      VALUES ('op_ACTIVE_BLOCK_01', 'instance:inst_fex05_01', 'install', 'crm', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'locked_executing', '[]');
    `);
    const conflictRes = await app.request(
      'https://core.demo.example/v1/admin/updates/executor/prerequisite-upgrade',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          Origin: 'https://admin.demo.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ channel: 'preview' }),
      },
      env as any
    );
    assert.equal(conflictRes.status, 409);
    const conflictBody = (await conflictRes.json()) as any;
    assert.equal(conflictBody.error_code, 'CONFLICTING_LIFECYCLE_OPERATION');

    // Clear active blocker and verify failed Executor upgrade releases lock cleanly as 'failed'
    raw.exec(`UPDATE wb_operation_journal SET state = 'succeeded' WHERE op_id = 'op_ACTIVE_BLOCK_01'`);
    executorShouldFail = true;
    const failRes = await app.request(
      'https://core.demo.example/v1/admin/updates/executor/prerequisite-upgrade',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          Origin: 'https://admin.demo.example',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ channel: 'preview' }),
      },
      env as any
    );
    assert.equal(failRes.status, 502);
    const failBody = (await failRes.json()) as any;
    const failedRow = raw
      .prepare(`SELECT state FROM wb_operation_journal WHERE op_id = ?`)
      .get(failBody.opId) as any;
    assert.equal(failedRow.state, 'failed', 'Failed upgrade must release active lock so instance is not deadlocked');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('[F-EX-06, F-EX-07] GET /v1/admin/marketplace/apps evaluates Executor prerequisite for first-time ai-services install with resumeSlug', async () => {
  const { db } = createRealMigratedD1();
  const app = new Hono();
  app.route('/v1/admin/marketplace', marketplaceRoute as any);

  const ownerJwt = await sign(
    {
      sub: 'u_owner',
      sid: 'sid_owner',
      role: 'owner',
      authType: 'jwt',
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    JWT_SECRET,
    'HS256'
  );

  let executorHealthPayload: Record<string, unknown> = PINNED_LEGACY_RC7_HEALTH;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/v1/health')) {
      return new Response(JSON.stringify(executorHealthPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.includes('/api/v1/control-plane/catalog?artifactType=app')) {
      return new Response(
        JSON.stringify({
          items: [
            {
              slug: 'ai-services',
              name: 'AI Services',
              version: '0.1.0-rc.1',
              latestVersion: '0.1.0-rc.1',
              status: 'published',
              manifestJson: JSON.stringify({
                slug: 'ai-services',
                resources: { ai: { binding: 'AI' } },
              }),
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return origFetch(input, init);
  }) as typeof fetch;

  const env = {
    DB: db,
    JWT_SECRET,
    CORE_INSTANCE_ID: 'inst_fex06_01',
    CORE_ADMIN_ORIGIN: 'https://admin.demo.example',
    EXECUTOR_DISPATCH_URL: 'https://executor.demo.example/v1/dispatch/approved',
    PLATFORM_CONTROL_PLANE_URL: 'https://api.webbios.dev',
    PLATFORM_RELEASE_READ_TOKEN: 'rel-read-token',
  };

  try {
    // 1. On legacy rc.7 -> first-time install requires legacy_oauth_bootstrap with resumeSlug=ai-services
    const res1 = await app.request(
      'https://core.demo.example/v1/admin/marketplace/apps?channel=preview',
      {
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          Origin: 'https://admin.demo.example',
        },
      },
      env as any
    );
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as any;
    const aiItem1 = body1.data.find((x: any) => x.slug === 'ai-services');
    assert.ok(aiItem1?.executorPrerequisite);
    assert.equal(aiItem1.executorPrerequisite.mode, 'legacy_oauth_bootstrap');
    assert.ok(aiItem1.executorPrerequisite.bootstrapUrl.includes('resumeSlug=ai-services'));
    assert.ok(aiItem1.executorPrerequisite.bootstrapUrl.includes('resumeOpType=install'));

    // 2. After upgrade to 0.2.0-rc.1 -> compatible immediately
    executorHealthPayload = {
      ok: true,
      version: '0.2.0-rc.1',
      capabilities: ['resources.ai', 'executor_self_update'],
    };
    const res2 = await app.request(
      'https://core.demo.example/v1/admin/marketplace/apps?channel=preview',
      {
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          Origin: 'https://admin.demo.example',
        },
      },
      env as any
    );
    const body2 = (await res2.json()) as any;
    const aiItem2 = body2.data.find((x: any) => x.slug === 'ai-services');
    assert.equal(aiItem2.executorPrerequisite.required, false);
    assert.equal(aiItem2.executorPrerequisite.mode, 'compatible');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('[F-EX-09] POST /v1/admin/apps/plans/:opId/approve with requireOriginalCreator enforces exact Owner & instance binding', async () => {
  const { raw, db } = createRealMigratedD1();
  raw.exec(`
    INSERT INTO wb_users (id, email, name, role_id, status, session_version)
    VALUES ('u_owner_other', 'other-owner@demo.example', 'Other Owner', 'role_owner', 'active', 1);
    INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at)
    VALUES ('sid_owner_other', 'u_owner_other', 'rt_owner_other', '2099-01-01T00:00:00Z');
  `);

  const planHash = 'c'.repeat(64);
  const envelopeSteps = JSON.stringify([
    {
      at: new Date().toISOString(),
      state: 'planned',
      event: 'plan_created',
      plan: {
        schemaVersion: '1.0.0',
        opId: 'op_FEX09_PLAN_001',
        instanceId: 'inst_fex09_01',
        instanceLockKey: 'instance:inst_fex09_01',
        operationType: 'install',
        artifactType: 'app',
        targetSlug: 'ai-services',
        targetVersion: '0.1.0-rc.1',
        createdBySub: 'u_owner',
        createdBySid: 'sid_owner',
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    },
  ]);
  raw.prepare(
    `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json)
     VALUES ('op_FEX09_PLAN_001', 'instance:inst_fex09_01', 'install', 'ai-services', ?, 'planned', ?)`
  ).run(planHash, envelopeSteps);

  const app = new Hono();
  app.route('/v1/admin/apps', appsRoute as any);
  const otherOwnerJwt = await sign(
    { sub: 'u_owner_other', sid: 'sid_owner_other', role: 'owner', authType: 'jwt', exp: Math.floor(Date.now() / 1000) + 3600 },
    JWT_SECRET,
    'HS256'
  );
  const env = {
    DB: db,
    JWT_SECRET,
    CORE_INSTANCE_ID: 'inst_fex09_01',
    CORE_ADMIN_ORIGIN: 'https://admin.demo.example',
  };

  // Different authenticated Owner cannot auto-resume another Owner's planned operation
  const mismatchRes = await app.request(
    'https://core.demo.example/v1/admin/apps/plans/op_FEX09_PLAN_001/approve',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${otherOwnerJwt}`,
        Origin: 'https://admin.demo.example',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ expectedPlanHash: planHash, requireOriginalCreator: true }),
    },
    env as any
  );
  assert.equal(mismatchRes.status, 403);
  const mismatchBody = (await mismatchRes.json()) as any;
  assert.equal(mismatchBody.error_code, 'RESUME_ACTOR_MISMATCH');
});

test('[WP-EX-03] Core Update compatibility preserves legacy rc.7 for transitional Core while enforcing explicit minExecutorVersion on future Core releases', () => {
  // 1. Transitional Core without minExecutorVersion -> compatible on legacy rc.7 (zero circular dependency)
  const transitionalMin = deriveMinExecutorVersion({
    operationType: 'core_update',
    explicitMinExecutorVersion: null,
  });
  assert.equal(transitionalMin, null);
  const legacyCheck = evaluateExecutorPrerequisite({
    instanceId: 'inst_core_compat',
    minRequiredVersion: transitionalMin,
    executorHealth: PINNED_LEGACY_RC7_HEALTH,
    platformBootstrapOrigin: 'https://api.webbios.dev',
    adminReturnOrigin: 'https://admin.demo.example',
    resumeOperationType: 'core_update',
  });
  assert.equal(legacyCheck.required, false);
  assert.equal(legacyCheck.mode, 'compatible');

  // 2. Future Core declaring explicit minExecutorVersion=0.2.0-rc.2 on Executor 0.2.0-rc.1 -> seamless self_update (zero OAuth)
  const futureMin = deriveMinExecutorVersion({
    operationType: 'core_update',
    explicitMinExecutorVersion: '0.2.0-rc.2',
  });
  assert.equal(futureMin, '0.2.0-rc.2');
  const modernCheck = evaluateExecutorPrerequisite({
    instanceId: 'inst_core_compat',
    minRequiredVersion: futureMin,
    executorHealth: {
      ok: true,
      version: '0.2.0-rc.1',
      capabilities: ['resources.ai', 'executor_self_update'],
    },
    platformBootstrapOrigin: 'https://api.webbios.dev',
    adminReturnOrigin: 'https://admin.demo.example',
    resumeOperationType: 'core_update',
  });
  assert.equal(modernCheck.required, true);
  assert.equal(modernCheck.mode, 'self_update');
});
