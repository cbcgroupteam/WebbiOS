import { Hono } from 'hono'
import { getDb } from '../../db'
import { wbRoles, wbRolePermissions, wbUsers } from '@webbios/db/src/schema'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'
import { eq, sql } from 'drizzle-orm'
import { ulid } from 'ulid'
import { logAuditAction } from '../../utils/auditLogger'
import {
  ensureDefaultRolesAndPermissionsSeeded,
  resolveCallerPermissionContext,
  verifyCallerHoldsPermissionIds,
} from '../../foundation/account-permissions'

type Bindings = {
  DB: D1Database
  JWT_SECRET: string
}

const rolesApp = new Hono<{ Bindings: Bindings }>()

rolesApp.use('*', authMiddleware)

// Get all roles with user counts
rolesApp.get('/', checkPermission('roles:view'), async (c) => {
  await ensureDefaultRolesAndPermissionsSeeded(c.env.DB).catch((err) => {
    console.error('Failed to seed default roles and permissions:', err)
  })
  const db = getDb(c.env.DB)
  const allRoles = await db
    .select({
      id: wbRoles.id,
      name: wbRoles.name,
      slug: wbRoles.slug,
      description: wbRoles.description,
      isSystem: wbRoles.isSystem,
      createdAt: wbRoles.createdAt,
      userCount: sql<number>`COUNT(${wbUsers.id})`,
    })
    .from(wbRoles)
    .leftJoin(wbUsers, eq(wbUsers.roleId, wbRoles.id))
    .groupBy(wbRoles.id)
    .orderBy(wbRoles.createdAt)
  return c.json({
    data: allRoles.map((r) => ({ ...r, userCount: Number(r.userCount ?? 0) })),
  })
})

// Get permissions for a role
rolesApp.get('/:id/permissions', checkPermission('roles:view'), async (c) => {
  const db = getDb(c.env.DB)
  const roleId = c.req.param('id')

  const perms = await db
    .select({ permissionId: wbRolePermissions.permissionId })
    .from(wbRolePermissions)
    .where(eq(wbRolePermissions.roleId, roleId))

  return c.json({ data: perms.map((p) => p.permissionId) })
})

// Create role
rolesApp.post('/', checkPermission('roles:manage'), async (c) => {
  const caller = await resolveCallerPermissionContext(c)
  const db = getDb(c.env.DB)
  const body = await c.req.json()

  const name = typeof body.name === 'string' ? body.name.trim() : ''
  const slug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : ''
  if (!name || !slug) {
    return c.json({ success: false, error: 'Role name and slug are required' }, 400)
  }
  if (slug === 'owner') {
    return c.json({ success: false, error_code: 'RESERVED_ROLE_SLUG', error: 'Reserved role slug cannot be created' }, 403)
  }
  if (body.isSystem === true) {
    return c.json({ success: false, error_code: 'SYSTEM_FLAG_FORBIDDEN', error: 'Users cannot mark a role as a system role' }, 403)
  }

  const permissionIds: string[] = Array.isArray(body.permissionIds) ? body.permissionIds : []
  const permCheck = await verifyCallerHoldsPermissionIds(c.env.DB, caller, permissionIds)
  if (!permCheck.ok) {
    return c.json(
      {
        success: false,
        error_code: 'FORBIDDEN_PERMISSION_GRANT',
        error: 'Cannot grant permissions that you do not hold',
        missingPermissions: permCheck.missingSlugs,
      },
      403
    )
  }

  const roleId = ulid()
  const newRole = {
    id: roleId,
    name,
    slug,
    description: typeof body.description === 'string' ? body.description.trim() || null : null,
    isSystem: false,
    createdAt: new Date().toISOString(),
  }

  try {
    const queries = []
    queries.push(db.insert(wbRoles).values(newRole))

    if (permissionIds.length > 0) {
      const rpValues = Array.from(new Set(permissionIds)).map((pid) => ({
        roleId,
        permissionId: pid,
      }))
      queries.push(db.insert(wbRolePermissions).values(rpValues))
    }

    await db.batch(queries as any)

    await logAuditAction(c, {
      userId: caller.actorId ?? undefined,
      action: 'create',
      resourceType: 'role',
      resourceId: roleId,
      resourceTitle: `${name} (${slug})`,
      changes: { permissionIds },
    })

    return c.json({ success: true, data: newRole })
  } catch (err: any) {
    if (err.message?.includes('UNIQUE constraint failed')) {
      return c.json({ success: false, error: 'Slug must be unique' }, 400)
    }
    console.error('Failed to save role:', err)
    return c.json({ success: false, error: 'Failed to save role' }, 500)
  }
})

// Update role
rolesApp.put('/:id', checkPermission('roles:manage'), async (c) => {
  const caller = await resolveCallerPermissionContext(c)
  const db = getDb(c.env.DB)
  const roleId = c.req.param('id')
  const body = await c.req.json()

  const existingRows = await db.select().from(wbRoles).where(eq(wbRoles.id, roleId)).limit(1)
  const existing = existingRows[0]
  if (!existing) {
    return c.json({ success: false, error: 'Role not found' }, 404)
  }

  const isSystemRole = Boolean(existing.isSystem) || existing.slug === 'owner'
  const requestedSlug = typeof body.slug === 'string' ? body.slug.trim().toLowerCase() : existing.slug

  if (isSystemRole) {
    if (requestedSlug !== existing.slug) {
      return c.json(
        { success: false, error_code: 'SYSTEM_ROLE_SLUG_IMMUTABLE', error: 'System role slug cannot be changed' },
        403
      )
    }
    if (body.isSystem === false) {
      return c.json(
        { success: false, error_code: 'SYSTEM_ROLE_FLAG_IMMUTABLE', error: 'System role flag cannot be removed' },
        403
      )
    }
  } else {
    if (requestedSlug === 'owner') {
      return c.json(
        { success: false, error_code: 'RESERVED_ROLE_SLUG', error: 'Reserved role slug cannot be assigned' },
        403
      )
    }
    if (body.isSystem === true) {
      return c.json(
        { success: false, error_code: 'SYSTEM_FLAG_FORBIDDEN', error: 'Users cannot mark a role as a system role' },
        403
      )
    }
  }

  if (existing.slug === 'owner' && body.permissionIds !== undefined) {
    return c.json(
      { success: false, error_code: 'OWNER_ROLE_PERMISSIONS_IMMUTABLE', error: 'Owner role permissions cannot be edited' },
      403
    )
  }

  if (existing.slug === 'owner' && !caller.isOwner) {
    return c.json(
      { success: false, error_code: 'OWNER_ONLY', error: 'Only an Owner may edit the Owner role' },
      403
    )
  }

  const hasPermUpdate = Array.isArray(body.permissionIds)
  if (hasPermUpdate) {
    // Caller must hold all newly granted permissions AND cannot edit a role that holds permissions the caller lacks
    const permCheck = await verifyCallerHoldsPermissionIds(c.env.DB, caller, body.permissionIds)
    if (!permCheck.ok) {
      return c.json(
        {
          success: false,
          error_code: 'FORBIDDEN_PERMISSION_GRANT',
          error: 'Cannot grant permissions that you do not hold',
          missingPermissions: permCheck.missingSlugs,
        },
        403
      )
    }
    if (!caller.isOwner) {
      const currentPerms = await db
        .select({ permissionId: wbRolePermissions.permissionId })
        .from(wbRolePermissions)
        .where(eq(wbRolePermissions.roleId, roleId))
      const existingCheck = await verifyCallerHoldsPermissionIds(
        c.env.DB,
        caller,
        currentPerms.map((p) => p.permissionId)
      )
      if (!existingCheck.ok) {
        return c.json(
          {
            success: false,
            error_code: 'FORBIDDEN_ROLE_SCOPE',
            error: 'Cannot edit a role that contains permissions you do not hold',
          },
          403
        )
      }
    }
  }

  const nextName = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : existing.name
  const nextDescription =
    typeof body.description === 'string'
      ? body.description.trim() || null
      : body.description === null
        ? null
        : existing.description

  try {
    const queries = []
    queries.push(
      db
        .update(wbRoles)
        .set({
          name: nextName,
          slug: isSystemRole ? existing.slug : requestedSlug,
          description: nextDescription,
          isSystem: isSystemRole,
        })
        .where(eq(wbRoles.id, roleId))
    )

    if (hasPermUpdate) {
      queries.push(db.delete(wbRolePermissions).where(eq(wbRolePermissions.roleId, roleId)))
      const uniquePids = Array.from(new Set(body.permissionIds as string[]))
      if (uniquePids.length > 0) {
        queries.push(
          db.insert(wbRolePermissions).values(
            uniquePids.map((pid) => ({
              roleId,
              permissionId: pid,
            }))
          )
        )
      }
    }

    await db.batch(queries as any)

    await logAuditAction(c, {
      userId: caller.actorId ?? undefined,
      action: 'update',
      resourceType: 'role',
      resourceId: roleId,
      resourceTitle: `${nextName} (${isSystemRole ? existing.slug : requestedSlug})`,
      changes: {
        name: nextName,
        ...(hasPermUpdate ? { permissionIds: body.permissionIds } : {}),
      },
    })

    return c.json({ success: true })
  } catch (err: any) {
    if (err.message?.includes('UNIQUE constraint failed')) {
      return c.json({ success: false, error: 'Slug must be unique' }, 400)
    }
    console.error('Failed to save role:', err)
    return c.json({ success: false, error: 'Failed to save role' }, 500)
  }
})

// Delete role
rolesApp.delete('/:id', checkPermission('roles:manage'), async (c) => {
  const caller = await resolveCallerPermissionContext(c)
  const db = getDb(c.env.DB)
  const roleId = c.req.param('id')

  const existingRows = await db.select().from(wbRoles).where(eq(wbRoles.id, roleId)).limit(1)
  const existing = existingRows[0]
  if (!existing) {
    return c.json({ success: false, error: 'Role not found' }, 404)
  }

  if (existing.isSystem || existing.slug === 'owner') {
    return c.json(
      { success: false, error_code: 'SYSTEM_ROLE_PROTECTED', error: 'System roles cannot be deleted' },
      403
    )
  }

  const assigned = (await c.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM wb_users WHERE role_id = ?1`)
    .bind(roleId)
    .first()) as { cnt?: number } | null
  const userCount = Number(assigned?.cnt ?? 0)
  if (userCount > 0) {
    return c.json(
      {
        success: false,
        error_code: 'ROLE_IN_USE',
        userCount,
        error: `Cannot delete role because it is assigned to ${userCount} user(s).`,
      },
      409
    )
  }

  try {
    await db.batch([
      db.delete(wbRolePermissions).where(eq(wbRolePermissions.roleId, roleId)),
      db.delete(wbRoles).where(eq(wbRoles.id, roleId)),
    ] as any)

    await logAuditAction(c, {
      userId: caller.actorId ?? undefined,
      action: 'delete',
      resourceType: 'role',
      resourceId: roleId,
      resourceTitle: `${existing.name} (${existing.slug})`,
    })

    return c.json({ success: true })
  } catch (err: any) {
    console.error('Failed to save role:', err)
    return c.json({ success: false, error: 'Failed to save role' }, 500)
  }
})

export default rolesApp
