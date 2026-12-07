import { Hono } from 'hono';
import { Env } from '../../bindings';
import { authMiddleware } from '../../middlewares/auth';
import { checkPermission } from '../../middlewares/rbac';
import { createBodyLimitMiddleware } from '../../middlewares/body-limit';

const MAX_INSTALL_BODY_BYTES = 8 * 1024; // 8 KiB
const MAX_UPGRADE_DB_BODY_BYTES = 4 * 1024; // 4 KiB
const MAX_UPDATE_JSON_DEPTH = 4;

const ALLOWED_INSTALL_KEYS = new Set(['shopId', 'version', 'targetId', 'type', 'previousVersion']);
const ALLOWED_UPDATE_TYPES = new Set(['core', 'app', 'theme']);
const SAFE_IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SAFE_VERSION_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const SECURITY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
} as const;

function jsonResponse(status: 400 | 415 | 500 | 503, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: SECURITY_HEADERS,
  });
}

function isJsonContentType(rawHeader: string | undefined): boolean {
  if (!rawHeader) return false;
  const mediaType = rawHeader.split(';')[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const app = new Hono<{ Bindings: Env }>();

app.use('*', authMiddleware, checkPermission('settings:edit'));

/**
 * POST /v1/admin/updates/install
 *
 * Security invariants (WP-P2-03):
 * - Enforces authMiddleware + checkPermission('settings:edit') + bounded body/depth guard.
 * - Automatic Cloudflare Vectorize provisioning and unauthenticated remote Platform Gateway
 *   dispatch have been removed.
 * - Fails closed with HTTP 503 (`CORE_UPDATE_DISPATCH_DEFERRED`) until a signed release
 *   descriptor and operator-approved rollout workflow are explicitly authorized.
 */
app.post(
  '/install',
  createBodyLimitMiddleware({
    maxBytes: MAX_INSTALL_BODY_BYTES,
    mode: 'json',
    maxJsonDepth: MAX_UPDATE_JSON_DEPTH,
    requireNonEmptyJson: true,
  }),
  async (c) => {
    if (!isJsonContentType(c.req.header('content-type'))) {
      return jsonResponse(415, {
        success: false,
        error_code: 'UNSUPPORTED_MEDIA_TYPE',
        error: 'Content-Type must be application/json',
        message: 'Content-Type must be application/json',
      });
    }

    try {
      const body: unknown = await c.req.json();
      if (!isPlainObject(body)) {
        return jsonResponse(400, {
          success: false,
          error_code: 'INVALID_UPDATE_REQUEST',
          error: 'Update request body must be a JSON object',
          message: 'Update request body must be a JSON object',
        });
      }

      for (const key of Object.keys(body)) {
        if (!ALLOWED_INSTALL_KEYS.has(key)) {
          return jsonResponse(400, {
            success: false,
            error_code: 'UNKNOWN_FIELDS',
            error: 'Update request contains unsupported fields',
            message: 'Update request contains unsupported fields',
          });
        }
      }

      const shopId = typeof body.shopId === 'string' ? body.shopId.trim() : '';
      const targetId = typeof body.targetId === 'string' ? body.targetId.trim() : '';
      const version = typeof body.version === 'string' ? body.version.trim() : '';
      const type = typeof body.type === 'string' ? body.type.trim().toLowerCase() : '';
      const rawPrev = body.previousVersion;

      if (!SAFE_IDENTIFIER_RE.test(shopId)) {
        return jsonResponse(400, {
          success: false,
          error_code: 'INVALID_UPDATE_REQUEST',
          error: 'Missing or invalid shopId',
          message: 'Missing or invalid shopId',
        });
      }
      if (!SAFE_IDENTIFIER_RE.test(targetId)) {
        return jsonResponse(400, {
          success: false,
          error_code: 'INVALID_UPDATE_REQUEST',
          error: 'Missing or invalid targetId',
          message: 'Missing or invalid targetId',
        });
      }
      if (!version || version.length > 64 || !SAFE_VERSION_RE.test(version)) {
        return jsonResponse(400, {
          success: false,
          error_code: 'INVALID_UPDATE_REQUEST',
          error: 'Missing or invalid version',
          message: 'Missing or invalid version',
        });
      }
      if (!ALLOWED_UPDATE_TYPES.has(type)) {
        return jsonResponse(400, {
          success: false,
          error_code: 'INVALID_UPDATE_REQUEST',
          error: 'Invalid update type (allowed: core, app, theme)',
          message: 'Invalid update type (allowed: core, app, theme)',
        });
      }
      if (rawPrev !== undefined && rawPrev !== '') {
        if (
          typeof rawPrev !== 'string' ||
          rawPrev.trim().length > 64 ||
          !SAFE_VERSION_RE.test(rawPrev.trim())
        ) {
          return jsonResponse(400, {
            success: false,
            error_code: 'INVALID_UPDATE_REQUEST',
            error: 'Invalid previousVersion format',
            message: 'Invalid previousVersion format',
          });
        }
      }

      const msg =
        'Core update dispatch is deferred and unavailable until a signed release and operator-approved rollout workflow are authorized.';
      return jsonResponse(503, {
        success: false,
        deferred: true,
        error_code: 'CORE_UPDATE_DISPATCH_DEFERRED',
        error: msg,
        message: msg,
      });
    } catch {
      return jsonResponse(400, {
        success: false,
        error_code: 'INVALID_JSON_BODY',
        error: 'Malformed JSON request body',
        message: 'Malformed JSON request body',
      });
    }
  }
);

/**
 * POST /v1/admin/updates/upgrade-db
 *
 * Security invariants (WP-P2-03):
 * - HTTP-triggered DDL/DML migrations and vertical/CRM table or seed creation have been removed.
 * - Fails closed with HTTP 503 (`HTTP_SCHEMA_UPGRADE_DISABLED`) with zero database writes while
 *   preserving all existing tables, rows, and versioned migration files.
 */
app.post(
  '/upgrade-db',
  createBodyLimitMiddleware({
    maxBytes: MAX_UPGRADE_DB_BODY_BYTES,
    mode: 'json',
    maxJsonDepth: MAX_UPDATE_JSON_DEPTH,
    requireNonEmptyJson: false,
  }),
  async (c) => {
    try {
      const rawText = await c.req.text();
      if (rawText.trim().length > 0) {
        if (!isJsonContentType(c.req.header('content-type'))) {
          return jsonResponse(415, {
            success: false,
            error_code: 'UNSUPPORTED_MEDIA_TYPE',
            error: 'Content-Type must be application/json',
            message: 'Content-Type must be application/json',
          });
        }
        const parsed: unknown = JSON.parse(rawText);
        if (!isPlainObject(parsed) || Object.keys(parsed).length > 0) {
          return jsonResponse(400, {
            success: false,
            error_code: 'INVALID_UPGRADE_REQUEST',
            error: 'Upgrade request does not accept payload parameters',
            message: 'Upgrade request does not accept payload parameters',
          });
        }
      }

      const msg =
        'HTTP-triggered database schema upgrades are disabled. Apply versioned migrations via approved operator workflows.';
      return jsonResponse(503, {
        success: false,
        deferred: true,
        dataPreserved: true,
        error_code: 'HTTP_SCHEMA_UPGRADE_DISABLED',
        error: msg,
        message: msg,
      });
    } catch {
      return jsonResponse(400, {
        success: false,
        error_code: 'INVALID_JSON_BODY',
        error: 'Malformed JSON request body',
        message: 'Malformed JSON request body',
      });
    }
  }
);

export default app;
