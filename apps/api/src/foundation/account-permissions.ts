import type { Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { ulid } from 'ulid';
import {
  wbPermissions,
  wbRolePermissions,
  wbRoles,
  wbUserPermissions,
  wbUsers,
} from '@webbios/db/src/schema';
import { getDb } from '../db';

export interface CorePermissionSeed {
  readonly slug: string;
  readonly name: string;
  readonly groupName: string;
  readonly description: string;
}

/**
 * Exact set of permission slugs checked by Core API routes, with EN & VI labels.
 */
export const CORE_DEFAULT_PERMISSIONS: readonly CorePermissionSeed[] = Object.freeze([
  { slug: 'dashboard:view', name: 'View dashboard', groupName: 'dashboard', description: 'Xem bảng điều khiển | View dashboard' },
  { slug: 'users:view', name: 'View users', groupName: 'users', description: 'Xem danh sách tài khoản | View user accounts' },
  { slug: 'users:manage', name: 'Manage users', groupName: 'users', description: 'Thêm, sửa, khóa tài khoản | Create, edit, and lock user accounts' },
  { slug: 'roles:view', name: 'View roles', groupName: 'roles', description: 'Xem vai trò | View roles' },
  { slug: 'roles:manage', name: 'Manage roles', groupName: 'roles', description: 'Thêm, sửa, xóa vai trò | Create, edit, and delete roles' },
  { slug: 'permissions:view', name: 'View permissions', groupName: 'permissions', description: 'Xem danh sách quyền | View permission list' },
  { slug: 'permissions:manage', name: 'Manage permissions', groupName: 'permissions', description: 'Quản lý danh sách quyền | Manage permission definitions' },
  { slug: 'api_keys:view', name: 'View API keys', groupName: 'api_keys', description: 'Xem khóa API | View API keys' },
  { slug: 'api_keys:manage', name: 'Manage API keys', groupName: 'api_keys', description: 'Tạo và thu hồi khóa API | Create and revoke API keys' },
  { slug: 'audit:view', name: 'View audit log', groupName: 'audit', description: 'Xem nhật ký hoạt động | View activity audit log' },
  { slug: 'apps:view', name: 'View apps', groupName: 'apps', description: 'Xem ứng dụng | View installed apps and App Store' },
  { slug: 'apps:manage', name: 'Manage apps', groupName: 'apps', description: 'Cài đặt, cập nhật, tắt và gỡ ứng dụng | Install, update, disable, and remove apps' },
  { slug: 'media:view', name: 'View media', groupName: 'media', description: 'Xem thư viện tệp | View media library' },
  { slug: 'media:upload', name: 'Upload media', groupName: 'media', description: 'Tải tệp lên thư viện | Upload files to media library' },
  { slug: 'media:delete', name: 'Delete media', groupName: 'media', description: 'Xóa tệp khỏi thư viện | Delete files from media library' },
  { slug: 'menus:manage', name: 'Manage menus', groupName: 'menus', description: 'Quản lý thanh điều hướng | Manage navigation menus' },
  { slug: 'settings:view', name: 'View settings', groupName: 'settings', description: 'Xem cài đặt hệ thống | View system settings' },
  { slug: 'settings:edit', name: 'Edit settings', groupName: 'settings', description: 'Thay đổi cài đặt và cập nhật hệ thống | Edit system settings and run updates' },
]);

const DEFAULT_ROLE_SEEDS: ReadonlyArray<{
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly isSystem: boolean;
  readonly permissionSlugs: readonly string[];
}> = Object.freeze([
  {
    slug: 'admin',
    name: 'Administrator',
    description: 'Quản trị viên hệ thống | System administrator',
    isSystem: true,
    permissionSlugs: CORE_DEFAULT_PERMISSIONS.map((p) => p.slug).filter(
      (s) => s !== 'roles:manage' && s !== 'permissions:manage'
    ),
  },
  {
    slug: 'editor',
    name: 'Editor',
    description: 'Biên tập viên | Content editor',
    isSystem: false,
    permissionSlugs: ['dashboard:view', 'media:view', 'media:upload', 'apps:view'],
  },
  {
    slug: 'staff',
    name: 'Staff',
    description: 'Nhân viên | Staff member',
    isSystem: false,
    permissionSlugs: ['dashboard:view', 'media:view'],
  },
]);

export const DEFAULT_RBAC_SEED_MARKER_KEY = 'system.default_rbac_seeded_v1';

/**
 * Seeds default Core permissions and default roles (`admin`, `editor`, `staff`) once in a single
 * atomic D1 batch, strictly after both the `owner` role and the first user already exist.
 * Matches by slug so existing rows are untouched and later owner edits/deletions are never overwritten.
 */
export async function ensureDefaultRolesAndPermissionsSeeded(d1: D1Database): Promise<{ seeded: boolean }> {
  const existingMarker = (await d1
    .prepare(`SELECT value FROM wb_settings WHERE key = ?1 LIMIT 1`)
    .bind(DEFAULT_RBAC_SEED_MARKER_KEY)
    .first()) as { value?: string } | null;
  if (existingMarker?.value) {
    return { seeded: false };
  }

  const readiness = (await d1
    .prepare(
      `SELECT
        (SELECT COUNT(*) FROM wb_roles WHERE slug = 'owner') AS owner_role_cnt,
        (SELECT COUNT(*) FROM wb_users) AS user_cnt`
    )
    .first()) as { owner_role_cnt?: number; user_cnt?: number } | null;
  if (Number(readiness?.owner_role_cnt ?? 0) < 1 || Number(readiness?.user_cnt ?? 0) < 1) {
    return { seeded: false };
  }

  const nowIso = new Date().toISOString();
  const markerNonce = JSON.stringify({ seededAt: nowIso, nonce: ulid() });
  const stmts: D1PreparedStatement[] = [];

  // 1. Atomic one-time marker gate
  stmts.push(
    d1
      .prepare(
        `INSERT OR IGNORE INTO wb_settings (key, value, group_name, created_at, updated_at)
         SELECT ?1, ?2, 'system', ?3, ?3
         WHERE EXISTS (SELECT 1 FROM wb_roles WHERE slug = 'owner')
           AND EXISTS (SELECT 1 FROM wb_users)
           AND NOT EXISTS (SELECT 1 FROM wb_settings WHERE key = ?1)`
      )
      .bind(DEFAULT_RBAC_SEED_MARKER_KEY, markerNonce, nowIso)
  );

  // 2. Seed all 18 Core permissions by slug (only if THIS batch won the marker)
  for (const perm of CORE_DEFAULT_PERMISSIONS) {
    stmts.push(
      d1
        .prepare(
          `INSERT OR IGNORE INTO wb_permissions (id, slug, name, group_name, description)
           SELECT ?1, ?2, ?3, ?4, ?5
           WHERE EXISTS (SELECT 1 FROM wb_settings WHERE key = ?6 AND value = ?7)
             AND NOT EXISTS (SELECT 1 FROM wb_permissions WHERE slug = ?2)`
        )
        .bind(`perm_${ulid()}`, perm.slug, perm.name, perm.groupName, perm.description, DEFAULT_RBAC_SEED_MARKER_KEY, markerNonce)
    );
  }

  // 3. Seed default roles by slug (only if THIS batch won the marker and slug does not exist)
  for (const role of DEFAULT_ROLE_SEEDS) {
    stmts.push(
      d1
        .prepare(
          `INSERT OR IGNORE INTO wb_roles (id, name, slug, description, is_system, created_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6
           WHERE EXISTS (SELECT 1 FROM wb_settings WHERE key = ?7 AND value = ?8)
             AND NOT EXISTS (SELECT 1 FROM wb_roles WHERE slug = ?3)`
        )
        .bind(
          `role_${ulid()}`,
          role.name,
          role.slug,
          role.description,
          role.isSystem ? 1 : 0,
          nowIso,
          DEFAULT_RBAC_SEED_MARKER_KEY,
          markerNonce
        )
    );
  }

  // 4. Bind default permissions to newly created default roles (skipping roles that already had mappings before seed)
  for (const role of DEFAULT_ROLE_SEEDS) {
    for (const permSlug of role.permissionSlugs) {
      stmts.push(
        d1
          .prepare(
            `INSERT OR IGNORE INTO wb_role_permissions (role_id, permission_id)
             SELECT r.id, p.id
             FROM wb_roles r
             JOIN wb_permissions p ON p.slug = ?2
             WHERE r.slug = ?1
               AND EXISTS (SELECT 1 FROM wb_settings WHERE key = ?3 AND value = ?4)
               AND r.created_at = ?5`
          )
          .bind(role.slug, permSlug, DEFAULT_RBAC_SEED_MARKER_KEY, markerNonce, nowIso)
      );
    }
  }

  const results = await d1.batch(stmts);
  const wonMarker = Number(results[0]?.meta?.changes ?? 0) === 1;
  return { seeded: wonMarker };
}

export interface CallerPermissionContext {
  readonly actorId: string | null;
  readonly isHuman: boolean;
  readonly isApiKey: boolean;
  readonly isOwner: boolean;
  readonly roleSlug: string | null;
  readonly effectivePermissionSlugs: ReadonlySet<string>;
}

export async function resolveCallerPermissionContext(c: Context): Promise<CallerPermissionContext> {
  const userPayload = c.get('user') as
    | { sub?: string; role?: string | null; authType?: string; scopes?: string[] }
    | undefined;
  if (!userPayload || typeof userPayload.sub !== 'string' || !userPayload.sub.trim()) {
    return {
      actorId: null,
      isHuman: false,
      isApiKey: false,
      isOwner: false,
      roleSlug: null,
      effectivePermissionSlugs: new Set(),
    };
  }

  if (userPayload.authType === 'api_key' || userPayload.role === 'api_client') {
    const scopes = Array.isArray(userPayload.scopes)
      ? userPayload.scopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0 && s.trim() !== '*')
      : [];
    return {
      actorId: userPayload.sub,
      isHuman: false,
      isApiKey: true,
      isOwner: false,
      roleSlug: 'api_client',
      effectivePermissionSlugs: new Set(scopes),
    };
  }

  const db = getDb(c.env.DB);
  const callerRows = await db
    .select({
      id: wbUsers.id,
      status: wbUsers.status,
      roleSlug: wbRoles.slug,
    })
    .from(wbUsers)
    .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
    .where(and(eq(wbUsers.id, userPayload.sub), eq(wbUsers.status, 'active')))
    .limit(1);

  const caller = callerRows[0];
  if (!caller) {
    return {
      actorId: null,
      isHuman: false,
      isApiKey: false,
      isOwner: false,
      roleSlug: null,
      effectivePermissionSlugs: new Set(),
    };
  }

  if (caller.roleSlug === 'owner') {
    const allPerms = await db.select({ slug: wbPermissions.slug }).from(wbPermissions);
    return {
      actorId: caller.id,
      isHuman: true,
      isApiKey: false,
      isOwner: true,
      roleSlug: 'owner',
      effectivePermissionSlugs: new Set(allPerms.map((p) => p.slug)),
    };
  }

  const rolePerms = await db
    .select({ slug: wbPermissions.slug })
    .from(wbUsers)
    .innerJoin(wbRolePermissions, eq(wbUsers.roleId, wbRolePermissions.roleId))
    .innerJoin(wbPermissions, eq(wbRolePermissions.permissionId, wbPermissions.id))
    .where(eq(wbUsers.id, caller.id));

  const userPerms = await db
    .select({ slug: wbPermissions.slug })
    .from(wbUserPermissions)
    .innerJoin(wbPermissions, eq(wbUserPermissions.permissionId, wbPermissions.id))
    .where(eq(wbUserPermissions.userId, caller.id));

  const slugs = new Set<string>();
  for (const r of rolePerms) slugs.add(r.slug);
  for (const u of userPerms) slugs.add(u.slug);

  return {
    actorId: caller.id,
    isHuman: true,
    isApiKey: false,
    isOwner: false,
    roleSlug: caller.roleSlug ?? null,
    effectivePermissionSlugs: slugs,
  };
}

export async function verifyCallerDominatesTargetUser(
  d1: D1Database,
  caller: CallerPermissionContext,
  targetUserId: string
): Promise<{ ok: boolean; isTargetOwner: boolean; missingSlugs: string[] }> {
  const db = getDb(d1);
  const targetRows = await db
    .select({
      id: wbUsers.id,
      roleId: wbUsers.roleId,
      roleSlug: wbRoles.slug,
    })
    .from(wbUsers)
    .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
    .where(eq(wbUsers.id, targetUserId))
    .limit(1);

  const target = targetRows[0];
  if (!target) {
    return { ok: true, isTargetOwner: false, missingSlugs: [] };
  }
  const isTargetOwner = target.roleSlug === 'owner';
  if (caller.isOwner) {
    return { ok: true, isTargetOwner, missingSlugs: [] };
  }
  if (isTargetOwner) {
    return { ok: false, isTargetOwner: true, missingSlugs: ['*'] };
  }

  const targetSlugs = new Set<string>();
  if (target.roleId) {
    const rolePerms = await db
      .select({ slug: wbPermissions.slug })
      .from(wbRolePermissions)
      .innerJoin(wbPermissions, eq(wbRolePermissions.permissionId, wbPermissions.id))
      .where(eq(wbRolePermissions.roleId, target.roleId));
    for (const rp of rolePerms) targetSlugs.add(rp.slug);
  }
  const userPerms = await db
    .select({ slug: wbPermissions.slug })
    .from(wbUserPermissions)
    .innerJoin(wbPermissions, eq(wbUserPermissions.permissionId, wbPermissions.id))
    .where(eq(wbUserPermissions.userId, targetUserId));
  for (const up of userPerms) targetSlugs.add(up.slug);

  const missing: string[] = [];
  for (const slug of targetSlugs) {
    if (!caller.effectivePermissionSlugs.has(slug)) {
      missing.push(slug);
    }
  }
  return { ok: missing.length === 0, isTargetOwner: false, missingSlugs: missing };
}

export async function verifyCallerHoldsPermissionIds(
  d1: D1Database,
  caller: CallerPermissionContext,
  permissionIds: readonly string[]
): Promise<{ ok: boolean; missingSlugs: string[] }> {
  if (permissionIds.length === 0) return { ok: true, missingSlugs: [] };
  const uniqueIds = Array.from(new Set(permissionIds.filter((x) => typeof x === 'string' && x.trim().length > 0)));
  if (uniqueIds.length === 0) return { ok: true, missingSlugs: [] };

  const db = getDb(d1);
  const allPerms = await db.select({ id: wbPermissions.id, slug: wbPermissions.slug }).from(wbPermissions);
  const byId = new Map(allPerms.map((p) => [p.id, p.slug]));

  const missing: string[] = [];
  for (const pid of uniqueIds) {
    const slug = byId.get(pid);
    if (!slug) {
      missing.push(pid);
      continue;
    }
    if (!caller.isOwner && !caller.effectivePermissionSlugs.has(slug)) {
      missing.push(slug);
    }
  }
  return missing.length === 0 ? { ok: true, missingSlugs: [] } : { ok: false, missingSlugs: missing };
}

export async function verifyCallerHoldsPermissionSlugs(
  d1: D1Database,
  caller: CallerPermissionContext,
  permissionSlugs: readonly string[]
): Promise<{ ok: boolean; missingSlugs: string[] }> {
  if (permissionSlugs.length === 0) return { ok: true, missingSlugs: [] };
  const db = getDb(d1);
  const allPerms = await db.select({ slug: wbPermissions.slug }).from(wbPermissions);
  const validSlugs = new Set(allPerms.map((p) => p.slug));

  const missing: string[] = [];
  for (const raw of permissionSlugs) {
    const slug = typeof raw === 'string' ? raw.trim() : '';
    if (!slug || slug === '*' || !validSlugs.has(slug)) {
      missing.push(slug || '<empty>');
      continue;
    }
    if (!caller.isOwner && !caller.effectivePermissionSlugs.has(slug)) {
      missing.push(slug);
    }
  }
  return missing.length === 0 ? { ok: true, missingSlugs: [] } : { ok: false, missingSlugs: missing };
}

export function generateCryptoRandomToken(length: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const out: string[] = [];
  const buf = new Uint8Array(length * 2);
  while (out.length < length) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && out.length < length; i += 1) {
      // Rejection sampling to avoid modulo bias (62 * 4 = 248)
      if (buf[i] < 248) {
        out.push(alphabet[buf[i] % alphabet.length]);
      }
    }
  }
  return out.join('');
}
