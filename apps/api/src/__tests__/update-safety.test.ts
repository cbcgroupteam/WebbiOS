import test from 'node:test';
import assert from 'node:assert/strict';
import { sign } from 'hono/jwt';
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import updatesApp from '../routes/admin/updates';
import workerDefault from '../index';

const TEST_SECRET = 'update-safety-test-only-jwt-secret-32-chars';

function createTrackingMockD1(options: { roleSlug: 'owner' | 'staff'; hasSettingsEdit?: boolean }) {
  const executedSql: string[] = [];
  return {
    executedSql,
    prepare(sql: string) {
      let bound: unknown[] = [];
      const stmt: any = {
        bind(...args: unknown[]) {
          bound = args;
          return stmt;
        },
        async all() {
          executedSql.push(sql);
          return { results: routeQuery(sql, bound), success: true, meta: {} };
        },
        async raw() {
          executedSql.push(sql);
          return routeQuery(sql, bound).map((r) => Object.values(r));
        },
        async first() {
          executedSql.push(sql);
          return routeQuery(sql, bound)[0] ?? null;
        },
        async run() {
          executedSql.push(sql);
          return { success: true, meta: {} };
        },
      };
      return stmt;
    },
    async exec(sql: string) {
      executedSql.push(sql);
      return { count: 0, duration: 0 };
    },
    async batch(stmts: any[]) {
      return Promise.all(stmts.map((s) => s.all()));
    },
  } as any;

  function routeQuery(sql: string, _params: unknown[]): Array<Record<string, unknown>> {
    if (sql.includes('wb_sessions')) {
      return [{ id: 'sess_upd_1', userId: 'u_upd_1', expiresAt: '2099-01-01T00:00:00.000Z' }];
    }
    if (sql.includes('wb_role_permissions') || sql.includes('wb_user_permissions')) {
      return options.hasSettingsEdit ? [{ id: 'perm_settings_edit' }] : [];
    }
    if (sql.includes('wb_users')) {
      return [{ id: 'u_upd_1', status: 'active', roleSlug: options.roleSlug }];
    }
    return [];
  }
}

async function makeValidJwt(): Promise<string> {
  return sign(
    {
      sub: 'u_upd_1',
      sid: 'sess_upd_1',
      role: 'owner',
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    TEST_SECRET
  );
}

function assertNoMutationOrSecretReadSql(executedSql: string[]): void {
  for (const q of executedSql) {
    const upper = q.toUpperCase();
    assert.equal(upper.includes('CREATE TABLE'), false, `Unexpected DDL: ${q}`);
    assert.equal(upper.includes('CREATE INDEX'), false, `Unexpected DDL: ${q}`);
    assert.equal(upper.includes('DROP TABLE'), false, `Unexpected DROP: ${q}`);
    assert.equal(upper.includes('ALTER TABLE'), false, `Unexpected ALTER: ${q}`);
    assert.equal(upper.includes('INSERT '), false, `Unexpected INSERT: ${q}`);
    assert.equal(upper.includes('UPDATE '), false, `Unexpected UPDATE: ${q}`);
    assert.equal(upper.includes('DELETE '), false, `Unexpected DELETE: ${q}`);
    assert.equal(q.toLowerCase().includes('crm_'), false, `Unexpected CRM SQL: ${q}`);
    assert.equal(q.toLowerCase().includes('wb_settings'), false, `Unexpected wb_settings secret read: ${q}`);
  }
}

test('Core Update Safety (Auth & RBAC): enforces 401 unauth and 403 without settings:edit on both /install and /upgrade-db', async () => {
  const token = await makeValidJwt();
  const lowPrivDb = createTrackingMockD1({ roleSlug: 'staff', hasSettingsEdit: false });

  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('Unexpected outbound network call');
  }) as typeof fetch;

  try {
    // Unauthenticated -> 401
    for (const path of ['/install', '/upgrade-db']) {
      const resUnauth = await updatesApp.fetch(
        new Request(`https://api.webbios.dev${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
        { DB: lowPrivDb, JWT_SECRET: TEST_SECRET } as any
      );
      assert.equal(resUnauth.status, 401, `Expected 401 on ${path}`);
    }

    // Authenticated without settings:edit -> 403
    for (const path of ['/install', '/upgrade-db']) {
      const resForbidden = await updatesApp.fetch(
        new Request(`https://api.webbios.dev${path}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            shopId: 'WEBBIOS_PLATFORM',
            version: '2.0.45',
            targetId: 'webbios-core',
            type: 'core',
          }),
        }),
        { DB: lowPrivDb, JWT_SECRET: TEST_SECRET } as any
      );
      assert.equal(resForbidden.status, 403, `Expected 403 on ${path}`);
    }

    assert.equal(fetchCalls, 0);
    assertNoMutationOrSecretReadSql(lowPrivDb.executedSql);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Core Update Safety (/install validation & bounded guard): enforces 413 stream cap, 415 Content-Type, 400 depth/unknown/invalid fields', async () => {
  const token = await makeValidJwt();
  const ownerDb = createTrackingMockD1({ roleSlug: 'owner' });

  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('Unexpected outbound network call');
  }) as typeof fetch;

  try {
    // 1. Oversized streamed payload (> 8 KiB) with falsified small Content-Length -> 413
    const hugeBody = JSON.stringify({
      shopId: 'WEBBIOS_PLATFORM',
      version: '2.0.45',
      targetId: 'webbios-core',
      type: 'core',
      pad: 'A'.repeat(10 * 1024),
    });
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(hugeBody));
        controller.close();
      },
    });
    const reqOversize = new Request('https://api.webbios.dev/install', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': '10',
      },
      body: stream,
      // @ts-expect-error Node fetch duplex option for ReadableStream request body
      duplex: 'half',
    });
    const resOversize = await updatesApp.fetch(reqOversize, { DB: ownerDb, JWT_SECRET: TEST_SECRET } as any);
    assert.equal(resOversize.status, 413);

    // 2. JSON depth > 4 -> 400 JSON_DEPTH_EXCEEDED
    const deepRes = await updatesApp.fetch(
      new Request('https://api.webbios.dev/install', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ a: { b: { c: { d: { e: 1 } } } } }),
      }),
      { DB: ownerDb, JWT_SECRET: TEST_SECRET } as any
    );
    assert.equal(deepRes.status, 400);
    assert.equal(((await deepRes.json()) as any).error_code, 'JSON_DEPTH_EXCEEDED');

    // 3. Unsupported Content-Type -> 415
    const badCtRes = await updatesApp.fetch(
      new Request('https://api.webbios.dev/install', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
        body: JSON.stringify({ shopId: 'S1', version: '1.0.0', targetId: 'core', type: 'core' }),
      }),
      { DB: ownerDb, JWT_SECRET: TEST_SECRET } as any
    );
    assert.equal(badCtRes.status, 415);

    // 4. Unknown keys rejected -> 400 UNKNOWN_FIELDS
    const unknownKeyRes = await updatesApp.fetch(
      new Request('https://api.webbios.dev/install', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shopId: 'WEBBIOS_PLATFORM',
          version: '2.0.45',
          targetId: 'webbios-core',
          type: 'core',
          unexpectedKey: true,
        }),
      }),
      { DB: ownerDb, JWT_SECRET: TEST_SECRET } as any
    );
    assert.equal(unknownKeyRes.status, 400);
    assert.equal(((await unknownKeyRes.json()) as any).error_code, 'UNKNOWN_FIELDS');

    // 5. Invalid field payloads (traversal shopId, unsupported type, invalid version) -> 400
    for (const badPayload of [
      { shopId: '../evil', version: '2.0.45', targetId: 'webbios-core', type: 'core' },
      { shopId: 'WEBBIOS_PLATFORM', version: '2.0.45', targetId: 'webbios-core', type: 'shell' },
      { shopId: 'WEBBIOS_PLATFORM', version: 'not-a-semver!', targetId: 'webbios-core', type: 'core' },
      { shopId: 'WEBBIOS_PLATFORM', version: '2.0.45', targetId: 'webbios-core', type: 'core', previousVersion: '; DROP TABLE' },
    ]) {
      const resBad = await updatesApp.fetch(
        new Request('https://api.webbios.dev/install', {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(badPayload),
        }),
        { DB: ownerDb, JWT_SECRET: TEST_SECRET } as any
      );
      assert.equal(resBad.status, 400);
    }

    assert.equal(fetchCalls, 0);
    assertNoMutationOrSecretReadSql(ownerDb.executedSql);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Core Update Safety (/install fail-closed deferred): returns 503 CORE_UPDATE_DISPATCH_DEFERRED with zero Vectorize, zero Platform fetch, zero fake jobId, zero DB writes', async () => {
  const token = await makeValidJwt();
  const ownerDb = createTrackingMockD1({ roleSlug: 'owner' });

  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('Outbound network call MUST NOT occur');
  }) as typeof fetch;

  try {
    // Verify via full worker mount (/v1/admin/updates/install) with Dashboard-compatible payload
    const res = await workerDefault.fetch(
      new Request('https://api.webbios.dev/v1/admin/updates/install', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          shopId: 'WEBBIOS_PLATFORM',
          version: 'v2.0.45',
          targetId: 'webbios-core',
          type: 'core',
          previousVersion: '2.0.44',
        }),
      }),
      { DB: ownerDb, JWT_SECRET: TEST_SECRET, STORAGE: {} as any } as any,
      {} as any
    );

    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(res.headers.get('content-security-policy')?.includes("default-src 'none'"));

    const json = (await res.json()) as Record<string, unknown>;
    assert.equal(json.success, false);
    assert.equal(json.deferred, true);
    assert.equal(json.error_code, 'CORE_UPDATE_DISPATCH_DEFERRED');
    assert.equal(json.jobId, undefined);
    assert.equal(typeof json.error, 'string');
    assert.equal(fetchCalls, 0);
    assertNoMutationOrSecretReadSql(ownerDb.executedSql);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Core Update Safety (/upgrade-db fail-closed & data preservation): returns 503 HTTP_SCHEMA_UPGRADE_DISABLED with zero DDL/DML, zero CRM creation, and preserves versioned migrations', async () => {
  const token = await makeValidJwt();
  const ownerDb = createTrackingMockD1({ roleSlug: 'owner' });

  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error('Outbound network call MUST NOT occur');
  }) as typeof fetch;

  try {
    // Reject unexpected payload parameters -> 400
    const resBadPayload = await updatesApp.fetch(
      new Request('https://api.webbios.dev/upgrade-db', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      }),
      { DB: ownerDb, JWT_SECRET: TEST_SECRET } as any
    );
    assert.equal(resBadPayload.status, 400);

    // Reject non-JSON non-empty payload -> 415
    const resBadCt = await updatesApp.fetch(
      new Request('https://api.webbios.dev/upgrade-db', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
        body: '{}',
      }),
      { DB: ownerDb, JWT_SECRET: TEST_SECRET } as any
    );
    assert.equal(resBadCt.status, 415);

    // Valid empty POST via full worker mount (/v1/admin/updates/upgrade-db) -> 503 fail-closed
    const res = await workerDefault.fetch(
      new Request('https://api.webbios.dev/v1/admin/updates/upgrade-db', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }),
      { DB: ownerDb, JWT_SECRET: TEST_SECRET, STORAGE: {} as any } as any,
      {} as any
    );

    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');

    const json = (await res.json()) as Record<string, unknown>;
    assert.equal(json.success, false);
    assert.equal(json.deferred, true);
    assert.equal(json.dataPreserved, true);
    assert.equal(json.error_code, 'HTTP_SCHEMA_UPGRADE_DISABLED');
    assert.equal(fetchCalls, 0);
    assertNoMutationOrSecretReadSql(ownerDb.executedSql);

    // Verify existing versioned Core migration files in apps/api/migrations are untouched/preserved
    const migrationsDir = resolve('apps/api/migrations');
    assert.equal(existsSync(migrationsDir), true);
    const sqlFiles = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql'));
    assert.ok(sqlFiles.length >= 19, `Expected >= 19 preserved migration SQL files, got ${sqlFiles.length}`);
  } finally {
    globalThis.fetch = origFetch;
  }
});
