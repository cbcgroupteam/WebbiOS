/**
 * Post-Update Asset Readiness Guard (U1.3 / EX-71-CORE-04).
 *
 * Reads `/assets-manifest.json` (`cache: 'reload'`), loads every listed `/assets/` file
 * with `cache: 'reload'`, verifies its Content-Type and SHA-256, and requires TWO
 * consecutive complete passes ~5 seconds apart before enabling Reload.
 *
 * After 2 minutes without two consecutive passes, still allows Reload with a clear warning.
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

export async function verifyAssetsManifestPass(
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis),
  signal?: AbortSignal
): Promise<{ ok: boolean; manifest?: AssetsManifestV1 }> {
  try {
    const mRes = await fetchImpl('/assets-manifest.json', {
      method: 'GET',
      cache: 'reload',
      credentials: 'same-origin',
      signal,
    });
    if (!mRes.ok) return { ok: false };
    const mCt = (mRes.headers.get('content-type') || '').toLowerCase();
    if (mCt.includes('text/html')) return { ok: false };
    const manifest = (await mRes.json().catch(() => null)) as AssetsManifestV1 | null;
    if (!manifest || !Array.isArray(manifest.files) || manifest.files.length === 0) {
      return { ok: false };
    }

    for (const entry of manifest.files) {
      if (!entry || typeof entry.path !== 'string' || !entry.path.startsWith('/assets/')) {
        return { ok: false };
      }
      if (typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(entry.sha256)) {
        return { ok: false };
      }
      const res = await fetchImpl(entry.path, {
        method: 'GET',
        cache: 'reload',
        credentials: 'same-origin',
        signal,
      });
      if (!res.ok) return { ok: false };
      if (!isExpectedAssetContentType(entry.path, res.headers.get('content-type') || '')) {
        return { ok: false };
      }
      const buf = await res.arrayBuffer();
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
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis)
): Promise<void> {
  try {
    await fetchImpl('/', { cache: 'reload', credentials: 'same-origin' }).catch(() => {});
    await verifyAssetsManifestPass(fetchImpl);
  } catch {
    // best effort before reload
  }
}

export interface WaitForNewAssetsOptions {
  readonly pollIntervalMs?: number;
  readonly timeoutMs?: number;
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
  const requiredConsecutivePasses = options.requiredConsecutivePasses ?? 2;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const signal = options.signal;

  const deadline = Date.now() + timeoutMs;
  let consecutivePasses = 0;

  while (!signal?.aborted) {
    const pass = await verifyAssetsManifestPass(fetchImpl, signal);
    if (signal?.aborted) {
      return { status: 'idle', consecutivePasses, canReload: false, warningMessage: null };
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

    if (Date.now() >= deadline) {
      const timedOut: UpdateReloadReadinessState = {
        status: 'timeout_allow_reload',
        consecutivePasses,
        canReload: true,
        warningMessage: UPDATE_RELOAD_TIMEOUT_WARNING,
      };
      options.onProgress?.(timedOut);
      return timedOut;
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
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, waitMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  return { status: 'idle', consecutivePasses, canReload: false, warningMessage: null };
}

export function useUpdateReloadReadiness(
  active: boolean,
  opts: { pollIntervalMs?: number; timeoutMs?: number } = {}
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
  }, [active, opts.pollIntervalMs, opts.timeoutMs]);

  return state;
}
