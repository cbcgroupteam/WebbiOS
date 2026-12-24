/**
 * Generic App Gateway & Core Public JWKS Routes (WP-P2-02A).
 *
 * Routes:
 * - GET  /v1/public/jwks             — Authoritative Core ES256 public JWKs (active + unexpired verify_only)
 * - ALL  /v1/apps/:slug/*            — Authenticated Generic App Gateway (real authMiddleware + D1 RBAC + ES256 delegation <= 60s)
 * - ALL  /v1/public/apps/:slug/*     — Public Generic App Gateway (GET/HEAD only, anonymous_public ES256 token <= 60s)
 *
 * Security invariants (F-R5-01, F-R5-03, F-R5-05, F-R5-06):
 * - Zero identity stubs, zero auth bypass, zero raw manifest/client host trust, zero WfP/Platform calls.
 * - Authoritative D1 reads per request (zero isolate cache for auth, registry, or signing keys).
 * - Cryptographically verifies private signing key against D1 active public JWK before forwarding.
 * - Fails closed on Manifest v1.0.0, unknown schemaVersion, malformed/mismatched policy, or missing required scopes.
 */

import { Context, Hono } from 'hono';
import { Env } from '../bindings';
import { authMiddleware } from '../middlewares/auth';
import {
  MAX_DELEGATION_TTL_SECONDS,
  VerifiedCorePrincipal,
  createAnonymousPublicPrincipal,
  createVerifiedUserPrincipal,
  mintDelegationJwt,
  parseCompactJwtUnverified,
  verifyEs256Signature,
} from '../foundation/delegation-jwt';
import {
  listVerifiableCoreJwks,
} from '../foundation/key-lifecycle';
import { resolveActiveRouteTarget } from '../foundation/registry-repo';
import {
  AppTransport,
  AppTransportTarget,
  GATEWAY_CORRELATION_HEADER,
  GatewayTransportError,
  HttpsCustomDomainTransport,
  MAX_GATEWAY_REQUEST_BYTES,
  MAX_GATEWAY_RESPONSE_BYTES,
  bestEffortCancel,
  buildSanitizedUpstreamRequestHeaders,
  createBoundedSsePassthroughResponse,
  createGatewayDeadlineBudget,
  readBoundedStreamBytes,
  resolveGatewayTimeoutMs,
  sanitizeUpstreamResponse,
  SSE_FIRST_BYTE_TIMEOUT_MS,
  SSE_IDLE_CHUNK_TIMEOUT_MS,
  SSE_MAX_RESPONSE_BYTES,
  SSE_MAX_TOTAL_DURATION_MS,
} from '../gateway/app-transport';
import {
  GATEWAY_ADMIN_HTTP_METHODS,
  GATEWAY_PUBLIC_HTTP_METHODS,
  GatewayAdminHttpMethod,
} from '../foundation/manifest-validator';
import {
  BROKER_USER_PROOF_HEADER,
  MAX_BROKER_USER_PROOF_TTL_SECONDS,
  mintBrokerUserProof,
} from '../gateway/broker-proof';
import {
  VerifiedActiveSigningMaterial,
  loadVerifiedActiveSigningKeyMaterial,
  resolveGatewayBrokerProofGrant,
} from '../gateway/broker-policy';
import {
  CompiledGatewayRoute,
  GatewayAuthUserContext,
  RESERVED_CORE_ADMIN_APP_LIFECYCLE_SLUGS,
  VerifiedGatewayPolicyV2,
  assertNoUntrustedGatewayHeaders,
  authorizeCallerScopesForRoute,
  canonicalizeGatewayRequestTarget,
  loadVerifiedGatewayPolicyV2,
  resolveCanonicalGatewayRouteV2,
} from '../gateway/route-policy';

export const DEFAULT_DELEGATION_TTL_SECONDS = 45;
export const JWKS_CACHE_MAX_AGE_SECONDS = 30;
export const MAX_PUBLIC_POST_REQUEST_BYTES = 32 * 1024; // 32 KiB strict cap on anonymous public POST

const APP_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const CORRELATION_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const TRUSTED_IP_CHARS_RE = /^[0-9a-fA-F:.]{2,64}$/;
const MFE_PUBLIC_ENTRY_PATH = '/_mfe/remoteEntry.js';

async function deriveTrustedPublicClientId(
  cfConnectingIp: string | undefined,
  coreInstanceId: string
): Promise<string | null> {
  const normalizedIp = (cfConnectingIp ?? '').trim().toLowerCase();
  if (!normalizedIp || !TRUSTED_IP_CHARS_RE.test(normalizedIp)) {
    return null;
  }
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`wb-rl-v1:${coreInstanceId}:${normalizedIp}`)
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32);
}
const MFE_ENTRY_ASSET_PATH = 'frontend/remoteEntry.js';
const MFE_MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function resolveStrictMfeCorsOrigin(
  requestOrigin: string | undefined,
  configuredAdminOrigin: string | undefined
): string | undefined {
  if (!configuredAdminOrigin?.trim()) return undefined;
  let adminOriginNormalized: string;
  try {
    const parsed = new URL(configuredAdminOrigin.trim());
    if (parsed.protocol !== 'https:' && parsed.hostname !== 'localhost' && parsed.hostname !== '127.0.0.1') {
      return undefined;
    }
    adminOriginNormalized = parsed.origin;
  } catch {
    return undefined;
  }
  if (!requestOrigin?.trim()) {
    return adminOriginNormalized;
  }
  try {
    const parsedReq = new URL(requestOrigin.trim());
    if (parsedReq.origin === adminOriginNormalized) {
      return adminOriginNormalized;
    }
  } catch {
    // ignore malformed Origin header
  }
  return undefined;
}

export interface GatewayRuntimeBindings {
  DB: D1Database;
  JWT_SECRET: string;
  CORE_INSTANCE_ID?: string;
  CORE_ISSUER?: string;
  CORE_SIGNING_PRIVATE_KEY_JWK?: string;
  CORE_SIGNING_KEY_ID?: string;
  GATEWAY_ALLOWED_ZONE_SUFFIX?: string;
  GATEWAY_REQUEST_TIMEOUT_MS?: string;
}

export interface CreateGatewayAppOptions {
  transport?: AppTransport;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  delegationTtlSeconds?: number;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  sseLimits?: {
    firstByteTimeoutMs?: number;
    idleTimeoutMs?: number;
    maxTotalDurationMs?: number;
    maxResponseBytes?: number;
  };
  includeCanonicalAdminMount?: boolean;
  /** Test-only fallback IP when simulating Cloudflare ingress without CF-Connecting-IP header. */
  testClientIpFallback?: string;
}

function resolveCorrelationId(rawHeader: string | undefined): string {
  if (rawHeader && CORRELATION_ID_RE.test(rawHeader.trim())) {
    return rawHeader.trim();
  }
  return crypto.randomUUID();
}

function sanitizedJsonError(
  status: 400 | 401 | 403 | 404 | 405 | 413 | 415 | 499 | 502 | 503 | 504,
  code: string,
  message: string,
  correlationId: string,
  isAuthenticated: boolean
): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    [GATEWAY_CORRELATION_HEADER]: correlationId,
    'Cache-Control': isAuthenticated ? 'private, no-store' : 'no-store',
  });
  if (isAuthenticated) {
    headers.set('Pragma', 'no-cache');
    headers.set('Vary', 'Authorization');
  }
  return new Response(
    JSON.stringify({
      success: false,
      error_code: code,
      message,
      correlation_id: correlationId,
    }),
    { status, headers }
  );
}

async function mintVerifiedDelegationToken(params: {
  db: D1Database;
  privateKeyJwkRaw: string | undefined;
  configuredKeyId: string | undefined;
  principal: VerifiedCorePrincipal;
  issuer: string;
  instanceId: string;
  targetSlug: string;
  targetAudience: string;
  requestedScopes: readonly string[];
  revocationEpoch: number;
  ttlSeconds: number;
  nowMs: number;
}): Promise<
  | { ok: true; token: string; material: VerifiedActiveSigningMaterial }
  | { ok: false; code: string; message: string }
> {
  const matRes = await loadVerifiedActiveSigningKeyMaterial({
    db: params.db,
    privateKeyJwkRaw: params.privateKeyJwkRaw,
    configuredKeyId: params.configuredKeyId,
  });
  if (!matRes.ok) {
    return matRes as { ok: false; code: string; message: string };
  }
  const material = (matRes as { ok: true; material: VerifiedActiveSigningMaterial }).material;

  const effectiveTtl = Math.min(
    MAX_DELEGATION_TTL_SECONDS,
    Math.max(1, Math.floor(params.ttlSeconds || DEFAULT_DELEGATION_TTL_SECONDS))
  );

  try {
    const minted = await mintDelegationJwt({
      principal: params.principal,
      issuer: params.issuer,
      instanceId: params.instanceId,
      targetSlug: params.targetSlug,
      targetAudience: params.targetAudience,
      requestedScopes: params.requestedScopes,
      revocationEpoch: params.revocationEpoch,
      kid: material.kid,
      privateKey: material.privateKey,
      ttlSeconds: effectiveTtl,
      nowSec: Math.floor(params.nowMs / 1000),
    });

    // Cryptographically prove the runtime private scalar `d` corresponds to the D1 active public key
    const parsedToken = parseCompactJwtUnverified(minted.token);
    if (!parsedToken) {
      return { ok: false, code: 'SIGNING_KEY_MISMATCH', message: 'Minted token self-check failed' };
    }
    const verified = await verifyEs256Signature(
      parsedToken.signingInput,
      parsedToken.signatureBytes,
      material.activePublicKey
    );
    if (!verified) {
      return {
        ok: false,
        code: 'SIGNING_KEY_MISMATCH',
        message: 'Runtime private key failed cryptographic verification against active public key',
      };
    }

    return { ok: true, token: minted.token, material };
  } catch {
    return { ok: false, code: 'SIGNING_KEY_UNAVAILABLE', message: 'Failed to mint delegation token' };
  }
}

export function createGatewayApp(options: CreateGatewayAppOptions = {}) {
  const gateway = new Hono<{ Bindings: Env & Partial<GatewayRuntimeBindings> }>();
  const nowMs = options.nowMs ?? (() => Date.now());
  const delegationTtlSeconds = options.delegationTtlSeconds ?? DEFAULT_DELEGATION_TTL_SECONDS;
  const maxRequestBytes = options.maxRequestBytes ?? MAX_GATEWAY_REQUEST_BYTES;
  const maxResponseBytes = options.maxResponseBytes ?? MAX_GATEWAY_RESPONSE_BYTES;

  const getTransport = (env: Partial<GatewayRuntimeBindings>): AppTransport => {
    if (options.transport) {
      return options.transport;
    }
    return new HttpsCustomDomainTransport({
      fetchImpl: options.fetchImpl,
      allowedZoneSuffix: env.GATEWAY_ALLOWED_ZONE_SUFFIX?.trim() || undefined,
      maxResponseBytes,
    });
  };

  // ============================================================
  // 1. GET /v1/public/jwks — Authoritative Core ES256 Public JWKS
  // ============================================================
  gateway.get('/v1/public/jwks', async (c) => {
    const correlationId = resolveCorrelationId(c.req.header(GATEWAY_CORRELATION_HEADER));
    if (!c.env?.DB) {
      return sanitizedJsonError(503, 'JWKS_UNAVAILABLE', 'Signing key store unavailable', correlationId, false);
    }

    try {
      const keys = await listVerifiableCoreJwks(c.env.DB, nowMs());
      return new Response(JSON.stringify({ keys }), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': `public, max-age=${JWKS_CACHE_MAX_AGE_SECONDS}, must-revalidate`,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
          [GATEWAY_CORRELATION_HEADER]: correlationId,
        },
      });
    } catch {
      return sanitizedJsonError(503, 'JWKS_UNAVAILABLE', 'Unable to load Core JWKS', correlationId, false);
    }
  });

  // ============================================================
  // Shared handler for Authenticated & Public Generic App Gateway
  // ============================================================
  const handleGatewayDispatch = async (
    c: Context<{ Bindings: Env & Partial<GatewayRuntimeBindings> }>,
    group: 'admin' | 'public',
    mountOpts: { isLegacyMount: boolean; apiVersion: 'v1' } = { isLegacyMount: group === 'admin', apiVersion: 'v1' }
  ): Promise<Response> => {
    const isAuthenticated = group === 'admin';
    const correlationId = resolveCorrelationId(c.req.header(GATEWAY_CORRELATION_HEADER));
    const slug = c.req.param('slug') || '';

    if (
      !APP_SLUG_RE.test(slug) ||
      (isAuthenticated && !mountOpts.isLegacyMount && RESERVED_CORE_ADMIN_APP_LIFECYCLE_SLUGS.has(slug))
    ) {
      return sanitizedJsonError(400, 'INVALID_APP_SLUG', 'Invalid app slug', correlationId, isAuthenticated);
    }

    // Reject client-supplied spoofed identity/delegation headers fail-closed
    const spoofCheck = assertNoUntrustedGatewayHeaders(c.req.raw.headers);
    if (!spoofCheck.ok) {
      return sanitizedJsonError(
        400,
        'UNTRUSTED_HEADER_REJECTED',
        'Client-supplied identity or delegation header is forbidden',
        correlationId,
        isAuthenticated
      );
    }

    const coreInstanceId = c.env?.CORE_INSTANCE_ID?.trim();
    if (!c.env?.DB || !coreInstanceId) {
      return sanitizedJsonError(503, 'GATEWAY_MISCONFIGURED', 'Core Gateway is not configured', correlationId, isAuthenticated);
    }

    const mountPrefix = isAuthenticated
      ? mountOpts.isLegacyMount
        ? `/${mountOpts.apiVersion}/apps/${slug}`
        : `/${mountOpts.apiVersion}/admin/apps/${slug}`
      : `/${mountOpts.apiVersion}/public/apps/${slug}`;
    const targetPathRes = canonicalizeGatewayRequestTarget({
      rawRequestUrl: c.req.url,
      mountPrefix,
    });
    if (!targetPathRes.ok) {
      return sanitizedJsonError(
        400,
        (targetPathRes as { ok: false; code: string }).code,
        'Ambiguous or malformed gateway request target',
        correlationId,
        isAuthenticated
      );
    }
    const { pathname, queryString } = targetPathRes as {
      ok: true;
      canonicalTarget: string;
      pathname: string;
      queryString: string;
    };

    const method = c.req.method.toUpperCase();
    const allowedGroupMethods: readonly string[] = isAuthenticated
      ? GATEWAY_ADMIN_HTTP_METHODS
      : GATEWAY_PUBLIC_HTTP_METHODS;
    if (!allowedGroupMethods.includes(method)) {
      return sanitizedJsonError(
        405,
        'METHOD_NOT_ALLOWED',
        `HTTP method "${method}" is not allowed on ${group} gateway routes`,
        correlationId,
        isAuthenticated
      );
    }

    // Authoritative single-JOIN D1 read for active installation + trusted host + manifestJson
    const tRegStart = nowMs();
    const activeTarget = await resolveActiveRouteTarget(c.env.DB, {
      slug,
      expectedInstanceId: coreInstanceId,
      allowedZoneSuffix: c.env.GATEWAY_ALLOWED_ZONE_SUFFIX?.trim() || undefined,
    });
    const regDurMs = Math.max(0, nowMs() - tRegStart);

    if (!activeTarget) {
      return sanitizedJsonError(
        404,
        'APP_ROUTE_UNAVAILABLE',
        'App installation is not active or has no trusted provisioned host',
        correlationId,
        isAuthenticated
      );
    }

    // Fail closed on Manifest v1.0.0, unknown schemaVersion, malformed/drifted manifest or routes policy
    const policyRes = loadVerifiedGatewayPolicyV2({
      slug: activeTarget.slug,
      observedVersion: activeTarget.observedVersion,
      manifestJson: activeTarget.manifestJson,
      routesAllowlistJson: activeTarget.routesAllowlistJson,
    });
    if (!policyRes.ok) {
      return sanitizedJsonError(
        503,
        (policyRes as { ok: false; code: string }).code,
        'App route policy is ineligible or inconsistent with observed release',
        correlationId,
        isAuthenticated
      );
    }
    const policy: VerifiedGatewayPolicyV2 = (policyRes as { ok: true; policy: VerifiedGatewayPolicyV2 }).policy;

    const isVerifiedMfeRoute = !isAuthenticated && method === 'GET' && pathname === MFE_PUBLIC_ENTRY_PATH;
    let verifiedMfeScriptConfig: { expectedSha256: string; allowCorsOrigin?: string } | undefined;
    if (isVerifiedMfeRoute) {
      let publisher = '';
      let frontendDeclared = false;
      try {
        const manifestParsed = JSON.parse(activeTarget.manifestJson) as {
          identity?: { publisher?: string };
          frontend?: {
            mode?: string;
            entryAssetPath?: string;
            publicEntryPath?: string;
            contractVersion?: string;
          };
        };
        publisher = (manifestParsed?.identity?.publisher || '').trim();
        frontendDeclared =
          manifestParsed?.frontend?.mode === 'single-bundle-sri' &&
          manifestParsed?.frontend?.entryAssetPath === MFE_ENTRY_ASSET_PATH &&
          manifestParsed?.frontend?.publicEntryPath === MFE_PUBLIC_ENTRY_PATH &&
          manifestParsed?.frontend?.contractVersion === '1.0.0';
      } catch {
        return sanitizedJsonError(
          503,
          'MFE_METADATA_CORRUPT',
          'Application manifest metadata is corrupt',
          correlationId,
          false
        );
      }
      if (publisher !== 'first-party') {
        return sanitizedJsonError(
          403,
          'MFE_PUBLISHER_NOT_ALLOWED',
          'MFE serving is restricted strictly to verified first-party applications',
          correlationId,
          false
        );
      }
      if (!frontendDeclared) {
        return sanitizedJsonError(
          404,
          'MFE_NOT_DECLARED',
          'Application manifest does not declare supported single-bundle-sri frontend contract v1.0.0',
          correlationId,
          false
        );
      }
      let expectedSha256 = '';
      try {
        const integrityParsed = JSON.parse(activeTarget.assetIntegrityJson || '{}') as Record<string, unknown>;
        const rawSha = integrityParsed[MFE_ENTRY_ASSET_PATH];
        if (typeof rawSha === 'string') {
          expectedSha256 = rawSha.trim().toLowerCase();
        }
      } catch {
        return sanitizedJsonError(
          503,
          'MFE_INTEGRITY_METADATA_CORRUPT',
          'Application asset integrity metadata is corrupt',
          correlationId,
          false
        );
      }
      if (!SHA256_HEX_RE.test(expectedSha256)) {
        return sanitizedJsonError(
          404,
          'MFE_ARTIFACT_UNAVAILABLE',
          'No verified MFE artifact digest is registered for this application',
          correlationId,
          false
        );
      }
      verifiedMfeScriptConfig = {
        expectedSha256,
        allowCorsOrigin: resolveStrictMfeCorsOrigin(c.req.header('Origin'), c.env.CORE_ADMIN_ORIGIN),
      };
    }

    const matchRes = resolveCanonicalGatewayRouteV2({
      policy,
      group,
      method,
      apiVersion: mountOpts.apiVersion,
      canonicalPathname: pathname,
      isLegacyMount: mountOpts.isLegacyMount,
    });
    if (!matchRes.ok) {
      const fail = matchRes as { ok: false; status: 403 | 405 | 503; code: string; error: string };
      return sanitizedJsonError(fail.status, fail.code, fail.error, correlationId, isAuthenticated);
    }
    const matchedOk = matchRes as {
      ok: true;
      route: CompiledGatewayRoute;
      upstreamPathname: string;
      isLegacyAlias: boolean;
    };
    const matchedRoute = matchedOk.route;
    const upstreamTarget = queryString
      ? `${matchedOk.upstreamPathname}?${queryString}`
      : matchedOk.upstreamPathname;

    const isPublicPostRoute = !isAuthenticated && method === 'POST';
    let trustedPublicClientId: string | undefined;
    if (isPublicPostRoute) {
      let publisher = '';
      try {
        const manifestParsed = JSON.parse(activeTarget.manifestJson) as {
          identity?: { publisher?: string };
        };
        publisher = (manifestParsed?.identity?.publisher || '').trim();
      } catch {
        return sanitizedJsonError(
          503,
          'PUBLIC_POST_METADATA_CORRUPT',
          'Application manifest metadata is corrupt',
          correlationId,
          false
        );
      }
      if (publisher !== 'first-party') {
        return sanitizedJsonError(
          403,
          'PUBLIC_POST_PUBLISHER_NOT_ALLOWED',
          'Public POST gateway routes are restricted to verified first-party applications',
          correlationId,
          false
        );
      }
      const rawContentType = (c.req.header('content-type') || '').trim().toLowerCase();
      const baseContentType = rawContentType.split(';')[0]?.trim() || '';
      if (baseContentType !== 'application/json') {
        return sanitizedJsonError(
          415,
          'UNSUPPORTED_MEDIA_TYPE',
          'Public POST gateway routes require Content-Type: application/json',
          correlationId,
          false
        );
      }
      const cfIp = c.req.header('CF-Connecting-IP') ?? options.testClientIpFallback;
      const derivedClientId = await deriveTrustedPublicClientId(cfIp, coreInstanceId);
      if (!derivedClientId) {
        return sanitizedJsonError(
          503,
          'CLIENT_IDENTITY_UNAVAILABLE',
          'Trusted ingress client identity is unavailable for rate-limited public POST request',
          correlationId,
          false
        );
      }
      trustedPublicClientId = derivedClientId;
    }

    // Build sealed VerifiedCorePrincipal using real D1 authorization (no stubs)
    let principal: VerifiedCorePrincipal;
    let grantedScopes: readonly string[];
    let sessionUserForProof: { userId: string; sessionId: string } | null = null;

    if (isAuthenticated) {
      const userCtx = c.get('user') as GatewayAuthUserContext | undefined;
      if (!userCtx) {
        return sanitizedJsonError(401, 'UNAUTHORIZED', 'Authentication required', correlationId, true);
      }

      const authzRes = await authorizeCallerScopesForRoute({
        db: c.env.DB,
        user: userCtx,
        policy,
        requiredScopes: matchedRoute.requiredScopes,
        ownerOnly: matchedRoute.ownerOnly === true,
      });
      if (!authzRes.ok) {
        const fail = authzRes as { ok: false; status: 401 | 403; code: string; error: string };
        return sanitizedJsonError(fail.status, fail.code, fail.error, correlationId, true);
      }
      const okAuthz = authzRes as {
        ok: true;
        grantedScopes: readonly string[];
        authSource: 'core-session-jwt' | 'core-api-key';
      };
      grantedScopes = okAuthz.grantedScopes;
      principal = createVerifiedUserPrincipal({
        userId: userCtx.sub,
        grantedScopes,
        source: okAuthz.authSource,
        callerService: 'core-gateway',
        authenticatedAtSec: Math.floor(nowMs() / 1000),
      });

      // F-R8-04: Strictly Core Session JWT callers may receive Core-issued broker user proofs (never API keys or anonymous)
      if (okAuthz.authSource === 'core-session-jwt' && typeof userCtx.sid === 'string' && userCtx.sid.trim()) {
        sessionUserForProof = { userId: userCtx.sub, sessionId: userCtx.sid.trim() };
      }
    } else {
      grantedScopes = matchedRoute.requiredScopes;
      try {
        principal = createAnonymousPublicPrincipal(grantedScopes, Math.floor(nowMs() / 1000));
      } catch {
        return sanitizedJsonError(
          503,
          'INVALID_PUBLIC_SCOPE_POLICY',
          'Public route policy violates anonymous_public scope constraints',
          correlationId,
          false
        );
      }
    }

    // Single shared I/O deadline budget (F-R6-01): begins BEFORE inbound request body read and spans
    // upstream fetch/headers and response body read/sanitization (including injectable transports).
    const totalBudgetMs = resolveGatewayTimeoutMs(c.env.GATEWAY_REQUEST_TIMEOUT_MS);
    const budget = createGatewayDeadlineBudget({
      totalBudgetMs,
      clientSignal: c.req.raw.signal,
    });

    try {
      // Enforce bounded actual streamed request body bytes (256 KiB admin default; 32 KiB strict public POST cap)
      let requestBodyBytes: Uint8Array | undefined;
      if (method !== 'GET' && method !== 'HEAD') {
        const effectiveMaxRequestBytes = isPublicPostRoute
          ? Math.min(maxRequestBytes, MAX_PUBLIC_POST_REQUEST_BYTES)
          : maxRequestBytes;
        try {
          requestBodyBytes = await readBoundedStreamBytes({
            stream: c.req.raw.body,
            declaredContentLength: c.req.header('content-length') ?? null,
            maxBytes: effectiveMaxRequestBytes,
            overflowStatus: 413,
            overflowCode: 'PAYLOAD_TOO_LARGE',
            signal: budget.signal,
            abortErrorFactory: () => budget.toAbortError(),
          });
        } catch (err: unknown) {
          if (err instanceof GatewayTransportError) {
            return sanitizedJsonError(err.status, err.code, err.message, correlationId, isAuthenticated);
          }
          return sanitizedJsonError(400, 'INVALID_REQUEST_BODY', 'Failed to read request body', correlationId, isAuthenticated);
        }
        if (isPublicPostRoute && (!requestBodyBytes || requestBodyBytes.byteLength === 0)) {
          return sanitizedJsonError(
            400,
            'INVALID_REQUEST_BODY',
            'Public POST gateway routes require a non-empty JSON request body',
            correlationId,
            false
          );
        }
      } else if (c.req.raw.body) {
        void bestEffortCancel(c.req.raw.body, 'safe_method_no_body', 0);
      }

      // Fail closed before minting/calling upstream if budget expired or client aborted during inbound I/O
      if (budget.signal.aborted || budget.remainingMs() <= 0) {
        const abortErr = budget.toAbortError();
        return sanitizedJsonError(abortErr.status, abortErr.code, abortErr.message, correlationId, isAuthenticated);
      }

      // Mint Foundation ES256 Delegation JWT (default 45s, max 60s) verified against D1 active public key
      const tJwtStart = nowMs();
      const coreIssuer = c.env.CORE_ISSUER?.trim() || `wb-inst:${coreInstanceId}`;
      const mintRes = await mintVerifiedDelegationToken({
        db: c.env.DB,
        privateKeyJwkRaw: c.env.CORE_SIGNING_PRIVATE_KEY_JWK,
        configuredKeyId: c.env.CORE_SIGNING_KEY_ID,
        principal,
        issuer: coreIssuer,
        instanceId: coreInstanceId,
        targetSlug: activeTarget.slug,
        targetAudience: activeTarget.originHost,
        requestedScopes: grantedScopes,
        revocationEpoch: activeTarget.revocationEpoch,
        ttlSeconds: delegationTtlSeconds,
        nowMs: nowMs(),
      });
      const jwtDurMs = Math.max(0, nowMs() - tJwtStart);

      if (!mintRes.ok) {
        const fail = mintRes as { ok: false; code: string; message: string };
        return sanitizedJsonError(503, fail.code, fail.message, correlationId, isAuthenticated);
      }
      const mintedOk = mintRes as { ok: true; token: string; material: VerifiedActiveSigningMaterial };

      // PA-2 / F-R8-01 / F-R8-04: Mint dedicated Core-issued user delegation proof ONLY for real Core Session JWT
      // callers on admin routes declaring explicit delegatedBrokerGrants (never for API keys or anonymous_public).
      let brokerUserProofToken: string | null = null;
      if (
        isAuthenticated &&
        sessionUserForProof &&
        matchedRoute.delegatedBrokerGrants &&
        matchedRoute.delegatedBrokerGrants.length === 1
      ) {
        const grant = matchedRoute.delegatedBrokerGrants[0];
        const grantRes = await resolveGatewayBrokerProofGrant({
          db: c.env.DB,
          coreInstanceId,
          allowedZoneSuffix: c.env.GATEWAY_ALLOWED_ZONE_SUFFIX?.trim() || undefined,
          callerPolicy: policy,
          grant,
          userId: sessionUserForProof.userId,
          sessionId: sessionUserForProof.sessionId,
          nowMs: nowMs(),
        });
        if (!grantRes.ok) {
          const failGrant = grantRes as { ok: false; status: 401; code: string; error: string };
          return sanitizedJsonError(failGrant.status, failGrant.code, failGrant.error, correlationId, true);
        }
        if (grantRes.issue) {
          try {
            const mintedProof = await mintBrokerUserProof({
              issuer: coreIssuer,
              instanceId: coreInstanceId,
              callerSlug: activeTarget.slug,
              callerEpoch: activeTarget.revocationEpoch,
              sourceGrant: {
                sourceMethod: matchedRoute.method as GatewayAdminHttpMethod,
                sourceRoutePattern: matchedRoute.path,
                sourceRequiredScopes: matchedRoute.requiredScopes,
                grantTarget: grant.target,
                grantMethod: grant.method,
                grantPath: grant.path,
                grantScopes: grant.scopes,
              },
              targetSlug: grant.target,
              targetMethod: grant.method,
              targetRoutePattern: grant.path,
              userId: sessionUserForProof.userId,
              sessionId: sessionUserForProof.sessionId,
              sessionExpiresAtIso: grantRes.sessionExpiresAtIso,
              scopes: grantRes.scopes,
              kid: mintedOk.material.kid,
              privateKey: mintedOk.material.privateKey,
              activePublicKey: mintedOk.material.activePublicKey,
              ttlSeconds: MAX_BROKER_USER_PROOF_TTL_SECONDS,
              nowMs: nowMs(),
            });
            brokerUserProofToken = mintedProof.token;
          } catch {
            return sanitizedJsonError(
              503,
              'PROOF_MINT_FAILED',
              'Failed to mint Core user delegation proof',
              correlationId,
              true
            );
          }
        }
      }

      const remainingForUpstream = budget.remainingMs();
      if (budget.signal.aborted || remainingForUpstream <= 0) {
        const abortErr = budget.toAbortError();
        return sanitizedJsonError(abortErr.status, abortErr.code, abortErr.message, correlationId, isAuthenticated);
      }

      const upstreamHeaders = buildSanitizedUpstreamRequestHeaders({
        inboundHeaders: c.req.raw.headers,
        delegationJwt: mintedOk.token,
        instanceId: coreInstanceId,
        correlationId,
        clientId: trustedPublicClientId,
      });
      if (brokerUserProofToken) {
        upstreamHeaders.set(BROKER_USER_PROOF_HEADER, brokerUserProofToken);
      }

      const upstreamUrl = `https://${activeTarget.originHost}${upstreamTarget}`;
      const upstreamInit: RequestInit = {
        method,
        headers: upstreamHeaders,
        redirect: 'manual',
      };
      if (requestBodyBytes !== undefined && requestBodyBytes.byteLength > 0) {
        upstreamInit.body = requestBodyBytes as BodyInit;
      }
      const upstreamRequest = new Request(upstreamUrl, upstreamInit);

      const transportTarget: AppTransportTarget = {
        appSlug: activeTarget.slug,
        instanceId: activeTarget.instanceId,
        releaseVersion: activeTarget.observedVersion,
        transportType: activeTarget.originHost.endsWith('.workers.dev') ? 'workers-dev-account-bound' : 'https-custom-domain',
        endpoint: activeTarget.originHost,
        ...(verifiedMfeScriptConfig ? { allowVerifiedMfeJsContentType: true } : {}),
      };

      const transport = getTransport(c.env);

      // Explicit route-level bounded SSE opt-in (authenticated admin routes only; ordinary routes stay buffered)
      if (isAuthenticated && matchedRoute.responseMode === 'stream-sse') {
        const sseFirstByteTimeoutMs = options.sseLimits?.firstByteTimeoutMs ?? SSE_FIRST_BYTE_TIMEOUT_MS;
        const sseIdleTimeoutMs = options.sseLimits?.idleTimeoutMs ?? SSE_IDLE_CHUNK_TIMEOUT_MS;
        const sseMaxTotalDurationMs = options.sseLimits?.maxTotalDurationMs ?? SSE_MAX_TOTAL_DURATION_MS;
        const sseMaxBytes = options.sseLimits?.maxResponseBytes ?? SSE_MAX_RESPONSE_BYTES;

        const streamAbortController = new AbortController();
        const clientSignal = c.req.raw.signal;
        if (clientSignal?.aborted) {
          return sanitizedJsonError(499, 'CLIENT_ABORTED', 'Client disconnected', correlationId, true);
        }
        const onClientDisconnect = () => {
          if (!streamAbortController.signal.aborted) {
            streamAbortController.abort(new GatewayTransportError(499, 'CLIENT_ABORTED', 'Client disconnected'));
          }
        };
        if (clientSignal) {
          clientSignal.addEventListener('abort', onClientDisconnect, { once: true });
        }

        const tUpStart = nowMs();
        let upstreamStreamRes: Response;
        try {
          upstreamStreamRes = transport.invokeStreamSse
            ? await transport.invokeStreamSse(
                transportTarget,
                upstreamRequest,
                sseFirstByteTimeoutMs,
                streamAbortController.signal
              )
            : await transport.invoke(
                transportTarget,
                upstreamRequest,
                sseFirstByteTimeoutMs,
                streamAbortController.signal
              );
        } catch (err: unknown) {
          if (clientSignal) {
            clientSignal.removeEventListener('abort', onClientDisconnect);
          }
          if (err instanceof GatewayTransportError) {
            return sanitizedJsonError(err.status, err.code, err.message, correlationId, true);
          }
          if (streamAbortController.signal.aborted) {
            return sanitizedJsonError(499, 'CLIENT_ABORTED', 'Client disconnected', correlationId, true);
          }
          return sanitizedJsonError(502, 'BAD_GATEWAY', 'Upstream stream transport error', correlationId, true);
        }

        const upDurMs = Math.max(0, nowMs() - tUpStart);
        const serverTiming = `reg;dur=${regDurMs.toFixed(1)}, jwt;dur=${jwtDurMs.toFixed(1)}, up;dur=${upDurMs.toFixed(1)}`;

        try {
          return await createBoundedSsePassthroughResponse({
            upstreamResponse: upstreamStreamRes,
            method,
            correlationId,
            serverTiming,
            maxBytes: sseMaxBytes,
            idleTimeoutMs: sseIdleTimeoutMs,
            maxTotalDurationMs: sseMaxTotalDurationMs,
            clientSignal,
            upstreamAbortController: streamAbortController,
            isLegacyAlias: matchedOk.isLegacyAlias,
          });
        } catch (err: unknown) {
          if (clientSignal) {
            clientSignal.removeEventListener('abort', onClientDisconnect);
          }
          if (err instanceof GatewayTransportError) {
            return sanitizedJsonError(err.status, err.code, err.message, correlationId, true);
          }
          return sanitizedJsonError(502, 'BAD_GATEWAY', 'Invalid upstream streaming response', correlationId, true);
        }
      }

      // Invoke transport under shared budget.signal (also guards injectable transports ignoring signal/timeout)
      const tUpStart = nowMs();
      let upstreamResponse: Response;
      let settledByBudget = false;
      let onInvokeAbort: (() => void) | null = null;

      try {
        const invokeAbortPromise = new Promise<never>((_, reject) => {
          if (budget.signal.aborted) {
            settledByBudget = true;
            reject(budget.toAbortError());
            return;
          }
          onInvokeAbort = () => {
            settledByBudget = true;
            reject(budget.toAbortError());
          };
          budget.signal.addEventListener('abort', onInvokeAbort, { once: true });
        });

        const invokePromise = Promise.resolve().then(() =>
          transport.invoke(transportTarget, upstreamRequest, remainingForUpstream, budget.signal)
        );
        // Late response cleanup & rejection absorption for injectable/non-cooperative transports (F-R6-02)
        invokePromise.then(
          (lateRes) => {
            if (settledByBudget || budget.signal.aborted) {
              void bestEffortCancel(lateRes?.body, 'late_transport_response_after_abort', 0);
            }
          },
          () => undefined
        );

        upstreamResponse = await Promise.race([invokePromise, invokeAbortPromise]);
      } catch (err: unknown) {
        if (err instanceof GatewayTransportError) {
          return sanitizedJsonError(err.status, err.code, err.message, correlationId, isAuthenticated);
        }
        if (budget.signal.aborted) {
          const abortErr = budget.toAbortError();
          return sanitizedJsonError(abortErr.status, abortErr.code, abortErr.message, correlationId, isAuthenticated);
        }
        return sanitizedJsonError(502, 'BAD_GATEWAY', 'Upstream transport error', correlationId, isAuthenticated);
      } finally {
        if (onInvokeAbort) {
          budget.signal.removeEventListener('abort', onInvokeAbort);
          onInvokeAbort = null;
        }
      }
      const upDurMs = Math.max(0, nowMs() - tUpStart);

      const serverTiming = `reg;dur=${regDurMs.toFixed(1)}, jwt;dur=${jwtDurMs.toFixed(1)}, up;dur=${upDurMs.toFixed(1)}`;

      try {
        const sanitizedRes = await sanitizeUpstreamResponse({
          upstreamResponse,
          method,
          isAuthenticated,
          correlationId,
          serverTiming,
          maxResponseBytes: verifiedMfeScriptConfig
            ? Math.min(maxResponseBytes, MFE_MAX_SCRIPT_BYTES)
            : maxResponseBytes,
          signal: budget.signal,
          abortErrorFactory: () => budget.toAbortError(),
          verifiedMfeScript: verifiedMfeScriptConfig,
        });
        if (matchedOk.isLegacyAlias) {
          const outHeaders = new Headers(sanitizedRes.headers);
          outHeaders.set('Deprecation', 'true');
          return new Response(sanitizedRes.body, {
            status: sanitizedRes.status,
            headers: outHeaders,
          });
        }
        return sanitizedRes;
      } catch (err: unknown) {
        if (err instanceof GatewayTransportError) {
          return sanitizedJsonError(err.status, err.code, err.message, correlationId, isAuthenticated);
        }
        if (budget.signal.aborted) {
          const abortErr = budget.toAbortError();
          return sanitizedJsonError(abortErr.status, abortErr.code, abortErr.message, correlationId, isAuthenticated);
        }
        return sanitizedJsonError(502, 'BAD_GATEWAY', 'Invalid upstream response', correlationId, isAuthenticated);
      }
    } finally {
      budget.cleanup();
    }
  };

  // Pre-auth spoofed header guard for /v1/apps/:slug* so forged identity headers always fail 400
  const rejectSpoofedGatewayHeaders = async (
    c: Context<{ Bindings: Env & Partial<GatewayRuntimeBindings> }>,
    next: () => Promise<void>
  ) => {
    const check = assertNoUntrustedGatewayHeaders(c.req.raw.headers);
    if (!check.ok) {
      const correlationId = resolveCorrelationId(c.req.header(GATEWAY_CORRELATION_HEADER));
      return sanitizedJsonError(
        400,
        'UNTRUSTED_HEADER_REJECTED',
        'Client-supplied identity or delegation header is forbidden',
        correlationId,
        true
      );
    }
    await next();
  };

  // ============================================================
  // 2. ALL /v1/apps/:slug & /v1/apps/:slug/* — Legacy Authenticated Gateway Alias
  // ============================================================
  gateway.all('/v1/apps/:slug', rejectSpoofedGatewayHeaders, authMiddleware, (c) =>
    handleGatewayDispatch(c, 'admin', { isLegacyMount: true, apiVersion: 'v1' })
  );
  gateway.all('/v1/apps/:slug/*', rejectSpoofedGatewayHeaders, authMiddleware, (c) =>
    handleGatewayDispatch(c, 'admin', { isLegacyMount: true, apiVersion: 'v1' })
  );

  // ============================================================
  // 3. ALL /v1/public/apps/:slug & /v1/public/apps/:slug/* — Canonical Public App Gateway
  //    (Also maps legacy `/v1/public/apps/:slug/v1/public/*` aliases to identical route/limits)
  // ============================================================
  gateway.all('/v1/public/apps/:slug', (c) =>
    handleGatewayDispatch(c, 'public', { isLegacyMount: false, apiVersion: 'v1' })
  );
  gateway.all('/v1/public/apps/:slug/*', (c) =>
    handleGatewayDispatch(c, 'public', { isLegacyMount: false, apiVersion: 'v1' })
  );

  // ============================================================
  // 4. Optional Canonical Admin App Gateway mount (`/v1/admin/apps/:slug/*`)
  //    NOTE: In `index.ts`, mounted AFTER `/v1/admin/apps` Core Lifecycle router via
  //    `createCanonicalAdminGatewayApp()` so Core Lifecycle routes always take precedence.
  // ============================================================
  if (options.includeCanonicalAdminMount) {
    gateway.all('/v1/admin/apps/:slug/*', rejectSpoofedGatewayHeaders, authMiddleware, (c) =>
      handleGatewayDispatch(c, 'admin', { isLegacyMount: false, apiVersion: 'v1' })
    );
  }

  return gateway;
}

export function createCanonicalAdminGatewayApp(options: CreateGatewayAppOptions = {}) {
  const adminGateway = new Hono<{ Bindings: Env & Partial<GatewayRuntimeBindings> }>();
  const inner = createGatewayApp({ ...options, includeCanonicalAdminMount: true });
  adminGateway.all('/v1/admin/apps/:slug/*', (c) => inner.fetch(c.req.raw, c.env));
  return adminGateway;
}

const gatewayApp = createGatewayApp();
export const canonicalAdminGatewayApp = createCanonicalAdminGatewayApp();
export default gatewayApp;
