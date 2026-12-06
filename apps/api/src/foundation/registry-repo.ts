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
  signEs256CompactJwt,
  verifyEs256Signature,
} from './delegation-jwt';
import { ReleaseDescriptorPayload, verifySignedReleaseDescriptor } from './manifest-validator';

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
