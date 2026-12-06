import { Context, Next } from 'hono';
import { verify } from 'hono/jwt';

async function sha256(message: string) {
  const msgBuffer = new TextEncoder().encode(message);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function authMiddleware(c: Context<any>, next: Next) {
  const authHeader = c.req.header('Authorization');

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return c.json({ success: false, error: 'Unauthorized: Missing or invalid token' }, 401);
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return c.json({ success: false, error: 'Unauthorized: Missing or invalid token' }, 401);
  }

  // Dual Auth: API Key Logic (fail-closed, status + expiry + scope verified)
  if (token.startsWith('wb_sk_')) {
    if (!c.env?.DB) {
      return c.json({ success: false, error: 'Authentication service misconfigured' }, 500);
    }

    const secretHash = await sha256(token);
    const cacheKey = `apikey:${secretHash}`;

    // 1. Check bounded KV Cache (short TTL, still enforces expires_at)
    if (c.env.CACHE_KV) {
      const cachedRaw = await c.env.CACHE_KV.get(cacheKey);
      if (cachedRaw) {
        try {
          const cached = JSON.parse(cachedRaw);
          if (
            cached &&
            Array.isArray(cached.scopes) &&
            (!cached.expires_at || new Date(cached.expires_at) > new Date())
          ) {
            c.set('user', {
              role: 'api_client',
              authType: 'api_key',
              sub: cached.id || 'api_key',
              scopes: cached.scopes,
            });
            return await next();
          }
        } catch {
          // Malformed cache entry: fall through to authoritative D1 lookup
        }
      }
    }

    // 2. Authoritative D1 Lookup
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

    // 3. Update bounded KV Cache (60s TTL to bound revocation window)
    let execCtx: { waitUntil?: (p: Promise<any>) => void } | null = null;
    try {
      execCtx = c.executionCtx;
    } catch {
      execCtx = null;
    }

    if (c.env.CACHE_KV && execCtx?.waitUntil) {
      execCtx.waitUntil(
        c.env.CACHE_KV.put(
          cacheKey,
          JSON.stringify({ id: result.id, scopes, expires_at: result.expires_at }),
          { expirationTtl: 60 }
        )
      );
    }

    // Update last_used_at asynchronously when executionCtx is available
    if (execCtx?.waitUntil) {
      const updateQuery = `UPDATE wb_api_keys SET last_used_at = datetime('now'), request_count = request_count + 1 WHERE id = ?`;
      execCtx.waitUntil(c.env.DB.prepare(updateQuery).bind(result.id).run());
    }

    c.set('user', { role: 'api_client', authType: 'api_key', sub: result.id, scopes });
    return await next();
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
