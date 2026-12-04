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

/**
 * Helper to get a stable identifier for a user or IP
 */
export function getClientIdentifier(c: Context): string {
  // Try to get authenticated user ID first
  const user = c.get('user') as { id?: string } | undefined;
  if (user?.id) {
    return `user_${user.id}`;
  }
  
  // Fallback to IP address
  const ip = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown';
  return `ip_${ip}`;
}
