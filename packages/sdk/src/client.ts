/**
 * Configuration options for the WebbiSDK initialization.
 */
export interface WebbiSDKOptions {
  /**
   * The base URL for the WebbiOS API.
   * Defaults to 'http://127.0.0.1:8787/v1/admin' in development.
   */
  endpoint?: string;
  /**
   * Optional initial authentication token (JWT).
   */
  token?: string;
}

export interface RawFetchOptions extends RequestInit {
  /** Maximum actual streamed response bytes allowed (default 10 MiB, hard cap 15 MiB). */
  maxBytes?: number;
  /** Request timeout in ms (clamped 250..30000ms, default 15000ms). */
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
const MIN_RAW_TIMEOUT_MS = 250;
const MAX_RAW_TIMEOUT_MS = 30_000;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_TOKEN_QUERY_RE = /(?:^|[?&])(?:token|access_token|jwt|auth_token|api_key)=/i;

export function resolveTrustedCoreRequestUrl(endpoint: string, path: string): string {
  if (typeof path !== 'string' || !path) {
    throw new Error('API request path must be a non-empty string');
  }
  if (CONTROL_CHARS_RE.test(path) || path.includes('\\')) {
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

  let baseUrl: URL;
  try {
    baseUrl = new URL(endpoint);
  } catch {
    throw new Error('Invalid Core API endpoint configuration');
  }
  if (baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') {
    throw new Error('Unsupported Core API endpoint protocol');
  }
  if (baseUrl.username || baseUrl.password) {
    throw new Error('Core API endpoint must not contain embedded credentials');
  }

  const normalizedEndpoint = endpoint.replace(/\/+$/, '');
  const fullStr = `${normalizedEndpoint}${path}`;
  let resolved: URL;
  try {
    resolved = new URL(fullStr);
  } catch {
    throw new Error('Failed to resolve trusted Core API URL');
  }
  if (resolved.origin !== baseUrl.origin) {
    throw new Error('Request URL escaped trusted Core API origin');
  }
  return resolved.toString();
}

async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal
): Promise<Uint8Array> {
  if (signal.aborted) {
    if (response.body) {
      await response.body.cancel().catch(() => {});
    }
    throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
  }

  const clHeader = response.headers.get('content-length');
  if (clHeader !== null) {
    const trimmed = clHeader.trim();
    if (!/^\d+$/.test(trimmed)) {
      if (response.body) {
        await response.body.cancel().catch(() => {});
      }
      throw new ApiHttpError('Invalid Content-Length header on media response', 502, 'INVALID_CONTENT_LENGTH');
    }
    if (Number(trimmed) > maxBytes) {
      if (response.body) {
        await response.body.cancel().catch(() => {});
      }
      throw new ApiHttpError(
        `Response size exceeds maximum allowed limit of ${maxBytes} bytes`,
        413,
        'API_RESPONSE_TOO_LARGE'
      );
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
    void reader.cancel().catch(() => {});
    if (abortReject) {
      abortReject(new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED'));
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        throw new ApiHttpError('Request aborted or timed out', 408, 'REQUEST_ABORTED');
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
        await reader.cancel().catch(() => {});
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
    try {
      reader.releaseLock();
    } catch {
      // ignore lock release errors
    }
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
 * Core API Client for handling HTTP requests to the WebbiOS API.
 * This class wraps the native `fetch` API, injects authentication headers,
 * and handles global 401 Unauthorized responses.
 */
export class ApiClient {
  private endpoint: string;
  private token?: string;
  private refreshToken?: string;
  private refreshPromise?: Promise<any>;
  private onTokenRefreshed?: (accessToken: string, refreshToken: string) => void;
  private refreshCallback?: () => void;

  /**
   * Initializes a new ApiClient instance.
   * @param options - Initialization configuration.
   */
  constructor(options: WebbiSDKOptions = {}) {
    this.endpoint = options.endpoint || 'http://127.0.0.1:8787/v1/admin';
    this.token = options.token;
  }

  /**
   * Returns the configured Core API endpoint base URL.
   */
  getEndpoint(): string {
    return this.endpoint;
  }

  /**
   * Sets or updates the JWT access token for subsequent requests.
   * @param token - The JWT string.
   */
  setToken(token: string) {
    this.token = token;
  }

  /**
   * Sets or updates the Refresh token for automatic rotation.
   * @param token - The Refresh token string.
   */
  setRefreshToken(token: string) {
    this.refreshToken = token;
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
    return (
      this.token ||
      (typeof localStorage !== 'undefined'
        ? localStorage.getItem('webbios_token') || localStorage.getItem('token') || undefined
        : undefined)
    );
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
      if (!_retried && this.refreshToken && !path.includes('/refresh-token')) {
        const refreshed = await this.tryRefresh();
        if (refreshed) {
          return this.fetch(path, options, true);
        }
      }

      this.triggerLogout();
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
   * Performs an authenticated raw HTTP request strictly against the trusted Core API origin.
   *
   * Security invariants (WP-P2-04):
   * - Single-leading-slash relative path bound to exact Core API origin (no external URLs, no token query).
   * - `redirect: 'manual'` blocks 3xx / opaque redirects fail-closed (prevents Bearer token forwarding).
   * - Preserves single-retry 401 token refresh semantics without infinite loops.
   * - Enforces bounded timeout (`timeoutMs`).
   */
  async fetchRaw(path: string, options: RawFetchOptions = {}, _retried = false): Promise<Response> {
    const targetUrl = resolveTrustedCoreRequestUrl(this.endpoint, path);
    const timeoutMs = Math.max(
      MIN_RAW_TIMEOUT_MS,
      Math.min(MAX_RAW_TIMEOUT_MS, Math.floor(options.timeoutMs ?? DEFAULT_RAW_TIMEOUT_MS))
    );

    const headers = new Headers(options.headers || {});
    const authToken = this.resolveAuthToken();
    if (authToken) {
      headers.set('Authorization', `Bearer ${authToken}`);
    }

    const controller = new AbortController();
    const externalSignal = options.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const { maxBytes: _mb, timeoutMs: _tm, ...fetchInit } = options;
      const response = await fetch(targetUrl, {
        ...fetchInit,
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });

      if (
        response.type === 'opaqueredirect' ||
        (response.status >= 300 && response.status < 400)
      ) {
        if (response.body) {
          await response.body.cancel().catch(() => {});
        }
        throw new ApiHttpError('Redirect blocked on authenticated Core API request', 502, 'API_REDIRECT_BLOCKED');
      }

      if (response.status === 401) {
        if (response.body) {
          await response.body.cancel().catch(() => {});
        }
        if (!_retried && this.refreshToken && !path.includes('/refresh-token')) {
          const refreshed = await this.tryRefresh();
          if (refreshed) {
            return this.fetchRaw(path, options, true);
          }
        }
        this.triggerLogout();
        throw new ApiHttpError('Unauthorized', 401, 'UNAUTHORIZED');
      }

      if (!response.ok) {
        let errMsg = `HTTP error! status: ${response.status}`;
        let errCode: string | undefined;
        try {
          const errBytes = await readBoundedResponseBody(response, 8 * 1024, controller.signal);
          const errJson = JSON.parse(new TextDecoder().decode(errBytes)) as Record<string, unknown>;
          if (typeof errJson?.error === 'string' && errJson.error) errMsg = errJson.error;
          else if (typeof errJson?.message === 'string' && errJson.message) errMsg = errJson.message;
          if (typeof errJson?.error_code === 'string') errCode = errJson.error_code;
        } catch {
          // keep sanitized status error
        }
        throw new ApiHttpError(errMsg, response.status, errCode);
      }

      return response;
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  /**
   * Fetches an authenticated binary payload from a trusted Core API path with strict
   * streamed byte caps (`<= maxBytes`), timeout, and redirect blocking.
   */
  async getBlob(
    path: string,
    options: { maxBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<BoundedBlobResult> {
    const maxBytes = Math.max(
      1024,
      Math.min(HARD_RAW_MAX_BYTES, Math.floor(options.maxBytes ?? DEFAULT_RAW_MAX_BYTES))
    );
    const timeoutMs = Math.max(
      MIN_RAW_TIMEOUT_MS,
      Math.min(MAX_RAW_TIMEOUT_MS, Math.floor(options.timeoutMs ?? DEFAULT_RAW_TIMEOUT_MS))
    );

    const controller = new AbortController();
    const externalSignal = options.signal;
    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await this.fetchRaw(path, {
        method: 'GET',
        maxBytes,
        timeoutMs,
        signal: controller.signal,
      });

      const bytes = await readBoundedResponseBody(response, maxBytes, controller.signal);
      const contentType = response.headers.get('content-type') || 'application/octet-stream';
      const contentDisposition = response.headers.get('content-disposition');
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy], { type: 'application/octet-stream' });

      return {
        blob,
        bytes: copy,
        contentType,
        contentDisposition,
        byteLength: copy.byteLength,
      };
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  private async tryRefresh(): Promise<boolean> {
    if (this.refreshPromise) {
      return this.refreshPromise.then(() => true).catch(() => false);
    }

    this.refreshPromise = fetch(`${this.endpoint}/auth/refresh-token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: this.refreshToken }),
    }).then(async (res) => {
      if (!res.ok) throw new Error('Refresh failed');
      const data = await res.json();

      this.token = data.accessToken;
      this.refreshToken = data.refreshToken;

      if (this.onTokenRefreshed) {
        this.onTokenRefreshed(data.accessToken, data.refreshToken);
      }
    });

    try {
      await this.refreshPromise;
      return true;
    } catch {
      return false;
    } finally {
      this.refreshPromise = undefined;
    }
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
