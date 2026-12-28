import { Hono } from 'hono'
import { getDb } from '../../db'
import { wbUsers, wbRoles, wbRolePermissions, wbUserPermissions } from '@webbios/db/src/schema'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'
import { eq, desc, and, count, inArray } from 'drizzle-orm'
import { ulid } from 'ulid'
import { hashPassword } from '../../utils/crypto'
import { logAuditAction } from '../../utils/auditLogger'
import {
  ensureDefaultRolesAndPermissionsSeeded,
  generateCryptoRandomToken,
  resolveCallerPermissionContext,
  verifyCallerDominatesTargetUser,
  verifyCallerHoldsPermissionIds,
} from '../../foundation/account-permissions'

function normalizeSearchText(input: string | null | undefined): string {
  if (!input) return ''
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

type Bindings = {
  DB: D1Database
  JWT_SECRET: string
}

const VALID_USER_STATUSES = new Set(['active', 'locked', 'archived'])
const MIN_PASSWORD_LENGTH = 8

const usersApp = new Hono<{ Bindings: Bindings }>()

usersApp.use('*', authMiddleware)

async function loadRoleById(db: ReturnType<typeof getDb>, roleId: string) {
  const rows = await db.select().from(wbRoles).where(eq(wbRoles.id, roleId)).limit(1)
  return rows[0] ?? null
}

async function loadUserWithRole(db: ReturnType<typeof getDb>, userId: string) {
  const rows = await db
    .select({
      id: wbUsers.id,
      email: wbUsers.email,
      firstName: wbUsers.firstName,
      lastName: wbUsers.lastName,
      roleId: wbUsers.roleId,
      status: wbUsers.status,
      roleSlug: wbRoles.slug,
      roleName: wbRoles.name,
    })
    .from(wbUsers)
    .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
    .where(eq(wbUsers.id, userId))
    .limit(1)
  return rows[0] ?? null
}

async function getRolePermissionIds(db: ReturnType<typeof getDb>, roleId: string): Promise<string[]> {
  const rows = await db
    .select({ permissionId: wbRolePermissions.permissionId })
    .from(wbRolePermissions)
    .where(eq(wbRolePermissions.roleId, roleId))
  return rows.map((r) => r.permissionId)
}

// Get all users with pagination, Vietnamese accent-insensitive full-name+email search, and optional status filter
usersApp.get('/', checkPermission('users:view'), async (c) => {
  await ensureDefaultRolesAndPermissionsSeeded(c.env.DB).catch((err) => {
    console.error('Failed to seed default roles and permissions:', err)
  })
  const db = getDb(c.env.DB)
  const url = new URL(c.req.url)
  const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1)
  const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get('limit') || '20', 10) || 20))
  const search = (url.searchParams.get('search') || '').trim()
  const statusFilter = (url.searchParams.get('status') || '').trim().toLowerCase()
  const offset = (page - 1) * limit

  const clauses: any[] = []
  if (statusFilter && statusFilter !== 'all') {
    if (statusFilter === 'locked' || statusFilter === 'disabled') {
      clauses.push(inArray(wbUsers.status, ['locked', 'disabled']))
    } else if (VALID_USER_STATUSES.has(statusFilter)) {
      clauses.push(eq(wbUsers.status, statusFilter))
    }
  }
  const conditions = clauses.length > 0 ? and(...clauses) : undefined

  if (search) {
    const normQuery = normalizeSearchText(search)
    const rows = await db
      .select({
        id: wbUsers.id,
        email: wbUsers.email,
        firstName: wbUsers.firstName,
        lastName: wbUsers.lastName,
        roleId: wbUsers.roleId,
        status: wbUsers.status,
        lastLoginAt: wbUsers.lastLoginAt,
        createdAt: wbUsers.createdAt,
        roleName: wbRoles.name,
        roleSlug: wbRoles.slug,
      })
      .from(wbUsers)
      .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
      .where(conditions)
      .orderBy(desc(wbUsers.createdAt))

    const filtered = rows.filter((u) => {
      const full1 = normalizeSearchText(`${u.firstName ?? ''} ${u.lastName ?? ''}`)
      const full2 = normalizeSearchText(`${u.lastName ?? ''} ${u.firstName ?? ''}`)
      const email = normalizeSearchText(u.email)
      return full1.includes(normQuery) || full2.includes(normQuery) || email.includes(normQuery)
    })
    const paged = filtered.slice(offset, offset + limit)
    return c.json({ data: paged, meta: { total: filtered.length, page, limit } })
  }

  const allUsers = await db
    .select({
      id: wbUsers.id,
      email: wbUsers.email,
      firstName: wbUsers.firstName,
      lastName: wbUsers.lastName,
      roleId: wbUsers.roleId,
      status: wbUsers.status,
      lastLoginAt: wbUsers.lastLoginAt,
      createdAt: wbUsers.createdAt,
      roleName: wbRoles.name,
      roleSlug: wbRoles.slug,
    })
    .from(wbUsers)
    .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
    .where(conditions)
    .orderBy(desc(wbUsers.createdAt))
    .limit(limit)
    .offset(offset)

  const totalRes = await db.select({ value: count() }).from(wbUsers).where(conditions)
  const total = Number(totalRes[0]?.value ?? 0)

  return c.json({ data: allUsers, meta: { total, page, limit } })
})

// Get user by id
usersApp.get('/:id', checkPermission('users:view'), async (c) => {
  const db = getDb(c.env.DB)
  const userId = c.req.param('id')

  const user = await db.select().from(wbUsers).where(eq(wbUsers.id, userId)).limit(1)
  if (!user || user.length === 0) {
    return c.json({ success: false, error: 'User not found' }, 404)
  }

  const { passwordHash: _, ...userResponse } = user[0]
  return c.json({ success: true, data: userResponse })
})

// Get extra permissions for a user
usersApp.get('/:id/permissions', checkPermission('users:view'), async (c) => {
  const db = getDb(c.env.DB)
  const userId = c.req.param('id')

  const perms = await db
    .select({ permissionId: wbUserPermissions.permissionId })
    .from(wbUserPermissions)
    .where(eq(wbUserPermissions.userId, userId))

  return c.json({ data: perms.map((p) => p.permissionId) })
})

// Create user
usersApp.post('/', checkPermission('users:manage'), async (c) => {
  const caller = await resolveCallerPermissionContext(c)
  const db = getDb(c.env.DB)
  const body = await c.req.json()

  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  const password = typeof body.password === 'string' ? body.password : ''
  const roleId = typeof body.roleId === 'string' ? body.roleId.trim() : ''
  const status = typeof body.status === 'string' ? body.status.trim().toLowerCase() : 'active'

  if (!email) {
    return c.json({ success: false, error_code: 'INVALID_EMAIL', error: 'Email is required' }, 400)
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return c.json(
      { success: false, error_code: 'PASSWORD_TOO_SHORT', error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` },
      400
    )
  }
  if (!VALID_USER_STATUSES.has(status)) {
    return c.json({ success: false, error_code: 'INVALID_STATUS', error: 'Invalid user status' }, 400)
  }
  if (!roleId) {
    return c.json({ success: false, error_code: 'ROLE_REQUIRED', error: 'Role is required' }, 400)
  }

  const targetRole = await loadRoleById(db, roleId)
  if (!targetRole) {
    return c.json({ success: false, error_code: 'ROLE_NOT_FOUND', error: 'Target role not found' }, 400)
  }

  if (targetRole.slug === 'owner' && !caller.isOwner) {
    return c.json(
      { success: false, error_code: 'OWNER_ONLY', error: 'Only an Owner may assign the Owner role' },
      403
    )
  }

  const extraPermIds: string[] = Array.isArray(body.permissionIds) ? body.permissionIds : []
  if (!caller.isOwner) {
    const rolePermIds = await getRolePermissionIds(db, targetRole.id)
    const check = await verifyCallerHoldsPermissionIds(c.env.DB, caller, [...rolePermIds, ...extraPermIds])
    if (!check.ok) {
      return c.json(
        {
          success: false,
          error_code: 'FORBIDDEN_PERMISSION_GRANT',
          error: 'Cannot assign a role or permission that you do not hold',
          missingPermissions: check.missingSlugs,
        },
        403
      )
    }
  } else if (extraPermIds.length > 0) {
    const check = await verifyCallerHoldsPermissionIds(c.env.DB, caller, extraPermIds)
    if (!check.ok) {
      return c.json({ success: false, error_code: 'INVALID_PERMISSION', error: 'Unknown permission id' }, 400)
    }
  }

  const userId = ulid()
  const passwordHash = await hashPassword(password)
  const nowIso = new Date().toISOString()

  const newUser = {
    id: userId,
    email,
    firstName: typeof body.firstName === 'string' ? body.firstName.trim() : '',
    lastName: typeof body.lastName === 'string' ? body.lastName.trim() : '',
    passwordHash,
    roleId,
    status,
    createdAt: nowIso,
    updatedAt: nowIso,
  }

  try {
    const queries = []
    queries.push(db.insert(wbUsers).values(newUser))

    if (extraPermIds.length > 0) {
      const upValues = Array.from(new Set(extraPermIds)).map((pid) => ({
        userId,
        permissionId: pid,
      }))
      queries.push(db.insert(wbUserPermissions).values(upValues))
    }

    await db.batch(queries as any)

    await logAuditAction(c, {
      userId: caller.actorId ?? undefined,
      action: 'create',
      resourceType: 'user',
      resourceId: userId,
      resourceTitle: email,
      changes: { roleId, status },
    })

    const { passwordHash: _, ...userResponse } = newUser
    return c.json({ success: true, data: userResponse })
  } catch (err: any) {
    if (err.message?.includes('UNIQUE constraint failed')) {
      return c.json({ success: false, error: 'Email must be unique' }, 400)
    }
    console.error('Failed to create user:', err)
    return c.json({ success: false, error: 'Failed to create user' }, 500)
  }
})

// Update user info, role, and extra permissions
usersApp.put('/:id', checkPermission('users:manage'), async (c) => {
  const caller = await resolveCallerPermissionContext(c)
  const db = getDb(c.env.DB)
  const userId = c.req.param('id')
  const body = await c.req.json()

  const targetUser = await loadUserWithRole(db, userId)
  if (!targetUser) {
    return c.json({ success: false, error: 'User not found' }, 404)
  }

  // Only an Owner may edit an Owner account, and a non-Owner cannot edit an account holding permissions they lack
  const targetScopeCheck = await verifyCallerDominatesTargetUser(c.env.DB, caller, userId)
  if (!targetScopeCheck.ok) {
    return c.json(
      {
        success: false,
        error_code: targetScopeCheck.isTargetOwner ? 'OWNER_ONLY' : 'FORBIDDEN_TARGET_SCOPE',
        error: targetScopeCheck.isTargetOwner
          ? 'Only an Owner may edit an Owner account'
          : 'You cannot edit an account that holds permissions you do not have',
      },
      403
    )
  }

  const nextRoleId = typeof body.roleId === 'string' && body.roleId.trim() ? body.roleId.trim() : targetUser.roleId
  const roleChanged = nextRoleId !== targetUser.roleId
  const nextRole = nextRoleId ? await loadRoleById(db, nextRoleId) : null
  if (!nextRole) {
    return c.json({ success: false, error_code: 'ROLE_NOT_FOUND', error: 'Target role not found' }, 400)
  }

  if (roleChanged && nextRole.slug === 'owner' && !caller.isOwner) {
    return c.json(
      { success: false, error_code: 'OWNER_ONLY', error: 'Only an Owner may assign the Owner role' },
      403
    )
  }

  const hasPermUpdate = Array.isArray(body.permissionIds)
  const extraPermIds: string[] = hasPermUpdate ? body.permissionIds : []
  if (!caller.isOwner) {
    const permIdsToVerify: string[] = []
    if (roleChanged) {
      const rolePermIds = await getRolePermissionIds(db, nextRole.id)
      permIdsToVerify.push(...rolePermIds)
    }
    if (hasPermUpdate) {
      const existingPerms = await db
        .select({ permissionId: wbUserPermissions.permissionId })
        .from(wbUserPermissions)
        .where(eq(wbUserPermissions.userId, userId))
      const existingSet = new Set(existingPerms.map((p) => p.permissionId))
      for (const pid of extraPermIds) {
        if (!existingSet.has(pid)) permIdsToVerify.push(pid)
      }
    }
    if (permIdsToVerify.length > 0) {
      const check = await verifyCallerHoldsPermissionIds(c.env.DB, caller, permIdsToVerify)
      if (!check.ok) {
        return c.json(
          {
            success: false,
            error_code: 'FORBIDDEN_PERMISSION_GRANT',
            error: 'Cannot grant a role or permission that you do not hold',
            missingPermissions: check.missingSlugs,
          },
          403
        )
      }
    }
  }

  const demotingOwner = targetUser.roleSlug === 'owner' && nextRole.slug !== 'owner'
  const nowIso = new Date().toISOString()
  const nextFirstName = typeof body.firstName === 'string' ? body.firstName.trim() : targetUser.firstName
  const nextLastName = typeof body.lastName === 'string' ? body.lastName.trim() : targetUser.lastName

  try {
    if (demotingOwner) {
      // Atomic conditional update ensures at least one other active Owner remains
      const upd = await c.env.DB.prepare(
        `UPDATE wb_users
         SET first_name = ?1, last_name = ?2, role_id = ?3, updated_at = ?4
         WHERE id = ?5
           AND (SELECT COUNT(*) FROM wb_users u2 JOIN wb_roles r2 ON u2.role_id = r2.id
                WHERE r2.slug = 'owner' AND u2.status = 'active' AND u2.id != ?5) >= 1`
      )
        .bind(nextFirstName, nextLastName, nextRole.id, nowIso, userId)
        .run()
      if (Number(upd.meta?.changes ?? 0) !== 1) {
        return c.json(
          { success: false, error_code: 'LAST_ACTIVE_OWNER_REQUIRED', error: 'At least one active Owner must remain' },
          409
        )
      }
      if (hasPermUpdate) {
        const permQueries: any[] = [db.delete(wbUserPermissions).where(eq(wbUserPermissions.userId, userId))]
        const uniquePids = Array.from(new Set(extraPermIds))
        if (uniquePids.length > 0) {
          permQueries.push(db.insert(wbUserPermissions).values(uniquePids.map((pid) => ({ userId, permissionId: pid }))))
        }
        await db.batch(permQueries as any)
      }
    } else {
      const queries: any[] = [
        db
          .update(wbUsers)
          .set({
            firstName: nextFirstName,
            lastName: nextLastName,
            roleId: nextRole.id,
            updatedAt: nowIso,
          })
          .where(eq(wbUsers.id, userId)),
      ]
      if (hasPermUpdate) {
        queries.push(db.delete(wbUserPermissions).where(eq(wbUserPermissions.userId, userId)))
        const uniquePids = Array.from(new Set(extraPermIds))
        if (uniquePids.length > 0) {
          queries.push(db.insert(wbUserPermissions).values(uniquePids.map((pid) => ({ userId, permissionId: pid }))))
        }
      }
      await db.batch(queries as any)
    }

    await logAuditAction(c, {
      userId: caller.actorId ?? undefined,
      action: 'update',
      resourceType: 'user',
      resourceId: userId,
      resourceTitle: targetUser.email,
      changes: { roleId: nextRole.id, ...(hasPermUpdate ? { permissions: extraPermIds } : {}) },
    })

    return c.json({ success: true })
  } catch (err: any) {
    console.error('Failed to create user:', err)
    return c.json({ success: false, error: 'Failed to create user' }, 500)
  }
})

// Update user status (lock/unlock/archive)
usersApp.put('/:id/status', checkPermission('users:manage'), async (c) => {
  const caller = await resolveCallerPermissionContext(c)
  const db = getDb(c.env.DB)
  const userId = c.req.param('id')
  const body = await c.req.json()
  const nextStatus = typeof body.status === 'string' ? body.status.trim().toLowerCase() : ''

  if (!VALID_USER_STATUSES.has(nextStatus)) {
    return c.json({ success: false, error_code: 'INVALID_STATUS', error: 'Status must be active, locked, or archived' }, 400)
  }

  if (caller.actorId && caller.actorId === userId && nextStatus !== 'active') {
    return c.json(
      { success: false, error_code: 'CANNOT_LOCK_SELF', error: 'You cannot lock or archive your own account' },
      400
    )
  }

  const targetUser = await loadUserWithRole(db, userId)
  if (!targetUser) {
    return c.json({ success: false, error: 'User not found' }, 404)
  }

  const targetScopeCheck = await verifyCallerDominatesTargetUser(c.env.DB, caller, userId)
  if (!targetScopeCheck.ok) {
    return c.json(
      {
        success: false,
        error_code: targetScopeCheck.isTargetOwner ? 'OWNER_ONLY' : 'FORBIDDEN_TARGET_SCOPE',
        error: targetScopeCheck.isTargetOwner
          ? 'Only an Owner may change an Owner account status'
          : 'You cannot change the status of an account that holds permissions you do not have',
      },
      403
    )
  }

  const nowIso = new Date().toISOString()

  try {
    if (nextStatus !== 'active') {
      // Single atomic batch: conditional last-owner guard + revoke all sessions if status became non-active
      const batchRes = await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE wb_users
           SET status = ?1, updated_at = ?2
           WHERE id = ?3
             AND (
               role_id NOT IN (SELECT id FROM wb_roles WHERE slug = 'owner')
               OR (SELECT COUNT(*) FROM wb_users u2 JOIN wb_roles r2 ON u2.role_id = r2.id
                   WHERE r2.slug = 'owner' AND u2.status = 'active' AND u2.id != ?3) >= 1
             )`
        ).bind(nextStatus, nowIso, userId),
        c.env.DB.prepare(
          `DELETE FROM wb_sessions
           WHERE user_id = ?1
             AND EXISTS (SELECT 1 FROM wb_users WHERE id = ?1 AND status != 'active')`
        ).bind(userId),
      ])

      if (Number(batchRes[0]?.meta?.changes ?? 0) !== 1) {
        return c.json(
          { success: false, error_code: 'LAST_ACTIVE_OWNER_REQUIRED', error: 'At least one active Owner must remain' },
          409
        )
      }
    } else {
      await db.update(wbUsers).set({ status: 'active', updatedAt: nowIso }).where(eq(wbUsers.id, userId))
    }

    await logAuditAction(c, {
      userId: caller.actorId ?? undefined,
      action: 'update_status',
      resourceType: 'user',
      resourceId: userId,
      resourceTitle: targetUser.email,
      changes: { status: nextStatus },
    })

    return c.json({ success: true })
  } catch (err: any) {
    console.error('Failed to create user:', err)
    return c.json({ success: false, error: 'Failed to create user' }, 500)
  }
})

// Reset password (no fake email; enforces min 8 chars; revokes all sessions in the same write)
usersApp.post('/:id/reset-password', checkPermission('users:manage'), async (c) => {
  const caller = await resolveCallerPermissionContext(c)
  const db = getDb(c.env.DB)
  const userId = c.req.param('id')
  const body = await c.req.json().catch(() => ({}))

  const targetUser = await loadUserWithRole(db, userId)
  if (!targetUser) {
    return c.json({ success: false, error: 'User not found' }, 404)
  }

  const targetScopeCheck = await verifyCallerDominatesTargetUser(c.env.DB, caller, userId)
  if (!targetScopeCheck.ok) {
    return c.json(
      {
        success: false,
        error_code: targetScopeCheck.isTargetOwner ? 'OWNER_ONLY' : 'FORBIDDEN_TARGET_SCOPE',
        error: targetScopeCheck.isTargetOwner
          ? 'Only an Owner may reset an Owner password'
          : 'You cannot reset the password of an account that holds permissions you do not have',
      },
      403
    )
  }

  const providedPassword = typeof body.password === 'string' ? body.password : ''
  const generated = providedPassword.length === 0
  const nextPassword = generated ? generateCryptoRandomToken(16) : providedPassword

  if (nextPassword.length < MIN_PASSWORD_LENGTH) {
    return c.json(
      { success: false, error_code: 'PASSWORD_TOO_SHORT', error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters` },
      400
    )
  }

  try {
    const passwordHash = await hashPassword(nextPassword)
    const nowIso = new Date().toISOString()

    // Update password hash AND revoke all active sessions in ONE atomic write
    await c.env.DB.batch([
      c.env.DB.prepare(`UPDATE wb_users SET password_hash = ?1, updated_at = ?2 WHERE id = ?3`).bind(
        passwordHash,
        nowIso,
        userId
      ),
      c.env.DB.prepare(`DELETE FROM wb_sessions WHERE user_id = ?1`).bind(userId),
    ])

    await logAuditAction(c, {
      userId: caller.actorId ?? undefined,
      action: 'reset_password',
      resourceType: 'user',
      resourceId: userId,
      resourceTitle: targetUser.email,
    })

    return c.json({
      success: true,
      data: {
        temporaryPassword: nextPassword,
      },
    })
  } catch (err: any) {
    console.error('Failed to create user:', err)
    return c.json({ success: false, error: 'Failed to create user' }, 500)
  }
})

export default usersApp
