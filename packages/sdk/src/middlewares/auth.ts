import { Context, Next } from 'hono';
import { verify } from 'hono/jwt';
import { DELEGATION_HEADER_NAME, DELEGATION_JWT_TYP } from './delegation';

async function sha256(message: string) {
  const msgBuffer = new TextEncoder().encode(message);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

function isDelegationJwtHeader(token: string): boolean {
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return false;
  try {
    const b64 = token.slice(0, dotIdx).replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded)) as Record<string, unknown>;
    return parsed?.typ === DELEGATION_JWT_TYP || parsed?.alg === 'ES256';
  } catch {
    return false;
  }
}

/**
 * Legacy HS256 JWT + shared-D1 API Key authentication middleware.
 *
 * @deprecated Since `@webbios/sdk@2.0.0-rc.1`. Retained strictly for backward compatibility with
 * legacy shared-DB App consumers; new isolated App Workers MUST use `createDelegationAuthMiddleware`
 * and `requireDelegatedScopes` (ES256 `wb-delegation+jwt`, mandatory `epoch`, hard `TTL <= 60s`)
 * per `architecture/AUTH_RBAC_AND_DATA_ISOLATION.md` (`v1.1.0 — OFFICIAL — EFFECTIVE`).
 *
 * Isolation & known limitation notice (WP-P2-03):
 * - Retained strictly for backward compatibility with legacy shared-DB App consumers
 *   and existing baseline contracts. Does NOT perform Core `wb_sessions` revocation lookup
 *   (changing this would break legacy consumers/tests issuing HS256 JWTs without `sid` / `wb_sessions`).
 * - Refuses fail-closed any `X-WebbiOS-Delegation` header or ES256 `wb-delegation+jwt` token
 *   to prevent silent downgrade from Foundation Delegation Auth to legacy HS256 auth.
 * - New isolated App Workers MUST use `createDelegationAuthMiddleware` + `requireDelegatedScopes`.
 */
export async function authMiddleware(c: Context<any>, next: Next) {
  if (c.req.header(DELEGATION_HEADER_NAME)?.trim()) {
    return c.json(
      {
        success: false,
        error: 'Unauthorized: Delegation requests must use createDelegationAuthMiddleware (no legacy downgrade)',
      },
      401
    );
  }

  const authHeader = c.req.header('Authorization');

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ success: false, error: 'Unauthorized: Missing or invalid token' }, 401);
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return c.json({ success: false, error: 'Unauthorized: Missing or invalid token' }, 401);
  }

  if (isDelegationJwtHeader(token)) {
    return c.json(
      {
        success: false,
        error: 'Unauthorized: ES256 delegation tokens cannot be verified by legacy HS256 authMiddleware',
      },
      401
    );
  }

  // Dual Auth: API Key Logic (fail-closed, authoritative D1 lookup — no KV authorization cache)
  if (token.startsWith('wb_sk_')) {
    if (!c.env?.DB) {
      return c.json({ success: false, error: 'Authentication service misconfigured' }, 500);
    }

    try {
      const secretHash = await sha256(token);

      // Authoritative D1 Lookup on every request to prevent stale revocation or scope drift
      const query = `SELECT id, scopes, expires_at FROM wb_api_keys WHERE secret_hash = ? AND status = 'active'`;
      const result = (await c.env.DB.prepare(query).bind(secretHash).first()) as
        | { id: string; scopes: string; expires_at: string | null }
        | null
        | undefined;

      if (!result) {
        return c.json({ success: false, error: 'Unauthorized: Invalid or revoked API Key' }, 401);
      }

      if (result.expires_at && new Date(result.expires_at) <= new Date()) {
        return c.json({ success: false, error: 'Unauthorized: API Key expired' }, 401);
      }

      let scopes: string[] = [];
      try {
        const parsed = JSON.parse(result.scopes);
        if (!Array.isArray(parsed)) {
          return c.json({ success: false, error: 'Unauthorized: Malformed API Key scopes' }, 401);
        }
        scopes = parsed.filter((s: unknown): s is string => typeof s === 'string');
      } catch {
        return c.json({ success: false, error: 'Unauthorized: Malformed API Key scopes' }, 401);
      }

      let execCtx: { waitUntil?: (p: Promise<any>) => void } | null = null;
      try {
        execCtx = c.executionCtx;
      } catch {
        execCtx = null;
      }

      // Update last_used_at asynchronously when executionCtx is available
      if (execCtx?.waitUntil) {
        const updateQuery = `UPDATE wb_api_keys SET last_used_at = datetime('now'), request_count = request_count + 1 WHERE id = ?`;
        execCtx.waitUntil(c.env.DB.prepare(updateQuery).bind(result.id).run());
      }

      c.set('user', { role: 'api_client', authType: 'api_key', sub: result.id, scopes });
      return await next();
    } catch {
      return c.json({ success: false, error: 'Authentication storage unavailable' }, 500);
    }
  }

  // Dual Auth: Strict Fail-Closed JWT Logic (no default secret, no decode fallback)
  const secret = c.env?.JWT_SECRET;
  if (!secret || typeof secret !== 'string' || secret.trim().length === 0) {
    return c.json({ success: false, error: 'Authentication service misconfigured' }, 500);
  }

  try {
    const payload = (await verify(token, secret, 'HS256')) as Record<string, any>;
    const nowSec = Math.floor(Date.now() / 1000);

    if (
      !payload ||
      typeof payload.sub !== 'string' ||
      !payload.sub ||
      typeof payload.exp !== 'number' ||
      payload.exp <= nowSec
    ) {
      return c.json({ success: false, error: 'Unauthorized: Invalid or expired token' }, 401);
    }

    c.set('user', { ...payload, authType: 'jwt' });
    return await next();
  } catch {
    return c.json({ success: false, error: 'Unauthorized: Invalid or expired token' }, 401);
  }
}
