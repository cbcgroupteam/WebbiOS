import { getDb } from '../db';
import { wbApiKeys, wbAuditLogs } from '@webbios/db/src/schema';
import { eq } from 'drizzle-orm';
import { ulid } from 'ulid';

export async function logAuditAction(c: any, params: {
  userId?: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  resourceTitle?: string;
  changes?: any;
}) {
  try {
    const db = getDb(c.env.DB);
    
    const route = new URL(c.req.url).pathname;
    const method = c.req.method;
    
    // In Cloudflare Workers, IP is available via cf header
    const ipAddress = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown';
    const userAgent = c.req.header('user-agent') || 'unknown';

    const principal = typeof c.get === 'function' ? c.get('user') : undefined;
    const isApiKeyPrincipal =
      principal?.authType === 'api_key' || principal?.role === 'api_client';

    let resolvedUserId: string | undefined;
    let enrichedChanges = params.changes;

    if (isApiKeyPrincipal) {
      // Never write an API key ID into wb_audit_logs.user_id (FK references wb_users.id)
      resolvedUserId = undefined;
      const apiKeyId = typeof principal?.sub === 'string' ? principal.sub.trim() : undefined;
      let apiKeyName: string | undefined = typeof principal?.name === 'string' ? principal.name : undefined;
      let apiKeyPrefix: string | undefined;
      if (apiKeyId && !apiKeyName) {
        try {
          const rows = await db
            .select({ name: wbApiKeys.name, secretPrefix: wbApiKeys.secretPrefix })
            .from(wbApiKeys)
            .where(eq(wbApiKeys.id, apiKeyId))
            .limit(1);
          if (rows[0]) {
            apiKeyName = rows[0].name;
            apiKeyPrefix = rows[0].secretPrefix;
          }
        } catch {
          // Best-effort key name lookup
        }
      }
      const alreadyHasApiKeyActor =
        enrichedChanges &&
        typeof enrichedChanges === 'object' &&
        !Array.isArray(enrichedChanges) &&
        enrichedChanges.actorType === 'api_key';
      if (!alreadyHasApiKeyActor) {
        const actorMeta = {
          type: 'api_key',
          apiKeyId: apiKeyId ?? null,
          apiKeyName: apiKeyName ?? null,
          apiKeyPrefix: apiKeyPrefix ?? null,
        };
        if (enrichedChanges && typeof enrichedChanges === 'object' && !Array.isArray(enrichedChanges)) {
          enrichedChanges = { ...enrichedChanges, _actor: actorMeta };
        } else if (enrichedChanges !== undefined) {
          enrichedChanges = { value: enrichedChanges, _actor: actorMeta };
        } else {
          enrichedChanges = { _actor: actorMeta };
        }
      }
    } else {
      resolvedUserId =
        params.userId ??
        (principal && typeof principal.sub === 'string' && principal.sub.trim() ? principal.sub.trim() : undefined);
    }

    await db.insert(wbAuditLogs).values({
      id: ulid(),
      userId: resolvedUserId,
      action: params.action,
      resourceType: params.resourceType,
      resourceId: params.resourceId,
      resourceTitle: params.resourceTitle,
      changes: enrichedChanges !== undefined ? JSON.stringify(enrichedChanges) : undefined,
      route,
      method,
      ipAddress,
      userAgent
    });
  } catch (error) {
    // Log error but don't throw to prevent interrupting the main request
    console.error('Failed to write audit log:', error);
  }
}
