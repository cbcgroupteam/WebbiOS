/**
 * Core Inter-App & Minimal Core Capability Broker Routes (WP-P2-02B — PA-2 & F-R8-01..05).
 *
 * Mounted routes (disjoint from /v1/apps/*, /v1/public/*, /v1/admin/*):
 * - POST /v1/broker/core/audit/events — First Minimal Core Capability (core.audit.write, <= 4 KiB, redacted)
 *   (NOTE: /v1/broker/core/me and /v1/broker/core/users/:id are explicitly DEFERRED per F-R8-05)
 * - ALL  /v1/broker/apps/:targetSlug/* — Inter-App Contract Broker (explicit Manifest v2 DRAFT routes.broker)
 *
 * Security invariants:
 * - Worker-to-Worker only (X-WebbiOS-Broker-Assertion & X-WebbiOS-Broker-Proof never exposed in browser CORS).
 * - Preserves Broker Assertion Contract (`aud: 'wb-core-broker'`, `TTL <= 30s`, canonical target & body_sha256,
 *   atomic `wb_broker_jti_replay` guard) and Foundation Delegation JWT Contract (`wb-delegation+jwt`) intact.
 * - PA-2 `F-R5-02` / `F-R8-01..04`: User delegation requires Core-issued `wb-broker-user-proof+jwt` (`core-session-jwt`
 *   only; API keys & anonymous denied; invalid proof NEVER falls back to `service_only`); single-use atomic proof
 *   consumption in isolated replay namespace `__wb_user_proof__:<callerSlug>` BEFORE any side effect; outbound
 *   user-delegated JWT TTL clamped to `min(45s, remaining proof lifetime, remaining session lifetime)` and re-checked
 *   before dispatch.
 * - Mandatory `Idempotency-Key` on all mutations (note: replay guard != durable idempotency; timeout does NOT claim
 *   upstream mutation rollback).
 * - Inherits R6-REV1-A1 transport hardening: shared I/O budget (8s default, clamp 1-15s), bounded `bestEffortCancel`,
 *   actual streamed 256 KiB / 2 MiB limits, `redirect: 'manual'`, unsafe HTML/SVG/XML/JS/CSS blocked,
 *   `Cache-Control: private, no-store`, sanitized errors, zero proof/assertion forwarding to targets or clients.
 */

import { Context, Hono } from 'hono';
import { ulid } from 'ulid';
import { Env } from '../bindings';
import {
  VerifiedCorePrincipal,
  createServiceOnlyPrincipal,
  createVerifiedUserPrincipal,
  mintDelegationJwt,
  normalizeSupportedBrokerMethod,
  parseCompactJwtUnverified,
  verifyEs256Signature,
} from '../foundation/delegation-jwt';
import {
  pruneExpiredBrokerJtis,
  verifyAndConsumeBrokerAssertion,
} from '../foundation/broker-replay';
import { resolveVerifiableCoreKey } from '../foundation/key-lifecycle';
import {
  GatewayAdminHttpMethod,
  RESERVED_APP_SLUGS,
} from '../foundation/manifest-validator';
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
  createGatewayDeadlineBudget,
  readBoundedStreamBytes,
  resolveGatewayTimeoutMs,
  sanitizeUpstreamResponse,
} from '../gateway/app-transport';
import {
  BROKER_ASSERTION_HEADER,
  BROKER_USER_PROOF_HEADER,
  BrokerUserProofClaims,
  consumeSingleUseBrokerProof,
  verifyBrokerUserProof,
} from '../gateway/broker-proof';
import {
  AuthoritativeUserSessionInfo,
  CORE_AUDIT_ROUTE_PATH,
  CORE_AUDIT_SCOPE,
  CORE_DECLARED_PERMISSIONS,
  DEFAULT_BROKER_DELEGATION_TTL_SECONDS,
  MAX_CORE_AUDIT_PAYLOAD_BYTES,
  VerifiedActiveSigningMaterial,
  assertNoUntrustedBrokerHeaders,
  authorizeServiceOnlyScopes,
  computeClampedUserDelegatedTtlSeconds,
  findMatchingCallerDependencies,
  loadVerifiedActiveSigningKeyMaterial,
  resolveAuthoritativeUserScopesForTarget,
  revalidateExactCallerSourceGrant,
  validateIdempotencyKeyHeader,
  hasAppDeclaredAttribution,
  validateStructuredAppAuditEvent,
  verifyAuthoritativeUserSessionInD1,
} from '../gateway/broker-policy';
import {
  CompiledBrokerRoute,
  VerifiedGatewayPolicyV2,
  canonicalizeGatewayRequestTarget,
  loadVerifiedGatewayPolicyV2,
  matchBrokerRouteV2,
} from '../gateway/route-policy';
import { GatewayRuntimeBindings } from './gateway';

const APP_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const CORRELATION_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

export interface CreateBrokerAppOptions {
  transport?: AppTransport;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
}

function resolveCorrelationId(rawHeader: string | undefined): string {
  if (rawHeader && CORRELATION_ID_RE.test(rawHeader.trim())) {
    return rawHeader.trim();
  }
  return crypto.randomUUID();
}

function brokerJsonResponse(
  status: 201 | 400 | 401 | 403 | 404 | 405 | 409 | 413 | 499 | 502 | 503 | 504,
  body: Record<string, unknown>,
  correlationId: string
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      [GATEWAY_CORRELATION_HEADER]: correlationId,
      'Cache-Control': 'private, no-store',
      Pragma: 'no-cache',
      Vary: 'X-WebbiOS-Broker-Assertion, X-WebbiOS-Broker-Proof',
    },
  });
}

function brokerError(
  status: 400 | 401 | 403 | 404 | 405 | 409 | 413 | 499 | 502 | 503 | 504,
  code: string,
  message: string,
  correlationId: string
): Response {
  return brokerJsonResponse(
    status,
    {
      success: false,
      error_code: code,
      message,
      correlation_id: correlationId,
    },
    correlationId
  );
}

export function createBrokerApp(options: CreateBrokerAppOptions = {}) {
  const broker = new Hono<{ Bindings: Env & Partial<GatewayRuntimeBindings> }>();
  const nowMs = options.nowMs ?? (() => Date.now());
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
  // 1. Minimal Core Capability: POST /v1/broker/core/audit/events (F-R8-05)
  //    (core/me & users/:id explicitly deferred; all other /v1/broker/core/* fail closed 404)
  // ============================================================
  broker.all('/v1/broker/core/audit/events', async (c) => {
    const correlationId = resolveCorrelationId(c.req.header(GATEWAY_CORRELATION_HEADER));

    const spoofCheck = assertNoUntrustedBrokerHeaders(c.req.raw.headers);
    if (!spoofCheck.ok) {
      return brokerError(400, 'UNTRUSTED_HEADER_REJECTED', 'Spoofed identity header is forbidden', correlationId);
    }

    const method = c.req.method.toUpperCase();
    if (method !== 'POST') {
      return brokerError(405, 'METHOD_NOT_ALLOWED', 'Only POST is allowed on /v1/broker/core/audit/events', correlationId);
    }

    const coreInstanceId = c.env?.CORE_INSTANCE_ID?.trim();
    if (!c.env?.DB || !coreInstanceId) {
      return brokerError(503, 'BROKER_MISCONFIGURED', 'Core Broker is not configured', correlationId);
    }

    const targetPathRes = canonicalizeGatewayRequestTarget({
      rawRequestUrl: c.req.url,
      mountPrefix: '/v1/broker/core',
    });
    if (!targetPathRes.ok) {
      return brokerError(400, (targetPathRes as { ok: false; code: string }).code, 'Ambiguous broker request target', correlationId);
    }
    const { pathname, queryString } = targetPathRes as {
      ok: true;
      canonicalTarget: string;
      pathname: string;
      queryString: string;
    };
    if (pathname !== CORE_AUDIT_ROUTE_PATH || queryString !== '') {
      return brokerError(400, 'INVALID_REQUEST_TARGET', 'Query parameters are not allowed on /v1/broker/core/audit/events', correlationId);
    }

    const idemRes = validateIdempotencyKeyHeader(c.req.header('idempotency-key'));
    if (!idemRes.ok) {
      return brokerError(400, 'MISSING_IDEMPOTENCY_KEY', (idemRes as { ok: false; error: string }).error, correlationId);
    }
    const idempotencyKey = (idemRes as { ok: true; key: string }).key;

    const assertionJwt = c.req.header(BROKER_ASSERTION_HEADER)?.trim() || '';
    if (!assertionJwt) {
      return brokerError(401, 'MISSING_BROKER_ASSERTION', 'Missing X-WebbiOS-Broker-Assertion header', correlationId);
    }

    const totalBudgetMs = resolveGatewayTimeoutMs(c.env.GATEWAY_REQUEST_TIMEOUT_MS);
    const budget = createGatewayDeadlineBudget({
      totalBudgetMs,
      clientSignal: c.req.raw.signal,
    });

    try {
      let bodyBytes: Uint8Array;
      try {
        bodyBytes = await readBoundedStreamBytes({
          stream: c.req.raw.body,
          declaredContentLength: c.req.header('content-length') ?? null,
          maxBytes: MAX_CORE_AUDIT_PAYLOAD_BYTES,
          overflowStatus: 413,
          overflowCode: 'PAYLOAD_TOO_LARGE',
          signal: budget.signal,
          abortErrorFactory: () => budget.toAbortError(),
        });
      } catch (err: unknown) {
        if (err instanceof GatewayTransportError) {
          return brokerError(err.status, err.code, err.message, correlationId);
        }
        return brokerError(400, 'INVALID_REQUEST_BODY', 'Failed to read audit request body', correlationId);
      }

      if (budget.signal.aborted || budget.remainingMs() <= 0) {
        const abortErr = budget.toAbortError();
        return brokerError(abortErr.status, abortErr.code, abortErr.message, correlationId);
      }

      // Verify & atomically consume broker assertion (TTL <= 30s, aud='wb-core-broker', body_sha256, atomic jti)
      const assertRes = await verifyAndConsumeBrokerAssertion(c.env.DB, {
        assertionJwt,
        expectedInstanceId: coreInstanceId,
        expectedTargetSlug: 'core',
        method: 'POST',
        path: pathname,
        bodyBytes,
        nowMs: nowMs(),
      });
      if (!assertRes.ok) {
        const fail = assertRes as { ok: false; status: 400 | 401 | 403 | 405 | 409; code: string; error: string };
        return brokerError(fail.status, fail.code, fail.error, correlationId);
      }
      const assertion = assertRes as {
        ok: true;
        callerService: string;
        claims: { path_hash: string; body_sha256?: string };
      };
      const callerSlug = assertion.callerService;

      // Authoritative D1 check for active caller installation + Manifest v2 DRAFT policy
      const callerTarget = await resolveActiveRouteTarget(c.env.DB, {
        slug: callerSlug,
        expectedInstanceId: coreInstanceId,
        allowedZoneSuffix: c.env.GATEWAY_ALLOWED_ZONE_SUFFIX?.trim() || undefined,
      });
      if (!callerTarget) {
        return brokerError(403, 'CALLER_INACTIVE_OR_UNTRUSTED', 'Caller app is not active on this instance', correlationId);
      }

      const callerPolicyRes = loadVerifiedGatewayPolicyV2({
        slug: callerTarget.slug,
        observedVersion: callerTarget.observedVersion,
        manifestJson: callerTarget.manifestJson,
        routesAllowlistJson: callerTarget.routesAllowlistJson,
      });
      if (!callerPolicyRes.ok) {
        return brokerError(503, (callerPolicyRes as { ok: false; code: string }).code, 'Caller policy ineligible for Broker', correlationId);
      }
      const callerPolicy = (callerPolicyRes as { ok: true; policy: VerifiedGatewayPolicyV2 }).policy;

      const depRes = findMatchingCallerDependencies({
        callerManifest: callerPolicy.manifest,
        targetSlug: 'core',
        canonicalPathname: CORE_AUDIT_ROUTE_PATH,
      });
      if (!depRes.ok) {
        return brokerError(403, (depRes as { ok: false; code: string }).code, (depRes as { ok: false; error: string }).error, correlationId);
      }

      const hasProofHeader = c.req.raw.headers.has(BROKER_USER_PROOF_HEADER);
      let authCtx: 'service_only' | 'user_delegated';
      let verifiedUserId: string | null = null;
      let verifiedAuditSessionExpMs: number | null = null;
      let proofToConsume: BrokerUserProofClaims | null = null;

      if (hasProofHeader) {
        // Invalid proof NEVER falls back to service_only (F-R8-01)
        const rawProof = c.req.header(BROKER_USER_PROOF_HEADER)?.trim() || '';
        if (!rawProof) {
          return brokerError(401, 'EMPTY_USER_PROOF', 'Empty X-WebbiOS-Broker-Proof header is forbidden', correlationId);
        }

        const coreIssuer = c.env.CORE_ISSUER?.trim() || `wb-inst:${coreInstanceId}`;
        const proofVer = await verifyBrokerUserProof({
          proofJwt: rawProof,
          expectedIssuer: coreIssuer,
          expectedInstanceId: coreInstanceId,
          expectedCallerSlug: callerSlug,
          expectedCallerEpoch: callerTarget.revocationEpoch,
          expectedTargetSlug: 'core',
          expectedMethod: 'POST',
          expectedTargetRoutePattern: CORE_AUDIT_ROUTE_PATH,
          resolveCorePublicKey: (kid) => resolveVerifiableCoreKey(c.env.DB, kid, nowMs()),
          nowMs: nowMs(),
        });
        if (!proofVer.ok) {
          const fail = proofVer as { ok: false; status: 401 | 403; code: string; error: string };
          return brokerError(fail.status, fail.code, fail.error, correlationId);
        }
        const proof = (proofVer as { ok: true; claims: BrokerUserProofClaims; remainingSeconds: number }).claims;

        // F-R9-01: Revalidate EXACT bound source admin route & grant fingerprint (never fallback to alternate route)
        const callerGrantCheck = await revalidateExactCallerSourceGrant({
          callerPolicy,
          proof,
          targetSlug: 'core',
          method: 'POST',
          targetRoutePattern: CORE_AUDIT_ROUTE_PATH,
          requiredScopes: [CORE_AUDIT_SCOPE],
        });
        if (!callerGrantCheck.ok) {
          const fail = callerGrantCheck as { ok: false; code: string; error: string };
          return brokerError(403, fail.code, fail.error, correlationId);
        }

        const sessionVer = await verifyAuthoritativeUserSessionInD1(c.env.DB, {
          userId: proof.sub,
          sessionId: proof.sid,
          nowMs: nowMs(),
        });
        if (!sessionVer.ok) {
          const fail = sessionVer as { ok: false; status: 401; code: string; error: string };
          return brokerError(fail.status, fail.code, fail.error, correlationId);
        }
        const session = (sessionVer as { ok: true; session: AuthoritativeUserSessionInfo }).session;
        const sessionExpMs = Date.parse(session.sessionExpiresAtIso);

        const userScopes = await resolveAuthoritativeUserScopesForTarget(c.env.DB, {
          userId: session.userId,
          roleSlug: session.roleSlug,
          targetDeclaredPermissions: CORE_DECLARED_PERMISSIONS,
        });
        if (!proof.scope.includes(CORE_AUDIT_SCOPE) || !userScopes.has(CORE_AUDIT_SCOPE)) {
          return brokerError(403, 'INSUFFICIENT_SCOPE', 'Delegated user lacks core.audit.write scope', correlationId);
        }

        // Re-check live proof & session expiry after awaited D1 lookups (never reuse stale remaining seconds)
        const postAuthzMs = nowMs();
        const ttlCheck = computeClampedUserDelegatedTtlSeconds({
          remainingProofSeconds: proof.exp - Math.floor(postAuthzMs / 1000),
          remainingSessionSeconds: Math.floor((sessionExpMs - postAuthzMs) / 1000),
        });
        if (!ttlCheck.ok) {
          return brokerError(401, 'SESSION_OR_PROOF_EXPIRED', 'User proof or session has expired', correlationId);
        }

        authCtx = 'user_delegated';
        verifiedUserId = session.userId;
        verifiedAuditSessionExpMs = sessionExpMs;
        proofToConsume = proof;
      } else {
        const svcAuthz = authorizeServiceOnlyScopes({
          matchingDependencies: depRes.dependencies,
          targetDeclaredPermissions: CORE_DECLARED_PERMISSIONS,
          requiredScopes: [CORE_AUDIT_SCOPE],
        });
        if (!svcAuthz.ok) {
          return brokerError(403, (svcAuthz as { ok: false; code: string }).code, (svcAuthz as { ok: false; error: string }).error, correlationId);
        }
        authCtx = 'service_only';
      }

      const auditVal = validateStructuredAppAuditEvent({ bodyBytes, callerSlug });
      if (!auditVal.ok) {
        const fail = auditVal as { ok: false; status: 400 | 403 | 413; code: string; error: string };
        return brokerError(fail.status, fail.code, fail.error, correlationId);
      }
      const event = auditVal.event;

      if (budget.signal.aborted || budget.remainingMs() <= 0) {
        const abortErr = budget.toAbortError();
        return brokerError(abortErr.status, abortErr.code, abortErr.message, correlationId);
      }

      // F-R8-02 + F-R8-03 + F-R9-02: Re-check expiry before consume, atomically consume single-use proof,
      // and IMMEDIATELY re-verify proof expiry, session expiry, client abort & shared deadline AFTER
      // awaited consumption and BEFORE audit INSERT (preserving replay record on fail-closed abort/expiry).
      if (proofToConsume) {
        const preConsumeMs = nowMs();
        if (
          Math.floor(preConsumeMs / 1000) >= proofToConsume.exp ||
          (verifiedAuditSessionExpMs !== null && preConsumeMs >= verifiedAuditSessionExpMs)
        ) {
          return brokerError(401, 'SESSION_OR_PROOF_EXPIRED', 'User proof or session expired before audit write', correlationId);
        }
        const consumeRes = await consumeSingleUseBrokerProof(c.env.DB, {
          callerSlug,
          proofJti: proofToConsume.jti,
          targetSlug: 'core',
          method: 'POST',
          pathHash: assertion.claims.path_hash,
          bodySha256: assertion.claims.body_sha256 || '',
          proofExpSec: proofToConsume.exp,
          nowMs: preConsumeMs,
        });
        if (!consumeRes.ok) {
          return brokerError(409, 'PROOF_REPLAY_DETECTED', 'User delegation proof already consumed', correlationId);
        }

        // F-R9-02: Post-consumption mandatory recheck BEFORE audit write (replay record intentionally retained!)
        if (budget.signal.aborted || budget.remainingMs() <= 0) {
          const abortErr = budget.toAbortError();
          return brokerError(abortErr.status, abortErr.code, abortErr.message, correlationId);
        }
        const postConsumeMs = nowMs();
        if (
          Math.floor(postConsumeMs / 1000) >= proofToConsume.exp ||
          (verifiedAuditSessionExpMs !== null && postConsumeMs >= verifiedAuditSessionExpMs)
        ) {
          return brokerError(
            401,
            'SESSION_OR_PROOF_EXPIRED',
            'User proof or session expired during atomic proof consumption',
            correlationId
          );
        }
      } else if (budget.signal.aborted || budget.remainingMs() <= 0) {
        const abortErr = budget.toAbortError();
        return brokerError(abortErr.status, abortErr.code, abortErr.message, correlationId);
      }

      const eventId = ulid();
      const hasAttribution = hasAppDeclaredAttribution(event.metadata);
      const changesEnvelope = JSON.stringify({
        event_source: 'app_declared',
        caller_service: callerSlug,
        auth_ctx: authCtx,
        correlation_id: correlationId,
        idempotency_key: idempotencyKey,
        ...(hasAttribution ? { attribution_provenance: 'app_declared_assertion' } : {}),
        metadata: event.metadata,
      });

      await c.env.DB.prepare(
        `INSERT INTO wb_audit_logs
          (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`
      )
        .bind(
          eventId,
          verifiedUserId,
          event.storedAction,
          event.storedResourceType,
          event.resourceId,
          null, // F-R9-03: free-form resourceTitle removed from App Audit Events DRAFT contract
          changesEnvelope,
          '/v1/broker/core/audit/events',
          'POST',
          'broker-internal',
          `wb-app/${callerSlug}`
        )
        .run();

      // Bounded best-effort lazy prune of expired replay rows
      await pruneExpiredBrokerJtis(c.env.DB, nowMs(), 50).catch(() => {});

      return brokerJsonResponse(
        201,
        {
          success: true,
          event_id: eventId,
          event_source: 'app_declared',
          resource_type: event.storedResourceType,
          action: event.storedAction,
          correlation_id: correlationId,
        },
        correlationId
      );
    } finally {
      budget.cleanup();
    }
  });

  // Fail-closed 404 for any other /v1/broker/core/* path (core/me, users/:id deferred; zero SQL/R2 proxy)
  broker.all('/v1/broker/core/*', (c) => {
    const correlationId = resolveCorrelationId(c.req.header(GATEWAY_CORRELATION_HEADER));
    return brokerError(404, 'CORE_CAPABILITY_NOT_FOUND', 'Requested Core Broker capability is not available', correlationId);
  });

  // ============================================================
  // 2. Inter-App Contract Broker: ALL /v1/broker/apps/:targetSlug/*
  // ============================================================
  const handleInterAppBroker = async (
    c: Context<{ Bindings: Env & Partial<GatewayRuntimeBindings> }>
  ): Promise<Response> => {
    const correlationId = resolveCorrelationId(c.req.header(GATEWAY_CORRELATION_HEADER));
    const targetSlug = c.req.param('targetSlug') || '';

    if (!APP_SLUG_RE.test(targetSlug)) {
      return brokerError(400, 'INVALID_APP_SLUG', 'Invalid target app slug', correlationId);
    }
    if (RESERVED_APP_SLUGS.has(targetSlug)) {
      return brokerError(400, 'RESERVED_APP_SLUG', 'Target slug is reserved for platform use', correlationId);
    }

    const spoofCheck = assertNoUntrustedBrokerHeaders(c.req.raw.headers);
    if (!spoofCheck.ok) {
      return brokerError(400, 'UNTRUSTED_HEADER_REJECTED', 'Spoofed identity header is forbidden', correlationId);
    }

    const methodCheck = normalizeSupportedBrokerMethod(c.req.method);
    if (!methodCheck.ok) {
      return brokerError(405, 'METHOD_NOT_ALLOWED', 'Unsupported HTTP method for broker request', correlationId);
    }
    const { method, isMutation } = methodCheck as {
      ok: true;
      method: GatewayAdminHttpMethod;
      isMutation: boolean;
    };

    const coreInstanceId = c.env?.CORE_INSTANCE_ID?.trim();
    if (!c.env?.DB || !coreInstanceId) {
      return brokerError(503, 'BROKER_MISCONFIGURED', 'Core Broker is not configured', correlationId);
    }

    const targetPathRes = canonicalizeGatewayRequestTarget({
      rawRequestUrl: c.req.url,
      mountPrefix: `/v1/broker/apps/${targetSlug}`,
    });
    if (!targetPathRes.ok) {
      return brokerError(
        400,
        (targetPathRes as { ok: false; code: string }).code,
        'Ambiguous or malformed broker request target',
        correlationId
      );
    }
    const { canonicalTarget, pathname, queryString } = targetPathRes as {
      ok: true;
      canonicalTarget: string;
      pathname: string;
      queryString: string;
    };

    if (isMutation) {
      const idemRes = validateIdempotencyKeyHeader(c.req.header('idempotency-key'));
      if (!idemRes.ok) {
        return brokerError(400, 'MISSING_IDEMPOTENCY_KEY', (idemRes as { ok: false; error: string }).error, correlationId);
      }
    }

    const assertionJwt = c.req.header(BROKER_ASSERTION_HEADER)?.trim() || '';
    if (!assertionJwt) {
      return brokerError(401, 'MISSING_BROKER_ASSERTION', 'Missing X-WebbiOS-Broker-Assertion header', correlationId);
    }

    const totalBudgetMs = resolveGatewayTimeoutMs(c.env.GATEWAY_REQUEST_TIMEOUT_MS);
    const budget = createGatewayDeadlineBudget({
      totalBudgetMs,
      clientSignal: c.req.raw.signal,
    });

    try {
      // Phase 1: Bounded actual streamed inbound body read under shared I/O budget
      let requestBodyBytes: Uint8Array | undefined;
      if (isMutation) {
        try {
          requestBodyBytes = await readBoundedStreamBytes({
            stream: c.req.raw.body,
            declaredContentLength: c.req.header('content-length') ?? null,
            maxBytes: maxRequestBytes,
            overflowStatus: 413,
            overflowCode: 'PAYLOAD_TOO_LARGE',
            signal: budget.signal,
            abortErrorFactory: () => budget.toAbortError(),
          });
        } catch (err: unknown) {
          if (err instanceof GatewayTransportError) {
            return brokerError(err.status, err.code, err.message, correlationId);
          }
          return brokerError(400, 'INVALID_REQUEST_BODY', 'Failed to read broker request body', correlationId);
        }
      } else {
        // Safe reads MUST NOT carry a non-empty request body
        try {
          const readBody = await readBoundedStreamBytes({
            stream: c.req.raw.body,
            declaredContentLength: c.req.header('content-length') ?? null,
            maxBytes: 1,
            overflowStatus: 413,
            overflowCode: 'UNEXPECTED_READ_BODY',
            signal: budget.signal,
            abortErrorFactory: () => budget.toAbortError(),
          }).catch((err: unknown) => {
            if (err instanceof GatewayTransportError && err.code === 'UNEXPECTED_READ_BODY') {
              return 'NON_EMPTY' as const;
            }
            throw err;
          });
          if (readBody === 'NON_EMPTY' || (readBody instanceof Uint8Array && readBody.byteLength > 0)) {
            return brokerError(400, 'UNEXPECTED_READ_BODY', `Safe read method (${method}) must not carry a request body`, correlationId);
          }
        } catch (err: unknown) {
          if (err instanceof GatewayTransportError) {
            return brokerError(err.status, err.code, err.message, correlationId);
          }
          return brokerError(400, 'INVALID_REQUEST_BODY', 'Failed to validate empty read request body', correlationId);
        }
      }

      if (budget.signal.aborted || budget.remainingMs() <= 0) {
        const abortErr = budget.toAbortError();
        return brokerError(abortErr.status, abortErr.code, abortErr.message, correlationId);
      }

      // Phase 2: Verify & atomically consume App client assertion via existing broker-replay.ts
      const tRegStart = nowMs();
      const assertRes = await verifyAndConsumeBrokerAssertion(c.env.DB, {
        assertionJwt,
        expectedInstanceId: coreInstanceId,
        expectedTargetSlug: targetSlug,
        method,
        path: pathname,
        query: queryString || undefined,
        bodyBytes: requestBodyBytes,
        nowMs: nowMs(),
      });
      if (!assertRes.ok) {
        const fail = assertRes as { ok: false; status: 400 | 401 | 403 | 405 | 409; code: string; error: string };
        return brokerError(fail.status, fail.code, fail.error, correlationId);
      }
      const assertion = assertRes as {
        ok: true;
        callerService: string;
        claims: { path_hash: string; body_sha256?: string };
      };
      const callerSlug = assertion.callerService;

      if (callerSlug === targetSlug) {
        return brokerError(403, 'SELF_BROKER_CALL_FORBIDDEN', 'App cannot invoke itself through Core Broker', correlationId);
      }

      const allowedZoneSuffix = c.env.GATEWAY_ALLOWED_ZONE_SUFFIX?.trim() || undefined;

      // Authoritative D1 registry resolution for BOTH caller and target (zero isolate cache)
      const [callerTarget, targetRoute] = await Promise.all([
        resolveActiveRouteTarget(c.env.DB, {
          slug: callerSlug,
          expectedInstanceId: coreInstanceId,
          allowedZoneSuffix,
        }),
        resolveActiveRouteTarget(c.env.DB, {
          slug: targetSlug,
          expectedInstanceId: coreInstanceId,
          allowedZoneSuffix,
        }),
      ]);
      const regDurMs = Math.max(0, nowMs() - tRegStart);

      if (!callerTarget) {
        return brokerError(403, 'CALLER_INACTIVE_OR_UNTRUSTED', 'Caller app is not active on this instance', correlationId);
      }
      if (!targetRoute) {
        return brokerError(404, 'TARGET_ROUTE_UNAVAILABLE', 'Target app is not active or has no trusted provisioned host', correlationId);
      }

      const callerPolicyRes = loadVerifiedGatewayPolicyV2({
        slug: callerTarget.slug,
        observedVersion: callerTarget.observedVersion,
        manifestJson: callerTarget.manifestJson,
        routesAllowlistJson: callerTarget.routesAllowlistJson,
      });
      if (!callerPolicyRes.ok) {
        return brokerError(503, (callerPolicyRes as { ok: false; code: string }).code, 'Caller manifest policy ineligible', correlationId);
      }
      const callerPolicy = (callerPolicyRes as { ok: true; policy: VerifiedGatewayPolicyV2 }).policy;

      const targetPolicyRes = loadVerifiedGatewayPolicyV2({
        slug: targetRoute.slug,
        observedVersion: targetRoute.observedVersion,
        manifestJson: targetRoute.manifestJson,
        routesAllowlistJson: targetRoute.routesAllowlistJson,
      });
      if (!targetPolicyRes.ok) {
        return brokerError(503, (targetPolicyRes as { ok: false; code: string }).code, 'Target manifest policy ineligible', correlationId);
      }
      const targetPolicy = (targetPolicyRes as { ok: true; policy: VerifiedGatewayPolicyV2 }).policy;

      // Match explicit target broker route (no wildcard method, no implicit HEAD fallback)
      const brokerMatchRes = matchBrokerRouteV2({
        policy: targetPolicy,
        method,
        canonicalPathname: pathname,
      });
      if (!brokerMatchRes.ok) {
        const fail = brokerMatchRes as { ok: false; status: 403 | 405 | 503; code: string; error: string };
        return brokerError(fail.status, fail.code, fail.error, correlationId);
      }
      const matchedBrokerRoute = (brokerMatchRes as { ok: true; route: CompiledBrokerRoute }).route;

      // Verify explicit caller dependency & target exported contract routePrefix
      const depRes = findMatchingCallerDependencies({
        callerManifest: callerPolicy.manifest,
        targetSlug,
        targetManifest: targetPolicy.manifest,
        canonicalPathname: pathname,
      });
      if (!depRes.ok) {
        return brokerError(403, (depRes as { ok: false; code: string }).code, (depRes as { ok: false; error: string }).error, correlationId);
      }

      // Phase 3: Dual-mode authorization (service_only vs user_delegated; invalid proof NEVER falls back!)
      const coreIssuer = c.env.CORE_ISSUER?.trim() || `wb-inst:${coreInstanceId}`;
      const hasProofHeader = c.req.raw.headers.has(BROKER_USER_PROOF_HEADER);
      let principal: VerifiedCorePrincipal;
      let outboundTtlSeconds: number;
      let verifiedProof: BrokerUserProofClaims | null = null;
      let verifiedSessionExpMs: number | null = null;
      let proofToConsume: BrokerUserProofClaims | null = null;

      if (hasProofHeader) {
        if (!matchedBrokerRoute.authModes.includes('user_delegated')) {
          return brokerError(403, 'AUTH_MODE_NOT_ALLOWED', 'Target broker route does not permit user_delegated mode', correlationId);
        }
        const rawProof = c.req.header(BROKER_USER_PROOF_HEADER)?.trim() || '';
        if (!rawProof) {
          return brokerError(401, 'EMPTY_USER_PROOF', 'Empty X-WebbiOS-Broker-Proof header is forbidden', correlationId);
        }

        const proofVer = await verifyBrokerUserProof({
          proofJwt: rawProof,
          expectedIssuer: coreIssuer,
          expectedInstanceId: coreInstanceId,
          expectedCallerSlug: callerSlug,
          expectedCallerEpoch: callerTarget.revocationEpoch,
          expectedTargetSlug: targetSlug,
          expectedMethod: method,
          expectedTargetRoutePattern: matchedBrokerRoute.path,
          resolveCorePublicKey: (kid) => resolveVerifiableCoreKey(c.env.DB, kid, nowMs()),
          nowMs: nowMs(),
        });
        if (!proofVer.ok) {
          const fail = proofVer as { ok: false; status: 401 | 403; code: string; error: string };
          return brokerError(fail.status, fail.code, fail.error, correlationId);
        }
        const proofOk = proofVer as { ok: true; claims: BrokerUserProofClaims; remainingSeconds: number };
        const proof = proofOk.claims;

        // F-R9-01: Revalidate EXACT bound source admin route & grant fingerprint (never fallback to alternate route)
        const callerGrantCheck = await revalidateExactCallerSourceGrant({
          callerPolicy,
          proof,
          targetSlug,
          method,
          targetRoutePattern: matchedBrokerRoute.path,
          requiredScopes: matchedBrokerRoute.requiredScopes,
        });
        if (!callerGrantCheck.ok) {
          const fail = callerGrantCheck as { ok: false; code: string; error: string };
          return brokerError(403, fail.code, fail.error, correlationId);
        }

        const sessionVer = await verifyAuthoritativeUserSessionInD1(c.env.DB, {
          userId: proof.sub,
          sessionId: proof.sid,
          nowMs: nowMs(),
        });
        if (!sessionVer.ok) {
          const fail = sessionVer as { ok: false; status: 401; code: string; error: string };
          return brokerError(fail.status, fail.code, fail.error, correlationId);
        }
        const session = (sessionVer as { ok: true; session: AuthoritativeUserSessionInfo }).session;
        const sessionExpMs = Date.parse(session.sessionExpiresAtIso);

        const userScopes = await resolveAuthoritativeUserScopesForTarget(c.env.DB, {
          userId: session.userId,
          roleSlug: session.roleSlug,
          targetDeclaredPermissions: targetPolicy.declaredPermissions,
        });

        // 4-way least-privilege intersection: ALL requiredScopes must be in proof.scope AND authoritative D1 userScopes AND target manifest permissions
        for (const reqScope of matchedBrokerRoute.requiredScopes) {
          if (
            !proof.scope.includes(reqScope) ||
            !userScopes.has(reqScope) ||
            !targetPolicy.declaredPermissions.has(reqScope)
          ) {
            return brokerError(403, 'INSUFFICIENT_SCOPE', 'Delegated caller lacks required scopes for target route', correlationId);
          }
        }

        // F-R8-02 + F-R9-02: Compute fresh clamped TTL using live nowMs() (never stale pre-await remaining seconds)
        const postAuthzMs = nowMs();
        const ttlRes = computeClampedUserDelegatedTtlSeconds({
          remainingProofSeconds: proof.exp - Math.floor(postAuthzMs / 1000),
          remainingSessionSeconds: Math.floor((sessionExpMs - postAuthzMs) / 1000),
          defaultTtlSeconds: DEFAULT_BROKER_DELEGATION_TTL_SECONDS,
        });
        if (!ttlRes.ok) {
          return brokerError(401, 'SESSION_OR_PROOF_EXPIRED', 'Remaining proof or session lifetime expired', correlationId);
        }

        outboundTtlSeconds = ttlRes.ttlSeconds;
        verifiedProof = proof;
        verifiedSessionExpMs = sessionExpMs;
        proofToConsume = isMutation ? proof : null;
        principal = createVerifiedUserPrincipal({
          userId: session.userId,
          grantedScopes: matchedBrokerRoute.requiredScopes,
          source: 'core-session-jwt',
          callerService: callerSlug,
          authenticatedAtSec: Math.floor(postAuthzMs / 1000),
        });
      } else {
        if (!matchedBrokerRoute.authModes.includes('service_only')) {
          return brokerError(403, 'USER_DELEGATION_REQUIRED', 'Target broker route requires Core-issued user delegation proof', correlationId);
        }
        const svcAuthz = authorizeServiceOnlyScopes({
          matchingDependencies: depRes.dependencies,
          targetDeclaredPermissions: targetPolicy.declaredPermissions,
          requiredScopes: matchedBrokerRoute.requiredScopes,
        });
        if (!svcAuthz.ok) {
          return brokerError(403, (svcAuthz as { ok: false; code: string }).code, (svcAuthz as { ok: false; error: string }).error, correlationId);
        }

        outboundTtlSeconds = DEFAULT_BROKER_DELEGATION_TTL_SECONDS;
        principal = createServiceOnlyPrincipal(
          callerSlug,
          matchedBrokerRoute.requiredScopes,
          Math.floor(nowMs() / 1000)
        );
      }

      // Phase 4: Mint fresh least-privilege Foundation Delegation JWT (wb-delegation+jwt) verified against active D1 key
      const tJwtStart = nowMs();
      const matRes = await loadVerifiedActiveSigningKeyMaterial({
        db: c.env.DB,
        privateKeyJwkRaw: c.env.CORE_SIGNING_PRIVATE_KEY_JWK,
        configuredKeyId: c.env.CORE_SIGNING_KEY_ID,
      });
      if (!matRes.ok) {
        const fail = matRes as { ok: false; code: string; message: string };
        return brokerError(503, fail.code, fail.message, correlationId);
      }
      const material = (matRes as { ok: true; material: VerifiedActiveSigningMaterial }).material;

      if (budget.signal.aborted || budget.remainingMs() <= 0) {
        const abortErr = budget.toAbortError();
        return brokerError(abortErr.status, abortErr.code, abortErr.message, correlationId);
      }

      // F-R8-02 + F-R9-02: Capture ONE atomic mint timestamp so outbound TTL can never extend privilege
      // beyond proof.exp or authoritative session expiry due to clock progression across awaits.
      const mintNowMs = nowMs();
      const mintNowSec = Math.floor(mintNowMs / 1000);
      if (verifiedProof && verifiedSessionExpMs !== null) {
        const recheckTtl = computeClampedUserDelegatedTtlSeconds({
          remainingProofSeconds: verifiedProof.exp - mintNowSec,
          remainingSessionSeconds: Math.floor((verifiedSessionExpMs - mintNowMs) / 1000),
          defaultTtlSeconds: DEFAULT_BROKER_DELEGATION_TTL_SECONDS,
        });
        if (!recheckTtl.ok) {
          return brokerError(401, 'SESSION_OR_PROOF_EXPIRED', 'User delegation proof or session expired before minting', correlationId);
        }
        outboundTtlSeconds = recheckTtl.ttlSeconds;
      }

      let outboundToken: string;
      let outboundExpSec: number;
      try {
        const minted = await mintDelegationJwt({
          principal,
          issuer: coreIssuer,
          instanceId: coreInstanceId,
          targetSlug: targetRoute.slug,
          targetAudience: targetRoute.originHost,
          requestedScopes: matchedBrokerRoute.requiredScopes,
          revocationEpoch: targetRoute.revocationEpoch,
          kid: material.kid,
          privateKey: material.privateKey,
          ttlSeconds: outboundTtlSeconds,
          nowSec: mintNowSec,
        });
        const parsedOut = parseCompactJwtUnverified(minted.token);
        if (!parsedOut || !(await verifyEs256Signature(parsedOut.signingInput, parsedOut.signatureBytes, material.activePublicKey))) {
          return brokerError(503, 'SIGNING_KEY_MISMATCH', 'Runtime private key failed verification against active public key', correlationId);
        }
        if (
          verifiedProof &&
          (minted.claims.exp > verifiedProof.exp ||
            (verifiedSessionExpMs !== null && minted.claims.exp * 1000 > verifiedSessionExpMs))
        ) {
          return brokerError(401, 'SESSION_OR_PROOF_EXPIRED', 'Minted delegation token exceeds proof or session lifetime', correlationId);
        }
        outboundToken = minted.token;
        outboundExpSec = minted.claims.exp;
      } catch {
        return brokerError(503, 'SIGNING_KEY_UNAVAILABLE', 'Failed to mint outbound delegation token', correlationId);
      }
      const jwtDurMs = Math.max(0, nowMs() - tJwtStart);

      // F-R8-02 + F-R9-02: Pre-consumption expiry & deadline check
      const preConsumeMs = nowMs();
      const preConsumeSec = Math.floor(preConsumeMs / 1000);
      if (
        preConsumeSec >= outboundExpSec ||
        (verifiedProof && preConsumeSec >= verifiedProof.exp) ||
        (verifiedSessionExpMs !== null && preConsumeMs >= verifiedSessionExpMs)
      ) {
        return brokerError(401, 'SESSION_OR_PROOF_EXPIRED', 'Delegation token, proof, or session expired prior to dispatch', correlationId);
      }
      if (budget.signal.aborted || budget.remainingMs() <= 0) {
        const abortErr = budget.toAbortError();
        return brokerError(abortErr.status, abortErr.code, abortErr.message, correlationId);
      }

      // F-R8-03: Atomically consume single-use proof BEFORE outbound mutation side effect
      if (proofToConsume) {
        const consumeRes = await consumeSingleUseBrokerProof(c.env.DB, {
          callerSlug,
          proofJti: proofToConsume.jti,
          targetSlug,
          method,
          pathHash: assertion.claims.path_hash,
          bodySha256: assertion.claims.body_sha256 || '',
          proofExpSec: proofToConsume.exp,
          nowMs: preConsumeMs,
        });
        if (!consumeRes.ok) {
          return brokerError(409, 'PROOF_REPLAY_DETECTED', 'User delegation proof already consumed for mutation', correlationId);
        }
      }

      // F-R9-02: Mandatory post-consumption recheck of proof expiry, authoritative session expiry,
      // outbound token expiry, client cancellation, and fresh remaining shared I/O budget IMMEDIATELY
      // BEFORE upstream dispatch (preserving any consumed replay record on fail-closed abort/expiry!).
      const postConsumeMs = nowMs();
      const postConsumeSec = Math.floor(postConsumeMs / 1000);
      const remainingForUpstream = budget.remainingMs();
      if (budget.signal.aborted || remainingForUpstream <= 0) {
        const abortErr = budget.toAbortError();
        return brokerError(abortErr.status, abortErr.code, abortErr.message, correlationId);
      }
      if (
        postConsumeSec >= outboundExpSec ||
        (verifiedProof && postConsumeSec >= verifiedProof.exp) ||
        (verifiedSessionExpMs !== null && postConsumeMs >= verifiedSessionExpMs)
      ) {
        return brokerError(
          401,
          'SESSION_OR_PROOF_EXPIRED',
          'Delegation token, proof, or session expired during atomic proof consumption',
          correlationId
        );
      }

      // Phase 5: Sanitized outbound forward (strips X-WebbiOS-Broker-Assertion & X-WebbiOS-Broker-Proof!)
      const upstreamHeaders = buildSanitizedUpstreamRequestHeaders({
        inboundHeaders: c.req.raw.headers,
        delegationJwt: outboundToken,
        instanceId: coreInstanceId,
        correlationId,
      });

      const upstreamUrl = `https://${targetRoute.originHost}${canonicalTarget}`;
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
        appSlug: targetRoute.slug,
        instanceId: targetRoute.instanceId,
        releaseVersion: targetRoute.observedVersion,
        transportType: targetRoute.originHost.endsWith('.workers.dev') ? 'workers-dev-account-bound' : 'https-custom-domain',
        endpoint: targetRoute.originHost,
      };

      const transport = getTransport(c.env);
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
        invokePromise.then(
          (lateRes) => {
            if (settledByBudget || budget.signal.aborted) {
              void bestEffortCancel(lateRes?.body, 'late_broker_transport_response_after_abort', 0);
            }
          },
          () => undefined
        );

        upstreamResponse = await Promise.race([invokePromise, invokeAbortPromise]);
      } catch (err: unknown) {
        if (err instanceof GatewayTransportError) {
          return brokerError(err.status, err.code, err.message, correlationId);
        }
        if (budget.signal.aborted) {
          const abortErr = budget.toAbortError();
          return brokerError(abortErr.status, abortErr.code, abortErr.message, correlationId);
        }
        return brokerError(502, 'BAD_GATEWAY', 'Upstream broker transport error', correlationId);
      } finally {
        if (onInvokeAbort) {
          budget.signal.removeEventListener('abort', onInvokeAbort);
          onInvokeAbort = null;
        }
      }
      const upDurMs = Math.max(0, nowMs() - tUpStart);

      const serverTiming = `reg;dur=${regDurMs.toFixed(1)}, jwt;dur=${jwtDurMs.toFixed(1)}, up;dur=${upDurMs.toFixed(1)}`;

      // Bounded best-effort lazy prune of expired replay rows
      await pruneExpiredBrokerJtis(c.env.DB, nowMs(), 50).catch(() => {});

      try {
        return await sanitizeUpstreamResponse({
          upstreamResponse,
          method,
          isAuthenticated: true, // Always Cache-Control: private, no-store on Broker responses
          correlationId,
          serverTiming,
          maxResponseBytes,
          signal: budget.signal,
          abortErrorFactory: () => budget.toAbortError(),
        });
      } catch (err: unknown) {
        if (err instanceof GatewayTransportError) {
          return brokerError(err.status, err.code, err.message, correlationId);
        }
        if (budget.signal.aborted) {
          const abortErr = budget.toAbortError();
          return brokerError(abortErr.status, abortErr.code, abortErr.message, correlationId);
        }
        return brokerError(502, 'BAD_GATEWAY', 'Invalid upstream broker response', correlationId);
      }
    } finally {
      budget.cleanup();
    }
  };

  broker.all('/v1/broker/apps/:targetSlug', (c) => handleInterAppBroker(c));
  broker.all('/v1/broker/apps/:targetSlug/*', (c) => handleInterAppBroker(c));

  return broker;
}

const brokerApp = createBrokerApp();
export default brokerApp;
