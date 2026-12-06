import { Context, Next } from 'hono'
import { getDb } from '../db'
import { wbUsers, wbRoles, wbRolePermissions, wbUserPermissions, wbPermissions } from '@webbios/db/src/schema'
import { and, eq } from 'drizzle-orm'

export function checkPermission(requiredPermission: string) {
  return async (c: Context, next: Next) => {
    const userPayload = c.get('user')
    if (!userPayload || !userPayload.sub) {
      return c.json({ error: 'Unauthorized' }, 401)
    }

    // 1. API Key authorization (deny-by-default based on explicit scopes)
    if (userPayload.authType === 'api_key' || userPayload.role === 'api_client') {
      const scopes = Array.isArray(userPayload.scopes) ? userPayload.scopes : []
      if (scopes.includes(requiredPermission) || scopes.includes('*')) {
        return await next()
      }
      return c.json({ error: 'Forbidden: Insufficient API key scope' }, 403)
    }

    if (!c.env?.DB) {
      return c.json({ error: 'Forbidden: Authorization storage unavailable' }, 500)
    }

    const db = getDb(c.env.DB)

    // 2. Verify active caller & authoritative role in DB (never trust JWT role claim alone)
    const callerRecords = await db
      .select({
        id: wbUsers.id,
        status: wbUsers.status,
        roleSlug: wbRoles.slug,
      })
      .from(wbUsers)
      .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
      .where(and(eq(wbUsers.id, userPayload.sub), eq(wbUsers.status, 'active')))
      .limit(1)

    const caller = callerRecords[0]
    if (!caller) {
      return c.json({ error: 'Forbidden: Account inactive or not found' }, 403)
    }

    if (caller.roleSlug === 'owner') {
      return await next()
    }

    // 3. Check role-based permission for THIS specific active caller
    const rolePermResult = await db
      .select({ id: wbPermissions.id })
      .from(wbUsers)
      .innerJoin(wbRolePermissions, eq(wbUsers.roleId, wbRolePermissions.roleId))
      .innerJoin(wbPermissions, eq(wbRolePermissions.permissionId, wbPermissions.id))
      .where(
        and(
          eq(wbUsers.id, caller.id),
          eq(wbUsers.status, 'active'),
          eq(wbPermissions.slug, requiredPermission)
        )
      )
      .limit(1)

    if (rolePermResult.length > 0) {
      return await next()
    }

    // 4. Check direct user permission override for THIS specific active caller
    const userPermResult = await db
      .select({ id: wbPermissions.id })
      .from(wbUserPermissions)
      .innerJoin(wbPermissions, eq(wbUserPermissions.permissionId, wbPermissions.id))
      .where(
        and(
          eq(wbUserPermissions.userId, caller.id),
          eq(wbPermissions.slug, requiredPermission)
        )
      )
      .limit(1)

    if (userPermResult.length > 0) {
      return await next()
    }

    return c.json({ error: 'Forbidden: Insufficient permissions' }, 403)
  }
}
