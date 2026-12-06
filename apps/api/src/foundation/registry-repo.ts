/**
 * Local Installation Registry, Trusted Provisioned Host Mapping & Monotonic Revocation Epoch Repository.
 *
 * Security invariants:
 * - Trusted Host Verification: wb_provisioned_hosts ONLY accepts mappings verified from BOTH
 *   a cryptographically signed Layer 2A Release Descriptor AND a cryptographically signed
 *   Operator-Approved Deployment Adapter Plan binding (slug, instanceId, originHost, workerScriptId, releaseDigest).
 *   Raw HTTP body input or Layer 1 manifest fields are never trusted.
 * - Monotonic revocation_epoch: enforced at BOTH application layer (guarded CAS update) and
 *   SQLite trigger layer (next_epoch > current_epoch, zero tombstone deletion).
 * - Non-destructive lifecycle: uninstall transitions to `uninstalled` (retaining tombstone and D1/R2 resources);
 *   reinstall preserves and increments revocation_epoch so pre-uninstall tokens can never be revived.
 * - Live Cloudflare provisioning state is NOT called or verified here (`liveProvisionVerification: 'NOT_VERIFIED'`).
 */

import {
  Es256PublicJwk,
  importEs256PublicKey,
  parseCompactJwtUnverified,
  signEs256CompactJwt,
  verifyEs256Signature,
} from './delegation-jwt';
import { verifySignedReleaseDescriptor } from './manifest-validator';

export const ADAPTER_PLAN_TYP = 'wb-adapter-plan+jwt';

export type InstallationStatus =
  | 'installed_inactive'
  | 'active'
  | 'disabled'
  | 'uninstalled'
  | 'recovery_required';

export interface OperatorAdapterPlanPayload {
  schemaVersion: '1.0.0';
  planId: string;
  slug: string;
  instanceId: string;
  originHost: string;
  workerScriptId: string;
  releaseDigest: string;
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
    workersDevDisabled: true,
    previewUrlsDisabled: true,
    approvedBy: payload.approvedBy,
    approvedAt: Number(payload.approvedAt || 0),
  };

  return { ok: true, kid: header.kid, plan };
}

/**
 * Register a trusted provisioned host mapping ONLY after verifying BOTH:
 * 1. Signed Layer 2A Release Descriptor
 * 2. Signed Operator-Approved Deployment Adapter Plan bound to exact slug, instanceId, host, worker, and digest.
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
  const verifiedDesc = descRes as { ok: true; kid: string; descriptor: import('./manifest-validator').ReleaseDescriptorPayload };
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

  await db
    .prepare(
      `INSERT INTO wb_provisioned_hosts
        (origin_host, slug, instance_id, worker_script_id, release_digest, descriptor_kid, adapter_plan_id, status, provisioned_at, revoked_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'provisioned', ?8, NULL)
       ON CONFLICT(slug) DO UPDATE SET
        origin_host = excluded.origin_host,
        instance_id = excluded.instance_id,
        worker_script_id = excluded.worker_script_id,
        release_digest = excluded.release_digest,
        descriptor_kid = excluded.descriptor_kid,
        adapter_plan_id = excluded.adapter_plan_id,
        status = 'provisioned',
        provisioned_at = excluded.provisioned_at,
        revoked_at = NULL`
    )
    .bind(
      plan.originHost,
      plan.slug,
      plan.instanceId,
      plan.workerScriptId,
      plan.releaseDigest,
      verifiedDesc.kid,
      plan.planId,
      nowIso
    )
    .run();

  const saved = (await db
    .prepare(`SELECT * FROM wb_provisioned_hosts WHERE slug = ?1 LIMIT 1`)
    .bind(plan.slug)
    .first()) as ProvisionedHostRecord;

  return {
    ok: true,
    host: saved,
    liveProvisionVerification: 'NOT_VERIFIED',
  };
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
  const existing = (await db
    .prepare(`SELECT slug, status, revocation_epoch FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(params.slug)
    .first()) as { slug: string; status: InstallationStatus; revocation_epoch: number } | null;

  if (!existing) {
    await db
      .prepare(
        `INSERT INTO wb_local_installations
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
      )
      .run();
  } else if (existing.status === 'uninstalled') {
    // Reinstall: preserve tombstone and strictly increment revocation_epoch so pre-uninstall tokens remain invalid
    const nextEpoch = existing.revocation_epoch + 1;
    await db
      .prepare(
        `UPDATE wb_local_installations
         SET release_id = ?1,
             desired_version = ?2,
             desired_digest = ?3,
             status = 'installed_inactive',
             revocation_epoch = ?4,
             manifest_json = ?5,
             routes_allowlist_json = ?6,
             dependencies_json = ?7,
             asset_integrity_json = ?8,
             updated_at = ?9
         WHERE slug = ?10 AND revocation_epoch = ?11 AND revocation_epoch < ?4`
      )
      .bind(
        params.releaseId,
        params.version,
        params.digest,
        nextEpoch,
        params.manifestJson,
        params.routesAllowlistJson,
        params.dependenciesJson,
        params.assetIntegrityJson,
        nowIso,
        params.slug,
        existing.revocation_epoch
      )
      .run();
  } else {
    // Stage update on active/disabled/installed_inactive WITHOUT touching revocation_epoch
    await db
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
         WHERE slug = ?9`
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
      )
      .run();
  }

  return (await db
    .prepare(`SELECT * FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(params.slug)
    .first()) as LocalInstallationRecord;
}

export async function activateLocalInstallation(
  db: D1Database,
  params: { slug: string; observedVersion: string; observedDigest: string; nowIso?: string }
): Promise<{ ok: true; record: LocalInstallationRecord } | { ok: false; error: string }> {
  const nowIso = params.nowIso ?? new Date().toISOString();
  const res = await db
    .prepare(
      `UPDATE wb_local_installations
       SET status = 'active',
           observed_version = ?1,
           observed_digest = ?2,
           last_readiness_at = ?3,
           updated_at = ?3
       WHERE slug = ?4 AND desired_digest = ?2`
    )
    .bind(params.observedVersion, params.observedDigest, nowIso, params.slug)
    .run();

  if (!res.meta?.changes) {
    return { ok: false, error: 'Installation not found or observed digest does not match desired digest' };
  }
  const record = (await db
    .prepare(`SELECT * FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(params.slug)
    .first()) as LocalInstallationRecord;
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
  const res = await db
    .prepare(
      `UPDATE wb_local_installations
       SET revocation_epoch = ?1, updated_at = ?2
       WHERE slug = ?3 AND revocation_epoch = ?4 AND revocation_epoch < ?1`
    )
    .bind(params.nextEpoch, nowIso, params.slug, params.expectedCurrentEpoch)
    .run();

  if (!res.meta?.changes) {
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

  if (!res.meta?.changes) {
    return { ok: false, error: `Installation not found or cannot be disabled: ${slug}` };
  }
  const row = (await db
    .prepare(`SELECT revocation_epoch FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(slug)
    .first()) as { revocation_epoch: number };
  return { ok: true, revocationEpoch: row.revocation_epoch };
}

/**
 * Non-destructive uninstall: preserves installation tombstone (never DELETEs row),
 * increments revocation_epoch, revokes active host routing, and marks resources as `retained`.
 */
export async function uninstallLocalInstallationRetainData(
  db: D1Database,
  slug: string,
  nowIso: string = new Date().toISOString()
): Promise<{ ok: true; revocationEpoch: number; dataRetained: true } | { ok: false; error: string }> {
  const existing = (await db
    .prepare(`SELECT slug FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(slug)
    .first()) as { slug: string } | null;

  if (!existing) {
    return { ok: false, error: `Installation not found: ${slug}` };
  }

  await db.batch([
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
         SET status = 'revoked', revoked_at = ?1
         WHERE slug = ?2 AND status = 'provisioned'`
      )
      .bind(nowIso, slug),
    db
      .prepare(
        `UPDATE wb_local_resources
         SET status = 'retained', updated_at = ?1
         WHERE slug = ?2 AND status = 'active'`
      )
      .bind(nowIso, slug),
  ]);

  const row = (await db
    .prepare(`SELECT revocation_epoch FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(slug)
    .first()) as { revocation_epoch: number };

  return { ok: true, revocationEpoch: row.revocation_epoch, dataRetained: true };
}

/**
 * Single-query active target lookup (joins installation + trusted provisioned host) for minimal D1 CPU overhead.
 */
export async function resolveActiveRouteTarget(
  db: D1Database,
  slug: string
): Promise<{
  slug: string;
  originHost: string;
  instanceId: string;
  workerScriptId: string;
  observedVersion: string | null;
  revocationEpoch: number;
  routesAllowlistJson: string;
  dependenciesJson: string;
} | null> {
  if (!SLUG_RE.test(slug)) return null;
  const row = (await db
    .prepare(
      `SELECT
         i.slug AS slug,
         h.origin_host AS originHost,
         h.instance_id AS instanceId,
         h.worker_script_id AS workerScriptId,
         i.observed_version AS observedVersion,
         i.revocation_epoch AS revocationEpoch,
         i.routes_allowlist_json AS routesAllowlistJson,
         i.dependencies_json AS dependenciesJson
       FROM wb_local_installations i
       INNER JOIN wb_provisioned_hosts h ON h.slug = i.slug
       WHERE i.slug = ?1
         AND i.status = 'active'
         AND h.status = 'provisioned'
       LIMIT 1`
    )
    .bind(slug)
    .first()) as {
    slug: string;
    originHost: string;
    instanceId: string;
    workerScriptId: string;
    observedVersion: string | null;
    revocationEpoch: number;
    routesAllowlistJson: string;
    dependenciesJson: string;
  } | null;

  return row ?? null;
}
