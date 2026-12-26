/**
 * Generic App Transport Abstraction & Authenticated HTTPS Custom Domain Transport (WP-P2-02A).
 *
 * Security & Resilience Invariants (ADR-TRANSPORT-001, F-R5-06, F-R6-01..03):
 * - Target hostnames MUST pass strict provisioned DNS hostname validation (no raw client/manifest host,
 *   no IP literals, no localhost, no *.workers.dev / *.pages.dev, no port/scheme).
 * - Single shared I/O deadline budget (default 8s, total budget clamped 1-15s) spans inbound body read,
 *   upstream fetch/headers, and upstream response body read/sanitization (including injectable transports),
 *   without ever re-clamping remaining budget upward; propagates client abort cleanly.
 * - Bounded best-effort stream/reader cancellation: never awaits stream/reader.cancel() indefinitely on
 *   overflow, redirect, unsafe MIME, body suppression, error, abort, or late fetch response paths, and
 *   absorbs late rejections so no unhandledRejection can occur.
 * - Note: aborting an upstream request on timeout/client-abort aborts outbound I/O at Core Gateway only;
 *   it does NOT guarantee rollback of an already-delivered upstream mutation.
 * - Outbound requests ALWAYS use `redirect: 'manual'` and fail closed (502) on any 3xx redirect.
 * - Outbound & response headers use strict allowlists; blocks executable HTML/SVG/XML/script content types
 *   on the Core API origin; sets `nosniff`, `CSP`, `Cache-Control: private, no-store` on authenticated
 *   routes, and `Cache-Control: no-store` on Public App Gateway routes regardless of upstream headers.
 */

import { isValidProvisionedOriginHost } from '../foundation/registry-repo';

export const MAX_GATEWAY_REQUEST_BYTES = 256 * 1024; // 256 KiB
export const MAX_GATEWAY_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const DEFAULT_GATEWAY_TIMEOUT_MS = 8_000;
export const MIN_GATEWAY_TIMEOUT_MS = 1_000;
export const MAX_GATEWAY_TIMEOUT_MS = 15_000;
export const MAX_CANCEL_WAIT_MS = 25;

// Bounded SSE streaming limits (explicit opt-in for authenticated admin routes only)
export const SSE_FIRST_BYTE_TIMEOUT_MS = 15_000;
export const SSE_IDLE_CHUNK_TIMEOUT_MS = 60_000;
export const SSE_MAX_TOTAL_DURATION_MS = 120_000;
export const SSE_MAX_RESPONSE_BYTES = 512 * 1024; // 512 KiB cumulative cap

export const GATEWAY_DELEGATION_HEADER = 'X-WebbiOS-Delegation';
export const GATEWAY_INSTANCE_HEADER = 'X-WebbiOS-Instance';
export const GATEWAY_CORRELATION_HEADER = 'X-Correlation-Id';
export const GATEWAY_CLIENT_ID_HEADER = 'X-WebbiOS-Client-Id';

const ALLOWED_OUTBOUND_REQUEST_HEADERS = new Set([
  'content-type',
  'accept',
  'accept-language',
  'idempotency-key',
  'if-match',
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

export type GatewayTransportErrorStatus = 400 | 413 | 499 | 502 | 504;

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
  transportType: 'https-custom-domain' | 'workers-dev-account-bound';
  endpoint: string; // Provisioned exact bare DNS hostname from wb_provisioned_hosts
  /**
   * Opt-in flag set strictly by Core Gateway for verified first-party single-bundle MFE
   * GET /_mfe/remoteEntry.js requests so JavaScript MIME types pass transport into
   * sanitizeUpstreamResponse (which enforces SHA-256, closure, and strict CORS).
   */
  allowVerifiedMfeJsContentType?: boolean;
}

export interface AppTransport {
  invoke(
    target: AppTransportTarget,
    request: Request,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<Response>;
  invokeStreamSse?(
    target: AppTransportTarget,
    request: Request,
    firstByteTimeoutMs: number,
    signal?: AbortSignal
  ): Promise<Response>;
}

export type GatewayAbortKind = 'timeout' | 'client_abort' | null;

export interface GatewayDeadlineBudget {
  readonly signal: AbortSignal;
  readonly totalBudgetMs: number;
  remainingMs(): number;
  getAbortKind(): GatewayAbortKind;
  toAbortError(): GatewayTransportError;
  cleanup(): void;
}

/**
 * Clamp the configured TOTAL Gateway I/O timeout budget (default 8s, strictly 1s..15s).
 * Used ONLY when creating the top-level request budget — never used to re-clamp remaining time.
 */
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

/**
 * Create a single shared I/O deadline budget + linked AbortSignal covering inbound request body,
 * upstream fetch/headers, and upstream response body read/sanitization, plus client abort cleanup.
 */
export function createGatewayDeadlineBudget(params: {
  totalBudgetMs: number;
  clientSignal?: AbortSignal | null;
}): GatewayDeadlineBudget {
  const totalBudgetMs = Math.max(
    MIN_GATEWAY_TIMEOUT_MS,
    Math.min(MAX_GATEWAY_TIMEOUT_MS, Math.floor(params.totalBudgetMs || DEFAULT_GATEWAY_TIMEOUT_MS))
  );
  const deadlineAt = Date.now() + totalBudgetMs;
  const controller = new AbortController();
  let abortKind: GatewayAbortKind = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleanedUp = false;

  const clientSignal = params.clientSignal ?? undefined;
  const onClientAbort = () => {
    if (!controller.signal.aborted) {
      abortKind = 'client_abort';
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      controller.abort(new GatewayTransportError(499, 'CLIENT_ABORTED', 'Client aborted gateway request'));
    }
  };

  if (clientSignal?.aborted) {
    abortKind = 'client_abort';
    controller.abort(new GatewayTransportError(499, 'CLIENT_ABORTED', 'Client aborted gateway request'));
  } else {
    if (clientSignal) {
      clientSignal.addEventListener('abort', onClientAbort, { once: true });
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (!controller.signal.aborted) {
        abortKind = 'timeout';
        controller.abort(new GatewayTransportError(504, 'GATEWAY_TIMEOUT', 'Gateway request timed out'));
      }
    }, totalBudgetMs);
  }

  const toAbortError = (): GatewayTransportError => {
    if (abortKind === 'client_abort') {
      return new GatewayTransportError(499, 'CLIENT_ABORTED', 'Client aborted gateway request');
    }
    return new GatewayTransportError(504, 'GATEWAY_TIMEOUT', 'Gateway request timed out');
  };

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (clientSignal) {
      clientSignal.removeEventListener('abort', onClientAbort);
    }
  };

  return {
    signal: controller.signal,
    totalBudgetMs,
    remainingMs: () => Math.max(0, deadlineAt - Date.now()),
    getAbortKind: () => abortKind,
    toAbortError,
    cleanup,
  };
}

/**
 * Bounded best-effort stream/reader cancellation (F-R6-02).
 * - Initiates `.cancel(reason)` immediately.
 * - Absorbs any synchronous throw or asynchronous rejection so no unhandledRejection can escape.
 * - Never awaits a stalled cancel() promise beyond `maxWaitMs` (default 25ms) and clears its timer.
 */
export async function bestEffortCancel(
  cancellable: { cancel: (reason?: unknown) => Promise<unknown> } | null | undefined,
  reason: string,
  maxWaitMs: number = MAX_CANCEL_WAIT_MS
): Promise<void> {
  if (!cancellable) return;
  let cancelPromise: Promise<unknown>;
  try {
    cancelPromise = Promise.resolve(cancellable.cancel(reason));
  } catch {
    return;
  }

  const absorbed = cancelPromise.then(
    () => undefined,
    () => undefined
  );

  if (maxWaitMs <= 0) {
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      absorbed,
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

function resolveAbortError(
  signal?: AbortSignal,
  abortErrorFactory?: () => GatewayTransportError
): GatewayTransportError {
  if (abortErrorFactory) {
    return abortErrorFactory();
  }
  if (signal?.reason instanceof GatewayTransportError) {
    return signal.reason;
  }
  return new GatewayTransportError(504, 'GATEWAY_TIMEOUT', 'Gateway request timed out');
}

/**
 * Read a ReadableStream with strict enforcement of actual streamed bytes (regardless of missing or
 * falsified Content-Length) AND bounded best-effort cancellation on byte-limit overflow or abort.
 */
export async function readBoundedStreamBytes(params: {
  stream: ReadableStream<Uint8Array> | null;
  declaredContentLength: string | null;
  maxBytes: number;
  overflowStatus: 413 | 502;
  overflowCode: string;
  signal?: AbortSignal;
  abortErrorFactory?: () => GatewayTransportError;
}): Promise<Uint8Array> {
  const {
    stream,
    declaredContentLength,
    maxBytes,
    overflowStatus,
    overflowCode,
    signal,
    abortErrorFactory,
  } = params;

  if (signal?.aborted) {
    await bestEffortCancel(stream, 'aborted', 0);
    throw resolveAbortError(signal, abortErrorFactory);
  }

  if (declaredContentLength !== null && declaredContentLength.trim() !== '') {
    const trimmed = declaredContentLength.trim();
    if (!/^\d+$/.test(trimmed)) {
      await bestEffortCancel(stream, 'invalid_content_length');
      throw new GatewayTransportError(
        overflowStatus === 413 ? 400 : 502,
        'INVALID_CONTENT_LENGTH',
        'Malformed Content-Length header'
      );
    }
    const declared = Number(trimmed);
    if (!Number.isSafeInteger(declared) || declared > maxBytes) {
      await bestEffortCancel(stream, 'content_length_exceeded');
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

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  let onAbort: (() => void) | null = null;
  const abortPromise = signal
    ? new Promise<never>((_, reject) => {
        if (signal.aborted) {
          reject(resolveAbortError(signal, abortErrorFactory));
          void bestEffortCancel(reader, 'aborted', 0);
          return;
        }
        onAbort = () => {
          reject(resolveAbortError(signal, abortErrorFactory));
          void bestEffortCancel(reader, 'aborted', 0);
        };
        signal.addEventListener('abort', onAbort, { once: true });
      })
    : null;

  try {
    while (true) {
      const readPromise = reader.read();
      // Absorb late rejection from readPromise if abortPromise wins the race
      readPromise.then(
        () => undefined,
        () => undefined
      );

      const readResult = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise;

      if (signal?.aborted) {
        void bestEffortCancel(reader, 'aborted', 0);
        throw resolveAbortError(signal, abortErrorFactory);
      }

      if (readResult.done) {
        break;
      }

      const chunk = readResult.value;
      if (chunk && chunk.byteLength > 0) {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await bestEffortCancel(reader, 'limit_exceeded');
          throw new GatewayTransportError(
            overflowStatus,
            overflowCode,
            `Streamed payload exceeds maximum allowed size of ${maxBytes} bytes`
          );
        }
        chunks.push(chunk);
      }
    }

    // Final abort check before returning success (never return truncated bytes on abort race)
    if (signal?.aborted) {
      void bestEffortCancel(reader, 'aborted', 0);
      throw resolveAbortError(signal, abortErrorFactory);
    }
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
    try {
      reader.releaseLock();
    } catch {
      // Reader lock may already be released after cancel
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
  clientId?: string;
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
  if (params.clientId) {
    out.set(GATEWAY_CLIENT_ID_HEADER, params.clientId);
  }
  return out;
}

const ALLOWED_MFE_JS_MIME_TYPES = new Set([
  'application/javascript',
  'text/javascript',
]);

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

const OBJECT_BRACE_KEYWORDS = new Set([
  'return',
  'throw',
  'yield',
  'await',
  'typeof',
  'void',
  'delete',
  'in',
  'of',
  'case',
]);

function isJsLineTerminator(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

function isJsWhitespace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0b ||
    code === 0x0c ||
    code === 0xa0 ||
    code === 0xfeff ||
    isJsLineTerminator(code)
  );
}

function isAsciiIdentStart(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    code === 0x24
  );
}

function isAsciiIdentPart(code: number): boolean {
  return isAsciiIdentStart(code) || (code >= 0x30 && code <= 0x39);
}

/**
 * Conservative fail-closed single-bundle JS profile validator (`checkSingleBundleMfeClosure`).
 *
 * Supported single-bundle MFE profile:
 * - Valid UTF-8 with zero UTF-8 BOM, zero NUL bytes, and bounded size (`<= 2 MiB`).
 * - Complete lexical scan covering line/block comments, single/double strings, recursive
 *   template literals with `${...}` expression stacks, and context-disambiguated regex literals.
 * - Rejects fail-closed (`MFE_SINGLE_BUNDLE_CLOSURE_VIOLATION` / `MFE_UNVERIFIABLE_BUNDLE_SYNTAX`):
 *   - Any standalone `import` or `export` keyword token outside property access (`.import`/`.export`),
 *     blocking static `import`, static `export`, `export ... from`, dynamic `import(...)`, and `import.meta`.
 *   - Any `\u` Unicode escape or non-ASCII identifier character in code (blocks `\u0069mport`).
 *   - HTML comment delimiters (`<!--`, `-->`) outside literals.
 *   - Unterminated strings, comments, template literals, regex literals, or unbalanced braces/parens.
 *   - ASI-ambiguous newline-leading `/` after expression-ending tokens.
 * - Requires `__WEBBIOS_MFE_REGISTRY__` identifier token in code.
 */
export function checkSingleBundleMfeClosure(
  bytes: Uint8Array
): { ok: true } | { ok: false; code: string; message: string } {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_GATEWAY_RESPONSE_BYTES) {
    return {
      ok: false,
      code: 'MFE_BUNDLE_SIZE_INVALID',
      message: 'MFE bundle size is empty or exceeds maximum allowed byte budget',
    };
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return {
      ok: false,
      code: 'MFE_UNVERIFIABLE_BUNDLE_SYNTAX',
      message: 'MFE bundle must not include a UTF-8 BOM',
    };
  }
  for (let b = 0; b < bytes.byteLength; b += 1) {
    if (bytes[b] === 0x00) {
      return {
        ok: false,
        code: 'MFE_UNVERIFIABLE_BUNDLE_SYNTAX',
        message: 'MFE bundle contains disallowed NUL byte',
      };
    }
  }

  let source: string;
  try {
    source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return { ok: false, code: 'MFE_INVALID_UTF8', message: 'MFE bundle is not valid UTF-8 JavaScript' };
  }

  const n = source.length;
  let i = 0;
  type PrevKind =
    | 'start'
    | 'punct_expr'
    | 'punct_semi'
    | 'punct_arrow'
    | 'punct_val'
    | 'dot'
    | 'ident'
    | 'keyword_expr'
    | 'control_kw'
    | 'value'
    | 'paren_close_ctrl'
    | 'paren_close_expr'
    | 'brace_close_block'
    | 'brace_close_obj';

  let prevKind: PrevKind = 'start';
  let prevIdent = '';
  let sawNewline = false;
  let sawRegistryHook = false;
  const parenStack: Array<'ctrl' | 'expr'> = [];
  const braceStack: Array<'template' | 'block' | 'obj'> = [];

  const failSyntax = (reason: string): { ok: false; code: string; message: string } => ({
    ok: false,
    code: 'MFE_UNVERIFIABLE_BUNDLE_SYNTAX',
    message: `MFE bundle rejected fail-closed by conservative single-bundle validator: ${reason}`,
  });

  const scanTemplateChunk = (): { ok: true } | { ok: false; code: string; message: string } => {
    while (i < n) {
      const ch = source[i];
      if (ch === '\\') {
        if (i + 1 >= n) return failSyntax('unterminated escape in template literal');
        i += 2;
        continue;
      }
      if (ch === '`') {
        i += 1;
        prevKind = 'value';
        prevIdent = '';
        sawNewline = false;
        return { ok: true };
      }
      if (ch === '$' && i + 1 < n && source[i + 1] === '{') {
        i += 2;
        braceStack.push('template');
        prevKind = 'punct_expr';
        prevIdent = '';
        sawNewline = false;
        return { ok: true };
      }
      i += 1;
    }
    return failSyntax('unterminated template literal');
  };

  while (i < n) {
    const code = source.charCodeAt(i);

    // Whitespace & line terminators
    if (isJsWhitespace(code)) {
      if (isJsLineTerminator(code)) sawNewline = true;
      i += 1;
      continue;
    }

    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : '';

    // Reject HTML comment delimiters outside literals fail-closed
    if (
      (ch === '<' && source.startsWith('<!--', i)) ||
      (ch === '-' && source.startsWith('-->', i))
    ) {
      return failSyntax('HTML comment delimiters are disallowed in single-bundle MFE scripts');
    }

    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && !isJsLineTerminator(source.charCodeAt(i))) i += 1;
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      let closed = false;
      while (i + 1 < n) {
        if (isJsLineTerminator(source.charCodeAt(i))) sawNewline = true;
        if (source[i] === '*' && source[i + 1] === '/') {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) return failSyntax('unterminated block comment');
      continue;
    }

    // Single or double quoted string
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let closed = false;
      while (i < n) {
        const sc = source[i];
        const sCode = source.charCodeAt(i);
        if (sc === '\\') {
          if (i + 1 >= n) return failSyntax('unterminated escape in string literal');
          if (source[i + 1] === '\r' && i + 2 < n && source[i + 2] === '\n') {
            i += 3;
          } else {
            i += 2;
          }
          continue;
        }
        if (sc === quote) {
          i += 1;
          closed = true;
          break;
        }
        if (sCode === 0x0a || sCode === 0x0d) {
          return failSyntax('unescaped newline in string literal');
        }
        i += 1;
      }
      if (!closed) return failSyntax('unterminated string literal');
      prevKind = 'value';
      prevIdent = '';
      sawNewline = false;
      continue;
    }

    // Template literal
    if (ch === '`') {
      i += 1;
      const tpl = scanTemplateChunk();
      if (!tpl.ok) return tpl;
      continue;
    }

    // Slash: regex literal vs division
    if (ch === '/') {
      const isRegexContext =
        prevKind === 'start' ||
        prevKind === 'punct_expr' ||
        prevKind === 'punct_semi' ||
        prevKind === 'punct_arrow' ||
        prevKind === 'keyword_expr' ||
        prevKind === 'paren_close_ctrl' ||
        prevKind === 'brace_close_block';

      if (isRegexContext) {
        i += 1;
        let inClass = false;
        let closed = false;
        while (i < n) {
          const rc = source[i];
          const rCode = source.charCodeAt(i);
          if (isJsLineTerminator(rCode)) {
            return failSyntax('unescaped line terminator inside regex literal');
          }
          if (rc === '\\') {
            if (i + 1 >= n || isJsLineTerminator(source.charCodeAt(i + 1))) {
              return failSyntax('unterminated escape inside regex literal');
            }
            i += 2;
            continue;
          }
          if (rc === '[') {
            inClass = true;
            i += 1;
            continue;
          }
          if (rc === ']') {
            inClass = false;
            i += 1;
            continue;
          }
          if (rc === '/' && !inClass) {
            i += 1;
            closed = true;
            break;
          }
          i += 1;
        }
        if (!closed) return failSyntax('unterminated regex literal');
        while (i < n && isAsciiIdentPart(source.charCodeAt(i))) i += 1;
        prevKind = 'value';
        prevIdent = '';
        sawNewline = false;
        continue;
      }

      if (sawNewline) {
        return failSyntax('ASI-ambiguous leading slash after line terminator');
      }

      i += next === '=' ? 2 : 1;
      prevKind = 'punct_expr';
      prevIdent = '';
      sawNewline = false;
      continue;
    }

    // Disallow backslash / Unicode escapes in code (blocks \u0069mport, etc.)
    if (ch === '\\') {
      return failSyntax('Unicode identifier escapes in code are disallowed in single-bundle MFE scripts');
    }

    // Identifiers and keywords (strict ASCII outside literals)
    if (isAsciiIdentStart(code)) {
      const start = i;
      i += 1;
      while (i < n && isAsciiIdentPart(source.charCodeAt(i))) i += 1;
      const ident = source.slice(start, i);
      if (i < n && source[i] === '\\') {
        return failSyntax('Unicode escape inside identifier is disallowed');
      }
      if (ident === '__WEBBIOS_MFE_REGISTRY__') {
        sawRegistryHook = true;
      }
      if ((ident === 'import' || ident === 'export') && prevKind !== 'dot') {
        return {
          ok: false,
          code: 'MFE_SINGLE_BUNDLE_CLOSURE_VIOLATION',
          message: `MFE bundle violates single-bundle closure: standalone "${ident}" keyword is forbidden`,
        };
      }
      if (prevKind === 'dot') {
        prevKind = 'ident';
      } else if (CONTROL_PAREN_KEYWORDS.has(ident)) {
        prevKind = 'control_kw';
      } else if (REGEX_PRECEDING_KEYWORDS.has(ident)) {
        prevKind = 'keyword_expr';
      } else {
        prevKind = 'ident';
      }
      prevIdent = ident;
      sawNewline = false;
      continue;
    }

    // Non-ASCII character outside strings/comments/templates/regexes -> fail closed
    if (code >= 0x80) {
      return failSyntax('non-ASCII token outside literal/comment is disallowed in single-bundle MFE scripts');
    }

    // Numbers
    if (code >= 0x30 && code <= 0x39) {
      i += 1;
      while (i < n && (isAsciiIdentPart(source.charCodeAt(i)) || source[i] === '.')) {
        if ((source[i] === 'e' || source[i] === 'E') && i + 1 < n && (source[i + 1] === '+' || source[i + 1] === '-')) {
          i += 2;
        } else {
          i += 1;
        }
      }
      prevKind = 'value';
      prevIdent = '';
      sawNewline = false;
      continue;
    }

    // Parentheses
    if (ch === '(') {
      parenStack.push(prevKind === 'control_kw' ? 'ctrl' : 'expr');
      i += 1;
      prevKind = 'punct_expr';
      prevIdent = '';
      sawNewline = false;
      continue;
    }
    if (ch === ')') {
      if (parenStack.length === 0) return failSyntax('unmatched closing parenthesis');
      const popped = parenStack.pop();
      i += 1;
      prevKind = popped === 'ctrl' ? 'paren_close_ctrl' : 'paren_close_expr';
      prevIdent = '';
      sawNewline = false;
      continue;
    }

    // Braces (disambiguate template expression vs object literal vs block)
    if (ch === '{') {
      const isObj =
        prevKind === 'punct_expr' ||
        (prevKind === 'keyword_expr' && OBJECT_BRACE_KEYWORDS.has(prevIdent));
      braceStack.push(isObj ? 'obj' : 'block');
      i += 1;
      prevKind = 'punct_expr';
      prevIdent = '';
      sawNewline = false;
      continue;
    }
    if (ch === '}') {
      if (braceStack.length === 0) return failSyntax('unmatched closing brace');
      const popped = braceStack.pop();
      i += 1;
      if (popped === 'template') {
        const tpl = scanTemplateChunk();
        if (!tpl.ok) return tpl;
        continue;
      }
      prevKind = popped === 'block' ? 'brace_close_block' : 'brace_close_obj';
      prevIdent = '';
      sawNewline = false;
      continue;
    }

    // Brackets
    if (ch === '[') {
      i += 1;
      prevKind = 'punct_expr';
      prevIdent = '';
      sawNewline = false;
      continue;
    }
    if (ch === ']') {
      i += 1;
      prevKind = 'value';
      prevIdent = '';
      sawNewline = false;
      continue;
    }

    // Arrow `=>`
    if (ch === '=' && next === '>') {
      i += 2;
      prevKind = 'punct_arrow';
      prevIdent = '';
      sawNewline = false;
      continue;
    }

    // Optional chaining `?.` (when not followed by digit)
    if (ch === '?' && next === '.' && !(i + 2 < n && source.charCodeAt(i + 2) >= 0x30 && source.charCodeAt(i + 2) <= 0x39)) {
      i += 2;
      prevKind = 'dot';
      prevIdent = '';
      sawNewline = false;
      continue;
    }

    // Dot vs spread `...`
    if (ch === '.') {
      if (source.startsWith('...', i)) {
        i += 3;
        prevKind = 'punct_expr';
      } else {
        i += 1;
        prevKind = 'dot';
      }
      prevIdent = '';
      sawNewline = false;
      continue;
    }

    // Increment / decrement `++`, `--`
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      i += 2;
      const isPostfix =
        prevKind === 'ident' || prevKind === 'value' || prevKind === 'paren_close_expr' || prevKind === 'punct_val';
      prevKind = isPostfix ? 'punct_val' : 'punct_expr';
      prevIdent = '';
      sawNewline = false;
      continue;
    }

    // Semicolon
    if (ch === ';') {
      i += 1;
      prevKind = 'punct_semi';
      prevIdent = '';
      sawNewline = false;
      continue;
    }

    // Other ASCII punctuators/operators
    if (',:?~!+-*%^&|=<>#'.includes(ch)) {
      i += 1;
      prevKind = 'punct_expr';
      prevIdent = '';
      sawNewline = false;
      continue;
    }

    return failSyntax(`unsupported character code 0x${code.toString(16)}`);
  }

  if (parenStack.length !== 0 || braceStack.length !== 0) {
    return failSyntax('unbalanced parentheses or braces at EOF');
  }
  if (!sawRegistryHook) {
    return {
      ok: false,
      code: 'MFE_REGISTRATION_HOOK_MISSING',
      message: 'MFE bundle must reference window.__WEBBIOS_MFE_REGISTRY__ in code',
    };
  }
  return { ok: true };
}

async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function sanitizeUpstreamResponse(params: {
  upstreamResponse: Response;
  method: string;
  isAuthenticated: boolean;
  correlationId: string;
  serverTiming: string;
  maxResponseBytes?: number;
  signal?: AbortSignal;
  abortErrorFactory?: () => GatewayTransportError;
  verifiedMfeScript?: {
    expectedSha256: string;
    allowCorsOrigin?: string;
  };
}): Promise<Response> {
  const {
    upstreamResponse,
    method,
    isAuthenticated,
    correlationId,
    serverTiming,
    signal,
    abortErrorFactory,
    verifiedMfeScript,
  } = params;
  const maxResponseBytes = params.maxResponseBytes ?? MAX_GATEWAY_RESPONSE_BYTES;

  if (signal?.aborted) {
    void bestEffortCancel(upstreamResponse.body, 'aborted', 0);
    throw resolveAbortError(signal, abortErrorFactory);
  }

  if (upstreamResponse.status >= 300 && upstreamResponse.status <= 399) {
    await bestEffortCancel(upstreamResponse.body, 'redirect_blocked');
    throw new GatewayTransportError(502, 'GATEWAY_REDIRECT_BLOCKED', 'Upstream redirect response blocked');
  }

  const upstreamContentType = upstreamResponse.headers.get('content-type');
  const normalizedMime = (upstreamContentType || '').split(';')[0].trim().toLowerCase();
  if (verifiedMfeScript) {
    if (upstreamResponse.status !== 200) {
      await bestEffortCancel(upstreamResponse.body, 'mfe_non_200');
      throw new GatewayTransportError(
        502,
        'MFE_UPSTREAM_ERROR',
        `Upstream MFE entry returned HTTP ${upstreamResponse.status}`
      );
    }
    if (!ALLOWED_MFE_JS_MIME_TYPES.has(normalizedMime)) {
      await bestEffortCancel(upstreamResponse.body, 'mfe_invalid_mime');
      throw new GatewayTransportError(
        502,
        'MFE_INVALID_CONTENT_TYPE',
        'Upstream MFE entry must return JavaScript content type'
      );
    }
  } else if (isUnsafeExecutableContentType(upstreamContentType)) {
    await bestEffortCancel(upstreamResponse.body, 'unsafe_content_type');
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
    await bestEffortCancel(upstreamResponse.body, 'body_suppressed');
  } else {
    bodyBytes = await readBoundedStreamBytes({
      stream: upstreamResponse.body,
      declaredContentLength: upstreamResponse.headers.get('content-length'),
      maxBytes: maxResponseBytes,
      overflowStatus: 502,
      overflowCode: 'UPSTREAM_RESPONSE_TOO_LARGE',
      signal,
      abortErrorFactory,
    });
  }

  if (signal?.aborted) {
    throw resolveAbortError(signal, abortErrorFactory);
  }

  if (verifiedMfeScript) {
    if (!bodyBytes || bodyBytes.byteLength === 0) {
      throw new GatewayTransportError(502, 'MFE_EMPTY_ARTIFACT', 'Upstream MFE entry returned empty body');
    }
    const actualSha256 = await sha256HexBytes(bodyBytes);
    const expectedSha256 = verifiedMfeScript.expectedSha256.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedSha256) || !timingSafeEqualHex(actualSha256, expectedSha256)) {
      throw new GatewayTransportError(
        502,
        'MFE_INTEGRITY_MISMATCH',
        'Upstream MFE entry bytes failed SHA-256 verification against persisted release digest'
      );
    }
    const closure = checkSingleBundleMfeClosure(bodyBytes);
    if (!closure.ok) {
      const fail = closure as { ok: false; code: string; message: string };
      throw new GatewayTransportError(502, fail.code, fail.message);
    }
  }

  const safeHeaders = new Headers();
  for (const [key, value] of upstreamResponse.headers.entries()) {
    const lower = key.toLowerCase();
    if (ALLOWED_UPSTREAM_RESPONSE_HEADERS.has(lower)) {
      safeHeaders.set(lower, value);
    }
  }

  if (verifiedMfeScript) {
    safeHeaders.set('content-type', 'application/javascript; charset=utf-8');
    if (verifiedMfeScript.allowCorsOrigin) {
      safeHeaders.set('Access-Control-Allow-Origin', verifiedMfeScript.allowCorsOrigin);
      safeHeaders.set('Vary', 'Origin');
    }
  } else if (!safeHeaders.has('content-type') && bodyBytes && bodyBytes.byteLength > 0) {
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
    // F-R6-03: Public App Gateway ALWAYS forces Cache-Control: no-store regardless of upstream headers
    safeHeaders.set('Cache-Control', 'no-store');
    safeHeaders.set('Pragma', 'no-cache');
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
 * Respects external shared AbortSignal & exact remaining timeoutMs without re-clamping remaining time upward.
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

  async invoke(
    target: AppTransportTarget,
    request: Request,
    timeoutMs: number,
    externalSignal?: AbortSignal
  ): Promise<Response> {
    if (target.transportType !== 'https-custom-domain' && target.transportType !== 'workers-dev-account-bound') {
      throw new GatewayTransportError(502, 'UNSUPPORTED_TRANSPORT', 'Unsupported AppTransport type');
    }

    if (externalSignal?.aborted) {
      throw resolveAbortError(externalSignal);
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

    // Do NOT re-clamp remaining timeout upward to MIN_GATEWAY_TIMEOUT_MS (F-R6-01)
    const rawBudget = Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : DEFAULT_GATEWAY_TIMEOUT_MS;
    if (rawBudget <= 0) {
      throw new GatewayTransportError(504, 'GATEWAY_TIMEOUT', 'Gateway deadline budget exhausted');
    }
    const effectiveTimeout = Math.min(MAX_GATEWAY_TIMEOUT_MS, rawBudget);

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onExternalAbort: (() => void) | null = null;

    if (externalSignal) {
      onExternalAbort = () => {
        if (!controller.signal.aborted) {
          controller.abort(resolveAbortError(externalSignal));
        }
      };
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    timer = setTimeout(() => {
      timer = undefined;
      if (!controller.signal.aborted) {
        controller.abort(new GatewayTransportError(504, 'GATEWAY_TIMEOUT', 'Upstream request timed out'));
      }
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

      if (controller.signal.aborted) {
        throw resolveAbortError(controller.signal);
      }

      let settledByAbort = false;
      const fetchAbortPromise = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) {
          settledByAbort = true;
          reject(resolveAbortError(controller.signal));
          return;
        }
        onFetchAbort = () => {
          settledByAbort = true;
          reject(resolveAbortError(controller.signal));
        };
        controller.signal.addEventListener('abort', onFetchAbort, { once: true });
      });

      const init: RequestInit = {
        method: request.method,
        headers: request.headers,
        redirect: 'manual',
        signal: controller.signal,
      };
      if (outboundBody !== undefined && outboundBody.byteLength > 0) {
        init.body = outboundBody as BodyInit;
      }

      const fetchPromise = Promise.resolve().then(() => this.fetchImpl(upstreamUrl.toString(), init));
      // Late fetch response cleanup & rejection absorption (F-R6-02)
      fetchPromise.then(
        (lateRes) => {
          if (settledByAbort || controller.signal.aborted) {
            void bestEffortCancel(lateRes?.body, 'late_fetch_after_abort', 0);
          }
        },
        () => undefined
      );

      let upstreamResponse: Response;
      try {
        upstreamResponse = await Promise.race([fetchPromise, fetchAbortPromise]);
      } catch (err: unknown) {
        if (err instanceof GatewayTransportError) {
          throw err;
        }
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw resolveAbortError(controller.signal);
        }
        throw new GatewayTransportError(502, 'UPSTREAM_FETCH_FAILED', 'Upstream transport error');
      } finally {
        if (onFetchAbort) {
          controller.signal.removeEventListener('abort', onFetchAbort);
          onFetchAbort = null;
        }
      }

      if (controller.signal.aborted) {
        void bestEffortCancel(upstreamResponse.body, 'aborted', 0);
        throw resolveAbortError(controller.signal);
      }

      if (upstreamResponse.status >= 300 && upstreamResponse.status <= 399) {
        await bestEffortCancel(upstreamResponse.body, 'redirect_blocked');
        throw new GatewayTransportError(502, 'GATEWAY_REDIRECT_BLOCKED', 'Upstream redirect response blocked');
      }

      const upstreamContentType = upstreamResponse.headers.get('content-type');
      if (target.allowVerifiedMfeJsContentType === true) {
        const normalizedMime = (upstreamContentType || '').split(';')[0].trim().toLowerCase();
        if (!ALLOWED_MFE_JS_MIME_TYPES.has(normalizedMime)) {
          await bestEffortCancel(upstreamResponse.body, 'mfe_invalid_mime');
          throw new GatewayTransportError(
            502,
            'MFE_INVALID_CONTENT_TYPE',
            'Upstream MFE entry must return JavaScript content type'
          );
        }
      } else if (isUnsafeExecutableContentType(upstreamContentType)) {
        await bestEffortCancel(upstreamResponse.body, 'unsafe_content_type');
        throw new GatewayTransportError(
          502,
          'UNSAFE_UPSTREAM_CONTENT_TYPE',
          'Upstream returned disallowed active document content type'
        );
      }

      const suppressBody =
        request.method === 'HEAD' || upstreamResponse.status === 204 || upstreamResponse.status === 304;

      if (suppressBody) {
        await bestEffortCancel(upstreamResponse.body, 'body_suppressed');
        return new Response(null, {
          status: upstreamResponse.status,
          headers: upstreamResponse.headers,
        });
      }

      // Enforce actual streamed response byte limit AND shared deadline during body read
      const bodyBytes = await readBoundedStreamBytes({
        stream: upstreamResponse.body,
        declaredContentLength: upstreamResponse.headers.get('content-length'),
        maxBytes: this.maxResponseBytes,
        overflowStatus: 502,
        overflowCode: 'UPSTREAM_RESPONSE_TOO_LARGE',
        signal: controller.signal,
      });

      if (controller.signal.aborted) {
        throw resolveAbortError(controller.signal);
      }

      return new Response(bodyBytes as BodyInit, {
        status: upstreamResponse.status,
        headers: upstreamResponse.headers,
      });
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  /**
   * Bounded opt-in SSE streaming transport (authenticated admin routes declaring responseMode="stream-sse").
   * Enforces first-byte timeout to upstream headers without buffering the response stream.
   * Subsequent idle/total-duration/byte limits and abort cleanup are enforced by createBoundedSsePassthroughResponse.
   */
  async invokeStreamSse(
    target: AppTransportTarget,
    request: Request,
    firstByteTimeoutMs: number,
    externalSignal?: AbortSignal
  ): Promise<Response> {
    if (target.transportType !== 'https-custom-domain' && target.transportType !== 'workers-dev-account-bound') {
      throw new GatewayTransportError(502, 'UNSUPPORTED_TRANSPORT', 'Unsupported AppTransport type');
    }

    if (externalSignal?.aborted) {
      throw resolveAbortError(externalSignal);
    }

    const hostCheck = isValidProvisionedOriginHost(target.endpoint, this.allowedZoneSuffix);
    if (!hostCheck.ok) {
      throw new GatewayTransportError(502, 'INVALID_UPSTREAM_HOST', 'Provisioned target host failed validation');
    }
    const expectedHost = (hostCheck as { ok: true; normalizedHost: string }).normalizedHost;

    let upstreamUrl: URL;
    try {
      upstreamUrl = new URL(request.url);
    } catch {
      throw new GatewayTransportError(502, 'INVALID_UPSTREAM_URL', 'Upstream URL is invalid');
    }

    if (upstreamUrl.protocol !== 'https:' || upstreamUrl.hostname.toLowerCase() !== expectedHost) {
      throw new GatewayTransportError(502, 'UPSTREAM_HOST_MISMATCH', 'Upstream URL host mismatch');
    }

    const effectiveFirstByteMs = Math.max(
      1,
      Math.min(
        SSE_FIRST_BYTE_TIMEOUT_MS,
        Number.isFinite(firstByteTimeoutMs) ? Math.floor(firstByteTimeoutMs) : SSE_FIRST_BYTE_TIMEOUT_MS
      )
    );

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onExternalAbort: (() => void) | null = null;
    let onFetchAbort: (() => void) | null = null;

    if (externalSignal) {
      onExternalAbort = () => {
        if (!controller.signal.aborted) {
          controller.abort(resolveAbortError(externalSignal));
        }
      };
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    timer = setTimeout(() => {
      timer = undefined;
      if (!controller.signal.aborted) {
        controller.abort(
          new GatewayTransportError(504, 'GATEWAY_STREAM_FIRST_BYTE_TIMEOUT', 'Upstream stream first-byte timed out')
        );
      }
    }, effectiveFirstByteMs);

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

      if (controller.signal.aborted) {
        throw resolveAbortError(controller.signal);
      }

      let settledByAbort = false;
      const fetchAbortPromise = new Promise<never>((_, reject) => {
        if (controller.signal.aborted) {
          settledByAbort = true;
          reject(resolveAbortError(controller.signal));
          return;
        }
        onFetchAbort = () => {
          settledByAbort = true;
          reject(resolveAbortError(controller.signal));
        };
        controller.signal.addEventListener('abort', onFetchAbort, { once: true });
      });

      const init: RequestInit = {
        method: request.method,
        headers: request.headers,
        redirect: 'manual',
        signal: controller.signal,
      };
      if (outboundBody !== undefined && outboundBody.byteLength > 0) {
        init.body = outboundBody as BodyInit;
      }

      const fetchPromise = Promise.resolve().then(() => this.fetchImpl(upstreamUrl.toString(), init));
      fetchPromise.then(
        (lateRes) => {
          if (settledByAbort || controller.signal.aborted) {
            void bestEffortCancel(lateRes?.body, 'late_sse_fetch_after_abort', 0);
          }
        },
        () => undefined
      );

      let upstreamResponse: Response;
      try {
        upstreamResponse = await Promise.race([fetchPromise, fetchAbortPromise]);
      } catch (err: unknown) {
        if (err instanceof GatewayTransportError) {
          throw err;
        }
        if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
          throw resolveAbortError(controller.signal);
        }
        throw new GatewayTransportError(502, 'UPSTREAM_FETCH_FAILED', 'Upstream stream transport error');
      } finally {
        if (onFetchAbort) {
          controller.signal.removeEventListener('abort', onFetchAbort);
          onFetchAbort = null;
        }
      }

      if (upstreamResponse.status >= 300 && upstreamResponse.status <= 399) {
        await bestEffortCancel(upstreamResponse.body, 'redirect_blocked');
        throw new GatewayTransportError(502, 'GATEWAY_REDIRECT_BLOCKED', 'Upstream redirect response blocked');
      }

      return upstreamResponse;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (externalSignal && onExternalAbort) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }
}

export interface BoundedSsePassthroughOptions {
  upstreamResponse: Response;
  method: string;
  correlationId: string;
  serverTiming: string;
  maxBytes?: number;
  idleTimeoutMs?: number;
  maxTotalDurationMs?: number;
  clientSignal?: AbortSignal;
  upstreamAbortController?: AbortController;
  isLegacyAlias?: boolean;
}

function encodeTerminalSseErrorFrame(code: string, message: string): Uint8Array {
  const payload = JSON.stringify({ code, message, interrupted: true });
  return new TextEncoder().encode(`event: error\ndata: ${payload}\n\n`);
}

/**
 * Validates and wraps an upstream SSE Response into a strictly bounded passthrough stream.
 * - Non-2xx upstream responses are buffered & sanitized through sanitizeUpstreamResponse.
 * - 2xx responses MUST carry Content-Type: text/event-stream (fail closed 502 otherwise).
 * - Enforces cumulative byte cap (default 512 KiB), idle chunk timeout (default 60s to accommodate
 *   reasoning models before first visible delta), total wall-clock cap (default 120s), client
 *   disconnect/abort propagation, and clean terminal error framing (never labels interrupted output as complete).
 */
export async function createBoundedSsePassthroughResponse(
  options: BoundedSsePassthroughOptions
): Promise<Response> {
  const {
    upstreamResponse,
    method,
    correlationId,
    serverTiming,
    clientSignal,
    upstreamAbortController,
    isLegacyAlias,
  } = options;
  const maxBytes = options.maxBytes ?? SSE_MAX_RESPONSE_BYTES;
  const idleTimeoutMs = options.idleTimeoutMs ?? SSE_IDLE_CHUNK_TIMEOUT_MS;
  const maxTotalDurationMs = options.maxTotalDurationMs ?? SSE_MAX_TOTAL_DURATION_MS;

  if (upstreamResponse.status >= 300 && upstreamResponse.status <= 399) {
    await bestEffortCancel(upstreamResponse.body, 'redirect_blocked');
    throw new GatewayTransportError(502, 'GATEWAY_REDIRECT_BLOCKED', 'Upstream redirect response blocked');
  }

  // Non-2xx error responses (400/401/403/409/429/502/503) are sanitized as normal bounded responses
  if (upstreamResponse.status < 200 || upstreamResponse.status >= 300) {
    const sanitized = await sanitizeUpstreamResponse({
      upstreamResponse,
      method,
      isAuthenticated: true,
      correlationId,
      serverTiming,
      maxResponseBytes: Math.min(maxBytes, 256 * 1024),
      signal: clientSignal,
    });
    if (isLegacyAlias) {
      const h = new Headers(sanitized.headers);
      h.set('Deprecation', 'true');
      return new Response(sanitized.body, { status: sanitized.status, headers: h });
    }
    return sanitized;
  }

  const rawContentType = upstreamResponse.headers.get('content-type') ?? '';
  const normalizedMime = rawContentType.split(';')[0].trim().toLowerCase();
  if (normalizedMime !== 'text/event-stream') {
    await bestEffortCancel(upstreamResponse.body, 'invalid_sse_content_type');
    throw new GatewayTransportError(
      502,
      'INVALID_STREAM_CONTENT_TYPE',
      'Upstream streaming route must return text/event-stream'
    );
  }

  if (!upstreamResponse.body) {
    throw new GatewayTransportError(502, 'EMPTY_STREAM_BODY', 'Upstream streaming response had no body');
  }

  const outHeaders = new Headers({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'private, no-store, no-transform',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'X-Correlation-Id': correlationId,
    'X-Accel-Buffering': 'no',
    'Server-Timing': serverTiming,
  });
  if (isLegacyAlias) {
    outHeaders.set('Deprecation', 'true');
  }

  const reader = upstreamResponse.body.getReader();
  let totalBytes = 0;
  let closed = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  let onClientAbort: (() => void) | null = null;

  const clearTimersAndListeners = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    if (totalTimer !== undefined) {
      clearTimeout(totalTimer);
      totalTimer = undefined;
    }
    if (clientSignal && onClientAbort) {
      clientSignal.removeEventListener('abort', onClientAbort);
      onClientAbort = null;
    }
  };

  const abortUpstream = (reason: string) => {
    try {
      upstreamAbortController?.abort(new GatewayTransportError(499, 'CLIENT_ABORTED', reason));
    } catch {
      // ignore
    }
    try {
      void reader.cancel(reason).catch(() => undefined);
    } catch {
      // ignore
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const terminateWithErrorFrame = (code: string, message: string, emitFrame: boolean) => {
        if (closed) return;
        closed = true;
        clearTimersAndListeners();
        abortUpstream(code);
        if (emitFrame) {
          try {
            controller.enqueue(encodeTerminalSseErrorFrame(code, message));
          } catch {
            // ignore if downstream already closed
          }
        }
        try {
          controller.close();
        } catch {
          // ignore
        }
      };

      const resetIdleTimer = () => {
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          terminateWithErrorFrame('STREAM_IDLE_TIMEOUT', 'Upstream SSE stream idle timeout exceeded', true);
        }, idleTimeoutMs);
      };

      totalTimer = setTimeout(() => {
        terminateWithErrorFrame('STREAM_DURATION_EXCEEDED', 'Upstream SSE stream max duration exceeded', true);
      }, maxTotalDurationMs);

      if (clientSignal) {
        if (clientSignal.aborted) {
          terminateWithErrorFrame('CLIENT_ABORTED', 'Client disconnected', false);
          return;
        }
        onClientAbort = () => {
          terminateWithErrorFrame('CLIENT_ABORTED', 'Client disconnected', false);
        };
        clientSignal.addEventListener('abort', onClientAbort, { once: true });
      }

      const pump = async () => {
        try {
          resetIdleTimer();
          while (!closed) {
            const { done, value } = await reader.read();
            if (closed) break;
            if (done) {
              closed = true;
              clearTimersAndListeners();
              try {
                controller.close();
              } catch {
                // ignore
              }
              return;
            }
            if (!value || value.byteLength === 0) {
              continue;
            }
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              terminateWithErrorFrame(
                'STREAM_BYTE_LIMIT_EXCEEDED',
                'Upstream SSE stream exceeded maximum byte limit',
                true
              );
              return;
            }
            resetIdleTimer();
            controller.enqueue(value);
          }
        } catch {
          terminateWithErrorFrame('STREAM_UPSTREAM_INTERRUPTED', 'Upstream SSE stream interrupted', true);
        }
      };

      void pump();
    },
    cancel(reason) {
      if (closed) return;
      closed = true;
      clearTimersAndListeners();
      abortUpstream(typeof reason === 'string' ? reason : 'downstream_cancelled');
    },
  });

  return new Response(stream, {
    status: 200,
    headers: outHeaders,
  });
}
