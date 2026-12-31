/**
 * Generic First-Party Single-Bundle MFE Host Bridge & Bounded Lifecycle Monitor.
 *
 * Security & Honest Architectural Boundaries:
 * - Same-origin first-party MFE code is trusted code running in the host DOM (NOT a security sandbox).
 * - The host bridge avoids handing out raw JWT/refresh credentials to MFE modules and restricts
 *   `host.request()` strictly to the mounted app's `/v1/apps/:slug/*` Gateway namespace.
 * - Registration uses non-circular `register(appSlug, moduleExports)` bound to a serialized
 *   `<script type="module" crossorigin="anonymous" integrity="sha256-...">` load and cached by
 *   `(appSlug, integritySha256)` so same-release remount/reopen works with browser ES module caching
 *   while new releases (new SHA-256 & `?v=` URL) load fresh verified bytes.
 * - Bounded lifecycle revocation polls `/v1/admin/apps/:slug/runtime` every 30s (with bounded 8s
 *   per-check timeout), on `visibilitychange`, and traps `401`/`403`/`503` gateway responses to
 *   abort `host.signal`, invoke `unmount()`, and clear the DOM container. This is bounded revocation
 *   (`<= 30s` heartbeat / `<= 60s` delegation TTL), NOT instant revocation and NOT a sandbox.
 */

import { type MfeRuntimeDescriptor, sanitizeInternalRedirectPath } from './security';

export const MFE_HOST_CONTRACT_VERSION = '1.0.0' as const;
export const MFE_DEFAULT_HEARTBEAT_MS = 30_000;
export const MFE_DEFAULT_CHECK_TIMEOUT_MS = 8_000;
export const MFE_SCRIPT_LOAD_TIMEOUT_MS = 10_000;
export const MFE_MOUNT_TIMEOUT_MS = 10_000;
export const MFE_CLEANUP_TIMEOUT_MS = 2_000;
export const MFE_TEXT_HANDOFF_MAX_CHARS = 100_000;
const MAX_VERIFIED_MODULE_CACHE_ENTRIES = 16;

export interface MfeInitialTextHandoffOriginV1 {
  readonly conversationId: string;
  readonly messageId: string;
}

export interface MfeInitialTextHandoffV1 {
  readonly format: 'markdown';
  readonly text: string;
  readonly source: 'workspace-chat';
  readonly origin?: MfeInitialTextHandoffOriginV1;
}

export type MfeLocale = 'vi' | 'en';

export interface MfeHostRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
}

export interface MfeHostUserSnapshot {
  readonly id: string;
  readonly role: string;
  readonly permissions: readonly string[];
  /** Full name of the signed-in person, or null. Never contains email, phone, or login name (B3). */
  readonly displayName?: string | null;
}

export interface MfeMediaAssetMetadata {
  readonly id: string | null;
  readonly url: string;
  readonly filename: string | null;
  readonly mimeType: string | null;
  readonly visibility: 'public' | 'private' | 'unknown';
}

export interface MfeMediaPickerOptions {
  readonly multiple?: boolean;
  readonly accept?: 'image' | 'any';
  readonly allowPrivate?: boolean;
  readonly title?: string;
}

export type MfeMediaPickerResult =
  | { readonly status: 'selected'; readonly items: readonly MfeMediaAssetMetadata[] }
  | { readonly status: 'cancelled' }
  | { readonly status: 'denied'; readonly code: 'MEDIA_PERMISSION_DENIED' | 'MEDIA_PRIVATE_ASSET_BLOCKED' }
  | { readonly status: 'unavailable'; readonly code: 'MEDIA_PICKER_UNAVAILABLE' | 'MFE_SESSION_ABORTED' };

export type MfeAppPublicAddressState =
  | 'not_set_up'
  | 'being_created'
  | 'being_prepared'
  | 'working'
  | 'needs_attention'
  | 'already_in_use'
  | 'workers_dev_unavailable';

export interface MfeAppPublicAddressStatus {
  readonly supported: boolean;
  readonly state: MfeAppPublicAddressState;
  readonly siteDomain: string | null;
  readonly suggestedLabel: string | null;
  readonly suggestedHostname: string | null;
  readonly hostname: string | null;
  readonly label: string | null;
  readonly purpose: { readonly vi: string; readonly en: string } | null;
  readonly conflictKind: 'another_app' | 'another_worker' | 'dns_record' | null;
  readonly errorCode: string | null;
  readonly attachedAt: string | null;
  readonly reachableAt: string | null;
}

export type MfeAppPublicAddressSetupResult =
  | { readonly status: 'updated'; readonly data: MfeAppPublicAddressStatus }
  | { readonly status: 'closed'; readonly data: MfeAppPublicAddressStatus | null }
  | { readonly status: 'unavailable'; readonly code: string };

export interface MfeHostBridgeV1 {
  readonly contractVersion: typeof MFE_HOST_CONTRACT_VERSION;
  readonly appSlug: string;
  readonly observedVersion: string;
  readonly observedDigest: string;
  readonly subPath: string;
  readonly locale: MfeLocale;
  readonly signal: AbortSignal;
  readonly user: MfeHostUserSnapshot;
  navigate(to: string): void;
  request<T = unknown>(relativePath: string, options?: MfeHostRequestOptions): Promise<T>;
  openMediaPicker?(options?: MfeMediaPickerOptions): Promise<MfeMediaPickerResult>;
  getAppPublicAddressStatus?(): Promise<MfeAppPublicAddressStatus | null>;
  checkAppPublicAddressStatus?(): Promise<MfeAppPublicAddressStatus | null>;
  openAppPublicAddressSetup?(): Promise<MfeAppPublicAddressSetupResult>;
  consumeInitialTextHandoff?(): MfeInitialTextHandoffV1 | null;
  reportUnsavedChanges?(dirty: boolean): void;
  /** Optional content-free notice from App to Core that an item was saved, triggering link refresh (B3). */
  notifyContentSaved?(): void;
  formatCurrency(amountMinor: number, currency?: string, minorUnit?: number): string;
  formatDate(isoOrDate: string | Date, options?: Intl.DateTimeFormatOptions): string;
}

export interface MfeModuleExportsV1 {
  readonly contractVersion: typeof MFE_HOST_CONTRACT_VERSION;
  mount(container: HTMLElement, host: MfeHostBridgeV1): void | (() => void) | Promise<void | (() => void)>;
  unmount?(container: HTMLElement): void | Promise<void>;
}

export interface MfeGlobalRegistry {
  register(appSlug: string, mod: MfeModuleExportsV1): void;
  getVerified(appSlug: string, integritySha256: string): MfeModuleExportsV1 | null;
}

declare global {
  interface Window {
    __WEBBIOS_MFE_REGISTRY__?: MfeGlobalRegistry;
  }
}

const VERIFIED_MODULE_CACHE = new Map<string, MfeModuleExportsV1>();
const PENDING_REGISTRATION = new Map<string, MfeModuleExportsV1>();
const ACTIVE_LOAD_CHAINS = new Map<string, Promise<unknown>>();
const IN_FLIGHT_SCRIPT_LOADS = new Map<string, Promise<MfeModuleExportsV1>>();
const CONSUMED_TEXT_HANDOFF_IDS = new Set<string>();
const MAX_CONSUMED_HANDOFF_IDS = 256;

export function hasConsumedTextHandoff(handoffId: string): boolean {
  return Boolean(handoffId && CONSUMED_TEXT_HANDOFF_IDS.has(handoffId));
}

function markTextHandoffConsumed(handoffId: string): void {
  if (!handoffId) return;
  CONSUMED_TEXT_HANDOFF_IDS.add(handoffId);
  while (CONSUMED_TEXT_HANDOFF_IDS.size > MAX_CONSUMED_HANDOFF_IDS) {
    const oldest = CONSUMED_TEXT_HANDOFF_IDS.values().next().value;
    if (oldest === undefined) break;
    CONSUMED_TEXT_HANDOFF_IDS.delete(oldest);
  }
}

function cacheKey(appSlug: string, integritySha256: string): string {
  return `${appSlug.trim()}@${integritySha256.trim().toLowerCase()}`;
}

export function normalizeMfeLocale(raw: string | undefined): MfeLocale {
  return typeof raw === 'string' && raw.toLowerCase().startsWith('en') ? 'en' : 'vi';
}

function intlLocaleTag(locale: MfeLocale): string {
  return locale === 'en' ? 'en-US' : 'vi-VN';
}

function setCachedModule(key: string, mod: MfeModuleExportsV1): void {
  if (VERIFIED_MODULE_CACHE.has(key)) {
    VERIFIED_MODULE_CACHE.delete(key);
  }
  VERIFIED_MODULE_CACHE.set(key, mod);
  while (VERIFIED_MODULE_CACHE.size > MAX_VERIFIED_MODULE_CACHE_ENTRIES) {
    const oldest = VERIFIED_MODULE_CACHE.keys().next().value;
    if (oldest === undefined) break;
    VERIFIED_MODULE_CACHE.delete(oldest);
  }
}

function isValidMfeModuleExports(mod: unknown): mod is MfeModuleExportsV1 {
  return Boolean(
    mod &&
      typeof mod === 'object' &&
      (mod as Record<string, unknown>).contractVersion === MFE_HOST_CONTRACT_VERSION &&
      typeof (mod as Record<string, unknown>).mount === 'function'
  );
}

export function ensureMfeGlobalRegistry(win: Window = window): MfeGlobalRegistry {
  if (!win.__WEBBIOS_MFE_REGISTRY__) {
    win.__WEBBIOS_MFE_REGISTRY__ = {
      register(appSlug: string, mod: MfeModuleExportsV1) {
        if (typeof appSlug !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(appSlug)) {
          return;
        }
        if (!isValidMfeModuleExports(mod)) {
          return;
        }
        PENDING_REGISTRATION.set(appSlug, mod);
      },
      getVerified(appSlug: string, integritySha256: string): MfeModuleExportsV1 | null {
        return VERIFIED_MODULE_CACHE.get(cacheKey(appSlug, integritySha256)) ?? null;
      },
    };
  }
  return win.__WEBBIOS_MFE_REGISTRY__;
}

export function clearMfeGlobalRegistryForTests(): void {
  VERIFIED_MODULE_CACHE.clear();
  PENDING_REGISTRATION.clear();
  ACTIVE_LOAD_CHAINS.clear();
  IN_FLIGHT_SCRIPT_LOADS.clear();
}

function combineAbortSignals(primary: AbortSignal, secondary?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  if (!secondary) {
    return { signal: primary, cleanup: () => {} };
  }
  const combined = new AbortController();
  const onAbort = () => combined.abort();
  if (primary.aborted || secondary.aborted) {
    combined.abort();
    return { signal: combined.signal, cleanup: () => {} };
  }
  primary.addEventListener('abort', onAbort, { once: true });
  secondary.addEventListener('abort', onAbort, { once: true });
  return {
    signal: combined.signal,
    cleanup: () => {
      primary.removeEventListener('abort', onAbort);
      secondary.removeEventListener('abort', onAbort);
    },
  };
}

export interface CreateMfeHostBridgeParams {
  descriptor: MfeRuntimeDescriptor;
  subPath: string;
  locale: string;
  signal: AbortSignal;
  user?: {
    id?: string;
    role?: string;
    permissions?: readonly string[];
    displayName?: string | null;
  } | null;
  navigateImpl: (safeInternalPath: string) => void;
  requestAppGatewayImpl: (
    slug: string,
    relativePath: string,
    init?: RequestInit
  ) => Promise<unknown>;
  openMediaPickerImpl?: (
    options: MfeMediaPickerOptions,
    signal: AbortSignal
  ) => Promise<MfeMediaPickerResult>;
  getAppPublicAddressStatusImpl?: (signal: AbortSignal) => Promise<MfeAppPublicAddressStatus | null>;
  checkAppPublicAddressStatusImpl?: (signal: AbortSignal) => Promise<MfeAppPublicAddressStatus | null>;
  openAppPublicAddressSetupImpl?: (signal: AbortSignal) => Promise<MfeAppPublicAddressSetupResult>;
  initialTextHandoff?: {
    readonly handoffId?: string;
    readonly text: string;
    readonly maxChars?: number;
    readonly origin?: { readonly conversationId: string; readonly messageId: string };
  } | null;
  onUnsavedChangesChange?: (dirty: boolean) => void;
  onContentSaved?: () => void;
  onLifecycleRevoked: (reasonCode: string) => void;
}

function hasMediaReadPermission(user: MfeHostUserSnapshot): boolean {
  const role = user.role.trim().toLowerCase();
  if (role === 'owner') return true;
  return user.permissions.some((p) => {
    const norm = p.trim().toLowerCase();
    return norm === '*' || norm === 'media:view' || norm === 'media:read' || norm === 'media:*';
  });
}

function sanitizeMediaPickerAsset(raw: MfeMediaAssetMetadata): MfeMediaAssetMetadata | null {
  if (!raw || typeof raw.url !== 'string') return null;
  const trimmedUrl = raw.url.trim();
  if (!trimmedUrl) return null;
  const isSafeRelative = trimmedUrl.startsWith('/') && !trimmedUrl.startsWith('//');
  let isSafeHttps = false;
  if (!isSafeRelative) {
    try {
      const parsed = new URL(trimmedUrl);
      isSafeHttps = parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    } catch {
      return null;
    }
  }
  if (!isSafeRelative && !isSafeHttps) return null;

  const visibility: MfeMediaAssetMetadata['visibility'] =
    raw.visibility === 'public' || raw.visibility === 'private' ? raw.visibility : 'unknown';

  return Object.freeze({
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 128) : null,
    url: trimmedUrl,
    filename: typeof raw.filename === 'string' && raw.filename.trim() ? raw.filename.trim().slice(0, 255) : null,
    mimeType: typeof raw.mimeType === 'string' && raw.mimeType.trim() ? raw.mimeType.trim().slice(0, 128) : null,
    visibility,
  });
}

/**
 * Creates a frozen `MfeHostBridgeV1` scoped strictly to `descriptor.slug`.
 * - Never exposes raw JWT/refresh tokens.
 * - Chains `host.signal` with every `host.request()` so unmount/navigation/revocation aborts in-flight calls.
 * - Traps `401`, `403`, and `503` responses from the app gateway to trigger bounded revocation check.
 * - Sanitizes all `navigate()` targets strictly inside `/apps/:slug`.
 */
export function createMfeHostBridge(params: CreateMfeHostBridgeParams): MfeHostBridgeV1 {
  const {
    descriptor,
    subPath,
    signal,
    navigateImpl,
    requestAppGatewayImpl,
    openMediaPickerImpl,
    getAppPublicAddressStatusImpl,
    checkAppPublicAddressStatusImpl,
    openAppPublicAddressSetupImpl,
    initialTextHandoff,
    onUnsavedChangesChange,
    onContentSaved,
    onLifecycleRevoked,
  } = params;
  const handoffId =
    initialTextHandoff && typeof initialTextHandoff.handoffId === 'string'
      ? initialTextHandoff.handoffId.trim()
      : '';
  let pendingTextHandoff: MfeInitialTextHandoffV1 | null = null;
  if (
    initialTextHandoff &&
    typeof initialTextHandoff.text === 'string' &&
    (!handoffId || !CONSUMED_TEXT_HANDOFF_IDS.has(handoffId))
  ) {
    const boundMax =
      typeof initialTextHandoff.maxChars === 'number' &&
      Number.isInteger(initialTextHandoff.maxChars) &&
      initialTextHandoff.maxChars >= 1_000 &&
      initialTextHandoff.maxChars <= MFE_TEXT_HANDOFF_MAX_CHARS
        ? initialTextHandoff.maxChars
        : MFE_TEXT_HANDOFF_MAX_CHARS;
    const boundedText = initialTextHandoff.text.slice(0, boundMax);
    if (boundedText.trim().length > 0) {
      const rawOrigin = initialTextHandoff.origin;
      const safeOrigin: MfeInitialTextHandoffOriginV1 | undefined =
        rawOrigin &&
        typeof rawOrigin.conversationId === 'string' &&
        rawOrigin.conversationId.trim() &&
        typeof rawOrigin.messageId === 'string' &&
        rawOrigin.messageId.trim()
          ? Object.freeze({
              conversationId: rawOrigin.conversationId.trim().slice(0, 128),
              messageId: rawOrigin.messageId.trim().slice(0, 128),
            })
          : undefined;
      pendingTextHandoff = Object.freeze({
        format: 'markdown',
        text: boundedText,
        source: 'workspace-chat',
        ...(safeOrigin ? { origin: safeOrigin } : {}),
      });
    }
  }
  const normalizedLocale = normalizeMfeLocale(params.locale);
  const rawDisplayName =
    typeof params.user?.displayName === 'string' ? params.user.displayName.trim() : '';
  // B3 privacy invariant: never leak email addresses or phone numbers as displayName
  const safeDisplayName =
    rawDisplayName && !rawDisplayName.includes('@') && !/^\+?[\d\s()-]{7,}$/.test(rawDisplayName)
      ? rawDisplayName.slice(0, 120)
      : null;
  const frozenUser: MfeHostUserSnapshot = Object.freeze({
    id: typeof params.user?.id === 'string' ? params.user.id : '',
    role: typeof params.user?.role === 'string' ? params.user.role : '',
    permissions: Object.freeze(
      Array.isArray(params.user?.permissions)
        ? params.user.permissions.filter((p): p is string => typeof p === 'string')
        : []
    ),
    displayName: safeDisplayName,
  });

  const bridge: MfeHostBridgeV1 = {
    contractVersion: MFE_HOST_CONTRACT_VERSION,
    appSlug: descriptor.slug,
    observedVersion: descriptor.observedVersion,
    observedDigest: descriptor.observedDigest,
    subPath,
    locale: normalizedLocale,
    signal,
    user: frozenUser,
    navigate(to: string) {
      if (signal.aborted) return;
      const normalized =
        typeof to === 'string' && to.trim().startsWith('/')
          ? to.trim()
          : `/apps/${descriptor.slug}/${String(to || '').replace(/^\/+/, '')}`;
      const safe = sanitizeInternalRedirectPath(normalized, `/apps/${descriptor.slug}`);
      const appPrefix = `/apps/${descriptor.slug}`;
      if (safe !== appPrefix && !safe.startsWith(`${appPrefix}/`)) {
        navigateImpl(appPrefix);
        return;
      }
      navigateImpl(safe);
    },
    async request<T = unknown>(relativePath: string, options: MfeHostRequestOptions = {}): Promise<T> {
      if (signal.aborted) {
        throw Object.assign(new Error('Mounted MFE session has been aborted'), { code: 'MFE_SESSION_ABORTED' });
      }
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
          if (lower === 'authorization' || lower === 'cookie' || lower.startsWith('x-webbios-')) {
            continue;
          }
          if (typeof v === 'string') {
            headers[k] = v;
          }
        }
      }
      const merged = combineAbortSignals(signal, options.signal);
      const init: RequestInit = {
        method,
        headers,
        signal: merged.signal,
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
        if (!signal.aborted && (status === 401 || status === 403 || status === 503)) {
          onLifecycleRevoked(`MFE_GATEWAY_HTTP_${status}`);
        }
        throw err;
      } finally {
        merged.cleanup();
      }
    },
    formatCurrency(amountMinor: number, currency = 'VND', minorUnit?: number): string {
      const safeCurrency = /^[A-Z]{3}$/.test(currency) ? currency : 'VND';
      const resolvedMinorUnit =
        typeof minorUnit === 'number' && Number.isInteger(minorUnit) && minorUnit >= 0 && minorUnit <= 4
          ? minorUnit
          : safeCurrency === 'VND' || safeCurrency === 'JPY'
            ? 0
            : 2;
      const majorValue = Number.isFinite(amountMinor) ? amountMinor / Math.pow(10, resolvedMinorUnit) : 0;
      return new Intl.NumberFormat(intlLocaleTag(normalizedLocale), {
        style: 'currency',
        currency: safeCurrency,
        minimumFractionDigits: resolvedMinorUnit,
        maximumFractionDigits: resolvedMinorUnit,
      }).format(majorValue);
    },
    formatDate(isoOrDate: string | Date, options?: Intl.DateTimeFormatOptions): string {
      const dateObj = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
      if (Number.isNaN(dateObj.getTime())) {
        return '';
      }
      return new Intl.DateTimeFormat(
        intlLocaleTag(normalizedLocale),
        options ?? { dateStyle: 'medium', timeStyle: 'short' }
      ).format(dateObj);
    },
    async openMediaPicker(options: MfeMediaPickerOptions = {}): Promise<MfeMediaPickerResult> {
      if (signal.aborted) {
        return { status: 'unavailable', code: 'MFE_SESSION_ABORTED' };
      }
      if (!openMediaPickerImpl) {
        return { status: 'unavailable', code: 'MEDIA_PICKER_UNAVAILABLE' };
      }
      if (!hasMediaReadPermission(frozenUser)) {
        return { status: 'denied', code: 'MEDIA_PERMISSION_DENIED' };
      }
      const normalizedOptions: MfeMediaPickerOptions = Object.freeze({
        multiple: options.multiple === true,
        accept: options.accept === 'image' ? 'image' : 'any',
        allowPrivate: options.allowPrivate === true,
        title: typeof options.title === 'string' && options.title.trim() ? options.title.trim().slice(0, 120) : undefined,
      });

      const result = await new Promise<MfeMediaPickerResult>((resolve) => {
        if (signal.aborted) {
          resolve({ status: 'unavailable', code: 'MFE_SESSION_ABORTED' });
          return;
        }
        let settled = false;
        const finish = (value: MfeMediaPickerResult) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        };
        const onAbort = () => finish({ status: 'unavailable', code: 'MFE_SESSION_ABORTED' });
        signal.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(openMediaPickerImpl(normalizedOptions, signal)).then(
          (res) => finish(res),
          (err: unknown) => {
            const status =
              err && typeof err === 'object' && 'status' in err
                ? Number((err as { status?: unknown }).status)
                : 0;
            if (!signal.aborted && (status === 401 || status === 403 || status === 503)) {
              onLifecycleRevoked(`MFE_MEDIA_HTTP_${status}`);
              finish({ status: 'denied', code: 'MEDIA_PERMISSION_DENIED' });
              return;
            }
            finish({ status: 'unavailable', code: 'MEDIA_PICKER_UNAVAILABLE' });
          }
        );
      });

      if (signal.aborted) {
        return { status: 'unavailable', code: 'MFE_SESSION_ABORTED' };
      }
      if (result.status !== 'selected') {
        return result;
      }

      const sanitized: MfeMediaAssetMetadata[] = [];
      let blockedPrivate = false;
      for (const item of result.items) {
        const clean = sanitizeMediaPickerAsset(item);
        if (!clean) continue;
        if (clean.visibility === 'private' && !normalizedOptions.allowPrivate) {
          blockedPrivate = true;
          continue;
        }
        sanitized.push(clean);
      }

      if (sanitized.length === 0) {
        if (blockedPrivate) {
          return { status: 'denied', code: 'MEDIA_PRIVATE_ASSET_BLOCKED' };
        }
        return { status: 'cancelled' };
      }

      return {
        status: 'selected',
        items: Object.freeze(normalizedOptions.multiple ? sanitized : [sanitized[0]]),
      };
    },
    consumeInitialTextHandoff(): MfeInitialTextHandoffV1 | null {
      if (signal.aborted || !pendingTextHandoff) return null;
      if (handoffId && CONSUMED_TEXT_HANDOFF_IDS.has(handoffId)) {
        pendingTextHandoff = null;
        return null;
      }
      const value = pendingTextHandoff;
      pendingTextHandoff = null;
      if (handoffId) {
        markTextHandoffConsumed(handoffId);
      }
      return value;
    },
    ...(getAppPublicAddressStatusImpl
      ? {
          async getAppPublicAddressStatus(): Promise<MfeAppPublicAddressStatus | null> {
            if (signal.aborted) return null;
            return getAppPublicAddressStatusImpl(signal);
          },
        }
      : {}),
    ...(checkAppPublicAddressStatusImpl
      ? {
          async checkAppPublicAddressStatus(): Promise<MfeAppPublicAddressStatus | null> {
            if (signal.aborted) return null;
            return checkAppPublicAddressStatusImpl(signal);
          },
        }
      : {}),
    ...(openAppPublicAddressSetupImpl
      ? {
          async openAppPublicAddressSetup(): Promise<MfeAppPublicAddressSetupResult> {
            if (signal.aborted) {
              return { status: 'unavailable', code: 'MFE_SESSION_ABORTED' };
            }
            return openAppPublicAddressSetupImpl(signal);
          },
        }
      : {}),
    ...(onUnsavedChangesChange
      ? {
          reportUnsavedChanges(dirty: boolean) {
            if (signal.aborted) return;
            onUnsavedChangesChange(Boolean(dirty));
          },
        }
      : {}),
    ...(onContentSaved
      ? {
          notifyContentSaved() {
            if (signal.aborted) return;
            onContentSaved();
          },
        }
      : {}),
  };

  return Object.freeze(bridge);
}

/**
 * Loads a verified single-bundle first-party MFE strictly via a single serialized browser
 * `<script type="module" crossorigin="anonymous" integrity="sha256-...">` tag.
 *
 * - Same-release remount/reopen returns the module cached under `(appSlug, integritySha256)`
 *   so browser ES module URL caching never breaks remounting.
 * - New releases have a distinct `integritySha256` and `?v=<sha12>` URL, bypassing the cache
 *   and loading fresh browser-SRI-verified bytes.
 */
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(Object.assign(new Error('MFE script load canceled'), { code: 'MFE_LOAD_ABORTED' }));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(Object.assign(new Error('MFE script load canceled'), { code: 'MFE_LOAD_ABORTED' }));
    };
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

  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('MFE script load canceled'), { code: 'MFE_LOAD_ABORTED' }));
  }

  const registry = ensureMfeGlobalRegistry(win);
  const key = cacheKey(descriptor.slug, descriptor.mfe.integritySha256);
  const cached = registry.getVerified(descriptor.slug, descriptor.mfe.integritySha256);
  if (cached) {
    return Promise.resolve(cached);
  }

  // Reuse an in-flight browser ES module load for the same (slug, integritySha256) so navigating away
  // and back mid-fetch never triggers a duplicate <script type="module"> that the browser ES module map skips.
  const existingInFlight = IN_FLIGHT_SCRIPT_LOADS.get(key);
  if (existingInFlight) {
    return raceWithAbort(existingInFlight, signal);
  }

  // Serialize script loads per appSlug to prevent concurrent registration races
  const prevChain = ACTIVE_LOAD_CHAINS.get(descriptor.slug) ?? Promise.resolve();
  const scriptPromise = prevChain
    .catch(() => {})
    .then(
      () =>
        new Promise<MfeModuleExportsV1>((resolve, reject) => {
          // Re-check cache in case an earlier queued load already verified this exact release
          const rechecked = registry.getVerified(descriptor.slug, descriptor.mfe.integritySha256);
          if (rechecked) {
            resolve(rechecked);
            return;
          }

          PENDING_REGISTRATION.delete(descriptor.slug);

          const script = doc.createElement('script');
          script.type = 'module';
          script.async = true;
          script.crossOrigin = 'anonymous';
          script.integrity = descriptor.mfe.integritySri;
          script.src = resolvedEntryUrl;
          script.dataset.webbiosMfe = descriptor.slug;
          script.dataset.webbiosMfeSha = descriptor.mfe.integritySha256.slice(0, 12);

          let settled = false;
          const cleanup = () => {
            clearTimeout(timer);
            script.onload = null;
            script.onerror = null;
            if (script.parentNode) {
              script.parentNode.removeChild(script);
            }
          };

          const fail = (code: string, message: string) => {
            if (settled) return;
            settled = true;
            PENDING_REGISTRATION.delete(descriptor.slug);
            cleanup();
            reject(Object.assign(new Error(message), { code }));
          };

          const timer = setTimeout(() => {
            fail('MFE_SCRIPT_TIMEOUT', 'Timed out loading verified MFE bundle');
          }, timeoutMs);

          script.onload = () => {
            if (settled) return;
            const mod = PENDING_REGISTRATION.get(descriptor.slug) ?? null;
            PENDING_REGISTRATION.delete(descriptor.slug);
            if (!mod) {
              fail(
                'MFE_REGISTRATION_MISSING',
                'Verified MFE script loaded but did not register a valid MfeModuleExportsV1 entry'
              );
              return;
            }
            setCachedModule(key, mod);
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
        })
    );

  // Prevent unhandled rejection if caller aborts before the underlying browser script errors/times out
  void scriptPromise.catch(() => {});

  IN_FLIGHT_SCRIPT_LOADS.set(key, scriptPromise);
  ACTIVE_LOAD_CHAINS.set(descriptor.slug, scriptPromise);
  void scriptPromise.finally(() => {
    if (IN_FLIGHT_SCRIPT_LOADS.get(key) === scriptPromise) {
      IN_FLIGHT_SCRIPT_LOADS.delete(key);
    }
    if (ACTIVE_LOAD_CHAINS.get(descriptor.slug) === scriptPromise) {
      ACTIVE_LOAD_CHAINS.delete(descriptor.slug);
    }
  });

  return raceWithAbort(scriptPromise, signal);
}

export interface BoundedCleanupResult {
  completed: boolean;
  timedOut: boolean;
}

/**
 * Runs a runtime check or refresh with a strict bounded deadline and parent AbortSignal linkage.
 * Rejects with `MFE_RUNTIME_CHECK_TIMEOUT` on deadline expiration or `MFE_LOAD_ABORTED` on parent abort.
 */
export async function runWithBoundedAbortTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number = MFE_DEFAULT_CHECK_TIMEOUT_MS,
  parentSignal?: AbortSignal
): Promise<T> {
  if (parentSignal?.aborted) {
    throw Object.assign(new Error('Operation canceled'), { code: 'MFE_LOAD_ABORTED' });
  }
  const boundedMs = Math.max(50, Math.floor(timeoutMs));
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const onParentAbort = () => controller.abort();

  if (parentSignal) {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  let abortReject: ((err: Error) => void) | null = null;
  const abortPromise = new Promise<never>((_, reject) => {
    abortReject = reject;
  });

  const onCtrlAbort = () => {
    abortReject?.(
      Object.assign(
        new Error(timedOut ? 'Runtime status check timed out' : 'Operation canceled'),
        { code: timedOut ? 'MFE_RUNTIME_CHECK_TIMEOUT' : 'MFE_LOAD_ABORTED' }
      )
    );
  };
  controller.signal.addEventListener('abort', onCtrlAbort, { once: true });

  timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, boundedMs);

  const workPromise = Promise.resolve().then(() => fn(controller.signal));
  void workPromise.catch(() => {});

  try {
    return await Promise.race([workPromise, abortPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    controller.signal.removeEventListener('abort', onCtrlAbort);
    if (parentSignal) {
      parentSignal.removeEventListener('abort', onParentAbort);
    }
  }
}

/**
 * Bounded best-effort MFE cleanup: absorbs synchronous throws and asynchronous rejections
 * (zero unhandledRejection) and bounds hanging async unmount promises to `timeoutMs`.
 */
export async function executeBoundedMfeCleanup(
  cleanupFn: (() => void | Promise<void>) | null | undefined,
  timeoutMs: number = MFE_CLEANUP_TIMEOUT_MS
): Promise<BoundedCleanupResult> {
  if (!cleanupFn) {
    return { completed: true, timedOut: false };
  }
  const boundedMs = Math.max(25, Math.floor(timeoutMs));
  let cleanupPromise: Promise<unknown>;
  try {
    cleanupPromise = Promise.resolve(cleanupFn());
  } catch {
    return { completed: true, timedOut: false };
  }
  const absorbed = cleanupPromise.then(
    () => ({ completed: true, timedOut: false }),
    () => ({ completed: true, timedOut: false })
  );

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      absorbed,
      new Promise<BoundedCleanupResult>((resolve) => {
        timer = setTimeout(() => resolve({ completed: false, timedOut: true }), boundedMs);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

function clearAndDetachScope(scopeEl: HTMLElement): void {
  try {
    scopeEl.replaceChildren();
  } catch {
    // ignore DOM cleanup errors
  }
  try {
    scopeEl.remove();
  } catch {
    // ignore DOM detach errors
  }
}

/**
 * Executes `mod.mount(mountContainer, host)` under a strict bounded deadline and stale-mount guard:
 * - Enforces `mountTimeoutMs` (`MFE_MOUNT_TIMEOUT`) and aborts cleanly if `mountController.signal` aborts.
 * - If `mod.mount()` resolves AFTER timeout, abort, or `isStale()`, automatically invokes bounded
 *   cleanup on the late mount's own detached scope without affecting any newer active mount.
 */
export async function executeBoundedMfeMount(params: {
  mod: MfeModuleExportsV1;
  mountContainer: HTMLElement;
  host: MfeHostBridgeV1;
  mountController: AbortController;
  isStale: () => boolean;
  mountTimeoutMs?: number;
  cleanupTimeoutMs?: number;
}): Promise<{ cleanup: () => Promise<BoundedCleanupResult> }> {
  const {
    mod,
    mountContainer,
    host,
    mountController,
    isStale,
    mountTimeoutMs = MFE_MOUNT_TIMEOUT_MS,
    cleanupTimeoutMs = MFE_CLEANUP_TIMEOUT_MS,
  } = params;

  const boundedMountMs = Math.max(50, Math.floor(mountTimeoutMs));
  let settled = false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const runLateTeardown = (cleanupFn: void | (() => void)) => {
    mountController.abort();
    const fn =
      typeof cleanupFn === 'function'
        ? cleanupFn
        : typeof mod.unmount === 'function'
          ? () => mod.unmount!(mountContainer)
          : null;
    void executeBoundedMfeCleanup(fn, cleanupTimeoutMs).finally(() => {
      clearAndDetachScope(mountContainer);
    });
  };

  let onAbort: (() => void) | null = null;
  const raceGuard = new Promise<never>((_, reject) => {
    if (mountController.signal.aborted || isStale()) {
      reject(Object.assign(new Error('MFE mount canceled before start'), { code: 'MFE_MOUNT_ABORTED' }));
      return;
    }
    onAbort = () => {
      reject(
        Object.assign(
          new Error(timedOut ? 'MFE mount timed out' : 'MFE mount canceled'),
          { code: timedOut ? 'MFE_MOUNT_TIMEOUT' : 'MFE_MOUNT_ABORTED' }
        )
      );
    };
    mountController.signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      mountController.abort();
    }, boundedMountMs);
  });

  const mountPromise = Promise.resolve().then(() => mod.mount(mountContainer, host));

  // Late settlement isolation: if mount resolves AFTER timeout/abort/superseded navigation,
  // clean up the late mount on its own isolated scope without touching any newer active mount.
  mountPromise.then(
    (lateCleanup) => {
      if (settled && (mountController.signal.aborted || isStale())) {
        runLateTeardown(lateCleanup);
      }
    },
    () => {
      if (settled && (mountController.signal.aborted || isStale())) {
        clearAndDetachScope(mountContainer);
      }
    }
  );

  try {
    const cleanupFn = await Promise.race([mountPromise, raceGuard]);
    settled = true;
    if (mountController.signal.aborted || isStale()) {
      runLateTeardown(cleanupFn);
      throw Object.assign(new Error('MFE mount superseded before completion'), { code: 'MFE_MOUNT_ABORTED' });
    }
    return {
      cleanup: () => {
        mountController.abort();
        const fn =
          typeof cleanupFn === 'function'
            ? cleanupFn
            : typeof mod.unmount === 'function'
              ? () => mod.unmount!(mountContainer)
              : null;
        return executeBoundedMfeCleanup(fn, cleanupTimeoutMs).finally(() => {
          clearAndDetachScope(mountContainer);
        });
      },
    };
  } catch (err: unknown) {
    settled = true;
    mountController.abort();
    clearAndDetachScope(mountContainer);
    throw err;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (onAbort) {
      mountController.signal.removeEventListener('abort', onAbort);
    }
  }
}

export interface BoundedLifecycleMonitorHandle {
  stop(): void;
  triggerCheck(): Promise<void>;
}

/**
 * Bounded active-tab revocation monitor: checks `/v1/admin/apps/:slug/runtime` every `intervalMs`
 * (default 30s) with a bounded per-check timeout (`checkTimeoutMs`, default 8s) and whenever the
 * tab becomes visible (`visibilitychange`). Fails closed by invoking `onRevoked` if the check
 * times out/fails, or if the app is disabled, uninstalled, unauthorized, or changes `observedDigest`.
 */
export function startMfeLifecycleMonitor(params: {
  expectedSlug: string;
  expectedObservedDigest: string;
  expectedRevocationEpoch: number;
  checkRuntime: (signal: AbortSignal) => Promise<MfeRuntimeDescriptor | null>;
  onRevoked: (reasonCode: string, nextDescriptor?: MfeRuntimeDescriptor | null) => void;
  intervalMs?: number;
  checkTimeoutMs?: number;
  doc?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
}): BoundedLifecycleMonitorHandle {
  const intervalMs = Math.max(1_000, params.intervalMs ?? MFE_DEFAULT_HEARTBEAT_MS);
  const checkTimeoutMs = Math.max(250, params.checkTimeoutMs ?? MFE_DEFAULT_CHECK_TIMEOUT_MS);
  const doc = params.doc ?? (typeof document !== 'undefined' ? document : undefined);

  let stopped = false;
  let inFlight = false;
  let activeController: AbortController | null = null;
  let activeCheckTimer: ReturnType<typeof setTimeout> | null = null;

  const stopInternal = () => {
    stopped = true;
    clearInterval(timer);
    if (activeCheckTimer !== null) {
      clearTimeout(activeCheckTimer);
      activeCheckTimer = null;
    }
    if (doc) {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
    activeController?.abort();
  };

  const triggerCheck = async (): Promise<void> => {
    if (stopped || inFlight) return;
    inFlight = true;
    const controller = new AbortController();
    activeController = controller;
    let timedOut = false;
    activeCheckTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, checkTimeoutMs);

    try {
      const latest = await params.checkRuntime(controller.signal);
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
      params.onRevoked(timedOut ? 'MFE_RUNTIME_CHECK_TIMEOUT' : 'MFE_RUNTIME_CHECK_FAILED', null);
    } finally {
      if (activeCheckTimer !== null) {
        clearTimeout(activeCheckTimer);
        activeCheckTimer = null;
      }
      inFlight = false;
      if (activeController === controller) {
        activeController = null;
      }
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
