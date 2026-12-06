/**
 * Canonical Delegation JWT (ES256) & Broker Client Assertion Cryptographic Primitives.
 *
 * Security invariants:
 * - Asymmetric ES256 (ECDSA P-256 + SHA-256) via Web Crypto API only (zero shared signing secrets).
 * - Delegation JWT max TTL = 60 seconds (strictly enforced on both mint and verify).
 * - Broker client assertion max TTL = 30 seconds (strictly enforced on both sign and verify).
 * - Fail-closed verification of alg, typ, kid, iss, aud, inst, caller_service, auth_ctx, sub, scope, epoch, iat, exp, jti.
 * - Real delegated identity only: rejects client-supplied subject headers and unverified principals.
 */

export const MAX_DELEGATION_TTL_SECONDS = 60;
export const MAX_BROKER_ASSERTION_TTL_SECONDS = 30;
export const MAX_CLOCK_SKEW_SECONDS = 5;

export const DELEGATION_JWT_TYP = 'wb-delegation+jwt';
export const BROKER_ASSERTION_TYP = 'wb-broker-assertion+jwt';

export type AuthContextType = 'user_delegated' | 'service_only' | 'anonymous_public';

export interface Es256PublicJwk extends JsonWebKey {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  d?: undefined;
}

export interface DelegationJwtHeader {
  alg: 'ES256';
  typ: typeof DELEGATION_JWT_TYP;
  kid: string;
}

export interface DelegationJwtClaims {
  iss: string;
  aud: string;
  inst: string;
  caller_service: string;
  auth_ctx: AuthContextType;
  sub: string | null;
  scope: string[];
  epoch: number;
  iat: number;
  exp: number;
  jti: string;
}

export interface BrokerAssertionHeader {
  alg: 'ES256';
  typ: typeof BROKER_ASSERTION_TYP;
  kid: string;
}

export interface BrokerAssertionClaims {
  iss: string;
  aud: 'wb-core-broker';
  inst: string;
  target: string;
  method: string;
  path_hash: string;
  body_sha256?: string;
  iat: number;
  exp: number;
  jti: string;
}

/**
 * Authoritative caller principal produced ONLY after Core Auth/RBAC verification.
 * Callers MUST NOT fabricate this from client headers or unverified JWT payloads.
 */
export interface VerifiedCorePrincipal {
  readonly verifiedBy: 'core-auth-middleware';
  readonly authCtx: AuthContextType;
  readonly sub: string | null;
  readonly callerService: string;
  readonly grantedScopes: readonly string[];
}

export const FORBIDDEN_CLIENT_SUBJECT_HEADERS = [
  'x-poc-subject',
  'x-user-id',
  'x-delegated-user',
  'x-auth-user',
  'x-actor-id',
  'x-webbios-user',
  'x-webbios-internal-token',
] as const;

const APP_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlDecode(input: string): Uint8Array {
  if (!input || !/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error('Invalid base64url encoding');
  }
  const padded = input + '='.repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function utf8Encode(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

export function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function sha256HexString(value: string): Promise<string> {
  return sha256HexBytes(utf8Encode(value));
}

export function validatePublicEs256Jwk(jwk: unknown): jwk is Es256PublicJwk {
  if (!jwk || typeof jwk !== 'object') return false;
  const candidate = jwk as Record<string, unknown>;
  if (candidate.kty !== 'EC' || candidate.crv !== 'P-256') return false;
  if (typeof candidate.x !== 'string' || !candidate.x.trim()) return false;
  if (typeof candidate.y !== 'string' || !candidate.y.trim()) return false;
  // Strictly forbid private key material in public JWK objects
  if ('d' in candidate && candidate.d !== undefined) return false;
  return true;
}

export async function generateEs256KeyPair(): Promise<{
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicJwk: Es256PublicJwk;
}> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  )) as CryptoKeyPair;

  const rawJwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  const publicJwk: Es256PublicJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: String(rawJwk.x || ''),
    y: String(rawJwk.y || ''),
  };
  if (!validatePublicEs256Jwk(publicJwk)) {
    throw new Error('Generated public key failed ES256 JWK validation');
  }
  return { privateKey: pair.privateKey, publicKey: pair.publicKey, publicJwk };
}

export async function importEs256PublicKey(jwk: Es256PublicJwk): Promise<CryptoKey> {
  if (!validatePublicEs256Jwk(jwk)) {
    throw new Error('Invalid or unsafe ES256 public JWK');
  }
  return crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  );
}

export async function importEs256PrivateKey(jwk: JsonWebKey): Promise<CryptoKey> {
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.d !== 'string' || !jwk.d) {
    throw new Error('Invalid ES256 private JWK');
  }
  return crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
}

export async function signEs256CompactJwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: CryptoKey
): Promise<string> {
  const encodedHeader = base64UrlEncode(utf8Encode(JSON.stringify(header)));
  const encodedPayload = base64UrlEncode(utf8Encode(JSON.stringify(payload)));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const sigBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    utf8Encode(signingInput) as BufferSource
  );
  const encodedSig = base64UrlEncode(new Uint8Array(sigBuf));
  return `${signingInput}.${encodedSig}`;
}

export function parseCompactJwtUnverified(token: string): {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: string;
  signatureBytes: Uint8Array;
} | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) return null;
  try {
    const header = JSON.parse(utf8Decode(base64UrlDecode(parts[0])));
    const payload = JSON.parse(utf8Decode(base64UrlDecode(parts[1])));
    const signatureBytes = base64UrlDecode(parts[2]);
    if (!header || typeof header !== 'object' || Array.isArray(header)) return null;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    return {
      header: header as Record<string, unknown>,
      payload: payload as Record<string, unknown>,
      signingInput: `${parts[0]}.${parts[1]}`,
      signatureBytes,
    };
  } catch {
    return null;
  }
}

export async function verifyEs256Signature(
  signingInput: string,
  signatureBytes: Uint8Array,
  publicKey: CryptoKey
): Promise<boolean> {
  try {
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      signatureBytes as BufferSource,
      utf8Encode(signingInput) as BufferSource
    );
  } catch {
    return false;
  }
}

/**
 * Reject requests attempting to inject spoofed client-supplied identity headers.
 */
export function assertNoUntrustedSubjectHeaders(headers: Headers | Record<string, string | undefined>): {
  ok: true;
} | {
  ok: false;
  header: string;
} {
  const entries: Array<[string, string | undefined]> =
    headers instanceof Headers
      ? Array.from(headers.entries())
      : Object.entries(headers);

  for (const [key, val] of entries) {
    const lower = key.toLowerCase();
    if (
      val !== undefined &&
      String(val).trim().length > 0 &&
      (FORBIDDEN_CLIENT_SUBJECT_HEADERS as readonly string[]).includes(lower)
    ) {
      return { ok: false, header: lower };
    }
  }
  return { ok: true };
}

export function createVerifiedUserPrincipal(params: {
  userId: string;
  grantedScopes: readonly string[];
  callerService?: string;
}): VerifiedCorePrincipal {
  const userId = String(params.userId || '').trim();
  if (!userId) {
    throw new Error('Verified user principal requires non-empty userId');
  }
  const callerService = String(params.callerService || 'core-gateway').trim();
  if (!callerService) {
    throw new Error('Verified user principal requires non-empty callerService');
  }
  return Object.freeze({
    verifiedBy: 'core-auth-middleware' as const,
    authCtx: 'user_delegated' as const,
    sub: userId,
    callerService,
    grantedScopes: Object.freeze([...params.grantedScopes]),
  });
}

export function createAnonymousPublicPrincipal(publicScopes: readonly string[]): VerifiedCorePrincipal {
  return Object.freeze({
    verifiedBy: 'core-auth-middleware' as const,
    authCtx: 'anonymous_public' as const,
    sub: null,
    callerService: 'core-gateway',
    grantedScopes: Object.freeze([...publicScopes]),
  });
}

export function createServiceOnlyPrincipal(
  callerAppSlug: string,
  grantedScopes: readonly string[]
): VerifiedCorePrincipal {
  if (!APP_SLUG_RE.test(callerAppSlug)) {
    throw new Error(`Invalid callerAppSlug for service_only principal: ${callerAppSlug}`);
  }
  return Object.freeze({
    verifiedBy: 'core-auth-middleware' as const,
    authCtx: 'service_only' as const,
    sub: null,
    callerService: callerAppSlug,
    grantedScopes: Object.freeze([...grantedScopes]),
  });
}

function validateScopesForTarget(
  scopes: readonly string[],
  targetSlug: string,
  authCtx: AuthContextType
): string[] {
  if (!APP_SLUG_RE.test(targetSlug)) {
    throw new Error(`Invalid targetSlug: ${targetSlug}`);
  }
  const prefix = authCtx === 'anonymous_public' ? `${targetSlug}.public.` : `${targetSlug}.`;
  const normalized: string[] = [];
  for (const s of scopes) {
    if (typeof s !== 'string' || !s.trim() || s.includes('*')) {
      throw new Error(`Invalid or wildcard scope rejected: ${String(s)}`);
    }
    if (!s.startsWith(prefix)) {
      throw new Error(`Scope "${s}" is outside required namespace "${prefix}"`);
    }
    if (!normalized.includes(s)) {
      normalized.push(s);
    }
  }
  if (normalized.length === 0) {
    throw new Error('Delegation token requires at least one explicit scope');
  }
  return normalized;
}

export interface MintDelegationOptions {
  principal: VerifiedCorePrincipal;
  issuer: string;
  instanceId: string;
  targetSlug: string;
  targetAudience: string;
  requestedScopes: readonly string[];
  revocationEpoch: number;
  kid: string;
  privateKey: CryptoKey;
  ttlSeconds?: number;
  nowSec?: number;
  jti?: string;
}

export async function mintDelegationJwt(opts: MintDelegationOptions): Promise<{
  token: string;
  claims: DelegationJwtClaims;
}> {
  if (!opts.principal || opts.principal.verifiedBy !== 'core-auth-middleware') {
    throw new Error('Refusing to mint delegation JWT without VerifiedCorePrincipal');
  }

  const ttl = opts.ttlSeconds ?? MAX_DELEGATION_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_DELEGATION_TTL_SECONDS) {
    throw new Error(`Delegation JWT TTL must be an integer between 1 and ${MAX_DELEGATION_TTL_SECONDS}s`);
  }

  if (!Number.isInteger(opts.revocationEpoch) || opts.revocationEpoch < 1) {
    throw new Error('revocationEpoch must be an integer >= 1');
  }

  if (!opts.issuer?.trim() || !opts.instanceId?.trim() || !opts.targetAudience?.trim() || !opts.kid?.trim()) {
    throw new Error('Missing required issuer, instanceId, targetAudience, or kid');
  }

  const { authCtx, sub, callerService, grantedScopes } = opts.principal;
  if (authCtx === 'user_delegated') {
    if (typeof sub !== 'string' || !sub.trim()) {
      throw new Error('user_delegated context requires non-empty sub');
    }
  } else {
    if (sub !== null) {
      throw new Error(`${authCtx} context requires sub === null`);
    }
    if (authCtx === 'anonymous_public' && callerService !== 'core-gateway') {
      throw new Error('anonymous_public context must originate from core-gateway');
    }
  }

  // Intersect requested scopes with principal's authoritative granted scopes (deny-by-default)
  const grantedSet = new Set(grantedScopes);
  const intersected = opts.requestedScopes.filter((s) => grantedSet.has(s));
  const validatedScopes = validateScopesForTarget(intersected, opts.targetSlug, authCtx);

  const iat = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const exp = iat + ttl;
  const jti = opts.jti?.trim() || crypto.randomUUID();

  const header: DelegationJwtHeader = {
    alg: 'ES256',
    typ: DELEGATION_JWT_TYP,
    kid: opts.kid,
  };

  const claims: DelegationJwtClaims = {
    iss: opts.issuer,
    aud: opts.targetAudience,
    inst: opts.instanceId,
    caller_service: callerService,
    auth_ctx: authCtx,
    sub,
    scope: validatedScopes,
    epoch: opts.revocationEpoch,
    iat,
    exp,
    jti,
  };

  const token = await signEs256CompactJwt(
    header as unknown as Record<string, unknown>,
    claims as unknown as Record<string, unknown>,
    opts.privateKey
  );

  return { token, claims };
}

export type DelegationVerifyResult =
  | { ok: true; kid: string; claims: DelegationJwtClaims }
  | { ok: false; code: string; error: string };

export interface VerifyDelegationOptions {
  token: string;
  expectedIssuer: string;
  expectedAudience: string;
  expectedInstanceId: string;
  expectedTargetSlug: string;
  minRevocationEpoch: number;
  resolvePublicKey: (kid: string) => Promise<Es256PublicJwk | null>;
  requiredScope?: string;
  nowSec?: number;
}

export async function verifyDelegationJwt(opts: VerifyDelegationOptions): Promise<DelegationVerifyResult> {
  const parsed = parseCompactJwtUnverified(opts.token);
  if (!parsed) {
    return { ok: false, code: 'MALFORMED_TOKEN', error: 'Malformed JWT structure' };
  }

  const { header, payload, signingInput, signatureBytes } = parsed;

  if (header.alg !== 'ES256') {
    return { ok: false, code: 'INVALID_ALG', error: 'Only ES256 algorithm is permitted' };
  }
  if (header.typ !== DELEGATION_JWT_TYP) {
    return { ok: false, code: 'INVALID_TYP', error: 'Invalid delegation token type' };
  }
  if (typeof header.kid !== 'string' || !header.kid.trim()) {
    return { ok: false, code: 'MISSING_KID', error: 'Missing signing key identifier (kid)' };
  }

  const publicJwk = await opts.resolvePublicKey(header.kid);
  if (!publicJwk) {
    return { ok: false, code: 'KEY_UNTRUSTED_OR_REVOKED', error: 'Signing key not active or revoked' };
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await importEs256PublicKey(publicJwk);
  } catch {
    return { ok: false, code: 'INVALID_PUBLIC_KEY', error: 'Failed to import ES256 public key' };
  }

  const validSig = await verifyEs256Signature(signingInput, signatureBytes, cryptoKey);
  if (!validSig) {
    return { ok: false, code: 'INVALID_SIGNATURE', error: 'Cryptographic signature verification failed' };
  }

  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const iat = payload.iat;
  const exp = payload.exp;

  if (typeof iat !== 'number' || typeof exp !== 'number' || !Number.isFinite(iat) || !Number.isFinite(exp)) {
    return { ok: false, code: 'INVALID_TIMESTAMPS', error: 'Missing or invalid iat/exp claims' };
  }
  if (exp <= iat || exp - iat > MAX_DELEGATION_TTL_SECONDS) {
    return { ok: false, code: 'TTL_EXCEEDED', error: `Delegation JWT TTL exceeds ${MAX_DELEGATION_TTL_SECONDS}s maximum` };
  }
  if (exp <= now) {
    return { ok: false, code: 'TOKEN_EXPIRED', error: 'Delegation JWT has expired' };
  }
  if (iat > now + MAX_CLOCK_SKEW_SECONDS) {
    return { ok: false, code: 'TOKEN_NOT_YET_VALID', error: 'Delegation JWT iat is in the future' };
  }

  if (payload.iss !== opts.expectedIssuer) {
    return { ok: false, code: 'ISSUER_MISMATCH', error: 'Issuer claim mismatch' };
  }
  if (payload.aud !== opts.expectedAudience) {
    return { ok: false, code: 'AUDIENCE_MISMATCH', error: 'Audience claim mismatch' };
  }
  if (payload.inst !== opts.expectedInstanceId) {
    return { ok: false, code: 'INSTANCE_MISMATCH', error: 'Instance claim mismatch' };
  }
  if (typeof payload.caller_service !== 'string' || !payload.caller_service.trim()) {
    return { ok: false, code: 'INVALID_CALLER_SERVICE', error: 'Missing caller_service claim' };
  }
  if (typeof payload.jti !== 'string' || !payload.jti.trim()) {
    return { ok: false, code: 'MISSING_JTI', error: 'Missing jti claim' };
  }

  const authCtx = payload.auth_ctx;
  if (authCtx !== 'user_delegated' && authCtx !== 'service_only' && authCtx !== 'anonymous_public') {
    return { ok: false, code: 'INVALID_AUTH_CTX', error: 'Invalid auth_ctx discriminator' };
  }

  if (authCtx === 'user_delegated') {
    if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
      return { ok: false, code: 'INVALID_SUB', error: 'user_delegated token requires non-empty string sub' };
    }
  } else {
    if (payload.sub !== null) {
      return { ok: false, code: 'INVALID_SUB', error: `${authCtx} token requires sub === null` };
    }
    if (authCtx === 'anonymous_public' && payload.caller_service !== 'core-gateway') {
      return { ok: false, code: 'INVALID_CALLER_SERVICE', error: 'anonymous_public must come from core-gateway' };
    }
  }

  if (typeof payload.epoch !== 'number' || !Number.isInteger(payload.epoch) || payload.epoch < 1) {
    return { ok: false, code: 'INVALID_EPOCH', error: 'Missing or invalid revocation epoch claim' };
  }
  if (payload.epoch < opts.minRevocationEpoch) {
    return { ok: false, code: 'STALE_EPOCH', error: 'Token revoked due to stale revocation epoch' };
  }

  if (!Array.isArray(payload.scope) || payload.scope.length === 0) {
    return { ok: false, code: 'INVALID_SCOPE', error: 'Missing or empty scope array' };
  }
  const requiredPrefix = authCtx === 'anonymous_public'
    ? `${opts.expectedTargetSlug}.public.`
    : `${opts.expectedTargetSlug}.`;

  for (const s of payload.scope) {
    if (typeof s !== 'string' || !s.startsWith(requiredPrefix) || s.includes('*')) {
      return { ok: false, code: 'SCOPE_NAMESPACE_VIOLATION', error: 'Scope violates target namespace policy' };
    }
  }

  if (opts.requiredScope && !payload.scope.includes(opts.requiredScope)) {
    return { ok: false, code: 'INSUFFICIENT_SCOPE', error: `Missing required scope: ${opts.requiredScope}` };
  }

  const claims: DelegationJwtClaims = {
    iss: payload.iss as string,
    aud: payload.aud as string,
    inst: payload.inst as string,
    caller_service: payload.caller_service as string,
    auth_ctx: authCtx,
    sub: payload.sub as string | null,
    scope: payload.scope as string[],
    epoch: payload.epoch,
    iat,
    exp,
    jti: payload.jti as string,
  };

  return { ok: true, kid: header.kid, claims };
}

export interface SignBrokerAssertionOptions {
  callerAppSlug: string;
  instanceId: string;
  targetAppSlug: string;
  method: string;
  path: string;
  bodyBytes?: Uint8Array;
  kid: string;
  privateKey: CryptoKey;
  ttlSeconds?: number;
  nowSec?: number;
  jti?: string;
}

export async function signBrokerClientAssertion(opts: SignBrokerAssertionOptions): Promise<{
  token: string;
  claims: BrokerAssertionClaims;
}> {
  if (!APP_SLUG_RE.test(opts.callerAppSlug) || !APP_SLUG_RE.test(opts.targetAppSlug)) {
    throw new Error('Invalid callerAppSlug or targetAppSlug');
  }
  const ttl = opts.ttlSeconds ?? MAX_BROKER_ASSERTION_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_BROKER_ASSERTION_TTL_SECONDS) {
    throw new Error(`Broker assertion TTL must be an integer between 1 and ${MAX_BROKER_ASSERTION_TTL_SECONDS}s`);
  }
  const method = opts.method.toUpperCase();
  const pathHash = await sha256HexString(opts.path);
  let bodySha256: string | undefined;
  if (MUTATING_METHODS.has(method)) {
    if (!opts.bodyBytes) {
      throw new Error(`Mutating broker assertion (${method}) requires bodyBytes for body_sha256 binding`);
    }
    bodySha256 = await sha256HexBytes(opts.bodyBytes);
  } else if (opts.bodyBytes) {
    bodySha256 = await sha256HexBytes(opts.bodyBytes);
  }

  const iat = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const exp = iat + ttl;
  const jti = opts.jti?.trim() || crypto.randomUUID();

  const header: BrokerAssertionHeader = {
    alg: 'ES256',
    typ: BROKER_ASSERTION_TYP,
    kid: opts.kid,
  };

  const claims: BrokerAssertionClaims = {
    iss: opts.callerAppSlug,
    aud: 'wb-core-broker',
    inst: opts.instanceId,
    target: opts.targetAppSlug,
    method,
    path_hash: pathHash,
    ...(bodySha256 ? { body_sha256: bodySha256 } : {}),
    iat,
    exp,
    jti,
  };

  const token = await signEs256CompactJwt(
    header as unknown as Record<string, unknown>,
    claims as unknown as Record<string, unknown>,
    opts.privateKey
  );

  return { token, claims };
}
