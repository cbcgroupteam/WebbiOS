/**
 * Fail-Closed App Manifest (Layer 1) & Signed Release Descriptor (Layer 2A) Validator.
 *
 * Security invariants:
 * - Layer 1 app.manifest.json declares intent only (12 groups): forbids physical IDs, secrets,
 *   arbitrary shell hooks, and untrusted origin_host / workerUrl routing targets.
 * - Layer 2A Signed Release Descriptor is immutable per (artifactType, slug, version), carries
 *   ES256 publisher signature, SHA-256 digests, and Frontend Asset Integrity Manifest, and MUST NOT
 *   contain a mutable channel field (channel promotion lives in Layer 2B).
 */

import { isValidPublicAddressSuggestedLabel } from './public-address';
import {
  Es256PublicJwk,
  importEs256PublicKey,
  signEs256CompactJwt,
  parseCompactJwtUnverified,
  verifyEs256Signature,
} from './delegation-jwt';

export const RELEASE_DESCRIPTOR_TYP = 'wb-release-descriptor+jwt';
export const MANIFEST_SCHEMA_V1 = '1.0.0' as const;
export const MANIFEST_SCHEMA_V2 = '2.0.0' as const;

export const GATEWAY_ADMIN_HTTP_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type GatewayAdminHttpMethod = (typeof GATEWAY_ADMIN_HTTP_METHODS)[number];

export const GATEWAY_PUBLIC_HTTP_METHODS = ['GET', 'HEAD', 'POST'] as const;
export type GatewayPublicHttpMethod = (typeof GATEWAY_PUBLIC_HTTP_METHODS)[number];

export const ALLOWED_APP_ICON_TOKENS = [
  'box',
  'boxes',
  'users',
  'wrench',
  'layers',
  'package',
  'briefcase',
  'globe',
  'file-text',
  'message-square',
  'sparkles',
  'shopping-cart',
  'clipboard-list',
  'calendar',
  'book-open',
  'cpu',
  'database',
  'shield',
] as const;
export type AllowedAppIconToken = (typeof ALLOWED_APP_ICON_TOKENS)[number];
const ALLOWED_APP_ICON_TOKEN_SET = new Set<string>(ALLOWED_APP_ICON_TOKENS);
export const APP_ICON_BG_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const LOCALE_KEY_RE = /^[a-z]{2}(?:-[A-Z]{2})?$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
export const FIRST_PARTY_DEVELOPER_DISPLAY_NAME = 'WebbiOS Team';

export const BROKER_AUTH_MODES = ['service_only', 'user_delegated'] as const;
export type BrokerAuthMode = (typeof BROKER_AUTH_MODES)[number];

export const RESERVED_APP_SLUGS = new Set([
  'core',
  'system',
  'admin',
  'public',
  'broker',
  'gateway',
]);

const ADMIN_METHOD_SET = new Set<string>(GATEWAY_ADMIN_HTTP_METHODS);
const PUBLIC_METHOD_SET = new Set<string>(GATEWAY_PUBLIC_HTTP_METHODS);
const BROKER_AUTH_MODE_SET = new Set<string>(BROKER_AUTH_MODES);

const SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const SCOPE_TOKEN_RE = /^[a-z][a-z0-9-]{1,31}\.[a-z0-9._-]{1,96}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const HEX32_ID_RE = /\b[0-9a-f]{32}\b/i;
const CONTROL_OR_WHITESPACE_RE = /[\s\u0000-\u001f\u007f]/;
const ENCODED_PATH_AMBIGUITY_RE = /%(?:2f|5c|2e|00)/i;
const LITERAL_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const PARAM_SEGMENT_RE = /^:([a-zA-Z][a-zA-Z0-9_]{0,31})$/;

const FORBIDDEN_MANIFEST_KEYS = new Set([
  'accountId',
  'account_id',
  'zoneId',
  'zone_id',
  'databaseId',
  'database_id',
  'd1DatabaseId',
  'kvNamespaceId',
  'workerUrl',
  'worker_url',
  'originHost',
  'origin_host',
  'secret',
  'secrets',
  'apiToken',
  'api_token',
  'jwtSecret',
  'postinstall',
  'preinstall',
  'shellHook',
  'shell_hook',
  'channel',
]);

export interface AppManifestV1 {
  schemaVersion: '1.0.0';
  identity: {
    slug: string;
    name: string;
    version: string;
    publisher: string;
    license: string;
  };
  compatibility: {
    core: string;
    sdk: string;
    ui: string;
    minInfraProfile: 'free' | 'standard' | 'scale';
  };
  dependencies: {
    required: Array<{ slug: string; contractId: string; versionRange: string }>;
    optional: Array<{ slug: string; contractId: string; versionRange: string }>;
  };
  frontend?: {
    mode?: 'single-bundle-sri';
    entryAssetPath?: string;
    publicEntryPath?: string;
    contractVersion?: string;
    remoteName?: string;
    entryFile?: string;
    exposes?: Record<string, string>;
    routes?: string[];
    shared?: Record<string, string>;
  };
  backend?: {
    workerEntry: string;
    transportCapabilities: Array<'https-custom-domain' | 'workers-dev-account-bound' | 'service-binding' | 'wfp-dispatch'>;
    readinessPath: string;
    routes: {
      public: Array<{ method: string; path: string }>;
      admin: Array<{ method: string; path: string }>;
    };
  };
  permissions: Array<{ slug: string; description: string }>;
  capabilities: string[];
  menus: Array<{
    id: string;
    labelKey: string;
    route: string;
    icon: string;
    permissionSlug: string;
    translations?: Record<string, string>;
  }>;
  resources: {
    d1?: { logicalName: string; required: boolean } | null;
    r2: Array<{ logicalName: string; access: 'public' | 'private' }>;
    kv: Array<{ logicalName: string }>;
    queues: Array<{ logicalName: string }>;
    ai?: { binding: 'AI'; required: boolean } | null;
  };
  migrations: {
    engine: 'd1-sqlite';
    ordered: Array<{ id: string; path: string }>;
  };
  lifecycle: {
    readinessPath: string;
    readinessTimeoutMs: number;
    disablePolicy: 'block-traffic';
    uninstallDataPolicy: 'retain';
  };
  exports: Array<{
    contractId: string;
    version: string;
    routePrefix: string;
    schemaRef: string;
  }>;
}

export interface DelegatedBrokerGrantV2 {
  target: string;
  method: GatewayAdminHttpMethod;
  path: string;
  scopes: string[];
}

export type GatewayAdminResponseMode = 'buffered' | 'stream-sse';

export interface ManifestRoutePolicyV2 {
  method: GatewayAdminHttpMethod;
  path: string;
  requiredScopes: string[];
  responseMode?: GatewayAdminResponseMode;
  ownerOnly?: boolean;
  delegatedBrokerGrants?: DelegatedBrokerGrantV2[];
}

export interface ManifestPublicRoutePolicyV2 {
  method: GatewayPublicHttpMethod;
  path: string;
  requiredScopes: string[];
}

export interface ManifestBrokerRoutePolicyV2 {
  method: GatewayAdminHttpMethod;
  path: string;
  requiredScopes: string[];
  authModes: BrokerAuthMode[];
}

export interface ManifestRoutesAllowlistV2 {
  public: ManifestPublicRoutePolicyV2[];
  admin: ManifestRoutePolicyV2[];
  broker?: ManifestBrokerRoutePolicyV2[];
}

export interface ManifestDependencyV2 {
  slug: string;
  contractId: string;
  versionRange: string;
  serviceScopes?: string[];
}

export type AppIdentityMetadataV2 = AppManifestV1['identity'] & {
  developerName?: string;
  icon?: string;
  iconBgColor?: string;
  description?: string;
  descriptions?: Record<string, string>;
};

export interface AppPresentationMetadata {
  name?: string;
  publisher?: string;
  developerName?: string;
  icon?: string;
  iconBgColor?: string;
  description?: string;
  descriptions?: Record<string, string>;
}

/**
 * Extracts strictly sanitized customer-facing presentation metadata from a verified
 * application manifest. Preserves `identity.publisher` as the security trust classification
 * and never lets self-declared `developerName` override or weaken publisher trust.
 */
export function extractVerifiedAppPresentationMetadata(
  manifest: unknown,
  fallback?: { name?: string; publisher?: string; description?: string }
): AppPresentationMetadata {
  const m = manifest && typeof manifest === 'object' && !Array.isArray(manifest)
    ? (manifest as { identity?: Record<string, unknown> })
    : null;
  const id = m?.identity && typeof m.identity === 'object' && !Array.isArray(m.identity)
    ? m.identity
    : null;

  const rawName = typeof id?.name === 'string' && id.name.trim() && !CONTROL_CHAR_RE.test(id.name)
    ? id.name.trim().slice(0, 120)
    : typeof fallback?.name === 'string' && fallback.name.trim()
      ? fallback.name.trim().slice(0, 120)
      : undefined;

  const rawPublisher = typeof id?.publisher === 'string' && id.publisher.trim() && !CONTROL_CHAR_RE.test(id.publisher)
    ? id.publisher.trim().slice(0, 100)
    : typeof fallback?.publisher === 'string' && fallback.publisher.trim()
      ? fallback.publisher.trim().slice(0, 100)
      : undefined;

  let developerName: string | undefined;
  if (
    typeof id?.developerName === 'string' &&
    id.developerName.trim() &&
    id.developerName.trim().length <= 100 &&
    !CONTROL_CHAR_RE.test(id.developerName)
  ) {
    developerName = id.developerName.trim();
  } else if (rawPublisher === 'first-party') {
    developerName = FIRST_PARTY_DEVELOPER_DISPLAY_NAME;
  } else if (rawPublisher && rawPublisher !== 'unknown') {
    developerName = rawPublisher;
  }

  let icon: string | undefined;
  if (typeof id?.icon === 'string') {
    const cleanIcon = id.icon.trim().toLowerCase();
    if (ALLOWED_APP_ICON_TOKEN_SET.has(cleanIcon)) {
      icon = cleanIcon;
    }
  }

  let iconBgColor: string | undefined;
  if (typeof id?.iconBgColor === 'string') {
    const cleanColor = id.iconBgColor.trim();
    if (APP_ICON_BG_COLOR_RE.test(cleanColor)) {
      iconBgColor = cleanColor.toUpperCase();
    }
  }

  let description: string | undefined;
  if (
    typeof id?.description === 'string' &&
    id.description.trim() &&
    id.description.trim().length <= 280 &&
    !CONTROL_CHAR_RE.test(id.description)
  ) {
    description = id.description.trim();
  } else if (typeof fallback?.description === 'string' && fallback.description.trim()) {
    description = fallback.description.trim().slice(0, 280);
  }

  let descriptions: Record<string, string> | undefined;
  if (id?.descriptions && typeof id.descriptions === 'object' && !Array.isArray(id.descriptions)) {
    const sanitized: Record<string, string> = {};
    for (const [k, v] of Object.entries(id.descriptions as Record<string, unknown>).slice(0, 12)) {
      if (
        LOCALE_KEY_RE.test(k) &&
        typeof v === 'string' &&
        v.trim() &&
        v.trim().length <= 280 &&
        !CONTROL_CHAR_RE.test(v)
      ) {
        sanitized[k] = v.trim();
      }
    }
    if (Object.keys(sanitized).length > 0) {
      descriptions = sanitized;
      if (!description && sanitized.en) {
        description = sanitized.en;
      }
    }
  }

  return {
    ...(rawName ? { name: rawName } : {}),
    ...(rawPublisher ? { publisher: rawPublisher } : {}),
    ...(developerName ? { developerName } : {}),
    ...(icon ? { icon } : {}),
    ...(iconBgColor ? { iconBgColor } : {}),
    ...(description ? { description } : {}),
    ...(descriptions ? { descriptions } : {}),
  };
}

export interface AppPublicAddressDeclaration {
  suggestedLabel: string;
  purpose: {
    vi: string;
    en: string;
  };
}

export interface AppManifestV2 {
  schemaVersion: '2.0.0';
  identity: AppIdentityMetadataV2;
  compatibility: AppManifestV1['compatibility'];
  dependencies: {
    required: ManifestDependencyV2[];
    optional: ManifestDependencyV2[];
  };
  frontend?: AppManifestV1['frontend'];
  backend?: {
    workerEntry: string;
    transportCapabilities: Array<'https-custom-domain' | 'workers-dev-account-bound' | 'service-binding' | 'wfp-dispatch'>;
    readinessPath: string;
    routes: ManifestRoutesAllowlistV2;
  };
  permissions: AppManifestV1['permissions'];
  capabilities: AppManifestV1['capabilities'];
  menus: AppManifestV1['menus'];
  resources: AppManifestV1['resources'];
  migrations: AppManifestV1['migrations'];
  lifecycle: AppManifestV1['lifecycle'];
  exports: AppManifestV1['exports'];
  publicAddress?: AppPublicAddressDeclaration;
}

export type ParsedRoutePatternSegment =
  | { kind: 'literal'; value: string }
  | { kind: 'param'; name: string }
  | { kind: 'wildcard' };

export interface ReleaseDescriptorPayload {
  schemaVersion: '1.0.0';
  releaseId: string;
  artifactType: 'core' | 'app' | 'theme';
  slug: string;
  version: string;
  bundleSha256: string;
  migrationsDigests: Array<{ id: string; sha256: string }>;
  assetIntegrityManifest: Record<string, string>;
  issuedAt: number;
  publisher: string;
}

function scanForForbiddenFields(value: unknown, pathPrefix: string, errors: string[]): void {
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (HEX32_ID_RE.test(value)) {
      errors.push(`Forbidden physical 32-hex identifier detected at ${pathPrefix}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => scanForForbiddenFields(item, `${pathPrefix}[${idx}]`, errors));
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_MANIFEST_KEYS.has(k)) {
        errors.push(`Forbidden manifest field "${k}" at ${pathPrefix}`);
      }
      scanForForbiddenFields(v, `${pathPrefix}.${k}`, errors);
    }
  }
}

export function validateAppManifestV1(
  input: unknown
): { ok: true; manifest: AppManifestV1 } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['Manifest must be a JSON object'] };
  }

  scanForForbiddenFields(input, '$', errors);
  const m = input as Record<string, any>;

  if (m.schemaVersion !== '1.0.0') {
    errors.push('Unsupported or missing schemaVersion (expected "1.0.0")');
  }

  const slug = m.identity?.slug;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || RESERVED_APP_SLUGS.has(slug)) {
    errors.push('identity.slug must match ^[a-z][a-z0-9-]{1,31}$ and must not be a reserved platform slug');
  }
  if (typeof m.identity?.name !== 'string' || !m.identity.name.trim()) {
    errors.push('identity.name is required');
  }
  if (typeof m.identity?.version !== 'string' || !SEMVER_RE.test(m.identity.version)) {
    errors.push('identity.version must be valid SemVer 2.0.0');
  }
  if (typeof m.identity?.publisher !== 'string' || !m.identity.publisher.trim()) {
    errors.push('identity.publisher is required');
  }

  const profile = m.compatibility?.minInfraProfile;
  if (profile !== 'free' && profile !== 'standard' && profile !== 'scale') {
    errors.push('compatibility.minInfraProfile must be "free", "standard", or "scale"');
  }
  if (!m.compatibility?.core || !m.compatibility?.sdk || !m.compatibility?.ui) {
    errors.push('compatibility must declare core, sdk, and ui SemVer ranges');
  }

  const declaredDependencySlugs = new Set<string>();
  if (!m.dependencies || !Array.isArray(m.dependencies.required) || !Array.isArray(m.dependencies.optional)) {
    errors.push('dependencies.required and dependencies.optional must be arrays');
  } else {
    for (const dep of [...m.dependencies.required, ...m.dependencies.optional]) {
      if (
        !dep ||
        typeof dep.slug !== 'string' ||
        !SLUG_RE.test(dep.slug) ||
        (dep.slug !== 'core' && RESERVED_APP_SLUGS.has(dep.slug)) ||
        !dep.contractId ||
        !dep.versionRange
      ) {
        errors.push('Each dependency must declare valid slug, contractId, and versionRange');
        continue;
      }
      declaredDependencySlugs.add(dep.slug);
      if (dep.serviceScopes !== undefined) {
        if (!Array.isArray(dep.serviceScopes) || dep.serviceScopes.length === 0) {
          errors.push(`Dependency "${dep.slug}" serviceScopes must be a non-empty array when present`);
        } else {
          for (const s of dep.serviceScopes) {
            if (typeof s !== 'string' || !SCOPE_TOKEN_RE.test(s) || s.includes('*') || !s.startsWith(`${dep.slug}.`)) {
              errors.push(`Dependency "${dep.slug}" contains invalid, wildcard, or foreign serviceScope "${String(s)}"`);
            }
          }
        }
      }
    }
  }

  if (!Array.isArray(m.permissions)) {
    errors.push('permissions must be an array');
  } else if (typeof slug === 'string' && SLUG_RE.test(slug)) {
    for (const p of m.permissions) {
      if (!p || typeof p.slug !== 'string' || !p.slug.startsWith(`${slug}.`) || p.slug.includes('*')) {
        errors.push(`Permission "${String(p?.slug)}" must be namespaced under "${slug}." without wildcards`);
      }
    }
  }

  if (!Array.isArray(m.capabilities)) {
    errors.push('capabilities must be an array');
  }
  if (!Array.isArray(m.menus)) {
    errors.push('menus must be an array');
  }
  if (!m.resources || typeof m.resources !== 'object' || Array.isArray(m.resources)) {
    errors.push('resources object is required');
  } else {
    const rawAi = (m.resources as Record<string, unknown>).ai;
    if (rawAi !== undefined && rawAi !== null) {
      if (typeof rawAi !== 'object' || Array.isArray(rawAi)) {
        errors.push('resources.ai must be an object or null when declared');
      } else {
        const aiObj = rawAi as Record<string, unknown>;
        const aiKeys = Object.keys(aiObj);
        const allowedAiKeys = new Set(['binding', 'required']);
        for (const k of aiKeys) {
          if (!allowedAiKeys.has(k)) {
            errors.push(`resources.ai contains unsupported property "${k}"`);
          }
        }
        if (aiObj.binding !== 'AI') {
          errors.push('resources.ai.binding must equal "AI"');
        }
        if (typeof aiObj.required !== 'boolean') {
          errors.push('resources.ai.required must be a boolean');
        }
      }
    }
  }
  if (!m.migrations || m.migrations.engine !== 'd1-sqlite' || !Array.isArray(m.migrations.ordered)) {
    errors.push('migrations must declare engine "d1-sqlite" and ordered array');
  }

  if (!m.lifecycle || m.lifecycle.uninstallDataPolicy !== 'retain' || m.lifecycle.disablePolicy !== 'block-traffic') {
    errors.push('lifecycle must declare disablePolicy="block-traffic" and uninstallDataPolicy="retain"');
  }
  if (typeof m.lifecycle?.readinessPath !== 'string' || !m.lifecycle.readinessPath.startsWith('/')) {
    errors.push('lifecycle.readinessPath must start with "/"');
  }
  if (!Array.isArray(m.exports)) {
    errors.push('exports must be an array');
  }

  if (m.publicAddress !== undefined && m.publicAddress !== null) {
    if (typeof m.publicAddress !== 'object' || Array.isArray(m.publicAddress)) {
      errors.push('publicAddress must be an object when declared');
    } else {
      const pa = m.publicAddress as Record<string, unknown>;
      const allowedPaKeys = new Set(['suggestedLabel', 'purpose']);
      for (const k of Object.keys(pa)) {
        if (!allowedPaKeys.has(k)) {
          errors.push(`publicAddress contains unsupported property "${k}"`);
        }
      }
      if (typeof pa.suggestedLabel !== 'string' || !isValidPublicAddressSuggestedLabel(pa.suggestedLabel)) {
        errors.push('publicAddress.suggestedLabel must be a valid non-reserved single DNS label (a-z, 0-9, -)');
      }
      if (!pa.purpose || typeof pa.purpose !== 'object' || Array.isArray(pa.purpose)) {
        errors.push('publicAddress.purpose must be an object with "vi" and "en" plain text sentences');
      } else {
        const purpose = pa.purpose as Record<string, unknown>;
        for (const k of Object.keys(purpose)) {
          if (k !== 'vi' && k !== 'en') {
            errors.push(`publicAddress.purpose contains unsupported locale "${k}" (allowed: vi, en)`);
          }
        }
        for (const lang of ['vi', 'en'] as const) {
          const text = purpose[lang];
          if (
            typeof text !== 'string' ||
            !text.trim() ||
            text.trim().length > 240 ||
            /[\u0000-\u001f\u007f<>]/.test(text)
          ) {
            errors.push(`publicAddress.purpose.${lang} must be a plain non-empty sentence (<= 240 chars, no HTML/control chars)`);
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, manifest: m as AppManifestV1 };
}

/**
 * Unified canonical route pattern grammar shared across Manifest v2.0.0 validator,
 * Gateway route matcher, and forwarding layer.
 */
export function parseCanonicalRoutePattern(
  rawPath: unknown
):
  | { ok: true; canonicalPath: string; segments: readonly ParsedRoutePatternSegment[] }
  | { ok: false; code: string; error: string } {
  if (typeof rawPath !== 'string' || !rawPath) {
    return { ok: false, code: 'INVALID_ROUTE_PATH', error: 'Route path must be a non-empty string' };
  }
  if (CONTROL_OR_WHITESPACE_RE.test(rawPath)) {
    return { ok: false, code: 'INVALID_ROUTE_PATH', error: 'Route path must not contain whitespace or control characters' };
  }
  if (rawPath.includes('?') || rawPath.includes('#') || rawPath.includes('\\')) {
    return { ok: false, code: 'AMBIGUOUS_ROUTE_PATH', error: 'Route path must not contain query, fragment, or backslash' };
  }
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) {
    return { ok: false, code: 'INVALID_ROUTE_PATH', error: 'Route path must start with a single "/"' };
  }
  if (rawPath.includes('//') || ENCODED_PATH_AMBIGUITY_RE.test(rawPath)) {
    return { ok: false, code: 'AMBIGUOUS_ROUTE_PATH', error: 'Route path contains double slashes or encoded delimiters/dots' };
  }
  if (rawPath.length > 1 && rawPath.endsWith('/')) {
    return { ok: false, code: 'AMBIGUOUS_ROUTE_PATH', error: 'Route path must not have a trailing slash (except "/")' };
  }

  if (rawPath === '/') {
    return { ok: true, canonicalPath: '/', segments: Object.freeze([]) };
  }

  const rawSegments = rawPath.slice(1).split('/');
  const segments: ParsedRoutePatternSegment[] = [];
  const seenParams = new Set<string>();

  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (!seg || seg === '.' || seg === '..') {
      return { ok: false, code: 'AMBIGUOUS_ROUTE_PATH', error: `Route path contains forbidden segment "${seg}"` };
    }
    if (seg === '*') {
      if (i !== rawSegments.length - 1) {
        return { ok: false, code: 'AMBIGUOUS_ROUTE_PATH', error: 'Wildcard "*" is permitted only as the final path segment' };
      }
      segments.push({ kind: 'wildcard' });
      continue;
    }
    if (seg.includes('*')) {
      return { ok: false, code: 'AMBIGUOUS_ROUTE_PATH', error: `Partial wildcard segment "${seg}" is forbidden` };
    }
    if (seg.startsWith(':')) {
      const m = PARAM_SEGMENT_RE.exec(seg);
      if (!m) {
        return { ok: false, code: 'INVALID_ROUTE_PATH', error: `Invalid route parameter segment "${seg}"` };
      }
      const paramName = m[1];
      if (seenParams.has(paramName)) {
        return { ok: false, code: 'AMBIGUOUS_ROUTE_PATH', error: `Duplicate route parameter ":${paramName}" in path` };
      }
      seenParams.add(paramName);
      segments.push({ kind: 'param', name: paramName });
      continue;
    }
    if (seg.includes(':') || !LITERAL_SEGMENT_RE.test(seg)) {
      return { ok: false, code: 'INVALID_ROUTE_PATH', error: `Invalid literal path segment "${seg}"` };
    }
    segments.push({ kind: 'literal', value: seg });
  }

  return { ok: true, canonicalPath: rawPath, segments: Object.freeze(segments) };
}

/**
 * Deterministic overlap detection between two canonical route patterns of the same (group, method).
 * Returns true iff there exists at least one concrete pathname matched by both patterns.
 * Terminal wildcard `/*` matches one or more concrete segments (so `/v1/items` and `/v1/items/*` are disjoint).
 */
export function routePatternsOverlap(
  a: readonly ParsedRoutePatternSegment[],
  b: readonly ParsedRoutePatternSegment[]
): boolean {
  const maxLen = Math.max(a.length, b.length);
  for (let i = 0; i <= maxLen; i++) {
    const segA = i < a.length ? a[i] : undefined;
    const segB = i < b.length ? b[i] : undefined;

    if (!segA && !segB) {
      return true;
    }
    if (segA?.kind === 'wildcard') {
      return i < b.length;
    }
    if (segB?.kind === 'wildcard') {
      return i < a.length;
    }
    if (!segA || !segB) {
      return false;
    }
    if (segA.kind === 'literal' && segB.kind === 'literal' && segA.value !== segB.value) {
      return false;
    }
  }
  return true;
}

export function validateRoutesAllowlistV2(
  routesInput: unknown,
  opts: {
    slug: string;
    declaredPermissions: ReadonlySet<string>;
    declaredDependencySlugs?: ReadonlySet<string>;
    hasBrokerCapability?: boolean;
  }
): { ok: true; routes: ManifestRoutesAllowlistV2 } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!SLUG_RE.test(opts.slug) || RESERVED_APP_SLUGS.has(opts.slug)) {
    return { ok: false, errors: [`Invalid or reserved app slug "${opts.slug}"`] };
  }
  if (!routesInput || typeof routesInput !== 'object' || Array.isArray(routesInput)) {
    return { ok: false, errors: ['routes allowlist must be an object with "public" and "admin" arrays'] };
  }

  const raw = routesInput as Record<string, unknown>;
  if (!Array.isArray(raw.public) || !Array.isArray(raw.admin)) {
    return { ok: false, errors: ['routes.public and routes.admin must both be arrays'] };
  }
  if (raw.broker !== undefined && !Array.isArray(raw.broker)) {
    return { ok: false, errors: ['routes.broker must be an array when present'] };
  }

  const validateDelegatedGrants = (
    rawGrants: unknown,
    label: string
  ): DelegatedBrokerGrantV2[] | undefined => {
    if (rawGrants === undefined) return undefined;
    if (!Array.isArray(rawGrants) || rawGrants.length === 0) {
      errors.push(`${label}.delegatedBrokerGrants must be a non-empty array when present`);
      return undefined;
    }
    if (rawGrants.length > 1) {
      errors.push(`${label}.delegatedBrokerGrants supports at most 1 explicit grant per route in v2.0.0 DRAFT`);
      return undefined;
    }
    if (opts.hasBrokerCapability === false) {
      errors.push(`${label}.delegatedBrokerGrants requires "inter-app.broker" in manifest.capabilities`);
      return undefined;
    }

    const grants: DelegatedBrokerGrantV2[] = [];
    rawGrants.forEach((g, idx) => {
      const gLabel = `${label}.delegatedBrokerGrants[${idx}]`;
      if (!g || typeof g !== 'object' || Array.isArray(g)) {
        errors.push(`${gLabel} must be an object`);
        return;
      }
      const rec = g as Record<string, unknown>;
      const target = rec.target;
      if (
        typeof target !== 'string' ||
        !SLUG_RE.test(target) ||
        target === opts.slug ||
        (target !== 'core' && RESERVED_APP_SLUGS.has(target))
      ) {
        errors.push(`${gLabel}.target "${String(target)}" must be "core" or a valid non-self target app slug`);
        return;
      }
      if (opts.declaredDependencySlugs && !opts.declaredDependencySlugs.has(target)) {
        errors.push(`${gLabel}.target "${target}" is not declared in manifest.dependencies`);
        return;
      }

      const rawMethod = rec.method;
      if (typeof rawMethod !== 'string' || rawMethod === '*' || !ADMIN_METHOD_SET.has(rawMethod)) {
        errors.push(`${gLabel}.method "${String(rawMethod)}" must be an explicit uppercase HTTP method`);
        return;
      }
      const pathRes = parseCanonicalRoutePattern(rec.path);
      if (!pathRes.ok) {
        errors.push(`${gLabel}.path: ${(pathRes as { ok: false; error: string }).error}`);
        return;
      }
      const canonicalGrantPath = (pathRes as { ok: true; canonicalPath: string }).canonicalPath;

      if (!Array.isArray(rec.scopes) || rec.scopes.length === 0) {
        errors.push(`${gLabel}.scopes must be a non-empty array of explicit target scopes`);
        return;
      }
      const scopes: string[] = [];
      for (const s of rec.scopes) {
        if (typeof s !== 'string' || !SCOPE_TOKEN_RE.test(s) || s.includes('*') || !s.startsWith(`${target}.`)) {
          errors.push(`${gLabel}.scopes contains invalid, wildcard, or foreign scope "${String(s)}" for target "${target}"`);
          continue;
        }
        if (!scopes.includes(s)) {
          scopes.push(s);
        }
      }
      if (scopes.length === 0) return;

      grants.push({
        target,
        method: rawMethod as GatewayAdminHttpMethod,
        path: canonicalGrantPath,
        scopes,
      });
    });

    return grants;
  };

  const validateGroup = <M extends string>(
    groupName: 'public' | 'admin' | 'broker',
    entries: unknown[],
    allowedMethods: ReadonlySet<string>
  ): Array<{
    method: M;
    path: string;
    requiredScopes: string[];
    authModes?: BrokerAuthMode[];
    delegatedBrokerGrants?: DelegatedBrokerGrantV2[];
  }> => {
    const normalized: Array<{
      method: M;
      path: string;
      requiredScopes: string[];
      responseMode?: GatewayAdminResponseMode;
      ownerOnly?: boolean;
      authModes?: BrokerAuthMode[];
      delegatedBrokerGrants?: DelegatedBrokerGrantV2[];
    }> = [];
    const patternsByMethod = new Map<string, Array<{ path: string; segments: readonly ParsedRoutePatternSegment[] }>>();
    const requiredPrefix = groupName === 'public' ? `${opts.slug}.public.` : `${opts.slug}.`;

    entries.forEach((entry, idx) => {
      const label = `routes.${groupName}[${idx}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        errors.push(`${label} must be an object`);
        return;
      }
      const rec = entry as Record<string, unknown>;
      const rawMethod = rec.method;
      if (typeof rawMethod !== 'string' || rawMethod === '*' || !allowedMethods.has(rawMethod)) {
        errors.push(`${label}.method "${String(rawMethod)}" must be an explicit uppercase HTTP method allowed for ${groupName} routes`);
        return;
      }
      const method = rawMethod;

      const pathRes = parseCanonicalRoutePattern(rec.path);
      if (!pathRes.ok) {
        errors.push(`${label}.path: ${(pathRes as { ok: false; error: string }).error}`);
        return;
      }
      const parsedPath = pathRes as { ok: true; canonicalPath: string; segments: readonly ParsedRoutePatternSegment[] };

      if (!Array.isArray(rec.requiredScopes) || rec.requiredScopes.length === 0) {
        errors.push(`${label}.requiredScopes must be a non-empty array of explicit scopes`);
        return;
      }
      const scopes: string[] = [];
      for (const s of rec.requiredScopes) {
        if (typeof s !== 'string' || !SCOPE_TOKEN_RE.test(s) || s.includes('*')) {
          errors.push(`${label}.requiredScopes contains invalid or wildcard scope "${String(s)}"`);
          continue;
        }
        if (!s.startsWith(requiredPrefix)) {
          errors.push(`${label}.requiredScopes scope "${s}" must be namespaced under "${requiredPrefix}"`);
          continue;
        }
        if (!opts.declaredPermissions.has(s)) {
          errors.push(`${label}.requiredScopes scope "${s}" is not declared in manifest.permissions`);
          continue;
        }
        if (!scopes.includes(s)) {
          scopes.push(s);
        }
      }
      if (scopes.length === 0) {
        return;
      }

      let authModes: BrokerAuthMode[] | undefined;
      if (groupName === 'broker') {
        if (!Array.isArray(rec.authModes) || rec.authModes.length === 0) {
          errors.push(`${label}.authModes must be a non-empty array ("service_only" | "user_delegated")`);
          return;
        }
        const modes: BrokerAuthMode[] = [];
        for (const mode of rec.authModes) {
          if (typeof mode !== 'string' || !BROKER_AUTH_MODE_SET.has(mode)) {
            errors.push(`${label}.authModes contains unsupported auth mode "${String(mode)}"`);
            continue;
          }
          if (!modes.includes(mode as BrokerAuthMode)) {
            modes.push(mode as BrokerAuthMode);
          }
        }
        if (modes.length === 0) return;
        authModes = modes;
      }

      let responseMode: GatewayAdminResponseMode | undefined;
      if (rec.responseMode !== undefined) {
        if (groupName !== 'admin') {
          errors.push(`${label}.responseMode is only permitted on authenticated admin routes`);
          return;
        }
        if (rec.responseMode !== 'buffered' && rec.responseMode !== 'stream-sse') {
          errors.push(`${label}.responseMode must be "buffered" or "stream-sse"`);
          return;
        }
        responseMode = rec.responseMode;
      }

      let ownerOnly: boolean | undefined;
      if (rec.ownerOnly !== undefined) {
        if (groupName !== 'admin') {
          errors.push(`${label}.ownerOnly is only permitted on authenticated admin routes`);
          return;
        }
        if (typeof rec.ownerOnly !== 'boolean') {
          errors.push(`${label}.ownerOnly must be a boolean`);
          return;
        }
        if (rec.ownerOnly) {
          ownerOnly = true;
        }
      }

      let delegatedBrokerGrants: DelegatedBrokerGrantV2[] | undefined;
      if (groupName === 'admin' && rec.delegatedBrokerGrants !== undefined) {
        delegatedBrokerGrants = validateDelegatedGrants(rec.delegatedBrokerGrants, label);
      } else if (groupName !== 'admin' && rec.delegatedBrokerGrants !== undefined) {
        errors.push(`${label}.delegatedBrokerGrants is only permitted on admin routes`);
        return;
      }

      const existing = patternsByMethod.get(method) ?? [];
      for (const prev of existing) {
        if (routePatternsOverlap(prev.segments, parsedPath.segments)) {
          errors.push(
            `${label} (${method} ${parsedPath.canonicalPath}) overlaps ambiguously with existing route (${method} ${prev.path})`
          );
          return;
        }
      }
      existing.push({ path: parsedPath.canonicalPath, segments: parsedPath.segments });
      patternsByMethod.set(method, existing);

      normalized.push({
        method: method as M,
        path: parsedPath.canonicalPath,
        requiredScopes: scopes,
        ...(responseMode ? { responseMode } : {}),
        ...(ownerOnly ? { ownerOnly } : {}),
        ...(authModes ? { authModes } : {}),
        ...(delegatedBrokerGrants ? { delegatedBrokerGrants } : {}),
      });
    });

    return normalized;
  };

  const publicRoutes = validateGroup<GatewayPublicHttpMethod>('public', raw.public, PUBLIC_METHOD_SET);
  const adminRoutes = validateGroup<GatewayAdminHttpMethod>('admin', raw.admin, ADMIN_METHOD_SET);
  const brokerRoutes = Array.isArray(raw.broker)
    ? (validateGroup<GatewayAdminHttpMethod>('broker', raw.broker, ADMIN_METHOD_SET) as ManifestBrokerRoutePolicyV2[])
    : [];

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    routes: {
      public: publicRoutes,
      admin: adminRoutes,
      ...(raw.broker !== undefined ? { broker: brokerRoutes } : {}),
    },
  };
}

function canonicalGrantsSignature(grants?: readonly DelegatedBrokerGrantV2[]): string {
  if (!grants || grants.length === 0) return '';
  return grants
    .map((g) => `${g.target}:${g.method}:${g.path}:[${[...g.scopes].sort().join(',')}]`)
    .sort()
    .join('|');
}

function canonicalRouteRuleSignature(rule: {
  method: string;
  path: string;
  requiredScopes: readonly string[];
  responseMode?: GatewayAdminResponseMode;
  ownerOnly?: boolean;
  authModes?: readonly BrokerAuthMode[];
  delegatedBrokerGrants?: readonly DelegatedBrokerGrantV2[];
}): string {
  const sortedScopes = [...rule.requiredScopes].sort();
  const sortedModes = rule.authModes ? [...rule.authModes].sort().join(',') : '';
  const grantsSig = canonicalGrantsSignature(rule.delegatedBrokerGrants);
  const responseMode = rule.responseMode ?? 'buffered';
  const ownerOnly = rule.ownerOnly === true ? '1' : '0';
  return `${rule.method} ${rule.path} [${sortedScopes.join(',')}] resp=${responseMode} owner=${ownerOnly} modes=[${sortedModes}] grants=[${grantsSig}]`;
}

export function areRoutesAllowlistsEqualV2(a: ManifestRoutesAllowlistV2, b: ManifestRoutesAllowlistV2): boolean {
  const brokerA = a.broker ?? [];
  const brokerB = b.broker ?? [];
  if (
    a.public.length !== b.public.length ||
    a.admin.length !== b.admin.length ||
    brokerA.length !== brokerB.length
  ) {
    return false;
  }
  const pubA = a.public.map(canonicalRouteRuleSignature).sort();
  const pubB = b.public.map(canonicalRouteRuleSignature).sort();
  for (let i = 0; i < pubA.length; i++) {
    if (pubA[i] !== pubB[i]) return false;
  }
  const admA = a.admin.map(canonicalRouteRuleSignature).sort();
  const admB = b.admin.map(canonicalRouteRuleSignature).sort();
  for (let i = 0; i < admA.length; i++) {
    if (admA[i] !== admB[i]) return false;
  }
  const brkA = brokerA.map(canonicalRouteRuleSignature).sort();
  const brkB = brokerB.map(canonicalRouteRuleSignature).sort();
  for (let i = 0; i < brkA.length; i++) {
    if (brkA[i] !== brkB[i]) return false;
  }
  return true;
}

/**
 * Fail-closed validator for Proposed Breaking Source Manifest Schema v2.0.0 (DRAFT).
 * Explicitly rejects v1.0.0 and unknown schemaVersions (never auto-converts v1 -> v2 or infers scopes).
 */
export function validateAppManifestV2(
  input: unknown
): { ok: true; manifest: AppManifestV2 } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['Manifest must be a JSON object'] };
  }

  scanForForbiddenFields(input, '$', errors);
  const m = input as Record<string, any>;

  if (m.schemaVersion !== MANIFEST_SCHEMA_V2) {
    errors.push(
      `Unsupported schemaVersion "${String(m.schemaVersion ?? '')}" (Manifest Schema v2.0.0 requires "2.0.0"; v1.0.0 is ineligible for Generic Gateway v2)`
    );
  }

  const slug = m.identity?.slug;
  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || RESERVED_APP_SLUGS.has(slug)) {
    errors.push('identity.slug must match ^[a-z][a-z0-9-]{1,31}$ and must not be a reserved platform slug');
  }
  if (typeof m.identity?.name !== 'string' || !m.identity.name.trim()) {
    errors.push('identity.name is required');
  }
  if (typeof m.identity?.version !== 'string' || !SEMVER_RE.test(m.identity.version)) {
    errors.push('identity.version must be valid SemVer 2.0.0');
  }
  if (typeof m.identity?.publisher !== 'string' || !m.identity.publisher.trim()) {
    errors.push('identity.publisher is required');
  }
  if (typeof m.identity?.license !== 'string' || !m.identity.license.trim()) {
    errors.push('identity.license is required');
  }
  if (m.identity?.developerName !== undefined) {
    if (
      typeof m.identity.developerName !== 'string' ||
      !m.identity.developerName.trim() ||
      m.identity.developerName.trim().length > 100 ||
      CONTROL_CHAR_RE.test(m.identity.developerName)
    ) {
      errors.push('identity.developerName must be a non-empty string (<= 100 chars) without control characters');
    }
  }
  if (m.identity?.icon !== undefined) {
    if (
      typeof m.identity.icon !== 'string' ||
      !ALLOWED_APP_ICON_TOKEN_SET.has(m.identity.icon.trim().toLowerCase())
    ) {
      errors.push('identity.icon must be an allowlisted icon token');
    }
  }
  if (m.identity?.iconBgColor !== undefined) {
    if (
      typeof m.identity.iconBgColor !== 'string' ||
      !APP_ICON_BG_COLOR_RE.test(m.identity.iconBgColor.trim())
    ) {
      errors.push('identity.iconBgColor must be a valid 6-digit hex color (#RRGGBB)');
    }
  }
  if (m.identity?.description !== undefined) {
    if (
      typeof m.identity.description !== 'string' ||
      !m.identity.description.trim() ||
      m.identity.description.trim().length > 280 ||
      CONTROL_CHAR_RE.test(m.identity.description)
    ) {
      errors.push('identity.description must be a non-empty string (<= 280 chars) without control characters');
    }
  }
  if (m.identity?.descriptions !== undefined) {
    if (!m.identity.descriptions || typeof m.identity.descriptions !== 'object' || Array.isArray(m.identity.descriptions)) {
      errors.push('identity.descriptions must be an object mapping locale codes to descriptions');
    } else {
      const entries = Object.entries(m.identity.descriptions as Record<string, unknown>);
      if (entries.length === 0 || entries.length > 12) {
        errors.push('identity.descriptions must contain between 1 and 12 locale entries');
      }
      for (const [localeKey, localeVal] of entries) {
        if (!LOCALE_KEY_RE.test(localeKey)) {
          errors.push(`identity.descriptions contains invalid locale key "${localeKey}"`);
        }
        if (
          typeof localeVal !== 'string' ||
          !localeVal.trim() ||
          localeVal.trim().length > 280 ||
          CONTROL_CHAR_RE.test(localeVal)
        ) {
          errors.push(`identity.descriptions["${localeKey}"] must be a non-empty string (<= 280 chars) without control characters`);
        }
      }
    }
  }

  const profile = m.compatibility?.minInfraProfile;
  if (profile !== 'free' && profile !== 'standard' && profile !== 'scale') {
    errors.push('compatibility.minInfraProfile must be "free", "standard", or "scale"');
  }
  if (!m.compatibility?.core || !m.compatibility?.sdk || !m.compatibility?.ui) {
    errors.push('compatibility must declare core, sdk, and ui SemVer ranges');
  }

  const declaredDependencySlugs = new Set<string>();
  if (!m.dependencies || !Array.isArray(m.dependencies.required) || !Array.isArray(m.dependencies.optional)) {
    errors.push('dependencies.required and dependencies.optional must be arrays');
  } else {
    for (const dep of [...m.dependencies.required, ...m.dependencies.optional]) {
      if (
        !dep ||
        typeof dep.slug !== 'string' ||
        !SLUG_RE.test(dep.slug) ||
        (dep.slug !== 'core' && RESERVED_APP_SLUGS.has(dep.slug)) ||
        !dep.contractId ||
        !dep.versionRange
      ) {
        errors.push('Each dependency must declare valid slug, contractId, and versionRange');
        continue;
      }
      declaredDependencySlugs.add(dep.slug);
      if (dep.serviceScopes !== undefined) {
        if (!Array.isArray(dep.serviceScopes) || dep.serviceScopes.length === 0) {
          errors.push(`Dependency "${dep.slug}" serviceScopes must be a non-empty array when present`);
        } else {
          for (const s of dep.serviceScopes) {
            if (typeof s !== 'string' || !SCOPE_TOKEN_RE.test(s) || s.includes('*') || !s.startsWith(`${dep.slug}.`)) {
              errors.push(`Dependency "${dep.slug}" contains invalid, wildcard, or foreign serviceScope "${String(s)}"`);
            }
          }
        }
      }
    }
  }

  const declaredPermissions = new Set<string>();
  if (!Array.isArray(m.permissions)) {
    errors.push('permissions must be an array');
  } else if (typeof slug === 'string' && SLUG_RE.test(slug)) {
    for (const p of m.permissions) {
      if (
        !p ||
        typeof p.slug !== 'string' ||
        !SCOPE_TOKEN_RE.test(p.slug) ||
        !p.slug.startsWith(`${slug}.`) ||
        p.slug.includes('*')
      ) {
        errors.push(`Permission "${String(p?.slug)}" must be valid and namespaced under "${slug}." without wildcards`);
      } else if (declaredPermissions.has(p.slug)) {
        errors.push(`Duplicate permission slug "${p.slug}"`);
      } else {
        declaredPermissions.add(p.slug);
      }
    }
  }

  if (m.backend !== undefined) {
    if (!m.backend || typeof m.backend !== 'object' || Array.isArray(m.backend)) {
      errors.push('backend must be an object when declared');
    } else {
      if (typeof m.backend.workerEntry !== 'string' || !m.backend.workerEntry.trim()) {
        errors.push('backend.workerEntry is required');
      }
      if (!Array.isArray(m.backend.transportCapabilities) || m.backend.transportCapabilities.length === 0) {
        errors.push('backend.transportCapabilities must be a non-empty array');
      } else {
        const validCaps = new Set(['https-custom-domain', 'workers-dev-account-bound', 'service-binding', 'wfp-dispatch']);
        for (const cap of m.backend.transportCapabilities) {
          if (typeof cap !== 'string' || !validCaps.has(cap)) {
            errors.push(`Unsupported backend.transportCapabilities entry "${String(cap)}"`);
          }
        }
      }
      if (typeof m.backend.readinessPath !== 'string' || !m.backend.readinessPath.startsWith('/')) {
        errors.push('backend.readinessPath must start with "/"');
      }
      if (typeof slug === 'string' && SLUG_RE.test(slug) && !RESERVED_APP_SLUGS.has(slug)) {
        const hasBrokerCapability = Array.isArray(m.capabilities) && m.capabilities.includes('inter-app.broker');
        const routesRes = validateRoutesAllowlistV2(m.backend.routes, {
          slug,
          declaredPermissions,
          declaredDependencySlugs,
          hasBrokerCapability,
        });
        if (!routesRes.ok) {
          errors.push(...(routesRes as { ok: false; errors: string[] }).errors);
        }
      }
    }
  }

  if (!Array.isArray(m.capabilities)) {
    errors.push('capabilities must be an array');
  }
  if (!Array.isArray(m.menus)) {
    errors.push('menus must be an array');
  } else if (typeof slug === 'string' && SLUG_RE.test(slug)) {
    const isSingleBundleMfe =
      Boolean(m.frontend && typeof m.frontend === 'object' && !Array.isArray(m.frontend) && m.frontend.mode === 'single-bundle-sri');
    const seenMenuIds = new Set<string>();
    for (let idx = 0; idx < m.menus.length; idx += 1) {
      const menu = m.menus[idx];
      const label = `menus[${idx}]`;
      if (!menu || typeof menu !== 'object' || Array.isArray(menu)) {
        errors.push(`${label} must be an object`);
        continue;
      }
      if (typeof menu.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(menu.id)) {
        errors.push(`${label}.id must be a valid identifier`);
      } else if (seenMenuIds.has(menu.id)) {
        errors.push(`Duplicate menu id "${menu.id}"`);
      } else {
        seenMenuIds.add(menu.id);
      }
      if (typeof menu.labelKey !== 'string' || !menu.labelKey.trim() || menu.labelKey.length > 128) {
        errors.push(`${label}.labelKey must be a non-empty string (<= 128 chars)`);
      }
      if (typeof menu.route !== 'string' || !menu.route.startsWith('/') || menu.route.includes('..') || menu.route.includes('\\')) {
        errors.push(`${label}.route must start with "/" without path traversal`);
      } else if (
        isSingleBundleMfe &&
        (!menu.route.startsWith(`/apps/${slug}`) ||
          (menu.route.length > `/apps/${slug}`.length && menu.route[`/apps/${slug}`.length] !== '/'))
      ) {
        errors.push(`${label}.route must be scoped under "/apps/${slug}" for single-bundle-sri apps`);
      }
      if (isSingleBundleMfe && (typeof menu.permissionSlug !== 'string' || !declaredPermissions.has(menu.permissionSlug))) {
        errors.push(`${label}.permissionSlug "${String(menu.permissionSlug)}" must reference a declared permission of "${slug}"`);
      }
      if (menu.translations !== undefined) {
        if (!menu.translations || typeof menu.translations !== 'object' || Array.isArray(menu.translations)) {
          errors.push(`${label}.translations must be an object map when provided`);
        } else {
          for (const [lang, text] of Object.entries(menu.translations)) {
            if (!/^(?:vi|en)$/.test(lang)) {
              errors.push(`${label}.translations contains unsupported locale "${lang}" (allowed: vi, en)`);
            } else if (
              typeof text !== 'string' ||
              !text.trim() ||
              text.trim().length > 120 ||
              /[\u0000-\u001f\u007f<>]/.test(text)
            ) {
              errors.push(`${label}.translations.${lang} must be a plain non-empty string (<= 120 chars, no HTML/control chars)`);
            }
          }
        }
      }
    }
  }

  if (m.frontend !== undefined) {
    if (!m.frontend || typeof m.frontend !== 'object' || Array.isArray(m.frontend)) {
      errors.push('frontend must be an object when declared');
    } else if (m.frontend.mode === 'single-bundle-sri') {
      if (m.frontend.entryAssetPath !== 'frontend/remoteEntry.js') {
        errors.push('frontend.entryAssetPath must equal "frontend/remoteEntry.js" for single-bundle-sri mode');
      }
      if (m.frontend.publicEntryPath !== '/_mfe/remoteEntry.js') {
        errors.push('frontend.publicEntryPath must equal "/_mfe/remoteEntry.js" for single-bundle-sri mode');
      }
      if (m.frontend.contractVersion !== '1.0.0') {
        errors.push('frontend.contractVersion must equal "1.0.0" for single-bundle-sri mode');
      }
      const pubRoutes = Array.isArray(m.backend?.routes?.public) ? m.backend.routes.public : [];
      const hasMfePublicRoute = pubRoutes.some(
        (r) =>
          r &&
          r.method === 'GET' &&
          r.path === '/_mfe/remoteEntry.js' &&
          Array.isArray(r.requiredScopes) &&
          typeof slug === 'string' &&
          r.requiredScopes.includes(`${slug}.public.mfe`)
      );
      if (!hasMfePublicRoute) {
        errors.push(
          `frontend single-bundle-sri requires backend.routes.public GET "/_mfe/remoteEntry.js" with requiredScopes ["${String(slug)}.public.mfe"]`
        );
      }
    }
  }
  if (!m.resources || typeof m.resources !== 'object' || Array.isArray(m.resources)) {
    errors.push('resources object is required');
  } else {
    const rawAi = (m.resources as Record<string, unknown>).ai;
    if (rawAi !== undefined && rawAi !== null) {
      if (typeof rawAi !== 'object' || Array.isArray(rawAi)) {
        errors.push('resources.ai must be an object or null when declared');
      } else {
        const aiObj = rawAi as Record<string, unknown>;
        const aiKeys = Object.keys(aiObj);
        const allowedAiKeys = new Set(['binding', 'required']);
        for (const k of aiKeys) {
          if (!allowedAiKeys.has(k)) {
            errors.push(`resources.ai contains unsupported property "${k}"`);
          }
        }
        if (aiObj.binding !== 'AI') {
          errors.push('resources.ai.binding must equal "AI"');
        }
        if (typeof aiObj.required !== 'boolean') {
          errors.push('resources.ai.required must be a boolean');
        }
      }
    }
  }
  if (!m.migrations || m.migrations.engine !== 'd1-sqlite' || !Array.isArray(m.migrations.ordered)) {
    errors.push('migrations must declare engine "d1-sqlite" and ordered array');
  }

  if (!m.lifecycle || m.lifecycle.uninstallDataPolicy !== 'retain' || m.lifecycle.disablePolicy !== 'block-traffic') {
    errors.push('lifecycle must declare disablePolicy="block-traffic" and uninstallDataPolicy="retain"');
  }
  if (typeof m.lifecycle?.readinessPath !== 'string' || !m.lifecycle.readinessPath.startsWith('/')) {
    errors.push('lifecycle.readinessPath must start with "/"');
  }
  if (!Array.isArray(m.exports)) {
    errors.push('exports must be an array');
  }

  if (m.publicAddress !== undefined && m.publicAddress !== null) {
    if (typeof m.publicAddress !== 'object' || Array.isArray(m.publicAddress)) {
      errors.push('publicAddress must be an object when declared');
    } else {
      const pa = m.publicAddress as Record<string, unknown>;
      const allowedPaKeys = new Set(['suggestedLabel', 'purpose']);
      for (const k of Object.keys(pa)) {
        if (!allowedPaKeys.has(k)) {
          errors.push(`publicAddress contains unsupported property "${k}"`);
        }
      }
      if (typeof pa.suggestedLabel !== 'string' || !isValidPublicAddressSuggestedLabel(pa.suggestedLabel)) {
        errors.push('publicAddress.suggestedLabel must be a valid non-reserved single DNS label (a-z, 0-9, -)');
      }
      if (!pa.purpose || typeof pa.purpose !== 'object' || Array.isArray(pa.purpose)) {
        errors.push('publicAddress.purpose must be an object with "vi" and "en" plain text sentences');
      } else {
        const purpose = pa.purpose as Record<string, unknown>;
        for (const k of Object.keys(purpose)) {
          if (k !== 'vi' && k !== 'en') {
            errors.push(`publicAddress.purpose contains unsupported locale "${k}" (allowed: vi, en)`);
          }
        }
        for (const lang of ['vi', 'en'] as const) {
          const text = purpose[lang];
          if (
            typeof text !== 'string' ||
            !text.trim() ||
            text.trim().length > 240 ||
            /[\u0000-\u001f\u007f<>]/.test(text)
          ) {
            errors.push(`publicAddress.purpose.${lang} must be a plain non-empty sentence (<= 240 chars, no HTML/control chars)`);
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, manifest: m as AppManifestV2 };
}

export async function signReleaseDescriptor(
  payload: ReleaseDescriptorPayload,
  kid: string,
  privateKey: CryptoKey
): Promise<string> {
  if ('channel' in (payload as unknown as Record<string, unknown>)) {
    throw new Error('Layer 2A immutable release descriptor must not contain mutable channel field');
  }
  return signEs256CompactJwt(
    { alg: 'ES256', typ: RELEASE_DESCRIPTOR_TYP, kid },
    payload as unknown as Record<string, unknown>,
    privateKey
  );
}

export async function verifySignedReleaseDescriptor(params: {
  descriptorJwt: string;
  resolvePublisherKey: (kid: string) => Promise<Es256PublicJwk | null>;
}): Promise<
  | { ok: true; kid: string; descriptor: ReleaseDescriptorPayload }
  | { ok: false; code: string; error: string }
> {
  const parsed = parseCompactJwtUnverified(params.descriptorJwt);
  if (!parsed) {
    return { ok: false, code: 'MALFORMED_DESCRIPTOR', error: 'Malformed signed release descriptor' };
  }
  const { header, payload, signingInput, signatureBytes } = parsed;

  if (header.alg !== 'ES256' || header.typ !== RELEASE_DESCRIPTOR_TYP) {
    return { ok: false, code: 'INVALID_DESCRIPTOR_HEADER', error: 'Descriptor must use ES256 and wb-release-descriptor+jwt' };
  }
  if (typeof header.kid !== 'string' || !header.kid.trim()) {
    return { ok: false, code: 'MISSING_DESCRIPTOR_KID', error: 'Descriptor missing publisher kid' };
  }
  if ('channel' in payload) {
    return { ok: false, code: 'MUTABLE_CHANNEL_FORBIDDEN', error: 'Layer 2A descriptor must not contain mutable channel field' };
  }

  const pubJwk = await params.resolvePublisherKey(header.kid);
  if (!pubJwk) {
    return { ok: false, code: 'UNTRUSTED_PUBLISHER_KEY', error: 'Publisher signing key not trusted or revoked' };
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await importEs256PublicKey(pubJwk);
  } catch {
    return { ok: false, code: 'INVALID_PUBLISHER_KEY', error: 'Invalid publisher ES256 public key' };
  }

  const sigValid = await verifyEs256Signature(signingInput, signatureBytes, cryptoKey);
  if (!sigValid) {
    return { ok: false, code: 'INVALID_DESCRIPTOR_SIGNATURE', error: 'Release descriptor signature verification failed' };
  }

  if (payload.schemaVersion !== '1.0.0') {
    return { ok: false, code: 'UNSUPPORTED_DESCRIPTOR_VERSION', error: 'Unsupported release descriptor schemaVersion' };
  }
  if (payload.artifactType !== 'core' && payload.artifactType !== 'app' && payload.artifactType !== 'theme') {
    return { ok: false, code: 'INVALID_ARTIFACT_TYPE', error: 'Invalid artifactType' };
  }
  if (typeof payload.slug !== 'string' || !SLUG_RE.test(payload.slug) || RESERVED_APP_SLUGS.has(payload.slug)) {
    return { ok: false, code: 'INVALID_SLUG', error: 'Invalid or reserved slug in release descriptor' };
  }
  if (typeof payload.version !== 'string' || !SEMVER_RE.test(payload.version)) {
    return { ok: false, code: 'INVALID_VERSION', error: 'Invalid SemVer version in release descriptor' };
  }
  if (typeof payload.releaseId !== 'string' || !payload.releaseId.trim()) {
    return { ok: false, code: 'MISSING_RELEASE_ID', error: 'Missing releaseId' };
  }
  if (typeof payload.bundleSha256 !== 'string' || !SHA256_HEX_RE.test(payload.bundleSha256)) {
    return { ok: false, code: 'INVALID_BUNDLE_DIGEST', error: 'bundleSha256 must be 64-char lowercase hex' };
  }
  if (!Array.isArray(payload.migrationsDigests)) {
    return { ok: false, code: 'INVALID_MIGRATIONS_DIGESTS', error: 'migrationsDigests must be an array' };
  }
  for (const mig of payload.migrationsDigests) {
    if (!mig || typeof mig.id !== 'string' || typeof mig.sha256 !== 'string' || !SHA256_HEX_RE.test(mig.sha256)) {
      return { ok: false, code: 'INVALID_MIGRATION_DIGEST', error: 'Each migration digest requires id and 64-hex sha256' };
    }
  }
  if (
    !payload.assetIntegrityManifest ||
    typeof payload.assetIntegrityManifest !== 'object' ||
    Array.isArray(payload.assetIntegrityManifest)
  ) {
    return { ok: false, code: 'INVALID_ASSET_INTEGRITY', error: 'assetIntegrityManifest must be an object map' };
  }

  return {
    ok: true,
    kid: header.kid,
    descriptor: payload as unknown as ReleaseDescriptorPayload,
  };
}

export function isValidCanonicalReleaseSlug(slug: unknown): slug is string {
  return typeof slug === 'string' && SLUG_RE.test(slug) && !RESERVED_APP_SLUGS.has(slug);
}

interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const STRICT_SEMVER_PARSE_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUMERIC_IDENT_RE = /^(0|[1-9]\d*)$/;

function parseStrictSemVer(raw: string): ParsedSemVer | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const m = STRICT_SEMVER_PARSE_RE.exec(trimmed);
  if (!m) return null;
  const prerelease = m[4] ? m[4].split('.') : [];
  for (const id of prerelease) {
    if (!id) return null;
    if (/^\d+$/.test(id) && !NUMERIC_IDENT_RE.test(id)) return null;
  }
  return {
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: Number.parseInt(m[3], 10),
    prerelease,
  };
}

function compareParsedSemVer(a: ParsedSemVer, b: ParsedSemVer): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  const pa = a.prerelease;
  const pb = b.prerelease;
  if (pa.length === 0 && pb.length === 0) return 0;
  if (pa.length === 0) return 1;
  if (pb.length === 0) return -1;
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] === pb[i]) continue;
    const aNum = NUMERIC_IDENT_RE.test(pa[i]);
    const bNum = NUMERIC_IDENT_RE.test(pb[i]);
    if (aNum && bNum) {
      const na = Number.parseInt(pa[i], 10);
      const nb = Number.parseInt(pb[i], 10);
      return na < nb ? -1 : 1;
    }
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  if (pa.length === pb.length) return 0;
  return pa.length < pb.length ? -1 : 1;
}

/**
 * Full SemVer 2.0.0 section 10/11 precedence comparator.
 * Returns -1 if a < b, 0 if equal precedence, 1 if a > b. Throws on invalid SemVer.
 */
export function compareSemVer(a: string, b: string): -1 | 0 | 1 {
  const pa = parseStrictSemVer(a);
  const pb = parseStrictSemVer(b);
  if (!pa || !pb) {
    throw new Error('Invalid SemVer 2.0.0 version string');
  }
  return compareParsedSemVer(pa, pb);
}

/**
 * Fail-closed SemVer 2.0.0 range matcher supporting `||` unions, whitespace-separated intersections,
 * and operators `>=`, `<=`, `>`, `<`, `=`, `^`, `~` (no wildcards `*`).
 * Prerelease versions only match a comparator set when at least one comparator explicitly carries
 * a prerelease tag (preventing accidental prerelease satisfaction of stable-only ranges like `>=2.0.0`).
 */
export function satisfiesSemVerRange(version: string, range: string): boolean {
  const target = parseStrictSemVer(version);
  if (!target || typeof range !== 'string') return false;
  const trimmedRange = range.trim();
  if (!trimmedRange || trimmedRange.length > 128) return false;

  const unionGroups = trimmedRange.split('||').map((g) => g.trim());
  if (unionGroups.some((g) => !g)) return false;

  let anyGroupMatched = false;

  for (const group of unionGroups) {
    const tokens = group.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return false;

    let groupValid = true;
    let groupMatches = true;
    let groupAllowsPrerelease = false;

    for (const token of tokens) {
      const match = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token);
      if (!match) {
        groupValid = false;
        break;
      }
      const op = match[1] || '=';
      const base = parseStrictSemVer(match[2]);
      if (!base) {
        groupValid = false;
        break;
      }
      if (base.prerelease.length > 0) {
        groupAllowsPrerelease = true;
      }

      const cmp = compareParsedSemVer(target, base);
      if (op === '=' && cmp !== 0) groupMatches = false;
      else if (op === '>=' && cmp < 0) groupMatches = false;
      else if (op === '<=' && cmp > 0) groupMatches = false;
      else if (op === '>' && cmp <= 0) groupMatches = false;
      else if (op === '<' && cmp >= 0) groupMatches = false;
      else if (op === '^') {
        const upper: ParsedSemVer =
          base.major > 0
            ? { major: base.major + 1, minor: 0, patch: 0, prerelease: [] }
            : base.minor > 0
              ? { major: 0, minor: base.minor + 1, patch: 0, prerelease: [] }
              : { major: 0, minor: 0, patch: base.patch + 1, prerelease: [] };
        if (cmp < 0 || compareParsedSemVer(target, upper) >= 0) groupMatches = false;
      } else if (op === '~') {
        const upper: ParsedSemVer = {
          major: base.major,
          minor: base.minor + 1,
          patch: 0,
          prerelease: [],
        };
        if (cmp < 0 || compareParsedSemVer(target, upper) >= 0) groupMatches = false;
      }
    }

    if (!groupValid) return false;
    if (target.prerelease.length > 0 && !groupAllowsPrerelease) {
      continue;
    }
    if (groupMatches) {
      anyGroupMatched = true;
    }
  }

  return anyGroupMatched;
}
