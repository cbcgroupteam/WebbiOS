import { Hono } from 'hono'
import { getDb } from '../../db'
import { wbNotifications } from '@webbios/db/src/schema'
import { and, eq, desc, or, isNull } from 'drizzle-orm'
import { authMiddleware } from '../../middlewares/auth'

type Bindings = {
  DB: D1Database
}

const notificationsApp = new Hono<{ Bindings: Bindings }>()

notificationsApp.use('*', authMiddleware)

/**
 * GET /v1/admin/notifications
 * Returns internal notifications for the current user
 */
notificationsApp.get('/', async (c) => {
  const db = getDb(c.env.DB)
  const user = c.get('user')

  try {
    const notifications = await db.select()
      .from(wbNotifications)
      .where(
        or(
          eq(wbNotifications.userId, user.sub),
          isNull(wbNotifications.userId)
        )
      )
      .orderBy(desc(wbNotifications.createdAt))
      .limit(20)

    return c.json({ success: true, data: notifications })
  } catch (error: any) {
    return c.json({ success: false, error: error.message }, 500)
  }
})

/**
 * PATCH /v1/admin/notifications/:id/read
 * Mark a specific notification as read
 */
notificationsApp.patch('/:id/read', async (c) => {
  const db = getDb(c.env.DB)
  const user = c.get('user')
  const notifId = c.req.param('id')

  try {
    await db.update(wbNotifications)
      .set({ isRead: true })
      .where(
        and(
          eq(wbNotifications.id, notifId),
          or(
            eq(wbNotifications.userId, user.sub),
            isNull(wbNotifications.userId)
          )
        )
      )

    return c.json({ success: true })
  } catch (error: any) {
    return c.json({ success: false, error: error.message }, 500)
  }
})

export default notificationsApp
