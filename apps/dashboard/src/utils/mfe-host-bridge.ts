/**
 * Generic First-Party Single-Bundle MFE Host Bridge & Bounded Lifecycle Monitor.
 *
 * Security & Honest Architectural Boundaries:
 * - Same-origin first-party MFE code is trusted code running in the host DOM (NOT a security sandbox).
 * - The host bridge avoids handing out raw JWT/refresh credentials to MFE modules and restricts
 *   `host.request()` strictly to the mounted app's `/v1/apps/:slug/*` Gateway namespace.
 * - Bounded lifecycle revocation polls `/v1/admin/apps/:slug/runtime` every 30s, on `visibilitychange`,
 *   and traps `401`/`403`/`503` gateway responses to trigger automatic `unmount()` and DOM cleanup.
 *   This is bounded revocation (`<= 30s` heartbeat / `<= 60s` delegation TTL), NOT instant revocation
 *   and NOT a guarantee against arbitrary side effects already executed by trusted first-party scripts.
 */

import { type MfeRuntimeDescriptor, sanitizeInternalRedirectPath } from './security';

export const MFE_HOST_CONTRACT_VERSION = '1.0.0' as const;
export const MFE_DEFAULT_HEARTBEAT_MS = 30_000;
export const MFE_SCRIPT_LOAD_TIMEOUT_MS = 10_000;

export interface MfeHostRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
}

export interface MfeHostBridgeV1 {
  readonly contractVersion: typeof MFE_HOST_CONTRACT_VERSION;
  readonly appSlug: string;
  readonly observedVersion: string;
  readonly observedDigest: string;
  readonly subPath: string;
  readonly locale: string;
  navigate(to: string): void;
  request<T = unknown>(relativePath: string, options?: MfeHostRequestOptions): Promise<T>;
}

export interface MfeModuleExportsV1 {
  readonly contractVersion: typeof MFE_HOST_CONTRACT_VERSION;
  mount(container: HTMLElement, host: MfeHostBridgeV1): void | (() => void) | Promise<void | (() => void)>;
  unmount?(container: HTMLElement): void | Promise<void>;
}

export interface MfeGlobalRegistry {
  register(appSlug: string, integritySha256: string, mod: MfeModuleExportsV1): void;
  consume(appSlug: string, integritySha256: string): MfeModuleExportsV1 | null;
}

declare global {
  interface Window {
    __WEBBIOS_MFE_REGISTRY__?: MfeGlobalRegistry;
  }
}

const REGISTRY_MAP = new Map<string, MfeModuleExportsV1>();

function registryKey(appSlug: string, integritySha256: string): string {
  return `${appSlug.trim()}@${integritySha256.trim().toLowerCase()}`;
}

export function ensureMfeGlobalRegistry(win: Window = window): MfeGlobalRegistry {
  if (!win.__WEBBIOS_MFE_REGISTRY__) {
    win.__WEBBIOS_MFE_REGISTRY__ = {
      register(appSlug: string, integritySha256: string, mod: MfeModuleExportsV1) {
        if (
          typeof appSlug !== 'string' ||
          !/^[a-z][a-z0-9-]{1,31}$/.test(appSlug) ||
          typeof integritySha256 !== 'string' ||
          !/^[a-f0-9]{64}$/i.test(integritySha256.trim()) ||
          !mod ||
          typeof mod !== 'object' ||
          mod.contractVersion !== MFE_HOST_CONTRACT_VERSION ||
          typeof mod.mount !== 'function'
        ) {
          return;
        }
        REGISTRY_MAP.set(registryKey(appSlug, integritySha256), mod);
      },
      consume(appSlug: string, integritySha256: string): MfeModuleExportsV1 | null {
        const key = registryKey(appSlug, integritySha256);
        const mod = REGISTRY_MAP.get(key) ?? null;
        if (mod) {
          REGISTRY_MAP.delete(key);
        }
        return mod;
      },
    };
  }
  return win.__WEBBIOS_MFE_REGISTRY__;
}

export function clearMfeGlobalRegistryForTests(): void {
  REGISTRY_MAP.clear();
}

export interface CreateMfeHostBridgeParams {
  descriptor: MfeRuntimeDescriptor;
  subPath: string;
  locale: string;
  navigateImpl: (safeInternalPath: string) => void;
  requestAppGatewayImpl: (
    slug: string,
    relativePath: string,
    init?: RequestInit
  ) => Promise<unknown>;
  onLifecycleRevoked: (reasonCode: string) => void;
}

/**
 * Creates a frozen `MfeHostBridgeV1` scoped strictly to `descriptor.slug`.
 * - Never exposes raw JWT/refresh tokens.
 * - Traps `401`, `403`, and `503` responses from the app gateway to trigger bounded revocation check.
 * - Sanitizes all `navigate()` targets strictly inside `/apps/:slug` or safe internal routes.
 */
export function createMfeHostBridge(params: CreateMfeHostBridgeParams): MfeHostBridgeV1 {
  const { descriptor, subPath, locale, navigateImpl, requestAppGatewayImpl, onLifecycleRevoked } = params;

  const bridge: MfeHostBridgeV1 = {
    contractVersion: MFE_HOST_CONTRACT_VERSION,
    appSlug: descriptor.slug,
    observedVersion: descriptor.observedVersion,
    observedDigest: descriptor.observedDigest,
    subPath,
    locale,
    navigate(to: string) {
      const normalized = typeof to === 'string' && to.trim().startsWith('/')
        ? to.trim()
        : `/apps/${descriptor.slug}/${String(to || '').replace(/^\/+/, '')}`;
      const safe = sanitizeInternalRedirectPath(normalized, `/apps/${descriptor.slug}`);
      // Keep app-initiated navigation confined to the app's own `/apps/:slug` subtree
      const appPrefix = `/apps/${descriptor.slug}`;
      if (safe !== appPrefix && !safe.startsWith(`${appPrefix}/`)) {
        navigateImpl(appPrefix);
        return;
      }
      navigateImpl(safe);
    },
    async request<T = unknown>(relativePath: string, options: MfeHostRequestOptions = {}): Promise<T> {
      if (typeof relativePath !== 'string' || !relativePath.startsWith('/')) {
        throw new Error('MFE host.request path must be a relative path starting with "/"');
      }
      const method = options.method ?? 'GET';
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
        throw new Error(`Unsupported HTTP method: ${String(method)}`);
      }
      const headers: Record<string, string> = {};
      if (options.headers && typeof options.headers === 'object') {
        for (const [k, v] of Object.entries(options.headers)) {
          const lower = k.toLowerCase();
          if (
            lower === 'authorization' ||
            lower === 'cookie' ||
            lower.startsWith('x-webbios-')
          ) {
            continue;
          }
          if (typeof v === 'string') {
            headers[k] = v;
          }
        }
      }
      const init: RequestInit = {
        method,
        headers,
        signal: options.signal,
      };
      if (options.body !== undefined && method !== 'GET') {
        init.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
      }
      try {
        return (await requestAppGatewayImpl(descriptor.slug, relativePath, init)) as T;
      } catch (err: unknown) {
        const status =
          err && typeof err === 'object' && 'status' in err
            ? Number((err as { status?: unknown }).status)
            : 0;
        if (status === 401 || status === 403 || status === 503) {
          onLifecycleRevoked(`MFE_GATEWAY_HTTP_${status}`);
        }
        throw err;
      }
    },
  };

  return Object.freeze(bridge);
}

/**
 * Loads a verified single-bundle first-party MFE strictly via a single browser `<script type="module">`
 * tag carrying `crossOrigin = 'anonymous'` and `integrity = descriptor.mfe.integritySri`.
 * Eliminates verify-then-refetch TOCTOU, Blob URLs, eval, and unsafe CSP workarounds.
 */
export function loadSingleBundleMfeScript(params: {
  descriptor: MfeRuntimeDescriptor;
  resolvedEntryUrl: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  doc?: Document;
  win?: Window;
}): Promise<MfeModuleExportsV1> {
  const {
    descriptor,
    resolvedEntryUrl,
    timeoutMs = MFE_SCRIPT_LOAD_TIMEOUT_MS,
    signal,
    doc = document,
    win = window,
  } = params;

  const registry = ensureMfeGlobalRegistry(win);
  // Check if module was already registered in this page lifecycle (e.g. cached module evaluation)
  const existing = registry.consume(descriptor.slug, descriptor.mfe.integritySha256);
  if (existing) {
    return Promise.resolve(existing);
  }

  return new Promise<MfeModuleExportsV1>((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('MFE script load canceled'), { code: 'MFE_LOAD_ABORTED' }));
      return;
    }

    const script = doc.createElement('script');
    script.type = 'module';
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.integrity = descriptor.mfe.integritySri;
    script.src = resolvedEntryUrl;
    script.dataset.webbiosMfe = descriptor.slug;

    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      script.onload = null;
      script.onerror = null;
      if (script.parentNode) {
        script.parentNode.removeChild(script);
      }
    };

    const fail = (code: string, message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(Object.assign(new Error(message), { code }));
    };

    const onAbort = () => fail('MFE_LOAD_ABORTED', 'MFE script load canceled');
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      fail('MFE_SCRIPT_TIMEOUT', 'Timed out loading verified MFE bundle');
    }, timeoutMs);

    script.onload = () => {
      if (settled) return;
      const mod = registry.consume(descriptor.slug, descriptor.mfe.integritySha256);
      if (!mod) {
        fail(
          'MFE_REGISTRATION_MISSING',
          'Verified MFE script loaded but did not register a valid MfeModuleExportsV1 entry'
        );
        return;
      }
      settled = true;
      cleanup();
      resolve(mod);
    };

    script.onerror = () => {
      fail(
        'MFE_SCRIPT_INTEGRITY_OR_NETWORK_ERROR',
        'Browser blocked or failed to load the MFE bundle (SRI mismatch, CORS, CSP, or network error)'
      );
    };

    doc.head.appendChild(script);
  });
}

export interface BoundedLifecycleMonitorHandle {
  stop(): void;
  triggerCheck(): Promise<void>;
}

/**
 * Bounded active-tab revocation monitor: checks `/v1/admin/apps/:slug/runtime` every `intervalMs`
 * (default 30s) and whenever the tab becomes visible (`visibilitychange`). Fails closed by
 * invoking `onRevoked` if the app is disabled, uninstalled, unauthorized, or changes `observedDigest`.
 */
export function startMfeLifecycleMonitor(params: {
  expectedSlug: string;
  expectedObservedDigest: string;
  expectedRevocationEpoch: number;
  checkRuntime: (signal: AbortSignal) => Promise<MfeRuntimeDescriptor | null>;
  onRevoked: (reasonCode: string, nextDescriptor?: MfeRuntimeDescriptor | null) => void;
  intervalMs?: number;
  doc?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
}): BoundedLifecycleMonitorHandle {
  const intervalMs = Math.max(1_000, params.intervalMs ?? MFE_DEFAULT_HEARTBEAT_MS);
  const doc = params.doc ?? (typeof document !== 'undefined' ? document : undefined);

  let stopped = false;
  let inFlight = false;
  let activeController: AbortController | null = null;

  const stopInternal = () => {
    stopped = true;
    clearInterval(timer);
    if (doc) {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
    activeController?.abort();
  };

  const triggerCheck = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    activeController = new AbortController();
    try {
      const latest = await params.checkRuntime(activeController.signal);
      if (stopped) return;
      if (!latest) {
        stopInternal();
        params.onRevoked('MFE_RUNTIME_REVOKED', null);
        return;
      }
      if (
        latest.slug !== params.expectedSlug ||
        latest.status !== 'active' ||
        latest.inSync !== true ||
        latest.observedDigest !== params.expectedObservedDigest ||
        latest.revocationEpoch !== params.expectedRevocationEpoch
      ) {
        stopInternal();
        params.onRevoked('MFE_RELEASE_OR_STATUS_CHANGED', latest);
      }
    } catch {
      if (stopped) return;
      stopInternal();
      params.onRevoked('MFE_RUNTIME_CHECK_FAILED', null);
    } finally {
      inFlight = false;
      activeController = null;
    }
  };

  const timer = setInterval(() => {
    void triggerCheck();
  }, intervalMs);

  const onVisibilityChange = () => {
    if (doc && doc.visibilityState === 'visible') {
      void triggerCheck();
    }
  };
  if (doc) {
    doc.addEventListener('visibilitychange', onVisibilityChange);
  }

  return {
    stop() {
      stopInternal();
    },
    triggerCheck,
  };
}
