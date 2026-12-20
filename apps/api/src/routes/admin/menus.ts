import { Hono } from 'hono'
import { getDb } from '../../db'
import { wbMenus, wbRolePermissions, wbRoles, wbUsers, wbPermissions } from '@webbios/db/src/schema'
import { ensureCoreSystemMenus } from '../../foundation/system-menus'
import { buildCanonicalNavigationTree, type InstalledAppNavMetadata } from '../../foundation/navigation-builder'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'
import { eq, asc } from 'drizzle-orm'
import { ulid } from 'ulid'

type Bindings = {
  DB: D1Database
}

const menusApp = new Hono<{ Bindings: Bindings }>()

menusApp.use('*', authMiddleware)

menusApp.get('/', async (c) => {
  const db = getDb(c.env.DB)
  const user = c.get('user')

  if (!user || !user.sub) {
    return c.json({ error: 'Unauthorized' }, 401)
  }

  if (user.authType === 'api_key' || user.role === 'api_client') {
    const scopes = Array.isArray(user.scopes) ? user.scopes : []
    if (!scopes.includes('menus:view') && !scopes.includes('*')) {
      return c.json({ error: 'Forbidden: Insufficient API key scope' }, 403)
    }
  }

  // 1. Fetch user's current role & status from the database (authoritative principal check)
  const dbUserRecords = await db.select({
    roleId: wbUsers.roleId,
    status: wbUsers.status,
    roleSlug: wbRoles.slug,
  })
    .from(wbUsers)
    .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
    .where(eq(wbUsers.id, user.sub as string))
    .limit(1)

  const dbUser = dbUserRecords[0]
  if (!dbUser) {
    return c.json({ error: 'Unauthorized' }, 401)
  }

  // 1b. Narrow additive Core system-menu bootstrap: strictly gated to authenticated genuine human Owner
  //     with active DB principal & current DB owner role (never triggered by staff/admin/API keys).
  const isGenuineHumanOwner =
    user.authType !== 'api_key' &&
    user.role === 'owner' &&
    dbUser.roleSlug === 'owner' &&
    dbUser.status === 'active'

  if (isGenuineHumanOwner) {
    try {
      const bootstrapResult = await ensureCoreSystemMenus(c.env.DB, String(user.sub))
      if (bootstrapResult.action === 'fail_closed') {
        console.warn('[menus] core system-menu bootstrap failed closed:', bootstrapResult.reason)
      }
    } catch (err) {
      // Never mask failure in cache; proceed safely with existing read-only menu query
      console.warn('[menus] core system-menu bootstrap error:', err instanceof Error ? err.message : 'unknown')
    }
  }

  // 2. Get all visible Menus
  const allMenusResultRaw = await db.select()
    .from(wbMenus)
    .where(eq(wbMenus.isVisible, true))
    .orderBy(asc(wbMenus.position))

  // Explicitly ensure isCategory is a boolean
  const allMenusResult = allMenusResultRaw.map(m => ({
    ...m,
    isCategory: Boolean(m.isCategory) || (m as any).is_category === 1 || (m as any).is_category === true
  }))

  let allowedMenus = allMenusResult;

  if (user.role !== 'owner') {
    // Get permission slugs of current user
    const userPerms = await db.select({ slug: wbPermissions.slug })
      .from(wbRolePermissions)
      .innerJoin(wbPermissions, eq(wbRolePermissions.permissionId, wbPermissions.id))
      .where(eq(wbRolePermissions.roleId, dbUser.roleId))

    const permSlugs = userPerms.map(p => p.slug)

    // Filter Menus based on permissionSlug
    allowedMenus = allMenusResult.filter(menu => {
      if (!menu.permissionSlug) return true // No permission required
      return permSlugs.includes(menu.permissionSlug) // User has permission
    })
  }

  // 3. Query authoritative local installation status so disabled/uninstalled/failed apps
  //    never leak stale menu rows (fail-closed if table is present).
  let installations: InstalledAppNavMetadata[] | undefined
  try {
    const instRes = await c.env.DB
      .prepare(`SELECT slug, status, manifest_json FROM wb_local_installations`)
      .all<{ slug: string; status: string; manifest_json?: string | null }>()
    const rows = Array.isArray(instRes?.results) ? instRes.results : []
    installations = rows.map((r) => {
      let displayName: string | null = null
      let icon: string | null = null
      if (typeof r.manifest_json === 'string' && r.manifest_json.trim()) {
        try {
          const parsed = JSON.parse(r.manifest_json)
          if (typeof parsed?.identity?.name === 'string' && parsed.identity.name.trim()) {
            displayName = parsed.identity.name.trim()
          }
          if (typeof parsed?.identity?.icon === 'string' && parsed.identity.icon.trim()) {
            icon = parsed.identity.icon.trim()
          }
        } catch {
          // ignore malformed manifest metadata; fallback to slug formatting
        }
      }
      return { slug: String(r.slug), status: String(r.status), displayName, icon }
    })
  } catch {
    // Minimal test fixtures without wb_local_installations continue safely
    installations = undefined
  }

  // 4. Build authoritative zone-ordered navigation tree with dynamic app groups
  const menuTree = buildCanonicalNavigationTree({
    menus: allowedMenus.map((m) => ({
      id: m.id,
      label: m.label,
      icon: m.icon,
      path: m.path,
      parentId: m.parentId,
      permissionSlug: m.permissionSlug,
      appSlug: m.appSlug,
      position: m.position,
      isVisible: m.isVisible,
      isSystem: m.isSystem,
      isCategory: m.isCategory,
      translations: m.translations as string | Record<string, unknown> | null | undefined,
    })),
    installations,
  })

  return c.json({ data: menuTree })
})

// Create Menu
menusApp.post('/', checkPermission('menus:manage'), async (c) => {
  try {
    const db = getDb(c.env.DB)
    const body = await c.req.json()
    
    const newMenu = {
      ...body,
      id: body.id || ulid()
    }

    await db.insert(wbMenus).values(newMenu)
    return c.json({ success: true, data: newMenu })
  } catch (error: any) {
    return c.json({ success: false, error: error.message }, 500)
  }
})

// Update Menu
menusApp.put('/:id', checkPermission('menus:manage'), async (c) => {
  try {
    const db = getDb(c.env.DB)
    const id = c.req.param('id')
    const body = await c.req.json()

    // Get current menu to check
    const existingRows = await db.select().from(wbMenus).where(eq(wbMenus.id, id)).limit(1)
    const existing = existingRows[0]
    if (!existing) {
      return c.json({ success: false, error: 'Menu not found' }, 404)
    }

    if (existing.isSystem) {
      // If system menu, only allow updating label, icon, translations, isVisible
      delete body.path
      delete body.permissionSlug
      delete body.parentId
      delete body.position
      delete body.isSystem
    }

    await db.update(wbMenus).set(body).where(eq(wbMenus.id, id))
    return c.json({ success: true })
  } catch (error: any) {
    return c.json({ success: false, error: error.message }, 500)
  }
})

// Batch Reorder Menus
menusApp.post('/reorder', checkPermission('menus:manage'), async (c) => {
  const db = getDb(c.env.DB)
  const body = await c.req.json()
  const items: { id: string, parentId: string | null, position: number }[] = body.items

  if (!items || !Array.isArray(items)) {
    return c.json({ error: 'Invalid payload: items array required' }, 400)
  }

  // Get system menus to exclude from reordering
  const systemMenusRows = await db.select({ id: wbMenus.id }).from(wbMenus).where(eq(wbMenus.isSystem, true))
  const systemMenuIds = systemMenusRows.map(r => r.id)

  // Update each menu sequentially within one request
  for (const item of items) {
    if (systemMenuIds.includes(item.id)) {
      continue; // Skip updating position/parentId for system menus
    }
    await db.update(wbMenus).set({
      parentId: item.parentId,
      position: item.position
    }).where(eq(wbMenus.id, item.id))
  }

  return c.json({ success: true })
})

// Delete Menu
menusApp.delete('/:id', checkPermission('menus:manage'), async (c) => {
  const db = getDb(c.env.DB)
  const id = c.req.param('id')

  const existingRows = await db.select({ isSystem: wbMenus.isSystem }).from(wbMenus).where(eq(wbMenus.id, id)).limit(1)
  if (existingRows[0]?.isSystem) {
    return c.json({ success: false, error: 'Cannot delete system menu' }, 403)
  }

  await db.delete(wbMenus).where(eq(wbMenus.id, id))
  return c.json({ success: true })
})

export default menusApp
