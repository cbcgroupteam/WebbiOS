import { Hono } from 'hono'
import { getDb } from '../../db'
import { wbCronJobs } from '@webbios/db/src/schema'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'
import { eq, desc, like, sql } from 'drizzle-orm'
import { ulid } from 'ulid'

type Bindings = {
  DB: D1Database
  JWT_SECRET: string
}

const cronJobsApp = new Hono<{ Bindings: Bindings }>()

cronJobsApp.use('*', authMiddleware)

// Get all cron jobs
cronJobsApp.get('/', checkPermission('settings:view'), async (c) => {
  const db = getDb(c.env.DB)
  const url = new URL(c.req.url)
  const search = url.searchParams.get('search') || ''
  
  let query = db.select().from(wbCronJobs)
  
  if (search) {
    query = query.where(like(wbCronJobs.name, `%${search}%`)) as any
  }
  
  const jobs = await query.orderBy(desc(wbCronJobs.createdAt))
  
  return c.json({ data: jobs, meta: { total: jobs.length } })
})

// Create cron job
cronJobsApp.post('/', checkPermission('settings:edit'), async (c) => {
  const db = getDb(c.env.DB)
  const body = await c.req.json()
  
  const jobId = ulid()
  
  // Basic calculation for nextRunAt if cron is specified (for mock/dashboard purposes)
  // Real implementation would use cron-parser, but we set it to future or now
  const nextRunAt = new Date(Date.now() + 1000 * 60 * 60).toISOString().replace('T', ' ').substring(0, 19)
  
  let payloadStr = '{}';
  try {
    if (typeof body.payload === 'object') {
      payloadStr = JSON.stringify(body.payload);
    } else if (typeof body.payload === 'string') {
      JSON.parse(body.payload); // validate
      payloadStr = body.payload;
    }
  } catch (e) {
    return c.json({ success: false, error: 'Invalid JSON payload' }, 400);
  }

  const newJob = {
    id: jobId,
    name: body.name,
    taskType: body.taskType,
    payload: payloadStr,
    cronExpression: body.cronExpression || null,
    nextRunAt: nextRunAt,
    status: 'active',
  }

  try {
    await db.insert(wbCronJobs).values(newJob)
    
    // Fetch it back to get default fields
    const created = await db.select().from(wbCronJobs).where(eq(wbCronJobs.id, jobId)).limit(1)
    
    return c.json({ success: true, data: created[0] })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

// Update cron job status (pause/resume)
cronJobsApp.put('/:id/status', checkPermission('settings:edit'), async (c) => {
  const db = getDb(c.env.DB)
  const jobId = c.req.param('id')
  const body = await c.req.json()

  if (body.status !== 'active' && body.status !== 'paused') {
    return c.json({ success: false, error: 'Invalid status' }, 400)
  }

  try {
    await db.update(wbCronJobs)
      .set({ status: body.status, updatedAt: new Date().toISOString().replace('T', ' ').substring(0, 19) })
      .where(eq(wbCronJobs.id, jobId))
      
    const updated = await db.select().from(wbCronJobs).where(eq(wbCronJobs.id, jobId)).limit(1)
    
    return c.json({ success: true, data: updated[0] })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

// Delete cron job
cronJobsApp.delete('/:id', checkPermission('settings:edit'), async (c) => {
  const db = getDb(c.env.DB)
  const jobId = c.req.param('id')

  try {
    await db.delete(wbCronJobs).where(eq(wbCronJobs.id, jobId))
    return c.json({ success: true })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

export default cronJobsApp
