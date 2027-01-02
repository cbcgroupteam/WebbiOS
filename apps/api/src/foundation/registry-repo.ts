/**
 * Local Installation Registry, Trusted Provisioned Host Mapping & Monotonic Revocation Epoch Repository.
 *
 * Security invariants:
 * - Trusted Host Verification: wb_provisioned_hosts ONLY accepts mappings verified from BOTH
 *   a cryptographically signed Layer 2A Release Descriptor AND a cryptographically signed
 *   Operator-Approved Deployment Adapter Plan bound to (slug, instanceId, originHost, workerScriptId,
 *   releaseDigest, installationEpoch). Stale signed plans cannot revive revoked mappings or register
 *   hosts outside an eligible installation lifecycle state.
 * - Controlled Activation State Machine: activateLocalInstallation() enforces allowed source states
 *   (installed_inactive | disabled | active; NEVER uninstalled or recovery_required), matches
 *   desired/observed version and digest, verifies an active trusted provisioned host for the same
 *   instance and digest, and applies CAS guards against concurrent epoch/state mutations.
 * - Strict Route Resolution: resolveActiveRouteTarget() returns a target ONLY when the installation is
 *   active with observed === desired version/digest AND the provisioned host is active for the exact
 *   expectedInstanceId and observed release digest.
 * - Monotonic revocation_epoch: enforced at BOTH application layer (guarded CAS update) and SQLite
 *   triggers (next_epoch > current_epoch, zero tombstone deletion).
 * - Live Cloudflare provisioning state is NOT called or verified here (`liveProvisionVerification: 'NOT_VERIFIED'`).
 */

import { compareSemverRc, probeExecutorHealth } from './executor-prerequisite';
import {
  type PublicAddressConflictKind,
  validateAppPublicAddress,
} from './public-address';
import {
  Es256PublicJwk,
  importEs256PublicKey,
  parseCompactJwtUnverified,
  sha256HexString,
  signEs256CompactJwt,
  validatePublicEs256Jwk,
  verifyEs256Signature,
} from './delegation-jwt';
import {
  ReleaseDescriptorPayload,
  compareSemVer,
  isValidCanonicalReleaseSlug,
  satisfiesSemVerRange,
  validateAppManifestV2,
  verifySignedReleaseDescriptor,
} from './manifest-validator';
import { timingSafeEqualStrings } from '../utils/crypto';

export const ADAPTER_PLAN_TYP = 'wb-adapter-plan+jwt';

export type InstallationStatus =
  | 'installed_inactive'
  | 'active'
  | 'disabled'
  | 'uninstalled'
  | 'recovery_required';

const ACTIVATABLE_SOURCE_STATUSES = new Set<InstallationStatus>([
  'installed_inactive',
  'disabled',
  'active',
]);

const HOST_REGISTRABLE_STATUSES = new Set<InstallationStatus>([
  'installed_inactive',
  'disabled',
  'active',
]);

export interface OperatorAdapterPlanPayload {
  schemaVersion: '1.0.0';
  planId: string;
  slug: string;
  instanceId: string;
  originHost: string;
  workerScriptId: string;
  releaseDigest: string;
  installationEpoch: number;
  workersDevDisabled: true;
  previewUrlsDisabled: true;
  approvedBy: string;
  approvedAt: number;
}

export interface LocalInstallationRecord {
  slug: string;
  release_id: string;
  desired_version: string;
  observed_version: string | null;
  desired_digest: string;
  observed_digest: string | null;
  status: InstallationStatus;
  revocation_epoch: number;
  manifest_json: string;
  routes_allowlist_json: string;
  dependencies_json: string;
  asset_integrity_json: string;
  last_readiness_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ProvisionedHostRecord {
  origin_host: string;
  slug: string;
  instance_id: string;
  worker_script_id: string;
  release_digest: string;
  descriptor_kid: string;
  adapter_plan_id: string;
  status: 'provisioned' | 'revoked';
  provisioned_at: string;
  revoked_at: string | null;
}

const SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const WORKER_SCRIPT_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const DNS_HOSTNAME_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

function isValidIsoTimestamp(value: string): boolean {
  return typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

function isSqliteConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /SQLITE_CONSTRAINT|UNIQUE constraint failed|PRIMARY KEY constraint failed|CHECK constraint failed/i.test(msg);
}

const ACCOUNT_WORKERS_DEV_SUFFIX_RE = /^[a-z0-9][a-z0-9-]{0,62}\.workers\.dev$/;
const WORKER_SINGLE_LABEL_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const INSTANCE_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,28}$/;

export const DEFAULT_RESERVED_APP_SUBDOMAINS = Object.freeze([
  'api',
  'admin',
  'executor',
  'www',
  'mail',
  'ns1',
  'ns2',
  'core',
  'webbios-core',
  'webbios-executor',
] as const);

/**
 * Check whether a `GATEWAY_ALLOWED_ZONE_SUFFIX` is strictly an account-scoped Cloudflare
 * `*.workers.dev` suffix (`<accountSubdomain>.workers.dev`, never bare `workers.dev`).
 */
export function isAccountScopedWorkersDevSuffix(suffix: string | undefined | null): boolean {
  if (typeof suffix !== 'string') return false;
  const clean = suffix.trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  return ACCOUNT_WORKERS_DEV_SUFFIX_RE.test(clean);
}

/**
 * Determine whether `originHost` uses the bounded `workers-dev-account-bound` transport profile.
 */
export function isAccountScopedWorkersDevHost(host: string): boolean {
  const normalized = typeof host === 'string' ? host.trim().toLowerCase().replace(/\.+$/, '') : '';
  return normalized.endsWith('.workers.dev');
}

/**
 * Determine whether an Instance is ready to plan/claim/run independent Apps under either:
 * 1. Verified Custom Domain Mode (`CORE_DOMAIN_MODE=custom_domain` & `CORE_DOMAIN_READINESS=verified`), OR
 * 2. Account-Bound Free Domain Mode (`CORE_DOMAIN_MODE=free_domain` & valid account-scoped
 *    `GATEWAY_ALLOWED_ZONE_SUFFIX` = `.<accountSubdomain>.workers.dev`) per `ADR-TRANSPORT-001 v1.1.0`.
 */
export function isAppTransportReady(env: {
  CORE_DOMAIN_MODE?: string;
  CORE_DOMAIN_READINESS?: string;
  GATEWAY_ALLOWED_ZONE_SUFFIX?: string;
}): boolean {
  const mode = (env.CORE_DOMAIN_MODE || 'free_domain').trim();
  const readiness = (env.CORE_DOMAIN_READINESS || 'pending').trim();
  if (mode === 'custom_domain' && readiness === 'verified') {
    return true;
  }
  if (mode === 'free_domain' && isAccountScopedWorkersDevSuffix(env.GATEWAY_ALLOWED_ZONE_SUFFIX)) {
    return true;
  }
  return false;
}

/**
 * Verify that an App manifest declares the required `transportCapabilities` entry for `originHost`.
 */
export function verifyManifestTransportCapabilityForHost(
  manifest: ValidatedAppManifestV2,
  originHost: string
): { ok: true; transportType: 'https-custom-domain' | 'workers-dev-account-bound' } | { ok: false; code: string; error: string } {
  const caps = Array.isArray(manifest.backend?.transportCapabilities) ? manifest.backend.transportCapabilities : [];
  if (isAccountScopedWorkersDevHost(originHost)) {
    if (!caps.includes('workers-dev-account-bound')) {
      return {
        ok: false,
        code: 'FREE_DOMAIN_TRANSPORT_UNSUPPORTED',
        error: `App "${manifest.identity.slug}@${manifest.identity.version}" does not declare "workers-dev-account-bound" transport capability required for Free Domain Mode.`,
      };
    }
    return { ok: true, transportType: 'workers-dev-account-bound' };
  }
  if (!caps.includes('https-custom-domain')) {
    return {
      ok: false,
      code: 'CUSTOM_DOMAIN_TRANSPORT_UNSUPPORTED',
      error: `App "${manifest.identity.slug}@${manifest.identity.version}" does not declare "https-custom-domain" transport capability.`,
    };
  }
  return { ok: true, transportType: 'https-custom-domain' };
}

export function isValidProvisionedOriginHost(
  host: string,
  allowedZoneSuffix?: string,
  options: { requireZoneSuffix?: boolean } = {}
): { ok: true; normalizedHost: string } | { ok: false; error: string } {
  if (typeof host !== 'string') {
    return { ok: false, error: 'originHost must be a string' };
  }
  const normalized = host.trim().toLowerCase();
  if (
    !normalized ||
    normalized.includes('://') ||
    normalized.includes('/') ||
    normalized.includes(':') ||
    normalized.includes('@') ||
    normalized.includes('*')
  ) {
    return { ok: false, error: 'originHost must be a bare DNS hostname without scheme, port, path, or wildcards' };
  }
  if (normalized === 'localhost' || normalized.endsWith('.localhost') || IPV4_RE.test(normalized)) {
    return { ok: false, error: 'originHost must not be localhost or an IP address' };
  }
  if (normalized.endsWith('.pages.dev') || normalized === 'pages.dev' || normalized === 'workers.dev') {
    return { ok: false, error: 'originHost must not be pages.dev or bare workers.dev' };
  }
  const cleanSuffix = typeof allowedZoneSuffix === 'string' ? allowedZoneSuffix.trim().toLowerCase().replace(/^\.+/, '') : '';
  if (normalized.endsWith('.workers.dev')) {
    // Bounded `ADR-TRANSPORT-001 v1.1.0` Free Domain Mode: permit `*.workers.dev` ONLY when
    // `allowedZoneSuffix` is strictly pinned to an exact account subdomain (`<acct>.workers.dev`)
    // AND `normalized` is a single-label worker hostname directly under that exact account subdomain.
    if (!ACCOUNT_WORKERS_DEV_SUFFIX_RE.test(cleanSuffix)) {
      return { ok: false, error: 'originHost must be a provisioned Custom Domain, never workers.dev or pages.dev' };
    }
    const expectedDotSuffix = `.${cleanSuffix}`;
    if (!normalized.endsWith(expectedDotSuffix)) {
      return { ok: false, error: `originHost "${normalized}" is outside allowed account workers.dev subdomain ".${cleanSuffix}"` };
    }
    const workerLabel = normalized.slice(0, normalized.length - expectedDotSuffix.length);
    if (!WORKER_SINGLE_LABEL_RE.test(workerLabel)) {
      return { ok: false, error: `originHost "${normalized}" must be a single-label worker name under ".${cleanSuffix}"` };
    }
    return { ok: true, normalizedHost: normalized };
  }
  if (!DNS_HOSTNAME_RE.test(normalized)) {
    return { ok: false, error: `Invalid DNS hostname format: "${normalized}"` };
  }
  if (options.requireZoneSuffix && !cleanSuffix) {
    return { ok: false, error: 'GATEWAY_ALLOWED_ZONE_SUFFIX must be configured before binding custom domain hosts' };
  }
  if (cleanSuffix) {
    if (!DNS_HOSTNAME_RE.test(cleanSuffix) || !normalized.endsWith(`.${cleanSuffix}`)) {
      return { ok: false, error: `originHost "${normalized}" is outside allowed instance zone ".${cleanSuffix}"` };
    }
  }
  return { ok: true, normalizedHost: normalized };
}

export async function signOperatorAdapterPlan(
  plan: OperatorAdapterPlanPayload,
  kid: string,
  privateKey: CryptoKey
): Promise<string> {
  return signEs256CompactJwt(
    { alg: 'ES256', typ: ADAPTER_PLAN_TYP, kid },
    plan as unknown as Record<string, unknown>,
    privateKey
  );
}

export async function verifyOperatorAdapterPlan(params: {
  adapterPlanJwt: string;
  resolveAdapterKey: (kid: string) => Promise<Es256PublicJwk | null>;
  allowedZoneSuffix?: string;
}): Promise<
  | { ok: true; kid: string; plan: OperatorAdapterPlanPayload }
  | { ok: false; code: string; error: string }
> {
  const parsed = parseCompactJwtUnverified(params.adapterPlanJwt);
  if (!parsed) {
    return { ok: false, code: 'MALFORMED_ADAPTER_PLAN', error: 'Malformed operator adapter plan JWT' };
  }
  const { header, payload, signingInput, signatureBytes } = parsed;
  if (header.alg !== 'ES256' || header.typ !== ADAPTER_PLAN_TYP) {
    return { ok: false, code: 'INVALID_ADAPTER_HEADER', error: 'Adapter plan must use ES256 and wb-adapter-plan+jwt' };
  }
  if (typeof header.kid !== 'string' || !header.kid.trim()) {
    return { ok: false, code: 'MISSING_ADAPTER_KID', error: 'Adapter plan missing signing kid' };
  }

  const pubJwk = await params.resolveAdapterKey(header.kid);
  if (!pubJwk) {
    return { ok: false, code: 'UNTRUSTED_ADAPTER_KEY', error: 'Adapter signing key not trusted or revoked' };
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await importEs256PublicKey(pubJwk);
  } catch {
    return { ok: false, code: 'INVALID_ADAPTER_KEY', error: 'Invalid adapter public key' };
  }

  const valid = await verifyEs256Signature(signingInput, signatureBytes, cryptoKey);
  if (!valid) {
    return { ok: false, code: 'INVALID_ADAPTER_SIGNATURE', error: 'Adapter plan signature verification failed' };
  }

  if (payload.schemaVersion !== '1.0.0') {
    return { ok: false, code: 'UNSUPPORTED_ADAPTER_SCHEMA', error: 'Unsupported adapter plan schemaVersion' };
  }
  if (typeof payload.planId !== 'string' || !payload.planId.trim()) {
    return { ok: false, code: 'MISSING_PLAN_ID', error: 'Adapter plan missing planId' };
  }
  if (typeof payload.slug !== 'string' || !SLUG_RE.test(payload.slug)) {
    return { ok: false, code: 'INVALID_PLAN_SLUG', error: 'Adapter plan has invalid slug' };
  }
  if (typeof payload.instanceId !== 'string' || !payload.instanceId.trim()) {
    return { ok: false, code: 'MISSING_INSTANCE_ID', error: 'Adapter plan missing instanceId' };
  }
  if (typeof payload.workerScriptId !== 'string' || !WORKER_SCRIPT_RE.test(payload.workerScriptId)) {
    return { ok: false, code: 'INVALID_WORKER_SCRIPT_ID', error: 'Adapter plan has invalid workerScriptId' };
  }
  if (typeof payload.releaseDigest !== 'string' || !SHA256_HEX_RE.test(payload.releaseDigest)) {
    return { ok: false, code: 'INVALID_RELEASE_DIGEST', error: 'Adapter plan releaseDigest must be 64-hex SHA-256' };
  }
  if (
    typeof payload.installationEpoch !== 'number' ||
    !Number.isInteger(payload.installationEpoch) ||
    payload.installationEpoch < 1
  ) {
    return { ok: false, code: 'INVALID_INSTALLATION_EPOCH', error: 'Adapter plan requires integer installationEpoch >= 1' };
  }
  if (payload.workersDevDisabled !== true || payload.previewUrlsDisabled !== true) {
    return {
      ok: false,
      code: 'ALTERNATE_ENDPOINTS_NOT_DISABLED',
      error: 'Adapter plan must attest workersDevDisabled=true and previewUrlsDisabled=true',
    };
  }
  if (typeof payload.approvedBy !== 'string' || !payload.approvedBy.trim()) {
    return { ok: false, code: 'MISSING_APPROVER', error: 'Adapter plan missing approvedBy' };
  }
  if (typeof payload.approvedAt !== 'number' || !Number.isFinite(payload.approvedAt) || payload.approvedAt <= 0) {
    return { ok: false, code: 'INVALID_APPROVED_AT', error: 'Adapter plan requires positive approvedAt epoch timestamp' };
  }

  const hostCheck = isValidProvisionedOriginHost(String(payload.originHost || ''), params.allowedZoneSuffix);
  if (!hostCheck.ok) {
    return {
      ok: false,
      code: 'INVALID_ORIGIN_HOST',
      error: (hostCheck as { ok: false; error: string }).error,
    };
  }

  const plan: OperatorAdapterPlanPayload = {
    schemaVersion: '1.0.0',
    planId: payload.planId,
    slug: payload.slug,
    instanceId: payload.instanceId,
    originHost: (hostCheck as { ok: true; normalizedHost: string }).normalizedHost,
    workerScriptId: payload.workerScriptId,
    releaseDigest: payload.releaseDigest,
    installationEpoch: payload.installationEpoch,
    workersDevDisabled: true,
    previewUrlsDisabled: true,
    approvedBy: payload.approvedBy,
    approvedAt: payload.approvedAt,
  };

  return { ok: true, kid: header.kid, plan };
}

/**
 * Register a trusted provisioned host mapping ONLY after verifying:
 * 1. Signed Layer 2A Release Descriptor
 * 2. Signed Operator-Approved Deployment Adapter Plan bound to exact slug, instanceId, host, worker,
 *    releaseDigest, and current installation revocation_epoch
 * 3. Atomic SQLite/D1 guarded INSERT ... SELECT ... ON CONFLICT DO UPDATE enforcing ALL database
 *    invariants inside the write statement itself (no pre-read reliance):
 *    - Active/staged lifecycle eligibility in wb_local_installations (NEVER uninstalled/recovery_required)
 *    - Exact desired_version, desired_digest, and revocation_epoch match
 *    - Instance binding & cross-slug origin_host ownership non-conflict
 *    - Anti-resurrection guard on revoked rows (new adapter_plan_id AND approvedAt > revoked_at)
 *    - Concurrent registration conflict guard (cannot silently clobber an active host for the same release)
 * 4. Affected-row verification (changes === 1) + post-write fail-closed consistency read.
 *
 * NOTE: Makes zero live Cloudflare calls; live DNS/Worker provisioning remains NOT_VERIFIED here.
 */
export async function registerTrustedProvisionedHost(
  db: D1Database,
  params: {
    signedDescriptorJwt: string;
    signedAdapterPlanJwt: string;
    expectedInstanceId: string;
    allowedZoneSuffix?: string;
    resolvePublisherKey: (kid: string) => Promise<Es256PublicJwk | null>;
    resolveAdapterKey: (kid: string) => Promise<Es256PublicJwk | null>;
    nowIso?: string;
  }
): Promise<
  | {
      ok: true;
      host: ProvisionedHostRecord;
      liveProvisionVerification: 'NOT_VERIFIED';
    }
  | { ok: false; code: string; error: string }
> {
  const descRes = await verifySignedReleaseDescriptor({
    descriptorJwt: params.signedDescriptorJwt,
    resolvePublisherKey: params.resolvePublisherKey,
  });
  if (!descRes.ok) {
    const errRes = descRes as { ok: false; code: string; error: string };
    return { ok: false, code: errRes.code, error: errRes.error };
  }
  const verifiedDesc = descRes as { ok: true; kid: string; descriptor: ReleaseDescriptorPayload };
  if (verifiedDesc.descriptor.artifactType !== 'app') {
    return { ok: false, code: 'NOT_AN_APP_DESCRIPTOR', error: 'Provisioned host mapping requires an app release descriptor' };
  }

  const planRes = await verifyOperatorAdapterPlan({
    adapterPlanJwt: params.signedAdapterPlanJwt,
    resolveAdapterKey: params.resolveAdapterKey,
    allowedZoneSuffix: params.allowedZoneSuffix,
  });
  if (!planRes.ok) {
    const errRes = planRes as { ok: false; code: string; error: string };
    return { ok: false, code: errRes.code, error: errRes.error };
  }

  const { descriptor } = verifiedDesc;
  const { plan } = planRes as { ok: true; kid: string; plan: OperatorAdapterPlanPayload };

  if (plan.instanceId !== params.expectedInstanceId) {
    return { ok: false, code: 'INSTANCE_BINDING_MISMATCH', error: 'Adapter plan instanceId does not match this instance' };
  }
  if (plan.slug !== descriptor.slug) {
    return { ok: false, code: 'SLUG_BINDING_MISMATCH', error: 'Adapter plan slug does not match signed release descriptor' };
  }
  if (plan.releaseDigest !== descriptor.bundleSha256) {
    return { ok: false, code: 'DIGEST_BINDING_MISMATCH', error: 'Adapter plan releaseDigest does not match signed release descriptor' };
  }

  const nowIso = params.nowIso ?? new Date().toISOString();
  if (!isValidIsoTimestamp(nowIso)) {
    return { ok: false, code: 'INVALID_TIMESTAMP', error: 'nowIso must be a valid ISO-8601 timestamp' };
  }

  // Single atomic guarded write: ALL lifecycle, epoch, release, instance, ownership,
  // anti-resurrection (revoked_at & planId), and concurrent-registration invariants are
  // evaluated inside SQLite's write lock with ZERO reliance on pre-reads.
  let changes = 0;
  try {
    const writeRes = await db
      .prepare(
        `INSERT INTO wb_provisioned_hosts
          (origin_host, slug, instance_id, worker_script_id, release_digest, descriptor_kid, adapter_plan_id, status, provisioned_at, revoked_at)
         SELECT
          ?1, ?2, ?3, ?4, ?5, ?6, ?7, 'provisioned', ?8, NULL
         FROM wb_local_installations i
         WHERE i.slug = ?2
           AND i.status IN ('installed_inactive', 'disabled', 'active')
           AND i.desired_version = ?9
           AND i.desired_digest = ?5
           AND i.revocation_epoch = ?10
           AND NOT EXISTS (
             SELECT 1 FROM wb_provisioned_hosts o
             WHERE o.origin_host = ?1
               AND o.slug != ?2
           )
         ON CONFLICT(origin_host) DO UPDATE SET
          instance_id = excluded.instance_id,
          worker_script_id = excluded.worker_script_id,
          release_digest = excluded.release_digest,
          descriptor_kid = excluded.descriptor_kid,
          adapter_plan_id = excluded.adapter_plan_id,
          status = 'provisioned',
          provisioned_at = excluded.provisioned_at,
          revoked_at = NULL
         WHERE wb_provisioned_hosts.slug = excluded.slug
           AND wb_provisioned_hosts.instance_id = excluded.instance_id
           AND (
             (
               wb_provisioned_hosts.status = 'revoked'
               AND wb_provisioned_hosts.adapter_plan_id != excluded.adapter_plan_id
               AND wb_provisioned_hosts.revoked_at IS NOT NULL
               AND unixepoch(wb_provisioned_hosts.revoked_at, 'subsec') IS NOT NULL
               AND ?11 > unixepoch(wb_provisioned_hosts.revoked_at, 'subsec')
             )
             OR (
               wb_provisioned_hosts.status = 'provisioned'
               AND wb_provisioned_hosts.release_digest != excluded.release_digest
               AND wb_provisioned_hosts.adapter_plan_id != excluded.adapter_plan_id
             )
           )
         ON CONFLICT(slug) DO UPDATE SET
          origin_host = excluded.origin_host,
          instance_id = excluded.instance_id,
          worker_script_id = excluded.worker_script_id,
          release_digest = excluded.release_digest,
          descriptor_kid = excluded.descriptor_kid,
          adapter_plan_id = excluded.adapter_plan_id,
          status = 'provisioned',
          provisioned_at = excluded.provisioned_at,
          revoked_at = NULL
         WHERE wb_provisioned_hosts.instance_id = excluded.instance_id
           AND (
             (
               wb_provisioned_hosts.status = 'revoked'
               AND wb_provisioned_hosts.adapter_plan_id != excluded.adapter_plan_id
               AND wb_provisioned_hosts.revoked_at IS NOT NULL
               AND unixepoch(wb_provisioned_hosts.revoked_at, 'subsec') IS NOT NULL
               AND ?11 > unixepoch(wb_provisioned_hosts.revoked_at, 'subsec')
             )
             OR (
               wb_provisioned_hosts.status = 'provisioned'
               AND wb_provisioned_hosts.release_digest != excluded.release_digest
               AND wb_provisioned_hosts.adapter_plan_id != excluded.adapter_plan_id
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM wb_provisioned_hosts o
             WHERE o.origin_host = excluded.origin_host
               AND o.slug != wb_provisioned_hosts.slug
           )`
      )
      .bind(
        plan.originHost,
        plan.slug,
        plan.instanceId,
        plan.workerScriptId,
        plan.releaseDigest,
        verifiedDesc.kid,
        plan.planId,
        nowIso,
        descriptor.version,
        plan.installationEpoch,
        plan.approvedAt
      )
      .run();
    changes = Number(writeRes.meta?.changes ?? 0);
  } catch (err) {
    if (!isSqliteConstraintError(err)) {
      throw err;
    }
    changes = 0;
  }

  if (changes !== 1) {
    // Post-rejection read-only diagnosis (fail-closed: NEVER returns ok: true)
    const installation = (await db
      .prepare(
        `SELECT slug, status, desired_version, desired_digest, revocation_epoch
         FROM wb_local_installations
         WHERE slug = ?1
         LIMIT 1`
      )
      .bind(plan.slug)
      .first()) as Pick<
      LocalInstallationRecord,
      'slug' | 'status' | 'desired_version' | 'desired_digest' | 'revocation_epoch'
    > | null;

    if (!installation) {
      return {
        ok: false,
        code: 'INSTALLATION_NOT_FOUND',
        error: `Cannot register provisioned host without staged local installation for "${plan.slug}"`,
      };
    }
    if (!HOST_REGISTRABLE_STATUSES.has(installation.status)) {
      return {
        ok: false,
        code: 'INVALID_LIFECYCLE_STATE',
        error: `Cannot register or revive provisioned host while installation is "${installation.status}"`,
      };
    }
    if (installation.desired_version !== descriptor.version || installation.desired_digest !== descriptor.bundleSha256) {
      return {
        ok: false,
        code: 'INSTALLATION_RELEASE_MISMATCH',
        error: 'Signed descriptor version/digest does not match installation desired release',
      };
    }
    if (plan.installationEpoch !== installation.revocation_epoch) {
      return {
        ok: false,
        code: 'STALE_PLAN_EPOCH',
        error: `Adapter plan epoch (${plan.installationEpoch}) does not match current installation revocation_epoch (${installation.revocation_epoch})`,
      };
    }

    const hostOwner = (await db
      .prepare(`SELECT slug FROM wb_provisioned_hosts WHERE origin_host = ?1 LIMIT 1`)
      .bind(plan.originHost)
      .first()) as { slug: string } | null;

    if (hostOwner && hostOwner.slug !== plan.slug) {
      return {
        ok: false,
        code: 'ORIGIN_HOST_CONFLICT',
        error: `originHost "${plan.originHost}" is already bound to another app`,
      };
    }

    const existingHost = (await db
      .prepare(`SELECT * FROM wb_provisioned_hosts WHERE slug = ?1 LIMIT 1`)
      .bind(plan.slug)
      .first()) as ProvisionedHostRecord | null;

    if (existingHost) {
      if (existingHost.instance_id !== plan.instanceId) {
        return {
          ok: false,
          code: 'INSTANCE_BINDING_MISMATCH',
          error: 'Existing host mapping belongs to a different instanceId',
        };
      }
      if (existingHost.status === 'revoked') {
        if (existingHost.adapter_plan_id === plan.planId) {
          return {
            ok: false,
            code: 'STALE_REVOKED_PLAN_REPLAY',
            error: `Refusing to revive revoked host mapping with previously revoked plan "${plan.planId}"`,
          };
        }
        const revokedMs = existingHost.revoked_at ? Date.parse(existingHost.revoked_at) : Number.NaN;
        if (!existingHost.revoked_at || !Number.isFinite(revokedMs) || plan.approvedAt * 1000 <= revokedMs) {
          return {
            ok: false,
            code: 'STALE_PLAN_PRE_REVOCATION',
            error: 'Refusing to revive host mapping with an adapter plan approved at or before host revocation',
          };
        }
      }
      if (existingHost.status === 'provisioned') {
        return {
          ok: false,
          code: 'CONCURRENT_REGISTRATION_CONFLICT',
          error: 'Refusing to overwrite an active provisioned host mapping for the same release or plan without prior revocation',
        };
      }
    }

    return {
      ok: false,
      code: 'REGISTRATION_CONFLICT',
      error: 'Atomic host registration guard rejected write due to concurrent state mutation',
    };
  }

  // Post-write fail-closed verification against both host & installation tables
  const saved = (await db
    .prepare(
      `SELECT
         h.origin_host,
         h.slug,
         h.instance_id,
         h.worker_script_id,
         h.release_digest,
         h.descriptor_kid,
         h.adapter_plan_id,
         h.status,
         h.provisioned_at,
         h.revoked_at
       FROM wb_provisioned_hosts h
       INNER JOIN wb_local_installations i ON i.slug = h.slug
       WHERE h.slug = ?1
         AND h.origin_host = ?2
         AND h.instance_id = ?3
         AND h.worker_script_id = ?4
         AND h.release_digest = ?5
         AND h.descriptor_kid = ?6
         AND h.adapter_plan_id = ?7
         AND h.status = 'provisioned'
         AND h.revoked_at IS NULL
         AND i.status IN ('installed_inactive', 'disabled', 'active')
         AND i.desired_version = ?8
         AND i.desired_digest = ?5
         AND i.revocation_epoch = ?9
       LIMIT 1`
    )
    .bind(
      plan.slug,
      plan.originHost,
      plan.instanceId,
      plan.workerScriptId,
      plan.releaseDigest,
      verifiedDesc.kid,
      plan.planId,
      descriptor.version,
      plan.installationEpoch
    )
    .first()) as ProvisionedHostRecord | null;

  if (!saved) {
    return {
      ok: false,
      code: 'POST_WRITE_VERIFICATION_FAILED',
      error: 'Host registration post-write consistency verification failed due to concurrent state change',
    };
  }

  return {
    ok: true,
    host: saved,
    liveProvisionVerification: 'NOT_VERIFIED',
  };
}

/**
 * Revoke a provisioned host mapping and atomically bump revocation_epoch + disable active routing
 * so stale signed plans from the prior epoch can never resurrect the revoked host.
 */
export async function revokeProvisionedHost(
  db: D1Database,
  params: { slug: string; nowIso?: string }
): Promise<{ ok: true; revocationEpoch: number } | { ok: false; error: string }> {
  if (!SLUG_RE.test(params.slug)) {
    return { ok: false, error: `Invalid app slug: ${params.slug}` };
  }
  const nowIso = params.nowIso ?? new Date().toISOString();
  if (!isValidIsoTimestamp(nowIso)) {
    return { ok: false, error: 'nowIso must be a valid ISO-8601 timestamp' };
  }

  const batchRes = await db.batch([
    db
      .prepare(
        `UPDATE wb_provisioned_hosts
         SET status = 'revoked',
             revoked_at = CASE
               WHEN revoked_at IS NULL
                 OR unixepoch(revoked_at, 'subsec') IS NULL
                 OR unixepoch(?1, 'subsec') > unixepoch(revoked_at, 'subsec')
               THEN ?1
               ELSE revoked_at
             END
         WHERE slug = ?2
           AND EXISTS (SELECT 1 FROM wb_local_installations WHERE slug = ?2)`
      )
      .bind(nowIso, params.slug),
    db
      .prepare(
        `UPDATE wb_local_installations
         SET status = CASE WHEN status = 'active' THEN 'disabled' ELSE status END,
             revocation_epoch = revocation_epoch + 1,
             updated_at = ?1
         WHERE slug = ?2`
      )
      .bind(nowIso, params.slug),
  ]);

  if (Number(batchRes[1]?.meta?.changes ?? 0) !== 1) {
    return { ok: false, error: `Installation not found: ${params.slug}` };
  }

  const row = (await db
    .prepare(`SELECT revocation_epoch FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(params.slug)
    .first()) as { revocation_epoch: number } | null;

  if (!row) {
    return { ok: false, error: `Installation not found after revocation: ${params.slug}` };
  }

  return { ok: true, revocationEpoch: row.revocation_epoch };
}

export async function createOrStageLocalInstallation(
  db: D1Database,
  params: {
    slug: string;
    releaseId: string;
    version: string;
    digest: string;
    manifestJson: string;
    routesAllowlistJson: string;
    dependenciesJson: string;
    assetIntegrityJson: string;
    nowIso?: string;
  }
): Promise<LocalInstallationRecord> {
  if (!SLUG_RE.test(params.slug)) {
    throw new Error(`Invalid app slug: ${params.slug}`);
  }
  const nowIso = params.nowIso ?? new Date().toISOString();
  if (!isValidIsoTimestamp(nowIso)) {
    throw new Error('nowIso must be a valid ISO-8601 timestamp');
  }

  // Single atomic D1 batch eliminates pre-read TOCTOU:
  // 1. Fresh install if no tombstone exists (INSERT OR IGNORE, epoch = 1)
  // 2. Reinstall if tombstone is `uninstalled` (clears observed_*, strictly increments revocation_epoch)
  // 3. Stage update if installation is in active/disabled/installed_inactive (preserves revocation_epoch)
  // Fails closed if installation is `recovery_required` (total changes = 0).
  const batchRes = await db.batch([
    db
      .prepare(
        `INSERT OR IGNORE INTO wb_local_installations
          (slug, release_id, desired_version, desired_digest, status, revocation_epoch, manifest_json, routes_allowlist_json, dependencies_json, asset_integrity_json, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, 'installed_inactive', 1, ?5, ?6, ?7, ?8, ?9, ?9)`
      )
      .bind(
        params.slug,
        params.releaseId,
        params.version,
        params.digest,
        params.manifestJson,
        params.routesAllowlistJson,
        params.dependenciesJson,
        params.assetIntegrityJson,
        nowIso
      ),
    db
      .prepare(
        `UPDATE wb_local_installations
         SET release_id = ?1,
             desired_version = ?2,
             desired_digest = ?3,
             observed_version = NULL,
             observed_digest = NULL,
             status = 'installed_inactive',
             revocation_epoch = revocation_epoch + 1,
             manifest_json = ?4,
             routes_allowlist_json = ?5,
             dependencies_json = ?6,
             asset_integrity_json = ?7,
             updated_at = ?8
         WHERE slug = ?9 AND status = 'uninstalled'`
      )
      .bind(
        params.releaseId,
        params.version,
        params.digest,
        params.manifestJson,
        params.routesAllowlistJson,
        params.dependenciesJson,
        params.assetIntegrityJson,
        nowIso,
        params.slug
      ),
    db
      .prepare(
        `UPDATE wb_local_installations
         SET release_id = ?1,
             desired_version = ?2,
             desired_digest = ?3,
             manifest_json = ?4,
             routes_allowlist_json = ?5,
             dependencies_json = ?6,
             asset_integrity_json = ?7,
             updated_at = ?8
         WHERE slug = ?9 AND status IN ('installed_inactive', 'disabled', 'active')`
      )
      .bind(
        params.releaseId,
        params.version,
        params.digest,
        params.manifestJson,
        params.routesAllowlistJson,
        params.dependenciesJson,
        params.assetIntegrityJson,
        nowIso,
        params.slug
      ),
  ]);

  const totalChanges =
    Number(batchRes[0]?.meta?.changes ?? 0) +
    Number(batchRes[1]?.meta?.changes ?? 0) +
    Number(batchRes[2]?.meta?.changes ?? 0);

  if (totalChanges === 0) {
    throw new Error(`Cannot stage installation "${params.slug}" in its current lifecycle state (e.g. recovery_required)`);
  }

  const record = (await db
    .prepare(`SELECT * FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(params.slug)
    .first()) as LocalInstallationRecord | null;

  if (!record) {
    throw new Error(`Installation not found after staging: ${params.slug}`);
  }
  return record;
}

export async function markInstallationRecoveryRequired(
  db: D1Database,
  slug: string,
  nowIso: string = new Date().toISOString()
): Promise<{ ok: boolean; error?: string }> {
  if (!SLUG_RE.test(slug)) {
    return { ok: false, error: `Invalid app slug: ${slug}` };
  }
  if (!isValidIsoTimestamp(nowIso)) {
    return { ok: false, error: 'nowIso must be a valid ISO-8601 timestamp' };
  }
  const res = await db
    .prepare(
      `UPDATE wb_local_installations
       SET status = 'recovery_required',
           revocation_epoch = revocation_epoch + 1,
           updated_at = ?1
       WHERE slug = ?2 AND status != 'uninstalled'`
    )
    .bind(nowIso, slug)
    .run();
  if (Number(res.meta?.changes ?? 0) !== 1) {
    return { ok: false, error: `Installation not found or already uninstalled: ${slug}` };
  }
  return { ok: true };
}

/**
 * Controlled activation transition with strict state machine, version/digest, trusted host, and CAS guards.
 *
 * Fail-closed invariants:
 * - Only allowed from `installed_inactive`, `disabled`, or `active` (NEVER `uninstalled` or `recovery_required`).
 * - Requires exact match on desired_version === observedVersion AND desired_digest === observedDigest.
 * - Requires exact CAS match on expectedRevocationEpoch (and optional expectedCurrentStatus).
 * - Atomically requires an active (`status = 'provisioned'`) host in wb_provisioned_hosts matching
 *   (slug, instance_id = expectedInstanceId, release_digest = observedDigest).
 */
export async function activateLocalInstallation(
  db: D1Database,
  params: {
    slug: string;
    expectedInstanceId: string;
    observedVersion: string;
    observedDigest: string;
    expectedRevocationEpoch: number;
    expectedCurrentStatus?: 'installed_inactive' | 'disabled' | 'active';
    nowIso?: string;
  }
): Promise<
  | { ok: true; record: LocalInstallationRecord }
  | { ok: false; code: string; error: string }
> {
  if (!SLUG_RE.test(params.slug)) {
    return { ok: false, code: 'INVALID_SLUG', error: `Invalid app slug: ${params.slug}` };
  }
  if (!params.expectedInstanceId?.trim()) {
    return { ok: false, code: 'MISSING_INSTANCE_ID', error: 'expectedInstanceId is required for activation' };
  }
  if (!params.observedVersion?.trim() || !SHA256_HEX_RE.test(params.observedDigest || '')) {
    return { ok: false, code: 'INVALID_OBSERVED_RELEASE', error: 'Valid observedVersion and 64-hex observedDigest are required' };
  }
  if (!Number.isInteger(params.expectedRevocationEpoch) || params.expectedRevocationEpoch < 1) {
    return { ok: false, code: 'INVALID_EPOCH', error: 'expectedRevocationEpoch must be an integer >= 1' };
  }
  if (
    params.expectedCurrentStatus !== undefined &&
    !ACTIVATABLE_SOURCE_STATUSES.has(params.expectedCurrentStatus)
  ) {
    return {
      ok: false,
      code: 'INVALID_STATE_TRANSITION',
      error: `State "${String(params.expectedCurrentStatus)}" cannot transition directly to active`,
    };
  }

  const nowIso = params.nowIso ?? new Date().toISOString();
  if (!isValidIsoTimestamp(nowIso)) {
    return { ok: false, code: 'INVALID_TIMESTAMP', error: 'nowIso must be a valid ISO-8601 timestamp' };
  }
  const statusFilter = params.expectedCurrentStatus ?? null;

  const res = await db
    .prepare(
      `UPDATE wb_local_installations
       SET status = 'active',
           observed_version = ?1,
           observed_digest = ?2,
           last_readiness_at = ?3,
           updated_at = ?3
       WHERE slug = ?4
         AND status IN ('installed_inactive', 'disabled', 'active')
         AND (?5 IS NULL OR status = ?5)
         AND desired_version = ?1
         AND desired_digest = ?2
         AND revocation_epoch = ?6
         AND EXISTS (
           SELECT 1 FROM wb_provisioned_hosts h
           WHERE h.slug = wb_local_installations.slug
             AND h.instance_id = ?7
             AND h.release_digest = ?2
             AND h.status = 'provisioned'
         )`
    )
    .bind(
      params.observedVersion,
      params.observedDigest,
      nowIso,
      params.slug,
      statusFilter,
      params.expectedRevocationEpoch,
      params.expectedInstanceId
    )
    .run();

  if (res.meta?.changes !== 1) {
    // Diagnose fail-closed rejection reason accurately
    const current = (await db
      .prepare(`SELECT status, desired_version, desired_digest, revocation_epoch FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
      .bind(params.slug)
      .first()) as Pick<
      LocalInstallationRecord,
      'status' | 'desired_version' | 'desired_digest' | 'revocation_epoch'
    > | null;

    if (!current) {
      return { ok: false, code: 'INSTALLATION_NOT_FOUND', error: `Installation not found: ${params.slug}` };
    }
    if (!ACTIVATABLE_SOURCE_STATUSES.has(current.status)) {
      return {
        ok: false,
        code: 'INVALID_STATE_TRANSITION',
        error: `Cannot activate installation directly from status "${current.status}"`,
      };
    }
    if (statusFilter !== null && current.status !== statusFilter) {
      return {
        ok: false,
        code: 'STATE_CONFLICT',
        error: `Concurrent state change detected: expected "${statusFilter}", observed "${current.status}"`,
      };
    }
    if (current.revocation_epoch !== params.expectedRevocationEpoch) {
      return {
        ok: false,
        code: 'EPOCH_CONFLICT',
        error: `Concurrent revocation_epoch change detected: expected ${params.expectedRevocationEpoch}, observed ${current.revocation_epoch}`,
      };
    }
    if (current.desired_version !== params.observedVersion || current.desired_digest !== params.observedDigest) {
      return {
        ok: false,
        code: 'VERSION_OR_DIGEST_MISMATCH',
        error: 'Observed version/digest does not match staged desired version/digest',
      };
    }
    return {
      ok: false,
      code: 'MISSING_OR_STALE_PROVISIONED_HOST',
      error: 'Activation blocked: no trusted provisioned host matching slug, instanceId, and observedDigest',
    };
  }

  // Post-update fail-closed verification (ensures both installation & trusted provisioned host remain consistent)
  const record = (await db
    .prepare(
      `SELECT i.*
       FROM wb_local_installations i
       INNER JOIN wb_provisioned_hosts h ON h.slug = i.slug
       WHERE i.slug = ?1
         AND i.status = 'active'
         AND i.desired_version = ?2
         AND i.desired_digest = ?3
         AND i.observed_version = ?2
         AND i.observed_digest = ?3
         AND i.revocation_epoch = ?4
         AND h.status = 'provisioned'
         AND h.instance_id = ?5
         AND h.release_digest = ?3
       LIMIT 1`
    )
    .bind(
      params.slug,
      params.observedVersion,
      params.observedDigest,
      params.expectedRevocationEpoch,
      params.expectedInstanceId
    )
    .first()) as LocalInstallationRecord | null;

  if (!record) {
    return {
      ok: false,
      code: 'POST_UPDATE_VERIFICATION_FAILED',
      error: 'Activation post-update state verification failed',
    };
  }

  return { ok: true, record };
}

/**
 * Guarded atomic monotonic revocation_epoch bump (CAS + SQL trigger).
 * Rejects any attempt where nextEpoch <= expectedCurrentEpoch or concurrent update already moved epoch.
 */
export async function bumpRevocationEpoch(
  db: D1Database,
  params: { slug: string; expectedCurrentEpoch: number; nextEpoch: number; nowIso?: string }
): Promise<
  | { ok: true; revocationEpoch: number }
  | { ok: false; code: 'INVALID_EPOCH' | 'EPOCH_CONFLICT'; error: string }
> {
  if (
    !Number.isInteger(params.expectedCurrentEpoch) ||
    !Number.isInteger(params.nextEpoch) ||
    params.expectedCurrentEpoch < 1 ||
    params.nextEpoch <= params.expectedCurrentEpoch
  ) {
    return {
      ok: false,
      code: 'INVALID_EPOCH',
      error: `Monotonic epoch violation: nextEpoch (${params.nextEpoch}) must be strictly greater than expectedCurrentEpoch (${params.expectedCurrentEpoch})`,
    };
  }

  const nowIso = params.nowIso ?? new Date().toISOString();
  if (!isValidIsoTimestamp(nowIso)) {
    return {
      ok: false,
      code: 'EPOCH_CONFLICT',
      error: 'nowIso must be a valid ISO-8601 timestamp',
    };
  }
  const res = await db
    .prepare(
      `UPDATE wb_local_installations
       SET revocation_epoch = ?1, updated_at = ?2
       WHERE slug = ?3 AND revocation_epoch = ?4 AND revocation_epoch < ?1`
    )
    .bind(params.nextEpoch, nowIso, params.slug, params.expectedCurrentEpoch)
    .run();

  if (Number(res.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      code: 'EPOCH_CONFLICT',
      error: 'Concurrent update or missing installation prevented atomic revocation_epoch bump',
    };
  }

  return { ok: true, revocationEpoch: params.nextEpoch };
}

export async function disableLocalInstallation(
  db: D1Database,
  slug: string,
  nowIso: string = new Date().toISOString()
): Promise<{ ok: true; revocationEpoch: number } | { ok: false; error: string }> {
  if (!SLUG_RE.test(slug)) {
    return { ok: false, error: `Invalid app slug: ${slug}` };
  }
  if (!isValidIsoTimestamp(nowIso)) {
    return { ok: false, error: 'nowIso must be a valid ISO-8601 timestamp' };
  }
  const res = await db
    .prepare(
      `UPDATE wb_local_installations
       SET status = 'disabled',
           revocation_epoch = revocation_epoch + 1,
           updated_at = ?1
       WHERE slug = ?2 AND status IN ('active', 'installed_inactive', 'disabled')`
    )
    .bind(nowIso, slug)
    .run();

  if (Number(res.meta?.changes ?? 0) !== 1) {
    return { ok: false, error: `Installation not found or cannot be disabled: ${slug}` };
  }
  const row = (await db
    .prepare(`SELECT revocation_epoch FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(slug)
    .first()) as { revocation_epoch: number } | null;
  if (!row) {
    return { ok: false, error: `Installation not found after disable: ${slug}` };
  }
  return { ok: true, revocationEpoch: row.revocation_epoch };
}

/**
 * Non-destructive uninstall: preserves installation tombstone (never DELETEs row),
 * atomically increments revocation_epoch, revokes active host routing, and marks resources as `retained`.
 */
export async function uninstallLocalInstallationRetainData(
  db: D1Database,
  slug: string,
  nowIso: string = new Date().toISOString()
): Promise<{ ok: true; revocationEpoch: number; dataRetained: true } | { ok: false; error: string }> {
  if (!SLUG_RE.test(slug)) {
    return { ok: false, error: `Invalid app slug: ${slug}` };
  }
  if (!isValidIsoTimestamp(nowIso)) {
    return { ok: false, error: 'nowIso must be a valid ISO-8601 timestamp' };
  }

  const batchRes = await db.batch([
    db
      .prepare(
        `UPDATE wb_local_installations
         SET status = 'uninstalled',
             revocation_epoch = revocation_epoch + 1,
             updated_at = ?1
         WHERE slug = ?2`
      )
      .bind(nowIso, slug),
    db
      .prepare(
        `UPDATE wb_provisioned_hosts
         SET status = 'revoked',
             revoked_at = CASE
               WHEN revoked_at IS NULL
                 OR unixepoch(revoked_at, 'subsec') IS NULL
                 OR unixepoch(?1, 'subsec') > unixepoch(revoked_at, 'subsec')
               THEN ?1
               ELSE revoked_at
             END
         WHERE slug = ?2
           AND EXISTS (SELECT 1 FROM wb_local_installations WHERE slug = ?2)`
      )
      .bind(nowIso, slug),
    db
      .prepare(
        `UPDATE wb_local_resources
         SET status = 'retained', updated_at = ?1
         WHERE slug = ?2 AND status = 'active'
           AND EXISTS (SELECT 1 FROM wb_local_installations WHERE slug = ?2)`
      )
      .bind(nowIso, slug),
  ]);

  if (Number(batchRes[0]?.meta?.changes ?? 0) !== 1) {
    return { ok: false, error: `Installation not found: ${slug}` };
  }

  const row = (await db
    .prepare(`SELECT revocation_epoch FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(slug)
    .first()) as { revocation_epoch: number } | null;

  if (!row) {
    return { ok: false, error: `Installation not found after uninstall: ${slug}` };
  }

  return { ok: true, revocationEpoch: row.revocation_epoch, dataRetained: true };
}

/**
 * Strict fail-closed active route resolution (single D1 JOIN query).
 * Returns a route target ONLY when:
 * - Installation is `active` with non-null observed version/digest matching desired version/digest
 * - Provisioned host is `provisioned` (not revoked), matches exact `expectedInstanceId`,
 *   matches exact `observed_digest`, and passes hostname validation
 */
export async function resolveActiveRouteTarget(
  db: D1Database,
  params: { slug: string; expectedInstanceId: string; allowedZoneSuffix?: string }
): Promise<{
  slug: string;
  originHost: string;
  instanceId: string;
  workerScriptId: string;
  observedVersion: string;
  observedDigest: string;
  revocationEpoch: number;
  manifestJson: string;
  routesAllowlistJson: string;
  dependenciesJson: string;
  assetIntegrityJson: string;
} | null> {
  if (!SLUG_RE.test(params.slug) || !params.expectedInstanceId?.trim()) {
    return null;
  }

  const row = (await db
    .prepare(
      `SELECT
         i.slug AS slug,
         h.origin_host AS originHost,
         h.instance_id AS instanceId,
         h.worker_script_id AS workerScriptId,
         i.observed_version AS observedVersion,
         i.observed_digest AS observedDigest,
         i.revocation_epoch AS revocationEpoch,
         i.manifest_json AS manifestJson,
         i.routes_allowlist_json AS routesAllowlistJson,
         i.dependencies_json AS dependenciesJson,
         i.asset_integrity_json AS assetIntegrityJson
       FROM wb_local_installations i
       INNER JOIN wb_provisioned_hosts h ON h.slug = i.slug
       WHERE i.slug = ?1
         AND i.status = 'active'
         AND i.observed_version IS NOT NULL
         AND i.observed_digest IS NOT NULL
         AND i.observed_version = i.desired_version
         AND i.observed_digest = i.desired_digest
         AND i.revocation_epoch >= 1
         AND h.status = 'provisioned'
         AND h.instance_id = ?2
         AND h.release_digest = i.observed_digest
       LIMIT 1`
    )
    .bind(params.slug, params.expectedInstanceId)
    .first()) as {
    slug: string;
    originHost: string;
    instanceId: string;
    workerScriptId: string;
    observedVersion: string;
    observedDigest: string;
    revocationEpoch: number;
    manifestJson: string;
    routesAllowlistJson: string;
    dependenciesJson: string;
    assetIntegrityJson: string;
  } | null;

  if (!row) return null;
  if (!row.manifestJson?.trim() || !row.routesAllowlistJson?.trim()) return null;
  const hostCheck = isValidProvisionedOriginHost(row.originHost, params.allowedZoneSuffix);
  if (!hostCheck.ok) return null;

  return row;
}

// ============================================================
// Lifecycle Operation Journal, Guards, Resources & Helpers
// (Strictly uses existing 0017 schema — zero ad-hoc DDL)
// ============================================================

export const OPERATION_ENVELOPE_VERSION = '1.0.0' as const;
export const OPERATION_RECEIPT_TYP = 'wb-operation-receipt+jwt' as const;
export const DEFAULT_CORE_RELEASE_SLUG = 'webbios-core' as const;
export const CORE_API_ARTIFACT_KEY = 'apps/api/dist/index.js' as const;
export const CORE_DASHBOARD_ARTIFACT_KEY = 'apps/dashboard/dist/index.html' as const;
export const OBSERVED_CORE_SETTING_KEY = 'instance.runtime.observed_core' as const;
export const DOMAIN_GUIDANCE_SEEN_PREFIX = 'ui.domain_guidance_seen.' as const;
export const RESERVED_SETTING_PREFIXES = Object.freeze([
  'instance.runtime.',
  'ui.domain_guidance_seen.',
  'cloudflare.',
  'system.executor.',
  'system.signing.',
]);

export function isReservedSettingKey(key: string): boolean {
  const normalized = String(key || '').trim().toLowerCase();
  if (!normalized) return true;
  return RESERVED_SETTING_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export type JournalOperationType =
  | 'install'
  | 'update'
  | 'disable'
  | 'uninstall'
  | 'reinstall'
  | 'rollback'
  | 'core_update';

export type JournalOperationState =
  | 'planned'
  | 'approved'
  | 'locked_executing'
  | 'verifying'
  | 'succeeded'
  | 'failed'
  | 'compensated'
  | 'recovery_required';

export interface OperationJournalRow {
  op_id: string;
  instance_lock_key: string;
  operation_type: JournalOperationType;
  operation_subtype?: string | null;
  target_slug: string;
  plan_hash: string;
  state: JournalOperationState;
  steps_json: string;
  created_at: string;
  updated_at: string;
}

export interface LocalResourceRecord {
  id: string;
  slug: string;
  logical_name: string;
  resource_type: 'd1' | 'r2' | 'kv';
  physical_ref: string;
  retention_policy: 'retain';
  status: 'active' | 'retained' | 'purged';
  created_at: string;
  updated_at: string;
}

export interface InstanceBindingSnapshot {
  instanceId: string;
  domainMode: 'free_domain' | 'custom_domain';
  domainReadiness: 'verified' | 'pending' | 'failed';
  adminOrigin: string;
  apiOrigin: string;
  apiBaseUrl: string;
}

export interface DependencySnapshotEntry {
  slug: string;
  status: string;
  observedVersion: string | null;
  revocationEpoch: number;
}

export interface InstalledAppSnapshotEntry {
  slug: string;
  status: string;
  desiredVersion: string;
  observedVersion: string | null;
  revocationEpoch: number;
}

export interface RetainedResourceSnapshotEntry {
  logicalName: string;
  resourceType: 'd1' | 'r2' | 'kv';
  physicalRef: string;
  status: string;
}

export interface OperationReceiptReservation {
  kid: string;
  receiptNonce: string;
  receiptSha256: string;
  reservedAt: string;
}

export interface CoreRuntimeEnvInput {
  CORE_RELEASE_VERSION?: string;
  CORE_API_VERSION?: string;
  CORE_API_RELEASE_DIGEST?: string;
  CORE_DASHBOARD_VERSION?: string;
  CORE_DASHBOARD_RELEASE_DIGEST?: string;
  CORE_SDK_COMPAT_VERSION?: string;
  CORE_OVERLAY_CONFIG_VERSION?: string;
  CORE_OVERLAY_DIGEST?: string;
}

export function extractSignedCoreComponentDigests(
  descriptor: ReleaseDescriptorPayload
):
  | { ok: true; apiDigest: string; dashboardDigest: string }
  | { ok: false; code: 'CORE_SIGNED_COMPONENT_CONTRACT_ABSENT'; error: string } {
  if (descriptor.artifactType !== 'core' || descriptor.slug !== DEFAULT_CORE_RELEASE_SLUG) {
    return {
      ok: false,
      code: 'CORE_SIGNED_COMPONENT_CONTRACT_ABSENT',
      error: 'Descriptor is not a canonical webbios-core release descriptor.',
    };
  }
  const manifest = descriptor.assetIntegrityManifest;
  const rawApi = manifest && typeof manifest === 'object' ? manifest[CORE_API_ARTIFACT_KEY] : undefined;
  const rawDash = manifest && typeof manifest === 'object' ? manifest[CORE_DASHBOARD_ARTIFACT_KEY] : undefined;
  const apiDigest = typeof rawApi === 'string' ? rawApi.trim().toLowerCase() : '';
  const dashboardDigest = typeof rawDash === 'string' ? rawDash.trim().toLowerCase() : '';
  if (!SHA256_HEX_RE.test(apiDigest) || !SHA256_HEX_RE.test(dashboardDigest)) {
    return {
      ok: false,
      code: 'CORE_SIGNED_COMPONENT_CONTRACT_ABSENT',
      error:
        `Signed Layer 2A release descriptor lacks required publisher-signed SHA-256 digests for ` +
        `"${CORE_API_ARTIFACT_KEY}" and "${CORE_DASHBOARD_ARTIFACT_KEY}". ` +
        'Core update planning/dispatch is deferred fail-closed (caller-supplied component digests are forbidden).',
    };
  }
  return { ok: true, apiDigest, dashboardDigest };
}

function normalizeExactHttpsOrigin(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.origin !== trimmed) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

export function resolveInstanceBindingSnapshot(env: {
  CORE_INSTANCE_ID?: string;
  CORE_DOMAIN_MODE?: string;
  CORE_DOMAIN_READINESS?: string;
  CORE_ADMIN_ORIGIN?: string;
  CORE_API_ORIGIN?: string;
}): InstanceBindingSnapshot | null {
  const instanceId = (env.CORE_INSTANCE_ID || '').trim();
  const adminOrigin = normalizeExactHttpsOrigin(env.CORE_ADMIN_ORIGIN);
  const apiOrigin = normalizeExactHttpsOrigin(env.CORE_API_ORIGIN);
  if (!instanceId || !SAFE_ID_RE.test(instanceId) || !adminOrigin || !apiOrigin) {
    return null;
  }
  const rawMode = (env.CORE_DOMAIN_MODE || 'free_domain').trim();
  if (rawMode !== 'free_domain' && rawMode !== 'custom_domain') {
    return null;
  }
  const rawReadiness = (env.CORE_DOMAIN_READINESS || (rawMode === 'free_domain' ? 'verified' : 'pending')).trim();
  if (rawReadiness !== 'verified' && rawReadiness !== 'pending' && rawReadiness !== 'failed') {
    return null;
  }
  return {
    instanceId,
    domainMode: rawMode,
    domainReadiness: rawReadiness,
    adminOrigin,
    apiOrigin,
    apiBaseUrl: `${apiOrigin}/v1/admin`,
  };
}

export function isSameInstanceBinding(
  a: InstanceBindingSnapshot | null | undefined,
  b: InstanceBindingSnapshot | null | undefined
): boolean {
  if (!a || !b) return false;
  return (
    a.instanceId === b.instanceId &&
    a.domainMode === b.domainMode &&
    a.domainReadiness === b.domainReadiness &&
    a.adminOrigin === b.adminOrigin &&
    a.apiOrigin === b.apiOrigin &&
    a.apiBaseUrl === b.apiBaseUrl
  );
}

export async function captureDependencySnapshot(
  db: D1Database,
  requiredDeps: Array<{ slug: string }>
): Promise<DependencySnapshotEntry[]> {
  const slugs = Array.from(new Set(requiredDeps.map((d) => d.slug).filter((s) => s && s !== 'core'))).sort();
  const entries: DependencySnapshotEntry[] = [];
  for (const slug of slugs) {
    const row = (await db
      .prepare(`SELECT slug, status, observed_version, revocation_epoch FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
      .bind(slug)
      .first()) as { slug: string; status: string; observed_version: string | null; revocation_epoch: number } | null;
    if (row) {
      entries.push({
        slug: row.slug,
        status: row.status,
        observedVersion: row.observed_version ?? null,
        revocationEpoch: Number(row.revocation_epoch),
      });
    }
  }
  return entries;
}

export async function captureInstalledAppsSnapshot(db: D1Database): Promise<InstalledAppSnapshotEntry[]> {
  const res = await db
    .prepare(
      `SELECT slug, status, desired_version, observed_version, revocation_epoch
       FROM wb_local_installations
       WHERE status != 'uninstalled'
       ORDER BY slug ASC`
    )
    .all();
  const rows = (res.results ?? []) as unknown as Array<{
    slug: string;
    status: string;
    desired_version: string;
    observed_version: string | null;
    revocation_epoch: number;
  }>;
  return rows.map((r) => ({
    slug: r.slug,
    status: r.status,
    desiredVersion: r.desired_version,
    observedVersion: r.observed_version ?? null,
    revocationEpoch: Number(r.revocation_epoch),
  }));
}

export interface MaterialMigrationItem {
  id: string;
  sha256: string;
}

export interface MaterialResourceEffect {
  logicalName: string;
  resourceType: 'worker' | 'pages' | 'd1' | 'r2' | 'kv' | 'custom_domain';
  action: 'create' | 'update' | 'reuse' | 'retain';
}

export interface MaterialCompatibilityItem {
  slug: string;
  status: string;
  requiredRange: string | null;
  compatible: boolean;
}

export interface MaterialCompatibilityReport {
  allCompatible: boolean;
  requiredCoreRange?: string | null;
  activeCoreVersion?: string | null;
  checks: MaterialCompatibilityItem[];
}

export interface MaterialPlanMetadata {
  schemaVersion: '1.0.0';
  targetReleaseId: string;
  targetDigest: string;
  manifestSha256: string | null;
  coreApiReleaseDigest: string | null;
  coreDashboardReleaseDigest: string | null;
  expectedOverlayConfigVersion: number | null;
  targetOriginHost: string | null;
  compatibilityReport: MaterialCompatibilityReport;
  resourceDiff: MaterialResourceEffect[];
  migrations: MaterialMigrationItem[];
}

export interface SanitizedMaterialSummary {
  complete: boolean;
  reason?: string;
  targetReleaseId: string | null;
  targetDigest: string | null;
  manifestSha256: string | null;
  coreApiReleaseDigest: string | null;
  coreDashboardReleaseDigest: string | null;
  expectedOverlayConfigVersion: number | null;
  targetOriginHost: string | null;
  compatibilityReport: MaterialCompatibilityReport | null;
  resourceDiff: MaterialResourceEffect[] | null;
  migrations: MaterialMigrationItem[] | null;
}

export interface ImmutableOperationPlanPayload {
  schemaVersion: '1.0.0';
  opId: string;
  instanceId: string;
  instanceLockKey: string;
  operationType: Exclude<JournalOperationType, 'rollback'> | 'attach_address';
  artifactType: 'core' | 'app';
  targetSlug: string;
  targetReleaseId: string;
  targetVersion: string;
  targetDigest: string;
  manifestSha256: string | null;
  manifestJson: string | null;
  routesAllowlistJson: string | null;
  dependenciesJson: string | null;
  assetIntegrityJson: string | null;
  descriptorJwt: string;
  targetOriginHost: string | null;
  publicAddressHostname?: string | null;
  publicAddressLabel?: string | null;
  targetWorkerScriptId?: string | null;
  resourceRefs: Array<{ logicalName: string; resourceType: 'd1' | 'r2' | 'kv'; physicalRef: string }>;
  coreApiVersion: string | null;
  coreApiReleaseDigest: string | null;
  coreDashboardVersion: string | null;
  coreDashboardReleaseDigest: string | null;
  expectedOverlayConfigVersion: number | null;
  expectedStatus: string | null;
  expectedRevocationEpoch: number | null;
  expectedDesiredVersion?: string | null;
  expectedObservedVersion: string | null;
  expectedObservedDigest: string | null;
  expectedCoreReleaseVersion?: string | null;
  expectedPrevCoreApiDigest?: string | null;
  expectedPrevCoreDashboardDigest?: string | null;
  expectedPrevOverlayConfigVersion?: number | null;
  expectedPrevOverlayDigest?: string | null;
  expectedInstanceBinding?: InstanceBindingSnapshot | null;
  expectedDependencySnapshot?: DependencySnapshotEntry[];
  expectedInstalledAppsSnapshot?: InstalledAppSnapshotEntry[];
  expectedRetainedResourcesSnapshot?: RetainedResourceSnapshotEntry[];
  materialMetadata?: MaterialPlanMetadata;
  quiesceOnDeploy: boolean;
  createdBySub: string;
  createdBySid: string;
  nonce: string;
  createdAt: string;
  expiresAt: string;
  repair?: {
    sourceOpId: string;
    sourcePlanHash: string;
    observedApiDigest: string;
    observedDashboardDigest: string;
  };
  /** 5.6.2: Signed owner-initiated return-to-previous intent (mutually exclusive with `repair`). */
  returnToPrevious?: {
    sourceOpId: string;
    sourcePlanHash: string;
  };
  /** L2 (Issue #81): Same-version Core Worker R2 storage bind (no migrations, no Dashboard change). */
  r2StorageBind?: boolean;
}

export interface OperationApprovalPayload {
  expectedPlanHash: string;
  approvedBySub: string;
  approvedBySid: string;
  approvedAt: string;
  approvalNonce: string;
  approvalExpiresAt: string;
}

export interface OperationClaimPayload {
  claimId: string;
  claimedBy: string;
  claimedAt: string;
  claimNonce: string;
  effectiveInstallationEpoch?: number | null;
  leaseExpiresAt?: string | null;
  lastHeartbeatAt?: string | null;
}

export interface StoppedExecutorEvidence {
  observedStatus: 'terminated' | 'errored' | 'complete' | 'manual_verified';
  claimId: string;
  verifiedAt: string;
  executorInstanceId?: string | null;
}

export interface RestoreObservedCoreEvidence {
  coreReleaseVersion: string;
  apiVersion: string;
  apiReleaseDigest: string;
  dashboardVersion: string;
  dashboardReleaseDigest: string;
  overlayConfigVersion: number;
  overlayDigest: string;
  verifiedAt: string;
}

export interface ReceiptProvisionedResource {
  logicalName: string;
  resourceType: 'd1' | 'r2' | 'kv';
  physicalRef: string;
}

export interface ReceiptAppliedMigration {
  id: string;
  sha256: string;
}

export interface ReceiptAppClientPublicKey {
  kid: string;
  publicJwk: Es256PublicJwk;
}

export interface OperationDispatchRecord {
  dispatchedAt: string;
  accepted: boolean;
  httpStatus: number | null;
  externalRef: string | null;
  note: string;
  errorCode?: string | null;
  resetAtUtc?: string | null;
}

export interface OperationReceiptPayload {
  schemaVersion: '1.0.0';
  iss: string;
  aud: string; // expectedInstanceId
  opId: string;
  planHash: string;
  claimId: string;
  receiptNonce: string;
  outcome: 'succeeded' | 'failed' | 'recovery_required';
  sideEffectsStarted: boolean;
  readinessVerified: boolean;
  readinessCheckedAt: string | null;
  deploymentId: string | null;
  observedAppVersion?: string | null;
  observedAppDigest?: string | null;
  observedCoreReleaseVersion?: string | null;
  observedApiVersion?: string | null;
  observedApiDigest?: string | null;
  observedDashboardVersion?: string | null;
  observedDashboardDigest?: string | null;
  overlayConfigVersion?: number | null;
  overlayDigest?: string | null;
  observedInstanceId?: string | null;
  observedDomainMode?: 'free_domain' | 'custom_domain' | null;
  observedAdminOrigin?: string | null;
  observedApiOrigin?: string | null;
  observedApiBaseUrl?: string | null;
  signedAdapterPlanJwt?: string | null;
  publicAddressHostname?: string | null;
  publicAddressAlreadyAttached?: boolean;
  publicAddressConflictKind?: PublicAddressConflictKind | null;
  provisionedResources?: ReceiptProvisionedResource[] | null;
  appliedMigrations?: ReceiptAppliedMigration[] | null;
  appClientPublicKey?: ReceiptAppClientPublicKey | null;
  failureCode?: string | null;
  failureMessage?: string | null;
  errorCode?: string | null;
  errorDetail?: string | null;
  reconcileFromRecovery?: boolean;
  /** 5.5.1: Optional signed proof of verified return to the previous version. */
  returned?: {
    previousVersion: string;
    previousDigest: string;
    workerVersionId: string;
    pagesDeploymentId: string | null;
    verifiedAt: string;
  };
  iat: number;
  exp: number;
}

const SAFE_RECEIPT_FAILURE_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const MAX_RECEIPT_DIAGNOSTIC_CHARS = 512;

export function sanitizeReceiptFailureCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_RECEIPT_FAILURE_CODE_RE.test(trimmed)) return null;
  return trimmed;
}

export function sanitizeReceiptDiagnosticMessage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw
    // Strip ASCII control chars (CR/LF/NUL/etc.) to prevent log/UI injection
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  // Redact compact JWTs, Bearer tokens, URL basic-auth credentials, and secret key-value assignments
  cleaned = cleaned
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/(https?:\/\/)[^/\s:@]+:[^@\s]+@/gi, '$1[REDACTED]@')
    .replace(
      /\b(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|password|secret)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[REDACTED]'
    );
  if (cleaned.length > MAX_RECEIPT_DIAGNOSTIC_CHARS) {
    cleaned = `${cleaned.slice(0, MAX_RECEIPT_DIAGNOSTIC_CHARS - 3)}...`;
  }
  return cleaned || null;
}

export function resolveReceiptFailureDiagnostics(
  receipt: Pick<OperationReceiptPayload, 'failureCode' | 'failureMessage' | 'errorCode' | 'errorDetail'>
): { readonly failureCode: string | null; readonly failureMessage: string | null } {
  const failureCode = sanitizeReceiptFailureCode(receipt.failureCode) ?? sanitizeReceiptFailureCode(receipt.errorCode);
  const failureMessage =
    sanitizeReceiptDiagnosticMessage(receipt.failureMessage) ?? sanitizeReceiptDiagnosticMessage(receipt.errorDetail);
  return { failureCode, failureMessage };
}

export interface OperationStepLog {
  at: string;
  state: JournalOperationState;
  event: string;
  detail?: string;
}

export interface OperationInterruptionFenceRecord {
  fencedBySub: string;
  fencedBySid: string;
  fencedAt: string;
  claimId: string;
  hadReceiptReservation: boolean;
  reason: string;
}

export interface OperationJournalEnvelope {
  envelopeVersion: '1.0.0';
  plan: ImmutableOperationPlanPayload;
  approval: OperationApprovalPayload | null;
  approvalHash: string | null;
  dispatch: OperationDispatchRecord | null;
  claim: OperationClaimPayload | null;
  receiptReservation?: OperationReceiptReservation | null;
  interruptionFence?: OperationInterruptionFenceRecord | null;
  receipt: {
    kid: string;
    receiptNonce: string;
    outcome: OperationReceiptPayload['outcome'];
    sideEffectsStarted: boolean;
    readinessVerified: boolean;
    readinessCheckedAt: string | null;
    deploymentId: string | null;
    receivedAt: string;
    failureCode: string | null;
    failureMessage: string | null;
    publicAddressHostname?: string | null;
    publicAddressAlreadyAttached?: boolean;
    publicAddressConflictKind?: PublicAddressConflictKind | null;
  } | null;
  historicalReceipts?: Array<{
    kid: string;
    receiptNonce: string;
    outcome: OperationReceiptPayload['outcome'];
    sideEffectsStarted: boolean;
    readinessVerified: boolean;
    readinessCheckedAt: string | null;
    deploymentId: string | null;
    receivedAt: string;
    failureCode: string | null;
    failureMessage: string | null;
  }>;
  reconciliation: {
    reconciledBySub: string;
    reconciledBySid: string;
    reconciledAt: string;
    resolutionNote: string;
    appResetToDisabled: boolean;
    externalExecutorStopConfirmed?: boolean;
    stoppedExecutorEvidence?: StoppedExecutorEvidence | null;
    coreRestoredVersion?: string | null;
  } | null;
  steps: OperationStepLog[];
}

export interface ObservedCoreRuntimeRecord {
  coreReleaseVersion: string | null;
  apiVersion: string | null;
  apiReleaseDigest: string | null;
  dashboardVersion: string | null;
  dashboardReleaseDigest: string | null;
  sdkCompatVersion: string | null;
  overlayConfigVersion: number | null;
  overlayDigest: string | null;
  versionState: 'aligned' | 'intermediate_mismatch' | 'unverified_local' | 'corrupt_state' | 'db_error';
  lastDeploymentId: string | null;
  lastOpId: string | null;
  observedAt: string | null;
  source: 'receipt_verified' | 'env_metadata' | 'unverified' | 'corrupt_state' | 'db_error';
  errorCode?: string;
}

const MAX_RECEIPT_LIFETIME_SEC = 600;
const RECEIPT_CLOCK_SKEW_SEC = 5;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,127}$/;

export const APP_MANIFEST_ASSET_KEY = 'app.manifest.json';
const MAX_SIGNED_APP_MANIFEST_BYTES = 256 * 1024;

export type ValidatedAppManifestV2 =
  ReturnType<typeof validateAppManifestV2> extends { ok: true; manifest: infer M } | { ok: false; errors: string[] }
    ? M
    : never;

/**
 * Verify exact publisher-signed UTF-8 `app.manifest.json` bytes against Layer 2A
 * `descriptor.assetIntegrityManifest['app.manifest.json']` BEFORE JSON parsing or v2 schema validation.
 *
 * Security invariants:
 * - Rejects object-only, missing, empty, or oversized inputs fail-closed.
 * - Requires a 64-hex SHA-256 digest pinned under `descriptor.assetIntegrityManifest['app.manifest.json']`.
 * - Hashes the exact UTF-8 source bytes (preserving whitespace/newlines) prior to JSON parsing.
 * - Never echoes raw manifest source bytes in error messages or logs.
 */
export async function verifySignedAppManifestSource(params: {
  manifestSource: unknown;
  descriptor: ReleaseDescriptorPayload;
}): Promise<
  | {
      ok: true;
      manifestSource: string;
      manifestSha256: string;
      manifest: ValidatedAppManifestV2;
    }
  | {
      ok: false;
      code: string;
      error: string;
      details?: string[];
    }
> {
  if (typeof params.manifestSource !== 'string' || params.manifestSource.length === 0) {
    return {
      ok: false,
      code: 'APP_MANIFEST_SOURCE_STRING_REQUIRED',
      error: 'App plan requires the exact publisher-signed UTF-8 app.manifest.json source string in the manifest field.',
    };
  }
  const sourceByteLength = new TextEncoder().encode(params.manifestSource).byteLength;
  if (sourceByteLength > MAX_SIGNED_APP_MANIFEST_BYTES) {
    return {
      ok: false,
      code: 'APP_MANIFEST_SOURCE_TOO_LARGE',
      error: `Manifest source exceeds maximum allowed size of ${MAX_SIGNED_APP_MANIFEST_BYTES} bytes.`,
    };
  }

  const assetMap = params.descriptor.assetIntegrityManifest;
  const rawSignedDigest =
    assetMap && typeof assetMap === 'object' ? assetMap[APP_MANIFEST_ASSET_KEY] : undefined;
  const expectedSignedDigest =
    typeof rawSignedDigest === 'string' ? rawSignedDigest.trim().toLowerCase() : '';
  if (!expectedSignedDigest || !SHA256_HEX_RE.test(expectedSignedDigest)) {
    return {
      ok: false,
      code: 'SIGNED_MANIFEST_DIGEST_MISSING',
      error: 'Signed release descriptor must pin a 64-hex SHA-256 digest under assetIntegrityManifest["app.manifest.json"].',
    };
  }

  const actualSha256 = await sha256HexString(params.manifestSource);
  if (actualSha256 !== expectedSignedDigest) {
    return {
      ok: false,
      code: 'SIGNED_MANIFEST_DIGEST_MISMATCH',
      error: 'Manifest UTF-8 source bytes do not match publisher-signed assetIntegrityManifest["app.manifest.json"] digest.',
    };
  }

  let parsedObj: unknown;
  try {
    parsedObj = JSON.parse(params.manifestSource);
  } catch {
    return {
      ok: false,
      code: 'MALFORMED_APP_MANIFEST_JSON',
      error: 'Verified manifest source is not valid JSON.',
    };
  }

  const v2Res = validateAppManifestV2(parsedObj);
  if (!v2Res.ok) {
    return {
      ok: false,
      code: 'INVALID_APP_MANIFEST',
      error: 'Verified manifest failed v2.0.0 schema validation.',
      details: (v2Res as { ok: false; errors: string[] }).errors,
    };
  }

  const manifest = v2Res.manifest;
  if (manifest.identity.slug !== params.descriptor.slug || manifest.identity.version !== params.descriptor.version) {
    return {
      ok: false,
      code: 'MANIFEST_DESCRIPTOR_MISMATCH',
      error: 'Verified manifest slug/version does not match signed release descriptor.',
    };
  }

  return {
    ok: true,
    manifestSource: params.manifestSource,
    manifestSha256: actualSha256,
    manifest,
  };
}

/**
 * Validate exact unique signed migration ID/digest set attestation between Layer 2A
 * `descriptor.migrationsDigests` and `receipt.appliedMigrations`.
 *
 * Security invariants:
 * - Rejects duplicate or malformed migration IDs in signed descriptor.
 * - Rejects missing/null `appliedMigrations` whenever signed migrations exist (independent of `provisionedResources`).
 * - Rejects duplicate receipt migration IDs, undeclared IDs, mismatched digests, or incomplete subsets.
 * - Preserves zero-migration releases when descriptor declares 0 migrations and receipt omits or passes `[]`.
 */
export function verifyExactSignedMigrationsAttestation(
  descriptorMigrations: ReadonlyArray<{ id: string; sha256: string }> | undefined,
  receiptMigrations: ReadonlyArray<ReceiptAppliedMigration> | null | undefined
):
  | { ok: true; verifiedMigrations: Array<{ id: string; sha256: string }> }
  | { ok: false; code: string; error: string } {
  const rawDesc = descriptorMigrations === undefined ? [] : descriptorMigrations;
  if (!Array.isArray(rawDesc) || rawDesc.length > 64) {
    return {
      ok: false,
      code: 'INVALID_DESCRIPTOR_MIGRATIONS',
      error: 'Signed descriptor migrationsDigests is malformed or exceeds bounds.',
    };
  }

  const expectedById = new Map<string, string>();
  for (const dm of rawDesc) {
    if (
      !dm ||
      typeof dm !== 'object' ||
      typeof dm.id !== 'string' ||
      typeof dm.sha256 !== 'string' ||
      !SAFE_ID_RE.test(dm.id.trim()) ||
      !SHA256_HEX_RE.test(dm.sha256.trim().toLowerCase())
    ) {
      return {
        ok: false,
        code: 'INVALID_DESCRIPTOR_MIGRATIONS',
        error: 'Signed descriptor migrationsDigests contains a malformed entry.',
      };
    }
    const id = dm.id.trim();
    const sha = dm.sha256.trim().toLowerCase();
    if (expectedById.has(id)) {
      return {
        ok: false,
        code: 'DUPLICATE_DESCRIPTOR_MIGRATION_ID',
        error: `Signed descriptor declares duplicate migration id "${id}".`,
      };
    }
    expectedById.set(id, sha);
  }

  if (expectedById.size === 0) {
    if (receiptMigrations === undefined || receiptMigrations === null) {
      return { ok: true, verifiedMigrations: [] };
    }
    if (!Array.isArray(receiptMigrations)) {
      return {
        ok: false,
        code: 'INVALID_RECEIPT_MIGRATIONS',
        error: 'Receipt appliedMigrations must be an array when provided.',
      };
    }
    if (receiptMigrations.length > 0) {
      return {
        ok: false,
        code: 'UNDECLARED_RECEIPT_MIGRATION',
        error: 'Receipt attested migrations for a zero-migration release descriptor.',
      };
    }
    return { ok: true, verifiedMigrations: [] };
  }

  // Signed migrations exist -> receipt MUST attest the exact unique set (independent of provisionedResources)
  if (receiptMigrations === undefined || receiptMigrations === null) {
    return {
      ok: false,
      code: 'MISSING_APPLIED_MIGRATIONS',
      error: 'Signed descriptor declares migrations that must be attested in receipt.',
    };
  }
  if (!Array.isArray(receiptMigrations) || receiptMigrations.length > 64) {
    return {
      ok: false,
      code: 'INVALID_RECEIPT_MIGRATIONS',
      error: 'Receipt appliedMigrations is invalid or exceeds bounds.',
    };
  }

  const seenReceiptIds = new Set<string>();
  const verifiedMigrations: Array<{ id: string; sha256: string }> = [];
  for (const am of receiptMigrations) {
    if (
      !am ||
      typeof am !== 'object' ||
      typeof am.id !== 'string' ||
      typeof am.sha256 !== 'string' ||
      !SAFE_ID_RE.test(am.id.trim()) ||
      !SHA256_HEX_RE.test(am.sha256.trim().toLowerCase())
    ) {
      return {
        ok: false,
        code: 'INVALID_RECEIPT_MIGRATIONS',
        error: 'Receipt appliedMigrations contains a malformed entry.',
      };
    }
    const migId = am.id.trim();
    const migSha = am.sha256.trim().toLowerCase();
    if (seenReceiptIds.has(migId)) {
      return {
        ok: false,
        code: 'DUPLICATE_RECEIPT_MIGRATION_ID',
        error: `Receipt appliedMigrations contains duplicate migration id "${migId}".`,
      };
    }
    const expectedSha = expectedById.get(migId);
    if (!expectedSha) {
      return {
        ok: false,
        code: 'UNDECLARED_RECEIPT_MIGRATION',
        error: `Receipt migration "${migId}" is not declared in signed descriptor.`,
      };
    }
    if (expectedSha !== migSha) {
      return {
        ok: false,
        code: 'MIGRATION_DIGEST_MISMATCH',
        error: `Migration "${migId}" digest does not match signed descriptor.`,
      };
    }
    seenReceiptIds.add(migId);
    verifiedMigrations.push({ id: migId, sha256: migSha });
  }

  if (seenReceiptIds.size !== expectedById.size) {
    return {
      ok: false,
      code: 'INCOMPLETE_MIGRATIONS_REPORTED',
      error: 'Receipt did not attest the complete unique migration set declared in signed descriptor.',
    };
  }
  for (const expectedId of expectedById.keys()) {
    if (!seenReceiptIds.has(expectedId)) {
      return {
        ok: false,
        code: 'INCOMPLETE_MIGRATIONS_REPORTED',
        error: `Receipt omitted required signed migration "${expectedId}".`,
      };
    }
  }

  return { ok: true, verifiedMigrations };
}

export interface DeclaredAppResource {
  logicalName: string;
  resourceType: 'd1' | 'r2' | 'kv';
  required: boolean;
}

/**
 * Extract the exact declared resource set from a publisher-verified AppManifestV2.
 * - Supports stateless apps (`resources.d1 == null`, `r2: []`, `kv: []`) returning an empty map.
 * - Rejects malformed resource declarations, duplicate logical names, or migrations without a declared D1.
 */
export function extractDeclaredAppResources(
  manifest: ValidatedAppManifestV2
):
  | { ok: true; declared: Map<string, DeclaredAppResource> }
  | { ok: false; code: string; error: string } {
  const resources = manifest.resources as Record<string, unknown> | undefined;
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) {
    return {
      ok: false,
      code: 'INVALID_MANIFEST_RESOURCES',
      error: 'Verified manifest is missing a valid resources declaration object.',
    };
  }

  const declared = new Map<string, DeclaredAppResource>();
  const addDeclared = (
    resourceType: 'd1' | 'r2' | 'kv',
    rawLogicalName: unknown,
    required: boolean
  ): { ok: true } | { ok: false; code: string; error: string } => {
    const logicalName = typeof rawLogicalName === 'string' ? rawLogicalName.trim() : '';
    if (!SAFE_ID_RE.test(logicalName)) {
      return {
        ok: false,
        code: 'INVALID_MANIFEST_RESOURCES',
        error: `Verified manifest declares an invalid ${resourceType} logicalName.`,
      };
    }
    const key = `${resourceType}:${logicalName}`;
    if (declared.has(key)) {
      return {
        ok: false,
        code: 'DUPLICATE_MANIFEST_RESOURCE',
        error: `Verified manifest declares duplicate resource "${key}".`,
      };
    }
    declared.set(key, { logicalName, resourceType, required });
    return { ok: true };
  };

  if (resources.d1 !== undefined && resources.d1 !== null) {
    if (typeof resources.d1 !== 'object' || Array.isArray(resources.d1)) {
      return {
        ok: false,
        code: 'INVALID_MANIFEST_RESOURCES',
        error: 'Verified manifest resources.d1 must be null or a single { logicalName, required } object.',
      };
    }
    const d1Rec = resources.d1 as Record<string, unknown>;
    const added = addDeclared('d1', d1Rec.logicalName, Boolean(d1Rec.required === true));
    if (!added.ok) {
      const err = added as { ok: false; code: string; error: string };
      return { ok: false, code: err.code, error: err.error };
    }
  }

  if (resources.r2 !== undefined) {
    if (!Array.isArray(resources.r2) || resources.r2.length > 16) {
      return {
        ok: false,
        code: 'INVALID_MANIFEST_RESOURCES',
        error: 'Verified manifest resources.r2 must be a bounded array.',
      };
    }
    for (const entry of resources.r2) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, code: 'INVALID_MANIFEST_RESOURCES', error: 'Malformed resources.r2 entry in manifest.' };
      }
      const added = addDeclared('r2', (entry as Record<string, unknown>).logicalName, false);
      if (!added.ok) {
        const err = added as { ok: false; code: string; error: string };
        return { ok: false, code: err.code, error: err.error };
      }
    }
  }

  if (resources.kv !== undefined) {
    if (!Array.isArray(resources.kv) || resources.kv.length > 16) {
      return {
        ok: false,
        code: 'INVALID_MANIFEST_RESOURCES',
        error: 'Verified manifest resources.kv must be a bounded array.',
      };
    }
    for (const entry of resources.kv) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, code: 'INVALID_MANIFEST_RESOURCES', error: 'Malformed resources.kv entry in manifest.' };
      }
      const added = addDeclared('kv', (entry as Record<string, unknown>).logicalName, false);
      if (!added.ok) {
        const err = added as { ok: false; code: string; error: string };
        return { ok: false, code: err.code, error: err.error };
      }
    }
  }

  const orderedMigrations = Array.isArray(manifest.migrations?.ordered) ? manifest.migrations.ordered : [];
  const hasDeclaredD1 = Array.from(declared.values()).some((r) => r.resourceType === 'd1');
  if (orderedMigrations.length > 0 && !hasDeclaredD1) {
    return {
      ok: false,
      code: 'MIGRATIONS_REQUIRE_DECLARED_D1',
      error: 'Manifest declares ordered D1 migrations without declaring resources.d1.',
    };
  }

  return { ok: true, declared };
}

/**
 * Validate a resourceRef / provisionedResources list strictly against the publisher-verified
 * manifest declared resource set — INCLUDING when the declared set is EMPTY (stateless app).
 * Rejects malformed entries, undeclared resources, duplicate logical keys, and duplicate physicalRefs.
 */
export function validateAppResourceRefsAgainstManifest(params: {
  manifest: ValidatedAppManifestV2;
  resourceRefs: ReadonlyArray<{ logicalName: string; resourceType: 'd1' | 'r2' | 'kv'; physicalRef: string }>;
  sourceLabel: 'plan' | 'receipt';
}):
  | {
      ok: true;
      declared: Map<string, DeclaredAppResource>;
      normalized: Array<{ logicalName: string; resourceType: 'd1' | 'r2' | 'kv'; physicalRef: string }>;
    }
  | { ok: false; code: string; error: string } {
  const declRes = extractDeclaredAppResources(params.manifest);
  if (!declRes.ok) {
    const err = declRes as { ok: false; code: string; error: string };
    return { ok: false, code: err.code, error: err.error };
  }
  const { declared } = declRes;

  if (!Array.isArray(params.resourceRefs) || params.resourceRefs.length > 16) {
    return {
      ok: false,
      code: params.sourceLabel === 'receipt' ? 'INVALID_RECEIPT_RESOURCES' : 'INVALID_RESOURCE_REFS',
      error: `${params.sourceLabel} resources must be an array of at most 16 items.`,
    };
  }

  const seenLogical = new Set<string>();
  const seenPhysical = new Set<string>();
  const normalized: Array<{ logicalName: string; resourceType: 'd1' | 'r2' | 'kv'; physicalRef: string }> = [];

  for (const item of params.resourceRefs) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return {
        ok: false,
        code: params.sourceLabel === 'receipt' ? 'INVALID_RECEIPT_RESOURCES' : 'INVALID_RESOURCE_REFS',
        error: `${params.sourceLabel} contains malformed resource entry.`,
      };
    }
    const logicalName = typeof item.logicalName === 'string' ? item.logicalName.trim() : '';
    const physicalRef = typeof item.physicalRef === 'string' ? item.physicalRef.trim() : '';
    const resourceType = item.resourceType;
    if (
      !SAFE_ID_RE.test(logicalName) ||
      !SAFE_ID_RE.test(physicalRef) ||
      (resourceType !== 'd1' && resourceType !== 'r2' && resourceType !== 'kv')
    ) {
      return {
        ok: false,
        code: params.sourceLabel === 'receipt' ? 'INVALID_RECEIPT_RESOURCES' : 'INVALID_RESOURCE_REFS',
        error: `${params.sourceLabel} resource entry requires valid logicalName, resourceType (d1|r2|kv), and physicalRef.`,
      };
    }

    const logicalKey = `${resourceType}:${logicalName}`;
    if (!declared.has(logicalKey)) {
      return {
        ok: false,
        code:
          declared.size === 0
            ? params.sourceLabel === 'receipt'
              ? 'STATELESS_RECEIPT_RESOURCE_FORBIDDEN'
              : 'STATELESS_APP_RESOURCE_FORBIDDEN'
            : params.sourceLabel === 'receipt'
              ? 'UNDECLARED_RECEIPT_RESOURCE'
              : 'UNDECLARED_RESOURCE_REF',
        error:
          declared.size === 0
            ? `Stateless app manifest declares no resources; ${params.sourceLabel} resource "${logicalKey}" is forbidden.`
            : `${params.sourceLabel} resource "${logicalKey}" is not declared in publisher-verified app manifest.`,
      };
    }
    if (seenLogical.has(logicalKey)) {
      return {
        ok: false,
        code: 'DUPLICATE_RESOURCE_LOGICAL_REF',
        error: `Duplicate ${params.sourceLabel} resource entry for "${logicalKey}".`,
      };
    }
    const physicalKey = `${resourceType}:${physicalRef}`;
    if (seenPhysical.has(physicalKey)) {
      return {
        ok: false,
        code: 'DUPLICATE_RESOURCE_PHYSICAL_REF',
        error: `Duplicate ${params.sourceLabel} physicalRef "${physicalRef}" for resourceType "${resourceType}".`,
      };
    }

    seenLogical.add(logicalKey);
    seenPhysical.add(physicalKey);
    normalized.push({ logicalName, resourceType, physicalRef });
  }

  return { ok: true, declared, normalized };
}

/**
 * Check `wb_local_resources` for cross-owner physical resource conflicts (including retained ownership),
 * same-owner physicalRef remapping conflicts, purged resources, and same-owner duplicate physicalRefs
 * without requiring schema migrations.
 */
export async function checkLocalResourceOwnershipConflicts(
  db: D1Database,
  params: {
    targetSlug: string;
    resourceRefs: ReadonlyArray<{ logicalName: string; resourceType: 'd1' | 'r2' | 'kv'; physicalRef: string }>;
  }
): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
  if (params.resourceRefs.length === 0) {
    return { ok: true };
  }

  for (const ref of params.resourceRefs) {
    const crossOwner = (await db
      .prepare(
        `SELECT slug, logical_name, status
         FROM wb_local_resources
         WHERE resource_type = ?1
           AND physical_ref = ?2
           AND slug != ?3
           AND status != 'purged'
         LIMIT 1`
      )
      .bind(ref.resourceType, ref.physicalRef, params.targetSlug)
      .first()) as { slug: string; logical_name: string; status: string } | null;

    if (crossOwner) {
      return {
        ok: false,
        code: 'CROSS_OWNER_RESOURCE_CONFLICT',
        error: `Physical ${ref.resourceType} resource "${ref.physicalRef}" is already owned (${crossOwner.status}) by app "${crossOwner.slug}".`,
      };
    }

    const sameLogical = (await db
      .prepare(
        `SELECT physical_ref, status
         FROM wb_local_resources
         WHERE slug = ?1
           AND logical_name = ?2
           AND resource_type = ?3
         LIMIT 1`
      )
      .bind(params.targetSlug, ref.logicalName, ref.resourceType)
      .first()) as { physical_ref: string; status: string } | null;

    if (sameLogical) {
      if (sameLogical.status === 'purged') {
        return {
          ok: false,
          code: 'RETAINED_RESOURCE_PURGED',
          error: `Resource "${ref.resourceType}:${ref.logicalName}" for "${params.targetSlug}" was previously purged.`,
        };
      }
      if (sameLogical.physical_ref !== ref.physicalRef) {
        return {
          ok: false,
          code: 'OWNED_RESOURCE_PHYSICAL_MISMATCH',
          error: `Resource "${ref.resourceType}:${ref.logicalName}" for "${params.targetSlug}" is bound to physicalRef "${sameLogical.physical_ref}" (${sameLogical.status}); refusing remapping to "${ref.physicalRef}".`,
        };
      }
    }

    const sameOwnerDupPhysical = (await db
      .prepare(
        `SELECT logical_name, status
         FROM wb_local_resources
         WHERE slug = ?1
           AND resource_type = ?2
           AND physical_ref = ?3
           AND logical_name != ?4
           AND status != 'purged'
         LIMIT 1`
      )
      .bind(params.targetSlug, ref.resourceType, ref.physicalRef, ref.logicalName)
      .first()) as { logical_name: string; status: string } | null;

    if (sameOwnerDupPhysical) {
      return {
        ok: false,
        code: 'DUPLICATE_OWNER_PHYSICAL_RESOURCE',
        error: `Physical ${ref.resourceType} resource "${ref.physicalRef}" is already bound to logical resource "${sameOwnerDupPhysical.logical_name}" of "${params.targetSlug}".`,
      };
    }
  }

  return { ok: true };
}

/**
 * Deterministic canonical JSON serialization with lexicographically sorted object keys.
 * Fails closed on circular references, BigInt, functions, or non-finite numbers.
 */
export function canonicalJsonSerialize(value: unknown, seen = new WeakSet<object>()): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Cannot canonically serialize non-finite number');
    }
    return JSON.stringify(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (t !== 'object') {
    throw new Error(`Unsupported value type in canonical JSON: ${t}`);
  }
  const obj = value as object;
  if (seen.has(obj)) {
    throw new Error('Circular reference in canonical JSON');
  }
  seen.add(obj);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalJsonSerialize(item === undefined ? null : item, seen)).join(',')}]`;
    }
    const rec = value as Record<string, unknown>;
    const keys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonSerialize(rec[k], seen)}`).join(',')}}`;
  } finally {
    seen.delete(obj);
  }
}

export function nextMonotonicIso(candidateIso: string, previousIso?: string | null): string {
  const candMs = Date.parse(candidateIso);
  const baseMs = Number.isFinite(candMs) ? candMs : Date.now();
  const prevMs = previousIso ? Date.parse(previousIso) : Number.NaN;
  if (Number.isFinite(prevMs) && prevMs >= baseMs) {
    return new Date(prevMs + 1).toISOString();
  }
  return new Date(baseMs).toISOString();
}

export function parseTrustedJwksJson(raw: string | undefined): Map<string, Es256PublicJwk> | null {
  if (!raw || typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const keysArr = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { keys?: unknown }).keys)
        ? (parsed as { keys: unknown[] }).keys
        : null;
    if (!keysArr || keysArr.length === 0 || keysArr.length > 32) return null;
    const map = new Map<string, Es256PublicJwk>();
    for (const entry of keysArr) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
      const rec = entry as Record<string, unknown>;
      if ('d' in rec && rec.d !== undefined) {
        // Strictly reject private key material inside public JWKS configuration
        return null;
      }
      if (typeof rec.kid !== 'string' || !SAFE_ID_RE.test(rec.kid.trim())) return null;
      if (!validatePublicEs256Jwk(rec)) return null;
      map.set(rec.kid.trim(), rec as Es256PublicJwk);
    }
    return map;
  } catch {
    return null;
  }
}

export function resolveNormalizedHttpsBaseUrl(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.hostname === 'localhost' || parsed.hostname.endsWith('.localhost') || IPV4_RE.test(parsed.hostname)) {
    return null;
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export async function readBoundedResponseUtf8(
  res: Response,
  maxBytes: number
): Promise<{ ok: true; text: string; byteLength: number } | { ok: false; code: string; error: string }> {
  const rawLen = res.headers.get('content-length');
  if (rawLen !== null && rawLen.trim() !== '') {
    const declared = Number(rawLen.trim());
    if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel error
      }
      return { ok: false, code: 'RESPONSE_TOO_LARGE', error: `Response exceeds maximum limit of ${maxBytes} bytes` };
    }
  }
  if (!res.body) {
    const text = await res.text();
    const len = new TextEncoder().encode(text).byteLength;
    if (len > maxBytes) {
      return { ok: false, code: 'RESPONSE_TOO_LARGE', error: `Response exceeds maximum limit of ${maxBytes} bytes` };
    }
    return { ok: true, text, byteLength: len };
  }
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
        return { ok: false, code: 'RESPONSE_TOO_LARGE', error: `Response exceeds maximum limit of ${maxBytes} bytes` };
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
  return { ok: true, text: new TextDecoder('utf-8').decode(merged), byteLength: total };
}

export async function fetchBoundedControlPlaneJson(params: {
  baseUrl: string;
  pathWithQuery: string;
  bearerToken: string;
  maxBytes?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<
  | { ok: true; status: number; data: Record<string, unknown> }
  | { ok: false; status: number; code: string; error: string }
> {
  const maxBytes = params.maxBytes ?? 512 * 1024;
  const timeoutMs = params.timeoutMs ?? 6_000;
  const fetchFn = params.fetchImpl ?? fetch;
  const normalizedBase = resolveNormalizedHttpsBaseUrl(params.baseUrl);
  if (!normalizedBase) {
    return { ok: false, status: 503, code: 'CONTROL_PLANE_INVALID_URL', error: 'Configured control plane URL is invalid' };
  }
  if (!params.bearerToken || !params.bearerToken.trim()) {
    return { ok: false, status: 503, code: 'CONTROL_PLANE_UNCONFIGURED', error: 'Control plane read token is not configured' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(`${normalizedBase}${params.pathWithQuery}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${params.bearerToken.trim()}`,
        Accept: 'application/json',
      },
      redirect: 'manual',
      signal: controller.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      return { ok: false, status: 502, code: 'CONTROL_PLANE_REDIRECT_BLOCKED', error: 'Redirects from control plane are forbidden' };
    }
    if (res.status === 404) {
      return { ok: false, status: 404, code: 'RELEASE_NOT_FOUND', error: 'Requested release or channel record was not found' };
    }
    if (res.status === 410) {
      return { ok: false, status: 410, code: 'RELEASE_REVOKED', error: 'Requested release has been revoked by the control plane' };
    }
    if (!res.ok) {
      return {
        ok: false,
        status: 502,
        code: 'CONTROL_PLANE_UNAVAILABLE',
        error: `Control plane responded with HTTP ${res.status}`,
      };
    }
    const contentType = (res.headers.get('content-type') || '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (contentType !== 'application/json' && !contentType.endsWith('+json')) {
      return {
        ok: false,
        status: 502,
        code: 'CONTROL_PLANE_INVALID_CONTENT_TYPE',
        error: 'Control plane did not return application/json',
      };
    }
    const bodyRes = await readBoundedResponseUtf8(res, maxBytes);
    if (!bodyRes.ok) {
      const err = bodyRes as { ok: false; code: string; error: string };
      return { ok: false, status: 502, code: err.code, error: err.error };
    }
    const parsed = JSON.parse(bodyRes.text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 502, code: 'CONTROL_PLANE_INVALID_JSON', error: 'Control plane returned malformed payload' };
    }
    return { ok: true, status: res.status, data: parsed as Record<string, unknown> };
  } catch (err: unknown) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      ok: false,
      status: isAbort ? 504 : 503,
      code: isAbort ? 'CONTROL_PLANE_TIMEOUT' : 'CONTROL_PLANE_UNAVAILABLE',
      error: isAbort ? 'Control plane request timed out' : 'Control plane is unreachable',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function findActiveReverseDependents(
  db: D1Database,
  targetSlug: string
): Promise<{ ok: true; dependents: string[] } | { ok: false; code: string; error: string }> {
  if (!SLUG_RE.test(targetSlug)) {
    return { ok: false, code: 'INVALID_SLUG', error: `Invalid app slug: ${targetSlug}` };
  }
  const rows = await db
    .prepare(`SELECT slug, dependencies_json FROM wb_local_installations WHERE status = 'active' AND slug != ?1`)
    .bind(targetSlug)
    .all();

  const dependents: string[] = [];
  for (const raw of (rows.results ?? []) as Array<{ slug: string; dependencies_json: string }>) {
    try {
      const deps = JSON.parse(raw.dependencies_json || '{}') as { required?: Array<{ slug?: string }> };
      if (!deps || typeof deps !== 'object') {
        return {
          ok: false,
          code: 'CORRUPT_DEPENDENCY_METADATA',
          error: `Cannot evaluate reverse dependencies: malformed dependencies_json for "${raw.slug}"`,
        };
      }
      const required = Array.isArray(deps.required) ? deps.required : [];
      if (required.some((d) => d && d.slug === targetSlug)) {
        dependents.push(raw.slug);
      }
    } catch {
      return {
        ok: false,
        code: 'CORRUPT_DEPENDENCY_METADATA',
        error: `Cannot evaluate reverse dependencies: invalid JSON for "${raw.slug}"`,
      };
    }
  }
  dependents.sort();
  return { ok: true, dependents };
}

export async function checkRequiredDependencies(
  db: D1Database,
  requiredDeps: ReadonlyArray<{ slug: string; contractId: string; versionRange: string }>
): Promise<{ ok: true } | { ok: false; missing: Array<{ slug: string; contractId: string; versionRange: string; reason: string }> }> {
  const missing: Array<{ slug: string; contractId: string; versionRange: string; reason: string }> = [];
  for (const dep of requiredDeps) {
    if (dep.slug === 'core') {
      // Built-in core contract compatibility checked via manifest.compatibility.core
      continue;
    }
    const row = (await db
      .prepare(`SELECT slug, status, manifest_json FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
      .bind(dep.slug)
      .first()) as { slug: string; status: InstallationStatus; manifest_json: string } | null;
    if (!row || row.status !== 'active') {
      missing.push({
        slug: dep.slug,
        contractId: dep.contractId,
        versionRange: dep.versionRange,
        reason: row ? `dependency status is "${row.status}" (must be "active")` : 'dependency is not installed',
      });
      continue;
    }
    try {
      const manifest = JSON.parse(row.manifest_json) as { exports?: Array<{ contractId?: string; version?: string }> };
      const exportsList = Array.isArray(manifest?.exports) ? manifest.exports : [];
      const exported = exportsList.find((e) => e && e.contractId === dep.contractId);
      if (!exported || typeof exported.version !== 'string') {
        missing.push({
          slug: dep.slug,
          contractId: dep.contractId,
          versionRange: dep.versionRange,
          reason: `active app "${dep.slug}" does not export contract "${dep.contractId}"`,
        });
        continue;
      }
      if (!satisfiesSemVerRange(exported.version, dep.versionRange)) {
        missing.push({
          slug: dep.slug,
          contractId: dep.contractId,
          versionRange: dep.versionRange,
          reason: `exported contract version "${exported.version}" does not satisfy "${dep.versionRange}"`,
        });
      }
    } catch {
      missing.push({
        slug: dep.slug,
        contractId: dep.contractId,
        versionRange: dep.versionRange,
        reason: `malformed manifest metadata on active provider "${dep.slug}"`,
      });
    }
  }
  return missing.length === 0 ? { ok: true } : { ok: false, missing };
}

export async function hasBlockingOperation(
  db: D1Database,
  instanceLockKey: string,
  targetSlug?: string
): Promise<{ blocked: boolean; opId?: string; state?: JournalOperationState }> {
  const row = (
    targetSlug
      ? await db
          .prepare(
            `SELECT op_id, state FROM wb_operation_journal
             WHERE instance_lock_key = ?1
               AND (
                 state IN ('locked_executing', 'verifying')
                 OR (state = 'recovery_required' AND (target_slug = 'webbios-core' OR target_slug = ?2))
               )
             ORDER BY updated_at DESC LIMIT 1`
          )
          .bind(instanceLockKey, targetSlug)
          .first()
      : await db
          .prepare(
            `SELECT op_id, state FROM wb_operation_journal
             WHERE instance_lock_key = ?1
               AND (
                 state IN ('locked_executing', 'verifying')
                 OR (state = 'recovery_required' AND target_slug = 'webbios-core')
               )
             ORDER BY updated_at DESC LIMIT 1`
          )
          .bind(instanceLockKey)
          .first()
  ) as { op_id: string; state: JournalOperationState } | null;
  if (!row) return { blocked: false };
  return { blocked: true, opId: row.op_id, state: row.state };
}

export async function disableLocalInstallationGuarded(
  db: D1Database,
  params: {
    slug: string;
    instanceLockKey: string;
    actorSub?: string;
    actorSid?: string;
    auditId?: string;
    route?: string;
    nowIso?: string;
  }
): Promise<
  | { ok: true; revocationEpoch: number }
  | { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string; dependents?: string[] }
> {
  if (!SLUG_RE.test(params.slug)) {
    return { ok: false, status: 400, code: 'INVALID_SLUG', error: `Invalid app slug: ${params.slug}` };
  }
  const lockCheck = await hasBlockingOperation(db, params.instanceLockKey, params.slug);
  if (lockCheck.blocked) {
    return {
      ok: false,
      status: 409,
      code: lockCheck.state === 'recovery_required' ? 'INSTANCE_RECOVERY_REQUIRED' : 'OPERATION_LOCK_HELD',
      error: `Cannot disable "${params.slug}" while operation "${lockCheck.opId}" is in state "${lockCheck.state}"`,
    };
  }
  const revRes = await findActiveReverseDependents(db, params.slug);
  if (!revRes.ok) {
    const err = revRes as { ok: false; code: string; error: string };
    return { ok: false, status: 500, code: err.code, error: err.error };
  }
  if (revRes.dependents.length > 0) {
    return {
      ok: false,
      status: 409,
      code: 'REVERSE_DEPENDENCY_ACTIVE',
      error: `Cannot disable "${params.slug}": required by active app(s): ${revRes.dependents.join(', ')}`,
      dependents: revRes.dependents,
    };
  }
  const current = (await db
    .prepare(`SELECT slug, status, revocation_epoch, updated_at FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(params.slug)
    .first()) as Pick<LocalInstallationRecord, 'slug' | 'status' | 'revocation_epoch' | 'updated_at'> | null;
  if (!current) {
    return { ok: false, status: 404, code: 'DISABLE_FAILED', error: `Installation not found: ${params.slug}` };
  }
  if (current.status === 'recovery_required' || current.status === 'uninstalled') {
    return {
      ok: false,
      status: 409,
      code: 'INVALID_STATE_TRANSITION',
      error: `Cannot disable "${params.slug}" from status "${current.status}"`,
    };
  }
  const activeCntRow = (await db
    .prepare(`SELECT COUNT(*) AS cnt FROM wb_local_installations WHERE status = 'active'`)
    .first()) as { cnt: number } | null;
  const activeCount = Number(activeCntRow?.cnt ?? 0);
  const nowIso = nextMonotonicIso(params.nowIso ?? new Date().toISOString(), current.updated_at);
  const nextEpoch = current.revocation_epoch + 1;

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE wb_local_installations
         SET status = 'disabled',
             revocation_epoch = revocation_epoch + 1,
             updated_at = ?1
         WHERE slug = ?2
           AND status = ?3
           AND revocation_epoch = ?4
           AND updated_at = ?5
           AND (SELECT COUNT(*) FROM wb_local_installations a WHERE a.status = 'active') = ?6
           AND NOT EXISTS (
             SELECT 1 FROM wb_operation_journal j
             WHERE j.instance_lock_key = ?7
               AND (
                 j.state IN ('locked_executing', 'verifying')
                 OR (j.state = 'recovery_required' AND (j.operation_type = 'core_update' OR j.target_slug = ?2))
               )
           )`
      )
      .bind(nowIso, params.slug, current.status, current.revocation_epoch, current.updated_at, activeCount, params.instanceLockKey),
    db
      .prepare(
        `UPDATE wb_menus
         SET is_visible = 0
         WHERE app_slug = ?1
           AND EXISTS (
             SELECT 1 FROM wb_local_installations i
             WHERE i.slug = ?1 AND i.status = 'disabled' AND i.revocation_epoch = ?2 AND i.updated_at = ?3
           )`
      )
      .bind(params.slug, nextEpoch, nowIso),
  ];

  if (params.actorSub && params.auditId) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, created_at)
           SELECT ?1, ?2, 'disable', 'app_installation', ?3, ?3, ?4, ?5, ?6
           WHERE EXISTS (
             SELECT 1 FROM wb_local_installations i
             WHERE i.slug = ?3 AND i.status = 'disabled' AND i.revocation_epoch = ?7 AND i.updated_at = ?6
           )`
        )
        .bind(
          params.auditId,
          params.actorSub,
          params.slug,
          JSON.stringify({ to: 'disabled', revocationEpoch: nextEpoch, actorSid: params.actorSid ?? null }),
          params.route ?? '/v1/admin/apps/disable',
          nowIso,
          nextEpoch
        )
    );
  }

  const batchRes = await db.batch(stmts);
  if (Number(batchRes[0]?.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      status: 409,
      code: 'DISABLE_CONFLICT',
      error: `Concurrent state change, active lock, or dependency change prevented disabling "${params.slug}"`,
    };
  }
  return { ok: true, revocationEpoch: nextEpoch };
}

export async function uninstallLocalInstallationGuarded(
  db: D1Database,
  params: {
    slug: string;
    instanceLockKey: string;
    actorSub?: string;
    actorSid?: string;
    auditId?: string;
    route?: string;
    nowIso?: string;
  }
): Promise<
  | { ok: true; revocationEpoch: number; dataRetained: true }
  | { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string; dependents?: string[] }
> {
  if (!SLUG_RE.test(params.slug)) {
    return { ok: false, status: 400, code: 'INVALID_SLUG', error: `Invalid app slug: ${params.slug}` };
  }
  const lockCheck = await hasBlockingOperation(db, params.instanceLockKey, params.slug);
  if (lockCheck.blocked) {
    return {
      ok: false,
      status: 409,
      code: lockCheck.state === 'recovery_required' ? 'INSTANCE_RECOVERY_REQUIRED' : 'OPERATION_LOCK_HELD',
      error: `Cannot uninstall "${params.slug}" while operation "${lockCheck.opId}" is in state "${lockCheck.state}"`,
    };
  }
  const revRes = await findActiveReverseDependents(db, params.slug);
  if (!revRes.ok) {
    const err = revRes as { ok: false; code: string; error: string };
    return { ok: false, status: 500, code: err.code, error: err.error };
  }
  if (revRes.dependents.length > 0) {
    return {
      ok: false,
      status: 409,
      code: 'REVERSE_DEPENDENCY_ACTIVE',
      error: `Cannot uninstall "${params.slug}": required by active app(s): ${revRes.dependents.join(', ')}`,
      dependents: revRes.dependents,
    };
  }
  const current = (await db
    .prepare(`SELECT slug, status, revocation_epoch, updated_at FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(params.slug)
    .first()) as Pick<LocalInstallationRecord, 'slug' | 'status' | 'revocation_epoch' | 'updated_at'> | null;
  if (!current) {
    return { ok: false, status: 404, code: 'UNINSTALL_FAILED', error: `Installation not found: ${params.slug}` };
  }
  if (current.status === 'uninstalled') {
    return { ok: false, status: 409, code: 'ALREADY_UNINSTALLED', error: `App "${params.slug}" is already uninstalled` };
  }
  const activeCntRow = (await db
    .prepare(`SELECT COUNT(*) AS cnt FROM wb_local_installations WHERE status = 'active'`)
    .first()) as { cnt: number } | null;
  const activeCount = Number(activeCntRow?.cnt ?? 0);
  const nowIso = nextMonotonicIso(params.nowIso ?? new Date().toISOString(), current.updated_at);
  const nextEpoch = current.revocation_epoch + 1;

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE wb_local_installations
         SET status = 'uninstalled',
             observed_version = NULL,
             observed_digest = NULL,
             revocation_epoch = revocation_epoch + 1,
             updated_at = ?1
         WHERE slug = ?2
           AND status = ?3
           AND revocation_epoch = ?4
           AND updated_at = ?5
           AND (SELECT COUNT(*) FROM wb_local_installations a WHERE a.status = 'active') = ?6
           AND NOT EXISTS (
             SELECT 1 FROM wb_operation_journal j
             WHERE j.instance_lock_key = ?7
               AND (
                 j.state IN ('locked_executing', 'verifying')
                 OR (j.state = 'recovery_required' AND (j.operation_type = 'core_update' OR j.target_slug = ?2))
               )
           )`
      )
      .bind(nowIso, params.slug, current.status, current.revocation_epoch, current.updated_at, activeCount, params.instanceLockKey),
    db
      .prepare(
        `UPDATE wb_provisioned_hosts
         SET status = 'revoked',
             revoked_at = ?1
         WHERE slug = ?2
           AND EXISTS (
             SELECT 1 FROM wb_local_installations i
             WHERE i.slug = ?2 AND i.status = 'uninstalled' AND i.revocation_epoch = ?3 AND i.updated_at = ?1
           )`
      )
      .bind(nowIso, params.slug, nextEpoch),
    db
      .prepare(
        `UPDATE wb_local_resources
         SET status = 'retained',
             updated_at = ?1
         WHERE slug = ?2
           AND status = 'active'
           AND EXISTS (
             SELECT 1 FROM wb_local_installations i
             WHERE i.slug = ?2 AND i.status = 'uninstalled' AND i.revocation_epoch = ?3 AND i.updated_at = ?1
           )`
      )
      .bind(nowIso, params.slug, nextEpoch),
    db
      .prepare(
        `DELETE FROM wb_menus
         WHERE app_slug = ?1
           AND EXISTS (
             SELECT 1 FROM wb_local_installations i
             WHERE i.slug = ?1 AND i.status = 'uninstalled' AND i.revocation_epoch = ?2 AND i.updated_at = ?3
           )`
      )
      .bind(params.slug, nextEpoch, nowIso),
  ];

  if (params.actorSub && params.auditId) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, created_at)
           SELECT ?1, ?2, 'uninstall', 'app_installation', ?3, ?3, ?4, ?5, ?6
           WHERE EXISTS (
             SELECT 1 FROM wb_local_installations i
             WHERE i.slug = ?3 AND i.status = 'uninstalled' AND i.revocation_epoch = ?7 AND i.updated_at = ?6
           )`
        )
        .bind(
          params.auditId,
          params.actorSub,
          params.slug,
          JSON.stringify({ to: 'uninstalled', dataRetained: true, revocationEpoch: nextEpoch, actorSid: params.actorSid ?? null }),
          params.route ?? '/v1/admin/apps/uninstall',
          nowIso,
          nextEpoch
        )
    );
  }

  const batchRes = await db.batch(stmts);
  if (Number(batchRes[0]?.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      status: 409,
      code: 'UNINSTALL_CONFLICT',
      error: `Concurrent state change, active lock, or dependency change prevented uninstalling "${params.slug}"`,
    };
  }
  return { ok: true, revocationEpoch: nextEpoch, dataRetained: true };
}

/**
 * Guarded atomic enable from `disabled` -> `active` (D-LC-01).
 * Uses `wb_local_installations` CAS + `NOT EXISTS` active lock / `recovery_required` in
 * `wb_operation_journal` + conditional atomic `wb_audit_logs` insert in a single `db.batch()`,
 * avoiding overloading the 0017 `operation_type` CHECK enum (which intentionally omits `enable`).
 */
export async function enableLocalInstallationGuarded(
  db: D1Database,
  params: {
    slug: string;
    expectedInstanceId: string;
    instanceLockKey: string;
    actorSub: string;
    actorSid: string;
    auditId: string;
    route: string;
    nowIso?: string;
  }
): Promise<
  | { ok: true; record: LocalInstallationRecord }
  | { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string; details?: unknown }
> {
  if (!SLUG_RE.test(params.slug)) {
    return { ok: false, status: 400, code: 'INVALID_SLUG', error: `Invalid app slug: ${params.slug}` };
  }
  if (!params.expectedInstanceId.trim()) {
    return { ok: false, status: 400, code: 'MISSING_INSTANCE_ID', error: 'CORE_INSTANCE_ID must be configured' };
  }
  const current = (await db
    .prepare(`SELECT * FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(params.slug)
    .first()) as LocalInstallationRecord | null;
  if (!current) {
    return { ok: false, status: 404, code: 'INSTALLATION_NOT_FOUND', error: `Installation not found: ${params.slug}` };
  }
  if (current.status !== 'disabled') {
    return {
      ok: false,
      status: 409,
      code: 'INVALID_STATE_TRANSITION',
      error: `Only "disabled" installations can be enabled (current status: "${current.status}")`,
    };
  }
  if (!current.observed_version || !current.observed_digest) {
    return {
      ok: false,
      status: 409,
      code: 'MISSING_OBSERVED_STATE',
      error: 'Cannot enable installation without verified observed version and digest',
    };
  }
  if (current.observed_version !== current.desired_version || current.observed_digest !== current.desired_digest) {
    return {
      ok: false,
      status: 409,
      code: 'VERSION_OR_DIGEST_MISMATCH',
      error: 'Cannot enable installation while desired and observed release differ',
    };
  }

  let requiredDeps: Array<{ slug: string; contractId: string; versionRange: string }> = [];
  try {
    const parsed = JSON.parse(current.dependencies_json || '{}') as { required?: typeof requiredDeps };
    requiredDeps = Array.isArray(parsed.required) ? parsed.required : [];
  } catch {
    return { ok: false, status: 500, code: 'CORRUPT_DEPENDENCY_METADATA', error: 'Malformed dependencies_json' };
  }
  const depCheck = await checkRequiredDependencies(db, requiredDeps);
  if (!depCheck.ok) {
    return {
      ok: false,
      status: 409,
      code: 'MISSING_REQUIRED_DEPENDENCY',
      error: 'Required dependencies are not active or incompatible',
      details: (depCheck as { ok: false; missing: Array<{ slug: string; contractId: string; versionRange: string; reason: string }> }).missing,
    };
  }

  const effectiveNow = nextMonotonicIso(params.nowIso ?? new Date().toISOString(), current.updated_at);
  const auditChanges = JSON.stringify({
    from: 'disabled',
    to: 'active',
    revocationEpoch: current.revocation_epoch,
    observedVersion: current.observed_version,
    observedDigest: current.observed_digest,
    actorSid: params.actorSid,
  });

  const batchRes = await db.batch([
    db
      .prepare(
        `UPDATE wb_local_installations
         SET status = 'active',
             last_readiness_at = ?1,
             updated_at = ?1
         WHERE slug = ?2
           AND status = 'disabled'
           AND observed_version IS NOT NULL
           AND observed_digest IS NOT NULL
           AND desired_version = observed_version
           AND desired_digest = observed_digest
           AND revocation_epoch = ?3
           AND updated_at = ?4
           AND EXISTS (
             SELECT 1 FROM wb_provisioned_hosts h
             WHERE h.slug = wb_local_installations.slug
               AND h.instance_id = ?5
               AND h.release_digest = wb_local_installations.observed_digest
               AND h.status = 'provisioned'
           )
           AND NOT EXISTS (
             SELECT 1 FROM wb_operation_journal j
             WHERE j.instance_lock_key = ?6
               AND (
                 j.state IN ('locked_executing', 'verifying')
                 OR (j.state = 'recovery_required' AND (j.operation_type = 'core_update' OR j.target_slug = ?2))
               )
           )`
      )
      .bind(
        effectiveNow,
        params.slug,
        current.revocation_epoch,
        current.updated_at,
        params.expectedInstanceId,
        params.instanceLockKey
      ),
    db
      .prepare(
        `UPDATE wb_menus
         SET is_visible = 1
         WHERE app_slug = ?1
           AND EXISTS (
             SELECT 1 FROM wb_local_installations
             WHERE slug = ?1 AND status = 'active' AND updated_at = ?2 AND revocation_epoch = ?3
           )`
      )
      .bind(params.slug, effectiveNow, current.revocation_epoch),
    db
      .prepare(
        `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, created_at)
         SELECT ?1, ?2, 'enable', 'app_installation', ?3, ?3, ?4, ?5, ?6
         WHERE EXISTS (
           SELECT 1 FROM wb_local_installations
           WHERE slug = ?3 AND status = 'active' AND updated_at = ?6 AND revocation_epoch = ?7
         )`
      )
      .bind(
        params.auditId,
        params.actorSub,
        params.slug,
        auditChanges,
        params.route,
        effectiveNow,
        current.revocation_epoch
      ),
  ]);

  if (Number(batchRes[0]?.meta?.changes ?? 0) !== 1) {
    const lockCheck = await hasBlockingOperation(db, params.instanceLockKey, params.slug);
    if (lockCheck.blocked) {
      return {
        ok: false,
        status: 409,
        code: lockCheck.state === 'recovery_required' ? 'INSTANCE_RECOVERY_REQUIRED' : 'OPERATION_LOCK_HELD',
        error: `Enable blocked by operation "${lockCheck.opId}" (${lockCheck.state})`,
      };
    }
    return {
      ok: false,
      status: 409,
      code: 'ENABLE_CONFLICT_OR_MISSING_HOST',
      error: 'Enable rejected: missing active provisioned host or concurrent state change',
    };
  }

  const updated = (await db
    .prepare(`SELECT * FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(params.slug)
    .first()) as LocalInstallationRecord | null;
  if (!updated || updated.status !== 'active') {
    return { ok: false, status: 500, code: 'POST_UPDATE_VERIFICATION_FAILED', error: 'Post-enable read failed' };
  }
  return { ok: true, record: updated };
}

export async function upsertLocalResource(
  db: D1Database,
  params: {
    id: string;
    slug: string;
    logicalName: string;
    resourceType: 'd1' | 'r2' | 'kv';
    physicalRef: string;
    nowIso?: string;
  }
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!SLUG_RE.test(params.slug)) return { ok: false, error: 'Invalid slug' };
  if (!SAFE_ID_RE.test(params.logicalName) || !SAFE_ID_RE.test(params.physicalRef)) {
    return { ok: false, error: 'Invalid logicalName or physicalRef' };
  }
  if (params.resourceType !== 'd1' && params.resourceType !== 'r2' && params.resourceType !== 'kv') {
    return { ok: false, error: 'Invalid resourceType' };
  }
  const nowIso = params.nowIso ?? new Date().toISOString();
  const res = await db
    .prepare(
      `INSERT INTO wb_local_resources (id, slug, logical_name, resource_type, physical_ref, retention_policy, status, created_at, updated_at)
       SELECT ?1, ?2, ?3, ?4, ?5, 'retain', 'active', ?6, ?6
       WHERE NOT EXISTS (
         SELECT 1 FROM wb_local_resources r_other
         WHERE r_other.resource_type = ?4
           AND r_other.physical_ref = ?5
           AND r_other.slug != ?2
           AND r_other.status != 'purged'
       )
       AND NOT EXISTS (
         SELECT 1 FROM wb_local_resources r_dup
         WHERE r_dup.slug = ?2
           AND r_dup.resource_type = ?4
           AND r_dup.physical_ref = ?5
           AND r_dup.logical_name != ?3
           AND r_dup.status != 'purged'
       )
       ON CONFLICT(slug, logical_name, resource_type) DO UPDATE
       SET status = 'active',
           updated_at = excluded.updated_at
       WHERE wb_local_resources.status != 'purged'
         AND wb_local_resources.physical_ref = excluded.physical_ref`
    )
    .bind(params.id, params.slug, params.logicalName, params.resourceType, params.physicalRef, nowIso)
    .run();
  if (Number(res.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      error: 'Resource ownership conflict, purged resource, or physicalRef mismatch blocked upsert',
    };
  }
  return { ok: true };
}

export async function listLocalResources(db: D1Database, slug: string): Promise<LocalResourceRecord[]> {
  const res = await db
    .prepare(`SELECT * FROM wb_local_resources WHERE slug = ?1 ORDER BY logical_name ASC`)
    .bind(slug)
    .all();
  return (res.results ?? []) as unknown as LocalResourceRecord[];
}

export async function validateRetainedResourcesForReinstall(
  db: D1Database,
  slug: string,
  expectedResources: ReadonlyArray<{ logicalName: string; resourceType: 'd1' | 'r2' | 'kv'; physicalRef?: string }>
): Promise<{ ok: true; retained: LocalResourceRecord[] } | { ok: false; code: string; error: string }> {
  const existing = await listLocalResources(db, slug);
  for (const exp of expectedResources) {
    const match = existing.find((r) => r.logical_name === exp.logicalName && r.resource_type === exp.resourceType);
    if (!match) {
      continue; // New additive logical resource declared in newer version
    }
    if (match.status === 'purged') {
      return {
        ok: false,
        code: 'RETAINED_RESOURCE_PURGED',
        error: `Cannot automatically reinstall "${slug}": logical resource "${exp.logicalName}" was previously purged`,
      };
    }
    if (exp.physicalRef && match.physical_ref !== exp.physicalRef) {
      return {
        ok: false,
        code: 'RETAINED_RESOURCE_MISMATCH',
        error: `Reinstall physicalRef mismatch for retained resource "${exp.logicalName}" (must reuse retained resource without destructive reset)`,
      };
    }
  }
  return { ok: true, retained: existing.filter((r) => r.status === 'retained') };
}

export function parseOperationEnvelope(stepsJson: string): OperationJournalEnvelope | null {
  try {
    const parsed = JSON.parse(stepsJson) as OperationJournalEnvelope;
    if (!parsed || typeof parsed !== 'object' || parsed.envelopeVersion !== OPERATION_ENVELOPE_VERSION) {
      return null;
    }
    if (!parsed.plan || typeof parsed.plan !== 'object' || !Array.isArray(parsed.steps)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export async function createOperationPlan(
  db: D1Database,
  plan: ImmutableOperationPlanPayload
): Promise<
  | { ok: true; opId: string; planHash: string; row: OperationJournalRow; envelope: OperationJournalEnvelope }
  | { ok: false; status: 400 | 409 | 500; code: string; error: string }
> {
  if (!SAFE_ID_RE.test(plan.opId) || !SAFE_ID_RE.test(plan.instanceLockKey)) {
    return { ok: false, status: 400, code: 'INVALID_PLAN_IDENTIFIER', error: 'Invalid opId or instanceLockKey' };
  }
  if (!isValidCanonicalReleaseSlug(plan.targetSlug)) {
    return { ok: false, status: 400, code: 'INVALID_TARGET_SLUG', error: 'targetSlug must be a canonical non-reserved slug' };
  }
  if (!isValidIsoTimestamp(plan.createdAt) || !isValidIsoTimestamp(plan.expiresAt)) {
    return { ok: false, status: 400, code: 'INVALID_TIMESTAMP', error: 'createdAt and expiresAt must be ISO-8601 timestamps' };
  }
  if (Date.parse(plan.expiresAt) <= Date.parse(plan.createdAt)) {
    return { ok: false, status: 400, code: 'INVALID_EXPIRY', error: 'expiresAt must be strictly after createdAt' };
  }

  const planHash = await sha256HexString(canonicalJsonSerialize(plan));
  const envelope: OperationJournalEnvelope = {
    envelopeVersion: OPERATION_ENVELOPE_VERSION,
    plan,
    approval: null,
    approvalHash: null,
    dispatch: null,
    claim: null,
    receiptReservation: null,
    receipt: null,
    reconciliation: null,
    steps: [{ at: plan.createdAt, state: 'planned', event: 'PLAN_CREATED' }],
  };
  const serializedEnvelope = JSON.stringify(envelope);

  try {
    const res = await db
      .prepare(
        `INSERT INTO wb_operation_journal
          (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
         SELECT ?1, ?2, ?3, ?4, ?5, 'planned', ?6, ?7, ?7
         WHERE NOT EXISTS (
           SELECT 1 FROM wb_operation_journal
           WHERE instance_lock_key = ?2
             AND (
               state IN ('locked_executing', 'verifying')
               OR (state = 'recovery_required' AND (target_slug = 'webbios-core' OR target_slug = ?4))
             )
         )`
      )
      .bind(
        plan.opId,
        plan.instanceLockKey,
        plan.operationType,
        plan.targetSlug,
        planHash,
        serializedEnvelope,
        plan.createdAt
      )
      .run();

    if (Number(res.meta?.changes ?? 0) !== 1) {
      const blocking = await hasBlockingOperation(db, plan.instanceLockKey, plan.targetSlug);
      return {
        ok: false,
        status: 409,
        code: blocking.state === 'recovery_required' ? 'INSTANCE_RECOVERY_REQUIRED' : 'OPERATION_LOCK_HELD',
        error: `Cannot create plan while operation "${blocking.opId ?? 'unknown'}" is "${blocking.state ?? 'active'}"`,
      };
    }
  } catch (err: unknown) {
    if (isSqliteConstraintError(err)) {
      return { ok: false, status: 409, code: 'OPERATION_CONFLICT', error: 'Operation plan ID conflict or constraint error' };
    }
    throw err;
  }

  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(plan.opId)
    .first()) as OperationJournalRow | null;
  if (!row) {
    return { ok: false, status: 500, code: 'PLAN_PERSISTENCE_ERROR', error: 'Operation plan could not be reloaded' };
  }
  return { ok: true, opId: plan.opId, planHash, row, envelope };
}

export async function approveOperationPlan(
  db: D1Database,
  params: {
    opId: string;
    expectedInstanceId: string;
    expectedPlanHash: string;
    expectedArtifactType: 'app' | 'core';
    approvedBySub: string;
    approvedBySid: string;
    approvalNonce: string;
    approvalTtlSeconds?: number;
    nowIso?: string;
  }
): Promise<
  | { ok: true; row: OperationJournalRow; envelope: OperationJournalEnvelope }
  | { ok: false; status: 400 | 403 | 404 | 409 | 500; code: string; error: string }
> {
  // Explicit expectedPlanHash is mandatory on approval to defeat TOCTOU / blind plan sign-off (LC-F01)
  const suppliedHash = typeof params.expectedPlanHash === 'string' ? params.expectedPlanHash.trim().toLowerCase() : '';
  if (!suppliedHash || !SHA256_HEX_RE.test(suppliedHash)) {
    return {
      ok: false,
      status: 400,
      code: 'MISSING_EXPECTED_PLAN_HASH',
      error: 'Approval requires an explicit 64-character hex expectedPlanHash matching the target plan.',
    };
  }
  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(params.opId)
    .first()) as OperationJournalRow | null;
  if (!row) {
    return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: `Operation not found: ${params.opId}` };
  }
  const isCoreOpRow = row.operation_type === 'core_update';
  if (
    (params.expectedArtifactType === 'core' && !isCoreOpRow) ||
    (params.expectedArtifactType === 'app' && isCoreOpRow)
  ) {
    return {
      ok: false,
      status: 403,
      code: 'CROSS_OPERATION_TYPE_FORBIDDEN',
      error: `Approval route for "${params.expectedArtifactType}" cannot approve operation_type "${row.operation_type}".`,
    };
  }
  if (row.state !== 'planned') {
    return {
      ok: false,
      status: 409,
      code: 'INVALID_OPERATION_STATE',
      error: `Operation "${params.opId}" cannot be approved from state "${row.state}"`,
    };
  }
  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope) {
    return { ok: false, status: 500, code: 'CORRUPT_OPERATION_ENVELOPE', error: 'Operation envelope is malformed' };
  }
  if (envelope.plan.artifactType !== params.expectedArtifactType) {
    return {
      ok: false,
      status: 403,
      code: 'CROSS_OPERATION_TYPE_FORBIDDEN',
      error: `Plan artifactType "${envelope.plan.artifactType}" does not match required "${params.expectedArtifactType}".`,
    };
  }
  if (envelope.plan.instanceId !== params.expectedInstanceId) {
    return { ok: false, status: 409, code: 'INSTANCE_MISMATCH', error: 'Operation does not belong to this instance' };
  }
  const recomputedPlanHash = await sha256HexString(canonicalJsonSerialize(envelope.plan));
  if (recomputedPlanHash !== row.plan_hash) {
    return { ok: false, status: 409, code: 'PLAN_HASH_TAMPERED', error: 'Stored operation plan failed integrity hash check' };
  }
  if (suppliedHash !== row.plan_hash) {
    return { ok: false, status: 409, code: 'PLAN_HASH_MISMATCH', error: 'Provided expectedPlanHash does not match stored plan' };
  }

  const nowIso = nextMonotonicIso(params.nowIso ?? new Date().toISOString(), row.updated_at);
  const nowMs = Date.parse(nowIso);
  const planExpiresMs = Date.parse(envelope.plan.expiresAt);
  if (!Number.isFinite(planExpiresMs) || nowMs >= planExpiresMs) {
    return { ok: false, status: 409, code: 'PLAN_EXPIRED', error: 'Operation plan has expired and cannot be approved' };
  }

  const ttlSec = Math.max(60, Math.min(3600, Math.floor(params.approvalTtlSeconds ?? 900)));
  // Clamp approval expiry so it never outlives the underlying plan expiry window
  const approvalExpiresMs = Math.min(nowMs + ttlSec * 1000, planExpiresMs);
  const approval: OperationApprovalPayload = {
    expectedPlanHash: row.plan_hash,
    approvedBySub: params.approvedBySub,
    approvedBySid: params.approvedBySid,
    approvedAt: nowIso,
    approvalNonce: params.approvalNonce,
    approvalExpiresAt: new Date(approvalExpiresMs).toISOString(),
  };
  const approvalHash = await sha256HexString(canonicalJsonSerialize({ planHash: row.plan_hash, approval }));
  const nextEnvelope: OperationJournalEnvelope = {
    ...envelope,
    approval,
    approvalHash,
    steps: [...envelope.steps, { at: nowIso, state: 'approved', event: 'PLAN_APPROVED' }],
  };

  const opTypeGuardSql =
    params.expectedArtifactType === 'core'
      ? `AND operation_type = 'core_update'`
      : `AND operation_type IN ('install', 'update', 'reinstall')`;

  const res = await db
    .prepare(
      `UPDATE wb_operation_journal
       SET state = 'approved',
           steps_json = ?1,
           updated_at = ?2
       WHERE op_id = ?3
         AND state = 'planned'
         AND plan_hash = ?4
         AND updated_at = ?5
         ${opTypeGuardSql}
         AND NOT EXISTS (
           SELECT 1 FROM wb_operation_journal j
           WHERE j.instance_lock_key = wb_operation_journal.instance_lock_key
             AND (
               j.state IN ('locked_executing', 'verifying')
               OR (j.state = 'recovery_required' AND (j.target_slug = 'webbios-core' OR j.target_slug = wb_operation_journal.target_slug))
             )
         )`
    )
    .bind(JSON.stringify(nextEnvelope), nowIso, row.op_id, row.plan_hash, row.updated_at)
    .run();

  if (Number(res.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      status: 409,
      code: 'APPROVAL_CONFLICT',
      error: 'Concurrent mutation, active lock, or recovery_required prevented approval',
    };
  }
  const updated = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(row.op_id)
    .first()) as OperationJournalRow;
  return { ok: true, row: updated, envelope: nextEnvelope };
}

/**
 * Provider-neutral outbound dispatch helper (D-LC-04).
 * Disabled fail-closed by default unless explicitly enabled with a valid HTTPS URL and separate token.
 * HTTP 2xx acceptance ONLY records a dispatch receipt and NEVER flips state to `succeeded` or `active`.
 */
export async function dispatchApprovedOperation(params: {
  enabled: boolean;
  dispatchUrl: string | undefined;
  dispatchToken: string | undefined;
  instanceId: string;
  opId: string;
  planHash: string;
  nowIso: string;
  fetchImpl?: typeof fetch;
}): Promise<OperationDispatchRecord> {
  if (!params.enabled) {
    return {
      dispatchedAt: params.nowIso,
      accepted: false,
      httpStatus: null,
      externalRef: null,
      note: 'Automatic executor dispatch is disabled; execute approved plan through an authorized operator/executor.',
    };
  }
  const normalizedUrl = resolveNormalizedHttpsBaseUrl(params.dispatchUrl);
  if (!normalizedUrl || !params.dispatchToken?.trim()) {
    return {
      dispatchedAt: params.nowIso,
      accepted: false,
      httpStatus: null,
      externalRef: null,
      note: 'Executor dispatch URL or scoped token is missing/invalid (fail-closed, not dispatched).',
    };
  }
  const fetchFn = params.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const res = await fetchFn(normalizedUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.dispatchToken.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        schemaVersion: '1.0.0',
        instanceId: params.instanceId,
        opId: params.opId,
        planHash: params.planHash,
      }),
      redirect: 'manual',
      signal: controller.signal,
    });
    const accepted = res.status >= 200 && res.status < 300;
    let externalRef: string | null = null;
    let sanitizedErrorCode: string | null = null;
    let sanitizedResetAtUtc: string | null = null;
    try {
      const refHeader = res.headers.get('x-dispatch-id') || res.headers.get('x-request-id');
      if (refHeader && SAFE_ID_RE.test(refHeader.trim())) {
        externalRef = refHeader.trim();
      }
      if (!accepted) {
        const rawText = (await res.text()).slice(0, 4096);
        try {
          const parsed = JSON.parse(rawText) as { error_code?: unknown; code?: unknown; resetAtUtc?: unknown };
          const candidate =
            typeof parsed.error_code === 'string'
              ? parsed.error_code.trim()
              : typeof parsed.code === 'string'
                ? parsed.code.trim()
                : '';
          if (/^[A-Z][A-Z0-9_]{2,63}$/.test(candidate)) {
            sanitizedErrorCode = candidate;
          }
          if (
            typeof parsed.resetAtUtc === 'string' &&
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(parsed.resetAtUtc.trim())
          ) {
            sanitizedResetAtUtc = parsed.resetAtUtc.trim();
          }
        } catch {
          // Ignore non-JSON error body; never echo raw upstream response
        }
      } else {
        await res.body?.cancel();
      }
    } catch {
      // ignore
    }
    return {
      dispatchedAt: params.nowIso,
      accepted,
      httpStatus: res.status,
      externalRef,
      errorCode: sanitizedErrorCode,
      resetAtUtc: sanitizedResetAtUtc,
      note: accepted
        ? 'Dispatch request accepted by external endpoint (NOT deployment completion; awaiting signed claim and receipt).'
        : sanitizedErrorCode
          ? `Dispatch endpoint rejected request with HTTP ${res.status} (${sanitizedErrorCode}).`
          : `Dispatch endpoint rejected request with HTTP ${res.status}.`,
    };
  } catch {
    return {
      dispatchedAt: params.nowIso,
      accepted: false,
      httpStatus: null,
      externalRef: null,
      note: 'External executor dispatch failed due to network error or timeout.',
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function expireUnclaimedApprovedOperationIfNeeded(
  db: D1Database,
  row: OperationJournalRow,
  nowIso: string
): Promise<{ readonly expired: boolean; readonly row: OperationJournalRow }> {
  if (row.state !== 'approved') return { expired: false, row };
  let env: Record<string, any>;
  try {
    env = JSON.parse(row.steps_json || '{}');
  } catch {
    return { expired: false, row };
  }
  if (env.claim || env.receipt) return { expired: false, row };
  const expiresAt = env.approval?.approvalExpiresAt || env.plan?.expiresAt;
  if (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt) > Date.parse(nowIso)) {
    return { expired: false, row };
  }
  const steps = Array.isArray(env.steps) ? [...env.steps] : [];
  steps.push({
    at: nowIso,
    state: 'failed',
    event: 'EXPIRED_BEFORE_CLAIM',
    detail: 'Approval TTL elapsed before executor claim.',
  });
  const nextJson = JSON.stringify({ ...env, steps });
  await db
    .prepare(
      `UPDATE wb_operation_journal
       SET state = 'failed', steps_json = ?1, updated_at = ?2
       WHERE op_id = ?3 AND state = 'approved'
         AND json_extract(steps_json, '$.claim') IS NULL
         AND json_extract(steps_json, '$.receipt') IS NULL`
    )
    .bind(nextJson, nowIso, row.op_id)
    .run();
  const updated = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(row.op_id)
    .first()) as OperationJournalRow | null;
  return { expired: true, row: updated ?? { ...row, state: 'failed', steps_json: nextJson, updated_at: nowIso } };
}

export async function cancelUnclaimedOperationPlan(
  db: D1Database,
  row: OperationJournalRow,
  actorSub: string,
  nowIso: string
): Promise<
  | { readonly ok: true; readonly row: OperationJournalRow }
  | { readonly ok: false; readonly code: string; readonly error: string }
> {
  if (row.state !== 'planned' && row.state !== 'approved') {
    return {
      ok: false,
      code: 'OPERATION_NOT_CANCELLABLE',
      error: `Only unclaimed planned or approved operations can be cancelled (state=${row.state}).`,
    };
  }
  let env: Record<string, any>;
  try {
    env = JSON.parse(row.steps_json || '{}');
  } catch {
    return { ok: false, code: 'OPERATION_ENVELOPE_INVALID', error: 'Invalid operation envelope.' };
  }
  if (env.claim || env.receipt) {
    return {
      ok: false,
      code: 'OPERATION_ALREADY_CLAIMED',
      error: 'Cannot cancel an operation already claimed by the executor.',
    };
  }
  const steps = Array.isArray(env.steps) ? [...env.steps] : [];
  steps.push({
    at: nowIso,
    state: 'failed',
    event: 'CANCELLED_BEFORE_CLAIM',
    detail: `Cancelled by operator (${actorSub}) prior to executor claim.`,
  });
  const nextJson = JSON.stringify({ ...env, steps });
  const res = await db
    .prepare(
      `UPDATE wb_operation_journal
       SET state = 'failed', steps_json = ?1, updated_at = ?2
       WHERE op_id = ?3 AND state IN ('planned', 'approved')
         AND json_extract(steps_json, '$.claim') IS NULL
         AND json_extract(steps_json, '$.receipt') IS NULL`
    )
    .bind(nextJson, nowIso, row.op_id)
    .run();
  if (Number(res.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      code: 'OPERATION_STATE_CONFLICT',
      error: 'Operation state changed concurrently; refresh and verify.',
    };
  }
  const updated = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(row.op_id)
    .first()) as OperationJournalRow | null;
  return { ok: true, row: updated ?? { ...row, state: 'failed', steps_json: nextJson, updated_at: nowIso } };
}

export async function recordOperationDispatch(
  db: D1Database,
  params: { opId: string; expectedPlanHash: string; dispatch: OperationDispatchRecord }
): Promise<void> {
  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 AND state = 'approved' AND plan_hash = ?2 LIMIT 1`)
    .bind(params.opId, params.expectedPlanHash)
    .first()) as OperationJournalRow | null;
  if (!row) return;
  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope) return;
  const nowIso = nextMonotonicIso(params.dispatch.dispatchedAt, row.updated_at);
  const isDailyBudgetExhausted =
    params.dispatch.accepted === false &&
    params.dispatch.httpStatus === 429 &&
    params.dispatch.errorCode === 'DAILY_BUDGET_EXHAUSTED';
  const nextState: 'approved' | 'failed' = isDailyBudgetExhausted ? 'failed' : 'approved';
  const nextEnvelope: OperationJournalEnvelope = {
    ...envelope,
    dispatch: params.dispatch,
    steps: [
      ...envelope.steps,
      {
        at: nowIso,
        state: nextState,
        event: params.dispatch.accepted
          ? 'DISPATCH_ACCEPTED_PENDING_CLAIM'
          : isDailyBudgetExhausted
            ? 'DISPATCH_REJECTED_DAILY_BUDGET_EXHAUSTED'
            : 'DISPATCH_NOT_SENT_OR_REJECTED',
        ...(isDailyBudgetExhausted && params.dispatch.resetAtUtc ? { detail: params.dispatch.resetAtUtc } : {}),
      },
    ],
  };
  await db
    .prepare(
      `UPDATE wb_operation_journal
       SET state = ?1, steps_json = ?2, updated_at = ?3
       WHERE op_id = ?4 AND state = 'approved' AND plan_hash = ?5 AND updated_at = ?6`
    )
    .bind(nextState, JSON.stringify(nextEnvelope), nowIso, row.op_id, row.plan_hash, row.updated_at)
    .run();
}

export async function readInstanceTimezoneSetting(db: D1Database): Promise<string | null> {
  try {
    const row = (await db
      .prepare(
        `SELECT value FROM wb_settings WHERE key IN ('site.timezone', 'site_timezone', 'general.timezone', 'timezone') LIMIT 1`
      )
      .first()) as { value?: string | null } | null;
    let tz = typeof row?.value === 'string' ? row.value.trim() : '';
    if (!tz) return null;
    try {
      const parsed = JSON.parse(tz);
      if (typeof parsed === 'string') {
        tz = parsed.trim();
      }
    } catch {
      // Allow plain unquoted seeded values
    }
    if (!tz) return null;
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
      return tz;
    } catch {
      return null;
    }
  } catch {
    return null;
  }
}

export interface ActiveExecutorUpgradeLock {
  readonly opId: string;
  readonly targetVersion: string | null;
  readonly startedAt: string;
  readonly retryAfterSeconds: number;
  readonly retryAtUtc: string;
}

/**
 * L3 (Directive 2A PR P3): Automatically detect and release stuck `webbios-executor`
 * `locked_executing` rows left behind when the browser closes, network drops, or the
 * Worker isolate terminates before `prerequisite-upgrade` finishes its `finally` block.
 */
export async function reconcileStuckExecutorUpgradeLocks(
  db: D1Database,
  params: {
    readonly lockKey: string;
    readonly executorDispatchUrl: string | undefined;
    readonly nowIso: string;
    readonly maxAgeSeconds?: number;
    readonly fetchImpl?: typeof fetch;
  }
): Promise<{
  readonly releasedCount: number;
  readonly outcomes: Array<{ opId: string; newState: 'succeeded' | 'failed'; reason: string }>;
  readonly activeLock: ActiveExecutorUpgradeLock | null;
}> {
  const maxAgeMs = Math.max(30, Math.floor(params.maxAgeSeconds ?? 180)) * 1000;
  const nowMs = Date.parse(params.nowIso);
  const res = await db
    .prepare(
      `SELECT * FROM wb_operation_journal
       WHERE instance_lock_key = ?1 AND target_slug = 'webbios-executor' AND state = 'locked_executing'
       LIMIT 5`
    )
    .bind(params.lockKey)
    .all();
  const rows = (res.results ?? []) as unknown as OperationJournalRow[];
  if (rows.length === 0) return { releasedCount: 0, outcomes: [], activeLock: null };

  let health: Awaited<ReturnType<typeof probeExecutorHealth>> | undefined;
  const getHealth = async () => {
    if (health === undefined) {
      health = await probeExecutorHealth(params.executorDispatchUrl, {
        fetchImpl: params.fetchImpl,
        timeoutMs: 3_000,
      });
    }
    return health;
  };

  const outcomes: Array<{ opId: string; newState: 'succeeded' | 'failed'; reason: string }> = [];
  let activeLock: ActiveExecutorUpgradeLock | null = null;
  for (const row of rows) {
    const createdMs = Date.parse(row.created_at);
    const ageMs = Number.isFinite(nowMs) && Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : maxAgeMs;
    let stepsArr: Array<Record<string, unknown>> = [];
    let targetVersion: string | null = null;
    try {
      const parsed = JSON.parse(row.steps_json);
      if (Array.isArray(parsed)) {
        stepsArr = parsed as Array<Record<string, unknown>>;
        for (const s of stepsArr) {
          const detail = typeof s?.detail === 'string' ? s.detail : '';
          const m = detail.match(/(?:^|\s)targetVersion=([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)/);
          if (m) targetVersion = m[1];
        }
      }
    } catch {
      stepsArr = [];
    }

    let newState: 'succeeded' | 'failed' | null = null;
    let reason = '';
    const h = await getHealth();
    if (h && h.ok && h.version) {
      if (targetVersion) {
        const cmp = compareSemverRc(h.version, targetVersion);
        if (cmp !== null && cmp >= 0) {
          newState = 'succeeded';
          reason = `executor_lock_reconciled_live_version=${h.version}`;
        }
      } else if (ageMs >= 30_000) {
        newState = 'succeeded';
        reason = `executor_lock_reconciled_healthy_legacy=${h.version}`;
      }
    }
    if (!newState && ageMs >= maxAgeMs) {
      newState = 'failed';
      reason = `executor_lock_reconciled_expired_age_s=${Math.floor(ageMs / 1000)}`;
    }
    if (!newState) {
      if (!activeLock) {
        const waitWindowMs = h && h.ok && h.version && !targetVersion ? 30_000 : maxAgeMs;
        const remainingMs = Math.max(1_000, waitWindowMs - ageMs);
        const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
        activeLock = {
          opId: row.op_id,
          targetVersion,
          startedAt: row.created_at,
          retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
          retryAtUtc: new Date(safeNowMs + remainingMs).toISOString(),
        };
      }
      continue;
    }

    const doneIso = nextMonotonicIso(params.nowIso, row.updated_at);
    const nextSteps = [
      ...stepsArr,
      {
        at: doneIso,
        state: newState,
        event: newState === 'succeeded' ? 'executor_prerequisite_upgrade_reconciled_succeeded' : 'executor_prerequisite_upgrade_reconciled_expired',
        detail: reason,
      },
    ];
    const upd = await db
      .prepare(
        `UPDATE wb_operation_journal
         SET state = ?1, steps_json = ?2, updated_at = ?3
         WHERE op_id = ?4 AND state = 'locked_executing' AND updated_at = ?5`
      )
      .bind(newState, JSON.stringify(nextSteps), doneIso, row.op_id, row.updated_at)
      .run();
    if (Number(upd.meta?.changes ?? 0) === 1) {
      outcomes.push({ opId: row.op_id, newState, reason });
    }
  }
  return { releasedCount: outcomes.length, outcomes, activeLock };
}

/**
 * Atomic one-time claim of an `approved` plan (`approved` -> `locked_executing`, D-LC-01 & D-LC-02).
 * Enforces plan_hash + approvalHash integrity, approval expiry, single-use claim semantics,
 * per-instance mutex lock (via SQL guard + `uq_wb_op_journal_active_lock`), and `recovery_required` blocking.
 * If `plan.quiesceOnDeploy` is true for an active App in-place transition, atomically moves the app
 * out of `active` into `disabled` with an epoch increment to fail closed during physical overwrite.
 */
export async function claimOperationPlan(
  db: D1Database,
  params: {
    opId: string;
    expectedInstanceId: string;
    expectedPlanHash: string;
    claimId: string;
    claimedBy: string;
    claimNonce: string;
    resolvePublisherKey: (kid: string) => Promise<Es256PublicJwk | null>;
    coreEnv: CoreRuntimeEnvInput;
    customDomainReady?: boolean;
    expectedInstanceBinding?: InstanceBindingSnapshot | null;
    leaseTtlSeconds?: number;
    liveDashboardDigest?: string | null;
    nowIso?: string;
  }
): Promise<
  | {
      ok: true;
      row: OperationJournalRow;
      envelope: OperationJournalEnvelope;
      effectiveInstallationEpoch: number | null;
      leaseExpiresAt: string;
    }
  | { ok: false; status: 400 | 404 | 409 | 500 | 503; code: string; error: string }
> {
  if (!SAFE_ID_RE.test(params.claimId) || !SAFE_ID_RE.test(params.claimNonce)) {
    return { ok: false, status: 400, code: 'INVALID_CLAIM_PARAMETERS', error: 'Invalid claimId or claimNonce' };
  }
  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(params.opId)
    .first()) as OperationJournalRow | null;
  if (!row) {
    return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: `Operation not found: ${params.opId}` };
  }
  if (row.state !== 'approved') {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_NOT_CLAIMABLE',
      error: `Operation "${params.opId}" cannot be claimed from state "${row.state}"`,
    };
  }
  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope || !envelope.approval || !envelope.approvalHash) {
    return { ok: false, status: 409, code: 'MISSING_APPROVAL_RECORD', error: 'Operation lacks valid human approval' };
  }
  if (envelope.claim !== null) {
    return { ok: false, status: 409, code: 'OPERATION_ALREADY_CLAIMED', error: 'Operation plan was already consumed' };
  }
  const plan = envelope.plan;
  if (plan.instanceId !== params.expectedInstanceId) {
    return { ok: false, status: 409, code: 'INSTANCE_MISMATCH', error: 'Operation belongs to a different instance' };
  }
  const recomputedPlanHash = await sha256HexString(canonicalJsonSerialize(plan));
  const recomputedApprovalHash = await sha256HexString(
    canonicalJsonSerialize({ planHash: recomputedPlanHash, approval: envelope.approval })
  );
  if (recomputedPlanHash !== row.plan_hash || recomputedApprovalHash !== envelope.approvalHash) {
    return { ok: false, status: 409, code: 'PLAN_OR_APPROVAL_TAMPERED', error: 'Plan or approval digest verification failed' };
  }
  if (params.expectedPlanHash !== row.plan_hash || envelope.approval.expectedPlanHash !== row.plan_hash) {
    return { ok: false, status: 409, code: 'PLAN_HASH_MISMATCH', error: 'Claim planHash does not match approved plan' };
  }

  // Enforce BOTH plan expiry and approval expiry against actual current time and monotonic row time (LC-F01)
  const wallNowIso = params.nowIso ?? new Date().toISOString();
  const nowIso = nextMonotonicIso(wallNowIso, row.updated_at);
  const checkMs = Math.max(Date.parse(wallNowIso), Date.parse(nowIso));
  if (!Number.isFinite(Date.parse(plan.expiresAt)) || checkMs >= Date.parse(plan.expiresAt)) {
    return { ok: false, status: 409, code: 'PLAN_EXPIRED', error: 'Operation plan has expired and cannot be claimed' };
  }
  if (
    !Number.isFinite(Date.parse(envelope.approval.approvalExpiresAt)) ||
    checkMs >= Date.parse(envelope.approval.approvalExpiresAt)
  ) {
    return { ok: false, status: 409, code: 'APPROVAL_EXPIRED', error: 'Operation approval has expired and cannot be claimed' };
  }

  // Re-verify publisher ES256 release descriptor against current trusted publisher JWKS right before claim.
  // Contract boundary: Under the official Layer 2A offline descriptor contract (schemaVersion 1.0.0), this proves
  // signature validity against active (non-revoked) publisher keys and slug/version/releaseId/bundleSha256 immutability;
  // online per-release revocation polling requires a separate ratified revocation feed contract.
  const descCheck = await verifySignedReleaseDescriptor({
    descriptorJwt: plan.descriptorJwt,
    resolvePublisherKey: params.resolvePublisherKey,
  });
  if (!descCheck.ok) {
    const err = descCheck as { ok: false; code: string; error: string };
    return { ok: false, status: 409, code: `DESCRIPTOR_TRUST_FAILED_${err.code}`, error: err.error };
  }
  const { descriptor } = descCheck as { ok: true; kid: string; descriptor: ReleaseDescriptorPayload };
  if (
    descriptor.artifactType !== plan.artifactType ||
    descriptor.slug !== plan.targetSlug ||
    descriptor.version !== plan.targetVersion ||
    descriptor.releaseId !== plan.targetReleaseId ||
    descriptor.bundleSha256 !== plan.targetDigest
  ) {
    return {
      ok: false,
      status: 409,
      code: 'DESCRIPTOR_PLAN_MISMATCH',
      error: 'Signed release descriptor no longer matches plan target identity',
    };
  }

  const rawObservedRow = (await db
    .prepare(`SELECT value FROM wb_settings WHERE key = ?1 LIMIT 1`)
    .bind(OBSERVED_CORE_SETTING_KEY)
    .first()) as { value: string } | null;
  const rawObservedValue = rawObservedRow ? rawObservedRow.value : null;
  const liveCore = await getObservedCoreState(db, params.coreEnv);
  const liveCoreVersion = liveCore.coreReleaseVersion || liveCore.apiVersion;

  const extraClauses: string[] = [];
  const extraBinds: unknown[] = [];
  const nextBind = (val: unknown) => {
    extraBinds.push(val);
    return `?${5 + extraBinds.length}`;
  };

  if (rawObservedValue === null) {
    const kP = nextBind(OBSERVED_CORE_SETTING_KEY);
    extraClauses.push(`AND NOT EXISTS (SELECT 1 FROM wb_settings s WHERE s.key = ${kP})`);
  } else {
    const kP = nextBind(OBSERVED_CORE_SETTING_KEY);
    const vP = nextBind(rawObservedValue);
    extraClauses.push(`AND EXISTS (SELECT 1 FROM wb_settings s WHERE s.key = ${kP} AND s.value = ${vP})`);
  }

  let quiesceEpoch: number | null = null;
  let effectiveInstallationEpoch: number | null = null;

  if (liveCore.versionState === 'db_error' || liveCore.versionState === 'corrupt_state') {
    return {
      ok: false,
      status: 503,
      code: liveCore.errorCode || 'OBSERVED_CORE_STATE_UNVERIFIABLE',
      error: 'Cannot claim operation while persisted Core runtime state is unreadable or corrupt.',
    };
  }

  if (plan.artifactType === 'app') {
    if (params.customDomainReady !== true) {
      return {
        ok: false,
        status: 409,
        code: 'CUSTOM_DOMAIN_REQUIRED',
        error: 'Instance must remain in verified custom_domain mode when claiming an app lifecycle plan.',
      };
    }
    if (liveCore.versionState === 'intermediate_mismatch' || !liveCoreVersion) {
      return {
        ok: false,
        status: 409,
        code: 'CORE_STATE_NOT_READY',
        error: 'Cannot claim app plan while Core observed version is missing or in intermediate_mismatch.',
      };
    }
    if (plan.expectedCoreReleaseVersion !== undefined && liveCoreVersion !== plan.expectedCoreReleaseVersion) {
      return {
        ok: false,
        status: 409,
        code: 'STALE_CORE_VERSION_DRIFT',
        error: `Observed Core version drifted from "${String(plan.expectedCoreReleaseVersion)}" to "${liveCoreVersion}".`,
      };
    }
    if (!plan.manifestJson || !plan.manifestSha256 || !SHA256_HEX_RE.test(plan.manifestSha256.trim().toLowerCase())) {
      return { ok: false, status: 409, code: 'MISSING_PLAN_MANIFEST', error: 'App plan missing verified manifest source or digest' };
    }
    const signedManifestRes = await verifySignedAppManifestSource({
      manifestSource: plan.manifestJson,
      descriptor,
    });
    if (!signedManifestRes.ok) {
      const err = signedManifestRes as { ok: false; code: string; error: string };
      return { ok: false, status: 409, code: err.code, error: err.error };
    }
    if (signedManifestRes.manifestSha256 !== plan.manifestSha256.trim().toLowerCase()) {
      return { ok: false, status: 409, code: 'MANIFEST_HASH_TAMPERED', error: 'Stored plan manifest failed digest verification' };
    }
    const manifest = signedManifestRes.manifest;
    const expectedRoutesJson = canonicalJsonSerialize(manifest.backend?.routes ?? { public: [], admin: [] });
    const expectedDepsJson = canonicalJsonSerialize(manifest.dependencies);
    if (plan.routesAllowlistJson !== expectedRoutesJson || plan.dependenciesJson !== expectedDepsJson) {
      return {
        ok: false,
        status: 409,
        code: 'PLAN_MANIFEST_PROJECTION_MISMATCH',
        error: 'Stored plan routes or dependency projections do not match publisher-signed manifest.',
      };
    }
    if (!satisfiesSemVerRange(liveCoreVersion, manifest.compatibility.core)) {
      return {
        ok: false,
        status: 409,
        code: 'INCOMPATIBLE_CORE_VERSION',
        error: `App requires Core "${manifest.compatibility.core}", live observed Core is "${liveCoreVersion}".`,
      };
    }
    if (plan.targetOriginHost) {
      const transportCheck = verifyManifestTransportCapabilityForHost(manifest, plan.targetOriginHost);
      if (!transportCheck.ok) {
        const err = transportCheck as { ok: false; code: string; error: string };
        return { ok: false, status: 409, code: err.code, error: err.error };
      }
    }

    // Validate plan.resourceRefs against publisher-verified manifest (incl. empty stateless set)
    // and enforce cross-owner/same-owner physical resource ownership + atomic SQL CAS under active operation lock
    const planResValidation = validateAppResourceRefsAgainstManifest({
      manifest,
      resourceRefs: plan.resourceRefs ?? [],
      sourceLabel: 'plan',
    });
    if (!planResValidation.ok) {
      const err = planResValidation as { ok: false; code: string; error: string };
      return { ok: false, status: 409, code: err.code, error: err.error };
    }
    const planOwnershipCheck = await checkLocalResourceOwnershipConflicts(db, {
      targetSlug: plan.targetSlug,
      resourceRefs: planResValidation.normalized,
    });
    if (!planOwnershipCheck.ok) {
      const err = planOwnershipCheck as { ok: false; code: string; error: string };
      return { ok: false, status: 409, code: err.code, error: err.error };
    }
    for (const ref of planResValidation.normalized) {
      const rtOther = nextBind(ref.resourceType);
      const prOther = nextBind(ref.physicalRef);
      const slOther = nextBind(plan.targetSlug);
      extraClauses.push(
        `AND NOT EXISTS (SELECT 1 FROM wb_local_resources ro WHERE ro.resource_type = ${rtOther} AND ro.physical_ref = ${prOther} AND ro.slug != ${slOther} AND ro.status != 'purged')`
      );
      const slSame = nextBind(plan.targetSlug);
      const lnSame = nextBind(ref.logicalName);
      const rtSame = nextBind(ref.resourceType);
      const prSame = nextBind(ref.physicalRef);
      extraClauses.push(
        `AND NOT EXISTS (SELECT 1 FROM wb_local_resources rs WHERE rs.slug = ${slSame} AND rs.logical_name = ${lnSame} AND rs.resource_type = ${rtSame} AND (rs.status = 'purged' OR rs.physical_ref != ${prSame}))`
      );
      const slDup = nextBind(plan.targetSlug);
      const rtDup = nextBind(ref.resourceType);
      const prDup = nextBind(ref.physicalRef);
      const lnDup = nextBind(ref.logicalName);
      extraClauses.push(
        `AND NOT EXISTS (SELECT 1 FROM wb_local_resources rd WHERE rd.slug = ${slDup} AND rd.resource_type = ${rtDup} AND rd.physical_ref = ${prDup} AND rd.logical_name != ${lnDup} AND rd.status != 'purged')`
      );
    }

    const liveApp = (await db
      .prepare(`SELECT * FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
      .bind(plan.targetSlug)
      .first()) as LocalInstallationRecord | null;

    const expectedDesired = plan.expectedDesiredVersion ?? null;
    if (plan.operationType === 'install') {
      if (plan.expectedStatus !== 'not_installed' || liveApp !== null) {
        return {
          ok: false,
          status: 409,
          code: 'STALE_PLAN_STATE_DRIFT',
          error: `Install plan for "${plan.targetSlug}" is stale (current status: "${liveApp?.status ?? 'unexpected'}").`,
        };
      }
      const slugP = nextBind(plan.targetSlug);
      extraClauses.push(`AND NOT EXISTS (SELECT 1 FROM wb_local_installations i WHERE i.slug = ${slugP})`);
      effectiveInstallationEpoch = 1;
    } else if (plan.operationType === 'attach_address') {
      if (!liveApp || liveApp.status !== 'active') {
        return {
          ok: false,
          status: 409,
          code: 'STALE_PLAN_STATE_DRIFT',
          error: `Public address attach requires App "${plan.targetSlug}" to be active (found "${liveApp?.status ?? 'missing'}").`,
        };
      }
      if (!manifest.publicAddress) {
        return {
          ok: false,
          status: 409,
          code: 'APP_PUBLIC_ADDRESS_NOT_DECLARED',
          error: `App "${plan.targetSlug}" manifest does not declare publicAddress support.`,
        };
      }
      if (
        liveApp.observed_version !== plan.targetVersion ||
        liveApp.observed_digest !== plan.targetDigest
      ) {
        return {
          ok: false,
          status: 409,
          code: 'STALE_PLAN_STATE_DRIFT',
          error: `Installed App "${plan.targetSlug}" version/digest changed since attach_address plan creation.`,
        };
      }
      const slugP = nextBind(plan.targetSlug);
      const ovP = nextBind(plan.targetVersion);
      const odP = nextBind(plan.targetDigest);
      extraClauses.push(
        `AND EXISTS (SELECT 1 FROM wb_local_installations i WHERE i.slug = ${slugP} AND i.status = 'active' AND i.observed_version = ${ovP} AND i.observed_digest = ${odP})`
      );
      effectiveInstallationEpoch = liveApp.revocation_epoch;
    } else if (plan.operationType === 'update' || plan.operationType === 'reinstall') {
      if (!liveApp) {
        return {
          ok: false,
          status: 409,
          code: 'STALE_PLAN_STATE_DRIFT',
          error: `${plan.operationType} plan for "${plan.targetSlug}" is stale (installation row missing).`,
        };
      }
      if (plan.returnToPrevious) {
        // R-4(c): Explicit claim branch for owner-initiated App returnToPrevious.
        // Accept `recovery_required` (normal failed receipt) OR `active` (when the source op's receipt was lost
        // before transitioning the installation row out of `active`).
        if (liveApp.status !== 'recovery_required' && liveApp.status !== 'active') {
          return {
            ok: false,
            status: 409,
            code: 'STALE_PLAN_STATE_DRIFT',
            error: `App returnToPrevious requires live status "recovery_required" or "active", found "${liveApp.status}".`,
          };
        }
        const ret = plan.returnToPrevious;
        const sourceRow = (await db
          .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
          .bind(ret.sourceOpId)
          .first()) as OperationJournalRow | null;
        const sourceEnv = sourceRow ? parseOperationEnvelope(sourceRow.steps_json) : null;
        const sourceRec = sourceEnv?.reconciliation as { resolution?: string; supersededByOpId?: string } | null;
        const sourceObs = (
          sourceEnv as
            | (OperationJournalEnvelope & {
                serverObservation?: { execution?: string; chainStatus?: string; ledgerRunMatched?: boolean };
              })
            | null
        )?.serverObservation;
        const sourceVerifiedStopped =
          sourceObs?.execution === 'stopped' ||
          (sourceObs?.chainStatus === 'root_absent_or_expired' && sourceObs?.ledgerRunMatched === true);
        const isSourceValidState =
          sourceRow?.state === 'recovery_required' ||
          (sourceRow?.state === 'failed' &&
            sourceRec?.resolution === 'superseded_by_return' &&
            sourceRec?.supersededByOpId === row.op_id);
        if (
          !sourceRow ||
          !sourceEnv ||
          sourceRow.plan_hash !== ret.sourcePlanHash ||
          sourceRow.target_slug !== plan.targetSlug ||
          !isSourceValidState ||
          !sourceVerifiedStopped
        ) {
          return {
            ok: false,
            status: 409,
            code: 'RETURN_SOURCE_INVALID',
            error: 'App returnToPrevious source operation is missing, not superseded_by_return/recovery_required, or not verified stopped.',
          };
        }
        const newestPrior = (await db
          .prepare(
            `SELECT op_id FROM wb_operation_journal
             WHERE target_slug = ?1 AND op_id != ?2
               AND json_extract(steps_json, '$.claim') IS NOT NULL
             ORDER BY created_at DESC LIMIT 1`
          )
          .bind(plan.targetSlug, row.op_id)
          .first()) as { op_id?: string } | null;
        if (!newestPrior?.op_id || newestPrior.op_id !== sourceRow.op_id) {
          return {
            ok: false,
            status: 409,
            code: 'RETURN_SOURCE_NOT_NEWEST',
            error: 'App returnToPrevious source operation is not the newest operation for this App.',
          };
        }
        const slugP = nextBind(plan.targetSlug);
        extraClauses.push(
          `AND EXISTS (SELECT 1 FROM wb_local_installations i WHERE i.slug = ${slugP} AND i.status IN ('recovery_required', 'active'))`
        );
        effectiveInstallationEpoch = liveApp.revocation_epoch;
      } else {
        if (plan.operationType === 'reinstall' && liveApp.status !== 'uninstalled') {
          return {
            ok: false,
            status: 409,
            code: 'STALE_PLAN_STATE_DRIFT',
            error: `Reinstall plan requires "uninstalled" state, found "${liveApp.status}".`,
          };
        }
        if (
          plan.operationType === 'update' &&
          liveApp.status !== 'installed_inactive' &&
          liveApp.status !== 'disabled' &&
          liveApp.status !== 'active'
        ) {
          return {
            ok: false,
            status: 409,
            code: 'STALE_PLAN_STATE_DRIFT',
            error: `Update plan cannot run from live status "${liveApp.status}".`,
          };
        }
        if (
          liveApp.status !== plan.expectedStatus ||
          liveApp.revocation_epoch !== plan.expectedRevocationEpoch ||
          (expectedDesired !== null && liveApp.desired_version !== expectedDesired) ||
          (liveApp.observed_version ?? null) !== plan.expectedObservedVersion ||
          (liveApp.observed_digest ?? null) !== plan.expectedObservedDigest
        ) {
          return {
            ok: false,
            status: 409,
            code: 'STALE_PLAN_STATE_DRIFT',
            error: `Live installation snapshot for "${plan.targetSlug}" drifted since plan creation (status/epoch/version/digest mismatch).`,
          };
        }
        const semCmp = compareSemVer(plan.targetVersion, liveApp.desired_version);
        if ((plan.operationType === 'update' && semCmp <= 0) || (plan.operationType === 'reinstall' && semCmp < 0)) {
          return {
            ok: false,
            status: 409,
            code: 'DOWNGRADE_BLOCKED',
            error: `Target version "${plan.targetVersion}" violates anti-downgrade policy against "${liveApp.desired_version}".`,
          };
        }
        const slugP = nextBind(plan.targetSlug);
        const stP = nextBind(liveApp.status);
        const epP = nextBind(liveApp.revocation_epoch);
        const dvP = nextBind(liveApp.desired_version);
        const ovCond =
          liveApp.observed_version === null
            ? 'i.observed_version IS NULL'
            : `i.observed_version = ${nextBind(liveApp.observed_version)}`;
        const odCond =
          liveApp.observed_digest === null
            ? 'i.observed_digest IS NULL'
            : `i.observed_digest = ${nextBind(liveApp.observed_digest)}`;
        extraClauses.push(
          `AND EXISTS (SELECT 1 FROM wb_local_installations i WHERE i.slug = ${slugP} AND i.status = ${stP} AND i.revocation_epoch = ${epP} AND i.desired_version = ${dvP} AND ${ovCond} AND ${odCond})`
        );
      }

      if (plan.operationType === 'reinstall') {
        const retainCheck = await validateRetainedResourcesForReinstall(db, plan.targetSlug, plan.resourceRefs);
        if (!retainCheck.ok) {
          const err = retainCheck as { ok: false; code: string; error: string };
          return { ok: false, status: 409, code: err.code, error: err.error };
        }
        const liveRetained = (retainCheck as { ok: true; retained: LocalResourceRecord[] }).retained
          .map((r) => ({
            logicalName: r.logical_name,
            resourceType: r.resource_type,
            physicalRef: r.physical_ref,
            status: r.status,
          }))
          .sort((a, b) => `${a.resourceType}:${a.logicalName}`.localeCompare(`${b.resourceType}:${b.logicalName}`));
        if (plan.expectedRetainedResourcesSnapshot !== undefined) {
          const expectedSorted = [...plan.expectedRetainedResourcesSnapshot].sort((a, b) =>
            `${a.resourceType}:${a.logicalName}`.localeCompare(`${b.resourceType}:${b.logicalName}`)
          );
          if (canonicalJsonSerialize(liveRetained) !== canonicalJsonSerialize(expectedSorted)) {
            return {
              ok: false,
              status: 409,
              code: 'STALE_RETAINED_RESOURCES_DRIFT',
              error: `Retained resources for "${plan.targetSlug}" changed since reinstall plan creation.`,
            };
          }
        }
        const slugCntP = nextBind(plan.targetSlug);
        const retCntP = nextBind(liveRetained.length);
        extraClauses.push(
          `AND (SELECT COUNT(*) FROM wb_local_resources rr WHERE rr.slug = ${slugCntP} AND rr.status = 'retained') = ${retCntP}`
        );
        const slugPurgeP = nextBind(plan.targetSlug);
        extraClauses.push(
          `AND NOT EXISTS (SELECT 1 FROM wb_local_resources rr WHERE rr.slug = ${slugPurgeP} AND rr.status = 'purged')`
        );
        for (const rr of liveRetained) {
          const rs = nextBind(plan.targetSlug);
          const rl = nextBind(rr.logicalName);
          const rt = nextBind(rr.resourceType);
          const rp = nextBind(rr.physicalRef);
          extraClauses.push(
            `AND EXISTS (SELECT 1 FROM wb_local_resources rr WHERE rr.slug = ${rs} AND rr.logical_name = ${rl} AND rr.resource_type = ${rt} AND rr.physical_ref = ${rp} AND rr.status = 'retained')`
          );
        }
      }

      if (plan.quiesceOnDeploy && liveApp.status === 'active') {
        const revDeps = await findActiveReverseDependents(db, plan.targetSlug);
        if (!revDeps.ok) {
          const err = revDeps as { ok: false; code: string; error: string };
          return { ok: false, status: 500, code: err.code, error: err.error };
        }
        if (revDeps.dependents.length > 0) {
          return {
            ok: false,
            status: 409,
            code: 'REVERSE_DEPENDENCY_ACTIVE',
            error: `Cannot quiesce "${plan.targetSlug}" while active dependent app(s) rely on it: ${revDeps.dependents.join(', ')}`,
          };
        }
        const activeCountRow = (await db
          .prepare(`SELECT COUNT(*) AS cnt FROM wb_local_installations WHERE status = 'active'`)
          .first()) as { cnt: number } | null;
        const cntP = nextBind(Number(activeCountRow?.cnt ?? 0));
        extraClauses.push(`AND (SELECT COUNT(*) FROM wb_local_installations a WHERE a.status = 'active') = ${cntP}`);
        quiesceEpoch = liveApp.revocation_epoch;
      }
      effectiveInstallationEpoch =
        plan.operationType === 'reinstall'
          ? liveApp.revocation_epoch + 1
          : quiesceEpoch !== null
            ? quiesceEpoch + 1
            : liveApp.revocation_epoch;
    } else {
      return { ok: false, status: 409, code: 'UNSUPPORTED_CLAIM_OPERATION', error: `Unsupported app claim op "${plan.operationType}"` };
    }

    const depCheck = await checkRequiredDependencies(db, manifest.dependencies.required);
    if (!depCheck.ok) {
      return {
        ok: false,
        status: 409,
        code: 'MISSING_REQUIRED_DEPENDENCY',
        error: 'One or more required dependency contracts are missing, inactive, or incompatible at claim time.',
      };
    }
    const liveDepSnapshot = await captureDependencySnapshot(db, manifest.dependencies.required);
    if (plan.expectedDependencySnapshot !== undefined) {
      if (canonicalJsonSerialize(liveDepSnapshot) !== canonicalJsonSerialize(plan.expectedDependencySnapshot)) {
        return {
          ok: false,
          status: 409,
          code: 'STALE_DEPENDENCY_SNAPSHOT_DRIFT',
          error: 'Required dependency version, status, or revocation epoch drifted since plan creation.',
        };
      }
    }
    for (const dep of liveDepSnapshot) {
      const ds = nextBind(dep.slug);
      const de = nextBind(dep.revocationEpoch);
      const dov =
        dep.observedVersion === null
          ? 'd.observed_version IS NULL'
          : `d.observed_version = ${nextBind(dep.observedVersion)}`;
      extraClauses.push(
        `AND EXISTS (SELECT 1 FROM wb_local_installations d WHERE d.slug = ${ds} AND d.status = 'active' AND d.revocation_epoch = ${de} AND ${dov})`
      );
    }

    if (plan.targetOriginHost) {
      const hostConflict = (await db
        .prepare(`SELECT slug FROM wb_provisioned_hosts WHERE origin_host = ?1 AND slug != ?2 LIMIT 1`)
        .bind(plan.targetOriginHost, plan.targetSlug)
        .first()) as { slug: string } | null;
      if (hostConflict) {
        return {
          ok: false,
          status: 409,
          code: 'ORIGIN_HOST_CONFLICT',
          error: `Target originHost "${plan.targetOriginHost}" is already claimed by "${hostConflict.slug}".`,
        };
      }
      const hP = nextBind(plan.targetOriginHost);
      const hsP = nextBind(plan.targetSlug);
      extraClauses.push(`AND NOT EXISTS (SELECT 1 FROM wb_provisioned_hosts h WHERE h.origin_host = ${hP} AND h.slug != ${hsP})`);
    }
  } else {
    // Core update plan re-verification under instance lock (LC-F01 & LC-F03)
    const compRes = extractSignedCoreComponentDigests(descriptor);
    if (!compRes.ok) {
      const err = compRes as { ok: false; code: string; error: string };
      return { ok: false, status: 503, code: err.code, error: err.error };
    }
    const { apiDigest, dashboardDigest } = compRes as { ok: true; apiDigest: string; dashboardDigest: string };
    if (
      plan.coreApiVersion !== descriptor.version ||
      plan.coreDashboardVersion !== descriptor.version ||
      plan.coreApiReleaseDigest !== apiDigest ||
      plan.coreDashboardReleaseDigest !== dashboardDigest
    ) {
      return {
        ok: false,
        status: 409,
        code: 'PLAN_COMPONENT_DIGEST_DRIFT',
        error: 'Core update plan component identities do not match publisher-signed descriptor digests.',
      };
    }
    if (!isSameInstanceBinding(plan.expectedInstanceBinding, params.expectedInstanceBinding)) {
      return {
        ok: false,
        status: 409,
        code: 'INSTANCE_CONFIG_DRIFT',
        error: 'Live instance runtime configuration drifted since the Core update plan was created.',
      };
    }
    if (plan.repair) {
      // Narrow signed repair path: repeats every creation condition at claim time (never loosens normal Core plans).
      if (liveCore.versionState !== 'intermediate_mismatch') {
        return {
          ok: false,
          status: 409,
          code: 'REPAIR_REQUIRES_INTERMEDIATE_MISMATCH',
          error: `Repair plan can only be claimed while Core is in "intermediate_mismatch" (current="${liveCore.versionState}").`,
        };
      }
      const rep = plan.repair;
      // Finding 1, 2, 9: Source MUST still be the latest claimed Core operation at claim time
      const latestClaimedCore = (await db
        .prepare(
          `SELECT op_id FROM wb_operation_journal
           WHERE operation_type = 'core_update'
             AND json_extract(steps_json, '$.claim') IS NOT NULL
           ORDER BY created_at DESC LIMIT 1`
        )
        .first()) as { op_id?: string } | null;
      if (!latestClaimedCore || latestClaimedCore.op_id !== rep.sourceOpId) {
        return {
          ok: false,
          status: 409,
          code: 'REPAIR_SOURCE_NOT_LATEST',
          error: 'Repair plan source is no longer the latest claimed Core operation.',
        };
      }
      const sourceRow = (await db
        .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
        .bind(rep.sourceOpId)
        .first()) as OperationJournalRow | null;
      const sourceEnv = sourceRow ? parseOperationEnvelope(sourceRow.steps_json) : null;
      const sourceRec = (sourceEnv?.reconciliation ?? null) as { resolution?: string } | null;
      const sourceObs = (
        sourceEnv as
          | (OperationJournalEnvelope & {
              serverObservation?: { execution?: string; chainStatus?: string; ledgerRunMatched?: boolean };
            })
          | null
      )?.serverObservation;
      const sourceVerifiedStopped =
        sourceObs?.execution === 'stopped' ||
        (sourceObs?.chainStatus === 'root_absent_or_expired' && sourceObs?.ledgerRunMatched === true);
      if (
        !sourceRow ||
        !sourceEnv ||
        sourceRow.plan_hash !== rep.sourcePlanHash ||
        sourceRow.operation_type !== 'core_update' ||
        sourceRow.state !== 'failed' ||
        sourceRec?.resolution !== 'superseded_by_repair' ||
        !sourceVerifiedStopped
      ) {
        return {
          ok: false,
          status: 409,
          code: 'REPAIR_SOURCE_INVALID',
          error: 'Repair plan source operation is missing, not superseded_by_repair, or not verified stopped.',
        };
      }
      const sp = sourceEnv.plan;
      if (
        sp.targetReleaseId !== plan.targetReleaseId ||
        sp.targetVersion !== plan.targetVersion ||
        sp.targetDigest !== plan.targetDigest ||
        sp.coreApiReleaseDigest !== plan.coreApiReleaseDigest ||
        sp.coreDashboardReleaseDigest !== plan.coreDashboardReleaseDigest
      ) {
        return {
          ok: false,
          status: 409,
          code: 'REPAIR_TARGET_MISMATCH',
          error: 'Repair plan target release/version/digests do not match superseded source plan.',
        };
      }
      const currentLiveApiDig = (params.coreEnv?.CORE_API_RELEASE_DIGEST ?? '').trim().toLowerCase();
      if (!currentLiveApiDig || currentLiveApiDig !== rep.observedApiDigest.toLowerCase()) {
        return {
          ok: false,
          status: 409,
          code: 'REPAIR_LIVE_API_DRIFT',
          error: 'Live Core API digest drifted since repair plan creation.',
        };
      }
      // Finding 9: Repeat live Dashboard check at repair claim time
      const currentLiveDashDig = (params.liveDashboardDigest ?? '').trim().toLowerCase();
      if (!currentLiveDashDig || currentLiveDashDig !== rep.observedDashboardDigest.toLowerCase()) {
        return {
          ok: false,
          status: 409,
          code: 'REPAIR_LIVE_DASHBOARD_DRIFT',
          error: 'Live Core Dashboard digest is unverified or drifted since repair plan creation.',
        };
      }
      if (
        typeof liveCore.overlayConfigVersion === 'number' &&
        (plan.expectedOverlayConfigVersion === null || plan.expectedOverlayConfigVersion <= liveCore.overlayConfigVersion)
      ) {
        return {
          ok: false,
          status: 409,
          code: 'REPAIR_OVERLAY_VERSION_NOT_HIGHER',
          error: 'Repair plan expectedOverlayConfigVersion must be strictly greater than stored overlayConfigVersion.',
        };
      }
    } else if (plan.returnToPrevious) {
      // R-4(c): Explicit claim branch for owner-initiated Core returnToPrevious.
      if (liveCore.versionState === 'aligned') {
        return {
          ok: false,
          status: 409,
          code: 'CORE_ALREADY_ALIGNED',
          error: 'Core is already aligned; returnToPrevious is not applicable.',
        };
      }
      const ret = plan.returnToPrevious;
      const sourceRow = (await db
        .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
        .bind(ret.sourceOpId)
        .first()) as OperationJournalRow | null;
      const sourceEnv = sourceRow ? parseOperationEnvelope(sourceRow.steps_json) : null;
      const sourceRec = sourceEnv?.reconciliation as { resolution?: string; supersededByOpId?: string } | null;
      const sourceObs = (
        sourceEnv as
          | (OperationJournalEnvelope & {
              serverObservation?: { execution?: string; chainStatus?: string; ledgerRunMatched?: boolean };
            })
          | null
      )?.serverObservation;
      const sourceVerifiedStopped =
        sourceObs?.execution === 'stopped' ||
        (sourceObs?.chainStatus === 'root_absent_or_expired' && sourceObs?.ledgerRunMatched === true);
      const isSourceValidState =
        sourceRow?.state === 'recovery_required' ||
        (sourceRow?.state === 'failed' &&
          sourceRec?.resolution === 'superseded_by_return' &&
          sourceRec?.supersededByOpId === row.op_id);
      if (
        !sourceRow ||
        !sourceEnv ||
        sourceRow.plan_hash !== ret.sourcePlanHash ||
        sourceRow.operation_type !== 'core_update' ||
        !isSourceValidState ||
        !sourceVerifiedStopped
      ) {
        return {
          ok: false,
          status: 409,
          code: 'RETURN_SOURCE_INVALID',
          error: 'Core returnToPrevious source operation is missing, not superseded_by_return/recovery_required, or not verified stopped.',
        };
      }
      const newestPrior = (await db
        .prepare(
          `SELECT op_id FROM wb_operation_journal
           WHERE operation_type = 'core_update' AND target_slug = 'webbios-core' AND op_id != ?1
             AND json_extract(steps_json, '$.claim') IS NOT NULL
           ORDER BY created_at DESC LIMIT 1`
        )
        .bind(row.op_id)
        .first()) as { op_id?: string } | null;
      if (!newestPrior?.op_id || newestPrior.op_id !== sourceRow.op_id) {
        return {
          ok: false,
          status: 409,
          code: 'RETURN_SOURCE_NOT_NEWEST',
          error: 'Core returnToPrevious source operation is not the newest Core operation.',
        };
      }
    } else {
      if (liveCore.versionState !== 'aligned' || !liveCoreVersion) {
        return {
          ok: false,
          status: 409,
          code: 'CORE_STATE_NOT_ALIGNED',
          error: `Cannot claim Core update while observed Core state is "${liveCore.versionState}".`,
        };
      }
      if (
        plan.expectedStatus !== 'aligned' ||
        liveCoreVersion !== plan.expectedObservedVersion ||
        liveCore.apiReleaseDigest !== plan.expectedObservedDigest ||
        (plan.expectedPrevCoreApiDigest && liveCore.apiReleaseDigest !== plan.expectedPrevCoreApiDigest) ||
        (plan.expectedPrevCoreDashboardDigest && liveCore.dashboardReleaseDigest !== plan.expectedPrevCoreDashboardDigest) ||
        (plan.expectedPrevOverlayConfigVersion !== undefined &&
          liveCore.overlayConfigVersion !== plan.expectedPrevOverlayConfigVersion) ||
        (plan.expectedPrevOverlayDigest !== undefined && liveCore.overlayDigest !== plan.expectedPrevOverlayDigest)
      ) {
        return {
          ok: false,
          status: 409,
          code: 'STALE_CORE_STATE_DRIFT',
          error: 'Observed Core API, Dashboard, or overlay snapshot drifted since plan creation.',
        };
      }
      const semverCmp = compareSemVer(plan.targetVersion, liveCoreVersion);
      const isValidSameVersionR2Bind =
        plan.r2StorageBind === true &&
        semverCmp === 0 &&
        plan.coreApiReleaseDigest === liveCore.apiReleaseDigest &&
        plan.coreDashboardReleaseDigest === liveCore.dashboardReleaseDigest;
      if (semverCmp <= 0 && !isValidSameVersionR2Bind) {
        return {
          ok: false,
          status: 409,
          code: 'DOWNGRADE_BLOCKED',
          error: `Target Core version "${plan.targetVersion}" must be strictly greater than live "${liveCoreVersion}".`,
        };
      }
    }
    const liveApps = await captureInstalledAppsSnapshot(db);
    // B.6: One failed App in recovery_required must NOT block Core updates or other Apps.
    // Core still verifies compatibility.core for every non-uninstalled App (including recovery_required Apps)
    // and never alters the failed App's state.
    if (plan.expectedInstalledAppsSnapshot !== undefined) {
      if (canonicalJsonSerialize(liveApps) !== canonicalJsonSerialize(plan.expectedInstalledAppsSnapshot)) {
        return {
          ok: false,
          status: 409,
          code: 'STALE_INSTALLED_APPS_DRIFT',
          error: 'Installed app inventory changed since Core update plan creation; create a new plan.',
        };
      }
    }
    const appManifestRows = await db
      .prepare(`SELECT slug, manifest_json FROM wb_local_installations WHERE status != 'uninstalled'`)
      .all();
    for (const r of (appManifestRows.results ?? []) as unknown as Array<{ slug: string; manifest_json: string }>) {
      let coreRange = '';
      try {
        const parsed = JSON.parse(r.manifest_json) as { compatibility?: { core?: string } };
        coreRange = typeof parsed?.compatibility?.core === 'string' ? parsed.compatibility.core : '';
      } catch {
        coreRange = '';
      }
      if (!coreRange || !satisfiesSemVerRange(plan.targetVersion, coreRange)) {
        return {
          ok: false,
          status: 409,
          code: 'INCOMPATIBLE_INSTALLED_APP',
          error: `Core update to "${plan.targetVersion}" blocked by incompatible installed app "${r.slug}".`,
        };
      }
    }
    const cntP = nextBind(liveApps.length);
    extraClauses.push(`AND (SELECT COUNT(*) FROM wb_local_installations i WHERE i.status != 'uninstalled') = ${cntP}`);
    for (const appSnap of liveApps) {
      const as = nextBind(appSnap.slug);
      const ast = nextBind(appSnap.status);
      const adv = nextBind(appSnap.desiredVersion);
      const aep = nextBind(appSnap.revocationEpoch);
      const aov =
        appSnap.observedVersion === null
          ? 'i.observed_version IS NULL'
          : `i.observed_version = ${nextBind(appSnap.observedVersion)}`;
      extraClauses.push(
        `AND EXISTS (SELECT 1 FROM wb_local_installations i WHERE i.slug = ${as} AND i.status = ${ast} AND i.desired_version = ${adv} AND i.revocation_epoch = ${aep} AND ${aov})`
      );
    }
  }

  const leaseTtlSec = Math.max(30, Math.min(1800, Math.floor(params.leaseTtlSeconds ?? 300)));
  const leaseExpiresAt = new Date(Date.parse(nowIso) + leaseTtlSec * 1000).toISOString();
  const claim: OperationClaimPayload = {
    claimId: params.claimId,
    claimedBy: params.claimedBy,
    claimedAt: nowIso,
    claimNonce: params.claimNonce,
    effectiveInstallationEpoch,
    leaseExpiresAt,
    lastHeartbeatAt: nowIso,
  };
  const nextEnvelope: OperationJournalEnvelope = {
    ...envelope,
    claim,
    receiptReservation: null,
    steps: [
      ...envelope.steps,
      {
        at: nowIso,
        state: 'locked_executing',
        event: quiesceEpoch !== null ? 'PLAN_CLAIMED_AND_APP_QUIESCED' : 'PLAN_CLAIMED',
      },
    ],
  };

  try {
    const claimSql = `UPDATE wb_operation_journal
       SET state = 'locked_executing',
           steps_json = ?1,
           updated_at = ?2
       WHERE op_id = ?3
         AND state = 'approved'
         AND plan_hash = ?4
         AND updated_at = ?5
         AND NOT EXISTS (
           SELECT 1 FROM wb_operation_journal j
           WHERE j.instance_lock_key = wb_operation_journal.instance_lock_key
             AND (
               j.state IN ('locked_executing', 'verifying')
               OR (j.state = 'recovery_required' AND (j.target_slug = 'webbios-core' OR j.target_slug = wb_operation_journal.target_slug))
             )
         )
         ${extraClauses.join('\n         ')}`;

    const statements: D1PreparedStatement[] = [
      db.prepare(claimSql).bind(JSON.stringify(nextEnvelope), nowIso, row.op_id, row.plan_hash, row.updated_at, ...extraBinds),
    ];

    if (plan.artifactType === 'app' && quiesceEpoch !== null) {
      statements.push(
        db
          .prepare(
            `UPDATE wb_local_installations
             SET status = 'disabled',
                 revocation_epoch = revocation_epoch + 1,
                 updated_at = ?1
             WHERE slug = ?2
               AND status = 'active'
               AND revocation_epoch = ?3
               AND EXISTS (
                 SELECT 1 FROM wb_operation_journal j
                 WHERE j.op_id = ?4 AND j.state = 'locked_executing' AND j.updated_at = ?1
               )`
          )
          .bind(nowIso, plan.targetSlug, quiesceEpoch, row.op_id)
      );
    }

    const batchRes = await db.batch(statements);
    if (Number(batchRes[0]?.meta?.changes ?? 0) !== 1) {
      return {
        ok: false,
        status: 409,
        code: 'CLAIM_LOCK_OR_STATE_CONFLICT',
        error:
          'Operation claim rejected: concurrent state drift, plan already claimed, active instance lock held, or instance requires recovery (zero side effects).',
      };
    }
  } catch (err: unknown) {
    if (isSqliteConstraintError(err)) {
      return {
        ok: false,
        status: 409,
        code: 'INSTANCE_LOCK_CONFLICT',
        error: 'Atomic per-instance execution lock prevented concurrent claim',
      };
    }
    throw err;
  }

  const updated = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(row.op_id)
    .first()) as OperationJournalRow;
  return { ok: true, row: updated, envelope: nextEnvelope, effectiveInstallationEpoch, leaseExpiresAt };
}

export async function renewOperationLease(
  db: D1Database,
  params: {
    opId: string;
    expectedInstanceId: string;
    claimId: string;
    planHash: string;
    leaseTtlSeconds?: number;
    nowIso?: string;
  }
): Promise<
  | { ok: true; row: OperationJournalRow; leaseExpiresAt: string }
  | { ok: false; status: 400 | 404 | 409; code: string; error: string }
> {
  if (!SAFE_ID_RE.test(params.claimId) || !SHA256_HEX_RE.test(params.planHash)) {
    return { ok: false, status: 400, code: 'INVALID_HEARTBEAT_PARAMS', error: 'Invalid claimId or planHash' };
  }
  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(params.opId)
    .first()) as OperationJournalRow | null;
  if (!row) return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: 'Operation not found' };
  if (row.state !== 'locked_executing' && row.state !== 'verifying') {
    return { ok: false, status: 409, code: 'LEASE_NOT_ACTIVE', error: `Operation is in state "${row.state}"` };
  }
  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope || !envelope.claim) {
    return { ok: false, status: 409, code: 'CORRUPT_OPERATION_ENVELOPE', error: 'Operation envelope has no active claim' };
  }
  if (
    envelope.plan.instanceId !== params.expectedInstanceId ||
    row.plan_hash !== params.planHash ||
    envelope.claim.claimId !== params.claimId
  ) {
    return { ok: false, status: 409, code: 'LEASE_BINDING_MISMATCH', error: 'Heartbeat claimId/planHash/instance mismatch' };
  }
  const nowIso = nextMonotonicIso(params.nowIso ?? new Date().toISOString(), row.updated_at);
  const ttlSec = Math.max(30, Math.min(1800, Math.floor(params.leaseTtlSeconds ?? 300)));
  const leaseExpiresAt = new Date(Date.parse(nowIso) + ttlSec * 1000).toISOString();
  const nextEnvelope: OperationJournalEnvelope = {
    ...envelope,
    claim: {
      ...envelope.claim,
      leaseExpiresAt,
      lastHeartbeatAt: nowIso,
    },
  };
  const res = await db
    .prepare(
      `UPDATE wb_operation_journal
       SET steps_json = ?1, updated_at = ?2
       WHERE op_id = ?3 AND state IN ('locked_executing', 'verifying') AND plan_hash = ?4 AND updated_at = ?5`
    )
    .bind(JSON.stringify(nextEnvelope), nowIso, row.op_id, row.plan_hash, row.updated_at)
    .run();
  if (Number(res.meta?.changes ?? 0) !== 1) {
    return { ok: false, status: 409, code: 'LEASE_RENEW_CONFLICT', error: 'Concurrent state change during lease heartbeat' };
  }
  const updated = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(row.op_id)
    .first()) as OperationJournalRow;
  return { ok: true, row: updated, leaseExpiresAt };
}

export async function listApprovedOperationsForExecutor(
  db: D1Database,
  expectedInstanceId: string,
  limit = 20
): Promise<Array<{ opId: string; operationType: string; targetSlug: string; targetVersion: string | null; planHash: string; approvalExpiresAt: string | null; updatedAt: string }>> {
  const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  const lockKey = `instance:${expectedInstanceId}`;
  const res = await db
    .prepare(
      `SELECT * FROM wb_operation_journal
       WHERE instance_lock_key = ?1 AND state = 'approved'
       ORDER BY updated_at ASC LIMIT ?2`
    )
    .bind(lockKey, safeLimit)
    .all();
  const nowMs = Date.now();
  const items: Array<{ opId: string; operationType: string; targetSlug: string; targetVersion: string | null; planHash: string; approvalExpiresAt: string | null; updatedAt: string }> = [];
  for (const row of (res.results ?? []) as unknown as OperationJournalRow[]) {
    const env = parseOperationEnvelope(row.steps_json);
    if (!env || env.plan.instanceId !== expectedInstanceId || !env.approval) continue;
    const expMs = Date.parse(env.approval.approvalExpiresAt);
    if (!Number.isFinite(expMs) || expMs <= nowMs) continue;
    items.push({
      opId: row.op_id,
      operationType: row.operation_type,
      targetSlug: row.target_slug,
      targetVersion: env.plan.targetVersion ?? null,
      planHash: row.plan_hash,
      approvalExpiresAt: env.approval.approvalExpiresAt,
      updatedAt: row.updated_at,
    });
  }
  return items;
}

export const EXECUTOR_ASSERTION_TYP = 'wb-executor-auth+jwt';
export const MANIFEST_SIGNER_ASSERTION_TYP = 'wb-manifest-signer-auth+jwt';
export const MANIFEST_SIGNER_REQUIRED_ROLE = 'approved_plan_reader';
export const MANIFEST_SIGNER_REPLAY_CALLER = '__wb_manifest_signer__';

function canonicalEs256PublicKeyFingerprint(jwk: Es256PublicJwk): string {
  return `${jwk.kty}|${jwk.crv}|${jwk.x}|${jwk.y}`;
}

/**
 * Fail-closed key-isolation check between Executor JWKS and Restricted Manifest Signer JWKS.
 * Returns true if raw non-empty payloads match verbatim, or if any `kid` OR canonical EC P-256
 * public coordinate tuple `(kty, crv, x, y)` overlaps (disjoint key-isolation requirement).
 */
export function jwksShareAnyKeyOrKid(
  a: ReadonlyMap<string, Es256PublicJwk> | null,
  b: ReadonlyMap<string, Es256PublicJwk> | null
): boolean {
  if (!a || !b) return false;
  const bFingerprints = new Set<string>();
  for (const jwk of b.values()) {
    bFingerprints.add(canonicalEs256PublicKeyFingerprint(jwk));
  }
  for (const [kid, jwk] of a.entries()) {
    if (b.has(kid)) return true;
    if (bFingerprints.has(canonicalEs256PublicKeyFingerprint(jwk))) return true;
  }
  return false;
}

function hasSignerExecutorJwksOverlap(
  executorRaw: string | undefined,
  executorJwks: ReadonlyMap<string, Es256PublicJwk> | null,
  signerRaw: string | undefined,
  signerJwks: ReadonlyMap<string, Es256PublicJwk> | null
): boolean {
  const execTrim = (executorRaw || '').trim();
  const signerTrim = (signerRaw || '').trim();
  if (execTrim && signerTrim && execTrim === signerTrim) return true;
  return jwksShareAnyKeyOrKid(executorJwks, signerJwks);
}

/**
 * Rotatable fail-closed Executor caller authentication:
 * 1. Preferred: Short-lived ES256 `X-WebbiOS-Executor-Assertion` JWT signed by a trusted key in
 *    `EXECUTOR_AUTH_JWKS_JSON` (strictly disjoint from `MANIFEST_SIGNER_AUTH_JWKS_JSON`),
 *    bound to `iss === EXECUTOR_ISSUER`, `aud === CORE_INSTANCE_ID`, `exp - iat <= 65s`, and method/path.
 * 2. Rotatable Bearer token fallback: matches any 64-hex SHA-256 entry in `EXECUTOR_CLAIM_TOKEN_HASHES`
 *    (comma-separated for zero-downtime rotation) or `EXECUTOR_CLAIM_TOKEN_HASH`.
 * Completely isolated from Admin JWTs, Manifest Signer assertions, and `wb_sk_*` API keys.
 */
export async function authenticateExecutorRequest(params: {
  env: {
    CORE_INSTANCE_ID?: string;
    EXECUTOR_ISSUER?: string;
    EXECUTOR_AUTH_JWKS_JSON?: string;
    MANIFEST_SIGNER_AUTH_JWKS_JSON?: string;
    EXECUTOR_CLAIM_TOKEN_HASH?: string;
    EXECUTOR_CLAIM_TOKEN_HASHES?: string;
  };
  authHeader: string | undefined;
  assertionHeader?: string | undefined;
  method?: string;
  pathname?: string;
  nowSec?: number;
  requireEs256Assertion?: boolean;
  requireExactMethodAndPath?: boolean;
}): Promise<
  | { ok: true; authMode: 'es256_assertion' | 'bearer_hash'; principal: string; kid?: string }
  | { ok: false; status: 401 | 503; code: string; error: string }
> {
  const jwks = parseTrustedJwksJson(params.env.EXECUTOR_AUTH_JWKS_JSON);
  const signerJwks = parseTrustedJwksJson(params.env.MANIFEST_SIGNER_AUTH_JWKS_JSON);
  if (hasSignerExecutorJwksOverlap(params.env.EXECUTOR_AUTH_JWKS_JSON, jwks, params.env.MANIFEST_SIGNER_AUTH_JWKS_JSON, signerJwks)) {
    return {
      ok: false,
      status: 503,
      code: 'SIGNER_EXECUTOR_KEY_OVERLAP',
      error: 'EXECUTOR_AUTH_JWKS_JSON and MANIFEST_SIGNER_AUTH_JWKS_JSON must be strictly disjoint (no shared kid or public key).',
    };
  }
  const hashSet = new Set<string>();
  const singleHash = (params.env.EXECUTOR_CLAIM_TOKEN_HASH || '').trim().toLowerCase();
  if (SHA256_HEX_RE.test(singleHash)) hashSet.add(singleHash);
  if (typeof params.env.EXECUTOR_CLAIM_TOKEN_HASHES === 'string') {
    for (const part of params.env.EXECUTOR_CLAIM_TOKEN_HASHES.split(',')) {
      const cleaned = part.trim().toLowerCase();
      if (SHA256_HEX_RE.test(cleaned)) hashSet.add(cleaned);
    }
  }

  if (params.requireEs256Assertion) {
    if (!jwks) {
      return {
        ok: false,
        status: 503,
        code: 'EXECUTOR_JWKS_UNCONFIGURED',
        error: 'ES256 executor assertions (EXECUTOR_AUTH_JWKS_JSON) are required for this endpoint.',
      };
    }
  } else if (!jwks && hashSet.size === 0) {
    return {
      ok: false,
      status: 503,
      code: 'EXECUTOR_BOUNDARY_UNCONFIGURED',
      error: 'Executor boundary authentication (EXECUTOR_AUTH_JWKS_JSON or EXECUTOR_CLAIM_TOKEN_HASH[ES]) is not configured.',
    };
  }

  const assertionJwt = (params.assertionHeader || '').trim();
  if (params.requireEs256Assertion && !assertionJwt) {
    return {
      ok: false,
      status: 401,
      code: 'EXECUTOR_ASSERTION_REQUIRED',
      error: 'X-WebbiOS-Executor-Assertion ES256 JWT is required (bearer/admin credentials are forbidden).',
    };
  }
  if (assertionJwt) {
    if (!jwks) {
      return { ok: false, status: 401, code: 'EXECUTOR_JWKS_NOT_ENABLED', error: 'ES256 executor assertions are not configured.' };
    }
    const expectedIssuer = (params.env.EXECUTOR_ISSUER || '').trim();
    const expectedInstanceId = (params.env.CORE_INSTANCE_ID || '').trim();
    if (!expectedIssuer || !expectedInstanceId) {
      return { ok: false, status: 503, code: 'EXECUTOR_ISSUER_UNCONFIGURED', error: 'EXECUTOR_ISSUER and CORE_INSTANCE_ID are required for ES256 executor auth.' };
    }
    const parsed = parseCompactJwtUnverified(assertionJwt);
    if (!parsed) return { ok: false, status: 401, code: 'MALFORMED_EXECUTOR_ASSERTION', error: 'Malformed executor assertion JWT' };
    const { header, payload, signingInput, signatureBytes } = parsed;
    if (header.alg !== 'ES256' || header.typ !== EXECUTOR_ASSERTION_TYP || typeof header.kid !== 'string' || !SAFE_ID_RE.test(header.kid)) {
      return { ok: false, status: 401, code: 'INVALID_EXECUTOR_ASSERTION_HEADER', error: 'Invalid executor assertion header' };
    }
    const pubJwk = jwks.get(header.kid);
    if (!pubJwk) {
      return { ok: false, status: 401, code: 'UNTRUSTED_EXECUTOR_KID', error: 'Unknown or revoked executor signing key' };
    }
    let key: CryptoKey;
    try {
      key = await importEs256PublicKey(pubJwk);
    } catch {
      return { ok: false, status: 401, code: 'INVALID_EXECUTOR_KEY', error: 'Executor signing key could not be imported' };
    }
    const sigOk = await verifyEs256Signature(signingInput, signatureBytes, key);
    if (!sigOk) {
      return { ok: false, status: 401, code: 'INVALID_EXECUTOR_SIGNATURE', error: 'Executor assertion signature verification failed' };
    }
    const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
    const iat = Number(payload.iat);
    const exp = Number(payload.exp);
    if (
      payload.iss !== expectedIssuer ||
      payload.aud !== expectedInstanceId ||
      typeof payload.sub !== 'string' ||
      !SAFE_ID_RE.test(payload.sub) ||
      typeof payload.jti !== 'string' ||
      !SAFE_ID_RE.test(payload.jti) ||
      !Number.isFinite(iat) ||
      !Number.isFinite(exp) ||
      exp <= iat ||
      exp - iat > 65 ||
      iat > nowSec + 5 ||
      exp <= nowSec - 5
    ) {
      return { ok: false, status: 401, code: 'INVALID_EXECUTOR_CLAIMS', error: 'Executor assertion claims or lifetime invalid' };
    }
    if (params.requireExactMethodAndPath) {
      if (
        !params.method ||
        typeof payload.htm !== 'string' ||
        payload.htm.trim().length === 0 ||
        payload.htm.toUpperCase() !== params.method.toUpperCase()
      ) {
        return {
          ok: false,
          status: 401,
          code: 'EXECUTOR_METHOD_MISMATCH',
          error: 'Executor assertion requires exact matching htm HTTP method claim',
        };
      }
      if (
        !params.pathname ||
        typeof payload.htu !== 'string' ||
        payload.htu.trim().length === 0 ||
        payload.htu !== params.pathname
      ) {
        return {
          ok: false,
          status: 401,
          code: 'EXECUTOR_PATH_MISMATCH',
          error: 'Executor assertion requires exact matching htu HTTP pathname claim',
        };
      }
    } else {
      if (params.method && typeof payload.htm === 'string' && payload.htm.toUpperCase() !== params.method.toUpperCase()) {
        return { ok: false, status: 401, code: 'EXECUTOR_METHOD_MISMATCH', error: 'Executor assertion HTTP method mismatch' };
      }
      if (params.pathname && typeof payload.htu === 'string' && payload.htu !== params.pathname) {
        return { ok: false, status: 401, code: 'EXECUTOR_PATH_MISMATCH', error: 'Executor assertion HTTP path mismatch' };
      }
    }
    return { ok: true, authMode: 'es256_assertion', principal: payload.sub, kid: header.kid };
  }

  if (hashSet.size === 0) {
    return { ok: false, status: 401, code: 'EXECUTOR_ASSERTION_REQUIRED', error: 'X-WebbiOS-Executor-Assertion is required.' };
  }
  if (!params.authHeader || !params.authHeader.startsWith('Bearer ')) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Missing executor bearer token' };
  }
  const token = params.authHeader.slice(7).trim();
  if (!token || token.startsWith('wb_sk_')) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Invalid executor credential' };
  }
  const actualHash = await sha256HexString(token);
  let matched = false;
  for (const candidate of hashSet) {
    if (timingSafeEqualStrings(actualHash, candidate)) {
      matched = true;
    }
  }
  if (!matched) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', error: 'Executor token mismatch' };
  }
  return { ok: true, authMode: 'bearer_hash', principal: 'executor-bearer' };
}

/**
 * Strictly isolated fail-closed authentication for the instance-local Operator Manifest Signer
 * read-only pre-claim endpoint (`GET /v1/executor/operations/:opId/approved-plan`).
 * - Requires dedicated `MANIFEST_SIGNER_AUTH_JWKS_JSON`, strictly disjoint from `EXECUTOR_AUTH_JWKS_JSON`.
 * - Accepts ONLY `X-WebbiOS-Signer-Assertion` (`typ: wb-manifest-signer-auth+jwt`, `alg: ES256`,
 *   `role: approved_plan_reader`, exact `iss`/`aud`/`sub`/`htm=GET`/`htu`, lifetime `<= 65s`).
 * - Rejects requests carrying `Authorization` or `X-WebbiOS-Executor-Assertion`.
 * - Enforces atomic single-use `jti` replay protection via existing `wb_broker_jti_replay`.
 */
export async function authenticateManifestSignerRequest(params: {
  env: {
    CORE_INSTANCE_ID?: string;
    EXECUTOR_AUTH_JWKS_JSON?: string;
    MANIFEST_SIGNER_AUTH_JWKS_JSON?: string;
    MANIFEST_SIGNER_ISSUER?: string;
    MANIFEST_SIGNER_PRINCIPAL?: string;
  };
  db: D1Database;
  signerAssertionHeader: string | undefined;
  executorAssertionHeader?: string | undefined;
  authHeader?: string | undefined;
  method: string;
  pathname: string;
  nowSec?: number;
}): Promise<
  | { ok: true; principal: string; kid: string; jti: string }
  | { ok: false; status: 401 | 503; code: string; error: string }
> {
  const signerJwks = parseTrustedJwksJson(params.env.MANIFEST_SIGNER_AUTH_JWKS_JSON);
  const executorJwks = parseTrustedJwksJson(params.env.EXECUTOR_AUTH_JWKS_JSON);
  if (hasSignerExecutorJwksOverlap(params.env.EXECUTOR_AUTH_JWKS_JSON, executorJwks, params.env.MANIFEST_SIGNER_AUTH_JWKS_JSON, signerJwks)) {
    return {
      ok: false,
      status: 503,
      code: 'SIGNER_EXECUTOR_KEY_OVERLAP',
      error: 'EXECUTOR_AUTH_JWKS_JSON and MANIFEST_SIGNER_AUTH_JWKS_JSON must be strictly disjoint (no shared kid or public key).',
    };
  }
  const expectedIssuer = (params.env.MANIFEST_SIGNER_ISSUER || '').trim();
  const expectedPrincipal = (params.env.MANIFEST_SIGNER_PRINCIPAL || '').trim();
  const expectedInstanceId = (params.env.CORE_INSTANCE_ID || '').trim();
  if (!signerJwks || !expectedIssuer || !expectedPrincipal || !expectedInstanceId) {
    return {
      ok: false,
      status: 503,
      code: 'SIGNER_BOUNDARY_UNCONFIGURED',
      error: 'MANIFEST_SIGNER_AUTH_JWKS_JSON, MANIFEST_SIGNER_ISSUER, MANIFEST_SIGNER_PRINCIPAL, and CORE_INSTANCE_ID are required.',
    };
  }
  if ((params.authHeader || '').trim() || (params.executorAssertionHeader || '').trim()) {
    return {
      ok: false,
      status: 401,
      code: 'SIGNER_DEDICATED_HEADER_ONLY',
      error: 'Only X-WebbiOS-Signer-Assertion is permitted on the approved-plan reader endpoint.',
    };
  }
  const assertionJwt = (params.signerAssertionHeader || '').trim();
  if (!assertionJwt) {
    return {
      ok: false,
      status: 401,
      code: 'SIGNER_ASSERTION_REQUIRED',
      error: 'X-WebbiOS-Signer-Assertion ES256 JWT is required.',
    };
  }
  if (params.method.toUpperCase() !== 'GET') {
    return {
      ok: false,
      status: 401,
      code: 'SIGNER_METHOD_FORBIDDEN',
      error: 'Manifest signer assertions are restricted to HTTP GET.',
    };
  }

  const parsed = parseCompactJwtUnverified(assertionJwt);
  if (!parsed) {
    return { ok: false, status: 401, code: 'MALFORMED_SIGNER_ASSERTION', error: 'Malformed manifest signer assertion JWT' };
  }
  const { header, payload, signingInput, signatureBytes } = parsed;
  if (
    header.alg !== 'ES256' ||
    header.typ !== MANIFEST_SIGNER_ASSERTION_TYP ||
    typeof header.kid !== 'string' ||
    !SAFE_ID_RE.test(header.kid)
  ) {
    return { ok: false, status: 401, code: 'INVALID_SIGNER_ASSERTION_HEADER', error: 'Invalid manifest signer assertion header' };
  }
  const pubJwk = signerJwks.get(header.kid);
  if (!pubJwk) {
    return { ok: false, status: 401, code: 'UNTRUSTED_SIGNER_KID', error: 'Unknown or revoked manifest signer key' };
  }
  let key: CryptoKey;
  try {
    key = await importEs256PublicKey(pubJwk);
  } catch {
    return { ok: false, status: 401, code: 'INVALID_SIGNER_KEY', error: 'Manifest signer key could not be imported' };
  }
  const sigOk = await verifyEs256Signature(signingInput, signatureBytes, key);
  if (!sigOk) {
    return { ok: false, status: 401, code: 'INVALID_SIGNER_SIGNATURE', error: 'Manifest signer assertion signature verification failed' };
  }
  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  const iat = Number(payload.iat);
  const exp = Number(payload.exp);
  if (
    payload.iss !== expectedIssuer ||
    payload.aud !== expectedInstanceId ||
    payload.sub !== expectedPrincipal ||
    payload.role !== MANIFEST_SIGNER_REQUIRED_ROLE ||
    typeof payload.jti !== 'string' ||
    !SAFE_ID_RE.test(payload.jti) ||
    !Number.isFinite(iat) ||
    !Number.isFinite(exp) ||
    exp <= iat ||
    exp - iat > 65 ||
    iat > nowSec + 5 ||
    exp <= nowSec - 5
  ) {
    return { ok: false, status: 401, code: 'INVALID_SIGNER_CLAIMS', error: 'Manifest signer assertion claims, role, or lifetime invalid' };
  }
  if (typeof payload.htm !== 'string' || payload.htm !== 'GET') {
    return { ok: false, status: 401, code: 'SIGNER_METHOD_MISMATCH', error: 'Manifest signer assertion requires exact htm="GET"' };
  }
  if (typeof payload.htu !== 'string' || payload.htu.length === 0 || payload.htu !== params.pathname) {
    return { ok: false, status: 401, code: 'SIGNER_PATH_MISMATCH', error: 'Manifest signer assertion requires exact matching htu pathname' };
  }

  // Atomic single-use jti replay guard reusing existing Core `wb_broker_jti_replay` table (zero schema change)
  try {
    const nowIso = new Date(nowSec * 1000).toISOString();
    const expiresIso = new Date((exp + 10) * 1000).toISOString();
    const pathHash = await sha256HexString(params.pathname);
    const emptyBodyHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const ins = await params.db
      .prepare(
        `INSERT OR IGNORE INTO wb_broker_jti_replay
           (caller_service, jti, target_slug, method, path_hash, body_sha256, expires_at, created_at)
         VALUES (?1, ?2, ?3, 'GET', ?4, ?5, ?6, ?7)`
      )
      .bind(MANIFEST_SIGNER_REPLAY_CALLER, payload.jti, '__approved_plan__', pathHash, emptyBodyHash, expiresIso, nowIso)
      .run();
    if (Number(ins.meta?.changes ?? 0) !== 1) {
      return { ok: false, status: 401, code: 'SIGNER_ASSERTION_REPLAYED', error: 'Manifest signer assertion jti has already been consumed.' };
    }
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'SIGNER_REPLAY_GUARD_FAILED',
      error: 'Unable to record single-use manifest signer assertion replay nonce.',
    };
  }

  return { ok: true, principal: expectedPrincipal, kid: header.kid, jti: payload.jti };
}

export interface ApprovedOperationPlanForSigner {
  opId: string;
  instanceId: string;
  planHash: string;
  state: 'approved';
  operationType: 'core_update' | 'install' | 'update' | 'reinstall' | 'attach_address';
  artifactType: 'core' | 'app';
  targetSlug: string;
  targetReleaseId: string | null;
  targetVersion: string;
  targetDigest: string;
  descriptorJwt: string;
  manifestJson: string | null;
  manifestSha256: string | null;
  targetOriginHost: string | null;
  publicAddressHostname?: string | null;
  publicAddressLabel?: string | null;
  targetWorkerScriptId?: string | null;
  resourceRefs: Array<{ logicalName: string; resourceType: 'd1' | 'r2' | 'kv'; physicalRef: string }>;
  coreApiVersion: string | null;
  coreApiReleaseDigest: string | null;
  coreDashboardVersion: string | null;
  coreDashboardReleaseDigest: string | null;
  expectedOverlayConfigVersion: number | null;
  expectedInstanceBinding: {
    instanceId: string;
    domainMode: string | null;
    adminOrigin: string | null;
    apiOrigin: string | null;
    apiBaseUrl: string | null;
  } | null;
  repair?: {
    sourceOpId: string;
    sourcePlanHash: string;
    observedApiDigest: string;
    observedDashboardDigest: string;
  } | null;
  returnToPrevious?: {
    sourceOpId: string;
    sourcePlanHash: string;
  } | null;
  r2StorageBind?: boolean;
  planExpiresAt: string;
  approval: {
    expectedPlanHash: string;
    approvedBySub: string;
    approvedAt: string;
    approvalExpiresAt: string;
  };
  approvalHash: string | null;
}

/**
 * Strictly read-only pre-claim snapshot of an approved, unexpired operation plan for the dedicated
 * instance-local operator manifest signer (Blocker B2). Never mutates journal state or creates a claim.
 */
export async function readApprovedOperationPlanForSigner(
  db: D1Database,
  params: { opId: string; expectedInstanceId: string; expectedPlanHash: string; nowIso?: string }
): Promise<
  | { ok: true; data: ApprovedOperationPlanForSigner }
  | { ok: false; status: 400 | 404 | 409; code: string; error: string }
> {
  const opId = (params.opId || '').trim();
  const expectedInstanceId = (params.expectedInstanceId || '').trim();
  const expectedPlanHash = (params.expectedPlanHash || '').trim().toLowerCase();
  if (!opId || !SAFE_ID_RE.test(opId)) {
    return { ok: false, status: 400, code: 'INVALID_OP_ID', error: 'Invalid operation ID.' };
  }
  if (!SHA256_HEX_RE.test(expectedPlanHash)) {
    return { ok: false, status: 400, code: 'INVALID_PLAN_HASH', error: 'Query parameter planHash must be a 64-hex SHA-256.' };
  }
  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(opId)
    .first()) as OperationJournalRow | null;
  if (!row) {
    return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: 'Operation not found.' };
  }
  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope || envelope.plan.instanceId !== expectedInstanceId) {
    return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: 'Operation not found for this instance.' };
  }
  if (!timingSafeEqualStrings(row.plan_hash.toLowerCase(), expectedPlanHash)) {
    return { ok: false, status: 409, code: 'PLAN_HASH_MISMATCH', error: 'Requested planHash does not match stored operation plan.' };
  }
  const recomputedPlanHash = await sha256HexString(canonicalJsonSerialize(envelope.plan));
  if (!timingSafeEqualStrings(recomputedPlanHash, row.plan_hash.toLowerCase())) {
    return { ok: false, status: 409, code: 'PLAN_INTEGRITY_MISMATCH', error: 'Stored operation plan failed integrity hash check.' };
  }
  if (row.state !== 'approved') {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_NOT_APPROVED',
      error: `Approved-plan snapshot is only available in state "approved" (current="${row.state}").`,
    };
  }
  if (!envelope.approval || !timingSafeEqualStrings(envelope.approval.expectedPlanHash.toLowerCase(), row.plan_hash.toLowerCase())) {
    return { ok: false, status: 409, code: 'APPROVAL_MISSING_OR_INVALID', error: 'Operation is missing a valid bound approval payload.' };
  }
  if (envelope.approvalHash) {
    const recomputedApprovalHash = await sha256HexString(
      canonicalJsonSerialize({ planHash: row.plan_hash, approval: envelope.approval })
    );
    if (!timingSafeEqualStrings(recomputedApprovalHash, envelope.approvalHash.toLowerCase())) {
      return { ok: false, status: 409, code: 'APPROVAL_INTEGRITY_MISMATCH', error: 'Stored approval payload failed integrity hash check.' };
    }
  }
  const nowMs = Date.parse(params.nowIso ?? new Date().toISOString());
  const planExpiresMs = Date.parse(envelope.plan.expiresAt);
  const approvalExpiresMs = Date.parse(envelope.approval.approvalExpiresAt);
  if (!Number.isFinite(planExpiresMs) || nowMs >= planExpiresMs) {
    return { ok: false, status: 409, code: 'PLAN_EXPIRED', error: 'Operation plan has expired.' };
  }
  if (!Number.isFinite(approvalExpiresMs) || nowMs >= approvalExpiresMs) {
    return { ok: false, status: 409, code: 'APPROVAL_EXPIRED', error: 'Operation approval has expired.' };
  }

  if (
    envelope.plan.operationType !== 'core_update' &&
    envelope.plan.operationType !== 'install' &&
    envelope.plan.operationType !== 'update' &&
    envelope.plan.operationType !== 'reinstall' &&
    envelope.plan.operationType !== 'attach_address'
  ) {
    return { ok: false, status: 409, code: 'UNSUPPORTED_OPERATION_TYPE', error: 'Operation type is not eligible for manifest signing.' };
  }

  return {
    ok: true,
    data: {
      opId: row.op_id,
      instanceId: envelope.plan.instanceId,
      planHash: row.plan_hash,
      state: 'approved',
      operationType: envelope.plan.operationType,
      artifactType: envelope.plan.artifactType,
      targetSlug: envelope.plan.targetSlug,
      targetReleaseId: envelope.plan.targetReleaseId ?? null,
      targetVersion: envelope.plan.targetVersion,
      targetDigest: envelope.plan.targetDigest,
      descriptorJwt: envelope.plan.descriptorJwt,
      manifestJson: envelope.plan.manifestJson ?? null,
      manifestSha256: envelope.plan.manifestSha256 ?? null,
      targetOriginHost: envelope.plan.targetOriginHost ?? null,
      publicAddressHostname: envelope.plan.publicAddressHostname ?? null,
      publicAddressLabel: envelope.plan.publicAddressLabel ?? null,
      targetWorkerScriptId: envelope.plan.targetWorkerScriptId ?? null,
      resourceRefs: Array.isArray(envelope.plan.resourceRefs) ? envelope.plan.resourceRefs : [],
      coreApiVersion: envelope.plan.coreApiVersion ?? null,
      coreApiReleaseDigest: envelope.plan.coreApiReleaseDigest ?? null,
      coreDashboardVersion: envelope.plan.coreDashboardVersion ?? null,
      coreDashboardReleaseDigest: envelope.plan.coreDashboardReleaseDigest ?? null,
      expectedOverlayConfigVersion: envelope.plan.expectedOverlayConfigVersion ?? null,
      expectedInstanceBinding: envelope.plan.expectedInstanceBinding
        ? {
            instanceId: envelope.plan.expectedInstanceBinding.instanceId,
            domainMode: envelope.plan.expectedInstanceBinding.domainMode ?? null,
            adminOrigin: envelope.plan.expectedInstanceBinding.adminOrigin ?? null,
            apiOrigin: envelope.plan.expectedInstanceBinding.apiOrigin ?? null,
            apiBaseUrl: envelope.plan.expectedInstanceBinding.apiBaseUrl ?? null,
          }
        : null,
      repair: envelope.plan.repair ?? null,
      returnToPrevious: envelope.plan.returnToPrevious ?? null,
      ...(envelope.plan.r2StorageBind === true ? { r2StorageBind: true } : {}),
      planExpiresAt: envelope.plan.expiresAt,
      approval: {
        expectedPlanHash: envelope.approval.expectedPlanHash,
        approvedBySub: envelope.approval.approvedBySub,
        approvedAt: envelope.approval.approvedAt,
        approvalExpiresAt: envelope.approval.approvalExpiresAt,
      },
      approvalHash: envelope.approvalHash ?? null,
    },
  };
}

export interface AppProvisioningPolicyEntry {
  targetOriginHost: string;
  resourceRefs: Array<{ logicalName: string; resourceType: 'd1' | 'r2' | 'kv'; physicalRef: string }>;
}

export interface DynamicAppProvisioningPolicyConfig {
  readonly schemaVersion: '2.0.0';
  readonly mode: 'dynamic_instance_namespace';
  readonly instanceSlug: string;
  readonly domainMode: 'custom_domain' | 'free_domain';
  readonly zoneSuffix: string;
  readonly reservedSubdomains: ReadonlySet<string>;
  readonly overrides: ReadonlyMap<string, Partial<AppProvisioningPolicyEntry>>;
}

export type ParsedAppProvisioningPolicy =
  | { readonly ok: true; readonly schemaVersion: '1.0.0'; readonly apps: Map<string, AppProvisioningPolicyEntry> }
  | { readonly ok: true; readonly schemaVersion: '2.0.0'; readonly dynamic: DynamicAppProvisioningPolicyConfig; readonly apps: Map<string, AppProvisioningPolicyEntry> }
  | { readonly ok: false; readonly code: string; readonly error: string };

/**
 * Parse env-bound `APP_PROVISIONING_POLICY_JSON` supporting:
 * - `schemaVersion: "1.0.0"` (legacy static per-slug `apps` map), AND
 * - `schemaVersion: "2.0.0"` (`mode: "dynamic_instance_namespace"` — dynamic App Store extensibility
 *   deriving deterministic instance-scoped hostnames & D1 physicalRefs for ANY valid signed Manifest v2.0.0 App
 *   in both `custom_domain` and `free_domain` modes with ZERO Core redeploy per App).
 */
export function parseAppProvisioningPolicyJson(
  raw: string | undefined
): ParsedAppProvisioningPolicy {
  const trimmed = (raw || '').trim();
  if (!trimmed) {
    return {
      ok: false,
      code: 'APP_PROVISIONING_POLICY_UNCONFIGURED',
      error: 'APP_PROVISIONING_POLICY_JSON is not configured for server-side catalog app planning.',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      code: 'APP_PROVISIONING_POLICY_INVALID',
      error: 'APP_PROVISIONING_POLICY_JSON is not valid JSON.',
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: 'APP_PROVISIONING_POLICY_JSON must be a JSON object.' };
  }
  const root = parsed as Record<string, unknown>;

  if (root.schemaVersion === '2.0.0') {
    const allowedV2Keys = new Set([
      'schemaVersion',
      'mode',
      'instanceSlug',
      'domainMode',
      'zoneSuffix',
      'reservedSubdomains',
      'overrides',
    ]);
    for (const key of Object.keys(root)) {
      if (!allowedV2Keys.has(key)) {
        return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Unsupported key "${key}" in APP_PROVISIONING_POLICY_JSON v2.0.0.` };
      }
    }
    if (root.mode !== 'dynamic_instance_namespace') {
      return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: 'APP_PROVISIONING_POLICY_JSON v2.0.0 requires mode "dynamic_instance_namespace".' };
    }
    const instanceSlug = typeof root.instanceSlug === 'string' ? root.instanceSlug.trim().toLowerCase() : '';
    if (!INSTANCE_SLUG_RE.test(instanceSlug)) {
      return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: 'Invalid instanceSlug in APP_PROVISIONING_POLICY_JSON v2.0.0.' };
    }
    const domainMode = root.domainMode;
    if (domainMode !== 'custom_domain' && domainMode !== 'free_domain') {
      return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: 'domainMode must be "custom_domain" or "free_domain".' };
    }
    const zoneSuffix = typeof root.zoneSuffix === 'string' ? root.zoneSuffix.trim().toLowerCase().replace(/^\.+|\.+$/g, '') : '';
    if (domainMode === 'free_domain') {
      if (!isAccountScopedWorkersDevSuffix(zoneSuffix)) {
        return {
          ok: false,
          code: 'APP_PROVISIONING_POLICY_INVALID',
          error: 'free_domain APP_PROVISIONING_POLICY_JSON requires an account-scoped "<subdomain>.workers.dev" zoneSuffix.',
        };
      }
    } else if (!zoneSuffix || !DNS_HOSTNAME_RE.test(zoneSuffix) || zoneSuffix.endsWith('.workers.dev') || zoneSuffix.endsWith('.pages.dev')) {
      return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: 'Invalid custom_domain zoneSuffix in APP_PROVISIONING_POLICY_JSON v2.0.0.' };
    }
    const reservedSubdomains = new Set<string>(DEFAULT_RESERVED_APP_SUBDOMAINS);
    if (root.reservedSubdomains !== undefined) {
      if (!Array.isArray(root.reservedSubdomains) || root.reservedSubdomains.length > 64) {
        return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: 'reservedSubdomains must be an array of at most 64 labels.' };
      }
      for (const r of root.reservedSubdomains) {
        if (typeof r !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(r.trim().toLowerCase())) {
          return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Invalid reservedSubdomains entry "${String(r)}".` };
        }
        reservedSubdomains.add(r.trim().toLowerCase());
      }
    }
    const overrides = new Map<string, Partial<AppProvisioningPolicyEntry>>();
    if (root.overrides !== undefined) {
      if (!root.overrides || typeof root.overrides !== 'object' || Array.isArray(root.overrides)) {
        return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: 'overrides must be a JSON object map.' };
      }
      const entries = Object.entries(root.overrides as Record<string, unknown>);
      if (entries.length > 32) {
        return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: 'overrides may declare at most 32 entries.' };
      }
      for (const [slug, val] of entries) {
        if (!SLUG_RE.test(slug) || !val || typeof val !== 'object' || Array.isArray(val)) {
          return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Invalid override for "${slug}".` };
        }
        const rec = val as Record<string, unknown>;
        for (const k of Object.keys(rec)) {
          if (k !== 'targetOriginHost' && k !== 'resourceRefs') {
            return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Unsupported override field "${k}" for "${slug}".` };
          }
        }
        const parsedEntry: Partial<AppProvisioningPolicyEntry> = {};
        if (rec.targetOriginHost !== undefined) {
          const h = typeof rec.targetOriginHost === 'string' ? rec.targetOriginHost.trim().toLowerCase() : '';
          if (!h) return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Invalid override targetOriginHost for "${slug}".` };
          parsedEntry.targetOriginHost = h;
        }
        if (rec.resourceRefs !== undefined) {
          if (!Array.isArray(rec.resourceRefs) || rec.resourceRefs.length > 16) {
            return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Invalid override resourceRefs for "${slug}".` };
          }
          const refs: AppProvisioningPolicyEntry['resourceRefs'] = [];
          for (const item of rec.resourceRefs) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) {
              return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Malformed override resourceRef for "${slug}".` };
            }
            const r = item as Record<string, unknown>;
            const logicalName = typeof r.logicalName === 'string' ? r.logicalName.trim() : '';
            const physicalRef = typeof r.physicalRef === 'string' ? r.physicalRef.trim() : '';
            const resourceType = r.resourceType;
            if (!SAFE_ID_RE.test(logicalName) || !SAFE_ID_RE.test(physicalRef) || (resourceType !== 'd1' && resourceType !== 'r2' && resourceType !== 'kv')) {
              return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Invalid override resourceRef for "${slug}".` };
            }
            refs.push({ logicalName, resourceType, physicalRef });
          }
          parsedEntry.resourceRefs = refs;
        }
        overrides.set(slug, parsedEntry);
      }
    }
    return {
      ok: true,
      schemaVersion: '2.0.0',
      dynamic: {
        schemaVersion: '2.0.0',
        mode: 'dynamic_instance_namespace',
        instanceSlug,
        domainMode,
        zoneSuffix,
        reservedSubdomains,
        overrides,
      },
      apps: new Map<string, AppProvisioningPolicyEntry>(),
    };
  }

  for (const key of Object.keys(root)) {
    if (key !== 'schemaVersion' && key !== 'apps') {
      return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Unsupported key "${key}" in APP_PROVISIONING_POLICY_JSON.` };
    }
  }
  if (root.schemaVersion !== '1.0.0' || !root.apps || typeof root.apps !== 'object' || Array.isArray(root.apps)) {
    return {
      ok: false,
      code: 'APP_PROVISIONING_POLICY_INVALID',
      error: 'APP_PROVISIONING_POLICY_JSON requires schemaVersion "1.0.0" (with apps map) or "2.0.0" (dynamic_instance_namespace).',
    };
  }
  const appEntries = Object.entries(root.apps as Record<string, unknown>);
  if (appEntries.length === 0 || appEntries.length > 32) {
    return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: 'APP_PROVISIONING_POLICY_JSON must declare between 1 and 32 apps.' };
  }
  const apps = new Map<string, AppProvisioningPolicyEntry>();
  const globalPhysical = new Set<string>();
  const globalHosts = new Set<string>();
  for (const [slug, val] of appEntries) {
    if (!SLUG_RE.test(slug) || !val || typeof val !== 'object' || Array.isArray(val)) {
      return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Invalid app policy entry for "${slug}".` };
    }
    const rec = val as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (key !== 'targetOriginHost' && key !== 'resourceRefs') {
        return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Unsupported field "${key}" in app policy for "${slug}".` };
      }
    }
    const targetOriginHost = typeof rec.targetOriginHost === 'string' ? rec.targetOriginHost.trim().toLowerCase() : '';
    if (!targetOriginHost || globalHosts.has(targetOriginHost)) {
      return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Missing or duplicate targetOriginHost for "${slug}".` };
    }
    globalHosts.add(targetOriginHost);
    if (!Array.isArray(rec.resourceRefs) || rec.resourceRefs.length > 16) {
      return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `resourceRefs for "${slug}" must be an array of at most 16 entries.` };
    }
    const refs: AppProvisioningPolicyEntry['resourceRefs'] = [];
    const seenLogical = new Set<string>();
    for (const item of rec.resourceRefs) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Malformed resourceRef for "${slug}".` };
      }
      const r = item as Record<string, unknown>;
      const logicalName = typeof r.logicalName === 'string' ? r.logicalName.trim() : '';
      const physicalRef = typeof r.physicalRef === 'string' ? r.physicalRef.trim() : '';
      const resourceType = r.resourceType;
      if (
        !SAFE_ID_RE.test(logicalName) ||
        !SAFE_ID_RE.test(physicalRef) ||
        (resourceType !== 'd1' && resourceType !== 'r2' && resourceType !== 'kv')
      ) {
        return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Invalid resourceRef declaration for "${slug}".` };
      }
      const lKey = `${resourceType}:${logicalName}`;
      const pKey = `${resourceType}:${physicalRef}`;
      if (seenLogical.has(lKey) || globalPhysical.has(pKey)) {
        return { ok: false, code: 'APP_PROVISIONING_POLICY_INVALID', error: `Duplicate logical or physical resourceRef in policy for "${slug}".` };
      }
      seenLogical.add(lKey);
      globalPhysical.add(pKey);
      refs.push({ logicalName, resourceType, physicalRef });
    }
    apps.set(slug, { targetOriginHost, resourceRefs: refs });
  }
  return { ok: true, schemaVersion: '1.0.0', apps };
}

/**
 * Resolve exact `targetOriginHost` and deterministic `resourceRefs` for a publisher-verified App manifest
 * under either legacy `1.0.0` static policy or `2.0.0` dynamic instance namespace policy (`ADR-TRANSPORT-001 v1.1.0`).
 */
export function resolveAppProvisioningPolicyEntry(
  policy: Extract<ParsedAppProvisioningPolicy, { ok: true }>,
  slug: string,
  manifest: ValidatedAppManifestV2
): { ok: true; entry: AppProvisioningPolicyEntry } | { ok: false; code: string; error: string } {
  const cleanSlug = slug.trim().toLowerCase();
  if (!SLUG_RE.test(cleanSlug)) {
    return { ok: false, code: 'INVALID_SLUG', error: `Invalid app slug "${slug}".` };
  }
  if (policy.schemaVersion === '1.0.0') {
    const found = policy.apps.get(cleanSlug);
    if (!found) {
      return {
        ok: false,
        code: 'APP_NOT_IN_PROVISIONING_POLICY',
        error: `App "${cleanSlug}" is not allowlisted in instance APP_PROVISIONING_POLICY_JSON.`,
      };
    }
    return { ok: true, entry: found };
  }

  const dyn = policy.dynamic;
  if (dyn.reservedSubdomains.has(cleanSlug)) {
    return {
      ok: false,
      code: 'APP_SLUG_RESERVED',
      error: `App slug "${cleanSlug}" collides with a reserved instance subdomain.`,
    };
  }
  const override = dyn.overrides.get(cleanSlug);
  const targetOriginHost =
    override?.targetOriginHost ??
    (dyn.domainMode === 'free_domain'
      ? `wb-${dyn.instanceSlug}-${cleanSlug}.${dyn.zoneSuffix}`
      : `${cleanSlug}.${dyn.zoneSuffix}`);

  let resourceRefs: AppProvisioningPolicyEntry['resourceRefs'];
  if (override?.resourceRefs !== undefined) {
    resourceRefs = override.resourceRefs;
  } else {
    const decl = extractDeclaredAppResources(manifest);
    if (!decl.ok) {
      const err = decl as { ok: false; code: string; error: string };
      return { ok: false, code: err.code, error: err.error };
    }
    resourceRefs = [];
    for (const r of decl.declared.values()) {
      if (r.resourceType === 'd1') {
        resourceRefs.push({
          logicalName: r.logicalName,
          resourceType: 'd1',
          physicalRef: `wb-${dyn.instanceSlug}-${cleanSlug}-db`,
        });
      } else {
        return {
          ok: false,
          code: 'UNSUPPORTED_DYNAMIC_RESOURCE_TYPE',
          error: `Dynamic provisioning currently supports D1 resources only (declared "${r.resourceType}:${r.logicalName}").`,
        };
      }
    }
  }
  return { ok: true, entry: { targetOriginHost, resourceRefs } };
}

/**
 * Strict same-origin CSRF verification for state-changing Admin lifecycle routes.
 * When an `Origin` header is present (sent by browsers on POST/DELETE), it must strictly match the
 * configured `CORE_ADMIN_ORIGIN` (or the request URL origin if `CORE_ADMIN_ORIGIN` is unset).
 */
export function verifyAdminMutationOrigin(
  originHeader: string | undefined,
  coreAdminOrigin: string | undefined,
  requestUrl?: string
): { ok: true } | { ok: false; status: 403; code: string; error: string } {
  if (originHeader === undefined) return { ok: true };
  const rawOrigin = originHeader.trim();
  if (!rawOrigin || rawOrigin.toLowerCase() === 'null') {
    return {
      ok: false,
      status: 403,
      code: 'CSRF_ORIGIN_MISMATCH',
      error: 'Missing or null Origin header rejected on admin lifecycle mutation.',
    };
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
  } catch {
    return {
      ok: false,
      status: 403,
      code: 'CSRF_ORIGIN_MISMATCH',
      error: 'Malformed Origin header rejected on admin lifecycle mutation.',
    };
  }
  if (parsedOrigin.origin.toLowerCase() !== rawOrigin.toLowerCase()) {
    return {
      ok: false,
      status: 403,
      code: 'CSRF_ORIGIN_MISMATCH',
      error: 'Non-canonical Origin header rejected on admin lifecycle mutation.',
    };
  }
  const configured = (coreAdminOrigin || '').trim();
  const expectedBase = configured || (requestUrl || '').trim();
  if (!expectedBase) {
    return {
      ok: false,
      status: 403,
      code: 'CSRF_ORIGIN_MISMATCH',
      error: 'Admin origin boundary is not configured to validate browser Origin header.',
    };
  }
  let expectedOrigin: string;
  try {
    expectedOrigin = new URL(expectedBase).origin.toLowerCase();
  } catch {
    return {
      ok: false,
      status: 403,
      code: 'CSRF_ORIGIN_MISMATCH',
      error: 'Configured CORE_ADMIN_ORIGIN is invalid.',
    };
  }
  if (parsedOrigin.origin.toLowerCase() !== expectedOrigin) {
    return {
      ok: false,
      status: 403,
      code: 'CSRF_ORIGIN_MISMATCH',
      error: 'Cross-origin Origin header rejected on admin lifecycle mutation.',
    };
  }
  return { ok: true };
}

export async function markOperationVerifying(
  db: D1Database,
  params: { opId: string; expectedInstanceId: string; claimId: string; planHash: string; nowIso?: string }
): Promise<
  | { ok: true; row: OperationJournalRow }
  | { ok: false; status: 404 | 409; code: string; error: string }
> {
  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(params.opId)
    .first()) as OperationJournalRow | null;
  if (!row) return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: 'Operation not found' };
  const envelope = parseOperationEnvelope(row.steps_json);
  if (
    row.state !== 'locked_executing' ||
    !envelope ||
    envelope.plan.instanceId !== params.expectedInstanceId ||
    row.plan_hash !== params.planHash ||
    envelope.claim?.claimId !== params.claimId
  ) {
    return { ok: false, status: 409, code: 'INVALID_VERIFY_TRANSITION', error: 'Cannot mark operation verifying' };
  }
  const nowIso = nextMonotonicIso(params.nowIso ?? new Date().toISOString(), row.updated_at);
  const nextEnvelope: OperationJournalEnvelope = {
    ...envelope,
    steps: [...envelope.steps, { at: nowIso, state: 'verifying', event: 'VERIFYING_OBSERVED_STATE' }],
  };
  const res = await db
    .prepare(
      `UPDATE wb_operation_journal
       SET state = 'verifying', steps_json = ?1, updated_at = ?2
       WHERE op_id = ?3
         AND state = 'locked_executing'
         AND plan_hash = ?4
         AND updated_at = ?5
         AND json_extract(steps_json, '$.receipt') IS NULL
         AND json_extract(steps_json, '$.receiptReservation') IS NULL`
    )
    .bind(JSON.stringify(nextEnvelope), nowIso, row.op_id, row.plan_hash, row.updated_at)
    .run();
  if (Number(res.meta?.changes ?? 0) !== 1) {
    return { ok: false, status: 409, code: 'VERIFY_CONFLICT', error: 'Concurrent state change during verify transition' };
  }
  const updated = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(row.op_id)
    .first()) as OperationJournalRow;
  return { ok: true, row: updated };
}

export async function signOperationReceipt(
  receipt: OperationReceiptPayload,
  kid: string,
  privateKey: CryptoKey
): Promise<string> {
  return signEs256CompactJwt(
    { alg: 'ES256', typ: OPERATION_RECEIPT_TYP, kid },
    receipt as unknown as Record<string, unknown>,
    privateKey
  );
}

export async function verifySignedOperationReceipt(params: {
  receiptJwt: string;
  expectedIssuer: string;
  expectedInstanceId: string;
  resolveAdapterKey: (kid: string) => Promise<Es256PublicJwk | null>;
  nowSec?: number;
}): Promise<
  | { ok: true; kid: string; receipt: OperationReceiptPayload }
  | { ok: false; code: string; error: string }
> {
  const parsed = parseCompactJwtUnverified(params.receiptJwt);
  if (!parsed) return { ok: false, code: 'MALFORMED_RECEIPT', error: 'Malformed signed operation receipt' };
  const { header, payload, signingInput, signatureBytes } = parsed;
  if (header.alg !== 'ES256' || header.typ !== OPERATION_RECEIPT_TYP) {
    return { ok: false, code: 'INVALID_RECEIPT_HEADER', error: 'Receipt must use ES256 and wb-operation-receipt+jwt' };
  }
  if (typeof header.kid !== 'string' || !SAFE_ID_RE.test(header.kid)) {
    return { ok: false, code: 'MISSING_RECEIPT_KID', error: 'Receipt missing valid kid' };
  }
  const pubJwk = await params.resolveAdapterKey(header.kid);
  if (!pubJwk) {
    return { ok: false, code: 'UNTRUSTED_RECEIPT_KEY', error: 'Receipt signing key is not trusted' };
  }
  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await importEs256PublicKey(pubJwk);
  } catch {
    return { ok: false, code: 'INVALID_RECEIPT_KEY', error: 'Receipt signing key is invalid or unsupported' };
  }
  const validSig = await verifyEs256Signature(signingInput, signatureBytes, cryptoKey);
  if (!validSig) {
    return { ok: false, code: 'INVALID_RECEIPT_SIGNATURE', error: 'Operation receipt signature verification failed' };
  }

  const nowSec = params.nowSec ?? Math.floor(Date.now() / 1000);
  if (payload.schemaVersion !== '1.0.0') {
    return { ok: false, code: 'UNSUPPORTED_RECEIPT_SCHEMA', error: 'Unsupported receipt schemaVersion' };
  }
  if (payload.iss !== params.expectedIssuer) {
    return { ok: false, code: 'RECEIPT_ISSUER_MISMATCH', error: 'Receipt issuer mismatch' };
  }
  if (payload.aud !== params.expectedInstanceId) {
    return { ok: false, code: 'RECEIPT_AUDIENCE_MISMATCH', error: 'Receipt audience does not match instanceId' };
  }
  if (
    typeof payload.opId !== 'string' ||
    !SAFE_ID_RE.test(payload.opId) ||
    typeof payload.claimId !== 'string' ||
    !SAFE_ID_RE.test(payload.claimId) ||
    typeof payload.receiptNonce !== 'string' ||
    !SAFE_ID_RE.test(payload.receiptNonce) ||
    typeof payload.planHash !== 'string' ||
    !SHA256_HEX_RE.test(payload.planHash)
  ) {
    return { ok: false, code: 'INVALID_RECEIPT_BINDINGS', error: 'Receipt missing valid opId, claimId, nonce, or planHash' };
  }
  if (payload.outcome !== 'succeeded' && payload.outcome !== 'failed' && payload.outcome !== 'recovery_required') {
    return { ok: false, code: 'INVALID_RECEIPT_OUTCOME', error: 'Invalid receipt outcome' };
  }
  if (typeof payload.sideEffectsStarted !== 'boolean' || typeof payload.readinessVerified !== 'boolean') {
    return { ok: false, code: 'INVALID_RECEIPT_FLAGS', error: 'sideEffectsStarted and readinessVerified must be booleans' };
  }
  if (
    typeof payload.iat !== 'number' ||
    typeof payload.exp !== 'number' ||
    !Number.isFinite(payload.iat) ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= payload.iat ||
    payload.exp - payload.iat > MAX_RECEIPT_LIFETIME_SEC ||
    payload.iat > nowSec + RECEIPT_CLOCK_SKEW_SEC ||
    payload.exp <= nowSec - RECEIPT_CLOCK_SKEW_SEC
  ) {
    return { ok: false, code: 'RECEIPT_EXPIRED_OR_INVALID_WINDOW', error: 'Receipt timestamp window is expired or invalid' };
  }
  return { ok: true, kid: header.kid, receipt: payload as unknown as OperationReceiptPayload };
}

export async function getObservedCoreState(
  db: D1Database,
  env: {
    CORE_RELEASE_VERSION?: string;
    CORE_API_VERSION?: string;
    CORE_API_RELEASE_DIGEST?: string;
    CORE_DASHBOARD_VERSION?: string;
    CORE_DASHBOARD_RELEASE_DIGEST?: string;
    CORE_SDK_COMPAT_VERSION?: string;
    CORE_OVERLAY_CONFIG_VERSION?: string;
    CORE_OVERLAY_DIGEST?: string;
  }
): Promise<ObservedCoreRuntimeRecord> {
  // LC-R3-01: Strictly distinguish genuine initial row absence from D1 read failure or corrupt persisted state.
  // Never fall back to static env.CORE_* when D1 errors or stored JSON is corrupt/invalid.
  let row: { value: string } | null;
  try {
    row = (await db
      .prepare(`SELECT value FROM wb_settings WHERE key = ?1 LIMIT 1`)
      .bind(OBSERVED_CORE_SETTING_KEY)
      .first()) as { value: string } | null;
  } catch {
    return {
      coreReleaseVersion: null,
      apiVersion: null,
      apiReleaseDigest: null,
      dashboardVersion: null,
      dashboardReleaseDigest: null,
      sdkCompatVersion: null,
      overlayConfigVersion: null,
      overlayDigest: null,
      versionState: 'db_error',
      lastDeploymentId: null,
      lastOpId: null,
      observedAt: null,
      source: 'db_error',
      errorCode: 'OBSERVED_CORE_DB_READ_FAILED',
    };
  }

  if (row !== null) {
    let parsedRaw: unknown;
    try {
      if (typeof row.value !== 'string' || !row.value.trim()) {
        throw new Error('empty_observed_core_value');
      }
      parsedRaw = JSON.parse(row.value);
    } catch {
      return {
        coreReleaseVersion: null,
        apiVersion: null,
        apiReleaseDigest: null,
        dashboardVersion: null,
        dashboardReleaseDigest: null,
        sdkCompatVersion: null,
        overlayConfigVersion: null,
        overlayDigest: null,
        versionState: 'corrupt_state',
        lastDeploymentId: null,
        lastOpId: null,
        observedAt: null,
        source: 'corrupt_state',
        errorCode: 'OBSERVED_CORE_STATE_CORRUPT',
      };
    }

    const allowedPersistedStates = new Set(['aligned', 'intermediate_mismatch', 'unverified_local']);
    if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
      return {
        coreReleaseVersion: null,
        apiVersion: null,
        apiReleaseDigest: null,
        dashboardVersion: null,
        dashboardReleaseDigest: null,
        sdkCompatVersion: null,
        overlayConfigVersion: null,
        overlayDigest: null,
        versionState: 'corrupt_state',
        lastDeploymentId: null,
        lastOpId: null,
        observedAt: null,
        source: 'corrupt_state',
        errorCode: 'OBSERVED_CORE_STATE_CORRUPT',
      };
    }
    const parsed = parsedRaw as Partial<ObservedCoreRuntimeRecord>;
    if (typeof parsed.versionState !== 'string' || !allowedPersistedStates.has(parsed.versionState)) {
      return {
        coreReleaseVersion: null,
        apiVersion: null,
        apiReleaseDigest: null,
        dashboardVersion: null,
        dashboardReleaseDigest: null,
        sdkCompatVersion: null,
        overlayConfigVersion: null,
        overlayDigest: null,
        versionState: 'corrupt_state',
        lastDeploymentId: null,
        lastOpId: null,
        observedAt: null,
        source: 'corrupt_state',
        errorCode: 'OBSERVED_CORE_STATE_CORRUPT',
      };
    }

    const persistedCoreVer = typeof parsed.coreReleaseVersion === 'string' && parsed.coreReleaseVersion.trim() ? parsed.coreReleaseVersion.trim() : null;
    const persistedApiVer = typeof parsed.apiVersion === 'string' && parsed.apiVersion.trim() ? parsed.apiVersion.trim() : null;
    const persistedApiDig = typeof parsed.apiReleaseDigest === 'string' && parsed.apiReleaseDigest.trim() ? parsed.apiReleaseDigest.trim() : null;
    const persistedDashVer = typeof parsed.dashboardVersion === 'string' && parsed.dashboardVersion.trim() ? parsed.dashboardVersion.trim() : null;
    const persistedDashDig = typeof parsed.dashboardReleaseDigest === 'string' && parsed.dashboardReleaseDigest.trim() ? parsed.dashboardReleaseDigest.trim() : null;
    const persistedOverlayVer =
      typeof parsed.overlayConfigVersion === 'number' && Number.isInteger(parsed.overlayConfigVersion) && parsed.overlayConfigVersion >= 1
        ? parsed.overlayConfigVersion
        : null;
    const persistedOverlayDig = typeof parsed.overlayDigest === 'string' && parsed.overlayDigest.trim() ? parsed.overlayDigest.trim() : null;

    if (parsed.versionState === 'aligned') {
      const validAlignedRecord = Boolean(
        persistedCoreVer &&
          persistedApiVer &&
          persistedApiDig &&
          SHA256_HEX_RE.test(persistedApiDig) &&
          persistedDashVer &&
          persistedDashDig &&
          SHA256_HEX_RE.test(persistedDashDig) &&
          persistedOverlayVer !== null &&
          persistedOverlayDig &&
          SHA256_HEX_RE.test(persistedOverlayDig)
      );
      if (!validAlignedRecord) {
        return {
          coreReleaseVersion: null,
          apiVersion: null,
          apiReleaseDigest: null,
          dashboardVersion: null,
          dashboardReleaseDigest: null,
          sdkCompatVersion: null,
          overlayConfigVersion: null,
          overlayDigest: null,
          versionState: 'corrupt_state',
          lastDeploymentId: null,
          lastOpId: null,
          observedAt: null,
          source: 'corrupt_state',
          errorCode: 'OBSERVED_CORE_STATE_CORRUPT',
        };
      }
    }

    // Compare ALL present live Worker env identities against persisted receipt-verified state
    const envCoreVer = env.CORE_RELEASE_VERSION?.trim() || null;
    const envApiVer = env.CORE_API_VERSION?.trim() || null;
    const envApiDig = env.CORE_API_RELEASE_DIGEST?.trim() || null;
    const envDashVer = env.CORE_DASHBOARD_VERSION?.trim() || null;
    const envDashDig = env.CORE_DASHBOARD_RELEASE_DIGEST?.trim() || null;
    const envOverlayVerRaw = env.CORE_OVERLAY_CONFIG_VERSION ? Number.parseInt(env.CORE_OVERLAY_CONFIG_VERSION, 10) : NaN;
    const envOverlayVer = Number.isInteger(envOverlayVerRaw) && envOverlayVerRaw >= 1 ? envOverlayVerRaw : null;
    const envOverlayDig = env.CORE_OVERLAY_DIGEST?.trim() || null;

    const liveEnvMismatch = Boolean(
      (envCoreVer && persistedCoreVer && envCoreVer !== persistedCoreVer) ||
        (envApiVer && persistedApiVer && envApiVer !== persistedApiVer) ||
        (envApiDig && persistedApiDig && envApiDig !== persistedApiDig) ||
        (envDashVer && persistedDashVer && envDashVer !== persistedDashVer) ||
        (envDashDig && persistedDashDig && envDashDig !== persistedDashDig) ||
        (envOverlayVer !== null && persistedOverlayVer !== null && envOverlayVer !== persistedOverlayVer) ||
        (envOverlayDig && persistedOverlayDig && envOverlayDig !== persistedOverlayDig)
    );

    return {
      coreReleaseVersion: persistedCoreVer,
      apiVersion: envApiVer || persistedApiVer,
      apiReleaseDigest: envApiDig || persistedApiDig,
      dashboardVersion: persistedDashVer,
      dashboardReleaseDigest: persistedDashDig,
      sdkCompatVersion: env.CORE_SDK_COMPAT_VERSION?.trim() || (typeof parsed.sdkCompatVersion === 'string' ? parsed.sdkCompatVersion : null),
      overlayConfigVersion: persistedOverlayVer,
      overlayDigest: persistedOverlayDig,
      versionState: liveEnvMismatch ? 'intermediate_mismatch' : (parsed.versionState as 'aligned' | 'intermediate_mismatch' | 'unverified_local'),
      lastDeploymentId: typeof parsed.lastDeploymentId === 'string' ? parsed.lastDeploymentId : null,
      lastOpId: typeof parsed.lastOpId === 'string' ? parsed.lastOpId : null,
      observedAt: typeof parsed.observedAt === 'string' ? parsed.observedAt : null,
      source: parsed.source === 'receipt_verified' || parsed.source === 'env_metadata' ? parsed.source : 'receipt_verified',
    };
  }

  // Genuine initial absence (`row === null` before first Core update receipt) -> inspect env bootstrap metadata
  const coreReleaseVersion = env.CORE_RELEASE_VERSION?.trim() || null;
  const apiVersion = env.CORE_API_VERSION?.trim() || null;
  const apiReleaseDigest = env.CORE_API_RELEASE_DIGEST?.trim() || null;
  const dashboardVersion = env.CORE_DASHBOARD_VERSION?.trim() || null;
  const dashboardReleaseDigest = env.CORE_DASHBOARD_RELEASE_DIGEST?.trim() || null;
  const sdkCompatVersion = env.CORE_SDK_COMPAT_VERSION?.trim() || null;
  const parsedOverlayVer = env.CORE_OVERLAY_CONFIG_VERSION ? Number.parseInt(env.CORE_OVERLAY_CONFIG_VERSION, 10) : NaN;
  const overlayConfigVersion = Number.isInteger(parsedOverlayVer) && parsedOverlayVer >= 1 ? parsedOverlayVer : null;
  const overlayDigest = env.CORE_OVERLAY_DIGEST?.trim() || null;
  const hasCompleteAligned = Boolean(
    coreReleaseVersion &&
      apiVersion &&
      apiReleaseDigest &&
      SHA256_HEX_RE.test(apiReleaseDigest) &&
      dashboardVersion &&
      dashboardReleaseDigest &&
      SHA256_HEX_RE.test(dashboardReleaseDigest) &&
      overlayConfigVersion !== null &&
      overlayDigest &&
      SHA256_HEX_RE.test(overlayDigest)
  );
  const hasAny = Boolean(coreReleaseVersion || apiVersion || apiReleaseDigest || dashboardVersion || dashboardReleaseDigest);

  return {
    coreReleaseVersion,
    apiVersion,
    apiReleaseDigest,
    dashboardVersion,
    dashboardReleaseDigest,
    sdkCompatVersion,
    overlayConfigVersion,
    overlayDigest,
    versionState: hasCompleteAligned ? 'aligned' : 'unverified_local',
    lastDeploymentId: null,
    lastOpId: null,
    observedAt: null,
    source: hasAny ? 'env_metadata' : 'unverified',
  };
}

export interface CoreCandidateObservationResult {
  readonly opId: string;
  readonly planHash: string;
  readonly claimId: string;
  readonly candidateReady: boolean;
  readonly mismatchReasons: readonly string[];
  readonly publicAlignedBeforeCommit: boolean;
  readonly runningCandidate: {
    readonly instanceId: string;
    readonly domainMode: string | null;
    readonly adminOrigin: string | null;
    readonly apiOrigin: string | null;
    readonly apiBaseUrl: string | null;
    readonly coreReleaseVersion: string | null;
    readonly apiVersion: string | null;
    readonly apiReleaseDigest: string | null;
    readonly dashboardVersion: string | null;
    readonly dashboardReleaseDigest: string | null;
    readonly overlayConfigVersion: number | null;
    readonly overlayDigest: string | null;
  };
  readonly persistedBeforeCommit: {
    readonly versionState: ObservedCoreRuntimeRecord['versionState'];
    readonly coreReleaseVersion: string | null;
    readonly apiReleaseDigest: string | null;
    readonly dashboardReleaseDigest: string | null;
    readonly overlayConfigVersion: number | null;
    readonly overlayDigest: string | null;
  };
  readonly leaseExpiresAt: string;
  readonly observedAt: string;
}

/**
 * Operation-bound, read-only pre-commit Core candidate observation (`LC2-R7-02`).
 *
 * Allows an authenticated Executor holding an active, unexpired `core_update` claim
 * to observe the LIVE running Worker candidate `B` env identities and D1 health
 * BEFORE committing receipt `B`, while keeping public `/v1/public/instance-metadata`
 * strictly fail-closed (`503 CORE_INTERMEDIATE_MISMATCH`) until verified receipt commit.
 */
export async function observeCoreUpdateCandidate(
  db: D1Database,
  params: {
    opId: string;
    expectedInstanceId: string;
    claimId: string;
    planHash: string;
    coreEnv: Parameters<typeof getObservedCoreState>[1] & Parameters<typeof resolveInstanceBindingSnapshot>[0];
    nowIso?: string;
  }
): Promise<
  | { ok: true; observation: CoreCandidateObservationResult }
  | { ok: false; status: 400 | 404 | 409 | 503; code: string; error: string }
> {
  if (
    !SAFE_ID_RE.test(params.opId) ||
    !SAFE_ID_RE.test(params.claimId) ||
    !SHA256_HEX_RE.test(params.planHash)
  ) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_CANDIDATE_QUERY',
      error: 'Valid opId, claimId, and 64-hex planHash are required.',
    };
  }

  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(params.opId)
    .first()) as OperationJournalRow | null;
  if (!row) {
    return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: 'Operation not found' };
  }
  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope) {
    return { ok: false, status: 503, code: 'CORRUPT_OPERATION_STATE', error: 'Operation journal payload is corrupt' };
  }
  if (row.operation_type !== 'core_update' || envelope.plan.artifactType !== 'core') {
    return {
      ok: false,
      status: 409,
      code: 'NOT_CORE_UPDATE_OPERATION',
      error: 'Candidate observation is only valid for core_update operations.',
    };
  }
  if (
    (row.state !== 'locked_executing' && row.state !== 'verifying') ||
    row.plan_hash !== params.planHash ||
    envelope.plan.instanceId !== params.expectedInstanceId ||
    envelope.claim?.claimId !== params.claimId
  ) {
    return {
      ok: false,
      status: 409,
      code: 'INVALID_CANDIDATE_CLAIM_STATE',
      error: 'Operation is not actively claimed by the supplied claimId and planHash.',
    };
  }

  const nowIso = params.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const leaseExpiresAt = envelope.claim.leaseExpiresAt ?? '';
  const leaseExpMs = Date.parse(leaseExpiresAt);
  if (!leaseExpiresAt || !Number.isFinite(leaseExpMs) || leaseExpMs <= nowMs) {
    return {
      ok: false,
      status: 409,
      code: 'CLAIM_LEASE_EXPIRED',
      error: 'Active claim lease is missing or expired.',
    };
  }

  const observed = await getObservedCoreState(db, params.coreEnv);
  if (observed.versionState === 'db_error' || observed.versionState === 'corrupt_state') {
    return {
      ok: false,
      status: 503,
      code: observed.errorCode || 'OBSERVED_CORE_UNAVAILABLE',
      error: 'Core D1 runtime state is unreadable or corrupt; candidate observation failed closed.',
    };
  }

  const liveBinding = resolveInstanceBindingSnapshot(params.coreEnv);
  const envCoreVer = params.coreEnv.CORE_RELEASE_VERSION?.trim() || null;
  const envApiVer = params.coreEnv.CORE_API_VERSION?.trim() || null;
  const envApiDig = params.coreEnv.CORE_API_RELEASE_DIGEST?.trim() || null;
  const envDashVer = params.coreEnv.CORE_DASHBOARD_VERSION?.trim() || null;
  const envDashDig = params.coreEnv.CORE_DASHBOARD_RELEASE_DIGEST?.trim() || null;
  const envOverlayVerRaw = params.coreEnv.CORE_OVERLAY_CONFIG_VERSION
    ? Number.parseInt(params.coreEnv.CORE_OVERLAY_CONFIG_VERSION, 10)
    : NaN;
  const envOverlayVer = Number.isInteger(envOverlayVerRaw) && envOverlayVerRaw >= 1 ? envOverlayVerRaw : null;
  const envOverlayDig = params.coreEnv.CORE_OVERLAY_DIGEST?.trim() || null;

  const plan = envelope.plan;
  const mismatchReasons: string[] = [];

  if (!envCoreVer || envCoreVer !== plan.targetVersion) {
    mismatchReasons.push('running_core_version_mismatch');
  }
  if (!envApiVer || !plan.coreApiVersion || envApiVer !== plan.coreApiVersion) {
    mismatchReasons.push('running_api_version_mismatch');
  }
  if (!envApiDig || !SHA256_HEX_RE.test(envApiDig) || !plan.coreApiReleaseDigest || envApiDig !== plan.coreApiReleaseDigest) {
    mismatchReasons.push('running_api_digest_mismatch');
  }
  if (!envDashVer || !plan.coreDashboardVersion || envDashVer !== plan.coreDashboardVersion) {
    mismatchReasons.push('running_dashboard_version_mismatch');
  }
  if (
    !envDashDig ||
    !SHA256_HEX_RE.test(envDashDig) ||
    !plan.coreDashboardReleaseDigest ||
    envDashDig !== plan.coreDashboardReleaseDigest
  ) {
    mismatchReasons.push('running_dashboard_digest_mismatch');
  }
  if (
    envOverlayVer === null ||
    plan.expectedOverlayConfigVersion === null ||
    envOverlayVer !== plan.expectedOverlayConfigVersion
  ) {
    mismatchReasons.push('running_overlay_version_mismatch');
  }
  if (!envOverlayDig || !SHA256_HEX_RE.test(envOverlayDig)) {
    mismatchReasons.push('running_overlay_digest_missing_or_invalid');
  } else if (
    plan.expectedPrevCoreDashboardDigest &&
    plan.coreDashboardReleaseDigest &&
    plan.coreDashboardReleaseDigest !== plan.expectedPrevCoreDashboardDigest &&
    plan.expectedPrevOverlayDigest &&
    envOverlayDig === plan.expectedPrevOverlayDigest
  ) {
    mismatchReasons.push('running_overlay_digest_stale_unchanged');
  }
  if (!plan.expectedInstanceBinding || !isSameInstanceBinding(plan.expectedInstanceBinding, liveBinding)) {
    mismatchReasons.push('running_instance_binding_mismatch');
  }

  return {
    ok: true,
    observation: {
      opId: row.op_id,
      planHash: row.plan_hash,
      claimId: params.claimId,
      candidateReady: mismatchReasons.length === 0,
      mismatchReasons,
      publicAlignedBeforeCommit: observed.versionState === 'aligned',
      runningCandidate: {
        instanceId: liveBinding.instanceId ?? '',
        domainMode: liveBinding.domainMode,
        adminOrigin: liveBinding.adminOrigin,
        apiOrigin: liveBinding.apiOrigin,
        apiBaseUrl: liveBinding.apiBaseUrl,
        coreReleaseVersion: envCoreVer,
        apiVersion: envApiVer,
        apiReleaseDigest: envApiDig,
        dashboardVersion: envDashVer,
        dashboardReleaseDigest: envDashDig,
        overlayConfigVersion: envOverlayVer,
        overlayDigest: envOverlayDig,
      },
      persistedBeforeCommit: {
        versionState: observed.versionState,
        coreReleaseVersion: observed.coreReleaseVersion,
        apiReleaseDigest: observed.apiReleaseDigest,
        dashboardReleaseDigest: observed.dashboardReleaseDigest,
        overlayConfigVersion: observed.overlayConfigVersion,
        overlayDigest: observed.overlayDigest,
      },
      leaseExpiresAt,
      observedAt: nowIso,
    },
  };
}

export type ExecutorOperationReceiptStatus =
  | 'uncommitted'
  | 'reserved_pending_finalize'
  | 'committed_succeeded'
  | 'committed_failed'
  | 'committed_recovery_required'
  | 'fenced_recovery_required'
  | 'fenced_compensated'
  | 'corrupt_receipt_state';

export interface ExecutorOperationObservationResult {
  readonly opId: string;
  readonly instanceId: string;
  readonly operationType: JournalOperationType;
  readonly artifactType: 'core' | 'app';
  readonly targetSlug: string;
  readonly targetVersion: string;
  readonly targetDigest: string;
  readonly planHash: string;
  readonly state: JournalOperationState;
  readonly receiptStatus: ExecutorOperationReceiptStatus;
  readonly claim: {
    readonly claimId: string;
    readonly claimedAt: string;
    readonly leaseExpiresAt: string | null;
    readonly leaseExpired: boolean;
    readonly effectiveInstallationEpoch: number | null;
  };
  readonly fenced: boolean;
  readonly interruptionFence: {
    readonly fencedAt: string;
    readonly hadReceiptReservation: boolean;
  } | null;
  readonly receiptReservation: {
    readonly kid: string;
    readonly receiptNonce: string;
    readonly receiptSha256: string;
    readonly reservedAt: string;
  } | null;
  readonly receipt: {
    readonly kid: string;
    readonly receiptNonce: string;
    readonly outcome: OperationReceiptPayload['outcome'];
    readonly sideEffectsStarted: boolean;
    readonly readinessVerified: boolean;
    readonly deploymentId: string | null;
    readonly receivedAt: string;
    readonly failureCode: string | null;
  } | null;
  readonly observedCore: {
    readonly versionState: ObservedCoreRuntimeRecord['versionState'];
    readonly coreReleaseVersion: string | null;
    readonly apiVersion: string | null;
    readonly apiReleaseDigest: string | null;
    readonly dashboardVersion: string | null;
    readonly dashboardReleaseDigest: string | null;
    readonly overlayConfigVersion: number | null;
    readonly overlayDigest: string | null;
  } | null;
  readonly observedApp: {
    readonly slug: string;
    readonly status: InstallationStatus;
    readonly desiredVersion: string;
    readonly desiredDigest: string;
    readonly observedVersion: string | null;
    readonly observedDigest: string | null;
    readonly revocationEpoch: number;
    readonly provisionedHostStatus: 'provisioned' | 'revoked' | null;
    readonly provisionedOriginHost: string | null;
    readonly provisionedReleaseDigest: string | null;
  } | null;
  readonly planContext: {
    readonly descriptorJwt: string;
    readonly manifestJson: string | null;
    readonly resourceRefs: ImmutableOperationPlanPayload['resourceRefs'];
    readonly targetOriginHost: string | null;
    readonly approvedBySub: string | null;
    readonly approvedAt: string | null;
  };
  readonly observedAt: string;
}

/**
 * Strictly read-only, operation-bound journal & receipt status observation (`LC2-R9-02`).
 *
 * Security & Read-Only Invariants:
 * - Performs ZERO D1 mutations and ZERO lease renewals.
 * - Allows observing active, expired-lease, reserved-pending-finalize, fenced, and terminal
 *   operations for BOTH `core_update` and App lifecycle (`install`/`update`/`reinstall`) ops
 *   bound strictly to `(expectedInstanceId, opId, claimId, planHash)`.
 * - Distinguishes absent (`404`), corrupt (`503`), identity mismatch (`409`), uncommitted,
 *   reserved-pending-finalize, fenced, and committed terminal receipt outcomes.
 * - Never exposes raw signed JWTs, credentials, admin user IDs, private account IDs, or raw SQL errors.
 */
export async function observeExecutorOperationStatus(
  db: D1Database,
  params: {
    opId: string;
    expectedInstanceId: string;
    claimId: string;
    planHash: string;
    coreEnv: Parameters<typeof getObservedCoreState>[1];
    nowIso?: string;
  }
): Promise<
  | { ok: true; observation: ExecutorOperationObservationResult }
  | { ok: false; status: 400 | 404 | 409 | 503; code: string; error: string }
> {
  if (
    !SAFE_ID_RE.test(params.opId) ||
    !SAFE_ID_RE.test(params.claimId) ||
    !SHA256_HEX_RE.test(params.planHash)
  ) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_OPERATION_OBSERVATION_QUERY',
      error: 'Valid opId, claimId, and 64-hex planHash are required.',
    };
  }

  let row: OperationJournalRow | null;
  try {
    row = (await db
      .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
      .bind(params.opId)
      .first()) as OperationJournalRow | null;
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'OPERATION_JOURNAL_READ_FAILED',
      error: 'Unable to read operation journal state fail-closed.',
    };
  }

  if (!row) {
    return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: 'Operation not found' };
  }

  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope) {
    return {
      ok: false,
      status: 503,
      code: 'CORRUPT_OPERATION_STATE',
      error: 'Operation journal payload is corrupt.',
    };
  }

  if (envelope.plan.instanceId !== params.expectedInstanceId) {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_INSTANCE_MISMATCH',
      error: 'Operation belongs to a different instanceId.',
    };
  }
  if (row.plan_hash !== params.planHash || envelope.plan.opId !== params.opId) {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_PLAN_MISMATCH',
      error: 'Operation planHash does not match the requested planHash.',
    };
  }

  const boundClaimId = envelope.claim?.claimId ?? envelope.interruptionFence?.claimId ?? null;
  if (!envelope.claim || !boundClaimId || boundClaimId !== params.claimId) {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_CLAIM_MISMATCH',
      error: 'Operation was not claimed by the supplied claimId.',
    };
  }

  const nowIso = params.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const leaseExpiresAt = envelope.claim.leaseExpiresAt ?? null;
  const leaseExpMs = leaseExpiresAt ? Date.parse(leaseExpiresAt) : Number.NaN;
  const leaseExpired = !leaseExpiresAt || !Number.isFinite(leaseExpMs) || leaseExpMs <= nowMs;

  const hasReservation = Boolean(envelope.receiptReservation);
  const hasReceipt = Boolean(envelope.receipt);
  const fenced = Boolean(envelope.interruptionFence) || row.state === 'compensated';

  let receiptStatus: ExecutorOperationReceiptStatus;
  if (row.state === 'compensated') {
    receiptStatus = 'fenced_compensated';
  } else if (row.state === 'succeeded' && hasReceipt && envelope.receipt!.outcome === 'succeeded') {
    receiptStatus = 'committed_succeeded';
  } else if (row.state === 'failed' && hasReceipt) {
    receiptStatus = 'committed_failed';
  } else if (row.state === 'recovery_required') {
    receiptStatus = hasReceipt ? 'committed_recovery_required' : 'fenced_recovery_required';
  } else if ((row.state === 'locked_executing' || row.state === 'verifying') && hasReservation && !hasReceipt) {
    receiptStatus = 'reserved_pending_finalize';
  } else if ((row.state === 'locked_executing' || row.state === 'verifying') && !hasReservation && !hasReceipt) {
    receiptStatus = 'uncommitted';
  } else {
    receiptStatus = 'corrupt_receipt_state';
  }

  let observedCore: ExecutorOperationObservationResult['observedCore'] = null;
  let observedApp: ExecutorOperationObservationResult['observedApp'] = null;

  if (envelope.plan.artifactType === 'core') {
    const coreState = await getObservedCoreState(db, params.coreEnv);
    observedCore = {
      versionState: coreState.versionState,
      coreReleaseVersion: coreState.coreReleaseVersion,
      apiVersion: coreState.apiVersion,
      apiReleaseDigest: coreState.apiReleaseDigest,
      dashboardVersion: coreState.dashboardVersion,
      dashboardReleaseDigest: coreState.dashboardReleaseDigest,
      overlayConfigVersion: coreState.overlayConfigVersion,
      overlayDigest: coreState.overlayDigest,
    };
  } else {
    try {
      const inst = (await db
        .prepare(
          `SELECT slug, status, desired_version, desired_digest, observed_version, observed_digest, revocation_epoch
           FROM wb_local_installations
           WHERE slug = ?1
           LIMIT 1`
        )
        .bind(envelope.plan.targetSlug)
        .first()) as Pick<
        LocalInstallationRecord,
        'slug' | 'status' | 'desired_version' | 'desired_digest' | 'observed_version' | 'observed_digest' | 'revocation_epoch'
      > | null;
      if (inst) {
        const host = (await db
          .prepare(
            `SELECT status, origin_host, release_digest
             FROM wb_provisioned_hosts
             WHERE slug = ?1 AND instance_id = ?2
             LIMIT 1`
          )
          .bind(envelope.plan.targetSlug, params.expectedInstanceId)
          .first()) as Pick<ProvisionedHostRecord, 'status' | 'origin_host' | 'release_digest'> | null;
        observedApp = {
          slug: inst.slug,
          status: inst.status,
          desiredVersion: inst.desired_version,
          desiredDigest: inst.desired_digest,
          observedVersion: inst.observed_version ?? null,
          observedDigest: inst.observed_digest ?? null,
          revocationEpoch: Number(inst.revocation_epoch),
          provisionedHostStatus: host ? host.status : null,
          provisionedOriginHost: host ? host.origin_host : null,
          provisionedReleaseDigest: host ? host.release_digest : null,
        };
      }
    } catch {
      return {
        ok: false,
        status: 503,
        code: 'OBSERVED_APP_READ_FAILED',
        error: 'Unable to read observed app installation state fail-closed.',
      };
    }
  }

  return {
    ok: true,
    observation: {
      opId: row.op_id,
      instanceId: envelope.plan.instanceId,
      operationType: row.operation_type,
      artifactType: envelope.plan.artifactType,
      targetSlug: envelope.plan.targetSlug,
      targetVersion: envelope.plan.targetVersion,
      targetDigest: envelope.plan.targetDigest,
      planHash: row.plan_hash,
      state: row.state,
      receiptStatus,
      claim: {
        claimId: envelope.claim.claimId,
        claimedAt: envelope.claim.claimedAt,
        leaseExpiresAt,
        leaseExpired,
        effectiveInstallationEpoch:
          typeof envelope.claim.effectiveInstallationEpoch === 'number'
            ? envelope.claim.effectiveInstallationEpoch
            : null,
      },
      fenced,
      interruptionFence: envelope.interruptionFence
        ? {
            fencedAt: envelope.interruptionFence.fencedAt,
            hadReceiptReservation: Boolean(envelope.interruptionFence.hadReceiptReservation),
          }
        : null,
      receiptReservation: envelope.receiptReservation
        ? {
            kid: envelope.receiptReservation.kid,
            receiptNonce: envelope.receiptReservation.receiptNonce,
            receiptSha256: envelope.receiptReservation.receiptSha256,
            reservedAt: envelope.receiptReservation.reservedAt,
          }
        : null,
      receipt: envelope.receipt
        ? {
            kid: envelope.receipt.kid,
            receiptNonce: envelope.receipt.receiptNonce,
            outcome: envelope.receipt.outcome,
            sideEffectsStarted: Boolean(envelope.receipt.sideEffectsStarted),
            readinessVerified: Boolean(envelope.receipt.readinessVerified),
            deploymentId: envelope.receipt.deploymentId ?? null,
            receivedAt: envelope.receipt.receivedAt,
            failureCode: envelope.receipt.failureCode ?? null,
          }
        : null,
      observedCore,
      observedApp,
      planContext: {
        descriptorJwt: envelope.plan.descriptorJwt,
        manifestJson: envelope.plan.manifestJson ?? null,
        resourceRefs: envelope.plan.resourceRefs ?? [],
        targetOriginHost: envelope.plan.targetOriginHost ?? null,
        approvedBySub: envelope.approval?.approvedBySub ?? null,
        approvedAt: envelope.approval?.approvedAt ?? null,
      },
      observedAt: nowIso,
    },
  };
}

/**
 * Commit a cryptographically verified one-time operation receipt (D-LC-01, D-LC-02, D-LC-04, R2-IR-01).
 * Never flips `active` unless readiness is verified and observed digest/version strictly match the plan.
 * Any failure where `sideEffectsStarted === true`, or any post-deploy API/Dashboard/overlay mismatch,
 * transitions to `recovery_required` without automatic rollback.
 */
export async function commitOperationReceipt(
  db: D1Database,
  params: {
    opId: string;
    receiptJwt: string;
    expectedIssuer: string;
    expectedInstanceId: string;
    allowedZoneSuffix?: string;
    expectedInstanceBinding?: InstanceBindingSnapshot | null;
    resolvePublisherKey: (kid: string) => Promise<Es256PublicJwk | null>;
    resolveAdapterKey: (kid: string) => Promise<Es256PublicJwk | null>;
    nowIso?: string;
  }
): Promise<
  | { ok: true; finalState: 'succeeded' | 'failed' | 'recovery_required'; row: OperationJournalRow; detail?: string }
  | { ok: false; status: 400 | 401 | 404 | 409 | 500; code: string; error: string }
> {
  // Phase 0: Pure cryptographic & envelope verification (ZERO DB mutations).
  const nowMs = params.nowIso ? Date.parse(params.nowIso) : Date.now();
  const verified = await verifySignedOperationReceipt({
    receiptJwt: params.receiptJwt,
    expectedIssuer: params.expectedIssuer,
    expectedInstanceId: params.expectedInstanceId,
    resolveAdapterKey: params.resolveAdapterKey,
    nowSec: Math.floor(nowMs / 1000),
  });
  if (!verified.ok) {
    const err = verified as { ok: false; code: string; error: string };
    return { ok: false, status: 401, code: err.code, error: err.error };
  }
  const { kid, receipt } = verified as { ok: true; kid: string; receipt: OperationReceiptPayload };
  if (receipt.opId !== params.opId) {
    return { ok: false, status: 409, code: 'RECEIPT_OP_MISMATCH', error: 'Receipt opId does not match URL parameter' };
  }

  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(params.opId)
    .first()) as OperationJournalRow | null;
  if (!row) {
    return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: 'Operation not found' };
  }
  const envelope = parseOperationEnvelope(row.steps_json);
  const plan = envelope?.plan ?? null;
  // Controlled readiness-reconciliation transition (`recovery_required -> succeeded`) strictly for ES256-verified
  // app receipts carrying `reconcileFromRecovery: true`, `outcome: 'succeeded'`, and `readinessVerified: true`.
  // Preserves all prior receipts append-only in `historicalReceipts` and forbids replaying an existing receiptNonce.
  const isRecoveryReconciliation = Boolean(
    row.state === 'recovery_required' &&
      envelope &&
      envelope.claim &&
      plan?.artifactType === 'app' &&
      receipt.reconcileFromRecovery === true &&
      receipt.outcome === 'succeeded' &&
      receipt.readinessVerified === true
  );

  if (row.state !== 'locked_executing' && row.state !== 'verifying' && !isRecoveryReconciliation) {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE',
      error: `Operation "${params.opId}" is already in state "${row.state}" and rejects further receipts`,
    };
  }
  if (!envelope || !envelope.claim || !plan) {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE',
      error: 'Operation has no active claim or malformed journal envelope',
    };
  }
  if (isRecoveryReconciliation) {
    const priorNonces = new Set<string>([
      ...(envelope.receipt ? [envelope.receipt.receiptNonce] : []),
      ...(envelope.historicalReceipts ?? []).map((r) => r.receiptNonce),
    ]);
    if (priorNonces.has(receipt.receiptNonce)) {
      return {
        ok: false,
        status: 409,
        code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE',
        error: 'Reconciliation receipt replayed a previously consumed receiptNonce',
      };
    }
  } else if (
    envelope.receipt !== null ||
    (envelope.receiptReservation !== undefined && envelope.receiptReservation !== null)
  ) {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE',
      error: 'Operation has no active claim or receipt consumption is already reserved/committed',
    };
  }
  if (plan.instanceId !== params.expectedInstanceId || row.plan_hash !== receipt.planHash) {
    return { ok: false, status: 409, code: 'RECEIPT_PLAN_MISMATCH', error: 'Receipt does not match stored plan hash/instance' };
  }
  if (envelope.claim.claimId !== receipt.claimId) {
    return { ok: false, status: 409, code: 'RECEIPT_CLAIM_MISMATCH', error: 'Receipt claimId does not match active claim' };
  }

  const receiptSha256 = await sha256HexString(params.receiptJwt);
  const reserveIso = nextMonotonicIso(params.nowIso ?? new Date().toISOString(), row.updated_at);
  const commitIso = nextMonotonicIso(reserveIso, reserveIso);
  const reservation: OperationReceiptReservation = {
    kid,
    receiptNonce: receipt.receiptNonce,
    receiptSha256,
    reservedAt: reserveIso,
  };
  const historicalReceipts = isRecoveryReconciliation
    ? [...(envelope.historicalReceipts ?? []), ...(envelope.receipt ? [envelope.receipt] : [])]
    : envelope.historicalReceipts;
  const reservedEnvelope: OperationJournalEnvelope = {
    ...envelope,
    receipt: null,
    ...(historicalReceipts && historicalReceipts.length > 0 ? { historicalReceipts } : {}),
    receiptReservation: reservation,
    steps: [
      ...envelope.steps,
      {
        at: reserveIso,
        state: 'verifying',
        event: isRecoveryReconciliation ? 'RECOVERY_RECONCILE_RECEIPT_RESERVED' : 'RECEIPT_COMMIT_RESERVED',
        detail: receipt.receiptNonce,
      },
    ],
  };

  // Phase 1: Durable single-winner receipt reservation via atomic CAS BEFORE ANY domain-table mutation (LC-F02).
  // Holds state = 'verifying' so uq_wb_op_journal_active_lock stays active until terminal finalization.
  const reserveSql = isRecoveryReconciliation
    ? `UPDATE wb_operation_journal
       SET state = 'verifying',
           steps_json = ?1,
           updated_at = ?2
       WHERE op_id = ?3
         AND state = 'recovery_required'
         AND plan_hash = ?4
         AND updated_at = ?5`
    : `UPDATE wb_operation_journal
       SET state = 'verifying',
           steps_json = ?1,
           updated_at = ?2
       WHERE op_id = ?3
         AND state IN ('locked_executing', 'verifying')
         AND plan_hash = ?4
         AND updated_at = ?5
         AND json_extract(steps_json, '$.receipt') IS NULL
         AND json_extract(steps_json, '$.receiptReservation') IS NULL`;

  const reserveRes = await db
    .prepare(reserveSql)
    .bind(JSON.stringify(reservedEnvelope), reserveIso, row.op_id, row.plan_hash, row.updated_at)
    .run();

  if (Number(reserveRes.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE',
      error: 'Concurrent receipt commit already reserved or finalized this operation (zero loser mutations).',
    };
  }

  const winnerGuardSql = `EXISTS (
    SELECT 1 FROM wb_operation_journal j
    WHERE j.op_id = ?
      AND j.state = 'verifying'
      AND j.plan_hash = ?
      AND j.updated_at = ?
      AND json_extract(j.steps_json, '$.receipt') IS NULL
      AND json_extract(j.steps_json, '$.receiptReservation.receiptSha256') = ?
  )`;
  const winnerGuardArgs = [row.op_id, row.plan_hash, reserveIso, receiptSha256] as const;

  const resolvedDiagnostics = resolveReceiptFailureDiagnostics(receipt);

  const buildFinalEnvelope = (
    targetState: 'succeeded' | 'failed' | 'recovery_required',
    event: string,
    note: string,
    atIso: string
  ): string => {
    const finalEnv: OperationJournalEnvelope = {
      ...reservedEnvelope,
      receipt: {
        kid,
        receiptNonce: receipt.receiptNonce,
        outcome: receipt.outcome,
        sideEffectsStarted: receipt.sideEffectsStarted,
        readinessVerified: receipt.readinessVerified,
        readinessCheckedAt: receipt.readinessCheckedAt ?? null,
        deploymentId: receipt.deploymentId ?? null,
        receivedAt: atIso,
        failureCode: resolvedDiagnostics.failureCode,
        failureMessage: resolvedDiagnostics.failureMessage ?? (note || null),
        ...(receipt.publicAddressHostname ? { publicAddressHostname: receipt.publicAddressHostname } : {}),
        ...(typeof receipt.publicAddressAlreadyAttached === 'boolean'
          ? { publicAddressAlreadyAttached: receipt.publicAddressAlreadyAttached }
          : {}),
        ...(receipt.publicAddressConflictKind ? { publicAddressConflictKind: receipt.publicAddressConflictKind } : {}),
      },
      steps: [...reservedEnvelope.steps, { at: atIso, state: targetState, event, detail: note }],
    };
    return JSON.stringify(finalEnv);
  };

  const buildFinalizeJournalStmt = (
    targetState: 'succeeded' | 'failed' | 'recovery_required',
    event: string,
    note: string,
    atIso: string,
    extraPredicateSql = '',
    extraPredicateArgs: unknown[] = []
  ) =>
    db
      .prepare(
        `UPDATE wb_operation_journal
         SET state = ?, steps_json = ?, updated_at = ?
         WHERE op_id = ?
           AND state = 'verifying'
           AND plan_hash = ?
           AND updated_at = ?
           AND json_extract(steps_json, '$.receipt') IS NULL
           AND json_extract(steps_json, '$.receiptReservation.receiptSha256') = ?
           ${extraPredicateSql}`
      )
      .bind(
        targetState,
        buildFinalEnvelope(targetState, event, note, atIso),
        atIso,
        row.op_id,
        row.plan_hash,
        reserveIso,
        receiptSha256,
        ...extraPredicateArgs
      );

  const buildPersistCoreStmt = (record: ObservedCoreRuntimeRecord, atIso: string) =>
    db
      .prepare(
        `INSERT INTO wb_settings (key, value, group_name, created_at, updated_at)
         SELECT ?, ?, 'system', ?, ?
         WHERE ${winnerGuardSql}
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
         WHERE ${winnerGuardSql}`
      )
      .bind(
        OBSERVED_CORE_SETTING_KEY,
        JSON.stringify(record),
        atIso,
        atIso,
        ...winnerGuardArgs,
        ...winnerGuardArgs
      );

  const buildFailClosedCoreMismatchRecord = (atIso: string): ObservedCoreRuntimeRecord => ({
    coreReleaseVersion: receipt.observedCoreReleaseVersion ?? plan.expectedCoreReleaseVersion ?? null,
    apiVersion: receipt.observedApiVersion ?? null,
    apiReleaseDigest: receipt.observedApiDigest ?? plan.expectedPrevCoreApiDigest ?? null,
    dashboardVersion: receipt.observedDashboardVersion ?? null,
    dashboardReleaseDigest: receipt.observedDashboardDigest ?? plan.expectedPrevCoreDashboardDigest ?? null,
    sdkCompatVersion: null,
    overlayConfigVersion: receipt.overlayConfigVersion ?? plan.expectedPrevOverlayConfigVersion ?? null,
    overlayDigest: receipt.overlayDigest ?? plan.expectedPrevOverlayDigest ?? null,
    versionState: 'intermediate_mismatch',
    lastDeploymentId: receipt.deploymentId ?? null,
    lastOpId: row.op_id,
    observedAt: atIso,
    source: 'receipt_verified',
  });

  const commitRecoveryAtomically = async (
    event: string,
    note: string,
    coreRecord?: ObservedCoreRuntimeRecord
  ): Promise<
    | { ok: true; finalState: 'recovery_required'; row: OperationJournalRow; detail: string }
    | { ok: false; status: 409 | 500; code: string; error: string }
  > => {
    const recIso = nextMonotonicIso(new Date().toISOString(), reserveIso);
    const stmts: D1PreparedStatement[] = [];
    if (plan.artifactType === 'app') {
      // On failed app updates where Phase 2 never modified the intact pre-update host digest,
      // revoke only hosts bound to the failed target digest or mismatched with observed/desired digest;
      // routing remains completely blocked because status transitions to 'recovery_required' and revocation_epoch increments.
      if (plan.operationType === 'update') {
        stmts.push(
          db
            .prepare(
              `UPDATE wb_provisioned_hosts
               SET status = 'revoked',
                   revoked_at = ?
               WHERE slug = ?
                 AND (
                   release_digest = ?
                   OR NOT EXISTS (
                     SELECT 1 FROM wb_local_installations i
                     WHERE i.slug = wb_provisioned_hosts.slug
                       AND i.observed_digest IS NOT NULL
                       AND i.desired_digest = i.observed_digest
                       AND wb_provisioned_hosts.release_digest = i.observed_digest
                   )
                 )
                 AND ${winnerGuardSql}`
            )
            .bind(recIso, plan.targetSlug, plan.targetDigest, ...winnerGuardArgs)
        );
      } else {
        stmts.push(
          db
            .prepare(
              `UPDATE wb_provisioned_hosts
               SET status = 'revoked',
                   revoked_at = ?
               WHERE slug = ? AND ${winnerGuardSql}`
            )
            .bind(recIso, plan.targetSlug, ...winnerGuardArgs)
        );
      }
      stmts.push(
        db
          .prepare(
            `UPDATE wb_local_installations
             SET status = 'recovery_required',
                 revocation_epoch = revocation_epoch + 1,
                 updated_at = ?
             WHERE slug = ? AND status != 'uninstalled' AND ${winnerGuardSql}`
          )
          .bind(recIso, plan.targetSlug, ...winnerGuardArgs)
      );
    } else if (plan.artifactType === 'core') {
      // Always persist intermediate_mismatch on any Core recovery path (including generic commit exceptions)
      // so observed Core state never remains falsely reported as aligned.
      const failClosedCore: ObservedCoreRuntimeRecord = coreRecord
        ? { ...coreRecord, versionState: 'intermediate_mismatch', lastOpId: row.op_id, observedAt: recIso }
        : buildFailClosedCoreMismatchRecord(recIso);
      stmts.push(buildPersistCoreStmt(failClosedCore, recIso));
    }
    stmts.push(buildFinalizeJournalStmt('recovery_required', event, note, recIso));
    const recRes = await db.batch(stmts);
    const journalChanges = Number(recRes[recRes.length - 1]?.meta?.changes ?? 0);
    if (journalChanges !== 1) {
      return {
        ok: false,
        status: 409,
        code: 'OPERATION_FENCED_OR_RECONCILED',
        error: 'Operation was concurrently fenced or finalized; stale receipt recovery aborted with zero mutations.',
      };
    }
    const updated = (await db
      .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
      .bind(row.op_id)
      .first()) as OperationJournalRow;
    return { ok: true, finalState: 'recovery_required', row: updated, detail: note };
  };

  // Phase 2A: Isolated commit path for `attach_address`:
  // NEVER touches `wb_local_installations` or `wb_provisioned_hosts` (App is never marked broken, Core routing unchanged).
  if (plan.operationType === 'attach_address') {
    const targetHostname = (plan.publicAddressHostname || '').trim().toLowerCase();
    const targetLabel = (plan.publicAddressLabel || '').trim().toLowerCase();
    const targetWorker = (plan.targetWorkerScriptId || '').trim();
    const receiptConflictKind: PublicAddressConflictKind | null =
      receipt.publicAddressConflictKind === 'another_app' ||
      receipt.publicAddressConflictKind === 'another_worker' ||
      receipt.publicAddressConflictKind === 'dns_record'
        ? receipt.publicAddressConflictKind
        : null;

    if (receipt.outcome === 'succeeded' && receipt.readinessVerified) {
      if (
        !targetHostname ||
        (receipt.publicAddressHostname && receipt.publicAddressHostname.trim().toLowerCase() !== targetHostname)
      ) {
        const failDetail = 'Receipt publicAddressHostname does not match planned address.';
        const failRes = await db.batch([buildFinalizeJournalStmt('failed', 'ATTACH_ADDRESS_HOST_MISMATCH', failDetail, commitIso)]);
        if (Number(failRes[0]?.meta?.changes ?? 0) !== 1) {
          return { ok: false, status: 409, code: 'OPERATION_FENCED_OR_RECONCILED', error: 'Operation was concurrently fenced or finalized.' };
        }
        const updated = (await db.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`).bind(row.op_id).first()) as OperationJournalRow;
        return { ok: true, finalState: 'failed', row: updated, detail: failDetail };
      }
      const addrId = `pa_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const okNote = receipt.publicAddressAlreadyAttached
        ? `Public address "${targetHostname}" recognized on App Worker without changes.`
        : `Public address "${targetHostname}" attached to App Worker.`;
      const batchRes = await db.batch([
        db
          .prepare(
            `INSERT INTO wb_app_public_addresses
              (id, slug, hostname, label, worker_script_id, instance_id, status, attached_at, last_op_id, last_error_code, last_error_detail, conflict_kind, created_at, updated_at)
             SELECT ?, ?, ?, ?, ?, ?, 'being_prepared', ?, ?, NULL, NULL, NULL, ?, ?
             WHERE ${winnerGuardSql}
             ON CONFLICT(slug) DO UPDATE SET
              hostname = excluded.hostname,
              label = excluded.label,
              worker_script_id = excluded.worker_script_id,
              status = 'being_prepared',
              attached_at = excluded.attached_at,
              last_op_id = excluded.last_op_id,
              last_error_code = NULL,
              last_error_detail = NULL,
              conflict_kind = NULL,
              updated_at = excluded.updated_at
             WHERE ${winnerGuardSql}`
          )
          .bind(
            addrId,
            plan.targetSlug,
            targetHostname,
            targetLabel,
            targetWorker,
            plan.instanceId,
            commitIso,
            row.op_id,
            commitIso,
            commitIso,
            ...winnerGuardArgs,
            ...winnerGuardArgs
          ),
        buildFinalizeJournalStmt('succeeded', 'ATTACH_ADDRESS_COMMITTED', okNote, commitIso),
      ]);
      const journalChanges = Number(batchRes[batchRes.length - 1]?.meta?.changes ?? 0);
      if (journalChanges !== 1) {
        return { ok: false, status: 409, code: 'OPERATION_FENCED_OR_RECONCILED', error: 'Operation was concurrently fenced or finalized.' };
      }
      const updated = (await db.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`).bind(row.op_id).first()) as OperationJournalRow;
      return { ok: true, finalState: 'succeeded', row: updated, detail: okNote };
    }

    const finalState: 'failed' | 'recovery_required' =
      receipt.outcome === 'recovery_required' ? 'recovery_required' : 'failed';
    const note =
      resolvedDiagnostics.failureMessage ||
      (receiptConflictKind ? `Public address conflict (${receiptConflictKind}).` : 'Public address setup did not complete.');
    const failRes = await db.batch([
      buildFinalizeJournalStmt(
        finalState,
        finalState === 'recovery_required' ? 'ATTACH_ADDRESS_RECOVERY_REQUIRED' : 'ATTACH_ADDRESS_FAILED',
        note,
        commitIso
      ),
    ]);
    if (Number(failRes[0]?.meta?.changes ?? 0) !== 1) {
      return { ok: false, status: 409, code: 'OPERATION_FENCED_OR_RECONCILED', error: 'Operation was concurrently fenced or finalized.' };
    }
    const updated = (await db.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`).bind(row.op_id).first()) as OperationJournalRow;
    return { ok: true, finalState, row: updated, detail: note };
  }

  // Phase 2: Execute ALL domain writes and journal finalization inside ONE atomic db.batch(),
  // guarded on the durable winner reservation token. Any exception transitions fail-closed to recovery_required
  // without automatic rollback and without leaving any active route exposed.
  try {
    if (receipt.outcome !== 'succeeded' || !receipt.readinessVerified) {
      const targetState: 'failed' | 'recovery_required' = receipt.sideEffectsStarted ? 'recovery_required' : 'failed';
      const detail =
        resolvedDiagnostics.failureMessage ||
        (resolvedDiagnostics.failureCode ? `Executor reported failure (${resolvedDiagnostics.failureCode}).` : null) ||
        (!receipt.readinessVerified
          ? 'Readiness check was not verified; activation blocked fail-closed.'
          : 'Executor reported failure.');
      if (targetState === 'recovery_required') {
        // 5.5.3 & 5.5.4: Valid signed `returned` object matching the plan's expected OLD version & digest:
        // In ONE atomic db.batch, finish the operation as `failed` with event `RETURNED_TO_PREVIOUS`,
        // keep App `active` on old version/digest & keep old host active (or save Core old aligned state),
        // and write who/when/from/to/why to `wb_audit_logs`. Any difference -> normal `recovery_required`.
        const retObj = receipt.returned;
        const expectedOldVersion =
          plan.artifactType === 'core'
            ? (plan.expectedCoreReleaseVersion ?? plan.expectedObservedVersion ?? null)
            : (plan.expectedObservedVersion ?? null);
        const expectedOldDigest =
          plan.artifactType === 'core'
            ? (plan.expectedPrevCoreApiDigest ?? plan.expectedObservedDigest ?? null)
            : (plan.expectedObservedDigest ?? null);
        const returnedMatchesOld = Boolean(
          retObj &&
            typeof retObj.previousVersion === 'string' &&
            typeof retObj.previousDigest === 'string' &&
            typeof retObj.workerVersionId === 'string' &&
            retObj.workerVersionId.trim().length > 0 &&
            expectedOldVersion &&
            expectedOldDigest &&
            retObj.previousVersion.trim() === expectedOldVersion.trim() &&
            retObj.previousDigest.trim().toLowerCase() === expectedOldDigest.trim().toLowerCase()
        );
        if (returnedMatchesOld && retObj) {
          const retStmts: D1PreparedStatement[] = [];
          if (plan.artifactType === 'app') {
            retStmts.push(
              db
                .prepare(
                  `UPDATE wb_local_installations
                   SET status = 'active',
                       desired_version = ?,
                       desired_digest = ?,
                       observed_version = ?,
                       observed_digest = ?,
                       updated_at = ?
                   WHERE slug = ? AND status != 'uninstalled' AND ${winnerGuardSql}`
                )
                .bind(
                  expectedOldVersion,
                  expectedOldDigest,
                  expectedOldVersion,
                  expectedOldDigest,
                  commitIso,
                  plan.targetSlug,
                  ...winnerGuardArgs
                )
            );
            // R-4(c): Restore old host to provisioned (in case recovery check had revoked it),
            // and revoke only any stray host bound to the failed target digest.
            retStmts.push(
              db
                .prepare(
                  `UPDATE wb_provisioned_hosts
                   SET status = 'provisioned', revoked_at = NULL
                   WHERE slug = ? AND release_digest = ? AND status = 'revoked' AND ${winnerGuardSql}`
                )
                .bind(plan.targetSlug, expectedOldDigest, ...winnerGuardArgs),
              db
                .prepare(
                  `UPDATE wb_provisioned_hosts
                   SET status = 'revoked', revoked_at = ?
                   WHERE slug = ? AND release_digest = ? AND release_digest != ? AND ${winnerGuardSql}`
                )
                .bind(commitIso, plan.targetSlug, plan.targetDigest, expectedOldDigest, ...winnerGuardArgs)
            );
          } else if (plan.artifactType === 'core') {
            const restoredCore: ObservedCoreRuntimeRecord = {
              coreReleaseVersion: expectedOldVersion,
              apiVersion: expectedOldVersion,
              apiReleaseDigest: expectedOldDigest,
              dashboardVersion: expectedOldVersion,
              dashboardReleaseDigest: plan.expectedPrevCoreDashboardDigest ?? expectedOldDigest,
              sdkCompatVersion: null,
              overlayConfigVersion: plan.expectedPrevOverlayConfigVersion ?? 1,
              overlayDigest: plan.expectedPrevOverlayDigest ?? null,
              versionState: 'aligned',
              lastDeploymentId: receipt.deploymentId ?? null,
              lastOpId: row.op_id,
              observedAt: commitIso,
              source: 'receipt_verified',
            };
            retStmts.push(buildPersistCoreStmt(restoredCore, commitIso));
          }
          // R-2 & 5.5.4: Audit log with user_id = NULL (FK-safe against wb_users) and actor in changes JSON
          retStmts.push(
            db
              .prepare(
                `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, created_at)
                 SELECT ?, NULL, 'return_to_previous', ?, ?, ?, ?, '/v1/executor/operations/receipt', ?
                 WHERE ${winnerGuardSql}`
              )
              .bind(
                `aud_ret_${row.op_id.slice(-16)}_${Date.now().toString(36)}`,
                plan.artifactType === 'core' ? 'core_update' : 'app_installation',
                plan.targetSlug,
                `${plan.targetSlug} ${expectedOldVersion}`,
                JSON.stringify({
                  actor: 'system:executor',
                  who: 'executor',
                  when: commitIso,
                  from: plan.targetVersion,
                  to: expectedOldVersion,
                  why: detail,
                  workerVersionId: retObj.workerVersionId,
                  pagesDeploymentId: retObj.pagesDeploymentId ?? null,
                  verifiedAt: retObj.verifiedAt,
                }),
                commitIso,
                ...winnerGuardArgs
              )
          );
          retStmts.push(buildFinalizeJournalStmt('failed', 'RETURNED_TO_PREVIOUS', detail, commitIso));
          const retBatchRes = await db.batch(retStmts);
          const retJournalChanges = Number(retBatchRes[retBatchRes.length - 1]?.meta?.changes ?? 0);
          if (retJournalChanges !== 1) {
            return {
              ok: false,
              status: 409,
              code: 'OPERATION_FENCED_OR_RECONCILED',
              error: 'Operation was concurrently fenced or finalized during return-to-previous commit.',
            };
          }
          const updatedRet = (await db
            .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
            .bind(row.op_id)
            .first()) as OperationJournalRow;
          return { ok: true, finalState: 'failed', row: updatedRet, detail: 'RETURNED_TO_PREVIOUS' };
        }

        const coreRec: ObservedCoreRuntimeRecord | undefined =
          plan.artifactType === 'core'
            ? {
                coreReleaseVersion: receipt.observedCoreReleaseVersion ?? null,
                apiVersion: receipt.observedApiVersion ?? null,
                apiReleaseDigest: receipt.observedApiDigest ?? null,
                dashboardVersion: receipt.observedDashboardVersion ?? null,
                dashboardReleaseDigest: receipt.observedDashboardDigest ?? null,
                sdkCompatVersion: null,
                overlayConfigVersion: receipt.overlayConfigVersion ?? null,
                overlayDigest: receipt.overlayDigest ?? null,
                versionState: 'intermediate_mismatch',
                lastDeploymentId: receipt.deploymentId ?? null,
                lastOpId: row.op_id,
                observedAt: commitIso,
                source: 'receipt_verified',
              }
            : undefined;
        return await commitRecoveryAtomically('PARTIAL_FAILURE_RECOVERY_REQUIRED', detail, coreRec);
      }
      const failRes = await db.batch([
        buildFinalizeJournalStmt('failed', 'FAILED_BEFORE_SIDE_EFFECTS', detail, commitIso),
      ]);
      if (Number(failRes[0]?.meta?.changes ?? 0) !== 1) {
        return { ok: false, status: 409, code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE', error: 'Finalization CAS failed' };
      }
      const updated = (await db
        .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
        .bind(row.op_id)
        .first()) as OperationJournalRow;
      return { ok: true, finalState: 'failed', row: updated, detail };
    }

    const descCheck = await verifySignedReleaseDescriptor({
      descriptorJwt: plan.descriptorJwt,
      resolvePublisherKey: params.resolvePublisherKey,
    });
    if (!descCheck.ok) {
      return await commitRecoveryAtomically(
        'DESCRIPTOR_REVERIFICATION_FAILED',
        'Signed release descriptor re-verification failed prior to activation.'
      );
    }
    const { kid: descriptorKid, descriptor } = descCheck as { ok: true; kid: string; descriptor: ReleaseDescriptorPayload };
    if (
      descriptor.artifactType !== plan.artifactType ||
      descriptor.slug !== plan.targetSlug ||
      descriptor.version !== plan.targetVersion ||
      descriptor.bundleSha256 !== plan.targetDigest
    ) {
      return await commitRecoveryAtomically(
        'DESCRIPTOR_REVERIFICATION_FAILED',
        'Signed release descriptor no longer matches plan identity.'
      );
    }

    if (plan.artifactType === 'app') {
      if (receipt.observedAppVersion !== plan.targetVersion || receipt.observedAppDigest !== plan.targetDigest) {
        return await commitRecoveryAtomically(
          'OBSERVED_RELEASE_MISMATCH',
          'Observed app version/digest does not match approved plan; marked recovery_required.'
        );
      }

      // Re-verify publisher-signed app.manifest.json bytes & projections BEFORE any authority activation
      if (!plan.manifestJson || !plan.manifestSha256 || !SHA256_HEX_RE.test(plan.manifestSha256.trim().toLowerCase())) {
        return await commitRecoveryAtomically(
          'MISSING_PLAN_MANIFEST',
          'Approved app plan missing publisher-verified manifest source or SHA-256 digest.'
        );
      }
      const signedManifestCheck = await verifySignedAppManifestSource({
        manifestSource: plan.manifestJson,
        descriptor,
      });
      if (!signedManifestCheck.ok) {
        const err = signedManifestCheck as { ok: false; code: string; error: string };
        return await commitRecoveryAtomically(err.code, err.error);
      }
      if (signedManifestCheck.manifestSha256 !== plan.manifestSha256.trim().toLowerCase()) {
        return await commitRecoveryAtomically(
          'MANIFEST_HASH_TAMPERED',
          'Stored plan manifest SHA-256 does not match verified publisher manifest bytes.'
        );
      }
      const verifiedManifestForSync = signedManifestCheck.manifest;
      if (
        plan.routesAllowlistJson !== canonicalJsonSerialize(verifiedManifestForSync.backend?.routes ?? { public: [], admin: [] }) ||
        plan.dependenciesJson !== canonicalJsonSerialize(verifiedManifestForSync.dependencies)
      ) {
        return await commitRecoveryAtomically(
          'PLAN_MANIFEST_PROJECTION_MISMATCH',
          'Stored plan routes or dependency projections do not match publisher-signed manifest.'
        );
      }

      const liveApp = (await db
        .prepare(`SELECT * FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
        .bind(plan.targetSlug)
        .first()) as LocalInstallationRecord | null;
      if (liveApp?.status === 'recovery_required' && !isRecoveryReconciliation) {
        return await commitRecoveryAtomically(
          'APP_ALREADY_IN_RECOVERY',
          `Installation "${plan.targetSlug}" is in recovery_required and cannot activate.`
        );
      }

      const targetEpoch = liveApp
        ? liveApp.status === 'uninstalled'
          ? liveApp.revocation_epoch + 1
          : liveApp.revocation_epoch
        : 1;

      const existingHost = (await db
        .prepare(`SELECT * FROM wb_provisioned_hosts WHERE slug = ?1 LIMIT 1`)
        .bind(plan.targetSlug)
        .first()) as ProvisionedHostRecord | null;

      let verifiedAdapterPlan: OperatorAdapterPlanPayload | null = null;
      if (receipt.signedAdapterPlanJwt) {
        const adapterRes = await verifyOperatorAdapterPlan({
          adapterPlanJwt: receipt.signedAdapterPlanJwt,
          resolveAdapterKey: params.resolveAdapterKey,
          allowedZoneSuffix: params.allowedZoneSuffix,
        });
        if (!adapterRes.ok) {
          const err = adapterRes as { ok: false; error: string };
          return await commitRecoveryAtomically('HOST_REGISTRATION_FAILED', err.error);
        }
        const aPlan = (adapterRes as { ok: true; plan: OperatorAdapterPlanPayload }).plan;
        if (
          aPlan.instanceId !== params.expectedInstanceId ||
          aPlan.slug !== descriptor.slug ||
          aPlan.releaseDigest !== descriptor.bundleSha256
        ) {
          return await commitRecoveryAtomically(
            'HOST_REGISTRATION_FAILED',
            'Adapter plan binding does not match instanceId, slug, or signed release digest.'
          );
        }
        if (plan.targetOriginHost && aPlan.originHost !== plan.targetOriginHost) {
          return await commitRecoveryAtomically(
            'HOST_REGISTRATION_FAILED',
            `Adapter plan originHost "${aPlan.originHost}" does not match planned "${plan.targetOriginHost}".`
          );
        }
        if (aPlan.installationEpoch !== targetEpoch) {
          return await commitRecoveryAtomically(
            'HOST_REGISTRATION_FAILED',
            `Adapter plan installationEpoch (${aPlan.installationEpoch}) does not match live epoch (${targetEpoch}).`
          );
        }
        const hostOwner = (await db
          .prepare(`SELECT slug FROM wb_provisioned_hosts WHERE origin_host = ?1 LIMIT 1`)
          .bind(aPlan.originHost)
          .first()) as { slug: string } | null;
        if (hostOwner && hostOwner.slug !== aPlan.slug) {
          return await commitRecoveryAtomically('HOST_REGISTRATION_FAILED', 'Target originHost is bound to another app.');
        }
        if (existingHost) {
          if (existingHost.instance_id !== aPlan.instanceId) {
            return await commitRecoveryAtomically('HOST_REGISTRATION_FAILED', 'Existing host belongs to another instance.');
          }
          if (existingHost.status === 'revoked') {
            const revokedMs = existingHost.revoked_at ? Date.parse(existingHost.revoked_at) : Number.NaN;
            if (
              existingHost.adapter_plan_id === aPlan.planId ||
              !existingHost.revoked_at ||
              !Number.isFinite(revokedMs) ||
              aPlan.approvedAt * 1000 <= revokedMs
            ) {
              return await commitRecoveryAtomically(
                'HOST_REGISTRATION_FAILED',
                'Refusing to revive revoked host mapping with stale or previously revoked adapter plan.'
              );
            }
          }
        }
        verifiedAdapterPlan = aPlan;
      } else {
        if (
          !existingHost ||
          existingHost.status !== 'provisioned' ||
          existingHost.instance_id !== params.expectedInstanceId ||
          existingHost.release_digest !== plan.targetDigest ||
          (plan.targetOriginHost && existingHost.origin_host !== plan.targetOriginHost)
        ) {
          return await commitRecoveryAtomically(
            'HOST_REGISTRATION_FAILED',
            'Activation requires a signed adapter plan or an active matching provisioned host.'
          );
        }
      }

      const stmts: D1PreparedStatement[] = [];
      if (!liveApp) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO wb_local_installations (
                 slug, release_id, desired_version, observed_version, desired_digest, observed_digest,
                 status, revocation_epoch, manifest_json, routes_allowlist_json, dependencies_json,
                 asset_integrity_json, created_at, updated_at
               )
               SELECT ?, ?, ?, NULL, ?, NULL, 'installed_inactive', 1, ?, ?, ?, ?, ?, ?
               WHERE NOT EXISTS (SELECT 1 FROM wb_local_installations WHERE slug = ?)
                 AND ${winnerGuardSql}`
            )
            .bind(
              plan.targetSlug,
              plan.targetReleaseId,
              plan.targetVersion,
              plan.targetDigest,
              plan.manifestJson || '{}',
              plan.routesAllowlistJson || '{"public":[],"admin":[]}',
              plan.dependenciesJson || '{"required":[],"optional":[]}',
              plan.assetIntegrityJson || '{}',
              commitIso,
              commitIso,
              plan.targetSlug,
              ...winnerGuardArgs
            )
        );
      } else if (liveApp.status === 'uninstalled') {
        stmts.push(
          db
            .prepare(
              `UPDATE wb_local_installations
               SET release_id = ?,
                   desired_version = ?,
                   observed_version = NULL,
                   desired_digest = ?,
                   observed_digest = NULL,
                   status = 'installed_inactive',
                   revocation_epoch = revocation_epoch + 1,
                   manifest_json = ?,
                   routes_allowlist_json = ?,
                   dependencies_json = ?,
                   asset_integrity_json = ?,
                   updated_at = ?
               WHERE slug = ? AND status = 'uninstalled' AND revocation_epoch = ? AND ${winnerGuardSql}`
            )
            .bind(
              plan.targetReleaseId,
              plan.targetVersion,
              plan.targetDigest,
              plan.manifestJson || '{}',
              plan.routesAllowlistJson || '{"public":[],"admin":[]}',
              plan.dependenciesJson || '{"required":[],"optional":[]}',
              plan.assetIntegrityJson || '{}',
              commitIso,
              plan.targetSlug,
              liveApp.revocation_epoch,
              ...winnerGuardArgs
            )
        );
      } else {
        stmts.push(
          db
            .prepare(
              `UPDATE wb_local_installations
               SET release_id = ?,
                   desired_version = ?,
                   desired_digest = ?,
                   status = 'installed_inactive',
                   manifest_json = ?,
                   routes_allowlist_json = ?,
                   dependencies_json = ?,
                   asset_integrity_json = ?,
                   updated_at = ?
               WHERE slug = ? AND status = ? AND revocation_epoch = ? AND ${winnerGuardSql}`
            )
            .bind(
              plan.targetReleaseId,
              plan.targetVersion,
              plan.targetDigest,
              plan.manifestJson || '{}',
              plan.routesAllowlistJson || '{"public":[],"admin":[]}',
              plan.dependenciesJson || '{"required":[],"optional":[]}',
              plan.assetIntegrityJson || '{}',
              commitIso,
              plan.targetSlug,
              liveApp.status,
              liveApp.revocation_epoch,
              ...winnerGuardArgs
            )
        );
      }

      if (verifiedAdapterPlan) {
        if (!existingHost) {
          stmts.push(
            db
              .prepare(
                `INSERT INTO wb_provisioned_hosts (
                   origin_host, slug, instance_id, worker_script_id, release_digest,
                   descriptor_kid, adapter_plan_id, status, provisioned_at, revoked_at
                 )
                 SELECT ?, ?, ?, ?, ?, ?, ?, 'provisioned', ?, NULL
                 WHERE NOT EXISTS (SELECT 1 FROM wb_provisioned_hosts WHERE slug = ? OR origin_host = ?)
                   AND ${winnerGuardSql}`
              )
              .bind(
                verifiedAdapterPlan.originHost,
                verifiedAdapterPlan.slug,
                verifiedAdapterPlan.instanceId,
                verifiedAdapterPlan.workerScriptId,
                verifiedAdapterPlan.releaseDigest,
                descriptorKid,
                verifiedAdapterPlan.planId,
                commitIso,
                verifiedAdapterPlan.slug,
                verifiedAdapterPlan.originHost,
                ...winnerGuardArgs
              )
          );
        } else {
          stmts.push(
            db
              .prepare(
                `UPDATE wb_provisioned_hosts
                 SET origin_host = ?,
                     worker_script_id = ?,
                     release_digest = ?,
                     descriptor_kid = ?,
                     adapter_plan_id = ?,
                     status = 'provisioned',
                     provisioned_at = ?,
                     revoked_at = NULL
                 WHERE slug = ?
                   AND instance_id = ?
                   AND adapter_plan_id = ?
                   AND status = ?
                   AND NOT EXISTS (SELECT 1 FROM wb_provisioned_hosts h2 WHERE h2.origin_host = ? AND h2.slug != ?)
                   AND ${winnerGuardSql}`
              )
              .bind(
                verifiedAdapterPlan.originHost,
                verifiedAdapterPlan.workerScriptId,
                verifiedAdapterPlan.releaseDigest,
                descriptorKid,
                verifiedAdapterPlan.planId,
                commitIso,
                verifiedAdapterPlan.slug,
                verifiedAdapterPlan.instanceId,
                existingHost.adapter_plan_id,
                existingHost.status,
                verifiedAdapterPlan.originHost,
                verifiedAdapterPlan.slug,
                ...winnerGuardArgs
              )
          );
        }
      }

      // Validate plan.resourceRefs + receipt.provisionedResources strictly against publisher-verified
      // manifest.resources (including when declaredResources is empty for stateless apps),
      // rejecting duplicates, conflicts, and cross-owner/retained ownership collisions before & inside the atomic batch.
      const parsedManifestForSync = verifiedManifestForSync;
      const planResourcesCheck = validateAppResourceRefsAgainstManifest({
        manifest: parsedManifestForSync,
        resourceRefs: plan.resourceRefs ?? [],
        sourceLabel: 'plan',
      });
      if (!planResourcesCheck.ok) {
        const err = planResourcesCheck as { ok: false; code: string; error: string };
        return await commitRecoveryAtomically(err.code, err.error);
      }

      const mergedResources = new Map<string, { logicalName: string; resourceType: 'd1' | 'r2' | 'kv'; physicalRef: string }>();
      const mergedPhysicalKeys = new Map<string, string>();
      for (const resRef of planResourcesCheck.normalized) {
        const logicalKey = `${resRef.resourceType}:${resRef.logicalName}`;
        mergedResources.set(logicalKey, resRef);
        mergedPhysicalKeys.set(`${resRef.resourceType}:${resRef.physicalRef}`, logicalKey);
      }

      if (receipt.provisionedResources !== undefined && receipt.provisionedResources !== null) {
        const receiptResourcesCheck = validateAppResourceRefsAgainstManifest({
          manifest: parsedManifestForSync,
          resourceRefs: receipt.provisionedResources,
          sourceLabel: 'receipt',
        });
        if (!receiptResourcesCheck.ok) {
          const err = receiptResourcesCheck as { ok: false; code: string; error: string };
          return await commitRecoveryAtomically(err.code, err.error);
        }
        if (planResourcesCheck.normalized.length > 0 && receiptResourcesCheck.normalized.length === 0) {
          return await commitRecoveryAtomically(
            'RESOURCE_REF_CONFLICT',
            'Receipt explicitly provided an empty provisionedResources array conflicting with planned resourceRefs.'
          );
        }
        for (const pr of receiptResourcesCheck.normalized) {
          const key = `${pr.resourceType}:${pr.logicalName}`;
          const prev = mergedResources.get(key);
          if (prev && prev.physicalRef !== pr.physicalRef) {
            return await commitRecoveryAtomically('RESOURCE_REF_CONFLICT', `Receipt physicalRef for "${key}" conflicts with planned resourceRef.`);
          }
          const physKey = `${pr.resourceType}:${pr.physicalRef}`;
          const existingOwnerKey = mergedPhysicalKeys.get(physKey);
          if (existingOwnerKey && existingOwnerKey !== key) {
            return await commitRecoveryAtomically(
              'DUPLICATE_RESOURCE_PHYSICAL_REF',
              `Receipt physicalRef "${pr.physicalRef}" conflicts with another logical resource "${existingOwnerKey}".`
            );
          }
          mergedResources.set(key, pr);
          mergedPhysicalKeys.set(physKey, key);
        }
      }

      const mergedResourcesList = Array.from(mergedResources.values());
      const receiptOwnershipCheck = await checkLocalResourceOwnershipConflicts(db, {
        targetSlug: plan.targetSlug,
        resourceRefs: mergedResourcesList,
      });
      if (!receiptOwnershipCheck.ok) {
        const err = receiptOwnershipCheck as { ok: false; code: string; error: string };
        return await commitRecoveryAtomically(err.code, err.error);
      }

      // Validate exact unique signed migration ID/digest set against Layer 2A descriptor.migrationsDigests
      // (independent of receipt.provisionedResources; rejects duplicates, omissions, and extra entries fail-closed)
      const migAttest = verifyExactSignedMigrationsAttestation(
        descriptor.migrationsDigests,
        receipt.appliedMigrations
      );
      if (!migAttest.ok) {
        const err = migAttest as { ok: false; code: string; error: string };
        return await commitRecoveryAtomically(err.code, err.error);
      }
      const verifiedMigrations = migAttest.verifiedMigrations;

      // Validate optional appClientPublicKey (strictly public ES256 JWK, zero private `d`)
      let verifiedClientKey: { kid: string; publicJwk: Es256PublicJwk } | null = null;
      if (receipt.appClientPublicKey !== undefined && receipt.appClientPublicKey !== null) {
        const ck = receipt.appClientPublicKey;
        if (
          typeof ck !== 'object' ||
          typeof ck.kid !== 'string' ||
          !SAFE_ID_RE.test(ck.kid.trim()) ||
          !validatePublicEs256Jwk(ck.publicJwk)
        ) {
          return await commitRecoveryAtomically('INVALID_APP_CLIENT_KEY', 'Receipt appClientPublicKey must be a valid public-only ES256 JWK.');
        }
        verifiedClientKey = { kid: ck.kid.trim(), publicJwk: ck.publicJwk };
      }

      for (const resRef of mergedResourcesList) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO wb_local_resources (id, slug, logical_name, resource_type, physical_ref, retention_policy, status, created_at, updated_at)
               SELECT ?, ?, ?, ?, ?, 'retain', 'active', ?, ?
               WHERE ${winnerGuardSql}
                 AND NOT EXISTS (
                   SELECT 1 FROM wb_local_resources r_other
                   WHERE r_other.resource_type = ?
                     AND r_other.physical_ref = ?
                     AND r_other.slug != ?
                     AND r_other.status != 'purged'
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM wb_local_resources r_dup
                   WHERE r_dup.slug = ?
                     AND r_dup.resource_type = ?
                     AND r_dup.physical_ref = ?
                     AND r_dup.logical_name != ?
                     AND r_dup.status != 'purged'
                 )
               ON CONFLICT(slug, logical_name, resource_type) DO UPDATE
               SET status = 'active',
                   updated_at = excluded.updated_at
               WHERE wb_local_resources.status != 'purged'
                 AND wb_local_resources.physical_ref = excluded.physical_ref
                 AND ${winnerGuardSql}`
            )
            .bind(
              `${plan.targetSlug}:${resRef.resourceType}:${resRef.logicalName}`,
              plan.targetSlug,
              resRef.logicalName,
              resRef.resourceType,
              resRef.physicalRef,
              commitIso,
              commitIso,
              ...winnerGuardArgs,
              resRef.resourceType,
              resRef.physicalRef,
              plan.targetSlug,
              plan.targetSlug,
              resRef.resourceType,
              resRef.physicalRef,
              resRef.logicalName,
              ...winnerGuardArgs
            )
        );
      }
      stmts.push(
        db
          .prepare(
            `UPDATE wb_local_resources SET status = 'active', updated_at = ?
             WHERE slug = ? AND status = 'retained' AND ${winnerGuardSql}`
          )
          .bind(commitIso, plan.targetSlug, ...winnerGuardArgs)
      );

      for (const mig of verifiedMigrations) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO wb_migration_journal (id, owner_slug, migration_id, sha256, status, applied_at)
               SELECT ?, ?, ?, ?, 'applied', ?
               WHERE ${winnerGuardSql}
               ON CONFLICT(owner_slug, migration_id) DO UPDATE
               SET sha256 = excluded.sha256,
                   status = 'applied',
                   applied_at = excluded.applied_at
               WHERE ${winnerGuardSql}`
            )
            .bind(
              `${plan.targetSlug}:${mig.id}`,
              plan.targetSlug,
              mig.id,
              mig.sha256,
              commitIso,
              ...winnerGuardArgs,
              ...winnerGuardArgs
            )
        );
      }

      if (verifiedClientKey) {
        stmts.push(
          db
            .prepare(
              `INSERT INTO wb_app_client_keys (id, slug, kid, alg, public_jwk_json, state, activated_at, created_at, updated_at)
               SELECT ?, ?, ?, 'ES256', ?, 'active', ?, ?, ?
               WHERE ${winnerGuardSql}
               ON CONFLICT(slug, kid) DO UPDATE
               SET public_jwk_json = excluded.public_jwk_json,
                   state = 'active',
                   activated_at = excluded.activated_at,
                   updated_at = excluded.updated_at
               WHERE wb_app_client_keys.state != 'revoked' AND ${winnerGuardSql}`
            )
            .bind(
              `${plan.targetSlug}:${verifiedClientKey.kid}`,
              plan.targetSlug,
              verifiedClientKey.kid,
              JSON.stringify(verifiedClientKey.publicJwk),
              commitIso,
              commitIso,
              commitIso,
              ...winnerGuardArgs,
              ...winnerGuardArgs
            )
        );
      }

      if (parsedManifestForSync) {
        const sanitizeAppText = (raw: unknown, maxLen: number): string | null => {
          if (typeof raw !== 'string') return null;
          const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
          if (!cleaned) return null;
          return cleaned.slice(0, maxLen);
        };
        const activePermSlugs: string[] = [];
        for (const perm of parsedManifestForSync.permissions || []) {
          const permRec = perm as unknown as Record<string, unknown>;
          const rawNames =
            permRec.names && typeof permRec.names === 'object' && !Array.isArray(permRec.names)
              ? (permRec.names as Record<string, unknown>)
              : null;
          const rawDescs =
            permRec.descriptions && typeof permRec.descriptions === 'object' && !Array.isArray(permRec.descriptions)
              ? (permRec.descriptions as Record<string, unknown>)
              : null;

          const nameVi = sanitizeAppText(rawNames?.vi, 120);
          const nameEn = sanitizeAppText(rawNames?.en, 120);
          const descVi = sanitizeAppText(rawDescs?.vi, 400);
          const descEn = sanitizeAppText(rawDescs?.en, 400);
          const fallbackDesc = sanitizeAppText(perm.description, 400);
          const audience =
            permRec.audience === 'system' || permRec.audience === 'person'
              ? permRec.audience
              : undefined;
          const ownerOnly = permRec.ownerOnly === true ? true : undefined;

          const translationsObj: Record<string, unknown> = { declared: true };
          if (nameVi || nameEn) {
            translationsObj.names = {
              ...(nameVi ? { vi: nameVi } : {}),
              ...(nameEn ? { en: nameEn } : {}),
            };
          }
          if (descVi || descEn) {
            translationsObj.descriptions = {
              ...(descVi ? { vi: descVi } : {}),
              ...(descEn ? { en: descEn } : {}),
            };
          }
          if (audience) translationsObj.audience = audience;
          if (ownerOnly) translationsObj.ownerOnly = true;

          const displayName = nameEn ?? nameVi ?? perm.slug;
          const displayDesc = descEn ?? descVi ?? fallbackDesc ?? perm.slug;
          activePermSlugs.push(perm.slug);

          stmts.push(
            db
              .prepare(
                `INSERT INTO wb_permissions (id, name, slug, group_name, description, sort_order, translations)
                 SELECT ?, ?, ?, ?, ?, 0, ?
                 WHERE ${winnerGuardSql}
                 ON CONFLICT(slug) DO UPDATE
                 SET name = excluded.name,
                     description = excluded.description,
                     translations = excluded.translations
                 WHERE wb_permissions.group_name = excluded.group_name AND ${winnerGuardSql}`
              )
              .bind(
                `perm_${plan.targetSlug}_${perm.slug.replace(/[^a-zA-Z0-9._-]/g, '_')}`,
                displayName,
                perm.slug,
                plan.targetSlug,
                displayDesc,
                JSON.stringify(translationsObj),
                ...winnerGuardArgs,
                ...winnerGuardArgs
              )
          );
        }

        // Permissions no longer declared by this App disappear from new-grant lists without deleting or revoking existing grants.
        // G11: Guard with json_valid(translations) so legacy non-JSON strings never fail the guarded batch.
        if (activePermSlugs.length > 0) {
          const placeholders = activePermSlugs.map(() => '?').join(', ');
          stmts.push(
            db
              .prepare(
                `UPDATE wb_permissions
                 SET translations = json_set(CASE WHEN json_valid(translations) THEN translations ELSE '{}' END, '$.declared', json('false'))
                 WHERE group_name = ? AND slug NOT IN (${placeholders}) AND ${winnerGuardSql}`
              )
              .bind(plan.targetSlug, ...activePermSlugs, ...winnerGuardArgs)
          );
        } else {
          stmts.push(
            db
              .prepare(
                `UPDATE wb_permissions
                 SET translations = json_set(CASE WHEN json_valid(translations) THEN translations ELSE '{}' END, '$.declared', json('false'))
                 WHERE group_name = ? AND ${winnerGuardSql}`
              )
              .bind(plan.targetSlug, ...winnerGuardArgs)
          );
        }
        const activeMenuIds: string[] = [];
        for (let idx = 0; idx < (parsedManifestForSync.menus || []).length; idx += 1) {
          const menu = parsedManifestForSync.menus[idx];
          const menuId = `${plan.targetSlug}:${menu.id}`;
          activeMenuIds.push(menuId);
          const safeTranslations: Record<string, string> = {};
          if (menu.translations && typeof menu.translations === 'object' && !Array.isArray(menu.translations)) {
            for (const [lang, text] of Object.entries(menu.translations)) {
              if ((lang === 'vi' || lang === 'en') && typeof text === 'string' && text.trim()) {
                safeTranslations[lang] = text.trim();
              }
            }
          }
          const translationsJson = JSON.stringify(safeTranslations);
          stmts.push(
            db
              .prepare(
                `INSERT INTO wb_menus (id, label, icon, path, parent_id, permission_slug, app_slug, position, is_visible, translations)
                 SELECT ?, ?, ?, ?, NULL, ?, ?, ?, 1, ?
                 WHERE ${winnerGuardSql}
                 ON CONFLICT(id) DO UPDATE
                 SET label = excluded.label,
                     icon = excluded.icon,
                     path = excluded.path,
                     permission_slug = excluded.permission_slug,
                     position = excluded.position,
                     translations = excluded.translations,
                     is_visible = 1
                 WHERE wb_menus.app_slug = excluded.app_slug AND ${winnerGuardSql}`
              )
              .bind(
                menuId,
                menu.labelKey,
                menu.icon || 'box',
                menu.route,
                menu.permissionSlug,
                plan.targetSlug,
                idx + 1,
                translationsJson,
                ...winnerGuardArgs,
                ...winnerGuardArgs
              )
          );
        }
        // Remove stale menu rows previously registered by this app that are no longer declared on update
        if (activeMenuIds.length === 0) {
          stmts.push(
            db
              .prepare(
                `DELETE FROM wb_menus
                 WHERE app_slug = ? AND is_system = 0 AND ${winnerGuardSql}`
              )
              .bind(plan.targetSlug, ...winnerGuardArgs)
          );
        } else {
          const placeholders = activeMenuIds.map(() => '?').join(', ');
          stmts.push(
            db
              .prepare(
                `DELETE FROM wb_menus
                 WHERE app_slug = ? AND is_system = 0 AND id NOT IN (${placeholders}) AND ${winnerGuardSql}`
              )
              .bind(plan.targetSlug, ...activeMenuIds, ...winnerGuardArgs)
          );
        }
      }

      const resourceCasClauses: string[] = [];
      const resourceCasArgs: unknown[] = [];
      for (const resRef of mergedResourcesList) {
        resourceCasClauses.push(
          `AND EXISTS (
             SELECT 1 FROM wb_local_resources r
             WHERE r.slug = ? AND r.logical_name = ? AND r.resource_type = ? AND r.physical_ref = ? AND r.status = 'active'
           )
           AND NOT EXISTS (
             SELECT 1 FROM wb_local_resources ro
             WHERE ro.resource_type = ? AND ro.physical_ref = ? AND ro.slug != ? AND ro.status != 'purged'
           )`
        );
        resourceCasArgs.push(
          plan.targetSlug,
          resRef.logicalName,
          resRef.resourceType,
          resRef.physicalRef,
          resRef.resourceType,
          resRef.physicalRef,
          plan.targetSlug
        );
      }
      const resourceCasSql = resourceCasClauses.length > 0 ? `\n               ${resourceCasClauses.join('\n               ')}` : '';

      stmts.push(
        db
          .prepare(
            `UPDATE wb_local_installations
             SET status = 'active',
                 observed_version = ?,
                 observed_digest = ?,
                 last_readiness_at = ?,
                 updated_at = ?
             WHERE slug = ?
               AND status = 'installed_inactive'
               AND desired_version = ?
               AND desired_digest = ?
               AND revocation_epoch = ?
               AND EXISTS (
                 SELECT 1 FROM wb_provisioned_hosts h
                 WHERE h.slug = wb_local_installations.slug
                   AND h.instance_id = ?
                   AND h.release_digest = ?
                   AND h.status = 'provisioned'
                   AND h.revoked_at IS NULL
               )${resourceCasSql}
               AND ${winnerGuardSql}`
          )
          .bind(
            receipt.observedAppVersion,
            receipt.observedAppDigest,
            commitIso,
            commitIso,
            plan.targetSlug,
            plan.targetVersion,
            plan.targetDigest,
            targetEpoch,
            params.expectedInstanceId,
            plan.targetDigest,
            ...resourceCasArgs,
            ...winnerGuardArgs
          )
      );

      stmts.push(
        buildFinalizeJournalStmt(
          'succeeded',
          'APP_ACTIVATED_VERIFIED',
          'App observed release verified and activated atomically.',
          commitIso,
          `AND EXISTS (
             SELECT 1 FROM wb_local_installations i
             WHERE i.slug = ? AND i.status = 'active' AND i.observed_version = ? AND i.observed_digest = ? AND i.revocation_epoch = ?
           )
           AND EXISTS (
             SELECT 1 FROM wb_provisioned_hosts h
             WHERE h.slug = ? AND h.instance_id = ? AND h.release_digest = ? AND h.status = 'provisioned'
           )${resourceCasSql}`,
          [
            plan.targetSlug,
            plan.targetVersion,
            plan.targetDigest,
            targetEpoch,
            plan.targetSlug,
            params.expectedInstanceId,
            plan.targetDigest,
            ...resourceCasArgs,
          ]
        )
      );

      const batchRes = await db.batch(stmts);
      const finalizeChanges = Number(batchRes[batchRes.length - 1]?.meta?.changes ?? 0);
      if (finalizeChanges !== 1) {
        return await commitRecoveryAtomically(
          'ACTIVATION_CAS_FAILED',
          'Atomic app activation batch did not satisfy post-conditions; transitioned fail-closed to recovery_required.'
        );
      }
      const updated = (await db
        .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
        .bind(row.op_id)
        .first()) as OperationJournalRow;
      return { ok: true, finalState: 'succeeded', row: updated };
    }

    // Core update receipt — unconditional verification against publisher-signed descriptor & preserved instance config (LC-F03)
    const mismatchReasons: string[] = [];
    const compRes = extractSignedCoreComponentDigests(descriptor);
    if (!compRes.ok) {
      mismatchReasons.push('signed_component_contract_absent');
    } else {
      const { apiDigest, dashboardDigest } = compRes as { ok: true; apiDigest: string; dashboardDigest: string };
      if (!plan.coreApiVersion || plan.coreApiVersion !== descriptor.version) mismatchReasons.push('plan_api_version_unbound');
      if (!plan.coreDashboardVersion || plan.coreDashboardVersion !== descriptor.version) mismatchReasons.push('plan_dashboard_version_unbound');
      if (!plan.coreApiReleaseDigest || plan.coreApiReleaseDigest !== apiDigest) mismatchReasons.push('plan_api_digest_unbound');
      if (!plan.coreDashboardReleaseDigest || plan.coreDashboardReleaseDigest !== dashboardDigest) mismatchReasons.push('plan_dashboard_digest_unbound');
    }
    if (!plan.expectedInstanceBinding || !isSameInstanceBinding(plan.expectedInstanceBinding, params.expectedInstanceBinding)) {
      mismatchReasons.push('live_instance_binding_drift');
    }
    if (
      typeof plan.expectedOverlayConfigVersion !== 'number' ||
      !Number.isInteger(plan.expectedOverlayConfigVersion) ||
      plan.expectedOverlayConfigVersion < 1
    ) {
      mismatchReasons.push('plan_overlay_version_missing');
    }
    if (!receipt.observedCoreReleaseVersion || receipt.observedCoreReleaseVersion !== plan.targetVersion) {
      mismatchReasons.push('observed_core_version_missing_or_mismatch');
    }
    if (!receipt.observedApiVersion || !plan.coreApiVersion || receipt.observedApiVersion !== plan.coreApiVersion) {
      mismatchReasons.push('observed_api_version_missing_or_mismatch');
    }
    if (
      typeof receipt.observedApiDigest !== 'string' ||
      !SHA256_HEX_RE.test(receipt.observedApiDigest) ||
      !plan.coreApiReleaseDigest ||
      receipt.observedApiDigest !== plan.coreApiReleaseDigest
    ) {
      mismatchReasons.push('observed_api_digest_missing_or_mismatch');
    }
    if (!receipt.observedDashboardVersion || !plan.coreDashboardVersion || receipt.observedDashboardVersion !== plan.coreDashboardVersion) {
      mismatchReasons.push('observed_dashboard_version_missing_or_mismatch');
    }
    if (
      typeof receipt.observedDashboardDigest !== 'string' ||
      !SHA256_HEX_RE.test(receipt.observedDashboardDigest) ||
      !plan.coreDashboardReleaseDigest ||
      receipt.observedDashboardDigest !== plan.coreDashboardReleaseDigest
    ) {
      mismatchReasons.push('observed_dashboard_digest_missing_or_mismatch');
    }
    if (
      typeof receipt.overlayConfigVersion !== 'number' ||
      !Number.isInteger(receipt.overlayConfigVersion) ||
      plan.expectedOverlayConfigVersion === null ||
      receipt.overlayConfigVersion !== plan.expectedOverlayConfigVersion
    ) {
      mismatchReasons.push('observed_overlay_version_missing_or_mismatch');
    }
    if (typeof receipt.overlayDigest !== 'string' || !SHA256_HEX_RE.test(receipt.overlayDigest)) {
      mismatchReasons.push('observed_overlay_digest_missing_or_invalid');
    } else if (
      plan.expectedPrevCoreDashboardDigest &&
      plan.coreDashboardReleaseDigest &&
      plan.coreDashboardReleaseDigest !== plan.expectedPrevCoreDashboardDigest &&
      plan.expectedPrevOverlayDigest &&
      receipt.overlayDigest === plan.expectedPrevOverlayDigest
    ) {
      mismatchReasons.push('observed_overlay_digest_stale_unchanged');
    }
    if (plan.expectedInstanceBinding) {
      const b = plan.expectedInstanceBinding;
      if (
        receipt.observedInstanceId !== b.instanceId ||
        receipt.observedDomainMode !== b.domainMode ||
        receipt.observedAdminOrigin !== b.adminOrigin ||
        receipt.observedApiOrigin !== b.apiOrigin ||
        receipt.observedApiBaseUrl !== b.apiBaseUrl
      ) {
        mismatchReasons.push('observed_instance_config_drift_or_omitted');
      }
    }

    const coreMigAttest = verifyExactSignedMigrationsAttestation(
      descriptor.migrationsDigests,
      receipt.appliedMigrations
    );
    if (!coreMigAttest.ok) {
      const err = coreMigAttest as { ok: false; code: string; error: string };
      mismatchReasons.push(`migrations_${err.code.toLowerCase()}`);
    }

    const hasMismatch = mismatchReasons.length > 0;
    const coreRecord: ObservedCoreRuntimeRecord = {
      coreReleaseVersion: receipt.observedCoreReleaseVersion ?? null,
      apiVersion: receipt.observedApiVersion ?? null,
      apiReleaseDigest: receipt.observedApiDigest ?? null,
      dashboardVersion: receipt.observedDashboardVersion ?? null,
      dashboardReleaseDigest: receipt.observedDashboardDigest ?? null,
      sdkCompatVersion: null,
      overlayConfigVersion: receipt.overlayConfigVersion ?? null,
      overlayDigest: receipt.overlayDigest ?? null,
      versionState: hasMismatch ? 'intermediate_mismatch' : 'aligned',
      lastDeploymentId: receipt.deploymentId ?? null,
      lastOpId: row.op_id,
      observedAt: commitIso,
      source: 'receipt_verified',
    };

    if (hasMismatch) {
      const mismatchNote = `Core update verification failed fail-closed (${mismatchReasons.join(', ')}); marked recovery_required.`;
      return await commitRecoveryAtomically('CORE_INTERMEDIATE_MISMATCH', mismatchNote, coreRecord);
    }

    const coreBatch = await db.batch([
      buildPersistCoreStmt(coreRecord, commitIso),
      buildFinalizeJournalStmt(
        'succeeded',
        'CORE_UPDATE_VERIFIED',
        'Core API, Dashboard, overlay, and preserved instance binding verified atomically.',
        commitIso
      ),
    ]);
    if (Number(coreBatch[1]?.meta?.changes ?? 0) !== 1) {
      return await commitRecoveryAtomically(
        'CORE_FINALIZE_CAS_FAILED',
        'Atomic Core update commit failed final journal CAS; marked recovery_required.',
        { ...coreRecord, versionState: 'intermediate_mismatch' }
      );
    }
    const updated = (await db
      .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
      .bind(row.op_id)
      .first()) as OperationJournalRow;
    return { ok: true, finalState: 'succeeded', row: updated };
  } catch {
    const sanitizedMsg = 'Internal database or verification error during receipt commit; transitioned fail-closed to recovery_required.';
    const failClosedCore =
      plan.artifactType === 'core'
        ? buildFailClosedCoreMismatchRecord(nextMonotonicIso(new Date().toISOString(), reserveIso))
        : undefined;
    return await commitRecoveryAtomically('COMMIT_EXCEPTION_RECOVERY_REQUIRED', sanitizedMsg, failClosedCore);
  }
}

/**
 * Bounded, human-authenticated fail-closed fencing for an abandoned or interrupted active operation
 * stuck in `locked_executing` or `verifying` (including a durable `receiptReservation` orphaned by
 * worker termination or unrecoverable DB error between Phase 1 and Phase 2).
 *
 * Security invariants:
 * - Requires explicit human actor (`actorSub`, `actorSid`), exact `expectedPlanHash`, exact `expectedClaimId`,
 *   `confirmPhysicalAmbiguity: true`, and an audit `resolutionNote` (8..500 chars).
 * - Transitions atomically (`locked_executing | verifying` -> `recovery_required`) inside ONE `db.batch()`,
 *   immediately fencing any stale executor `verifying`, Phase 1 receipt, or in-flight Phase 2 batch CAS.
 * - Never auto-unlocks the instance blocking gate (`recovery_required` continues blocking plans/claims/enables),
 *   never auto-rolls back, and never allows re-execution of the fenced operation.
 * - Atomically quarantines domain state fail-closed: App installations enter `recovery_required` with bumped
 *   `revocation_epoch` (revoking ambiguous hosts), and Core updates persist `versionState = 'intermediate_mismatch'`.
 */
export async function fenceInterruptedOperationToRecovery(
  db: D1Database,
  params: {
    opId: string;
    expectedInstanceId: string;
    expectedPlanHash: string;
    expectedClaimId: string;
    actorSub: string;
    actorSid: string;
    resolutionNote: string;
    confirmPhysicalAmbiguity: boolean;
    nowIso?: string;
  }
): Promise<
  | { ok: true; row: OperationJournalRow }
  | { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string }
> {
  if (params.confirmPhysicalAmbiguity !== true) {
    return {
      ok: false,
      status: 400,
      code: 'CONFIRM_PHYSICAL_AMBIGUITY_REQUIRED',
      error: 'Fencing an interrupted execution requires explicit confirmPhysicalAmbiguity: true.',
    };
  }
  const note = params.resolutionNote.trim();
  if (!note || note.length < 8 || note.length > 500) {
    return { ok: false, status: 400, code: 'INVALID_RESOLUTION_NOTE', error: 'resolutionNote must be 8..500 characters' };
  }
  const expectedHash = params.expectedPlanHash.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(expectedHash)) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_EXPECTED_PLAN_HASH',
      error: 'expectedPlanHash must be a valid 64-char lowercase hex SHA-256.',
    };
  }
  const expectedClaimIdRaw = typeof params.expectedClaimId === 'string' ? params.expectedClaimId.trim() : '';
  if (expectedClaimIdRaw && !SAFE_ID_RE.test(expectedClaimIdRaw)) {
    return { ok: false, status: 400, code: 'INVALID_EXPECTED_CLAIM_ID', error: 'expectedClaimId format is invalid' };
  }

  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(params.opId)
    .first()) as OperationJournalRow | null;
  if (!row) {
    return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: 'Operation not found' };
  }
  if (row.state !== 'locked_executing' && row.state !== 'verifying') {
    return {
      ok: false,
      status: 409,
      code: 'NOT_INTERRUPTED_ACTIVE_OPERATION',
      error: `Operation is in state "${row.state}", not an active "locked_executing" or "verifying" claim.`,
    };
  }
  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope || envelope.plan.instanceId !== params.expectedInstanceId) {
    return { ok: false, status: 409, code: 'INSTANCE_MISMATCH', error: 'Operation does not belong to this instance' };
  }
  if (row.plan_hash !== expectedHash) {
    return { ok: false, status: 409, code: 'PLAN_HASH_MISMATCH', error: 'expectedPlanHash does not match stored operation plan_hash' };
  }
  if (!envelope.claim) {
    return { ok: false, status: 409, code: 'CLAIM_ID_MISMATCH', error: 'Operation has no active claim' };
  }
  // Server fills claimId from journal when omitted; if supplied, it must still match exactly.
  const effectiveClaimId = expectedClaimIdRaw || envelope.claim.claimId;
  if (envelope.claim.claimId !== effectiveClaimId) {
    return { ok: false, status: 409, code: 'CLAIM_ID_MISMATCH', error: 'expectedClaimId does not match the active claim' };
  }
  if (envelope.receipt !== null) {
    return { ok: false, status: 409, code: 'OPERATION_ALREADY_FINALIZED', error: 'Operation already has a committed receipt' };
  }

  // Refuse fencing while the active Executor lease is still valid (and enforce in SQL WHERE so concurrent heartbeat wins).
  const nowCheckIso = params.nowIso ?? new Date().toISOString();
  const leaseMs = envelope.claim.leaseExpiresAt ? Date.parse(envelope.claim.leaseExpiresAt) : NaN;
  if (Number.isFinite(leaseMs) && leaseMs > Date.parse(nowCheckIso)) {
    return {
      ok: false,
      status: 409,
      code: 'LEASE_STILL_ACTIVE',
      error: `Cannot fence operation while Executor lease is still valid until ${envelope.claim.leaseExpiresAt}.`,
    };
  }

  const fenceIso = nextMonotonicIso(params.nowIso ?? new Date().toISOString(), row.updated_at);
  const plan = envelope.plan;
  const fenceRecord: OperationInterruptionFenceRecord = {
    fencedBySub: params.actorSub,
    fencedBySid: params.actorSid,
    fencedAt: fenceIso,
    claimId: envelope.claim.claimId,
    hadReceiptReservation: Boolean(envelope.receiptReservation),
    reason: note,
  };
  const nextEnvelope: OperationJournalEnvelope = {
    ...envelope,
    interruptionFence: fenceRecord,
    steps: [
      ...envelope.steps,
      {
        at: fenceIso,
        state: 'recovery_required',
        event: 'OPERATOR_FENCED_INTERRUPTED_EXECUTION',
        detail: `${note} (claim=${envelope.claim.claimId}, reserved=${fenceRecord.hadReceiptReservation})`,
      },
    ],
  };

  const fenceGuardSql = `EXISTS (
    SELECT 1 FROM wb_operation_journal j
    WHERE j.op_id = ?
      AND j.state = 'recovery_required'
      AND j.plan_hash = ?
      AND j.updated_at = ?
      AND json_extract(j.steps_json, '$.interruptionFence.fencedAt') = ?
  )`;
  const fenceGuardArgs = [row.op_id, row.plan_hash, fenceIso, fenceIso] as const;

  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE wb_operation_journal
         SET state = 'recovery_required',
             steps_json = ?,
             updated_at = ?
         WHERE op_id = ?
           AND state IN ('locked_executing', 'verifying')
           AND plan_hash = ?
           AND updated_at = ?
           AND json_extract(steps_json, '$.receipt') IS NULL
           AND (json_extract(steps_json, '$.claim.leaseExpiresAt') IS NULL OR json_extract(steps_json, '$.claim.leaseExpiresAt') <= ?)`
      )
      .bind(JSON.stringify(nextEnvelope), fenceIso, row.op_id, row.plan_hash, row.updated_at, nowCheckIso),
  ];

  if (plan.artifactType === 'app') {
    if (plan.operationType === 'update') {
      stmts.push(
        db
          .prepare(
            `UPDATE wb_provisioned_hosts
             SET status = 'revoked',
                 revoked_at = ?
             WHERE slug = ?
               AND (
                 release_digest = ?
                 OR NOT EXISTS (
                   SELECT 1 FROM wb_local_installations i
                   WHERE i.slug = wb_provisioned_hosts.slug
                     AND i.observed_digest IS NOT NULL
                     AND i.desired_digest = i.observed_digest
                     AND wb_provisioned_hosts.release_digest = i.observed_digest
                 )
               )
               AND ${fenceGuardSql}`
          )
          .bind(fenceIso, plan.targetSlug, plan.targetDigest, ...fenceGuardArgs)
      );
    } else {
      stmts.push(
        db
          .prepare(
            `UPDATE wb_provisioned_hosts
             SET status = 'revoked',
                 revoked_at = ?
             WHERE slug = ? AND ${fenceGuardSql}`
          )
          .bind(fenceIso, plan.targetSlug, ...fenceGuardArgs)
      );
    }
    stmts.push(
      db
        .prepare(
          `UPDATE wb_local_installations
           SET status = 'recovery_required',
               revocation_epoch = revocation_epoch + 1,
               updated_at = ?
           WHERE slug = ? AND status != 'uninstalled' AND ${fenceGuardSql}`
        )
        .bind(fenceIso, plan.targetSlug, ...fenceGuardArgs)
    );
  } else if (plan.artifactType === 'core') {
    const failClosedCore: ObservedCoreRuntimeRecord = {
      coreReleaseVersion: plan.expectedCoreReleaseVersion ?? null,
      apiVersion: null,
      apiReleaseDigest: plan.expectedPrevCoreApiDigest ?? null,
      dashboardVersion: null,
      dashboardReleaseDigest: plan.expectedPrevCoreDashboardDigest ?? null,
      sdkCompatVersion: null,
      overlayConfigVersion: plan.expectedPrevOverlayConfigVersion ?? null,
      overlayDigest: plan.expectedPrevOverlayDigest ?? null,
      versionState: 'intermediate_mismatch',
      lastDeploymentId: null,
      lastOpId: row.op_id,
      observedAt: fenceIso,
      source: 'receipt_verified',
    };
    stmts.push(
      db
        .prepare(
          `INSERT INTO wb_settings (key, value, group_name, created_at, updated_at)
           SELECT ?, ?, 'system', ?, ?
           WHERE ${fenceGuardSql}
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
           WHERE ${fenceGuardSql}`
        )
        .bind(
          OBSERVED_CORE_SETTING_KEY,
          JSON.stringify(failClosedCore),
          fenceIso,
          fenceIso,
          ...fenceGuardArgs,
          ...fenceGuardArgs
        )
    );
  }

  let batchRes: D1Result[];
  try {
    batchRes = await db.batch(stmts);
  } catch {
    return {
      ok: false,
      status: 500,
      code: 'FENCE_RECOVERY_DB_ERROR',
      error: 'Database error while fencing interrupted operation.',
    };
  }
  if (Number(batchRes[0]?.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      status: 409,
      code: 'FENCE_CONFLICT',
      error: 'Concurrent state change while fencing interrupted operation (zero mutations applied).',
    };
  }
  const updated = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(row.op_id)
    .first()) as OperationJournalRow;
  return { ok: true, row: updated };
}

/**
 * Explicit human-operator reconciliation exiting `recovery_required` -> `compensated` (audit-recorded).
 * Never transitions an installation directly to `active`; optionally resets app status from
 * `recovery_required` to `disabled` so the operator can inspect before re-planning or enabling.
 * When reconciling an execution fenced via `fenceInterruptedOperationToRecovery`, explicitly requires
 * `confirmExternalExecutorStopped: true` before releasing the instance recovery block.
 */
export async function reconcileOperationRecovery(
  db: D1Database,
  params: {
    opId: string;
    expectedInstanceId: string;
    actorSub: string;
    actorSid: string;
    resolutionNote: string;
    resetAppToDisabled?: boolean;
    confirmExternalExecutorStopped?: boolean;
    stoppedExecutorEvidence?: StoppedExecutorEvidence | null;
    restoreObservedCore?: RestoreObservedCoreEvidence | null;
    coreEnv?: CoreRuntimeEnvInput;
    nowIso?: string;
  }
): Promise<
  | { ok: true; row: OperationJournalRow }
  | { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string }
> {
  const note = params.resolutionNote.trim();
  if (!note || note.length < 8 || note.length > 500) {
    return { ok: false, status: 400, code: 'INVALID_RESOLUTION_NOTE', error: 'resolutionNote must be 8..500 characters' };
  }
  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(params.opId)
    .first()) as OperationJournalRow | null;
  if (!row) return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: 'Operation not found' };
  if (row.state !== 'recovery_required') {
    return { ok: false, status: 409, code: 'NOT_IN_RECOVERY', error: `Operation is in state "${row.state}", not "recovery_required"` };
  }
  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope) {
    return { ok: false, status: 500, code: 'CORRUPT_OPERATION_ENVELOPE', error: 'Operation journal envelope is malformed; refusing unsafe reconcile.' };
  }
  if (envelope.plan.instanceId !== params.expectedInstanceId) {
    return { ok: false, status: 409, code: 'INSTANCE_MISMATCH', error: 'Operation does not belong to this instance' };
  }

  // Require server-verified Executor stopped observation (no manual_verified or caller-typed claim bypass).
  const storedObs = (
    envelope as OperationJournalEnvelope & {
      serverObservation?: { execution?: string; claimId?: string | null; planHash?: string };
    }
  ).serverObservation;
  if (
    !storedObs ||
    storedObs.execution !== 'stopped' ||
    storedObs.planHash !== row.plan_hash ||
    (envelope.claim?.claimId && storedObs.claimId && storedObs.claimId !== envelope.claim.claimId)
  ) {
    return {
      ok: false,
      status: 409,
      code: 'SERVER_OBSERVATION_REQUIRED',
      error:
        'Reconciliation requires a server-verified stopped Executor observation via POST /v1/admin/updates/recovery/:opId/check.',
    };
  }

  // 3P-F03: Require explicit stopped-executor confirmation & bound claim evidence for ALL recovery_required ops with an active claim
  const allowedStoppedStatuses = new Set(['terminated', 'errored', 'complete']);
  let validatedStopEvidence: StoppedExecutorEvidence | null = null;
  if (envelope.claim || envelope.interruptionFence) {
    if (params.confirmExternalExecutorStopped !== true) {
      return {
        ok: false,
        status: 400,
        code: 'EXTERNAL_EXECUTOR_STOP_CONFIRMATION_REQUIRED',
        error:
          'Reconciling a recovery_required operation requires explicit confirmExternalExecutorStopped: true after verifying no external executor remains active.',
      };
    }
    const ev = params.stoppedExecutorEvidence;
    if (
      !ev ||
      typeof ev !== 'object' ||
      !allowedStoppedStatuses.has(ev.observedStatus) ||
      typeof ev.claimId !== 'string' ||
      !SAFE_ID_RE.test(ev.claimId.trim()) ||
      typeof ev.verifiedAt !== 'string' ||
      !Number.isFinite(Date.parse(ev.verifiedAt))
    ) {
      return {
        ok: false,
        status: 400,
        code: 'STOPPED_EXECUTOR_EVIDENCE_REQUIRED',
        error: 'Reconciliation requires structured stoppedExecutorEvidence (observedStatus, claimId, verifiedAt).',
      };
    }
    const expectedClaimId = envelope.interruptionFence?.claimId || envelope.claim?.claimId;
    if (expectedClaimId && ev.claimId.trim() !== expectedClaimId) {
      return {
        ok: false,
        status: 409,
        code: 'STOPPED_EXECUTOR_CLAIM_MISMATCH',
        error: 'stoppedExecutorEvidence.claimId does not match the claimed operation.',
      };
    }
    if (envelope.claim && Date.parse(ev.verifiedAt) < Date.parse(envelope.claim.claimedAt)) {
      return {
        ok: false,
        status: 400,
        code: 'STOPPED_EXECUTOR_TIMESTAMP_INVALID',
        error: 'stoppedExecutorEvidence.verifiedAt cannot predate operation claim.',
      };
    }
    validatedStopEvidence = {
      observedStatus: ev.observedStatus,
      claimId: ev.claimId.trim(),
      verifiedAt: ev.verifiedAt,
      executorInstanceId: typeof ev.executorInstanceId === 'string' && ev.executorInstanceId.trim() ? ev.executorInstanceId.trim().slice(0, 128) : null,
    };
  }

  // LC-AUD-02: Safe atomic Core recovery exit — never allows fabricating an arbitrary aligned Core state.
  // Verified restoreObservedCore MUST strictly match either the pre-plan baseline OR the signed target release,
  // AND must not contradict live running Worker env.CORE_API_RELEASE_DIGEST / CORE_API_VERSION.
  let restoredCoreRecord: ObservedCoreRuntimeRecord | null = null;
  if (params.restoreObservedCore !== undefined && params.restoreObservedCore !== null) {
    if (envelope.plan.artifactType !== 'core') {
      return {
        ok: false,
        status: 400,
        code: 'RESTORE_CORE_ONLY_FOR_CORE_OP',
        error: 'restoreObservedCore is permitted only when reconciling a core_update operation.',
      };
    }
    const rc = params.restoreObservedCore;
    if (
      typeof rc !== 'object' ||
      !rc.coreReleaseVersion?.trim() ||
      !rc.apiVersion?.trim() ||
      !SHA256_HEX_RE.test(rc.apiReleaseDigest || '') ||
      !rc.dashboardVersion?.trim() ||
      !SHA256_HEX_RE.test(rc.dashboardReleaseDigest || '') ||
      typeof rc.overlayConfigVersion !== 'number' ||
      !Number.isInteger(rc.overlayConfigVersion) ||
      rc.overlayConfigVersion < 1 ||
      !SHA256_HEX_RE.test(rc.overlayDigest || '') ||
      !Number.isFinite(Date.parse(rc.verifiedAt || ''))
    ) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_CORE_RESTORE_EVIDENCE',
        error: 'restoreObservedCore requires complete verified Core/API/Dashboard/overlay versions, 64-hex digests, and verifiedAt.',
      };
    }
    const matchesPrePlanBaseline = Boolean(
      envelope.plan.expectedCoreReleaseVersion &&
        rc.coreReleaseVersion === envelope.plan.expectedCoreReleaseVersion &&
        rc.apiReleaseDigest === envelope.plan.expectedPrevCoreApiDigest &&
        rc.dashboardReleaseDigest === envelope.plan.expectedPrevCoreDashboardDigest &&
        rc.overlayConfigVersion === envelope.plan.expectedPrevOverlayConfigVersion &&
        rc.overlayDigest === envelope.plan.expectedPrevOverlayDigest
    );
    const matchesSignedTarget = Boolean(
      rc.coreReleaseVersion === envelope.plan.targetVersion &&
        rc.apiVersion === envelope.plan.coreApiVersion &&
        rc.apiReleaseDigest === envelope.plan.coreApiReleaseDigest &&
        rc.dashboardVersion === envelope.plan.coreDashboardVersion &&
        rc.dashboardReleaseDigest === envelope.plan.coreDashboardReleaseDigest &&
        rc.overlayConfigVersion === envelope.plan.expectedOverlayConfigVersion
    );
    if (!matchesPrePlanBaseline && !matchesSignedTarget) {
      return {
        ok: false,
        status: 409,
        code: 'CORE_RESTORE_IDENTITY_UNVERIFIED',
        error: 'restoreObservedCore does not match either the pre-plan Core baseline or the signed target release.',
      };
    }
    if (params.coreEnv?.CORE_API_RELEASE_DIGEST?.trim() && params.coreEnv.CORE_API_RELEASE_DIGEST.trim() !== rc.apiReleaseDigest) {
      return {
        ok: false,
        status: 409,
        code: 'CORE_RESTORE_LIVE_ENV_MISMATCH',
        error: 'restoreObservedCore apiReleaseDigest contradicts currently running Core API Worker env digest.',
      };
    }
    if (params.coreEnv?.CORE_API_VERSION?.trim() && params.coreEnv.CORE_API_VERSION.trim() !== rc.apiVersion) {
      return {
        ok: false,
        status: 409,
        code: 'CORE_RESTORE_LIVE_ENV_MISMATCH',
        error: 'restoreObservedCore apiVersion contradicts currently running Core API Worker env version.',
      };
    }
    restoredCoreRecord = {
      coreReleaseVersion: rc.coreReleaseVersion.trim(),
      apiVersion: rc.apiVersion.trim(),
      apiReleaseDigest: rc.apiReleaseDigest.trim(),
      dashboardVersion: rc.dashboardVersion.trim(),
      dashboardReleaseDigest: rc.dashboardReleaseDigest.trim(),
      sdkCompatVersion: params.coreEnv?.CORE_SDK_COMPAT_VERSION?.trim() || null,
      overlayConfigVersion: rc.overlayConfigVersion,
      overlayDigest: rc.overlayDigest.trim(),
      versionState: 'aligned',
      lastDeploymentId: null,
      lastOpId: row.op_id,
      observedAt: rc.verifiedAt,
      source: 'receipt_verified',
    };
  }

  const nowIso = nextMonotonicIso(params.nowIso ?? new Date().toISOString(), row.updated_at);
  const resetApp = Boolean(params.resetAppToDisabled && envelope.plan.artifactType === 'app');
  const nextEnvelope: OperationJournalEnvelope = {
    ...envelope,
    reconciliation: {
      reconciledBySub: params.actorSub,
      reconciledBySid: params.actorSid,
      reconciledAt: nowIso,
      resolutionNote: note,
      appResetToDisabled: resetApp,
      ...(validatedStopEvidence ? { externalExecutorStopConfirmed: true, stoppedExecutorEvidence: validatedStopEvidence } : {}),
      ...(restoredCoreRecord ? { coreRestoredVersion: restoredCoreRecord.coreReleaseVersion } : {}),
    },
    steps: [...envelope.steps, { at: nowIso, state: 'compensated', event: 'OPERATOR_RECONCILED', detail: note }],
  };
  const stmts: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE wb_operation_journal
         SET state = 'compensated', steps_json = ?1, updated_at = ?2
         WHERE op_id = ?3 AND state = 'recovery_required' AND updated_at = ?4`
      )
      .bind(JSON.stringify(nextEnvelope), nowIso, row.op_id, row.updated_at),
  ];
  if (resetApp) {
    stmts.push(
      db
        .prepare(
          `UPDATE wb_local_installations
           SET status = 'disabled', revocation_epoch = revocation_epoch + 1, updated_at = ?1
           WHERE slug = ?2 AND status = 'recovery_required'
             AND EXISTS (SELECT 1 FROM wb_operation_journal WHERE op_id = ?3 AND state = 'compensated' AND updated_at = ?1)`
        )
        .bind(nowIso, envelope.plan.targetSlug, row.op_id)
    );
  }
  if (restoredCoreRecord) {
    const coreRecJson = JSON.stringify({ ...restoredCoreRecord, observedAt: nowIso });
    stmts.push(
      db
        .prepare(
          `INSERT INTO wb_settings (key, value, group_name, created_at, updated_at)
           SELECT ?1, ?2, 'system', ?3, ?3
           WHERE EXISTS (SELECT 1 FROM wb_operation_journal WHERE op_id = ?4 AND state = 'compensated' AND updated_at = ?3)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
           WHERE EXISTS (SELECT 1 FROM wb_operation_journal WHERE op_id = ?4 AND state = 'compensated' AND updated_at = ?3)`
        )
        .bind(OBSERVED_CORE_SETTING_KEY, coreRecJson, nowIso, row.op_id)
    );
  }
  const batchRes = await db.batch(stmts);
  if (Number(batchRes[0]?.meta?.changes ?? 0) !== 1) {
    return { ok: false, status: 409, code: 'RECONCILE_CONFLICT', error: 'Concurrent state change during reconciliation' };
  }
  const updated = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(row.op_id)
    .first()) as OperationJournalRow;
  return { ok: true, row: updated };
}

export function buildCoreMaterialMetadata(params: {
  descriptor: ReleaseDescriptorPayload;
  coreApiReleaseDigest: string;
  coreDashboardReleaseDigest: string;
  expectedOverlayConfigVersion: number | null;
  prevOverlayConfigVersion: number | null;
  appCompatibility: ReadonlyArray<{
    slug: string;
    status: string;
    requiredCoreRange: string | null;
    compatible: boolean;
  }>;
}): MaterialPlanMetadata {
  const resourceDiff: MaterialResourceEffect[] = [
    { logicalName: 'core-api-worker', resourceType: 'worker', action: 'update' },
    { logicalName: 'admin-dashboard-pages', resourceType: 'pages', action: 'update' },
  ];
  if (
    params.expectedOverlayConfigVersion !== null &&
    params.prevOverlayConfigVersion !== params.expectedOverlayConfigVersion
  ) {
    resourceDiff.push({ logicalName: 'runtime-config-overlay', resourceType: 'pages', action: 'update' });
  }
  const migrations: MaterialMigrationItem[] = Array.isArray(params.descriptor.migrationsDigests)
    ? params.descriptor.migrationsDigests.map((m) => ({ id: m.id, sha256: m.sha256 }))
    : [];
  const checks: MaterialCompatibilityItem[] = params.appCompatibility.map((a) => ({
    slug: a.slug,
    status: a.status,
    requiredRange: a.requiredCoreRange,
    compatible: a.compatible,
  }));
  return {
    schemaVersion: '1.0.0',
    targetReleaseId: params.descriptor.releaseId,
    targetDigest: params.descriptor.bundleSha256,
    manifestSha256: null,
    coreApiReleaseDigest: params.coreApiReleaseDigest,
    coreDashboardReleaseDigest: params.coreDashboardReleaseDigest,
    expectedOverlayConfigVersion: params.expectedOverlayConfigVersion,
    targetOriginHost: null,
    compatibilityReport: {
      allCompatible: checks.every((c) => c.compatible),
      checks,
    },
    resourceDiff,
    migrations,
  };
}

export function buildAppMaterialMetadata(params: {
  operationType: 'install' | 'update' | 'reinstall';
  descriptor: ReleaseDescriptorPayload;
  manifestSha256: string;
  requiredCoreRange: string | null;
  activeCoreVersion: string | null;
  coreCompatible: boolean;
  targetOriginHost: string | null;
  resourceRefs: ReadonlyArray<{ logicalName: string; resourceType: 'd1' | 'r2' | 'kv' }>;
  existingLocalResources: ReadonlyArray<{ logical_name: string; resource_type: string; status: string }>;
  dependencyChecks: ReadonlyArray<MaterialCompatibilityItem>;
}): MaterialPlanMetadata {
  const resourceDiff: MaterialResourceEffect[] = [
    {
      logicalName: `${params.descriptor.slug}-worker`,
      resourceType: 'worker',
      action: params.operationType === 'install' ? 'create' : 'update',
    },
  ];
  if (params.targetOriginHost) {
    resourceDiff.push({
      logicalName: params.targetOriginHost,
      resourceType: 'custom_domain',
      action: params.operationType === 'install' ? 'create' : 'update',
    });
  }
  for (const ref of params.resourceRefs) {
    const existing = params.existingLocalResources.find(
      (r) => r.logical_name === ref.logicalName && r.resource_type === ref.resourceType
    );
    const action: MaterialResourceEffect['action'] = existing
      ? existing.status === 'retained'
        ? 'retain'
        : 'reuse'
      : 'create';
    resourceDiff.push({
      logicalName: ref.logicalName,
      resourceType: ref.resourceType,
      action,
    });
  }
  const migrations: MaterialMigrationItem[] = Array.isArray(params.descriptor.migrationsDigests)
    ? params.descriptor.migrationsDigests.map((m) => ({ id: m.id, sha256: m.sha256 }))
    : [];
  const checks = params.dependencyChecks.map((d) => ({ ...d }));
  return {
    schemaVersion: '1.0.0',
    targetReleaseId: params.descriptor.releaseId,
    targetDigest: params.descriptor.bundleSha256,
    manifestSha256: params.manifestSha256,
    coreApiReleaseDigest: null,
    coreDashboardReleaseDigest: null,
    expectedOverlayConfigVersion: null,
    targetOriginHost: params.targetOriginHost,
    compatibilityReport: {
      allCompatible: params.coreCompatible && checks.every((c) => c.compatible),
      requiredCoreRange: params.requiredCoreRange,
      activeCoreVersion: params.activeCoreVersion,
      checks,
    },
    resourceDiff,
    migrations,
  };
}

export async function buildVerifiedAppMaterialPreview(params: {
  db: D1Database;
  env: {
    CORE_VERSION?: string;
    CORE_RELEASE_VERSION?: string;
    CORE_API_VERSION?: string;
    CORE_DASHBOARD_VERSION?: string;
    CORE_API_RELEASE_DIGEST?: string;
    CORE_DASHBOARD_RELEASE_DIGEST?: string;
    CORE_OVERLAY_CONFIG_VERSION?: string;
    CORE_OVERLAY_DIGEST?: string;
    APP_PROVISIONING_POLICY_JSON?: string;
    GATEWAY_ALLOWED_ZONE_SUFFIX?: string;
  };
  publisherKeys: Map<string, Es256PublicJwk> | null;
  slug: string;
  targetVersion: string;
  operationType: 'install' | 'update' | 'reinstall';
  descriptorJwt: string;
  manifestJson: string | null;
}): Promise<SanitizedMaterialSummary> {
  const incomplete = (reason: string, partial?: Partial<SanitizedMaterialSummary>): SanitizedMaterialSummary => ({
    complete: false,
    reason,
    targetReleaseId: partial?.targetReleaseId ?? null,
    targetDigest: partial?.targetDigest ?? null,
    manifestSha256: partial?.manifestSha256 ?? null,
    coreApiReleaseDigest: null,
    coreDashboardReleaseDigest: null,
    expectedOverlayConfigVersion: null,
    targetOriginHost: partial?.targetOriginHost ?? null,
    compatibilityReport: null,
    resourceDiff: null,
    migrations: null,
  });

  if (!params.publisherKeys) return incomplete('PUBLISHER_JWKS_UNCONFIGURED');
  if (!params.descriptorJwt || !params.manifestJson) return incomplete('CATALOG_MISSING_SIGNED_METADATA');

  const descRes = await verifySignedReleaseDescriptor({
    descriptorJwt: params.descriptorJwt,
    resolvePublisherKey: async (kid) => params.publisherKeys!.get(kid) ?? null,
  });
  if (!descRes.ok) return incomplete((descRes as { ok: false; code: string }).code || 'INVALID_DESCRIPTOR');
  const { descriptor } = descRes;
  if (
    descriptor.artifactType !== 'app' ||
    descriptor.slug !== params.slug ||
    descriptor.version !== params.targetVersion
  ) {
    return incomplete('DESCRIPTOR_CATALOG_MISMATCH');
  }

  const manifestRes = await verifySignedAppManifestSource({
    manifestSource: params.manifestJson,
    descriptor,
  });
  if (!manifestRes.ok) {
    return incomplete((manifestRes as { ok: false; code: string }).code || 'INVALID_MANIFEST', {
      targetReleaseId: descriptor.releaseId,
      targetDigest: descriptor.bundleSha256,
    });
  }
  const { manifest, manifestSha256 } = manifestRes;

  const policyRes = parseAppProvisioningPolicyJson(params.env.APP_PROVISIONING_POLICY_JSON);
  if (!policyRes.ok) {
    const policyErr = policyRes as { ok: false; code: string; error: string };
    return incomplete(policyErr.code || 'APP_PROVISIONING_POLICY_UNCONFIGURED', {
      targetReleaseId: descriptor.releaseId,
      targetDigest: descriptor.bundleSha256,
      manifestSha256,
    });
  }
  const resolvedPolicy = resolveAppProvisioningPolicyEntry(policyRes, params.slug, manifest);
  if (!resolvedPolicy.ok) {
    const rpErr = resolvedPolicy as { ok: false; code: string; error: string };
    return incomplete(rpErr.code === 'APP_NOT_IN_PROVISIONING_POLICY' ? 'APP_PROVISIONING_POLICY_MISSING' : rpErr.code, {
      targetReleaseId: descriptor.releaseId,
      targetDigest: descriptor.bundleSha256,
      manifestSha256,
    });
  }
  const appPolicy = (resolvedPolicy as { ok: true; entry: AppProvisioningPolicyEntry }).entry;
  const hostRes = isValidProvisionedOriginHost(appPolicy.targetOriginHost, params.env.GATEWAY_ALLOWED_ZONE_SUFFIX, {
    requireZoneSuffix: true,
  });
  if (!hostRes.ok) {
    return incomplete('INVALID_TARGET_ORIGIN_HOST', {
      targetReleaseId: descriptor.releaseId,
      targetDigest: descriptor.bundleSha256,
      manifestSha256,
    });
  }
  const transportCapCheck = verifyManifestTransportCapabilityForHost(manifest, hostRes.normalizedHost);
  if (!transportCapCheck.ok) {
    const tcErr = transportCapCheck as { ok: false; code: string; error: string };
    return incomplete(tcErr.code, {
      targetReleaseId: descriptor.releaseId,
      targetDigest: descriptor.bundleSha256,
      manifestSha256,
      targetOriginHost: hostRes.normalizedHost,
    });
  }
  const resDecl = validateAppResourceRefsAgainstManifest({
    manifest,
    resourceRefs: appPolicy.resourceRefs,
    sourceLabel: 'plan',
  });
  if (!resDecl.ok) {
    return incomplete((resDecl as { ok: false; code: string }).code || 'INVALID_RESOURCE_REFS', {
      targetReleaseId: descriptor.releaseId,
      targetDigest: descriptor.bundleSha256,
      manifestSha256,
      targetOriginHost: hostRes.normalizedHost,
    });
  }

  const observedCore = await getObservedCoreState(params.db, params.env);
  const activeCoreVersion = observedCore.coreReleaseVersion || observedCore.apiVersion;
  const requiredCoreRange = manifest.compatibility.core ?? null;
  let coreCompatible = false;
  if (activeCoreVersion && requiredCoreRange) {
    try {
      coreCompatible = satisfiesSemVerRange(activeCoreVersion, requiredCoreRange);
    } catch {
      coreCompatible = false;
    }
  } else if (!requiredCoreRange) {
    coreCompatible = true;
  }

  const depCheck = await checkRequiredDependencies(params.db, manifest.dependencies.required);
  const missingList = !depCheck.ok ? (depCheck as { ok: false; missing: Array<{ slug: string }> }).missing : [];
  const missingDepSlugs = new Set(Array.isArray(missingList) ? missingList.map((m) => m.slug) : []);
  const depChecks: MaterialCompatibilityItem[] = [];
  for (const dep of manifest.dependencies.required) {
    if (dep.slug === 'core') {
      depChecks.push({
        slug: 'core',
        status: activeCoreVersion ? 'active' : 'unverified',
        requiredRange: dep.versionRange ?? requiredCoreRange,
        compatible: coreCompatible,
      });
      continue;
    }
    const missing = missingDepSlugs.has(dep.slug);
    depChecks.push({
      slug: dep.slug,
      status: missing ? 'missing_or_incompatible' : 'active',
      requiredRange: dep.versionRange ?? null,
      compatible: !missing,
    });
  }

  const existingLocalResources = await listLocalResources(params.db, params.slug);
  const meta = buildAppMaterialMetadata({
    operationType: params.operationType,
    descriptor,
    manifestSha256,
    requiredCoreRange,
    activeCoreVersion,
    coreCompatible,
    targetOriginHost: hostRes.normalizedHost,
    resourceRefs: resDecl.normalized,
    existingLocalResources,
    dependencyChecks: depChecks,
  });

  return toSanitizedMaterialSummary(meta);
}

export function toSanitizedMaterialSummary(m: MaterialPlanMetadata): SanitizedMaterialSummary {
  return {
    complete: true,
    targetReleaseId: m.targetReleaseId,
    targetDigest: m.targetDigest,
    manifestSha256: m.manifestSha256,
    coreApiReleaseDigest: m.coreApiReleaseDigest,
    coreDashboardReleaseDigest: m.coreDashboardReleaseDigest,
    expectedOverlayConfigVersion: m.expectedOverlayConfigVersion,
    targetOriginHost: m.targetOriginHost,
    compatibilityReport: {
      allCompatible: Boolean(m.compatibilityReport.allCompatible),
      ...(m.compatibilityReport.requiredCoreRange !== undefined
        ? { requiredCoreRange: m.compatibilityReport.requiredCoreRange }
        : {}),
      ...(m.compatibilityReport.activeCoreVersion !== undefined
        ? { activeCoreVersion: m.compatibilityReport.activeCoreVersion }
        : {}),
      checks: m.compatibilityReport.checks.map((c) => ({
        slug: c.slug,
        status: c.status,
        requiredRange: c.requiredRange,
        compatible: Boolean(c.compatible),
      })),
    },
    resourceDiff: m.resourceDiff.map((r) => ({
      logicalName: r.logicalName,
      resourceType: r.resourceType,
      action: r.action,
    })),
    migrations: m.migrations.map((mig) => ({ id: mig.id, sha256: mig.sha256 })),
  };
}

function buildSanitizedMaterialSummaryFromPlan(plan: ImmutableOperationPlanPayload | undefined): SanitizedMaterialSummary {
  if (
    plan?.materialMetadata &&
    plan.materialMetadata.schemaVersion === '1.0.0' &&
    typeof plan.materialMetadata.targetDigest === 'string' &&
    plan.materialMetadata.targetDigest.length > 0 &&
    Array.isArray(plan.materialMetadata.migrations) &&
    Array.isArray(plan.materialMetadata.resourceDiff) &&
    plan.materialMetadata.compatibilityReport &&
    Array.isArray(plan.materialMetadata.compatibilityReport.checks)
  ) {
    return toSanitizedMaterialSummary(plan.materialMetadata);
  }
  return {
    complete: false,
    reason: 'LEGACY_PLAN_MATERIAL_UNAVAILABLE',
    targetReleaseId: plan?.targetReleaseId ?? null,
    targetDigest: plan?.targetDigest ?? null,
    manifestSha256: plan?.manifestSha256 ?? null,
    coreApiReleaseDigest: plan?.coreApiReleaseDigest ?? null,
    coreDashboardReleaseDigest: plan?.coreDashboardReleaseDigest ?? null,
    expectedOverlayConfigVersion: plan?.expectedOverlayConfigVersion ?? null,
    targetOriginHost: plan?.targetOriginHost ?? null,
    compatibilityReport: null,
    resourceDiff: null,
    migrations: null,
  };
}

export function sanitizeOperationForAdmin(row: OperationJournalRow) {
  const envelope = parseOperationEnvelope(row.steps_json);
  return {
    opId: row.op_id,
    instanceLockKey: row.instance_lock_key,
    operationType: envelope?.plan.operationType ?? row.operation_type,
    operationSubtype: row.operation_subtype ?? null,
    targetSlug: row.target_slug,
    planHash: row.plan_hash,
    state: row.state,
    artifactType: envelope?.plan.artifactType ?? null,
    targetVersion: envelope?.plan.targetVersion ?? null,
    targetDigest: envelope?.plan.targetDigest ?? null,
    targetOriginHost: envelope?.plan.targetOriginHost ?? null,
    publicAddressHostname: envelope?.plan.publicAddressHostname ?? null,
    publicAddressLabel: envelope?.plan.publicAddressLabel ?? null,
    materialSummary: buildSanitizedMaterialSummaryFromPlan(envelope?.plan),
    createdBySub: envelope?.plan.createdBySub ?? null,
    expiresAt: envelope?.plan.expiresAt ?? null,
    approvedBySub: envelope?.approval?.approvedBySub ?? null,
    approvedAt: envelope?.approval?.approvedAt ?? null,
    approvalExpiresAt: envelope?.approval?.approvalExpiresAt ?? null,
    dispatch: envelope?.dispatch ?? null,
    claimedAt: envelope?.claim?.claimedAt ?? null,
    interruptionFence: envelope?.interruptionFence ?? null,
    receipt: envelope?.receipt ?? null,
    reconciliation: envelope?.reconciliation ?? null,
    steps: envelope?.steps ?? [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface AppPublicAddressRecord {
  id: string;
  slug: string;
  hostname: string;
  label: string;
  worker_script_id: string;
  instance_id: string;
  status: 'creating' | 'being_prepared' | 'working' | 'needs_attention';
  attached_at: string | null;
  last_checked_at: string | null;
  reachable_at: string | null;
  consecutive_failures: number;
  first_failed_at: string | null;
  last_op_id: string | null;
  last_error_code: string | null;
  last_error_detail: string | null;
  conflict_kind: PublicAddressConflictKind | null;
  created_at: string;
  updated_at: string;
}

export async function getAppPublicAddressRecord(
  db: D1Database,
  slug: string
): Promise<AppPublicAddressRecord | null> {
  try {
    const row = (await db
      .prepare(`SELECT * FROM wb_app_public_addresses WHERE slug = ?1 LIMIT 1`)
      .bind(slug.trim())
      .first()) as AppPublicAddressRecord | null;
    return row ?? null;
  } catch {
    return null;
  }
}

export async function createAttachAddressPlan(
  db: D1Database,
  params: {
    instanceId: string;
    instanceLockKey: string;
    slug: string;
    label: string;
    siteDomain: string;
    forbiddenHosts: readonly (string | null | undefined)[];
    extraKnownAppSlugs?: readonly string[];
    actorSub: string;
    actorSid: string;
    coreEnv: CoreRuntimeEnvInput;
    resolvePublisherKey: (kid: string) => Promise<Es256PublicJwk | null>;
    descriptorJwtOverride?: string | null;
    expiresInSeconds?: number;
    nowIso?: string;
  }
): Promise<
  | {
      ok: true;
      row: OperationJournalRow;
      envelope: OperationJournalEnvelope;
      hostname: string;
      label: string;
    }
  | { ok: false; status: 400 | 403 | 404 | 409 | 500 | 503; code: string; error: string; conflictKind?: PublicAddressConflictKind }
> {
  const slug = params.slug.trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    return { ok: false, status: 400, code: 'INVALID_APP_SLUG', error: 'Invalid App slug.' };
  }

  const inst = (await db
    .prepare(`SELECT * FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(slug)
    .first()) as LocalInstallationRecord | null;
  if (!inst || inst.status !== 'active' || !inst.observed_version || !inst.observed_digest) {
    return {
      ok: false,
      status: 409,
      code: 'APP_NOT_ACTIVE',
      error: `App "${slug}" must be installed and active before setting up a public address.`,
    };
  }

  let parsedManifest: Record<string, unknown>;
  try {
    parsedManifest = JSON.parse(inst.manifest_json) as Record<string, unknown>;
  } catch {
    return { ok: false, status: 500, code: 'MANIFEST_PARSE_ERROR', error: 'Stored App manifest is unreadable.' };
  }
  const validatedMan = validateAppManifestV2(parsedManifest);
  if (!validatedMan.ok || !validatedMan.manifest.publicAddress) {
    return {
      ok: false,
      status: 403,
      code: 'APP_PUBLIC_ADDRESS_NOT_DECLARED',
      error: `App "${slug}" does not declare publicAddress support in its manifest.`,
    };
  }

  // C-4: Once an App has an attached address (`attached_at` is set), refuse ANY different label!
  // The same label may be repeated only if not yet `working` (e.g. re-checking/re-confirming).
  const normalizedRequestedLabel = (params.label || '').trim().toLowerCase();
  const existingForApp = await getAppPublicAddressRecord(db, slug);
  if (existingForApp && existingForApp.attached_at) {
    if (existingForApp.label !== normalizedRequestedLabel) {
      return {
        ok: false,
        status: 409,
        code: 'APP_PUBLIC_ADDRESS_ALREADY_CONFIGURED',
        error: `App "${slug}" already has an attached public address (${existingForApp.hostname}); changing to another label is not supported.`,
      };
    }
    if (existingForApp.status === 'working') {
      return {
        ok: false,
        status: 409,
        code: 'APP_PUBLIC_ADDRESS_ALREADY_CONFIGURED',
        error: `App "${slug}" already has a working public address (${existingForApp.hostname}).`,
      };
    }
  }

  const provHost = (await db
    .prepare(`SELECT * FROM wb_provisioned_hosts WHERE slug = ?1 AND status = 'provisioned' LIMIT 1`)
    .bind(slug)
    .first()) as ProvisionedHostRecord | null;
  if (!provHost || !provHost.worker_script_id) {
    return {
      ok: false,
      status: 409,
      code: 'APP_WORKER_NOT_PROVISIONED',
      error: `App "${slug}" does not have an active provisioned Worker.`,
    };
  }

  // Collect all installed AND known catalog App slugs (C-6) + provisioned hosts for Section 4 collision check
  const allAppsRes = await db.prepare(`SELECT slug FROM wb_local_installations`).all();
  const knownAppSlugs = Array.from(
    new Set([
      ...((allAppsRes.results ?? []) as Array<{ slug?: string }>)
        .map((r) => String(r.slug ?? '').trim().toLowerCase())
        .filter(Boolean),
      ...(params.extraKnownAppSlugs ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean),
    ])
  );
  const allProvRes = await db.prepare(`SELECT origin_host FROM wb_provisioned_hosts`).all();
  const allProvHosts = ((allProvRes.results ?? []) as Array<{ origin_host?: string }>)
    .map((r) => String(r.origin_host ?? ''))
    .filter(Boolean);

  const addrCheck = validateAppPublicAddress({
    candidateLabel: params.label,
    siteDomain: params.siteDomain,
    forbiddenHosts: [...params.forbiddenHosts, ...allProvHosts],
    knownAppSlugs,
  });
  if (!addrCheck.ok) {
    const err = addrCheck as { ok: false; code: string; error: string };
    return { ok: false, status: 400, code: err.code, error: err.error };
  }

  // Check if another App on this site already has this public address recorded
  const conflictAppRow = (await db
    .prepare(`SELECT slug FROM wb_app_public_addresses WHERE hostname = ?1 AND slug != ?2 LIMIT 1`)
    .bind(addrCheck.hostname, slug)
    .first()) as { slug?: string } | null;
  if (conflictAppRow) {
    return {
      ok: false,
      status: 409,
      code: 'ADDRESS_IN_USE',
      conflictKind: 'another_app',
      error: `Address "${addrCheck.hostname}" is already used by another App on this site.`,
    };
  }

  // Resolve signed Layer 2A release descriptor for the installed App version
  let descriptorJwt = (params.descriptorJwtOverride || '').trim();
  if (!descriptorJwt) {
    const prevRows = await db
      .prepare(
        `SELECT steps_json FROM wb_operation_journal
         WHERE target_slug = ?1
           AND operation_type IN ('install', 'update', 'reinstall')
           AND COALESCE(operation_subtype, '') != 'attach_address'
           AND state = 'succeeded'
         ORDER BY created_at DESC LIMIT 5`
      )
      .bind(slug)
      .all();
    for (const r of (prevRows.results ?? []) as Array<{ steps_json?: string }>) {
      const envObj = r.steps_json ? parseOperationEnvelope(r.steps_json) : null;
      if (
        envObj?.plan?.descriptorJwt &&
        envObj.plan.targetVersion === inst.observed_version &&
        envObj.plan.targetDigest === inst.observed_digest
      ) {
        descriptorJwt = envObj.plan.descriptorJwt;
        break;
      }
    }
  }
  if (!descriptorJwt) {
    return {
      ok: false,
      status: 409,
      code: 'APP_DESCRIPTOR_UNAVAILABLE',
      error: 'Signed release descriptor for the installed App version was not found in the operation journal.',
    };
  }

  const descRes = await verifySignedReleaseDescriptor({
    descriptorJwt,
    resolvePublisherKey: params.resolvePublisherKey,
  });
  if (!descRes.ok) {
    const err = descRes as { ok: false; code: string; error: string };
    return { ok: false, status: 409, code: err.code, error: err.error };
  }
  if (
    descRes.descriptor.artifactType !== 'app' ||
    descRes.descriptor.slug !== slug ||
    descRes.descriptor.version !== inst.observed_version ||
    descRes.descriptor.bundleSha256 !== inst.observed_digest
  ) {
    return {
      ok: false,
      status: 409,
      code: 'APP_DESCRIPTOR_MISMATCH',
      error: 'Signed release descriptor does not match the currently installed App version/digest.',
    };
  }

  const nowIso = params.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  const ttlSec = Math.max(60, Math.min(1800, params.expiresInSeconds ?? 600));
  const expiresAt = new Date(nowMs + ttlSec * 1000).toISOString();
  const opId = `op_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const manifestSha256 = await sha256HexString(inst.manifest_json);
  const liveCore = await getObservedCoreState(db, params.coreEnv);
  const liveCoreVersion = liveCore.coreReleaseVersion || liveCore.apiVersion;

  const plan: ImmutableOperationPlanPayload = {
    schemaVersion: '1.0.0',
    opId,
    instanceId: params.instanceId,
    instanceLockKey: params.instanceLockKey,
    operationType: 'attach_address',
    artifactType: 'app',
    targetSlug: slug,
    targetReleaseId: inst.release_id,
    targetVersion: inst.observed_version,
    targetDigest: inst.observed_digest,
    manifestSha256,
    manifestJson: inst.manifest_json,
    routesAllowlistJson: canonicalJsonSerialize(validatedMan.manifest.backend?.routes ?? { public: [], admin: [] }),
    dependenciesJson: canonicalJsonSerialize(validatedMan.manifest.dependencies),
    assetIntegrityJson: inst.asset_integrity_json,
    descriptorJwt,
    targetOriginHost: provHost.origin_host,
    publicAddressHostname: addrCheck.hostname,
    publicAddressLabel: addrCheck.label,
    targetWorkerScriptId: provHost.worker_script_id,
    resourceRefs: [],
    coreApiVersion: null,
    coreApiReleaseDigest: null,
    coreDashboardVersion: null,
    coreDashboardReleaseDigest: null,
    expectedOverlayConfigVersion: null,
    expectedStatus: inst.status,
    expectedRevocationEpoch: inst.revocation_epoch,
    expectedDesiredVersion: inst.desired_version,
    expectedObservedVersion: inst.observed_version,
    expectedObservedDigest: inst.observed_digest,
    expectedCoreReleaseVersion: liveCoreVersion ?? null,
    expectedInstanceBinding: resolveInstanceBindingSnapshot(params.coreEnv as Record<string, string | undefined>),
    quiesceOnDeploy: false,
    createdBySub: params.actorSub,
    createdBySid: params.actorSid,
    nonce: crypto.randomUUID(),
    createdAt: nowIso,
    expiresAt,
  };

  const planHash = await sha256HexString(canonicalJsonSerialize(plan));
  const envelope: OperationJournalEnvelope = {
    envelopeVersion: '1.0.0',
    plan,
    approval: null,
    approvalHash: null,
    dispatch: null,
    claim: null,
    receipt: null,
    reconciliation: null,
    steps: [
      {
        at: nowIso,
        state: 'planned',
        event: 'ATTACH_ADDRESS_PLANNED',
        detail: `Planned public address ${addrCheck.hostname} for ${slug}`,
      },
    ],
  };

  // C-7: Refuse to store a plan that cannot be approved (active lock, recovery_required, or live approved op).
  const blockingRows = (await db
    .prepare(
      `SELECT op_id, operation_type, operation_subtype, target_slug, state, steps_json
       FROM wb_operation_journal
       WHERE instance_lock_key = ?1
         AND state IN ('locked_executing', 'verifying', 'recovery_required', 'approved')
       ORDER BY created_at DESC LIMIT 20`
    )
    .bind(params.instanceLockKey)
    .all()) as { results?: OperationJournalRow[] };
  const nowMsCheck = Date.parse(nowIso);
  for (const bRow of blockingRows.results ?? []) {
    if (bRow.state === 'locked_executing' || bRow.state === 'verifying') {
      return {
        ok: false,
        status: 409,
        code: 'OPERATION_LOCK_ACTIVE',
        error: 'Another operation is currently running on this site. Wait for it to finish before setting up a public address.',
      };
    }
    if (bRow.state === 'recovery_required' && (bRow.target_slug === 'webbios-core' || bRow.target_slug === slug)) {
      const isAddrRecovery = bRow.operation_subtype === 'attach_address';
      return {
        ok: false,
        status: 409,
        code: isAddrRecovery ? 'ATTACH_ADDRESS_RECOVERY_REQUIRED' : 'APPROVAL_CONFLICT',
        error: isAddrRecovery
          ? 'A previous public address setup needs attention. Check again or Close it before starting a new request.'
          : 'A previous operation requires recovery before a new public address plan can be created.',
      };
    }
    if (bRow.state === 'approved') {
      const bEnv = parseOperationEnvelope(bRow.steps_json);
      const bPlanExp = bEnv?.plan?.expiresAt ? Date.parse(bEnv.plan.expiresAt) : NaN;
      const bAppExp = bEnv?.approval?.approvalExpiresAt ? Date.parse(bEnv.approval.approvalExpiresAt) : NaN;
      const bExpired =
        (Number.isFinite(bPlanExp) && nowMsCheck >= bPlanExp) ||
        (Number.isFinite(bAppExp) && nowMsCheck >= bAppExp);
      if (!bExpired && bEnv?.dispatch?.accepted === true) {
        return {
          ok: false,
          status: 409,
          code: 'OPERATION_LOCK_ACTIVE',
          error: 'An approved operation is already awaiting execution on this site.',
        };
      }
    }
  }

  // Atomic insert guarded against active locks or unresolved recovery_required (Core, App, or another attach_address)
  const insertRes = await db
    .prepare(
      `INSERT INTO wb_operation_journal
        (op_id, instance_lock_key, operation_type, operation_subtype, target_slug, plan_hash, state, steps_json, created_at, updated_at)
       SELECT ?1, ?2, 'update', 'attach_address', ?3, ?4, 'planned', ?5, ?6, ?6
       WHERE NOT EXISTS (
         SELECT 1 FROM wb_operation_journal
         WHERE instance_lock_key = ?2
           AND (
             state IN ('locked_executing', 'verifying')
             OR (state = 'recovery_required' AND (target_slug = 'webbios-core' OR target_slug = ?3))
           )
       )`
    )
    .bind(opId, params.instanceLockKey, slug, planHash, JSON.stringify(envelope), nowIso)
    .run();

  if (Number(insertRes.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_LOCK_ACTIVE',
      error: 'Another operation is currently running on this site. Wait for it to finish before setting up a public address.',
    };
  }

  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(opId)
    .first()) as OperationJournalRow;

  return {
    ok: true,
    row,
    envelope,
    hostname: addrCheck.hostname,
    label: addrCheck.label,
  };
}

export async function closeAttachAddressOperation(
  db: D1Database,
  params: {
    opId: string;
    slug: string;
    actorSub: string;
    actorSid: string;
    note?: string;
    executorObservation?: {
      readonly execution: 'running' | 'stopped' | 'unknown';
      readonly chainStatus?: string;
    } | null;
    executorUnreachable?: boolean;
    nowIso?: string;
  }
): Promise<
  | { ok: true; row: OperationJournalRow }
  | { ok: false; status: 404 | 409; code: string; error: string }
> {
  const row = (await db
    .prepare(
      `SELECT * FROM wb_operation_journal
       WHERE op_id = ?1 AND target_slug = ?2 AND operation_subtype = 'attach_address'
       LIMIT 1`
    )
    .bind(params.opId.trim(), params.slug.trim().toLowerCase())
    .first()) as OperationJournalRow | null;
  if (!row) {
    return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: 'Public address operation not found.' };
  }
  if (row.state === 'succeeded' || row.state === 'compensated') {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_ALREADY_FINALIZED',
      error: `Operation is already in terminal state "${row.state}".`,
    };
  }
  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope) {
    return { ok: false, status: 409, code: 'MALFORMED_OPERATION_ENVELOPE', error: 'Operation envelope is unreadable.' };
  }
  const wallNowIso = params.nowIso ?? new Date().toISOString();
  const nowMs = Date.parse(wallNowIso);

  // C-2: Never allow closing while Executor is still running or while a live claim lease has not expired without stop confirmation!
  const execRunning = params.executorObservation?.execution === 'running';
  const execStopped = params.executorObservation?.execution === 'stopped';
  if (execRunning) {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_STILL_RUNNING',
      error: 'The operation is still running in the Executor. Wait for it to finish before closing.',
    };
  }

  if (row.state === 'approved') {
    const planExpMs = Date.parse(envelope.plan.expiresAt);
    const appExpMs = envelope.approval?.approvalExpiresAt ? Date.parse(envelope.approval.approvalExpiresAt) : NaN;
    const isExpired =
      (Number.isFinite(planExpMs) && nowMs >= planExpMs) ||
      (Number.isFinite(appExpMs) && nowMs >= appExpMs);
    const dispatchAccepted = envelope.dispatch?.accepted === true;
    if (dispatchAccepted && !isExpired && !execStopped) {
      return {
        ok: false,
        status: 409,
        code: params.executorUnreachable ? 'EXECUTOR_STATUS_UNCONFIRMED' : 'OPERATION_STILL_RUNNING',
        error: 'Cannot close an approved operation until the Executor confirms it stopped or the approval window expires.',
      };
    }
  } else if (row.state === 'locked_executing' || row.state === 'verifying' || row.state === 'recovery_required') {
    const leaseExpMs = envelope.claim?.leaseExpiresAt ? Date.parse(envelope.claim.leaseExpiresAt) : NaN;
    const leaseExpired = Number.isFinite(leaseExpMs) && nowMs >= leaseExpMs;
    if (!execStopped && !leaseExpired) {
      return {
        ok: false,
        status: 409,
        code: params.executorUnreachable ? 'EXECUTOR_STATUS_UNCONFIRMED' : 'OPERATION_STILL_RUNNING',
        error: 'Cannot close an active operation while the claim lease is active and Executor stop is not confirmed.',
      };
    }
  }

  const nowIso = nextMonotonicIso(wallNowIso, row.updated_at);
  const updatedEnv: OperationJournalEnvelope = {
    ...envelope,
    interruptionFence: {
      claimId: envelope.claim?.claimId ?? `close_${row.op_id}`,
      fencedBySub: params.actorSub,
      fencedBySid: params.actorSid,
      fencedAt: nowIso,
      reason: params.note || 'Owner closed public address operation.',
      hadReceiptReservation: Boolean(envelope.receiptReservation),
    },
    reconciliation: {
      reconciledBySub: params.actorSub,
      reconciledBySid: params.actorSid,
      reconciledAt: nowIso,
      resolutionNote: params.note || 'Owner closed public address operation.',
      appResetToDisabled: false,
    },
    steps: [
      ...envelope.steps,
      {
        at: nowIso,
        state: 'compensated',
        event: 'ATTACH_ADDRESS_CLOSED_BY_OWNER',
        detail: params.note || 'Closed by owner; App remains active and unchanged.',
      },
    ],
  };

  const upd = await db
    .prepare(
      `UPDATE wb_operation_journal
       SET state = 'compensated', steps_json = ?1, updated_at = ?2
       WHERE op_id = ?3 AND updated_at = ?4 AND state NOT IN ('succeeded', 'compensated')`
    )
    .bind(JSON.stringify(updatedEnv), nowIso, row.op_id, row.updated_at)
    .run();

  if (Number(upd.meta?.changes ?? 0) !== 1) {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_STATE_CONFLICT',
      error: 'Operation state changed concurrently; refresh and try again.',
    };
  }

  const refreshed = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(row.op_id)
    .first()) as OperationJournalRow;
  return { ok: true, row: refreshed };
}

/**
 * C-2: Reconciles a stuck/lost-receipt `attach_address` operation directly from verified Executor observation
 * (`addressIntent`) when the owner presses "Check again". Never modifies `wb_local_installations` or `wb_provisioned_hosts`.
 */
export async function reconcileAttachAddressFromExecutorObservation(
  db: D1Database,
  params: {
    row: OperationJournalRow;
    observation: {
      readonly execution: 'running' | 'stopped' | 'unknown';
      readonly chainStatus: string;
      readonly addressIntent?: {
        readonly hostname: string;
        readonly state: string;
        readonly conflictKind: string | null;
        readonly failureCode: string | null;
        readonly updatedAt: string;
      } | null;
    };
    nowIso?: string;
  }
): Promise<{ readonly changed: boolean; readonly row: OperationJournalRow }> {
  const { row, observation } = params;
  if (row.state === 'succeeded' || row.state === 'compensated') {
    return { changed: false, row };
  }
  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope || envelope.plan.operationType !== 'attach_address') {
    return { changed: false, row };
  }
  if (observation.execution !== 'stopped') {
    return { changed: false, row };
  }

  const plan = envelope.plan;
  const targetHostname = (plan.publicAddressHostname || '').trim().toLowerCase();
  const targetLabel = (plan.publicAddressLabel || '').trim().toLowerCase();
  const targetWorker = (plan.targetWorkerScriptId || '').trim();
  const intent = observation.addressIntent;
  const nowIso = nextMonotonicIso(params.nowIso ?? new Date().toISOString(), row.updated_at);

  // Case 1: Executor confirmed the address is attached (`state === 'verified'`) -> finish operation as succeeded & record wb_app_public_addresses!
  if (intent && intent.state === 'verified' && intent.hostname.trim().toLowerCase() === targetHostname) {
    const addrId = `pa_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const nextEnv: OperationJournalEnvelope = {
      ...envelope,
      receipt: envelope.receipt ?? {
        kid: 'executor-observed',
        receiptNonce: `obs_${row.op_id}`,
        outcome: 'succeeded',
        sideEffectsStarted: true,
        readinessVerified: true,
        readinessCheckedAt: nowIso,
        deploymentId: null,
        receivedAt: nowIso,
        failureCode: null,
        failureMessage: 'Confirmed from Executor durable record on check again.',
        publicAddressHostname: targetHostname,
      },
      steps: [
        ...envelope.steps,
        {
          at: nowIso,
          state: 'succeeded',
          event: 'ATTACH_ADDRESS_RECONCILED_FROM_EXECUTOR',
          detail: `Confirmed ${targetHostname} attached via Executor observation.`,
        },
      ],
    };
    const batchRes = await db.batch([
      db
        .prepare(
          `INSERT INTO wb_app_public_addresses
            (id, slug, hostname, label, worker_script_id, instance_id, status, attached_at, last_op_id, last_error_code, last_error_detail, conflict_kind, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'being_prepared', ?7, ?8, NULL, NULL, NULL, ?7, ?7)
           ON CONFLICT(slug) DO UPDATE SET
            hostname = excluded.hostname,
            label = excluded.label,
            worker_script_id = excluded.worker_script_id,
            status = CASE WHEN wb_app_public_addresses.status = 'working' THEN 'working' ELSE 'being_prepared' END,
            attached_at = COALESCE(wb_app_public_addresses.attached_at, excluded.attached_at),
            last_op_id = excluded.last_op_id,
            last_error_code = NULL,
            last_error_detail = NULL,
            conflict_kind = NULL,
            updated_at = excluded.updated_at`
        )
        .bind(addrId, plan.targetSlug, targetHostname, targetLabel, targetWorker, plan.instanceId, nowIso, row.op_id),
      db
        .prepare(
          `UPDATE wb_operation_journal
           SET state = 'succeeded', steps_json = ?1, updated_at = ?2
           WHERE op_id = ?3 AND updated_at = ?4 AND state NOT IN ('succeeded', 'compensated')`
        )
        .bind(JSON.stringify(nextEnv), nowIso, row.op_id, row.updated_at),
    ]);
    if (Number(batchRes[batchRes.length - 1]?.meta?.changes ?? 0) === 1) {
      const refreshed = (await db.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`).bind(row.op_id).first()) as OperationJournalRow;
      return { changed: true, row: refreshed };
    }
    return { changed: false, row };
  }

  // Case 2: Executor refused (`state === 'refused'`) or failed (`state === 'failed'`)
  if (intent && (intent.state === 'refused' || intent.state === 'failed')) {
    const conflictKind: PublicAddressConflictKind | null =
      intent.conflictKind === 'another_app' ||
      intent.conflictKind === 'another_worker' ||
      intent.conflictKind === 'dns_record'
        ? intent.conflictKind
        : null;
    const failureCode = intent.failureCode || (intent.state === 'refused' ? 'ADDRESS_IN_USE' : 'ATTACH_ADDRESS_FAILED');
    const nextEnv: OperationJournalEnvelope = {
      ...envelope,
      receipt: envelope.receipt ?? {
        kid: 'executor-observed',
        receiptNonce: `obs_${row.op_id}`,
        outcome: 'failed',
        sideEffectsStarted: false,
        readinessVerified: false,
        readinessCheckedAt: nowIso,
        deploymentId: null,
        receivedAt: nowIso,
        failureCode,
        failureMessage: failureCode === 'ADDRESS_IN_USE' ? 'Address is already in use.' : 'Address setup failed.',
        publicAddressHostname: targetHostname,
        ...(conflictKind ? { publicAddressConflictKind: conflictKind } : {}),
      },
      steps: [
        ...envelope.steps,
        { at: nowIso, state: 'failed', event: 'ATTACH_ADDRESS_FAILED_RECONCILED', detail: failureCode },
      ],
    };
    const upd = await db
      .prepare(
        `UPDATE wb_operation_journal
         SET state = 'failed', steps_json = ?1, updated_at = ?2
         WHERE op_id = ?3 AND updated_at = ?4 AND state NOT IN ('succeeded', 'failed', 'compensated')`
      )
      .bind(JSON.stringify(nextEnv), nowIso, row.op_id, row.updated_at)
      .run();
    if (Number(upd.meta?.changes ?? 0) === 1) {
      const refreshed = (await db.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`).bind(row.op_id).first()) as OperationJournalRow;
      return { changed: true, row: refreshed };
    }
    return { changed: false, row };
  }

  // Case 3: Executor stopped before claim (`approved` with `not_found` / `stopped`) -> fail so owner can start again
  if (row.state === 'approved' && !envelope.claim) {
    const nextEnv: OperationJournalEnvelope = {
      ...envelope,
      steps: [
        ...envelope.steps,
        { at: nowIso, state: 'failed', event: 'ATTACH_ADDRESS_NEVER_STARTED', detail: observation.chainStatus },
      ],
    };
    const upd = await db
      .prepare(
        `UPDATE wb_operation_journal
         SET state = 'failed', steps_json = ?1, updated_at = ?2
         WHERE op_id = ?3 AND updated_at = ?4 AND state = 'approved'`
      )
      .bind(JSON.stringify(nextEnv), nowIso, row.op_id, row.updated_at)
      .run();
    if (Number(upd.meta?.changes ?? 0) === 1) {
      const refreshed = (await db.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`).bind(row.op_id).first()) as OperationJournalRow;
      return { changed: true, row: refreshed };
    }
  }

  // Case 4: Executor stopped mid-execution (`locked_executing` / `verifying`) -> transition to `recovery_required` (App stays active!)
  if (row.state === 'locked_executing' || row.state === 'verifying') {
    const nextEnv: OperationJournalEnvelope = {
      ...envelope,
      steps: [
        ...envelope.steps,
        {
          at: nowIso,
          state: 'recovery_required',
          event: 'ATTACH_ADDRESS_STOPPED_OBSERVED',
          detail: 'Executor stopped before confirming attachment.',
        },
      ],
    };
    const upd = await db
      .prepare(
        `UPDATE wb_operation_journal
         SET state = 'recovery_required', steps_json = ?1, updated_at = ?2
         WHERE op_id = ?3 AND updated_at = ?4 AND state IN ('locked_executing', 'verifying')`
      )
      .bind(JSON.stringify(nextEnv), nowIso, row.op_id, row.updated_at)
      .run();
    if (Number(upd.meta?.changes ?? 0) === 1) {
      const refreshed = (await db.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`).bind(row.op_id).first()) as OperationJournalRow;
      return { changed: true, row: refreshed };
    }
  }

  return { changed: false, row };
}

export const WORKING_ADDRESS_FAILURE_THRESHOLD = 3;
export const WORKING_ADDRESS_FAILURE_WINDOW_MS = 3 * 60 * 1000; // 3 minutes

export async function updateAppPublicAddressProbeResult(
  db: D1Database,
  params: {
    slug: string;
    reachable: boolean;
    reasonCode: string | null;
    checkedAt: string;
    preparationTimeoutMs?: number;
  }
): Promise<AppPublicAddressRecord | null> {
  const rec = await getAppPublicAddressRecord(db, params.slug);
  if (!rec) return null;
  const timeoutMs = params.preparationTimeoutMs ?? 30 * 60 * 1000;
  const checkedMs = Date.parse(params.checkedAt);

  let nextStatus: AppPublicAddressRecord['status'];
  let reachableAt = rec.reachable_at;
  let consecutiveFailures = Number(rec.consecutive_failures ?? 0);
  let firstFailedAt = rec.first_failed_at ?? null;
  let lastErrorCode: string | null = null;
  let lastErrorDetail: string | null = null;

  if (params.reachable) {
    nextStatus = 'working';
    reachableAt = rec.reachable_at ?? params.checkedAt;
    consecutiveFailures = 0;
    firstFailedAt = null;
  } else if (rec.reachable_at !== null) {
    // C-4: A previously working address NEVER flips to needs_attention on a single failed reading!
    // Require repeated failures (>= 3) spanning at least 3 minutes before reporting temporarily unreachable.
    consecutiveFailures += 1;
    firstFailedAt = firstFailedAt ?? params.checkedAt;
    const failStartMs = Date.parse(firstFailedAt);
    const failSpanMs = Number.isFinite(failStartMs) && Number.isFinite(checkedMs) ? checkedMs - failStartMs : 0;
    if (consecutiveFailures >= WORKING_ADDRESS_FAILURE_THRESHOLD && failSpanMs >= WORKING_ADDRESS_FAILURE_WINDOW_MS) {
      nextStatus = 'needs_attention';
      lastErrorCode = 'PUBLIC_ADDRESS_TEMPORARILY_UNREACHABLE';
      lastErrorDetail = 'Address is not reachable at the moment after repeated checks.';
    } else {
      nextStatus = 'working';
      lastErrorCode = params.reasonCode;
    }
  } else {
    const attachedMs = rec.attached_at ? Date.parse(rec.attached_at) : Date.parse(rec.created_at);
    const elapsed = Number.isFinite(attachedMs) && Number.isFinite(checkedMs) ? checkedMs - attachedMs : 0;
    if (elapsed >= timeoutMs) {
      nextStatus = 'needs_attention';
      lastErrorCode = params.reasonCode || 'PUBLIC_ADDRESS_UNREACHABLE_TIMEOUT';
      lastErrorDetail = 'Address is still not reachable over HTTPS after 30 minutes.';
    } else {
      nextStatus = 'being_prepared';
      lastErrorCode = params.reasonCode;
    }
  }

  await db
    .prepare(
      `UPDATE wb_app_public_addresses
       SET status = ?1,
           last_checked_at = ?2,
           reachable_at = ?3,
           consecutive_failures = ?4,
           first_failed_at = ?5,
           last_error_code = ?6,
           last_error_detail = ?7,
           updated_at = ?2
       WHERE slug = ?8`
    )
    .bind(
      nextStatus,
      params.checkedAt,
      reachableAt,
      consecutiveFailures,
      firstFailedAt,
      lastErrorCode,
      lastErrorDetail,
      rec.slug
    )
    .run();

  return getAppPublicAddressRecord(db, rec.slug);
}
