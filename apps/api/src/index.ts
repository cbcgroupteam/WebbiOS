import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { authMiddleware } from './middlewares/auth'
import { checkPermission } from './middlewares/rbac'

import { Env } from './bindings'

function parseExactOriginList(raw: string | undefined, opts: { localhostOnly?: boolean } = {}): Set<string> {
  const result = new Set<string>()
  if (!raw || typeof raw !== 'string') return result
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim()
    if (!trimmed || trimmed.includes('*')) continue
    try {
      const parsed = new URL(trimmed)
      if (parsed.username || parsed.password || parsed.search || parsed.hash) continue
      if (parsed.pathname !== '/' && parsed.pathname !== '') continue
      const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1'
      if (opts.localhostOnly) {
        if (isLocalhost && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
          result.add(parsed.origin)
        }
        continue
      }
      if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocalhost)) {
        result.add(parsed.origin)
      }
    } catch {
      // Ignore malformed origin entry fail-closed
    }
  }
  return result
}

export interface ResolveOriginOptions {
  pathname?: string
  publicAllowedOrigins?: string
  allowedLocalDevOrigins?: string
  adminOrigin?: string
}

/**
 * Strict fail-closed CORS origin allowlist resolver (R2-IR-01).
 * - Zero hardcoded developer-domain fallback when ALLOWED_ORIGINS is omitted.
 * - Zero implicit localhost acceptance when ALLOWED_LOCAL_DEV_ORIGINS is omitted.
 * - Scopes PUBLIC_ALLOWED_ORIGINS strictly to `/v1/public` storefront/public routes.
 */
export function resolveAllowedOrigin(
  origin: string | undefined,
  configuredOrigins?: string,
  options: ResolveOriginOptions = {}
): string {
  if (!origin || typeof origin !== 'string') return ''
  const trimmed = origin.trim()
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return ''

  let normalizedOrigin: string
  try {
    const parsed = new URL(trimmed)
    if (parsed.username || parsed.password) return ''
    if (parsed.origin !== trimmed) return ''
    normalizedOrigin = parsed.origin
  } catch {
    return ''
  }

  const allowed = parseExactOriginList(configuredOrigins)
  for (const o of parseExactOriginList(options.adminOrigin)) {
    allowed.add(o)
  }
  for (const o of parseExactOriginList(options.allowedLocalDevOrigins, { localhostOnly: true })) {
    allowed.add(o)
  }
  const pathname = options.pathname || ''
  if (pathname === '/v1/public' || pathname.startsWith('/v1/public/')) {
    for (const o of parseExactOriginList(options.publicAllowedOrigins)) {
      allowed.add(o)
    }
  }

  return allowed.has(normalizedOrigin) ? normalizedOrigin : ''
}

const app = new Hono<{ Bindings: Env }>()

app.use(
  '*',
  cors({
    origin: (origin, c) =>
      resolveAllowedOrigin(origin, c.env?.ALLOWED_ORIGINS, {
        pathname: new URL(c.req.url).pathname,
        publicAllowedOrigins: c.env?.PUBLIC_ALLOWED_ORIGINS,
        allowedLocalDevOrigins: c.env?.ALLOWED_LOCAL_DEV_ORIGINS,
        adminOrigin: c.env?.CORE_ADMIN_ORIGIN,
      }),
    allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-Correlation-Id', 'Idempotency-Key', 'X-Idempotency-Key', 'If-Match'],
    exposeHeaders: ['ETag'],
    credentials: true,
    maxAge: 600,
  })
)

app.get('/', (c) => {
  const coreVersion = (c.env?.CORE_RELEASE_VERSION || '').trim() || null
  const apiVersion = (c.env?.CORE_API_VERSION || '').trim() || null
  const observed = coreVersion || apiVersion
  return c.json(
    {
      name: 'WebbiOS Core API',
      version: observed ?? 'unverified-local',
      apiVersion,
      versionObserved: observed !== null,
      architecture: '4-Layer',
      status: 'online',
    },
    200,
    {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    }
  )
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
import workspaceApp from './routes/admin/workspace'
import timelineApp from './routes/admin/timeline'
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

import gatewayApp, { canonicalAdminGatewayApp } from './routes/gateway'
import brokerApp from './routes/broker'
import executorApp from './routes/executor'
import publicApp from './routes/public'

// Mount Generic App Gateway, Core JWKS, Core Broker & Executor Boundary BEFORE public catch-all (/:folder/:file)
app.route('/', gatewayApp)
app.route('/', brokerApp)
app.route('/v1/executor', executorApp)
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
app.route('/v1/admin/workspace', workspaceApp)
app.route('/v1/admin/timeline', timelineApp)
// Canonical App Admin Gateway (`/v1/admin/apps/:slug/{resource}`) mounted AFTER Core Lifecycle
// `/v1/admin/apps` routes so Core Lifecycle endpoints always take strict precedence.
app.route('/', canonicalAdminGatewayApp)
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

// Legacy static CRM Service Binding proxy is permanently disabled fail-closed (returns 503 for
// authorized callers regardless of CRM_API binding, with zero outbound calls or raw auth forwarding).
// All app traffic must route through Generic App Gateway (/v1/apps/:slug/*) with signed delegation.
app.all('/v1/admin/crm/*', authMiddleware, checkPermission('apps:view'), (c) => {
  return c.json(
    {
      success: false,
      error_code: 'LEGACY_CRM_PROXY_DISABLED',
      error: 'Legacy static CRM proxy is disabled. Route app traffic through Generic App Gateway (/v1/apps/crm/*).',
    },
    503,
    {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    }
  )
})

import { ragSyncHandler } from './cron/rag-sync';

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);
    
    // Route to API only if hostname starts with api. or path starts with /v1/ (runtime bootstrap routes are disabled)
    if (url.hostname.startsWith('api.') || url.pathname.startsWith('/v1/')) {
      return app.fetch(request, env, ctx);
    }

    // API Worker no longer serves Dashboard static files. 
    // They are served directly from Cloudflare Pages.
    return new Response('Not Found', { status: 404 });
  },
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    await ragSyncHandler(env as any, ctx);
  },
  async queue(batch: MessageBatch<any>, env: Env, ctx: ExecutionContext) {
    for (const message of batch.messages) {
      const eventData = message.body;
      console.log(`[Queue Consumer] Processing event: ${eventData?.event} (ID: ${eventData?.id})`, eventData);
      message.ack();
    }
  }
}
