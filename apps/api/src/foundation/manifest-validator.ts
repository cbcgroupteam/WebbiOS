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

import {
  Es256PublicJwk,
  importEs256PublicKey,
  signEs256CompactJwt,
  parseCompactJwtUnverified,
  verifyEs256Signature,
} from './delegation-jwt';

export const RELEASE_DESCRIPTOR_TYP = 'wb-release-descriptor+jwt';

const SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const HEX32_ID_RE = /\b[0-9a-f]{32}\b/i;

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
    remoteName: string;
    entryFile: string;
    exposes: Record<string, string>;
    routes: string[];
    shared: Record<string, string>;
  };
  backend?: {
    workerEntry: string;
    transportCapabilities: Array<'https-custom-domain' | 'service-binding' | 'wfp-dispatch'>;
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
  }>;
  resources: {
    d1?: { logicalName: string; required: boolean } | null;
    r2: Array<{ logicalName: string; access: 'public' | 'private' }>;
    kv: Array<{ logicalName: string }>;
    queues: Array<{ logicalName: string }>;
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
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
    errors.push('identity.slug must match ^[a-z][a-z0-9-]{1,31}$');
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

  if (!m.dependencies || !Array.isArray(m.dependencies.required) || !Array.isArray(m.dependencies.optional)) {
    errors.push('dependencies.required and dependencies.optional must be arrays');
  } else {
    for (const dep of [...m.dependencies.required, ...m.dependencies.optional]) {
      if (!dep || typeof dep.slug !== 'string' || !SLUG_RE.test(dep.slug) || !dep.contractId || !dep.versionRange) {
        errors.push('Each dependency must declare valid slug, contractId, and versionRange');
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
  if (!m.resources || typeof m.resources !== 'object') {
    errors.push('resources object is required');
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

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, manifest: m as AppManifestV1 };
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
  if (typeof payload.slug !== 'string' || !SLUG_RE.test(payload.slug)) {
    return { ok: false, code: 'INVALID_SLUG', error: 'Invalid slug in release descriptor' };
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
