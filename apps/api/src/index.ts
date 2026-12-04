import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { seed } from '@webbios/db/src/seed'

type Bindings = {
  DB: D1Database
  JWT_SECRET: string
  STORAGE: R2Bucket
}

const app = new Hono<{ Bindings: Bindings }>()

app.use('*', cors())

app.get('/', (c) => {
  return c.json({
    name: 'WebbiOS Core API',
    version: '2.0.0',
    architecture: '4-Layer',
    status: 'online'
  })
})

app.post('/seed', async (c) => {
  try {
    await seed(c.env)
    return c.json({ success: true, message: 'Core Kernel database seeded successfully' })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

import { getDb } from './db'
import { wbUsers, wbRoles } from '@webbios/db/src/schema'
import { eq } from 'drizzle-orm'
import { hashPassword } from './utils/crypto'
import { ulid } from 'ulid'

app.post('/setup-owner', async (c) => {
  try {
    const db = getDb(c.env.DB)
    const ownerRole = await db.select().from(wbRoles).where(eq(wbRoles.slug, 'owner')).limit(1)
    if (ownerRole.length === 0) return c.json({ error: 'Owner role not found. Run /seed first.' }, 404)

    const existingUser = await db.select().from(wbUsers).where(eq(wbUsers.email, 'admin@webbios.local')).limit(1)
    if (existingUser.length > 0) return c.json({ error: 'Owner already exists' }, 400)

    const pwdHash = await hashPassword('Admin@123')
    await db.insert(wbUsers).values({
      id: ulid(),
      email: 'admin@webbios.local',
      passwordHash: pwdHash,
      firstName: 'System',
      lastName: 'Admin',
      roleId: ownerRole[0].id,
      status: 'active',
    })
    return c.json({ success: true, message: 'Owner created: admin@webbios.local / Admin@123' })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

import authApp from './routes/admin/auth'
import dashboardApp from './routes/admin/dashboard'
import menusApp from './routes/admin/menus'
import permissionsApp from './routes/admin/permissions'
import rolesApp from './routes/admin/roles'
import updatesApp from './routes/admin/updates'
import settingsApp from './routes/admin/settings'
import webhooksApp from './routes/admin/webhooks'
import mediaApp from './routes/admin/media'
import marketplaceApp from './routes/admin/marketplace'
import appsApp from './routes/admin/apps'
import usersApp from './routes/admin/users'
import auditLogsApp from './routes/admin/audit_logs'
import apiKeysApp from './routes/admin/api_keys'
import notificationsApp from './routes/admin/notifications'
import cronJobsApp from './routes/admin/cron_jobs'
import backupApp from './routes/admin/backup'
import cloudflareApp from './routes/admin/cloudflare'
import aiApp from './routes/admin/ai'
import chatbotApp from './routes/admin/chatbot'

import storefrontConfigApp from './routes/storefront/config'
import publicApp from './routes/public'

app.route('/v1/public', publicApp)
app.route('/v1/admin/auth', authApp)
app.route('/v1/admin/dashboard', dashboardApp)
app.route('/v1/admin/menus', menusApp)
app.route('/v1/admin/permissions', permissionsApp)
app.route('/v1/admin/roles', rolesApp)
app.route('/v1/admin/updates', updatesApp)
app.route('/v1/admin/settings', settingsApp)
app.route('/v1/admin/webhooks', webhooksApp)
app.route('/v1/admin/media', mediaApp)
app.route('/v1/admin/marketplace', marketplaceApp)
app.route('/v1/admin/apps', appsApp)
app.route('/v1/admin/users', usersApp)
app.route('/v1/admin/audit-logs', auditLogsApp)
app.route('/v1/admin/api-keys', apiKeysApp)
app.route('/v1/admin/notifications', notificationsApp)
app.route('/v1/admin/cron-jobs', cronJobsApp)
app.route('/v1/admin/backup', backupApp)
app.route('/v1/admin/cloudflare', cloudflareApp)
app.route('/v1/admin/ai', aiApp)
app.route('/v1/admin/chatbot', chatbotApp)

// Gateway: Forward CRM requests to CRM Worker via Service Binding
app.all('/v1/admin/crm/*', async (c) => {
  const url = new URL(c.req.url);
  const crmPath = url.pathname.replace('/v1/admin/crm', '') || '/';
  const crmApi = c.env.CRM_API;

  if (crmApi) {
    try {
      const targetUrl = new URL(crmPath + url.search, 'https://wb-api-crm.internal');
      const res = await crmApi.fetch(targetUrl.toString(), {
        method: c.req.method,
        headers: c.req.raw.headers,
        body: c.req.method !== 'GET' && c.req.method !== 'HEAD' ? c.req.raw.body : undefined,
      });

      return new Response(res.body, {
        status: res.status,
        headers: res.headers,
      });
    } catch (err: any) {
      console.warn('CRM Service binding error:', err);
      return c.json({ success: false, error: 'CRM App Service Binding unavailable' }, 503);
    }
  }

  return c.json({ success: false, error: 'CRM App Service Binding not bound' }, 404);
});

// Storefront routes
app.route('/v1/storefront/config', storefrontConfigApp)

import { ragSyncHandler } from './cron/rag-sync';

export default {
  async fetch(request: Request, env: Bindings, ctx: ExecutionContext) {
    const url = new URL(request.url);
    
    // Route to API if hostname starts with api. or path starts with /v1/ or /setup-owner or /seed
    if (url.hostname.startsWith('api.') || url.pathname.startsWith('/v1/') || url.pathname === '/seed' || url.pathname === '/setup-owner') {
      return app.fetch(request, env, ctx);
    }

    // API Worker no longer serves Dashboard static files. 
    // They are served directly from Cloudflare Pages.
    return new Response('Not Found', { status: 404 });
  },
  async scheduled(event: ScheduledEvent, env: Bindings, ctx: ExecutionContext) {
    await ragSyncHandler(env as any, ctx);
  },
  async queue(batch: MessageBatch<any>, env: Bindings, ctx: ExecutionContext) {
    for (const message of batch.messages) {
      const eventData = message.body;
      console.log(`[Queue Consumer] Processing event: ${eventData?.event} (ID: ${eventData?.id})`, eventData);
      message.ack();
    }
  }
}
