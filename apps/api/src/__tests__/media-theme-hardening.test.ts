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
  doesR2ObjectMatchUploadOwnership,
  verifyFileMagicBytes,
} from '../routes/admin/media';
import {
  checkJsonNestingDepth,
  createBodyLimitMiddleware,
} from '../middlewares/body-limit';
import aiApp, {
  MAX_AI_CHAT_MESSAGES,
  MAX_AI_CRUD_BODY_BYTES,
  MAX_AI_EMBED_TEXTS,
  MAX_AI_OPERATION_BODY_BYTES,
} from '../routes/admin/ai';
import botsApp, { MAX_BOT_ALLOWED_ROLES, MAX_BOT_BODY_BYTES } from '../routes/admin/chatbot/bots';
import chatApp, { MAX_CHAT_BODY_BYTES } from '../routes/admin/chatbot/chat';
import knowledgeApp, { MAX_KNOWLEDGE_BODY_BYTES } from '../routes/admin/chatbot/knowledge';
import workerEntry from '../index';
import themesApp, {
  THEME_MAX_JSON_BYTES,
  createThemesApp,
  resolvePublisherKeyFromEnvJson,
} from '../routes/admin/themes';
import {
  generateEs256KeyPair,
  signEs256CompactJwt,
} from '../foundation/delegation-jwt';
import {
  RELEASE_DESCRIPTOR_TYP,
  ReleaseDescriptorPayload,
  signReleaseDescriptor,
} from '../foundation/manifest-validator';
import {
  getClientIdentifier,
  resolveAuditActorMetadata,
  resolveAuthenticatedUserId,
} from '../middlewares/rate-limiter';
import { getDb } from '../db';
import { wbAuditLogs, wbRoles, wbUsers } from '@webbios/db/src/schema';
import { and, count, eq, inArray, sql } from 'drizzle-orm';
import { sha256Hex } from '../utils/crypto';

const MIGRATION_0009_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0009_ai_providers.sql');
const MIGRATION_0010_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0010_chatbot_schema.sql');
const MIGRATION_0014_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0014_groovy_skin.sql');
const MIGRATION_0017_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0017_foundation_registry.sql');
const MIGRATION_0019_PATH = path.resolve(process.cwd(), 'apps/api/migrations/0019_theme_activation.sql');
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
      storage_bucket text NOT NULL DEFAULT 'STORAGE',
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

type MockR2Entry = {
  bytes: Uint8Array;
  contentType: string;
  etag: string;
  httpEtag: string;
  version: string;
  uploaded: Date;
  customMetadata?: Record<string, string>;
};

type MockR2Options = {
  failDeleteKeys?: Set<string>;
  failAllDeletes?: boolean;
  failHeadKeys?: Set<string>;
  failAllHeads?: boolean;
  failPutKeys?: Set<string>;
  deleteDelayMs?: number;
  onBeforePut?: (key: string, options?: R2PutOptions) => Promise<void> | void;
  onBeforeHead?: (key: string) => Promise<void> | void;
};

/**
 * Isolated mock R2 bucket reflecting Cloudflare Workers R2 conditional `put` (`onlyIf`),
 * `head`, `get`, and unconditional `delete(key)` semantics (NOTE: local mock only — live
 * Cloudflare R2 runtime remains NOT VERIFIED).
 */
function createMockR2Bucket(opts?: MockR2Options) {
  const objects = new Map<string, MockR2Entry>();
  const failDeleteKeys = opts?.failDeleteKeys ?? new Set<string>();
  const failHeadKeys = opts?.failHeadKeys ?? new Set<string>();
  const failPutKeys = opts?.failPutKeys ?? new Set<string>();
  let failAllDeletes = opts?.failAllDeletes ?? false;
  let failAllHeads = opts?.failAllHeads ?? false;
  let versionSeq = 0;
  let putCalls = 0;
  let conditionalPutCalls = 0;
  let headCalls = 0;
  let deleteCalls = 0;
  let inFlightDeletes = 0;
  let maxConcurrentDeletes = 0;

  const toR2ObjectMeta = (key: string, entry: MockR2Entry) => ({
    key,
    version: entry.version,
    size: entry.bytes.byteLength,
    etag: entry.etag,
    httpEtag: entry.httpEtag,
    uploaded: entry.uploaded,
    httpMetadata: { contentType: entry.contentType },
    customMetadata: entry.customMetadata ? { ...entry.customMetadata } : undefined,
    writeHttpMetadata(h: Headers) {
      h.set('content-type', entry.contentType);
    },
  });

  const bucket = {
    async put(
      key: string,
      value: ArrayBuffer | Uint8Array | ReadableStream,
      options?: R2PutOptions
    ) {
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

      if (opts?.onBeforePut) {
        await opts.onBeforePut(key, options);
      }
      if (failPutKeys.has(key)) {
        throw new Error(`Injected R2 put failure for ${key}`);
      }

      // Atomic conditional check reflecting Cloudflare R2 `onlyIf` semantics
      const onlyIf = options?.onlyIf;
      if (onlyIf && !(onlyIf instanceof Headers)) {
        conditionalPutCalls += 1;
        const existing = objects.get(key);
        if (onlyIf.etagDoesNotMatch === '*' && existing) {
          return null;
        }
        if (onlyIf.etagDoesNotMatch && onlyIf.etagDoesNotMatch !== '*' && existing?.etag === onlyIf.etagDoesNotMatch) {
          return null;
        }
        if (onlyIf.etagMatches && (!existing || existing.etag !== onlyIf.etagMatches)) {
          return null;
        }
      }

      versionSeq += 1;
      const etag = `etag-${versionSeq}`;
      const httpEtag = `"${etag}"`;
      const contentType =
        options?.httpMetadata && !(options.httpMetadata instanceof Headers) && options.httpMetadata.contentType
          ? options.httpMetadata.contentType
          : 'application/octet-stream';
      const entry: MockR2Entry = {
        bytes,
        contentType,
        etag,
        httpEtag,
        version: `ver-${versionSeq}`,
        uploaded: new Date(),
        customMetadata: options?.customMetadata ? { ...options.customMetadata } : undefined,
      };
      objects.set(key, entry);
      return toR2ObjectMeta(key, entry);
    },
    async head(key: string) {
      headCalls += 1;
      if (opts?.onBeforeHead) {
        await opts.onBeforeHead(key);
      }
      if (failAllHeads || failHeadKeys.has(key)) {
        throw new Error(`Injected R2 head failure for ${key}`);
      }
      const entry = objects.get(key);
      if (!entry) return null;
      return toR2ObjectMeta(key, entry);
    },
    async get(key: string) {
      const entry = objects.get(key);
      if (!entry) return null;
      return {
        ...toR2ObjectMeta(key, entry),
        body: new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(entry.bytes);
            ctrl.close();
          },
        }),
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
        if (failAllDeletes || failDeleteKeys.has(key)) {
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
    failHeadKeys,
    failPutKeys,
    setFailAllDeletes: (v: boolean) => {
      failAllDeletes = v;
    },
    setFailAllHeads: (v: boolean) => {
      failAllHeads = v;
    },
    getPutCalls: () => putCalls,
    getConditionalPutCalls: () => conditionalPutCalls,
    getHeadCalls: () => headCalls,
    getDeleteCalls: () => deleteCalls,
    getMaxConcurrentDeletes: () => maxConcurrentDeletes,
  };
}

async function setupMediaFixture(r2Opts?: MockR2Options) {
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
  const pubR2 = createMockR2Bucket();
  fix.env.PUBLIC_STORAGE = pubR2.bucket;
  fix.env.CORE_PUBLIC_CDN_URL = 'https://cdn.example.com';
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

  // 5. F-R12-02A Safe Cleanup Policy: Upload R2 success + definite D1 insert failure -> retain R2 object, 0 R2 deletes, reconciliation_required: true!
  const deletesBeforeUploadFails = fix.r2.getDeleteCalls();
  fix.raw.exec(`
    CREATE TRIGGER trg_fail_media_insert
    BEFORE INSERT ON wb_media
    BEGIN
      SELECT RAISE(ABORT, 'INJECTED_D1_INSERT_FAIL');
    END;
  `);
  const fdFailD1 = new FormData();
  fdFailD1.append('file', new File([VALID_PNG_BYTES], 'orphan-retain.png', { type: 'image/png' }));
  const uploadDefiniteFailRes = await mediaApp.fetch(
    new Request('https://api.example.com/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
      body: fdFailD1,
    }),
    fix.env
  );
  assert.equal(uploadDefiniteFailRes.status, 500);
  const definiteFailJson = (await uploadDefiniteFailRes.json()) as any;
  assert.equal(definiteFailJson.error_code, 'MEDIA_METADATA_WRITE_FAILED');
  assert.equal(definiteFailJson.cleanup_outcome, 'retained_for_reconciliation');
  assert.equal(definiteFailJson.reconciliation_required, true);
  assert.ok(!String(definiteFailJson.error || '').includes('INJECTED_D1_INSERT_FAIL'), '500 error must stay sanitized');
  assert.equal(fix.r2.getDeleteCalls(), deletesBeforeUploadFails, 'Must NOT call unconditional R2 delete on upload D1 failure');
  assert.equal(fix.r2.objects.size, 1, 'R2 object must be retained for reconciliation on definite D1 failure');
  fix.raw.exec(`DROP TRIGGER trg_fail_media_insert;`);

  // 6. Upload R2 success + uncertain/indeterminate D1 commit outcome -> retain R2 object, 0 R2 deletes, reconciliation_required: true!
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
  const uncertainJson = (await uploadUncertainRes.json()) as any;
  assert.equal(uncertainJson.cleanup_outcome, 'retained_for_reconciliation');
  assert.equal(uncertainJson.reconciliation_required, true);
  assert.ok(!String(uncertainJson.error || '').includes('D1_NETWORK_TIMEOUT_UNCERTAIN'), '500 error must stay sanitized');
  assert.equal(
    fix.r2.getDeleteCalls(),
    deletesBeforeUncertain,
    'Must NOT delete R2 object when D1 commit outcome is uncertain'
  );
  assert.equal(fix.r2.objects.size, 2);
});

// ============================================================================
// Suite 6: R12-A1 (F-R12-01) Original AbortSignal Preservation, Pre-Handoff Re-Checks & Read-Only Budget Cleanup
// ============================================================================
test('R12-A1 (F-R12-01): preserves original AbortSignal on buffered Request, aborts pre-handoff with zero side effects, cleans up read budget before downstream, and preserves parser semantics', async () => {
  // 1. Client aborts AFTER stream buffering completes / BEFORE downstream handoff -> 499 + zero downstream execution
  let postBufferDownstreamCalls = 0;
  const app = new Hono();
  app.post('/json', createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', timeoutMs: 1000 }), async (c) => {
    postBufferDownstreamCalls += 1;
    const parsed = await c.req.json();
    return c.json({ ok: true, parsed });
  });

  const abortAfterBufferCtrl = new AbortController();
  const abortAfterBufferStream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(JSON.stringify({ action: 'create' })));
      ctrl.close();
      // Client aborts immediately after final bytes are buffered, before middleware hands off to downstream
      abortAfterBufferCtrl.abort();
    },
  });
  const resAbortAfterBuffer = await app.fetch(
    new Request('https://api.example.com/json', {
      method: 'POST',
      signal: abortAfterBufferCtrl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: abortAfterBufferStream,
      // @ts-expect-error Node fetch duplex
      duplex: 'half',
    })
  );
  assert.equal(resAbortAfterBuffer.status, 499);
  assert.equal(postBufferDownstreamCalls, 0, 'Downstream must NOT execute when client aborts before handoff');

  // 2. Remaining read budget exhausted AFTER JSON validation / BEFORE downstream handoff -> 504 + zero downstream execution
  const origDateNow = Date.now;
  let fakeNowOffset = 0;
  try {
    Date.now = () => origDateNow() + fakeNowOffset;
    const expireDuringBufferStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(JSON.stringify({ ok: 1 })));
        ctrl.close();
        // Advance wall clock past the 1000ms read budget before JSON validation finishes / handoff occurs
        fakeNowOffset = 1500;
      },
    });
    const resBudgetExhausted = await app.fetch(
      new Request('https://api.example.com/json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: expireDuringBufferStream,
        // @ts-expect-error Node fetch duplex
        duplex: 'half',
      })
    );
    assert.equal(resBudgetExhausted.status, 504);
    assert.equal(postBufferDownstreamCalls, 0, 'Downstream must NOT execute when read budget is exhausted before handoff');
  } finally {
    Date.now = origDateNow;
  }

  // 3. Signal propagation AFTER handoff + read budget cleanup (must NOT turn body-read timeout into whole-request wall-clock kill!)
  let downstreamObservedInitialAborted: boolean | null = null;
  let downstreamAbortEventFired = false;
  let downstreamSignalRef: AbortSignal | null = null;
  let releaseDownstream!: () => void;
  const downstreamReady = new Promise<void>((resolve) => {
    releaseDownstream = resolve;
  });

  const propagationApp = new Hono();
  propagationApp.post(
    '/propagate',
    createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', timeoutMs: 1000 }),
    async (c) => {
      const body = await c.req.json();
      downstreamSignalRef = c.req.raw.signal;
      downstreamObservedInitialAborted = c.req.raw.signal.aborted;
      c.req.raw.signal.addEventListener('abort', () => {
        downstreamAbortEventFired = true;
      });
      releaseDownstream();
      // Wait for abort to arrive after handoff (bounded wait)
      await new Promise<void>((resolve) => {
        if (c.req.raw.signal.aborted) {
          resolve();
          return;
        }
        c.req.raw.signal.addEventListener('abort', () => resolve(), { once: true });
        setTimeout(resolve, 500);
      });
      return c.json({ ok: true, body, aborted: c.req.raw.signal.aborted });
    }
  );

  // Spy on the Request's AbortSignal listener registration to prove body-limit cleans up its listener before downstream
  const postHandoffCtrl = new AbortController();
  const propRequest = new Request('https://api.example.com/propagate', {
    method: 'POST',
    signal: postHandoffCtrl.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ step: 'propagate' }),
  });
  const addedListeners = new Set<unknown>();
  const removedListeners = new Set<unknown>();
  const origAdd = propRequest.signal.addEventListener.bind(propRequest.signal);
  const origRemove = propRequest.signal.removeEventListener.bind(propRequest.signal);
  propRequest.signal.addEventListener = ((type: string, listener: any, options?: any) => {
    if (type === 'abort') addedListeners.add(listener);
    return origAdd(type, listener, options);
  }) as any;
  propRequest.signal.removeEventListener = ((type: string, listener: any, options?: any) => {
    if (type === 'abort') removedListeners.add(listener);
    return origRemove(type, listener, options);
  }) as any;

  const propPromise = propagationApp.fetch(propRequest);
  await downstreamReady;
  assert.equal(downstreamObservedInitialAborted, false);
  // Read-budget listener was registered and that exact listener was removed in `finally` before downstream started
  assert.ok(addedListeners.size >= 1, 'Middleware must register abort listener during body read');
  assert.equal(removedListeners.size, 1, 'Middleware must clean up its abort listener before handoff');
  for (const fn of removedListeners) {
    assert.ok(addedListeners.has(fn), 'Removed listener must match a previously registered abort listener');
  }

  // Now abort the ORIGINAL client controller AFTER handoff -> downstream c.req.raw.signal MUST observe abort!
  postHandoffCtrl.abort();
  const propRes = await propPromise;
  assert.equal(propRes.status, 200);
  const propJson = (await propRes.json()) as any;
  assert.deepEqual(propJson.body, { step: 'propagate' });
  assert.equal(propJson.aborted, true, 'Original AbortSignal must propagate to downstream c.req.raw.signal');
  assert.equal(downstreamAbortEventFired, true, 'Downstream abort event must fire when original signal aborts');
  assert.equal(downstreamSignalRef?.aborted, true);

  // 4. Positive control: read budget (1000ms) does NOT kill a slow downstream handler (1150ms) after fast body read!
  const slowDownstreamApp = new Hono();
  slowDownstreamApp.post(
    '/slow-downstream',
    createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', timeoutMs: 1000 }),
    async (c) => {
      const payload = await c.req.json();
      await new Promise((r) => setTimeout(r, 1150));
      return c.json({ ok: true, payload, aborted: c.req.raw.signal.aborted });
    }
  );
  const slowDownstreamRes = await slowDownstreamApp.fetch(
    new Request('https://api.example.com/slow-downstream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slow: true }),
    })
  );
  assert.equal(slowDownstreamRes.status, 200);
  const slowDownstreamJson = (await slowDownstreamRes.json()) as any;
  assert.deepEqual(slowDownstreamJson, { ok: true, payload: { slow: true }, aborted: false });

  // 5. Real mediaApp zero-side-effect proof when aborted BEFORE handoff (POST /folders & POST /upload)
  const fix = await setupMediaFixture();
  const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');

  const preAbortedCtrl = new AbortController();
  preAbortedCtrl.abort();
  const abortedFolderRes = await mediaApp.fetch(
    new Request('https://api.example.com/folders', {
      method: 'POST',
      signal: preAbortedCtrl.signal,
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'ShouldNotExist' }),
    }),
    fix.env
  );
  assert.equal(abortedFolderRes.status, 499);
  assert.equal((fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_media`).get() as { cnt: number }).cnt, 0);

  const fdAborted = new FormData();
  fdAborted.append('file', new File([VALID_PNG_BYTES], 'aborted.png', { type: 'image/png' }));
  const abortedUploadRes = await mediaApp.fetch(
    new Request('https://api.example.com/upload', {
      method: 'POST',
      signal: preAbortedCtrl.signal,
      headers: { Authorization: `Bearer ${ownerJwt}` },
      body: fdAborted,
    }),
    fix.env
  );
  assert.equal(abortedUploadRes.status, 499);
  assert.equal(fix.r2.getPutCalls(), 0, 'Aborted upload before handoff must perform zero R2 puts');
  assert.equal((fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_media`).get() as { cnt: number }).cnt, 0);

  // 6. Valid multipart positive control on mediaApp confirms parser semantics preserved
  const fdOk = new FormData();
  fdOk.append('file', new File([VALID_PNG_BYTES], 'ok-signal.png', { type: 'image/png' }));
  const okUploadRes = await mediaApp.fetch(
    new Request('https://api.example.com/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}` },
      body: fdOk,
    }),
    fix.env
  );
  assert.equal(okUploadRes.status, 200);
  assert.equal((fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_media`).get() as { cnt: number }).cnt, 1);
});

// ============================================================================
// Suite 7: R12-A1/A2 (F-R12-02 / F-R12-02A) Atomic R2 Conditional Create, Collision, Concurrent Create & Safe Retain Policy
// ============================================================================
test('R12-A1/A2 (F-R12-02 / F-R12-02A): enforces atomic R2 conditional create (onlyIf), prevents overwrite on collision/concurrent create, retains object with zero R2 delete on all upload failures, and preserves legitimate DELETE', async () => {
  // Pure unit checks for ownership matcher
  assert.equal(
    doesR2ObjectMatchUploadOwnership(
      { etag: 'e1', version: 'v1', customMetadata: { uploadId: 'id1', uploadToken: 'tok1' } },
      { etag: 'e1', version: 'v1' },
      'id1',
      'tok1'
    ),
    true
  );
  assert.equal(
    doesR2ObjectMatchUploadOwnership(
      { etag: 'e2', version: 'v1', customMetadata: { uploadId: 'id1', uploadToken: 'tok1' } },
      { etag: 'e1', version: 'v1' },
      'id1',
      'tok1'
    ),
    false
  );
  assert.equal(
    doesR2ObjectMatchUploadOwnership(
      { etag: 'e1', version: 'v1', customMetadata: { uploadId: 'id1', uploadToken: 'other-tok' } },
      { etag: 'e1', version: 'v1' },
      'id1',
      'tok1'
    ),
    false
  );

  // Helper to force deterministic r2Key collision across real POST /upload calls WITHOUT changing key layout
  const withDeterministicKeyCollision = async <T>(fn: () => Promise<T>): Promise<T> => {
    const origNow = Date.now;
    const origGetRandomValues = crypto.getRandomValues.bind(crypto);
    let randomCallIdx = 0;
    try {
      Date.now = () => 1700000000000;
      (crypto as any).getRandomValues = (arr: Uint8Array) => {
        // Each ulid() invokes getRandomValues 16 times; every upload calls ulid() 3 times (r2Key, mediaId, uploadToken).
        // Make the 1st ulid() (r2Key suffix) deterministic ('000000') while keeping mediaId & uploadToken unique!
        const posInUpload = randomCallIdx % 48;
        randomCallIdx += 1;
        if (posInUpload < 16) {
          arr.fill(0);
          return arr;
        }
        return origGetRandomValues(arr);
      };
      return await fn();
    } finally {
      Date.now = origNow;
      (crypto as any).getRandomValues = origGetRandomValues;
    }
  };

  // 1. Pre-existing object collision: atomic conditional create MUST return 409 without overwriting, inserting D1, or deleting existing object!
  {
    const fix = await setupMediaFixture();
    const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');
    const collidingKey = 'Uploads/usr-owner-1700000000000-000000.png';
    const existingBytes = new Uint8Array([...VALID_PNG_BYTES, 0xaa, 0xbb, 0xcc]);
    await fix.r2.bucket.put(collidingKey, existingBytes, {
      httpMetadata: { contentType: 'image/png' },
      customMetadata: { uploadId: 'foreign-existing', uploadToken: 'foreign-tok' },
    });
    const deletesBefore = fix.r2.getDeleteCalls();

    await withDeterministicKeyCollision(async () => {
      const fd = new FormData();
      fd.append('file', new File([VALID_PNG_BYTES], 'collide.png', { type: 'image/png' }));
      const res = await mediaApp.fetch(
        new Request('https://api.example.com/upload', {
          method: 'POST',
          headers: { Authorization: `Bearer ${ownerJwt}` },
          body: fd,
        }),
        fix.env
      );
      assert.equal(res.status, 409);
      const json = (await res.json()) as any;
      assert.equal(json.error_code, 'STORAGE_KEY_COLLISION');
      assert.equal(json.retryable, true);
    });

    assert.equal(fix.r2.getConditionalPutCalls(), 1, 'Upload must use atomic R2 conditional put (onlyIf)');
    assert.equal(fix.r2.getDeleteCalls(), deletesBefore, 'Collision must NEVER delete pre-existing R2 object');
    assert.deepEqual(fix.r2.objects.get(collidingKey)?.bytes, existingBytes, 'Existing R2 object bytes must NOT be overwritten');
    assert.equal(fix.r2.objects.get(collidingKey)?.customMetadata?.uploadId, 'foreign-existing');
    assert.equal((fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_media`).get() as { cnt: number }).cnt, 0);
  }

  // 2. Concurrent create race on the exact same r2Key -> deterministic [200, 409], winner preserved, zero overwrite/delete!
  {
    let arrivedAtPut = 0;
    let releasePutBarrier!: () => void;
    const putBarrier = new Promise<void>((resolve) => {
      releasePutBarrier = resolve;
    });
    const fix = await setupMediaFixture({
      async onBeforePut() {
        arrivedAtPut += 1;
        if (arrivedAtPut >= 2) {
          releasePutBarrier();
        } else {
          await putBarrier;
        }
      },
    });
    const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');

    const bytesA = new Uint8Array([...VALID_PNG_BYTES, 0x11]);
    const bytesB = new Uint8Array([...VALID_PNG_BYTES, 0x22]);

    const [resA, resB] = await withDeterministicKeyCollision(async () => {
      const fdA = new FormData();
      fdA.append('file', new File([bytesA], 'race-a.png', { type: 'image/png' }));
      const fdB = new FormData();
      fdB.append('file', new File([bytesB], 'race-b.png', { type: 'image/png' }));
      return Promise.all([
        mediaApp.fetch(
          new Request('https://api.example.com/upload', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ownerJwt}` },
            body: fdA,
          }),
          fix.env
        ),
        mediaApp.fetch(
          new Request('https://api.example.com/upload', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ownerJwt}` },
            body: fdB,
          }),
          fix.env
        ),
      ]);
    });

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409], 'Concurrent conditional create must yield exactly one 200 and one 409');
    assert.equal(fix.r2.getDeleteCalls(), 0, 'Loser of concurrent create must NEVER delete winner object');
    assert.equal(fix.r2.objects.size, 1);

    const winnerRes = resA.status === 200 ? resA : resB;
    const winnerJson = (await winnerRes.json()) as any;
    const storedEntry = fix.r2.objects.get(winnerJson.data.r2Key);
    assert.ok(storedEntry, 'Winner R2 object must remain intact');
    assert.equal(storedEntry?.customMetadata?.uploadId, winnerJson.data.id);
    assert.equal((fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_media`).get() as { cnt: number }).cnt, 1);
  }

  // 3. Matching ownership + D1 absent on failed D1 insert -> F-R12-02A STILL retains object (0 R2 deletes, never treats HEAD/probe as CAS)!
  {
    const fix = await setupMediaFixture();
    const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');
    fix.raw.exec(`
      CREATE TRIGGER trg_fail_insert_match_retain
      BEFORE INSERT ON wb_media
      BEGIN
        SELECT RAISE(ABORT, 'INJECTED_DEFINITE_D1_FAIL');
      END;
    `);

    const fd = new FormData();
    fd.append('file', new File([VALID_PNG_BYTES], 'matching-owner-retain.png', { type: 'image/png' }));
    const res = await mediaApp.fetch(
      new Request('https://api.example.com/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}` },
        body: fd,
      }),
      fix.env
    );
    assert.equal(res.status, 500);
    const json = (await res.json()) as any;
    assert.equal(json.error_code, 'MEDIA_METADATA_WRITE_FAILED');
    assert.equal(json.cleanup_outcome, 'retained_for_reconciliation');
    assert.equal(json.reconciliation_required, true);
    assert.ok(typeof json.reconciliation?.mediaId === 'string' && json.reconciliation.mediaId.length > 0);
    assert.ok(typeof json.reconciliation?.objectEtag === 'string' && json.reconciliation.objectEtag.length > 0);
    assert.ok(!String(json.error || '').includes('INJECTED_DEFINITE_D1_FAIL'), '500 error must stay sanitized');
    assert.equal(fix.r2.getDeleteCalls(), 0, 'Must NEVER execute unconditional R2 delete even when ownership matches');
    assert.equal(fix.r2.objects.size, 1);
    const [retainedKey, retainedObj] = Array.from(fix.r2.objects.entries())[0];
    assert.equal(retainedObj.customMetadata?.uploadId, json.reconciliation.mediaId);
    // Confirm via independent head() that ownership matches yet object was safely retained (0 deletes)
    const headCheck = await fix.r2.bucket.head(retainedKey);
    assert.equal(
      doesR2ObjectMatchUploadOwnership(
        headCheck,
        { etag: retainedObj.etag, version: retainedObj.version },
        retainedObj.customMetadata!.uploadId,
        retainedObj.customMetadata!.uploadToken
      ),
      true
    );
    fix.raw.exec(`DROP TRIGGER trg_fail_insert_match_retain;`);
  }

  // 4. Simulated external replacement / ownership mismatch during D1 failure -> 0 R2 deletes, foreign object preserved!
  {
    const fix = await setupMediaFixture();
    const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');
    const foreignBytes = new Uint8Array([...VALID_PNG_BYTES, 0xde, 0xad, 0xbe, 0xef]);
    const replaceDuringInsertDb = {
      prepare(query: string) {
        if (/INSERT INTO [`"]?wb_media[`"]?/i.test(query)) {
          const failStmt: any = {
            bind() {
              return failStmt;
            },
            async run() {
              // Simulate an external writer replacing the R2 object before upload error handling runs
              for (const [k, entry] of fix.r2.objects.entries()) {
                fix.r2.objects.set(k, {
                  ...entry,
                  bytes: foreignBytes,
                  etag: 'etag-external-999',
                  httpEtag: '"etag-external-999"',
                  version: 'ver-external-999',
                  customMetadata: { uploadId: 'external-id', uploadToken: 'external-tok' },
                });
              }
              throw new Error('INJECTED_INSERT_FAIL_EXTERNAL_REPLACE');
            },
            async all() {
              return this.run();
            },
            async raw() {
              return this.run();
            },
            async first() {
              return this.run();
            },
          };
          return failStmt;
        }
        return fix.db.prepare(query);
      },
      batch: (stmts: any[]) => fix.db.batch(stmts),
      exec: (s: string) => fix.db.exec(s),
    } as unknown as D1Database;

    const fd = new FormData();
    fd.append('file', new File([VALID_PNG_BYTES], 'external-replace.png', { type: 'image/png' }));
    const res = await mediaApp.fetch(
      new Request('https://api.example.com/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}` },
        body: fd,
      }),
      { ...fix.env, DB: replaceDuringInsertDb }
    );
    assert.equal(res.status, 500);
    const json = (await res.json()) as any;
    assert.equal(json.cleanup_outcome, 'retained_for_reconciliation');
    assert.equal(json.reconciliation_required, true);
    assert.ok(!String(json.error || '').includes('INJECTED_INSERT_FAIL_EXTERNAL_REPLACE'));
    assert.equal(fix.r2.getDeleteCalls(), 0, 'External replacement must NEVER be deleted on upload failure');
    assert.equal(fix.r2.objects.size, 1);
    const [, survivingObj] = Array.from(fix.r2.objects.entries())[0];
    assert.deepEqual(survivingObj.bytes, foreignBytes, 'Externally replaced object bytes must remain intact');
    assert.equal(survivingObj.etag, 'etag-external-999');
  }

  // 5. D1 insert throws AFTER actually committing (post-commit transport error) -> 0 R2 deletes, committed D1 row & R2 object both preserved!
  {
    const fix = await setupMediaFixture();
    const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');
    const commitThenThrowDb = {
      prepare(query: string) {
        const inner = fix.db.prepare(query);
        if (/INSERT INTO [`"]?wb_media[`"]?/i.test(query)) {
          const wrapped: any = {
            bind(...args: unknown[]) {
              inner.bind(...args);
              return wrapped;
            },
            async run() {
              await inner.run();
              throw new Error('INJECTED_POST_COMMIT_TRANSPORT_ERR');
            },
            async all() {
              await inner.all();
              throw new Error('INJECTED_POST_COMMIT_TRANSPORT_ERR');
            },
            async raw() {
              await inner.raw();
              throw new Error('INJECTED_POST_COMMIT_TRANSPORT_ERR');
            },
            async first() {
              await inner.first();
              throw new Error('INJECTED_POST_COMMIT_TRANSPORT_ERR');
            },
          };
          return wrapped;
        }
        return inner;
      },
      batch: (stmts: any[]) => fix.db.batch(stmts),
      exec: (s: string) => fix.db.exec(s),
    } as unknown as D1Database;

    const fd = new FormData();
    fd.append('file', new File([VALID_PNG_BYTES], 'post-commit-err.png', { type: 'image/png' }));
    const res = await mediaApp.fetch(
      new Request('https://api.example.com/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}` },
        body: fd,
      }),
      { ...fix.env, DB: commitThenThrowDb }
    );
    assert.equal(res.status, 500);
    const json = (await res.json()) as any;
    assert.equal(json.cleanup_outcome, 'retained_for_reconciliation');
    assert.equal(json.reconciliation_required, true);
    assert.ok(!String(json.error || '').includes('INJECTED_POST_COMMIT_TRANSPORT_ERR'));
    assert.equal(fix.r2.getDeleteCalls(), 0, 'Must NOT delete R2 object on post-commit D1 transport error');
    assert.equal(fix.r2.objects.size, 1);
    assert.equal((fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_media`).get() as { cnt: number }).cnt, 1);
  }

  // 6. Uncertain R2 put failure (STORAGE.put throws) -> sanitized 500 + reconciliation_required, 0 D1 inserts, 0 R2 deletes!
  {
    const fix = await setupMediaFixture({
      onBeforePut() {
        throw new Error('INJECTED_R2_PUT_UNCERTAIN_NETWORK');
      },
    });
    const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');

    const fd = new FormData();
    fd.append('file', new File([VALID_PNG_BYTES], 'put-uncertain.png', { type: 'image/png' }));
    const res = await mediaApp.fetch(
      new Request('https://api.example.com/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}` },
        body: fd,
      }),
      fix.env
    );
    assert.equal(res.status, 500);
    const json = (await res.json()) as any;
    assert.equal(json.error_code, 'MEDIA_STORAGE_WRITE_FAILED');
    assert.equal(json.cleanup_outcome, 'retained_for_reconciliation');
    assert.equal(json.reconciliation_required, true);
    assert.ok(!String(json.error || '').includes('INJECTED_R2_PUT_UNCERTAIN_NETWORK'), '500 error must stay sanitized');
    assert.equal(fix.r2.getDeleteCalls(), 0, 'Uncertain R2 put must NEVER trigger R2 delete');
    assert.equal((fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_media`).get() as { cnt: number }).cnt, 0);
  }

  // 7. Successful upload positive control + legitimate authorized DELETE /:id still removes both R2 & D1 cleanly!
  {
    const fix = await setupMediaFixture();
    const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');
    const fd = new FormData();
    fd.append('file', new File([VALID_PNG_BYTES], 'clean-success.png', { type: 'image/png' }));
    const res = await mediaApp.fetch(
      new Request('https://api.example.com/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}` },
        body: fd,
      }),
      fix.env
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as any;
    assert.equal(json.success, true);
    assert.equal(json.data.visibility, 'private');
    assert.equal(fix.r2.getConditionalPutCalls(), 1);
    assert.equal(fix.r2.getDeleteCalls(), 0);
    const stored = fix.r2.objects.get(json.data.r2Key);
    assert.ok(stored);
    assert.equal(stored?.customMetadata?.uploadId, json.data.id);
    assert.ok(typeof stored?.customMetadata?.uploadToken === 'string' && stored.customMetadata.uploadToken.length > 0);

    // Legitimate authorized single DELETE /:id remains fully enabled
    const delRes = await mediaApp.fetch(
      new Request(`https://api.example.com/${json.data.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${ownerJwt}` },
      }),
      fix.env
    );
    assert.equal(delRes.status, 200);
    assert.equal(fix.r2.getDeleteCalls(), 1);
    assert.equal(fix.r2.objects.size, 0);
    assert.equal((fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_media`).get() as { cnt: number }).cnt, 0);
  }
});

// ============================================================================
// Batch B (R13) Shared Isolated Fixture: AI + Chatbot (node:sqlite + mock AI/KV/Vectorize, zero network)
// ============================================================================
async function setupAiChatbotFixture(opts?: { streamDelayMs?: number }) {
  const fix = await setupMediaFixture();
  fix.raw.exec(fs.readFileSync(MIGRATION_0009_PATH, 'utf8'));
  fix.raw.exec(fs.readFileSync(MIGRATION_0010_PATH, 'utf8'));
  fix.raw.exec(fs.readFileSync(MIGRATION_0014_PATH, 'utf8'));

  // Add AI & Chatbot RBAC permissions (viewer gets dashboard:view only; owner gets full wildcard via role slug='owner')
  fix.raw.exec(`
    INSERT INTO wb_permissions (id, slug, name, module) VALUES
      ('p-dash-view', 'dashboard:view', 'View Dashboard', 'dashboard'),
      ('p-set-view', 'settings:view', 'View Settings', 'settings'),
      ('p-set-edit', 'settings:edit', 'Edit Settings', 'settings');
    INSERT INTO wb_role_permissions (role_id, permission_id) VALUES
      ('role-viewer', 'p-dash-view');
  `);

  let aiRunCalls = 0;
  const mockAi = {
    async run(_model: string, inputs: Record<string, unknown>) {
      aiRunCalls += 1;
      if (Array.isArray(inputs.text)) {
        return { data: (inputs.text as string[]).map(() => [0.1, 0.2, 0.3]) };
      }
      if (inputs.stream === true) {
        const delayMs = opts?.streamDelayMs ?? 10;
        const enc = new TextEncoder();
        return new ReadableStream<Uint8Array>({
          async start(ctrl) {
            ctrl.enqueue(enc.encode('data: {"response":"Hello "}\n\n'));
            await new Promise((r) => setTimeout(r, delayMs));
            ctrl.enqueue(enc.encode('data: {"response":"World"}\n\n'));
            ctrl.enqueue(enc.encode('data: [DONE]\n\n'));
            ctrl.close();
          },
        });
      }
      return { response: 'Mock AI response' };
    },
  };

  const kvStore = new Map<string, string>();
  const mockKv = {
    async get(key: string) {
      return kvStore.get(key) ?? null;
    },
    async put(key: string, value: string) {
      kvStore.set(key, value);
    },
    async delete(key: string) {
      kvStore.delete(key);
    },
  };

  const mockVectorIndex = {
    async query() {
      return { matches: [] };
    },
    async upsert() {
      return { count: 0 };
    },
    async deleteByIds() {
      return { count: 0 };
    },
  };

  const env = {
    ...fix.env,
    AI: mockAi,
    CACHE_KV: mockKv,
    VECTOR_INDEX: mockVectorIndex,
  } as any;

  return {
    ...fix,
    env,
    kvStore,
    getAiRunCalls: () => aiRunCalls,
  };
}

// ============================================================================
// Suite 8: R13 Batch B — AI 8 zValidator Endpoints, F-R13-02 credentialsEnc Strip, Body/Depth/Content-Type/Pre-Zod Guards
// ============================================================================
test('R13 Batch B (ai.ts): enforces auth/RBAC order, 32KiB/256KiB stream caps, depth<=10, JSON Content-Type, pre-Zod array caps, boundary validation, sanitized errors & F-R13-02 credentialsEnc stripping across all 8 AI endpoints', async () => {
  const origFetch = globalThis.fetch;
  let realNetworkCalls = 0;
  globalThis.fetch = (async () => {
    realNetworkCalls += 1;
    throw new Error('UNEXPECTED_EXTERNAL_NETWORK_CALL');
  }) as typeof fetch;

  try {
    const fix = await setupAiChatbotFixture();
    const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');
    const viewerJwt = await fix.makeJwt('usr-viewer', 'sid-viewer', 'viewer');
    const noneJwt = await fix.makeJwt('usr-none', 'sid-none', 'none');

    // 1. Positive SDK contracts across all 8 AI zValidator endpoints + F-R13-02 credentialsEnc stripping
    const createProvRes = await aiApp.fetch(
      new Request('https://api.example.com/providers', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          provider: 'cloudflare',
          displayName: 'CF Primary',
          credentials: { accountId: 'acc_123456', apiToken: 'cf_secret_token_alpha' },
        }),
      }),
      fix.env
    );
    assert.equal(createProvRes.status, 201);
    const createProvText = await createProvRes.text();
    const createProvJson = JSON.parse(createProvText);
    assert.equal(createProvJson.success, true);
    assert.equal(createProvJson.data.displayName, 'CF Primary');
    assert.equal(createProvJson.data.provider, 'cloudflare');
    assert.equal(createProvJson.data.hasCredentials, true);
    assert.equal('credentialsEnc' in createProvJson.data, false, 'F-R13-02: POST /providers must strip credentialsEnc');
    assert.ok(!createProvText.includes('cf_secret_token_alpha'), 'Raw secret must never appear in POST /providers response');
    const providerId = createProvJson.data.id as string;

    const updateProvRes = await aiApp.fetch(
      new Request(`https://api.example.com/providers/${providerId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: 'CF Primary Updated',
          isActive: true,
          credentials: { accountId: 'acc_123456', apiToken: 'cf_secret_token_beta' },
        }),
      }),
      fix.env
    );
    assert.equal(updateProvRes.status, 200);
    const updateProvText = await updateProvRes.text();
    const updateProvJson = JSON.parse(updateProvText);
    assert.equal(updateProvJson.data.displayName, 'CF Primary Updated');
    assert.equal(updateProvJson.data.isActive, true);
    assert.equal(updateProvJson.data.hasCredentials, true);
    assert.equal('credentialsEnc' in updateProvJson.data, false, 'F-R13-02: PUT /providers/:id must strip credentialsEnc');
    assert.ok(!updateProvText.includes('cf_secret_token_beta'));

    const createChatModelRes = await aiApp.fetch(
      new Request('https://api.example.com/models', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId,
          modelType: 'chat',
          modelId: '@cf/zhipuai/glm-4.7-flash',
          displayName: 'GLM Flash',
          maxTokens: 4096,
          temperature: 0.7,
        }),
      }),
      fix.env
    );
    assert.equal(createChatModelRes.status, 201);
    const chatModelId = ((await createChatModelRes.json()) as any).data.id as string;

    const createEmbedModelRes = await aiApp.fetch(
      new Request('https://api.example.com/models', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId,
          modelType: 'embedding',
          modelId: '@cf/baai/bge-m3',
          displayName: 'BGE M3',
          dimensions: 1024,
        }),
      }),
      fix.env
    );
    assert.equal(createEmbedModelRes.status, 201);
    const embedModelId = ((await createEmbedModelRes.json()) as any).data.id as string;

    const updateModelRes = await aiApp.fetch(
      new Request(`https://api.example.com/models/${chatModelId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayName: 'GLM Flash v2', maxTokens: 8192, temperature: 0.5 }),
      }),
      fix.env
    );
    assert.equal(updateModelRes.status, 200);
    assert.equal(((await updateModelRes.json()) as any).data.displayName, 'GLM Flash v2');

    const setDefEmbedRes = await aiApp.fetch(
      new Request(`https://api.example.com/models/${embedModelId}/default`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ modelType: 'embedding' }),
      }),
      fix.env
    );
    assert.equal(setDefEmbedRes.status, 200);

    // Positive POST /chat (with 40 KiB content > 32 KiB CRUD cap, proving 256 KiB cap on AI ops!)
    const validChatRes = await aiApp.fetch(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelConfigId: chatModelId,
          messages: [
            { role: 'system', content: 'You are concise.' },
            { role: 'user', content: 'x'.repeat(20_000) },
            { role: 'user', content: 'y'.repeat(20_000) },
          ],
          options: { temperature: 0.4, maxTokens: 512 },
        }),
      }),
      fix.env
    );
    assert.equal(validChatRes.status, 200);
    assert.equal(((await validChatRes.json()) as any).data.content, 'Mock AI response');

    // Positive POST /chat/stream (SSE preserved)
    const validStreamRes = await aiApp.fetch(
      new Request('https://api.example.com/chat/stream', {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelConfigId: chatModelId,
          messages: [{ role: 'user', content: 'Stream please' }],
        }),
      }),
      fix.env
    );
    assert.equal(validStreamRes.status, 200);
    assert.equal(validStreamRes.headers.get('content-type'), 'text/event-stream');
    const sseText = await validStreamRes.text();
    assert.ok(sseText.includes('Hello ') && sseText.includes('World') && sseText.includes('[DONE]'));

    // Positive POST /embed
    const validEmbedRes = await aiApp.fetch(
      new Request('https://api.example.com/embed', {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ texts: ['alpha', 'beta'] }),
      }),
      fix.env
    );
    assert.equal(validEmbedRes.status, 200);
    assert.equal(((await validEmbedRes.json()) as any).data.embeddings.length, 2);

    const aiCallsAfterPositives = fix.getAiRunCalls();

    // 2. Auth & RBAC ordering BEFORE body guard / Zod (oversized body without auth -> 401; without settings:edit -> 403)
    const unauthBigRes = await aiApp.fetch(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'x'.repeat(MAX_AI_OPERATION_BODY_BYTES + 1024),
      }),
      fix.env
    );
    assert.equal(unauthBigRes.status, 401);

    const viewerProvBigRes = await aiApp.fetch(
      new Request('https://api.example.com/providers', {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
        body: 'x'.repeat(MAX_AI_CRUD_BODY_BYTES + 1024),
      }),
      fix.env
    );
    assert.equal(viewerProvBigRes.status, 403);

    const noneChatBigRes = await aiApp.fetch(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${noneJwt}`, 'Content-Type': 'application/json' },
        body: 'x'.repeat(MAX_AI_OPERATION_BODY_BYTES + 1024),
      }),
      fix.env
    );
    assert.equal(noneChatBigRes.status, 403);

    // 3. Actual chunked stream overflow (>32KiB CRUD, >256KiB AI ops), deep JSON, malformed JSON, unsupported Content-Type
    let crudCancelled = false;
    const crudOverStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        ctrl.enqueue(new Uint8Array(16 * 1024).fill(0x20));
      },
      cancel() {
        crudCancelled = true;
      },
    });
    const crudOverRes = await aiApp.fetch(
      new Request('https://api.example.com/providers', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: crudOverStream,
        // @ts-expect-error Node fetch duplex
        duplex: 'half',
      }),
      fix.env
    );
    assert.equal(crudOverRes.status, 413);
    assert.equal(crudCancelled, true);

    let aiOpCancelled = false;
    const aiOpOverStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        ctrl.enqueue(new Uint8Array(64 * 1024).fill(0x20));
      },
      cancel() {
        aiOpCancelled = true;
      },
    });
    const aiOpOverRes = await aiApp.fetch(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
        body: aiOpOverStream,
        // @ts-expect-error Node fetch duplex
        duplex: 'half',
      }),
      fix.env
    );
    assert.equal(aiOpOverRes.status, 413);
    assert.equal(aiOpCancelled, true);

    const deepAiRes = await aiApp.fetch(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
        body: '{"a":'.repeat(12) + '1' + '}'.repeat(12),
      }),
      fix.env
    );
    assert.equal(deepAiRes.status, 400);
    assert.equal(((await deepAiRes.json()) as any).error_code, 'JSON_DEPTH_EXCEEDED');

    const badJsonAiRes = await aiApp.fetch(
      new Request('https://api.example.com/embed', {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
        body: '{not-json',
      }),
      fix.env
    );
    assert.equal(badJsonAiRes.status, 400);
    assert.equal(((await badJsonAiRes.json()) as any).error_code, 'INVALID_JSON_BODY');

    const badCtAiRes = await aiApp.fetch(
      new Request('https://api.example.com/embed', {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'text/plain' },
        body: JSON.stringify({ texts: ['hello'] }),
      }),
      fix.env
    );
    assert.equal(badCtAiRes.status, 415);
    assert.equal(((await badCtAiRes.json()) as any).error_code, 'UNSUPPORTED_MEDIA_TYPE');

    const arrayRootRes = await aiApp.fetch(
      new Request('https://api.example.com/models', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify([{ bad: true }]),
      }),
      fix.env
    );
    assert.equal(arrayRootRes.status, 400);
    assert.equal(((await arrayRootRes.json()) as any).error_code, 'INVALID_REQUEST_BODY');

    // 4. Pre-Zod array cardinality rejection BEFORE Zod element traversal (GHSA-mrhx-c7xc-m3w5 runtime guard)
    const overMessagesRes = await aiApp.fetch(
      new Request('https://api.example.com/chat', {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelConfigId: chatModelId,
          messages: Array.from({ length: MAX_AI_CHAT_MESSAGES + 1 }, () => 12345),
        }),
      }),
      fix.env
    );
    assert.equal(overMessagesRes.status, 400);
    assert.equal(((await overMessagesRes.json()) as any).error_code, 'ARRAY_LIMIT_EXCEEDED');

    const overStreamMessagesRes = await aiApp.fetch(
      new Request('https://api.example.com/chat/stream', {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          modelConfigId: chatModelId,
          messages: Array.from({ length: MAX_AI_CHAT_MESSAGES + 1 }, () => ({ role: 'user', content: 'hi' })),
        }),
      }),
      fix.env
    );
    assert.equal(overStreamMessagesRes.status, 400);
    assert.equal(((await overStreamMessagesRes.json()) as any).error_code, 'ARRAY_LIMIT_EXCEEDED');

    const overEmbedTextsRes = await aiApp.fetch(
      new Request('https://api.example.com/embed', {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          texts: Array.from({ length: MAX_AI_EMBED_TEXTS + 1 }, () => 999),
        }),
      }),
      fix.env
    );
    assert.equal(overEmbedTextsRes.status, 400);
    assert.equal(((await overEmbedTextsRes.json()) as any).error_code, 'ARRAY_LIMIT_EXCEEDED');

    // 5. Sanitized validation errors: never echo credentials, raw enum input, or raw ZodError unionErrors; enforce string/number bounds
    const secretSentinel = 'SECRET_CREDENTIAL_MUST_NEVER_ECHO_777';
    const badCredRes = await aiApp.fetch(
      new Request('https://api.example.com/providers', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'gemini',
          displayName: 'Bad Creds',
          credentials: { apiKey: secretSentinel + 'x'.repeat(512) },
        }),
      }),
      fix.env
    );
    assert.equal(badCredRes.status, 400);
    const badCredText = await badCredRes.text();
    const badCredJson = JSON.parse(badCredText);
    assert.equal(badCredJson.success, false);
    assert.equal(badCredJson.error_code, 'VALIDATION_ERROR');
    assert.ok(typeof badCredJson.error === 'string' && typeof badCredJson.message === 'string');
    assert.ok(!badCredText.includes(secretSentinel), 'Must never echo credential values in validation error');
    assert.ok(!badCredText.includes('unionErrors'), 'Must never leak raw ZodError unionErrors');

    const badEnumRes = await aiApp.fetch(
      new Request('https://api.example.com/providers', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: 'SECRET_ENUM_VALUE_SHOULD_NOT_ECHO',
          displayName: 'X',
          credentials: { apiKey: 'abc' },
        }),
      }),
      fix.env
    );
    assert.equal(badEnumRes.status, 400);
    assert.ok(!(await badEnumRes.text()).includes('SECRET_ENUM_VALUE_SHOULD_NOT_ECHO'));

    // Boundary checks on modelId, dimensions, message content, embed text
    assert.equal(
      (
        await aiApp.fetch(
          new Request('https://api.example.com/models', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              providerId,
              modelType: 'embedding',
              modelId: 'm'.repeat(129),
              displayName: 'Too Long Model',
            }),
          }),
          fix.env
        )
      ).status,
      400
    );
    assert.equal(
      (
        await aiApp.fetch(
          new Request('https://api.example.com/models', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              providerId,
              modelType: 'embedding',
              modelId: '@cf/baai/bge-m3',
              displayName: 'Huge Dim',
              dimensions: 16385,
            }),
          }),
          fix.env
        )
      ).status,
      400
    );
    assert.equal(
      (
        await aiApp.fetch(
          new Request('https://api.example.com/chat', {
            method: 'POST',
            headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              modelConfigId: chatModelId,
              messages: [{ role: 'user', content: 'c'.repeat(32769) }],
            }),
          }),
          fix.env
        )
      ).status,
      400
    );
    assert.equal(
      (
        await aiApp.fetch(
          new Request('https://api.example.com/embed', {
            method: 'POST',
            headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ texts: ['e'.repeat(16385)] }),
          }),
          fix.env
        )
      ).status,
      400
    );

    // Zero business/provider side effects on rejected requests and zero real network calls!
    assert.equal(fix.getAiRunCalls(), aiCallsAfterPositives, 'Rejected AI requests must trigger zero provider calls');
    assert.equal(realNetworkCalls, 0, 'Isolated tests must make zero real network calls');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ============================================================================
// Suite 9: R13 Batch B — AI Client Cancellation & SSE Streaming Preservation (No Read-Budget Whole-Request Cutoff)
// ============================================================================
test('R13 Batch B (ai.ts): aborts pre-handoff with zero provider side effects and preserves multi-chunk SSE streaming on /chat/stream', async () => {
  const fix = await setupAiChatbotFixture({ streamDelayMs: 40 });
  const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');

  // Seed provider & chat model directly in SQLite
  fix.raw.exec(`
    INSERT INTO wb_ai_providers (id, provider, display_name, is_active, health_status) VALUES
      ('prov-cf', 'cloudflare', 'CF', 1, 'healthy');
    INSERT INTO wb_ai_model_configs (id, provider_id, model_type, model_id, display_name, max_tokens, temperature, is_default_chat) VALUES
      ('mod-chat', 'prov-cf', 'chat', '@cf/zhipuai/glm-4.7-flash', 'GLM', 4096, 0.7, 1);
  `);

  // 1. Pre-aborted requests to /chat, /chat/stream, /embed -> 499 + zero AI calls
  const abortedCtrl = new AbortController();
  abortedCtrl.abort();
  for (const [pathName, payload] of [
    ['/chat', { modelConfigId: 'mod-chat', messages: [{ role: 'user', content: 'hi' }] }],
    ['/chat/stream', { modelConfigId: 'mod-chat', messages: [{ role: 'user', content: 'hi' }] }],
    ['/embed', { texts: ['hi'] }],
  ] as const) {
    const res = await aiApp.fetch(
      new Request(`https://api.example.com${pathName}`, {
        method: 'POST',
        signal: abortedCtrl.signal,
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }),
      fix.env
    );
    assert.equal(res.status, 499, `Expected 499 for pre-aborted ${pathName}`);
  }
  assert.equal(fix.getAiRunCalls(), 0, 'Pre-aborted AI requests must invoke zero provider calls');

  // 2. Multi-chunk SSE stream completes cleanly and preserves headers
  const sseRes = await aiApp.fetch(
    new Request('https://api.example.com/chat/stream', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelConfigId: 'mod-chat',
        messages: [{ role: 'user', content: 'Stream test' }],
      }),
    }),
    fix.env
  );
  assert.equal(sseRes.status, 200);
  assert.equal(sseRes.headers.get('content-type'), 'text/event-stream');
  assert.equal(sseRes.headers.get('cache-control'), 'no-cache');
  const fullStream = await sseRes.text();
  assert.ok(fullStream.includes('data: {"response":"Hello "}'));
  assert.ok(fullStream.includes('data: {"response":"World"}'));
  assert.ok(fullStream.includes('data: [DONE]'));
  assert.equal(fix.getAiRunCalls(), 1);
});

// ============================================================================
// Suite 10: R13 Batch B — Chatbot 6 zValidator Endpoints (bots.ts, chat.ts, knowledge.ts): Compatibility, Rate-Limiter Order & Pre-Zod Guards
// ============================================================================
test('R13 Batch B (chatbot/*): preserves SDK/BotBuilder optional empty strings, auth/RBAC/rate-limiter ordering, 32KiB/depth/Content-Type/pre-Zod allowedRoles<=50, bounds & sanitized errors across all 6 Chatbot endpoints', async () => {
  const origFetch = globalThis.fetch;
  let realNetworkCalls = 0;
  globalThis.fetch = (async () => {
    realNetworkCalls += 1;
    throw new Error('UNEXPECTED_EXTERNAL_NETWORK_CALL');
  }) as typeof fetch;

  try {
    const fix = await setupAiChatbotFixture();
    const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');
    const viewerJwt = await fix.makeJwt('usr-viewer', 'sid-viewer', 'viewer');
    const noneJwt = await fix.makeJwt('usr-none', 'sid-none', 'none');

    // Seed AI provider & chat model for chatbot/chat /message end-to-end test
    fix.raw.exec(`
      INSERT INTO wb_ai_providers (id, provider, display_name, is_active, health_status) VALUES
        ('prov-cf', 'cloudflare', 'CF', 1, 'healthy');
      INSERT INTO wb_ai_model_configs (id, provider_id, model_type, model_id, display_name, max_tokens, temperature, is_default_chat) VALUES
        ('mod-chat', 'prov-cf', 'chat', '@cf/zhipuai/glm-4.7-flash', 'GLM', 4096, 0.7, 1);
    `);

    // 1. Positive BotBuilderPage / SDK contracts across all 6 Chatbot zValidator endpoints
    // Including optional empty strings "" as sent by BotBuilderPage.tsx!
    const createBotRes = await botsApp.fetch(
      new Request('https://api.example.com/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Support Bot',
          description: '',
          type: 'internal',
          chatModelConfigId: 'mod-chat',
          systemPrompt: '',
          welcomeMessage: '',
          themeColor: '#6366f1',
          avatarUrl: '',
          position: 'bottom-right',
          allowedRoles: ['owner', 'viewer'],
        }),
      }),
      fix.env
    );
    assert.equal(createBotRes.status, 201);
    const botId = ((await createBotRes.json()) as any).data.id as string;

    const updateBotRes = await botsApp.fetch(
      new Request(`https://api.example.com/${botId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          description: '',
          systemPrompt: 'You are a helpful internal assistant.',
          welcomeMessage: '',
          isActive: true,
        }),
      }),
      fix.env
    );
    assert.equal(updateBotRes.status, 200);
    assert.equal(((await updateBotRes.json()) as any).data.systemPrompt, 'You are a helpful internal assistant.');

    const addKnowledgeRes = await knowledgeApp.fetch(
      new Request('https://api.example.com/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          botId,
          sourceType: 'wiki',
          name: 'Wiki Full',
        }),
      }),
      fix.env
    );
    assert.equal(addKnowledgeRes.status, 201);
    const knowledgeId = ((await addKnowledgeRes.json()) as any).data.id as string;

    // F-R13-03: legacy 'pm' enum must NOT be widened -> 400 VALIDATION_ERROR
    const pmKnowledgeRes = await knowledgeApp.fetch(
      new Request('https://api.example.com/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ botId, sourceType: 'pm', name: 'PM Source' }),
      }),
      fix.env
    );
    assert.equal(pmKnowledgeRes.status, 400);
    assert.equal(((await pmKnowledgeRes.json()) as any).error_code, 'VALIDATION_ERROR');

    const syncKnowledgeRes = await knowledgeApp.fetch(
      new Request(`https://api.example.com/${knowledgeId}/sync`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ syncStatus: 'synced' }),
      }),
      fix.env
    );
    assert.equal(syncKnowledgeRes.status, 200);
    assert.equal(((await syncKnowledgeRes.json()) as any).data.syncStatus, 'synced');

    // Positive POST /chat/session & POST /chat/message (with viewer dashboard:view perm)
    const initSessionRes = await chatApp.fetch(
      new Request('https://api.example.com/session', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${viewerJwt}`,
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.10',
        },
        body: JSON.stringify({ botId }),
      }),
      fix.env
    );
    assert.equal(initSessionRes.status, 200);
    const sessionId = ((await initSessionRes.json()) as any).data.sessionId as string;

    const sendMsgRes = await chatApp.fetch(
      new Request('https://api.example.com/message', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${viewerJwt}`,
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.10',
        },
        body: JSON.stringify({ sessionId, message: 'Xin chào bot!' }),
      }),
      fix.env
    );
    assert.equal(sendMsgRes.status, 200);
    assert.equal(((await sendMsgRes.json()) as any).data.message, 'Mock AI response');

    // 2. Auth, RBAC & Rate-Limiter ordering (unauth -> 401; no perm -> 403; 6th /session -> 429 BEFORE body-limit!)
    assert.equal(
      (
        await chatApp.fetch(
          new Request('https://api.example.com/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ botId }),
          }),
          fix.env
        )
      ).status,
      401
    );
    assert.equal(
      (
        await chatApp.fetch(
          new Request('https://api.example.com/session', {
            method: 'POST',
            headers: { Authorization: `Bearer ${noneJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ botId }),
          }),
          fix.env
        )
      ).status,
      403
    );

    // Reset KV window before verifying exact 5-req/60s createSessionLimiter cap on `user_usr-viewer`
    // (F-R13-01: rate limiter now keys by authenticated `user_<sub>` instead of falling back to IP)
    fix.kvStore.clear();
    // Exhaust 5-req/60s createSessionLimiter for viewerJwt (5 allowed -> 6th hits 429 BEFORE body-limit!)
    for (let i = 0; i < 5; i++) {
      const r = await chatApp.fetch(
        new Request('https://api.example.com/session', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${viewerJwt}`,
            'Content-Type': 'application/json',
            'cf-connecting-ip': `203.0.113.${11 + i}`, // varying IP must NOT bypass per-user limit
          },
          body: JSON.stringify({ botId }),
        }),
        fix.env
      );
      assert.equal(r.status, 200);
    }
    // 6th request with oversized > 32 KiB body MUST hit 429 RATE_LIMIT_EXCEEDED BEFORE body-limit!
    const rateLimitedRes = await chatApp.fetch(
      new Request('https://api.example.com/session', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${viewerJwt}`,
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.99',
        },
        body: 'x'.repeat(MAX_CHAT_BODY_BYTES + 1024),
      }),
      fix.env
    );
    assert.equal(rateLimitedRes.status, 429);
    assert.equal(((await rateLimitedRes.json()) as any).error_code, 'RATE_LIMIT_EXCEEDED');

    // 3. Body caps (chunked > 32 KiB), deep JSON, Content-Type, pre-Zod allowedRoles <= 50 & string bounds
    assert.equal(MAX_BOT_BODY_BYTES, 32 * 1024);
    let botOverCancelled = false;
    const botOverStream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        ctrl.enqueue(new Uint8Array(16 * 1024).fill(0x20));
      },
      cancel() {
        botOverCancelled = true;
      },
    });
    const botOverRes = await botsApp.fetch(
      new Request('https://api.example.com/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: botOverStream,
        // @ts-expect-error Node fetch duplex
        duplex: 'half',
      }),
      fix.env
    );
    assert.equal(botOverRes.status, 413);
    assert.equal(botOverCancelled, true);

    assert.equal(
      (
        await knowledgeApp.fetch(
          new Request('https://api.example.com/', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
            body: 'x'.repeat(MAX_KNOWLEDGE_BODY_BYTES + 512),
          }),
          fix.env
        )
      ).status,
      413
    );

    assert.equal(
      (
        await chatApp.fetch(
          new Request('https://api.example.com/message', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${viewerJwt}`,
              'Content-Type': 'application/json',
              'cf-connecting-ip': '203.0.113.20',
            },
            body: 'x'.repeat(MAX_CHAT_BODY_BYTES + 512),
          }),
          fix.env
        )
      ).status,
      413
    );

    // Pre-Zod allowedRoles > 50 BEFORE Zod traversal (both POST / and PUT /:id)
    const overRolesPost = await botsApp.fetch(
      new Request('https://api.example.com/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Too Many Roles',
          allowedRoles: Array.from({ length: MAX_BOT_ALLOWED_ROLES + 1 }, () => 123),
        }),
      }),
      fix.env
    );
    assert.equal(overRolesPost.status, 400);
    assert.equal(((await overRolesPost.json()) as any).error_code, 'ARRAY_LIMIT_EXCEEDED');

    const overRolesPut = await botsApp.fetch(
      new Request(`https://api.example.com/${botId}`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          allowedRoles: Array.from({ length: MAX_BOT_ALLOWED_ROLES + 1 }, (_, i) => `r_${i}`),
        }),
      }),
      fix.env
    );
    assert.equal(overRolesPut.status, 400);
    assert.equal(((await overRolesPut.json()) as any).error_code, 'ARRAY_LIMIT_EXCEEDED');

    // Deep JSON & unsupported Content-Type
    assert.equal(
      (
        await botsApp.fetch(
          new Request('https://api.example.com/', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
            body: '{"a":'.repeat(12) + '1' + '}'.repeat(12),
          }),
          fix.env
        )
      ).status,
      400
    );
    assert.equal(
      (
        await knowledgeApp.fetch(
          new Request('https://api.example.com/', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'text/plain' },
            body: JSON.stringify({ botId, sourceType: 'wiki', name: 'Bad CT' }),
          }),
          fix.env
        )
      ).status,
      415
    );

    // String boundary checks + preserved Vietnamese message bounds on chat /message
    assert.equal(
      (
        await botsApp.fetch(
          new Request('https://api.example.com/', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Long Prompt', systemPrompt: 'p'.repeat(8001) }),
          }),
          fix.env
        )
      ).status,
      400
    );
    assert.equal(
      (
        await botsApp.fetch(
          new Request('https://api.example.com/', {
            method: 'POST',
            headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Long Role', allowedRoles: ['r'.repeat(65)] }),
          }),
          fix.env
        )
      ).status,
      400
    );

    const shortMsgRes = await chatApp.fetch(
      new Request('https://api.example.com/message', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${viewerJwt}`,
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.20',
        },
        body: JSON.stringify({ sessionId, message: 'a' }),
      }),
      fix.env
    );
    assert.equal(shortMsgRes.status, 400);
    const shortMsgJson = (await shortMsgRes.json()) as any;
    assert.equal(shortMsgJson.error_code, 'VALIDATION_ERROR');
    assert.ok(shortMsgJson.error.includes('Tin nhắn quá ngắn') && shortMsgJson.message.includes('Tin nhắn quá ngắn'));

    const longMsgRes = await chatApp.fetch(
      new Request('https://api.example.com/message', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${viewerJwt}`,
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.20',
        },
        body: JSON.stringify({ sessionId, message: 'm'.repeat(2001) }),
      }),
      fix.env
    );
    assert.equal(longMsgRes.status, 400);
    assert.ok(((await longMsgRes.json()) as any).message.includes('Tin nhắn quá dài'));

    // Sanitized 500 error (non-existent session throws SESSION_NOT_FOUND internally -> must NOT leak internal error string!)
    const missingSessRes = await chatApp.fetch(
      new Request('https://api.example.com/message', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${viewerJwt}`,
          'Content-Type': 'application/json',
          'cf-connecting-ip': '203.0.113.20',
        },
        body: JSON.stringify({ sessionId: 'does-not-exist-session', message: 'Hello there' }),
      }),
      fix.env
    );
    assert.equal(missingSessRes.status, 500);
    const missingSessJson = (await missingSessRes.json()) as any;
    assert.equal(missingSessJson.error_code, 'CHAT_PROCESS_FAILED');
    assert.ok(!String(missingSessJson.message || '').includes('SESSION_NOT_FOUND'), '500 error must be sanitized');

    assert.equal(realNetworkCalls, 0, 'Isolated chatbot tests must make zero real network calls');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ============================================================================
// Suite 11: R13-A1 (F-R13-05) Optional ID Compatibility (visitorId & sourceId) & Required ID Enforcement
// ============================================================================
test('R13-A1 (F-R13-05): preserves optional empty string compatibility for visitorId & sourceId (absent/empty/valid/128 accepted; 129/invalid types/empty required IDs rejected with zero business side effects)', async () => {
  const origFetch = globalThis.fetch;
  let realNetworkCalls = 0;
  globalThis.fetch = (async () => {
    realNetworkCalls += 1;
    throw new Error('UNEXPECTED_EXTERNAL_NETWORK_CALL');
  }) as typeof fetch;

  try {
    const fix = await setupAiChatbotFixture();
    const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');
    const viewerJwt = await fix.makeJwt('usr-viewer', 'sid-viewer', 'viewer');

    // Seed bot profile so FK constraints on wb_chatbot_sessions & wb_chatbot_knowledge succeed
    fix.raw.exec(`
      INSERT INTO wb_chatbot_profiles (id, name, type, is_active) VALUES
        ('bot-f13-05', 'Compat Bot', 'internal', 1);
    `);

    const countSessions = () =>
      (fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_chatbot_sessions`).get() as { cnt: number }).cnt;
    const countKnowledge = () =>
      (fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_chatbot_knowledge`).get() as { cnt: number }).cnt;

    // ---- 1. POST /chatbot/chat/session (visitorId optional; botId required) ----
    // Use distinct client IPs per batch so existing createSessionLimiter (5/60s) stays active without interfering
    const postSession = (payload: Record<string, unknown>, ip: string) =>
      chatApp.fetch(
        new Request('https://api.example.com/session', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${viewerJwt}`,
            'Content-Type': 'application/json',
            'cf-connecting-ip': ip,
          },
          body: JSON.stringify(payload),
        }),
        fix.env
      );

    // 1a. Absent visitorId -> 200, stored NULL (unchanged business semantics)
    const sessAbsent = await postSession({ botId: 'bot-f13-05' }, '198.51.100.1');
    assert.equal(sessAbsent.status, 200);
    const sessAbsentId = ((await sessAbsent.json()) as any).data.sessionId as string;
    assert.equal(
      (fix.raw.prepare(`SELECT visitor_id FROM wb_chatbot_sessions WHERE id = ?1`).get(sessAbsentId) as any).visitor_id,
      null
    );

    // 1b. Empty string visitorId: "" -> 200, stored verbatim "" (no normalization)
    const sessEmpty = await postSession({ botId: 'bot-f13-05', visitorId: '' }, '198.51.100.1');
    assert.equal(sessEmpty.status, 200);
    const sessEmptyId = ((await sessEmpty.json()) as any).data.sessionId as string;
    assert.equal(
      (fix.raw.prepare(`SELECT visitor_id FROM wb_chatbot_sessions WHERE id = ?1`).get(sessEmptyId) as any).visitor_id,
      ''
    );

    // 1c. Valid non-empty visitorId -> 200
    const sessValid = await postSession({ botId: 'bot-f13-05', visitorId: 'vis_valid_001' }, '198.51.100.1');
    assert.equal(sessValid.status, 200);
    const sessValidId = ((await sessValid.json()) as any).data.sessionId as string;
    assert.equal(
      (fix.raw.prepare(`SELECT visitor_id FROM wb_chatbot_sessions WHERE id = ?1`).get(sessValidId) as any).visitor_id,
      'vis_valid_001'
    );

    // 1d. Exact boundary 128 chars -> 200
    const v128 = 'v'.repeat(128);
    const sess128 = await postSession({ botId: 'bot-f13-05', visitorId: v128 }, '198.51.100.1');
    assert.equal(sess128.status, 200);
    const sess128Id = ((await sess128.json()) as any).data.sessionId as string;
    assert.equal(
      (fix.raw.prepare(`SELECT visitor_id FROM wb_chatbot_sessions WHERE id = ?1`).get(sess128Id) as any).visitor_id,
      v128
    );

    const sessionsAfterValid = countSessions();
    assert.equal(sessionsAfterValid, 4);

    // 1e. Over boundary 129 chars -> 400 VALIDATION_ERROR + zero DB inserts
    // Clear per-user KV window between independent validation batches (F-R13-01 enforces user_<sub> bucketing)
    fix.kvStore.clear();
    const sess129 = await postSession({ botId: 'bot-f13-05', visitorId: 'v'.repeat(129) }, '198.51.100.2');
    assert.equal(sess129.status, 400);
    assert.equal(((await sess129.json()) as any).error_code, 'VALIDATION_ERROR');

    // 1f. Invalid types for visitorId (number, boolean, null, object, array) -> 400 + zero DB inserts
    for (const [idx, badVal] of [123, true, null, { id: 'x' }, ['x']].entries()) {
      fix.kvStore.clear();
      const r = await postSession({ botId: 'bot-f13-05', visitorId: badVal }, `198.51.100.${10 + idx}`);
      assert.equal(r.status, 400, `Expected 400 for invalid visitorId type #${idx}`);
      assert.equal(((await r.json()) as any).error_code, 'VALIDATION_ERROR');
    }

    // 1g. Required botId empty "" -> 400 + zero DB inserts; required sessionId empty "" on /message -> 400 + zero AI calls
    fix.kvStore.clear();
    const sessEmptyBot = await postSession({ botId: '' }, '198.51.100.20');
    assert.equal(sessEmptyBot.status, 400);
    assert.equal(((await sessEmptyBot.json()) as any).error_code, 'VALIDATION_ERROR');
    assert.equal(countSessions(), sessionsAfterValid, 'Rejected /session requests must create zero sessions');

    const aiCallsBeforeBadMsg = fix.getAiRunCalls();
    const msgEmptySession = await chatApp.fetch(
      new Request('https://api.example.com/message', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${viewerJwt}`,
          'Content-Type': 'application/json',
          'cf-connecting-ip': '198.51.100.21',
        },
        body: JSON.stringify({ sessionId: '', message: 'Hello world' }),
      }),
      fix.env
    );
    assert.equal(msgEmptySession.status, 400);
    assert.equal(((await msgEmptySession.json()) as any).error_code, 'VALIDATION_ERROR');
    assert.equal(fix.getAiRunCalls(), aiCallsBeforeBadMsg, 'Rejected /message must invoke zero AI calls');

    // ---- 2. POST /chatbot/knowledge (sourceId optional; botId required) ----
    const postKnowledge = (payload: Record<string, unknown>) =>
      knowledgeApp.fetch(
        new Request('https://api.example.com/', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        }),
        fix.env
      );

    // 2a. Absent sourceId -> 201, stored NULL
    const knAbsent = await postKnowledge({ botId: 'bot-f13-05', sourceType: 'wiki', name: 'Wiki Absent' });
    assert.equal(knAbsent.status, 201);
    assert.equal(((await knAbsent.json()) as any).data.sourceId, null);

    // 2b. Empty string sourceId: "" -> 201, stored verbatim "" (no normalization)
    const knEmpty = await postKnowledge({ botId: 'bot-f13-05', sourceType: 'wiki', sourceId: '', name: 'Wiki Empty' });
    assert.equal(knEmpty.status, 201);
    assert.equal(((await knEmpty.json()) as any).data.sourceId, '');

    // 2c. Valid non-empty sourceId -> 201
    const knValid = await postKnowledge({ botId: 'bot-f13-05', sourceType: 'url', sourceId: 'src_valid_001', name: 'URL Src' });
    assert.equal(knValid.status, 201);
    assert.equal(((await knValid.json()) as any).data.sourceId, 'src_valid_001');

    // 2d. Exact boundary 128 chars -> 201
    const s128 = 's'.repeat(128);
    const kn128 = await postKnowledge({ botId: 'bot-f13-05', sourceType: 'crm', sourceId: s128, name: 'CRM 128' });
    assert.equal(kn128.status, 201);
    assert.equal(((await kn128.json()) as any).data.sourceId, s128);

    const knowledgeAfterValid = countKnowledge();
    assert.equal(knowledgeAfterValid, 4);

    // 2e. Over boundary 129 chars -> 400 VALIDATION_ERROR + zero DB inserts
    const kn129 = await postKnowledge({ botId: 'bot-f13-05', sourceType: 'wiki', sourceId: 's'.repeat(129), name: 'Too Long' });
    assert.equal(kn129.status, 400);
    assert.equal(((await kn129.json()) as any).error_code, 'VALIDATION_ERROR');

    // 2f. Invalid types for sourceId (number, boolean, null, object, array) -> 400 + zero DB inserts
    for (const [idx, badVal] of [456, false, null, { id: 'y' }, ['y']].entries()) {
      const r = await postKnowledge({ botId: 'bot-f13-05', sourceType: 'wiki', sourceId: badVal, name: `Bad ${idx}` });
      assert.equal(r.status, 400, `Expected 400 for invalid sourceId type #${idx}`);
      assert.equal(((await r.json()) as any).error_code, 'VALIDATION_ERROR');
    }

    // 2g. Required botId empty "" -> 400 + zero DB inserts
    const knEmptyBot = await postKnowledge({ botId: '', sourceType: 'wiki', sourceId: '', name: 'No Bot' });
    assert.equal(knEmptyBot.status, 400);
    assert.equal(((await knEmptyBot.json()) as any).error_code, 'VALIDATION_ERROR');
    assert.equal(countKnowledge(), knowledgeAfterValid, 'Rejected /knowledge requests must create zero rows');

    assert.equal(realNetworkCalls, 0, 'Isolated F-R13-05 tests must make zero real network calls');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ============================================================================
// Batch C Helpers (Minimal Theme Manager & Migration 0019)
// ============================================================================
async function setupThemeFixture(opts: {
  applyMigration0019?: boolean;
  publisherJwksJson?: string;
  onBeforeBatch?: () => Promise<void>;
  onBeforeActivateRun?: (query: string) => Promise<void>;
} = {}) {
  const { db: baseDb, raw } = createMediaTestSqliteD1();
  if (opts.applyMigration0019 !== false) {
    raw.exec(fs.readFileSync(MIGRATION_0019_PATH, 'utf8'));
  }

  raw.exec(`
    INSERT INTO wb_roles (id, name, slug, is_system) VALUES
      ('role-owner', 'Owner', 'owner', 1),
      ('role-manager', 'App Manager', 'app_manager', 0),
      ('role-viewer', 'App Viewer', 'app_viewer', 0),
      ('role-none', 'No Perms', 'no_perms', 0);
    INSERT INTO wb_users (id, email, password_hash, name, role_id, status) VALUES
      ('usr-owner', 'owner@example.com', 'hash', 'Owner', 'role-owner', 'active'),
      ('usr-manager', 'manager@example.com', 'hash', 'Manager', 'role-manager', 'active'),
      ('usr-viewer', 'viewer@example.com', 'hash', 'Viewer', 'role-viewer', 'active'),
      ('usr-none', 'none@example.com', 'hash', 'NoPerms', 'role-none', 'active');
    INSERT INTO wb_permissions (id, slug, name, module) VALUES
      ('perm-apps-view', 'apps:view', 'Apps View', 'apps'),
      ('perm-apps-manage', 'apps:manage', 'Apps Manage', 'apps');
    INSERT INTO wb_role_permissions (role_id, permission_id) VALUES
      ('role-viewer', 'perm-apps-view'),
      ('role-manager', 'perm-apps-view'),
      ('role-manager', 'perm-apps-manage');
    INSERT INTO wb_sessions (id, user_id, token_hash, expires_at) VALUES
      ('sid-owner', 'usr-owner', 'tok-owner', '2099-01-01T00:00:00.000Z'),
      ('sid-manager', 'usr-manager', 'tok-manager', '2099-01-01T00:00:00.000Z'),
      ('sid-viewer', 'usr-viewer', 'tok-viewer', '2099-01-01T00:00:00.000Z'),
      ('sid-none', 'usr-none', 'tok-none', '2099-01-01T00:00:00.000Z');
  `);

  const apiKeyViewOnly = 'wb_sk_theme_view_only_test_key_001';
  const apiKeyManage = 'wb_sk_theme_manage_test_key_002';
  const viewHash = await sha256Hex(apiKeyViewOnly);
  const manageHash = await sha256Hex(apiKeyManage);

  raw
    .prepare(
      `INSERT INTO wb_api_keys (id, name, key_prefix, secret_hash, scopes, status, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'active', '2099-01-01T00:00:00.000Z')`
    )
    .run('key-view', 'View Key', 'wb_sk_tv', viewHash, JSON.stringify(['apps:view']));
  raw
    .prepare(
      `INSERT INTO wb_api_keys (id, name, key_prefix, secret_hash, scopes, status, expires_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'active', '2099-01-01T00:00:00.000Z')`
    )
    .run('key-manage', 'Manage Key', 'wb_sk_tm', manageHash, JSON.stringify(['apps:view', 'apps:manage']));

  // Wrap baseDb to support deterministic async barriers for true concurrency tests
  const db: D1Database = {
    prepare(query: string) {
      const inner = baseDb.prepare(query);
      const wrapped: any = {
        bind(...args: unknown[]) {
          inner.bind(...args);
          return wrapped;
        },
        first: () => inner.first(),
        all: () => inner.all(),
        raw: () => inner.raw(),
        async run() {
          if (opts.onBeforeActivateRun && /UPDATE wb_themes/i.test(query)) {
            await opts.onBeforeActivateRun(query);
          }
          return inner.run();
        },
        _execSync: () => (inner as any)._execSync(),
      };
      return wrapped;
    },
    async batch(stmts: any[]) {
      if (opts.onBeforeBatch) {
        await opts.onBeforeBatch();
      }
      return baseDb.batch(stmts);
    },
    exec: (sqlText: string) => baseDb.exec(sqlText),
  } as unknown as D1Database;

  const makeJwt = async (sub: string, sid: string, role: string) =>
    sign({ sub, sid, role, exp: Math.floor(Date.now() / 1000) + 3600 }, TEST_JWT_SECRET, 'HS256');

  const env = {
    DB: db,
    JWT_SECRET: TEST_JWT_SECRET,
    RELEASE_PUBLISHER_JWKS_JSON: opts.publisherJwksJson,
  } as any;

  return {
    db,
    raw,
    env,
    makeJwt,
    apiKeyViewOnly,
    apiKeyManage,
  };
}

function makeThemeDescriptorPayload(overrides: Partial<ReleaseDescriptorPayload> = {}): ReleaseDescriptorPayload {
  return {
    schemaVersion: '1.0.0',
    releaseId: 'rel-theme-001',
    artifactType: 'theme',
    slug: 'corporate01',
    version: '1.2.0',
    bundleSha256: 'a'.repeat(64),
    migrationsDigests: [],
    assetIntegrityManifest: { 'assets/app.js': 'sha256-abc123' },
    issuedAt: Math.floor(Date.now() / 1000),
    publisher: 'first-party',
    ...overrides,
  };
}

// ============================================================================
// Suite 12: R14 Batch C — Migration 0019 Additive Safety, Preflight Fail-Closed & DB Invariants
// ============================================================================
test('R14 Batch C (Migration 0019): additive-only (0 DROP/DELETE), preflights existing duplicates & non-canonical rows fail-closed without destructive cleanup, and enforces canonical active slot uniqueness', () => {
  const sql19 = fs.readFileSync(MIGRATION_0019_PATH, 'utf8');
  assert.equal(/\bDROP\s+(TABLE|INDEX|TRIGGER|VIEW|COLUMN)\b/i.test(sql19), false, 'Migration 0019 must have 0 DROP statements');
  assert.equal(/\bDELETE\s+FROM\b/i.test(sql19), false, 'Migration 0019 must perform zero destructive DELETE cleanup');

  const apply0019Transactionally = (raw: DatabaseSync) => {
    raw.exec('BEGIN IMMEDIATE');
    try {
      raw.exec(sql19);
      raw.exec('COMMIT');
    } catch (err) {
      raw.exec('ROLLBACK');
      throw err;
    }
  };

  // 1. Pre-existing duplicate ACTIVE themes on the same canonical domain -> fails closed, 0 rows mutated/deleted
  {
    const { raw } = createMediaTestSqliteD1();
    raw.exec(`
      INSERT INTO wb_themes (slug, name, framework, version, mapped_domain, status) VALUES
        ('theme-a', 'Theme A', 'astro', '1.0.0', 'shop.example.com', 'active'),
        ('theme-b', 'Theme B', 'astro', '1.1.0', 'shop.example.com', 'active');
    `);
    assert.throws(() => apply0019Transactionally(raw), /UNIQUE constraint failed/i);
    const rows = raw.prepare(`SELECT slug, status, mapped_domain FROM wb_themes ORDER BY slug`).all() as any[];
    assert.equal(rows.length, 2, 'Failed migration preflight must NEVER delete existing rows');
    assert.deepEqual(
      rows.map((r) => [r.slug, r.status]),
      [
        ['theme-a', 'active'],
        ['theme-b', 'active'],
      ],
      'Failed migration preflight must preserve existing rows untouched'
    );
  }

  // 2. Pre-existing duplicate ACTIVE themes on the default slot (mapped_domain IS NULL) -> fails closed, 0 cleanup
  {
    const { raw } = createMediaTestSqliteD1();
    raw.exec(`
      INSERT INTO wb_themes (slug, name, framework, version, mapped_domain, status) VALUES
        ('default-a', 'Default A', 'astro', '1.0.0', NULL, 'active'),
        ('default-b', 'Default B', 'astro', '2.0.0', NULL, 'active');
    `);
    assert.throws(() => apply0019Transactionally(raw), /UNIQUE constraint failed/i);
    const countActive = (raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_themes WHERE status = 'active'`).get() as any).cnt;
    assert.equal(countActive, 2, 'Both existing default-slot active rows must be preserved on fail-closed abort');
  }

  // 3. Pre-existing non-canonical rows (uppercase domain, empty string domain, trailing dot, bad slug) -> fails closed, 0 mutations
  for (const dirty of [
    { slug: 'dirty-dom', mapped_domain: 'Shop.Example.COM' },
    { slug: 'empty-dom', mapped_domain: '' },
    { slug: 'trail-dom', mapped_domain: 'shop.example.com.' },
    { slug: 'scheme-dom', mapped_domain: 'https://shop.example.com' },
    { slug: 'BadSlug', mapped_domain: 'shop.example.com' },
    { slug: 'core', mapped_domain: null },
  ]) {
    const { raw } = createMediaTestSqliteD1();
    raw
      .prepare(`INSERT INTO wb_themes (slug, name, framework, version, mapped_domain, status) VALUES (?1, 'Dirty', 'astro', '1.0.0', ?2, 'inactive')`)
      .run(dirty.slug, dirty.mapped_domain);
    assert.throws(() => apply0019Transactionally(raw), /ERR_WB_THEMES_NONCANONICAL_ROW/);
    const row = raw.prepare(`SELECT slug, mapped_domain, status FROM wb_themes WHERE slug = ?1`).get(dirty.slug) as any;
    assert.equal(row.mapped_domain, dirty.mapped_domain, 'Non-canonical preflight must NOT mutate existing row');
  }

  // 4. Clean canonical table (active on domain A, inactive on domain A, active on default slot, active on domain B) -> succeeds & enforces ongoing DB invariants
  {
    const { raw } = createMediaTestSqliteD1();
    raw.exec(`
      INSERT INTO wb_themes (slug, name, framework, version, mapped_domain, status) VALUES
        ('shop-v1', 'Shop v1', 'astro', '1.0.0', 'shop.example.com', 'active'),
        ('shop-v2', 'Shop v2', 'astro', '2.0.0', 'shop.example.com', 'inactive'),
        ('def-v1', 'Default v1', 'astro', '1.0.0', NULL, 'active'),
        ('blog-v1', 'Blog v1', 'nextjs', '1.0.0', 'blog.example.com', 'active');
    `);
    apply0019Transactionally(raw);

    // Direct SQL attempt to activate second theme on same domain fails at DB level
    assert.throws(
      () => raw.exec(`UPDATE wb_themes SET status = 'active' WHERE slug = 'shop-v2'`),
      /UNIQUE constraint failed/i
    );
    // Direct SQL attempt to insert second active default-slot theme fails at DB level
    assert.throws(
      () =>
        raw.exec(
          `INSERT INTO wb_themes (slug, name, framework, version, mapped_domain, status) VALUES ('def-v2', 'Def 2', 'astro', '2.0.0', NULL, 'active')`
        ),
      /UNIQUE constraint failed/i
    );
    // Direct SQL attempt to insert non-canonical domain or reserved slug fails trigger
    assert.throws(
      () =>
        raw.exec(
          `INSERT INTO wb_themes (slug, name, framework, version, mapped_domain, status) VALUES ('bad-case', 'Bad', 'astro', '1.0.0', 'Shop.Example.com', 'inactive')`
        ),
      /ERR_WB_THEMES_NONCANONICAL_ROW/
    );
    assert.throws(
      () =>
        raw.exec(
          `INSERT INTO wb_themes (slug, name, framework, version, mapped_domain, status) VALUES ('ip-dom', 'Bad', 'astro', '1.0.0', '127.0.0.1', 'inactive')`
        ),
      /ERR_WB_THEMES_NONCANONICAL_ROW/
    );
    assert.throws(
      () =>
        raw.exec(
          `INSERT INTO wb_themes (slug, name, framework, version, mapped_domain, status) VALUES ('admin', 'Reserved', 'astro', '1.0.0', NULL, 'inactive')`
        ),
      /ERR_WB_THEMES_NONCANONICAL_ROW/
    );
  }
});

// ============================================================================
// Suite 13: R14 Batch C — Minimal Theme Manager Auth, RBAC, Bounded Validation, No Fetch & Audit Trail
// ============================================================================
test('R14 Batch C (Themes API): enforces fail-closed auth & least-privilege apps:view/apps:manage RBAC, bounded JSON/depth guard, canonical validation, mounted index route, zero arbitrary fetch, and audit logs', async () => {
  const origFetch = globalThis.fetch;
  let realNetworkCalls = 0;
  globalThis.fetch = (async () => {
    realNetworkCalls += 1;
    throw new Error('UNEXPECTED_EXTERNAL_NETWORK_CALL');
  }) as typeof fetch;

  try {
    const fix = await setupThemeFixture();
    const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');
    const managerJwt = await fix.makeJwt('usr-manager', 'sid-manager', 'app_manager');
    const viewerJwt = await fix.makeJwt('usr-viewer', 'sid-viewer', 'app_viewer');
    const noPermsJwt = await fix.makeJwt('usr-none', 'sid-none', 'no_perms');

    // 1. Anonymous access strictly rejected (401) across ALL 5 operations + mounted workerEntry /v1/admin/themes
    for (const [method, urlPath] of [
      ['GET', '/'],
      ['GET', '/corporate01'],
      ['POST', '/'],
      ['POST', '/corporate01/activate'],
      ['POST', '/corporate01/deactivate'],
    ] as const) {
      const res = await themesApp.fetch(new Request(`https://api.example.com${urlPath}`, { method }), fix.env);
      assert.equal(res.status, 401, `Anonymous ${method} ${urlPath} must return 401`);
    }

    const mountedUnauth = await workerEntry.fetch(
      new Request('https://api.example.com/v1/admin/themes', { method: 'GET' }),
      fix.env,
      {} as ExecutionContext
    );
    assert.equal(mountedUnauth.status, 401, 'Mounted /v1/admin/themes must fail closed 401 without auth');

    // 2. RBAC least privilege: noPerms -> 403; apps:view -> read OK / write 403; API key scopes enforced
    const noPermList = await themesApp.fetch(
      new Request('https://api.example.com/', { headers: { Authorization: `Bearer ${noPermsJwt}` } }),
      fix.env
    );
    assert.equal(noPermList.status, 403);

    const viewerList = await themesApp.fetch(
      new Request('https://api.example.com/', { headers: { Authorization: `Bearer ${viewerJwt}` } }),
      fix.env
    );
    assert.equal(viewerList.status, 200);
    assert.equal(viewerList.headers.get('cache-control'), 'private, no-store');
    assert.equal(viewerList.headers.get('x-content-type-options'), 'nosniff');

    const viewerRegister = await themesApp.fetch(
      new Request('https://api.example.com/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'corporate01', name: 'Corp', framework: 'astro', version: '1.0.0' }),
      }),
      fix.env
    );
    assert.equal(viewerRegister.status, 403, 'apps:view-only user must NOT register themes');

    const apiKeyViewRegister = await themesApp.fetch(
      new Request('https://api.example.com/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fix.apiKeyViewOnly}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'corporate01', name: 'Corp', framework: 'astro', version: '1.0.0' }),
      }),
      fix.env
    );
    assert.equal(apiKeyViewRegister.status, 403, 'API key without apps:manage must return 403');

    // 3. Valid registration via apps:manage user -> strictly status='inactive', deploymentVerification='NOT_VERIFIED', liveRoutingChanged=false
    const regRes = await themesApp.fetch(
      new Request('https://api.example.com/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${managerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: 'corporate01',
          name: 'Corporate Storefront',
          framework: 'astro',
          version: '1.2.0',
          mappedDomain: 'shop.example.com',
          deploymentRef: 'cf-pages:corporate01/dep-01',
        }),
      }),
      fix.env
    );
    assert.equal(regRes.status, 201);
    assert.equal(regRes.headers.get('cache-control'), 'private, no-store');
    const regJson = (await regRes.json()) as any;
    assert.equal(regJson.success, true);
    assert.equal(regJson.data.status, 'inactive');
    assert.equal(regJson.data.slot, 'domain');
    assert.equal(regJson.data.mappedDomain, 'shop.example.com');
    assert.equal(regJson.data.deploymentRef, 'cf-pages:corporate01/dep-01');
    assert.equal(regJson.data.deploymentVerification, 'NOT_VERIFIED');
    assert.equal(regJson.descriptorVerification.verified, false);
    assert.equal(regJson.descriptorVerification.status, 'NOT_PROVIDED');
    assert.equal(regJson.liveRoutingChanged, false);

    // Mounted workerEntry GET /v1/admin/themes/:slug returns the registered theme cleanly
    const mountedGet = await workerEntry.fetch(
      new Request('https://api.example.com/v1/admin/themes/corporate01', {
        method: 'GET',
        headers: { Authorization: `Bearer ${viewerJwt}` },
      }),
      fix.env,
      {} as ExecutionContext
    );
    assert.equal(mountedGet.status, 200);
    assert.equal(((await mountedGet.json()) as any).data.slug, 'corporate01');

    // Viewer cannot activate/deactivate
    const viewerActivate = await themesApp.fetch(
      new Request('https://api.example.com/corporate01/activate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewerJwt}` },
      }),
      fix.env
    );
    assert.equal(viewerActivate.status, 403);

    // 4. Duplicate slug registration -> 409 THEME_ALREADY_EXISTS (preserves original record untouched)
    const dupRes = await themesApp.fetch(
      new Request('https://api.example.com/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${managerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          slug: 'corporate01',
          name: 'Overwrite Attempt',
          framework: 'nextjs',
          version: '9.9.9',
        }),
      }),
      fix.env
    );
    assert.equal(dupRes.status, 409);
    assert.equal(((await dupRes.json()) as any).error_code, 'THEME_ALREADY_EXISTS');
    assert.equal(
      (fix.raw.prepare(`SELECT version FROM wb_themes WHERE slug = 'corporate01'`).get() as any).version,
      '1.2.0'
    );

    // 5. Reject unknown/forbidden keys, non-canonical slugs/domains, invalid SemVer/framework, URLs & raw credentials in deploymentRef
    const invalidPayloads: Array<Record<string, unknown>> = [
      // Attempt to bypass inactive default or smuggle credentials/public keys
      { slug: 't-status', name: 'A', framework: 'astro', version: '1.0.0', status: 'active' },
      { slug: 't-secret', name: 'A', framework: 'astro', version: '1.0.0', apiToken: 'secret' },
      { slug: 't-pubkey', name: 'A', framework: 'astro', version: '1.0.0', publisherKey: {} },
      // Invalid/reserved slugs
      { slug: 'Core', name: 'A', framework: 'astro', version: '1.0.0' },
      { slug: 'core', name: 'A', framework: 'astro', version: '1.0.0' },
      { slug: 'admin', name: 'A', framework: 'astro', version: '1.0.0' },
      { slug: 'a', name: 'A', framework: 'astro', version: '1.0.0' },
      // Non-canonical domains
      { slug: 't-dom1', name: 'A', framework: 'astro', version: '1.0.0', mappedDomain: '' },
      { slug: 't-dom2', name: 'A', framework: 'astro', version: '1.0.0', mappedDomain: 'Shop.Example.COM' },
      { slug: 't-dom3', name: 'A', framework: 'astro', version: '1.0.0', mappedDomain: ' shop.example.com ' },
      { slug: 't-dom4', name: 'A', framework: 'astro', version: '1.0.0', mappedDomain: 'shop.example.com.' },
      { slug: 't-dom5', name: 'A', framework: 'astro', version: '1.0.0', mappedDomain: 'https://shop.example.com' },
      { slug: 't-dom6', name: 'A', framework: 'astro', version: '1.0.0', mappedDomain: 'localhost' },
      { slug: 't-dom7', name: 'A', framework: 'astro', version: '1.0.0', mappedDomain: '127.0.0.1' },
      { slug: 't-dom8', name: 'A', framework: 'astro', version: '1.0.0', mappedDomain: 'app.workers.dev' },
      { slug: 't-dom9', name: 'A', framework: 'astro', version: '1.0.0', mappedDomain: 'site.pages.dev' },
      // Invalid version / framework
      { slug: 't-ver1', name: 'A', framework: 'astro', version: 'v1.0.0' },
      { slug: 't-ver2', name: 'A', framework: 'astro', version: '1.0' },
      { slug: 't-fw1', name: 'A', framework: 'Astro', version: '1.0.0' },
      // Unsafe deploymentRef (URLs, userinfo, traversal, raw credentials)
      { slug: 't-ref1', name: 'A', framework: 'astro', version: '1.0.0', deploymentRef: 'https://evil.example.com/hook' },
      { slug: 't-ref2', name: 'A', framework: 'astro', version: '1.0.0', deploymentRef: 'user:pass@pages.internal' },
      { slug: 't-ref3', name: 'A', framework: 'astro', version: '1.0.0', deploymentRef: 'pages:../../etc/passwd' },
      { slug: 't-ref4', name: 'A', framework: 'astro', version: '1.0.0', deploymentRef: 'wb_sk_live_secret123456' },
      { slug: 't-ref5', name: 'A', framework: 'astro', version: '1.0.0', deploymentRef: 'eyJhbGciOiJFUzI1NiJ9.payload.sig' },
      { slug: 't-ref6', name: 'A', framework: 'astro', version: '1.0.0', deploymentRef: 'pages:ref:token=abc123' },
      { slug: 't-name-sec', name: 'wb_sk_leaked_key', framework: 'astro', version: '1.0.0' },
    ];

    for (const [idx, payload] of invalidPayloads.entries()) {
      const r = await themesApp.fetch(
        new Request('https://api.example.com/', {
          method: 'POST',
          headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }),
        fix.env
      );
      assert.equal(r.status, 400, `Invalid theme payload #${idx} must be rejected 400`);
    }

    // 6. Content-Type enforcement (415) + Pre-parser bounded body limit (> 16 KiB with falsified Content-Length -> 413) & JSON depth > 6 -> 400
    const badCtReg = await themesApp.fetch(
      new Request('https://api.example.com/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'text/plain' },
        body: JSON.stringify({ slug: 'plain01', name: 'Plain', framework: 'astro', version: '1.0.0' }),
      }),
      fix.env
    );
    assert.equal(badCtReg.status, 415);
    assert.equal(((await badCtReg.json()) as any).error_code, 'UNSUPPORTED_MEDIA_TYPE');

    const badCtAct = await themesApp.fetch(
      new Request('https://api.example.com/corporate01/activate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'text/plain' },
        body: JSON.stringify({ expectedVersion: '1.2.0' }),
      }),
      fix.env
    );
    assert.equal(badCtAct.status, 415);

    const overBytes = new TextEncoder().encode(JSON.stringify({ slug: 'big01', name: 'x'.repeat(THEME_MAX_JSON_BYTES + 200), framework: 'astro', version: '1.0.0' }));
    const overStream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(overBytes);
        ctrl.close();
      },
    });
    const overRes = await themesApp.fetch(
      new Request('https://api.example.com/', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${ownerJwt}`,
          'Content-Type': 'application/json',
          'Content-Length': '10', // falsified small Content-Length
        },
        body: overStream,
        duplex: 'half',
      } as any),
      fix.env
    );
    assert.equal(overRes.status, 413, 'Stream exceeding 16 KiB must fail 413 regardless of falsified Content-Length');

    const deepJson = '{"a":{"b":{"c":{"d":{"e":{"f":{"g":1}}}}}}}';
    const deepRes = await themesApp.fetch(
      new Request('https://api.example.com/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: deepJson,
      }),
      fix.env
    );
    assert.equal(deepRes.status, 400);
    assert.equal(((await deepRes.json()) as any).error_code, 'JSON_DEPTH_EXCEEDED');

    // 7. Scoped API key registration (default slot mappedDomain: null) + Audit Log check (user_id=NULL for API key, no FK failure!)
    const keyReg = await themesApp.fetch(
      new Request('https://api.example.com/', {
        method: 'POST',
        headers: { Authorization: `Bearer ${fix.apiKeyManage}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: 'default-theme', name: 'Default Site', framework: 'astro', version: '1.0.0', mappedDomain: null }),
      }),
      fix.env
    );
    assert.equal(keyReg.status, 201);
    const keyRegJson = (await keyReg.json()) as any;
    assert.equal(keyRegJson.data.slot, 'default');
    assert.equal(keyRegJson.data.mappedDomain, null);

    // List filters (slot=default, domain=shop.example.com, invalid combos -> 400)
    const defaultOnly = await themesApp.fetch(
      new Request('https://api.example.com/?slot=default', { headers: { Authorization: `Bearer ${fix.apiKeyViewOnly}` } }),
      fix.env
    );
    assert.equal(defaultOnly.status, 200);
    assert.deepEqual(((await defaultOnly.json()) as any).data.map((t: any) => t.slug), ['default-theme']);

    const badFilterCombo = await themesApp.fetch(
      new Request('https://api.example.com/?slot=default&domain=shop.example.com', {
        headers: { Authorization: `Bearer ${viewerJwt}` },
      }),
      fix.env
    );
    assert.equal(badFilterCombo.status, 400);

    const badLimit = await themesApp.fetch(
      new Request('https://api.example.com/?limit=999', { headers: { Authorization: `Bearer ${viewerJwt}` } }),
      fix.env
    );
    assert.equal(badLimit.status, 400);

    // Audit trail verification: both JWT user and API key mutations audited with zero raw secrets/tokens
    const audits = fix.raw
      .prepare(`SELECT user_id, action, resource_type, resource_id, changes FROM wb_audit_logs WHERE resource_type = 'theme' ORDER BY rowid ASC`)
      .all() as any[];
    assert.equal(audits.length, 2);
    assert.equal(audits[0].user_id, 'usr-manager');
    assert.equal(audits[0].action, 'theme.registered');
    assert.equal(audits[0].resource_id, 'corporate01');
    assert.equal(audits[1].user_id, null, 'API key audit row must leave user_id NULL to respect wb_users FK');
    assert.equal(audits[1].action, 'theme.registered');
    assert.equal(audits[1].resource_id, 'default-theme');
    assert.ok(!String(audits[1].changes).includes(fix.apiKeyManage), 'Audit changes must NEVER leak raw API key');

    assert.equal(realNetworkCalls, 0, 'Theme Manager must perform zero arbitrary network/fetch calls');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ============================================================================
// Suite 14: R14 Batch C — Signed Layer 2A Release Descriptor Verification Trust Boundary
// ============================================================================
test('R14 Batch C (Release Descriptor): reuses OFFICIAL verifySignedReleaseDescriptor fail-closed against server-trusted publisher keys only (rejects untrusted/private/tampered/channel/non-theme/mismatched descriptors)', async () => {
  const pubKp = await generateEs256KeyPair();
  const rogueKp = await generateEs256KeyPair();

  // Env JWKS parser MUST reject private key material (`d`) fail-closed
  const privateJwkWithD = { ...pubKp.publicJwk, d: 'forged-private-scalar', kid: 'pub-priv' };
  assert.equal(
    resolvePublisherKeyFromEnvJson(JSON.stringify({ keys: [privateJwkWithD] }), 'pub-priv'),
    null,
    'Private JWK containing `d` must be rejected fail-closed'
  );
  assert.deepEqual(
    resolvePublisherKeyFromEnvJson(JSON.stringify({ keys: [{ ...pubKp.publicJwk, kid: 'pub-k1' }] }), 'pub-k1'),
    pubKp.publicJwk
  );

  const trustedJwksJson = JSON.stringify({
    keys: [{ ...pubKp.publicJwk, kid: 'pub-k1', alg: 'ES256', use: 'sig' }],
  });

  const fix = await setupThemeFixture({ publisherJwksJson: trustedJwksJson });
  const managerJwt = await fix.makeJwt('usr-manager', 'sid-manager', 'app_manager');

  const validDesc = await signReleaseDescriptor(
    makeThemeDescriptorPayload({ slug: 'corporate01', version: '1.2.0', releaseId: 'rel-corp-120' }),
    'pub-k1',
    pubKp.privateKey
  );

  // 1. Valid signed theme descriptor verified via env RELEASE_PUBLISHER_JWKS_JSON -> 201 verified=true, deploymentVerification='NOT_VERIFIED'
  const okRes = await themesApp.fetch(
    new Request('https://api.example.com/', {
      method: 'POST',
      headers: { Authorization: `Bearer ${managerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'corporate01',
        name: 'Corporate Signed',
        framework: 'astro',
        version: '1.2.0',
        mappedDomain: 'corp.example.com',
        deploymentRef: 'cf-pages:corporate01/rel-120',
        releaseDescriptorJwt: validDesc,
      }),
    }),
    fix.env
  );
  assert.equal(okRes.status, 201);
  const okJson = (await okRes.json()) as any;
  assert.equal(okJson.descriptorVerification.verified, true);
  assert.equal(okJson.descriptorVerification.releaseId, 'rel-corp-120');
  assert.equal(okJson.descriptorVerification.kid, 'pub-k1');
  assert.equal(okJson.deploymentVerification, 'NOT_VERIFIED', 'Signed release descriptor must NOT falsely verify live deploymentRef provisioning');

  // Verify raw releaseDescriptorJwt is NOT persisted in audit logs
  const auditRow = fix.raw.prepare(`SELECT changes FROM wb_audit_logs WHERE resource_id = 'corporate01'`).get() as any;
  assert.ok(!String(auditRow.changes).includes(validDesc), 'Audit log must not store raw descriptor JWT');
  assert.ok(String(auditRow.changes).includes('rel-corp-120'));

  // 2. Untrusted publisher key (unset RELEASE_PUBLISHER_JWKS_JSON OR unknown kid OR rogue key) -> 403 fail-closed, 0 DB writes
  const envWithoutKeys = { ...fix.env, RELEASE_PUBLISHER_JWKS_JSON: undefined };
  const noKeysRes = await themesApp.fetch(
    new Request('https://api.example.com/', {
      method: 'POST',
      headers: { Authorization: `Bearer ${managerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'untrusted01',
        name: 'No Keys',
        framework: 'astro',
        version: '1.0.0',
        releaseDescriptorJwt: validDesc,
      }),
    }),
    envWithoutKeys
  );
  assert.equal(noKeysRes.status, 403);
  assert.equal(((await noKeysRes.json()) as any).error_code, 'UNTRUSTED_PUBLISHER_KEY');

  const rogueSigDesc = await signReleaseDescriptor(
    makeThemeDescriptorPayload({ slug: 'rogue01', version: '1.0.0' }),
    'pub-k1', // claims trusted kid, signed by rogue private key
    rogueKp.privateKey
  );
  const rogueRes = await themesApp.fetch(
    new Request('https://api.example.com/', {
      method: 'POST',
      headers: { Authorization: `Bearer ${managerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'rogue01',
        name: 'Rogue',
        framework: 'astro',
        version: '1.0.0',
        releaseDescriptorJwt: rogueSigDesc,
      }),
    }),
    fix.env
  );
  assert.equal(rogueRes.status, 403);
  assert.equal(((await rogueRes.json()) as any).error_code, 'INVALID_DESCRIPTOR_SIGNATURE');

  // 3. Mutable `channel` field in Layer 2A descriptor -> 400 MUTABLE_CHANNEL_FORBIDDEN
  const channelDesc = await signEs256CompactJwt(
    { alg: 'ES256', typ: RELEASE_DESCRIPTOR_TYP, kid: 'pub-k1' },
    { ...makeThemeDescriptorPayload({ slug: 'chan01', version: '1.0.0' }), channel: 'stable' },
    pubKp.privateKey
  );
  const chanRes = await themesApp.fetch(
    new Request('https://api.example.com/', {
      method: 'POST',
      headers: { Authorization: `Bearer ${managerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'chan01',
        name: 'Channel Bad',
        framework: 'astro',
        version: '1.0.0',
        releaseDescriptorJwt: channelDesc,
      }),
    }),
    fix.env
  );
  assert.equal(chanRes.status, 400);
  assert.equal(((await chanRes.json()) as any).error_code, 'MUTABLE_CHANNEL_FORBIDDEN');

  // 4. Cross-artifact substitution (`artifactType: 'app'`) -> 400 NOT_A_THEME_DESCRIPTOR
  const appDesc = await signReleaseDescriptor(
    makeThemeDescriptorPayload({ artifactType: 'app', slug: 'app-sub', version: '1.0.0' }),
    'pub-k1',
    pubKp.privateKey
  );
  const appSubRes = await themesApp.fetch(
    new Request('https://api.example.com/', {
      method: 'POST',
      headers: { Authorization: `Bearer ${managerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'app-sub',
        name: 'App Sub',
        framework: 'astro',
        version: '1.0.0',
        releaseDescriptorJwt: appDesc,
      }),
    }),
    fix.env
  );
  assert.equal(appSubRes.status, 400);
  assert.equal(((await appSubRes.json()) as any).error_code, 'NOT_A_THEME_DESCRIPTOR');

  // 5. Slug mismatch, version mismatch, and empty descriptor string -> 400, 0 DB writes
  const wrongSlugRes = await themesApp.fetch(
    new Request('https://api.example.com/', {
      method: 'POST',
      headers: { Authorization: `Bearer ${managerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'other-theme',
        name: 'Other',
        framework: 'astro',
        version: '1.2.0',
        releaseDescriptorJwt: validDesc, // signed for corporate01
      }),
    }),
    fix.env
  );
  assert.equal(wrongSlugRes.status, 400);
  assert.equal(((await wrongSlugRes.json()) as any).error_code, 'DESCRIPTOR_SLUG_MISMATCH');

  const wrongVerRes = await themesApp.fetch(
    new Request('https://api.example.com/', {
      method: 'POST',
      headers: { Authorization: `Bearer ${managerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'corporate01',
        name: 'Wrong Ver',
        framework: 'astro',
        version: '2.0.0',
        releaseDescriptorJwt: validDesc, // signed for 1.2.0
      }),
    }),
    fix.env
  );
  assert.equal(wrongVerRes.status, 400);
  assert.equal(((await wrongVerRes.json()) as any).error_code, 'DESCRIPTOR_VERSION_MISMATCH');

  const emptyDescRes = await themesApp.fetch(
    new Request('https://api.example.com/', {
      method: 'POST',
      headers: { Authorization: `Bearer ${managerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: 'empty-desc',
        name: 'Empty Desc',
        framework: 'astro',
        version: '1.0.0',
        releaseDescriptorJwt: '',
      }),
    }),
    fix.env
  );
  assert.equal(emptyDescRes.status, 400);

  // Confirm ONLY the 1 valid theme was inserted
  assert.equal((fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_themes`).get() as any).cnt, 1);

  // 6. Activation with invalid descriptor fails closed even on valid target (0 state mutation)
  const badActivateDesc = await themesApp.fetch(
    new Request('https://api.example.com/corporate01/activate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${managerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ releaseDescriptorJwt: rogueSigDesc }),
    }),
    fix.env
  );
  assert.equal(badActivateDesc.status, 403);
  assert.equal(
    (fix.raw.prepare(`SELECT status FROM wb_themes WHERE slug = 'corporate01'`).get() as any).status,
    'inactive'
  );
});

// ============================================================================
// Suite 15: R14 Batch C — Atomic Activation, Domain/Default Slot Isolation, Concurrency, Rollback Failure & Dirty-DB Preflight
// ============================================================================
test('R14 Batch C (Activation & Concurrency): isolates default vs domain slots, resolves concurrent races deterministically [200,409], rolls back atomically preserving previous state on failure, and fails closed on corrupt unmigrated DB', async () => {
  // 1. Default slot vs independent domain slots + atomic switch + idempotent activate/deactivate + CAS conflict
  {
    const fix = await setupThemeFixture();
    const managerJwt = await fix.makeJwt('usr-manager', 'sid-manager', 'app_manager');

    const register = (body: Record<string, unknown>) =>
      themesApp.fetch(
        new Request('https://api.example.com/', {
          method: 'POST',
          headers: { Authorization: `Bearer ${managerJwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
        fix.env
      );

    const activate = (slug: string, body?: Record<string, unknown>) =>
      themesApp.fetch(
        new Request(`https://api.example.com/${slug}/activate`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${managerJwt}`,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        }),
        fix.env
      );

    const deactivate = (slug: string, body?: Record<string, unknown>) =>
      themesApp.fetch(
        new Request(`https://api.example.com/${slug}/deactivate`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${managerJwt}`,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        }),
        fix.env
      );

    assert.equal((await register({ slug: 'def-a', name: 'Def A', framework: 'astro', version: '1.0.0' })).status, 201);
    assert.equal((await register({ slug: 'def-b', name: 'Def B', framework: 'astro', version: '2.0.0' })).status, 201);
    assert.equal(
      (await register({ slug: 'shop-a', name: 'Shop A', framework: 'astro', version: '1.0.0', mappedDomain: 'shop.example.com' })).status,
      201
    );
    assert.equal(
      (await register({ slug: 'shop-b', name: 'Shop B', framework: 'astro', version: '2.0.0', mappedDomain: 'shop.example.com' })).status,
      201
    );
    assert.equal(
      (await register({ slug: 'blog-a', name: 'Blog A', framework: 'nextjs', version: '1.0.0', mappedDomain: 'blog.example.com' })).status,
      201
    );

    // Activate 1 theme in each independent slot
    const actDefA = await activate('def-a');
    assert.equal(actDefA.status, 200);
    assert.equal(((await actDefA.json()) as any).changed, true);

    const actShopA = await activate('shop-a');
    assert.equal(actShopA.status, 200);

    const actBlogA = await activate('blog-a');
    assert.equal(actBlogA.status, 200);

    // Idempotent re-activate -> 200 changed=false
    const reActDefA = await activate('def-a');
    assert.equal(reActDefA.status, 200);
    assert.equal(((await reActDefA.json()) as any).changed, false);

    // CAS expectedVersion mismatch -> 409, previous active def-a preserved!
    const badCas = await activate('def-b', { expectedVersion: '9.9.9' });
    assert.equal(badCas.status, 409);
    assert.equal(((await badCas.json()) as any).error_code, 'THEME_VERSION_CONFLICT');
    assert.equal((fix.raw.prepare(`SELECT status FROM wb_themes WHERE slug = 'def-a'`).get() as any).status, 'active');
    assert.equal((fix.raw.prepare(`SELECT status FROM wb_themes WHERE slug = 'def-b'`).get() as any).status, 'inactive');

    // Atomic switch on default slot (def-a -> def-b): shop-a & blog-a untouched!
    const switchDef = await activate('def-b', { expectedVersion: '2.0.0' });
    assert.equal(switchDef.status, 200);
    const switchDefJson = (await switchDef.json()) as any;
    assert.equal(switchDefJson.changed, true);
    assert.equal(switchDefJson.previousActiveSlug, 'def-a');

    // Atomic switch on shop.example.com (shop-a -> shop-b): def-b & blog-a untouched!
    const switchShop = await activate('shop-b');
    assert.equal(switchShop.status, 200);
    assert.equal(((await switchShop.json()) as any).previousActiveSlug, 'shop-a');

    const activeSlugs = (
      fix.raw.prepare(`SELECT slug FROM wb_themes WHERE status = 'active' ORDER BY slug`).all() as any[]
    ).map((r) => r.slug);
    assert.deepEqual(activeSlugs, ['blog-a', 'def-b', 'shop-b']);

    // Non-destructive deactivate preserves row & data
    const deactShopB = await deactivate('shop-b', { expectedVersion: '2.0.0' });
    assert.equal(deactShopB.status, 200);
    const deactJson = (await deactShopB.json()) as any;
    assert.equal(deactJson.changed, true);
    assert.equal(deactJson.dataRetained, true);
    assert.equal(deactJson.data.status, 'inactive');
    assert.equal((fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_themes`).get() as any).cnt, 5);

    // Idempotent re-deactivate
    const reDeact = await deactivate('shop-b');
    assert.equal(reDeact.status, 200);
    assert.equal(((await reDeact.json()) as any).changed, false);

    // Missing theme -> 404
    assert.equal((await activate('missing-slug')).status, 404);
    assert.equal((await deactivate('missing-slug')).status, 404);

    // Verify lifecycle audit log entries for theme.activated & theme.deactivated
    const lifecycleActions = (
      fix.raw
        .prepare(`SELECT action, resource_id FROM wb_audit_logs WHERE resource_type = 'theme' AND action IN ('theme.activated', 'theme.deactivated') ORDER BY rowid ASC`)
        .all() as any[]
    ).map((r) => `${r.action}:${r.resource_id}`);
    assert.deepEqual(lifecycleActions, [
      'theme.activated:def-a',
      'theme.activated:shop-a',
      'theme.activated:blog-a',
      'theme.activated:def-b',
      'theme.activated:shop-b',
      'theme.deactivated:shop-b',
    ]);
  }

  // 2. Concurrent activation on EMPTY slot (beta vs gamma racing past preflight barrier) -> deterministic [200, 409], exact 1 active
  {
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const fix = await setupThemeFixture({
      async onBeforeActivateRun() {
        arrived += 1;
        if (arrived >= 2) {
          releaseBarrier();
        } else {
          await barrier;
        }
      },
    });
    const managerJwt = await fix.makeJwt('usr-manager', 'sid-manager', 'app_manager');
    fix.raw.exec(`
      INSERT INTO wb_themes (slug, name, framework, version, mapped_domain, status, created_at, updated_at) VALUES
        ('race-beta', 'Beta', 'astro', '1.0.0', 'race.example.com', 'inactive', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
        ('race-gamma', 'Gamma', 'astro', '1.0.0', 'race.example.com', 'inactive', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z');
    `);

    const frozenApp = createThemesApp({ nowMs: () => Date.parse('2026-12-06T00:01:00.000Z') });
    const [resB, resG] = await Promise.all([
      frozenApp.fetch(
        new Request('https://api.example.com/race-beta/activate', {
          method: 'POST',
          headers: { Authorization: `Bearer ${managerJwt}` },
        }),
        fix.env
      ),
      frozenApp.fetch(
        new Request('https://api.example.com/race-gamma/activate', {
          method: 'POST',
          headers: { Authorization: `Bearer ${managerJwt}` },
        }),
        fix.env
      ),
    ]);

    assert.deepEqual([resB.status, resG.status].sort((a, b) => a - b), [200, 409]);
    const activeRows = fix.raw
      .prepare(`SELECT slug FROM wb_themes WHERE mapped_domain = 'race.example.com' AND status = 'active'`)
      .all() as any[];
    assert.equal(activeRows.length, 1, 'Concurrent activation on empty slot must leave exactly ONE active theme');
  }

  // 3. Concurrent activation on OCCUPIED slot (alpha active; beta vs gamma race past preflight barrier) -> deterministic [200, 409], exact 1 winner active
  {
    let arrived = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const fix = await setupThemeFixture({
      async onBeforeBatch() {
        arrived += 1;
        if (arrived >= 2) {
          releaseBarrier();
        } else {
          await barrier;
        }
      },
    });
    const managerJwt = await fix.makeJwt('usr-manager', 'sid-manager', 'app_manager');
    fix.raw.exec(`
      INSERT INTO wb_themes (slug, name, framework, version, mapped_domain, status, created_at, updated_at) VALUES
        ('occ-alpha', 'Alpha', 'astro', '1.0.0', NULL, 'active', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
        ('occ-beta', 'Beta', 'astro', '2.0.0', NULL, 'inactive', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
        ('occ-gamma', 'Gamma', 'astro', '3.0.0', NULL, 'inactive', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z');
    `);

    const frozenApp = createThemesApp({ nowMs: () => Date.parse('2026-12-06T00:01:00.000Z') });
    const [resB, resG] = await Promise.all([
      frozenApp.fetch(
        new Request('https://api.example.com/occ-beta/activate', {
          method: 'POST',
          headers: { Authorization: `Bearer ${managerJwt}` },
        }),
        fix.env
      ),
      frozenApp.fetch(
        new Request('https://api.example.com/occ-gamma/activate', {
          method: 'POST',
          headers: { Authorization: `Bearer ${managerJwt}` },
        }),
        fix.env
      ),
    ]);

    assert.deepEqual([resB.status, resG.status].sort((a, b) => a - b), [200, 409]);
    const winnerSlug = resB.status === 200 ? 'occ-beta' : 'occ-gamma';
    const activeRows = fix.raw
      .prepare(`SELECT slug FROM wb_themes WHERE mapped_domain IS NULL AND status = 'active'`)
      .all() as any[];
    assert.deepEqual(
      activeRows.map((r) => r.slug),
      [winnerSlug],
      'Winner of occupied-slot activation race must remain solely active; loser conflict must not clobber'
    );
  }

  // 4. Concurrent deactivate(alpha) vs activate(beta) under identical frozen clock -> [200, 409], zero silent commit on conflict!
  {
    let releaseDeactToRun!: () => void;
    const allowDeactToRun = new Promise<void>((resolve) => {
      releaseDeactToRun = resolve;
    });
    let releaseStaleBatch!: () => void;
    const allowStaleBatch = new Promise<void>((resolve) => {
      releaseStaleBatch = resolve;
    });
    const fix = await setupThemeFixture({
      async onBeforeBatch() {
        // 1. activate(mix-beta) has completed preflight observing mix-alpha as active; now release deactivate(mix-alpha)
        releaseDeactToRun();
        // 3. Wait until deactivate(mix-alpha) completes its UPDATE before executing activate's stale batch
        await allowStaleBatch;
      },
      async onBeforeActivateRun() {
        // 2. Hold deactivate(mix-alpha)'s UPDATE until activate(mix-beta) has observed mix-alpha active
        await allowDeactToRun;
        queueMicrotask(() => releaseStaleBatch());
      },
    });
    const managerJwt = await fix.makeJwt('usr-manager', 'sid-manager', 'app_manager');
    fix.raw.exec(`
      INSERT INTO wb_themes (slug, name, framework, version, mapped_domain, status, created_at, updated_at) VALUES
        ('mix-alpha', 'Alpha', 'astro', '1.0.0', 'mix.example.com', 'active', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
        ('mix-beta', 'Beta', 'astro', '2.0.0', 'mix.example.com', 'inactive', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z');
    `);

    const frozenApp = createThemesApp({ nowMs: () => Date.parse('2026-12-06T00:01:00.000Z') });
    const [resAct, resDeact] = await Promise.all([
      frozenApp.fetch(
        new Request('https://api.example.com/mix-beta/activate', {
          method: 'POST',
          headers: { Authorization: `Bearer ${managerJwt}` },
        }),
        fix.env
      ),
      frozenApp.fetch(
        new Request('https://api.example.com/mix-alpha/deactivate', {
          method: 'POST',
          headers: { Authorization: `Bearer ${managerJwt}` },
        }),
        fix.env
      ),
    ]);

    assert.equal(resDeact.status, 200);
    assert.equal(resAct.status, 409, 'Stale activate after concurrent deactivate must fail 409');
    assert.equal(
      (fix.raw.prepare(`SELECT status FROM wb_themes WHERE slug = 'mix-beta'`).get() as any).status,
      'inactive',
      '409 conflict must NEVER silently commit mix-beta as active'
    );
    assert.equal(
      (fix.raw.prepare(`SELECT status FROM wb_themes WHERE slug = 'mix-alpha'`).get() as any).status,
      'inactive'
    );
  }

  // 5. Atomic rollback preservation when Statement 2 of db.batch fails -> previous active theme MUST remain active!
  {
    const fix = await setupThemeFixture();
    const managerJwt = await fix.makeJwt('usr-manager', 'sid-manager', 'app_manager');
    fix.raw.exec(`
      INSERT INTO wb_themes (slug, name, framework, version, mapped_domain, status, created_at, updated_at) VALUES
        ('rb-alpha', 'Alpha', 'astro', '1.0.0', 'rb.example.com', 'active', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z'),
        ('rb-beta', 'Beta', 'astro', '2.0.0', 'rb.example.com', 'inactive', '2026-12-06T00:00:00.000Z', '2026-12-06T00:00:00.000Z');
      CREATE TRIGGER trg_inject_fail_activate_beta
      BEFORE UPDATE OF status ON wb_themes
      WHEN NEW.slug = 'rb-beta' AND NEW.status = 'active'
      BEGIN
        SELECT RAISE(ABORT, 'INJECTED_ACTIVATE_FAILURE_SECRET_DETAIL');
      END;
    `);

    const failRes = await themesApp.fetch(
      new Request('https://api.example.com/rb-beta/activate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${managerJwt}` },
      }),
      fix.env
    );
    assert.equal(failRes.status, 500);
    const failJson = (await failRes.json()) as any;
    assert.equal(failJson.error_code, 'THEME_ACTIVATION_FAILED');
    assert.ok(
      !String(failJson.error || '').includes('INJECTED_ACTIVATE_FAILURE_SECRET_DETAIL'),
      '500 activation failure must remain sanitized'
    );

    // Crucial rollback proof: rb-alpha MUST still be active (Statement 1 rolled back!), rb-beta still inactive
    assert.equal((fix.raw.prepare(`SELECT status FROM wb_themes WHERE slug = 'rb-alpha'`).get() as any).status, 'active');
    assert.equal((fix.raw.prepare(`SELECT status FROM wb_themes WHERE slug = 'rb-beta'`).get() as any).status, 'inactive');
  }

  // 6. Runtime fail-closed preflight against pre-existing corrupt unmigrated DB (duplicate active & non-canonical rows) -> 409, zero destructive cleanup!
  {
    const fix = await setupThemeFixture({ applyMigration0019: false });
    const managerJwt = await fix.makeJwt('usr-manager', 'sid-manager', 'app_manager');
    fix.raw.exec(`
      INSERT INTO wb_themes (slug, name, framework, version, mapped_domain, status) VALUES
        ('dup-1', 'Dup 1', 'astro', '1.0.0', 'corrupt.example.com', 'active'),
        ('dup-2', 'Dup 2', 'astro', '1.1.0', 'corrupt.example.com', 'active'),
        ('dup-3', 'Dup 3', 'astro', '1.2.0', 'corrupt.example.com', 'inactive'),
        ('dirty-1', 'Dirty', 'astro', '1.0.0', 'Dirty.Example.com', 'inactive'),
        ('clean-in-dirty-slot', 'Clean', 'astro', '1.0.0', 'dirty.example.com', 'inactive'),
        ('trail-1', 'Trail', 'astro', '1.0.0', 'trail.example.com.', 'inactive'),
        ('clean-in-trail-slot', 'Clean Trail', 'astro', '1.0.0', 'trail.example.com', 'inactive');
    `);

    const dupAct = await themesApp.fetch(
      new Request('https://api.example.com/dup-3/activate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${managerJwt}` },
      }),
      fix.env
    );
    assert.equal(dupAct.status, 409);
    assert.equal(((await dupAct.json()) as any).error_code, 'DUPLICATE_ACTIVE_THEME_STATE');
    assert.equal(
      (fix.raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_themes WHERE mapped_domain = 'corrupt.example.com' AND status = 'active'`).get() as any).cnt,
      2,
      'Runtime preflight must fail closed without destructively modifying pre-existing duplicate rows'
    );

    const dirtyAct = await themesApp.fetch(
      new Request('https://api.example.com/clean-in-dirty-slot/activate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${managerJwt}` },
      }),
      fix.env
    );
    assert.equal(dirtyAct.status, 409);
    assert.equal(((await dirtyAct.json()) as any).error_code, 'NONCANONICAL_THEME_STATE');
    assert.equal(
      (fix.raw.prepare(`SELECT mapped_domain FROM wb_themes WHERE slug = 'dirty-1'`).get() as any).mapped_domain,
      'Dirty.Example.com',
      'Runtime preflight must fail closed without mutating non-canonical rows'
    );

    const trailAct = await themesApp.fetch(
      new Request('https://api.example.com/clean-in-trail-slot/activate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${managerJwt}` },
      }),
      fix.env
    );
    assert.equal(trailAct.status, 409);
    assert.equal(((await trailAct.json()) as any).error_code, 'NONCANONICAL_THEME_STATE');
  }
});

// ============================================================================
// Suite 17: F-R13-01 — Canonical `sub` vs `id` Actor Semantics (JWT User vs API Key),
//           Rate Limiter Namespace Isolation, Audit FK Integrity & Chatbot Compatibility
// ============================================================================
test('F-R13-01: enforces canonical sub/authType semantics across rate-limiter, AI, and Chatbot routes for JWT users and API keys without FK violations or IP bucket collapse', async () => {
  // 1. Pure helper unit checks (JWT user, API key, unauthenticated, legacy id-only ignored for userId)
  const makeMockCtx = (actor: unknown, headers: Record<string, string> = {}) =>
    ({
      get: (k: string) => (k === 'user' ? actor : undefined),
      req: {
        header: (name: string) => headers[name.toLowerCase()],
      },
    }) as any;

  assert.equal(
    getClientIdentifier(makeMockCtx({ sub: 'usr-1', authType: 'jwt' }, { 'cf-connecting-ip': '203.0.113.10' })),
    'user_usr-1'
  );
  assert.equal(
    getClientIdentifier(makeMockCtx({ sub: 'key-1', authType: 'api_key' }, { 'cf-connecting-ip': '203.0.113.10' })),
    'api_key_key-1'
  );
  assert.equal(
    getClientIdentifier(makeMockCtx(undefined, { 'cf-connecting-ip': '203.0.113.10' })),
    'ip_203.0.113.10'
  );
  // Forged/legacy `{ id }` without `sub` must never be treated as authenticated user ID
  assert.equal(resolveAuthenticatedUserId(makeMockCtx({ id: 'usr-forged', authType: 'jwt' })), undefined);
  assert.equal(resolveAuthenticatedUserId(makeMockCtx({ sub: 'usr-1', authType: 'jwt' })), 'usr-1');
  assert.equal(resolveAuthenticatedUserId(makeMockCtx({ sub: 'key-1', authType: 'api_key' })), undefined);
  assert.deepEqual(resolveAuditActorMetadata(makeMockCtx({ sub: 'usr-1', authType: 'jwt' })), {
    userId: 'usr-1',
  });
  assert.deepEqual(resolveAuditActorMetadata(makeMockCtx({ sub: 'key-1', authType: 'api_key' })), {
    userId: undefined,
    changes: { actorType: 'api_key', actorSub: 'key-1' },
  });

  // 2. End-to-end route-level regressions on real SQLite D1 (PRAGMA foreign_keys = ON)
  const fix = await setupAiChatbotFixture();
  const ownerJwt = await fix.makeJwt('usr-owner', 'sid-owner', 'owner');
  const viewerJwt = await fix.makeJwt('usr-viewer', 'sid-viewer', 'viewer');

  // Seed an active Core API key with explicit least-privilege scopes
  const rawApiKey = 'wb_sk_test_f_r13_01_actor_semantics_001';
  const apiKeyHash = await sha256Hex(rawApiKey);
  fix.raw
    .prepare(
      `INSERT INTO wb_api_keys (id, name, key_prefix, secret_hash, scopes, status, created_by)
       VALUES (?, ?, ?, ?, ?, 'active', ?)`
    )
    .run(
      'key-f-r13-01',
      'F-R13-01 Test Key',
      'wb_sk_test',
      apiKeyHash,
      JSON.stringify(['settings:edit', 'dashboard:view']),
      'usr-owner'
    );

  // 2a. JWT user -> AI Provider (POST/PUT/DELETE) & Model Config (POST/PUT default/DELETE) audit logs record exact wb_users.id (`usr-owner`)
  const jwtProvRes = await aiApp.fetch(
    new Request('https://api.example.com/providers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'cloudflare',
        displayName: 'JWT Provider',
        credentials: { accountId: 'acc-jwt-1', apiToken: 'tok-jwt-secret-1' },
      }),
    }),
    fix.env
  );
  assert.equal(jwtProvRes.status, 201);
  const jwtProvId = ((await jwtProvRes.json()) as any).data.id as string;

  const jwtProvUpdRes = await aiApp.fetch(
    new Request(`https://api.example.com/providers/${jwtProvId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'JWT Provider Updated' }),
    }),
    fix.env
  );
  assert.equal(jwtProvUpdRes.status, 200);

  const jwtModelRes = await aiApp.fetch(
    new Request('https://api.example.com/models', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        providerId: jwtProvId,
        modelId: '@cf/meta/llama-3.1-8b-instruct',
        displayName: 'JWT Model',
        modelType: 'chat',
      }),
    }),
    fix.env
  );
  assert.equal(jwtModelRes.status, 201);
  const jwtModelId = ((await jwtModelRes.json()) as any).data.id as string;

  const jwtSetDefRes = await aiApp.fetch(
    new Request(`https://api.example.com/models/${jwtModelId}/default`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelType: 'chat' }),
    }),
    fix.env
  );
  assert.equal(jwtSetDefRes.status, 200);

  const jwtDelModelRes = await aiApp.fetch(
    new Request(`https://api.example.com/models/${jwtModelId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    fix.env
  );
  assert.equal(jwtDelModelRes.status, 200);

  const jwtDelProvRes = await aiApp.fetch(
    new Request(`https://api.example.com/providers/${jwtProvId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    fix.env
  );
  assert.equal(jwtDelProvRes.status, 200);

  const jwtAiAudits = fix.raw
    .prepare(
      `SELECT user_id, action, resource_type FROM wb_audit_logs
       WHERE resource_id IN (?, ?) ORDER BY rowid ASC`
    )
    .all(jwtProvId, jwtModelId) as Array<{ user_id: string | null; action: string; resource_type: string }>;
  assert.equal(jwtAiAudits.length, 6, 'Expected all 6 AI mutation call sites to record audit rows');
  for (const row of jwtAiAudits) {
    assert.equal(row.user_id, 'usr-owner', `JWT AI ${row.resource_type}/${row.action} must record wb_users.id`);
  }

  // 2b. API Key -> AI Provider create writes audit row with user_id=NULL (FK intact!) & non-secret actor metadata
  const keyProvRes = await aiApp.fetch(
    new Request('https://api.example.com/providers', {
      method: 'POST',
      headers: { Authorization: `Bearer ${rawApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider: 'cloudflare',
        displayName: 'API Key Provider',
        credentials: { accountId: 'acc-key-1', apiToken: 'tok-key-secret-1' },
      }),
    }),
    fix.env
  );
  assert.equal(keyProvRes.status, 201);
  const keyProvId = ((await keyProvRes.json()) as any).data.id as string;

  const keyProvAudit = fix.raw
    .prepare(`SELECT user_id, action, changes FROM wb_audit_logs WHERE resource_type = 'ai_provider' AND resource_id = ?`)
    .get(keyProvId) as any;
  assert.ok(keyProvAudit, 'API key audit log must persist without FK violation');
  assert.equal(keyProvAudit.user_id, null, 'API key audit user_id must be NULL (never wb_api_keys.id)');
  const rawKeyProvChanges = JSON.parse(keyProvAudit.changes);
  const parsedKeyProvChanges =
    typeof rawKeyProvChanges === 'string' ? JSON.parse(rawKeyProvChanges) : rawKeyProvChanges;
  assert.deepEqual(parsedKeyProvChanges, {
    actorType: 'api_key',
    actorSub: 'key-f-r13-01',
  });

  // 2c. Chatbot Bots (POST/PUT/DELETE) & Knowledge (POST/DELETE): JWT records wb_users.id; API key records NULL + actor metadata
  const jwtBotRes = await botsApp.fetch(
    new Request('https://api.example.com/', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'JWT Bot', description: '', systemPrompt: 'Help', welcomeMessage: '' }),
    }),
    fix.env
  );
  assert.equal(jwtBotRes.status, 201);
  const jwtBotId = ((await jwtBotRes.json()) as any).data.id as string;
  const jwtBotRow = fix.raw
    .prepare(`SELECT created_by FROM wb_chatbot_profiles WHERE id = ?`)
    .get(jwtBotId) as any;
  assert.equal(jwtBotRow.created_by, 'usr-owner');

  const jwtBotUpdRes = await botsApp.fetch(
    new Request(`https://api.example.com/${jwtBotId}`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'JWT Bot Updated' }),
    }),
    fix.env
  );
  assert.equal(jwtBotUpdRes.status, 200);

  const keyBotRes = await botsApp.fetch(
    new Request('https://api.example.com/', {
      method: 'POST',
      headers: { Authorization: `Bearer ${rawApiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Key Bot', description: '' }),
    }),
    fix.env
  );
  assert.equal(keyBotRes.status, 201);
  const keyBotId = ((await keyBotRes.json()) as any).data.id as string;
  const keyBotRow = fix.raw
    .prepare(`SELECT created_by FROM wb_chatbot_profiles WHERE id = ?`)
    .get(keyBotId) as any;
  assert.equal(keyBotRow.created_by, null, 'API key bot profile must not set created_by to api_key id');

  const keyBotDelRes = await botsApp.fetch(
    new Request(`https://api.example.com/${keyBotId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${rawApiKey}` },
    }),
    fix.env
  );
  assert.equal(keyBotDelRes.status, 200);

  const jwtBotAudits = fix.raw
    .prepare(`SELECT user_id, action FROM wb_audit_logs WHERE resource_type = 'chatbot_profile' AND resource_id = ?`)
    .all(jwtBotId) as Array<{ user_id: string | null; action: string }>;
  assert.equal(jwtBotAudits.length, 2, 'Expected POST and PUT bot audits for JWT user');
  assert.ok(jwtBotAudits.every((r) => r.user_id === 'usr-owner'));

  const keyBotAudits = fix.raw
    .prepare(`SELECT user_id, action FROM wb_audit_logs WHERE resource_type = 'chatbot_profile' AND resource_id = ?`)
    .all(keyBotId) as Array<{ user_id: string | null; action: string }>;
  assert.equal(keyBotAudits.length, 2, 'Expected POST and DELETE bot audits for API key without FK failure');
  assert.ok(keyBotAudits.every((r) => r.user_id === null));

  const jwtKnowRes = await knowledgeApp.fetch(
    new Request('https://api.example.com/', {
      method: 'POST',
      headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ botId: jwtBotId, sourceType: 'wiki', sourceId: '', name: 'Doc 1' }),
    }),
    fix.env
  );
  assert.equal(jwtKnowRes.status, 201);
  const jwtKnowId = ((await jwtKnowRes.json()) as any).data.id as string;

  const jwtKnowDelRes = await knowledgeApp.fetch(
    new Request(`https://api.example.com/${jwtKnowId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${ownerJwt}` },
    }),
    fix.env
  );
  assert.equal(jwtKnowDelRes.status, 200);

  const jwtKnowAudits = fix.raw
    .prepare(`SELECT user_id, action FROM wb_audit_logs WHERE resource_type = 'chatbot_knowledge' AND resource_id = ?`)
    .all(jwtKnowId) as Array<{ user_id: string | null; action: string }>;
  assert.equal(jwtKnowAudits.length, 2, 'Expected POST and DELETE knowledge audits for JWT user');
  assert.ok(jwtKnowAudits.every((r) => r.user_id === 'usr-owner'));

  // 2d. Chatbot session creation + Rate-limiter namespace isolation on identical IP
  const sharedIpHeaders = { 'Content-Type': 'application/json', 'cf-connecting-ip': '198.51.100.77' };
  let ownerSessionId = '';
  for (let i = 0; i < 5; i++) {
    const res = await chatApp.fetch(
      new Request('https://api.example.com/session', {
        method: 'POST',
        headers: { ...sharedIpHeaders, Authorization: `Bearer ${ownerJwt}` },
        body: JSON.stringify({ botId: jwtBotId, visitorId: '' }), // preserve optional empty string compatibility
      }),
      fix.env
    );
    assert.equal(res.status, 200, `Owner session #${i + 1} should pass rate limit`);
    ownerSessionId = ((await res.json()) as any).data.sessionId as string;
  }
  const ownerSessRow = fix.raw
    .prepare(`SELECT user_id, visitor_id FROM wb_chatbot_sessions WHERE id = ?`)
    .get(ownerSessionId) as any;
  assert.equal(ownerSessRow.user_id, 'usr-owner', 'JWT chat session must persist wb_users.id');
  assert.equal(ownerSessRow.visitor_id, '', 'Optional empty visitorId compatibility must be preserved');

  // 6th call by usr-owner hits 429 on user_usr-owner bucket
  const ownerThrottled = await chatApp.fetch(
    new Request('https://api.example.com/session', {
      method: 'POST',
      headers: { ...sharedIpHeaders, Authorization: `Bearer ${ownerJwt}` },
      body: JSON.stringify({ botId: jwtBotId }),
    }),
    fix.env
  );
  assert.equal(ownerThrottled.status, 429);

  // Different JWT user on the EXACT SAME IP still succeeds (proves user_ bucket isolation vs ip_ collapse)
  const viewerSessRes = await chatApp.fetch(
    new Request('https://api.example.com/session', {
      method: 'POST',
      headers: { ...sharedIpHeaders, Authorization: `Bearer ${viewerJwt}` },
      body: JSON.stringify({ botId: jwtBotId }),
    }),
    fix.env
  );
  assert.equal(viewerSessRes.status, 200);
  const viewerSessionId = ((await viewerSessRes.json()) as any).data.sessionId as string;
  const viewerSessRow = fix.raw
    .prepare(`SELECT user_id FROM wb_chatbot_sessions WHERE id = ?`)
    .get(viewerSessionId) as any;
  assert.equal(viewerSessRow.user_id, 'usr-viewer');

  // API Key on the EXACT SAME IP uses its own `api_key_` bucket and stores user_id = NULL
  const keySessRes = await chatApp.fetch(
    new Request('https://api.example.com/session', {
      method: 'POST',
      headers: { ...sharedIpHeaders, Authorization: `Bearer ${rawApiKey}` },
      body: JSON.stringify({ botId: jwtBotId }),
    }),
    fix.env
  );
  assert.equal(keySessRes.status, 200);
  const keySessionId = ((await keySessRes.json()) as any).data.sessionId as string;
  const keySessRow = fix.raw
    .prepare(`SELECT user_id FROM wb_chatbot_sessions WHERE id = ?`)
    .get(keySessionId) as any;
  assert.equal(keySessRow.user_id, null, 'API key chat session must not store wb_api_keys.id in user_id');

  const kvKeys = Array.from(fix.kvStore.keys());
  assert.ok(kvKeys.some((k) => k.startsWith('rate_limit:user_usr-owner:')), 'Expected user_usr-owner KV bucket');
  assert.ok(kvKeys.some((k) => k.startsWith('rate_limit:user_usr-viewer:')), 'Expected user_usr-viewer KV bucket');
  assert.ok(kvKeys.some((k) => k.startsWith('rate_limit:api_key_key-f-r13-01:')), 'Expected api_key_ KV bucket');
  assert.ok(!kvKeys.some((k) => k.startsWith('rate_limit:ip_')), 'Authenticated calls must not collapse to ip_ bucket');
});

// ============================================================================
// Suite 18: DH4 — Drizzle ORM >= 0.45.2 Compatibility, Identifier Escaping (GHSA-gpj5-g38j-94v9)
//           & Full Isolated Local SQLite Apply of All 21 Core Migrations (0000..0019)
// ============================================================================
test('DH4 (Drizzle ORM 0.45.4): applies all 21 Core SQL migrations cleanly on isolated SQLite, executes D1 CRUD/join/aggregate queries, and escapes SQL identifiers safely', async () => {
  // 1. Apply all 21 historical + foundation Core SQL migrations forward-only without mutating any SQL file
  const migrationsDir = path.resolve(process.cwd(), 'apps/api/migrations');
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.equal(migrationFiles.length, 23, 'Expected all 23 Core SQL migration files (0000..0021)');

  const raw = new DatabaseSync(':memory:');
  for (const file of migrationFiles) {
    const content = fs.readFileSync(path.join(migrationsDir, file), 'utf-8');
    const statements = content
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const stmt of statements) {
      raw.exec(stmt);
    }
  }
  raw.exec('PRAGMA foreign_keys = ON;');

  const tableNames = (
    raw
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
      .all() as Array<{ name: string }>
  ).map((r) => r.name);
  for (const required of [
    'wb_users',
    'wb_roles',
    'wb_sessions',
    'wb_api_keys',
    'wb_audit_logs',
    'wb_media',
    'wb_local_installations',
    'wb_provisioned_hosts',
    'wb_signing_keys',
    'wb_broker_jti_replay',
    'wb_themes',
    'wb_chatbot_profiles',
    'wb_chatbot_sessions',
  ]) {
    assert.ok(tableNames.includes(required), `Missing expected Core table after 0000..0019 apply: ${required}`);
  }

  // 2. Wrap isolated SQLite DB as D1Database and execute Drizzle ORM 0.45.4 queries
  const d1 = {
    prepare(query: string) {
      let bound: unknown[] = [];
      const makeStmt = () => ({
        bind(...args: unknown[]) {
          bound = args;
          return makeStmt();
        },
        async all() {
          const stmt = raw.prepare(query);
          const trimmed = query.trim().toUpperCase();
          if (trimmed.startsWith('SELECT') || trimmed.includes('RETURNING')) {
            return { results: stmt.all(...(bound as any[])), success: true, meta: {} };
          }
          stmt.run(...(bound as any[]));
          return { results: [], success: true, meta: {} };
        },
        async run() {
          raw.prepare(query).run(...(bound as any[]));
          return { results: [], success: true, meta: {} };
        },
        async first() {
          const rows = raw.prepare(query).all(...(bound as any[]));
          return rows[0] ?? null;
        },
        async raw() {
          const rows = raw.prepare(query).all(...(bound as any[])) as Record<string, unknown>[];
          return rows.map((r) => Object.values(r));
        },
      });
      return makeStmt();
    },
    async batch(stmts: Array<{ all: () => Promise<unknown> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.all());
      return out;
    },
    async exec(q: string) {
      raw.exec(q);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;

  const db = getDb(d1);

  await db.insert(wbRoles).values({
    id: 'role-dh4',
    name: 'DH4 Admin',
    slug: 'dh4_admin',
    description: 'Drizzle 0.45 verification role',
    isSystem: false,
  });

  await db.insert(wbUsers).values({
    id: 'usr-dh4',
    email: 'dh4@example.com',
    passwordHash: 'not-a-real-hash',
    firstName: 'DH4',
    lastName: 'Tester',
    roleId: 'role-dh4',
    status: 'active',
  });

  await db.insert(wbAuditLogs).values({
    id: 'aud-dh4',
    userId: 'usr-dh4',
    action: 'create',
    resourceType: 'dh4_probe',
    resourceId: 'probe-1',
    route: '/v1/admin/dh4',
    method: 'POST',
  });

  // Join + compound predicate + inArray + aggregate count
  const joined = await db
    .select({ userId: wbUsers.id, roleSlug: wbRoles.slug, status: wbUsers.status })
    .from(wbUsers)
    .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
    .where(and(eq(wbUsers.id, 'usr-dh4'), inArray(wbUsers.status, ['active'])));
  assert.equal(joined.length, 1);
  assert.equal(joined[0].roleSlug, 'dh4_admin');

  await db.update(wbUsers).set({ firstName: 'DH4 Updated' }).where(eq(wbUsers.id, 'usr-dh4'));
  const updated = await db
    .select({ firstName: wbUsers.firstName })
    .from(wbUsers)
    .where(eq(wbUsers.id, 'usr-dh4'));
  assert.equal(updated[0].firstName, 'DH4 Updated');

  const [{ total }] = await db.select({ total: count() }).from(wbAuditLogs).where(eq(wbAuditLogs.userId, 'usr-dh4'));
  assert.equal(total, 1);

  // 3. GHSA-gpj5-g38j-94v9 identifier-escaping check via Drizzle SQLite dialect
  const maliciousIdent = 'col"name; DROP TABLE wb_users;--';
  const compiled = db
    .select({ v: sql`${sql.identifier(maliciousIdent)}` })
    .from(wbUsers)
    .toSQL();
  assert.ok(
    compiled.sql.includes('"col""name; DROP TABLE wb_users;--"'),
    `Expected doubled-quote escaped SQL identifier, got: ${compiled.sql}`
  );

  // Clean delete check
  await db.delete(wbAuditLogs).where(eq(wbAuditLogs.id, 'aud-dh4'));
  const afterDel = await db.select({ id: wbAuditLogs.id }).from(wbAuditLogs).where(eq(wbAuditLogs.id, 'aud-dh4'));
  assert.equal(afterDel.length, 0);
});
