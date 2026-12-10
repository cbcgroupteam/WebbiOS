import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import { authMiddleware } from '../middlewares/auth';
import { checkPermission } from '../middlewares/rbac';
import { sanitizeCsvCell, formatCsvContent, formatTxtContent, exportData } from '../utils/export';
import { ApiClient } from '../client';
import { WebbiSDK } from '../index';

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

test('SDK export (R2-B1): pure CSV/TXT escaping, formula injection protection, UTF-8 BOM, revokeObjectURL, rejects xlsx', async () => {
  // Formula injection neutralization (OWASP)
  assert.equal(sanitizeCsvCell('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(sanitizeCsvCell('+cmd|"/C calc"!A0'), `"' +cmd|""/C calc""!A0"`.replace("' +", "'+"));
  assert.equal(sanitizeCsvCell('-2+3'), "'-2+3");
  assert.equal(sanitizeCsvCell('@HYPERLINK("http://evil")'), `"'@HYPERLINK(""http://evil"")"`);
  assert.equal(sanitizeCsvCell('  =1+1'), "'  =1+1");

  // RFC 4180 escaping for commas, quotes, newlines
  assert.equal(sanitizeCsvCell('hello, "world"\nline2'), '"hello, ""world""\nline2"');
  assert.equal(sanitizeCsvCell('plain text'), 'plain text');
  assert.equal(sanitizeCsvCell(null), '');

  const rows = [
    { name: 'Alice, Jr.', note: '=1+1' },
    { name: 'Bob "B"', note: 'ok' },
  ];
  const cols = [
    { label: 'Name', getValue: (r: any) => r.name },
    { label: 'Note', getValue: (r: any) => r.note },
  ];
  const csv = formatCsvContent(rows, cols);
  assert.equal(csv, 'Name,Note\r\n"Alice, Jr.",\'=1+1\r\n"Bob ""B""",ok');

  const txt = formatTxtContent(rows, cols, 'AUDIT');
  assert.ok(txt.includes('AUDIT'));
  assert.ok(txt.includes('Alice, Jr.'));

  // Mock DOM + URL.createObjectURL / revokeObjectURL to verify BOM & cleanup
  let createdBlob: Blob | null = null;
  let revokedUrl: string | null = null;
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;
  const origDoc = (globalThis as any).document;
  URL.createObjectURL = ((b: Blob) => {
    createdBlob = b;
    return 'blob:mock-url';
  }) as any;
  URL.revokeObjectURL = ((u: string) => {
    revokedUrl = u;
  }) as any;
  (globalThis as any).document = {
    createElement() {
      return {
        parentNode: null as any,
        setAttribute() {},
        click() {},
      };
    },
    body: {
      appendChild(el: any) {
        el.parentNode = this;
      },
      removeChild() {},
    },
  };

  try {
    await exportData({ data: rows, columns: cols, format: 'csv', filename: 'audit' });
    assert.ok(createdBlob);
    const bytes = new Uint8Array(await (createdBlob as Blob).arrayBuffer());
    // UTF-8 BOM: EF BB BF
    assert.equal(bytes[0], 0xef);
    assert.equal(bytes[1], 0xbb);
    assert.equal(bytes[2], 0xbf);
    assert.equal(revokedUrl, 'blob:mock-url');

    // Unsupported format ('xlsx') must reject explicitly, never fake success
    await assert.rejects(
      () => exportData({ data: rows, columns: cols, format: 'xlsx' as any, filename: 'audit' }),
      /Unsupported export format/
    );
  } finally {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    (globalThis as any).document = origDoc;
  }
});

test('SDK ApiClient endpoint validation (R2-IR-02) and auth.logout() contract', async () => {
  // Explicit empty/whitespace endpoint always throws
  assert.throws(() => new ApiClient({ endpoint: '' }), /explicit endpoint|non-empty URL/i);
  assert.throws(() => new ApiClient({ endpoint: '   ' }), /explicit endpoint|non-empty URL/i);

  // Strict mode throws when endpoint omitted
  assert.throws(() => new ApiClient({ requireExplicitEndpoint: true }), /explicit.*endpoint/i);

  // Non-localhost browser origin throws when endpoint omitted
  const origWindow = (globalThis as any).window;
  (globalThis as any).window = { location: { hostname: 'admin.example.org' } };
  try {
    assert.throws(() => new ApiClient({}), /explicit.*endpoint/i);
  } finally {
    if (origWindow === undefined) {
      delete (globalThis as any).window;
    } else {
      (globalThis as any).window = origWindow;
    }
  }

  // Backward-compatible Node omission default remains 127.0.0.1:8787/v1/admin
  const nodeDefault = new ApiClient({});
  assert.equal(nodeDefault.getEndpoint(), 'http://127.0.0.1:8787/v1/admin');

  // auth.logout() posts to /auth/logout with bearer header
  let capturedUrl = '';
  let capturedMethod = '';
  let capturedAuth = '';
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    capturedUrl = String(input);
    capturedMethod = init?.method || '';
    const headers = new Headers(init?.headers);
    capturedAuth = headers.get('Authorization') || '';
    return new Response(JSON.stringify({ success: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const sdk = new WebbiSDK({
      endpoint: 'https://api.example.org/v1/admin',
      token: 'tok_test_123',
    });

    const logoutRes = await sdk.auth.logout();
    assert.equal(capturedUrl, 'https://api.example.org/v1/admin/auth/logout');
    assert.equal(capturedMethod, 'POST');
    assert.equal(capturedAuth, 'Bearer tok_test_123');
    assert.equal(logoutRes.success, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SDK generation-fenced refresh & logout: prevents credential resurrection across concurrent logout/account switch and revokes exact rotated session', async () => {
  const origFetch = globalThis.fetch;

  // 1. Concurrent refresh in flight + sdk.auth.logout():
  //    Refresh completes with rotated sid_2 after logout began -> zero local resurrection, onTokensRefreshed NOT called,
  //    and POST /auth/logout sends rotated accessToken so exact server session sid_2 is revoked.
  {
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let refreshStarted!: () => void;
    const refreshStartedPromise = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });

    const seenLogoutAuths: string[] = [];
    const seenMeAuths: string[] = [];
    let refreshedCallbackCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('Authorization') || '';
      if (url.endsWith('/auth/me')) {
        seenMeAuths.push(auth);
        return new Response(JSON.stringify({ error: 'Expired' }), { status: 401 });
      }
      if (url.endsWith('/auth/refresh-token')) {
        refreshStarted();
        await refreshGate;
        return new Response(
          JSON.stringify({ accessToken: 'tok_rotated_sid2', refreshToken: 'rt_rotated_2' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/auth/logout')) {
        seenLogoutAuths.push(auth);
        return new Response(
          JSON.stringify({ success: true, revoked: true, revokedSessionId: 'sid_2' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    try {
      const sdk = new WebbiSDK({ endpoint: 'https://api.example.org/v1/admin' });
      sdk.client.setSessionTokens('tok_initial_sid1', 'rt_initial_1');
      sdk.onTokensRefreshed(() => {
        refreshedCallbackCount += 1;
      });

      const mePromise = sdk.auth.me();
      await refreshStartedPromise;

      const logoutPromise = sdk.auth.logout();
      // Release refresh after logout has already fenced authGeneration
      releaseRefresh();

      const logoutRes = await logoutPromise;
      assert.equal(logoutRes.revoked, true);
      assert.deepEqual(seenLogoutAuths, ['Bearer tok_rotated_sid2']);
      assert.equal(refreshedCallbackCount, 0, 'onTokensRefreshed must never fire after logout began');
      await assert.rejects(() => mePromise, /Unauthorized/i);
      // me() must NEVER retry with tok_rotated_sid2
      assert.deepEqual(seenMeAuths, ['Bearer tok_initial_sid1']);

      // Verify subsequent request carries NO resurrected Authorization header
      let nextAuth = '';
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        nextAuth = new Headers(init?.headers).get('Authorization') || '';
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch;
      await sdk.client.get('/auth/me');
      assert.equal(nextAuth, '', 'Cleared SDK must not resurrect tokens after logout');
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // 2. Concurrent refresh for Account A + account switch to Account B:
  //    Account A refresh returning late must NOT overwrite Account B tokens or fire onAuthError against Account B.
  {
    let releaseRefreshA!: () => void;
    const refreshAGate = new Promise<void>((resolve) => {
      releaseRefreshA = resolve;
    });
    let refreshAStarted!: () => void;
    const refreshAStartedPromise = new Promise<void>((resolve) => {
      refreshAStarted = resolve;
    });
    let authErrorTriggered = 0;
    const callbackTokens: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const auth = new Headers(init?.headers).get('Authorization') || '';
      if (url.endsWith('/auth/me') && auth === 'Bearer tok_userA_1') {
        return new Response(JSON.stringify({ error: 'Expired A' }), { status: 401 });
      }
      if (url.endsWith('/auth/refresh-token')) {
        refreshAStarted();
        await refreshAGate;
        return new Response(
          JSON.stringify({ accessToken: 'tok_userA_rotated', refreshToken: 'rt_userA_rotated' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/auth/me') && auth === 'Bearer tok_userB_1') {
        return new Response(JSON.stringify({ user: { id: 'user-b' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: 'Unexpected auth' }), { status: 401 });
    }) as typeof fetch;

    try {
      const sdk = new WebbiSDK({ endpoint: 'https://api.example.org/v1/admin' });
      sdk.client.setSessionTokens('tok_userA_1', 'rt_userA_1');
      sdk.onTokensRefreshed((acc) => callbackTokens.push(acc));
      sdk.onAuthError(() => {
        authErrorTriggered += 1;
      });

      const userAMePromise = sdk.auth.me();
      await refreshAStartedPromise;

      // Switch to Account B while Account A refresh is in flight
      sdk.client.setSessionTokens('tok_userB_1', 'rt_userB_1');
      releaseRefreshA();

      await assert.rejects(() => userAMePromise, /Unauthorized/i);
      assert.deepEqual(callbackTokens, [], 'Account A late refresh must never invoke onTokensRefreshed');
      assert.equal(authErrorTriggered, 0, 'Account A stale 401 must never trigger logout against Account B');

      const userBMe = await sdk.auth.me();
      assert.equal(userBMe.user.id, 'user-b');
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // 3. Server honest failure (409 SESSION_ALREADY_ROTATED_OR_REVOKED or 401):
  //    sdk.auth.logout() rejects honestly, never triggers auto-refresh on logout, and keeps local credentials cleared.
  {
    let refreshCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/auth/refresh-token')) {
        refreshCalls += 1;
        return new Response(JSON.stringify({ accessToken: 'bad', refreshToken: 'bad' }), { status: 200 });
      }
      if (url.endsWith('/auth/logout')) {
        return new Response(
          JSON.stringify({
            success: false,
            revoked: false,
            error_code: 'SESSION_ALREADY_ROTATED_OR_REVOKED',
            error: 'Already rotated',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    try {
      const sdk = new WebbiSDK({ endpoint: 'https://api.example.org/v1/admin' });
      sdk.client.setSessionTokens('tok_stale_1', 'rt_stale_1');
      await assert.rejects(
        () => sdk.auth.logout(),
        (err: any) => err?.status === 409 && err?.errorCode === 'SESSION_ALREADY_ROTATED_OR_REVOKED'
      );
      assert.equal(refreshCalls, 0, 'logout must never invoke /auth/refresh-token');
    } finally {
      globalThis.fetch = origFetch;
    }
  }
});
