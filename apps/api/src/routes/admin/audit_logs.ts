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
  const page = parseInt(url.searchParams.get('page') || '1')
  const limit = parseInt(url.searchParams.get('limit') || '20')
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
  })
  .from(wbAuditLogs)
  .leftJoin(wbUsers, eq(wbAuditLogs.userId, wbUsers.id))
  .where(conditions)
  .orderBy(desc(wbAuditLogs.createdAt))
  .limit(limit)
  .offset(offset)

  let total = 0;
  if (timeFilter === 'all' && !searchQuery) {
    const statRes = await db.select({ value: wbStats.value }).from(wbStats).where(
      and(
        eq(wbStats.appSlug, 'system'),
        eq(wbStats.entity, 'audit_log'),
        eq(wbStats.metric, 'total')
      )
    ).limit(1);
    total = statRes[0]?.value || 0;
  } else {
    // We must apply the same joins if searchQuery involves wbUsers
    const countQuery = db.select({ value: count() }).from(wbAuditLogs);
    if (searchQuery) {
       countQuery.leftJoin(wbUsers, eq(wbAuditLogs.userId, wbUsers.id));
    }
    const totalRes = await countQuery.where(conditions);
    total = totalRes[0].value;
  }

  return c.json({ data: logs, meta: { total, page, limit } })
})

export default auditLogsApp
