/**
 * Generic App Public Address Validation, Site Domain Eligibility & Reachability Probe.
 *
 * Security Invariants:
 * - General platform primitive: zero App-specific logic.
 * - Enforces single valid DNS label (`a-z 0-9 -`) directly under the site's verified custom domain.
 * - Refuses workers.dev, apex domain, wildcards, nested subdomains, Core/Executor hosts,
 *   all installed/known App hosts (`<slug>.<domain>`), and reserved infrastructure labels.
 * - Reachability probe is strictly separated from the attach operation: HTTPS to the exact
 *   address, `redirect: 'manual'`, short bounded timeout, response body is NEVER read or returned.
 */

export const RESERVED_PUBLIC_ADDRESS_LABELS = Object.freeze([
  'www',
  'admin',
  'api',
  'executor',
  'mail',
  'ftp',
  'autodiscover',
  'autoconfig',
  'ns1',
  'ns2',
] as const);

const RESERVED_PUBLIC_ADDRESS_LABEL_SET: ReadonlySet<string> = new Set(RESERVED_PUBLIC_ADDRESS_LABELS);
const SINGLE_DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const VALID_DOMAIN_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const SAFE_APP_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;

export const PUBLIC_ADDRESS_PREPARATION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
export const PUBLIC_ADDRESS_PROBE_TIMEOUT_MS = 5_000;

export type PublicAddressConflictKind = 'another_app' | 'another_worker' | 'dns_record';

export interface PublicAddressValidationOk {
  readonly ok: true;
  readonly label: string;
  readonly hostname: string;
  readonly siteDomain: string;
}

export interface PublicAddressValidationErr {
  readonly ok: false;
  readonly code: string;
  readonly error: string;
}

export function extractHostnameFromOrigin(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    return u.hostname.trim().toLowerCase().replace(/\.+$/, '') || null;
  } catch {
    const cleaned = raw.trim().toLowerCase().replace(/\.+$/, '');
    return VALID_DOMAIN_RE.test(cleaned) ? cleaned : null;
  }
}

export function normalizeSiteDomain(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  if (!cleaned || cleaned === 'workers.dev' || cleaned.endsWith('.workers.dev')) return null;
  if (!VALID_DOMAIN_RE.test(cleaned)) return null;
  return cleaned;
}

/**
 * Resolves the site's verified custom domain root from Core env bindings.
 * Returns `null` when the site is in `free_domain` (`workers.dev`) or unverified custom domain mode.
 */
export function resolveVerifiedSiteCustomDomain(env: {
  CORE_DOMAIN_MODE?: string;
  CORE_DOMAIN_READINESS?: string;
  GATEWAY_ALLOWED_ZONE_SUFFIX?: string;
  CORE_API_ORIGIN?: string;
  CORE_ADMIN_ORIGIN?: string;
}): string | null {
  const mode = (env.CORE_DOMAIN_MODE || 'free_domain').trim();
  const readiness = (env.CORE_DOMAIN_READINESS || 'pending').trim();
  if (mode !== 'custom_domain' || readiness !== 'verified') {
    return null;
  }
  const fromSuffix = normalizeSiteDomain(env.GATEWAY_ALLOWED_ZONE_SUFFIX);
  if (fromSuffix) return fromSuffix;

  const apiHost = extractHostnameFromOrigin(env.CORE_API_ORIGIN);
  if (apiHost) {
    const parts = apiHost.split('.');
    if (parts.length >= 3) {
      const parent = normalizeSiteDomain(parts.slice(1).join('.'));
      if (parent) return parent;
    }
  }
  const adminHost = extractHostnameFromOrigin(env.CORE_ADMIN_ORIGIN);
  if (adminHost) {
    const parts = adminHost.split('.');
    if (parts.length >= 3) {
      const parent = normalizeSiteDomain(parts.slice(1).join('.'));
      if (parent) return parent;
    }
  }
  return null;
}

export function isValidPublicAddressSuggestedLabel(raw: string): boolean {
  if (typeof raw !== 'string') return false;
  const label = raw.trim().toLowerCase();
  if (!label || label.startsWith('_') || label.includes('.') || label.includes('*')) return false;
  if (!SINGLE_DNS_LABEL_RE.test(label)) return false;
  if (RESERVED_PUBLIC_ADDRESS_LABEL_SET.has(label)) return false;
  return true;
}

export function validateAppPublicAddress(params: {
  readonly candidateLabel?: string | null;
  readonly candidateHostname?: string | null;
  readonly siteDomain: string | null | undefined;
  readonly forbiddenHosts?: readonly (string | null | undefined)[];
  readonly knownAppSlugs?: readonly string[];
}): PublicAddressValidationOk | PublicAddressValidationErr {
  const siteDomain = normalizeSiteDomain(params.siteDomain);
  if (!siteDomain) {
    return {
      ok: false,
      code: 'CUSTOM_DOMAIN_REQUIRED',
      error: 'A verified custom domain is required to set up a public address.',
    };
  }

  let label = '';
  if (typeof params.candidateLabel === 'string' && params.candidateLabel.trim().length > 0) {
    label = params.candidateLabel.trim().toLowerCase();
  } else if (typeof params.candidateHostname === 'string' && params.candidateHostname.trim().length > 0) {
    const rawHost = params.candidateHostname.trim().toLowerCase().replace(/\.+$/, '');
    if (rawHost === siteDomain) {
      return {
        ok: false,
        code: 'PUBLIC_ADDRESS_APEX_FORBIDDEN',
        error: 'The root domain cannot be used as an App public address.',
      };
    }
    if (rawHost.includes('*')) {
      return {
        ok: false,
        code: 'PUBLIC_ADDRESS_WILDCARD_FORBIDDEN',
        error: 'Wildcard addresses are not allowed.',
      };
    }
    const suffix = `.${siteDomain}`;
    if (!rawHost.endsWith(suffix)) {
      return {
        ok: false,
        code: 'PUBLIC_ADDRESS_DOMAIN_MISMATCH',
        error: `Public address must be directly under ${siteDomain}.`,
      };
    }
    label = rawHost.slice(0, -suffix.length);
  } else {
    return {
      ok: false,
      code: 'PUBLIC_ADDRESS_LABEL_REQUIRED',
      error: 'A subdomain label is required.',
    };
  }

  if (label.includes('*')) {
    return {
      ok: false,
      code: 'PUBLIC_ADDRESS_WILDCARD_FORBIDDEN',
      error: 'Wildcard labels are not allowed.',
    };
  }
  if (label.startsWith('_')) {
    return {
      ok: false,
      code: 'PUBLIC_ADDRESS_RESERVED_LABEL',
      error: 'Labels starting with "_" are reserved.',
    };
  }
  if (label.includes('.')) {
    return {
      ok: false,
      code: 'PUBLIC_ADDRESS_NESTED_SUBDOMAIN_FORBIDDEN',
      error: 'Only one label directly under the site domain is allowed.',
    };
  }
  if (!SINGLE_DNS_LABEL_RE.test(label)) {
    return {
      ok: false,
      code: 'PUBLIC_ADDRESS_INVALID_LABEL',
      error: 'Label must contain only lowercase letters (a-z), digits (0-9), and hyphens (-).',
    };
  }
  if (RESERVED_PUBLIC_ADDRESS_LABEL_SET.has(label)) {
    return {
      ok: false,
      code: 'PUBLIC_ADDRESS_RESERVED_LABEL',
      error: `The label "${label}" is reserved.`,
    };
  }

  const hostname = `${label}.${siteDomain}`;
  if (hostname.length > 253) {
    return {
      ok: false,
      code: 'PUBLIC_ADDRESS_TOO_LONG',
      error: 'Hostname exceeds maximum DNS length.',
    };
  }

  if (params.candidateHostname) {
    const normalizedInput = params.candidateHostname.trim().toLowerCase().replace(/\.+$/, '');
    if (normalizedInput !== hostname) {
      return {
        ok: false,
        code: 'PUBLIC_ADDRESS_HOSTNAME_MISMATCH',
        error: `Hostname "${normalizedInput}" does not match "${hostname}".`,
      };
    }
  }

  const forbidden = new Set<string>();
  for (const h of params.forbiddenHosts ?? []) {
    const extracted = extractHostnameFromOrigin(h);
    if (extracted) forbidden.add(extracted);
  }
  for (const slug of params.knownAppSlugs ?? []) {
    const s = slug.trim().toLowerCase();
    if (SAFE_APP_SLUG_RE.test(s)) {
      forbidden.add(`${s}.${siteDomain}`);
    }
  }

  if (forbidden.has(hostname)) {
    return {
      ok: false,
      code: 'PUBLIC_ADDRESS_HOST_RESERVED',
      error: `The address "${hostname}" is reserved by WebbiOS or another App.`,
    };
  }

  return {
    ok: true,
    label,
    hostname,
    siteDomain,
  };
}

export interface PublicAddressProbeResult {
  readonly reachable: boolean;
  readonly httpStatus: number | null;
  readonly reasonCode: string | null;
  readonly checkedAt: string;
}

/**
 * Separate HTTPS reachability probe for an attached App public address:
 * - Connects via HTTPS to `https://${hostname}/`
 * - `redirect: 'manual'` (NEVER follows redirects)
 * - Short bounded timeout (default 5s)
 * - Response body is NEVER read, logged, or returned
 */
export async function probePublicAddressReachability(params: {
  readonly hostname: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly nowIso?: () => string;
}): Promise<PublicAddressProbeResult> {
  const checkedAt = (params.nowIso ?? (() => new Date().toISOString()))();
  const cleanHost = params.hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (!VALID_DOMAIN_RE.test(cleanHost) || cleanHost.endsWith('.workers.dev')) {
    return {
      reachable: false,
      httpStatus: null,
      reasonCode: 'INVALID_HOSTNAME',
      checkedAt,
    };
  }

  const fetchFn = params.fetchImpl ?? fetch;
  const timeoutMs = Math.min(8_000, Math.max(500, params.timeoutMs ?? PUBLIC_ADDRESS_PROBE_TIMEOUT_MS));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`https://${cleanHost}/`, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
    });
    // Explicitly cancel/ignore body stream — response body is NEVER read or shown
    try {
      await res.body?.cancel();
    } catch {
      // ignore stream cancel errors
    }
    const status = res.status;
    // Any non-5xx HTTP status over HTTPS proves DNS + TLS certificate + Worker routing are active
    if (status >= 200 && status < 500) {
      return {
        reachable: true,
        httpStatus: status,
        reasonCode: null,
        checkedAt,
      };
    }
    return {
      reachable: false,
      httpStatus: status,
      reasonCode: status === 525 || status === 526 || status === 530 ? 'TLS_OR_DNS_PREPARING' : `HTTP_${status}`,
      checkedAt,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      reachable: false,
      httpStatus: null,
      reasonCode: isAbort ? 'PROBE_TIMEOUT' : 'TLS_OR_DNS_PREPARING',
      checkedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}
