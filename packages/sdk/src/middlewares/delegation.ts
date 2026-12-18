/**
 * DB-Independent ES256 Delegation Verification & Scoped Authorization Middleware (@webbios/sdk/server).
 *
 * Designed for isolated App Workers consuming Core Gateway / Core Broker traffic via
 * `X-WebbiOS-Delegation` (`wb-delegation+jwt`, ES256, TTL <= 60s) WITHOUT shared Core D1
 * tables (`wb_*`) and WITHOUT Core `JWT_SECRET`.
 *
 * Security invariants:
 * - Strict OFFICIAL claim verification: alg=ES256, typ=wb-delegation+jwt, kid, iss, aud, inst,
 *   caller_service, auth_ctx (user_delegated | service_only | anonymous_public), sub, scope,
 *   epoch, iat, exp (TTL <= 60s, clock skew <= 5s), jti.
 * - Rejects unverified client-spoofed identity headers and JWT key-injection headers (jku/jwk/x5u/x5c).
 * - Trusted configured HTTPS JWKS endpoint ONLY: no redirects (`redirect: 'manual'`), no token-selected
 *   URLs, bounded fetch timeout & response bytes, bounded cache TTL <= 30s, rate-limited single-flight
 *   refresh on unknown `kid`, strict public-only ES256 JWK validation (rejects private key parameter `d`).
 * - Authoritative `minRevocationEpoch` MUST be supplied via configured trusted source; fails closed
 *   when unconfigured/unavailable or when `claims.epoch < minRevocationEpoch`.
 *   NOTE: Epoch comparison enforces the configured authoritative floor only and does NOT claim live
 *   real-time cross-isolate session/key revocation.
 * - Strict isolation from legacy HS256 / shared-D1 middleware: never downgrades to `authMiddleware`
 *   or `checkPermission`; `requireDelegatedScopes` enforces ALL required scopes with zero `owner`
 *   or `*` wildcard bypass and explicit `auth_ctx` enforcement (denies `anonymous_public` by default).
 */

import { Context, MiddlewareHandler, Next } from 'hono';

export const DELEGATION_HEADER_NAME = 'X-WebbiOS-Delegation';
export const INSTANCE_HEADER_NAME = 'X-WebbiOS-Instance';
export const DELEGATION_JWT_TYP = 'wb-delegation+jwt' as const;
export const MAX_DELEGATION_TTL_SECONDS = 60;
export const MAX_CLOCK_SKEW_SECONDS = 5;
export const MAX_JWKS_CACHE_TTL_MS = 30_000;
export const DEFAULT_JWKS_CACHE_TTL_MS = 30_000;
export const DEFAULT_JWKS_TIMEOUT_MS = 3_000;
export const MAX_JWKS_TIMEOUT_MS = 5_000;
export const MIN_JWKS_TIMEOUT_MS = 250;
export const DEFAULT_JWKS_MAX_BYTES = 32 * 1024; // 32 KiB
export const MAX_JWKS_ALLOWED_BYTES = 64 * 1024; // 64 KiB
export const DEFAULT_UNKNOWN_KID_COOLDOWN_MS = 5_000;
export const DELEGATION_CONTEXT_KEY = 'delegation';

export type DelegationAuthContext = 'user_delegated' | 'service_only' | 'anonymous_public';

export interface Es256PublicJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  d?: undefined;
}

export interface VerifiedDelegationClaims {
  readonly iss: string;
  readonly aud: string;
  readonly inst: string;
  readonly caller_service: string;
  readonly auth_ctx: DelegationAuthContext;
  readonly sub: string | null;
  readonly scope: readonly string[];
  readonly epoch: number;
  readonly iat: number;
  readonly exp: number;
  readonly jti: string;
}

const DELEGATION_BRAND: unique symbol = Symbol('webbios.sdk.verifiedDelegationContext');

export interface VerifiedDelegationContext {
  readonly [DELEGATION_BRAND]: true;
  readonly kid: string;
  readonly issuer: string;
  readonly audience: string;
  readonly instanceId: string;
  readonly callerService: string;
  readonly authCtx: DelegationAuthContext;
  readonly sub: string | null;
  readonly scopes: readonly string[];
  readonly epoch: number;
  readonly iat: number;
  readonly exp: number;
  readonly jti: string;
  readonly claims: VerifiedDelegationClaims;
}

interface SealedDelegationRecord {
  readonly context: VerifiedDelegationContext;
  readonly nowMs: () => number;
}

const SEALED_DELEGATION_CONTEXTS = new WeakMap<VerifiedDelegationContext, SealedDelegationRecord>();

export interface JwksResolverOptions {
  /** Strictly configured trusted Core JWKS HTTPS URL (never token-selected). */
  jwksUrl: string;
  /** Bounded cache TTL in milliseconds (strictly 1..30000ms; default 30000ms). */
  cacheTtlMs?: number;
  /** Fetch timeout in milliseconds (clamped 250..5000ms; default 3000ms). */
  timeoutMs?: number;
  /** Maximum actual streamed JWKS response bytes (clamped 1024..65536; default 32768). */
  maxResponseBytes?: number;
  /** Minimum cooldown between forced refreshes triggered by an unknown `kid` (default 5000ms). */
  unknownKidRefreshCooldownMs?: number;
  /** Optional injectable fetch implementation for isolated testing (defaults to globalThis.fetch). */
  fetchImpl?: typeof fetch;
  /** Optional clock provider for deterministic testing. */
  nowMs?: () => number;
}

export type DelegationPublicKeyResolver = (kid: string) => Promise<Es256PublicJwk | null>;

export interface DelegationAuthConfig {
  /** Expected Core issuer (`iss` claim), e.g. `wb-inst:<instanceId>`. */
  expectedIssuer: string;
  /** Expected App audience (`aud` claim), e.g. provisioned custom domain hostname. */
  expectedAudience: string;
  /** Expected WebbiOS instance ID (`inst` claim). */
  expectedInstanceId: string;
  /** Expected target App slug (`<slug>.*` scope namespace). */
  expectedTargetSlug: string;
  /**
   * Trusted configured authoritative source for minimum acceptable `revocation_epoch` (integer >= 1).
   * Fails closed (503) if missing, throwing, or returning an invalid value.
   */
  resolveMinRevocationEpoch: (c: Context<any>) => Promise<number> | number;
  /** Trusted HTTPS JWKS endpoint configuration (mutually exclusive with `resolvePublicKey`). */
  jwks?: JwksResolverOptions;
  /** Optional custom trusted public key resolver (for pre-configured key stores or unit tests). */
  resolvePublicKey?: DelegationPublicKeyResolver;
  /** Optional clock provider for deterministic testing. */
  nowMs?: () => number;
}

export interface RequireDelegatedScopesOptions {
  /**
   * Explicitly allowed `auth_ctx` values for this route.
   * Defaults to `['user_delegated', 'service_only']` (explicitly denies `anonymous_public` by default).
   */
  allowedContexts?: readonly DelegationAuthContext[];
  /**
   * Optional allowlist of exact `caller_service` values permitted on this route
   * (e.g. `['core-gateway']` or specific upstream App slugs for Broker calls).
   */
  allowedCallerServices?: readonly string[];
}

export type VerifyDelegationTokenResult =
  | { ok: true; context: VerifiedDelegationContext }
  | { ok: false; status: 400 | 401 | 403 | 503; code: string; error: string };

const KID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/;
const APP_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const SCOPE_TOKEN_RE = /^[a-z][a-z0-9-]{1,31}\.[a-z0-9._-]{1,96}$/;
const CONTROL_OR_WHITESPACE_RE = /[\s\u0000-\u001f\u007f]/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

const FORBIDDEN_UNVERIFIED_IDENTITY_HEADERS = new Set([
  'x-poc-subject',
  'x-user-id',
  'x-delegated-user',
  'x-auth-user',
  'x-actor-id',
  'x-webbios-user',
  'x-webbios-internal-token',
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

const FORBIDDEN_JWT_HEADER_KEYS = new Set(['jku', 'jwk', 'x5u', 'x5c', 'crit']);

function jsonErrorResponse(
  status: 400 | 401 | 403 | 500 | 503,
  code: string,
  error: string
): Response {
  return new Response(
    JSON.stringify({
      success: false,
      error_code: code,
      error,
      message: error,
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
        Pragma: 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      },
    }
  );
}

function base64UrlDecode(input: string): Uint8Array {
  if (!input || !BASE64URL_RE.test(input)) {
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

export function validatePublicEs256Jwk(jwk: unknown): jwk is Es256PublicJwk {
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) return false;
  const rec = jwk as Record<string, unknown>;
  if (rec.kty !== 'EC' || rec.crv !== 'P-256') return false;
  if (typeof rec.x !== 'string' || !BASE64URL_RE.test(rec.x)) return false;
  if (typeof rec.y !== 'string' || !BASE64URL_RE.test(rec.y)) return false;
  if ('d' in rec && rec.d !== undefined) return false;
  if (rec.alg !== undefined && rec.alg !== 'ES256') return false;
  if (rec.use !== undefined && rec.use !== 'sig') return false;
  return true;
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!lower) return true;
  if (
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === '::1' ||
    lower === '::' ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('fe80:')
  ) {
    return true;
  }
  const ipv4Match = IPV4_RE.exec(lower);
  if (ipv4Match) {
    const a = Number(ipv4Match[1]);
    const b = Number(ipv4Match[2]);
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
    return true; // Reject ALL raw IPv4 literals for trusted HTTPS JWKS endpoints
  }
  if (lower.includes(':')) {
    return true; // Reject raw IPv6 literals for trusted HTTPS JWKS endpoints
  }
  return false;
}

const ACCOUNT_WORKERS_DEV_SUFFIX_RE = /^[a-z0-9][a-z0-9-]{0,62}\.workers\.dev$/;
const WORKER_SINGLE_LABEL_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * Validate whether `suffix` is a strictly account-scoped Cloudflare `*.workers.dev` suffix
 * (exact 3-label `<accountSubdomain>.workers.dev`, never bare `workers.dev`).
 */
export function isAccountScopedWorkersDevSuffix(suffix: string | undefined | null): boolean {
  if (typeof suffix !== 'string') return false;
  const clean = suffix.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  return ACCOUNT_WORKERS_DEV_SUFFIX_RE.test(clean);
}

/**
 * Validate whether `hostname` is an allowed WebbiOS origin/endpoint hostname under
 * `ADR-TRANSPORT-001 v1.1.0`:
 * - Always rejects localhost, `.local`, `.internal`, `.pages.dev`, raw IPs, ports, and empty hosts.
 * - Rejects `*.workers.dev` by default (`custom_domain` mode).
 * - When `allowedWorkersDevSubdomain` is explicitly pinned to an account-scoped `<acct>.workers.dev`
 *   suffix (Free Domain Mode), allows ONLY exact single-label `<worker>.<acct>.workers.dev` hosts
 *   (still rejecting bare `evil.workers.dev`, multi-label spoofing, or foreign accounts).
 */
export function isAllowedAppOriginHostname(
  hostname: string,
  options: { readonly allowedWorkersDevSubdomain?: string | null } = {}
): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!lower || isPrivateOrLocalHostname(lower) || !lower.includes('.')) {
    return false;
  }
  if (lower.endsWith('.pages.dev') || lower === 'pages.dev' || lower === 'workers.dev') {
    return false;
  }
  if (lower.endsWith('.workers.dev')) {
    const allowedSub = (options.allowedWorkersDevSubdomain ?? '').trim().toLowerCase().replace(/^\.+|\.+$/g, '');
    if (!ACCOUNT_WORKERS_DEV_SUFFIX_RE.test(allowedSub)) {
      return false;
    }
    const suffix = `.${allowedSub}`;
    if (!lower.endsWith(suffix)) return false;
    const workerLabel = lower.slice(0, lower.length - suffix.length);
    return WORKER_SINGLE_LABEL_RE.test(workerLabel);
  }
  return true;
}

/**
 * Validate a trusted HTTPS Core origin URL (`CORE_API_BASE_URL`) under `ADR-TRANSPORT-001 v1.1.0`.
 */
export function validateTrustedCoreOriginUrl(
  rawUrl: string | undefined,
  options: { readonly allowedWorkersDevSubdomain?: string | null } = {}
): string | null {
  const trimmed = (rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!trimmed || trimmed.length > 256) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    (parsed.pathname && parsed.pathname !== '/') ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  if (!isAllowedAppOriginHostname(parsed.hostname, options)) {
    return null;
  }
  return parsed.origin;
}

/**
 * Validate a trusted HTTPS Core JWKS URL (`CORE_JWKS_URL`) under `ADR-TRANSPORT-001 v1.1.0`.
 */
export function validateTrustedCoreJwksUrl(
  rawUrl: string | undefined,
  options: { readonly allowedWorkersDevSubdomain?: string | null } = {}
): string | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return null;
  try {
    const validated = validateTrustedJwksUrl(trimmed);
    const parsed = new URL(validated);
    if (!isAllowedAppOriginHostname(parsed.hostname, options)) {
      return null;
    }
    return validated;
  } catch {
    return null;
  }
}

/**
 * Validate that a configured JWKS endpoint URL is strictly a trusted HTTPS origin URL
 * without credentials, fragments, raw IP literals, or localhost hosts.
 */
export function validateTrustedJwksUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('JWKS URL must be a non-empty HTTPS URL');
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid JWKS URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Trusted JWKS endpoint must strictly use https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Trusted JWKS URL must not embed credentials');
  }
  if (parsed.hash) {
    throw new Error('Trusted JWKS URL must not include a fragment');
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new Error('Trusted JWKS URL must use a public DNS hostname (never localhost or raw IP)');
  }
  return parsed.toString();
}

async function cancelStreamBounded(
  target: { cancel: () => Promise<void> } | null | undefined,
  maxWaitMs = 200
): Promise<void> {
  if (!target) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      target.cancel().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, maxWaitMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function readBoundedResponseBytes(
  response: Response,
  maxBytes: number,
  signal: AbortSignal
): Promise<Uint8Array> {
  if (signal.aborted) {
    await cancelStreamBounded(response.body);
    throw new Error('JWKS_TIMEOUT');
  }

  const clHeader = response.headers.get('content-length');
  if (clHeader !== null) {
    const trimmed = clHeader.trim();
    if (!/^\d+$/.test(trimmed)) {
      await cancelStreamBounded(response.body);
      throw new Error('JWKS_INVALID_CONTENT_LENGTH');
    }
    if (Number(trimmed) > maxBytes) {
      await cancelStreamBounded(response.body);
      throw new Error('JWKS_RESPONSE_TOO_LARGE');
    }
  }

  if (!response.body) {
    return new Uint8Array(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let abortReject: ((err: Error) => void) | null = null;
  const onAbort = () => {
    void cancelStreamBounded(reader);
    if (abortReject) {
      abortReject(new Error('JWKS_TIMEOUT'));
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        await cancelStreamBounded(reader);
        throw new Error('JWKS_TIMEOUT');
      }
      const abortPromise = new Promise<never>((_resolve, reject) => {
        abortReject = reject;
      });
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      abortReject = null;
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await cancelStreamBounded(reader);
        throw new Error('JWKS_RESPONSE_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    abortReject = null;
    signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // ignore release errors
    }
  }

  if (signal.aborted) {
    throw new Error('JWKS_TIMEOUT');
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Create a fail-closed, bounded-cache (`<= 30s`), redirect-blocking, single-flight HTTPS JWKS key resolver.
 */
export function createJwksKeyResolver(options: JwksResolverOptions): DelegationPublicKeyResolver {
  const jwksUrl = validateTrustedJwksUrl(options.jwksUrl);
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_JWKS_CACHE_TTL_MS;
  if (!Number.isInteger(cacheTtlMs) || cacheTtlMs < 1 || cacheTtlMs > MAX_JWKS_CACHE_TTL_MS) {
    throw new Error(`JWKS cacheTtlMs must be an integer between 1 and ${MAX_JWKS_CACHE_TTL_MS}ms`);
  }

  const timeoutMs = Math.max(
    MIN_JWKS_TIMEOUT_MS,
    Math.min(MAX_JWKS_TIMEOUT_MS, Math.floor(options.timeoutMs ?? DEFAULT_JWKS_TIMEOUT_MS))
  );
  const maxResponseBytes = Math.max(
    1024,
    Math.min(MAX_JWKS_ALLOWED_BYTES, Math.floor(options.maxResponseBytes ?? DEFAULT_JWKS_MAX_BYTES))
  );
  const unknownKidCooldownMs = Math.max(
    250,
    Math.min(MAX_JWKS_CACHE_TTL_MS, Math.floor(options.unknownKidRefreshCooldownMs ?? DEFAULT_UNKNOWN_KID_COOLDOWN_MS))
  );
  const nowMs = options.nowMs ?? (() => Date.now());
  const getFetch = (): typeof fetch => options.fetchImpl ?? globalThis.fetch;

  let cachedKeys: Map<string, Es256PublicJwk> | null = null;
  let cacheExpiresAtMs = 0;
  let lastUnknownKidRefreshMs: number | null = null;
  let inFlightFetch: Promise<Map<string, Es256PublicJwk>> | null = null;

  const fetchFreshJwks = async (): Promise<Map<string, Es256PublicJwk>> => {
    if (inFlightFetch) {
      return inFlightFetch;
    }

    const runner = (async (): Promise<Map<string, Es256PublicJwk>> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await getFetch()(jwksUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        });

        // Strict fail-closed: NEVER follow redirects or accept non-200 responses
        if (res.status !== 200) {
          await cancelStreamBounded(res.body);
          throw new Error('JWKS_HTTP_ERROR');
        }

        const bytes = await readBoundedResponseBytes(res, maxResponseBytes, controller.signal);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('JWKS_INVALID_PAYLOAD');
        }
        const rawKeys = (parsed as Record<string, unknown>).keys;
        if (!Array.isArray(rawKeys) || rawKeys.length > 64) {
          throw new Error('JWKS_INVALID_KEYS');
        }

        const map = new Map<string, Es256PublicJwk>();
        const seenKids = new Set<string>();
        for (const item of rawKeys) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const rec = item as Record<string, unknown>;
          if (typeof rec.kid !== 'string' || !KID_RE.test(rec.kid)) continue;
          if (seenKids.has(rec.kid)) {
            throw new Error('JWKS_DUPLICATE_KID');
          }
          seenKids.add(rec.kid);
          if (!validatePublicEs256Jwk(rec)) continue;
          map.set(rec.kid, {
            kty: 'EC',
            crv: 'P-256',
            x: rec.x,
            y: rec.y,
          });
        }

        if (controller.signal.aborted) {
          throw new Error('JWKS_TIMEOUT');
        }

        cachedKeys = map;
        cacheExpiresAtMs = nowMs() + cacheTtlMs;
        return map;
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('JWKS_')) {
          throw err;
        }
        throw new Error('JWKS_FETCH_FAILED');
      } finally {
        clearTimeout(timer);
      }
    })();

    inFlightFetch = runner;
    try {
      return await runner;
    } finally {
      if (inFlightFetch === runner) {
        inFlightFetch = null;
      }
    }
  };

  return async (kid: string): Promise<Es256PublicJwk | null> => {
    if (typeof kid !== 'string' || !KID_RE.test(kid)) {
      return null;
    }

    const now = nowMs();
    if (cachedKeys && now < cacheExpiresAtMs) {
      const hit = cachedKeys.get(kid);
      if (hit) {
        return hit;
      }
      // Coalesce onto an already in-flight refresh before applying unknown-kid cooldown
      if (inFlightFetch) {
        const shared = await inFlightFetch;
        return shared.get(kid) ?? null;
      }
      // Controlled unknown-kid refresh with cooldown (prevents DoS amplification from random kid floods)
      if (lastUnknownKidRefreshMs !== null && now - lastUnknownKidRefreshMs < unknownKidCooldownMs) {
        return null;
      }
      lastUnknownKidRefreshMs = now;
      const refreshed = await fetchFreshJwks();
      return refreshed.get(kid) ?? null;
    }

    const fresh = await fetchFreshJwks();
    return fresh.get(kid) ?? null;
  };
}

export function assertNoUnverifiedIdentityHeaders(
  headers: Headers
): { ok: true } | { ok: false; header: string } {
  for (const [key, value] of headers.entries()) {
    const lower = key.toLowerCase();
    if (value.trim().length > 0 && FORBIDDEN_UNVERIFIED_IDENTITY_HEADERS.has(lower)) {
      return { ok: false, header: lower };
    }
  }
  return { ok: true };
}

function readTrustedNowSec(clockMs: () => number): number | null {
  try {
    const ms = clockMs();
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) {
      return null;
    }
    return Math.floor(ms / 1000);
  } catch {
    return null;
  }
}

function sealDelegationContext(
  kid: string,
  claims: VerifiedDelegationClaims,
  clockMs: () => number
): VerifiedDelegationContext {
  const frozenClaims: VerifiedDelegationClaims = Object.freeze({
    ...claims,
    scope: Object.freeze([...claims.scope]),
  });
  const ctx: VerifiedDelegationContext = Object.freeze({
    [DELEGATION_BRAND]: true as const,
    kid,
    issuer: frozenClaims.iss,
    audience: frozenClaims.aud,
    instanceId: frozenClaims.inst,
    callerService: frozenClaims.caller_service,
    authCtx: frozenClaims.auth_ctx,
    sub: frozenClaims.sub,
    scopes: frozenClaims.scope,
    epoch: frozenClaims.epoch,
    iat: frozenClaims.iat,
    exp: frozenClaims.exp,
    jti: frozenClaims.jti,
    claims: frozenClaims,
  });
  SEALED_DELEGATION_CONTEXTS.set(ctx, Object.freeze({ context: ctx, nowMs: clockMs }));
  return ctx;
}

export function isVerifiedDelegationContext(
  candidate: unknown
): candidate is VerifiedDelegationContext {
  if (!candidate || typeof candidate !== 'object') return false;
  const typed = candidate as VerifiedDelegationContext;
  return typed[DELEGATION_BRAND] === true && SEALED_DELEGATION_CONTEXTS.has(typed);
}

export function getDelegationContext(c: Context<any>): VerifiedDelegationContext | null {
  const raw = c.get(DELEGATION_CONTEXT_KEY);
  return isVerifiedDelegationContext(raw) ? SEALED_DELEGATION_CONTEXTS.get(raw)?.context ?? null : null;
}

/**
 * Pure fail-closed verifier for Core-minted ES256 `wb-delegation+jwt` tokens.
 *
 * Security invariant (F-R16-02):
 * - Evaluates `nowMs` FRESH after asynchronous key resolution and Web Crypto signature verification
 *   (never relies on a pre-resolution timestamp snapshot).
 */
export async function verifyCoreDelegationJwt(params: {
  token: string;
  expectedIssuer: string;
  expectedAudience: string;
  expectedInstanceId: string;
  expectedTargetSlug: string;
  minRevocationEpoch: number;
  resolvePublicKey: DelegationPublicKeyResolver;
  /** Live trusted clock provider (preferred) or fixed epoch ms for pure unit tests. Defaults to `() => Date.now()`. */
  nowMs?: (() => number) | number;
}): Promise<VerifyDelegationTokenResult> {
  const getClockMs: () => number =
    typeof params.nowMs === 'function'
      ? params.nowMs
      : typeof params.nowMs === 'number'
        ? () => params.nowMs as number
        : () => Date.now();
  if (
    !params.expectedIssuer?.trim() ||
    !params.expectedAudience?.trim() ||
    !params.expectedInstanceId?.trim() ||
    !APP_SLUG_RE.test(params.expectedTargetSlug)
  ) {
    return {
      ok: false,
      status: 503,
      code: 'DELEGATION_MISCONFIGURED',
      error: 'Delegation verification configuration is invalid',
    };
  }
  if (!Number.isInteger(params.minRevocationEpoch) || params.minRevocationEpoch < 1) {
    return {
      ok: false,
      status: 503,
      code: 'REVOCATION_EPOCH_UNAVAILABLE',
      error: 'Authoritative revocation epoch floor is invalid or unavailable',
    };
  }
  if (typeof params.token !== 'string' || !params.token.trim() || params.token.length > 8192) {
    return { ok: false, status: 401, code: 'MALFORMED_TOKEN', error: 'Missing or malformed delegation JWT' };
  }

  const parts = params.token.trim().split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) {
    return { ok: false, status: 401, code: 'MALFORMED_TOKEN', error: 'Malformed delegation JWT structure' };
  }

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  let signatureBytes: Uint8Array;
  try {
    const decodedHeader = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(base64UrlDecode(parts[0])));
    const decodedPayload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(base64UrlDecode(parts[1])));
    signatureBytes = base64UrlDecode(parts[2]);
    if (!decodedHeader || typeof decodedHeader !== 'object' || Array.isArray(decodedHeader)) {
      return { ok: false, status: 401, code: 'MALFORMED_TOKEN', error: 'Invalid JWT header' };
    }
    if (!decodedPayload || typeof decodedPayload !== 'object' || Array.isArray(decodedPayload)) {
      return { ok: false, status: 401, code: 'MALFORMED_TOKEN', error: 'Invalid JWT payload' };
    }
    header = decodedHeader as Record<string, unknown>;
    payload = decodedPayload as Record<string, unknown>;
  } catch {
    return { ok: false, status: 401, code: 'MALFORMED_TOKEN', error: 'Failed to decode delegation JWT' };
  }

  for (const forbiddenKey of FORBIDDEN_JWT_HEADER_KEYS) {
    if (forbiddenKey in header) {
      return {
        ok: false,
        status: 401,
        code: 'FORBIDDEN_JWT_HEADER',
        error: 'Delegation JWT header contains forbidden key-selection parameter',
      };
    }
  }

  if (header.alg !== 'ES256') {
    return { ok: false, status: 401, code: 'INVALID_ALG', error: 'Only ES256 algorithm is permitted' };
  }
  if (header.typ !== DELEGATION_JWT_TYP) {
    return { ok: false, status: 401, code: 'INVALID_TYP', error: 'Invalid delegation token type' };
  }
  if (typeof header.kid !== 'string' || !KID_RE.test(header.kid)) {
    return { ok: false, status: 401, code: 'MISSING_OR_INVALID_KID', error: 'Missing or invalid signing kid' };
  }

  let publicJwk: Es256PublicJwk | null;
  try {
    publicJwk = await params.resolvePublicKey(header.kid);
  } catch {
    return { ok: false, status: 503, code: 'KEY_STORE_UNAVAILABLE', error: 'Unable to resolve Core signing key' };
  }

  if (!publicJwk || !validatePublicEs256Jwk(publicJwk)) {
    return { ok: false, status: 401, code: 'KEY_UNTRUSTED_OR_REVOKED', error: 'Signing key not trusted or revoked' };
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      'jwk',
      { kty: 'EC', crv: 'P-256', x: publicJwk.x, y: publicJwk.y, ext: true },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
  } catch {
    return { ok: false, status: 401, code: 'INVALID_PUBLIC_KEY', error: 'Failed to import ES256 public key' };
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  let validSig = false;
  try {
    validSig = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      cryptoKey,
      signatureBytes as BufferSource,
      new TextEncoder().encode(signingInput) as BufferSource
    );
  } catch {
    validSig = false;
  }
  if (!validSig) {
    return { ok: false, status: 401, code: 'INVALID_SIGNATURE', error: 'Cryptographic signature verification failed' };
  }

  // F-R16-02: Read FRESH trusted clock AFTER async key resolution and Web Crypto verification
  const nowSec = readTrustedNowSec(getClockMs);
  if (nowSec === null) {
    return { ok: false, status: 503, code: 'CLOCK_UNAVAILABLE', error: 'Trusted clock unavailable' };
  }
  const iat = payload.iat;
  const exp = payload.exp;
  if (typeof iat !== 'number' || typeof exp !== 'number' || !Number.isFinite(iat) || !Number.isFinite(exp)) {
    return { ok: false, status: 401, code: 'INVALID_TIMESTAMPS', error: 'Missing or invalid iat/exp claims' };
  }
  if (exp <= iat || exp - iat > MAX_DELEGATION_TTL_SECONDS) {
    return {
      ok: false,
      status: 401,
      code: 'TTL_EXCEEDED',
      error: `Delegation JWT TTL exceeds ${MAX_DELEGATION_TTL_SECONDS}s maximum`,
    };
  }
  if (exp <= nowSec) {
    return { ok: false, status: 401, code: 'TOKEN_EXPIRED', error: 'Delegation JWT has expired' };
  }
  if (iat > nowSec + MAX_CLOCK_SKEW_SECONDS) {
    return { ok: false, status: 401, code: 'TOKEN_NOT_YET_VALID', error: 'Delegation JWT iat is in the future' };
  }

  if (payload.iss !== params.expectedIssuer) {
    return { ok: false, status: 401, code: 'ISSUER_MISMATCH', error: 'Issuer claim mismatch' };
  }
  if (payload.aud !== params.expectedAudience) {
    return { ok: false, status: 403, code: 'AUDIENCE_MISMATCH', error: 'Audience claim mismatch' };
  }
  if (payload.inst !== params.expectedInstanceId) {
    return { ok: false, status: 403, code: 'INSTANCE_MISMATCH', error: 'Instance claim mismatch' };
  }

  if (
    typeof payload.caller_service !== 'string' ||
    !payload.caller_service.trim() ||
    (payload.caller_service !== 'core-gateway' && !APP_SLUG_RE.test(payload.caller_service))
  ) {
    return { ok: false, status: 401, code: 'INVALID_CALLER_SERVICE', error: 'Invalid caller_service claim' };
  }

  if (
    typeof payload.jti !== 'string' ||
    !payload.jti.trim() ||
    CONTROL_OR_WHITESPACE_RE.test(payload.jti)
  ) {
    return { ok: false, status: 401, code: 'MISSING_JTI', error: 'Missing or invalid jti claim' };
  }

  const authCtx = payload.auth_ctx;
  if (authCtx !== 'user_delegated' && authCtx !== 'service_only' && authCtx !== 'anonymous_public') {
    return { ok: false, status: 401, code: 'INVALID_AUTH_CTX', error: 'Invalid auth_ctx discriminator' };
  }

  if (authCtx === 'user_delegated') {
    if (
      typeof payload.sub !== 'string' ||
      !payload.sub.trim() ||
      CONTROL_OR_WHITESPACE_RE.test(payload.sub)
    ) {
      return { ok: false, status: 401, code: 'INVALID_SUB', error: 'user_delegated requires non-empty sub' };
    }
  } else {
    if (payload.sub !== null) {
      return { ok: false, status: 401, code: 'INVALID_SUB', error: `${authCtx} requires sub === null` };
    }
    if (authCtx === 'anonymous_public' && payload.caller_service !== 'core-gateway') {
      return {
        ok: false,
        status: 401,
        code: 'INVALID_CALLER_SERVICE',
        error: 'anonymous_public must originate from core-gateway',
      };
    }
    if (authCtx === 'service_only' && payload.caller_service === 'core-gateway') {
      return {
        ok: false,
        status: 401,
        code: 'INVALID_CALLER_SERVICE',
        error: 'service_only requires an explicit calling app slug',
      };
    }
  }

  if (typeof payload.epoch !== 'number' || !Number.isInteger(payload.epoch) || payload.epoch < 1) {
    return { ok: false, status: 401, code: 'INVALID_EPOCH', error: 'Missing or invalid revocation epoch claim' };
  }
  if (payload.epoch < params.minRevocationEpoch) {
    return { ok: false, status: 401, code: 'STALE_EPOCH', error: 'Token rejected due to stale revocation epoch' };
  }

  if (!Array.isArray(payload.scope) || payload.scope.length === 0) {
    return { ok: false, status: 403, code: 'INVALID_SCOPE', error: 'Missing or empty scope array' };
  }

  const requiredPrefix =
    authCtx === 'anonymous_public'
      ? `${params.expectedTargetSlug}.public.`
      : `${params.expectedTargetSlug}.`;

  const cleanScopes: string[] = [];
  for (const s of payload.scope) {
    if (typeof s !== 'string' || !SCOPE_TOKEN_RE.test(s) || !s.startsWith(requiredPrefix) || s.includes('*')) {
      return {
        ok: false,
        status: 403,
        code: 'SCOPE_NAMESPACE_VIOLATION',
        error: 'Scope violates target namespace or wildcard policy',
      };
    }
    if (!cleanScopes.includes(s)) {
      cleanScopes.push(s);
    }
  }

  const claims: VerifiedDelegationClaims = {
    iss: payload.iss,
    aud: payload.aud,
    inst: payload.inst,
    caller_service: payload.caller_service,
    auth_ctx: authCtx,
    sub: payload.sub as string | null,
    scope: cleanScopes,
    epoch: payload.epoch,
    iat,
    exp,
    jti: payload.jti,
  };

  return {
    ok: true,
    context: sealDelegationContext(header.kid, claims, getClockMs),
  };
}

/**
 * Hono middleware enforcing fail-closed DB-independent Core ES256 Delegation JWT verification.
 * Stores sealed `VerifiedDelegationContext` at `c.get('delegation')` and NEVER falls back to
 * legacy HS256 / shared-D1 authMiddleware or `JWT_SECRET`.
 */
export function createDelegationAuthMiddleware(config: DelegationAuthConfig): MiddlewareHandler {
  if (
    !config ||
    !config.expectedIssuer?.trim() ||
    !config.expectedAudience?.trim() ||
    !config.expectedInstanceId?.trim() ||
    !APP_SLUG_RE.test(config.expectedTargetSlug)
  ) {
    throw new Error('Invalid DelegationAuthConfig: issuer, audience, instanceId, and valid targetSlug are required');
  }
  if (typeof config.resolveMinRevocationEpoch !== 'function') {
    throw new Error('DelegationAuthConfig requires resolveMinRevocationEpoch from a trusted authoritative source');
  }
  if (config.jwks && config.resolvePublicKey) {
    throw new Error('DelegationAuthConfig must specify either jwks or resolvePublicKey, not both');
  }
  if (!config.jwks && typeof config.resolvePublicKey !== 'function') {
    throw new Error('DelegationAuthConfig requires either jwks or resolvePublicKey');
  }

  const resolvePublicKey: DelegationPublicKeyResolver = config.jwks
    ? createJwksKeyResolver({
        ...config.jwks,
        nowMs: config.jwks.nowMs ?? config.nowMs,
      })
    : (config.resolvePublicKey as DelegationPublicKeyResolver);

  const nowMs = config.nowMs ?? (() => Date.now());

  return async (c: Context<any>, next: Next) => {
    const headerCheck = assertNoUnverifiedIdentityHeaders(c.req.raw.headers);
    if (!headerCheck.ok) {
      return jsonErrorResponse(
        400,
        'UNTRUSTED_IDENTITY_HEADER',
        'Unverified client-supplied identity header is forbidden'
      );
    }

    const instanceHeader = c.req.header(INSTANCE_HEADER_NAME);
    if (instanceHeader !== undefined && instanceHeader.trim() !== config.expectedInstanceId) {
      return jsonErrorResponse(403, 'INSTANCE_HEADER_MISMATCH', 'Instance header does not match bound instance');
    }

    const token = c.req.header(DELEGATION_HEADER_NAME)?.trim() || '';
    if (!token) {
      return jsonErrorResponse(
        401,
        'MISSING_DELEGATION_TOKEN',
        `Missing ${DELEGATION_HEADER_NAME} token`
      );
    }

    let minRevocationEpoch: number;
    try {
      minRevocationEpoch = await config.resolveMinRevocationEpoch(c);
    } catch {
      return jsonErrorResponse(
        503,
        'REVOCATION_EPOCH_UNAVAILABLE',
        'Authoritative revocation epoch source unavailable'
      );
    }

    if (!Number.isInteger(minRevocationEpoch) || minRevocationEpoch < 1) {
      return jsonErrorResponse(
        503,
        'REVOCATION_EPOCH_UNAVAILABLE',
        'Authoritative revocation epoch value is invalid'
      );
    }

    const result = await verifyCoreDelegationJwt({
      token,
      expectedIssuer: config.expectedIssuer,
      expectedAudience: config.expectedAudience,
      expectedInstanceId: config.expectedInstanceId,
      expectedTargetSlug: config.expectedTargetSlug,
      minRevocationEpoch,
      resolvePublicKey,
      nowMs,
    });

    if (!result.ok) {
      const fail = result as { ok: false; status: 400 | 401 | 403 | 503; code: string; error: string };
      return jsonErrorResponse(fail.status, fail.code, fail.error);
    }

    // F-R16-02: Fresh trusted clock re-check immediately before handing verified context to downstream
    const handoffNowSec = readTrustedNowSec(nowMs);
    if (handoffNowSec === null) {
      return jsonErrorResponse(503, 'CLOCK_UNAVAILABLE', 'Trusted clock unavailable');
    }
    if (result.context.exp <= handoffNowSec) {
      return jsonErrorResponse(401, 'TOKEN_EXPIRED', 'Delegation JWT expired before downstream handoff');
    }
    if (result.context.iat > handoffNowSec + MAX_CLOCK_SKEW_SECONDS) {
      return jsonErrorResponse(401, 'TOKEN_NOT_YET_VALID', 'Delegation JWT iat is in the future');
    }

    c.set(DELEGATION_CONTEXT_KEY, result.context);
    await next();
  };
}

/**
 * Hono middleware enforcing ALL explicit required scopes and allowed `auth_ctx` contexts
 * on a verified ES256 delegation context.
 *
 * Security invariants:
 * - Zero `owner` bypass, zero `*` wildcard bypass, zero fallback to legacy `c.get('user')`.
 * - Denies `anonymous_public` by default unless explicitly listed in `options.allowedContexts`.
 */
export function requireDelegatedScopes(
  requiredScopes: readonly string[],
  options: RequireDelegatedScopesOptions = {}
): MiddlewareHandler {
  if (!Array.isArray(requiredScopes) || requiredScopes.length === 0) {
    throw new Error('requireDelegatedScopes requires a non-empty array of explicit scopes');
  }
  const normalizedScopes: string[] = [];
  for (const s of requiredScopes) {
    if (typeof s !== 'string' || !SCOPE_TOKEN_RE.test(s) || s.includes('*')) {
      throw new Error(`Invalid or wildcard required scope: "${String(s)}"`);
    }
    if (!normalizedScopes.includes(s)) {
      normalizedScopes.push(s);
    }
  }

  const allowedContexts = new Set<DelegationAuthContext>(
    options.allowedContexts && options.allowedContexts.length > 0
      ? options.allowedContexts
      : ['user_delegated', 'service_only']
  );

  const allowedCallerServices =
    options.allowedCallerServices && options.allowedCallerServices.length > 0
      ? new Set(options.allowedCallerServices)
      : null;

  return async (c: Context<any>, next: Next) => {
    const rawDelegation = c.get(DELEGATION_CONTEXT_KEY);
    const sealedRecord = isVerifiedDelegationContext(rawDelegation)
      ? SEALED_DELEGATION_CONTEXTS.get(rawDelegation) ?? null
      : null;
    if (!sealedRecord) {
      return jsonErrorResponse(
        401,
        'DELEGATION_CONTEXT_REQUIRED',
        'Verified delegation context is required'
      );
    }
    const delegation = sealedRecord.context;

    // F-R16-02: Re-verify expiration against fresh sealed clock immediately before route handler handoff
    const scopeNowSec = readTrustedNowSec(sealedRecord.nowMs);
    if (scopeNowSec === null) {
      return jsonErrorResponse(503, 'CLOCK_UNAVAILABLE', 'Trusted clock unavailable');
    }
    if (delegation.exp <= scopeNowSec) {
      return jsonErrorResponse(401, 'TOKEN_EXPIRED', 'Delegation JWT expired before route authorization');
    }
    if (delegation.iat > scopeNowSec + MAX_CLOCK_SKEW_SECONDS) {
      return jsonErrorResponse(401, 'TOKEN_NOT_YET_VALID', 'Delegation JWT iat is in the future');
    }

    if (!allowedContexts.has(delegation.authCtx)) {
      return jsonErrorResponse(
        403,
        'AUTH_CONTEXT_FORBIDDEN',
        `Delegation auth_ctx "${delegation.authCtx}" is not allowed on this route`
      );
    }

    if (allowedCallerServices && !allowedCallerServices.has(delegation.callerService)) {
      return jsonErrorResponse(
        403,
        'CALLER_SERVICE_FORBIDDEN',
        'Calling service is not authorized for this route'
      );
    }

    // Strict ALL-scopes match with ZERO wildcard or owner bypass
    const grantedSet = new Set(delegation.scopes);
    for (const reqScope of normalizedScopes) {
      if (!grantedSet.has(reqScope)) {
        return jsonErrorResponse(
          403,
          'INSUFFICIENT_DELEGATED_SCOPE',
          'Caller lacks one or more required delegated scopes'
        );
      }
    }

    await next();
  };
}
