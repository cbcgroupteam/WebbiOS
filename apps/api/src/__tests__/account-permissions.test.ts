/**
 * Account, role, permission, API key, and audit log verification suite.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { sign } from 'hono/jwt';
import app from '../index.ts';
import { hashPassword, sha256Hex } from '../utils/crypto.ts';
import {
  CORE_DEFAULT_PERMISSIONS,
  ensureDefaultRolesAndPermissionsSeeded,
} from '../foundation/account-permissions.ts';

const JWT_SECRET = 'test-account-permissions-jwt-secret-0123456789abcdef';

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

  const env: any = {
    DB: db,
    JWT_SECRET,
    CORE_INSTANCE_ID: 'inst-acct-test-01',
    CORE_ADMIN_ORIGIN: 'https://admin.example.invalid',
  };

  return { raw, db, env };
}

async function createSessionJwt(raw: DatabaseSync, userId: string, sid: string): Promise<string> {
  const nowIso = new Date().toISOString();
  const expIso = new Date(Date.now() + 3600_000).toISOString();
  raw
    .prepare(
      `INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5)`
    )
    .run(sid, userId, `tok_${sid}`, expIso, nowIso);
  return sign(
    {
      sub: userId,
      sid,
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    JWT_SECRET,
    'HS256'
  );
}

async function seedStandardInstance(raw: DatabaseSync, db: any) {
  const nowIso = new Date().toISOString();
  const pwHash = await hashPassword('Password123!');
  raw
    .prepare(`INSERT INTO wb_roles (id, name, slug, description, is_system, created_at) VALUES ('role_owner', 'Owner', 'owner', 'Owner', 1, ?1)`)
    .run(nowIso);
  raw
    .prepare(
      `INSERT INTO wb_users (id, email, password_hash, first_name, last_name, role_id, status, created_at, updated_at)
       VALUES ('usr_owner_1', 'owner1@example.com', ?1, 'Primary', 'Owner', 'role_owner', 'active', ?2, ?2)`
    )
    .run(pwHash, nowIso);

  await ensureDefaultRolesAndPermissionsSeeded(db);

  // Create custom user-manager-only and role-manager-only roles
  const permUsersManage = raw.prepare(`SELECT id FROM wb_permissions WHERE slug = 'users:manage'`).get() as { id: string };
  const permUsersView = raw.prepare(`SELECT id FROM wb_permissions WHERE slug = 'users:view'`).get() as { id: string };
  const permRolesManage = raw.prepare(`SELECT id FROM wb_permissions WHERE slug = 'roles:manage'`).get() as { id: string };
  const permRolesView = raw.prepare(`SELECT id FROM wb_permissions WHERE slug = 'roles:view'`).get() as { id: string };
  const roleAdmin = raw.prepare(`SELECT id FROM wb_roles WHERE slug = 'admin'`).get() as { id: string };

  raw
    .prepare(`INSERT INTO wb_roles (id, name, slug, is_system, created_at) VALUES ('role_umgr', 'User Manager', 'user_manager', 0, ?1)`)
    .run(nowIso);
  raw.prepare(`INSERT INTO wb_role_permissions (role_id, permission_id) VALUES ('role_umgr', ?1), ('role_umgr', ?2)`).run(permUsersView.id, permUsersManage.id);

  raw
    .prepare(`INSERT INTO wb_roles (id, name, slug, is_system, created_at) VALUES ('role_rmgr', 'Role Manager', 'role_manager', 0, ?1)`)
    .run(nowIso);
  raw.prepare(`INSERT INTO wb_role_permissions (role_id, permission_id) VALUES ('role_rmgr', ?1), ('role_rmgr', ?2)`).run(permRolesView.id, permRolesManage.id);

  raw
    .prepare(
      `INSERT INTO wb_users (id, email, password_hash, first_name, last_name, role_id, status, created_at, updated_at)
       VALUES ('usr_admin_1', 'admin@example.com', ?1, 'Site', 'Admin', ?2, 'active', ?3, ?3)`
    )
    .run(pwHash, roleAdmin.id, nowIso);
  raw
    .prepare(
      `INSERT INTO wb_users (id, email, password_hash, first_name, last_name, role_id, status, created_at, updated_at)
       VALUES ('usr_umgr_1', 'umgr@example.com', ?1, 'User', 'Mgr', 'role_umgr', 'active', ?2, ?2)`
    )
    .run(pwHash, nowIso);
  raw
    .prepare(
      `INSERT INTO wb_users (id, email, password_hash, first_name, last_name, role_id, status, created_at, updated_at)
       VALUES ('usr_rmgr_1', 'rmgr@example.com', ?1, 'Role', 'Mgr', 'role_rmgr', 'active', ?2, ?2)`
    )
    .run(pwHash, nowIso);

  const ownerJwt = await createSessionJwt(raw, 'usr_owner_1', 'sid_owner_1');
  const adminJwt = await createSessionJwt(raw, 'usr_admin_1', 'sid_admin_1');
  const umgrJwt = await createSessionJwt(raw, 'usr_umgr_1', 'sid_umgr_1');
  const rmgrJwt = await createSessionJwt(raw, 'usr_rmgr_1', 'sid_rmgr_1');

  return { ownerJwt, adminJwt, umgrJwt, rmgrJwt };
}

function apiReq(env: any, token: string, method: string, p: string, body?: unknown) {
  return app.fetch(
    new Request(`https://api.example.invalid${p}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
    env
  );
}

test('[D1-1] Permission matrix: Owner, Admin, User Manager, Role Manager, and API Key enforce strict account and role boundaries', async () => {
  const { raw, db, env } = createCoreSqliteEnv();
  const { ownerJwt, adminJwt, umgrJwt, rmgrJwt } = await seedStandardInstance(raw, db);

  // User manager cannot reset Owner password, lock Owner, edit Owner, or assign Owner role to self
  const ownerBefore = raw.prepare(`SELECT password_hash, status, role_id FROM wb_users WHERE id = 'usr_owner_1'`).get() as any;

  assert.equal((await apiReq(env, umgrJwt, 'POST', '/v1/admin/users/usr_owner_1/reset-password', { password: 'NewPassword99!' })).status, 403);
  assert.equal((await apiReq(env, umgrJwt, 'PUT', '/v1/admin/users/usr_owner_1/status', { status: 'locked' })).status, 403);
  assert.equal((await apiReq(env, umgrJwt, 'PUT', '/v1/admin/users/usr_owner_1', { firstName: 'Changed', roleId: 'role_umgr' })).status, 403);
  assert.equal((await apiReq(env, umgrJwt, 'PUT', '/v1/admin/users/usr_umgr_1', { firstName: 'User', roleId: 'role_owner' })).status, 403);

  // Admin also cannot modify Owner or grant permissions Admin does not hold
  assert.equal((await apiReq(env, adminJwt, 'POST', '/v1/admin/users/usr_owner_1/reset-password', { password: 'NewPassword99!' })).status, 403);
  assert.equal((await apiReq(env, adminJwt, 'PUT', '/v1/admin/users/usr_admin_1', { roleId: 'role_owner' })).status, 403);
  const rolesManagePerm = raw.prepare(`SELECT id FROM wb_permissions WHERE slug = 'roles:manage'`).get() as { id: string };
  assert.equal(
    (await apiReq(env, adminJwt, 'PUT', '/v1/admin/users/usr_umgr_1', { roleId: 'role_umgr', permissionIds: [rolesManagePerm.id] })).status,
    403
  );

  // Owner data completely unchanged
  const ownerAfter = raw.prepare(`SELECT password_hash, status, role_id FROM wb_users WHERE id = 'usr_owner_1'`).get() as any;
  assert.deepEqual(ownerAfter, ownerBefore);

  // Role manager cannot alter system role slug, clear isSystem, edit owner permissions, create isSystem=true, or grant unheld permissions
  assert.equal((await apiReq(env, rmgrJwt, 'PUT', '/v1/admin/roles/role_owner', { name: 'Renamed', slug: 'not_owner' })).status, 403);
  assert.equal((await apiReq(env, rmgrJwt, 'PUT', '/v1/admin/roles/role_owner', { name: 'Owner', slug: 'owner', isSystem: false })).status, 403);
  assert.equal((await apiReq(env, rmgrJwt, 'PUT', '/v1/admin/roles/role_owner', { name: 'Owner', slug: 'owner', permissionIds: [] })).status, 403);
  assert.equal((await apiReq(env, rmgrJwt, 'DELETE', '/v1/admin/roles/role_owner')).status, 403);
  assert.equal((await apiReq(env, rmgrJwt, 'POST', '/v1/admin/roles', { name: 'FakeSys', slug: 'fake_sys', isSystem: true })).status, 403);
  const settingsEditPerm = raw.prepare(`SELECT id FROM wb_permissions WHERE slug = 'settings:edit'`).get() as { id: string };
  assert.equal(
    (await apiReq(env, rmgrJwt, 'POST', '/v1/admin/roles', { name: 'Escalated', slug: 'escalated', permissionIds: [settingsEditPerm.id] })).status,
    403
  );

  // Owner cannot change owner role slug, edit owner role permissions, or delete system role or role in use
  assert.equal((await apiReq(env, ownerJwt, 'PUT', '/v1/admin/roles/role_owner', { name: 'Owner', slug: 'renamed_owner' })).status, 403);
  assert.equal((await apiReq(env, ownerJwt, 'PUT', '/v1/admin/roles/role_owner', { name: 'Owner', slug: 'owner', permissionIds: [] })).status, 403);
  assert.equal((await apiReq(env, ownerJwt, 'DELETE', '/v1/admin/roles/role_owner')).status, 403);
  const delInUse = await apiReq(env, ownerJwt, 'DELETE', '/v1/admin/roles/role_umgr');
  assert.equal(delInUse.status, 409);
  const delInUseBody = (await delInUse.json()) as any;
  assert.equal(delInUseBody.error_code, 'ROLE_IN_USE');
  assert.equal(delInUseBody.userCount, 1);

  // User search covers both name and email
  const searchByName = await apiReq(env, ownerJwt, 'GET', '/v1/admin/users?search=Primary');
  assert.equal(searchByName.status, 200);
  const searchData = ((await searchByName.json()) as any).data;
  assert.equal(searchData.length, 1);
  assert.equal(searchData[0].email, 'owner1@example.com');
});

test('[D1-2] Concurrent lock of last two Owners leaves at least one active Owner, and self-lock is refused', async () => {
  const { raw, db, env } = createCoreSqliteEnv();
  const { ownerJwt } = await seedStandardInstance(raw, db);

  // Self-lock refused
  assert.equal((await apiReq(env, ownerJwt, 'PUT', '/v1/admin/users/usr_owner_1/status', { status: 'locked' })).status, 400);

  // Add a second Owner
  const createOwner2 = await apiReq(env, ownerJwt, 'POST', '/v1/admin/users', {
    email: 'owner2@example.com',
    firstName: 'Second',
    lastName: 'Owner',
    password: 'StrongPassword2!',
    roleId: 'role_owner',
  });
  assert.equal(createOwner2.status, 200);
  const owner2Id = ((await createOwner2.json()) as any).data.id;
  const owner2Jwt = await createSessionJwt(raw, owner2Id, 'sid_owner_2');

  // Two concurrent requests: Owner 1 locks Owner 2 while Owner 2 locks Owner 1 -> EXACTLY one succeeds, one Owner remains active!
  const [r1, r2] = await Promise.all([
    apiReq(env, ownerJwt, 'PUT', `/v1/admin/users/${owner2Id}/status`, { status: 'locked' }),
    apiReq(env, owner2Jwt, 'PUT', '/v1/admin/users/usr_owner_1/status', { status: 'locked' }),
  ]);
  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.equal(statuses[0], 200, `Expected exactly one lock to succeed, got ${JSON.stringify(statuses)}`);
  assert.ok(
    statuses[1] === 409 || statuses[1] === 401,
    `Expected second concurrent lock to be refused (409 last-owner guard or 401 revoked session), got ${statuses[1]}`
  );

  const activeOwners = raw
    .prepare(
      `SELECT COUNT(*) AS cnt FROM wb_users u JOIN wb_roles r ON u.role_id = r.id WHERE r.slug = 'owner' AND u.status = 'active'`
    )
    .get() as { cnt: number };
  assert.equal(activeOwners.cnt, 1, 'Exactly one active Owner must remain');
});

test('[D1-3] Password reset enforces min 8 chars, revokes all old sessions in the same write, and returns temporary password once', async () => {
  const { raw, db, env } = createCoreSqliteEnv();
  const { ownerJwt, umgrJwt } = await seedStandardInstance(raw, db);

  // Confirm old session works before reset
  assert.equal((await apiReq(env, umgrJwt, 'GET', '/v1/admin/users')).status, 200);

  // Short password refused
  assert.equal((await apiReq(env, ownerJwt, 'POST', '/v1/admin/users/usr_umgr_1/reset-password', { password: 'short' })).status, 400);

  // Valid reset revokes old sessions in same write and returns temporaryPassword
  const resetRes = await apiReq(env, ownerJwt, 'POST', '/v1/admin/users/usr_umgr_1/reset-password', {});
  assert.equal(resetRes.status, 200);
  const resetBody = (await resetRes.json()) as any;
  assert.ok(typeof resetBody.data?.temporaryPassword === 'string' && resetBody.data.temporaryPassword.length >= 8);

  // Old session is immediately refused on its very next call
  assert.equal((await apiReq(env, umgrJwt, 'GET', '/v1/admin/users')).status, 401);
});

test('[D1-4] API Key scope enforcement, wildcard denial, secretHash omission, and revocation', async () => {
  const { raw, db, env } = createCoreSqliteEnv();
  const { ownerJwt, umgrJwt } = await seedStandardInstance(raw, db);

  // Wildcard scope forbidden
  assert.equal(
    (await apiReq(env, ownerJwt, 'POST', '/v1/admin/api-keys', { name: 'Bad Wildcard', scopes: ['*'] })).status,
    400
  );
  // Empty scope forbidden
  assert.equal(
    (await apiReq(env, ownerJwt, 'POST', '/v1/admin/api-keys', { name: 'Empty', scopes: [] })).status,
    400
  );

  // Create API key with media:view only
  const createRes = await apiReq(env, ownerJwt, 'POST', '/v1/admin/api-keys', {
    name: 'Media Reader',
    scopes: ['media:view'],
  });
  assert.equal(createRes.status, 200);
  const created = ((await createRes.json()) as any).data;
  assert.ok(typeof created.rawSecret === 'string' && created.rawSecret.startsWith('wb_sk_'));
  assert.equal(created.createdBy, 'usr_owner_1');
  assert.equal(created.secretHash, undefined);

  // List omits secretHash
  const listRes = await apiReq(env, ownerJwt, 'GET', '/v1/admin/api-keys');
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as any;
  assert.equal(listBody.data.length, 1);
  assert.equal('secretHash' in listBody.data[0], false);

  // API key can read media, cannot access users/roles/audit
  assert.equal((await apiReq(env, created.rawSecret, 'GET', '/v1/admin/media')).status, 200);
  assert.equal((await apiReq(env, created.rawSecret, 'GET', '/v1/admin/users')).status, 403);
  assert.equal((await apiReq(env, created.rawSecret, 'GET', '/v1/admin/roles')).status, 403);
  assert.equal((await apiReq(env, created.rawSecret, 'GET', '/v1/admin/audit-logs')).status, 403);

  // Revoke API key -> immediately refused 401
  assert.equal((await apiReq(env, ownerJwt, 'POST', `/v1/admin/api-keys/${created.id}/revoke`)).status, 200);
  assert.equal((await apiReq(env, created.rawSecret, 'GET', '/v1/admin/media')).status, 401);

  // Unrelated: user without api_keys:manage cannot create API key
  assert.equal(
    (await apiReq(env, umgrJwt, 'POST', '/v1/admin/api-keys', { name: 'Denied', scopes: ['users:view'] })).status,
    403
  );
});

test('[D1-5] Audit log records accurate actor for users, roles, permissions, and API keys, and reports accurate total', async () => {
  const { raw, db, env } = createCoreSqliteEnv();
  const { ownerJwt } = await seedStandardInstance(raw, db);

  // Perform actions across user, role, permission, and API key
  await apiReq(env, ownerJwt, 'POST', '/v1/admin/roles', { name: 'Reviewer', slug: 'reviewer', permissionIds: [] });
  await apiReq(env, ownerJwt, 'POST', '/v1/admin/permissions', { slug: 'custom:read', name: 'Custom Read' });
  await apiReq(env, ownerJwt, 'POST', '/v1/admin/api-keys', { name: 'Audit Test Key', scopes: ['dashboard:view'] });

  const auditRes = await apiReq(env, ownerJwt, 'GET', '/v1/admin/audit-logs');
  assert.equal(auditRes.status, 200);
  const auditBody = (await auditRes.json()) as any;
  assert.equal(auditBody.meta.total, auditBody.data.length);
  assert.ok(auditBody.meta.total >= 3);
  for (const entry of auditBody.data) {
    assert.equal(entry.userId, 'usr_owner_1');
    assert.equal(entry.userEmail, 'owner1@example.com');
  }
  const types = new Set(auditBody.data.map((e: any) => e.resourceType));
  assert.ok(types.has('role'));
  assert.ok(types.has('permission'));
  assert.ok(types.has('api_key'));
});

test('[D1-6] Default roles & permissions seeding on new setup and existing rc.13 DB preserves custom rows and guarantees first user is Owner', async () => {
  // Case A: Fresh install with pre-existing 'admin' role -> setup MUST still create 'owner' role and assign first user as 'owner'
  {
    const { raw, env } = createCoreSqliteEnv();
    const bootstrapToken = 'bootstrap-token-d1-test-1234567890';
    env.OWNER_BOOTSTRAP_TOKEN_HASH = await sha256Hex(bootstrapToken);
    env.OWNER_BOOTSTRAP_EXPIRES_AT = new Date(Date.now() + 3600_000).toISOString();
    raw
      .prepare(`INSERT INTO wb_roles (id, name, slug, description, is_system, created_at) VALUES ('pre_admin', 'Custom Admin', 'admin', 'Preexisting', 1, '2026-01-01T00:00:00.000Z')`)
      .run();

    const setupRes = await app.fetch(
      new Request('https://api.example.invalid/v1/public/bootstrap-owner', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://admin.example.invalid',
          'X-Bootstrap-Token': bootstrapToken,
        },
        body: JSON.stringify({
          bootstrapToken,
          email: 'founder@example.com',
          password: 'FounderPassword123!',
          firstName: 'Founder',
          lastName: 'One',
        }),
      }),
      env
    );
    assert.equal(setupRes.status, 201);

    const firstUser = raw
      .prepare(`SELECT u.email, r.slug AS role_slug FROM wb_users u JOIN wb_roles r ON u.role_id = r.id LIMIT 1`)
      .get() as { email: string; role_slug: string };
    assert.equal(firstUser.email, 'founder@example.com');
    assert.equal(firstUser.role_slug, 'owner', 'First user MUST always receive the owner role');

    // Existing 'admin' role preserved untouched
    const adminRole = raw.prepare(`SELECT name FROM wb_roles WHERE slug = 'admin'`).get() as { name: string };
    assert.equal(adminRole.name, 'Custom Admin');

    // All 18 Core permissions + editor & staff roles seeded
    const permCnt = (raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_permissions`).get() as { cnt: number }).cnt;
    assert.equal(permCnt, CORE_DEFAULT_PERMISSIONS.length);
    assert.ok(raw.prepare(`SELECT id FROM wb_roles WHERE slug = 'editor'`).get());
    assert.ok(raw.prepare(`SELECT id FROM wb_roles WHERE slug = 'staff'`).get());
  }

  // Case B: Update from rc.13 with only owner role + concurrent seeding calls -> 0 duplicates, deleted role stays deleted
  {
    const { raw, db } = createCoreSqliteEnv();
    const nowIso = new Date().toISOString();
    raw.prepare(`INSERT INTO wb_roles (id, name, slug, is_system, created_at) VALUES ('r_own', 'Owner', 'owner', 1, ?1)`).run(nowIso);
    raw
      .prepare(
        `INSERT INTO wb_users (id, email, password_hash, first_name, last_name, role_id, status, created_at, updated_at)
         VALUES ('u_own', 'o@example.com', 'h', 'O', 'W', 'r_own', 'active', ?1, ?1)`
      )
      .run(nowIso);

    await Promise.all([
      ensureDefaultRolesAndPermissionsSeeded(db),
      ensureDefaultRolesAndPermissionsSeeded(db),
    ]);
    assert.equal((raw.prepare(`SELECT COUNT(*) AS cnt FROM wb_permissions`).get() as { cnt: number }).cnt, CORE_DEFAULT_PERMISSIONS.length);

    // Owner deletes 'staff' role -> subsequent seeding call MUST NOT recreate it
    raw.prepare(`DELETE FROM wb_role_permissions WHERE role_id IN (SELECT id FROM wb_roles WHERE slug = 'staff')`).run();
    raw.prepare(`DELETE FROM wb_roles WHERE slug = 'staff'`).run();
    await ensureDefaultRolesAndPermissionsSeeded(db);
    assert.equal(raw.prepare(`SELECT id FROM wb_roles WHERE slug = 'staff'`).get(), undefined);
  }
});
