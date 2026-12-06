import chalk from 'chalk';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';

export const PACK_LIMITS = {
  MAX_FILES: 500,
  MAX_SINGLE_FILE_BYTES: 2 * 1024 * 1024, // 2 MiB
  MAX_TOTAL_INPUT_BYTES: 10 * 1024 * 1024, // 10 MiB
  MAX_OUTPUT_ARCHIVE_BYTES: 10 * 1024 * 1024, // 10 MiB
  MAX_DIR_DEPTH: 12,
  MAX_MANIFEST_BYTES: 256 * 1024, // 256 KiB
  MAX_COMPRESSION_RATIO: 100,
  MIN_RATIO_CHECK_BYTES: 64 * 1024, // 64 KiB
} as const;

export type ManifestContractStatus = 'OFFICIAL_V1' | 'DRAFT_V2_NOT_OFFICIAL';

export interface ValidatedManifestSummary {
  schemaVersion: '1.0.0' | '2.0.0';
  contractStatus: ManifestContractStatus;
  gatewayV2Eligible: boolean;
  slug: string;
  name: string;
  version: string;
  publisher: string;
  license: string;
  permissionsCount: number;
  requiredDependencies: Array<{ slug: string; contractId: string; versionRange: string }>;
  optionalDependencies: Array<{ slug: string; contractId: string; versionRange: string }>;
  declaredMigrations: Array<{ id: string; path: string }>;
  hasFrontend: boolean;
  hasBackend: boolean;
}

export interface PackOptions {
  sourceDir?: string;
  manifestPath?: string;
  outputFile?: string;
  allowDraftV2?: boolean;
  overwrite?: boolean;
  cwd?: string;
}

export interface PackResult {
  ok: true;
  outputPath: string;
  archiveSha256: string;
  archiveBytes: number;
  entryCount: number;
  totalUncompressedBytes: number;
  signedDescriptor: false;
  manifest: ValidatedManifestSummary;
}

const SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const SCOPE_TOKEN_RE = /^[a-z][a-z0-9-]{1,31}\.[a-z0-9._-]{1,96}$/;
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const HEX32_ID_RE = /\b[0-9a-f]{32}\b/i;
const CONTROL_OR_WHITESPACE_RE = /[\s\u0000-\u001f\u007f]/;
const ENCODED_PATH_AMBIGUITY_RE = /%(?:2f|5c|2e|00)/i;
const LITERAL_SEGMENT_RE = /^[a-zA-Z0-9._-]+$/;
const PARAM_SEGMENT_RE = /^:([a-zA-Z][a-zA-Z0-9_]{0,31})$/;

const RESERVED_V2_SLUGS = new Set(['core', 'system', 'admin', 'public', 'broker', 'gateway']);
const ALLOWED_INFRA_PROFILES = new Set(['free', 'standard', 'scale']);
const ALLOWED_TRANSPORTS = new Set(['https-custom-domain', 'service-binding', 'wfp-dispatch']);
const ADMIN_HTTP_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']);
const PUBLIC_HTTP_METHODS = new Set(['GET', 'HEAD']);
const BROKER_AUTH_MODES = new Set(['service_only', 'user_delegated']);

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

// Character-class regexes detect raw secret tokens in packaged artifacts safely.
const SECRET_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'GitHub classic token', pattern: /[g]hp_[A-Za-z0-9]{20,}/ },
  { label: 'GitHub fine-grained token', pattern: /[g]ithub_pat_[A-Za-z0-9_]{20,}/ },
  { label: 'OpenAI/provider sk token', pattern: /[s]k-[A-Za-z0-9]{20,}/ },
  { label: 'AWS access key ID', pattern: /[A]KIA[0-9A-Z]{16}/ },
  { label: 'Google API key', pattern: /[A]Iza[0-9A-Za-z_-]{20,}/ },
  { label: 'WebbiOS secret API key', pattern: /[w]b_sk_[A-Za-z0-9_-]{8,}/ },
  { label: 'PEM private key block', pattern: /-----BEGIN\s+(?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
];

const FORBIDDEN_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'credentials.json',
  'service-account.json',
]);

const FORBIDDEN_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.jks', '.kdbx', '.keystore']);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function scanTextForSecrets(text: string): string | null {
  for (const rule of SECRET_PATTERNS) {
    if (rule.pattern.test(text)) {
      return rule.label;
    }
  }
  return null;
}

export function validateArchiveEntryPath(rawPath: string): string {
  if (typeof rawPath !== 'string' || !rawPath) {
    throw new Error('Archive entry path must be non-empty');
  }
  if (rawPath.includes('\u0000') || /[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new Error(`Archive entry path contains control characters: ${rawPath}`);
  }
  if (rawPath.includes('\\')) {
    throw new Error(`Archive entry path must not contain backslashes: ${rawPath}`);
  }
  if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) {
    throw new Error(`Archive entry path must be relative (never absolute or drive-prefixed): ${rawPath}`);
  }
  const normalized = rawPath.replace(/\/+$/, '');
  if (!normalized || normalized.includes('//')) {
    throw new Error(`Archive entry path is empty or contains empty segments: ${rawPath}`);
  }
  const segments = normalized.split('/');
  if (segments.length > PACK_LIMITS.MAX_DIR_DEPTH + 1) {
    throw new Error(`Archive entry path exceeds maximum depth (${PACK_LIMITS.MAX_DIR_DEPTH}): ${rawPath}`);
  }
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Archive entry path contains forbidden traversal segment: ${rawPath}`);
    }
    if (seg.includes(':')) {
      throw new Error(`Archive entry path contains forbidden colon character: ${rawPath}`);
    }
  }
  return normalized;
}

export function isForbiddenArtifactPath(posixPath: string): string | null {
  const segments = posixPath.split('/');
  for (const seg of segments) {
    const lowerSeg = seg.toLowerCase();
    if (lowerSeg === '.git' || lowerSeg === '.webbi' || lowerSeg === 'node_modules') {
      return `forbidden directory "${seg}"`;
    }
  }
  const base = (segments[segments.length - 1] || '').toLowerCase();
  if (FORBIDDEN_BASENAMES.has(base) || base.startsWith('.env.')) {
    return `forbidden sensitive file "${base}"`;
  }
  if (/^wrangler\..+\.toml$/i.test(base)) {
    return `forbidden environment-specific wrangler config "${base}"`;
  }
  const ext = path.posix.extname(base).toLowerCase();
  if (FORBIDDEN_EXTENSIONS.has(ext)) {
    return `forbidden key/certificate file extension "${ext}"`;
  }
  return null;
}

function scanManifestForForbiddenContent(value: unknown, pathTrace: string, depth = 0): void {
  if (depth > 20) {
    throw new Error('Manifest exceeds maximum nesting depth');
  }
  if (typeof value === 'string') {
    const secretHit = scanTextForSecrets(value);
    if (secretHit) {
      throw new Error(`Manifest contains forbidden secret material (${secretHit}) at ${pathTrace}`);
    }
    if (HEX32_ID_RE.test(value) && !pathTrace.endsWith('sha256')) {
      throw new Error(`Manifest appears to contain a physical 32-hex resource ID at ${pathTrace}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      scanManifestForForbiddenContent(value[i], `${pathTrace}[${i}]`, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_MANIFEST_KEYS.has(k)) {
        throw new Error(`Manifest contains forbidden field "${k}" at ${pathTrace}.${k}`);
      }
      scanManifestForForbiddenContent(v, `${pathTrace}.${k}`, depth + 1);
    }
  }
}

type PatternToken = { kind: 'literal'; value: string } | { kind: 'param' } | { kind: 'wildcard' };

function parseCanonicalRoutePatternV2(rawPath: unknown): PatternToken[] {
  if (typeof rawPath !== 'string' || !rawPath) {
    throw new Error('v2 route path must be a non-empty string');
  }
  if (
    CONTROL_OR_WHITESPACE_RE.test(rawPath) ||
    rawPath.includes('//') ||
    rawPath.includes('\\') ||
    rawPath.includes('?') ||
    rawPath.includes('#') ||
    ENCODED_PATH_AMBIGUITY_RE.test(rawPath)
  ) {
    throw new Error(`Invalid v2 route path syntax: "${rawPath}"`);
  }
  if (!rawPath.startsWith('/')) {
    throw new Error(`v2 route path must start with "/": "${rawPath}"`);
  }
  if (rawPath.length > 1 && rawPath.endsWith('/')) {
    throw new Error(`v2 route path must not have a trailing slash: "${rawPath}"`);
  }
  if (rawPath === '/') {
    return [];
  }
  const segments = rawPath.slice(1).split('/');
  const tokens: PatternToken[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg === '.' || seg === '..') {
      throw new Error(`v2 route path must not contain dot segments: "${rawPath}"`);
    }
    if (seg === '*') {
      if (i !== segments.length - 1) {
        throw new Error(`v2 route wildcard "*" is permitted only as the final segment: "${rawPath}"`);
      }
      tokens.push({ kind: 'wildcard' });
      continue;
    }
    if (PARAM_SEGMENT_RE.test(seg)) {
      tokens.push({ kind: 'param' });
      continue;
    }
    if (LITERAL_SEGMENT_RE.test(seg) && !seg.includes('*')) {
      tokens.push({ kind: 'literal', value: seg });
      continue;
    }
    throw new Error(`Invalid v2 route segment "${seg}" in path "${rawPath}"`);
  }
  return tokens;
}

function routePatternsOverlap(a: PatternToken[], b: PatternToken[]): boolean {
  const aWild = a.length > 0 && a[a.length - 1].kind === 'wildcard';
  const bWild = b.length > 0 && b[b.length - 1].kind === 'wildcard';
  const aPrefix = aWild ? a.slice(0, -1) : a;
  const bPrefix = bWild ? b.slice(0, -1) : b;

  const tokensMatch = (x: PatternToken, y: PatternToken): boolean => {
    if (x.kind === 'literal' && y.kind === 'literal') return x.value === y.value;
    return true;
  };

  if (!aWild && !bWild) {
    if (a.length !== b.length) return false;
    return a.every((tok, idx) => tokensMatch(tok, b[idx]));
  }
  if (aWild && !bWild) {
    if (b.length < aPrefix.length + 1) return false;
    return aPrefix.every((tok, idx) => tokensMatch(tok, b[idx]));
  }
  if (!aWild && bWild) {
    if (a.length < bPrefix.length + 1) return false;
    return bPrefix.every((tok, idx) => tokensMatch(tok, a[idx]));
  }
  const minPrefix = Math.min(aPrefix.length, bPrefix.length);
  for (let i = 0; i < minPrefix; i++) {
    if (!tokensMatch(aPrefix[i], bPrefix[i])) return false;
  }
  return true;
}

function assertNonEmptyString(val: unknown, field: string): string {
  if (typeof val !== 'string' || !val.trim()) {
    throw new Error(`Manifest field "${field}" must be a non-empty string`);
  }
  return val.trim();
}

/**
 * Fail-closed validator enforcing the exact boundary between:
 * - OFFICIAL v1.0.0 (`schemaVersion: "1.0.0"`, `OFFICIAL_V1`)
 * - DRAFT v2.0.0 (`schemaVersion: "2.0.0"`, `DRAFT_V2_NOT_OFFICIAL`, requires explicit `allowDraftV2: true`)
 *
 * Never auto-converts v1 -> v2, never infers missing scopes, and rejects legacy 4-field manifests.
 */
export function validateAppManifest(
  raw: unknown,
  options: { allowDraftV2?: boolean } = {}
): ValidatedManifestSummary {
  if (!isPlainObject(raw)) {
    throw new Error('app.manifest.json must be a JSON object');
  }

  scanManifestForForbiddenContent(raw, 'manifest');

  const schemaVersion = raw.schemaVersion;
  if (schemaVersion !== '1.0.0' && schemaVersion !== '2.0.0') {
    throw new Error(
      `Unsupported or missing schemaVersion "${String(schemaVersion)}". Expected "1.0.0" (OFFICIAL) or "2.0.0" (DRAFT with --allow-draft-v2). Legacy 4-field manifests are rejected.`
    );
  }

  if (schemaVersion === '2.0.0' && options.allowDraftV2 !== true) {
    throw new Error(
      'Manifest schemaVersion "2.0.0" is DRAFT (NOT OFFICIAL). Pass --allow-draft-v2 explicitly to package or validate a DRAFT v2.0.0 manifest; OFFICIAL v1.0.0 manifests are never auto-converted.'
    );
  }

  const isV2 = schemaVersion === '2.0.0';

  // 2. identity
  if (!isPlainObject(raw.identity)) {
    throw new Error('Manifest missing required "identity" object');
  }
  const slug = assertNonEmptyString(raw.identity.slug, 'identity.slug');
  if (!SLUG_RE.test(slug)) {
    throw new Error(`Invalid identity.slug "${slug}" (must match ^[a-z][a-z0-9-]{1,31}$)`);
  }
  if (isV2 && RESERVED_V2_SLUGS.has(slug)) {
    throw new Error(`Reserved slug "${slug}" is forbidden in v2.0.0 manifests`);
  }
  const name = assertNonEmptyString(raw.identity.name, 'identity.name');
  const version = assertNonEmptyString(raw.identity.version, 'identity.version');
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid SemVer identity.version "${version}"`);
  }
  const publisher = assertNonEmptyString(raw.identity.publisher, 'identity.publisher');
  const license = assertNonEmptyString(raw.identity.license, 'identity.license');

  // 3. compatibility
  if (!isPlainObject(raw.compatibility)) {
    throw new Error('Manifest missing required "compatibility" object');
  }
  assertNonEmptyString(raw.compatibility.core, 'compatibility.core');
  assertNonEmptyString(raw.compatibility.sdk, 'compatibility.sdk');
  assertNonEmptyString(raw.compatibility.ui, 'compatibility.ui');
  const minInfraProfile = assertNonEmptyString(raw.compatibility.minInfraProfile, 'compatibility.minInfraProfile');
  if (!ALLOWED_INFRA_PROFILES.has(minInfraProfile)) {
    throw new Error(`Invalid compatibility.minInfraProfile "${minInfraProfile}"`);
  }

  // 4. dependencies
  if (!isPlainObject(raw.dependencies)) {
    throw new Error('Manifest missing required "dependencies" object');
  }
  const validateDepList = (list: unknown, label: string) => {
    if (!Array.isArray(list)) {
      throw new Error(`Manifest "dependencies.${label}" must be an array`);
    }
    const out: Array<{ slug: string; contractId: string; versionRange: string }> = [];
    for (const item of list) {
      if (!isPlainObject(item)) {
        throw new Error(`Invalid entry in dependencies.${label}`);
      }
      const depSlug = assertNonEmptyString(item.slug, `dependencies.${label}[].slug`);
      if (depSlug !== 'core' && !SLUG_RE.test(depSlug)) {
        throw new Error(`Invalid dependency slug "${depSlug}"`);
      }
      if (depSlug === slug) {
        throw new Error(`Self-dependency on "${slug}" is forbidden`);
      }
      const contractId = assertNonEmptyString(item.contractId, `dependencies.${label}[].contractId`);
      const versionRange = assertNonEmptyString(item.versionRange, `dependencies.${label}[].versionRange`);
      if (isV2 && item.serviceScopes !== undefined) {
        if (!Array.isArray(item.serviceScopes)) {
          throw new Error(`dependencies.${label}[].serviceScopes must be an array`);
        }
        for (const sc of item.serviceScopes) {
          if (typeof sc !== 'string' || !SCOPE_TOKEN_RE.test(sc) || !sc.startsWith(`${depSlug}.`) || sc.includes('*')) {
            throw new Error(`Invalid dependency serviceScope "${String(sc)}" for provider "${depSlug}"`);
          }
        }
      }
      out.push({ slug: depSlug, contractId, versionRange });
    }
    return out;
  };
  const requiredDependencies = validateDepList(raw.dependencies.required, 'required');
  const optionalDependencies = validateDepList(raw.dependencies.optional, 'optional');
  const declaredDepSlugs = new Set([
    ...requiredDependencies.map((d) => d.slug),
    ...optionalDependencies.map((d) => d.slug),
  ]);

  // 7. permissions & capabilities
  if (!Array.isArray(raw.permissions)) {
    throw new Error('Manifest missing required "permissions" array');
  }
  const declaredPermissions = new Set<string>();
  for (const p of raw.permissions) {
    if (!isPlainObject(p)) {
      throw new Error('Each manifest permission entry must be an object');
    }
    const pSlug = assertNonEmptyString(p.slug, 'permissions[].slug');
    assertNonEmptyString(p.description, 'permissions[].description');
    if (!SCOPE_TOKEN_RE.test(pSlug) || !pSlug.startsWith(`${slug}.`) || pSlug.includes('*')) {
      throw new Error(`Permission slug "${pSlug}" violates namespace "${slug}." or wildcard policy`);
    }
    declaredPermissions.add(pSlug);
  }

  if (!Array.isArray(raw.capabilities) || raw.capabilities.some((c) => typeof c !== 'string' || !c.trim())) {
    throw new Error('Manifest missing valid "capabilities" string array');
  }
  const capabilitySet = new Set<string>(raw.capabilities as string[]);

  // 8. menus
  if (!Array.isArray(raw.menus)) {
    throw new Error('Manifest missing required "menus" array');
  }
  for (const m of raw.menus) {
    if (!isPlainObject(m)) {
      throw new Error('Each manifest menu entry must be an object');
    }
    assertNonEmptyString(m.id, 'menus[].id');
    assertNonEmptyString(m.labelKey, 'menus[].labelKey');
    const route = assertNonEmptyString(m.route, 'menus[].route');
    if (!route.startsWith('/')) {
      throw new Error(`Menu route must start with "/": ${route}`);
    }
    assertNonEmptyString(m.icon, 'menus[].icon');
    const permSlug = assertNonEmptyString(m.permissionSlug, 'menus[].permissionSlug');
    if (!permSlug.startsWith(`${slug}.`) || permSlug.includes('*')) {
      throw new Error(`Menu permissionSlug "${permSlug}" violates namespace "${slug}."`);
    }
  }

  // 9. resources (logical declarations only, zero physical IDs)
  if (!isPlainObject(raw.resources)) {
    throw new Error('Manifest missing required "resources" object');
  }
  if (raw.resources.d1 !== undefined && raw.resources.d1 !== null) {
    if (!isPlainObject(raw.resources.d1)) {
      throw new Error('resources.d1 must be an object or null');
    }
    assertNonEmptyString(raw.resources.d1.logicalName, 'resources.d1.logicalName');
    if (typeof raw.resources.d1.required !== 'boolean') {
      throw new Error('resources.d1.required must be boolean');
    }
  }
  for (const key of ['r2', 'kv', 'queues'] as const) {
    if (!Array.isArray(raw.resources[key])) {
      throw new Error(`Manifest resources.${key} must be an array`);
    }
  }

  // 10. migrations
  if (!isPlainObject(raw.migrations)) {
    throw new Error('Manifest missing required "migrations" object');
  }
  if (raw.migrations.engine !== 'd1-sqlite') {
    throw new Error(`Unsupported migrations.engine "${String(raw.migrations.engine)}" (expected "d1-sqlite")`);
  }
  if (!Array.isArray(raw.migrations.ordered)) {
    throw new Error('Manifest migrations.ordered must be an array');
  }
  const declaredMigrations: Array<{ id: string; path: string }> = [];
  const migrationIds = new Set<string>();
  for (const mig of raw.migrations.ordered) {
    if (!isPlainObject(mig)) {
      throw new Error('Each migrations.ordered entry must be an object');
    }
    const id = assertNonEmptyString(mig.id, 'migrations.ordered[].id');
    const migPath = validateArchiveEntryPath(assertNonEmptyString(mig.path, 'migrations.ordered[].path'));
    if (migrationIds.has(id)) {
      throw new Error(`Duplicate migration id "${id}"`);
    }
    migrationIds.add(id);
    declaredMigrations.push({ id, path: migPath });
  }

  // 11. lifecycle
  if (!isPlainObject(raw.lifecycle)) {
    throw new Error('Manifest missing required "lifecycle" object');
  }
  const readinessPath = assertNonEmptyString(raw.lifecycle.readinessPath, 'lifecycle.readinessPath');
  if (!readinessPath.startsWith('/')) {
    throw new Error('lifecycle.readinessPath must start with "/"');
  }
  if (
    typeof raw.lifecycle.readinessTimeoutMs !== 'number' ||
    !Number.isInteger(raw.lifecycle.readinessTimeoutMs) ||
    raw.lifecycle.readinessTimeoutMs < 500 ||
    raw.lifecycle.readinessTimeoutMs > 30_000
  ) {
    throw new Error('lifecycle.readinessTimeoutMs must be an integer between 500 and 30000');
  }
  if (raw.lifecycle.disablePolicy !== 'block-traffic') {
    throw new Error('lifecycle.disablePolicy must be "block-traffic"');
  }
  if (raw.lifecycle.uninstallDataPolicy !== 'retain') {
    throw new Error('lifecycle.uninstallDataPolicy must be "retain" (destructive uninstall is forbidden)');
  }

  // 12. exports
  if (!Array.isArray(raw.exports)) {
    throw new Error('Manifest missing required "exports" array');
  }
  for (const exp of raw.exports) {
    if (!isPlainObject(exp)) {
      throw new Error('Each exports entry must be an object');
    }
    assertNonEmptyString(exp.contractId, 'exports[].contractId');
    const expVer = assertNonEmptyString(exp.version, 'exports[].version');
    if (!SEMVER_RE.test(expVer)) {
      throw new Error(`Invalid SemVer exports[].version "${expVer}"`);
    }
    const routePrefix = assertNonEmptyString(exp.routePrefix, 'exports[].routePrefix');
    if (!routePrefix.startsWith('/')) {
      throw new Error('exports[].routePrefix must start with "/"');
    }
    validateArchiveEntryPath(assertNonEmptyString(exp.schemaRef, 'exports[].schemaRef'));
  }

  // 5. frontend (optional)
  const hasFrontend = raw.frontend !== undefined;
  if (hasFrontend) {
    if (!isPlainObject(raw.frontend)) {
      throw new Error('Manifest "frontend" must be an object when provided');
    }
    assertNonEmptyString(raw.frontend.remoteName, 'frontend.remoteName');
    assertNonEmptyString(raw.frontend.entryFile, 'frontend.entryFile');
    if (!isPlainObject(raw.frontend.exposes)) {
      throw new Error('frontend.exposes must be an object');
    }
    if (!Array.isArray(raw.frontend.routes)) {
      throw new Error('frontend.routes must be an array');
    }
    if (!isPlainObject(raw.frontend.shared)) {
      throw new Error('frontend.shared must be an object');
    }
  }

  // 6. backend (optional)
  const hasBackend = raw.backend !== undefined;
  if (hasBackend) {
    if (!isPlainObject(raw.backend)) {
      throw new Error('Manifest "backend" must be an object when provided');
    }
    validateArchiveEntryPath(assertNonEmptyString(raw.backend.workerEntry, 'backend.workerEntry'));
    const backendReady = assertNonEmptyString(raw.backend.readinessPath, 'backend.readinessPath');
    if (!backendReady.startsWith('/')) {
      throw new Error('backend.readinessPath must start with "/"');
    }
    if (
      !Array.isArray(raw.backend.transportCapabilities) ||
      raw.backend.transportCapabilities.length === 0 ||
      raw.backend.transportCapabilities.some((tc) => typeof tc !== 'string' || !ALLOWED_TRANSPORTS.has(tc))
    ) {
      throw new Error('backend.transportCapabilities must contain valid transport capabilities');
    }
    if (!isPlainObject(raw.backend.routes)) {
      throw new Error('backend.routes must be an object');
    }
    const pubRoutes = raw.backend.routes.public;
    const admRoutes = raw.backend.routes.admin;
    if (!Array.isArray(pubRoutes) || !Array.isArray(admRoutes)) {
      throw new Error('backend.routes.public and backend.routes.admin must be arrays');
    }

    if (!isV2) {
      // OFFICIAL v1.0.0 validation (never auto-converts or requires v2 fields)
      for (const r of [...pubRoutes, ...admRoutes]) {
        if (!isPlainObject(r)) {
          throw new Error('v1 backend route entries must be objects');
        }
        assertNonEmptyString(r.method, 'backend.routes[].method');
        const p = assertNonEmptyString(r.path, 'backend.routes[].path');
        if (!p.startsWith('/')) {
          throw new Error(`backend route path must start with "/": ${p}`);
        }
      }
    } else {
      // Strict DRAFT v2.0.0 route policy validation
      const validateV2Group = (
        routes: unknown[],
        group: 'public' | 'admin' | 'broker'
      ): void => {
        const seenByMethod = new Map<string, PatternToken[][]>();
        for (const r of routes) {
          if (!isPlainObject(r)) {
            throw new Error(`v2 backend.routes.${group} entries must be objects`);
          }
          const method = assertNonEmptyString(r.method, `backend.routes.${group}[].method`);
          if (method === '*') {
            throw new Error(`Wildcard HTTP method "*" is forbidden in v2 backend.routes.${group}`);
          }
          const allowedMethods = group === 'public' ? PUBLIC_HTTP_METHODS : ADMIN_HTTP_METHODS;
          if (!allowedMethods.has(method)) {
            throw new Error(`Unsupported HTTP method "${method}" in v2 backend.routes.${group}`);
          }

          const tokens = parseCanonicalRoutePatternV2(r.path);
          const prevPatterns = seenByMethod.get(method) ?? [];
          for (const existing of prevPatterns) {
            if (routePatternsOverlap(existing, tokens)) {
              throw new Error(
                `Overlapping or duplicate v2 route in backend.routes.${group}: ${method} ${String(r.path)}`
              );
            }
          }
          prevPatterns.push(tokens);
          seenByMethod.set(method, prevPatterns);

          if (!Array.isArray(r.requiredScopes) || r.requiredScopes.length === 0) {
            throw new Error(
              `v2 backend.routes.${group} entry (${method} ${String(r.path)}) requires non-empty requiredScopes (no scope inference)`
            );
          }
          const requiredPrefix = group === 'public' ? `${slug}.public.` : `${slug}.`;
          for (const sc of r.requiredScopes) {
            if (
              typeof sc !== 'string' ||
              !SCOPE_TOKEN_RE.test(sc) ||
              !sc.startsWith(requiredPrefix) ||
              sc.includes('*') ||
              !declaredPermissions.has(sc)
            ) {
              throw new Error(
                `v2 backend.routes.${group} scope "${String(sc)}" must be declared in permissions under "${requiredPrefix}"`
              );
            }
          }

          if (group === 'broker') {
            if (!Array.isArray(r.authModes) || r.authModes.length === 0) {
              throw new Error(`v2 backend.routes.broker entry requires non-empty authModes`);
            }
            const seenModes = new Set<string>();
            for (const mode of r.authModes) {
              if (typeof mode !== 'string' || !BROKER_AUTH_MODES.has(mode) || seenModes.has(mode)) {
                throw new Error(`Invalid or duplicate broker authMode "${String(mode)}"`);
              }
              seenModes.add(mode);
            }
          }

          if (group === 'admin' && r.delegatedBrokerGrants !== undefined) {
            if (!Array.isArray(r.delegatedBrokerGrants) || r.delegatedBrokerGrants.length > 1) {
              throw new Error('v2 delegatedBrokerGrants must be an array with at most 1 grant per admin route');
            }
            if (r.delegatedBrokerGrants.length > 0 && !capabilitySet.has('inter-app.broker')) {
              throw new Error('delegatedBrokerGrants requires "inter-app.broker" in manifest.capabilities');
            }
            for (const grant of r.delegatedBrokerGrants) {
              if (!isPlainObject(grant)) {
                throw new Error('delegatedBrokerGrants entry must be an object');
              }
              const target = assertNonEmptyString(grant.target, 'delegatedBrokerGrants[].target');
              if (!declaredDepSlugs.has(target)) {
                throw new Error(`delegatedBrokerGrants target "${target}" is not a declared dependency`);
              }
              const gMethod = assertNonEmptyString(grant.method, 'delegatedBrokerGrants[].method');
              if (!ADMIN_HTTP_METHODS.has(gMethod)) {
                throw new Error(`Invalid delegatedBrokerGrants method "${gMethod}"`);
              }
              parseCanonicalRoutePatternV2(grant.path);
              if (!Array.isArray(grant.scopes) || grant.scopes.length === 0) {
                throw new Error('delegatedBrokerGrants[].scopes must be non-empty');
              }
              for (const gs of grant.scopes) {
                if (typeof gs !== 'string' || !SCOPE_TOKEN_RE.test(gs) || !gs.startsWith(`${target}.`) || gs.includes('*')) {
                  throw new Error(`Invalid delegatedBrokerGrants scope "${String(gs)}" for target "${target}"`);
                }
              }
            }
          }
        }
      };

      validateV2Group(pubRoutes, 'public');
      validateV2Group(admRoutes, 'admin');
      if (raw.backend.routes.broker !== undefined) {
        if (!Array.isArray(raw.backend.routes.broker)) {
          throw new Error('backend.routes.broker must be an array when provided');
        }
        validateV2Group(raw.backend.routes.broker, 'broker');
      }
    }
  }

  return {
    schemaVersion,
    contractStatus: isV2 ? 'DRAFT_V2_NOT_OFFICIAL' : 'OFFICIAL_V1',
    gatewayV2Eligible: isV2,
    slug,
    name,
    version,
    publisher,
    license,
    permissionsCount: declaredPermissions.size,
    requiredDependencies,
    optionalDependencies,
    declaredMigrations,
    hasFrontend,
    hasBackend,
  };
}

function collectSafeLocalFiles(sourceDir: string): Array<{ posixPath: string; buffer: Buffer }> {
  const realRoot = fs.realpathSync(sourceDir);
  const files: Array<{ posixPath: string; buffer: Buffer }> = [];
  const seenLowerPaths = new Set<string>();
  let totalBytes = 0;

  const walk = (currentDir: string, relPrefix: string, depth: number): void => {
    if (depth > PACK_LIMITS.MAX_DIR_DEPTH) {
      throw new Error(`Source directory exceeds maximum allowed nesting depth (${PACK_LIMITS.MAX_DIR_DEPTH})`);
    }
    const entries = fs.readdirSync(currentDir).sort((a, b) => a.localeCompare(b));
    for (const name of entries) {
      const fullPath = path.join(currentDir, name);
      const stat = fs.lstatSync(fullPath);

      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to package symbolic link: ${relPrefix ? `${relPrefix}/${name}` : name}`);
      }

      const relPosix = validateArchiveEntryPath(relPrefix ? `${relPrefix}/${name}` : name);
      const forbiddenReason = isForbiddenArtifactPath(relPosix);
      if (forbiddenReason) {
        throw new Error(`Refusing to package unsafe path "${relPosix}": ${forbiddenReason}`);
      }

      if (stat.isDirectory()) {
        walk(fullPath, relPosix, depth + 1);
        continue;
      }

      if (!stat.isFile()) {
        throw new Error(`Refusing to package non-regular filesystem entry: ${relPosix}`);
      }

      const resolvedFile = fs.realpathSync(fullPath);
      const relCheck = path.relative(realRoot, resolvedFile);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        throw new Error(`Path escapes source root directory: ${relPosix}`);
      }

      const lowerKey = relPosix.toLowerCase();
      if (seenLowerPaths.has(lowerKey)) {
        throw new Error(`Duplicate or case-colliding archive entry detected: ${relPosix}`);
      }
      seenLowerPaths.add(lowerKey);

      if (files.length + 1 > PACK_LIMITS.MAX_FILES) {
        throw new Error(`Source directory exceeds maximum file limit (${PACK_LIMITS.MAX_FILES})`);
      }
      if (stat.size > PACK_LIMITS.MAX_SINGLE_FILE_BYTES) {
        throw new Error(
          `File "${relPosix}" exceeds maximum single-file size (${PACK_LIMITS.MAX_SINGLE_FILE_BYTES} bytes)`
        );
      }
      totalBytes += stat.size;
      if (totalBytes > PACK_LIMITS.MAX_TOTAL_INPUT_BYTES) {
        throw new Error(
          `Total input bytes exceed maximum archive input cap (${PACK_LIMITS.MAX_TOTAL_INPUT_BYTES} bytes)`
        );
      }

      const buf = fs.readFileSync(fullPath);
      if (buf.byteLength > PACK_LIMITS.MAX_SINGLE_FILE_BYTES) {
        throw new Error(`File "${relPosix}" grew beyond size cap while reading`);
      }

      // Scan UTF-8 text files for embedded secrets fail-closed
      if (!buf.includes(0)) {
        const text = buf.toString('utf8');
        const secretHit = scanTextForSecrets(text);
        if (secretHit) {
          throw new Error(`Refusing to package file "${relPosix}": detected potential secret (${secretHit})`);
        }
      }

      files.push({ posixPath: relPosix, buffer: buf });
    }
  };

  walk(sourceDir, '', 0);
  return files;
}

export const packCommand = async (options: PackOptions = {}): Promise<PackResult> => {
  const baseCwd = path.resolve(options.cwd || process.cwd());
  const rawSourceDir = options.sourceDir || process.env.WEBBIOS_PACK_SOURCE;

  if (!rawSourceDir || !rawSourceDir.trim()) {
    throw new Error(
      'Missing source directory. Pass --source <dir> (or set WEBBIOS_PACK_SOURCE). Hardcoded external repository paths are forbidden.'
    );
  }

  const appSourceDir = path.resolve(baseCwd, rawSourceDir);
  if (!fs.existsSync(appSourceDir)) {
    throw new Error(`Source directory not found: ${appSourceDir}`);
  }
  const srcStat = fs.lstatSync(appSourceDir);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error('Source path must be a real local directory (symlinks are forbidden)');
  }

  const manifestFile = options.manifestPath
    ? path.resolve(baseCwd, options.manifestPath)
    : path.join(appSourceDir, 'app.manifest.json');

  if (!fs.existsSync(manifestFile)) {
    throw new Error(
      'Missing app.manifest.json. Local packaging requires an explicit OFFICIAL v1.0.0 (or --allow-draft-v2 DRAFT v2.0.0) manifest; synthetic 4-field manifest generation has been removed.'
    );
  }
  const manifestStat = fs.lstatSync(manifestFile);
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new Error('Manifest path must be a regular file (symlinks are forbidden)');
  }
  if (manifestStat.size > PACK_LIMITS.MAX_MANIFEST_BYTES) {
    throw new Error(`Manifest exceeds maximum size (${PACK_LIMITS.MAX_MANIFEST_BYTES} bytes)`);
  }

  const rawManifestText = fs.readFileSync(manifestFile, 'utf8');
  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(rawManifestText);
  } catch {
    throw new Error('Failed to parse app.manifest.json: invalid JSON');
  }

  const validatedManifest = validateAppManifest(parsedManifest, {
    allowDraftV2: options.allowDraftV2 === true,
  });

  const collected = collectSafeLocalFiles(appSourceDir);

  // If manifest was passed externally (outside sourceDir), include it verbatim at root app.manifest.json
  const hasRootManifest = collected.some((f) => f.posixPath.toLowerCase() === 'app.manifest.json');
  if (!hasRootManifest) {
    if (collected.length + 1 > PACK_LIMITS.MAX_FILES) {
      throw new Error(`Archive exceeds maximum file limit (${PACK_LIMITS.MAX_FILES})`);
    }
    collected.push({
      posixPath: 'app.manifest.json',
      buffer: Buffer.from(rawManifestText, 'utf8'),
    });
  }

  // Ensure every declared migration file exists inside collected archive entries
  const entrySet = new Set(collected.map((f) => f.posixPath));
  for (const mig of validatedManifest.declaredMigrations) {
    if (!entrySet.has(mig.path)) {
      throw new Error(`Declared migration file "${mig.path}" was not found in source directory`);
    }
  }

  const totalUncompressedBytes = collected.reduce((acc, f) => acc + f.buffer.byteLength, 0);
  if (totalUncompressedBytes > PACK_LIMITS.MAX_TOTAL_INPUT_BYTES) {
    throw new Error(`Total archive input exceeds ${PACK_LIMITS.MAX_TOTAL_INPUT_BYTES} bytes`);
  }

  const outputPath = path.resolve(
    baseCwd,
    options.outputFile || `${validatedManifest.slug}-v${validatedManifest.version}.zip`
  );

  // Prevent writing output archive inside the source directory being packaged
  const realSrc = fs.realpathSync(appSourceDir);
  const outDirReal = fs.existsSync(path.dirname(outputPath))
    ? fs.realpathSync(path.dirname(outputPath))
    : path.dirname(outputPath);
  const relOut = path.relative(realSrc, path.join(outDirReal, path.basename(outputPath)));
  if (!relOut.startsWith('..') && !path.isAbsolute(relOut)) {
    throw new Error('Output archive path must be outside the source directory');
  }

  if (fs.existsSync(outputPath)) {
    const outStat = fs.lstatSync(outputPath);
    if (outStat.isSymbolicLink()) {
      throw new Error(`Refusing to write to symlink output target: ${outputPath}`);
    }
    if (options.overwrite !== true) {
      throw new Error(
        `Output archive already exists: ${outputPath}. Overwriting is disabled by default; pass --overwrite explicitly to replace it.`
      );
    }
  }

  const zip = new AdmZip();
  for (const item of collected) {
    zip.addFile(item.posixPath, item.buffer);
  }
  const zipBuffer = zip.toBuffer();
  if (zipBuffer.byteLength > PACK_LIMITS.MAX_OUTPUT_ARCHIVE_BYTES) {
    throw new Error(
      `Compressed archive size (${zipBuffer.byteLength} bytes) exceeds maximum cap (${PACK_LIMITS.MAX_OUTPUT_ARCHIVE_BYTES} bytes)`
    );
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, zipBuffer, { flag: options.overwrite === true ? 'w' : 'wx' });

  const archiveSha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');

  console.log(chalk.green(`Local package created: ${outputPath}`));
  console.log(
    chalk.cyan(
      `Manifest: ${validatedManifest.slug}@${validatedManifest.version} | schemaVersion=${validatedManifest.schemaVersion} (${validatedManifest.contractStatus}) | gatewayV2Eligible=${validatedManifest.gatewayV2Eligible}`
    )
  );
  console.log(
    chalk.gray(
      `Entries: ${collected.length} | Uncompressed: ${totalUncompressedBytes}B | Archive: ${zipBuffer.byteLength}B | SHA-256: ${archiveSha256} | signedDescriptor: false`
    )
  );

  return {
    ok: true,
    outputPath,
    archiveSha256,
    archiveBytes: zipBuffer.byteLength,
    entryCount: collected.length,
    totalUncompressedBytes,
    signedDescriptor: false,
    manifest: validatedManifest,
  };
};
