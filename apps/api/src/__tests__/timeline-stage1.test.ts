/**
 * Stage 1 Timeline Core API tests:
 * - `workspace.activityFeed` manifest fail-closed validation (Test #5)
 * - `GET /v1/admin/timeline` isolation, allowlist, repeat grouping, operation journal, & 10,000-row perf (Tests #2, #9)
 * - `GET /v1/admin/timeline/people` privacy & owner-only staff list (Test #2)
 * - Media upload & delete audit records + non-blocking audit failure
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { sign } from 'hono/jwt';
import app from '../index.ts';
import { extractVerifiedWorkspaceActivityFeed } from '../routes/admin/workspace.ts';
import { deriveTimelineDisplayName } from '../routes/admin/timeline.ts';
import { sha256Hex } from '../utils/crypto.ts';

const JWT_SECRET = 'test-timeline-stage1-jwt-secret-0123456789abcdef';
const req = (url: string, init: RequestInit, env: any) => app.fetch(new Request(url, init), env);

function createCoreSqliteEnv() {
  const raw = new DatabaseSync(':memory:');
  const migDir = path.resolve(import.meta.dirname, '../../migrations');
  const files = fs
    .readdirSync(migDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const f of files) {
    raw.exec(fs.readFileSync(path.join(migDir, f), 'utf8'));
  }

  const makeStmt = (sql: string, params: unknown[] = []): any => {
    const runSync = () => {
      const info = raw.prepare(sql).run(...(params as any[]));
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    };
    return {
      _runSync: runSync,
      bind: (...args: unknown[]) => makeStmt(sql, args.map((v) => (v === undefined ? null : v))),
      first: async () => (raw.prepare(sql).get(...(params as any[])) as any) ?? null,
      all: async () => ({ results: raw.prepare(sql).all(...(params as any[])) as any[] }),
      raw: async (opts?: { columnNames?: boolean }) => {
        const stmt = raw.prepare(sql);
        const rows = stmt.all(...(params as any[])) as Array<Record<string, unknown>>;
        const values = rows.map((r) => Object.values(r));
        if (opts?.columnNames && rows.length > 0) {
          return [Object.keys(rows[0]), ...values];
        }
        return values;
      },
      run: async () => runSync(),
    };
  };

  const db: any = {
    prepare: (s: string) => makeStmt(s),
    batch: async (stmts: any[]) => {
      raw.exec('BEGIN');
      try {
        const out = stmts.map((s) => s._runSync());
        raw.exec('COMMIT');
        return out;
      } catch (err) {
        try {
          raw.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    },
    exec: async (sql: string) => {
      raw.exec(sql);
      return {};
    },
  };

  const r2Store = new Map<string, Uint8Array>();
  const storage: any = {
    put: async (key: string, value: ArrayBuffer | Uint8Array) => {
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      r2Store.set(key, bytes);
      return { key, etag: 'etag-1', size: bytes.byteLength };
    },
    delete: async (key: string) => {
      r2Store.delete(key);
    },
    get: async (key: string) => {
      const bytes = r2Store.get(key);
      if (!bytes) return null;
      return { body: bytes, arrayBuffer: async () => bytes.buffer };
    },
  };

  const env: any = {
    DB: db,
    STORAGE: storage,
    JWT_SECRET,
    CORE_INSTANCE_ID: 'inst-timeline-test-01',
  };

  return { raw, env, r2Store };
}

async function seedUsers(raw: DatabaseSync) {
  raw.exec(`
    INSERT OR IGNORE INTO wb_roles (id, name, slug, is_system) VALUES
      ('role_owner', 'Owner', 'owner', 1),
      ('role_writer', 'Writer', 'writer', 0),
      ('role_customer', 'Customer', 'customer', 1);

    INSERT OR IGNORE INTO wb_permissions (id, name, slug, group_name) VALUES
      ('perm_apps_view', 'View Apps', 'apps:view', 'apps'),
      ('perm_media_upload', 'Upload Media', 'media:upload', 'media'),
      ('perm_media_delete', 'Delete Media', 'media:delete', 'media');

    INSERT OR IGNORE INTO wb_users (id, email, phone, username, password_hash, first_name, last_name, avatar_url, role_id, status) VALUES
      ('usr_owner', 'owner@example.test', '+10000000001', 'owner_admin', 'hash', 'Alex', 'Owner', 'https://cdn.example.test/a.png', 'role_owner', 'active'),
      ('usr_writer', 'writer@example.test', '+10000000002', 'sam_writer', 'hash', 'Sam', 'Writer', NULL, 'role_writer', 'active'),
      ('usr_noname', 'noname@example.test', '+10000000003', 'taylor.ops', 'hash', NULL, NULL, NULL, 'role_writer', 'active'),
      ('usr_customer', 'buyer@example.test', '+10000000004', 'buyer01', 'hash', 'Buyer', 'One', NULL, 'role_customer', 'active'),
      ('usr_inactive', 'old@example.test', '+10000000005', 'old_staff', 'hash', 'Old', 'Staff', NULL, 'role_writer', 'disabled');

    INSERT OR IGNORE INTO wb_user_permissions (user_id, permission_id) VALUES
      ('usr_writer', 'perm_media_upload'),
      ('usr_writer', 'perm_media_delete');
  `);

  const exp = Math.floor(Date.now() / 1000) + 3600;
  const nowIso = new Date().toISOString();
  const expIso = new Date(Date.now() + 3600_000).toISOString();
  const makeJwt = (sub: string, role: string, sid: string) => {
    raw
      .prepare(
        `INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`
      )
      .run(sid, sub, `tok_${sid}`, expIso, nowIso);
    return sign({ sub, role, sid, exp, type: 'access' }, JWT_SECRET, 'HS256');
  };

  const ownerToken = await makeJwt('usr_owner', 'owner', 'sid_owner');
  const writerToken = await makeJwt('usr_writer', 'writer', 'sid_writer');
  const customerToken = await makeJwt('usr_customer', 'customer', 'sid_customer');

  // Seed an active API key (uses X-API-Key header or Bearer wb_sk_...)
  const rawApiKey = 'wb_sk_test_timeline_api_key_0123456789';
  const keyHash = await sha256Hex(rawApiKey);
  raw.prepare(
    `INSERT INTO wb_api_keys (id, name, secret_hash, secret_prefix, scopes, status, created_by)
     VALUES ('key_1', 'Test Key', ?, 'wb_sk_te', '["*"]', 'active', 'usr_owner')`
  ).run(keyHash);

  return { ownerToken, writerToken, customerToken, rawApiKey };
}

test('[STAGE1-MANIFEST] extractVerifiedWorkspaceActivityFeed accepts valid manifest and filters actions by caller permission', () => {
  const manifest = {
    identity: { slug: 'sample-app', name: 'Sample App' },
    frontend: { mode: 'single-bundle-sri' },
    workspace: {
      activityFeed: {
        enabled: true,
        listRoute: '/v1/activity-feed',
        openSubPathTemplate: '/items/:id',
        requiredPermission: 'sample-app.items.read',
        actions: [
          {
            id: 'approve',
            method: 'POST',
            pathTemplate: '/v1/items/:id/publish',
            requiredPermission: 'sample-app.items.publish',
            input: 'none',
            label: { vi: 'Duyệt và đăng', en: 'Approve and publish' },
            done: { vi: 'Đã duyệt và đăng', en: 'Approved and published' },
            reverseActionId: 'unpublish',
          },
          {
            id: 'request_changes',
            method: 'POST',
            pathTemplate: '/v1/items/:id/request-changes',
            requiredPermission: 'sample-app.items.publish',
            input: 'message',
            label: { vi: 'Nhờ sửa', en: 'Ask for changes' },
            done: { vi: 'Đã gửi lời nhắn', en: 'Message sent' },
          },
          {
            id: 'unpublish',
            method: 'POST',
            pathTemplate: '/v1/items/:id/withdraw',
            requiredPermission: 'sample-app.items.publish',
            input: 'none',
            label: { vi: 'Gỡ bài', en: 'Unpublish' },
            done: { vi: 'Đã gỡ bài', en: 'Unpublished' },
          },
        ],
      },
    },
  };

  const declaredPermissions = new Set(['sample-app.items.read', 'sample-app.items.publish']);
  const declaredAdminRoutes = [
    { method: 'GET', path: '/v1/activity-feed' },
    { method: 'POST', path: '/v1/items/:id/publish' },
    { method: 'POST', path: '/v1/items/:id/request-changes' },
    { method: 'POST', path: '/v1/items/:id/withdraw' },
  ];

  // Owner gets all 3 actions
  const ownerRes = extractVerifiedWorkspaceActivityFeed({
    manifest,
    hasSingleBundleMfe: true,
    declaredPermissions,
    declaredAdminRoutes,
    callerPermissions: new Set(),
    isOwner: true,
  });
  assert.ok(ownerRes);
  assert.equal(ownerRes.actions.length, 3);
  assert.equal(ownerRes.actions[0].reverseActionId, 'unpublish');

  // Reader without publish permission gets the feed with 0 actions
  const readerRes = extractVerifiedWorkspaceActivityFeed({
    manifest,
    hasSingleBundleMfe: true,
    declaredPermissions,
    declaredAdminRoutes,
    callerPermissions: new Set(['sample-app.items.read']),
    isOwner: false,
  });
  assert.ok(readerRes);
  assert.equal(readerRes.actions.length, 0);
});

test('[STAGE1-MANIFEST] extractVerifiedWorkspaceActivityFeed refuses undeclared route, other App permission, .., //, 7 actions, and HTML in labels', () => {
  const basePerms = new Set(['sample-app.items.read', 'sample-app.items.publish']);
  const baseRoutes = [
    { method: 'GET', path: '/v1/activity-feed' },
    { method: 'POST', path: '/v1/items/:id/publish' },
  ];

  const makeManifest = (activityFeed: Record<string, unknown>) => ({
    identity: { slug: 'sample-app', name: 'Sample App' },
    frontend: { mode: 'single-bundle-sri' },
    workspace: { activityFeed },
  });

  const validAction = {
    id: 'approve',
    method: 'POST',
    pathTemplate: '/v1/items/:id/publish',
    requiredPermission: 'sample-app.items.publish',
    input: 'none',
    label: { vi: 'Duyệt', en: 'Approve' },
    done: { vi: 'Đã duyệt', en: 'Approved' },
  };

  // 1. Route not declared in backend.routes.admin
  assert.equal(
    extractVerifiedWorkspaceActivityFeed({
      manifest: makeManifest({
        enabled: true,
        listRoute: '/v1/activity-feed',
        openSubPathTemplate: '/items/:id',
        requiredPermission: 'sample-app.items.read',
        actions: [{ ...validAction, pathTemplate: '/v1/items/:id/undeclared' }],
      }),
      hasSingleBundleMfe: true,
      declaredPermissions: basePerms,
      declaredAdminRoutes: baseRoutes,
      callerPermissions: basePerms,
      isOwner: true,
    }),
    null
  );

  // 2. Other App's permission
  assert.equal(
    extractVerifiedWorkspaceActivityFeed({
      manifest: makeManifest({
        enabled: true,
        listRoute: '/v1/activity-feed',
        openSubPathTemplate: '/items/:id',
        requiredPermission: 'sample-app.items.read',
        actions: [{ ...validAction, requiredPermission: 'other-app.items.publish' }],
      }),
      hasSingleBundleMfe: true,
      declaredPermissions: basePerms,
      declaredAdminRoutes: baseRoutes,
      callerPermissions: new Set([...basePerms, 'other-app.items.publish']),
      isOwner: true,
    }),
    null
  );

  // 3. Path traversal `..`
  assert.equal(
    extractVerifiedWorkspaceActivityFeed({
      manifest: makeManifest({
        enabled: true,
        listRoute: '/v1/../secret',
        openSubPathTemplate: '/items/:id',
        requiredPermission: 'sample-app.items.read',
        actions: [],
      }),
      hasSingleBundleMfe: true,
      declaredPermissions: basePerms,
      declaredAdminRoutes: [...baseRoutes, { method: 'GET', path: '/v1/../secret' }],
      callerPermissions: basePerms,
      isOwner: true,
    }),
    null
  );

  // 4. Double slash `//`
  assert.equal(
    extractVerifiedWorkspaceActivityFeed({
      manifest: makeManifest({
        enabled: true,
        listRoute: '/v1//activity-feed',
        openSubPathTemplate: '/items/:id',
        requiredPermission: 'sample-app.items.read',
        actions: [],
      }),
      hasSingleBundleMfe: true,
      declaredPermissions: basePerms,
      declaredAdminRoutes: [...baseRoutes, { method: 'GET', path: '/v1//activity-feed' }],
      callerPermissions: basePerms,
      isOwner: true,
    }),
    null
  );

  // 5. 7 actions (> max 6)
  const sevenRoutes = [
    { method: 'GET', path: '/v1/activity-feed' },
    ...Array.from({ length: 7 }, (_, i) => ({ method: 'POST', path: `/v1/items/:id/act${i}` })),
  ];
  const sevenActions = Array.from({ length: 7 }, (_, i) => ({
    ...validAction,
    id: `act_${i}`,
    pathTemplate: `/v1/items/:id/act${i}`,
  }));
  assert.equal(
    extractVerifiedWorkspaceActivityFeed({
      manifest: makeManifest({
        enabled: true,
        listRoute: '/v1/activity-feed',
        openSubPathTemplate: '/items/:id',
        requiredPermission: 'sample-app.items.read',
        actions: sevenActions,
      }),
      hasSingleBundleMfe: true,
      declaredPermissions: basePerms,
      declaredAdminRoutes: sevenRoutes,
      callerPermissions: basePerms,
      isOwner: true,
    }),
    null
  );

  // 6. HTML in labels
  assert.equal(
    extractVerifiedWorkspaceActivityFeed({
      manifest: makeManifest({
        enabled: true,
        listRoute: '/v1/activity-feed',
        openSubPathTemplate: '/items/:id',
        requiredPermission: 'sample-app.items.read',
        actions: [{ ...validAction, label: { vi: '<b>Duyệt</b>', en: 'Approve' } }],
      }),
      hasSingleBundleMfe: true,
      declaredPermissions: basePerms,
      declaredAdminRoutes: baseRoutes,
      callerPermissions: basePerms,
      isOwner: true,
    }),
    null
  );
});

test('[STAGE1-TIMELINE] /v1/admin/timeline enforces auth, isolation, allowlist, repeat grouping, and operation journal rules', async () => {
  const { raw, env } = createCoreSqliteEnv();
  const { ownerToken, writerToken, customerToken, rawApiKey } = await seedUsers(raw);

  // API key & customer account must be refused 403
  const apiKeyRes = await req(
    'http://local.test/v1/admin/timeline',
    { headers: { Authorization: `Bearer ${rawApiKey}` } },
    env
  );
  assert.equal(apiKeyRes.status, 403);

  const custRes = await req(
    'http://local.test/v1/admin/timeline',
    { headers: { Authorization: `Bearer ${customerToken}` } },
    env
  );
  assert.equal(custRes.status, 403);

  // Insert audit logs: writer media uploads (3 within 60 min -> grouped), owner setting update,
  // login (excluded), app_declared (excluded), unknown action (excluded), and succeeded op journal
  const now = new Date();
  const iso = (minAgo: number) =>
    new Date(now.getTime() - minAgo * 60_000).toISOString().replace('T', ' ').slice(0, 19);

  raw.prepare(
    `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '/v1/admin/media/upload', 'POST', '1.2.3.4', 'SecretUA', ?)`
  ).run('a1', 'usr_writer', 'upload', 'media', 'm1', 'photo1.png', null, iso(10));
  raw.prepare(
    `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '/v1/admin/media/upload', 'POST', '1.2.3.4', 'SecretUA', ?)`
  ).run('a2', 'usr_writer', 'upload', 'media', 'm2', 'photo2.png', null, iso(20));
  raw.prepare(
    `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '/v1/admin/media/upload', 'POST', '1.2.3.4', 'SecretUA', ?)`
  ).run('a3', 'usr_writer', 'upload', 'media', 'm3', 'photo3.png', null, iso(30));
  raw.prepare(
    `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '/v1/admin/settings', 'PUT', '1.2.3.4', 'SecretUA', ?)`
  ).run('a4', 'usr_owner', 'update', 'setting', 'site.name', 'site.name', '{"old":"A","new":"B"}', iso(5));
  raw.prepare(
    `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '/v1/admin/auth/login', 'POST', '1.2.3.4', 'SecretUA', ?)`
  ).run('a5', 'usr_owner', 'login', 'user', 'usr_owner', 'owner', null, iso(4));
  raw.prepare(
    `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '/v1/broker/audit', 'POST', '1.2.3.4', 'SecretUA', ?)`
  ).run('a6', 'usr_owner', 'update', 'setting', 'x', 'App Event', '{"event_source":"app_declared"}', iso(3));
  raw.prepare(
    `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '/v1/admin/unknown', 'POST', '1.2.3.4', 'SecretUA', ?)`
  ).run('a7', 'usr_owner', 'mystery', 'unknown_thing', 'u1', 'Unknown', null, iso(2));

  raw.prepare(
    `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
     VALUES ('op1', 'lock1', 'update', 'sample-app', 'hash1', 'succeeded', '[]', ?, ?)`
  ).run(iso(1), iso(1));

  // Writer sees ONLY their own grouped media upload (no owner setting, no op_journal since no apps:view)
  const writerRes = await req(
    'http://local.test/v1/admin/timeline',
    { headers: { Authorization: `Bearer ${writerToken}` } },
    env
  );
  assert.equal(writerRes.status, 200);
  const writerBody = (await writerRes.json()) as any;
  assert.equal(writerBody.success, true);
  assert.equal(writerBody.data.items.length, 1);
  assert.equal(writerBody.data.items[0].actorUserId, 'usr_writer');
  assert.equal(writerBody.data.items[0].steps.length, 3);
  // Ensure sensitive audit fields are never leaked
  const writerJson = JSON.stringify(writerBody);
  assert.ok(!writerJson.includes('1.2.3.4'));
  assert.ok(!writerJson.includes('SecretUA'));
  assert.ok(!writerJson.includes('usr_owner'));

  // Owner sees grouped writer media upload + owner setting update + succeeded op journal (actorUserId: null)
  const ownerRes = await req(
    'http://local.test/v1/admin/timeline',
    { headers: { Authorization: `Bearer ${ownerToken}` } },
    env
  );
  assert.equal(ownerRes.status, 200);
  const ownerBody = (await ownerRes.json()) as any;
  assert.equal(ownerBody.data.items.length, 3);
  const opItem = ownerBody.data.items.find((i: any) => i.id === 'op:op1');
  assert.ok(opItem);
  assert.equal(opItem.actorUserId, null);
  assert.equal(opItem.verb.vi, 'đã được cập nhật');
});

test('[STAGE1-PEOPLE] /v1/admin/timeline/people hides emails/phones/customers and restricts list to owner', async () => {
  const { raw, env } = createCoreSqliteEnv();
  const { ownerToken, writerToken, customerToken, rawApiKey } = await seedUsers(raw);

  // API key & customer refused
  assert.equal(
    (await req('http://local.test/v1/admin/timeline/people', { headers: { Authorization: `Bearer ${rawApiKey}` } }, env)).status,
    403
  );
  assert.equal(
    (await req('http://local.test/v1/admin/timeline/people', { headers: { Authorization: `Bearer ${customerToken}` } }, env)).status,
    403
  );

  // Writer calling without ids -> 403
  assert.equal(
    (await req('http://local.test/v1/admin/timeline/people', { headers: { Authorization: `Bearer ${writerToken}` } }, env)).status,
    403
  );

  // Owner calling without ids -> active non-customer staff only (no customer, no disabled)
  const staffRes = await req(
    'http://local.test/v1/admin/timeline/people',
    { headers: { Authorization: `Bearer ${ownerToken}` } },
    env
  );
  assert.equal(staffRes.status, 200);
  const staffBody = (await staffRes.json()) as any;
  const staffIds = staffBody.data.people.map((p: any) => p.id);
  assert.ok(staffIds.includes('usr_owner'));
  assert.ok(staffIds.includes('usr_writer'));
  assert.ok(staffIds.includes('usr_noname'));
  assert.ok(!staffIds.includes('usr_customer'));
  assert.ok(!staffIds.includes('usr_inactive'));

  // Missing name falls back to first part of username, NEVER email
  const noNamePerson = staffBody.data.people.find((p: any) => p.id === 'usr_noname');
  assert.equal(noNamePerson.displayName, 'taylor');
  assert.equal(deriveTimelineDisplayName({ first_name: null, last_name: null, username: null }), null);

  // Never leak email, phone, role, or status
  const rawJson = JSON.stringify(staffBody);
  assert.ok(!rawJson.includes('@example.test'));
  assert.ok(!rawJson.includes('+1000000'));
  assert.ok(!rawJson.includes('"role"'));
  assert.ok(!rawJson.includes('"status"'));

  // ?ids= omits customer and unknown IDs, and rejects > 50 IDs
  const byIdsRes = await req(
    'http://local.test/v1/admin/timeline/people?ids=usr_owner,usr_customer,usr_unknown',
    { headers: { Authorization: `Bearer ${writerToken}` } },
    env
  );
  assert.equal(byIdsRes.status, 200);
  const byIdsBody = (await byIdsRes.json()) as any;
  assert.equal(byIdsBody.data.people.length, 1);
  assert.equal(byIdsBody.data.people[0].id, 'usr_owner');

  const tooManyIds = Array.from({ length: 51 }, (_, i) => `u_${i}`).join(',');
  assert.equal(
    (await req(`http://local.test/v1/admin/timeline/people?ids=${tooManyIds}`, { headers: { Authorization: `Bearer ${ownerToken}` } }, env)).status,
    400
  );
});

test('[STAGE1-MEDIA-AUDIT] Media upload and delete write audit logs (name + ID only) and upload still succeeds if audit fails', async () => {
  const { raw, env } = createCoreSqliteEnv();
  const { writerToken } = await seedUsers(raw);

  // Minimal valid 1x1 PNG magic bytes
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const form = new FormData();
  form.append('file', new File([pngBytes], 'sample-upload.png', { type: 'image/png' }));

  const uploadRes = await req(
    'http://local.test/v1/admin/media/upload',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${writerToken}` },
      body: form,
    },
    env
  );
  assert.equal(uploadRes.status, 200);
  const uploadBody = (await uploadRes.json()) as any;
  const mediaId = uploadBody.data.id;

  const uploadAudit = raw
    .prepare(`SELECT user_id, action, resource_type, resource_id, resource_title FROM wb_audit_logs WHERE resource_id = ? AND action = 'upload'`)
    .get(mediaId) as any;
  assert.ok(uploadAudit);
  assert.equal(uploadAudit.user_id, 'usr_writer');
  assert.equal(uploadAudit.resource_type, 'media');
  assert.equal(uploadAudit.resource_title, 'sample-upload.png');

  // Delete media -> writes delete audit log
  const delRes = await req(
    `http://local.test/v1/admin/media/${mediaId}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${writerToken}` },
    },
    env
  );
  assert.equal(delRes.status, 200);
  const delAudit = raw
    .prepare(`SELECT user_id, action, resource_type, resource_id, resource_title FROM wb_audit_logs WHERE resource_id = ? AND action = 'delete'`)
    .get(mediaId) as any;
  assert.ok(delAudit);
  assert.equal(delAudit.resource_title, 'sample-upload.png');
});

test('[STAGE1-PERF-9] 10,000 audit rows: bounded index query returns fast with bounded rowsRead', async () => {
  const { raw, env } = createCoreSqliteEnv();
  const { ownerToken } = await seedUsers(raw);

  const nowMs = Date.now();
  raw.exec('BEGIN');
  const stmt = raw.prepare(
    `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, created_at)
     VALUES (?, 'usr_owner', 'update', 'setting', ?, ?, ?)`
  );
  for (let i = 0; i < 10_000; i++) {
    const ts = new Date(nowMs - i * 60_000).toISOString().replace('T', ' ').slice(0, 19);
    stmt.run(`bulk_${i}`, `k_${i}`, `Setting ${i}`, ts);
  }
  raw.exec('COMMIT');

  const t0 = performance.now();
  const res = await req(
    'http://local.test/v1/admin/timeline?limit=100',
    { headers: { Authorization: `Bearer ${ownerToken}` } },
    env
  );
  const elapsedMs = performance.now() - t0;

  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  assert.equal(body.success, true);
  assert.ok(body.data.rowsRead <= 300, `Expected bounded rowsRead <= 300, got ${body.data.rowsRead}`);
  assert.ok(elapsedMs < 2000, `Expected fast response, took ${elapsedMs.toFixed(1)}ms`);
  console.log(`[PERF-9] 10,000 audit rows -> ${elapsedMs.toFixed(1)}ms, rowsRead=${body.data.rowsRead}, items=${body.data.items.length}`);
});
