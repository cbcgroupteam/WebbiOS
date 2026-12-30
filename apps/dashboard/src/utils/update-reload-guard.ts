/**
 * Post-Update Asset Readiness Guard (U1.3, U1-3, U1-4 / EX-71-CORE-04).
 *
 * - Reads `/assets-manifest.json` (`cache: 'reload'`), verifies `buildLabel` matches
 *   `expectedBuildLabel` (when known), verifies `/index.html` references files in that
 *   manifest, and verifies every listed `/assets/` file's Content-Type and SHA-256.
 * - Requires TWO consecutive complete passes ~5 seconds apart before enabling Reload.
 * - Enforces a 10-second per-request timeout AND aborts an in-flight pass immediately
 *   when the total deadline (`timeoutMs`, default 2 minutes) expires.
 * - When `expectedBuildLabel` is unknown, waits for the 2-minute timeout path and offers
 *   Reload with a clear warning rather than accepting an unverified old manifest early.
 */

import { useEffect, useState } from 'react';

export interface AssetManifestEntry {
  readonly path: string;
  readonly sha256: string;
  readonly bytes?: number;
  readonly contentType?: string;
}

export interface AssetsManifestV1 {
  readonly schemaVersion: '1.0.0';
  readonly buildLabel?: string;
  readonly files: readonly AssetManifestEntry[];
}

export type UpdateReloadReadinessStatus = 'idle' | 'checking' | 'ready' | 'timeout_allow_reload';

export interface UpdateReloadReadinessState {
  readonly status: UpdateReloadReadinessStatus;
  readonly consecutivePasses: number;
  readonly canReload: boolean;
  readonly warningMessage: { readonly en: string; readonly vi: string } | null;
}

export const UPDATE_RELOAD_TIMEOUT_WARNING = Object.freeze({
  vi: 'Một vài tệp chưa sẵn sàng, trang có thể cần tải lại lần nữa',
  en: 'Some files are not ready yet. The page may need another reload.',
});

export const DEFAULT_PER_REQUEST_TIMEOUT_MS = 10_000;
export const MAX_RELOAD_REFRESH_WAIT_MS = 15_000;

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const hashBuf = await crypto.subtle.digest('SHA-256', buf);
  const bytes = new Uint8Array(hashBuf);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function isExpectedAssetContentType(assetPath: string, contentTypeHeader: string): boolean {
  const ct = contentTypeHeader.toLowerCase();
  if (ct.includes('text/html')) return false;
  if (/\.m?js$/i.test(assetPath)) {
    return ct.includes('javascript') || ct.includes('ecmascript') || ct === '';
  }
  if (/\.css$/i.test(assetPath)) {
    return ct.includes('text/css') || ct === '';
  }
  return true;
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

async function fetchBoundedRead<T>(
  fetchImpl: typeof fetch,
  url: string,
  parentSignal: AbortSignal | undefined,
  perRequestTimeoutMs: number,
  readBody: (res: Response) => Promise<T>
): Promise<{ res: Response; body: T }> {
  const ctrl = new AbortController();
  const onParentAbort = () => ctrl.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      ctrl.abort();
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => ctrl.abort(), perRequestTimeoutMs);
  try {
    const res = await raceWithAbort(
      fetchImpl(url, {
        method: 'GET',
        cache: 'reload',
        credentials: 'same-origin',
        signal: ctrl.signal,
      }),
      ctrl.signal
    );
    const body = await raceWithAbort(readBody(res), ctrl.signal);
    return { res, body };
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

function extractIndexHtmlAssetPaths(html: string): string[] {
  const out: string[] = [];
  const re = /(?:src|href)=["'](\/assets\/[^"']+\.(?:m?js|css))["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (m[1]) out.push(m[1]);
  }
  return out;
}

export interface VerifyAssetsManifestOptions {
  readonly expectedBuildLabel?: string | null;
  readonly perRequestTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export async function verifyAssetsManifestPass(
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  signalOrOptions?: AbortSignal | VerifyAssetsManifestOptions
): Promise<{ ok: boolean; manifest?: AssetsManifestV1 }> {
  const opts: VerifyAssetsManifestOptions =
    signalOrOptions && 'aborted' in signalOrOptions
      ? { signal: signalOrOptions }
      : (signalOrOptions ?? {});
  const signal = opts.signal;
  const perRequestTimeoutMs = opts.perRequestTimeoutMs ?? DEFAULT_PER_REQUEST_TIMEOUT_MS;
  const expectedBuildLabel =
    typeof opts.expectedBuildLabel === 'string' && opts.expectedBuildLabel.trim()
      ? opts.expectedBuildLabel.trim()
      : null;

  try {
    const { res: mRes, body: manifest } = await fetchBoundedRead(
      fetchImpl,
      '/assets-manifest.json',
      signal,
      perRequestTimeoutMs,
      async (res) => {
        if (!res.ok) return null;
        const mCt = (res.headers.get('content-type') || '').toLowerCase();
        if (mCt.includes('text/html')) return null;
        return (await res.json().catch(() => null)) as AssetsManifestV1 | null;
      }
    );
    if (!mRes.ok || !manifest || !Array.isArray(manifest.files) || manifest.files.length === 0) {
      return { ok: false };
    }

    // U1-3: Compare buildLabel against the expected new version when provided
    if (expectedBuildLabel) {
      const actualLabel = typeof manifest.buildLabel === 'string' ? manifest.buildLabel.trim() : '';
      if (actualLabel !== expectedBuildLabel) {
        return { ok: false };
      }
    }

    const manifestPaths = new Set<string>();
    for (const entry of manifest.files) {
      if (!entry || typeof entry.path !== 'string' || !entry.path.startsWith('/assets/')) {
        return { ok: false };
      }
      if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
        return { ok: false };
      }
      manifestPaths.add(entry.path);
    }

    // U1-3 + U1-9: Verify /index.html references files in this manifest with timer kept through body read
    const { res: idxRes, body: idxHtml } = await fetchBoundedRead(
      fetchImpl,
      '/index.html',
      signal,
      perRequestTimeoutMs,
      async (res) => (res.ok ? res.text() : '')
    );
    if (!idxRes.ok) return { ok: false };
    const referencedAssets = extractIndexHtmlAssetPaths(idxHtml);
    if (referencedAssets.length === 0) return { ok: false };
    for (const refPath of referencedAssets) {
      if (!manifestPaths.has(refPath)) {
        return { ok: false };
      }
    }

    for (const entry of manifest.files) {
      if (signal?.aborted) return { ok: false };
      const { res, body: buf } = await fetchBoundedRead(
        fetchImpl,
        entry.path,
        signal,
        perRequestTimeoutMs,
        async (r) => {
          if (!r.ok) return null;
          if (!isExpectedAssetContentType(entry.path, r.headers.get('content-type') || '')) {
            return null;
          }
          return r.arrayBuffer();
        }
      );
      if (!res.ok || !buf) return { ok: false };
      const digest = await sha256Hex(buf);
      if (digest !== entry.sha256.toLowerCase()) {
        return { ok: false };
      }
    }
    return { ok: true, manifest };
  } catch {
    return { ok: false };
  }
}

export async function refreshInterfaceAssetsBeforeReload(
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  maxWaitMs: number = MAX_RELOAD_REFRESH_WAIT_MS
): Promise<void> {
  const ctrl = new AbortController();
  const hardTimer = setTimeout(() => ctrl.abort(), maxWaitMs);
  try {
    await Promise.race([
      (async () => {
        await fetchBoundedRead(fetchImpl, '/', ctrl.signal, DEFAULT_PER_REQUEST_TIMEOUT_MS, (r) =>
          r.text().catch(() => '')
        ).catch(() => {});
        await verifyAssetsManifestPass(fetchImpl, {
          signal: ctrl.signal,
          perRequestTimeoutMs: DEFAULT_PER_REQUEST_TIMEOUT_MS,
        });
      })(),
      new Promise<void>((resolve) => setTimeout(resolve, maxWaitMs)),
    ]);
  } catch {
    // best effort before reload
  } finally {
    clearTimeout(hardTimer);
    ctrl.abort();
  }
}

export interface WaitForNewAssetsOptions {
  readonly expectedBuildLabel?: string | null;
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly perRequestTimeoutMs?: number;
  readonly requiredConsecutivePasses?: number;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly onProgress?: (state: UpdateReloadReadinessState) => void;
}

export async function waitForNewAssetsReady(
  options: WaitForNewAssetsOptions = {}
): Promise<UpdateReloadReadinessState> {
  const pollIntervalMs = options.pollIntervalMs ?? 5_000;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const perRequestTimeoutMs = options.perRequestTimeoutMs ?? DEFAULT_PER_REQUEST_TIMEOUT_MS;
  const requiredConsecutivePasses = options.requiredConsecutivePasses ?? 2;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const externalSignal = options.signal;
  const expectedBuildLabel =
    typeof options.expectedBuildLabel === 'string' && options.expectedBuildLabel.trim()
      ? options.expectedBuildLabel.trim()
      : null;

  // U1-4: Deadline controller aborts any in-flight pass immediately when timeoutMs is reached
  const deadlineCtrl = new AbortController();
  let timedOutFlag = false;
  const deadlineTimer = setTimeout(() => {
    timedOutFlag = true;
    deadlineCtrl.abort();
  }, timeoutMs);

  const onExternalAbort = () => deadlineCtrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      deadlineCtrl.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const deadline = Date.now() + timeoutMs;
  let consecutivePasses = 0;

  try {
    // U1-3: If the expected new version is NOT known, use the 2-minute path with its warning
    if (!expectedBuildLabel) {
      options.onProgress?.({
        status: 'checking',
        consecutivePasses: 0,
        canReload: false,
        warningMessage: null,
      });
      await new Promise<void>((resolve) => {
        if (deadlineCtrl.signal.aborted) {
          resolve();
          return;
        }
        deadlineCtrl.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      if (externalSignal?.aborted) {
        return { status: 'idle', consecutivePasses: 0, canReload: false, warningMessage: null };
      }
      const timedOut: UpdateReloadReadinessState = {
        status: 'timeout_allow_reload',
        consecutivePasses: 0,
        canReload: true,
        warningMessage: UPDATE_RELOAD_TIMEOUT_WARNING,
      };
      options.onProgress?.(timedOut);
      return timedOut;
    }

    while (!externalSignal?.aborted) {
      const pass = await verifyAssetsManifestPass(fetchImpl, {
        expectedBuildLabel,
        perRequestTimeoutMs: Math.min(perRequestTimeoutMs, Math.max(50, deadline - Date.now())),
        signal: deadlineCtrl.signal,
      });
      if (externalSignal?.aborted) {
        return { status: 'idle', consecutivePasses, canReload: false, warningMessage: null };
      }
      if (timedOutFlag || Date.now() >= deadline) {
        const timedOut: UpdateReloadReadinessState = {
          status: 'timeout_allow_reload',
          consecutivePasses,
          canReload: true,
          warningMessage: UPDATE_RELOAD_TIMEOUT_WARNING,
        };
        options.onProgress?.(timedOut);
        return timedOut;
      }

      if (pass.ok) {
        consecutivePasses += 1;
        if (consecutivePasses >= requiredConsecutivePasses) {
          const done: UpdateReloadReadinessState = {
            status: 'ready',
            consecutivePasses,
            canReload: true,
            warningMessage: null,
          };
          options.onProgress?.(done);
          return done;
        }
      } else {
        consecutivePasses = 0;
      }

      options.onProgress?.({
        status: 'checking',
        consecutivePasses,
        canReload: false,
        warningMessage: null,
      });

      const waitMs = Math.min(pollIntervalMs, Math.max(50, deadline - Date.now()));
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          deadlineCtrl.signal.removeEventListener('abort', onWaitAbort);
          resolve();
        }, waitMs);
        const onWaitAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        if (deadlineCtrl.signal.aborted) {
          clearTimeout(timer);
          resolve();
          return;
        }
        deadlineCtrl.signal.addEventListener('abort', onWaitAbort, { once: true });
      });

      if (externalSignal?.aborted) {
        return { status: 'idle', consecutivePasses, canReload: false, warningMessage: null };
      }
      if (timedOutFlag || Date.now() >= deadline) {
        const timedOut: UpdateReloadReadinessState = {
          status: 'timeout_allow_reload',
          consecutivePasses,
          canReload: true,
          warningMessage: UPDATE_RELOAD_TIMEOUT_WARNING,
        };
        options.onProgress?.(timedOut);
        return timedOut;
      }
    }

    return { status: 'idle', consecutivePasses, canReload: false, warningMessage: null };
  } finally {
    clearTimeout(deadlineTimer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

export function useUpdateReloadReadiness(
  active: boolean,
  opts: { expectedBuildLabel?: string | null; pollIntervalMs?: number; timeoutMs?: number } = {}
): UpdateReloadReadinessState {
  const [state, setState] = useState<UpdateReloadReadinessState>({
    status: active ? 'checking' : 'idle',
    consecutivePasses: 0,
    canReload: false,
    warningMessage: null,
  });

  useEffect(() => {
    if (!active) {
      setState({ status: 'idle', consecutivePasses: 0, canReload: false, warningMessage: null });
      return;
    }
    const controller = new AbortController();
    setState({ status: 'checking', consecutivePasses: 0, canReload: false, warningMessage: null });
    void waitForNewAssetsReady({
      expectedBuildLabel: opts.expectedBuildLabel,
      pollIntervalMs: opts.pollIntervalMs,
      timeoutMs: opts.timeoutMs,
      signal: controller.signal,
      onProgress: (next) => {
        if (!controller.signal.aborted) setState(next);
      },
    });
    return () => {
      controller.abort();
    };
  }, [active, opts.expectedBuildLabel, opts.pollIntervalMs, opts.timeoutMs]);

  return state;
}
