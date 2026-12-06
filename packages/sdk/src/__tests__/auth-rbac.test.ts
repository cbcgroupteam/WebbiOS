import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import { authMiddleware } from '../middlewares/auth';
import { checkPermission } from '../middlewares/rbac';

const TEST_SECRET = 'sdk-test-only-local-jwt-secret-32-chars';

async function sha256(message: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(message));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function createSdkMockDb(onFirst: (sql: string, params: any[]) => any) {
  return {
    prepare(sql: string) {
      let bound: any[] = [];
      const stmt: any = {
        bind(...args: any[]) {
          bound = args;
          return stmt;
        },
        async first() {
          return onFirst(sql, bound);
        },
        async run() {
          return { success: true };
        },
      };
      return stmt;
    },
  };
}

test('SDK authMiddleware: fail-closed on missing secret, wrong signature (no decode fallback), and expired JWT', async () => {
  const app = new Hono<{ Bindings: any }>();
  app.get('/test', authMiddleware, (c) => c.json({ ok: true, user: c.get('user') }));

  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const pastExp = Math.floor(Date.now() / 1000) - 30;
  const validJwt = await sign({ sub: 'u_1', role: 'staff', exp: futureExp }, TEST_SECRET);
  const forgedJwt = await sign({ sub: 'u_1', role: 'owner', exp: futureExp }, 'attacker-secret');
  const expiredJwt = await sign({ sub: 'u_1', role: 'staff', exp: pastExp }, TEST_SECRET);

  // Missing JWT_SECRET -> 500
  const resNoSecret = await app.fetch(
    new Request('https://app.internal/test', { headers: { Authorization: `Bearer ${validJwt}` } }),
    {}
  );
  assert.equal(resNoSecret.status, 500);

  // Forged signature -> 401 (no decode fallback)
  const resForged = await app.fetch(
    new Request('https://app.internal/test', { headers: { Authorization: `Bearer ${forgedJwt}` } }),
    { JWT_SECRET: TEST_SECRET }
  );
  assert.equal(resForged.status, 401);

  // Expired JWT -> 401
  const resExpired = await app.fetch(
    new Request('https://app.internal/test', { headers: { Authorization: `Bearer ${expiredJwt}` } }),
    { JWT_SECRET: TEST_SECRET }
  );
  assert.equal(resExpired.status, 401);

  // Valid JWT -> 200
  const resValid = await app.fetch(
    new Request('https://app.internal/test', { headers: { Authorization: `Bearer ${validJwt}` } }),
    { JWT_SECRET: TEST_SECRET }
  );
  assert.equal(resValid.status, 200);
});

test('SDK authMiddleware & checkPermission: enforces API key scopes/expiry and DB-verified caller role/status', async () => {
  const app = new Hono<{ Bindings: any }>();
  app.get('/admin', authMiddleware, checkPermission('apps:manage'), (c) => c.json({ ok: true }));

  const keyWithScope = 'wb_sk_allow_apps_manage';
  const keyWithoutScope = 'wb_sk_only_media_view';
  const hashAllow = await sha256(keyWithScope);
  const hashDeny = await sha256(keyWithoutScope);

  const db = createSdkMockDb((sql, params) => {
    if (sql.includes('wb_api_keys')) {
      if (params[0] === hashAllow) {
        return { id: 'k_1', scopes: JSON.stringify(['apps:manage']), expires_at: null };
      }
      if (params[0] === hashDeny) {
        return { id: 'k_2', scopes: JSON.stringify(['media:view']), expires_at: null };
      }
      return null;
    }
    if (sql.includes('LEFT JOIN wb_roles')) {
      if (params[0] === 'u_staff') return { id: 'u_staff', status: 'active', role_slug: 'staff' };
      if (params[0] === 'u_owner') return { id: 'u_owner', status: 'active', role_slug: 'owner' };
      return null;
    }
    return null;
  });

  // API key with required scope -> 200
  const resKeyAllow = await app.fetch(
    new Request('https://app.internal/admin', { headers: { Authorization: `Bearer ${keyWithScope}` } }),
    { DB: db, JWT_SECRET: TEST_SECRET }
  );
  assert.equal(resKeyAllow.status, 200);

  // API key missing scope -> 403
  const resKeyDeny = await app.fetch(
    new Request('https://app.internal/admin', { headers: { Authorization: `Bearer ${keyWithoutScope}` } }),
    { DB: db, JWT_SECRET: TEST_SECRET }
  );
  assert.equal(resKeyDeny.status, 403);

  // Staff user with forged JWT role='owner' claim -> 403 (DB role_slug is 'staff')
  const staffFakeOwnerJwt = await sign(
    { sub: 'u_staff', role: 'owner', exp: Math.floor(Date.now() / 1000) + 3600 },
    TEST_SECRET
  );
  const resFakeOwner = await app.fetch(
    new Request('https://app.internal/admin', { headers: { Authorization: `Bearer ${staffFakeOwnerJwt}` } }),
    { DB: db, JWT_SECRET: TEST_SECRET }
  );
  assert.equal(resFakeOwner.status, 403);

  // Authoritative DB owner -> 200
  const realOwnerJwt = await sign(
    { sub: 'u_owner', role: 'owner', exp: Math.floor(Date.now() / 1000) + 3600 },
    TEST_SECRET
  );
  const resRealOwner = await app.fetch(
    new Request('https://app.internal/admin', { headers: { Authorization: `Bearer ${realOwnerJwt}` } }),
    { DB: db, JWT_SECRET: TEST_SECRET }
  );
  assert.equal(resRealOwner.status, 200);
});

test('SDK authMiddleware (SEC-R2A-04): authoritative D1 lookup enforces immediate revocation, expiry, scope change & storage failure (ignores stale KV)', async () => {
  const app = new Hono<{ Bindings: any }>();
  app.get('/admin', authMiddleware, checkPermission('apps:manage'), (c) => c.json({ ok: true }));

  const key = 'wb_sk_dynamic_revocation_test';
  const keyHash = await sha256(key);

  // Stale KV cache claiming key still has full wildcard scope (must be ignored by authoritative D1 lookup)
  const staleKv = {
    async get() {
      return JSON.stringify({ id: 'k_dyn', scopes: ['*'], expires_at: null });
    },
    async put() {},
  };

  let keyState: { status: 'active' | 'revoked'; scopes: string[]; expires_at: string | null } = {
    status: 'active',
    scopes: ['apps:manage'],
    expires_at: null,
  };

  const dynamicDb = createSdkMockDb((sql, params) => {
    if (sql.includes('wb_api_keys') && params[0] === keyHash) {
      if (keyState.status !== 'active') return null;
      return { id: 'k_dyn', scopes: JSON.stringify(keyState.scopes), expires_at: keyState.expires_at };
    }
    return null;
  });

  // 1. Active with apps:manage -> 200
  const res1 = await app.fetch(
    new Request('https://app.internal/admin', { headers: { Authorization: `Bearer ${key}` } }),
    { DB: dynamicDb, CACHE_KV: staleKv, JWT_SECRET: TEST_SECRET }
  );
  assert.equal(res1.status, 200);

  // 2. Scope downgraded in D1 (despite stale KV wildcard) -> immediate 403
  keyState.scopes = ['media:view'];
  const res2 = await app.fetch(
    new Request('https://app.internal/admin', { headers: { Authorization: `Bearer ${key}` } }),
    { DB: dynamicDb, CACHE_KV: staleKv, JWT_SECRET: TEST_SECRET }
  );
  assert.equal(res2.status, 403);

  // 3. Key expired in D1 -> immediate 401
  keyState.scopes = ['apps:manage'];
  keyState.expires_at = '2020-01-01T00:00:00.000Z';
  const res3 = await app.fetch(
    new Request('https://app.internal/admin', { headers: { Authorization: `Bearer ${key}` } }),
    { DB: dynamicDb, CACHE_KV: staleKv, JWT_SECRET: TEST_SECRET }
  );
  assert.equal(res3.status, 401);

  // 4. Key revoked in D1 -> immediate 401
  keyState.expires_at = null;
  keyState.status = 'revoked';
  const res4 = await app.fetch(
    new Request('https://app.internal/admin', { headers: { Authorization: `Bearer ${key}` } }),
    { DB: dynamicDb, CACHE_KV: staleKv, JWT_SECRET: TEST_SECRET }
  );
  assert.equal(res4.status, 401);

  // 5. D1 storage failure -> fail-closed 500
  const failingDb = {
    prepare() {
      throw new Error('D1 connection lost');
    },
  };
  const res5 = await app.fetch(
    new Request('https://app.internal/admin', { headers: { Authorization: `Bearer ${key}` } }),
    { DB: failingDb, CACHE_KV: staleKv, JWT_SECRET: TEST_SECRET }
  );
  assert.equal(res5.status, 500);
});
