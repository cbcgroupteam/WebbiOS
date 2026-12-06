import { Hono } from 'hono'
import { Env } from '../../bindings'
import { getDb } from '../../db'
import { wbSettings, wbRoles, wbRolePermissions, wbMenus, wbWebhooks, wbCronJobs } from '@webbios/db/src/schema'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'

const backupApp = new Hono<{ Bindings: Env }>()
backupApp.use('*', authMiddleware, checkPermission('settings:edit'))

backupApp.get('/export', async (c) => {
  const db = getDb(c.env.DB)
  try {
    const [settings, roles, rolePermissions, menus, webhooks, cronJobs] = await Promise.all([
      db.select().from(wbSettings).all(),
      db.select().from(wbRoles).all(),
      db.select().from(wbRolePermissions).all(),
      db.select().from(wbMenus).all(),
      db.select().from(wbWebhooks).all(),
      db.select().from(wbCronJobs).all()
    ])
    
    const snapshot = {
      version: '1.0',
      timestamp: new Date().toISOString(),
      data: {
        settings,
        roles,
        rolePermissions,
        menus,
        webhooks,
        cronJobs
      }
    }
    
    return c.json({ success: true, snapshot })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

backupApp.post('/import', async (c) => {
  const db = getDb(c.env.DB)
  try {
    const body = await c.req.json()
    if (!body || !body.data) {
      throw new Error('Invalid backup file format')
    }

    const { settings, roles, rolePermissions, menus, webhooks, cronJobs } = body.data
    
    // Process settings
    if (settings && settings.length > 0) {
      for (const s of settings) {
        await db.insert(wbSettings).values(s)
          .onConflictDoUpdate({ target: wbSettings.key, set: s }).run()
      }
    }

    // Process roles
    if (roles && roles.length > 0) {
      for (const r of roles) {
        await db.insert(wbRoles).values(r)
          .onConflictDoUpdate({ target: wbRoles.id, set: r }).run()
      }
    }

    // Process menus
    if (menus && menus.length > 0) {
      for (const m of menus) {
        await db.insert(wbMenus).values(m)
          .onConflictDoUpdate({ target: wbMenus.id, set: m }).run()
      }
    }

    // Process webhooks
    if (webhooks && webhooks.length > 0) {
      for (const w of webhooks) {
        await db.insert(wbWebhooks).values(w)
          .onConflictDoUpdate({ target: wbWebhooks.id, set: w }).run()
      }
    }

    // Process cronJobs
    if (cronJobs && cronJobs.length > 0) {
      for (const cj of cronJobs) {
        await db.insert(wbCronJobs).values(cj)
          .onConflictDoUpdate({ target: wbCronJobs.id, set: cj }).run()
      }
    }
    
    return c.json({ success: true, message: 'Restore completed successfully' })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

export default backupApp
