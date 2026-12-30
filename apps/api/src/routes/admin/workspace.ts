/**
 * Read-Only Workspace Capability Discovery (`GET /v1/admin/workspace/capabilities`).
 *
 * Security & Architecture Invariants:
 * - Fail-closed human session auth (API keys denied 403; inactive principals denied 401).
 * - Strict instance isolation: only active, in-sync installations bound to the configured
 *   `CORE_INSTANCE_ID` with an active provisioned host are eligible.
 * - Least privilege: does NOT require `apps:view`; returns only declared admin routes
 *   where the authenticated caller holds all `requiredScopes` (or `owner` role).
 * - Discovery is advisory ONLY and NEVER grants execution authority; Core Gateway and
 *   downstream Apps always re-verify permissions fail-closed at execution time.
 * - Fail-closed AI risk classification: missing, invalid, or ambiguous risk metadata
 *   always resolves to `risk: "unspecified"`, `aiExecutionAllowed: false`, and
 *   `requiresHumanApproval: true`. Never infers `write_low` from mutations or
 *   `aiExecutionAllowed: true` from `GET`/`HEAD` alone.
 * - Zero LLM SDKs, model logic, or provider credentials in Core.
 */

import { Hono } from 'hono';
import { Env } from '../../bindings';
import { authMiddleware } from '../../middlewares/auth';
import { extractVerifiedAppPresentationMetadata } from '../../foundation/manifest-validator';

export type WorkspaceActionRisk = 'read_only' | 'write_low' | 'write_consequential' | 'unspecified';
export type WorkspaceExperienceMode = 'headless' | 'shared-component' | 'specialist-editor';

export interface WorkspaceDiscoveredAction {
  method: string;
  path: string;
  requiredScopes: string[];
  risk: WorkspaceActionRisk;
  aiExecutionAllowed: boolean;
  requiresHumanApproval: boolean;
}

export interface WorkspaceTextHandoffCapability {
  enabled: true;
  subPath: string;
  requiredPermission: string;
  maxChars: number;
}

export interface WorkspaceSourceLinksCapability {
  enabled: true;
  listRoute: string;
  openSubPathTemplate: string;
  requiredPermission: string;
}

export interface WorkspaceDiscoveredApp {
  slug: string;
  name: string;
  observedVersion: string;
  experienceMode: WorkspaceExperienceMode;
  entryRoute: string | null;
  textHandoff: WorkspaceTextHandoffCapability | null;
  sourceLinks: WorkspaceSourceLinksCapability | null;
  actions: WorkspaceDiscoveredAction[];
}

const VALID_RISKS = new Set<string>(['read_only', 'write_low', 'write_consequential']);
const SAFE_READ_METHODS = new Set<string>(['GET', 'HEAD']);
const MUTATION_METHODS = new Set<string>(['POST', 'PUT', 'PATCH', 'DELETE']);
const VALID_EXPERIENCE_MODES = new Set<string>(['headless', 'shared-component', 'specialist-editor']);
const SAFE_HANDOFF_SUBPATH_RE = /^\/[a-zA-Z0-9/_-]{1,127}$/;
const DEFAULT_HANDOFF_MAX_CHARS = 50_000;
const MIN_HANDOFF_MAX_CHARS = 1_000;
const MAX_HANDOFF_MAX_CHARS = 100_000;

const FAIL_CLOSED_RISK: {
  risk: WorkspaceActionRisk;
  aiExecutionAllowed: boolean;
  requiresHumanApproval: boolean;
} = {
  risk: 'unspecified',
  aiExecutionAllowed: false,
  requiresHumanApproval: true,
};

const SECURITY_HEADERS = {
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
} as const;

function getInstanceIdentity(env: Env): string | null {
  const instanceId = (env.CORE_INSTANCE_ID || '').trim();
  return instanceId || null;
}

function getHumanPrincipal(c: any): { sub: string; sid: string } | null {
  const user = c.get('user');
  if (!user || typeof user !== 'object') return null;
  if (user.type === 'api_key' || user.authType === 'api_key') return null;
  const sub = typeof user.sub === 'string' && user.sub.trim() ? user.sub.trim() : null;
  const sid = typeof user.sid === 'string' && user.sid.trim() ? user.sid.trim() : null;
  if (!sub || !sid) return null;
  return { sub, sid };
}

/**
 * Strictly classify declared action risk metadata fail-closed for AI execution,
 * validating consistency across HTTP method, declared risk, and `aiReadable`:
 * - Missing, invalid, ambiguous, or contradictory declarations always fail closed
 *   (`risk: "unspecified"`, `aiExecutionAllowed: false`, `requiresHumanApproval: true`).
 * - Mutation methods (`POST`/`PUT`/`PATCH`/`DELETE`) marked `read_only` (with or without
 *   `aiReadable`) are contradictory and fail closed.
 * - Safe read methods (`GET`/`HEAD`) marked `write_low` or `write_consequential` are
 *   contradictory and fail closed.
 * - `aiReadable` must be an explicit boolean and is valid only with `read_only` on safe
 *   read methods; any non-boolean value or use on write risks fails closed.
 * - An HTTP method alone never grants AI execution or read permission.
 */
export function classifyWorkspaceActionRisk(rawRoute: {
  method?: unknown;
  risk?: unknown;
  aiReadable?: unknown;
}): {
  risk: WorkspaceActionRisk;
  aiExecutionAllowed: boolean;
  requiresHumanApproval: boolean;
} {
  const method = typeof rawRoute.method === 'string' ? rawRoute.method.trim().toUpperCase() : '';
  const isSafeRead = SAFE_READ_METHODS.has(method);
  const isMutation = MUTATION_METHODS.has(method);
  if (!isSafeRead && !isMutation) {
    return { ...FAIL_CLOSED_RISK };
  }

  if (rawRoute.aiReadable !== undefined && typeof rawRoute.aiReadable !== 'boolean') {
    return { ...FAIL_CLOSED_RISK };
  }

  const rawRisk = typeof rawRoute.risk === 'string' ? rawRoute.risk.trim() : '';
  if (!VALID_RISKS.has(rawRisk)) {
    return { ...FAIL_CLOSED_RISK };
  }

  const risk = rawRisk as Exclude<WorkspaceActionRisk, 'unspecified'>;

  // Reject contradictory method <-> risk combinations fail-closed
  if (isMutation && risk === 'read_only') {
    return { ...FAIL_CLOSED_RISK };
  }
  if (isSafeRead && (risk === 'write_low' || risk === 'write_consequential')) {
    return { ...FAIL_CLOSED_RISK };
  }

  // `aiReadable` is only meaningful on consistent `read_only` safe-read operations
  if (rawRoute.aiReadable !== undefined && risk !== 'read_only') {
    return { ...FAIL_CLOSED_RISK };
  }

  if (risk === 'write_consequential') {
    return {
      risk,
      aiExecutionAllowed: false,
      requiresHumanApproval: true,
    };
  }
  if (risk === 'write_low') {
    return {
      risk,
      aiExecutionAllowed: true,
      requiresHumanApproval: false,
    };
  }
  // Consistent `GET`/`HEAD` + `read_only`: still fail closed for AI unless `aiReadable === true`
  return {
    risk: 'read_only',
    aiExecutionAllowed: rawRoute.aiReadable === true,
    requiresHumanApproval: false,
  };
}

function resolveExperienceMode(manifest: Record<string, unknown>): {
  mode: WorkspaceExperienceMode;
  entryRoute: string | null;
} {
  const slug =
    typeof (manifest.identity as Record<string, unknown> | undefined)?.slug === 'string'
      ? ((manifest.identity as Record<string, unknown>).slug as string)
      : '';
  const frontend = manifest.frontend as Record<string, unknown> | undefined;
  const hasSingleBundleMfe =
    Boolean(frontend && typeof frontend === 'object' && !Array.isArray(frontend) && frontend.mode === 'single-bundle-sri');

  const rawUiMode = typeof (manifest.workspace as Record<string, unknown> | undefined)?.experienceMode === 'string'
    ? ((manifest.workspace as Record<string, unknown>).experienceMode as string).trim()
    : '';

  if (VALID_EXPERIENCE_MODES.has(rawUiMode)) {
    const mode = rawUiMode as WorkspaceExperienceMode;
    return {
      mode,
      entryRoute: hasSingleBundleMfe && slug ? `/apps/${slug}` : null,
    };
  }

  if (hasSingleBundleMfe && slug) {
    return { mode: 'specialist-editor', entryRoute: `/apps/${slug}` };
  }
  return { mode: 'headless', entryRoute: null };
}

/**
 * Strictly validate an App's optional `workspace.textHandoff` manifest declaration fail-closed.
 * - Requires a single-bundle SRI MFE frontend (`entryRoute !== null`).
 * - Requires explicit `enabled === true`, a safe single-leading-slash `subPath` (no `..`, `?`, `#`, `//`),
 *   and a `requiredPermission` declared by this App and held by the caller (or `owner`).
 * - Missing, invalid, or unauthorized declarations always return `null` (no button).
 */
export function extractVerifiedWorkspaceTextHandoff(params: {
  manifest: Record<string, unknown>;
  hasSingleBundleMfe: boolean;
  declaredPermissions: ReadonlySet<string>;
  callerPermissions: ReadonlySet<string>;
  isOwner: boolean;
}): WorkspaceTextHandoffCapability | null {
  const { manifest, hasSingleBundleMfe, declaredPermissions, callerPermissions, isOwner } = params;
  if (!hasSingleBundleMfe) return null;

  const ws = manifest.workspace;
  if (!ws || typeof ws !== 'object' || Array.isArray(ws)) return null;
  const raw = (ws as Record<string, unknown>).textHandoff;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const rec = raw as Record<string, unknown>;
  if (rec.enabled !== true) return null;

  const subPath = typeof rec.subPath === 'string' ? rec.subPath.trim() : '';
  if (
    !SAFE_HANDOFF_SUBPATH_RE.test(subPath) ||
    subPath.includes('..') ||
    subPath.includes('//')
  ) {
    return null;
  }

  const requiredPermission =
    typeof rec.requiredPermission === 'string' ? rec.requiredPermission.trim() : '';
  if (!requiredPermission || !declaredPermissions.has(requiredPermission)) {
    return null;
  }
  if (!isOwner && !callerPermissions.has(requiredPermission)) {
    return null;
  }

  let maxChars = DEFAULT_HANDOFF_MAX_CHARS;
  if (rec.maxChars !== undefined) {
    if (
      typeof rec.maxChars !== 'number' ||
      !Number.isInteger(rec.maxChars) ||
      rec.maxChars < MIN_HANDOFF_MAX_CHARS ||
      rec.maxChars > MAX_HANDOFF_MAX_CHARS
    ) {
      return null;
    }
    maxChars = rec.maxChars;
  }

  return {
    enabled: true,
    subPath,
    requiredPermission,
    maxChars,
  };
}

const SAFE_SOURCE_LINKS_ROUTE_RE = /^\/[a-zA-Z0-9/_:-]{1,120}$/;

/**
 * Strictly validate an App's optional `workspace.sourceLinks` manifest declaration fail-closed
 * (EX-73-CORE-01 / B3).
 */
export function extractVerifiedWorkspaceSourceLinks(params: {
  manifest: Record<string, unknown>;
  hasSingleBundleMfe: boolean;
  declaredPermissions: ReadonlySet<string>;
  callerPermissions: ReadonlySet<string>;
  isOwner: boolean;
}): WorkspaceSourceLinksCapability | null {
  const { manifest, hasSingleBundleMfe, declaredPermissions, callerPermissions, isOwner } = params;
  if (!hasSingleBundleMfe) return null;

  const ws = manifest.workspace;
  if (!ws || typeof ws !== 'object' || Array.isArray(ws)) return null;
  const raw = (ws as Record<string, unknown>).sourceLinks;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const rec = raw as Record<string, unknown>;
  if (rec.enabled !== true) return null;

  const listRoute = typeof rec.listRoute === 'string' ? rec.listRoute.trim() : '';
  const openSubPathTemplate =
    typeof rec.openSubPathTemplate === 'string' ? rec.openSubPathTemplate.trim() : '';
  if (
    !SAFE_HANDOFF_SUBPATH_RE.test(listRoute) ||
    listRoute.includes('..') ||
    listRoute.includes('//')
  ) {
    return null;
  }
  if (
    !SAFE_SOURCE_LINKS_ROUTE_RE.test(openSubPathTemplate) ||
    !openSubPathTemplate.includes(':id') ||
    openSubPathTemplate.includes('..') ||
    openSubPathTemplate.includes('//')
  ) {
    return null;
  }

  const requiredPermission =
    typeof rec.requiredPermission === 'string' ? rec.requiredPermission.trim() : '';
  if (!requiredPermission || !declaredPermissions.has(requiredPermission)) {
    return null;
  }
  if (!isOwner && !callerPermissions.has(requiredPermission)) {
    return null;
  }

  return {
    enabled: true,
    listRoute,
    openSubPathTemplate,
    requiredPermission,
  };
}

const workspaceApp = new Hono<{ Bindings: Env }>();

workspaceApp.use('*', authMiddleware);

workspaceApp.get('/capabilities', async (c) => {
  const human = getHumanPrincipal(c);
  if (!human) {
    return c.json(
      {
        success: false,
        error_code: 'HUMAN_SESSION_REQUIRED',
        error: 'An authenticated human session is required for workspace capability discovery.',
      },
      403,
      SECURITY_HEADERS
    );
  }

  const instanceId = getInstanceIdentity(c.env);
  if (!instanceId) {
    return c.json(
      {
        success: false,
        error_code: 'CORE_INSTANCE_UNCONFIGURED',
        error: 'Core instance identity is not configured.',
      },
      503,
      SECURITY_HEADERS
    );
  }

  try {
    const dbUser = (await c.env.DB.prepare(
      `SELECT u.id AS user_id, u.status AS user_status, u.role_id AS role_id, r.slug AS role_slug
       FROM wb_users u
       LEFT JOIN wb_roles r ON r.id = u.role_id
       WHERE u.id = ?1
       LIMIT 1`
    )
      .bind(human.sub)
      .first()) as {
      user_id: string;
      user_status: string;
      role_id: string | null;
      role_slug: string | null;
    } | null;

    if (!dbUser || dbUser.user_status !== 'active') {
      return c.json(
        {
          success: false,
          error_code: 'PRINCIPAL_INACTIVE',
          error: 'User account is inactive or unavailable.',
        },
        401,
        SECURITY_HEADERS
      );
    }

    const isOwner = dbUser.role_slug === 'owner';
    const callerPerms = new Set<string>();
    if (!isOwner) {
      if (dbUser.role_id) {
        const rolePermRows = await c.env.DB.prepare(
          `SELECT p.slug AS slug
           FROM wb_role_permissions rp
           INNER JOIN wb_permissions p ON p.id = rp.permission_id
           WHERE rp.role_id = ?1`
        )
          .bind(dbUser.role_id)
          .all();
        for (const p of (rolePermRows.results ?? []) as Array<{ slug?: string }>) {
          if (typeof p.slug === 'string' && p.slug) callerPerms.add(p.slug);
        }
      }
      try {
        const userPermRows = await c.env.DB.prepare(
          `SELECT p.slug AS slug
           FROM wb_user_permissions up
           INNER JOIN wb_permissions p ON p.id = up.permission_id
           WHERE up.user_id = ?1`
        )
          .bind(dbUser.user_id)
          .all();
        for (const p of (userPermRows.results ?? []) as Array<{ slug?: string }>) {
          if (typeof p.slug === 'string' && p.slug) callerPerms.add(p.slug);
        }
      } catch {
        // Fail closed: ignore optional table errors without granting permissions
      }
    }

    const rows = await c.env.DB.prepare(
      `SELECT i.slug, i.status, i.desired_version, i.observed_version,
              i.desired_digest, i.observed_digest, i.manifest_json,
              h.instance_id AS host_instance_id, h.status AS host_status
       FROM wb_local_installations i
       INNER JOIN wb_provisioned_hosts h ON h.slug = i.slug
       WHERE i.status = 'active'
         AND h.status = 'provisioned'
         AND h.instance_id = ?1
       ORDER BY i.slug ASC`
    )
      .bind(instanceId)
      .all();

    const apps: WorkspaceDiscoveredApp[] = [];
    let aiServicesAvailable = false;

    for (const row of (rows.results ?? []) as Array<{
      slug: string;
      status: string;
      desired_version: string;
      observed_version: string | null;
      desired_digest: string;
      observed_digest: string | null;
      manifest_json: string;
      host_instance_id: string;
      host_status: string;
    }>) {
      if (row.host_instance_id !== instanceId || row.status !== 'active' || row.host_status !== 'provisioned') {
        continue;
      }
      const inSync =
        row.observed_version !== null &&
        row.observed_digest !== null &&
        row.observed_version === row.desired_version &&
        row.observed_digest === row.desired_digest;
      if (!inSync || !row.observed_version) {
        continue;
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(row.manifest_json) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      } catch {
        continue;
      }

      const declaredPermissions = new Set<string>();
      const rawPerms = Array.isArray(parsed.permissions) ? parsed.permissions : [];
      for (const perm of rawPerms) {
        if (
          perm &&
          typeof perm === 'object' &&
          typeof (perm as Record<string, unknown>).slug === 'string'
        ) {
          const permSlug = (perm as Record<string, unknown>).slug as string;
          if (permSlug.startsWith(`${row.slug}.`) && !permSlug.includes('*')) {
            declaredPermissions.add(permSlug);
          }
        }
      }

      const adminRoutes = Array.isArray(
        (parsed.backend as { routes?: { admin?: unknown } } | undefined)?.routes?.admin
      )
        ? ((parsed.backend as { routes: { admin: Array<Record<string, unknown>> } }).routes.admin)
        : [];

      const permittedActions: WorkspaceDiscoveredAction[] = [];
      for (const r of adminRoutes) {
        if (!r || typeof r !== 'object') continue;
        const method = typeof r.method === 'string' ? r.method.trim().toUpperCase() : '';
        const path = typeof r.path === 'string' ? r.path.trim() : '';
        const reqScopes = Array.isArray(r.requiredScopes)
          ? r.requiredScopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          : [];
        if (!method || !path.startsWith('/') || reqScopes.length === 0) continue;

        // Every required scope must be declared by this App (fail closed against undeclared scopes)
        if (!reqScopes.every((s) => declaredPermissions.has(s))) continue;

        // Caller must hold ALL required scopes (or owner)
        const allowed = isOwner || reqScopes.every((s) => callerPerms.has(s));
        if (!allowed) continue;

        const classification = classifyWorkspaceActionRisk({
          method,
          risk: r.risk,
          aiReadable: r.aiReadable,
        });

        permittedActions.push({
          method,
          path,
          requiredScopes: reqScopes,
          risk: classification.risk,
          aiExecutionAllowed: classification.aiExecutionAllowed,
          requiresHumanApproval: classification.requiresHumanApproval,
        });
      }

      if (permittedActions.length === 0) {
        continue;
      }

      if (row.slug === 'ai-services') {
        aiServicesAvailable = true;
      }

      const presentation = extractVerifiedAppPresentationMetadata(parsed);
      const exp = resolveExperienceMode(parsed);
      const textHandoff = extractVerifiedWorkspaceTextHandoff({
        manifest: parsed,
        hasSingleBundleMfe: exp.entryRoute !== null,
        declaredPermissions,
        callerPermissions: callerPerms,
        isOwner,
      });
      const sourceLinks = extractVerifiedWorkspaceSourceLinks({
        manifest: parsed,
        hasSingleBundleMfe: exp.entryRoute !== null,
        declaredPermissions,
        callerPermissions: callerPerms,
        isOwner,
      });

      apps.push({
        slug: row.slug,
        name: presentation.name || row.slug,
        observedVersion: row.observed_version,
        experienceMode: exp.mode,
        entryRoute: exp.entryRoute,
        textHandoff,
        sourceLinks,
        actions: permittedActions,
      });
    }

    return c.json(
      {
        success: true,
        data: {
          instanceId,
          advisoryOnly: true,
          executionAuthRecheckRequired: true,
          aiServicesAvailable,
          apps,
        },
      },
      200,
      SECURITY_HEADERS
    );
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'CAPABILITY_DISCOVERY_UNAVAILABLE',
        error: 'Workspace capability discovery is temporarily unavailable.',
      },
      503,
      SECURITY_HEADERS
    );
  }
});

export default workspaceApp;
