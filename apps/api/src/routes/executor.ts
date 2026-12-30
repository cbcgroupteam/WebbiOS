/**
 * Dedicated Provider-Neutral Executor Boundary (`/v1/executor/*`).
 *
 * Security invariants:
 * - Completely isolated from Admin session JWTs and `wb_sk_*` API keys.
 * - Authenticates strictly via `authenticateExecutorRequest`:
 *   1. Rotatable short-lived ES256 `X-WebbiOS-Executor-Assertion` (`EXECUTOR_AUTH_JWKS_JSON`), OR
 *   2. Rotatable SHA-256 bearer hashes (`EXECUTOR_CLAIM_TOKEN_HASHES` / `EXECUTOR_CLAIM_TOKEN_HASH`).
 * - Zero Cloudflare credentials stored or accepted in Core; Core verifies signed descriptors,
 *   enforces atomic CAS claims/leases/receipts, and returns sanitized JSON + security headers on all paths.
 */

import { Hono } from 'hono';
import { Env } from '../bindings';
import { createBodyLimitMiddleware } from '../middlewares/body-limit';
import { validatePublicEs256Jwk } from '../foundation/delegation-jwt';
import { activateAppClientKey, registerAppClientKey } from '../foundation/key-lifecycle';
import {
  authenticateExecutorRequest,
  authenticateManifestSignerRequest,
  claimOperationPlan,
  commitOperationReceipt,
  isAppTransportReady,
  listApprovedOperationsForExecutor,
  markOperationVerifying,
  observeCoreUpdateCandidate,
  observeExecutorOperationStatus,
  parseOperationEnvelope,
  parseTrustedJwksJson,
  readApprovedOperationPlanForSigner,
  renewOperationLease,
  resolveInstanceBindingSnapshot,
  sanitizeOperationForAdmin,
} from '../foundation/registry-repo';
import { observeOperationFromExecutor } from '../foundation/recovery-engine';

const ALLOWED_CLAIM_FIELDS = new Set(['expectedPlanHash', 'claimId', 'claimedBy', 'claimNonce', 'leaseTtlSeconds']);
const ALLOWED_HEARTBEAT_FIELDS = new Set(['claimId', 'planHash', 'leaseTtlSeconds']);
const ALLOWED_VERIFY_FIELDS = new Set(['claimId', 'planHash']);
const ALLOWED_RECEIPT_FIELDS = new Set(['receiptJwt']);
const ALLOWED_CLIENT_KEY_FIELDS = new Set(['kid', 'publicJwk', 'activate', 'overlapSeconds']);

const SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const KID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$/;

const SECURITY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
} as const;

function jsonResponse(
  status: 200 | 201 | 400 | 401 | 403 | 404 | 409 | 500 | 503,
  body: Record<string, unknown>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: SECURITY_HEADERS,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveDefaultLeaseTtl(env: Env): number {
  const raw = env.EXECUTOR_LEASE_TTL_SECONDS ? Number.parseInt(env.EXECUTOR_LEASE_TTL_SECONDS, 10) : NaN;
  if (!Number.isInteger(raw)) return 300;
  return Math.max(30, Math.min(1800, raw));
}

const executorApp = new Hono<{ Bindings: Env }>();

// Top-level fail-closed error handler preserving SECURITY_HEADERS and hiding raw internal error text
executorApp.onError((_err, _c) => {
  return jsonResponse(500, {
    success: false,
    error_code: 'EXECUTOR_BOUNDARY_INTERNAL_ERROR',
    error: 'Internal error processing executor boundary request.',
  });
});

// Pull queue: list currently approved, unexpired operations for this instance
executorApp.get('/operations', async (c) => {
  const reqUrl = new URL(c.req.url);
  const auth = await authenticateExecutorRequest({
    env: c.env,
    authHeader: c.req.header('authorization'),
    assertionHeader: c.req.header('x-webbios-executor-assertion'),
    method: 'GET',
    pathname: reqUrl.pathname,
  });
  if (!auth.ok) {
    const err = auth as { ok: false; status: 401 | 503; code: string; error: string };
    return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
  }
  const instanceId = (c.env.CORE_INSTANCE_ID || '').trim();
  if (!instanceId) {
    return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
  }
  const stateFilter = (c.req.query('state') || 'approved').trim();
  if (stateFilter !== 'approved') {
    return jsonResponse(400, { success: false, error_code: 'UNSUPPORTED_STATE_FILTER', error: 'Only state=approved is supported on executor pull queue.' });
  }
  const limitRaw = Number.parseInt(c.req.query('limit') || '20', 10);
  const items = await listApprovedOperationsForExecutor(c.env.DB, instanceId, Number.isFinite(limitRaw) ? limitRaw : 20);
  return jsonResponse(200, { success: true, instanceId, data: items });
});

// Atomic single-lock claim with effectiveInstallationEpoch and leaseExpiresAt
executorApp.post(
  '/operations/:opId/claim',
  createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', maxJsonDepth: 3, requireNonEmptyJson: true }),
  async (c) => {
    const reqUrl = new URL(c.req.url);
    const auth = await authenticateExecutorRequest({
      env: c.env,
      authHeader: c.req.header('authorization'),
      assertionHeader: c.req.header('x-webbios-executor-assertion'),
      method: 'POST',
      pathname: reqUrl.pathname,
    });
    if (!auth.ok) {
      const err = auth as { ok: false; status: 401 | 503; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const instanceId = (c.env.CORE_INSTANCE_ID || '').trim();
    if (!instanceId) {
      return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(body)) return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    for (const k of Object.keys(body)) {
      if (!ALLOWED_CLAIM_FIELDS.has(k)) {
        return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
      }
    }

    const publisherKeys = parseTrustedJwksJson(c.env.RELEASE_PUBLISHER_JWKS_JSON);
    if (!publisherKeys) {
      return jsonResponse(503, {
        success: false,
        error_code: 'PUBLISHER_JWKS_UNCONFIGURED',
        error: 'RELEASE_PUBLISHER_JWKS_JSON must be configured to verify release trust at claim time.',
      });
    }
    const customDomainReady = isAppTransportReady(c.env);

    const claimedBy =
      auth.authMode === 'es256_assertion'
        ? auth.principal
        : typeof body.claimedBy === 'string' && body.claimedBy.trim()
          ? body.claimedBy.trim().slice(0, 64)
          : auth.principal;

    const leaseTtlSeconds =
      typeof body.leaseTtlSeconds === 'number' && Number.isFinite(body.leaseTtlSeconds)
        ? body.leaseTtlSeconds
        : resolveDefaultLeaseTtl(c.env);

    // Finding 9: For repair plans, re-observe live Dashboard digest before claiming
    let liveDashboardDigest: string | null = null;
    {
      const peekRow = (await c.env.DB
        .prepare(`SELECT steps_json FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
        .bind(c.req.param('opId'))
        .first()) as { steps_json?: string } | null;
      const peekEnv = peekRow?.steps_json ? parseOperationEnvelope(peekRow.steps_json) : null;
      if (peekEnv?.plan?.repair) {
        const obsRes = await observeOperationFromExecutor(c.env, {
          instanceId,
          opId: peekEnv.plan.repair.sourceOpId,
          planHash: peekEnv.plan.repair.sourcePlanHash,
        });
        if (!obsRes.ok) {
          const err = obsRes as { ok: false; status: 502 | 503; code: string; error: string };
          return jsonResponse(503, { success: false, error_code: err.code, error: err.error });
        }
        const dash = obsRes.observation.live.dashboard;
        if (dash.status === 'verified' && dash.htmlSha256 && dash.dashboardReleaseDigest && dash.htmlSha256 === dash.dashboardReleaseDigest) {
          liveDashboardDigest = dash.dashboardReleaseDigest;
        }
      }
    }

    const res = await claimOperationPlan(c.env.DB, {
      opId: c.req.param('opId'),
      expectedInstanceId: instanceId,
      expectedPlanHash: typeof body.expectedPlanHash === 'string' ? body.expectedPlanHash.trim() : '',
      claimId: typeof body.claimId === 'string' ? body.claimId.trim() : '',
      claimedBy,
      claimNonce: typeof body.claimNonce === 'string' ? body.claimNonce.trim() : '',
      resolvePublisherKey: async (kid) => publisherKeys.get(kid) ?? null,
      coreEnv: c.env,
      customDomainReady,
      expectedInstanceBinding: resolveInstanceBindingSnapshot(c.env),
      leaseTtlSeconds,
      liveDashboardDigest,
    });
    if (!res.ok) {
      const err = res as { ok: false; status: 400 | 404 | 409 | 500 | 503; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    return jsonResponse(200, {
      success: true,
      authMode: auth.authMode,
      supportsReturnedReceipt: true,
      data: sanitizeOperationForAdmin(res.row),
      plan: res.envelope.plan,
      approval: res.envelope.approval,
      approvalHash: res.envelope.approvalHash,
      effectiveInstallationEpoch: res.effectiveInstallationEpoch,
      leaseExpiresAt: res.leaseExpiresAt,
    });
  }
);

// Heartbeat lease renewal for active claim
executorApp.post(
  '/operations/:opId/heartbeat',
  createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', maxJsonDepth: 3, requireNonEmptyJson: true }),
  async (c) => {
    const reqUrl = new URL(c.req.url);
    const auth = await authenticateExecutorRequest({
      env: c.env,
      authHeader: c.req.header('authorization'),
      assertionHeader: c.req.header('x-webbios-executor-assertion'),
      method: 'POST',
      pathname: reqUrl.pathname,
    });
    if (!auth.ok) {
      const err = auth as { ok: false; status: 401 | 503; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const instanceId = (c.env.CORE_INSTANCE_ID || '').trim();
    if (!instanceId) {
      return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(body)) return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    for (const k of Object.keys(body)) {
      if (!ALLOWED_HEARTBEAT_FIELDS.has(k)) {
        return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
      }
    }
    const res = await renewOperationLease(c.env.DB, {
      opId: c.req.param('opId'),
      expectedInstanceId: instanceId,
      claimId: typeof body.claimId === 'string' ? body.claimId.trim() : '',
      planHash: typeof body.planHash === 'string' ? body.planHash.trim() : '',
      leaseTtlSeconds:
        typeof body.leaseTtlSeconds === 'number' && Number.isFinite(body.leaseTtlSeconds)
          ? body.leaseTtlSeconds
          : resolveDefaultLeaseTtl(c.env),
    });
    if (!res.ok) {
      const err = res as { ok: false; status: 400 | 404 | 409; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    return jsonResponse(200, {
      success: true,
      leaseExpiresAt: res.leaseExpiresAt,
      data: sanitizeOperationForAdmin(res.row),
    });
  }
);

// Transition locked_executing -> verifying
executorApp.post(
  '/operations/:opId/verifying',
  createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', maxJsonDepth: 3, requireNonEmptyJson: true }),
  async (c) => {
    const reqUrl = new URL(c.req.url);
    const auth = await authenticateExecutorRequest({
      env: c.env,
      authHeader: c.req.header('authorization'),
      assertionHeader: c.req.header('x-webbios-executor-assertion'),
      method: 'POST',
      pathname: reqUrl.pathname,
    });
    if (!auth.ok) {
      const err = auth as { ok: false; status: 401 | 503; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const instanceId = (c.env.CORE_INSTANCE_ID || '').trim();
    if (!instanceId) {
      return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(body)) return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    for (const k of Object.keys(body)) {
      if (!ALLOWED_VERIFY_FIELDS.has(k)) {
        return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
      }
    }
    const res = await markOperationVerifying(c.env.DB, {
      opId: c.req.param('opId'),
      expectedInstanceId: instanceId,
      claimId: typeof body.claimId === 'string' ? body.claimId.trim() : '',
      planHash: typeof body.planHash === 'string' ? body.planHash.trim() : '',
    });
    if (!res.ok) {
      const err = res as { ok: false; status: 404 | 409; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    return jsonResponse(200, { success: true, data: sanitizeOperationForAdmin(res.row) });
  }
);

const ALLOWED_OBSERVATION_QUERY_KEYS = new Set(['claimId', 'planHash']);
const ALLOWED_APPROVED_PLAN_QUERY_KEYS = new Set(['planHash']);

// Strictly read-only, single-use ES256 manifest-signer approved-plan reader (pre-claim approved-plan boundary)
executorApp.get('/operations/:opId/approved-plan', async (c) => {
  const reqUrl = new URL(c.req.url);
  for (const key of reqUrl.searchParams.keys()) {
    if (!ALLOWED_APPROVED_PLAN_QUERY_KEYS.has(key)) {
      return jsonResponse(400, {
        success: false,
        error_code: 'UNKNOWN_QUERY_PARAMS',
        error: `Unsupported query parameter: ${key}`,
      });
    }
  }
  const auth = await authenticateManifestSignerRequest({
    env: c.env,
    db: c.env.DB,
    signerAssertionHeader: c.req.header('x-webbios-signer-assertion'),
    executorAssertionHeader: c.req.header('x-webbios-executor-assertion'),
    authHeader: c.req.header('authorization'),
    method: 'GET',
    pathname: reqUrl.pathname,
  });
  if (!auth.ok) {
    const err = auth as { ok: false; status: 401 | 503; code: string; error: string };
    return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
  }
  const instanceId = (c.env.CORE_INSTANCE_ID || '').trim();
  if (!instanceId) {
    return jsonResponse(503, {
      success: false,
      error_code: 'INSTANCE_UNCONFIGURED',
      error: 'CORE_INSTANCE_ID must be configured.',
    });
  }
  const res = await readApprovedOperationPlanForSigner(c.env.DB, {
    opId: c.req.param('opId'),
    expectedInstanceId: instanceId,
    expectedPlanHash: (c.req.query('planHash') || '').trim(),
  });
  if (!res.ok) {
    const err = res as { ok: false; status: 400 | 404 | 409; code: string; error: string };
    return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
  }
  return jsonResponse(200, {
    success: true,
    data: res.data,
  });
});

// Strictly read-only, ES256-only operation journal & receipt observation (`LC2-R9-02`)
executorApp.get('/operations/:opId', async (c) => {
  const reqUrl = new URL(c.req.url);
  const auth = await authenticateExecutorRequest({
    env: c.env,
    authHeader: c.req.header('authorization'),
    assertionHeader: c.req.header('x-webbios-executor-assertion'),
    method: 'GET',
    pathname: reqUrl.pathname,
    requireEs256Assertion: true,
    requireExactMethodAndPath: true,
  });
  if (!auth.ok) {
    const err = auth as { ok: false; status: 401 | 503; code: string; error: string };
    return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
  }
  const instanceId = (c.env.CORE_INSTANCE_ID || '').trim();
  if (!instanceId) {
    return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
  }
  for (const key of reqUrl.searchParams.keys()) {
    if (!ALLOWED_OBSERVATION_QUERY_KEYS.has(key)) {
      return jsonResponse(400, {
        success: false,
        error_code: 'UNSUPPORTED_QUERY_PARAMETER',
        error: `Unsupported query parameter "${key}" on operation observation endpoint.`,
      });
    }
  }
  const claimId = (c.req.query('claimId') || '').trim();
  const planHash = (c.req.query('planHash') || '').trim();
  const res = await observeExecutorOperationStatus(c.env.DB, {
    opId: c.req.param('opId'),
    expectedInstanceId: instanceId,
    claimId,
    planHash,
    coreEnv: c.env,
  });
  if (!res.ok) {
    const err = res as { ok: false; status: 400 | 404 | 409 | 503; code: string; error: string };
    return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
  }
  return jsonResponse(200, { success: true, data: res.observation });
});

// Operation-bound, read-only pre-commit Core candidate observation (LC2-R7-02)
executorApp.get('/operations/:opId/candidate-observation', async (c) => {
  const reqUrl = new URL(c.req.url);
  const auth = await authenticateExecutorRequest({
    env: c.env,
    authHeader: c.req.header('authorization'),
    assertionHeader: c.req.header('x-webbios-executor-assertion'),
    method: 'GET',
    pathname: reqUrl.pathname,
  });
  if (!auth.ok) {
    const err = auth as { ok: false; status: 401 | 503; code: string; error: string };
    return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
  }
  const instanceId = (c.env.CORE_INSTANCE_ID || '').trim();
  if (!instanceId) {
    return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
  }
  const claimId = (c.req.query('claimId') || '').trim();
  const planHash = (c.req.query('planHash') || '').trim();
  const res = await observeCoreUpdateCandidate(c.env.DB, {
    opId: c.req.param('opId'),
    expectedInstanceId: instanceId,
    claimId,
    planHash,
    coreEnv: c.env,
  });
  if (!res.ok) {
    const err = res as { ok: false; status: 400 | 404 | 409 | 503; code: string; error: string };
    return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
  }
  return jsonResponse(200, { success: true, data: res.observation });
});

// Commit cryptographically signed ES256 receipt
executorApp.post(
  '/operations/:opId/receipt',
  createBodyLimitMiddleware({ maxBytes: 48 * 1024, mode: 'json', maxJsonDepth: 5, requireNonEmptyJson: true }),
  async (c) => {
    const reqUrl = new URL(c.req.url);
    const auth = await authenticateExecutorRequest({
      env: c.env,
      authHeader: c.req.header('authorization'),
      assertionHeader: c.req.header('x-webbios-executor-assertion'),
      method: 'POST',
      pathname: reqUrl.pathname,
    });
    if (!auth.ok) {
      const err = auth as { ok: false; status: 401 | 503; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const instanceId = (c.env.CORE_INSTANCE_ID || '').trim();
    if (!instanceId) {
      return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
    }
    const expectedIssuer = (c.env.EXECUTOR_ISSUER || '').trim();
    const adapterKeys = parseTrustedJwksJson(c.env.ADAPTER_SIGNING_JWKS_JSON);
    const publisherKeys = parseTrustedJwksJson(c.env.RELEASE_PUBLISHER_JWKS_JSON);
    if (!expectedIssuer || !adapterKeys || !publisherKeys) {
      return jsonResponse(503, {
        success: false,
        error_code: 'RECEIPT_VERIFICATION_UNCONFIGURED',
        error: 'EXECUTOR_ISSUER, ADAPTER_SIGNING_JWKS_JSON, and RELEASE_PUBLISHER_JWKS_JSON must be configured.',
      });
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(body)) return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    for (const k of Object.keys(body)) {
      if (!ALLOWED_RECEIPT_FIELDS.has(k)) {
        return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
      }
    }
    const receiptJwt = typeof body.receiptJwt === 'string' ? body.receiptJwt.trim() : '';
    const res = await commitOperationReceipt(c.env.DB, {
      opId: c.req.param('opId'),
      receiptJwt,
      expectedIssuer,
      expectedInstanceId: instanceId,
      allowedZoneSuffix: c.env.GATEWAY_ALLOWED_ZONE_SUFFIX,
      expectedInstanceBinding: resolveInstanceBindingSnapshot(c.env),
      resolvePublisherKey: async (kid) => publisherKeys.get(kid) ?? null,
      resolveAdapterKey: async (kid) => adapterKeys.get(kid) ?? null,
    });
    if (!res.ok) {
      const err = res as { ok: false; status: 400 | 401 | 404 | 409 | 500; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    return jsonResponse(200, {
      success: res.finalState === 'succeeded',
      finalState: res.finalState,
      detail: res.detail ?? null,
      data: sanitizeOperationForAdmin(res.row),
    });
  }
);

// Guarded per-App public ES256 client key registration/activation for Inter-App Broker (OBS-03)
executorApp.post(
  '/apps/:slug/client-keys',
  createBodyLimitMiddleware({ maxBytes: 8192, mode: 'json', maxJsonDepth: 4, requireNonEmptyJson: true }),
  async (c) => {
    const reqUrl = new URL(c.req.url);
    const auth = await authenticateExecutorRequest({
      env: c.env,
      authHeader: c.req.header('authorization'),
      assertionHeader: c.req.header('x-webbios-executor-assertion'),
      method: 'POST',
      pathname: reqUrl.pathname,
    });
    if (!auth.ok) {
      const err = auth as { ok: false; status: 401 | 503; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const slug = (c.req.param('slug') || '').trim();
    if (!SLUG_RE.test(slug)) {
      return jsonResponse(400, { success: false, error_code: 'INVALID_SLUG', error: 'Invalid app slug' });
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(body)) return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    for (const k of Object.keys(body)) {
      if (!ALLOWED_CLIENT_KEY_FIELDS.has(k)) {
        return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
      }
    }
    const kid = typeof body.kid === 'string' ? body.kid.trim() : '';
    if (!KID_RE.test(kid) || !validatePublicEs256Jwk(body.publicJwk)) {
      return jsonResponse(400, {
        success: false,
        error_code: 'INVALID_CLIENT_PUBLIC_KEY',
        error: 'kid and strictly public ES256 JWK (without private parameters) are required.',
      });
    }
    try {
      await registerAppClientKey(c.env.DB, { slug, kid, publicJwk: body.publicJwk });
    } catch {
      return jsonResponse(409, { success: false, error_code: 'CLIENT_KEY_CONFLICT', error: 'Client key registration failed or duplicate kid.' });
    }
    if (body.activate !== false) {
      const overlapSeconds = typeof body.overlapSeconds === 'number' ? body.overlapSeconds : 120;
      const act = await activateAppClientKey(c.env.DB, { slug, kid, overlapSeconds });
      if (!act.ok) {
        return jsonResponse(409, { success: false, error_code: 'CLIENT_KEY_ACTIVATE_FAILED', error: (act as { ok: false; error: string }).error });
      }
      return jsonResponse(201, { success: true, slug, kid, state: 'active', retiredPreviousUntil: act.retiredPreviousUntil });
    }
    return jsonResponse(201, { success: true, slug, kid, state: 'pending' });
  }
);

export default executorApp;
