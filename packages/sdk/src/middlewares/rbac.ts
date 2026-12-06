import { Context, Next } from 'hono';
import { DELEGATION_CONTEXT_KEY, DELEGATION_HEADER_NAME } from './delegation';

/**
 * Legacy shared-D1 RBAC middleware.
 * Refuses fail-closed any request carrying a Foundation Delegation context or header
 * so delegation flows can NEVER downgrade to legacy shared-D1 / `owner` / `*` checks.
 */
export function checkPermission(requiredPermission: string) {
  return async (c: Context<any>, next: Next) => {
    if (c.get(DELEGATION_CONTEXT_KEY) !== undefined || c.req.header(DELEGATION_HEADER_NAME)?.trim()) {
      return c.json(
        {
          success: false,
          error: 'Forbidden: Delegation requests must use requireDelegatedScopes (no legacy RBAC downgrade)',
        },
        403
      );
    }

    const userPayload = c.get('user');

    if (!userPayload) {
      return c.json({ success: false, error: 'Forbidden: No user context found' }, 403);
    }

    // 1. API Key Role Check (deny-by-default on explicit scopes)
    if (userPayload.authType === 'api_key' || userPayload.role === 'api_client') {
      const scopes = Array.isArray(userPayload.scopes) ? userPayload.scopes : [];
      if (scopes.includes(requiredPermission) || scopes.includes('*')) {
        return await next();
      }
      return c.json({ success: false, error: `Forbidden: API Key lacks required scope: ${requiredPermission}` }, 403);
    }

    if (!userPayload.sub || typeof userPayload.sub !== 'string') {
      return c.json({ success: false, error: 'Forbidden: Invalid user context' }, 403);
    }

    if (!c.env?.DB) {
      return c.json({ success: false, error: 'Authorization storage unavailable' }, 500);
    }

    // 2. Authoritative active-user, owner-role & permission check in DB (never trust JWT role claim alone)
    const userQuery = `
      SELECT u.id, u.status, r.slug AS role_slug
      FROM wb_users u
      LEFT JOIN wb_roles r ON u.role_id = r.id
      WHERE u.id = ? AND u.status = 'active'
      LIMIT 1
    `;

    try {
      const caller = (await c.env.DB.prepare(userQuery).bind(userPayload.sub).first()) as
        | { id: string; status: string; role_slug: string | null }
        | null
        | undefined;

      if (!caller) {
        return c.json({ success: false, error: 'Forbidden: Account inactive or not found' }, 403);
      }

      if (caller.role_slug === 'owner') {
        return await next();
      }

      const permQuery = `
        SELECT p.id
        FROM wb_users u
        INNER JOIN wb_role_permissions rp ON u.role_id = rp.role_id
        INNER JOIN wb_permissions p ON rp.permission_id = p.id
        WHERE u.id = ? AND u.status = 'active' AND p.slug = ?
        UNION
        SELECT p.id
        FROM wb_user_permissions up
        INNER JOIN wb_permissions p ON up.permission_id = p.id
        WHERE up.user_id = ? AND p.slug = ?
        LIMIT 1
      `;

      const result = await c.env.DB.prepare(permQuery)
        .bind(caller.id, requiredPermission, caller.id, requiredPermission)
        .first();

      if (!result) {
        return c.json({ success: false, error: 'Forbidden: Insufficient permissions' }, 403);
      }

      await next();
    } catch {
      return c.json({ success: false, error: 'Forbidden: Error checking permissions' }, 500);
    }
  };
}
