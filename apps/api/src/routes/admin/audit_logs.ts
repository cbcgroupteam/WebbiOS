import { Hono } from 'hono'
import { getDb } from '../../db'
import { wbAuditLogs, wbUsers, wbStats } from '@webbios/db/src/schema'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'
import { eq, desc, and, gte, lte, like, or, count } from 'drizzle-orm'

type Bindings = {
  DB: D1Database
  JWT_SECRET: string
}

const auditLogsApp = new Hono<{ Bindings: Bindings }>()

auditLogsApp.use('*', authMiddleware, checkPermission('audit:view'))

auditLogsApp.get('/', async (c) => {
  const db = getDb(c.env.DB)
  const url = new URL(c.req.url)
  const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1)
  const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get('limit') || '20', 10) || 20))
  const timeFilter = url.searchParams.get('timeFilter') || 'all'
  const startDate = url.searchParams.get('startDate')
  const endDate = url.searchParams.get('endDate')
  const searchQuery = url.searchParams.get('search') || ''
  
  const offset = (page - 1) * limit

  const formatSqliteDate = (d: Date) => d.toISOString().replace('T', ' ').substring(0, 19);

  let conditions = undefined;
  
  if (timeFilter !== 'all') {
    const now = new Date();
    
    if (timeFilter === 'custom' && startDate && endDate) {
      const start = new Date(startDate);
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      conditions = and(
        gte(wbAuditLogs.createdAt, formatSqliteDate(start)),
        lte(wbAuditLogs.createdAt, formatSqliteDate(end))
      );
    } else {
      let pastDate = new Date();
      if (timeFilter === 'today') {
        pastDate.setHours(0, 0, 0, 0);
      } else if (timeFilter === 'last7Days') {
        pastDate.setDate(now.getDate() - 7);
      } else if (timeFilter === 'last30Days') {
        pastDate.setDate(now.getDate() - 30);
      } else if (timeFilter === 'thisYear') {
        pastDate = new Date(now.getFullYear(), 0, 1);
      }
      conditions = gte(wbAuditLogs.createdAt, formatSqliteDate(pastDate));
    }
  }

  if (searchQuery) {
    const searchCondition = or(
      like(wbAuditLogs.action, `%${searchQuery}%`),
      like(wbAuditLogs.resourceType, `%${searchQuery}%`),
      like(wbAuditLogs.resourceTitle, `%${searchQuery}%`),
      like(wbUsers.email, `%${searchQuery}%`)
    );
    conditions = conditions ? and(conditions, searchCondition) : searchCondition;
  }

  const logs = await db.select({
    id: wbAuditLogs.id,
    userId: wbAuditLogs.userId,
    action: wbAuditLogs.action,
    resourceType: wbAuditLogs.resourceType,
    resourceId: wbAuditLogs.resourceId,
    resourceTitle: wbAuditLogs.resourceTitle,
    changes: wbAuditLogs.changes,
    route: wbAuditLogs.route,
    method: wbAuditLogs.method,
    ipAddress: wbAuditLogs.ipAddress,
    userAgent: wbAuditLogs.userAgent,
    createdAt: wbAuditLogs.createdAt,
    userEmail: wbUsers.email,
    userFirstName: wbUsers.firstName,
    userLastName: wbUsers.lastName,
  })
  .from(wbAuditLogs)
  .leftJoin(wbUsers, eq(wbAuditLogs.userId, wbUsers.id))
  .where(conditions)
  .orderBy(desc(wbAuditLogs.createdAt))
  .limit(limit)
  .offset(offset)

  const countQuery = db.select({ value: count() }).from(wbAuditLogs)
  if (searchQuery) {
    countQuery.leftJoin(wbUsers, eq(wbAuditLogs.userId, wbUsers.id))
  }
  const totalRes = await countQuery.where(conditions)
  const total = Number(totalRes[0]?.value ?? 0)

  const enrichedLogs = logs.map((row) => {
    let actorType: 'user' | 'api_key' | 'system' = row.userId ? 'user' : 'system'
    let apiKeyId: string | null = null
    let apiKeyName: string | null = null
    let apiKeyPrefix: string | null = null
    if (row.changes) {
      try {
        let parsed: any = typeof row.changes === 'string' ? JSON.parse(row.changes) : row.changes
        if (typeof parsed === 'string') parsed = JSON.parse(parsed)
        if (parsed && typeof parsed === 'object' && parsed._actor && parsed._actor.type === 'api_key') {
          actorType = 'api_key'
          apiKeyId = typeof parsed._actor.apiKeyId === 'string' ? parsed._actor.apiKeyId : null
          apiKeyName = typeof parsed._actor.apiKeyName === 'string' ? parsed._actor.apiKeyName : null
          apiKeyPrefix = typeof parsed._actor.apiKeyPrefix === 'string' ? parsed._actor.apiKeyPrefix : null
        } else if (parsed && typeof parsed === 'object' && parsed.actorType === 'api_key') {
          actorType = 'api_key'
          apiKeyId = typeof parsed.actorSub === 'string' ? parsed.actorSub : null
        }
      } catch {
        // ignore malformed changes JSON
      }
    }
    return {
      ...row,
      actorType,
      apiKeyId,
      apiKeyName,
      apiKeyPrefix,
    }
  })

  return c.json({ data: enrichedLogs, meta: { total, page, limit } })
})

export default auditLogsApp
