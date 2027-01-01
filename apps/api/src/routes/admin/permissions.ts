import { Hono } from 'hono'
import { getDb } from '../../db'
import { wbPermissions, wbRolePermissions } from '@webbios/db/src/schema'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'
import { eq } from 'drizzle-orm'
import { ulid } from 'ulid'
import { logAuditAction } from '../../utils/auditLogger'
import {
  ensureDefaultRolesAndPermissionsSeeded,
  resolveCallerPermissionContext,
} from '../../foundation/account-permissions'

type Bindings = {
  DB: D1Database
}

const permissionsApp = new Hono<{ Bindings: Bindings }>()

permissionsApp.use('*', authMiddleware)

// Get all grantable permissions (hides permissions an App no longer declares without deleting/revoking grants)
permissionsApp.get('/', checkPermission('permissions:view'), async (c) => {
  await ensureDefaultRolesAndPermissionsSeeded(c.env.DB).catch((err) => {
    console.error('Failed to seed default roles and permissions:', err)
  })
  const db = getDb(c.env.DB)
  const includeUndeclared = c.req.query('includeUndeclared') === '1'
  const allPermissions = await db.select().from(wbPermissions)
  const filtered = includeUndeclared
    ? allPermissions
    : allPermissions.filter((perm) => {
        const raw = perm.translations
        if (!raw) return true
        let obj: Record<string, unknown> | null = null
        if (typeof raw === 'string') {
          try {
            const parsed = JSON.parse(raw)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              obj = parsed as Record<string, unknown>
            }
          } catch {
            return true
          }
        } else if (typeof raw === 'object' && !Array.isArray(raw)) {
          obj = raw as Record<string, unknown>
        }
        return obj?.declared !== false
      })
  return c.json({ data: filtered })
})

// Create permission
permissionsApp.post('/', checkPermission('permissions:manage'), async (c) => {
  const caller = await resolveCallerPermissionContext(c)
  const db = getDb(c.env.DB)
  const body = await c.req.json()
  const slug = typeof body.slug === 'string' ? body.slug.trim() : ''
  if (!slug) {
    return c.json({ success: false, error: 'Permission slug is required' }, 400)
  }

  const slugParts = slug.split(':')
  const groupName = (typeof body.groupName === 'string' && body.groupName.trim()) || slugParts[0] || 'custom'

  const newPermission = {
    id: ulid(),
    slug,
    name: (typeof body.name === 'string' && body.name.trim()) || slug,
    groupName,
    description: typeof body.description === 'string' ? body.description : null,
  }

  try {
    await db.insert(wbPermissions).values(newPermission)
    await logAuditAction(c, {
      userId: caller.actorId ?? undefined,
      action: 'create',
      resourceType: 'permission',
      resourceId: newPermission.id,
      resourceTitle: newPermission.slug,
    })
    return c.json({ success: true, data: newPermission })
  } catch (err: any) {
    if (err.message?.includes('UNIQUE constraint failed')) {
      return c.json({ success: false, error: 'Permission slug must be unique' }, 400)
    }
    return c.json({ success: false, error: 'Failed to create permission' }, 500)
  }
})

// Update permission
permissionsApp.put('/:id', checkPermission('permissions:manage'), async (c) => {
  const caller = await resolveCallerPermissionContext(c)
  const db = getDb(c.env.DB)
  const id = c.req.param('id')
  const body = await c.req.json()

  const existing = await db.select().from(wbPermissions).where(eq(wbPermissions.id, id)).limit(1)
  if (existing.length === 0) {
    return c.json({ success: false, error: 'Permission not found' }, 404)
  }

  const updates: Record<string, unknown> = {}
  if (typeof body.name === 'string' && body.name.trim()) updates.name = body.name.trim()
  if (typeof body.description === 'string' || body.description === null) updates.description = body.description
  if (typeof body.groupName === 'string' && body.groupName.trim()) updates.groupName = body.groupName.trim()

  if (Object.keys(updates).length === 0) {
    return c.json({ success: false, error_code: 'NO_CHANGES', error: 'At least one field to update is required' }, 400)
  }

  await db.update(wbPermissions).set(updates).where(eq(wbPermissions.id, id))
  await logAuditAction(c, {
    userId: caller.actorId ?? undefined,
    action: 'update',
    resourceType: 'permission',
    resourceId: id,
    resourceTitle: existing[0].slug,
    changes: updates,
  })
  return c.json({ success: true })
})

// Delete permission
permissionsApp.delete('/:id', checkPermission('permissions:manage'), async (c) => {
  const caller = await resolveCallerPermissionContext(c)
  const db = getDb(c.env.DB)
  const id = c.req.param('id')

  const existing = await db.select().from(wbPermissions).where(eq(wbPermissions.id, id)).limit(1)
  if (existing.length === 0) {
    return c.json({ success: false, error: 'Permission not found' }, 404)
  }

  const inUseByRoles = await db.select().from(wbRolePermissions).where(eq(wbRolePermissions.permissionId, id)).limit(1)
  if (inUseByRoles.length > 0) {
    return c.json({ success: false, error: 'Cannot delete permission because it is assigned to one or more roles' }, 409)
  }

  await db.delete(wbPermissions).where(eq(wbPermissions.id, id))
  await logAuditAction(c, {
    userId: caller.actorId ?? undefined,
    action: 'delete',
    resourceType: 'permission',
    resourceId: id,
    resourceTitle: existing[0].slug,
  })
  return c.json({ success: true })
})

export default permissionsApp
