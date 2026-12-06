/**
 * Shared Pre-Parser Bounded Stream & JSON Depth Guard Middleware (WP-P2-02C Batch A).
 *
 * Security invariants:
 * - Runs BEFORE downstream body parsers (`c.req.json()`, `c.req.parseBody()`, `zValidator`).
 * - Reuses `readBoundedStreamBytes`, `createGatewayDeadlineBudget`, and `GatewayTransportError`
 *   from `gateway/app-transport.ts` to enforce ACTUAL streamed byte caps regardless of missing
 *   or falsified `Content-Length`, with bounded cancellation on overflow, timeout, or client abort.
 * - Preserves downstream Hono request semantics (`c.req.json()`, `c.req.parseBody()`, `zValidator`)
 *   by replacing `c.req.raw` with a clean buffered `Request` carrying the verified bytes and headers.
 * - Enforces iterative (non-recursive) JSON nesting depth limits (`<= maxJsonDepth`, default 10)
 *   before downstream schema validation.
 */

import { Context, MiddlewareHandler } from 'hono';
import {
  DEFAULT_GATEWAY_TIMEOUT_MS,
  GatewayDeadlineBudget,
  GatewayTransportError,
  createGatewayDeadlineBudget,
  readBoundedStreamBytes,
} from '../gateway/app-transport';

export const DEFAULT_MAX_JSON_DEPTH = 10;
export const DEFAULT_BODY_READ_TIMEOUT_MS = DEFAULT_GATEWAY_TIMEOUT_MS;

export interface BodyLimitOptions {
  /** Maximum actual streamed body bytes allowed. */
  maxBytes: number;
  /** Body validation mode: 'json' parses & checks JSON depth; 'multipart' / 'raw' bounds bytes only. */
  mode: 'json' | 'multipart' | 'raw';
  /** Maximum JSON nesting depth when mode === 'json' (default 10). */
  maxJsonDepth?: number;
  /** Require non-empty body when mode === 'json' (default true). */
  requireNonEmptyJson?: boolean;
  /** Bounded stream read timeout in ms (default 8000ms). */
  timeoutMs?: number;
}

const METHODS_WITH_BODY = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function bodyGuardErrorResponse(
  status: 400 | 413 | 499 | 504,
  code: string,
  message: string
): Response {
  return new Response(
    JSON.stringify({
      success: false,
      error_code: code,
      error: message,
      message,
    }),
    {
      status,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
        'Cache-Control': 'private, no-store',
        Pragma: 'no-cache',
      },
    }
  );
}

/**
 * Iterative (stack-safe, zero recursion) JSON structural nesting depth check.
 * Counts nesting depth of objects `{}` and arrays `[]` directly on raw JSON text
 * BEFORE `JSON.parse()` so pathological deeply nested inputs fail fast without
 * risking V8 call-stack exhaustion.
 */
export function checkJsonNestingDepth(
  rawJson: string,
  maxDepth: number = DEFAULT_MAX_JSON_DEPTH
): { ok: true; observedMaxDepth: number } | { ok: false; code: 'JSON_DEPTH_EXCEEDED' } {
  let depth = 0;
  let observedMaxDepth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < rawJson.length; i++) {
    const ch = rawJson.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 92 /* '\\' */) {
        escaped = true;
      } else if (ch === 34 /* '"' */) {
        inString = false;
      }
      continue;
    }

    if (ch === 34 /* '"' */) {
      inString = true;
    } else if (ch === 123 /* '{' */ || ch === 91 /* '[' */) {
      depth += 1;
      if (depth > observedMaxDepth) {
        observedMaxDepth = depth;
      }
      if (depth > maxDepth) {
        return { ok: false, code: 'JSON_DEPTH_EXCEEDED' };
      }
    } else if (ch === 125 /* '}' */ || ch === 93 /* ']' */) {
      if (depth > 0) {
        depth -= 1;
      }
    }
  }

  return { ok: true, observedMaxDepth };
}

/**
 * Reconstruct a clean buffered Request so downstream Hono parsers (`c.req.json()`,
 * `c.req.parseBody()`, `@hono/zod-validator`) read the already-bounded bytes identically
 * while preserving the original client request AbortSignal (F-R12-01).
 */
function attachBufferedRequest(c: Context, bytes: Uint8Array): void {
  const orig = c.req.raw;
  const headers = new Headers(orig.headers);
  headers.delete('transfer-encoding');
  headers.set('content-length', String(bytes.byteLength));
  // Preserve exact method, URL, headers (including multipart boundary), original signal, and bounded bytes
  const bufferedReq = new Request(orig.url, {
    method: orig.method,
    headers,
    body: bytes.byteLength > 0 ? (bytes as BodyInit) : undefined,
    signal: orig.signal,
  });
  const reqMutable = c.req as unknown as { raw: Request; bodyCache: Record<string, unknown> };
  reqMutable.raw = bufferedReq;
  reqMutable.bodyCache = {};
}

function checkPreHandoffCancellation(
  origSignal: AbortSignal | undefined,
  budget: GatewayDeadlineBudget
): Response | null {
  if (origSignal?.aborted || budget.getAbortKind() === 'client_abort') {
    return bodyGuardErrorResponse(499, 'CLIENT_ABORTED', 'Client aborted request');
  }
  if (budget.signal.aborted || budget.remainingMs() <= 0) {
    return bodyGuardErrorResponse(504, 'GATEWAY_TIMEOUT', 'Request body read timed out');
  }
  return null;
}

/**
 * Shared pre-parser bounded body middleware.
 * Enforces read budget ONLY during request body buffering and pre-parser validation,
 * cleans up timers/listeners in `finally` before calling `next()`, and preserves
 * the original client AbortSignal on the reconstructed Request for downstream handlers.
 */
export function createBodyLimitMiddleware(options: BodyLimitOptions): MiddlewareHandler {
  const maxBytes = Math.max(1, Math.floor(options.maxBytes));
  const maxJsonDepth = options.maxJsonDepth ?? DEFAULT_MAX_JSON_DEPTH;
  const requireNonEmptyJson = options.requireNonEmptyJson ?? true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS;

  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (!METHODS_WITH_BODY.has(method)) {
      await next();
      return;
    }

    const origSignal = c.req.raw.signal;
    if (origSignal?.aborted) {
      return bodyGuardErrorResponse(499, 'CLIENT_ABORTED', 'Client aborted request');
    }

    const budget = createGatewayDeadlineBudget({
      totalBudgetMs: timeoutMs,
      clientSignal: origSignal,
    });

    try {
      let bytes: Uint8Array;
      try {
        bytes = await readBoundedStreamBytes({
          stream: c.req.raw.body,
          declaredContentLength: c.req.header('content-length') ?? null,
          maxBytes,
          overflowStatus: 413,
          overflowCode: 'PAYLOAD_TOO_LARGE',
          signal: budget.signal,
          abortErrorFactory: () => budget.toAbortError(),
        });
      } catch (err: unknown) {
        if (origSignal?.aborted || budget.getAbortKind() === 'client_abort') {
          return bodyGuardErrorResponse(499, 'CLIENT_ABORTED', 'Client aborted request');
        }
        if (err instanceof GatewayTransportError) {
          const status = err.status === 502 ? 400 : err.status;
          return bodyGuardErrorResponse(status, err.code, err.message);
        }
        if (budget.signal.aborted || budget.remainingMs() <= 0) {
          return bodyGuardErrorResponse(504, 'GATEWAY_TIMEOUT', 'Request body read timed out');
        }
        return bodyGuardErrorResponse(400, 'INVALID_REQUEST_BODY', 'Failed to read request body');
      }

      const postReadCancel = checkPreHandoffCancellation(origSignal, budget);
      if (postReadCancel) {
        return postReadCancel;
      }

      if (options.mode === 'json') {
        if (bytes.byteLength === 0) {
          if (requireNonEmptyJson) {
            return bodyGuardErrorResponse(400, 'EMPTY_JSON_BODY', 'JSON request body is required');
          }
        } else {
          let rawText: string;
          try {
            rawText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
          } catch {
            return bodyGuardErrorResponse(400, 'INVALID_UTF8_BODY', 'Request body must be valid UTF-8');
          }

          const depthCheck = checkJsonNestingDepth(rawText, maxJsonDepth);
          if (!depthCheck.ok) {
            return bodyGuardErrorResponse(
              400,
              'JSON_DEPTH_EXCEEDED',
              `JSON nesting depth exceeds maximum allowed depth of ${maxJsonDepth}`
            );
          }

          try {
            JSON.parse(rawText);
          } catch {
            return bodyGuardErrorResponse(400, 'INVALID_JSON_BODY', 'Malformed JSON request body');
          }
        }
      }

      // F-R12-01: Re-check client cancellation & remaining read budget AFTER JSON validation and BEFORE handoff
      const preHandoffCancel = checkPreHandoffCancellation(origSignal, budget);
      if (preHandoffCancel) {
        return preHandoffCancel;
      }

      attachBufferedRequest(c, bytes);
    } finally {
      // Always clean up read-budget timer and abort listener BEFORE handing off to downstream,
      // so the body-read budget never turns into a whole-request hard wall-clock timeout.
      budget.cleanup();
    }

    if (origSignal?.aborted) {
      return bodyGuardErrorResponse(499, 'CLIENT_ABORTED', 'Client aborted request');
    }

    await next();
  };
}
