import { Context, Next } from 'hono';

interface RateLimitConfig {
  maxRequests: number;
  windowSeconds: number;
}

/**
 * Creates a rate limiting middleware using Cloudflare KV.
 * 
 * @param config RateLimitConfig
 * @param keyGenerator Function to generate a unique key based on the request (e.g. by IP or User ID)
 */
export function rateLimiter(
  config: RateLimitConfig, 
  keyGenerator: (c: Context) => string
) {
  return async (c: Context, next: Next) => {
    // If no KV bound, skip rate limiting (fallback for local dev if not configured)
    if (!c.env.CACHE_KV) {
      return await next();
    }

    const keyPrefix = keyGenerator(c);
    const windowStart = Math.floor(Date.now() / 1000 / config.windowSeconds) * config.windowSeconds;
    const cacheKey = `rate_limit:${keyPrefix}:${windowStart}`;

    try {
      const currentCountStr = await c.env.CACHE_KV.get(cacheKey);
      let currentCount = currentCountStr ? parseInt(currentCountStr, 10) : 0;

      if (currentCount >= config.maxRequests) {
        return c.json({ 
          success: false, 
          error_code: 'RATE_LIMIT_EXCEEDED', 
          message: `Quá nhiều yêu cầu. Vui lòng thử lại sau.` 
        }, 429);
      }

      currentCount++;
      // Set expiration to slightly longer than the window to ensure it cleans up
      await c.env.CACHE_KV.put(cacheKey, currentCount.toString(), { expirationTtl: config.windowSeconds + 60 });
      
    } catch (err) {
      console.error('[Rate Limiter Error]', err);
      // On KV failure, we should probably let the request through rather than blocking the whole app
    }

    await next();
  };
}

export interface AuthenticatedActorContext {
  sub?: string;
  authType?: 'jwt' | 'api_key' | string;
  role?: string | null;
  scopes?: string[];
}

/**
 * Resolves the authoritative Core user ID (`wb_users.id`) from the authenticated actor context.
 *
 * Security / Actor semantics (F-R13-01):
 * - Core `authMiddleware` populates `sub` (never `id`) and `authType` (`'jwt' | 'api_key'`).
 * - Only `authType === 'jwt'` carries a `wb_users.id` in `sub`.
 * - For `authType === 'api_key'`, `sub` is a `wb_api_keys.id`, NOT a `wb_users.id`; returning
 *   `undefined` prevents FK violations on `wb_users(id)` and prevents conflating API keys with users.
 */
export function resolveAuthenticatedUserId(c: Context<any, any, any>): string | undefined {
  const actor = c.get('user') as AuthenticatedActorContext | undefined;
  if (!actor || actor.authType !== 'jwt') {
    return undefined;
  }
  const sub = typeof actor.sub === 'string' ? actor.sub.trim() : '';
  return sub.length > 0 ? sub : undefined;
}

/**
 * Resolves audit log actor fields while preserving `wb_audit_logs.user_id -> wb_users(id)` FK integrity.
 * - JWT users record `userId = sub`.
 * - API keys record `userId = undefined` (`NULL`) with non-secret key ID metadata in `changes`.
 */
export function resolveAuditActorMetadata(c: Context<any, any, any>): {
  userId?: string;
  changes?: { actorType: 'api_key'; actorSub: string };
} {
  const actor = c.get('user') as AuthenticatedActorContext | undefined;
  const sub = typeof actor?.sub === 'string' ? actor.sub.trim() : '';
  if (!actor || !sub) {
    return {};
  }
  if (actor.authType === 'jwt') {
    return { userId: sub };
  }
  if (actor.authType === 'api_key') {
    return {
      userId: undefined,
      changes: { actorType: 'api_key', actorSub: sub },
    };
  }
  return {};
}

/**
 * Helper to get a stable, namespace-separated identifier for a JWT user, API key, or IP.
 */
export function getClientIdentifier(c: Context<any, any, any>): string {
  const actor = c.get('user') as AuthenticatedActorContext | undefined;
  const sub = typeof actor?.sub === 'string' ? actor.sub.trim() : '';

  if (actor?.authType === 'api_key' && sub) {
    return `api_key_${sub}`;
  }
  if (sub) {
    return `user_${sub}`;
  }

  // Fallback to IP address for unauthenticated requests
  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown';
  return `ip_${ip}`;
}
