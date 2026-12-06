import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { authMiddleware } from './middlewares/auth'
import { checkPermission } from './middlewares/rbac'

type Bindings = {
  DB: D1Database
  JWT_SECRET: string
  STORAGE: R2Bucket
  CRM_API?: Fetcher
  ALLOWED_ORIGINS?: string
  CORE_INSTANCE_ID?: string
  CORE_ISSUER?: string
  CORE_SIGNING_PRIVATE_KEY_JWK?: string
  CORE_SIGNING_KEY_ID?: string
  GATEWAY_ALLOWED_ZONE_SUFFIX?: string
  GATEWAY_REQUEST_TIMEOUT_MS?: string
  PRIVATE_STORAGE?: R2Bucket
  RELEASE_PUBLISHER_JWKS_JSON?: string
}

const DEFAULT_ALLOWED_ORIGINS = [
  'https://admin.webbios.dev',
  'https://webbios.dev',
  'https://docs.webbios.dev',
  'https://wiki.webbios.dev',
]

export function resolveAllowedOrigin(origin: string | undefined, configuredOrigins?: string): string {
  if (!origin) return ''
  const allowlist = configuredOrigins
    ? configuredOrigins.split(',').map((o) => o.trim()).filter(Boolean)
    : DEFAULT_ALLOWED_ORIGINS

  if (allowlist.includes(origin)) {
    return origin
  }

  try {
    const parsed = new URL(origin)
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return origin
    }
  } catch {
    return ''
  }

  return ''
}

const app = new Hono<{ Bindings: Bindings }>()

app.use(
  '*',
  cors({
    origin: (origin, c) => resolveAllowedOrigin(origin, c.env?.ALLOWED_ORIGINS),
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-Correlation-Id', 'Idempotency-Key'],
    credentials: true,
    maxAge: 600,
  })
)

app.get('/', (c) => {
  return c.json({
    name: 'WebbiOS Core API',
    version: '2.0.0',
    architecture: '4-Layer',
    status: 'online'
  })
})

// Runtime bootstrap endpoints are permanently disabled (fail-closed)
app.post('/seed', (c) => {
  return c.json({ success: false, error: 'Forbidden: Runtime bootstrap endpoints are disabled' }, 403)
})

app.post('/setup-owner', (c) => {
  return c.json({ success: false, error: 'Forbidden: Runtime bootstrap endpoints are disabled' }, 403)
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
import themesApp from './routes/admin/themes'

import gatewayApp from './routes/gateway'
import brokerApp from './routes/broker'
import publicApp from './routes/public'

// Mount Generic App Gateway, Core JWKS & Core Broker BEFORE public catch-all (/:folder/:file)
app.route('/', gatewayApp)
app.route('/', brokerApp)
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
app.route('/v1/admin/themes', themesApp)

// Gateway: Forward CRM requests to CRM Worker via Service Binding (authenticated + RBAC)
app.all('/v1/admin/crm/*', authMiddleware, checkPermission('apps:view'), async (c) => {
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

import { ragSyncHandler } from './cron/rag-sync';

export default {
  async fetch(request: Request, env: Bindings, ctx: ExecutionContext) {
    const url = new URL(request.url);
    
    // Route to API only if hostname starts with api. or path starts with /v1/ (runtime bootstrap routes are disabled)
    if (url.hostname.startsWith('api.') || url.pathname.startsWith('/v1/')) {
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
