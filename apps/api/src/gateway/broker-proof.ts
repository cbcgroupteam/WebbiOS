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
  sha256HexString,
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
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const ADMIN_METHOD_SET = new Set<string>(GATEWAY_ADMIN_HTTP_METHODS);

export interface BrokerSourceGrantBinding {
  sourceMethod: GatewayAdminHttpMethod;
  sourceRoutePattern: string;
  sourceRequiredScopes: readonly string[];
  grantTarget: string;
  grantMethod: GatewayAdminHttpMethod;
  grantPath: string;
  grantScopes: readonly string[];
}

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
  src_method: GatewayAdminHttpMethod;
  src_route: string;
  grant_fp: string;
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
  sourceGrant: BrokerSourceGrantBinding;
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
  expectedSourceGrant?: BrokerSourceGrantBinding;
  resolveCorePublicKey: (kid: string) => Promise<Es256PublicJwk | null>;
  nowMs?: number;
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message || err || '').toLowerCase();
  return msg.includes('unique') || msg.includes('primary key') || msg.includes('constraint');
}

function normalizeUniqueSortedScopes(
  rawScopes: readonly string[],
  expectedPrefix: string,
  label: string
): string[] {
  if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
    throw new Error(`${label} requires at least one explicit scope`);
  }
  const unique = new Set<string>();
  for (const s of rawScopes) {
    if (
      typeof s !== 'string' ||
      !SCOPE_TOKEN_RE.test(s) ||
      s.includes('*') ||
      !s.startsWith(expectedPrefix)
    ) {
      throw new Error(`Invalid, wildcard, or foreign scope "${String(s)}" in ${label}`);
    }
    unique.add(s);
  }
  return Array.from(unique).sort();
}

/**
 * Compute deterministic 64-hex SHA-256 fingerprint binding the exact source admin route
 * (method, canonical path, sorted required scopes) and exact delegatedBrokerGrant
 * (target, method, canonical path, sorted grant scopes) for F-R9-01 fail-closed revalidation.
 */
export async function computeBrokerGrantFingerprint(
  callerSlug: string,
  binding: BrokerSourceGrantBinding
): Promise<{ canonicalSourceRoute: string; canonicalGrantPath: string; fingerprint: string }> {
  if (!APP_SLUG_RE.test(callerSlug) || RESERVED_APP_SLUGS.has(callerSlug)) {
    throw new Error(`Invalid callerSlug for grant fingerprint: "${callerSlug}"`);
  }
  if (!binding || typeof binding !== 'object') {
    throw new Error('Broker sourceGrant binding is required');
  }
  if (!ADMIN_METHOD_SET.has(binding.sourceMethod)) {
    throw new Error(`Unsupported sourceMethod: "${String(binding.sourceMethod)}"`);
  }
  const srcRouteRes = parseCanonicalRoutePattern(binding.sourceRoutePattern);
  if (!srcRouteRes.ok) {
    throw new Error(`Invalid canonical sourceRoutePattern: ${(srcRouteRes as { ok: false; error: string }).error}`);
  }
  const canonicalSourceRoute = (srcRouteRes as { ok: true; canonicalPath: string }).canonicalPath;

  if (
    !APP_SLUG_RE.test(binding.grantTarget) ||
    binding.grantTarget === callerSlug ||
    (binding.grantTarget !== 'core' && RESERVED_APP_SLUGS.has(binding.grantTarget))
  ) {
    throw new Error(`Invalid grantTarget: "${String(binding.grantTarget)}"`);
  }
  if (!ADMIN_METHOD_SET.has(binding.grantMethod)) {
    throw new Error(`Unsupported grantMethod: "${String(binding.grantMethod)}"`);
  }
  const grantRouteRes = parseCanonicalRoutePattern(binding.grantPath);
  if (!grantRouteRes.ok) {
    throw new Error(`Invalid canonical grantPath: ${(grantRouteRes as { ok: false; error: string }).error}`);
  }
  const canonicalGrantPath = (grantRouteRes as { ok: true; canonicalPath: string }).canonicalPath;

  const sortedSrcScopes = normalizeUniqueSortedScopes(
    binding.sourceRequiredScopes,
    `${callerSlug}.`,
    'sourceRequiredScopes'
  );
  const sortedGrantScopes = normalizeUniqueSortedScopes(
    binding.grantScopes,
    `${binding.grantTarget}.`,
    'grantScopes'
  );

  const canonicalPayload = JSON.stringify({
    v: 1,
    src_method: binding.sourceMethod,
    src_route: canonicalSourceRoute,
    src_scopes: sortedSrcScopes,
    grant_target: binding.grantTarget,
    grant_method: binding.grantMethod,
    grant_route: canonicalGrantPath,
    grant_scopes: sortedGrantScopes,
  });

  const fingerprint = await sha256HexString(canonicalPayload);
  return { canonicalSourceRoute, canonicalGrantPath, fingerprint };
}

export function constantTimeEqualAscii(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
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

  // F-R9-01: Mandatory canonical source admin route & exact grant fingerprint binding (no optional bypass)
  if (!opts.sourceGrant) {
    throw new Error('Broker user proof requires mandatory sourceGrant binding (F-R9-01)');
  }
  const fpRes = await computeBrokerGrantFingerprint(opts.callerSlug, opts.sourceGrant);
  if (
    opts.sourceGrant.grantTarget !== opts.targetSlug ||
    opts.sourceGrant.grantMethod !== opts.targetMethod ||
    fpRes.canonicalGrantPath !== canonicalTargetRoute
  ) {
    throw new Error('Broker user proof sourceGrant does not match targetSlug/targetMethod/targetRoutePattern');
  }

  const userId = opts.userId.trim();
  const sessionId = opts.sessionId.trim();
  if (!userId || CONTROL_OR_WHITESPACE_RE.test(userId) || !sessionId || CONTROL_OR_WHITESPACE_RE.test(sessionId)) {
    throw new Error('Broker user proof requires valid non-empty userId and sessionId');
  }

  if (!Array.isArray(opts.scopes) || opts.scopes.length === 0) {
    throw new Error('Broker user proof requires at least one explicit scope');
  }
  const grantScopeSet = new Set(opts.sourceGrant.grantScopes);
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
    if (!grantScopeSet.has(s)) {
      throw new Error(`Proof scope "${s}" is not authorized by sourceGrant.grantScopes`);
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
    src_method: opts.sourceGrant.sourceMethod,
    src_route: fpRes.canonicalSourceRoute,
    grant_fp: fpRes.fingerprint,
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

  // F-R9-01: Mandatory source admin route & grant fingerprint claims (fail-closed by default; zero optional bypass)
  if (typeof payload.src_method !== 'string' || !ADMIN_METHOD_SET.has(payload.src_method)) {
    return {
      ok: false,
      status: 403,
      code: 'PROOF_MISSING_SOURCE_BINDING',
      error: 'Broker user proof missing or invalid canonical src_method binding',
    };
  }
  const verifiedSrcMethod = payload.src_method as GatewayAdminHttpMethod;
  if (typeof payload.src_route !== 'string' || !payload.src_route.trim()) {
    return {
      ok: false,
      status: 403,
      code: 'PROOF_MISSING_SOURCE_BINDING',
      error: 'Broker user proof missing canonical src_route binding',
    };
  }
  const parsedSrcRoute = parseCanonicalRoutePattern(payload.src_route);
  if (!parsedSrcRoute.ok || (parsedSrcRoute as { ok: true; canonicalPath: string }).canonicalPath !== payload.src_route) {
    return {
      ok: false,
      status: 403,
      code: 'PROOF_MISSING_SOURCE_BINDING',
      error: 'Broker user proof src_route is not canonical',
    };
  }
  const verifiedSrcRoute = (parsedSrcRoute as { ok: true; canonicalPath: string }).canonicalPath;

  if (typeof payload.grant_fp !== 'string' || !SHA256_HEX_RE.test(payload.grant_fp)) {
    return {
      ok: false,
      status: 403,
      code: 'PROOF_MISSING_SOURCE_BINDING',
      error: 'Broker user proof missing or malformed grant_fp fingerprint',
    };
  }
  const verifiedGrantFp = payload.grant_fp;

  if (opts.expectedSourceGrant) {
    let expectedFp: { canonicalSourceRoute: string; canonicalGrantPath: string; fingerprint: string };
    try {
      expectedFp = await computeBrokerGrantFingerprint(opts.expectedCallerSlug, opts.expectedSourceGrant);
    } catch {
      return {
        ok: false,
        status: 403,
        code: 'PROOF_SOURCE_GRANT_MISMATCH',
        error: 'Expected source grant policy is invalid',
      };
    }
    if (
      verifiedSrcMethod !== opts.expectedSourceGrant.sourceMethod ||
      verifiedSrcRoute !== expectedFp.canonicalSourceRoute ||
      !constantTimeEqualAscii(verifiedGrantFp, expectedFp.fingerprint)
    ) {
      return {
        ok: false,
        status: 403,
        code: 'PROOF_SOURCE_GRANT_MISMATCH',
        error: 'Broker user proof source route or grant fingerprint does not match current policy',
      };
    }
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
    src_method: verifiedSrcMethod,
    src_route: verifiedSrcRoute,
    grant_fp: verifiedGrantFp,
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
