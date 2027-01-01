import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import workspaceApp, { classifyWorkspaceActionRisk } from '../routes/admin/workspace';
import permissionsApp from '../routes/admin/permissions';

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

test('[G11] Permission upsert keeps id/slug/grants, hides dropped permissions without deleting/revoking, handles invalid legacy JSON translations, and is idempotent on repeat', async () => {
  const { db, sqlite } = createSqliteD1();

  // Seed existing role + permission + grant + a legacy dropped permission with invalid JSON in `translations`
  sqlite.exec(`
    INSERT INTO wb_roles (id, name, slug) VALUES ('r_ed', 'Editor', 'editor');
    INSERT INTO wb_permissions (id, name, slug, group_name, description, sort_order, translations)
    VALUES ('perm_old_id_keep', 'demo.items.read', 'demo.items.read', 'demo', 'Old desc', 0, '{}'),
           ('perm_legacy_drop', 'demo.legacy.old', 'demo.legacy.old', 'demo', 'Legacy', 0, 'NOT-VALID-JSON');
    INSERT INTO wb_role_permissions (role_id, permission_id) VALUES ('r_ed', 'perm_old_id_keep'), ('r_ed', 'perm_legacy_drop');
  `);

  const runSync = async () => {
    const translationsJson = JSON.stringify({
      declared: true,
      names: { vi: 'Xem mục', en: 'Read items' },
      descriptions: { vi: 'Xem danh sách mục.', en: 'Read items list.' },
      audience: 'person',
    });
    await db.batch([
      db
        .prepare(
          `INSERT INTO wb_permissions (id, name, slug, group_name, description, sort_order, translations)
           SELECT ?, ?, ?, ?, ?, 0, ?
           ON CONFLICT(slug) DO UPDATE
           SET name = excluded.name,
               description = excluded.description,
               translations = excluded.translations
           WHERE wb_permissions.group_name = excluded.group_name`
        )
        .bind('perm_demo_demo.items.read', 'Read items', 'demo.items.read', 'demo', 'Read items list.', translationsJson),
      db
        .prepare(
          `UPDATE wb_permissions
           SET translations = json_set(CASE WHEN json_valid(translations) THEN translations ELSE '{}' END, '$.declared', json('false'))
           WHERE group_name = ? AND slug NOT IN (?)`
        )
        .bind('demo', 'demo.items.read'),
    ]);
  };

  // Run twice to prove idempotency & zero duplicates
  await runSync();
  await runSync();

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
  sqlite.exec(`INSERT INTO wb_roles (id, name, slug) VALUES ('r_own', 'Owner', 'owner'); INSERT INTO wb_users (id, status, role_id) VALUES ('u_owner', 'active', 'r_own');`);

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
