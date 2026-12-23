/**
 * Core Broker Authorization Policy, D1 Session/Scope Revalidation, TTL Clamping & Audit Redaction (WP-P2-02B).
 *
 * Security invariants (F-R8-01..05):
 * - Authoritative Core D1 revalidation (zero isolate cache) for user active status, exact session expiry,
 *   effective permissions, and active Core ES256 signing key.
 * - Outbound user-delegated JWT TTL strictly clamped to `min(45s, remaining proof lifetime, remaining session lifetime)`
 *   and refuses to mint when expired.
 * - User delegation proofs are strictly restricted to real Core Session JWT callers (API keys & anonymous denied).
 * - Only `POST /v1/broker/core/audit/events` (`core.audit.write`, <= 4 KiB) is exposed as the first Core Capability
 *   (`core/me` and `users/:id` explicitly deferred). Enforces `app:<callerSlug>:` resource namespace, `app_event:`
 *   action prefix, blocks reserved Core security event names, determines actor exclusively in Core, and deep-redacts
 *   tokens/secrets/PII.
 */

import {
  MAX_DELEGATION_TTL_SECONDS,
  assertNoUntrustedSubjectHeaders,
  importEs256PrivateKey,
  importEs256PublicKey,
} from '../foundation/delegation-jwt';
import { getActiveCoreSigningKey } from '../foundation/key-lifecycle';
import {
  AppManifestV2,
  DelegatedBrokerGrantV2,
  GatewayAdminHttpMethod,
  ManifestDependencyV2,
} from '../foundation/manifest-validator';
import { resolveActiveRouteTarget } from '../foundation/registry-repo';
import {
  BrokerUserProofClaims,
  computeBrokerGrantFingerprint,
  constantTimeEqualAscii,
} from './broker-proof';
import {
  CompiledBrokerRoute,
  VerifiedGatewayPolicyV2,
  loadVerifiedGatewayPolicyV2,
} from './route-policy';

export const CORE_AUDIT_CONTRACT_ID = 'core.audit.v1';
export const CORE_AUDIT_SCOPE = 'core.audit.write';
export const CORE_AUDIT_ROUTE_PATH = '/audit/events';
export const MAX_CORE_AUDIT_PAYLOAD_BYTES = 4 * 1024; // 4 KiB
export const DEFAULT_BROKER_DELEGATION_TTL_SECONDS = 45;

export const CORE_DECLARED_PERMISSIONS: ReadonlySet<string> = new Set([CORE_AUDIT_SCOPE]);

const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._-]{8,128}$/;
const SCOPE_TOKEN_RE = /^[a-z][a-z0-9-]{1,31}\.[a-z0-9._-]{1,96}$/;
// F-R9-03: Opaque technical identifier only (alphanumeric + hyphen/underscore, max 48 chars; no spaces, dots, @, slashes, =, +)
const OPAQUE_AUDIT_RESOURCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
const FORBIDDEN_RESOURCE_ID_PREFIX_RE = /^(?:wb_sk_|eyJ)/i;
const AGENT_SERVICE_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const SHA256_LOWER_HEX_RE = /^[a-f0-9]{64}$/;

export const ALLOWED_APP_AUDIT_ACTIONS = [
  'record.created',
  'record.updated',
  'record.deleted',
  'record.archived',
  'record.restored',
  'record.exported',
  'record.published',
  'record.withdrawn',
  'job.started',
  'job.completed',
  'job.failed',
  'sync.completed',
  'sync.failed',
  'webhook.dispatched',
  'webhook.failed',
  'config.updated',
] as const;

export const ALLOWED_APP_AUDIT_RESOURCE_TYPES = [
  'record',
  'document',
  'item',
  'batch',
  'job',
  'sync',
  'webhook',
  'config',
  'export',
  'attachment',
] as const;

export const ALLOWED_APP_AUDIT_OUTCOMES = [
  'success',
  'failure',
  'denied',
  'partial',
  'queued',
] as const;

export const ALLOWED_APP_AUDIT_REASON_CODES = [
  'OK',
  'CREATED',
  'UPDATED',
  'DELETED',
  'NO_OP',
  'VALIDATION_FAILED',
  'CONFLICT',
  'NOT_FOUND',
  'RATE_LIMITED',
  'UPSTREAM_ERROR',
  'TIMEOUT',
  'POLICY_DENIED',
  'STALE_REVISION',
  'PRECONDITION_FAILED',
] as const;

export type AppAuditAction = (typeof ALLOWED_APP_AUDIT_ACTIONS)[number];
export type AppAuditResourceType = (typeof ALLOWED_APP_AUDIT_RESOURCE_TYPES)[number];
export type AppAuditOutcome = (typeof ALLOWED_APP_AUDIT_OUTCOMES)[number];
export type AppAuditReasonCode = (typeof ALLOWED_APP_AUDIT_REASON_CODES)[number];

const ALLOWED_AUDIT_ACTION_SET = new Set<string>(ALLOWED_APP_AUDIT_ACTIONS);
const ALLOWED_AUDIT_RESOURCE_TYPE_SET = new Set<string>(ALLOWED_APP_AUDIT_RESOURCE_TYPES);
const ALLOWED_AUDIT_OUTCOME_SET = new Set<string>(ALLOWED_APP_AUDIT_OUTCOMES);
const ALLOWED_AUDIT_REASON_CODE_SET = new Set<string>(ALLOWED_APP_AUDIT_REASON_CODES);

const FORBIDDEN_BROKER_INBOUND_HEADERS = new Set([
  'x-webbios-delegation',
  'x-webbios-instance',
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

// F-R9-03: Minimal structured Audit Events DRAFT top-level keys (free-form resourceTitle removed)
const ALLOWED_AUDIT_TOP_KEYS = new Set([
  'action',
  'resourceType',
  'resourceId',
  'metadata',
]);

// F-R9-03: Explicit finite flat technical metadata allowlist
const ALLOWED_AUDIT_METADATA_KEYS = new Set([
  'outcome',
  'reasonCode',
  'httpStatus',
  'durationMs',
  'itemCount',
  'retryCount',
  'dryRun',
  'ai_assisted',
  'agent_service_slug',
  'approval_revision_id',
  'approval_content_sha256',
]);

const RESERVED_SECURITY_AUDIT_PREFIXES = [
  'auth.',
  'session.',
  'key.',
  'role.',
  'permission.',
  'rbac.',
  'security.',
  'core.',
  'admin.',
  'system.',
  'owner.',
  'bootstrap.',
  'app_event:',
];

const RESERVED_SECURITY_AUDIT_EXACT = new Set([
  'login',
  'logout',
  'revoke',
  'bootstrap',
  'setup-owner',
  'seed',
  'token_mint',
  'key_rotate',
  'key_revoke',
]);

export interface VerifiedActiveSigningMaterial {
  kid: string;
  privateKey: CryptoKey;
  activePublicKey: CryptoKey;
}

export interface AuthoritativeUserSessionInfo {
  userId: string;
  roleSlug: string | null;
  sessionId: string;
  sessionExpiresAtIso: string;
  remainingSessionSeconds: number;
}

export interface StructuredAppAuditMetadata {
  outcome?: AppAuditOutcome;
  reasonCode?: AppAuditReasonCode;
  httpStatus?: number;
  durationMs?: number;
  itemCount?: number;
  retryCount?: number;
  dryRun?: boolean;
  ai_assisted?: boolean;
  agent_service_slug?: string;
  approval_revision_id?: string;
  approval_content_sha256?: string;
}

/**
 * Returns true when an App audit payload includes any optional AI or revision-approval
 * attribution fields. These fields are strictly App-declared assertions and never
 * authenticate an agent or replace Core-verified human principal evidence.
 */
export function hasAppDeclaredAttribution(metadata: StructuredAppAuditMetadata): boolean {
  return (
    metadata.ai_assisted !== undefined ||
    metadata.agent_service_slug !== undefined ||
    metadata.approval_revision_id !== undefined ||
    metadata.approval_content_sha256 !== undefined
  );
}

export interface ValidatedAppAuditEvent {
  action: AppAuditAction;
  storedAction: string;
  resourceType: AppAuditResourceType;
  storedResourceType: string;
  resourceId: string | null;
  metadata: StructuredAppAuditMetadata;
}

export function assertNoUntrustedBrokerHeaders(
  headers: Headers
): { ok: true } | { ok: false; header: string } {
  const baseCheck = assertNoUntrustedSubjectHeaders(headers);
  if (!baseCheck.ok) {
    return baseCheck;
  }
  for (const [key, val] of headers.entries()) {
    const lower = key.toLowerCase();
    if (val.trim().length > 0 && FORBIDDEN_BROKER_INBOUND_HEADERS.has(lower)) {
      return { ok: false, header: lower };
    }
  }
  return { ok: true };
}

export function validateIdempotencyKeyHeader(
  rawValue: string | undefined
): { ok: true; key: string } | { ok: false; error: string } {
  if (!rawValue || !IDEMPOTENCY_KEY_RE.test(rawValue.trim())) {
    return {
      ok: false,
      error: 'Mutating broker requests require a valid Idempotency-Key header (8-128 chars: a-zA-Z0-9._-)',
    };
  }
  return { ok: true, key: rawValue.trim() };
}

/**
 * Authoritative D1 read + coordinate/kid check for active Core ES256 signing key.
 * Shared across Gateway and Broker so revoked/mismatched keys fail closed immediately.
 */
export async function loadVerifiedActiveSigningKeyMaterial(params: {
  db: D1Database;
  privateKeyJwkRaw: string | undefined;
  configuredKeyId: string | undefined;
}): Promise<
  | { ok: true; material: VerifiedActiveSigningMaterial }
  | { ok: false; code: string; message: string }
> {
  if (!params.privateKeyJwkRaw || !params.privateKeyJwkRaw.trim()) {
    return { ok: false, code: 'SIGNING_KEY_UNAVAILABLE', message: 'Core signing key is not configured' };
  }

  const activeKey = await getActiveCoreSigningKey(params.db, params.configuredKeyId?.trim() || undefined);
  if (!activeKey) {
    return { ok: false, code: 'SIGNING_KEY_UNAVAILABLE', message: 'No active Core signing key available' };
  }

  let parsedPrivateJwk: Record<string, unknown>;
  try {
    const parsed = JSON.parse(params.privateKeyJwkRaw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, code: 'SIGNING_KEY_UNAVAILABLE', message: 'Malformed Core signing key material' };
    }
    parsedPrivateJwk = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, code: 'SIGNING_KEY_UNAVAILABLE', message: 'Malformed Core signing key material' };
  }

  if (
    parsedPrivateJwk.kty !== 'EC' ||
    parsedPrivateJwk.crv !== 'P-256' ||
    typeof parsedPrivateJwk.d !== 'string' ||
    !parsedPrivateJwk.d.trim() ||
    parsedPrivateJwk.x !== activeKey.publicJwk.x ||
    parsedPrivateJwk.y !== activeKey.publicJwk.y
  ) {
    return {
      ok: false,
      code: 'SIGNING_KEY_MISMATCH',
      message: 'Runtime signing key does not match authoritative active Core public key',
    };
  }

  if (typeof parsedPrivateJwk.kid === 'string' && parsedPrivateJwk.kid.trim() && parsedPrivateJwk.kid !== activeKey.kid) {
    return {
      ok: false,
      code: 'SIGNING_KEY_MISMATCH',
      message: 'Runtime signing key kid does not match authoritative active Core key',
    };
  }

  const normalizedPrivateJwk: JsonWebKey = {
    kty: 'EC',
    crv: 'P-256',
    x: activeKey.publicJwk.x,
    y: activeKey.publicJwk.y,
    d: parsedPrivateJwk.d,
  };

  try {
    const privateKey = await importEs256PrivateKey(normalizedPrivateJwk);
    const activePublicKey = await importEs256PublicKey(activeKey.publicJwk);
    return {
      ok: true,
      material: {
        kid: activeKey.kid,
        privateKey,
        activePublicKey,
      },
    };
  } catch {
    return {
      ok: false,
      code: 'SIGNING_KEY_MISMATCH',
      message: 'Runtime private key is invalid or does not match active Core public key',
    };
  }
}

/**
 * Authoritative Core D1 verification of active user AND exact non-expired session (`wb_users` + `wb_sessions`).
 */
export async function verifyAuthoritativeUserSessionInD1(
  db: D1Database,
  params: { userId: string; sessionId: string; nowMs: number }
): Promise<
  | { ok: true; session: AuthoritativeUserSessionInfo }
  | { ok: false; status: 401; code: string; error: string }
> {
  const userRow = (await db
    .prepare(
      `SELECT u.id AS id, u.status AS status, r.slug AS roleSlug
       FROM wb_users u
       LEFT JOIN wb_roles r ON u.role_id = r.id
       WHERE u.id = ?1
       LIMIT 1`
    )
    .bind(params.userId)
    .first()) as { id: string; status: string; roleSlug: string | null } | null;

  if (!userRow || userRow.status !== 'active') {
    return {
      ok: false,
      status: 401,
      code: 'ACCOUNT_INACTIVE',
      error: 'Delegated user account is inactive or revoked',
    };
  }

  const sessionRow = (await db
    .prepare(
      `SELECT id, expires_at AS expiresAt
       FROM wb_sessions
       WHERE id = ?1 AND user_id = ?2
       LIMIT 1`
    )
    .bind(params.sessionId, userRow.id)
    .first()) as { id: string; expiresAt: string } | null;

  if (!sessionRow || typeof sessionRow.expiresAt !== 'string') {
    return {
      ok: false,
      status: 401,
      code: 'SESSION_REVOKED_OR_EXPIRED',
      error: 'Delegated user session is revoked or not found',
    };
  }

  const expMs = Date.parse(sessionRow.expiresAt);
  if (!Number.isFinite(expMs)) {
    return {
      ok: false,
      status: 401,
      code: 'SESSION_REVOKED_OR_EXPIRED',
      error: 'Delegated user session expiry is malformed',
    };
  }

  const remainingSessionSeconds = Math.floor((expMs - params.nowMs) / 1000);
  if (remainingSessionSeconds < 1) {
    return {
      ok: false,
      status: 401,
      code: 'SESSION_REVOKED_OR_EXPIRED',
      error: 'Delegated user session has expired',
    };
  }

  return {
    ok: true,
    session: {
      userId: userRow.id,
      roleSlug: userRow.roleSlug ?? null,
      sessionId: sessionRow.id,
      sessionExpiresAtIso: sessionRow.expiresAt,
      remainingSessionSeconds,
    },
  };
}

/**
 * F-R8-02: Clamp outbound user-delegated JWT TTL to `min(45s, remaining proof lifetime, remaining session lifetime)`.
 */
export function computeClampedUserDelegatedTtlSeconds(params: {
  remainingProofSeconds: number;
  remainingSessionSeconds: number;
  defaultTtlSeconds?: number;
}): { ok: true; ttlSeconds: number } | { ok: false; code: string; error: string } {
  const cap = Math.min(
    MAX_DELEGATION_TTL_SECONDS,
    params.defaultTtlSeconds ?? DEFAULT_BROKER_DELEGATION_TTL_SECONDS
  );
  const clamped = Math.floor(Math.min(cap, params.remainingProofSeconds, params.remainingSessionSeconds));
  if (!Number.isFinite(clamped) || clamped < 1) {
    return {
      ok: false,
      code: 'SESSION_OR_PROOF_EXPIRED',
      error: 'Remaining proof or session lifetime is exhausted',
    };
  }
  return { ok: true, ttlSeconds: clamped };
}

/**
 * Authoritative Core D1 scope resolution for a verified active user intersected with explicit target permissions.
 * Owner receives explicit non-wildcard target permissions ONLY (never `*`).
 */
export async function resolveAuthoritativeUserScopesForTarget(
  db: D1Database,
  params: {
    userId: string;
    roleSlug: string | null;
    targetDeclaredPermissions: ReadonlySet<string>;
  }
): Promise<ReadonlySet<string>> {
  const effective = new Set<string>();
  if (params.roleSlug === 'owner') {
    for (const perm of params.targetDeclaredPermissions) {
      if (!perm.includes('*') && SCOPE_TOKEN_RE.test(perm)) {
        effective.add(perm);
      }
    }
    return effective;
  }

  const rolePermsRes = await db
    .prepare(
      `SELECT p.slug AS slug
       FROM wb_users u
       INNER JOIN wb_role_permissions rp ON u.role_id = rp.role_id
       INNER JOIN wb_permissions p ON rp.permission_id = p.id
       WHERE u.id = ?1 AND u.status = 'active'`
    )
    .bind(params.userId)
    .all();

  const userPermsRes = await db
    .prepare(
      `SELECT p.slug AS slug
       FROM wb_user_permissions up
       INNER JOIN wb_permissions p ON up.permission_id = p.id
       WHERE up.user_id = ?1`
    )
    .bind(params.userId)
    .all();

  const rows = [
    ...((rolePermsRes.results ?? []) as Array<{ slug: unknown }>),
    ...((userPermsRes.results ?? []) as Array<{ slug: unknown }>),
  ];

  for (const row of rows) {
    if (typeof row.slug !== 'string' || row.slug.includes('*') || !SCOPE_TOKEN_RE.test(row.slug)) {
      continue;
    }
    if (params.targetDeclaredPermissions.has(row.slug)) {
      effective.add(row.slug);
    }
  }
  return effective;
}

function routePrefixMatchesPath(routePrefix: string, canonicalPath: string): boolean {
  const cleanPrefix = routePrefix.length > 1 && routePrefix.endsWith('/') ? routePrefix.slice(0, -1) : routePrefix;
  if (!cleanPrefix.startsWith('/')) return false;
  if (cleanPrefix === '/') return true;
  return canonicalPath === cleanPrefix || canonicalPath.startsWith(`${cleanPrefix}/`);
}

export function findMatchingCallerDependencies(params: {
  callerManifest: AppManifestV2;
  targetSlug: string;
  targetManifest?: AppManifestV2;
  canonicalPathname: string;
}):
  | { ok: true; dependencies: readonly ManifestDependencyV2[] }
  | { ok: false; code: string; error: string } {
  const { callerManifest, targetSlug, targetManifest, canonicalPathname } = params;

  if (!callerManifest.capabilities.includes('inter-app.broker')) {
    return {
      ok: false,
      code: 'BROKER_CAPABILITY_MISSING',
      error: 'Caller app does not declare "inter-app.broker" capability',
    };
  }

  const allDeps = [...callerManifest.dependencies.required, ...callerManifest.dependencies.optional].filter(
    (d) => d.slug === targetSlug
  );
  if (allDeps.length === 0) {
    return {
      ok: false,
      code: 'BROKER_DEPENDENCY_DENIED',
      error: 'Caller app does not declare a dependency on target',
    };
  }

  if (targetSlug === 'core') {
    const coreAuditDeps = allDeps.filter((d) => d.contractId === CORE_AUDIT_CONTRACT_ID);
    if (coreAuditDeps.length === 0) {
      return {
        ok: false,
        code: 'BROKER_DEPENDENCY_DENIED',
        error: `Caller app does not declare "${CORE_AUDIT_CONTRACT_ID}" dependency`,
      };
    }
    return { ok: true, dependencies: coreAuditDeps };
  }

  if (!targetManifest) {
    return { ok: false, code: 'BROKER_DEPENDENCY_DENIED', error: 'Target manifest unavailable for contract match' };
  }

  const matchingDeps = allDeps.filter((dep) =>
    targetManifest.exports.some(
      (exp) => exp.contractId === dep.contractId && routePrefixMatchesPath(exp.routePrefix, canonicalPathname)
    )
  );
  if (matchingDeps.length === 0) {
    return {
      ok: false,
      code: 'BROKER_CONTRACT_MISMATCH',
      error: 'No declared caller dependency matches an exported target contract for this route',
    };
  }

  return { ok: true, dependencies: matchingDeps };
}

export function authorizeServiceOnlyScopes(params: {
  matchingDependencies: readonly ManifestDependencyV2[];
  targetDeclaredPermissions: ReadonlySet<string>;
  requiredScopes: readonly string[];
}): { ok: true; grantedScopes: readonly string[] } | { ok: false; code: string; error: string } {
  const granted = new Set<string>();
  for (const dep of params.matchingDependencies) {
    if (!Array.isArray(dep.serviceScopes)) continue;
    for (const s of dep.serviceScopes) {
      if (typeof s === 'string' && !s.includes('*') && SCOPE_TOKEN_RE.test(s) && params.targetDeclaredPermissions.has(s)) {
        granted.add(s);
      }
    }
  }

  for (const req of params.requiredScopes) {
    if (!params.targetDeclaredPermissions.has(req) || !granted.has(req)) {
      return {
        ok: false,
        code: 'INSUFFICIENT_SERVICE_SCOPE',
        error: 'Caller app lacks required explicit serviceScopes for this broker route',
      };
    }
  }

  return { ok: true, grantedScopes: Object.freeze([...params.requiredScopes]) };
}

/**
 * F-R9-01 exact source admin route & grant fingerprint revalidation:
 * Revalidates the EXACT current source admin route identified by `(proof.src_method, proof.src_route)`
 * in authoritative D1 caller policy, NEVER falls back to searching alternate routes, and verifies
 * canonical `grant_fp` parity (detects grant removal, scope drift, or method/route drift even when
 * caller `revocation_epoch` has not changed).
 */
export async function revalidateExactCallerSourceGrant(params: {
  callerPolicy: VerifiedGatewayPolicyV2;
  proof: BrokerUserProofClaims;
  targetSlug: string;
  method: GatewayAdminHttpMethod;
  targetRoutePattern: string;
  requiredScopes: readonly string[];
}): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
  const { callerPolicy, proof, targetSlug, method, targetRoutePattern, requiredScopes } = params;

  const matchingSourceRoutes = callerPolicy.adminRoutes.filter(
    (r) => r.method === proof.src_method && r.path === proof.src_route
  );
  if (matchingSourceRoutes.length !== 1) {
    return {
      ok: false,
      code: 'CALLER_SOURCE_ROUTE_MISSING_OR_AMBIGUOUS',
      error: 'Caller source admin route bound in user proof no longer exists uniquely in active manifest policy',
    };
  }

  const sourceRoute = matchingSourceRoutes[0];
  if (!sourceRoute.delegatedBrokerGrants || sourceRoute.delegatedBrokerGrants.length !== 1) {
    return {
      ok: false,
      code: 'CALLER_DELEGATION_GRANT_REVOKED',
      error: 'Bound caller source admin route no longer declares an active delegatedBrokerGrant',
    };
  }

  const grant = sourceRoute.delegatedBrokerGrants[0];
  if (
    grant.target !== targetSlug ||
    grant.method !== method ||
    grant.path !== targetRoutePattern ||
    !requiredScopes.every((req) => grant.scopes.includes(req))
  ) {
    return {
      ok: false,
      code: 'CALLER_DELEGATION_GRANT_MISMATCH',
      error: 'Bound caller source route grant no longer authorizes this target route or required scopes',
    };
  }

  let currentFp: { canonicalSourceRoute: string; canonicalGrantPath: string; fingerprint: string };
  try {
    currentFp = await computeBrokerGrantFingerprint(callerPolicy.slug, {
      sourceMethod: sourceRoute.method as GatewayAdminHttpMethod,
      sourceRoutePattern: sourceRoute.path,
      sourceRequiredScopes: sourceRoute.requiredScopes,
      grantTarget: grant.target,
      grantMethod: grant.method,
      grantPath: grant.path,
      grantScopes: grant.scopes,
    });
  } catch {
    return {
      ok: false,
      code: 'CALLER_GRANT_POLICY_INVALID',
      error: 'Failed to recompute canonical grant fingerprint for bound caller source route',
    };
  }

  if (!constantTimeEqualAscii(currentFp.fingerprint, proof.grant_fp)) {
    return {
      ok: false,
      code: 'CALLER_GRANT_FINGERPRINT_DRIFT',
      error: 'Caller source admin route or delegated grant policy drifted since proof issuance',
    };
  }

  return { ok: true };
}

/**
 * Gateway-side helper (F-R8-01, F-R8-04):
 * Resolves whether an authenticated Core Session JWT caller on App A may receive a narrow
 * `wb-broker-user-proof+jwt` for an explicit `delegatedBrokerGrants[0]` entry.
 * Returns `issue: false` (fail-closed omit) when the caller lacks required target scopes or target is ineligible,
 * or `{ ok: false, status: 401 }` if the user/session is no longer active/unexpired.
 */
export async function resolveGatewayBrokerProofGrant(params: {
  db: D1Database;
  coreInstanceId: string;
  allowedZoneSuffix?: string;
  callerPolicy: VerifiedGatewayPolicyV2;
  grant: DelegatedBrokerGrantV2;
  userId: string;
  sessionId: string;
  nowMs: number;
}): Promise<
  | { ok: true; issue: true; scopes: readonly string[]; sessionExpiresAtIso: string }
  | { ok: true; issue: false }
  | { ok: false; status: 401; code: string; error: string }
> {
  const { db, coreInstanceId, allowedZoneSuffix, callerPolicy, grant, userId, sessionId, nowMs } = params;

  const sessionRes = await verifyAuthoritativeUserSessionInD1(db, { userId, sessionId, nowMs });
  if (!sessionRes.ok) {
    return sessionRes as { ok: false; status: 401; code: string; error: string };
  }
  const session = (sessionRes as { ok: true; session: AuthoritativeUserSessionInfo }).session;

  let targetDeclaredPermissions: ReadonlySet<string>;
  let requiredTargetScopes: readonly string[];

  if (grant.target === 'core') {
    if (grant.method !== 'POST' || grant.path !== CORE_AUDIT_ROUTE_PATH) {
      return { ok: true, issue: false };
    }
    const depCheck = findMatchingCallerDependencies({
      callerManifest: callerPolicy.manifest,
      targetSlug: 'core',
      canonicalPathname: CORE_AUDIT_ROUTE_PATH,
    });
    if (!depCheck.ok) {
      return { ok: true, issue: false };
    }
    targetDeclaredPermissions = CORE_DECLARED_PERMISSIONS;
    requiredTargetScopes = [CORE_AUDIT_SCOPE];
    if (!grant.scopes.includes(CORE_AUDIT_SCOPE)) {
      return { ok: true, issue: false };
    }
  } else {
    const targetActive = await resolveActiveRouteTarget(db, {
      slug: grant.target,
      expectedInstanceId: coreInstanceId,
      allowedZoneSuffix,
    });
    if (!targetActive) {
      return { ok: true, issue: false };
    }
    const targetPolicyRes = loadVerifiedGatewayPolicyV2({
      slug: targetActive.slug,
      observedVersion: targetActive.observedVersion,
      manifestJson: targetActive.manifestJson,
      routesAllowlistJson: targetActive.routesAllowlistJson,
    });
    if (!targetPolicyRes.ok) {
      return { ok: true, issue: false };
    }
    const targetPolicy = (targetPolicyRes as { ok: true; policy: VerifiedGatewayPolicyV2 }).policy;

    const matchedTargetBrokerRoute: CompiledBrokerRoute | undefined = targetPolicy.brokerRoutes.find(
      (r) => r.method === grant.method && r.path === grant.path && r.authModes.includes('user_delegated')
    );
    if (!matchedTargetBrokerRoute) {
      return { ok: true, issue: false };
    }

    const depCheck = findMatchingCallerDependencies({
      callerManifest: callerPolicy.manifest,
      targetSlug: grant.target,
      targetManifest: targetPolicy.manifest,
      canonicalPathname: grant.path,
    });
    if (!depCheck.ok) {
      return { ok: true, issue: false };
    }

    targetDeclaredPermissions = targetPolicy.declaredPermissions;
    requiredTargetScopes = matchedTargetBrokerRoute.requiredScopes;

    // Grant MUST explicitly authorize all required scopes of the target broker route
    for (const req of requiredTargetScopes) {
      if (!grant.scopes.includes(req)) {
        return { ok: true, issue: false };
      }
    }
  }

  const effectiveUserScopes = await resolveAuthoritativeUserScopesForTarget(db, {
    userId: session.userId,
    roleSlug: session.roleSlug,
    targetDeclaredPermissions,
  });

  // Require ALL target route requiredScopes in intersection (least privilege)
  for (const req of requiredTargetScopes) {
    if (!effectiveUserScopes.has(req)) {
      return { ok: true, issue: false };
    }
  }

  return {
    ok: true,
    issue: true,
    scopes: Object.freeze([...requiredTargetScopes]),
    sessionExpiresAtIso: session.sessionExpiresAtIso,
  };
}

/**
 * F-R8-05 & F-R9-03: Strict minimal structured Audit Events DRAFT validation for
 * `POST /v1/broker/core/audit/events`.
 *
 * Enforces explicit finite enums for `action`, `resourceType`, `metadata.outcome`, and
 * `metadata.reasonCode`; removes free-form `resourceTitle`; constrains `resourceId` to an
 * opaque technical identifier; requires flat bounded technical `metadata` only; rejects unknown
 * keys, nested objects/arrays, free-form business content, and reserved Core security actions
 * fail-closed rather than relying on regex redaction.
 */
export function validateStructuredAppAuditEvent(params: {
  bodyBytes: Uint8Array;
  callerSlug: string;
}):
  | { ok: true; event: ValidatedAppAuditEvent }
  | { ok: false; status: 400 | 403 | 413; code: string; error: string } {
  if (params.bodyBytes.byteLength === 0) {
    return { ok: false, status: 400, code: 'EMPTY_AUDIT_PAYLOAD', error: 'Audit event payload is required' };
  }
  if (params.bodyBytes.byteLength > MAX_CORE_AUDIT_PAYLOAD_BYTES) {
    return {
      ok: false,
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      error: `Audit event payload exceeds maximum limit of ${MAX_CORE_AUDIT_PAYLOAD_BYTES} bytes`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(params.bodyBytes));
  } catch {
    return { ok: false, status: 400, code: 'INVALID_AUDIT_PAYLOAD', error: 'Audit payload must be valid JSON' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, code: 'INVALID_AUDIT_PAYLOAD', error: 'Audit payload must be a JSON object' };
  }

  const obj = parsed as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_AUDIT_TOP_KEYS.has(key)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_AUDIT_FIELD',
        error: `Unexpected or forbidden audit payload field "${key}"`,
      };
    }
  }

  const rawAction = obj.action;
  if (typeof rawAction !== 'string' || !rawAction.trim()) {
    return { ok: false, status: 400, code: 'INVALID_AUDIT_ACTION', error: 'Audit action is required' };
  }
  const actionLower = rawAction.toLowerCase();
  if (
    RESERVED_SECURITY_AUDIT_EXACT.has(actionLower) ||
    RESERVED_SECURITY_AUDIT_PREFIXES.some((prefix) => actionLower.startsWith(prefix))
  ) {
    return {
      ok: false,
      status: 403,
      code: 'RESERVED_SECURITY_ACTION',
      error: 'App audit events cannot spoof or overwrite reserved Core security audit actions',
    };
  }
  if (!ALLOWED_AUDIT_ACTION_SET.has(rawAction)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_AUDIT_ACTION',
      error: 'Audit action must be a member of the explicit App Audit Events allowlist enum',
    };
  }
  const action = rawAction as AppAuditAction;

  const rawResourceType = obj.resourceType;
  if (typeof rawResourceType !== 'string' || !ALLOWED_AUDIT_RESOURCE_TYPE_SET.has(rawResourceType)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RESOURCE_TYPE',
      error: 'Audit resourceType must be a member of the explicit App Audit Events allowlist enum',
    };
  }
  const resourceType = rawResourceType as AppAuditResourceType;

  let resourceId: string | null = null;
  if (obj.resourceId !== undefined && obj.resourceId !== null) {
    if (
      typeof obj.resourceId !== 'string' ||
      !OPAQUE_AUDIT_RESOURCE_ID_RE.test(obj.resourceId) ||
      FORBIDDEN_RESOURCE_ID_PREFIX_RE.test(obj.resourceId)
    ) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_RESOURCE_ID',
        error: 'resourceId must be an opaque technical identifier (1-48 chars: a-zA-Z0-9_-; no spaces, punctuation, or credential prefixes)',
      };
    }
    resourceId = obj.resourceId;
  }

  const metadata: StructuredAppAuditMetadata = {};
  if (obj.metadata !== undefined && obj.metadata !== null) {
    if (typeof obj.metadata !== 'object' || Array.isArray(obj.metadata)) {
      return { ok: false, status: 400, code: 'INVALID_AUDIT_METADATA', error: 'metadata must be a flat JSON object' };
    }
    const rawMeta = obj.metadata as Record<string, unknown>;
    for (const [k, v] of Object.entries(rawMeta)) {
      if (!ALLOWED_AUDIT_METADATA_KEYS.has(k)) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_AUDIT_METADATA',
          error: `Unexpected or forbidden audit metadata key "${k}"`,
        };
      }
      if (v === null || v === undefined) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_AUDIT_METADATA',
          error: `Audit metadata key "${k}" must not be null`,
        };
      }
      if (typeof v === 'object') {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_AUDIT_METADATA',
          error: `Nested objects or arrays are forbidden in audit metadata key "${k}"`,
        };
      }

      switch (k) {
        case 'outcome': {
          if (typeof v !== 'string' || !ALLOWED_AUDIT_OUTCOME_SET.has(v)) {
            return { ok: false, status: 400, code: 'INVALID_AUDIT_METADATA', error: 'metadata.outcome must be an allowlisted enum value' };
          }
          metadata.outcome = v as AppAuditOutcome;
          break;
        }
        case 'reasonCode': {
          if (typeof v !== 'string' || !ALLOWED_AUDIT_REASON_CODE_SET.has(v)) {
            return { ok: false, status: 400, code: 'INVALID_AUDIT_METADATA', error: 'metadata.reasonCode must be an allowlisted enum value' };
          }
          metadata.reasonCode = v as AppAuditReasonCode;
          break;
        }
        case 'httpStatus': {
          if (typeof v !== 'number' || !Number.isInteger(v) || v < 100 || v > 599) {
            return { ok: false, status: 400, code: 'INVALID_AUDIT_METADATA', error: 'metadata.httpStatus must be an integer between 100 and 599' };
          }
          metadata.httpStatus = v;
          break;
        }
        case 'durationMs': {
          if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 3_600_000) {
            return { ok: false, status: 400, code: 'INVALID_AUDIT_METADATA', error: 'metadata.durationMs must be an integer between 0 and 3600000' };
          }
          metadata.durationMs = v;
          break;
        }
        case 'itemCount': {
          if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 1_000_000) {
            return { ok: false, status: 400, code: 'INVALID_AUDIT_METADATA', error: 'metadata.itemCount must be an integer between 0 and 1000000' };
          }
          metadata.itemCount = v;
          break;
        }
        case 'retryCount': {
          if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 100) {
            return { ok: false, status: 400, code: 'INVALID_AUDIT_METADATA', error: 'metadata.retryCount must be an integer between 0 and 100' };
          }
          metadata.retryCount = v;
          break;
        }
        case 'dryRun': {
          if (typeof v !== 'boolean') {
            return { ok: false, status: 400, code: 'INVALID_AUDIT_METADATA', error: 'metadata.dryRun must be a boolean' };
          }
          metadata.dryRun = v;
          break;
        }
        case 'ai_assisted': {
          if (typeof v !== 'boolean') {
            return { ok: false, status: 400, code: 'INVALID_AUDIT_METADATA', error: 'metadata.ai_assisted must be a boolean' };
          }
          metadata.ai_assisted = v;
          break;
        }
        case 'agent_service_slug': {
          if (typeof v !== 'string' || !AGENT_SERVICE_SLUG_RE.test(v)) {
            return {
              ok: false,
              status: 400,
              code: 'INVALID_AUDIT_METADATA',
              error: 'metadata.agent_service_slug must be a valid lowercase App slug (2-32 chars)',
            };
          }
          metadata.agent_service_slug = v;
          break;
        }
        case 'approval_revision_id': {
          if (
            typeof v !== 'string' ||
            !OPAQUE_AUDIT_RESOURCE_ID_RE.test(v) ||
            FORBIDDEN_RESOURCE_ID_PREFIX_RE.test(v)
          ) {
            return {
              ok: false,
              status: 400,
              code: 'INVALID_AUDIT_METADATA',
              error: 'metadata.approval_revision_id must be an opaque technical identifier (1-48 chars)',
            };
          }
          metadata.approval_revision_id = v;
          break;
        }
        case 'approval_content_sha256': {
          if (typeof v !== 'string' || !SHA256_LOWER_HEX_RE.test(v)) {
            return {
              ok: false,
              status: 400,
              code: 'INVALID_AUDIT_METADATA',
              error: 'metadata.approval_content_sha256 must be a 64-character lowercase hex SHA-256 digest',
            };
          }
          metadata.approval_content_sha256 = v;
          break;
        }
        default: {
          return { ok: false, status: 400, code: 'INVALID_AUDIT_METADATA', error: `Unsupported metadata key "${k}"` };
        }
      }
    }
    if (metadata.agent_service_slug !== undefined && metadata.ai_assisted !== true) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_AUDIT_METADATA',
        error: 'metadata.agent_service_slug requires metadata.ai_assisted=true',
      };
    }
  }

  return {
    ok: true,
    event: {
      action,
      storedAction: `app_event:${action}`,
      resourceType,
      storedResourceType: `app:${params.callerSlug}:${resourceType}`,
      resourceId,
      metadata,
    },
  };
}
