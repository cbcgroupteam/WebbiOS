/**
 * Generic App Transport Abstraction & Authenticated HTTPS Custom Domain Transport (WP-P2-02A).
 *
 * Security invariants (ADR-TRANSPORT-001 & F-R5-06):
 * - Target hostnames MUST pass strict provisioned DNS hostname validation (no raw client/manifest host,
 *   no IP literals, no localhost, no *.workers.dev / *.pages.dev, no port/scheme).
 * - Outbound requests ALWAYS use `redirect: 'manual'` and fail closed (502) on any 3xx redirect.
 * - Outbound headers use a strict allowlist (never forward Authorization, Cookie, Host, X-Forwarded-*,
 *   hop-by-hop headers, or client-supplied identity/delegation headers).
 * - Enforces actual streamed byte caps (256 KiB request, 2 MiB response) even when Content-Length is
 *   absent or spoofed, with a single deadline covering both headers and body read + active cancellation.
 * - Blocks executable HTML/SVG/XML/script content types on the Core API origin, filters response
 *   headers through an explicit allowlist, enforces `nosniff`, `CSP`, and `Cache-Control: private, no-store`
 *   on authenticated responses.
 */

import { isValidProvisionedOriginHost } from '../foundation/registry-repo';

export const MAX_GATEWAY_REQUEST_BYTES = 256 * 1024; // 256 KiB
export const MAX_GATEWAY_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_GATEWAY_TIMEOUT_MS = 8_000;
export const MIN_GATEWAY_TIMEOUT_MS = 1_000;
export const MAX_GATEWAY_TIMEOUT_MS = 15_000;

export const GATEWAY_DELEGATION_HEADER = 'X-WebbiOS-Delegation';
export const GATEWAY_INSTANCE_HEADER = 'X-WebbiOS-Instance';
export const GATEWAY_CORRELATION_HEADER = 'X-Correlation-Id';

const ALLOWED_OUTBOUND_REQUEST_HEADERS = new Set([
  'content-type',
  'accept',
  'accept-language',
  'idempotency-key',
  'if-none-match',
  'if-modified-since',
]);

const ALLOWED_UPSTREAM_RESPONSE_HEADERS = new Set([
  'content-type',
  'etag',
  'last-modified',
  'content-language',
  'retry-after',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
]);

const UNSAFE_EXECUTABLE_MIME_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/xml',
  'application/xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'text/ecmascript',
  'application/ecmascript',
  'text/css',
  'text/xsl',
  'application/xslt+xml',
  'multipart/x-mixed-replace',
  'application/x-httpd-php',
]);

const SAFE_PUBLIC_CACHE_CONTROL_RE = /^(?:no-store|no-cache|public,\s*max-age=(\d{1,3})(?:,\s*must-revalidate)?)$/i;

export type GatewayTransportErrorStatus = 400 | 413 | 502 | 504;

export class GatewayTransportError extends Error {
  readonly status: GatewayTransportErrorStatus;
  readonly code: string;

  constructor(status: GatewayTransportErrorStatus, code: string, message: string) {
    super(message);
    this.name = 'GatewayTransportError';
    this.status = status;
    this.code = code;
  }
}

export interface AppTransportTarget {
  appSlug: string;
  instanceId: string;
  releaseVersion: string;
  transportType: 'https-custom-domain';
  endpoint: string; // Provisioned exact bare DNS hostname from wb_provisioned_hosts
}

export interface AppTransport {
  invoke(target: AppTransportTarget, request: Request, timeoutMs: number): Promise<Response>;
}

export function resolveGatewayTimeoutMs(rawValue?: string): number {
  if (!rawValue || !rawValue.trim()) {
    return DEFAULT_GATEWAY_TIMEOUT_MS;
  }
  const parsed = Number(rawValue.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_GATEWAY_TIMEOUT_MS;
  }
  const rounded = Math.floor(parsed);
  return Math.max(MIN_GATEWAY_TIMEOUT_MS, Math.min(MAX_GATEWAY_TIMEOUT_MS, rounded));
}

export function isUnsafeExecutableContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const base = contentType.split(';')[0].trim().toLowerCase();
  if (!base) return false;
  if (UNSAFE_EXECUTABLE_MIME_TYPES.has(base)) {
    return true;
  }
  if (base.endsWith('+xml') || base.endsWith('+html')) {
    return true;
  }
  return false;
}

/**
 * Read a ReadableStream with strict enforcement of actual streamed bytes (regardless of missing or
 * falsified Content-Length) AND active cancellation on byte-limit overflow or AbortSignal timeout.
 */
export async function readBoundedStreamBytes(params: {
  stream: ReadableStream<Uint8Array> | null;
  declaredContentLength: string | null;
  maxBytes: number;
  overflowStatus: 413 | 502;
  overflowCode: string;
  signal?: AbortSignal;
}): Promise<Uint8Array> {
  const { stream, declaredContentLength, maxBytes, overflowStatus, overflowCode, signal } = params;

  if (declaredContentLength !== null && declaredContentLength.trim() !== '') {
    const trimmed = declaredContentLength.trim();
    if (!/^\d+$/.test(trimmed)) {
      if (stream) {
        await stream.cancel('invalid_content_length').catch(() => {});
      }
      throw new GatewayTransportError(
        overflowStatus === 413 ? 400 : 502,
        'INVALID_CONTENT_LENGTH',
        'Malformed Content-Length header'
      );
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      if (stream) {
        await stream.cancel('content_length_exceeded').catch(() => {});
      }
      throw new GatewayTransportError(
        overflowStatus,
        overflowCode,
        `Payload exceeds maximum allowed size of ${maxBytes} bytes`
      );
    }
  }

  if (!stream) {
    return new Uint8Array(0);
  }

  if (signal?.aborted) {
    await stream.cancel('aborted').catch(() => {});
    throw new GatewayTransportError(504, 'GATEWAY_TIMEOUT', 'Gateway request timed out');
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  let onAbort: (() => void) | null = null;
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        onAbort = () => {
          reject(new GatewayTransportError(504, 'GATEWAY_TIMEOUT', 'Gateway request timed out'));
          void reader.cancel('aborted').catch(() => {});
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;

  try {
    while (true) {
      const readResult = abortPromise
        ? await Promise.race([reader.read(), abortPromise])
        : await reader.read();

      if (signal?.aborted) {
        await reader.cancel('aborted').catch(() => {});
        throw new GatewayTransportError(504, 'GATEWAY_TIMEOUT', 'Gateway request timed out');
      }

      if (readResult.done) {
        break;
      }

      const chunk = readResult.value;
      if (chunk && chunk.byteLength > 0) {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel('limit_exceeded').catch(() => {});
          throw new GatewayTransportError(
            overflowStatus,
            overflowCode,
            `Streamed payload exceeds maximum allowed size of ${maxBytes} bytes`
          );
        }
        chunks.push(chunk);
      }
    }
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    try {
      reader.releaseLock();
    } catch {
      // Lock may already be released after cancel
    }
  }

  if (chunks.length === 0) {
    return new Uint8Array(0);
  }
  if (chunks.length === 1) {
    return chunks[0];
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export function buildSanitizedUpstreamRequestHeaders(params: {
  inboundHeaders: Headers;
  delegationJwt: string;
  instanceId: string;
  correlationId: string;
}): Headers {
  const out = new Headers();
  for (const [key, value] of params.inboundHeaders.entries()) {
    const lower = key.toLowerCase();
    if (ALLOWED_OUTBOUND_REQUEST_HEADERS.has(lower)) {
      out.set(lower, value);
    }
  }
  out.set(GATEWAY_DELEGATION_HEADER, params.delegationJwt);
  out.set(GATEWAY_INSTANCE_HEADER, params.instanceId);
  out.set(GATEWAY_CORRELATION_HEADER, params.correlationId);
  return out;
}

function sanitizePublicCacheControl(rawValue: string | null): string {
  if (!rawValue) {
    return 'no-store';
  }
  const trimmed = rawValue.trim();
  const match = SAFE_PUBLIC_CACHE_CONTROL_RE.exec(trimmed);
  if (!match) {
    return 'no-store';
  }
  if (match[1] !== undefined) {
    const maxAge = Number(match[1]);
    if (!Number.isInteger(maxAge) || maxAge < 0 || maxAge > 300) {
      return 'no-store';
    }
    return `public, max-age=${maxAge}, must-revalidate`;
  }
  return trimmed.toLowerCase();
}

export async function sanitizeUpstreamResponse(params: {
  upstreamResponse: Response;
  method: string;
  isAuthenticated: boolean;
  correlationId: string;
  serverTiming: string;
  maxResponseBytes?: number;
  signal?: AbortSignal;
}): Promise<Response> {
  const { upstreamResponse, method, isAuthenticated, correlationId, serverTiming, signal } = params;
  const maxResponseBytes = params.maxResponseBytes ?? MAX_GATEWAY_RESPONSE_BYTES;

  if (upstreamResponse.status >= 300 && upstreamResponse.status <= 399) {
    await upstreamResponse.body?.cancel('redirect_blocked').catch(() => {});
    throw new GatewayTransportError(502, 'GATEWAY_REDIRECT_BLOCKED', 'Upstream redirect response blocked');
  }

  const upstreamContentType = upstreamResponse.headers.get('content-type');
  if (isUnsafeExecutableContentType(upstreamContentType)) {
    await upstreamResponse.body?.cancel('unsafe_content_type').catch(() => {});
    throw new GatewayTransportError(
      502,
      'UNSAFE_UPSTREAM_CONTENT_TYPE',
      'Upstream returned disallowed active document content type'
    );
  }

  const suppressBody =
    method === 'HEAD' || upstreamResponse.status === 204 || upstreamResponse.status === 304;

  let bodyBytes: Uint8Array | null = null;
  if (suppressBody) {
    await upstreamResponse.body?.cancel('body_suppressed').catch(() => {});
  } else {
    bodyBytes = await readBoundedStreamBytes({
      stream: upstreamResponse.body,
      declaredContentLength: upstreamResponse.headers.get('content-length'),
      maxBytes: maxResponseBytes,
      overflowStatus: 502,
      overflowCode: 'UPSTREAM_RESPONSE_TOO_LARGE',
      signal,
    });
  }

  const safeHeaders = new Headers();
  for (const [key, value] of upstreamResponse.headers.entries()) {
    const lower = key.toLowerCase();
    if (ALLOWED_UPSTREAM_RESPONSE_HEADERS.has(lower)) {
      safeHeaders.set(lower, value);
    }
  }

  if (!safeHeaders.has('content-type') && bodyBytes && bodyBytes.byteLength > 0) {
    safeHeaders.set('content-type', 'application/octet-stream');
  }

  safeHeaders.set('X-Content-Type-Options', 'nosniff');
  safeHeaders.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  safeHeaders.set(GATEWAY_CORRELATION_HEADER, correlationId);
  if (serverTiming) {
    safeHeaders.set('Server-Timing', serverTiming);
  }

  if (isAuthenticated) {
    safeHeaders.set('Cache-Control', 'private, no-store');
    safeHeaders.set('Pragma', 'no-cache');
    safeHeaders.set('Vary', 'Authorization');
  } else {
    safeHeaders.set('Cache-Control', sanitizePublicCacheControl(upstreamResponse.headers.get('cache-control')));
  }

  return new Response(suppressBody ? null : (bodyBytes as BodyInit), {
    status: upstreamResponse.status,
    headers: safeHeaders,
  });
}

export interface HttpsCustomDomainTransportOptions {
  fetchImpl?: typeof fetch;
  allowedZoneSuffix?: string;
  maxResponseBytes?: number;
}

/**
 * Default Foundation AppTransport (ADR-TRANSPORT-001):
 * Authenticated HTTPS to per-App Worker Custom Domains resolved exclusively from Local Registry.
 */
export class HttpsCustomDomainTransport implements AppTransport {
  private readonly fetchImpl: typeof fetch;
  private readonly allowedZoneSuffix?: string;
  private readonly maxResponseBytes: number;

  constructor(options: HttpsCustomDomainTransportOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.allowedZoneSuffix = options.allowedZoneSuffix;
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_GATEWAY_RESPONSE_BYTES;
  }

  async invoke(target: AppTransportTarget, request: Request, timeoutMs: number): Promise<Response> {
    if (target.transportType !== 'https-custom-domain') {
      throw new GatewayTransportError(502, 'UNSUPPORTED_TRANSPORT', 'Unsupported AppTransport type');
    }

    const hostCheck = isValidProvisionedOriginHost(target.endpoint, this.allowedZoneSuffix);
    if (!hostCheck.ok) {
      throw new GatewayTransportError(502, 'INVALID_UPSTREAM_HOST', 'Provisioned target host failed validation');
    }
    const normalizedHost = (hostCheck as { ok: true; normalizedHost: string }).normalizedHost;

    let parsedReqUrl: URL;
    try {
      parsedReqUrl = new URL(request.url);
    } catch {
      throw new GatewayTransportError(400, 'INVALID_REQUEST_URL', 'Malformed upstream request URL');
    }

    const upstreamUrl = new URL(`${parsedReqUrl.pathname}${parsedReqUrl.search}`, `https://${normalizedHost}`);
    if (upstreamUrl.protocol !== 'https:' || upstreamUrl.hostname !== normalizedHost) {
      throw new GatewayTransportError(502, 'INVALID_UPSTREAM_HOST', 'Upstream URL authority mismatch');
    }

    const effectiveTimeout = Math.max(
      MIN_GATEWAY_TIMEOUT_MS,
      Math.min(MAX_GATEWAY_TIMEOUT_MS, Math.floor(timeoutMs || DEFAULT_GATEWAY_TIMEOUT_MS))
    );

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error('GATEWAY_TIMEOUT'));
    }, effectiveTimeout);

    let onFetchAbort: (() => void) | null = null;
    try {
      let outboundBody: Uint8Array | undefined;
      if (request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null) {
        outboundBody = await readBoundedStreamBytes({
          stream: request.body,
          declaredContentLength: request.headers.get('content-length'),
          maxBytes: MAX_GATEWAY_REQUEST_BYTES,
          overflowStatus: 413,
          overflowCode: 'PAYLOAD_TOO_LARGE',
          signal: controller.signal,
        });
      }

      const fetchAbortPromise = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) {
          reject(new GatewayTransportError(504, 'GATEWAY_TIMEOUT', 'Upstream request timed out'));
          return;
        }
        onFetchAbort = () => {
          reject(new GatewayTransportError(504, 'GATEWAY_TIMEOUT', 'Upstream request timed out'));
        };
        controller.signal.addEventListener('abort', onFetchAbort, { once: true });
      });

      let upstreamResponse: Response;
      try {
        const init: RequestInit = {
          method: request.method,
          headers: request.headers,
          redirect: 'manual',
          signal: controller.signal,
        };
        if (outboundBody !== undefined && outboundBody.byteLength > 0) {
          init.body = outboundBody as BodyInit;
        }
        upstreamResponse = await Promise.race([
          this.fetchImpl(upstreamUrl.toString(), init),
          fetchAbortPromise,
        ]);
      } catch (err: unknown) {
        if (err instanceof GatewayTransportError) {
          throw err;
        }
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw new GatewayTransportError(504, 'GATEWAY_TIMEOUT', 'Upstream request timed out');
        }
        throw new GatewayTransportError(502, 'UPSTREAM_FETCH_FAILED', 'Upstream transport error');
      } finally {
        if (onFetchAbort) {
          controller.signal.removeEventListener('abort', onFetchAbort);
          onFetchAbort = null;
        }
      }

      if (upstreamResponse.status >= 300 && upstreamResponse.status <= 399) {
        await upstreamResponse.body?.cancel('redirect_blocked').catch(() => {});
        throw new GatewayTransportError(502, 'GATEWAY_REDIRECT_BLOCKED', 'Upstream redirect response blocked');
      }

      if (isUnsafeExecutableContentType(upstreamResponse.headers.get('content-type'))) {
        await upstreamResponse.body?.cancel('unsafe_content_type').catch(() => {});
        throw new GatewayTransportError(
          502,
          'UNSAFE_UPSTREAM_CONTENT_TYPE',
          'Upstream returned disallowed active document content type'
        );
      }

      const suppressBody =
        request.method === 'HEAD' || upstreamResponse.status === 204 || upstreamResponse.status === 304;

      if (suppressBody) {
        await upstreamResponse.body?.cancel('body_suppressed').catch(() => {});
        return new Response(null, {
          status: upstreamResponse.status,
          headers: upstreamResponse.headers,
        });
      }

      // Enforce actual streamed response byte limit AND timeout cancellation during body read
      const bodyBytes = await readBoundedStreamBytes({
        stream: upstreamResponse.body,
        declaredContentLength: upstreamResponse.headers.get('content-length'),
        maxBytes: this.maxResponseBytes,
        overflowStatus: 502,
        overflowCode: 'UPSTREAM_RESPONSE_TOO_LARGE',
        signal: controller.signal,
      });

      return new Response(bodyBytes as BodyInit, {
        status: upstreamResponse.status,
        headers: upstreamResponse.headers,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}
