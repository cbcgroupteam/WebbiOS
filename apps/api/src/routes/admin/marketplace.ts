import { Hono } from 'hono';
import { Env } from '../../bindings';
import { authMiddleware } from '../../middlewares/auth';
import { checkPermission } from '../../middlewares/rbac';
import { fetchBoundedControlPlaneJson, resolveNormalizedHttpsBaseUrl } from '../../foundation/registry-repo';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
} as const;

const ALLOWED_DISCOVERY_CHANNELS = new Set(['dev', 'preview']);

const app = new Hono<{ Bindings: Env }>();

app.use('*', authMiddleware, checkPermission('apps:view'));

/**
 * Authenticated read-only app catalog discovery via the configured Control Plane
 * (`/api/v1/control-plane/catalog`). Fails closed when unconfigured or offline without
 * impacting active instance apps. Stable channel remains explicitly deferred (503).
 */
app.get('/apps', async (c) => {
  const rawChannel = (c.req.query('channel') || 'preview').trim().toLowerCase();
  if (rawChannel === 'stable') {
    return c.json(
      {
        success: false,
        deferred: true,
        error_code: 'STABLE_CHANNEL_DEFERRED',
        error: 'Stable release channel discovery is deferred until formal channel promotion approval.',
        data: [],
      },
      503,
      NO_STORE_HEADERS
    );
  }
  if (!ALLOWED_DISCOVERY_CHANNELS.has(rawChannel)) {
    return c.json(
      {
        success: false,
        error_code: 'INVALID_CHANNEL',
        error: 'Channel must be one of: dev, preview',
        data: [],
      },
      400,
      NO_STORE_HEADERS
    );
  }

  const baseUrl = resolveNormalizedHttpsBaseUrl(c.env?.PLATFORM_CONTROL_PLANE_URL);
  const readToken = (c.env?.PLATFORM_RELEASE_READ_TOKEN || '').trim();
  if (!baseUrl || !readToken) {
    return c.json(
      {
        success: false,
        deferred: true,
        error_code: 'CONTROL_PLANE_UNCONFIGURED',
        error: 'Authenticated Control Plane URL or release:read token is not configured for this instance.',
        channel: rawChannel,
        data: [],
      },
      503,
      NO_STORE_HEADERS
    );
  }

  const rawLimit = Number.parseInt(c.req.query('limit') || '20', 10);
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 50 ? rawLimit : 20;

  const res = await fetchBoundedControlPlaneJson({
    baseUrl,
    pathWithQuery: `/api/v1/control-plane/catalog?artifactType=app&channel=${encodeURIComponent(rawChannel)}&limit=${limit}`,
    bearerToken: readToken,
  });

  if (!res.ok) {
    const errRes = res as { ok: false; status: number; code: string; error: string };
    const status = (errRes.status === 404 || errRes.status === 410 || errRes.status === 502 || errRes.status === 503 || errRes.status === 504
      ? errRes.status
      : 502) as 404 | 410 | 502 | 503 | 504;
    return c.json(
      {
        success: false,
        error_code: errRes.code,
        error: errRes.error,
        channel: rawChannel,
        data: [],
      },
      status,
      NO_STORE_HEADERS
    );
  }

  const items = Array.isArray(res.data.items)
    ? res.data.items
    : Array.isArray(res.data.data)
      ? res.data.data
      : [];

  return c.json(
    {
      success: true,
      channel: rawChannel,
      data: items,
    },
    200,
    NO_STORE_HEADERS
  );
});

export default app;
