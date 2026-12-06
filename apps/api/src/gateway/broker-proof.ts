/**
 * Core-Issued User Delegation Proof (PA-2: `wb-broker-user-proof+jwt`) & Atomic Single-Use Mutation Guard.
 *
 * Security invariants (F-R5-02, F-R8-01..04):
 * - Issued EXCLUSIVELY by Core Gateway after real Core Session JWT verification (`auth_src: 'core-session-jwt'`)
 *   and explicit admin route `delegatedBrokerGrants`; API keys and anonymous callers NEVER receive user proofs.
 * - Distinct JWT type (`wb-broker-user-proof+jwt`) and audience (`wb-core-broker`) prevent substitution with
 *   `wb-delegation+jwt` or `wb-broker-assertion+jwt`.
 * - Cryptographically binds: caller, caller_epoch, user (sub), exact session (sid), instance (inst), target,
 *   target_method, target_route (canonical pattern), explicit scopes, short expiry (TTL <= min(30s, session remaining)),
 *   and unique Core-generated jti.
 * - Single-use mutation replay guard reuses `wb_broker_jti_replay` (`PRIMARY KEY (caller_service, jti)`) using
 *   a mathematically disjoint namespace (`__wb_user_proof__:<callerSlug>`) that can NEVER match `SLUG_RE`
 *   (`/^[a-z][a-z0-9-]{1,31}$/`) enforced on App-controlled broker assertions.
 */

import {
  Es256PublicJwk,
  MAX_CLOCK_SKEW_SECONDS,
  importEs256PublicKey,
  parseCompactJwtUnverified,
  signEs256CompactJwt,
  verifyEs256Signature,
} from '../foundation/delegation-jwt';
import {
  GATEWAY_ADMIN_HTTP_METHODS,
  GatewayAdminHttpMethod,
  RESERVED_APP_SLUGS,
  parseCanonicalRoutePattern,
} from '../foundation/manifest-validator';

export const BROKER_USER_PROOF_TYP = 'wb-broker-user-proof+jwt' as const;
export const BROKER_USER_PROOF_AUD = 'wb-core-broker' as const;
export const MAX_BROKER_USER_PROOF_TTL_SECONDS = 30;
export const BROKER_USER_PROOF_HEADER = 'X-WebbiOS-Broker-Proof';
export const BROKER_ASSERTION_HEADER = 'X-WebbiOS-Broker-Assertion';
export const BROKER_PROOF_REPLAY_PREFIX = '__wb_user_proof__:';

const APP_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const SCOPE_TOKEN_RE = /^[a-z][a-z0-9-]{1,31}\.[a-z0-9._-]{1,96}$/;
const CONTROL_OR_WHITESPACE_RE = /[\s\u0000-\u001f\u007f]/;
const ADMIN_METHOD_SET = new Set<string>(GATEWAY_ADMIN_HTTP_METHODS);

export interface BrokerUserProofHeader {
  alg: 'ES256';
  typ: typeof BROKER_USER_PROOF_TYP;
  kid: string;
}

export interface BrokerUserProofClaims {
  iss: string;
  aud: typeof BROKER_USER_PROOF_AUD;
  inst: string;
  caller: string;
  caller_epoch: number;
  target: string;
  target_method: GatewayAdminHttpMethod;
  target_route: string;
  auth_src: 'core-session-jwt';
  sub: string;
  sid: string;
  scope: string[];
  iat: number;
  exp: number;
  jti: string;
}

export interface MintBrokerUserProofOptions {
  issuer: string;
  instanceId: string;
  callerSlug: string;
  callerEpoch: number;
  targetSlug: string;
  targetMethod: GatewayAdminHttpMethod;
  targetRoutePattern: string;
  userId: string;
  sessionId: string;
  sessionExpiresAtIso: string;
  scopes: readonly string[];
  kid: string;
  privateKey: CryptoKey;
  activePublicKey?: CryptoKey;
  ttlSeconds?: number;
  nowMs?: number;
  jti?: string;
}

export type VerifyBrokerUserProofResult =
  | { ok: true; kid: string; claims: BrokerUserProofClaims; remainingSeconds: number }
  | { ok: false; status: 401 | 403; code: string; error: string };

export interface VerifyBrokerUserProofOptions {
  proofJwt: string;
  expectedIssuer: string;
  expectedInstanceId: string;
  expectedCallerSlug: string;
  expectedCallerEpoch: number;
  expectedTargetSlug: string;
  expectedMethod: GatewayAdminHttpMethod;
  expectedTargetRoutePattern: string;
  resolveCorePublicKey: (kid: string) => Promise<Es256PublicJwk | null>;
  nowMs?: number;
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message || err || '').toLowerCase();
  return msg.includes('unique') || msg.includes('primary key') || msg.includes('constraint');
}

export function buildIsolatedProofReplayKey(callerSlug: string): string {
  if (!APP_SLUG_RE.test(callerSlug) || RESERVED_APP_SLUGS.has(callerSlug)) {
    throw new Error(`Invalid callerSlug for proof replay namespace: "${callerSlug}"`);
  }
  return `${BROKER_PROOF_REPLAY_PREFIX}${callerSlug}`;
}

export async function mintBrokerUserProof(opts: MintBrokerUserProofOptions): Promise<{
  token: string;
  claims: BrokerUserProofClaims;
}> {
  if (!opts.issuer?.trim() || !opts.instanceId?.trim() || !opts.kid?.trim()) {
    throw new Error('Missing issuer, instanceId, or kid for broker user proof');
  }
  if (!APP_SLUG_RE.test(opts.callerSlug) || RESERVED_APP_SLUGS.has(opts.callerSlug)) {
    throw new Error(`Invalid callerSlug: "${opts.callerSlug}"`);
  }
  if (
    !APP_SLUG_RE.test(opts.targetSlug) ||
    opts.targetSlug === opts.callerSlug ||
    (opts.targetSlug !== 'core' && RESERVED_APP_SLUGS.has(opts.targetSlug))
  ) {
    throw new Error(`Invalid targetSlug: "${opts.targetSlug}"`);
  }
  if (!Number.isInteger(opts.callerEpoch) || opts.callerEpoch < 1) {
    throw new Error('callerEpoch must be an integer >= 1');
  }
  if (!ADMIN_METHOD_SET.has(opts.targetMethod)) {
    throw new Error(`Unsupported targetMethod: "${String(opts.targetMethod)}"`);
  }

  const routeRes = parseCanonicalRoutePattern(opts.targetRoutePattern);
  if (!routeRes.ok) {
    throw new Error(`Invalid canonical targetRoutePattern: ${(routeRes as { ok: false; error: string }).error}`);
  }
  const canonicalTargetRoute = (routeRes as { ok: true; canonicalPath: string }).canonicalPath;

  const userId = opts.userId.trim();
  const sessionId = opts.sessionId.trim();
  if (!userId || CONTROL_OR_WHITESPACE_RE.test(userId) || !sessionId || CONTROL_OR_WHITESPACE_RE.test(sessionId)) {
    throw new Error('Broker user proof requires valid non-empty userId and sessionId');
  }

  if (!Array.isArray(opts.scopes) || opts.scopes.length === 0) {
    throw new Error('Broker user proof requires at least one explicit scope');
  }
  const cleanScopes: string[] = [];
  for (const s of opts.scopes) {
    if (
      typeof s !== 'string' ||
      !SCOPE_TOKEN_RE.test(s) ||
      s.includes('*') ||
      !s.startsWith(`${opts.targetSlug}.`)
    ) {
      throw new Error(`Invalid, wildcard, or foreign scope "${String(s)}" for target "${opts.targetSlug}"`);
    }
    if (!cleanScopes.includes(s)) {
      cleanScopes.push(s);
    }
  }

  const nowMs = opts.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const sessionExpMs = Date.parse(opts.sessionExpiresAtIso);
  if (!Number.isFinite(sessionExpMs)) {
    throw new Error('Invalid sessionExpiresAtIso timestamp');
  }
  const remainingSessionSec = Math.floor((sessionExpMs - nowMs) / 1000);
  if (remainingSessionSec < 1) {
    throw new Error('Cannot mint broker user proof for an expired session');
  }

  const requestedTtl = opts.ttlSeconds ?? MAX_BROKER_USER_PROOF_TTL_SECONDS;
  if (!Number.isInteger(requestedTtl) || requestedTtl < 1 || requestedTtl > MAX_BROKER_USER_PROOF_TTL_SECONDS) {
    throw new Error(`Broker user proof TTL must be an integer between 1 and ${MAX_BROKER_USER_PROOF_TTL_SECONDS}s`);
  }

  const effectiveTtl = Math.min(requestedTtl, MAX_BROKER_USER_PROOF_TTL_SECONDS, remainingSessionSec);
  if (effectiveTtl < 1) {
    throw new Error('Remaining session lifetime insufficient for broker user proof');
  }

  const jti = opts.jti?.trim() || crypto.randomUUID();
  if (jti.length < 8 || CONTROL_OR_WHITESPACE_RE.test(jti)) {
    throw new Error('Invalid jti for broker user proof');
  }

  const header: BrokerUserProofHeader = {
    alg: 'ES256',
    typ: BROKER_USER_PROOF_TYP,
    kid: opts.kid,
  };

  const claims: BrokerUserProofClaims = {
    iss: opts.issuer,
    aud: BROKER_USER_PROOF_AUD,
    inst: opts.instanceId,
    caller: opts.callerSlug,
    caller_epoch: opts.callerEpoch,
    target: opts.targetSlug,
    target_method: opts.targetMethod,
    target_route: canonicalTargetRoute,
    auth_src: 'core-session-jwt',
    sub: userId,
    sid: sessionId,
    scope: cleanScopes,
    iat: nowSec,
    exp: nowSec + effectiveTtl,
    jti,
  };

  const token = await signEs256CompactJwt(
    header as unknown as Record<string, unknown>,
    claims as unknown as Record<string, unknown>,
    opts.privateKey
  );

  if (opts.activePublicKey) {
    const parsed = parseCompactJwtUnverified(token);
    if (!parsed || !(await verifyEs256Signature(parsed.signingInput, parsed.signatureBytes, opts.activePublicKey))) {
      throw new Error('Broker user proof failed cryptographic self-check against active Core public key');
    }
  }

  return { token, claims };
}

export async function verifyBrokerUserProof(
  opts: VerifyBrokerUserProofOptions
): Promise<VerifyBrokerUserProofResult> {
  const parsed = parseCompactJwtUnverified(opts.proofJwt);
  if (!parsed) {
    return { ok: false, status: 401, code: 'MALFORMED_USER_PROOF', error: 'Malformed broker user proof JWT' };
  }

  const { header, payload, signingInput, signatureBytes } = parsed;

  if (header.alg !== 'ES256') {
    return { ok: false, status: 401, code: 'INVALID_PROOF_ALG', error: 'Broker user proof must use ES256' };
  }
  if (header.typ !== BROKER_USER_PROOF_TYP) {
    return {
      ok: false,
      status: 401,
      code: 'INVALID_PROOF_TYP',
      error: 'Token type is not a valid Core-issued broker user proof',
    };
  }
  if (typeof header.kid !== 'string' || !header.kid.trim()) {
    return { ok: false, status: 401, code: 'MISSING_PROOF_KID', error: 'Broker user proof missing kid' };
  }

  const publicJwk = await opts.resolveCorePublicKey(header.kid);
  if (!publicJwk) {
    return {
      ok: false,
      status: 401,
      code: 'PROOF_KEY_UNTRUSTED_OR_REVOKED',
      error: 'Core signing key for user proof is untrusted or revoked',
    };
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await importEs256PublicKey(publicJwk);
  } catch {
    return { ok: false, status: 401, code: 'INVALID_PROOF_KEY', error: 'Failed to import Core public key' };
  }

  const validSig = await verifyEs256Signature(signingInput, signatureBytes, cryptoKey);
  if (!validSig) {
    return { ok: false, status: 401, code: 'INVALID_PROOF_SIGNATURE', error: 'Broker user proof signature invalid' };
  }

  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const iat = payload.iat;
  const exp = payload.exp;
  if (typeof iat !== 'number' || typeof exp !== 'number' || !Number.isFinite(iat) || !Number.isFinite(exp)) {
    return { ok: false, status: 401, code: 'INVALID_PROOF_TIMESTAMPS', error: 'Invalid proof iat/exp claims' };
  }
  if (exp <= iat || exp - iat > MAX_BROKER_USER_PROOF_TTL_SECONDS) {
    return {
      ok: false,
      status: 401,
      code: 'PROOF_TTL_EXCEEDED',
      error: `Broker user proof TTL exceeds ${MAX_BROKER_USER_PROOF_TTL_SECONDS}s maximum`,
    };
  }
  if (exp <= nowSec) {
    return { ok: false, status: 401, code: 'PROOF_EXPIRED', error: 'Broker user proof has expired' };
  }
  if (iat > nowSec + MAX_CLOCK_SKEW_SECONDS) {
    return { ok: false, status: 401, code: 'PROOF_NOT_YET_VALID', error: 'Broker user proof iat is in the future' };
  }

  if (payload.iss !== opts.expectedIssuer) {
    return { ok: false, status: 401, code: 'PROOF_ISSUER_MISMATCH', error: 'Broker user proof issuer mismatch' };
  }
  if (payload.aud !== BROKER_USER_PROOF_AUD) {
    return { ok: false, status: 401, code: 'PROOF_AUDIENCE_MISMATCH', error: 'Broker user proof audience mismatch' };
  }
  if (payload.inst !== opts.expectedInstanceId) {
    return { ok: false, status: 403, code: 'PROOF_INSTANCE_MISMATCH', error: 'Broker user proof instance mismatch' };
  }
  if (payload.caller !== opts.expectedCallerSlug) {
    return { ok: false, status: 403, code: 'PROOF_CALLER_MISMATCH', error: 'Broker user proof caller mismatch' };
  }
  if (
    typeof payload.caller_epoch !== 'number' ||
    !Number.isInteger(payload.caller_epoch) ||
    payload.caller_epoch !== opts.expectedCallerEpoch
  ) {
    return { ok: false, status: 403, code: 'PROOF_EPOCH_MISMATCH', error: 'Broker user proof caller_epoch is stale' };
  }
  if (payload.target !== opts.expectedTargetSlug) {
    return { ok: false, status: 403, code: 'PROOF_TARGET_MISMATCH', error: 'Broker user proof target mismatch' };
  }
  if (payload.target_method !== opts.expectedMethod) {
    return { ok: false, status: 403, code: 'PROOF_METHOD_MISMATCH', error: 'Broker user proof method mismatch' };
  }
  if (payload.target_route !== opts.expectedTargetRoutePattern) {
    return { ok: false, status: 403, code: 'PROOF_ROUTE_MISMATCH', error: 'Broker user proof route policy mismatch' };
  }
  if (payload.auth_src !== 'core-session-jwt') {
    return {
      ok: false,
      status: 403,
      code: 'PROOF_AUTH_SOURCE_FORBIDDEN',
      error: 'User delegation proof is strictly restricted to core-session-jwt',
    };
  }

  if (
    typeof payload.sub !== 'string' ||
    !payload.sub.trim() ||
    CONTROL_OR_WHITESPACE_RE.test(payload.sub) ||
    typeof payload.sid !== 'string' ||
    !payload.sid.trim() ||
    CONTROL_OR_WHITESPACE_RE.test(payload.sid)
  ) {
    return { ok: false, status: 401, code: 'INVALID_PROOF_SUBJECT', error: 'Broker user proof requires valid sub and sid' };
  }

  if (typeof payload.jti !== 'string' || payload.jti.trim().length < 8 || CONTROL_OR_WHITESPACE_RE.test(payload.jti)) {
    return { ok: false, status: 401, code: 'INVALID_PROOF_JTI', error: 'Broker user proof requires valid jti' };
  }

  if (!Array.isArray(payload.scope) || payload.scope.length === 0) {
    return { ok: false, status: 403, code: 'INVALID_PROOF_SCOPE', error: 'Broker user proof missing scopes' };
  }
  const cleanScopes: string[] = [];
  for (const s of payload.scope) {
    if (
      typeof s !== 'string' ||
      !SCOPE_TOKEN_RE.test(s) ||
      s.includes('*') ||
      !s.startsWith(`${opts.expectedTargetSlug}.`)
    ) {
      return {
        ok: false,
        status: 403,
        code: 'PROOF_SCOPE_NAMESPACE_VIOLATION',
        error: 'Broker user proof contains invalid, wildcard, or foreign scope',
      };
    }
    if (!cleanScopes.includes(s)) {
      cleanScopes.push(s);
    }
  }

  const claims: BrokerUserProofClaims = {
    iss: payload.iss,
    aud: BROKER_USER_PROOF_AUD,
    inst: payload.inst,
    caller: payload.caller,
    caller_epoch: opts.expectedCallerEpoch,
    target: opts.expectedTargetSlug,
    target_method: opts.expectedMethod,
    target_route: opts.expectedTargetRoutePattern,
    auth_src: 'core-session-jwt',
    sub: payload.sub,
    sid: payload.sid,
    scope: cleanScopes,
    iat,
    exp,
    jti: payload.jti,
  };

  return {
    ok: true,
    kid: header.kid,
    claims,
    remainingSeconds: exp - nowSec,
  };
}

/**
 * Atomically consume a Core-issued user delegation proof for a mutating Broker request BEFORE any side effect.
 * Uses `caller_service = "__wb_user_proof__:<callerSlug>"` in `wb_broker_jti_replay` (`PRIMARY KEY (caller_service, jti)`),
 * which is mathematically disjoint from App-controlled assertion `caller_service` values (`^[a-z][a-z0-9-]{1,31}$`).
 */
export async function consumeSingleUseBrokerProof(
  db: D1Database,
  params: {
    callerSlug: string;
    proofJti: string;
    targetSlug: string;
    method: GatewayAdminHttpMethod;
    pathHash: string;
    bodySha256: string;
    proofExpSec: number;
    nowMs?: number;
  }
): Promise<{ ok: true } | { ok: false; status: 409; code: 'PROOF_REPLAY_DETECTED'; error: string }> {
  const isolatedCallerKey = buildIsolatedProofReplayKey(params.callerSlug);
  const nowMs = params.nowMs ?? Date.now();
  const expiresAtIso = new Date(params.proofExpSec * 1000).toISOString();
  const createdAtIso = new Date(nowMs).toISOString();

  try {
    await db
      .prepare(
        `INSERT INTO wb_broker_jti_replay
          (caller_service, jti, target_slug, method, path_hash, body_sha256, expires_at, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
      )
      .bind(
        isolatedCallerKey,
        params.proofJti,
        params.targetSlug,
        params.method,
        params.pathHash,
        params.bodySha256,
        expiresAtIso,
        createdAtIso
      )
      .run();
    return { ok: true };
  } catch (err: unknown) {
    if (isUniqueConstraintError(err)) {
      return {
        ok: false,
        status: 409,
        code: 'PROOF_REPLAY_DETECTED',
        error: 'User delegation proof has already been consumed for a mutation',
      };
    }
    throw err;
  }
}
