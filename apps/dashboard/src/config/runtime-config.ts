/**
 * Instance-owned same-origin runtime configuration loader & strict validator (R2-IR-01).
 *
 * Trust boundary:
 * - Zero DOM or React dependencies so all checks are behavior-tested directly in Node.
 * - The primary trust anchor is the same-origin deployment boundary hosting the immutable
 *   Dashboard base artifact alongside the installer/executor-generated `/webbios-config.json`
 *   and `_headers` overlay.
 * - Optional cross-binding against `GET <apiOrigin>/v1/public/instance-metadata` provides
 *   defense-in-depth mismatch detection (never claimed as a standalone cryptographic trust root)
 *   and distinguishes API vs Dashboard release identity during intermediate updates.
 * - Strictly zero production `VITE_API_URL`, zero `admin.* -> api.*` hostname inference,
 *   and zero same-origin API fallback.
 */

export const RUNTIME_CONFIG_PATH = '/webbios-config.json' as const;
export const MAX_RUNTIME_CONFIG_BYTES = 8 * 1024; // 8 KiB
export const MAX_RUNTIME_CONFIG_DEPTH = 4;
export const DEFAULT_RUNTIME_CONFIG_TIMEOUT_MS = 8_000;

export type InstanceDomainMode = 'free_domain' | 'custom_domain';

export interface InstanceRuntimeConfig {
  readonly schemaVersion: '1.0.0';
  readonly instanceId: string;
  readonly domainMode: InstanceDomainMode;
  readonly adminOrigin: string;
  readonly apiOrigin: string;
  readonly apiBaseUrl: string;
  readonly configVersion: number;
  readonly issuedAt: string;
  readonly dashboardReleaseDigest: string;
  readonly coreReleaseDigest?: string;
  readonly overlayDigest: string;
  readonly isIsolatedLocalDev: boolean;
}

export interface RuntimeConfigMetadataSnapshot {
  readonly instanceId: string;
  readonly domainMode: InstanceDomainMode;
  readonly domainReadiness: 'verified' | 'pending' | 'failed';
  readonly transportProfile: 'custom_domain' | 'basic_t2';
  readonly coreReleaseVersion: string;
  readonly apiVersion: string;
  readonly apiReleaseDigest: string;
  readonly dashboardVersion: string;
  readonly dashboardReleaseDigest: string;
  readonly overlayConfigVersion: number;
  readonly overlayDigest: string;
  readonly versionState: 'aligned';
}

export type RuntimeConfigLoadResult =
  | { ok: true; status?: 'aligned'; config: InstanceRuntimeConfig; metadata: RuntimeConfigMetadataSnapshot | null }
  | {
      ok: false;
      status: 'recovery';
      recovery: true;
      code: 'CORE_INTERMEDIATE_MISMATCH';
      error: string;
      recoveryRequired: true;
      config: InstanceRuntimeConfig;
      versionState: 'updating' | 'intermediate_mismatch';
    }
  | { ok: false; status?: 'error'; code: string; error: string; recoveryRequired?: boolean };

const ALLOWED_CONFIG_KEYS = new Set([
  'schemaVersion',
  'instanceId',
  'domainMode',
  'adminOrigin',
  'apiBaseUrl',
  'configVersion',
  'issuedAt',
  'dashboardReleaseDigest',
  'coreReleaseDigest',
  'overlayDigest',
]);

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const INSTANCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,63}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const DNS_HOSTNAME_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const FREE_WORKER_SUFFIX = `.${['workers', 'dev'].join('.')}`;
const FREE_PAGES_SUFFIX = `.${['pages', 'dev'].join('.')}`;

function isWithinJsonDepth(value: unknown, maxDepth: number, depth = 0): boolean {
  if (depth > maxDepth) return false;
  if (value === null || typeof value !== 'object') return true;
  if (Array.isArray(value)) {
    return value.every((item) => isWithinJsonDepth(item, maxDepth, depth + 1));
  }
  return Object.values(value as Record<string, unknown>).every((v) => isWithinJsonDepth(v, maxDepth, depth + 1));
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

function parseStrictOrigin(raw: unknown, allowHttpLocalhost: boolean): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed) || trimmed.includes('\\')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.origin !== trimmed) return null;
  const local = isLoopbackHost(parsed.hostname);
  if (parsed.protocol === 'http:') {
    if (!allowHttpLocalhost || !local) return null;
  } else if (parsed.protocol !== 'https:') {
    return null;
  }
  return parsed.origin;
}

/**
 * Strictly validate a canonical Core Admin API URL (`https://<host>/v1/admin`).
 * Rejects redirects/traversal/encoded slash, credentials, query strings, fragments, IP literals,
 * non-canonical paths, and hosts incompatible with `domainMode`.
 */
export function validateCanonicalApiBaseUrl(
  raw: unknown,
  domainMode: InstanceDomainMode,
  options: { allowHttpLocalhost?: boolean } = {}
): { ok: true; apiBaseUrl: string; apiOrigin: string } | { ok: false; code: string; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'INVALID_API_BASE_URL', error: 'apiBaseUrl must be a string' };
  }
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed) || trimmed.includes('\\')) {
    return { ok: false, code: 'INVALID_API_BASE_URL', error: 'apiBaseUrl contains illegal characters' };
  }
  if (trimmed.includes('?') || trimmed.includes('#') || /%(?:2f|5c|2e|00)/i.test(trimmed)) {
    return { ok: false, code: 'INVALID_API_BASE_URL', error: 'apiBaseUrl must not contain query, fragment, or encoded path separators' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, code: 'INVALID_API_BASE_URL', error: 'apiBaseUrl is not a valid URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: 'INVALID_API_BASE_URL', error: 'apiBaseUrl must not include embedded credentials' };
  }
  if (parsed.pathname !== '/v1/admin') {
    return { ok: false, code: 'NON_CANONICAL_API_PATH', error: 'apiBaseUrl pathname must be strictly "/v1/admin"' };
  }
  const host = parsed.hostname.toLowerCase();
  const local = isLoopbackHost(host);
  if (parsed.protocol === 'http:') {
    if (!options.allowHttpLocalhost || !local) {
      return { ok: false, code: 'INSECURE_API_SCHEME', error: 'apiBaseUrl must use HTTPS' };
    }
    return { ok: true, apiBaseUrl: `${parsed.origin}/v1/admin`, apiOrigin: parsed.origin };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, code: 'INSECURE_API_SCHEME', error: 'apiBaseUrl must use HTTPS' };
  }
  if (local && options.allowHttpLocalhost) {
    return { ok: true, apiBaseUrl: `${parsed.origin}/v1/admin`, apiOrigin: parsed.origin };
  }
  if (local || host.endsWith('.localhost') || IPV4_RE.test(host) || host.includes(':')) {
    return { ok: false, code: 'FORBIDDEN_API_HOST', error: 'apiBaseUrl must not target localhost or an IP literal' };
  }
  if (!DNS_HOSTNAME_RE.test(host)) {
    return { ok: false, code: 'INVALID_API_HOST', error: 'apiBaseUrl host must be a valid DNS hostname' };
  }
  if (domainMode === 'free_domain') {
    const labelBeforeSuffix = host.endsWith(FREE_WORKER_SUFFIX) ? host.slice(0, -FREE_WORKER_SUFFIX.length) : '';
    if (!labelBeforeSuffix || labelBeforeSuffix.startsWith('.')) {
      return {
        ok: false,
        code: 'DOMAIN_MODE_HOST_MISMATCH',
        error: 'free_domain mode requires a valid free worker subdomain hostname',
      };
    }
  } else {
    if (host.endsWith(FREE_WORKER_SUFFIX) || host.endsWith(FREE_PAGES_SUFFIX)) {
      return {
        ok: false,
        code: 'DOMAIN_MODE_HOST_MISMATCH',
        error: 'custom_domain mode forbids default free provider subdomains',
      };
    }
  }
  const canonical = `${parsed.origin}/v1/admin`;
  if (canonical !== trimmed) {
    return { ok: false, code: 'NON_CANONICAL_API_URL', error: 'apiBaseUrl must already be in canonical form' };
  }
  return { ok: true, apiBaseUrl: canonical, apiOrigin: parsed.origin };
}

export function validateRuntimeConfigPayload(
  raw: unknown,
  options: { currentOrigin: string; allowHttpLocalhost?: boolean }
): { ok: true; config: InstanceRuntimeConfig } | { ok: false; code: string; error: string } {
  const allowLocal = Boolean(options.allowHttpLocalhost);
  const normalizedCurrentOrigin = parseStrictOrigin(options.currentOrigin, allowLocal);
  if (!normalizedCurrentOrigin) {
    return { ok: false, code: 'INVALID_CURRENT_ORIGIN', error: 'Current page origin is not trusted' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, code: 'INVALID_RUNTIME_CONFIG', error: 'Runtime configuration must be a JSON object' };
  }
  if (!isWithinJsonDepth(raw, MAX_RUNTIME_CONFIG_DEPTH)) {
    return { ok: false, code: 'RUNTIME_CONFIG_TOO_DEEP', error: 'Runtime configuration exceeds maximum nesting depth' };
  }
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_CONFIG_KEYS.has(key)) {
      return { ok: false, code: 'UNKNOWN_CONFIG_FIELD', error: `Unsupported field in runtime configuration: "${key}"` };
    }
  }
  if (rec.schemaVersion !== '1.0.0') {
    return { ok: false, code: 'UNSUPPORTED_CONFIG_SCHEMA', error: 'Runtime configuration schemaVersion must be "1.0.0"' };
  }
  if (typeof rec.instanceId !== 'string' || !INSTANCE_ID_RE.test(rec.instanceId.trim())) {
    return { ok: false, code: 'INVALID_INSTANCE_ID', error: 'Runtime configuration missing valid instanceId' };
  }
  if (rec.domainMode !== 'free_domain' && rec.domainMode !== 'custom_domain') {
    return { ok: false, code: 'INVALID_DOMAIN_MODE', error: 'domainMode must be "free_domain" or "custom_domain"' };
  }
  const adminOrigin = parseStrictOrigin(rec.adminOrigin, allowLocal);
  if (!adminOrigin || adminOrigin !== normalizedCurrentOrigin) {
    return {
      ok: false,
      code: 'ADMIN_ORIGIN_MISMATCH',
      error: 'Runtime configuration adminOrigin does not match the active page origin',
    };
  }
  const apiCheck = validateCanonicalApiBaseUrl(rec.apiBaseUrl, rec.domainMode, { allowHttpLocalhost: allowLocal });
  if (!apiCheck.ok) {
    return apiCheck;
  }
  if (typeof rec.configVersion !== 'number' || !Number.isInteger(rec.configVersion) || rec.configVersion < 1) {
    return { ok: false, code: 'INVALID_CONFIG_VERSION', error: 'configVersion must be an integer >= 1' };
  }
  if (typeof rec.issuedAt !== 'string' || !Number.isFinite(Date.parse(rec.issuedAt))) {
    return { ok: false, code: 'INVALID_ISSUED_AT', error: 'issuedAt must be a valid ISO-8601 timestamp' };
  }
  if (typeof rec.dashboardReleaseDigest !== 'string' || !SHA256_HEX_RE.test(rec.dashboardReleaseDigest)) {
    return { ok: false, code: 'INVALID_DASHBOARD_DIGEST', error: 'dashboardReleaseDigest must be 64-char lowercase hex SHA-256' };
  }
  if (rec.coreReleaseDigest !== undefined && (typeof rec.coreReleaseDigest !== 'string' || !SHA256_HEX_RE.test(rec.coreReleaseDigest))) {
    return { ok: false, code: 'INVALID_CORE_DIGEST', error: 'coreReleaseDigest must be 64-char lowercase hex SHA-256' };
  }
  if (typeof rec.overlayDigest !== 'string' || !SHA256_HEX_RE.test(rec.overlayDigest)) {
    return { ok: false, code: 'INVALID_OVERLAY_DIGEST', error: 'overlayDigest must be a required 64-char lowercase hex SHA-256' };
  }

  return {
    ok: true,
    config: Object.freeze({
      schemaVersion: '1.0.0',
      instanceId: rec.instanceId.trim(),
      domainMode: rec.domainMode,
      adminOrigin,
      apiOrigin: apiCheck.apiOrigin,
      apiBaseUrl: apiCheck.apiBaseUrl,
      configVersion: rec.configVersion,
      issuedAt: rec.issuedAt,
      dashboardReleaseDigest: rec.dashboardReleaseDigest,
      ...(rec.coreReleaseDigest ? { coreReleaseDigest: rec.coreReleaseDigest as string } : {}),
      overlayDigest: rec.overlayDigest,
      isIsolatedLocalDev: false,
    }),
  };
}

/**
 * Read response bytes strictly bounded BEFORE parsing JSON (protects against spoofed or missing Content-Length).
 */
export async function readBoundedJsonResponse(
  res: Response,
  maxBytes: number = MAX_RUNTIME_CONFIG_BYTES
): Promise<{ ok: true; data: unknown } | { ok: false; code: string; error: string }> {
  if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    return { ok: false, code: 'RUNTIME_CONFIG_REDIRECT_BLOCKED', error: 'Redirects are forbidden when loading runtime configuration' };
  }
  if (res.status !== 200) {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    return { ok: false, code: 'RUNTIME_CONFIG_HTTP_ERROR', error: `Unexpected HTTP status ${res.status}` };
  }
  const mediaType = (res.headers.get('content-type') || '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (mediaType !== 'application/json') {
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    // Crucial for Cloudflare Pages SPA fallback (`/* /index.html 200 text/html`) when /webbios-config.json is absent
    return {
      ok: false,
      code: 'RUNTIME_CONFIG_INVALID_CONTENT_TYPE',
      error: `Expected application/json response, received "${mediaType || 'none'}"`,
    };
  }
  const declaredLen = res.headers.get('content-length');
  if (declaredLen !== null && declaredLen.trim() !== '') {
    const parsedLen = Number(declaredLen.trim());
    if (!Number.isFinite(parsedLen) || parsedLen < 0 || parsedLen > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      return { ok: false, code: 'RUNTIME_CONFIG_TOO_LARGE', error: `Response exceeds ${maxBytes} byte limit` };
    }
  }

  let text: string;
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      return { ok: false, code: 'RUNTIME_CONFIG_TOO_LARGE', error: `Response exceeds ${maxBytes} byte limit` };
    }
    text = new TextDecoder('utf-8').decode(buf);
  } else {
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          return { ok: false, code: 'RUNTIME_CONFIG_TOO_LARGE', error: `Response exceeds ${maxBytes} byte limit` };
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder('utf-8').decode(merged);
  }

  try {
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, code: 'RUNTIME_CONFIG_MALFORMED_JSON', error: 'Response body is not valid JSON' };
  }
}

export async function loadAndVerifyRuntimeConfig(options: {
  currentOrigin: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  verifyInstanceMetadata?: boolean;
  isDev?: boolean;
  explicitDevApiUrl?: string;
}): Promise<RuntimeConfigLoadResult> {
  // Explicit isolated local-dev configuration ONLY when running under Vite dev mode (`isDev === true`)
  if (options.isDev === true && typeof options.explicitDevApiUrl === 'string' && options.explicitDevApiUrl.trim()) {
    const devOrigin = parseStrictOrigin(options.currentOrigin, true);
    if (!devOrigin || !isLoopbackHost(new URL(devOrigin).hostname)) {
      return {
        ok: false,
        code: 'DEV_OVERRIDE_FORBIDDEN_ORIGIN',
        error: 'Local development API override is permitted strictly on localhost/127.0.0.1 origins.',
      };
    }
    const apiCheck = validateCanonicalApiBaseUrl(options.explicitDevApiUrl.trim(), 'free_domain', {
      allowHttpLocalhost: true,
    });
    if (!apiCheck.ok || !isLoopbackHost(new URL(apiCheck.apiOrigin).hostname)) {
      return {
        ok: false,
        code: 'DEV_OVERRIDE_FORBIDDEN_TARGET',
        error: 'Local development API override must target strictly http(s)://127.0.0.1 or localhost with path /v1/admin.',
      };
    }
    return {
      ok: true,
      config: Object.freeze({
        schemaVersion: '1.0.0',
        instanceId: 'local-dev',
        domainMode: 'free_domain',
        adminOrigin: devOrigin,
        apiOrigin: apiCheck.apiOrigin,
        apiBaseUrl: apiCheck.apiBaseUrl,
        configVersion: 1,
        issuedAt: new Date(0).toISOString(),
        dashboardReleaseDigest: '0'.repeat(64),
        overlayDigest: '0'.repeat(64),
        isIsolatedLocalDev: true,
      }),
      metadata: null,
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(250, Math.min(15_000, Math.floor(options.timeoutMs ?? DEFAULT_RUNTIME_CONFIG_TIMEOUT_MS)));
  const maxBytes = options.maxBytes ?? MAX_RUNTIME_CONFIG_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const configUrl = new URL(RUNTIME_CONFIG_PATH, options.currentOrigin).toString();
    const res = await fetchFn(configUrl, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'manual',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });

    if (res.type && res.type !== 'basic' && res.type !== 'default') {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      return {
        ok: false,
        code: 'RUNTIME_CONFIG_NON_SAME_ORIGIN',
        error: 'Runtime configuration must be served strictly from the same origin.',
      };
    }

    const parsedRes = await readBoundedJsonResponse(res, maxBytes);
    if (!parsedRes.ok) {
      return parsedRes;
    }

    const validated = validateRuntimeConfigPayload(parsedRes.data, {
      currentOrigin: options.currentOrigin,
      allowHttpLocalhost: options.isDev === true,
    });
    if (!validated.ok) {
      return validated;
    }

    const { config } = validated;
    if (options.verifyInstanceMetadata === false) {
      if (options.isDev === true) {
        return { ok: true, config, metadata: null };
      }
      return {
        ok: false,
        code: 'METADATA_VERIFICATION_REQUIRED',
        error: 'Production runtime bootstrap requires aligned Core API instance metadata verification.',
      };
    }

    // Mandatory pre-credential cross-binding and aligned release/overlay verification (credentials strictly omitted)
    const metaRes = await fetchFn(`${config.apiOrigin}/v1/public/instance-metadata`, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'manual',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (metaRes.status === 503) {
      let errCode = 'INSTANCE_METADATA_UNAVAILABLE';
      let errMsg = 'Core API instance metadata is unconfigured, incomplete, or mismatched.';
      let recoveryRequired = true;
      const errJsonRes = await readBoundedJsonResponse(
        new Response(metaRes.body, { status: 200, headers: metaRes.headers }),
        maxBytes
      );
      if (errJsonRes.ok && errJsonRes.data && typeof errJsonRes.data === 'object' && !Array.isArray(errJsonRes.data)) {
        const parsedErr = errJsonRes.data as Record<string, unknown>;
        if (typeof parsedErr.error_code === 'string' && parsedErr.error_code) {
          errCode = parsedErr.error_code;
        }
        if (typeof parsedErr.error === 'string' && parsedErr.error) {
          errMsg = parsedErr.error;
        }
        if (typeof parsedErr.recoveryRequired === 'boolean') {
          recoveryRequired = parsedErr.recoveryRequired;
        }
        // Only enter recovery mode when 503 carries CORE_INTERMEDIATE_MISMATCH AND all 5 identity fields match config exactly.
        const versionState = parsedErr.versionState;
        if (
          errCode === 'CORE_INTERMEDIATE_MISMATCH' &&
          (versionState === 'updating' || versionState === 'intermediate_mismatch') &&
          parsedErr.instanceId === config.instanceId &&
          parsedErr.domainMode === config.domainMode &&
          parsedErr.adminOrigin === config.adminOrigin &&
          parsedErr.apiOrigin === config.apiOrigin &&
          parsedErr.apiBaseUrl === config.apiBaseUrl
        ) {
          return {
            ok: false,
            status: 'recovery',
            recovery: true,
            code: 'CORE_INTERMEDIATE_MISMATCH',
            error: errMsg,
            recoveryRequired: true,
            config,
            versionState,
          };
        }
      }
      return { ok: false, status: 'error', code: errCode, error: errMsg, recoveryRequired };
    }
    const metaJsonRes = await readBoundedJsonResponse(metaRes, maxBytes);
    if (!metaJsonRes.ok) {
      return {
        ok: false,
        code: `INSTANCE_METADATA_${metaJsonRes.code}`,
        error: `Failed to verify instance metadata endpoint: ${metaJsonRes.error}`,
      };
    }
    if (!metaJsonRes.data || typeof metaJsonRes.data !== 'object' || Array.isArray(metaJsonRes.data)) {
      return { ok: false, code: 'INVALID_INSTANCE_METADATA', error: 'Instance metadata must be a JSON object' };
    }
    const m = metaJsonRes.data as Record<string, unknown>;
    if (m.configured !== true) {
      return { ok: false, code: 'INSTANCE_METADATA_UNCONFIGURED', error: 'Core API instance metadata is not configured' };
    }
    if (
      m.instanceId !== config.instanceId ||
      m.domainMode !== config.domainMode ||
      m.adminOrigin !== config.adminOrigin ||
      m.apiOrigin !== config.apiOrigin ||
      m.apiBaseUrl !== config.apiBaseUrl
    ) {
      return {
        ok: false,
        code: 'CROSS_INSTANCE_ENDPOINT_MISMATCH',
        error: 'Core API metadata does not match this instance runtime configuration (possible cross-instance mismatch or partial domain transition).',
        recoveryRequired: true,
      };
    }
    if (m.versionState === 'intermediate_mismatch') {
      return {
        ok: false,
        code: 'CORE_INTERMEDIATE_MISMATCH',
        error: 'Core API reports an intermediate version mismatch between API and Dashboard components.',
        recoveryRequired: true,
      };
    }
    // Enforce strictly aligned Core API metadata before any production login/credential activity;
    // reject unverified_local, missing, or unknown version states fail-closed (no implicit bootstrap bypass).
    if (m.versionState !== 'aligned') {
      return {
        ok: false,
        code: 'INSTANCE_METADATA_UNVERIFIED',
        error: 'Core API instance metadata is unverified; aligned release and overlay proof is required before credentials.',
        recoveryRequired: true,
      };
    }
    const coreReleaseVersion = typeof m.coreReleaseVersion === 'string' ? m.coreReleaseVersion.trim() : '';
    const apiVersion = typeof m.apiVersion === 'string' ? m.apiVersion.trim() : '';
    const dashboardVersion = typeof m.dashboardVersion === 'string' ? m.dashboardVersion.trim() : '';
    const apiReleaseDigest = typeof m.apiReleaseDigest === 'string' ? m.apiReleaseDigest.trim() : '';
    if (!coreReleaseVersion || !apiVersion || !dashboardVersion || !SHA256_HEX_RE.test(apiReleaseDigest)) {
      return {
        ok: false,
        code: 'INSTANCE_METADATA_INCOMPLETE',
        error: 'Core API metadata is missing required Core/API/Dashboard version or API release digest proof.',
        recoveryRequired: true,
      };
    }
    if (
      typeof m.dashboardReleaseDigest !== 'string' ||
      !SHA256_HEX_RE.test(m.dashboardReleaseDigest) ||
      m.dashboardReleaseDigest !== config.dashboardReleaseDigest
    ) {
      return {
        ok: false,
        code: 'DASHBOARD_RELEASE_MISMATCH',
        error: 'Deployed Dashboard artifact digest is missing or does not match Core API observed Dashboard release.',
        recoveryRequired: true,
      };
    }
    if (
      typeof m.overlayConfigVersion !== 'number' ||
      !Number.isInteger(m.overlayConfigVersion) ||
      m.overlayConfigVersion < 1 ||
      m.overlayConfigVersion !== config.configVersion
    ) {
      return {
        ok: false,
        code: 'OVERLAY_VERSION_MISMATCH',
        error: 'Core API observed overlayConfigVersion is missing or does not match /webbios-config.json configVersion.',
        recoveryRequired: true,
      };
    }
    if (
      typeof m.overlayDigest !== 'string' ||
      !SHA256_HEX_RE.test(m.overlayDigest) ||
      m.overlayDigest !== config.overlayDigest
    ) {
      return {
        ok: false,
        code: 'OVERLAY_CONFIG_MISMATCH',
        error: 'Instance deployment overlay digest is missing or differs from Core API observed overlay receipt.',
        recoveryRequired: true,
      };
    }

    const metadata: RuntimeConfigMetadataSnapshot = Object.freeze({
      instanceId: config.instanceId,
      domainMode: config.domainMode,
      domainReadiness: m.domainReadiness === 'verified' || m.domainReadiness === 'failed' ? m.domainReadiness : 'pending',
      transportProfile: m.transportProfile === 'custom_domain' ? 'custom_domain' : 'basic_t2',
      coreReleaseVersion,
      apiVersion,
      apiReleaseDigest,
      dashboardVersion,
      dashboardReleaseDigest: m.dashboardReleaseDigest,
      overlayConfigVersion: m.overlayConfigVersion,
      overlayDigest: m.overlayDigest,
      versionState: 'aligned',
    });

    return { ok: true, config, metadata };
  } catch (err: unknown) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      code: aborted ? 'RUNTIME_CONFIG_TIMEOUT' : 'RUNTIME_CONFIG_NETWORK_ERROR',
      error: aborted
        ? 'Timed out while verifying instance runtime configuration.'
        : 'Unable to load instance runtime configuration.',
    };
  } finally {
    clearTimeout(timer);
  }
}

export function buildInstancePagesHeaders(apiOrigin: string): string {
  const safeOrigin = parseStrictOrigin(apiOrigin, false);
  if (!safeOrigin || safeOrigin.includes('*')) {
    throw new Error('apiOrigin must be a valid HTTPS origin without credentials, wildcards, path, or query');
  }
  return [
    `${RUNTIME_CONFIG_PATH}`,
    '  Cache-Control: no-store, must-revalidate',
    '  Pragma: no-cache',
    '  X-Content-Type-Options: nosniff',
    '',
    '/*',
    `  Content-Security-Policy: default-src 'self'; script-src 'self' ${safeOrigin}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' ${safeOrigin}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`,
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    '',
  ].join('\n');
}
