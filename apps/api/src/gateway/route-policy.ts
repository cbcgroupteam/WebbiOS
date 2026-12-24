/**
 * Generic App Gateway Route Policy, Canonical Request Target & Authoritative Scope Resolution (WP-P2-02A).
 *
 * Security invariants (F-R5-01, F-R5-03, F-R5-05, F-R5-06 & Manifest Schema v2.0.0 DRAFT):
 * - Single unified canonical path grammar shared across manifest validation, route matching, and forwarding.
 * - Extracts raw request target from raw URL string BEFORE URL normalization can collapse `..` or `%2e`/`%2f`.
 * - Fail-closed rejection of v1.0.0 manifests, unknown schemaVersions, malformed/mismatched manifest vs
 *   routes_allowlist_json, and observed release drift (zero v1 auto-conversion, zero inferred scopes).
 * - Explicit HTTP method allowlist (no wildcard method, no implicit HEAD fallback for GET, public GET/HEAD only).
 * - Deny-by-default ALL-required-scopes enforcement intersecting authoritative D1 role/user or API key scopes
 *   with manifest.permissions (owner receives explicit non-wildcard manifest permissions only; API keys never
 *   expand `*` wildcard).
 */

import {
  assertNoUntrustedSubjectHeaders,
  canonicalizeBrokerRequestTarget,
} from '../foundation/delegation-jwt';
import {
  AppManifestV2,
  BrokerAuthMode,
  DelegatedBrokerGrantV2,
  GATEWAY_ADMIN_HTTP_METHODS,
  GATEWAY_PUBLIC_HTTP_METHODS,
  GatewayAdminHttpMethod,
  GatewayAdminResponseMode,
  GatewayPublicHttpMethod,
  MANIFEST_SCHEMA_V2,
  ManifestRoutesAllowlistV2,
  ParsedRoutePatternSegment,
  areRoutesAllowlistsEqualV2,
  parseCanonicalRoutePattern,
  validateAppManifestV2,
  validateRoutesAllowlistV2,
} from '../foundation/manifest-validator';

const ADMIN_METHOD_SET = new Set<string>(GATEWAY_ADMIN_HTTP_METHODS);
const PUBLIC_METHOD_SET = new Set<string>(GATEWAY_PUBLIC_HTTP_METHODS);
const SCOPE_TOKEN_RE = /^[a-z][a-z0-9-]{1,31}\.[a-z0-9._-]{1,96}$/;
const ENCODED_QUERY_FORBIDDEN_RE = /%00/i;
const DOUBLE_ENCODED_PATH_AMBIGUITY_RE = /%25(?:2e|2f|5c|00)/i;

const EXTRA_FORBIDDEN_GATEWAY_INBOUND_HEADERS = new Set([
  'x-webbios-delegation',
  'x-webbios-instance',
  'x-webbios-client-id',
  'x-webbios-broker-assertion',
  'x-webbios-broker-proof',
  'x-webbios-principal',
  'x-webbios-actor',
  'x-webbios-roles',
  'x-webbios-scopes',
  'x-webbios-user-id',
  'x-webbios-session-id',
  'x-webbios-sub',
  'x-webbios-sid',
  'x-session-id',
  'x-forwarded-user',
]);

export interface CompiledGatewayRoute {
  method: GatewayAdminHttpMethod | GatewayPublicHttpMethod;
  path: string;
  segments: readonly ParsedRoutePatternSegment[];
  requiredScopes: readonly string[];
  responseMode?: GatewayAdminResponseMode;
  ownerOnly?: boolean;
  delegatedBrokerGrants?: readonly DelegatedBrokerGrantV2[];
}

export interface CompiledBrokerRoute {
  method: GatewayAdminHttpMethod;
  path: string;
  segments: readonly ParsedRoutePatternSegment[];
  requiredScopes: readonly string[];
  authModes: readonly BrokerAuthMode[];
}

export interface VerifiedGatewayPolicyV2 {
  slug: string;
  manifest: AppManifestV2;
  declaredPermissions: ReadonlySet<string>;
  publicRoutes: readonly CompiledGatewayRoute[];
  adminRoutes: readonly CompiledGatewayRoute[];
  brokerRoutes: readonly CompiledBrokerRoute[];
}

export interface GatewayAuthUserContext {
  sub: string;
  sid?: string;
  role?: string | null;
  authType?: 'jwt' | 'api_key';
  scopes?: string[];
}

/**
 * Reject any client-supplied spoofed identity, delegation, or broker assertion headers.
 * Combines Foundation `assertNoUntrustedSubjectHeaders` with Gateway-specific forbidden headers.
 */
export function assertNoUntrustedGatewayHeaders(
  headers: Headers
): { ok: true } | { ok: false; header: string } {
  const baseCheck = assertNoUntrustedSubjectHeaders(headers);
  if (!baseCheck.ok) {
    return baseCheck;
  }
  for (const [key, val] of headers.entries()) {
    const lower = key.toLowerCase();
    if (val.trim().length > 0 && EXTRA_FORBIDDEN_GATEWAY_INBOUND_HEADERS.has(lower)) {
      return { ok: false, header: lower };
    }
  }
  return { ok: true };
}

/**
 * Extract the raw origin-form path+query directly from the raw request URL string
 * WITHOUT URL dot-segment collapsing or percent-decoding, then strip the exact gateway mount prefix
 * and validate with the canonical target validator.
 */
export function canonicalizeGatewayRequestTarget(params: {
  rawRequestUrl: string;
  mountPrefix: string; // e.g. `/v1/apps/${slug}` or `/v1/public/apps/${slug}`
}):
  | { ok: true; canonicalTarget: string; pathname: string; queryString: string }
  | { ok: false; code: string; error: string } {
  const { rawRequestUrl, mountPrefix } = params;
  if (typeof rawRequestUrl !== 'string' || !rawRequestUrl) {
    return { ok: false, code: 'INVALID_REQUEST_TARGET', error: 'Missing request URL' };
  }

  let rawOriginTarget: string;
  const schemeIdx = rawRequestUrl.indexOf('://');
  if (schemeIdx !== -1) {
    const pathStart = rawRequestUrl.indexOf('/', schemeIdx + 3);
    if (pathStart === -1) {
      return { ok: false, code: 'INVALID_REQUEST_TARGET', error: 'Request URL missing origin path' };
    }
    rawOriginTarget = rawRequestUrl.slice(pathStart);
  } else if (rawRequestUrl.startsWith('/')) {
    rawOriginTarget = rawRequestUrl;
  } else {
    return { ok: false, code: 'INVALID_REQUEST_TARGET', error: 'Request URL must be absolute or origin-form' };
  }

  if (rawOriginTarget.includes('#')) {
    return { ok: false, code: 'AMBIGUOUS_REQUEST_TARGET', error: 'Request target must not contain fragment (#)' };
  }

  const qIdx = rawOriginTarget.indexOf('?');
  const rawFullPath = qIdx === -1 ? rawOriginTarget : rawOriginTarget.slice(0, qIdx);
  const rawQuery = qIdx === -1 ? '' : rawOriginTarget.slice(qIdx + 1);

  if (qIdx !== -1 && rawQuery === '') {
    return { ok: false, code: 'AMBIGUOUS_REQUEST_TARGET', error: 'Request target must not end with empty "?" delimiter' };
  }
  if (rawQuery && ENCODED_QUERY_FORBIDDEN_RE.test(rawQuery)) {
    return { ok: false, code: 'AMBIGUOUS_REQUEST_TARGET', error: 'Query string contains forbidden encoded null byte' };
  }

  let rawSubPath: string;
  if (rawFullPath === mountPrefix) {
    rawSubPath = '/';
  } else if (rawFullPath.startsWith(`${mountPrefix}/`)) {
    rawSubPath = rawFullPath.slice(mountPrefix.length);
  } else {
    return { ok: false, code: 'AMBIGUOUS_REQUEST_TARGET', error: 'Request path does not match exact gateway mount prefix' };
  }

  if (DOUBLE_ENCODED_PATH_AMBIGUITY_RE.test(rawSubPath)) {
    return {
      ok: false,
      code: 'AMBIGUOUS_REQUEST_TARGET',
      error: 'Request pathname contains double-encoded path delimiter or dot traversal sequence',
    };
  }

  // Enforce identical canonical pathname rules (no trailing slash except exact "/")
  if (rawSubPath.length > 1 && rawSubPath.endsWith('/')) {
    return {
      ok: false,
      code: 'AMBIGUOUS_REQUEST_TARGET',
      error: 'Request pathname must not end with a trailing slash (except "/")',
    };
  }

  const targetRes = canonicalizeBrokerRequestTarget(rawSubPath, rawQuery || undefined);
  if (!targetRes.ok) {
    return targetRes;
  }
  return targetRes;
}

/**
 * Validate and compile a Generic Gateway v2 route policy directly from the atomic single-JOIN
 * ActiveRouteTarget (`manifestJson` + `routesAllowlistJson` + `slug` + `observedVersion`).
 * Fails closed on v1.0.0 manifests, unknown schemaVersion, malformed JSON, release drift, or
 * manifest/routes_allowlist_json divergence.
 */
export function loadVerifiedGatewayPolicyV2(target: {
  slug: string;
  observedVersion: string;
  manifestJson: string;
  routesAllowlistJson: string;
}): { ok: true; policy: VerifiedGatewayPolicyV2 } | { ok: false; code: string; error: string } {
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(target.manifestJson);
  } catch {
    return { ok: false, code: 'MALFORMED_MANIFEST', error: 'Registry manifest_json is not valid JSON' };
  }

  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
    return { ok: false, code: 'MALFORMED_MANIFEST', error: 'Registry manifest_json must be a JSON object' };
  }

  const schemaVersion = (rawManifest as Record<string, unknown>).schemaVersion;
  if (schemaVersion !== MANIFEST_SCHEMA_V2) {
    return {
      ok: false,
      code: 'INELIGIBLE_MANIFEST_VERSION',
      error: `Installation manifest schemaVersion "${String(schemaVersion ?? '')}" is ineligible for Generic Gateway v2 (requires "2.0.0")`,
    };
  }

  const manifestRes = validateAppManifestV2(rawManifest);
  if (!manifestRes.ok) {
    return {
      ok: false,
      code: 'INVALID_MANIFEST_V2',
      error: 'Installation manifest failed v2.0.0 validation',
    };
  }
  const manifest = (manifestRes as { ok: true; manifest: AppManifestV2 }).manifest;

  if (manifest.identity.slug !== target.slug || manifest.identity.version !== target.observedVersion) {
    return {
      ok: false,
      code: 'MANIFEST_RELEASE_MISMATCH',
      error: 'Registry manifest identity/version does not match observed active release',
    };
  }

  if (!manifest.backend?.routes) {
    return {
      ok: false,
      code: 'MISSING_BACKEND_ROUTES',
      error: 'Manifest does not declare backend.routes for Generic Gateway v2',
    };
  }

  const declaredPermissions = new Set<string>(manifest.permissions.map((p) => p.slug));
  const declaredDependencySlugs = new Set<string>([
    ...manifest.dependencies.required.map((d) => d.slug),
    ...manifest.dependencies.optional.map((d) => d.slug),
  ]);
  const hasBrokerCapability = manifest.capabilities.includes('inter-app.broker');

  let rawRoutes: unknown;
  try {
    rawRoutes = JSON.parse(target.routesAllowlistJson);
  } catch {
    return { ok: false, code: 'MALFORMED_ROUTES_POLICY', error: 'Registry routes_allowlist_json is not valid JSON' };
  }

  const routesRes = validateRoutesAllowlistV2(rawRoutes, {
    slug: target.slug,
    declaredPermissions,
    declaredDependencySlugs,
    hasBrokerCapability,
  });
  if (!routesRes.ok) {
    return {
      ok: false,
      code: 'INVALID_ROUTES_POLICY',
      error: 'Registry routes_allowlist_json failed v2.0.0 policy validation',
    };
  }
  const validatedRoutes = (routesRes as { ok: true; routes: ManifestRoutesAllowlistV2 }).routes;

  if (!areRoutesAllowlistsEqualV2(validatedRoutes, manifest.backend.routes)) {
    return {
      ok: false,
      code: 'POLICY_MANIFEST_MISMATCH',
      error: 'Registry routes_allowlist_json does not match manifest.backend.routes',
    };
  }

  const compileGroup = (
    entries: ReadonlyArray<{
      method: GatewayAdminHttpMethod | GatewayPublicHttpMethod;
      path: string;
      requiredScopes: readonly string[];
      responseMode?: GatewayAdminResponseMode;
      ownerOnly?: boolean;
      delegatedBrokerGrants?: readonly DelegatedBrokerGrantV2[];
    }>
  ): CompiledGatewayRoute[] | null => {
    const compiled: CompiledGatewayRoute[] = [];
    for (const entry of entries) {
      const parsed = parseCanonicalRoutePattern(entry.path);
      if (!parsed.ok) return null;
      compiled.push({
        method: entry.method,
        path: parsed.canonicalPath,
        segments: parsed.segments,
        requiredScopes: Object.freeze([...entry.requiredScopes]),
        ...(entry.responseMode ? { responseMode: entry.responseMode } : {}),
        ...(entry.ownerOnly ? { ownerOnly: true } : {}),
        ...(entry.delegatedBrokerGrants
          ? { delegatedBrokerGrants: Object.freeze(entry.delegatedBrokerGrants.map((g) => Object.freeze({ ...g, scopes: [...g.scopes] }))) }
          : {}),
      });
    }
    return compiled;
  };

  const compileBrokerGroup = (
    entries: ReadonlyArray<{
      method: GatewayAdminHttpMethod;
      path: string;
      requiredScopes: readonly string[];
      authModes: readonly BrokerAuthMode[];
    }>
  ): CompiledBrokerRoute[] | null => {
    const compiled: CompiledBrokerRoute[] = [];
    for (const entry of entries) {
      const parsed = parseCanonicalRoutePattern(entry.path);
      if (!parsed.ok) return null;
      compiled.push({
        method: entry.method,
        path: parsed.canonicalPath,
        segments: parsed.segments,
        requiredScopes: Object.freeze([...entry.requiredScopes]),
        authModes: Object.freeze([...entry.authModes]),
      });
    }
    return compiled;
  };

  const publicRoutes = compileGroup(validatedRoutes.public);
  const adminRoutes = compileGroup(validatedRoutes.admin);
  const brokerRoutes = compileBrokerGroup(validatedRoutes.broker ?? []);
  if (!publicRoutes || !adminRoutes || !brokerRoutes) {
    return { ok: false, code: 'INVALID_ROUTES_POLICY', error: 'Failed to compile canonical route patterns' };
  }

  return {
    ok: true,
    policy: {
      slug: target.slug,
      manifest,
      declaredPermissions,
      publicRoutes: Object.freeze(publicRoutes),
      adminRoutes: Object.freeze(adminRoutes),
      brokerRoutes: Object.freeze(brokerRoutes),
    },
  };
}

export function matchBrokerRouteV2(params: {
  policy: VerifiedGatewayPolicyV2;
  method: string;
  canonicalPathname: string;
}):
  | { ok: true; route: CompiledBrokerRoute }
  | { ok: false; status: 403 | 405 | 503; code: string; error: string } {
  const { policy, canonicalPathname } = params;
  const method = params.method.toUpperCase();

  if (!ADMIN_METHOD_SET.has(method)) {
    return {
      ok: false,
      status: 405,
      code: 'METHOD_NOT_ALLOWED',
      error: `HTTP method "${method}" is not allowed on broker routes`,
    };
  }

  const concreteSegments = canonicalPathname === '/' ? [] : canonicalPathname.slice(1).split('/');
  const matches: CompiledBrokerRoute[] = [];
  for (const rule of policy.brokerRoutes) {
    if (rule.method !== method) continue;
    if (concretePathMatchesPattern(concreteSegments, rule.segments)) {
      matches.push(rule);
    }
  }

  if (matches.length === 0) {
    return {
      ok: false,
      status: 403,
      code: 'ROUTE_NOT_ALLOWLISTED',
      error: 'Requested broker route and HTTP method are not allowlisted for target app',
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      status: 503,
      code: 'AMBIGUOUS_ROUTE_POLICY',
      error: 'Ambiguous overlapping broker route policy detected',
    };
  }

  return { ok: true, route: matches[0] };
}

function concretePathMatchesPattern(
  concreteSegments: readonly string[],
  patternSegments: readonly ParsedRoutePatternSegment[]
): boolean {
  if (patternSegments.length === 0) {
    return concreteSegments.length === 0;
  }

  for (let i = 0; i < patternSegments.length; i++) {
    const pSeg = patternSegments[i];
    if (pSeg.kind === 'wildcard') {
      // Terminal wildcard matches one or more concrete segments
      return concreteSegments.length > i;
    }
    if (i >= concreteSegments.length) {
      return false;
    }
    if (pSeg.kind === 'literal' && concreteSegments[i] !== pSeg.value) {
      return false;
    }
  }

  return concreteSegments.length === patternSegments.length;
}

/**
 * Match an explicit HTTP method + canonical pathname against compiled routes.
 * - Explicit method allowlist only (no wildcard method, no implicit HEAD -> GET fallback).
 * - Fails closed on zero matches (403) or ambiguous multiple matches (503).
 */
export function matchGatewayRouteV2(params: {
  policy: VerifiedGatewayPolicyV2;
  group: 'admin' | 'public';
  method: string;
  canonicalPathname: string;
}):
  | { ok: true; route: CompiledGatewayRoute }
  | { ok: false; status: 403 | 405 | 503; code: string; error: string } {
  const { policy, group, canonicalPathname } = params;
  const method = params.method.toUpperCase();
  const allowedMethods = group === 'public' ? PUBLIC_METHOD_SET : ADMIN_METHOD_SET;

  if (!allowedMethods.has(method)) {
    return {
      ok: false,
      status: 405,
      code: 'METHOD_NOT_ALLOWED',
      error: `HTTP method "${method}" is not allowed on ${group} gateway routes`,
    };
  }

  const concreteSegments = canonicalPathname === '/' ? [] : canonicalPathname.slice(1).split('/');
  const candidates = group === 'public' ? policy.publicRoutes : policy.adminRoutes;

  const matches: CompiledGatewayRoute[] = [];
  for (const rule of candidates) {
    if (rule.method !== method) continue;
    if (concretePathMatchesPattern(concreteSegments, rule.segments)) {
      matches.push(rule);
    }
  }

  if (matches.length === 0) {
    return {
      ok: false,
      status: 403,
      code: 'ROUTE_NOT_ALLOWLISTED',
      error: 'Requested route and HTTP method are not allowlisted for this app',
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      status: 503,
      code: 'AMBIGUOUS_ROUTE_POLICY',
      error: 'Ambiguous overlapping route policy detected',
    };
  }

  return { ok: true, route: matches[0] };
}

export const RESERVED_CORE_ADMIN_APP_LIFECYCLE_SLUGS = new Set([
  'install',
  'update',
  'check-updates',
  'operations',
  'plans',
]);

export const RESERVED_CORE_ADMIN_APP_LIFECYCLE_SUBPATHS = new Set([
  '/runtime',
  '/enable',
  '/disable',
  '/toggle-status',
  '/resources',
  '/client-keys',
]);

/**
 * Canonical external-to-internal Gateway route resolver (Core 1.0.0-rc.12):
 * - Canonical Public API:  /{apiVersion}/public/apps/{slug}/{resource}
 *   Maps concise `/{resource}` explicitly to verified internal `/{apiVersion}/public/{resource}`
 *   (or direct exact match such as `/_mfe/remoteEntry.js`).
 * - Canonical Admin API:   /{apiVersion}/admin/apps/{slug}/{resource}
 *   Maps concise `/{resource}` explicitly to verified internal `/{apiVersion}/{resource}`
 *   (or direct exact match), while rejecting reserved Core lifecycle subpaths.
 * - Legacy aliases (`/v1/public/apps/{slug}/v1/public/{resource}` and `/v1/apps/{slug}/...`)
 *   resolve to the EXACT same verified manifest route and upstream path so auth, scopes,
 *   body caps, audit, and rate-limit buckets are 100% shared (zero alias bypass).
 * - Fails closed (`503 AMBIGUOUS_ROUTE_POLICY`) if both direct and mapped patterns match.
 */
export function resolveCanonicalGatewayRouteV2(params: {
  policy: VerifiedGatewayPolicyV2;
  group: 'admin' | 'public';
  method: string;
  apiVersion: 'v1';
  canonicalPathname: string;
  isLegacyMount: boolean;
}):
  | { ok: true; route: CompiledGatewayRoute; upstreamPathname: string; isLegacyAlias: boolean }
  | { ok: false; status: 403 | 405 | 503; code: string; error: string } {
  const { policy, group, method, apiVersion, canonicalPathname, isLegacyMount } = params;

  if (group === 'public') {
    const legacyPublicPrefix = `/${apiVersion}/public/`;
    if (canonicalPathname.startsWith(legacyPublicPrefix)) {
      const direct = matchGatewayRouteV2({ policy, group, method, canonicalPathname });
      if (!direct.ok) return direct as { ok: false; status: 403 | 405 | 503; code: string; error: string };
      return {
        ok: true,
        route: direct.route,
        upstreamPathname: canonicalPathname,
        isLegacyAlias: true,
      };
    }

    const mappedPathname = canonicalPathname === '/'
      ? `/${apiVersion}/public`
      : `/${apiVersion}/public${canonicalPathname}`;
    const directRes = matchGatewayRouteV2({ policy, group, method, canonicalPathname });
    const mappedRes = matchGatewayRouteV2({ policy, group, method, canonicalPathname: mappedPathname });

    if (directRes.ok && mappedRes.ok) {
      return {
        ok: false,
        status: 503,
        code: 'AMBIGUOUS_ROUTE_POLICY',
        error: 'Ambiguous route policy: both direct and version-mapped public routes matched',
      };
    }
    if (directRes.ok) {
      return {
        ok: true,
        route: directRes.route,
        upstreamPathname: canonicalPathname,
        isLegacyAlias: false,
      };
    }
    if (mappedRes.ok) {
      return {
        ok: true,
        route: mappedRes.route,
        upstreamPathname: mappedPathname,
        isLegacyAlias: false,
      };
    }
    return directRes as { ok: false; status: 403 | 405 | 503; code: string; error: string };
  }

  // Admin group
  if (isLegacyMount) {
    const direct = matchGatewayRouteV2({ policy, group, method, canonicalPathname });
    if (!direct.ok) return direct as { ok: false; status: 403 | 405 | 503; code: string; error: string };
    return {
      ok: true,
      route: direct.route,
      upstreamPathname: canonicalPathname,
      isLegacyAlias: true,
    };
  }

  if (RESERVED_CORE_ADMIN_APP_LIFECYCLE_SUBPATHS.has(canonicalPathname)) {
    return {
      ok: false,
      status: 403,
      code: 'ROUTE_NOT_ALLOWLISTED',
      error: 'Reserved Core application lifecycle path cannot be proxied through App Gateway',
    };
  }

  if (/^\/v[1-9]\d*\//.test(canonicalPathname)) {
    const direct = matchGatewayRouteV2({ policy, group, method, canonicalPathname });
    if (!direct.ok) return direct as { ok: false; status: 403 | 405 | 503; code: string; error: string };
    return {
      ok: true,
      route: direct.route,
      upstreamPathname: canonicalPathname,
      isLegacyAlias: true,
    };
  }

  const mappedPathname = canonicalPathname === '/'
    ? `/${apiVersion}`
    : `/${apiVersion}${canonicalPathname}`;
  const directRes = matchGatewayRouteV2({ policy, group, method, canonicalPathname });
  const mappedRes = matchGatewayRouteV2({ policy, group, method, canonicalPathname: mappedPathname });

  if (directRes.ok && mappedRes.ok) {
    return {
      ok: false,
      status: 503,
      code: 'AMBIGUOUS_ROUTE_POLICY',
      error: 'Ambiguous route policy: both direct and version-mapped admin routes matched',
    };
  }
  if (directRes.ok) {
    return {
      ok: true,
      route: directRes.route,
      upstreamPathname: canonicalPathname,
      isLegacyAlias: false,
    };
  }
  if (mappedRes.ok) {
    return {
      ok: true,
      route: mappedRes.route,
      upstreamPathname: mappedPathname,
      isLegacyAlias: false,
    };
  }
  return directRes as { ok: false; status: 403 | 405 | 503; code: string; error: string };
}

/**
 * Authoritative Core D1 scope resolution (zero isolate cache).
 * - Owner (verified active in wb_users + wb_roles.slug = 'owner'): receives ONLY explicit non-wildcard
 *   manifest.permissions[].slug (NEVER `*`).
 * - Non-owner active user: `(wb_role_permissions ∪ wb_user_permissions) ∩ manifest.permissions`.
 * - API key (`wb_sk_*`): explicit `key.scopes ∩ manifest.permissions` (NEVER expands `*` wildcard).
 * - Authorization succeeds ONLY if ALL `requiredScopes` of the matched route are granted (never treats
 *   any non-empty scope subset as sufficient) and returns exact least-privilege `requiredScopes`.
 */
export async function authorizeCallerScopesForRoute(params: {
  db: D1Database;
  user: GatewayAuthUserContext;
  policy: VerifiedGatewayPolicyV2;
  requiredScopes: readonly string[];
  ownerOnly?: boolean;
}): Promise<
  | { ok: true; grantedScopes: readonly string[]; authSource: 'core-session-jwt' | 'core-api-key' }
  | { ok: false; status: 401 | 403; code: string; error: string }
> {
  const { db, user, policy, requiredScopes, ownerOnly } = params;

  if (!user || typeof user.sub !== 'string' || !user.sub.trim()) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Missing authenticated caller identity' };
  }
  if (!Array.isArray(requiredScopes) || requiredScopes.length === 0) {
    return { ok: false, status: 403, code: 'MISSING_REQUIRED_SCOPES', error: 'Route lacks required scopes policy' };
  }

  const effectiveScopes = new Set<string>();
  let authSource: 'core-session-jwt' | 'core-api-key';

  if (user.authType === 'api_key') {
    if (ownerOnly === true) {
      return {
        ok: false,
        status: 403,
        code: 'OWNER_SESSION_REQUIRED',
        error: 'API keys are forbidden on Owner-only routes',
      };
    }
    authSource = 'core-api-key';
    const rawScopes = Array.isArray(user.scopes) ? user.scopes : [];
    for (const s of rawScopes) {
      if (typeof s !== 'string' || s.includes('*') || !SCOPE_TOKEN_RE.test(s)) {
        continue; // Never expand wildcard `*` on API keys for App Gateway
      }
      if (policy.declaredPermissions.has(s)) {
        effectiveScopes.add(s);
      }
    }
  } else if (user.authType === 'jwt') {
    authSource = 'core-session-jwt';
    const callerRow = (await db
      .prepare(
        `SELECT u.id AS id, u.status AS status, r.slug AS roleSlug
         FROM wb_users u
         LEFT JOIN wb_roles r ON u.role_id = r.id
         WHERE u.id = ?1
         LIMIT 1`
      )
      .bind(user.sub)
      .first()) as { id: string; status: string; roleSlug: string | null } | null;

    if (!callerRow || callerRow.status !== 'active') {
      return { ok: false, status: 401, code: 'ACCOUNT_INACTIVE', error: 'Authenticated account is inactive or revoked' };
    }

    if (ownerOnly === true && callerRow.roleSlug !== 'owner') {
      return {
        ok: false,
        status: 403,
        code: 'OWNER_ONLY_ROUTE',
        error: 'This route requires an active instance Owner session',
      };
    }

    if (callerRow.roleSlug === 'owner') {
      for (const perm of policy.declaredPermissions) {
        if (!perm.includes('*') && SCOPE_TOKEN_RE.test(perm)) {
          effectiveScopes.add(perm);
        }
      }
    } else {
      const rolePermsRes = await db
        .prepare(
          `SELECT p.slug AS slug
           FROM wb_users u
           INNER JOIN wb_role_permissions rp ON u.role_id = rp.role_id
           INNER JOIN wb_permissions p ON rp.permission_id = p.id
           WHERE u.id = ?1 AND u.status = 'active'`
        )
        .bind(callerRow.id)
        .all();

      const userPermsRes = await db
        .prepare(
          `SELECT p.slug AS slug
           FROM wb_user_permissions up
           INNER JOIN wb_permissions p ON up.permission_id = p.id
           WHERE up.user_id = ?1`
        )
        .bind(callerRow.id)
        .all();

      const allRows = [
        ...((rolePermsRes.results ?? []) as Array<{ slug: unknown }>),
        ...((userPermsRes.results ?? []) as Array<{ slug: unknown }>),
      ];

      for (const row of allRows) {
        if (typeof row.slug !== 'string' || row.slug.includes('*') || !SCOPE_TOKEN_RE.test(row.slug)) {
          continue;
        }
        if (policy.declaredPermissions.has(row.slug)) {
          effectiveScopes.add(row.slug);
        }
      }
    }
  } else {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Unsupported caller authentication type' };
  }

  for (const reqScope of requiredScopes) {
    if (!policy.declaredPermissions.has(reqScope) || !effectiveScopes.has(reqScope)) {
      return {
        ok: false,
        status: 403,
        code: 'INSUFFICIENT_SCOPE',
        error: 'Caller lacks one or more required scopes for this route',
      };
    }
  }

  // Least-privilege: grant strictly the matched route's verified requiredScopes
  return {
    ok: true,
    grantedScopes: Object.freeze([...requiredScopes]),
    authSource,
  };
}
