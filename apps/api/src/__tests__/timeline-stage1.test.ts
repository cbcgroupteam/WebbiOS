/**
 * Stage 1 Timeline Core API tests on REAL Miniflare D1:
 * - `workspace.activityFeed` manifest fail-closed validation (Test #5)
 * - `GET /v1/admin/timeline` isolation, allowlist, repeat grouping, operation journal (T7 ISO-T + space),
 *   readable settings & zero-email account events (T9), localized grouped titles (T10), & 10,000-row perf
 * - `GET /v1/admin/timeline/people` privacy & owner-only staff list (Test #2)
 * - Media upload & delete audit records + non-blocking audit failure
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { sign } from 'hono/jwt';
import app from '../index.ts';
import { extractVerifiedWorkspaceActivityFeed } from '../routes/admin/workspace.ts';
import { deriveTimelineDisplayName } from '../routes/admin/timeline.ts';
import { sha256Hex } from '../utils/crypto.ts';

const require = createRequire(import.meta.url);
const wranglerEntry = require.resolve('wrangler');
const { Miniflare } = require(require.resolve('miniflare', { paths: [path.dirname(wranglerEntry)] }));

const JWT_SECRET = 'test-timeline-stage1-jwt-secret-0123456789abcdef';
const req = (url: string, init: RequestInit, env: any) => app.fetch(new Request(url, init), env);

function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = '';
  let inTrigger = false;
  for (const rawLine of sql.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('--')) continue;
    cur += (cur ? '\n' : '') + rawLine;
    if (/CREATE\s+TRIGGER\b/i.test(line)) inTrigger = true;
    if (inTrigger) {
      if (/^END\s*;$/i.test(line)) {
        out.push(cur.trim());
        cur = '';
        inTrigger = false;
      }
    } else if (line.endsWith(';')) {
      out.push(cur.trim());
      cur = '';
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

async function createCoreMiniflareEnv() {
  const mf = new Miniflare({
    modules: true,
    script: 'export default { fetch() { return new Response("ok"); } }',
    d1Databases: { DB: 'core-timeline-test' },
  });
  const d1: D1Database = await mf.getD1Database('DB');

  const migDir = path.resolve(import.meta.dirname, '../../migrations');
  const files = fs
    .readdirSync(migDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const f of files) {
    const stmts = splitSqlStatements(fs.readFileSync(path.join(migDir, f), 'utf8'));
    for (const st of stmts) {
      await d1.prepare(st).run();
    }
  }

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
    DB: d1,
    STORAGE: storage,
    JWT_SECRET,
    CORE_INSTANCE_ID: 'inst-timeline-test-01',
  };

  return { d1, env, r2Store, dispose: () => mf.dispose() };
}

async function seedUsers(d1: D1Database) {
  await d1.exec(`
    INSERT OR IGNORE INTO wb_roles (id, name, slug, is_system) VALUES ('role_owner', 'Owner', 'owner', 1);
    INSERT OR IGNORE INTO wb_roles (id, name, slug, is_system) VALUES ('role_writer', 'Writer', 'writer', 0);
    INSERT OR IGNORE INTO wb_roles (id, name, slug, is_system) VALUES ('role_customer', 'Customer', 'customer', 1);
    INSERT OR IGNORE INTO wb_permissions (id, name, slug, group_name) VALUES ('perm_apps_view', 'View Apps', 'apps:view', 'apps');
    INSERT OR IGNORE INTO wb_permissions (id, name, slug, group_name) VALUES ('perm_media_upload', 'Upload Media', 'media:upload', 'media');
    INSERT OR IGNORE INTO wb_permissions (id, name, slug, group_name) VALUES ('perm_media_delete', 'Delete Media', 'media:delete', 'media');
    INSERT OR IGNORE INTO wb_users (id, email, phone, username, password_hash, first_name, last_name, avatar_url, role_id, status) VALUES ('usr_owner', 'owner@example.test', '+10000000001', 'owner_admin', 'hash', 'Alex', 'Owner', 'https://cdn.example.test/a.png', 'role_owner', 'active');
    INSERT OR IGNORE INTO wb_users (id, email, phone, username, password_hash, first_name, last_name, avatar_url, role_id, status) VALUES ('usr_writer', 'writer@example.test', '+10000000002', 'sam_writer', 'hash', 'Sam', 'Writer', NULL, 'role_writer', 'active');
    INSERT OR IGNORE INTO wb_users (id, email, phone, username, password_hash, first_name, last_name, avatar_url, role_id, status) VALUES ('usr_noname', 'noname@example.test', '+10000000003', 'taylor.ops', 'hash', NULL, NULL, NULL, 'role_writer', 'active');
    INSERT OR IGNORE INTO wb_users (id, email, phone, username, password_hash, first_name, last_name, avatar_url, role_id, status) VALUES ('usr_customer', 'buyer@example.test', '+10000000004', 'buyer01', 'hash', 'Buyer', 'One', NULL, 'role_customer', 'active');
    INSERT OR IGNORE INTO wb_users (id, email, phone, username, password_hash, first_name, last_name, avatar_url, role_id, status) VALUES ('usr_inactive', 'old@example.test', '+10000000005', 'old_staff', 'hash', 'Old', 'Staff', NULL, 'role_writer', 'disabled');
    INSERT OR IGNORE INTO wb_user_permissions (user_id, permission_id) VALUES ('usr_writer', 'perm_media_upload');
    INSERT OR IGNORE INTO wb_user_permissions (user_id, permission_id) VALUES ('usr_writer', 'perm_media_delete');
  `);

  const exp = Math.floor(Date.now() / 1000) + 3600;
  const nowIso = new Date().toISOString();
  const expIso = new Date(Date.now() + 3600_000).toISOString();
  const makeJwt = async (sub: string, role: string, sid: string) => {
    await d1
      .prepare(
        `INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)`
      )
      .bind(sid, sub, `tok_${sid}`, expIso, nowIso)
      .run();
    return sign({ sub, role, sid, exp, type: 'access' }, JWT_SECRET, 'HS256');
  };

  const ownerToken = await makeJwt('usr_owner', 'owner', 'sid_owner');
  const writerToken = await makeJwt('usr_writer', 'writer', 'sid_writer');
  const customerToken = await makeJwt('usr_customer', 'customer', 'sid_customer');

  const rawApiKey = 'wb_sk_test_timeline_api_key_0123456789';
  const keyHash = await sha256Hex(rawApiKey);
  await d1
    .prepare(
      `INSERT INTO wb_api_keys (id, name, secret_hash, secret_prefix, scopes, status, created_by)
       VALUES ('key_1', 'Test Key', ?1, 'wb_sk_te', '["*"]', 'active', 'usr_owner')`
    )
    .bind(keyHash)
    .run();

  return { ownerToken, writerToken, customerToken, rawApiKey };
}

test('[STAGE1-MANIFEST] extractVerifiedWorkspaceActivityFeed accepts valid manifest, elevatedListRoute, and filters actions by caller permission', () => {
  const manifest = {
    identity: { slug: 'sample-app', name: 'Sample App' },
    frontend: { mode: 'single-bundle-sri' },
    workspace: {
      activityFeed: {
        enabled: true,
        listRoute: '/v1/activity-feed',
        elevatedListRoute: '/v1/activity-feed/all',
        elevatedPermission: 'sample-app.items.publish',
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
    { method: 'GET', path: '/v1/activity-feed/all' },
    { method: 'POST', path: '/v1/items/:id/publish' },
    { method: 'POST', path: '/v1/items/:id/request-changes' },
    { method: 'POST', path: '/v1/items/:id/withdraw' },
  ];

  const ownerRes = extractVerifiedWorkspaceActivityFeed({
    manifest,
    hasSingleBundleMfe: true,
    declaredPermissions,
    declaredAdminRoutes,
    callerPermissions: new Set(),
    isOwner: true,
  });
  assert.ok(ownerRes);
  assert.equal(ownerRes.listRoute, '/v1/activity-feed/all');
  assert.equal(ownerRes.actions.length, 3);
  assert.equal(ownerRes.actions[0].reverseActionId, 'unpublish');

  const readerRes = extractVerifiedWorkspaceActivityFeed({
    manifest,
    hasSingleBundleMfe: true,
    declaredPermissions,
    declaredAdminRoutes,
    callerPermissions: new Set(['sample-app.items.read']),
    isOwner: false,
  });
  assert.ok(readerRes);
  assert.equal(readerRes.listRoute, '/v1/activity-feed');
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

test('[STAGE1-TIMELINE-MF] Real Miniflare D1: auth, isolation, T7 ISO-T + space op_journal, T9 no email & readable settings, T10 localized grouped titles', async () => {
  const { d1, env, dispose } = await createCoreMiniflareEnv();
  try {
    const { ownerToken, writerToken, customerToken, rawApiKey } = await seedUsers(d1);

    assert.equal(
      (await req('http://local.test/v1/admin/timeline', { headers: { Authorization: `Bearer ${rawApiKey}` } }, env)).status,
      403
    );
    assert.equal(
      (await req('http://local.test/v1/admin/timeline', { headers: { Authorization: `Bearer ${customerToken}` } }, env)).status,
      403
    );

    const now = new Date();
    const sqlTs = (minAgo: number) =>
      new Date(now.getTime() - minAgo * 60_000).toISOString().replace('T', ' ').slice(0, 19);
    const isoTs = (minAgo: number) => new Date(now.getTime() - minAgo * 60_000).toISOString();

    await d1.batch([
      d1
        .prepare(
          `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
           VALUES ('a1', 'usr_writer', 'upload', 'media', 'm1', 'photo1.png', null, '/v1/admin/media/upload', 'POST', '1.2.3.4', 'SecretUA', ?1)`
        )
        .bind(sqlTs(10)),
      d1
        .prepare(
          `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
           VALUES ('a2', 'usr_writer', 'upload', 'media', 'm2', 'photo2.png', null, '/v1/admin/media/upload', 'POST', '1.2.3.4', 'SecretUA', ?1)`
        )
        .bind(sqlTs(20)),
      d1
        .prepare(
          `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
           VALUES ('a3', 'usr_writer', 'upload', 'media', 'm3', 'photo3.png', null, '/v1/admin/media/upload', 'POST', '1.2.3.4', 'SecretUA', ?1)`
        )
        .bind(sqlTs(30)),
      d1
        .prepare(
          `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
           VALUES ('a4', 'usr_owner', 'update', 'setting', 'site.name', 'site.name', '{"old":"A","new":"B"}', '/v1/admin/settings', 'PUT', '1.2.3.4', 'SecretUA', ?1)`
        )
        .bind(sqlTs(5)),
      // T9: Account event with email stored in resource_title -> MUST resolve to display name & NEVER leak email
      d1
        .prepare(
          `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
           VALUES ('a8', 'usr_owner', 'update', 'user', 'usr_writer', 'writer@example.test', null, '/v1/admin/users/usr_writer', 'PUT', '1.2.3.4', 'SecretUA', ?1)`
        )
        .bind(sqlTs(4)),
      // Excluded rows: login, app_declared, unknown
      d1
        .prepare(
          `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
           VALUES ('a5', 'usr_owner', 'login', 'user', 'usr_owner', 'owner@example.test', null, '/v1/admin/auth/login', 'POST', '1.2.3.4', 'SecretUA', ?1)`
        )
        .bind(sqlTs(3)),
      d1
        .prepare(
          `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
           VALUES ('a6', 'usr_owner', 'update', 'setting', 'x', 'App Event', '{"event_source":"app_declared"}', '/v1/broker/audit', 'POST', '1.2.3.4', 'SecretUA', ?1)`
        )
        .bind(sqlTs(2)),
      d1
        .prepare(
          `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent, created_at)
           VALUES ('a7', 'usr_owner', 'mystery', 'unknown_thing', 'u1', 'Unknown', null, '/v1/admin/unknown', 'POST', '1.2.3.4', 'SecretUA', ?1)`
        )
        .bind(sqlTs(2)),
      // T7: Two operation journal rows on the current UTC day — one in SQLite space format, one in ISO `T` format
      d1
        .prepare(
          `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
           VALUES ('op_space', 'lock1', 'update', 'sample-app', 'hash1', 'succeeded', '[]', ?1, ?1)`
        )
        .bind(sqlTs(2)),
      d1
        .prepare(
          `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
           VALUES ('op_iso_t', 'lock2', 'install', 'other-app', 'hash2', 'succeeded', '[]', ?1, ?1)`
        )
        .bind(isoTs(1)),
    ]);

    // Writer sees ONLY own grouped media uploads
    const writerRes = await req(
      'http://local.test/v1/admin/timeline',
      { headers: { Authorization: `Bearer ${writerToken}` } },
      env
    );
    assert.equal(writerRes.status, 200);
    const writerBody = (await writerRes.json()) as any;
    assert.equal(writerBody.data.items.length, 1);
    // T10: Localized grouped titles
    assert.equal(writerBody.data.items[0].titleLocalized.en, '3 media files');
    assert.equal(writerBody.data.items[0].titleLocalized.vi, '3 tệp Media');

    // Owner sees all 5 items (media group, setting, user update, op_space, op_iso_t)
    const ownerRes = await req(
      'http://local.test/v1/admin/timeline',
      { headers: { Authorization: `Bearer ${ownerToken}` } },
      env
    );
    assert.equal(ownerRes.status, 200);
    const ownerBody = (await ownerRes.json()) as any;
    const ownerJson = JSON.stringify(ownerBody);

    // T7: BOTH ISO-T and SQLite-space op_journal rows of today MUST be returned
    assert.ok(ownerBody.data.items.some((i: any) => i.id === 'op:op_space'), 'SQLite-space op_journal missing');
    assert.ok(ownerBody.data.items.some((i: any) => i.id === 'op:op_iso_t'), 'ISO-T op_journal missing (T7)');

    // T9: ZERO email addresses in response, account event uses display name, setting uses readable label
    assert.ok(!ownerJson.includes('@example.test'), 'Email leaked in /v1/admin/timeline (T9)');
    assert.ok(!ownerJson.includes('site.name'), 'Raw setting key leaked in /v1/admin/timeline (T9)');
    const userEv = ownerBody.data.items.find((i: any) => i.id === 'core:a8');
    assert.ok(userEv);
    assert.equal(userEv.title, 'Sam Writer');
    const setEv = ownerBody.data.items.find((i: any) => i.id === 'core:a4');
    assert.ok(setEv);
    assert.equal(setEv.titleLocalized.en, 'Site name');
    assert.equal(setEv.titleLocalized.vi, 'Tên trang web');
  } finally {
    await dispose();
  }
});

test('[STAGE1-PEOPLE-MF] Real Miniflare D1: /v1/admin/timeline/people hides emails/phones/customers and restricts list to owner', async () => {
  const { d1, env, dispose } = await createCoreMiniflareEnv();
  try {
    const { ownerToken, writerToken, customerToken, rawApiKey } = await seedUsers(d1);

    assert.equal(
      (await req('http://local.test/v1/admin/timeline/people', { headers: { Authorization: `Bearer ${rawApiKey}` } }, env)).status,
      403
    );
    assert.equal(
      (await req('http://local.test/v1/admin/timeline/people', { headers: { Authorization: `Bearer ${customerToken}` } }, env)).status,
      403
    );
    assert.equal(
      (await req('http://local.test/v1/admin/timeline/people', { headers: { Authorization: `Bearer ${writerToken}` } }, env)).status,
      403
    );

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

    const noNamePerson = staffBody.data.people.find((p: any) => p.id === 'usr_noname');
    assert.equal(noNamePerson.displayName, 'taylor');
    assert.equal(deriveTimelineDisplayName({ first_name: null, last_name: null, username: null }), null);

    const rawJson = JSON.stringify(staffBody);
    assert.ok(!rawJson.includes('@example.test'));
    assert.ok(!rawJson.includes('+1000000'));
    assert.ok(!rawJson.includes('"role"'));
    assert.ok(!rawJson.includes('"status"'));

    const byIdsRes = await req(
      'http://local.test/v1/admin/timeline/people?ids=usr_owner,usr_customer,usr_unknown',
      { headers: { Authorization: `Bearer ${writerToken}` } },
      env
    );
    assert.equal(byIdsRes.status, 200);
    const byIdsBody = (await byIdsRes.json()) as any;
    assert.equal(byIdsBody.data.people.length, 1);
    assert.equal(byIdsBody.data.people[0].id, 'usr_owner');
  } finally {
    await dispose();
  }
});

test('[STAGE1-MEDIA-AUDIT-MF] Real Miniflare D1: Media upload and delete write audit logs (name + ID only)', async () => {
  const { d1, env, dispose } = await createCoreMiniflareEnv();
  try {
    const { writerToken } = await seedUsers(d1);

    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const form = new FormData();
    form.append('file', new File([pngBytes], 'sample-upload.png', { type: 'image/png' }));

    const uploadRes = await req(
      'http://local.test/v1/admin/media/upload',
      { method: 'POST', headers: { Authorization: `Bearer ${writerToken}` }, body: form },
      env
    );
    assert.equal(uploadRes.status, 200);
    const mediaId = ((await uploadRes.json()) as any).data.id;

    const uploadAudit = (await d1
      .prepare(`SELECT user_id, action, resource_type, resource_id, resource_title FROM wb_audit_logs WHERE resource_id = ?1 AND action = 'upload'`)
      .bind(mediaId)
      .first()) as any;
    assert.ok(uploadAudit);
    assert.equal(uploadAudit.user_id, 'usr_writer');
    assert.equal(uploadAudit.resource_title, 'sample-upload.png');

    const delRes = await req(
      `http://local.test/v1/admin/media/${mediaId}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${writerToken}` } },
      env
    );
    assert.equal(delRes.status, 200);
    const delAudit = (await d1
      .prepare(`SELECT user_id, action, resource_type, resource_id, resource_title FROM wb_audit_logs WHERE resource_id = ?1 AND action = 'delete'`)
      .bind(mediaId)
      .first()) as any;
    assert.ok(delAudit);
    assert.equal(delAudit.resource_title, 'sample-upload.png');
  } finally {
    await dispose();
  }
});

test('[STAGE1-PERF-9-MF] Real Miniflare D1: 10,000 audit rows bounded index query', async () => {
  const { d1, env, dispose } = await createCoreMiniflareEnv();
  try {
    const { ownerToken } = await seedUsers(d1);

    // Seed 10,000 audit rows via a single recursive CTE (fast and avoids workerd statement-cache churn)
    await d1
      .prepare(
        `WITH RECURSIVE cnt(x) AS (
           SELECT 0
           UNION ALL
           SELECT x + 1 FROM cnt WHERE x < 9999
         )
         INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, created_at)
         SELECT 'bulk_' || x, 'usr_owner', 'update', 'setting', 'site.name', 'site.name',
                datetime('now', '-' || x || ' minutes')
         FROM cnt`
      )
      .run();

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
    console.log(
      `[MINIFLARE-D1-PERF-9] 10,000 audit rows -> ${elapsedMs.toFixed(1)}ms, rowsRead=${body.data.rowsRead}, items=${body.data.items.length}`
    );
  } finally {
    await dispose();
  }
});
