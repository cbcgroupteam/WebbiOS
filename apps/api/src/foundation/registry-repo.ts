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
  isValidCanonicalReleaseSlug,
  satisfiesSemVerRange,
  verifySignedReleaseDescriptor,
} from './manifest-validator';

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

export function isValidProvisionedOriginHost(
  host: string,
  allowedZoneSuffix?: string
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
  if (normalized.endsWith('.workers.dev') || normalized.endsWith('.pages.dev')) {
    return { ok: false, error: 'originHost must be a provisioned Custom Domain, never workers.dev or pages.dev' };
  }
  if (!DNS_HOSTNAME_RE.test(normalized)) {
    return { ok: false, error: `Invalid DNS hostname format: "${normalized}"` };
  }
  if (allowedZoneSuffix) {
    const suffix = allowedZoneSuffix.trim().toLowerCase().replace(/^\.+/, '');
    if (!normalized.endsWith(`.${suffix}`)) {
      return { ok: false, error: `originHost "${normalized}" is outside allowed instance zone ".${suffix}"` };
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
         i.dependencies_json AS dependenciesJson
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

export interface ImmutableOperationPlanPayload {
  schemaVersion: '1.0.0';
  opId: string;
  instanceId: string;
  instanceLockKey: string;
  operationType: Exclude<JournalOperationType, 'rollback'>;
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
  resourceRefs: Array<{ logicalName: string; resourceType: 'd1' | 'r2' | 'kv'; physicalRef: string }>;
  coreApiVersion: string | null;
  coreApiReleaseDigest: string | null;
  coreDashboardVersion: string | null;
  coreDashboardReleaseDigest: string | null;
  expectedOverlayConfigVersion: number | null;
  expectedStatus: string | null;
  expectedRevocationEpoch: number | null;
  expectedObservedVersion: string | null;
  expectedObservedDigest: string | null;
  quiesceOnDeploy: boolean;
  createdBySub: string;
  createdBySid: string;
  nonce: string;
  createdAt: string;
  expiresAt: string;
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
}

export interface OperationDispatchRecord {
  dispatchedAt: string;
  accepted: boolean;
  httpStatus: number | null;
  externalRef: string | null;
  note: string;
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
  signedAdapterPlanJwt?: string | null;
  failureCode?: string | null;
  failureMessage?: string | null;
  iat: number;
  exp: number;
}

export interface OperationStepLog {
  at: string;
  state: JournalOperationState;
  event: string;
  detail?: string;
}

export interface OperationJournalEnvelope {
  envelopeVersion: '1.0.0';
  plan: ImmutableOperationPlanPayload;
  approval: OperationApprovalPayload | null;
  approvalHash: string | null;
  dispatch: OperationDispatchRecord | null;
  claim: OperationClaimPayload | null;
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
  } | null;
  reconciliation: {
    reconciledBySub: string;
    reconciledBySid: string;
    reconciledAt: string;
    resolutionNote: string;
    appResetToDisabled: boolean;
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
  versionState: 'aligned' | 'intermediate_mismatch' | 'unverified_local';
  lastDeploymentId: string | null;
  lastOpId: string | null;
  observedAt: string | null;
  source: 'receipt_verified' | 'env_metadata' | 'unverified';
}

const MAX_RECEIPT_LIFETIME_SEC = 600;
const RECEIPT_CLOCK_SKEW_SEC = 5;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,127}$/;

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
  instanceLockKey: string
): Promise<{ blocked: boolean; opId?: string; state?: JournalOperationState }> {
  const row = (await db
    .prepare(
      `SELECT op_id, state FROM wb_operation_journal
       WHERE instance_lock_key = ?1 AND state IN ('locked_executing', 'verifying', 'recovery_required')
       ORDER BY updated_at DESC LIMIT 1`
    )
    .bind(instanceLockKey)
    .first()) as { op_id: string; state: JournalOperationState } | null;
  if (!row) return { blocked: false };
  return { blocked: true, opId: row.op_id, state: row.state };
}

export async function disableLocalInstallationGuarded(
  db: D1Database,
  params: { slug: string; instanceLockKey: string; nowIso?: string }
): Promise<
  | { ok: true; revocationEpoch: number }
  | { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string; dependents?: string[] }
> {
  if (!SLUG_RE.test(params.slug)) {
    return { ok: false, status: 400, code: 'INVALID_SLUG', error: `Invalid app slug: ${params.slug}` };
  }
  const lockCheck = await hasBlockingOperation(db, params.instanceLockKey);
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
  const res = await disableLocalInstallation(db, params.slug, params.nowIso ?? new Date().toISOString());
  if (!res.ok) {
    const err = res as { ok: false; error: string };
    return { ok: false, status: 404, code: 'DISABLE_FAILED', error: err.error };
  }
  return res;
}

export async function uninstallLocalInstallationGuarded(
  db: D1Database,
  params: { slug: string; instanceLockKey: string; nowIso?: string }
): Promise<
  | { ok: true; revocationEpoch: number; dataRetained: true }
  | { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string; dependents?: string[] }
> {
  if (!SLUG_RE.test(params.slug)) {
    return { ok: false, status: 400, code: 'INVALID_SLUG', error: `Invalid app slug: ${params.slug}` };
  }
  const lockCheck = await hasBlockingOperation(db, params.instanceLockKey);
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
  const res = await uninstallLocalInstallationRetainData(db, params.slug, params.nowIso ?? new Date().toISOString());
  if (!res.ok) {
    const err = res as { ok: false; error: string };
    return { ok: false, status: 404, code: 'UNINSTALL_FAILED', error: err.error };
  }
  return res;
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
               AND j.state IN ('locked_executing', 'verifying', 'recovery_required')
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
    const lockCheck = await hasBlockingOperation(db, params.instanceLockKey);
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
  await db
    .prepare(
      `INSERT INTO wb_local_resources (id, slug, logical_name, resource_type, physical_ref, retention_policy, status, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'retain', 'active', ?6, ?6)
       ON CONFLICT(slug, logical_name, resource_type) DO UPDATE
       SET physical_ref = excluded.physical_ref,
           status = 'active',
           updated_at = excluded.updated_at
       WHERE wb_local_resources.status != 'purged'`
    )
    .bind(params.id, params.slug, params.logicalName, params.resourceType, params.physicalRef, nowIso)
    .run();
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
             AND state IN ('locked_executing', 'verifying', 'recovery_required')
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
      const blocking = await hasBlockingOperation(db, plan.instanceLockKey);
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
    expectedPlanHash?: string;
    approvedBySub: string;
    approvedBySid: string;
    approvalNonce: string;
    approvalTtlSeconds?: number;
    nowIso?: string;
  }
): Promise<
  | { ok: true; row: OperationJournalRow; envelope: OperationJournalEnvelope }
  | { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string }
> {
  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(params.opId)
    .first()) as OperationJournalRow | null;
  if (!row) {
    return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: `Operation not found: ${params.opId}` };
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
  if (envelope.plan.instanceId !== params.expectedInstanceId) {
    return { ok: false, status: 409, code: 'INSTANCE_MISMATCH', error: 'Operation does not belong to this instance' };
  }
  const recomputedPlanHash = await sha256HexString(canonicalJsonSerialize(envelope.plan));
  if (recomputedPlanHash !== row.plan_hash) {
    return { ok: false, status: 409, code: 'PLAN_HASH_TAMPERED', error: 'Stored operation plan failed integrity hash check' };
  }
  if (params.expectedPlanHash && params.expectedPlanHash !== row.plan_hash) {
    return { ok: false, status: 409, code: 'PLAN_HASH_MISMATCH', error: 'Provided expectedPlanHash does not match stored plan' };
  }

  const nowIso = nextMonotonicIso(params.nowIso ?? new Date().toISOString(), row.updated_at);
  if (Date.parse(nowIso) >= Date.parse(envelope.plan.expiresAt)) {
    return { ok: false, status: 409, code: 'PLAN_EXPIRED', error: 'Operation plan has expired and cannot be approved' };
  }

  const ttlSec = Math.max(60, Math.min(3600, Math.floor(params.approvalTtlSeconds ?? 900)));
  const approval: OperationApprovalPayload = {
    expectedPlanHash: row.plan_hash,
    approvedBySub: params.approvedBySub,
    approvedBySid: params.approvedBySid,
    approvedAt: nowIso,
    approvalNonce: params.approvalNonce,
    approvalExpiresAt: new Date(Date.parse(nowIso) + ttlSec * 1000).toISOString(),
  };
  const approvalHash = await sha256HexString(canonicalJsonSerialize({ planHash: row.plan_hash, approval }));
  const nextEnvelope: OperationJournalEnvelope = {
    ...envelope,
    approval,
    approvalHash,
    steps: [...envelope.steps, { at: nowIso, state: 'approved', event: 'PLAN_APPROVED' }],
  };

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
         AND NOT EXISTS (
           SELECT 1 FROM wb_operation_journal j
           WHERE j.instance_lock_key = wb_operation_journal.instance_lock_key
             AND j.state IN ('locked_executing', 'verifying', 'recovery_required')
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
    try {
      const refHeader = res.headers.get('x-dispatch-id') || res.headers.get('x-request-id');
      if (refHeader && SAFE_ID_RE.test(refHeader.trim())) {
        externalRef = refHeader.trim();
      }
      await res.body?.cancel();
    } catch {
      // ignore
    }
    return {
      dispatchedAt: params.nowIso,
      accepted,
      httpStatus: res.status,
      externalRef,
      note: accepted
        ? 'Dispatch request accepted by external endpoint (NOT deployment completion; awaiting signed claim and receipt).'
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
  const nextEnvelope: OperationJournalEnvelope = {
    ...envelope,
    dispatch: params.dispatch,
    steps: [
      ...envelope.steps,
      {
        at: nowIso,
        state: 'approved',
        event: params.dispatch.accepted ? 'DISPATCH_ACCEPTED_PENDING_CLAIM' : 'DISPATCH_NOT_SENT_OR_REJECTED',
      },
    ],
  };
  await db
    .prepare(
      `UPDATE wb_operation_journal
       SET steps_json = ?1, updated_at = ?2
       WHERE op_id = ?3 AND state = 'approved' AND plan_hash = ?4 AND updated_at = ?5`
    )
    .bind(JSON.stringify(nextEnvelope), nowIso, row.op_id, row.plan_hash, row.updated_at)
    .run();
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
    nowIso?: string;
  }
): Promise<
  | { ok: true; row: OperationJournalRow; envelope: OperationJournalEnvelope }
  | { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string }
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
  if (envelope.plan.instanceId !== params.expectedInstanceId) {
    return { ok: false, status: 409, code: 'INSTANCE_MISMATCH', error: 'Operation belongs to a different instance' };
  }
  const recomputedPlanHash = await sha256HexString(canonicalJsonSerialize(envelope.plan));
  const recomputedApprovalHash = await sha256HexString(
    canonicalJsonSerialize({ planHash: recomputedPlanHash, approval: envelope.approval })
  );
  if (recomputedPlanHash !== row.plan_hash || recomputedApprovalHash !== envelope.approvalHash) {
    return { ok: false, status: 409, code: 'PLAN_OR_APPROVAL_TAMPERED', error: 'Plan or approval digest verification failed' };
  }
  if (params.expectedPlanHash !== row.plan_hash) {
    return { ok: false, status: 409, code: 'PLAN_HASH_MISMATCH', error: 'Claim planHash does not match approved plan' };
  }

  const nowIso = nextMonotonicIso(params.nowIso ?? new Date().toISOString(), row.updated_at);
  if (Date.parse(nowIso) >= Date.parse(envelope.approval.approvalExpiresAt)) {
    return { ok: false, status: 409, code: 'APPROVAL_EXPIRED', error: 'Operation approval has expired' };
  }

  const claim: OperationClaimPayload = {
    claimId: params.claimId,
    claimedBy: params.claimedBy,
    claimedAt: nowIso,
    claimNonce: params.claimNonce,
  };
  const nextEnvelope: OperationJournalEnvelope = {
    ...envelope,
    claim,
    steps: [
      ...envelope.steps,
      {
        at: nowIso,
        state: 'locked_executing',
        event: envelope.plan.quiesceOnDeploy ? 'PLAN_CLAIMED_AND_APP_QUIESCED' : 'PLAN_CLAIMED',
      },
    ],
  };

  try {
    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          `UPDATE wb_operation_journal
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
                 AND j.state IN ('locked_executing', 'verifying', 'recovery_required')
             )`
        )
        .bind(JSON.stringify(nextEnvelope), nowIso, row.op_id, row.plan_hash, row.updated_at),
    ];

    if (envelope.plan.artifactType === 'app' && envelope.plan.quiesceOnDeploy) {
      statements.push(
        db
          .prepare(
            `UPDATE wb_local_installations
             SET status = 'disabled',
                 revocation_epoch = revocation_epoch + 1,
                 updated_at = ?1
             WHERE slug = ?2
               AND status = 'active'
               AND EXISTS (
                 SELECT 1 FROM wb_operation_journal j
                 WHERE j.op_id = ?3 AND j.state = 'locked_executing' AND j.updated_at = ?1
               )`
          )
          .bind(nowIso, envelope.plan.targetSlug, row.op_id)
      );
    }

    const batchRes = await db.batch(statements);
    if (Number(batchRes[0]?.meta?.changes ?? 0) !== 1) {
      return {
        ok: false,
        status: 409,
        code: 'CLAIM_LOCK_CONFLICT',
        error: 'Operation already claimed, another operation holds the instance lock, or instance requires recovery',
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
  return { ok: true, row: updated, envelope: nextEnvelope };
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
       WHERE op_id = ?3 AND state = 'locked_executing' AND plan_hash = ?4 AND updated_at = ?5`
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
  const cryptoKey = await importEs256PublicKey(pubJwk);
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

async function persistObservedCoreState(db: D1Database, record: ObservedCoreRuntimeRecord, nowIso: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO wb_settings (key, value, group_name, created_at, updated_at)
       VALUES (?1, ?2, 'system', ?3, ?3)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(OBSERVED_CORE_SETTING_KEY, JSON.stringify(record), nowIso)
    .run();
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
  try {
    const row = (await db
      .prepare(`SELECT value FROM wb_settings WHERE key = ?1 LIMIT 1`)
      .bind(OBSERVED_CORE_SETTING_KEY)
      .first()) as { value: string } | null;
    if (row && typeof row.value === 'string' && row.value.trim()) {
      const parsed = JSON.parse(row.value) as ObservedCoreRuntimeRecord;
      if (parsed && typeof parsed === 'object') {
        const envApiVer = env.CORE_API_VERSION?.trim() || null;
        const envApiDig = env.CORE_API_RELEASE_DIGEST?.trim() || null;
        // Detect live mismatch between running Worker env digest and last committed receipt
        const apiMismatch = Boolean(envApiDig && parsed.apiReleaseDigest && envApiDig !== parsed.apiReleaseDigest);
        return {
          ...parsed,
          apiVersion: envApiVer || parsed.apiVersion,
          apiReleaseDigest: envApiDig || parsed.apiReleaseDigest,
          sdkCompatVersion: env.CORE_SDK_COMPAT_VERSION?.trim() || parsed.sdkCompatVersion,
          versionState: apiMismatch ? 'intermediate_mismatch' : parsed.versionState,
        };
      }
    }
  } catch {
    // Fall through honestly to env metadata / unverified
  }

  const coreReleaseVersion = env.CORE_RELEASE_VERSION?.trim() || null;
  const apiVersion = env.CORE_API_VERSION?.trim() || null;
  const apiReleaseDigest = env.CORE_API_RELEASE_DIGEST?.trim() || null;
  const dashboardVersion = env.CORE_DASHBOARD_VERSION?.trim() || null;
  const dashboardReleaseDigest = env.CORE_DASHBOARD_RELEASE_DIGEST?.trim() || null;
  const sdkCompatVersion = env.CORE_SDK_COMPAT_VERSION?.trim() || null;
  const parsedOverlayVer = env.CORE_OVERLAY_CONFIG_VERSION ? Number.parseInt(env.CORE_OVERLAY_CONFIG_VERSION, 10) : NaN;
  const overlayConfigVersion = Number.isInteger(parsedOverlayVer) && parsedOverlayVer >= 1 ? parsedOverlayVer : null;
  const overlayDigest = env.CORE_OVERLAY_DIGEST?.trim() || null;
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
    versionState: hasAny ? 'aligned' : 'unverified_local',
    lastDeploymentId: null,
    lastOpId: null,
    observedAt: null,
    source: hasAny ? 'env_metadata' : 'unverified',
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
    resolvePublisherKey: (kid: string) => Promise<Es256PublicJwk | null>;
    resolveAdapterKey: (kid: string) => Promise<Es256PublicJwk | null>;
    nowIso?: string;
  }
): Promise<
  | { ok: true; finalState: 'succeeded' | 'failed' | 'recovery_required'; row: OperationJournalRow; detail?: string }
  | { ok: false; status: 400 | 401 | 404 | 409; code: string; error: string }
> {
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
  const { kid, receipt } = verified;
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
  if (row.state !== 'locked_executing' && row.state !== 'verifying') {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE',
      error: `Operation "${params.opId}" is already in state "${row.state}" and rejects further receipts`,
    };
  }
  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope || !envelope.claim || envelope.receipt !== null) {
    return {
      ok: false,
      status: 409,
      code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE',
      error: 'Operation has no active claim or receipt was already committed',
    };
  }
  if (envelope.plan.instanceId !== params.expectedInstanceId || row.plan_hash !== receipt.planHash) {
    return { ok: false, status: 409, code: 'RECEIPT_PLAN_MISMATCH', error: 'Receipt does not match stored plan hash/instance' };
  }
  if (envelope.claim.claimId !== receipt.claimId) {
    return { ok: false, status: 409, code: 'RECEIPT_CLAIM_MISMATCH', error: 'Receipt claimId does not match active claim' };
  }

  const nowIso = nextMonotonicIso(params.nowIso ?? new Date().toISOString(), row.updated_at);
  let finalState: 'succeeded' | 'failed' | 'recovery_required' = 'failed';
  let detail = '';

  const finalizeJournal = async (
    targetState: 'succeeded' | 'failed' | 'recovery_required',
    event: string,
    note: string
  ) => {
    const nextEnvelope: OperationJournalEnvelope = {
      ...envelope,
      receipt: {
        kid,
        receiptNonce: receipt.receiptNonce,
        outcome: receipt.outcome,
        sideEffectsStarted: receipt.sideEffectsStarted,
        readinessVerified: receipt.readinessVerified,
        readinessCheckedAt: receipt.readinessCheckedAt ?? null,
        deploymentId: receipt.deploymentId ?? null,
        receivedAt: nowIso,
        failureCode: receipt.failureCode ?? null,
        failureMessage: receipt.failureMessage ?? (note || null),
      },
      steps: [...envelope.steps, { at: nowIso, state: targetState, event, detail: note }],
    };
    const updateRes = await db
      .prepare(
        `UPDATE wb_operation_journal
         SET state = ?1, steps_json = ?2, updated_at = ?3
         WHERE op_id = ?4
           AND state IN ('locked_executing', 'verifying')
           AND plan_hash = ?5
           AND updated_at = ?6`
      )
      .bind(targetState, JSON.stringify(nextEnvelope), nowIso, row.op_id, row.plan_hash, row.updated_at)
      .run();
    if (Number(updateRes.meta?.changes ?? 0) !== 1) {
      return null;
    }
    return (await db
      .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
      .bind(row.op_id)
      .first()) as OperationJournalRow;
  };

  // Reserve single-winner journal slot at `verifying` when claiming from `locked_executing` before mutating installation rows
  if (receipt.outcome !== 'succeeded' || !receipt.readinessVerified) {
    finalState = receipt.sideEffectsStarted ? 'recovery_required' : 'failed';
    detail =
      receipt.failureMessage ||
      (!receipt.readinessVerified
        ? 'Readiness check was not verified; activation blocked fail-closed.'
        : 'Executor reported failure.');
    if (finalState === 'recovery_required' && envelope.plan.artifactType === 'app') {
      await markInstallationRecoveryRequired(db, envelope.plan.targetSlug, nowIso);
    }
    if (finalState === 'recovery_required' && envelope.plan.artifactType === 'core') {
      await persistObservedCoreState(
        db,
        {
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
          observedAt: nowIso,
          source: 'receipt_verified',
        },
        nowIso
      );
    }
    const updated = await finalizeJournal(
      finalState,
      finalState === 'recovery_required' ? 'PARTIAL_FAILURE_RECOVERY_REQUIRED' : 'FAILED_BEFORE_SIDE_EFFECTS',
      detail
    );
    if (!updated) {
      return { ok: false, status: 409, code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE', error: 'Concurrent receipt commit detected' };
    }
    return { ok: true, finalState, row: updated, detail };
  }

  // `receipt.outcome === 'succeeded' && receipt.readinessVerified === true`
  const plan = envelope.plan;
  if (plan.artifactType === 'app') {
    if (receipt.observedAppVersion !== plan.targetVersion || receipt.observedAppDigest !== plan.targetDigest) {
      await markInstallationRecoveryRequired(db, plan.targetSlug, nowIso);
      const updated = await finalizeJournal(
        'recovery_required',
        'OBSERVED_RELEASE_MISMATCH',
        'Observed app version/digest does not match approved plan; marked recovery_required.'
      );
      if (!updated) {
        return { ok: false, status: 409, code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE', error: 'Concurrent receipt commit detected' };
      }
      return { ok: true, finalState: 'recovery_required', row: updated, detail: 'Observed app release mismatch' };
    }

    const descCheck = await verifySignedReleaseDescriptor({
      descriptorJwt: plan.descriptorJwt,
      resolvePublisherKey: params.resolvePublisherKey,
    });
    if (!descCheck.ok || descCheck.descriptor.slug !== plan.targetSlug || descCheck.descriptor.bundleSha256 !== plan.targetDigest) {
      await markInstallationRecoveryRequired(db, plan.targetSlug, nowIso);
      const updated = await finalizeJournal(
        'recovery_required',
        'DESCRIPTOR_REVERIFICATION_FAILED',
        'Signed release descriptor re-verification failed prior to activation.'
      );
      if (!updated) {
        return { ok: false, status: 409, code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE', error: 'Concurrent receipt commit detected' };
      }
      return { ok: true, finalState: 'recovery_required', row: updated, detail: 'Descriptor re-verification failed' };
    }

    try {
      const staged = await createOrStageLocalInstallation(db, {
        slug: plan.targetSlug,
        releaseId: plan.targetReleaseId,
        version: plan.targetVersion,
        digest: plan.targetDigest,
        manifestJson: plan.manifestJson || '{}',
        routesAllowlistJson: plan.routesAllowlistJson || '{"public":[],"admin":[]}',
        dependenciesJson: plan.dependenciesJson || '{"required":[],"optional":[]}',
        assetIntegrityJson: plan.assetIntegrityJson || '{}',
        nowIso,
      });

      if (receipt.signedAdapterPlanJwt) {
        const hostReg = await registerTrustedProvisionedHost(db, {
          signedDescriptorJwt: plan.descriptorJwt,
          signedAdapterPlanJwt: receipt.signedAdapterPlanJwt,
          expectedInstanceId: params.expectedInstanceId,
          allowedZoneSuffix: params.allowedZoneSuffix,
          resolvePublisherKey: params.resolvePublisherKey,
          resolveAdapterKey: params.resolveAdapterKey,
          nowIso,
        });
        if (!hostReg.ok) {
          const hostErr = (hostReg as { ok: false; error: string }).error;
          await markInstallationRecoveryRequired(db, plan.targetSlug, nowIso);
          const updated = await finalizeJournal('recovery_required', 'HOST_REGISTRATION_FAILED', hostErr);
          if (!updated) {
            return { ok: false, status: 409, code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE', error: 'Concurrent receipt commit detected' };
          }
          return { ok: true, finalState: 'recovery_required', row: updated, detail: hostErr };
        }
      }

      const actRes = await activateLocalInstallation(db, {
        slug: plan.targetSlug,
        expectedInstanceId: params.expectedInstanceId,
        observedVersion: receipt.observedAppVersion,
        observedDigest: receipt.observedAppDigest,
        expectedRevocationEpoch: staged.revocation_epoch,
        nowIso,
      });
      if (!actRes.ok) {
        const actErr = (actRes as { ok: false; error: string }).error;
        await markInstallationRecoveryRequired(db, plan.targetSlug, nowIso);
        const updated = await finalizeJournal('recovery_required', 'ACTIVATION_FAILED', actErr);
        if (!updated) {
          return { ok: false, status: 409, code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE', error: 'Concurrent receipt commit detected' };
        }
        return { ok: true, finalState: 'recovery_required', row: updated, detail: actErr };
      }

      for (const resRef of plan.resourceRefs) {
        await upsertLocalResource(db, {
          id: `${plan.targetSlug}:${resRef.resourceType}:${resRef.logicalName}`,
          slug: plan.targetSlug,
          logicalName: resRef.logicalName,
          resourceType: resRef.resourceType,
          physicalRef: resRef.physicalRef,
          nowIso,
        });
      }
      // Reactivate any previously retained resources on reinstall
      await db
        .prepare(
          `UPDATE wb_local_resources SET status = 'active', updated_at = ?1 WHERE slug = ?2 AND status = 'retained'`
        )
        .bind(nowIso, plan.targetSlug)
        .run();

      const updated = await finalizeJournal('succeeded', 'APP_ACTIVATED_VERIFIED', 'App observed release verified and activated.');
      if (!updated) {
        return { ok: false, status: 409, code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE', error: 'Concurrent receipt commit detected' };
      }
      return { ok: true, finalState: 'succeeded', row: updated };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Activation error';
      await markInstallationRecoveryRequired(db, plan.targetSlug, nowIso);
      const updated = await finalizeJournal('recovery_required', 'ACTIVATION_EXCEPTION', msg);
      if (!updated) {
        return { ok: false, status: 409, code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE', error: 'Concurrent receipt commit detected' };
      }
      return { ok: true, finalState: 'recovery_required', row: updated, detail: msg };
    }
  }

  // Core update receipt: verify API release identity, Dashboard release identity, and optional overlay binding separately (R2-IR-01)
  const apiVerMismatch = Boolean(plan.coreApiVersion && receipt.observedApiVersion !== plan.coreApiVersion);
  const apiDigMismatch = Boolean(plan.coreApiReleaseDigest && receipt.observedApiDigest !== plan.coreApiReleaseDigest);
  const dashVerMismatch = Boolean(plan.coreDashboardVersion && receipt.observedDashboardVersion !== plan.coreDashboardVersion);
  const dashDigMismatch = Boolean(plan.coreDashboardReleaseDigest && receipt.observedDashboardDigest !== plan.coreDashboardReleaseDigest);
  const coreVerMismatch = receipt.observedCoreReleaseVersion !== plan.targetVersion;
  const overlayVerMismatch = Boolean(
    plan.expectedOverlayConfigVersion !== null &&
      receipt.overlayConfigVersion !== plan.expectedOverlayConfigVersion
  );
  const overlayDigestInvalid = Boolean(receipt.overlayDigest && !SHA256_HEX_RE.test(receipt.overlayDigest));

  const hasMismatch =
    coreVerMismatch || apiVerMismatch || apiDigMismatch || dashVerMismatch || dashDigMismatch || overlayVerMismatch || overlayDigestInvalid;

  await persistObservedCoreState(
    db,
    {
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
      observedAt: nowIso,
      source: 'receipt_verified',
    },
    nowIso
  );

  if (hasMismatch) {
    const mismatchNote =
      'Intermediate version or overlay mismatch between Core API, Dashboard, and approved plan (two-service deployment is not atomic); marked recovery_required.';
    const updated = await finalizeJournal('recovery_required', 'CORE_INTERMEDIATE_MISMATCH', mismatchNote);
    if (!updated) {
      return { ok: false, status: 409, code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE', error: 'Concurrent receipt commit detected' };
    }
    return { ok: true, finalState: 'recovery_required', row: updated, detail: mismatchNote };
  }

  const updated = await finalizeJournal('succeeded', 'CORE_UPDATE_VERIFIED', 'Core API, Dashboard, and overlay observed state verified.');
  if (!updated) {
    return { ok: false, status: 409, code: 'OPERATION_RECEIPT_REPLAY_OR_INVALID_STATE', error: 'Concurrent receipt commit detected' };
  }
  return { ok: true, finalState: 'succeeded', row: updated };
}

/**
 * Explicit human-operator reconciliation exiting `recovery_required` -> `failed` (audit-recorded).
 * Never transitions an installation directly to `active`; optionally resets app status from
 * `recovery_required` to `disabled` so the operator can inspect before re-planning or enabling.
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
    nowIso?: string;
  }
): Promise<
  | { ok: true; row: OperationJournalRow }
  | { ok: false; status: 400 | 404 | 409; code: string; error: string }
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
  if (!envelope || envelope.plan.instanceId !== params.expectedInstanceId) {
    return { ok: false, status: 409, code: 'INSTANCE_MISMATCH', error: 'Operation does not belong to this instance' };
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

export function sanitizeOperationForAdmin(row: OperationJournalRow) {
  const envelope = parseOperationEnvelope(row.steps_json);
  return {
    opId: row.op_id,
    instanceLockKey: row.instance_lock_key,
    operationType: row.operation_type,
    targetSlug: row.target_slug,
    planHash: row.plan_hash,
    state: row.state,
    artifactType: envelope?.plan.artifactType ?? null,
    targetVersion: envelope?.plan.targetVersion ?? null,
    targetDigest: envelope?.plan.targetDigest ?? null,
    targetOriginHost: envelope?.plan.targetOriginHost ?? null,
    createdBySub: envelope?.plan.createdBySub ?? null,
    expiresAt: envelope?.plan.expiresAt ?? null,
    approvedBySub: envelope?.approval?.approvedBySub ?? null,
    approvedAt: envelope?.approval?.approvedAt ?? null,
    approvalExpiresAt: envelope?.approval?.approvalExpiresAt ?? null,
    dispatch: envelope?.dispatch ?? null,
    claimedAt: envelope?.claim?.claimedAt ?? null,
    receipt: envelope?.receipt ?? null,
    reconciliation: envelope?.reconciliation ?? null,
    steps: envelope?.steps ?? [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
