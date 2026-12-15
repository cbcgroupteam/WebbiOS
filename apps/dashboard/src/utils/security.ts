/**
 * Shared Pure Security, URL/Redirect Sanitization & MFE Pre-Execution Integrity Helpers (WP-P2-04).
 *
 * Security invariants:
 * - Zero DOM or React dependencies so all helpers are directly behavior-tested in Node.
 * - Fail closed on protocol-relative URLs (`//`), backslashes (`\`), embedded credentials,
 *   unsafe schemes (`javascript:`, `data:`, `blob:`, `file:`, `vbscript:`), path traversal,
 *   and token query parameters.
 * - MFE verification enforces strict OFFICIAL Layer 2A release metadata (`schemaVersion: "1.0.0"`),
 *   bounded GET (`<= 2 MiB` actual streamed bytes), timeout, `redirect: 'manual'`, `credentials: 'omit'`,
 *   JS MIME allowlist, exact Web Crypto SHA-256 digest matching, and static/dynamic import graph checks.
 * - Explicit honest boundary: browser dynamic ES Module Federation executes in the host origin/DOM
 *   (NOT a sandbox), and verified-bytes-only execution without verify-then-refetch TOCTOU or unsafe
 *   Blob/CSP workarounds is NOT supported by `@originjs/vite-plugin-federation`; therefore live
 *   remote execution fails closed / is explicitly deferred.
 */

export const MFE_MAX_ENTRY_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MFE_DEFAULT_TIMEOUT_MS = 8_000;
export const DEFAULT_SUPPORT_ORIGIN = 'https://wiki.webbios.dev';
export const LEGACY_UPDATE_CACHE_KEYS = ['webbios_update_status', 'webbios_active_update_job'] as const;

export interface LegacyUpdateDeferredState {
  hasUpdate: false;
  latestVersion: null;
  releaseNotes: '';
  deferred: true;
  errorCode: 'CORE_UPDATE_DISPATCH_DEFERRED';
  message: string;
}

/**
 * Clear stale legacy update job/status caches and return the honest fail-closed deferred state.
 * Legacy external Platform polling is disabled unconditionally (even if VITE_PLATFORM_API_URL is set)
 * until a trusted signed release contract is separately approved.
 */
export function clearLegacyUpdateCaches(storage?: Pick<Storage, 'removeItem'> | null): void {
  if (!storage) return;
  for (const key of LEGACY_UPDATE_CACHE_KEYS) {
    try {
      storage.removeItem(key);
    } catch {
      // ignore storage restrictions
    }
  }
}

export interface DomainCapabilityEntry {
  id: string;
  status: string;
  label: string;
}

export interface DomainStatusSnapshot {
  instanceId: string | null;
  domainMode: 'free_domain' | 'custom_domain';
  readinessStatus: 'verified' | 'pending' | 'failed';
  transportProfile: 'custom_domain' | 'basic_t2';
  adminOrigin: string | null;
  apiOrigin: string | null;
  planNotice: string;
  capabilities: DomainCapabilityEntry[];
  capabilitiesFingerprint: string;
  canViewDomains: boolean;
  canManageDomains: boolean;
  dismissed: boolean;
  dismissedAt: string | null;
  shouldShowBanner: boolean;
  dismissible: boolean;
}

/**
 * Determine whether the post-login domain guidance banner should render (R2-IR-03).
 * - Hidden in verified `custom_domain` mode.
 * - Shown in `free_domain` mode until dismissed for the current `capabilitiesFingerprint`.
 * - Shown with honest non-dismissible status in `custom_domain` mode while `pending` or `failed`.
 */
export function shouldDisplayDomainModeBanner(status: DomainStatusSnapshot | null | undefined): boolean {
  if (!status) return false;
  if (status.domainMode === 'custom_domain') {
    return status.readinessStatus !== 'verified';
  }
  return status.shouldShowBanner === true && status.dismissed !== true;
}

export function clearLegacyUpdateCachesAndDefer(
  storage?: Pick<Storage, 'removeItem'> | null
): LegacyUpdateDeferredState {
  if (storage) {
    for (const key of LEGACY_UPDATE_CACHE_KEYS) {
      try {
        storage.removeItem(key);
      } catch {
        // ignore storage restrictions
      }
    }
  }
  return {
    hasUpdate: false,
    latestVersion: null,
    releaseNotes: '',
    deferred: true,
    errorCode: 'CORE_UPDATE_DISPATCH_DEFERRED',
    message:
      'Automatic remote update checks and dispatch are deferred (503 CORE_UPDATE_DISPATCH_DEFERRED) until a signed release contract and operator-approved rollout workflow are authorized.',
  };
}

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const APP_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const SAFE_DOC_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const FORBIDDEN_TOKEN_QUERY_RE = /(?:^|[?&])(?:token|access_token|jwt|auth_token|api_key)=/i;

export const ALLOWED_JS_MIME_TYPES = new Set<string>([
  'application/javascript',
  'text/javascript',
  'application/ecmascript',
  'text/ecmascript',
]);

/**
 * Sanitize post-login / internal React Router navigation paths to prevent open redirects,
 * protocol-relative redirects (`//evil.example`), backslash bypasses, and `/login` redirect loops.
 */
export function sanitizeInternalRedirectPath(raw: unknown, fallback = '/'): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) return fallback;
  if (trimmed.includes('\\')) return fallback;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return fallback;
  if (/^\/[a-zA-Z][a-zA-Z0-9+.-]*:/i.test(trimmed)) return fallback;

  // Check raw path segments BEFORE URL normalization so `/apps/../admin` and `%2e%2e` fail closed
  const rawPathOnly = trimmed.split(/[?#]/)[0];
  if (
    rawPathOnly.includes('//') ||
    rawPathOnly.split('/').some((s) => s === '..') ||
    /%(?:2e|2f|5c|00)/i.test(rawPathOnly)
  ) {
    return fallback;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed, 'https://internal.invalid');
  } catch {
    return fallback;
  }
  if (parsed.origin !== 'https://internal.invalid') return fallback;
  if (parsed.pathname.includes('//') || parsed.pathname.split('/').some((s) => s === '..')) {
    return fallback;
  }
  if (FORBIDDEN_TOKEN_QUERY_RE.test(parsed.search)) {
    return fallback;
  }
  if (parsed.pathname === '/login' || parsed.pathname === '/forgot-password') {
    return fallback;
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/**
 * Strictly validate external URLs for `<a href>`, `<iframe src>`, or external resources.
 * Rejects unsafe schemes, credentials, protocol-relative URLs, backslashes, control chars,
 * and origins outside an explicit exact allowlist when `allowedOrigins` is provided.
 */
export function sanitizeSafeExternalUrl(
  raw: unknown,
  options: {
    allowedOrigins?: readonly string[];
    allowHttpLocalhost?: boolean;
    forbidTokenQuery?: boolean;
  } = {}
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed) || trimmed.includes('\\')) {
    return null;
  }
  if (trimmed.startsWith('//')) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) {
    return null;
  }

  const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol === 'http:') {
    if (!options.allowHttpLocalhost || !isLocalhost) {
      return null;
    }
  } else if (parsed.protocol !== 'https:') {
    return null;
  }

  if (options.forbidTokenQuery !== false && FORBIDDEN_TOKEN_QUERY_RE.test(parsed.search)) {
    return null;
  }

  if (options.allowedOrigins && options.allowedOrigins.length > 0) {
    const allowedSet = new Set<string>();
    for (const entry of options.allowedOrigins) {
      try {
        allowedSet.add(new URL(entry).origin);
      } catch {
        // ignore invalid allowlist entries fail-closed
      }
    }
    if (!allowedSet.has(parsed.origin)) {
      return null;
    }
  }

  return parsed.toString();
}

/**
 * Safely resolve SupportDrawer target & embed URLs strictly bound to exact trusted origins,
 * encoding `docId` and blocking arbitrary external origins or token query leakage.
 */
export function buildSafeSupportUrl(params: {
  url?: string;
  docId?: string;
  lang?: string;
  allowedOrigins?: readonly string[];
}):
  | { ok: true; resolvedUrl: string; embedUrl: string }
  | { ok: false; error: string } {
  const allowedOrigins =
    params.allowedOrigins && params.allowedOrigins.length > 0
      ? params.allowedOrigins
      : [DEFAULT_SUPPORT_ORIGIN];

  const safeLang =
    typeof params.lang === 'string' && /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{2,8})?$/.test(params.lang.trim())
      ? params.lang.trim()
      : 'vi';

  let candidate: string;
  if (params.docId !== undefined && params.docId !== '') {
    const cleanDocId = String(params.docId).trim();
    if (!SAFE_DOC_ID_RE.test(cleanDocId) || cleanDocId.includes('..')) {
      return { ok: false, error: 'Invalid support document identifier' };
    }
    candidate = `${DEFAULT_SUPPORT_ORIGIN}/document/${encodeURIComponent(cleanDocId)}?lang=${encodeURIComponent(safeLang)}`;
  } else if (params.url && params.url.trim()) {
    candidate = params.url.trim();
  } else {
    candidate = DEFAULT_SUPPORT_ORIGIN;
  }

  const safeResolved = sanitizeSafeExternalUrl(candidate, {
    allowedOrigins,
    allowHttpLocalhost: false,
    forbidTokenQuery: true,
  });

  if (!safeResolved) {
    return { ok: false, error: 'Support URL blocked: untrusted origin or unsafe scheme' };
  }

  const embedObj = new URL(safeResolved);
  embedObj.searchParams.set('embed', 'true');
  return {
    ok: true,
    resolvedUrl: safeResolved,
    embedUrl: embedObj.toString(),
  };
}

/**
 * Safely resolve public asset URLs (public media, logo, favicon) against a validated CDN base URL.
 * Rejects `javascript:`, `data:`, credentials, traversal (`..`), and token query parameters.
 */
export function resolveSafeMediaUrl(cdnUrl: unknown, assetPath: unknown): string | null {
  if (typeof assetPath !== 'string') return null;
  const rawPath = assetPath.trim();
  if (!rawPath || CONTROL_CHARS_RE.test(rawPath) || rawPath.includes('\\')) {
    return null;
  }

  // If assetPath is already an absolute URL, validate strictly as HTTPS without credentials/tokens
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath)) {
    return sanitizeSafeExternalUrl(rawPath, { allowHttpLocalhost: true, forbidTokenQuery: true });
  }
  if (rawPath.startsWith('//')) {
    return null;
  }

  const normalizedRel = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  if (
    normalizedRel.split('/').some((seg) => seg === '..') ||
    /%(?:2e|2f|5c|00)/i.test(normalizedRel) ||
    FORBIDDEN_TOKEN_QUERY_RE.test(normalizedRel)
  ) {
    return null;
  }

  if (typeof cdnUrl !== 'string' || !cdnUrl.trim()) {
    return normalizedRel;
  }

  const safeCdn = sanitizeSafeExternalUrl(cdnUrl.trim(), {
    allowHttpLocalhost: true,
    forbidTokenQuery: true,
  });
  if (!safeCdn) {
    return null;
  }

  const joined = `${safeCdn.replace(/\/+$/, '')}${normalizedRel}`;
  const verified = sanitizeSafeExternalUrl(joined, {
    allowedOrigins: [new URL(safeCdn).origin],
    allowHttpLocalhost: true,
    forbidTokenQuery: true,
  });
  return verified;
}

/**
 * Authoritative Layer 2A Release Descriptor frontend metadata bound to an exact installed App.
 * Aligned strictly with OFFICIAL `ReleaseDescriptorPayload` (`schemaVersion: "1.0.0"`).
 */
export interface TrustedMfeReleaseMetadata {
  schemaVersion: '1.0.0';
  artifactType: 'app';
  releaseId: string;
  slug: string;
  version: string;
  instanceId: string;
  origin: string;
  entryAssetPath: string;
  assetIntegrityManifest: Record<string, string>;
  descriptorVerifiedByCore: true;
}

export function isActiveAppStatus(status: unknown): boolean {
  return status === 'active' || status === 'running';
}

export function normalizeAssetRelativePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^\/+/, '');
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed) || trimmed.includes('\\')) return null;
  if (trimmed.includes('?') || trimmed.includes('#') || trimmed.includes('//')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
  const segs = trimmed.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) return null;
  return trimmed;
}

export function validateTrustedMfeReleaseMetadata(
  raw: unknown,
  expected: {
    appSlug: string;
    expectedOrigin: string;
    expectedInstanceId?: string;
    expectedEntryAssetPath?: string;
  }
):
  | {
      ok: true;
      metadata: TrustedMfeReleaseMetadata;
      expectedEntrySha256: string;
      normalizedManifest: Record<string, string>;
    }
  | { ok: false; code: string; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'MFE_MISSING_TRUSTED_RELEASE_METADATA',
      error:
        'Remote execution blocked: missing authoritative Layer 2A Release Descriptor integrity metadata from Core Registry.',
    };
  }

  const rec = raw as Record<string, unknown>;
  if (rec.descriptorVerifiedByCore !== true) {
    return {
      ok: false,
      code: 'MFE_UNVERIFIED_RELEASE_DESCRIPTOR',
      error: 'Remote execution blocked: release descriptor is not attested as verified by Core.',
    };
  }
  if (rec.schemaVersion !== '1.0.0') {
    return {
      ok: false,
      code: 'MFE_UNSUPPORTED_DESCRIPTOR_SCHEMA',
      error: 'Remote execution blocked: release descriptor must conform to OFFICIAL schemaVersion "1.0.0".',
    };
  }
  if (rec.artifactType !== 'app') {
    return {
      ok: false,
      code: 'MFE_INVALID_ARTIFACT_TYPE',
      error: 'Remote execution blocked: release descriptor artifactType must be "app".',
    };
  }
  if (typeof rec.releaseId !== 'string' || !rec.releaseId.trim()) {
    return { ok: false, code: 'MFE_MISSING_RELEASE_ID', error: 'Release descriptor missing releaseId.' };
  }
  if (typeof rec.slug !== 'string' || !APP_SLUG_RE.test(rec.slug) || rec.slug !== expected.appSlug) {
    return {
      ok: false,
      code: 'MFE_SLUG_MISMATCH',
      error: 'Remote execution blocked: release descriptor slug does not match target app.',
    };
  }
  if (typeof rec.version !== 'string' || !rec.version.trim()) {
    return { ok: false, code: 'MFE_MISSING_VERSION', error: 'Release descriptor missing version.' };
  }
  if (typeof rec.instanceId !== 'string' || !rec.instanceId.trim()) {
    return { ok: false, code: 'MFE_MISSING_INSTANCE_ID', error: 'Release descriptor missing instanceId binding.' };
  }
  if (expected.expectedInstanceId && rec.instanceId !== expected.expectedInstanceId) {
    return {
      ok: false,
      code: 'MFE_INSTANCE_MISMATCH',
      error: 'Remote execution blocked: release descriptor instanceId does not match active instance.',
    };
  }

  const safeOrigin = sanitizeSafeExternalUrl(rec.origin, { allowHttpLocalhost: true, forbidTokenQuery: true });
  if (!safeOrigin || new URL(safeOrigin).origin !== expected.expectedOrigin) {
    return {
      ok: false,
      code: 'MFE_ORIGIN_BINDING_MISMATCH',
      error: 'Remote execution blocked: release descriptor origin does not match validated remote target origin.',
    };
  }

  const entryAssetPath = normalizeAssetRelativePath(rec.entryAssetPath);
  if (!entryAssetPath) {
    return { ok: false, code: 'MFE_INVALID_ENTRY_ASSET', error: 'Invalid release descriptor entryAssetPath.' };
  }
  if (expected.expectedEntryAssetPath && entryAssetPath !== normalizeAssetRelativePath(expected.expectedEntryAssetPath)) {
    return {
      ok: false,
      code: 'MFE_ENTRY_PATH_MISMATCH',
      error: 'Release descriptor entryAssetPath does not match target entry artifact.',
    };
  }

  const rawManifest = rec.assetIntegrityManifest;
  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
    return {
      ok: false,
      code: 'MFE_MISSING_ASSET_INTEGRITY_MANIFEST',
      error: 'Remote execution blocked: missing assetIntegrityManifest.',
    };
  }

  const entries = Object.entries(rawManifest as Record<string, unknown>);
  if (entries.length === 0 || entries.length > 500) {
    return {
      ok: false,
      code: 'MFE_INVALID_ASSET_INTEGRITY_MANIFEST',
      error: 'Remote execution blocked: assetIntegrityManifest is empty or exceeds bounds.',
    };
  }

  const normalizedManifest: Record<string, string> = {};
  for (const [k, v] of entries) {
    const normKey = normalizeAssetRelativePath(k);
    if (!normKey || typeof v !== 'string' || !SHA256_HEX_RE.test(v.toLowerCase())) {
      return {
        ok: false,
        code: 'MFE_INVALID_ASSET_DIGEST',
        error: `Remote execution blocked: invalid asset path or SHA-256 digest in assetIntegrityManifest ("${k}").`,
      };
    }
    normalizedManifest[normKey] = v.toLowerCase();
  }

  const expectedEntrySha256 = normalizedManifest[entryAssetPath];
  if (!expectedEntrySha256) {
    return {
      ok: false,
      code: 'MFE_ENTRY_DIGEST_MISSING',
      error: `Remote execution blocked: entry artifact "${entryAssetPath}" missing from assetIntegrityManifest.`,
    };
  }

  return {
    ok: true,
    metadata: {
      schemaVersion: '1.0.0',
      artifactType: 'app',
      releaseId: rec.releaseId.trim(),
      slug: rec.slug,
      version: rec.version.trim(),
      instanceId: rec.instanceId.trim(),
      origin: new URL(safeOrigin).origin,
      entryAssetPath,
      assetIntegrityManifest: normalizedManifest,
      descriptorVerifiedByCore: true,
    },
    expectedEntrySha256,
    normalizedManifest,
  };
}

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  const la = a.toLowerCase();
  const lb = b.toLowerCase();
  if (la.length !== lb.length) return false;
  let diff = 0;
  for (let i = 0; i < la.length; i++) {
    diff |= la.charCodeAt(i) ^ lb.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Inspect static and dynamic ES module import specifiers inside a verified JS entry module.
 * Flags any non-literal dynamic `import(expr)` or external/unpinned chunk reference fail-closed.
 */
export function inspectModuleImportGraph(
  jsSource: string,
  entryAssetPath: string,
  assetIntegrityManifest: Readonly<Record<string, string>>
): { ok: true; referencedChunks: string[] } | { ok: false; code: string; error: string } {
  const referencedChunks: string[] = [];
  const entryDir = entryAssetPath.includes('/')
    ? entryAssetPath.slice(0, entryAssetPath.lastIndexOf('/'))
    : '';

  const resolveRelativeChunk = (spec: string): string | null => {
    if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
    try {
      const base = `https://mfe.invalid/${entryDir ? `${entryDir}/` : ''}`;
      const resolved = new URL(spec, base);
      if (resolved.origin !== 'https://mfe.invalid') return null;
      return normalizeAssetRelativePath(resolved.pathname.replace(/^\/+/, ''));
    } catch {
      return null;
    }
  };

  // Detect any non-literal dynamic import(...) calls (e.g. import(variable)) fail-closed
  const dynamicCallRe = /\bimport\s*\(([^)]*)\)/g;
  let dynMatch: RegExpExecArray | null;
  while ((dynMatch = dynamicCallRe.exec(jsSource)) !== null) {
    const inner = dynMatch[1].trim();
    const litMatch = /^['"]([^'"]+)['"]$/.exec(inner);
    if (!litMatch) {
      return {
        ok: false,
        code: 'MFE_DYNAMIC_IMPORT_UNVERIFIABLE',
        error: 'Remote execution blocked: entry module contains non-literal dynamic import() that bypasses static chunk integrity.',
      };
    }
    const spec = litMatch[1].trim();
    const resolved = resolveRelativeChunk(spec);
    if (!resolved || !assetIntegrityManifest[resolved]) {
      return {
        ok: false,
        code: 'MFE_UNPINNED_SECONDARY_CHUNK',
        error: `Remote execution blocked: dynamic import "${spec}" is not pinned in assetIntegrityManifest.`,
      };
    }
    if (!referencedChunks.includes(resolved)) referencedChunks.push(resolved);
  }

  // Inspect static `import ... from "..."` and `export ... from "..."` and side-effect `import "..."`
  const staticImportRe = /(?:^|[;\n])\s*(?:import|export)\s+(?:[^'"\n;]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  let stMatch: RegExpExecArray | null;
  while ((stMatch = staticImportRe.exec(jsSource)) !== null) {
    const spec = stMatch[1].trim();
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(spec) || spec.startsWith('//') || spec.startsWith('/')) {
      return {
        ok: false,
        code: 'MFE_EXTERNAL_IMPORT_FORBIDDEN',
        error: `Remote execution blocked: external or root-relative import "${spec}" is forbidden.`,
      };
    }
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const resolved = resolveRelativeChunk(spec);
      if (!resolved || !assetIntegrityManifest[resolved]) {
        return {
          ok: false,
          code: 'MFE_UNPINNED_SECONDARY_CHUNK',
          error: `Remote execution blocked: secondary chunk "${spec}" is missing from assetIntegrityManifest.`,
        };
      }
      if (!referencedChunks.includes(resolved)) referencedChunks.push(resolved);
    }
  }

  return { ok: true, referencedChunks };
}

async function readBoundedMfeStream(
  response: Response,
  maxBytes: number,
  signal: AbortSignal
): Promise<Uint8Array> {
  if (signal.aborted) {
    if (response.body) await response.body.cancel().catch(() => {});
    throw new Error('MFE_FETCH_ABORTED');
  }

  const cl = response.headers.get('content-length');
  if (cl !== null) {
    const trimmed = cl.trim();
    if (!/^\d+$/.test(trimmed)) {
      if (response.body) await response.body.cancel().catch(() => {});
      throw new Error('MFE_INVALID_CONTENT_LENGTH');
    }
    if (Number(trimmed) > maxBytes) {
      if (response.body) await response.body.cancel().catch(() => {});
      throw new Error('MFE_ENTRY_TOO_LARGE');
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
    if (abortReject) abortReject(new Error('MFE_FETCH_ABORTED'));
  };
  signal.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        throw new Error('MFE_FETCH_ABORTED');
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
        throw new Error('MFE_ENTRY_TOO_LARGE');
      }
      chunks.push(value);
    }
  } finally {
    abortReject = null;
    signal.removeEventListener('abort', onAbort);
    try {
      reader.releaseLock();
    } catch {
      // ignore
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

export type MfeVerificationOutcome =
  | {
      ok: false;
      code: string;
      error: string;
      errorType: 'integrity' | 'network' | 'status' | 'deferred';
      verifiedBytes?: Uint8Array;
      verifiedSha256?: string;
    };

/**
 * Fail-closed MFE pre-execution verification pipeline (WP-P2-04).
 *
 * Performs:
 * 1. Authoritative active/running state check.
 * 2. Authoritative OFFICIAL v1.0.0 Layer 2A Release Descriptor binding validation (no legacy fallback).
 * 3. Single bounded GET (`<= 2 MiB`, timeout, `redirect: 'manual'`, `credentials: 'omit'`, JS MIME).
 * 4. Exact Web Crypto SHA-256 verification of the streamed bytes + secondary import-graph pinning check.
 * 5. Explicit fail-closed deferral (`MFE_VERIFIED_EXECUTION_DEFERRED`) rather than issuing a second
 *    unverified dynamic ES `import()` (TOCTOU) or unsafe Blob/CSP workaround.
 */
export async function verifyRemoteMfeEntryFailClosed(params: {
  appSlug: string;
  appStatus: unknown;
  normalizedBaseUrl: string;
  releaseMetadata: unknown;
  expectedInstanceId?: string;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<MfeVerificationOutcome> {
  if (!isActiveAppStatus(params.appStatus)) {
    return {
      ok: false,
      code: 'MFE_APP_NOT_ACTIVE',
      error: `Remote execution blocked: application "${params.appSlug}" is not active.`,
      errorType: 'status',
    };
  }

  let parsedBase: URL;
  try {
    parsedBase = new URL(params.normalizedBaseUrl);
  } catch {
    return {
      ok: false,
      code: 'MFE_INVALID_BASE_URL',
      error: 'Invalid remote application base URL.',
      errorType: 'integrity',
    };
  }

  const metaCheck = validateTrustedMfeReleaseMetadata(params.releaseMetadata, {
    appSlug: params.appSlug,
    expectedOrigin: parsedBase.origin,
    expectedInstanceId: params.expectedInstanceId,
  });
  if (!metaCheck.ok) {
    const fail = metaCheck as { ok: false; code: string; error: string };
    return {
      ok: false,
      code: fail.code,
      error: fail.error,
      errorType: 'integrity',
    };
  }

  const entryUrl = `${params.normalizedBaseUrl.replace(/\/+$/, '')}/${metaCheck.metadata.entryAssetPath}`;
  const maxBytes = Math.min(MFE_MAX_ENTRY_BYTES, Math.max(1024, Math.floor(params.maxBytes ?? MFE_MAX_ENTRY_BYTES)));
  const timeoutMs = Math.min(15_000, Math.max(250, Math.floor(params.timeoutMs ?? MFE_DEFAULT_TIMEOUT_MS)));
  const fetchFn = params.fetchImpl ?? globalThis.fetch;

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (params.signal) {
    if (params.signal.aborted) {
      return {
        ok: false,
        code: 'MFE_FETCH_ABORTED',
        error: 'Remote application load canceled.',
        errorType: 'network',
      };
    }
    params.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(entryUrl, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      signal: controller.signal,
    });

    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      if (response.body) await response.body.cancel().catch(() => {});
      return {
        ok: false,
        code: 'MFE_REDIRECT_BLOCKED',
        error: 'Remote application entry redirect blocked.',
        errorType: 'network',
      };
    }

    if (response.status !== 200) {
      if (response.body) await response.body.cancel().catch(() => {});
      return {
        ok: false,
        code: 'MFE_HTTP_ERROR',
        error: `Remote application entry returned HTTP ${response.status}.`,
        errorType: 'network',
      };
    }

    const rawMime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_JS_MIME_TYPES.has(rawMime)) {
      if (response.body) await response.body.cancel().catch(() => {});
      return {
        ok: false,
        code: 'MFE_INVALID_MIME_TYPE',
        error: `Remote application entry rejected: expected JavaScript MIME type, got "${rawMime || 'none'}".`,
        errorType: 'integrity',
      };
    }

    const bytes = await readBoundedMfeStream(response, maxBytes, controller.signal);
    const actualSha256 = await sha256HexBytes(bytes);

    if (!timingSafeEqualHex(actualSha256, metaCheck.expectedEntrySha256)) {
      return {
        ok: false,
        code: 'MFE_INTEGRITY_MISMATCH',
        error: 'Remote execution blocked: SHA-256 digest mismatch between fetched bytes and trusted release descriptor.',
        errorType: 'integrity',
      };
    }

    let sourceText: string;
    try {
      sourceText = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return {
        ok: false,
        code: 'MFE_INVALID_UTF8',
        error: 'Remote execution blocked: entry artifact is not valid UTF-8 JavaScript.',
        errorType: 'integrity',
      };
    }

    const graphCheck = inspectModuleImportGraph(
      sourceText,
      metaCheck.metadata.entryAssetPath,
      metaCheck.normalizedManifest
    );
    if (!graphCheck.ok) {
      const fail = graphCheck as { ok: false; code: string; error: string };
      return {
        ok: false,
        code: fail.code,
        error: fail.error,
        errorType: 'integrity',
      };
    }

    // Strict fail-closed boundary: NEVER execute a second unverified browser `import(url)` (TOCTOU)
    // and NEVER use unsafe Blob URL / CSP weakening workarounds.
    return {
      ok: false,
      code: 'MFE_VERIFIED_EXECUTION_DEFERRED',
      error:
        'Remote entry integrity verified, but dynamic Module Federation execution is explicitly deferred: verified-bytes-only execution and full runtime secondary chunk integrity cannot be guaranteed without verify-then-refetch TOCTOU or unsafe Blob/CSP workarounds.',
      errorType: 'deferred',
      verifiedBytes: bytes,
      verifiedSha256: actualSha256,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : '';
    if (msg === 'MFE_ENTRY_TOO_LARGE') {
      return {
        ok: false,
        code: 'MFE_ENTRY_TOO_LARGE',
        error: `Remote execution blocked: entry artifact exceeded ${maxBytes} byte cap.`,
        errorType: 'integrity',
      };
    }
    if (msg === 'MFE_FETCH_ABORTED' || controller.signal.aborted) {
      return {
        ok: false,
        code: 'MFE_FETCH_TIMEOUT_OR_ABORTED',
        error: 'Remote application entry load timed out or was canceled.',
        errorType: 'network',
      };
    }
    return {
      ok: false,
      code: 'MFE_NETWORK_ERROR',
      error: 'Failed to retrieve remote application entry artifact.',
      errorType: 'network',
    };
  } finally {
    clearTimeout(timer);
    if (params.signal) {
      params.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export interface MfeRuntimeDescriptor {
  slug: string;
  name: string;
  publisher: 'first-party';
  status: 'active';
  observedVersion: string;
  observedDigest: string;
  inSync: true;
  revocationEpoch: number;
  instanceId: string;
  mfe: {
    mode: 'single-bundle-sri';
    contractVersion: '1.0.0';
    entryAssetPath: 'frontend/remoteEntry.js';
    publicEntryPath: '/_mfe/remoteEntry.js';
    gatewayEntryPath: string;
    integritySha256: string;
    integritySri: string;
  };
}

export function sha256HexToSri(hex: string): string | null {
  const normalized = typeof hex === 'string' ? hex.trim().toLowerCase() : '';
  if (!SHA256_HEX_RE.test(normalized)) return null;
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    bytes[i] = parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return `sha256-${btoa(binary)}`;
}

/**
 * Validates the authoritative Core `/v1/admin/apps/:slug/runtime` descriptor fail-closed
 * before constructing a `<script type="module" crossorigin="anonymous" integrity="sha256-...">`
 * tag for a verified first-party single-bundle MFE.
 */
export function validateMfeRuntimeDescriptor(
  raw: unknown,
  expected: { appSlug: string; apiOrigin: string; expectedInstanceId?: string }
):
  | { ok: true; descriptor: MfeRuntimeDescriptor; resolvedEntryUrl: string }
  | { ok: false; code: string; error: string } {
  if (!APP_SLUG_RE.test(expected.appSlug)) {
    return { ok: false, code: 'MFE_INVALID_SLUG', error: 'Invalid application slug.' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'MFE_RUNTIME_MISSING', error: 'Application runtime metadata is missing.' };
  }
  const d = raw as Record<string, unknown>;
  if (d.slug !== expected.appSlug) {
    return { ok: false, code: 'MFE_SLUG_MISMATCH', error: 'Runtime metadata slug does not match target application.' };
  }
  if (d.publisher !== 'first-party') {
    return {
      ok: false,
      code: 'MFE_PUBLISHER_NOT_ALLOWED',
      error: 'Dynamic MFE loading is restricted strictly to verified first-party applications.',
    };
  }
  if (d.status !== 'active' || d.inSync !== true) {
    return {
      ok: false,
      code: 'MFE_APP_NOT_ACTIVE',
      error: 'Application is not active or its observed release is out of sync.',
    };
  }
  if (
    typeof d.observedVersion !== 'string' ||
    !d.observedVersion.trim() ||
    typeof d.observedDigest !== 'string' ||
    !SHA256_HEX_RE.test(d.observedDigest.trim().toLowerCase()) ||
    typeof d.revocationEpoch !== 'number' ||
    !Number.isInteger(d.revocationEpoch) ||
    d.revocationEpoch < 1 ||
    typeof d.instanceId !== 'string' ||
    !d.instanceId.trim()
  ) {
    return { ok: false, code: 'MFE_INVALID_RELEASE_BINDING', error: 'Runtime release identity fields are invalid.' };
  }
  if (expected.expectedInstanceId && d.instanceId !== expected.expectedInstanceId) {
    return { ok: false, code: 'MFE_INSTANCE_MISMATCH', error: 'Runtime metadata instanceId mismatch.' };
  }

  const mfe = d.mfe as Record<string, unknown> | undefined;
  if (!mfe || typeof mfe !== 'object' || Array.isArray(mfe)) {
    return { ok: false, code: 'MFE_DESCRIPTOR_MISSING', error: 'MFE descriptor block is missing.' };
  }
  if (
    mfe.mode !== 'single-bundle-sri' ||
    mfe.contractVersion !== '1.0.0' ||
    mfe.entryAssetPath !== 'frontend/remoteEntry.js' ||
    mfe.publicEntryPath !== '/_mfe/remoteEntry.js'
  ) {
    return { ok: false, code: 'MFE_UNSUPPORTED_CONTRACT', error: 'Unsupported MFE runtime mode or contract version.' };
  }
  const sha = typeof mfe.integritySha256 === 'string' ? mfe.integritySha256.trim().toLowerCase() : '';
  const expectedSri = sha256HexToSri(sha);
  if (!expectedSri || mfe.integritySri !== expectedSri) {
    return { ok: false, code: 'MFE_INVALID_SRI', error: 'MFE SHA-256 / SRI digest binding is invalid.' };
  }

  const gatewayPath = typeof mfe.gatewayEntryPath === 'string' ? mfe.gatewayEntryPath.trim() : '';
  const expectedPrefix = `/v1/public/apps/${expected.appSlug}/_mfe/remoteEntry.js`;
  if (
    !gatewayPath.startsWith(expectedPrefix) ||
    gatewayPath.includes('..') ||
    gatewayPath.includes('\\') ||
    CONTROL_CHARS_RE.test(gatewayPath) ||
    FORBIDDEN_TOKEN_QUERY_RE.test(gatewayPath)
  ) {
    return { ok: false, code: 'MFE_INVALID_GATEWAY_PATH', error: 'MFE gateway entry path failed strict validation.' };
  }

  const safeOrigin = sanitizeSafeExternalUrl(expected.apiOrigin, {
    allowHttpLocalhost: true,
    forbidTokenQuery: true,
  });
  if (!safeOrigin) {
    return { ok: false, code: 'MFE_INVALID_API_ORIGIN', error: 'Core API origin is invalid.' };
  }
  const originUrl = new URL(safeOrigin);
  const resolved = new URL(`${originUrl.origin}${gatewayPath}`);
  if (resolved.origin !== originUrl.origin || resolved.pathname !== expectedPrefix) {
    return { ok: false, code: 'MFE_ORIGIN_ESCAPE', error: 'Resolved MFE script URL escaped Core API origin/path.' };
  }

  return {
    ok: true,
    descriptor: {
      slug: expected.appSlug,
      name: typeof d.name === 'string' && d.name.trim() ? d.name.trim() : expected.appSlug,
      publisher: 'first-party',
      status: 'active',
      observedVersion: d.observedVersion.trim(),
      observedDigest: d.observedDigest.trim().toLowerCase(),
      inSync: true,
      revocationEpoch: d.revocationEpoch,
      instanceId: d.instanceId.trim(),
      mfe: {
        mode: 'single-bundle-sri',
        contractVersion: '1.0.0',
        entryAssetPath: 'frontend/remoteEntry.js',
        publicEntryPath: '/_mfe/remoteEntry.js',
        gatewayEntryPath: gatewayPath,
        integritySha256: sha,
        integritySri: expectedSri,
      },
    },
    resolvedEntryUrl: resolved.toString(),
  };
}
