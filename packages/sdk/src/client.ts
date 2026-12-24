/**
 * Configuration options for the WebbiSDK initialization.
 */
export interface WebbiSDKOptions {
  /**
   * The base URL for the WebbiOS API.
   * Defaults to 'http://127.0.0.1:8787/v1/admin' strictly in Node or localhost development when omitted.
   * Outside localhost browsers (or when `requireExplicitEndpoint` is true), an explicit endpoint is required.
   */
  endpoint?: string;
  /**
   * Fail closed when `endpoint` is omitted or blank (recommended for production browser apps
   * bootstrapped from verified instance runtime configuration).
   */
  requireExplicitEndpoint?: boolean;
  /**
   * Optional initial authentication token (JWT).
   */
  token?: string;
  /**
   * Optional bounded lifetime in ms for shared single-flight token refresh requests
   * (positive finite number, clamped 250..30000ms, default 10000ms).
   */
  refreshTimeoutMs?: number;
}

export interface RawFetchOptions extends RequestInit {
  /** Maximum actual streamed response bytes allowed (positive finite number, default 10 MiB, hard cap 15 MiB). */
  maxBytes?: number;
  /** Request deadline in ms spanning headers and body consumption (positive finite number, clamped 250..30000ms, default 15000ms). */
  timeoutMs?: number;
}

export interface BoundedBlobResult {
  blob: Blob;
  bytes: Uint8Array;
  contentType: string;
  contentDisposition: string | null;
  byteLength: number;
}

export class ApiHttpError extends Error {
  public readonly status: number;
  public readonly errorCode?: string;
  public readonly data?: unknown;

  constructor(message: string, status: number, errorCode?: string, data?: unknown) {
    super(message);
    this.name = 'ApiHttpError';
    this.status = status;
    this.errorCode = errorCode;
    this.data = data;
  }
}

export const DEFAULT_RAW_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
export const HARD_RAW_MAX_BYTES = 15 * 1024 * 1024; // 15 MiB
export const DEFAULT_RAW_TIMEOUT_MS = 15_000;
export const DEFAULT_REFRESH_TIMEOUT_MS = 10_000;
export const MAX_REFRESH_RESPONSE_BYTES = 16 * 1024; // 16 KiB
const MIN_RAW_TIMEOUT_MS = 250;
const MAX_RAW_TIMEOUT_MS = 30_000;
const CANCEL_CLEANUP_TIMEOUT_MS = 50;
const MAX_TOKEN_LENGTH = 8192;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const WHITESPACE_RE = /\s/;
const FORBIDDEN_TOKEN_QUERY_RE = /(?:^|[?&])(?:token|access_token|jwt|auth_token|api_key|refresh_token)=/i;

function isLocalDevHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '[::1]';
}

export function normalizePositiveByteLimit(
  raw: number | undefined,
  defaultBytes: number = DEFAULT_RAW_MAX_BYTES,
  hardCapBytes: number = HARD_RAW_MAX_BYTES
): number {
  if (raw === undefined) {
    return defaultBytes;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new ApiHttpError(
      'Invalid maxBytes limit: must be a positive finite number',
      400,
      'INVALID_LIMIT'
    );
  }
  const floored = Math.floor(raw);
  if (floored < 1) {
    throw new ApiHttpError(
      'Invalid maxBytes limit: must be at least 1 byte',
      400,
      'INVALID_LIMIT'
    );
  }
  return Math.min(hardCapBytes, floored);
}

export function normalizePositiveTimeoutMs(
  raw: number | undefined,
  defaultMs: number = DEFAULT_RAW_TIMEOUT_MS
): number {
  if (raw === undefined) {
    return defaultMs;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new ApiHttpError(
      'Invalid timeoutMs limit: must be a positive finite number',
      400,
      'INVALID_TIMEOUT'
    );
  }
  return Math.max(MIN_RAW_TIMEOUT_MS, Math.min(MAX_RAW_TIMEOUT_MS, Math.floor(raw)));
}

/**
 * Resolves a single-leading-slash relative path strictly against a validated Core API endpoint.
 *
 * Security invariants:
 * - Requires HTTPS except for explicit local development hosts (`localhost`, `127.0.0.1`, `[::1]`).
 * - Rejects embedded credentials, query strings, fragments, control chars, or backslashes on endpoint.
 * - Rejects protocol-relative paths, URL schemes, path traversal, fragments, or token query params on path.
 * - Verifies exact origin preservation and base-path containment after URL resolution.
 */
export function resolveTrustedCoreRequestUrl(endpoint: string, path: string): string {
  if (typeof endpoint !== 'string' || !endpoint.trim()) {
    throw new Error('Invalid Core API endpoint configuration');
  }
  const trimmedEndpoint = endpoint.trim();
  if (
    CONTROL_CHARS_RE.test(trimmedEndpoint) ||
    trimmedEndpoint.includes('\\') ||
    trimmedEndpoint.includes('?') ||
    trimmedEndpoint.includes('#')
  ) {
    throw new Error('Core API endpoint must not contain query, fragment, backslash, or control characters');
  }

  let baseUrl: URL;
  try {
    baseUrl = new URL(trimmedEndpoint);
  } catch {
    throw new Error('Invalid Core API endpoint configuration');
  }
  if (baseUrl.username || baseUrl.password) {
    throw new Error('Core API endpoint must not contain embedded credentials');
  }
  if (baseUrl.search || baseUrl.hash) {
    throw new Error('Core API endpoint must not contain query parameters or fragments');
  }
  if (baseUrl.protocol === 'http:') {
    if (!isLocalDevHostname(baseUrl.hostname)) {
      throw new Error('Core API endpoint must use HTTPS except for local development hosts');
    }
  } else if (baseUrl.protocol !== 'https:') {
    throw new Error('Unsupported Core API endpoint protocol');
  }

  if (typeof path !== 'string' || !path) {
    throw new Error('API request path must be a non-empty string');
  }
  if (CONTROL_CHARS_RE.test(path) || path.includes('\\') || path.includes('#')) {
    throw new Error('API request path contains forbidden characters');
  }
  if (!path.startsWith('/') || path.startsWith('//')) {
    throw new Error('API request path must be a single-leading-slash relative path');
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(path)) {
    throw new Error('API request path must not contain a URL scheme');
  }
  const qIdx = path.indexOf('?');
  const pathnamePart = qIdx === -1 ? path : path.slice(0, qIdx);
  const queryPart = qIdx === -1 ? '' : path.slice(qIdx);
  if (
    pathnamePart.split('/').some((seg) => seg === '..' || seg === '.') ||
    /%(?:2e|2f|5c|00)/i.test(pathnamePart)
  ) {
    throw new Error('API request path must not contain path traversal segments');
  }
  if (queryPart && FORBIDDEN_TOKEN_QUERY_RE.test(queryPart)) {
    throw new Error('Credentials or tokens must never be passed in URL query strings');
  }

  const basePathNormalized = baseUrl.pathname.replace(/\/+$/, '');
  const fullStr = `${baseUrl.origin}${basePathNormalized}${path}`;
  let resolved: URL;
  try {
    resolved = new URL(fullStr);
  } catch {
    throw new Error('Failed to resolve trusted Core API URL');
  }
  if (resolved.origin !== baseUrl.origin) {
    throw new Error('Request URL escaped trusted Core API origin');
  }
  if (
    basePathNormalized &&
    resolved.pathname !== basePathNormalized &&
    !resolved.pathname.startsWith(`${basePathNormalized}/`)
  ) {
    throw new Error('Request URL escaped trusted Core API base path');
  }
  return resolved.toString();
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  const maybeRef = timer as unknown as { unref?: () => void };
  if (typeof maybeRef.unref === 'function') {
    maybeRef.unref();
  }
}

/**
 * Cancels a stream or reader with a bounded cleanup timeout so a hanging upstream `cancel()`
 * implementation can never block request cleanup indefinitely.
 */
async function cancelSafely(
  target: { cancel: (reason?: unknown) => Promise<void> } | null | undefined,
  reason?: unknown
): Promise<void> {
  if (!target) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const cancelPromise = Promise.resolve()
      .then(() => target.cancel(reason))
      .catch(() => {});
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CANCEL_CLEANUP_TIMEOUT_MS);
      unrefTimer(timer);
    });
    await Promise.race([cancelPromise, timeoutPromise]);
  } catch {
    // swallow cleanup errors
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function isValidOpaqueTokenString(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  if (raw.length === 0 || raw.length > MAX_TOKEN_LENGTH) return false;
  if (CONTROL_CHARS_RE.test(raw) || WHITESPACE_RE.test(raw)) return false;
  return true;
}

async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> {
  if (signal.aborted) {
    await cancelSafely(response.body);
    throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
  }

  const clHeader = response.headers.get('content-length');
  if (clHeader !== null) {
    const trimmed = clHeader.trim();
    if (!/^\d+$/.test(trimmed)) {
      await cancelSafely(response.body);
      throw new ApiHttpError('Invalid Content-Length header on response', 502, 'INVALID_CONTENT_LENGTH');
    }
    const parsedLength = Number(trimmed);
    if (!Number.isSafeInteger(parsedLength) || parsedLength > maxBytes) {
      await cancelSafely(response.body);
      throw new ApiHttpError(
        `Response size exceeds maximum allowed limit of ${maxBytes} bytes`,
        413,
        'API_RESPONSE_TOO_LARGE'
      );
    }
  }

  if (!response.body) {
    if (signal.aborted) {
      throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
    }
    return new Uint8Array(new ArrayBuffer(0));
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let abortReject: ((err: Error) => void) | null = null;
  let abortCancelPromise: Promise<void> | null = null;

  const onAbort = () => {
    if (!abortCancelPromise) {
      abortCancelPromise = cancelSafely(reader);
    }
    if (abortReject) {
      abortReject(new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED'));
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });

  let completedNormally = false;
  try {
    while (true) {
      if (signal.aborted) {
        await (abortCancelPromise ?? cancelSafely(reader));
        throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
      }

      const abortPromise = new Promise<never>((_resolve, reject) => {
        abortReject = reject;
      });
      const readPromise = reader.read();
      void readPromise.catch(() => {});

      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        readResult = await Promise.race([readPromise, abortPromise]);
      } catch (err) {
        abortReject = null;
        await (abortCancelPromise ?? cancelSafely(reader));
        if (signal.aborted) {
          throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
        }
        throw err;
      }
      abortReject = null;

      if (signal.aborted) {
        await (abortCancelPromise ?? cancelSafely(reader));
        throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
      }

      const { done, value } = readResult;
      if (done) {
        completedNormally = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;

      total += value.byteLength;
      if (total > maxBytes) {
        await cancelSafely(reader);
        throw new ApiHttpError(
          `Response size exceeds maximum allowed limit of ${maxBytes} bytes`,
          413,
          'API_RESPONSE_TOO_LARGE'
        );
      }
      chunks.push(value);
    }
  } finally {
    abortReject = null;
    signal.removeEventListener('abort', onAbort);
    if (!completedNormally) {
      await (abortCancelPromise ?? cancelSafely(reader));
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore lock release errors
    }
  }

  if (signal.aborted) {
    throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
  }

  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

interface BoundedRawResponsePayload {
  bytes: Uint8Array<ArrayBuffer>;
  status: number;
  statusText: string;
  headers: Headers;
}

/**
 * Core API Client for handling HTTP requests to the WebbiOS API.
 * This class wraps the native `fetch` API, injects authentication headers,
 * and handles global 401 Unauthorized responses.
 */
export interface AppGatewaySseEvent {
  event: string;
  data: string;
  id?: string;
}

export interface AppGatewaySseResult {
  completed: boolean;
  interrupted: boolean;
  bytesRead: number;
  eventsCount: number;
  errorCode?: string;
  errorMessage?: string;
}

export interface StreamAppGatewaySseOptions extends Omit<RequestInit, 'signal'> {
  signal?: AbortSignal;
  maxBytes?: number;
  firstByteTimeoutMs?: number;
  idleTimeoutMs?: number;
  onEvent: (event: AppGatewaySseEvent) => void;
}

export class ApiClient {
  private endpoint: string;
  private token?: string;
  private refreshToken?: string;
  private authGeneration = 0;
  private authCleared = false;
  private refreshTimeoutMs: number;
  private refreshPromise?: Promise<boolean>;
  private refreshTokensPromise?: Promise<{
    ok: boolean;
    accessToken?: string;
    refreshToken?: string;
    startGeneration: number;
  }>;
  private activeRefreshController?: AbortController;
  private onTokenRefreshed?: (accessToken: string, refreshToken: string) => void;
  private refreshCallback?: () => void;

  /**
   * Initializes a new ApiClient instance.
   * @param options - Initialization configuration.
   */
  constructor(options: WebbiSDKOptions = {}) {
    const rawEndpoint = options.endpoint;
    const trimmedEndpoint = typeof rawEndpoint === 'string' ? rawEndpoint.trim() : '';
    if (rawEndpoint !== undefined && !trimmedEndpoint) {
      throw new Error('WebbiSDK endpoint must be a non-empty URL');
    }
    if (!trimmedEndpoint) {
      const browserHost =
        typeof globalThis !== 'undefined' &&
        typeof (globalThis as { window?: { location?: { hostname?: string } } }).window?.location?.hostname === 'string'
          ? (globalThis as { window: { location: { hostname: string } } }).window.location.hostname
          : null;
      const isNonLocalBrowser =
        browserHost !== null && browserHost !== '' && browserHost !== 'localhost' && browserHost !== '127.0.0.1';
      if (options.requireExplicitEndpoint || isNonLocalBrowser) {
        throw new Error('WebbiSDK requires an explicit trusted runtime endpoint URL');
      }
      this.endpoint = 'http://127.0.0.1:8787/v1/admin';
    } else {
      this.endpoint = trimmedEndpoint;
    }
    this.token = options.token;
    this.refreshTimeoutMs = normalizePositiveTimeoutMs(
      options.refreshTimeoutMs,
      DEFAULT_REFRESH_TIMEOUT_MS
    );
  }

  /**
   * Returns the configured Core API endpoint base URL.
   */
  getEndpoint(): string {
    return this.endpoint;
  }

  /**
   * Returns the current monotonic authentication generation counter.
   * Incremented on every external token change, account switch, or logout clear.
   */
  getAuthGeneration(): number {
    return this.authGeneration;
  }

  /**
   * Sets or updates the JWT access token for subsequent requests.
   * Increments auth generation so any in-flight refresh from an earlier session cannot resurrect stale credentials.
   * @param token - The JWT string (or empty string to clear).
   */
  setToken(token: string) {
    const normalized = typeof token === 'string' && token.length > 0 ? token : undefined;
    if (normalized === this.token && (!this.authCleared || normalized === undefined)) {
      if (normalized === undefined) {
        this.authCleared = true;
      }
      return;
    }
    this.authGeneration += 1;
    this.token = normalized;
    this.authCleared = normalized === undefined;
    if (normalized === undefined) {
      this.refreshPromise = undefined;
      this.refreshTokensPromise = undefined;
    }
  }

  /**
   * Sets or updates the Refresh token for automatic rotation.
   * Increments auth generation so any in-flight refresh from an earlier session cannot resurrect stale credentials.
   * @param token - The Refresh token string (or empty string to clear).
   */
  setRefreshToken(token: string) {
    const normalized = typeof token === 'string' && token.length > 0 ? token : undefined;
    if (normalized === this.refreshToken) {
      return;
    }
    this.authGeneration += 1;
    this.refreshToken = normalized;
    if (normalized === undefined) {
      this.refreshPromise = undefined;
      this.refreshTokensPromise = undefined;
    }
  }

  /**
   * Atomically replaces both access and refresh tokens for a newly authenticated session or account switch.
   * Advances auth generation and aborts any prior session's in-flight refresh to prevent cross-account resurrection.
   */
  setSessionTokens(accessToken: string, refreshToken: string) {
    this.authGeneration += 1;
    this.activeRefreshController?.abort();
    this.activeRefreshController = undefined;
    this.refreshPromise = undefined;
    this.refreshTokensPromise = undefined;
    this.token = typeof accessToken === 'string' && accessToken.length > 0 ? accessToken : undefined;
    this.refreshToken = typeof refreshToken === 'string' && refreshToken.length > 0 ? refreshToken : undefined;
    this.authCleared = this.token === undefined;
  }

  /**
   * Synchronously fences and clears all local SDK credentials without network side effects.
   */
  clearAuth(options: { abortInFlightRefresh?: boolean } = {}) {
    this.authGeneration += 1;
    this.authCleared = true;
    this.token = undefined;
    this.refreshToken = undefined;
    this.refreshPromise = undefined;
    this.refreshTokensPromise = undefined;
    if (options.abortInFlightRefresh !== false) {
      this.activeRefreshController?.abort();
      this.activeRefreshController = undefined;
    }
  }

  /**
   * Registers a callback that will be triggered when the SDK automatically refreshes the token.
   * @param cb - The callback function.
   */
  onTokensRefreshed(cb: (accessToken: string, refreshToken: string) => void) {
    this.onTokenRefreshed = cb;
  }

  /**
   * Registers a callback that will be triggered when an API request
   * fails with a 401 Unauthorized status code.
   * @param cb - The callback function.
   */
  setRefreshCallback(cb: () => void) {
    this.refreshCallback = cb;
  }

  private resolveAuthToken(): string | undefined {
    if (this.token) {
      return this.token;
    }
    if (this.authCleared) {
      return undefined;
    }
    return typeof localStorage !== 'undefined'
      ? localStorage.getItem('webbios_token') || localStorage.getItem('token') || undefined
      : undefined;
  }

  /**
   * Generation-fenced session logout with exact-session server revocation coordination.
   *
   * - Synchronously advances authGeneration and clears local SDK credentials so no in-flight
   *   refresh can restore tokens or invoke onTokenRefreshed after logout starts.
   * - If a token refresh was already in flight on the server when logout began, awaits its
   *   bounded completion (without applying rotated tokens locally) and revokes the exact
   *   rotated session token when server rotation won the race, or the original session token otherwise.
   * - Never invokes auto-refresh on logout failure and never masks server revocation errors.
   */
  async logoutSession(options: { skipServerRevoke?: boolean } = {}): Promise<any> {
    const prevToken = this.resolveAuthToken();
    const inFlightRefresh = this.refreshTokensPromise;
    const preLogoutGeneration = this.authGeneration;

    this.authGeneration += 1;
    this.authCleared = true;
    this.token = undefined;
    this.refreshToken = undefined;
    this.refreshPromise = undefined;
    this.refreshTokensPromise = undefined;

    if (options.skipServerRevoke) {
      this.activeRefreshController?.abort();
      this.activeRefreshController = undefined;
      return { success: true, revoked: false, skipped: true };
    }

    let rotatedAccessToken: string | undefined;
    if (inFlightRefresh) {
      try {
        const refreshResult = await inFlightRefresh;
        if (
          refreshResult &&
          refreshResult.startGeneration === preLogoutGeneration &&
          isValidOpaqueTokenString(refreshResult.accessToken)
        ) {
          rotatedAccessToken = refreshResult.accessToken;
        }
      } catch {
        // Proceed with revoking original session token if in-flight refresh failed
      }
    }

    const tokenToRevoke = rotatedAccessToken || prevToken;
    if (!isValidOpaqueTokenString(tokenToRevoke)) {
      return { success: false, revoked: false, error_code: 'NO_ACTIVE_SESSION_TOKEN' };
    }

    const logoutUrl = resolveTrustedCoreRequestUrl(this.endpoint, '/auth/logout');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.refreshTimeoutMs);
    unrefTimer(timer);

    try {
      const response = await fetch(logoutUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenToRevoke}`,
        },
        body: '{}',
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
      });

      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        await cancelSafely(response.body);
        throw new ApiHttpError('Redirect blocked on authenticated Core API request', 502, 'API_REDIRECT_BLOCKED');
      }

      const bytes = await readBoundedResponseBody(response, 8 * 1024, controller.signal);
      let parsed: Record<string, unknown> | null = null;
      if (bytes.byteLength > 0) {
        try {
          const decoded = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
          if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) {
            parsed = decoded as Record<string, unknown>;
          }
        } catch {
          parsed = null;
        }
      }

      if (!response.ok) {
        const errMsg =
          (typeof parsed?.error === 'string' && parsed.error) ||
          (typeof parsed?.message === 'string' && parsed.message) ||
          `HTTP error! status: ${response.status}`;
        const errCode = typeof parsed?.error_code === 'string' ? parsed.error_code : undefined;
        throw new ApiHttpError(errMsg, response.status, errCode, parsed ?? undefined);
      }

      if (parsed && (parsed.revoked === false || parsed.success === false)) {
        const errCode =
          typeof parsed.error_code === 'string' ? parsed.error_code : 'SESSION_NOT_REVOKED';
        throw new ApiHttpError(
          typeof parsed.error === 'string' ? parsed.error : 'Server did not confirm session revocation',
          409,
          errCode,
          parsed
        );
      }

      return parsed ?? { success: true };
    } catch (err) {
      if (controller.signal.aborted) {
        throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  private triggerLogout(): void {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('auth:logout'));
    }
    if (this.refreshCallback) {
      this.refreshCallback();
    }
  }

  /**
   * Performs a raw HTTP request to the configured API endpoint and parses JSON.
   *
   * @param path - The relative API path (e.g., `/auth/me`).
   * @param options - Standard Fetch API RequestInit options.
   * @returns A promise resolving to the parsed JSON response.
   * @throws Will throw an ApiHttpError if the response status is not OK (2xx).
   */
  async fetch(path: string, options: RequestInit = {}, _retried = false): Promise<any> {
    const targetUrl = resolveTrustedCoreRequestUrl(this.endpoint, path);
    const callerSignal = options.signal ?? undefined;
    if (callerSignal?.aborted) {
      throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
    }

    const reqGeneration = this.authGeneration;
    const headers = new Headers(options.headers || {});
    const authToken = this.resolveAuthToken();

    if (authToken) {
      headers.set('Authorization', `Bearer ${authToken}`);
    }

    if (!headers.has('Content-Type') && !(options.body instanceof FormData)) {
      headers.set('Content-Type', 'application/json');
    }

    const response = await fetch(targetUrl, {
      ...options,
      headers,
    });

    if (response.status === 401) {
      if (this.authGeneration !== reqGeneration) {
        await cancelSafely(response.body);
        throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
      }
      if (
        !_retried &&
        this.refreshToken &&
        !path.includes('/refresh-token') &&
        !path.includes('/auth/logout')
      ) {
        await cancelSafely(response.body);
        const refreshOutcome = await this.awaitRefreshForCaller(callerSignal, reqGeneration);
        if (refreshOutcome === 'aborted') {
          throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
        }
        if (this.authGeneration !== reqGeneration) {
          throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
        }
        if (refreshOutcome === 'refreshed') {
          if (callerSignal?.aborted) {
            throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
          }
          return this.fetch(path, options, true);
        }
        if (this.authGeneration === reqGeneration) {
          this.triggerLogout();
        }
        throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
      }

      if (callerSignal?.aborted) {
        await cancelSafely(response.body);
        throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
      }
      if (this.authGeneration === reqGeneration) {
        this.triggerLogout();
      }
    }

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      const errMsg =
        typeof data?.error === 'string' && data.error
          ? data.error
          : typeof data?.message === 'string' && data.message
            ? data.message
            : `HTTP error! status: ${response.status}`;
      const errCode = typeof data?.error_code === 'string' ? data.error_code : undefined;
      throw new ApiHttpError(errMsg, response.status, errCode, data);
    }

    return data;
  }

  /**
   * Executes a strictly scoped authenticated request against the Core Generic App Gateway
   * (`/v1/apps/:slug/*`) without weakening `/v1/admin` path confinement on `fetch()` or
   * exposing raw session credentials to callers/MFE modules.
   */
  async requestAppGateway(
    slug: string,
    path: string,
    options: RequestInit & { maxBytes?: number; timeoutMs?: number } = {},
    _retried = false
  ): Promise<any> {
    if (typeof slug !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(slug)) {
      throw new ApiHttpError('Invalid application slug', 400, 'INVALID_APP_SLUG');
    }

    let endpointUrl: URL;
    try {
      endpointUrl = new URL(this.endpoint);
    } catch {
      throw new ApiHttpError('Invalid Core API endpoint configuration', 500, 'INVALID_ENDPOINT');
    }
    const normalizedEndpointPath = endpointUrl.pathname.replace(/\/+$/, '');
    if (!normalizedEndpointPath.endsWith('/v1/admin')) {
      throw new ApiHttpError(
        'App Gateway requests require a Core API endpoint ending in /v1/admin',
        400,
        'INVALID_GATEWAY_BASE'
      );
    }
    const prefix = normalizedEndpointPath.slice(0, -'/v1/admin'.length);
    const appGatewayEndpoint = `${endpointUrl.origin}${prefix}/v1/apps/${slug}`;
    const targetUrl = resolveTrustedCoreRequestUrl(appGatewayEndpoint, path);

    const callerSignal = options.signal ?? undefined;
    if (callerSignal?.aborted) {
      throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
    }

    const maxBytes = normalizePositiveByteLimit(options.maxBytes, 2 * 1024 * 1024, HARD_RAW_MAX_BYTES);
    const timeoutMs = normalizePositiveTimeoutMs(options.timeoutMs, DEFAULT_RAW_TIMEOUT_MS);
    const reqGeneration = this.authGeneration;

    const headers = new Headers(options.headers || {});
    // Strip any caller-supplied auth or internal gateway identity headers fail-closed
    for (const forbidden of [
      'authorization',
      'x-webbios-delegation',
      'x-webbios-broker-proof',
      'x-webbios-broker-assertion',
      'x-webbios-instance-id',
    ]) {
      headers.delete(forbidden);
    }

    const authToken = this.resolveAuthToken();
    if (authToken) {
      headers.set('Authorization', `Bearer ${authToken}`);
    }
    if (!headers.has('Content-Type') && options.body !== undefined && !(options.body instanceof FormData)) {
      headers.set('Content-Type', 'application/json');
    }

    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    if (callerSignal) {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    unrefTimer(timer);

    try {
      const response = await fetch(targetUrl, {
        ...options,
        headers,
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
      });

      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        await cancelSafely(response.body);
        throw new ApiHttpError('Redirect blocked on App Gateway request', 502, 'API_REDIRECT_BLOCKED');
      }

      if (response.status === 401) {
        if (this.authGeneration !== reqGeneration) {
          await cancelSafely(response.body);
          throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
        }
        if (!_retried && this.refreshToken) {
          await cancelSafely(response.body);
          const refreshOutcome = await this.awaitRefreshForCaller(callerSignal, reqGeneration);
          if (refreshOutcome === 'aborted') {
            throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
          }
          if (this.authGeneration !== reqGeneration) {
            throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
          }
          if (refreshOutcome === 'refreshed') {
            if (callerSignal?.aborted) {
              throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
            }
            return this.requestAppGateway(slug, path, options, true);
          }
          if (this.authGeneration === reqGeneration) {
            this.triggerLogout();
          }
          throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
        }
        if (this.authGeneration === reqGeneration) {
          this.triggerLogout();
        }
      }

      const bytes = await readBoundedResponseBody(response, maxBytes, controller.signal);
      let data: any = {};
      if (bytes.byteLength > 0) {
        try {
          data = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          data = {};
        }
      }

      if (!response.ok) {
        const errMsg =
          typeof data?.error === 'string' && data.error
            ? data.error
            : typeof data?.message === 'string' && data.message
              ? data.message
              : `HTTP error! status: ${response.status}`;
        const errCode = typeof data?.error_code === 'string' ? data.error_code : undefined;
        throw new ApiHttpError(errMsg, response.status, errCode, data);
      }

      return data;
    } catch (err) {
      if (err instanceof ApiHttpError) {
        throw err;
      }
      if (controller.signal.aborted) {
        throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    }
  }

  /**
   * Bounded SSE streaming client for authenticated App Gateway routes declaring
   * `responseMode: "stream-sse"` (`/v1/admin/apps/:slug/*`).
   * Never labels interrupted, aborted, or incomplete streams as `completed: true`.
   */
  async streamAppGatewaySse(
    slug: string,
    path: string,
    options: StreamAppGatewaySseOptions,
    _retried = false
  ): Promise<AppGatewaySseResult> {
    if (typeof slug !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(slug)) {
      throw new ApiHttpError('Invalid application slug', 400, 'INVALID_APP_SLUG');
    }
    let endpointUrl: URL;
    try {
      endpointUrl = new URL(this.endpoint);
    } catch {
      throw new ApiHttpError('Invalid Core API endpoint configuration', 500, 'INVALID_ENDPOINT');
    }
    const normalizedEndpointPath = endpointUrl.pathname.replace(/\/+$/, '');
    if (!normalizedEndpointPath.endsWith('/v1/admin')) {
      throw new ApiHttpError(
        'App Gateway SSE requests require a Core API endpoint ending in /v1/admin',
        400,
        'INVALID_GATEWAY_BASE'
      );
    }
    const appGatewayEndpoint = `${endpointUrl.origin}${normalizedEndpointPath}/apps/${slug}`;
    const targetUrl = resolveTrustedCoreRequestUrl(appGatewayEndpoint, path);

    const callerSignal = options.signal;
    if (callerSignal?.aborted) {
      return { completed: false, interrupted: true, bytesRead: 0, eventsCount: 0, errorCode: 'CLIENT_ABORTED' };
    }

    const maxBytes = normalizePositiveByteLimit(options.maxBytes, 512 * 1024, 512 * 1024);
    const firstByteTimeoutMs = normalizePositiveTimeoutMs(options.firstByteTimeoutMs, 15_000);
    const idleTimeoutMs = normalizePositiveTimeoutMs(options.idleTimeoutMs, 20_000);
    const reqGeneration = this.authGeneration;

    const headers = new Headers(options.headers || {});
    for (const forbidden of [
      'authorization',
      'x-webbios-delegation',
      'x-webbios-broker-proof',
      'x-webbios-broker-assertion',
      'x-webbios-instance-id',
    ]) {
      headers.delete(forbidden);
    }
    const authToken = this.resolveAuthToken();
    if (authToken) {
      headers.set('Authorization', `Bearer ${authToken}`);
    }
    headers.set('Accept', 'text/event-stream');
    if (!headers.has('Content-Type') && options.body !== undefined && !(options.body instanceof FormData)) {
      headers.set('Content-Type', 'application/json');
    }

    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    if (callerSignal) {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => controller.abort(), firstByteTimeoutMs);
    unrefTimer(timer);

    const { onEvent, maxBytes: _mb, firstByteTimeoutMs: _fb, idleTimeoutMs: _it, signal: _s, ...fetchInit } = options;

    try {
      const response = await fetch(targetUrl, {
        ...fetchInit,
        headers,
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
      });

      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }

      if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
        await cancelSafely(response.body);
        throw new ApiHttpError('Redirect blocked on App Gateway SSE request', 502, 'API_REDIRECT_BLOCKED');
      }

      if (response.status === 401) {
        if (this.authGeneration !== reqGeneration) {
          await cancelSafely(response.body);
          throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
        }
        if (!_retried && this.refreshToken) {
          await cancelSafely(response.body);
          const refreshOutcome = await this.awaitRefreshForCaller(callerSignal, reqGeneration);
          if (refreshOutcome === 'aborted') {
            return { completed: false, interrupted: true, bytesRead: 0, eventsCount: 0, errorCode: 'CLIENT_ABORTED' };
          }
          if (this.authGeneration !== reqGeneration) {
            throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
          }
          if (refreshOutcome === 'refreshed') {
            return this.streamAppGatewaySse(slug, path, options, true);
          }
          if (this.authGeneration === reqGeneration) {
            this.triggerLogout();
          }
          throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
        }
        if (this.authGeneration === reqGeneration) {
          this.triggerLogout();
        }
      }

      if (!response.ok) {
        const errBytes = await readBoundedResponseBody(response, 64 * 1024, controller.signal);
        let data: any = {};
        if (errBytes.byteLength > 0) {
          try {
            data = JSON.parse(new TextDecoder().decode(errBytes));
          } catch {
            data = {};
          }
        }
        const errMsg =
          typeof data?.error === 'string' && data.error
            ? data.error
            : typeof data?.message === 'string' && data.message
              ? data.message
              : `HTTP error! status: ${response.status}`;
        const errCode = typeof data?.error_code === 'string' ? data.error_code : undefined;
        throw new ApiHttpError(errMsg, response.status, errCode, data);
      }

      const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (contentType !== 'text/event-stream' || !response.body) {
        await cancelSafely(response.body);
        throw new ApiHttpError('Expected text/event-stream response', 502, 'INVALID_STREAM_CONTENT_TYPE');
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let bytesRead = 0;
      let eventsCount = 0;
      let sawDone = false;
      let terminalErrorCode: string | undefined;
      let terminalErrorMessage: string | undefined;

      const resetIdleTimer = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), idleTimeoutMs);
        unrefTimer(timer);
      };

      const dispatchFrame = (rawFrame: string) => {
        const lines = rawFrame.split(/\r?\n/);
        let eventName = 'message';
        let eventId: string | undefined;
        const dataLines: string[] = [];
        for (const line of lines) {
          if (!line || line.startsWith(':')) continue;
          const colonIdx = line.indexOf(':');
          const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
          const rawVal = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
          const val = rawVal.startsWith(' ') ? rawVal.slice(1) : rawVal;
          if (field === 'event') eventName = val || 'message';
          else if (field === 'data') dataLines.push(val);
          else if (field === 'id') eventId = val;
        }
        if (dataLines.length === 0) return;
        const data = dataLines.join('\n');
        eventsCount += 1;
        if (eventName === 'done' || data === '[DONE]') {
          sawDone = true;
        } else if (eventName === 'error') {
          try {
            const parsed = JSON.parse(data);
            if (typeof parsed?.code === 'string') terminalErrorCode = parsed.code;
            if (typeof parsed?.message === 'string') terminalErrorMessage = parsed.message;
          } catch {
            terminalErrorCode = 'STREAM_ERROR';
          }
        }
        onEvent({ event: eventName, data, ...(eventId !== undefined ? { id: eventId } : {}) });
      };

      resetIdleTimer();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          bytesRead += value.byteLength;
          if (bytesRead > maxBytes) {
            await cancelSafely(response.body);
            return {
              completed: false,
              interrupted: true,
              bytesRead,
              eventsCount,
              errorCode: 'STREAM_BYTE_LIMIT_EXCEEDED',
              errorMessage: 'SSE response exceeded client byte limit',
            };
          }
          resetIdleTimer();
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split(/\r?\n\r?\n/);
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            if (frame.trim()) dispatchFrame(frame);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          dispatchFrame(buffer);
        }
      } catch {
        return {
          completed: false,
          interrupted: true,
          bytesRead,
          eventsCount,
          errorCode: callerSignal?.aborted ? 'CLIENT_ABORTED' : 'STREAM_INTERRUPTED',
        };
      } finally {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      }

      if (terminalErrorCode) {
        return {
          completed: false,
          interrupted: true,
          bytesRead,
          eventsCount,
          errorCode: terminalErrorCode,
          errorMessage: terminalErrorMessage,
        };
      }

      return {
        completed: sawDone,
        interrupted: !sawDone,
        bytesRead,
        eventsCount,
        ...(!sawDone ? { errorCode: 'STREAM_INCOMPLETE' } : {}),
      };
    } catch (err) {
      if (err instanceof ApiHttpError) {
        throw err;
      }
      if (controller.signal.aborted) {
        return {
          completed: false,
          interrupted: true,
          bytesRead: 0,
          eventsCount: 0,
          errorCode: callerSignal?.aborted ? 'CLIENT_ABORTED' : 'STREAM_TIMEOUT',
        };
      }
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    }
  }

  /**
   * Internal bounded single-pass raw fetch covering headers, optional single-retry 401 refresh,
   * and full actual streamed body consumption under ONE deadline and byte cap (zero duplicate buffering).
   */
  private async fetchRawBoundedBytes(
    path: string,
    options: RawFetchOptions = {}
  ): Promise<BoundedRawResponsePayload> {
    const targetUrl = resolveTrustedCoreRequestUrl(this.endpoint, path);
    const maxBytes = normalizePositiveByteLimit(options.maxBytes, DEFAULT_RAW_MAX_BYTES, HARD_RAW_MAX_BYTES);
    const timeoutMs = normalizePositiveTimeoutMs(options.timeoutMs, DEFAULT_RAW_TIMEOUT_MS);

    const externalSignal = options.signal ?? undefined;
    if (externalSignal?.aborted) {
      throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    unrefTimer(timer);

    const { maxBytes: _mb, timeoutMs: _tm, signal: _sig, headers: rawHeaders, ...fetchInit } = options;
    const reqGeneration = this.authGeneration;

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (controller.signal.aborted || externalSignal?.aborted) {
          throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
        }
        if (attempt > 0 && this.authGeneration !== reqGeneration) {
          throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
        }

        const headers = new Headers(rawHeaders || {});
        const authToken = this.resolveAuthToken();
        if (authToken) {
          headers.set('Authorization', `Bearer ${authToken}`);
        }

        let response: Response;
        try {
          response = await fetch(targetUrl, {
            ...fetchInit,
            headers,
            redirect: 'manual',
            signal: controller.signal,
          });
        } catch (err) {
          if (controller.signal.aborted || externalSignal?.aborted) {
            throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
          }
          throw err;
        }

        if (controller.signal.aborted || externalSignal?.aborted) {
          await cancelSafely(response.body);
          throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
        }

        if (
          response.type === 'opaqueredirect' ||
          (response.status >= 300 && response.status < 400)
        ) {
          await cancelSafely(response.body);
          throw new ApiHttpError(
            'Redirect blocked on authenticated Core API request',
            502,
            'API_REDIRECT_BLOCKED'
          );
        }

        if (response.status === 401) {
          await cancelSafely(response.body);
          if (controller.signal.aborted || externalSignal?.aborted) {
            throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
          }
          if (this.authGeneration !== reqGeneration) {
            // Session was cleared or switched to another account while this request was in flight;
            // never trigger refresh or force-logout against the newer session.
            throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
          }
          if (
            attempt === 0 &&
            this.refreshToken &&
            !path.includes('/refresh-token') &&
            !path.includes('/auth/logout')
          ) {
            const refreshOutcome = await this.awaitRefreshForCaller(controller.signal, reqGeneration);
            if (refreshOutcome === 'aborted' || controller.signal.aborted || externalSignal?.aborted) {
              throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
            }
            if (this.authGeneration !== reqGeneration) {
              throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
            }
            if (refreshOutcome === 'refreshed') {
              continue;
            }
          }
          if (this.authGeneration === reqGeneration) {
            this.triggerLogout();
          }
          throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
        }

        if (!response.ok) {
          let errMsg = `HTTP error! status: ${response.status}`;
          let errCode: string | undefined;
          let errData: unknown;
          try {
            const errBytes = await readBoundedResponseBody(response, 8 * 1024, controller.signal);
            const errJson = JSON.parse(new TextDecoder().decode(errBytes)) as Record<string, unknown>;
            errData = errJson;
            if (typeof errJson?.error === 'string' && errJson.error) errMsg = errJson.error;
            else if (typeof errJson?.message === 'string' && errJson.message) errMsg = errJson.message;
            if (typeof errJson?.error_code === 'string') errCode = errJson.error_code;
          } catch (err) {
            if (controller.signal.aborted || externalSignal?.aborted) {
              throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
            }
            if (err instanceof ApiHttpError && err.errorCode === 'REQUEST_ABORTED') {
              throw err;
            }
            // keep sanitized status error
          }
          throw new ApiHttpError(errMsg, response.status, errCode, errData);
        }

        // Enforce actual streamed byte cap and deadline through full body consumption BEFORE cleanup
        const bytes = await readBoundedResponseBody(response, maxBytes, controller.signal);
        if (controller.signal.aborted || externalSignal?.aborted) {
          throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
        }

        return {
          bytes,
          status: response.status,
          statusText: response.statusText,
          headers: new Headers(response.headers),
        };
      }

      throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  /**
   * Performs an authenticated raw HTTP request strictly against the trusted Core API origin,
   * returning a bounded buffered `Response` after enforcing streamed byte cap and deadline
   * through full body consumption.
   *
   * Security invariants (WP-P2-04 / F-R19-01 / F-R19-02):
   * - Single-leading-slash relative path bound to exact Core API origin (HTTPS except local dev).
   * - `redirect: 'manual'` blocks 3xx / opaque redirects fail-closed (prevents Bearer token forwarding).
   * - Enforces finite positive `maxBytes` (`<= 15 MiB` hard cap) and `timeoutMs` (`250..30000ms`)
   *   through full body consumption; non-hanging stream cancellation; no stale success after abort.
   * - Preserves single-flight / single-retry 401 token refresh and logout semantics without
   *   allowing a canceled caller to retry or abort a shared refresh for other waiters.
   */
  async fetchRaw(path: string, options: RawFetchOptions = {}): Promise<Response> {
    const payload = await this.fetchRawBoundedBytes(path, options);
    const body = NULL_BODY_STATUSES.has(payload.status) ? null : payload.bytes;
    return new Response(body, {
      status: payload.status,
      statusText: payload.statusText,
      headers: payload.headers,
    });
  }

  /**
   * Fetches an authenticated binary payload from a trusted Core API path with strict
   * streamed byte caps (`<= maxBytes`), deadline through body consumption, and redirect blocking,
   * avoiding duplicate response buffering.
   */
  async getBlob(
    path: string,
    options: { maxBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<BoundedBlobResult> {
    const payload = await this.fetchRawBoundedBytes(path, {
      method: 'GET',
      maxBytes: options.maxBytes,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });

    const contentType = payload.headers.get('content-type') || 'application/octet-stream';
    const contentDisposition = payload.headers.get('content-disposition');
    const blob = new Blob([payload.bytes], { type: 'application/octet-stream' });

    return {
      blob,
      bytes: payload.bytes,
      contentType,
      contentDisposition,
      byteLength: payload.bytes.byteLength,
    };
  }

  /**
   * Awaits the shared single-flight token refresh while respecting the caller's own AbortSignal.
   * A canceled waiter returns `'aborted'` immediately without canceling the shared refresh for
   * other active waiters, and must never retry or receive stale success.
   */
  private async awaitRefreshForCaller(
    callerSignal?: AbortSignal,
    expectedGeneration?: number
  ): Promise<'refreshed' | 'failed' | 'aborted'> {
    if (callerSignal?.aborted) {
      return 'aborted';
    }
    if (expectedGeneration !== undefined && this.authGeneration !== expectedGeneration) {
      return 'failed';
    }

    const sharedPromise = this.tryRefresh(expectedGeneration);
    if (!callerSignal) {
      return (await sharedPromise) ? 'refreshed' : 'failed';
    }

    let onAbort: (() => void) | undefined;
    try {
      const abortPromise = new Promise<'aborted'>((resolve) => {
        if (callerSignal.aborted) {
          resolve('aborted');
          return;
        }
        onAbort = () => resolve('aborted');
        callerSignal.addEventListener('abort', onAbort, { once: true });
      });

      const refreshOutcome = sharedPromise.then((ok): 'refreshed' | 'failed' =>
        ok ? 'refreshed' : 'failed'
      );
      const winner = await Promise.race([refreshOutcome, abortPromise]);
      if (callerSignal.aborted) {
        return 'aborted';
      }
      return winner;
    } finally {
      if (onAbort) {
        callerSignal.removeEventListener('abort', onAbort);
      }
    }
  }

  /**
   * Executes a generation-fenced single-flight token refresh strictly against the trusted Core endpoint
   * with bounded lifetime, redirect blocking, bounded response size, strict token validation, and zero
   * credential resurrection if logout or account switch advances authGeneration while in flight.
   */
  private tryRefresh(expectedGeneration?: number): Promise<boolean> {
    if (expectedGeneration !== undefined && this.authGeneration !== expectedGeneration) {
      return Promise.resolve(false);
    }
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    const startGeneration = this.authGeneration;
    const currentRefreshToken = this.refreshToken;
    if (!isValidOpaqueTokenString(currentRefreshToken)) {
      return Promise.resolve(false);
    }

    let refreshUrl: string;
    try {
      refreshUrl = resolveTrustedCoreRequestUrl(this.endpoint, '/auth/refresh-token');
    } catch {
      return Promise.resolve(false);
    }

    const refreshTimeoutMs = this.refreshTimeoutMs;
    const refreshController = new AbortController();
    this.activeRefreshController = refreshController;

    let tokenRun!: Promise<{
      ok: boolean;
      accessToken?: string;
      refreshToken?: string;
      startGeneration: number;
    }>;

    tokenRun = (async () => {
      const timer = setTimeout(() => refreshController.abort(), refreshTimeoutMs);
      unrefTimer(timer);

      try {
        const res = await fetch(refreshUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken: currentRefreshToken }),
          redirect: 'manual',
          credentials: 'omit',
          cache: 'no-store',
          signal: refreshController.signal,
        });

        if (
          res.type === 'opaqueredirect' ||
          (res.status >= 300 && res.status < 400)
        ) {
          await cancelSafely(res.body);
          return { ok: false, startGeneration };
        }

        if (!res.ok) {
          await cancelSafely(res.body);
          return { ok: false, startGeneration };
        }

        const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (contentType !== 'application/json' && !contentType.endsWith('+json')) {
          await cancelSafely(res.body);
          return { ok: false, startGeneration };
        }

        const bytes = await readBoundedResponseBody(
          res,
          MAX_REFRESH_RESPONSE_BYTES,
          refreshController.signal
        );
        if (refreshController.signal.aborted) {
          return { ok: false, startGeneration };
        }

        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        const parsed: unknown = JSON.parse(decoded);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return { ok: false, startGeneration };
        }

        const record = parsed as Record<string, unknown>;
        if (
          !isValidOpaqueTokenString(record.accessToken) ||
          !isValidOpaqueTokenString(record.refreshToken)
        ) {
          return { ok: false, startGeneration };
        }

        // Generation fence: if logout or account switch occurred while refresh was in flight,
        // NEVER overwrite local tokens or invoke onTokenRefreshed. Expose rotated accessToken
        // strictly to logoutSession() so the server-side rotated session can still be revoked.
        if (this.authGeneration !== startGeneration) {
          return {
            ok: false,
            accessToken: record.accessToken,
            refreshToken: record.refreshToken,
            startGeneration,
          };
        }

        this.token = record.accessToken;
        this.refreshToken = record.refreshToken;
        this.authCleared = false;

        if (this.onTokenRefreshed) {
          this.onTokenRefreshed(record.accessToken, record.refreshToken);
        }
        return {
          ok: true,
          accessToken: record.accessToken,
          refreshToken: record.refreshToken,
          startGeneration,
        };
      } catch {
        return { ok: false, startGeneration };
      } finally {
        clearTimeout(timer);
        if (this.activeRefreshController === refreshController) {
          this.activeRefreshController = undefined;
        }
        if (this.refreshTokensPromise === tokenRun) {
          this.refreshTokensPromise = undefined;
        }
      }
    })();

    let sharedRun!: Promise<boolean>;
    sharedRun = tokenRun
      .then((res) => res.ok && this.authGeneration === startGeneration)
      .finally(() => {
        if (this.refreshPromise === sharedRun) {
          this.refreshPromise = undefined;
        }
      });

    this.refreshTokensPromise = tokenRun;
    this.refreshPromise = sharedRun;
    return sharedRun;
  }

  /**
   * Performs an HTTP GET request.
   *
   * @param path - The relative API path.
   * @param options - Additional Fetch options.
   * @returns The parsed JSON response.
   */
  async get(path: string, options?: RequestInit) {
    return this.fetch(path, { ...options, method: 'GET' });
  }

  /**
   * Performs an HTTP POST request.
   *
   * @param path - The relative API path.
   * @param body - The request payload (will be stringified as JSON).
   * @param options - Additional Fetch options.
   * @returns The parsed JSON response.
   */
  async post(path: string, body: any, options?: RequestInit) {
    const isFormData = body instanceof FormData;
    return this.fetch(path, {
      ...options,
      method: 'POST',
      body: isFormData ? body : JSON.stringify(body),
    });
  }

  /**
   * Performs an HTTP PUT request.
   *
   * @param path - The relative API path.
   * @param body - The request payload (will be stringified as JSON).
   * @param options - Additional Fetch options.
   * @returns The parsed JSON response.
   */
  async put(path: string, body: any, options?: RequestInit) {
    const isFormData = body instanceof FormData;
    return this.fetch(path, {
      ...options,
      method: 'PUT',
      body: isFormData ? body : JSON.stringify(body),
    });
  }

  /**
   * Performs an HTTP DELETE request.
   *
   * @param path - The relative API path.
   * @param options - Additional Fetch options.
   * @returns The parsed JSON response.
   */
  async delete(path: string, options?: RequestInit) {
    return this.fetch(path, { ...options, method: 'DELETE' });
  }
}
