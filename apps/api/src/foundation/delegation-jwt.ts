/**
 * Canonical Delegation JWT (ES256) & Broker Client Assertion Cryptographic Primitives.
 *
 * Security invariants:
 * - Asymmetric ES256 (ECDSA P-256 + SHA-256) via Web Crypto API only (zero shared signing secrets).
 * - Delegation JWT max TTL = 60 seconds (strictly enforced on both mint and verify).
 * - Broker client assertion max TTL = 30 seconds (strictly enforced on both sign and verify).
 * - Fail-closed verification of alg, typ, kid, iss, aud, inst, caller_service, auth_ctx, sub, scope, epoch, iat, exp, jti.
 * - VerifiedCorePrincipal uses a module-private WeakMap + non-exported Symbol brand so plain objects
 *   or copied marker properties cannot mint delegation tokens. (Note: in-process branding defends against
 *   accidental or forged plain objects inside the worker; it does NOT substitute for real Core Auth/RBAC
 *   middleware verification at the Gateway boundary.)
 * - Explicit supported HTTP method allowlist and unified canonical request target (pathname + query string)
 *   shared across broker assertion signing and verification.
 */

export const MAX_DELEGATION_TTL_SECONDS = 60;
export const MAX_BROKER_ASSERTION_TTL_SECONDS = 30;
export const MAX_CLOCK_SKEW_SECONDS = 5;

export const DELEGATION_JWT_TYP = 'wb-delegation+jwt';
export const BROKER_ASSERTION_TYP = 'wb-broker-assertion+jwt';

export type AuthContextType = 'user_delegated' | 'service_only' | 'anonymous_public';
export type PrincipalAuthSource =
  | 'core-session-jwt'
  | 'core-api-key'
  | 'core-public-route'
  | 'core-broker-assertion';

export const SUPPORTED_BROKER_HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type SupportedBrokerHttpMethod = (typeof SUPPORTED_BROKER_HTTP_METHODS)[number];

export const MUTATING_BROKER_HTTP_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;
const SUPPORTED_METHOD_SET = new Set<string>(SUPPORTED_BROKER_HTTP_METHODS);
const MUTATING_METHOD_SET = new Set<string>(MUTATING_BROKER_HTTP_METHODS);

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
  method: SupportedBrokerHttpMethod;
  path_hash: string;
  body_sha256?: string;
  iat: number;
  exp: number;
  jti: string;
}

// Module-private unforgeable branding state (never exported)
const VERIFIED_PRINCIPAL_BRAND: unique symbol = Symbol('webbios.verifiedCorePrincipal');

interface InternalPrincipalRecord {
  readonly source: PrincipalAuthSource;
  readonly authCtx: AuthContextType;
  readonly sub: string | null;
  readonly callerService: string;
  readonly grantedScopes: readonly string[];
  readonly authenticatedAtSec: number;
}

const VERIFIED_PRINCIPALS = new WeakMap<VerifiedCorePrincipal, InternalPrincipalRecord>();

/**
 * Opaque handle for an authoritative caller principal created exclusively via factory helpers
 * after Core Auth/RBAC verification. Plain objects or cloned objects with fake markers are rejected.
 */
export interface VerifiedCorePrincipal {
  readonly [VERIFIED_PRINCIPAL_BRAND]: true;
  readonly source: PrincipalAuthSource;
  readonly authCtx: AuthContextType;
  readonly sub: string | null;
  readonly callerService: string;
  readonly grantedScopes: readonly string[];
  readonly authenticatedAtSec: number;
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
const SCOPE_TOKEN_RE = /^[a-z][a-z0-9-]{1,31}\.[a-z0-9._-]{1,96}$/;
const CONTROL_OR_WHITESPACE_RE = /[\s\u0000-\u001f\u007f]/;
const ENCODED_PATH_AMBIGUITY_RE = /%(?:2f|5c|2e|00)/i;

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

export function isSupportedBrokerMethod(method: unknown): method is SupportedBrokerHttpMethod {
  if (typeof method !== 'string') return false;
  return SUPPORTED_METHOD_SET.has(method.toUpperCase());
}

export function normalizeSupportedBrokerMethod(
  method: unknown
): { ok: true; method: SupportedBrokerHttpMethod; isMutation: boolean } | { ok: false; error: string } {
  if (typeof method !== 'string' || !method.trim()) {
    return { ok: false, error: 'HTTP method is required' };
  }
  const upper = method.trim().toUpperCase();
  if (!SUPPORTED_METHOD_SET.has(upper)) {
    return {
      ok: false,
      error: `Unsupported HTTP method "${upper}" (allowed: ${SUPPORTED_BROKER_HTTP_METHODS.join(', ')})`,
    };
  }
  return {
    ok: true,
    method: upper as SupportedBrokerHttpMethod,
    isMutation: MUTATING_METHOD_SET.has(upper),
  };
}

/**
 * Canonicalize an origin-form HTTP request target (pathname + optional query string) identically
 * for both broker assertion signing and verification.
 *
 * Rejects:
 * - non-origin-form paths (missing leading "/", full URLs, protocol-relative "//")
 * - fragments ("#"), backslashes ("\"), control chars or whitespace
 * - path traversal / dot segments ("/./", "/../", trailing "/.", "/..") or encoded slash/dot ambiguity
 * - ambiguous dual query specifications (query present in both `path` and `query` parameter)
 * - bare trailing "?" with empty query string
 */
export function canonicalizeBrokerRequestTarget(
  rawPath: unknown,
  rawQuery?: unknown
): { ok: true; canonicalTarget: string; pathname: string; queryString: string } | { ok: false; code: string; error: string } {
  if (typeof rawPath !== 'string' || !rawPath) {
    return { ok: false, code: 'INVALID_REQUEST_TARGET', error: 'Request target path must be a non-empty string' };
  }
  if (CONTROL_OR_WHITESPACE_RE.test(rawPath)) {
    return { ok: false, code: 'INVALID_REQUEST_TARGET', error: 'Request target path must not contain whitespace or control characters' };
  }
  if (rawPath.includes('#')) {
    return { ok: false, code: 'AMBIGUOUS_REQUEST_TARGET', error: 'Request target must not contain URL fragment (#)' };
  }
  if (rawPath.includes('\\')) {
    return { ok: false, code: 'AMBIGUOUS_REQUEST_TARGET', error: 'Request target must not contain backslashes' };
  }
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) {
    return { ok: false, code: 'INVALID_REQUEST_TARGET', error: 'Request target must be an origin-form path starting with a single "/"' };
  }

  const qIdx = rawPath.indexOf('?');
  let pathname = qIdx === -1 ? rawPath : rawPath.slice(0, qIdx);
  let inlineQuery: string | null = qIdx === -1 ? null : rawPath.slice(qIdx + 1);

  if (inlineQuery !== null && inlineQuery.includes('?')) {
    return { ok: false, code: 'AMBIGUOUS_REQUEST_TARGET', error: 'Request target contains ambiguous nested "?" delimiter' };
  }
  if (inlineQuery === '') {
    return { ok: false, code: 'AMBIGUOUS_REQUEST_TARGET', error: 'Request target must not end with an empty "?" delimiter' };
  }

  let separateQuery: string | null = null;
  if (rawQuery !== undefined && rawQuery !== null && rawQuery !== '') {
    if (typeof rawQuery !== 'string') {
      return { ok: false, code: 'INVALID_REQUEST_TARGET', error: 'Query string parameter must be a string' };
    }
    if (CONTROL_OR_WHITESPACE_RE.test(rawQuery) || rawQuery.includes('#') || rawQuery.includes('\\')) {
      return { ok: false, code: 'INVALID_REQUEST_TARGET', error: 'Query string contains forbidden characters' };
    }
    const stripped = rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery;
    if (!stripped || stripped.includes('?')) {
      return { ok: false, code: 'AMBIGUOUS_REQUEST_TARGET', error: 'Malformed or ambiguous query string parameter' };
    }
    separateQuery = stripped;
  }

  if (inlineQuery !== null && separateQuery !== null) {
    return {
      ok: false,
      code: 'AMBIGUOUS_REQUEST_TARGET',
      error: 'Ambiguous request target: query string specified in both path and query argument',
    };
  }

  if (pathname.includes('//') || ENCODED_PATH_AMBIGUITY_RE.test(pathname)) {
    return {
      ok: false,
      code: 'AMBIGUOUS_REQUEST_TARGET',
      error: 'Request pathname contains ambiguous double slashes or encoded path delimiters/dots',
    };
  }

  const segments = pathname.split('/');
  for (const seg of segments) {
    if (seg === '.' || seg === '..') {
      return { ok: false, code: 'AMBIGUOUS_REQUEST_TARGET', error: 'Request pathname must not contain dot segments (. or ..)' };
    }
  }

  const queryString = inlineQuery ?? separateQuery ?? '';
  const canonicalTarget = queryString ? `${pathname}?${queryString}` : pathname;
  return { ok: true, canonicalTarget, pathname, queryString };
}

export function validatePublicEs256Jwk(jwk: unknown): jwk is Es256PublicJwk {
  if (!jwk || typeof jwk !== 'object') return false;
  const candidate = jwk as Record<string, unknown>;
  if (candidate.kty !== 'EC' || candidate.crv !== 'P-256') return false;
  if (typeof candidate.x !== 'string' || !candidate.x.trim()) return false;
  if (typeof candidate.y !== 'string' || !candidate.y.trim()) return false;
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

function validatePrincipalScopes(scopes: readonly string[], authCtx: AuthContextType): readonly string[] {
  if (!Array.isArray(scopes) || scopes.length === 0) {
    throw new Error('VerifiedCorePrincipal requires at least one explicit non-empty scope');
  }
  const clean: string[] = [];
  for (const s of scopes) {
    if (typeof s !== 'string' || !SCOPE_TOKEN_RE.test(s) || s.includes('*')) {
      throw new Error(`Invalid or wildcard scope in principal: "${String(s)}"`);
    }
    if (authCtx === 'anonymous_public') {
      const firstDot = s.indexOf('.');
      if (!s.slice(firstDot).startsWith('.public.')) {
        throw new Error(`anonymous_public principal may only carry *.public.* scopes (got "${s}")`);
      }
    }
    if (!clean.includes(s)) {
      clean.push(s);
    }
  }
  return Object.freeze(clean);
}

function sealVerifiedPrincipal(record: InternalPrincipalRecord): VerifiedCorePrincipal {
  const handle: VerifiedCorePrincipal = Object.freeze({
    [VERIFIED_PRINCIPAL_BRAND]: true as const,
    source: record.source,
    authCtx: record.authCtx,
    sub: record.sub,
    callerService: record.callerService,
    grantedScopes: record.grantedScopes,
    authenticatedAtSec: record.authenticatedAtSec,
  });
  VERIFIED_PRINCIPALS.set(handle, Object.freeze(record));
  return handle;
}

export function isVerifiedCorePrincipal(candidate: unknown): candidate is VerifiedCorePrincipal {
  if (!candidate || typeof candidate !== 'object') return false;
  const typed = candidate as VerifiedCorePrincipal;
  return typed[VERIFIED_PRINCIPAL_BRAND] === true && VERIFIED_PRINCIPALS.has(typed);
}

export function createVerifiedUserPrincipal(params: {
  userId: string;
  grantedScopes: readonly string[];
  source?: 'core-session-jwt' | 'core-api-key';
  callerService?: string;
  authenticatedAtSec?: number;
}): VerifiedCorePrincipal {
  const userId = String(params.userId || '').trim();
  if (!userId || CONTROL_OR_WHITESPACE_RE.test(userId)) {
    throw new Error('Verified user principal requires a valid non-empty userId without whitespace');
  }
  const callerService = String(params.callerService || 'core-gateway').trim();
  if (callerService !== 'core-gateway' && !APP_SLUG_RE.test(callerService)) {
    throw new Error(`Invalid callerService for user principal: "${callerService}"`);
  }
  const source: PrincipalAuthSource = params.source ?? 'core-session-jwt';
  if (source !== 'core-session-jwt' && source !== 'core-api-key') {
    throw new Error(`Invalid auth source for user_delegated principal: "${String(source)}"`);
  }
  const grantedScopes = validatePrincipalScopes(params.grantedScopes, 'user_delegated');
  const authenticatedAtSec = params.authenticatedAtSec ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(authenticatedAtSec) || authenticatedAtSec <= 0) {
    throw new Error('authenticatedAtSec must be a positive integer epoch timestamp');
  }
  return sealVerifiedPrincipal({
    source,
    authCtx: 'user_delegated',
    sub: userId,
    callerService,
    grantedScopes,
    authenticatedAtSec,
  });
}

export function createAnonymousPublicPrincipal(
  publicScopes: readonly string[],
  authenticatedAtSec: number = Math.floor(Date.now() / 1000)
): VerifiedCorePrincipal {
  const grantedScopes = validatePrincipalScopes(publicScopes, 'anonymous_public');
  if (!Number.isInteger(authenticatedAtSec) || authenticatedAtSec <= 0) {
    throw new Error('authenticatedAtSec must be a positive integer epoch timestamp');
  }
  return sealVerifiedPrincipal({
    source: 'core-public-route',
    authCtx: 'anonymous_public',
    sub: null,
    callerService: 'core-gateway',
    grantedScopes,
    authenticatedAtSec,
  });
}

export function createServiceOnlyPrincipal(
  callerAppSlug: string,
  grantedScopes: readonly string[],
  authenticatedAtSec: number = Math.floor(Date.now() / 1000)
): VerifiedCorePrincipal {
  if (!APP_SLUG_RE.test(callerAppSlug)) {
    throw new Error(`Invalid callerAppSlug for service_only principal: ${callerAppSlug}`);
  }
  const validatedScopes = validatePrincipalScopes(grantedScopes, 'service_only');
  if (!Number.isInteger(authenticatedAtSec) || authenticatedAtSec <= 0) {
    throw new Error('authenticatedAtSec must be a positive integer epoch timestamp');
  }
  return sealVerifiedPrincipal({
    source: 'core-broker-assertion',
    authCtx: 'service_only',
    sub: null,
    callerService: callerAppSlug,
    grantedScopes: validatedScopes,
    authenticatedAtSec,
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
    if (typeof s !== 'string' || !SCOPE_TOKEN_RE.test(s) || s.includes('*')) {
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
  // Read authoritative state exclusively from module-private WeakMap (plain/cloned objects rejected)
  if (!isVerifiedCorePrincipal(opts.principal)) {
    throw new Error('Refusing to mint delegation JWT: principal is not a sealed VerifiedCorePrincipal');
  }
  const internal = VERIFIED_PRINCIPALS.get(opts.principal);
  if (!internal) {
    throw new Error('Refusing to mint delegation JWT: unverified principal handle');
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

  const { authCtx, sub, callerService, grantedScopes, source } = internal;
  if (authCtx === 'user_delegated') {
    if (source !== 'core-session-jwt' && source !== 'core-api-key') {
      throw new Error('user_delegated context requires core-session-jwt or core-api-key source');
    }
    if (typeof sub !== 'string' || !sub.trim()) {
      throw new Error('user_delegated context requires non-empty sub');
    }
  } else if (authCtx === 'anonymous_public') {
    if (source !== 'core-public-route' || sub !== null || callerService !== 'core-gateway') {
      throw new Error('anonymous_public context requires core-public-route source, sub === null, and core-gateway caller');
    }
  } else if (authCtx === 'service_only') {
    if (source !== 'core-broker-assertion' || sub !== null || !APP_SLUG_RE.test(callerService)) {
      throw new Error('service_only context requires core-broker-assertion source, sub === null, and valid app caller');
    }
  } else {
    throw new Error('Unsupported auth_ctx in principal');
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
    if (typeof s !== 'string' || !SCOPE_TOKEN_RE.test(s) || !s.startsWith(requiredPrefix) || s.includes('*')) {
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
  query?: string;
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
  canonicalTarget: string;
}> {
  if (!APP_SLUG_RE.test(opts.callerAppSlug) || !APP_SLUG_RE.test(opts.targetAppSlug)) {
    throw new Error('Invalid callerAppSlug or targetAppSlug');
  }
  const ttl = opts.ttlSeconds ?? MAX_BROKER_ASSERTION_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_BROKER_ASSERTION_TTL_SECONDS) {
    throw new Error(`Broker assertion TTL must be an integer between 1 and ${MAX_BROKER_ASSERTION_TTL_SECONDS}s`);
  }

  const methodCheck = normalizeSupportedBrokerMethod(opts.method);
  if (!methodCheck.ok) {
    throw new Error((methodCheck as { ok: false; error: string }).error);
  }
  const { method, isMutation } = methodCheck as {
    ok: true;
    method: SupportedBrokerHttpMethod;
    isMutation: boolean;
  };

  const targetCheck = canonicalizeBrokerRequestTarget(opts.path, opts.query);
  if (!targetCheck.ok) {
    throw new Error((targetCheck as { ok: false; code: string; error: string }).error);
  }
  const { canonicalTarget } = targetCheck as {
    ok: true;
    canonicalTarget: string;
    pathname: string;
    queryString: string;
  };

  const pathHash = await sha256HexString(canonicalTarget);
  let bodySha256: string | undefined;
  if (isMutation) {
    // Always bind body_sha256 for mutations (including empty body as sha256(""))
    const effectiveBytes = opts.bodyBytes ?? new Uint8Array(0);
    bodySha256 = await sha256HexBytes(effectiveBytes);
  } else if (opts.bodyBytes && opts.bodyBytes.byteLength > 0) {
    throw new Error(`Safe read method (${method}) must not include a request body`);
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

  return { token, claims, canonicalTarget };
}
