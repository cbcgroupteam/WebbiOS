import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';

import publicApp, { isAuthorizedPublicMediaRecord } from '../routes/public';
import mediaApp, {
  MAX_BULK_DELETE_IDS,
  MAX_UPLOAD_MULTIPART_BYTES,
  MEDIA_DELETE_CONCURRENCY,
  verifyFileMagicBytes,
} from '../routes/admin/media';
import {
  checkJsonNestingDepth,
  createBodyLimitMiddleware,
} from '../middlewares/body-limit';

const MIGRATION_0017_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0017_foundation_registry.sql');
const TEST_JWT_SECRET = 'test-only-media-hardening-secret-32-chars';

// Minimal valid magic-byte payloads
const VALID_PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const VALID_JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const VALID_WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50]);
const VALID_GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00]);
const VALID_PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
const VALID_AVIF_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66]);

function createMediaTestSqliteD1(): { db: D1Database; raw: DatabaseSync } {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');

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
      last_login_at text,
      created_at text DEFAULT (datetime('now')),
      updated_at text DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_sessions (
      id text PRIMARY KEY NOT NULL,
      user_id text NOT NULL REFERENCES wb_users(id) ON DELETE CASCADE,
      token_hash text NOT NULL UNIQUE,
      refresh_token_hash text UNIQUE,
      ip_address text,
      user_agent text,
      expires_at text NOT NULL,
      created_at text DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_permissions (
      id text PRIMARY KEY NOT NULL,
      slug text NOT NULL UNIQUE,
      name text NOT NULL,
      module text NOT NULL,
      description text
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
    CREATE TABLE wb_api_keys (
      id text PRIMARY KEY NOT NULL,
      name text NOT NULL,
      key_prefix text NOT NULL,
      secret_hash text NOT NULL UNIQUE,
      scopes text NOT NULL,
      status text DEFAULT 'active' NOT NULL,
      last_used_at text,
      expires_at text,
      created_by text REFERENCES wb_users(id),
      created_at text DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_settings (
      key text PRIMARY KEY NOT NULL,
      value text NOT NULL,
      group_name text DEFAULT 'general' NOT NULL,
      created_at text DEFAULT (datetime('now')) NOT NULL,
      updated_at text DEFAULT (datetime('now')) NOT NULL
    );
    CREATE TABLE wb_stats (
      app_slug text NOT NULL,
      entity text NOT NULL,
      metric text NOT NULL,
      value integer NOT NULL DEFAULT 0,
      updated_at text NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (app_slug, entity, metric)
    );
    CREATE TABLE wb_media (
      id text PRIMARY KEY NOT NULL,
      parent_id text,
      filename text NOT NULL,
      r2_key text NOT NULL UNIQUE,
      url text NOT NULL,
      mime_type text,
      size integer,
      width integer,
      height integer,
      alt text,
      file_count integer DEFAULT 0,
      folder_count integer DEFAULT 0,
      uploaded_by text REFERENCES wb_users(id),
      created_at text NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE wb_audit_logs (
      id text PRIMARY KEY NOT NULL,
      user_id text REFERENCES wb_users(id),
      action text NOT NULL,
      resource_type text NOT NULL,
      resource_id text,
      resource_title text,
      changes text,
      route text,
      method text,
      ip_address text,
      user_agent text,
      created_at text NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Apply real migration 0017 (adds wb_media.visibility NOT NULL DEFAULT 'private' CHECK (...))
  raw.exec(fs.readFileSync(MIGRATION_0017_PATH, 'utf8'));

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
        async raw() {
          const stmt = raw.prepare(query);
          const rows = stmt.all(...(params as any[])) as Record<string, unknown>[];
          return rows.map((r) => Object.values(r));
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

function createMockR2Bucket(opts?: {
  failDeleteKeys?: Set<string>;
  deleteDelayMs?: number;
}) {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string; etag: string }>();
  const failDeleteKeys = opts?.failDeleteKeys ?? new Set<string>();
  let putCalls = 0;
  let deleteCalls = 0;
  let inFlightDeletes = 0;
  let maxConcurrentDeletes = 0;

  const bucket = {
    async put(key: string, value: ArrayBuffer | Uint8Array | ReadableStream, options?: { httpMetadata?: { contentType?: string } }) {
      putCalls += 1;
      let bytes: Uint8Array;
      if (value instanceof Uint8Array) {
        bytes = new Uint8Array(value);
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value);
      } else {
        const reader = value.getReader();
        const chunks: Uint8Array[] = [];
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          chunks.push(chunk);
        }
        const total = chunks.reduce((s, c) => s + c.byteLength, 0);
        bytes = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          bytes.set(c, off);
          off += c.byteLength;
        }
      }
      objects.set(key, {
        bytes,
        contentType: options?.httpMetadata?.contentType || 'application/octet-stream',
        etag: `"etag-${key}"`,
      });
    },
    async get(key: string) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        body: new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(entry.bytes);
            ctrl.close();
          },
        }),
        httpEtag: entry.etag,
        writeHttpMetadata(h: Headers) {
          h.set('content-type', entry.contentType);
        },
      };
    },
    async delete(key: string) {
      deleteCalls += 1;
      inFlightDeletes += 1;
      if (inFlightDeletes > maxConcurrentDeletes) {
        maxConcurrentDeletes = inFlightDeletes;
      }
      try {
        if (opts?.deleteDelayMs) {
          await new Promise((r) => setTimeout(r, opts.deleteDelayMs));
        }
        if (failDeleteKeys.has(key)) {
          throw new Error(`Injected R2 delete failure for ${key}`);
        }
        objects.delete(key);
      } finally {
        inFlightDeletes -= 1;
      }
    },
  } as unknown as R2Bucket;

  return {
    bucket,
    objects,
    failDeleteKeys,
    getPutCalls: () => putCalls,
    getDeleteCalls: () => deleteCalls,
    getMaxConcurrentDeletes: () => maxConcurrentDeletes,
  };
}

async function setupMediaFixture(r2Opts?: { failDeleteKeys?: Set<string>; deleteDelayMs?: number }) {
  const { db, raw } = createMediaTestSqliteD1();
  const r2 = createMockR2Bucket(r2Opts);

  raw.exec(`
    INSERT INTO wb_roles (id, name, slug, is_system) VALUES
      ('role-owner', 'Owner', 'owner', 1),
      ('role-viewer', 'Media Viewer', 'viewer', 0),
      ('role-uploader', 'Media Uploader', 'uploader', 0),
      ('role-none', 'No Perms', 'none', 0);

    INSERT INTO wb_permissions (id, slug, name, module) VALUES
      ('p-view', 'media:view', 'View Media', 'media'),
      ('p-upload', 'media:upload', 'Upload Media', 'media'),
      ('p-delete', 'media:delete', 'Delete Media', 'media');

    INSERT INTO wb_role_permissions (role_id, permission_id) VALUES
      ('role-viewer', 'p-view'),
      ('role-uploader', 'p-view'),
      ('role-uploader', 'p-upload');

    INSERT INTO wb_users (id, email, password_hash, name, role_id, status) VALUES
      ('usr-owner', 'owner@example.com', 'hash', 'Owner', 'role-owner', 'active'),
      ('usr-viewer', 'viewer@example.com', 'hash', 'Viewer', 'role-viewer', 'active'),
      ('usr-uploader', 'uploader@example.com', 'hash', 'Uploader', 'role-uploader', 'active'),
      ('usr-none', 'none@example.com', 'hash', 'None', 'role-none', 'active');
  `);

  const futureExp = new Date(Date.now() + 3_600_000).toISOString();
  raw
    .prepare(
      `INSERT INTO wb_sessions (id, user_id, token_hash, expires_at) VALUES
        ('sid-owner', 'usr-owner', 'th-o', ?1),
        ('sid-viewer', 'usr-viewer', 'th-v', ?1),
        ('sid-uploader', 'usr-uploader', 'th-u', ?1),
        ('sid-none', 'usr-none', 'th-n', ?1)`
    )
    .run(futureExp);

  const makeJwt = async (sub: string, sid: string, role: string) =>
    sign({ sub, sid, role, exp: Math.floor(Date.now() / 1000) + 3600 }, TEST_JWT_SECRET, 'HS256');

  const env = {
    DB: db,
    JWT_SECRET: TEST_JWT_SECRET,
    STORAGE: r2.bucket,
  } as any;

  return { db, raw, r2, env, makeJwt };
}

// ============================================================================
// Suite 1: F-R5-04 PA-B Strict Public Visibility & Cache-Control: no-store
// ============================================================================
test('Batch A (F-R5-04 PA-B): public media requires visibility===public AND explicit public policy; denies private/missing/unknown; enforces no-store', async () => {
  const fix = await setupMediaFixture();

  // Pure helper unit assertions (zero fallback for missing/null/unknown/private)
  assert.equal(isAuthorizedPublicMediaRecord({ visibility: 'public' }, 'Public', 'Public/a.png', []), true);
  assert.equal(isAuthorizedPublicMediaRecord({ visibility: 'private' }, 'Public', 'Public/a.png', []), false);
  assert.equal(isAuthorizedPublicMediaRecord({ visibility: null }, 'Public', 'Public/a.png', []), false);
  assert.equal(isAuthorizedPublicMediaRecord({}, 'Public', 'Public/a.png', []), false);
  assert.equal(isAuthorizedPublicMediaRecord({ visibility: 'unlisted' }, 'Public', 'Public/a.png', []), false);
  assert.equal(isAuthorizedPublicMediaRecord({ visibility: 'public' }, 'Uploads', 'Uploads/x.png', []), false);
  assert.equal(
    isAuthorizedPublicMediaRecord({ visibility: 'public' }, 'Uploads', 'Uploads/logo.png', ['"/Uploads/logo.png"']),
    true
  );
  assert.equal(
    isAuthorizedPublicMediaRecord({ visibility: 'private' }, 'Uploads', 'Uploads/logo.png', ['"/Uploads/logo.png"']),
    false
  );

  // Seed R2 + SQLite rows
  await fix.r2.bucket.put('Public/banner.png', VALID_PNG_BYTES, { httpMetadata: { contentType: 'image/png' } });
  await fix.r2.bucket.put('Public/secret.pdf', VALID_PDF_BYTES, { httpMetadata: { contentType: 'application/pdf' } });
  await fix.r2.bucket.put('Uploads/logo.png', VALID_PNG_BYTES, { httpMetadata: { contentType: 'image/png' } });
  await fix.r2.bucket.put('Uploads/priv-favicon.png', VALID_PNG_BYTES, { httpMetadata: { contentType: 'image/png' } });
  await fix.r2.bucket.put('Uploads/public-unlinked.png', VALID_PNG_BYTES, { httpMetadata: { contentType: 'image/png' } });

  fix.raw.exec(`
    INSERT INTO wb_media (id, filename, r2_key, url, mime_type, size, visibility) VALUES
      ('m-pub-png', 'banner.png', 'Public/banner.png', '/Public/banner.png', 'image/png', 12, 'public'),
      ('m-pub-priv', 'secret.pdf', 'Public/secret.pdf', '/Public/secret.pdf', 'application/pdf', 26, 'private'),
      ('m-logo-pub', 'logo.png', 'Uploads/logo.png', '/Uploads/logo.png', 'image/png', 12, 'public'),
      ('m-fav-priv', 'priv-favicon.png', 'Uploads/priv-favicon.png', '/Uploads/priv-favicon.png', 'image/png', 12, 'private'),
      ('m-unlinked-pub', 'public-unlinked.png', 'Uploads/public-unlinked.png', '/Uploads/public-unlinked.png', 'image/png', 12, 'public');

    INSERT INTO wb_settings (key, value, group_name) VALUES
      ('site.logo', '"/Uploads/logo.png"', 'site'),
      ('site.favicon', '"/Uploads/priv-favicon.png"', 'site');
  `);

  // 1. Public/ + visibility='public' -> 200, Cache-Control: no-store, nosniff, CSP sandbox, safe inline image/png
  const resPubOk = await publicApp.fetch(new Request('https://api.example.com/Public/banner.png'), fix.env);
  assert.equal(resPubOk.status, 200);
  assert.equal(resPubOk.headers.get('cache-control'), 'no-store');
  assert.equal(resPubOk.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(resPubOk.headers.get('content-security-policy')?.includes('sandbox'));
  assert.equal(resPubOk.headers.get('content-type'), 'image/png');

  // 2. Public/ + visibility='private' -> 403 fail-closed!
  const resPubPriv = await publicApp.fetch(new Request('https://api.example.com/Public/secret.pdf'), fix.env);
  assert.equal(resPubPriv.status, 403);
  assert.equal(resPubPriv.headers.get('cache-control'), 'no-store');

  // 3. site.logo + visibility='public' -> 200, Cache-Control: no-store
  const resLogoOk = await publicApp.fetch(new Request('https://api.example.com/Uploads/logo.png'), fix.env);
  assert.equal(resLogoOk.status, 200);
  assert.equal(resLogoOk.headers.get('cache-control'), 'no-store');

  // 4. site.favicon + visibility='private' -> 403 fail-closed!
  const resFavPriv = await publicApp.fetch(new Request('https://api.example.com/Uploads/priv-favicon.png'), fix.env);
  assert.equal(resFavPriv.status, 403);

  // 5. Uploads/ + visibility='public' NOT in Public/ and NOT referenced by site.logo/site.favicon -> 403 (does not widen policy!)
  const resUnlinked = await publicApp.fetch(new Request('https://api.example.com/Uploads/public-unlinked.png'), fix.env);
  assert.equal(resUnlinked.status, 403);
});

// ============================================================================
// Suite 2: Authenticated Private Content Read & Audited CAS Visibility Transition
// ============================================================================
test('Batch A: authenticated GET /:id/content enforces auth+media:view & private,no-store; PUT /:id visibility enforces media:upload, fail-closed audit & CAS concurrency', async () => {
  const fix = await setupMediaFixture();
  await fix.r2.bucket.put('Uploads/private-img.png', VALID_PNG_BYTES, { httpMetadata: { contentType: 'image/png' } });
  await fix.r2.bucket.put('Uploads/private-doc.pdf', VALID_PDF_BYTES, { httpMetadata: { contentType: 'application/pdf' } });

  fix.raw.exec(`
    INSERT INTO wb_media (id, filename, r2_key, url, mime_type, size, visibility) VALUES
      ('m-priv-1', 'private-img.png', 'Uploads/private-img.png', '/Uploads/private-img.png', 'image/png', 12, 'private'),
      ('m-priv-pdf', 'private-doc.pdf', 'Uploads/private-doc.pdf', '/Uploads/private-doc.pdf', 'application/pdf', 26, 'private'),
      ('m-folder-1', 'My Folder', 'folders/m-folder-1', '', 'folder', 0, 'private');
  `);

  const viewerJwt = await fix.makeJwt('usr-viewer', 'sid-viewer', 'viewer');
  const uploaderJwt = await fix.makeJwt('usr-uploader', 'sid-uploader', 'uploader');
  const noneJwt = await fix.makeJwt('usr-none', 'sid-none', 'none');

  // 1. GET /:id/content auth & RBAC
  assert.equal((await mediaApp.fetch(new Request('https://api.example.com/m-priv-1/content'), fix.env)).status, 401);
  assert.equal(
    (
      await mediaApp.fetch(
        new Request('https://api.example.com/m-priv-1/content', { headers: { Authorization: `Bearer ${noneJwt}` } }),
        fix.env
      )
    ).status,
    403
  );

  // Authorized viewer reads private PNG -> 200, private, no-store, nosniff, CSP sandbox
  const imgRes = await mediaApp.fetch(
    new Request('https://api.example.com/m-priv-1/content', { headers: { Authorization: `Bearer ${viewerJwt}` } }),
    fix.env
  );
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('cache-control'), 'private, no-store');
  assert.equal(imgRes.headers.get('vary'), 'Authorization');
  assert.equal(imgRes.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(imgRes.headers.get('content-security-policy')?.includes('sandbox'));
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(new Uint8Array(await imgRes.arrayBuffer()), VALID_PNG_BYTES);

  // Private PDF forced attachment + octet-stream
  const pdfRes = await mediaApp.fetch(
    new Request('https://api.example.com/m-priv-pdf/content', { headers: { Authorization: `Bearer ${viewerJwt}` } }),
    fix.env
  );
  assert.equal(pdfRes.status, 200);
  assert.equal(pdfRes.headers.get('cache-control'), 'private, no-store');
  assert.equal(pdfRes.headers.get('content-type'), 'application/octet-stream');
  assert.ok(pdfRes.headers.get('content-disposition')?.includes('attachment'));

  // Virtual folder or missing ID -> 404
  assert.equal(
    (
      await mediaApp.fetch(
        new Request('https://api.example.com/m-folder-1/content', { headers: { Authorization: `Bearer ${viewerJwt}` } }),
        fix.env
      )
    ).status,
    404
  );
  assert.equal(
    (
      await mediaApp.fetch(
        new Request('https://api.example.com/missing-id/content', { headers: { Authorization: `Bearer ${viewerJwt}` } }),
        fix.env
      )
    ).status,
    404
  );

  // 2. PUT /:id visibility update: viewer (no media:upload) -> 403; invalid visibility / folder / missing -> 400/404
  const viewerPutRes = await mediaApp.fetch(
    new Request('https://api.example.com/m-priv-1', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'public' }),
    }),
    fix.env
  );
  assert.equal(viewerPutRes.status, 403);

  const badVisRes = await mediaApp.fetch(
    new Request('https://api.example.com/m-priv-1', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${uploaderJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'unlisted' }),
    }),
    fix.env
  );
  assert.equal(badVisRes.status, 400);

  const folderVisRes = await mediaApp.fetch(
    new Request('https://api.example.com/m-folder-1', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${uploaderJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'public' }),
    }),
    fix.env
  );
  assert.equal(folderVisRes.status, 400);

  const missingPutRes = await mediaApp.fetch(
    new Request('https://api.example.com/does-not-exist', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${uploaderJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'public' }),
    }),
    fix.env
  );
  assert.equal(missingPutRes.status, 404);

  // 3. Fail-closed audit failure: abort wb_audit_logs insert -> ENTIRE transaction rolls back, visibility stays 'private'!
  fix.raw.exec(`
    CREATE TRIGGER trg_fail_audit_test
    BEFORE INSERT ON wb_audit_logs
    BEGIN
      SELECT RAISE(ABORT, 'INJECTED_AUDIT_FAILURE');
    END;
  `);
  const auditFailRes = await mediaApp.fetch(
    new Request('https://api.example.com/m-priv-1', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${uploaderJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ visibility: 'public' }),
    }),
    fix.env
  );
  assert.equal(auditFailRes.status, 500);
  const auditFailJson = (await auditFailRes.json()) as any;
  assert.ok(!String(auditFailJson.error || '').includes('INJECTED_AUDIT_FAILURE'), '500 error must be sanitized');
  const rowAfterAuditFail = fix.raw.prepare(`SELECT visibility FROM wb_media WHERE id = 'm-priv-1'`).get() as any;
  assert.equal(rowAfterAuditFail.visibility, 'private', 'Visibility must NOT change when audit write fails');
  fix.raw.exec(`DROP TRIGGER trg_fail_audit_test;`);

  // 4. Concurrent visibility transition race (CAS): 2 simultaneous PUTs both read visibility='private'
  // before either enters D1 batch -> deterministic 1x 200 + 1x 409, exactly 1 audit row!
  let arrivedAtBatch = 0;
  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  const barrierDb = {
    prepare: (query: string) => fix.db.prepare(query),
    exec: (sqlText: string) => fix.db.exec(sqlText),
    async batch(stmts: any[]) {
      arrivedAtBatch += 1;
      if (arrivedAtBatch >= 2) {
        releaseBarrier();
      } else {
        await barrier;
      }
      return fix.db.batch(stmts);
    },
  } as unknown as D1Database;
  const barrierEnv = { ...fix.env, DB: barrierDb };

  const [race1, race2] = await Promise.all([
    mediaApp.fetch(
      new Request('https://api.example.com/m-priv-1', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${uploaderJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ visibility: 'public' }),
      }),
      barrierEnv
    ),
    mediaApp.fetch(
      new Request('https://api.example.com/m-priv-1', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${uploaderJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ visibility: 'public' }),
      }),
      barrierEnv
    ),
  ]);
  const raceStatuses = [race1.status, race2.status].sort((a, b) => a - b);
  assert.deepEqual(raceStatuses, [200, 409]);

  const auditRows = fix.raw
    .prepare(`SELECT user_id, action, resource_type, resource_id, changes FROM wb_audit_logs WHERE resource_id = 'm-priv-1'`)
    .all() as any[];
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].user_id, 'usr-uploader');
  assert.equal(auditRows[0].action, 'media.visibility_updated');
  const parsedAuditChanges = JSON.parse(auditRows[0].changes);
  assert.equal(parsedAuditChanges.previousVisibility, 'private');
  assert.equal(parsedAuditChanges.nextVisibility, 'public');
});

// ============================================================================
// Suite 3: Shared Pre-Parser Body Guard (Chunked, Falsified CL, Depth, Timeout/Cancel, 10 MiB Legacy Upload)
// ============================================================================
test('Batch A: shared body-limit enforces actual stream caps (chunked/falsified CL), JSON depth<=10, timeout/cancel, and allows >256KiB valid legacy multipart uploads', async () => {
  const fix = await setupMediaFixture();
  const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');

  // Direct JSON depth scanner unit assertions
  assert.equal(checkJsonNestingDepth('{"a":[[[1]]]}', 10).ok, true);
  assert.equal(checkJsonNestingDepth('['.repeat(11) + '1' + ']'.repeat(11), 10).ok, false);
  // Braces inside string literals must NOT count toward depth
  assert.equal(checkJsonNestingDepth('{"text":"{{{{{{{{{{{{{{{}"}', 10).ok, true);

  // 1. Chunked stream WITHOUT Content-Length exceeding 16 KiB on /bulk-delete -> 413 + stream cancelled BEFORE parser!
  let chunkedCancelled = false;
  const bigChunkedStream = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      ctrl.enqueue(new Uint8Array(8 * 1024).fill(0x20));
    },
    cancel() {
      chunkedCancelled = true;
    },
  });
  const chunkedRes = await mediaApp.fetch(
    new Request('https://api.example.com/bulk-delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: bigChunkedStream,
      // @ts-expect-error Node fetch requires duplex for ReadableStream request body
      duplex: 'half',
    }),
    fix.env
  );
  assert.equal(chunkedRes.status, 413);
  assert.equal(chunkedCancelled, true);

  // 2. Falsified small Content-Length (10) carrying actual >16 KiB stream -> 413 + stream cancelled
  let falsifiedCancelled = false;
  let falsifiedChunks = 0;
  const falsifiedStream = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      falsifiedChunks += 1;
      if (falsifiedChunks > 5) {
        ctrl.close();
        return;
      }
      ctrl.enqueue(new Uint8Array(8 * 1024).fill(0x61));
    },
    cancel() {
      falsifiedCancelled = true;
    },
  });
  const falsifiedRes = await mediaApp.fetch(
    new Request('https://api.example.com/bulk-delete', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerJwt}`,
        'Content-Type': 'application/json',
        'Content-Length': '10',
      },
      body: falsifiedStream,
      // @ts-expect-error Node fetch duplex
      duplex: 'half',
    }),
    fix.env
  );
  assert.equal(falsifiedRes.status, 413);
  assert.equal(falsifiedCancelled, true);

  // 3. Malformed Content-Length -> 400 INVALID_CONTENT_LENGTH
  const badClRes = await mediaApp.fetch(
    new Request('https://api.example.com/bulk-delete', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerJwt}`,
        'Content-Type': 'application/json',
        'Content-Length': 'not-a-number',
      },
      body: JSON.stringify({ ids: ['a'] }),
    }),
    fix.env
  );
  assert.equal(badClRes.status, 400);

  // 4. Deeply nested JSON (depth 12 > 10) -> 400 JSON_DEPTH_EXCEEDED
  const deepJson = '{"a":'.repeat(12) + '1' + '}'.repeat(12);
  const deepRes = await mediaApp.fetch(
    new Request('https://api.example.com/folders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: deepJson,
    }),
    fix.env
  );
  assert.equal(deepRes.status, 400);
  assert.equal(((await deepRes.json()) as any).error_code, 'JSON_DEPTH_EXCEEDED');

  // 5. Timeout & client cancellation on stalled stream via createBodyLimitMiddleware
  const guardApp = new Hono();
  guardApp.post('/test-json', createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', timeoutMs: 1000 }), async (c) => {
    const body = await c.req.json();
    return c.json({ ok: true, body });
  });

  // Positive control preserves downstream c.req.json()
  const okGuardRes = await guardApp.fetch(
    new Request('https://api.example.com/test-json', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    })
  );
  assert.equal(okGuardRes.status, 200);
  assert.deepEqual(await okGuardRes.json(), { ok: true, body: { hello: 'world' } });

  // Stalled stream -> 504 GATEWAY_TIMEOUT + stream cancelled
  let stalledCancelled = false;
  const stalledStream = new ReadableStream<Uint8Array>({
    start() {
      // never closes
    },
    cancel() {
      stalledCancelled = true;
    },
  });
  const timeoutRes = await guardApp.fetch(
    new Request('https://api.example.com/test-json', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: stalledStream,
      // @ts-expect-error Node fetch duplex
      duplex: 'half',
    })
  );
  assert.equal(timeoutRes.status, 504);
  assert.equal(stalledCancelled, true);

  // Client abort -> 499 CLIENT_ABORTED + stream cancelled
  let abortCancelled = false;
  const abortCtrl = new AbortController();
  const abortStream = new ReadableStream<Uint8Array>({
    start() {
      setTimeout(() => abortCtrl.abort(), 30);
    },
    cancel() {
      abortCancelled = true;
    },
  });
  const abortRes = await guardApp.fetch(
    new Request('https://api.example.com/test-json', {
      method: 'POST',
      signal: abortCtrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: abortStream,
      // @ts-expect-error Node fetch duplex
      duplex: 'half',
    })
  );
  assert.equal(abortRes.status, 499);
  assert.equal(abortCancelled, true);

  // 6. Legacy multipart upload > 256 KiB (e.g. 320 KiB valid PNG) MUST NOT trigger false-positive Gateway 256 KiB cap!
  const largePng = new Uint8Array(320 * 1024);
  largePng.set(VALID_PNG_BYTES, 0);
  const fdLarge = new FormData();
  fdLarge.append('file', new File([largePng], 'photo-320k.png', { type: 'image/png' }));
  fdLarge.append('folder', 'Uploads');
  const largeUploadRes = await mediaApp.fetch(
    new Request('https://api.example.com/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
      body: fdLarge,
    }),
    fix.env
  );
  assert.equal(largeUploadRes.status, 200);
  const largeUploadJson = (await largeUploadRes.json()) as any;
  assert.equal(largeUploadJson.success, true);
  assert.equal(largeUploadJson.data.visibility, 'private', 'Upload default visibility must be private');
  assert.equal(largeUploadJson.data.size, 320 * 1024);

  // 7. Oversized chunked multipart upload > 10 MiB + 128 KiB without Content-Length -> 413 BEFORE parseBody()
  let overMpCancelled = false;
  let emitted = 0;
  const overMpStream = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (emitted > MAX_UPLOAD_MULTIPART_BYTES + 4 * 1024 * 1024) {
        ctrl.close();
        return;
      }
      const chunk = new Uint8Array(512 * 1024);
      emitted += chunk.byteLength;
      ctrl.enqueue(chunk);
    },
    cancel() {
      overMpCancelled = true;
    },
  });
  const overMpRes = await mediaApp.fetch(
    new Request('https://api.example.com/upload', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerJwt}`,
        'Content-Type': 'multipart/form-data; boundary=----WebbiTestBoundary',
      },
      body: overMpStream,
      // @ts-expect-error Node fetch duplex
      duplex: 'half',
    }),
    fix.env
  );
  assert.equal(overMpRes.status, 413);
  assert.equal(overMpCancelled, true);
});

// ============================================================================
// Suite 4: Magic Bytes, Format Compatibility, Pagination, Bulk Limits & Metadata Validation
// ============================================================================
test('Batch A: magic-byte verification blocks spoofed HTML/SVG, preserves valid formats, clamps pagination, bounds bulk-delete<=100 & validates metadata', async () => {
  const fix = await setupMediaFixture();
  const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');

  // 1. Magic-byte unit & upload tests for PNG/JPEG/WEBP/GIF/PDF + existing compatible formats (txt/csv/avif)
  const validCases: Array<{ name: string; mime: string; bytes: Uint8Array }> = [
    { name: 'ok.png', mime: 'image/png', bytes: VALID_PNG_BYTES },
    { name: 'ok.jpg', mime: 'image/jpeg', bytes: VALID_JPEG_BYTES },
    { name: 'ok.webp', mime: 'image/webp', bytes: VALID_WEBP_BYTES },
    { name: 'ok.gif', mime: 'image/gif', bytes: VALID_GIF_BYTES },
    { name: 'ok.pdf', mime: 'application/pdf', bytes: VALID_PDF_BYTES },
    { name: 'ok.avif', mime: 'image/avif', bytes: VALID_AVIF_BYTES },
    { name: 'notes.txt', mime: 'text/plain', bytes: new TextEncoder().encode('Hello WebbiOS') },
    { name: 'data.csv', mime: 'text/csv', bytes: new TextEncoder().encode('id,name\n1,test\n') },
  ];
  for (const tc of validCases) {
    assert.equal(verifyFileMagicBytes(tc.mime, tc.bytes).ok, true, `Expected ${tc.mime} valid`);
    const fd = new FormData();
    fd.append('file', new File([tc.bytes as BlobPart], tc.name, { type: tc.mime }));
    const res = await mediaApp.fetch(
      new Request('https://api.example.com/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}` },
        body: fd,
      }),
      fix.env
    );
    assert.equal(res.status, 200, `Expected 200 upload for ${tc.name}`);
  }

  // 2. Spoofed HTML/SVG disguised as PNG/JPEG/WEBP/GIF/PDF -> 415 BEFORE touching R2!
  const putsBeforeSpoof = fix.r2.getPutCalls();
  const htmlSpoof = new TextEncoder().encode('<html><script>alert(1)</script></html>');
  const svgSpoof = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
  for (const [name, mime, bytes] of [
    ['evil.png', 'image/png', htmlSpoof],
    ['evil.jpg', 'image/jpeg', svgSpoof],
    ['evil.webp', 'image/webp', htmlSpoof],
    ['evil.gif', 'image/gif', svgSpoof],
    ['evil.pdf', 'application/pdf', htmlSpoof],
    ['evil.avif', 'image/avif', svgSpoof],
  ] as const) {
    const fd = new FormData();
    fd.append('file', new File([bytes], name, { type: mime }));
    const res = await mediaApp.fetch(
      new Request('https://api.example.com/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}` },
        body: fd,
      }),
      fix.env
    );
    assert.equal(res.status, 415, `Expected 415 for spoofed ${name}`);
  }
  assert.equal(fix.r2.getPutCalls(), putsBeforeSpoof, 'Spoofed uploads must never write to R2');

  // Invalid visibility on upload -> 400; explicit 'public' visibility -> 200; malformed multipart -> 400
  const fdBadVis = new FormData();
  fdBadVis.append('file', new File([VALID_PNG_BYTES], 'v.png', { type: 'image/png' }));
  fdBadVis.append('visibility', 'everyone');
  const badVisUploadRes = await mediaApp.fetch(
    new Request('https://api.example.com/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
      body: fdBadVis,
    }),
    fix.env
  );
  assert.equal(badVisUploadRes.status, 400);

  const fdExplicitPub = new FormData();
  fdExplicitPub.append('file', new File([VALID_PNG_BYTES], 'explicit-pub.png', { type: 'image/png' }));
  fdExplicitPub.append('folder', 'Public');
  fdExplicitPub.append('visibility', 'public');
  const explicitPubRes = await mediaApp.fetch(
    new Request('https://api.example.com/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
      body: fdExplicitPub,
    }),
    fix.env
  );
  assert.equal(explicitPubRes.status, 200);
  const explicitPubJson = (await explicitPubRes.json()) as any;
  assert.equal(explicitPubJson.data.visibility, 'public');

  const malformedMpRes = await mediaApp.fetch(
    new Request('https://api.example.com/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'multipart/form-data; boundary=broken' },
      body: 'not-a-valid-multipart-payload',
    }),
    fix.env
  );
  assert.equal(malformedMpRes.status, 400);

  // Bounded metadata validation on PUT /:id (filename > 255 / alt > 500 / unknown field -> 400)
  const uploadedId = explicitPubJson.data.id as string;
  assert.equal(
    (
      await mediaApp.fetch(
        new Request(`https://api.example.com/${uploadedId}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: 'a'.repeat(256) }),
        }),
        fix.env
      )
    ).status,
    400
  );
  assert.equal(
    (
      await mediaApp.fetch(
        new Request(`https://api.example.com/${uploadedId}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ alt: 'b'.repeat(501) }),
        }),
        fix.env
      )
    ).status,
    400
  );
  assert.equal(
    (
      await mediaApp.fetch(
        new Request(`https://api.example.com/${uploadedId}`, {
          method: 'PUT',
          headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ r2Key: 'Public/hijack.png' }),
        }),
        fix.env
      )
    ).status,
    400
  );

  // 3. Pagination clamping & search/date bounds on GET /media
  const listClamped = await mediaApp.fetch(
    new Request('https://api.example.com/?page=-5&limit=99999', {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    fix.env
  );
  assert.equal(listClamped.status, 200);
  const listJson = (await listClamped.json()) as any;
  assert.equal(listJson.pagination.page, 1);
  assert.equal(listJson.pagination.limit, 100);

  const listTooLongSearch = await mediaApp.fetch(
    new Request(`https://api.example.com/?search=${'a'.repeat(201)}`, {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    fix.env
  );
  assert.equal(listTooLongSearch.status, 400);

  const listBadDate = await mediaApp.fetch(
    new Request('https://api.example.com/?time=custom&startDate=not-a-date&endDate=2026-01-01', {
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    fix.env
  );
  assert.equal(listBadDate.status, 400);

  // 4. Folder & metadata length/traversal bounds
  assert.equal(
    (
      await mediaApp.fetch(
        new Request('https://api.example.com/folders', {
          method: 'POST',
          headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'x'.repeat(101) }),
        }),
        fix.env
      )
    ).status,
    400
  );
  assert.equal(
    (
      await mediaApp.fetch(
        new Request('https://api.example.com/folders', {
          method: 'POST',
          headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: '../escape' }),
        }),
        fix.env
      )
    ).status,
    400
  );

  // 5. Bulk-delete bounds: > 100 IDs rejected 400; invalid ID types rejected 400; dedup & <= 100 IDs accepted 200
  const over100 = Array.from({ length: MAX_BULK_DELETE_IDS + 1 }, (_, i) => `id_${i}`);
  const over100Res = await mediaApp.fetch(
    new Request('https://api.example.com/bulk-delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: over100 }),
    }),
    fix.env
  );
  assert.equal(over100Res.status, 400);
  assert.equal(((await over100Res.json()) as any).error_code, 'BULK_DELETE_LIMIT_EXCEEDED');

  const badIdElemRes = await mediaApp.fetch(
    new Request('https://api.example.com/bulk-delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['valid-1', 123] }),
    }),
    fix.env
  );
  assert.equal(badIdElemRes.status, 400);

  // Exactly 100 valid IDs (deduplicated/missing cleanly reported) -> 200
  const exact100 = Array.from({ length: MAX_BULK_DELETE_IDS }, (_, i) => `missing_${i}`);
  const exact100Res = await mediaApp.fetch(
    new Request('https://api.example.com/bulk-delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: exact100 }),
    }),
    fix.env
  );
  assert.equal(exact100Res.status, 200);
});

// ============================================================================
// Suite 5: F-R11-01 Deletion & Upload Failure Consistency, Bounded Concurrency & Retry
// ============================================================================
test('Batch A (F-R11-01): preserves D1 metadata on R2 delete failure (single & bulk partial), bounds concurrency, supports retry, and handles upload R2/D1 failure safely', async () => {
  const failKeys = new Set<string>(['Uploads/s-fail.png', 'Uploads/b-fail-1.png', 'Uploads/b-fail-2.png', 'Uploads/b-fail-3.png']);
  const fix = await setupMediaFixture({ failDeleteKeys: failKeys, deleteDelayMs: 15 });
  const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');

  // Seed single-delete item + 8 bulk-delete items (5 succeed, 3 fail R2 delete)
  const keysToSeed = [
    { id: 'single-1', key: 'Uploads/s-fail.png' },
    { id: 'bulk-ok-1', key: 'Uploads/b-ok-1.png' },
    { id: 'bulk-ok-2', key: 'Uploads/b-ok-2.png' },
    { id: 'bulk-ok-3', key: 'Uploads/b-ok-3.png' },
    { id: 'bulk-ok-4', key: 'Uploads/b-ok-4.png' },
    { id: 'bulk-ok-5', key: 'Uploads/b-ok-5.png' },
    { id: 'bulk-fail-1', key: 'Uploads/b-fail-1.png' },
    { id: 'bulk-fail-2', key: 'Uploads/b-fail-2.png' },
    { id: 'bulk-fail-3', key: 'Uploads/b-fail-3.png' },
  ];
  for (const item of keysToSeed) {
    await fix.r2.bucket.put(item.key, VALID_PNG_BYTES, { httpMetadata: { contentType: 'image/png' } });
    fix.raw
      .prepare(`INSERT INTO wb_media (id, filename, r2_key, url, mime_type, size, visibility) VALUES (?1, ?2, ?3, ?4, 'image/png', 12, 'private')`)
      .run(item.id, `${item.id}.png`, item.key, `/${item.key}`);
  }

  // 1. Single DELETE /:id when R2 delete fails -> 502, D1 metadata PRESERVED!
  const singleFailRes = await mediaApp.fetch(
    new Request('https://api.example.com/single-1', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    fix.env
  );
  assert.equal(singleFailRes.status, 502);
  assert.equal(((await singleFailRes.json()) as any).retryable, true);
  assert.ok(fix.raw.prepare(`SELECT id FROM wb_media WHERE id = 'single-1'`).get(), 'D1 metadata must be preserved when R2 delete fails');
  assert.equal(fix.r2.objects.has('Uploads/s-fail.png'), true);

  // Retry single DELETE after R2 recovers -> 200, both R2 & D1 deleted
  fix.r2.failDeleteKeys.delete('Uploads/s-fail.png');
  const singleRetryRes = await mediaApp.fetch(
    new Request('https://api.example.com/single-1', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    fix.env
  );
  assert.equal(singleRetryRes.status, 200);
  assert.equal(fix.raw.prepare(`SELECT id FROM wb_media WHERE id = 'single-1'`).get(), undefined);
  assert.equal(fix.r2.objects.has('Uploads/s-fail.png'), false);

  // 2. Bulk POST /bulk-delete with 5 succeeding + 3 failing R2 deletes (plus duplicate ID dedup) -> 207 partial failure!
  const bulkIds = [
    'bulk-ok-1',
    'bulk-ok-2',
    'bulk-ok-3',
    'bulk-ok-4',
    'bulk-ok-5',
    'bulk-ok-1', // duplicate to test deduplication
    'bulk-fail-1',
    'bulk-fail-2',
    'bulk-fail-3',
  ];
  const bulkPartialRes = await mediaApp.fetch(
    new Request('https://api.example.com/bulk-delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: bulkIds }),
    }),
    fix.env
  );
  assert.equal(bulkPartialRes.status, 207);
  const partialJson = (await bulkPartialRes.json()) as any;
  assert.equal(partialJson.success, false);
  assert.equal(partialJson.partial, true);
  assert.equal(partialJson.deletedCount, 5);
  assert.equal(partialJson.failed.length, 3);
  assert.deepEqual(partialJson.retryableIds.sort(), ['bulk-fail-1', 'bulk-fail-2', 'bulk-fail-3']);

  // Verify bounded concurrency (<= MEDIA_DELETE_CONCURRENCY = 5)
  assert.ok(
    fix.r2.getMaxConcurrentDeletes() <= MEDIA_DELETE_CONCURRENCY,
    `Expected max concurrent R2 deletes <= ${MEDIA_DELETE_CONCURRENCY}, got ${fix.r2.getMaxConcurrentDeletes()}`
  );

  // Verify ONLY the 5 R2-deleted rows were removed from D1; the 3 failed rows are STILL in D1!
  const remainingBulkRows = (fix.raw.prepare(`SELECT id FROM wb_media ORDER BY id`).all() as Array<{ id: string }>).map(
    (r) => r.id
  );
  assert.deepEqual(remainingBulkRows, ['bulk-fail-1', 'bulk-fail-2', 'bulk-fail-3']);

  // 3. Total R2 failure on bulk-delete -> 502, 0 D1 rows deleted
  const bulkTotalFailRes = await mediaApp.fetch(
    new Request('https://api.example.com/bulk-delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['bulk-fail-1', 'bulk-fail-2'] }),
    }),
    fix.env
  );
  assert.equal(bulkTotalFailRes.status, 502);
  assert.equal((fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_media`).get() as { cnt: number }).cnt, 3);

  // 4. Retry with retryableIds after R2 recovers -> 200, all 3 cleaned up
  fix.r2.failDeleteKeys.clear();
  const bulkRetryRes = await mediaApp.fetch(
    new Request('https://api.example.com/bulk-delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: partialJson.retryableIds }),
    }),
    fix.env
  );
  assert.equal(bulkRetryRes.status, 200);
  assert.equal((fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_media`).get() as { cnt: number }).cnt, 0);
  assert.equal(fix.r2.objects.size, 0);

  // 5. Upload R2 success + definite D1 insert failure -> best-effort R2 cleanup deletes orphan object!
  fix.raw.exec(`
    CREATE TRIGGER trg_fail_media_insert
    BEFORE INSERT ON wb_media
    BEGIN
      SELECT RAISE(ABORT, 'INJECTED_D1_INSERT_FAIL');
    END;
  `);
  const fdFailD1 = new FormData();
  fdFailD1.append('file', new File([VALID_PNG_BYTES], 'orphan-clean.png', { type: 'image/png' }));
  const uploadDefiniteFailRes = await mediaApp.fetch(
    new Request('https://api.example.com/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
      body: fdFailD1,
    }),
    fix.env
  );
  assert.equal(uploadDefiniteFailRes.status, 500);
  assert.equal(fix.r2.objects.size, 0, 'Orphan R2 object must be cleaned up when D1 absence is confirmed');
  fix.raw.exec(`DROP TRIGGER trg_fail_media_insert;`);

  // 6. Upload R2 success + uncertain/indeterminate D1 commit outcome (both INSERT and absence probe fail) -> DO NOT delete R2 object!
  const deletesBeforeUncertain = fix.r2.getDeleteCalls();
  const uncertainDb = {
    prepare(query: string) {
      if (/INSERT INTO [`"]?wb_media[`"]?/i.test(query) || /SELECT id FROM wb_media WHERE r2_key/i.test(query)) {
        const failStmt: any = {
          bind() {
            return failStmt;
          },
          async first() {
            throw new Error('D1_NETWORK_TIMEOUT_UNCERTAIN');
          },
          async all() {
            throw new Error('D1_NETWORK_TIMEOUT_UNCERTAIN');
          },
          async raw() {
            throw new Error('D1_NETWORK_TIMEOUT_UNCERTAIN');
          },
          async run() {
            throw new Error('D1_NETWORK_TIMEOUT_UNCERTAIN');
          },
        };
        return failStmt;
      }
      return fix.db.prepare(query);
    },
    batch: (stmts: any[]) => fix.db.batch(stmts),
    exec: (s: string) => fix.db.exec(s),
  } as unknown as D1Database;

  const fdUncertain = new FormData();
  fdUncertain.append('file', new File([VALID_PNG_BYTES], 'uncertain.png', { type: 'image/png' }));
  const uploadUncertainRes = await mediaApp.fetch(
    new Request('https://api.example.com/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
      body: fdUncertain,
    }),
    { ...fix.env, DB: uncertainDb }
  );
  assert.equal(uploadUncertainRes.status, 500);
  assert.equal(
    fix.r2.getDeleteCalls(),
    deletesBeforeUncertain,
    'Must NOT delete R2 object when D1 commit outcome is uncertain'
  );
  assert.equal(fix.r2.objects.size, 1);
});
