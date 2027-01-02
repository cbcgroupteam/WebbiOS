import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { sign } from 'hono/jwt';
import { extractVerifiedWorkspaceImageReceiver } from '../routes/admin/workspace';
import { authorizeCallerScopesForRoute, type VerifiedGatewayPolicyV2 } from '../gateway/route-policy';
import mediaApp from '../routes/admin/media';
import settingsApp from '../routes/admin/settings';
import { verifyBoundR2BucketsForUpdate } from '../routes/admin/updates';

const TEST_JWT_SECRET = 'test-iss81-media-secret-key-32-chars!!';
const VALID_JPEG_1 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x01]);
const VALID_JPEG_2 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x02]);
const VALID_PDF = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');

function createInMemoryD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    CREATE TABLE wb_roles (
      id text PRIMARY KEY NOT NULL,
      name text NOT NULL,
      slug text NOT NULL UNIQUE,
      description text,
      is_system integer DEFAULT 0,
      created_at text DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_users (
      id text PRIMARY KEY NOT NULL,
      email text NOT NULL UNIQUE,
      password_hash text NOT NULL,
      name text NOT NULL,
      avatar_url text,
      role_id text REFERENCES wb_roles(id),
      status text DEFAULT 'active' NOT NULL,
      created_at text DEFAULT (datetime('now')),
      updated_at text DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_sessions (
      id text PRIMARY KEY NOT NULL,
      user_id text NOT NULL REFERENCES wb_users(id) ON DELETE CASCADE,
      token_hash text NOT NULL UNIQUE,
      expires_at text NOT NULL,
      revoked_at text,
      created_at text DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_permissions (
      id text PRIMARY KEY NOT NULL,
      slug text NOT NULL UNIQUE,
      name text NOT NULL,
      description text,
      group_name text NOT NULL,
      created_at text DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_role_permissions (
      role_id text NOT NULL REFERENCES wb_roles(id) ON DELETE CASCADE,
      permission_id text NOT NULL REFERENCES wb_permissions(id) ON DELETE CASCADE,
      PRIMARY KEY (role_id, permission_id)
    );
    CREATE TABLE wb_user_permissions (
      user_id text NOT NULL REFERENCES wb_users(id) ON DELETE CASCADE,
      permission_id text NOT NULL REFERENCES wb_permissions(id) ON DELETE CASCADE,
      PRIMARY KEY (user_id, permission_id)
    );
    CREATE TABLE wb_settings (
      key text PRIMARY KEY NOT NULL,
      value text NOT NULL,
      group_name text DEFAULT 'general',
      created_at text DEFAULT (datetime('now')),
      updated_at text DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_stats (
      app_slug text NOT NULL,
      entity text NOT NULL,
      metric text NOT NULL,
      value integer DEFAULT 0,
      updated_at text DEFAULT (datetime('now')),
      PRIMARY KEY (app_slug, entity, metric)
    );
    CREATE TABLE wb_media (
      id text PRIMARY KEY NOT NULL,
      parent_id text,
      filename text NOT NULL,
      r2_key text NOT NULL UNIQUE,
      url text NOT NULL,
      mime_type text NOT NULL,
      size integer DEFAULT 0 NOT NULL,
      width integer,
      height integer,
      alt text,
      visibility text DEFAULT 'private' NOT NULL,
      storage_bucket text DEFAULT 'STORAGE' NOT NULL,
      file_count integer DEFAULT 0,
      folder_count integer DEFAULT 0,
      uploaded_by text REFERENCES wb_users(id) ON DELETE SET NULL,
      created_at text DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_audit_logs (
      id text PRIMARY KEY NOT NULL,
      user_id text,
      action text NOT NULL,
      resource_type text NOT NULL,
      resource_id text,
      resource_title text,
      changes text,
      route text,
      method text,
      ip_address text,
      user_agent text,
      created_at text DEFAULT (datetime('now'))
    );
  `);

  raw.exec(`
    INSERT INTO wb_roles (id, name, slug, is_system) VALUES ('role_owner', 'Owner', 'owner', 1);
    INSERT INTO wb_users (id, email, password_hash, name, role_id, status)
      VALUES ('user_owner', 'owner@example.com', 'hash', 'Owner', 'role_owner', 'active');
    INSERT INTO wb_sessions (id, user_id, token_hash, expires_at)
      VALUES ('sess_owner', 'user_owner', 'tokhash', '2099-01-01T00:00:00.000Z');
  `);

  const norm = (args: unknown[]) => args.map((v) => (v === undefined ? null : v));
  const makeStmt = (sqlStr: string, bound: unknown[] = []) => ({
    bind(...args: unknown[]) {
      return makeStmt(sqlStr, norm(args));
    },
    async first<T>() {
      const row = raw.prepare(sqlStr).get(...(bound as any[]));
      return (row ?? null) as T | null;
    },
    async all<T>() {
      const results = raw.prepare(sqlStr).all(...(bound as any[])) as T[];
      return { results, success: true, meta: { changes: 0 } };
    },
    async raw() {
      const stmt = raw.prepare(sqlStr);
      const rows = stmt.all(...(bound as any[])) as Record<string, unknown>[];
      return rows.map((r) => Object.values(r));
    },
    async run() {
      const info = raw.prepare(sqlStr).run(...(bound as any[]));
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
  });

  const db = {
    prepare(sqlStr: string) {
      return makeStmt(sqlStr);
    },
    async batch(stmts: ReturnType<typeof makeStmt>[]) {
      raw.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) {
          out.push(await s.run());
        }
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      }
    },
  } as unknown as D1Database;

  return { db, raw };
}

function createFakeR2Bucket(opts: {
  failPut?: () => boolean;
  failDelete?: () => boolean;
  listError?: () => Error | null;
} = {}) {
  const store = new Map<
    string,
    { bytes: Uint8Array; contentType: string; customMetadata: Record<string, string>; etag: string }
  >();
  let seq = 0;

  const bucket = {
    _store: store,
    async list() {
      const err = opts.listError?.();
      if (err) throw err;
      return { objects: [...store.keys()].map((key) => ({ key })), truncated: false };
    },
    async head(key: string) {
      const item = store.get(key);
      if (!item) return null;
      return {
        key,
        etag: item.etag,
        httpEtag: item.etag,
        size: item.bytes.byteLength,
        customMetadata: item.customMetadata,
      };
    },
    async get(key: string) {
      const item = store.get(key);
      if (!item) return null;
      return {
        key,
        etag: item.etag,
        httpEtag: item.etag,
        size: item.bytes.byteLength,
        customMetadata: item.customMetadata,
        body: new ReadableStream({
          start(c) {
            c.enqueue(item.bytes);
            c.close();
          },
        }),
        async arrayBuffer() {
          return item.bytes.buffer.slice(item.bytes.byteOffset, item.bytes.byteOffset + item.bytes.byteLength);
        },
        writeHttpMetadata(headers: Headers) {
          headers.set('content-type', item.contentType);
        },
      };
    },
    async put(key: string, value: ArrayBuffer | Uint8Array | string, options?: any) {
      if (opts.failPut?.()) throw new Error('SIMULATED_R2_PUT_FAILURE');
      if (options?.onlyIf?.etagDoesNotMatch === '*' && store.has(key)) {
        return null;
      }
      const bytes =
        typeof value === 'string'
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : new Uint8Array(value);
      seq += 1;
      const etag = `etag_${seq}`;
      store.set(key, {
        bytes,
        contentType: options?.httpMetadata?.contentType ?? 'application/octet-stream',
        customMetadata: { ...(options?.customMetadata ?? {}) },
        etag,
      });
      return { key, etag, version: 'v1' };
    },
    async delete(key: string) {
      if (opts.failDelete?.()) throw new Error('SIMULATED_R2_DELETE_FAILURE');
      store.delete(key);
    },
  };
  return bucket as unknown as R2Bucket & { _store: typeof store };
}

async function makeOwnerJwt(): Promise<string> {
  return sign(
    {
      sub: 'user_owner',
      sid: 'sess_owner',
      role: 'owner',
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    TEST_JWT_SECRET
  );
}

test('K1: workspace.imageReceiver validates publishRouteTemplate+publishPermission fail-closed & Gateway mints write+publish scopes on publish route', async () => {
  const manifest = {
    workspace: {
      imageReceiver: {
        enabled: true,
        routeTemplate: '/v1/articles/:id/cover',
        requiredPermission: 'ai-content.articles.write',
        publishRouteTemplate: '/v1/articles/:id/cover/publish',
        publishPermission: 'ai-content.articles.publish',
        label: { vi: 'Dùng làm ảnh bìa', en: 'Use as cover' },
      },
    },
  };
  const declaredPermissions = new Set(['ai-content.articles.write', 'ai-content.articles.publish']);
  const declaredAdminRoutes = [
    { method: 'POST', path: '/v1/articles/:id/cover' },
    { method: 'POST', path: '/v1/articles/:id/cover/publish' },
  ];

  // Owner gets BOTH draft and publish routes
  const forOwner = extractVerifiedWorkspaceImageReceiver({
    manifest,
    declaredPermissions,
    declaredAdminRoutes,
    callerPermissions: new Set(),
    isOwner: true,
  });
  assert.equal(forOwner?.routeTemplate, '/v1/articles/:id/cover');
  assert.equal(forOwner?.publishRouteTemplate, '/v1/articles/:id/cover/publish');
  assert.equal(forOwner?.publishPermission, 'ai-content.articles.publish');

  // Writer without publish permission gets ONLY draft routeTemplate
  const forWriter = extractVerifiedWorkspaceImageReceiver({
    manifest,
    declaredPermissions,
    declaredAdminRoutes,
    callerPermissions: new Set(['ai-content.articles.write']),
    isOwner: false,
  });
  assert.equal(forWriter?.routeTemplate, '/v1/articles/:id/cover');
  assert.equal(forWriter?.publishRouteTemplate, undefined);

  // Half-declared publish pair -> fail-closed null
  const halfPair = extractVerifiedWorkspaceImageReceiver({
    manifest: {
      workspace: {
        imageReceiver: {
          enabled: true,
          routeTemplate: '/v1/articles/:id/cover',
          requiredPermission: 'ai-content.articles.write',
          publishRouteTemplate: '/v1/articles/:id/cover/publish',
          label: { vi: 'Dùng', en: 'Use' },
        },
      },
    },
    declaredPermissions,
    declaredAdminRoutes,
    callerPermissions: new Set(),
    isOwner: true,
  });
  assert.equal(halfPair, null);

  // Real Core Gateway scope minting for the two routes!
  const { db } = createInMemoryD1();
  const fakePolicy = {
    schemaVersion: 2,
    appSlug: 'ai-content',
    declaredPermissions: new Set(['ai-content.articles.write', 'ai-content.articles.publish']),
  } as unknown as VerifiedGatewayPolicyV2;
  const ownerUser = { sub: 'user_owner', role: 'owner', authType: 'jwt' as const };

  const draftAuth = await authorizeCallerScopesForRoute({
    db,
    user: ownerUser,
    policy: fakePolicy,
    requiredScopes: ['ai-content.articles.write'],
  });
  assert.equal(draftAuth.ok, true);
  if (draftAuth.ok) assert.deepEqual(draftAuth.grantedScopes, ['ai-content.articles.write']);

  const pubAuth = await authorizeCallerScopesForRoute({
    db,
    user: ownerUser,
    policy: fakePolicy,
    requiredScopes: ['ai-content.articles.write', 'ai-content.articles.publish'],
  });
  assert.equal(pubAuth.ok, true);
  if (pubAuth.ok) {
    assert.deepEqual(pubAuth.grantedScopes, ['ai-content.articles.write', 'ai-content.articles.publish']);
  }
});

test('K2, K3, K8, K10, K11 & K16(a): public-bucket Media API full lifecycle', async () => {
  const { db, raw } = createInMemoryD1();
  const jwt = await makeOwnerJwt();
  let failPrivatePut = false;
  let failPublicDelete = false;
  const privateBucket = createFakeR2Bucket({ failPut: () => failPrivatePut });
  const publicBucket = createFakeR2Bucket({ failDelete: () => failPublicDelete });

  const env = {
    DB: db,
    JWT_SECRET: TEST_JWT_SECRET,
    STORAGE: privateBucket,
    PUBLIC_STORAGE: publicBucket,
    CORE_PUBLIC_CDN_URL: 'https://cdn.example.com',
  };

  // K16(a): Settings API refuses system.cdn_url change while PUBLIC_STORAGE is bound
  const setCdnRes = await settingsApp.request(
    'http://localhost/',
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ 'system.cdn_url': 'https://evil.example.com' }),
    },
    env
  );
  assert.equal(setCdnRes.status, 409);
  assert.equal(((await setCdnRes.json()) as any).error_code, 'CDN_URL_MANAGED_BY_STORAGE');

  // K16(a): Public upload refuses 503 if CORE_PUBLIC_CDN_URL (and system.cdn_url) missing
  {
    const fd = new FormData();
    fd.append('file', new File([VALID_JPEG_1], 'a.jpg', { type: 'image/jpeg' }));
    fd.append('visibility', 'public');
    const noCdnRes = await mediaApp.request(
      'http://localhost/upload',
      { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: fd },
      { ...env, CORE_PUBLIC_CDN_URL: undefined }
    );
    assert.equal(noCdnRes.status, 503);
    assert.equal(((await noCdnRes.json()) as any).error_code, 'PUBLIC_CDN_NOT_CONFIGURED');
  }

  // K11: Public upload with X-Idempotency-Key -> same key + same bytes = 200; different bytes = 409; missing D1 row = repaired 200!
  const uploadPublic = async (bytes: Uint8Array, idemKey: string) => {
    const fd = new FormData();
    fd.append('file', new File([bytes], 'cover.jpg', { type: 'image/jpeg' }));
    fd.append('visibility', 'public');
    return mediaApp.request(
      'http://localhost/upload',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'X-Idempotency-Key': idemKey },
        body: fd,
      },
      env
    );
  };

  const up1 = await uploadPublic(VALID_JPEG_1, 'idem_cover_001');
  const up1Json = (await up1.json()) as any;
  assert.equal(up1.status, 200, `up1 failed: ${JSON.stringify(up1Json)}`);
  assert.equal(up1Json.data.storageBucket, 'PUBLIC_STORAGE');
  assert.ok(up1Json.data.url.startsWith('https://cdn.example.com/pub/'));
  const pubId = up1Json.data.id as string;
  const pubKey = up1Json.data.r2Key as string;
  assert.ok(publicBucket._store.has(pubKey));

  // Repeat with DIFFERENT bytes -> 409 IDEMPOTENCY_CONFLICT
  const conflictRes = await uploadPublic(VALID_JPEG_2, 'idem_cover_001');
  assert.equal(conflictRes.status, 409);
  assert.equal(((await conflictRes.json()) as any).error_code, 'IDEMPOTENCY_CONFLICT');

  // Simulate lost D1 row while R2 object still exists -> repeat REPAIRS D1 row (200)
  raw.prepare('DELETE FROM wb_media WHERE id = ?').run(pubId);
  const repairedRes = await uploadPublic(VALID_JPEG_1, 'idem_cover_001');
  assert.equal(repairedRes.status, 200);
  const repairedJson = (await repairedRes.json()) as any;
  assert.equal(repairedJson.repaired, true);
  assert.equal(repairedJson.data.r2Key, pubKey);

  // K3: Public -> Private:
  // (a) Missing STORAGE -> 503 and public object stays intact
  const noPrivRes = await mediaApp.request(
    `http://localhost/${repairedJson.data.id}`,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'private' }),
    },
    { ...env, STORAGE: undefined }
  );
  assert.equal(noPrivRes.status, 503);
  assert.ok(publicBucket._store.has(pubKey));

  // (b) Copy to STORAGE fails -> 502, record stays public, public object intact
  failPrivatePut = true;
  const copyFailRes = await mediaApp.request(
    `http://localhost/${repairedJson.data.id}`,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'private' }),
    },
    env
  );
  assert.equal(copyFailRes.status, 502);
  failPrivatePut = false;

  // (c) Copy succeeds, PUBLIC_STORAGE.delete fails -> 502, then second press finishes cleanly!
  failPublicDelete = true;
  const delFailRes = await mediaApp.request(
    `http://localhost/${repairedJson.data.id}`,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'private' }),
    },
    env
  );
  assert.equal(delFailRes.status, 502);
  failPublicDelete = false;

  const finishPrivRes = await mediaApp.request(
    `http://localhost/${repairedJson.data.id}`,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'private' }),
    },
    env
  );
  assert.equal(finishPrivRes.status, 200);
  const finishPrivJson = (await finishPrivRes.json()) as any;
  assert.equal(finishPrivJson.data.visibility, 'private');
  assert.equal(finishPrivJson.data.storageBucket, 'STORAGE');
  assert.ok(privateBucket._store.has(pubKey));
  assert.equal(publicBucket._store.has(pubKey), false);

  // K10: Private -> Public copies to PUBLIC_STORAGE with new random pub/... key & https://cdn URL
  const toPubRes = await mediaApp.request(
    `http://localhost/${repairedJson.data.id}`,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'public' }),
    },
    env
  );
  assert.equal(toPubRes.status, 200);
  const toPubJson = (await toPubRes.json()) as any;
  assert.equal(toPubJson.data.visibility, 'public');
  assert.equal(toPubJson.data.storageBucket, 'PUBLIC_STORAGE');
  assert.ok(toPubJson.data.url.startsWith('https://cdn.example.com/pub/'));
  assert.ok(publicBucket._store.has(toPubJson.data.r2Key));

  // K10 negative: Private PDF -> Public refused with 400
  const pdfFd = new FormData();
  pdfFd.append('file', new File([VALID_PDF], 'doc.pdf', { type: 'application/pdf' }));
  const pdfUp = await mediaApp.request(
    'http://localhost/upload',
    { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: pdfFd },
    env
  );
  const pdfId = ((await pdfUp.json()) as any).data.id as string;
  const pdfToPub = await mediaApp.request(
    `http://localhost/${pdfId}`,
    {
      method: 'PUT',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'public' }),
    },
    env
  );
  assert.equal(pdfToPub.status, 400);

  // K2: Single DELETE refuses 503 when PUBLIC_STORAGE is missing (never falls back to STORAGE!)
  const delNoPub = await mediaApp.request(
    `http://localhost/${repairedJson.data.id}`,
    { method: 'DELETE', headers: { Authorization: `Bearer ${jwt}` } },
    { ...env, PUBLIC_STORAGE: undefined }
  );
  assert.equal(delNoPub.status, 503);

  // K2: Bulk delete deletes public file from PUBLIC_STORAGE (and private file from STORAGE)
  const bulkRes = await mediaApp.request(
    'http://localhost/bulk-delete',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [repairedJson.data.id, pdfId] }),
    },
    env
  );
  assert.equal(bulkRes.status, 200);
  assert.equal(publicBucket._store.has(toPubJson.data.r2Key), false, 'K2: bulk-delete MUST delete from PUBLIC_STORAGE');
  assert.equal(privateBucket._store.size, 0);

  // K8: Core /public-storage-probe writes, fetches via https://cdn.example.com/..., and deletes probe!
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      const key = url.replace('https://cdn.example.com/', '');
      const obj = publicBucket._store.get(key);
      return obj ? new Response(obj.bytes, { status: 200 }) : new Response('not found', { status: 404 });
    }) as typeof fetch;

    const probeRes = await mediaApp.request(
      'http://localhost/public-storage-probe',
      { method: 'POST', headers: { Authorization: `Bearer ${jwt}` } },
      env
    );
    assert.equal(probeRes.status, 200);
    const probeJson = (await probeRes.json()) as any;
    assert.equal(probeJson.data.ready, true);
    assert.equal(publicBucket._store.size, 0, 'K8: probe object MUST be deleted after check');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('K15: verifyBoundR2BucketsForUpdate retries transient errors and distinguishes missing vs transient', async () => {
  // 1. Transient error on first attempt, succeeds on retry -> ok: true!
  let calls = 0;
  const flakyBucket = createFakeR2Bucket({
    listError: () => {
      calls += 1;
      return calls === 1 ? new Error('503 Service Unavailable') : null;
    },
  });
  const okAfterRetry = await verifyBoundR2BucketsForUpdate({ STORAGE: flakyBucket });
  assert.equal(okAfterRetry.ok, true);
  assert.equal(calls, 2);

  // 2. Persistent transient error -> 503 R2_STORAGE_TEMPORARILY_UNAVAILABLE (NOT R2_BUCKET_MISSING!)
  const transientBucket = createFakeR2Bucket({
    listError: () => new Error('503 Temporary network hiccup'),
  });
  const transientRes = await verifyBoundR2BucketsForUpdate({ PUBLIC_STORAGE: transientBucket });
  assert.equal(transientRes.ok, false);
  if (!transientRes.ok) {
    assert.equal(transientRes.status, 503);
    assert.equal(transientRes.error_code, 'R2_STORAGE_TEMPORARILY_UNAVAILABLE');
  }

  // 3. Missing bucket error -> 409 R2_BUCKET_MISSING
  const missingBucket = createFakeR2Bucket({
    listError: () => new Error('10006 No such bucket'),
  });
  const missingRes = await verifyBoundR2BucketsForUpdate({ PUBLIC_STORAGE: missingBucket });
  assert.equal(missingRes.ok, false);
  if (!missingRes.ok) {
    assert.equal(missingRes.status, 409);
    assert.equal(missingRes.error_code, 'R2_BUCKET_MISSING');
  }
});
