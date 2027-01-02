import { Hono } from 'hono';
import { ulid } from 'ulid';
import { Env } from '../../bindings';
import { authMiddleware } from '../../middlewares/auth';
import { checkPermission } from '../../middlewares/rbac';
import { createBodyLimitMiddleware } from '../../middlewares/body-limit';
import { sha256HexString } from '../../foundation/delegation-jwt';
import {
  ReleaseDescriptorPayload,
  compareSemVer,
  satisfiesSemVerRange,
  verifySignedReleaseDescriptor,
} from '../../foundation/manifest-validator';
import {
  DEFAULT_CORE_RELEASE_SLUG,
  OperationJournalRow,
  RestoreObservedCoreEvidence,
  SanitizedMaterialSummary,
  StoppedExecutorEvidence,
  approveOperationPlan,
  authenticateExecutorRequest,
  buildCoreMaterialMetadata,
  cancelUnclaimedOperationPlan,
  canonicalJsonSerialize,
  captureInstalledAppsSnapshot,
  claimOperationPlan,
  commitOperationReceipt,
  createOperationPlan,
  dispatchApprovedOperation,
  expireUnclaimedApprovedOperationIfNeeded,
  extractSignedCoreComponentDigests,
  fenceInterruptedOperationToRecovery,
  fetchBoundedControlPlaneJson,
  getObservedCoreState,
  hasBlockingOperation,
  markOperationVerifying,
  parseOperationEnvelope,
  parseTrustedJwksJson,
  readInstanceTimezoneSetting,
  reconcileOperationRecovery,
  reconcileStuckExecutorUpgradeLocks,
  recordOperationDispatch,
  resolveInstanceBindingSnapshot,
  resolveNormalizedHttpsBaseUrl,
  sanitizeOperationForAdmin,
  toSanitizedMaterialSummary,
  verifyAdminMutationOrigin,
} from '../../foundation/registry-repo';
import { generateToken } from '../../utils/crypto';
import {
  checkRecoveryOperation,
  getRecoverySnapshot,
  observeOperationFromExecutor,
  resolveRecoveryOperation,
} from '../../foundation/recovery-engine';
import type { LifecycleView } from '../../foundation/recovery-engine';
import {
  ExecutorPrerequisiteEvaluation,
  deriveMinExecutorVersion,
  dispatchExecutorSelfUpdate,
  evaluateExecutorPrerequisite,
  probeExecutorHealth,
} from '../../foundation/executor-prerequisite';

const MAX_INSTALL_BODY_BYTES = 8 * 1024; // 8 KiB
const MAX_UPGRADE_DB_BODY_BYTES = 4 * 1024; // 4 KiB
const MAX_UPDATE_JSON_DEPTH = 4;
const MAX_PLAN_BODY_BYTES = 32 * 1024;

const ALLOWED_INSTALL_KEYS = new Set(['shopId', 'version', 'targetId', 'type', 'previousVersion']);
const ALLOWED_UPDATE_TYPES = new Set(['core', 'app', 'theme']);
const ALLOWED_DISCOVERY_CHANNELS = new Set(['dev', 'preview']);
// Caller-supplied component versions/digests/overlay version are strictly forbidden (LC-F03):
// target Core API & Dashboard identities are extracted exclusively from the publisher-signed Layer 2A descriptor.
const ALLOWED_CORE_PLAN_FIELDS = new Set(['signedDescriptorJwt', 'expiresInSeconds']);
const ALLOWED_CORE_CATALOG_PLAN_FIELDS = new Set(['channel', 'targetVersion', 'expiresInSeconds']);
const FORBIDDEN_CALLER_COMPONENT_FIELDS = new Set([
  'coreApiVersion',
  'coreApiReleaseDigest',
  'coreDashboardVersion',
  'coreDashboardReleaseDigest',
  'expectedOverlayConfigVersion',
]);
const ALLOWED_APPROVE_FIELDS = new Set(['expectedPlanHash', 'approvalTtlSeconds']);
const ALLOWED_CLAIM_FIELDS = new Set(['expectedPlanHash', 'claimId', 'claimedBy', 'claimNonce', 'leaseTtlSeconds']);
const ALLOWED_VERIFY_FIELDS = new Set(['claimId', 'planHash']);
const ALLOWED_RECEIPT_FIELDS = new Set(['receiptJwt']);
const ALLOWED_FENCE_RECOVERY_FIELDS = new Set([
  'expectedPlanHash',
  'expectedClaimId',
  'resolutionNote',
  'confirmPhysicalAmbiguity',
]);
const ALLOWED_RECONCILE_FIELDS = new Set([
  'resolutionNote',
  'resetAppToDisabled',
  'confirmExternalExecutorStopped',
  'stoppedExecutorEvidence',
  'restoreObservedCore',
]);
const ALLOWED_RECOVERY_RESOLVE_FIELDS = new Set(['expectedPlanHash', 'expectedView', 'action']);

const SAFE_IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SAFE_VERSION_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const SECURITY_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
} as const;

function jsonResponse(
  status: 200 | 201 | 400 | 401 | 403 | 404 | 409 | 415 | 500 | 502 | 503 | 504,
  body: Record<string, unknown>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: SECURITY_HEADERS,
  });
}

function isJsonContentType(rawHeader: string | undefined): boolean {
  if (!rawHeader) return false;
  const mediaType = rawHeader.split(';')[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function getHumanPrincipal(c: any): { sub: string; sid: string } | null {
  const user = c.get('user');
  if (
    !user ||
    user.authType !== 'jwt' ||
    typeof user.sub !== 'string' ||
    !user.sub.trim() ||
    typeof user.sid !== 'string' ||
    !user.sid.trim()
  ) {
    return null;
  }
  return { sub: user.sub.trim(), sid: user.sid.trim() };
}

function getInstanceIdentity(env: Env): { instanceId: string; lockKey: string } | null {
  const instanceId = (env.CORE_INSTANCE_ID || '').trim();
  if (!instanceId) return null;
  return { instanceId, lockKey: `instance:${instanceId}` };
}

/**
 * Separate dedicated bearer authentication for the provider-neutral Executor claim/verify/receipt
 * boundary (D-LC-04). Completely isolated from Admin session JWTs and `wb_sk_*` API keys.
 */
async function authenticateExecutorCaller(
  env: Env,
  authHeader: string | undefined,
  assertionHeader?: string | undefined,
  method?: string,
  pathname?: string
): Promise<{ ok: true; authMode: 'es256_assertion' | 'bearer_hash'; principal: string } | { ok: false; status: 401 | 503; code: string; error: string }> {
  return authenticateExecutorRequest({
    env,
    authHeader,
    assertionHeader,
    method,
    pathname,
  });
}

async function readObservedCoreSchemaVersion(
  db: D1Database
): Promise<{ schemaVersion: string | null; appliedCount: number; schemaObserved: boolean; schemaReadError?: boolean }> {
  try {
    const tableRow = (await db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations' LIMIT 1`)
      .first()) as { name: string } | null;
    if (tableRow) {
      const latest = (await db
        .prepare(`SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1`)
        .first()) as { name: string } | null;
      const cnt = (await db.prepare(`SELECT COUNT(*) AS total FROM d1_migrations`).first()) as { total: number } | null;
      return {
        schemaVersion: latest?.name ?? null,
        appliedCount: Number(cnt?.total ?? 0),
        schemaObserved: true,
      };
    }
    const journalLatest = (await db
      .prepare(`SELECT migration_id FROM wb_migration_journal WHERE owner_slug = ?1 AND status = 'applied' ORDER BY applied_at DESC, migration_id DESC LIMIT 1`)
      .bind(DEFAULT_CORE_RELEASE_SLUG)
      .first()) as { migration_id: string } | null;
    const journalCnt = (await db
      .prepare(`SELECT COUNT(*) AS total FROM wb_migration_journal WHERE owner_slug = ?1 AND status = 'applied'`)
      .bind(DEFAULT_CORE_RELEASE_SLUG)
      .first()) as { total: number } | null;
    if (journalLatest) {
      return {
        schemaVersion: journalLatest.migration_id,
        appliedCount: Number(journalCnt?.total ?? 0),
        schemaObserved: true,
      };
    }
    return { schemaVersion: null, appliedCount: 0, schemaObserved: false };
  } catch {
    return { schemaVersion: null, appliedCount: 0, schemaObserved: false, schemaReadError: true };
  }
}

async function evaluateInstalledAppsCoreCompatibility(
  db: D1Database,
  targetCoreVersion: string
): Promise<Array<{ slug: string; status: string; requiredCoreRange: string | null; compatible: boolean }>> {
  const rows = await db
    .prepare(`SELECT slug, status, manifest_json FROM wb_local_installations WHERE status != 'uninstalled' ORDER BY slug ASC`)
    .all();
  const report: Array<{ slug: string; status: string; requiredCoreRange: string | null; compatible: boolean }> = [];
  for (const row of (rows.results ?? []) as Array<{ slug: string; status: string; manifest_json: string }>) {
    try {
      const manifest = JSON.parse(row.manifest_json) as { compatibility?: { core?: string } };
      const range = typeof manifest?.compatibility?.core === 'string' ? manifest.compatibility.core.trim() : null;
      const compatible = range !== null && satisfiesSemVerRange(targetCoreVersion, range);
      report.push({ slug: row.slug, status: row.status, requiredCoreRange: range, compatible });
    } catch {
      report.push({ slug: row.slug, status: row.status, requiredCoreRange: null, compatible: false });
    }
  }
  return report;
}

// K15: Verify bound R2 buckets with 1 retry and distinguish missing bucket vs transient Cloudflare error
export async function verifyBoundR2BucketsForUpdate(
  env: Pick<Env, 'STORAGE' | 'PUBLIC_STORAGE'>
): Promise<
  | { ok: true }
  | {
      ok: false;
      kind: 'missing' | 'transient';
      missingBinding: 'STORAGE' | 'PUBLIC_STORAGE';
      status: 409 | 503;
      error_code: 'R2_BUCKET_MISSING' | 'R2_STORAGE_TEMPORARILY_UNAVAILABLE';
      error: string;
    }
> {
  const isMissingBucketError = (err: unknown): boolean => {
    const msg = (err instanceof Error ? err.message : String(err ?? '')).toLowerCase();
    return (
      msg.includes('no such bucket') ||
      msg.includes('bucket not found') ||
      msg.includes('does not exist') ||
      msg.includes('10006') ||
      msg.includes('not found') ||
      msg.includes('404')
    );
  };

  for (const bindingName of ['STORAGE', 'PUBLIC_STORAGE'] as const) {
    const bucket = env[bindingName];
    if (!bucket || typeof bucket.list !== 'function') continue;
    let lastErr: unknown = null;
    let ok = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await bucket.list({ limit: 1 });
        ok = true;
        break;
      } catch (err) {
        lastErr = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, isMissingBucketError(err) ? 50 : 80));
        }
      }
    }
    if (!ok) {
      if (isMissingBucketError(lastErr)) {
        return {
          ok: false,
          kind: 'missing',
          missingBinding: bindingName,
          status: 409,
          error_code: 'R2_BUCKET_MISSING',
          error: `Image storage bucket (${bindingName}) is missing in Cloudflare. Recreate or restore the bucket before updating Core.`,
        };
      }
      return {
        ok: false,
        kind: 'transient',
        missingBinding: bindingName,
        status: 503,
        error_code: 'R2_STORAGE_TEMPORARILY_UNAVAILABLE',
        error: `Cloudflare image storage (${bindingName}) did not respond after retrying. Wait a moment and try again.`,
      };
    }
  }
  return { ok: true };
}

const app = new Hono<{ Bindings: Env }>();

app.onError((_err, _c) => {
  return jsonResponse(500, {
    success: false,
    error_code: 'ADMIN_UPDATES_INTERNAL_ERROR',
    error: 'Internal error processing system update request.',
  });
});

/**
 * Authoritative observed Core runtime status (RPL-01, RPL-04, R2-IR-01).
 * Distinguishes Core API release identity, Dashboard base release identity, overlay metadata,
 * schema migration state, and intermediate mismatch / recovery status (zero hardcoded fallback version).
 */
app.get('/status', authMiddleware, checkPermission('settings:view'), async (c) => {
  try {
    const observed = await getObservedCoreState(c.env.DB, c.env);
    const schema = await readObservedCoreSchemaVersion(c.env.DB);
    const identity = getInstanceIdentity(c.env);
    const blocking = identity ? await hasBlockingOperation(c.env.DB, identity.lockKey) : { blocked: false };
    const controlPlaneConfigured = Boolean(
      resolveNormalizedHttpsBaseUrl(c.env.PLATFORM_CONTROL_PLANE_URL) && (c.env.PLATFORM_RELEASE_READ_TOKEN || '').trim()
    );
    const executorDispatchConfigured = Boolean(
      c.env.EXECUTOR_DISPATCH_ENABLED === 'true' &&
        resolveNormalizedHttpsBaseUrl(c.env.EXECUTOR_DISPATCH_URL) &&
        (c.env.EXECUTOR_DISPATCH_TOKEN || '').trim()
    );
    // M6: Probe Executor health & capabilities ONLY when explicitly requested (e.g. ?probeStorage=1 from the turn-on button),
    // never on routine 60s idle or 3.5s update status polls.
    const shouldProbeStorage = c.req.query('probeStorage') === '1';
    const executorHealth =
      shouldProbeStorage && c.env.EXECUTOR_DISPATCH_URL
        ? await probeExecutorHealth(c.env.EXECUTOR_DISPATCH_URL).catch(() => null)
        : null;
    const executorCapabilities =
      executorHealth && executorHealth.ok && Array.isArray(executorHealth.capabilities)
        ? [...executorHealth.capabilities]
        : null;

    return jsonResponse(200, {
      success: true,
      data: {
        releaseSlug: DEFAULT_CORE_RELEASE_SLUG,
        instanceId: identity?.instanceId ?? null,
        platformControlPlaneUrl: resolveNormalizedHttpsBaseUrl(c.env.PLATFORM_CONTROL_PLANE_URL) ?? null,
        ...observed,
        ...schema,
        domainMode: c.env.CORE_DOMAIN_MODE === 'custom_domain' ? 'custom_domain' : 'free_domain',
        transportProfile:
          c.env.CORE_DOMAIN_MODE === 'custom_domain' && c.env.CORE_DOMAIN_READINESS === 'verified'
            ? 'custom_domain'
            : 'basic_t2',
        controlPlaneConfigured,
        executorDispatchConfigured,
        executorVersion: executorHealth?.ok ? executorHealth.version : null,
        executorCapabilities,
        storageConfigured: Boolean(c.env.STORAGE),
        publicStorageConfigured: Boolean(c.env.PUBLIC_STORAGE),
        publicCdnUrl: (c.env.CORE_PUBLIC_CDN_URL || '').trim() || null,
        activeBlockingOperation: blocking.blocked ? { opId: blocking.opId, state: blocking.state } : null,
      },
    });
  } catch {
    return jsonResponse(500, { success: false, error_code: 'STATUS_READ_FAILED', error: 'Failed to inspect Core runtime status' });
  }
});

/**
 * Read-only signed Core release discovery via authenticated Control Plane (`dev` | `preview` only).
 * Uses canonical slug `webbios-core` (since `core` is reserved) and reports installed App compatibility.
 */
async function persistLastReleaseCheck(
  db: D1Database,
  status: 'up_to_date' | 'available' | 'failed',
  offeredVersion: string | null
): Promise<void> {
  const nowIso = new Date().toISOString();
  const value = JSON.stringify({
    status,
    checkedAt: nowIso,
    offeredVersion,
  });
  try {
    await db
      .prepare(
        `INSERT INTO wb_settings (key, value, group_name, created_at, updated_at)
         VALUES ('instance.updates.last_release_check', ?1, 'system', ?2, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .bind(value, nowIso)
      .run();
  } catch {
    // non-fatal if settings write fails on read-only DB
  }
}

app.get('/check', authMiddleware, checkPermission('settings:view'), async (c) => {
  const rawChannel = (c.req.query('channel') || 'preview').trim().toLowerCase();
  if (rawChannel === 'stable') {
    return jsonResponse(503, {
      success: false,
      deferred: true,
      error_code: 'STABLE_CHANNEL_DEFERRED',
      error: 'Stable channel promotion and discovery are deferred.',
    });
  }
  if (!ALLOWED_DISCOVERY_CHANNELS.has(rawChannel)) {
    return jsonResponse(400, { success: false, error_code: 'INVALID_CHANNEL', error: 'Channel must be dev or preview' });
  }

  const baseUrl = resolveNormalizedHttpsBaseUrl(c.env.PLATFORM_CONTROL_PLANE_URL);
  const readToken = (c.env.PLATFORM_RELEASE_READ_TOKEN || '').trim();
  if (!baseUrl || !readToken) {
    return jsonResponse(503, {
      success: false,
      deferred: true,
      error_code: 'CONTROL_PLANE_UNCONFIGURED',
      error: 'Control Plane URL or release:read token is not configured for this instance.',
    });
  }

  const res = await fetchBoundedControlPlaneJson({
    baseUrl,
    pathWithQuery: `/api/v1/control-plane/channels/core/${DEFAULT_CORE_RELEASE_SLUG}/${encodeURIComponent(rawChannel)}`,
    bearerToken: readToken,
  });
  if (!res.ok) {
    await persistLastReleaseCheck(c.env.DB, 'failed', null);
    const status = (res.status === 404 || res.status === 410 || res.status === 502 || res.status === 503 || res.status === 504
      ? res.status
      : 502) as 400 | 401 | 403 | 404 | 409 | 500 | 502 | 503;
    const err = res as { ok: false; code: string; error: string };
    return jsonResponse(status, { success: false, error_code: err.code, error: err.error });
  }

  const payload = (isPlainObject(res.data.data) ? res.data.data : res.data) as Record<string, unknown>;
  const candidateVersion = typeof payload.version === 'string' ? payload.version.trim() : '';
  const descriptorJwt = typeof payload.descriptorJwt === 'string' ? payload.descriptorJwt.trim() : '';
  if (!candidateVersion) {
    await persistLastReleaseCheck(c.env.DB, 'failed', null);
    return jsonResponse(502, { success: false, error_code: 'INVALID_CHANNEL_RECORD', error: 'Channel record missing version' });
  }

  let signatureVerified = false;
  let hasSignedComponentDigests = false;
  let verifiedPrimaryDescriptor: ReleaseDescriptorPayload | null = null;
  let primaryCompDigests: { apiDigest: string; dashboardDigest: string } | null = null;
  const publisherKeys = parseTrustedJwksJson(c.env.RELEASE_PUBLISHER_JWKS_JSON);
  if (publisherKeys) {
    if (!descriptorJwt) {
      await persistLastReleaseCheck(c.env.DB, 'failed', null);
      return jsonResponse(502, { success: false, error_code: 'MISSING_DESCRIPTOR_JWT', error: 'Channel record missing signed descriptorJwt' });
    }
    const verifyRes = await verifySignedReleaseDescriptor({
      descriptorJwt,
      resolvePublisherKey: async (kid) => publisherKeys.get(kid) ?? null,
    });
    if (!verifyRes.ok) {
      await persistLastReleaseCheck(c.env.DB, 'failed', null);
      const err = verifyRes as { ok: false; code: string; error: string };
      return jsonResponse(502, { success: false, error_code: err.code, error: err.error });
    }
    if (verifyRes.descriptor.artifactType !== 'core' || verifyRes.descriptor.slug !== DEFAULT_CORE_RELEASE_SLUG || verifyRes.descriptor.version !== candidateVersion) {
      await persistLastReleaseCheck(c.env.DB, 'failed', null);
      return jsonResponse(502, { success: false, error_code: 'DESCRIPTOR_CHANNEL_MISMATCH', error: 'Signed descriptor does not match channel metadata' });
    }
    signatureVerified = true;
    verifiedPrimaryDescriptor = verifyRes.descriptor;
    const compOut = extractSignedCoreComponentDigests(verifyRes.descriptor);
    hasSignedComponentDigests = compOut.ok;
    if (compOut.ok) {
      primaryCompDigests = { apiDigest: compOut.apiDigest, dashboardDigest: compOut.dashboardDigest };
    }
  }

  const observed = await getObservedCoreState(c.env.DB, c.env);
  const currentVersion = observed.coreReleaseVersion || observed.apiVersion;
  const nextOverlayConfigVersion =
    typeof observed.overlayConfigVersion === 'number' && Number.isInteger(observed.overlayConfigVersion) && observed.overlayConfigVersion >= 1
      ? observed.overlayConfigVersion + 1
      : null;
  const buildCorePreview = (
    desc: ReleaseDescriptorPayload | null,
    comp: { apiDigest: string; dashboardDigest: string } | null,
    compat: Array<{ slug: string; status: string; requiredCoreRange: string | null; compatible: boolean }>,
    fallbackReleaseId: string | null,
    fallbackBundleSha: string | null
  ): SanitizedMaterialSummary => {
    if (!desc || !comp) {
      return {
        complete: false,
        reason: !publisherKeys ? 'PUBLISHER_JWKS_UNCONFIGURED' : !desc ? 'SIGNATURE_UNVERIFIED' : 'COMPONENT_DIGESTS_MISSING',
        targetReleaseId: fallbackReleaseId,
        targetDigest: fallbackBundleSha,
        manifestSha256: null,
        coreApiReleaseDigest: null,
        coreDashboardReleaseDigest: null,
        expectedOverlayConfigVersion: nextOverlayConfigVersion,
        targetOriginHost: null,
        compatibilityReport: null,
        resourceDiff: null,
        migrations: null,
      };
    }
    return toSanitizedMaterialSummary(
      buildCoreMaterialMetadata({
        descriptor: desc,
        coreApiReleaseDigest: comp.apiDigest,
        coreDashboardReleaseDigest: comp.dashboardDigest,
        expectedOverlayConfigVersion: nextOverlayConfigVersion,
        prevOverlayConfigVersion: observed.overlayConfigVersion ?? null,
        appCompatibility: compat,
      })
    );
  };
  let comparison: -1 | 0 | 1 | null = null;
  if (currentVersion) {
    try {
      comparison = compareSemVer(candidateVersion, currentVersion);
    } catch {
      comparison = null;
    }
  }

  // Issue #81 Part C item 2 & K15: Verify bound R2 buckets before update check
  const r2Check = await verifyBoundR2BucketsForUpdate(c.env);
  if (r2Check.ok === false) {
    const r2Err = r2Check as Extract<typeof r2Check, { ok: false }>;
    return c.json(
      {
        success: false,
        error_code: r2Err.error_code,
        missingBinding: r2Err.missingBinding,
        error: r2Err.error,
      },
      r2Err.status
    );
  }

  const appCompatibility = await evaluateInstalledAppsCoreCompatibility(c.env.DB, candidateVersion);
  const allAppsCompatible = appCompatibility.every((a) => a.compatible);
  const primaryMaterialPreview = buildCorePreview(
    verifiedPrimaryDescriptor,
    primaryCompDigests,
    appCompatibility,
    typeof payload.releaseId === 'string' ? payload.releaseId : null,
    typeof payload.bundleSha256 === 'string' ? payload.bundleSha256 : null
  );

  const executorHealth = c.env.EXECUTOR_DISPATCH_URL
    ? await probeExecutorHealth(c.env.EXECUTOR_DISPATCH_URL)
    : null;
  const platformBootstrapOrigin =
    resolveNormalizedHttpsBaseUrl(c.env.PLATFORM_CONTROL_PLANE_URL) ?? 'https://api.webbios.dev';
  const adminReturnOrigin = c.req.header('origin') ?? ((c.env.CORE_ADMIN_ORIGIN || '').trim() || undefined);
  const extractSignedCoreMinExecutorVersion = (desc: ReleaseDescriptorPayload | null): string | null => {
    if (!desc || typeof desc !== 'object') return null;
    const rec = desc as unknown as Record<string, unknown>;
    const direct = typeof rec.minExecutorVersion === 'string' ? rec.minExecutorVersion.trim() : '';
    if (direct) return direct;
    const compat = rec.compatibility as Record<string, unknown> | undefined;
    const nested = typeof compat?.minExecutorVersion === 'string' ? compat.minExecutorVersion.trim() : '';
    return nested || null;
  };
  const evaluateCorePrereq = (desc: ReleaseDescriptorPayload | null) =>
    c.env.EXECUTOR_DISPATCH_URL
      ? evaluateExecutorPrerequisite({
          instanceId: (c.env.CORE_INSTANCE_ID ?? '').trim() || 'unknown',
          minRequiredVersion: deriveMinExecutorVersion({
            operationType: 'core_update',
            explicitMinExecutorVersion: extractSignedCoreMinExecutorVersion(desc),
          }),
          executorHealth,
          platformBootstrapOrigin,
          adminReturnOrigin,
          resumeOperationType: 'core_update',
        })
      : null;

  const primaryExecutorPrerequisite = evaluateCorePrereq(verifiedPrimaryDescriptor);

  const rawEntries = Array.isArray(payload.availableReleases)
    ? (payload.availableReleases.slice(0, 25) as unknown[])
    : [payload];
  const seenVersions = new Set<string>();
  const availableReleases: Array<{
    version: string;
    releaseId: string | null;
    bundleSha256: string | null;
    hasUpdate: boolean;
    isDowngrade: boolean;
    signatureVerified: boolean;
    hasSignedComponentDigests: boolean;
    planEligible: boolean;
    materialPreview: SanitizedMaterialSummary;
    executorPrerequisite: ExecutorPrerequisiteEvaluation | null;
  }> = [];
  for (const item of rawEntries) {
    if (!isPlainObject(item) || item.status === 'revoked') continue;
    const ver = typeof item.version === 'string' ? item.version.trim() : '';
    if (!ver || !SAFE_VERSION_RE.test(ver) || seenVersions.has(ver)) continue;
    let entrySigOk = false;
    let entryCompOk = false;
    let entryDesc: ReleaseDescriptorPayload | null = null;
    let entryCompDigests: { apiDigest: string; dashboardDigest: string } | null = null;
    const entryJwt = typeof item.descriptorJwt === 'string' ? item.descriptorJwt.trim() : '';
    if (publisherKeys) {
      if (!entryJwt) continue;
      const vRes = await verifySignedReleaseDescriptor({
        descriptorJwt: entryJwt,
        resolvePublisherKey: async (kid) => publisherKeys.get(kid) ?? null,
      });
      if (
        !vRes.ok ||
        vRes.descriptor.artifactType !== 'core' ||
        vRes.descriptor.slug !== DEFAULT_CORE_RELEASE_SLUG ||
        vRes.descriptor.version !== ver
      ) {
        continue;
      }
      entrySigOk = true;
      entryDesc = vRes.descriptor;
      const eCompOut = extractSignedCoreComponentDigests(vRes.descriptor);
      entryCompOk = eCompOut.ok;
      if (eCompOut.ok) {
        entryCompDigests = { apiDigest: eCompOut.apiDigest, dashboardDigest: eCompOut.dashboardDigest };
      }
    }
    let entryCmp: -1 | 0 | 1 | null = null;
    if (currentVersion) {
      try {
        entryCmp = compareSemVer(ver, currentVersion);
      } catch {
        entryCmp = null;
      }
    }
    const entryCompat = ver === candidateVersion ? appCompatibility : await evaluateInstalledAppsCoreCompatibility(c.env.DB, ver);
    const entryAppsOk = entryCompat.every((a) => a.compatible);
    seenVersions.add(ver);
    const entryReleaseId = typeof item.releaseId === 'string' ? item.releaseId : null;
    const entryBundleSha = typeof item.bundleSha256 === 'string' ? item.bundleSha256 : null;
    availableReleases.push({
      version: ver,
      releaseId: entryReleaseId,
      bundleSha256: entryBundleSha,
      hasUpdate: entryCmp === 1,
      isDowngrade: entryCmp === -1,
      signatureVerified: entrySigOk,
      hasSignedComponentDigests: entryCompOk,
      planEligible: entrySigOk && entryCompOk && entryAppsOk && entryCmp === 1,
      materialPreview: buildCorePreview(entryDesc, entryCompDigests, entryCompat, entryReleaseId, entryBundleSha),
      executorPrerequisite: evaluateCorePrereq(entryDesc),
    });
  }
  if (!seenVersions.has(candidateVersion)) {
    availableReleases.unshift({
      version: candidateVersion,
      releaseId: typeof payload.releaseId === 'string' ? payload.releaseId : null,
      bundleSha256: typeof payload.bundleSha256 === 'string' ? payload.bundleSha256 : null,
      hasUpdate: comparison === 1,
      isDowngrade: comparison === -1,
      signatureVerified,
      hasSignedComponentDigests,
      planEligible: signatureVerified && hasSignedComponentDigests && allAppsCompatible && comparison === 1,
      materialPreview: primaryMaterialPreview,
      executorPrerequisite: primaryExecutorPrerequisite,
    });
  }
  availableReleases.sort((a, b) => {
    try {
      return compareSemVer(b.version, a.version);
    } catch {
      return 0;
    }
  });

  const executorPrerequisite = primaryExecutorPrerequisite;

  await persistLastReleaseCheck(c.env.DB, comparison === 1 ? 'available' : 'up_to_date', candidateVersion);

  return jsonResponse(200, {
    success: true,
    data: {
      channel: rawChannel,
      releaseSlug: DEFAULT_CORE_RELEASE_SLUG,
      currentVersion,
      candidateVersion,
      bundleSha256: typeof payload.bundleSha256 === 'string' ? payload.bundleSha256 : null,
      releaseId: typeof payload.releaseId === 'string' ? payload.releaseId : null,
      hasUpdate: comparison === 1,
      isDowngrade: comparison === -1,
      signatureVerified,
      hasSignedComponentDigests,
      planEligible: signatureVerified && hasSignedComponentDigests && allAppsCompatible && comparison === 1,
      allAppsCompatible,
      appCompatibility,
      materialPreview: primaryMaterialPreview,
      executorPrerequisite,
      availableReleases,
    },
  });
});

// Authenticated prerequisite Executor self-update dispatch (`WP-EX-03`, `F-EX-01`, `F-EX-05`, `F-EX-07`).
// Uses the authoritative `wb_operation_journal` table and atomic `uq_wb_op_journal_active_lock` concurrency
// guard before dispatching `POST /v1/executor/self-update` to the customer Executor.
// Resolves signed `webbios-executor` artifacts server-side from the Control Plane when omitted by the browser.
app.post('/executor/prerequisite-upgrade', authMiddleware, checkPermission('settings:edit'), async (c) => {
  const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
  if (!originCheck.ok) {
    const err = originCheck as { ok: false; status: 403; code: string; error: string };
    return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
  }
  const actor = getHumanPrincipal(c);
  if (!actor) {
    return jsonResponse(403, {
      success: false,
      error_code: 'HUMAN_SESSION_REQUIRED',
      error: 'Prerequisite Executor upgrades require an authenticated human session.',
    });
  }
  const identity = getInstanceIdentity(c.env);
  if (!identity) {
    return jsonResponse(503, {
      success: false,
      error_code: 'INSTANCE_UNCONFIGURED',
      error: 'CORE_INSTANCE_ID must be configured.',
    });
  }
  const dispatchUrl = (c.env.EXECUTOR_DISPATCH_URL ?? '').trim();
  const dispatchToken = (c.env.EXECUTOR_DISPATCH_TOKEN ?? '').trim();
  if (!dispatchUrl || !dispatchToken) {
    return jsonResponse(503, {
      success: false,
      error_code: 'EXECUTOR_DISPATCH_UNCONFIGURED',
      error: 'Executor dispatch URL or token is not configured.',
    });
  }

  let body: Record<string, unknown> = {};
  try {
    const raw = await c.req.text();
    if (raw.trim()) {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return jsonResponse(400, { success: false, error_code: 'INVALID_JSON', error: 'Body must be a JSON object.' });
      }
      body = parsed as Record<string, unknown>;
    }
  } catch {
    return jsonResponse(400, { success: false, error_code: 'INVALID_JSON', error: 'Invalid JSON body.' });
  }

  let signedDescriptorJwt = typeof body.signedDescriptorJwt === 'string' ? body.signedDescriptorJwt.trim() : '';
  let signedDeployIndexJwt = typeof body.signedDeployIndexJwt === 'string' ? body.signedDeployIndexJwt.trim() : '';
  let artifactBaseUrl = typeof body.artifactBaseUrl === 'string' ? body.artifactBaseUrl.trim() : '';

  if (!signedDescriptorJwt || !signedDeployIndexJwt || !artifactBaseUrl) {
    const rawChannel = typeof body.channel === 'string' ? body.channel.trim().toLowerCase() : 'preview';
    if (rawChannel !== 'preview' && rawChannel !== 'dev') {
      return jsonResponse(400, {
        success: false,
        error_code: 'INVALID_CHANNEL',
        error: 'Channel must be preview or dev.',
      });
    }
    const baseUrl = resolveNormalizedHttpsBaseUrl(c.env.PLATFORM_CONTROL_PLANE_URL);
    const readToken = (c.env.PLATFORM_RELEASE_READ_TOKEN || '').trim();
    if (!baseUrl || !readToken) {
      return jsonResponse(503, {
        success: false,
        error_code: 'CONTROL_PLANE_UNCONFIGURED',
        error: 'Control Plane URL or release:read token is not configured for Executor release discovery.',
      });
    }
    const catalogRes = await fetchBoundedControlPlaneJson({
      baseUrl,
      pathWithQuery: `/api/v1/control-plane/catalog?artifactType=core&channel=${encodeURIComponent(rawChannel)}&limit=20`,
      bearerToken: readToken,
      maxBytes: 512 * 1024,
    });
    if (!catalogRes.ok) {
      return jsonResponse(502, {
        success: false,
        error_code: 'EXECUTOR_CATALOG_UNAVAILABLE',
        error: 'Failed to retrieve signed Executor release metadata from Control Plane.',
      });
    }
    const items = (Array.isArray(catalogRes.data.items)
      ? catalogRes.data.items
      : Array.isArray(catalogRes.data.data)
        ? catalogRes.data.data
        : []) as Array<Record<string, unknown>>;
    const execItem = items.find(
      (it) => it && typeof it === 'object' && it.slug === 'webbios-executor' && it.status !== 'revoked'
    );
    const targetVer = typeof body.targetVersion === 'string' ? body.targetVersion.trim() : '';
    const releasePool: Array<Record<string, unknown>> = [];
    if (execItem) {
      if (Array.isArray(execItem.availableReleases)) {
        for (const rel of execItem.availableReleases.slice(0, 25)) {
          if (rel && typeof rel === 'object' && !Array.isArray(rel)) {
            releasePool.push(rel as Record<string, unknown>);
          }
        }
      }
      releasePool.push(execItem);
    }
    const matched =
      releasePool.find(
        (rel) =>
          rel.status !== 'revoked' &&
          (!targetVer || rel.version === targetVer || rel.latestVersion === targetVer)
      ) ?? null;
    signedDescriptorJwt = typeof matched?.descriptorJwt === 'string' ? matched.descriptorJwt.trim() : '';
    signedDeployIndexJwt = typeof matched?.deployIndexJwt === 'string' ? matched.deployIndexJwt.trim() : '';
    artifactBaseUrl = typeof matched?.artifactBaseUrl === 'string' ? matched.artifactBaseUrl.trim() : '';
    let trustedArtifactOriginOk = false;
    if (artifactBaseUrl) {
      try {
        const parsedArt = new URL(artifactBaseUrl);
        const parsedBase = new URL(baseUrl);
        trustedArtifactOriginOk =
          parsedArt.protocol === 'https:' &&
          !parsedArt.username &&
          !parsedArt.password &&
          parsedArt.origin === parsedBase.origin &&
          parsedArt.pathname.startsWith('/artifacts/core/webbios-executor/');
      } catch {
        trustedArtifactOriginOk = false;
      }
    }
    if (!signedDescriptorJwt || !signedDeployIndexJwt || !artifactBaseUrl || !trustedArtifactOriginOk) {
      return jsonResponse(502, {
        success: false,
        error_code: 'MISSING_SIGNED_EXECUTOR_ARTIFACTS',
        error: 'Control Plane did not supply trusted signedDescriptorJwt, signedDeployIndexJwt, and artifactBaseUrl for webbios-executor.',
      });
    }
  }

  // Expire any stale unclaimed `approved` operation on this instance before checking concurrency
  const nowIso = new Date(Date.now()).toISOString();
  await reconcileStuckExecutorUpgradeLocks(c.env.DB, {
    lockKey: identity.lockKey,
    executorDispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
    nowIso,
  }).catch(() => {});
  const approvedRows = await c.env.DB.prepare(
    `SELECT * FROM wb_operation_journal WHERE instance_lock_key = ?1 AND state = 'approved' LIMIT 10`
  )
    .bind(identity.lockKey)
    .all();
  for (const r of (approvedRows.results ?? []) as unknown as OperationJournalRow[]) {
    await expireUnclaimedApprovedOperationIfNeeded(c.env.DB, r, nowIso);
  }

  // Atomically acquire the canonical per-instance lock in `wb_operation_journal` (`uq_wb_op_journal_active_lock`).
  const execOpId = `op_${ulid()}`;
  const planHash = await sha256HexString(`executor_self_update:${identity.instanceId}:${execOpId}:${signedDescriptorJwt}`);
  const recordedTargetVersion = typeof body.targetVersion === 'string' && body.targetVersion.trim() ? body.targetVersion.trim() : '';
  const initialSteps = JSON.stringify([
    {
      at: nowIso,
      state: 'locked_executing',
      event: 'executor_prerequisite_upgrade_started',
      detail: recordedTargetVersion ? `actor=${actor.sub} targetVersion=${recordedTargetVersion}` : `actor=${actor.sub}`,
    },
  ]);

  let acquired = false;
  try {
    const insertRes = await c.env.DB.prepare(
      `INSERT INTO wb_operation_journal
        (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
       SELECT ?1, ?2, 'core_update', 'webbios-executor', ?3, 'locked_executing', ?4, ?5, ?5
       WHERE NOT EXISTS (
         SELECT 1 FROM wb_operation_journal
         WHERE instance_lock_key = ?2
           AND (
             state IN ('approved', 'locked_executing', 'verifying')
             OR (state = 'recovery_required' AND operation_type = 'core_update')
           )
       )`
    )
      .bind(execOpId, identity.lockKey, planHash, initialSteps, nowIso)
      .run();
    acquired = Number(insertRes.meta?.changes ?? 0) === 1;
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    if (msg.includes('UNIQUE') || msg.includes('uq_wb_op_journal_active_lock')) {
      acquired = false;
    } else {
      throw err;
    }
  }

  if (!acquired) {
    return jsonResponse(409, {
      success: false,
      error_code: 'CONFLICTING_LIFECYCLE_OPERATION',
      error: 'Cannot upgrade Executor while another lifecycle operation is active or awaiting recovery.',
    });
  }

  let finalState: 'succeeded' | 'failed' = 'failed';
  let finalDetail = 'unexpected_error';
  try {
    const res = await dispatchExecutorSelfUpdate({
      executorDispatchUrl: dispatchUrl,
      executorDispatchToken: dispatchToken,
      signedDescriptorJwt,
      signedDeployIndexJwt,
      artifactBaseUrl,
      allowRecoveryReapply: body.allowRecoveryReapply === true,
    });
    finalState = res.ok ? 'succeeded' : 'failed';
    finalDetail = res.ok
      ? `upgraded_status=${res.status}`
      : `failed_status=${res.status}`;
    const mappedStatus = res.ok
      ? 200
      : res.status === 400 ||
          res.status === 401 ||
          res.status === 403 ||
          res.status === 404 ||
          res.status === 409 ||
          res.status === 503
        ? res.status
        : 502;
    return jsonResponse(mappedStatus, {
      success: res.ok,
      opId: execOpId,
      data: res.data,
    });
  } finally {
    const doneIso = new Date().toISOString();
    const updatedSteps = JSON.stringify([
      {
        at: nowIso,
        state: 'locked_executing',
        event: 'executor_prerequisite_upgrade_started',
        detail: `actor=${actor.sub}`,
      },
      {
        at: doneIso,
        state: finalState,
        event: finalState === 'succeeded' ? 'executor_prerequisite_upgrade_succeeded' : 'executor_prerequisite_upgrade_failed',
        detail: finalDetail,
      },
    ]);
    await c.env.DB.prepare(
      `UPDATE wb_operation_journal SET state = ?1, steps_json = ?2, updated_at = ?3 WHERE op_id = ?4`
    )
      .bind(finalState, updatedSteps, doneIso, execOpId)
      .run()
      .catch(() => {});
  }
});

app.get('/recovery', authMiddleware, checkPermission('settings:view'), async (c) => {
  const identity = getInstanceIdentity(c.env);
  if (!identity) {
    return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
  }
  const opId = c.req.query('opId') || null;
  const snapshot = await getRecoverySnapshot(c.env.DB, c.env, opId);
  return jsonResponse(200, { success: true, data: snapshot });
});

app.post(
  '/recovery/:opId/check',
  authMiddleware,
  checkPermission('settings:edit'),
  async (c) => {
    const actor = getHumanPrincipal(c);
    if (!actor) {
      return jsonResponse(403, {
        success: false,
        error_code: 'HUMAN_SESSION_REQUIRED',
        error: 'Recovery check requires a human session JWT.',
      });
    }
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const identity = getInstanceIdentity(c.env);
    if (!identity) {
      return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
    }
    await reconcileStuckExecutorUpgradeLocks(c.env.DB, {
      lockKey: identity.lockKey,
      executorDispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
      nowIso: new Date().toISOString(),
    }).catch(() => {});
    const res = await checkRecoveryOperation(c.env.DB, c.env, {
      instanceId: identity.instanceId,
      opId: c.req.param('opId'),
    });
    if (!res.ok) {
      const err = res as { ok: false; status: 404 | 409 | 502 | 503; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    return jsonResponse(200, { success: true, data: res.snapshot });
  }
);

app.post(
  '/recovery/:opId/resolve',
  authMiddleware,
  checkPermission('settings:edit'),
  createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', maxJsonDepth: 3, requireNonEmptyJson: true }),
  async (c) => {
    const actor = getHumanPrincipal(c);
    if (!actor) {
      return jsonResponse(403, {
        success: false,
        error_code: 'HUMAN_SESSION_REQUIRED',
        error: 'Recovery resolve requires a human session JWT.',
      });
    }
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const identity = getInstanceIdentity(c.env);
    if (!identity) {
      return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
    }
    await reconcileStuckExecutorUpgradeLocks(c.env.DB, {
      lockKey: identity.lockKey,
      executorDispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
      nowIso: new Date().toISOString(),
    }).catch(() => {});
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(body)) {
      return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    }
    for (const k of Object.keys(body)) {
      if (!ALLOWED_RECOVERY_RESOLVE_FIELDS.has(k)) {
        return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
      }
    }
    const expectedPlanHash = typeof body.expectedPlanHash === 'string' ? body.expectedPlanHash.trim() : '';
    const expectedView = typeof body.expectedView === 'string' ? (body.expectedView.trim() as LifecycleView) : ('' as LifecycleView);
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    if (!SHA256_HEX_RE.test(expectedPlanHash) || !expectedView || !action) {
      return jsonResponse(400, {
        success: false,
        error_code: 'INVALID_RECOVERY_RESOLVE_BODY',
        error: 'expectedPlanHash (64-hex), expectedView, and action are required.',
      });
    }
    const res = await resolveRecoveryOperation(c.env.DB, c.env, {
      instanceId: identity.instanceId,
      opId: c.req.param('opId'),
      expectedPlanHash,
      expectedView,
      action,
      actorSub: actor.sub,
      actorSid: actor.sid,
    });
    if (!res.ok) {
      const err = res as { ok: false; status: 400 | 404 | 409 | 502 | 503; code: string; error: string; view?: LifecycleView };
      return jsonResponse(err.status, {
        success: false,
        error_code: err.code,
        error: err.error,
        ...(err.view ? { view: err.view } : {}),
      });
    }
    return jsonResponse(200, {
      success: true,
      data: {
        ...res.snapshot,
        ...(res.repairPlan ? { repairPlan: res.repairPlan } : {}),
        ...(res.returnPlan ? { returnPlan: res.returnPlan } : {}),
      },
    });
  }
);

app.get('/operations', authMiddleware, checkPermission('settings:view'), async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT * FROM wb_operation_journal WHERE operation_type = 'core_update' ORDER BY created_at DESC LIMIT 50`
  ).all();
  const nowIso = new Date().toISOString();
  const rawRows = (rows.results ?? []) as unknown as OperationJournalRow[];
  const resolved: OperationJournalRow[] = [];
  for (const r of rawRows) {
    if (r.state === 'approved') {
      const checked = await expireUnclaimedApprovedOperationIfNeeded(c.env.DB, r, nowIso);
      resolved.push(checked.row);
    } else {
      resolved.push(r);
    }
  }
  return jsonResponse(200, {
    success: true,
    data: resolved.map(sanitizeOperationForAdmin),
  });
});

app.get('/operations/:opId', authMiddleware, checkPermission('settings:view'), async (c) => {
  const row = (await c.env.DB.prepare(
    `SELECT * FROM wb_operation_journal WHERE op_id = ?1 AND operation_type = 'core_update' LIMIT 1`
  )
    .bind(c.req.param('opId'))
    .first()) as OperationJournalRow | null;
  if (!row) return jsonResponse(404, { success: false, error_code: 'OPERATION_NOT_FOUND', error: 'Operation not found' });
  const resolved = row.state === 'approved'
    ? (await expireUnclaimedApprovedOperationIfNeeded(c.env.DB, row, new Date().toISOString())).row
    : row;
  return jsonResponse(200, { success: true, data: sanitizeOperationForAdmin(resolved) });
});

async function createVerifiedCoreUpdatePlan(params: {
  env: Env;
  actor: { sub: string; sid: string };
  identity: { instanceId: string; lockKey: string };
  publisherKeys: Map<string, any>;
  descriptorJwt: string;
  expectedTargetVersion?: string;
  expiresInSeconds?: number;
  r2StorageBind?: boolean;
}): Promise<Response> {
  const { env, actor, identity, publisherKeys, descriptorJwt, expectedTargetVersion, expiresInSeconds, r2StorageBind } = params;
  const descRes = await verifySignedReleaseDescriptor({
    descriptorJwt,
    resolvePublisherKey: async (kid) => publisherKeys.get(kid) ?? null,
  });
  if (!descRes.ok) {
    const err = descRes as { ok: false; code: string; error: string };
    return jsonResponse(400, { success: false, error_code: err.code, error: err.error });
  }
  const { descriptor } = descRes;
  if (descriptor.artifactType !== 'core' || descriptor.slug !== DEFAULT_CORE_RELEASE_SLUG) {
    return jsonResponse(400, {
      success: false,
      error_code: 'INVALID_CORE_DESCRIPTOR',
      error: `Core update descriptor must have artifactType "core" and slug "${DEFAULT_CORE_RELEASE_SLUG}".`,
    });
  }
  if (expectedTargetVersion && descriptor.version !== expectedTargetVersion) {
    return jsonResponse(502, {
      success: false,
      error_code: 'DESCRIPTOR_CHANNEL_MISMATCH',
      error: `Signed descriptor version "${descriptor.version}" does not match requested targetVersion "${expectedTargetVersion}".`,
    });
  }

  // Fail-closed LC-F03: extract distinct API & Dashboard digests exclusively from publisher-signed assetIntegrityManifest
  const compRes = extractSignedCoreComponentDigests(descriptor);
  if (!compRes.ok) {
    const err = compRes as { ok: false; code: string; error: string };
    return jsonResponse(503, { success: false, deferred: true, error_code: err.code, error: err.error });
  }
  const { apiDigest: coreApiDigest, dashboardDigest: coreDashDigest } = compRes as {
    ok: true;
    apiDigest: string;
    dashboardDigest: string;
  };

  const instanceBinding = resolveInstanceBindingSnapshot(env);
  if (!instanceBinding) {
    return jsonResponse(503, {
      success: false,
      error_code: 'INSTANCE_CONFIG_INCOMPLETE',
      error: 'Complete instance runtime binding (CORE_INSTANCE_ID, CORE_DOMAIN_MODE, CORE_ADMIN_ORIGIN, CORE_API_ORIGIN) is required before planning a Core update.',
    });
  }

  const observed = await getObservedCoreState(env.DB, env);
  if (observed.versionState === 'db_error' || observed.versionState === 'corrupt_state') {
    return jsonResponse(503, {
      success: false,
      error_code: observed.errorCode || 'OBSERVED_CORE_STATE_UNVERIFIABLE',
      error: 'Cannot plan Core update while persisted Core runtime state is unreadable or corrupt.',
    });
  }
  const currentVersion = observed.coreReleaseVersion || observed.apiVersion;
  if (
    observed.versionState !== 'aligned' ||
    !currentVersion ||
    !observed.apiVersion ||
    !observed.apiReleaseDigest ||
    !SHA256_HEX_RE.test(observed.apiReleaseDigest) ||
    !observed.dashboardVersion ||
    !observed.dashboardReleaseDigest ||
    !SHA256_HEX_RE.test(observed.dashboardReleaseDigest) ||
    typeof observed.overlayConfigVersion !== 'number' ||
    !Number.isInteger(observed.overlayConfigVersion) ||
    observed.overlayConfigVersion < 1 ||
    !observed.overlayDigest ||
    !SHA256_HEX_RE.test(observed.overlayDigest)
  ) {
    return jsonResponse(observed.versionState === 'intermediate_mismatch' ? 409 : 503, {
      success: false,
      error_code: observed.versionState === 'intermediate_mismatch' ? 'CORE_STATE_NOT_ALIGNED' : 'INSTANCE_CONFIG_INCOMPLETE',
      error:
        'Authoritative aligned baseline Core API, Dashboard, and overlay identity (versions, 64-hex digests, overlayConfigVersion) is required before planning a Core update.',
    });
  }
  const semverCmp = compareSemVer(descriptor.version, currentVersion);
  // L2: Allow same-version Core operation ONLY for r2StorageBind with identical API & Dashboard digests
  // when STORAGE or PUBLIC_STORAGE is not yet bound on Core. Every other same-version or older plan is refused.
  const isAllowedSameVersionR2Bind =
    r2StorageBind === true &&
    semverCmp === 0 &&
    coreApiDigest === observed.apiReleaseDigest &&
    coreDashDigest === observed.dashboardReleaseDigest &&
    (!env.STORAGE || !env.PUBLIC_STORAGE);
  if (semverCmp <= 0 && !isAllowedSameVersionR2Bind) {
    return jsonResponse(409, {
      success: false,
      error_code: 'DOWNGRADE_BLOCKED',
      error: `Target Core version "${descriptor.version}" must be strictly greater than observed "${currentVersion}".`,
    });
  }

  const installedAppsSnapshot = await captureInstalledAppsSnapshot(env.DB);
  const appCompat = await evaluateInstalledAppsCoreCompatibility(env.DB, descriptor.version);
  const incompatible = appCompat.filter((a) => !a.compatible);
  if (incompatible.length > 0) {
    return jsonResponse(409, {
      success: false,
      error_code: 'INCOMPATIBLE_INSTALLED_APP',
      error: `Upgrade to "${descriptor.version}" blocked by incompatible installed app(s): ${incompatible.map((i) => i.slug).join(', ')}`,
      incompatible,
    });
  }

  const expectedOverlayConfigVersion = observed.overlayConfigVersion + 1;
  const materialMetadata = buildCoreMaterialMetadata({
    descriptor,
    coreApiReleaseDigest: coreApiDigest,
    coreDashboardReleaseDigest: coreDashDigest,
    expectedOverlayConfigVersion,
    prevOverlayConfigVersion: observed.overlayConfigVersion,
    appCompatibility: appCompat,
  });
  const nowMs = Date.now();
  const ttlSec = Math.max(60, Math.min(3600, Math.floor(typeof expiresInSeconds === 'number' ? expiresInSeconds : 900)));
  const planRes = await createOperationPlan(env.DB, {
    schemaVersion: '1.0.0',
    opId: `op_${ulid()}`,
    instanceId: identity.instanceId,
    instanceLockKey: identity.lockKey,
    operationType: 'core_update',
    artifactType: 'core',
    targetSlug: DEFAULT_CORE_RELEASE_SLUG,
    targetReleaseId: descriptor.releaseId,
    targetVersion: descriptor.version,
    targetDigest: descriptor.bundleSha256,
    ...(r2StorageBind === true ? { r2StorageBind: true } : {}),
    manifestSha256: null,
    manifestJson: null,
    routesAllowlistJson: null,
    dependenciesJson: null,
    assetIntegrityJson: canonicalJsonSerialize(descriptor.assetIntegrityManifest),
    descriptorJwt,
    targetOriginHost: null,
    resourceRefs: [],
    coreApiVersion: descriptor.version,
    coreApiReleaseDigest: coreApiDigest,
    coreDashboardVersion: descriptor.version,
    coreDashboardReleaseDigest: coreDashDigest,
    expectedOverlayConfigVersion,
    expectedStatus: observed.versionState,
    expectedRevocationEpoch: null,
    expectedDesiredVersion: currentVersion,
    expectedObservedVersion: currentVersion,
    expectedObservedDigest: observed.apiReleaseDigest,
    expectedCoreReleaseVersion: currentVersion,
    expectedPrevCoreApiDigest: observed.apiReleaseDigest,
    expectedPrevCoreDashboardDigest: observed.dashboardReleaseDigest,
    expectedPrevOverlayConfigVersion: observed.overlayConfigVersion,
    expectedPrevOverlayDigest: observed.overlayDigest,
    expectedInstanceBinding: instanceBinding,
    expectedInstalledAppsSnapshot: installedAppsSnapshot,
    materialMetadata,
    quiesceOnDeploy: false,
    createdBySub: actor.sub,
    createdBySid: actor.sid,
    nonce: generateToken(16),
    createdAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlSec * 1000).toISOString(),
  });
  if (!planRes.ok) {
    const err = planRes as { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string };
    return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
  }
  return jsonResponse(201, {
    success: true,
    data: sanitizeOperationForAdmin(planRes.row),
    appCompatibility: appCompat,
    note: 'Core update plan created (not yet executed). Approve and execute via external operator/executor; two-service API + Dashboard rollout is verified independently.',
  });
}

/**
 * Create an immutable signed Core update plan (`webbios-core`, human JWT + `settings:edit`).
 * Binds distinct optional API and Dashboard release identities & overlay configVersion (R2-IR-01).
 */
app.post(
  '/plans',
  authMiddleware,
  checkPermission('settings:edit'),
  createBodyLimitMiddleware({
    maxBytes: MAX_PLAN_BODY_BYTES,
    mode: 'json',
    maxJsonDepth: 6,
    requireNonEmptyJson: true,
  }),
  async (c) => {
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const actor = getHumanPrincipal(c);
    if (!actor) {
      return jsonResponse(403, { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Core update plans require a human session JWT.' });
    }
    const identity = getInstanceIdentity(c.env);
    if (!identity) {
      return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
    }
    await reconcileStuckExecutorUpgradeLocks(c.env.DB, {
      lockKey: identity.lockKey,
      executorDispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
      nowIso: new Date().toISOString(),
    }).catch(() => {});
    const publisherKeys = parseTrustedJwksJson(c.env.RELEASE_PUBLISHER_JWKS_JSON);
    if (!publisherKeys) {
      return jsonResponse(503, { success: false, error_code: 'PUBLISHER_JWKS_UNCONFIGURED', error: 'RELEASE_PUBLISHER_JWKS_JSON is not configured.' });
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(body)) {
      return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    }
    for (const k of Object.keys(body)) {
      if (FORBIDDEN_CALLER_COMPONENT_FIELDS.has(k)) {
        return jsonResponse(400, {
          success: false,
          error_code: 'CALLER_SUPPLIED_COMPONENT_IDENTITY_FORBIDDEN',
          error: `Field "${k}" cannot be supplied by caller; Core component identities are derived strictly from the publisher-signed release descriptor.`,
        });
      }
      if (!ALLOWED_CORE_PLAN_FIELDS.has(k)) {
        return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
      }
    }

    const descriptorJwt = typeof body.signedDescriptorJwt === 'string' ? body.signedDescriptorJwt.trim() : '';
    const r2PlanCheck = await verifyBoundR2BucketsForUpdate(c.env);
    if (r2PlanCheck.ok === false) {
      const r2Err = r2PlanCheck as Extract<typeof r2PlanCheck, { ok: false }>;
      return jsonResponse(r2Err.status, {
        success: false,
        error_code: r2Err.error_code,
        missingBinding: r2Err.missingBinding,
        error: r2Err.error,
      });
    }
    return createVerifiedCoreUpdatePlan({
      env: c.env,
      actor,
      identity,
      publisherKeys,
      descriptorJwt,
      expiresInSeconds: typeof body.expiresInSeconds === 'number' ? body.expiresInSeconds : undefined,
    });
  }
);

/**
 * M1: Shared signed Core descriptor lookup against the real Control Plane channel route
 * (`/api/v1/control-plane/channels/core/{slug}/{channel}`), enforcing bounded JSON fetch,
 * exact version match, and refusal of revoked releases. Used by both `plans/from-catalog` and `storage-bind`.
 */
async function resolveSignedCoreDescriptorFromControlPlane(params: {
  baseUrl: string;
  readToken: string;
  channel: string;
  targetVersion: string;
}): Promise<
  | { ok: true; descriptorJwt: string }
  | { ok: false; status: 404 | 409 | 502 | 503 | 504; code: string; error: string }
> {
  const res = await fetchBoundedControlPlaneJson({
    baseUrl: params.baseUrl,
    pathWithQuery: `/api/v1/control-plane/channels/core/${DEFAULT_CORE_RELEASE_SLUG}/${encodeURIComponent(params.channel)}`,
    bearerToken: params.readToken,
  });
  if (!res.ok) {
    const status = (res.status === 404 || res.status === 502 || res.status === 503 || res.status === 504 ? res.status : 502) as
      | 404
      | 502
      | 503
      | 504;
    const err = res as { ok: false; code: string; error: string };
    return { ok: false, status, code: err.code, error: err.error };
  }
  const payload = (isPlainObject(res.data.data) ? res.data.data : res.data) as Record<string, unknown>;
  const candidates: Record<string, unknown>[] = [];
  if (Array.isArray(payload.availableReleases)) {
    for (const item of payload.availableReleases.slice(0, 25)) {
      if (isPlainObject(item)) candidates.push(item);
    }
  }
  candidates.push(payload);
  const matched = candidates.find((entry) => typeof entry.version === 'string' && entry.version.trim() === params.targetVersion);
  if (!matched) {
    return {
      ok: false,
      status: 404,
      code: 'RELEASE_VERSION_NOT_FOUND',
      error: `Core release version "${params.targetVersion}" was not found on channel "${params.channel}".`,
    };
  }
  if (matched.status === 'revoked') {
    return {
      ok: false,
      status: 409,
      code: 'RELEASE_REVOKED',
      error: `Core release version "${params.targetVersion}" has been revoked.`,
    };
  }
  const descriptorJwt = typeof matched.descriptorJwt === 'string' ? matched.descriptorJwt.trim() : '';
  if (!descriptorJwt) {
    return {
      ok: false,
      status: 502,
      code: 'MISSING_DESCRIPTOR_JWT',
      error: 'Matched release record is missing signed descriptorJwt.',
    };
  }
  return { ok: true, descriptorJwt };
}

/**
 * Server-side catalog-backed Core update plan creation (`POST /v1/admin/updates/plans/from-catalog`).
 * Browser selects only `(channel, targetVersion)`; Core fetches and ES256-verifies the signed
 * Layer 2A descriptor strictly server-side from the configured Control Plane / private release feed.
 */
app.post(
  '/plans/from-catalog',
  authMiddleware,
  checkPermission('settings:edit'),
  createBodyLimitMiddleware({
    maxBytes: 4096,
    mode: 'json',
    maxJsonDepth: 3,
    requireNonEmptyJson: true,
  }),
  async (c) => {
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const actor = getHumanPrincipal(c);
    if (!actor) {
      return jsonResponse(403, { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Core update plans require a human session JWT.' });
    }
    const identity = getInstanceIdentity(c.env);
    if (!identity) {
      return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
    }
    await reconcileStuckExecutorUpgradeLocks(c.env.DB, {
      lockKey: identity.lockKey,
      executorDispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
      nowIso: new Date().toISOString(),
    }).catch(() => {});
    const publisherKeys = parseTrustedJwksJson(c.env.RELEASE_PUBLISHER_JWKS_JSON);
    if (!publisherKeys) {
      return jsonResponse(503, { success: false, error_code: 'PUBLISHER_JWKS_UNCONFIGURED', error: 'RELEASE_PUBLISHER_JWKS_JSON is not configured.' });
    }
    const baseUrl = resolveNormalizedHttpsBaseUrl(c.env.PLATFORM_CONTROL_PLANE_URL);
    const readToken = (c.env.PLATFORM_RELEASE_READ_TOKEN || '').trim();
    if (!baseUrl || !readToken) {
      return jsonResponse(503, {
        success: false,
        deferred: true,
        error_code: 'CONTROL_PLANE_UNCONFIGURED',
        error: 'Control Plane URL or release:read token is not configured for this instance.',
      });
    }
    const r2CatalogPlanCheck = await verifyBoundR2BucketsForUpdate(c.env);
    if (r2CatalogPlanCheck.ok === false) {
      const r2Err = r2CatalogPlanCheck as Extract<typeof r2CatalogPlanCheck, { ok: false }>;
      return jsonResponse(r2Err.status, {
        success: false,
        error_code: r2Err.error_code,
        missingBinding: r2Err.missingBinding,
        error: r2Err.error,
      });
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(body)) {
      return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    }
    for (const k of Object.keys(body)) {
      if (!ALLOWED_CORE_CATALOG_PLAN_FIELDS.has(k)) {
        return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
      }
    }
    const rawChannel = typeof body.channel === 'string' ? body.channel.trim().toLowerCase() : 'preview';
    if (rawChannel === 'stable') {
      return jsonResponse(503, { success: false, deferred: true, error_code: 'STABLE_CHANNEL_DEFERRED', error: 'Stable channel promotion is deferred.' });
    }
    if (!ALLOWED_DISCOVERY_CHANNELS.has(rawChannel)) {
      return jsonResponse(400, { success: false, error_code: 'INVALID_CHANNEL', error: 'Channel must be dev or preview.' });
    }
    const targetVersion = typeof body.targetVersion === 'string' ? body.targetVersion.trim() : '';
    if (!targetVersion || !SAFE_VERSION_RE.test(targetVersion)) {
      return jsonResponse(400, { success: false, error_code: 'INVALID_TARGET_VERSION', error: 'A valid targetVersion SemVer string is required.' });
    }

    const resolved = await resolveSignedCoreDescriptorFromControlPlane({
      baseUrl,
      readToken,
      channel: rawChannel,
      targetVersion,
    });
    if (!resolved.ok) {
      const err = resolved as { ok: false; status: 404 | 409 | 502 | 503 | 504; code: string; error: string };
      return jsonResponse(err.status, {
        success: false,
        error_code: err.code,
        error: err.error,
      });
    }

    return createVerifiedCoreUpdatePlan({
      env: c.env,
      actor,
      identity,
      publisherKeys,
      descriptorJwt: resolved.descriptorJwt,
      expectedTargetVersion: targetVersion,
      expiresInSeconds: typeof body.expiresInSeconds === 'number' ? body.expiresInSeconds : undefined,
    });
  }
);

app.post(
  '/plans/:opId/approve',
  authMiddleware,
  checkPermission('settings:edit'),
  createBodyLimitMiddleware({
    maxBytes: 4096,
    mode: 'json',
    maxJsonDepth: 3,
    requireNonEmptyJson: true,
  }),
  async (c) => {
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const actor = getHumanPrincipal(c);
    if (!actor) {
      return jsonResponse(403, { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Core update approval requires a human session JWT.' });
    }
    const identity = getInstanceIdentity(c.env);
    if (!identity) {
      return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
    }
    await reconcileStuckExecutorUpgradeLocks(c.env.DB, {
      lockKey: identity.lockKey,
      executorDispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
      nowIso: new Date().toISOString(),
    }).catch(() => {});

    let expectedPlanHash = '';
    let approvalTtlSeconds: number | undefined;
    let parsed: unknown;
    try {
      parsed = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(parsed)) return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    for (const k of Object.keys(parsed)) {
      if (!ALLOWED_APPROVE_FIELDS.has(k)) {
        return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
      }
    }
    if (typeof parsed.expectedPlanHash !== 'string' || !parsed.expectedPlanHash.trim()) {
      return jsonResponse(400, {
        success: false,
        error_code: 'MISSING_EXPECTED_PLAN_HASH',
        error: 'Explicit expectedPlanHash is required to approve a Core update plan.',
      });
    }
    expectedPlanHash = parsed.expectedPlanHash.trim();
    if (typeof parsed.approvalTtlSeconds === 'number') approvalTtlSeconds = parsed.approvalTtlSeconds;

    // K15: Re-verify bound R2 buckets right before approving Core update
    const r2ApproveCheck = await verifyBoundR2BucketsForUpdate(c.env);
    if (r2ApproveCheck.ok === false) {
      const r2Err = r2ApproveCheck as Extract<typeof r2ApproveCheck, { ok: false }>;
      return jsonResponse(r2Err.status, {
        success: false,
        error_code: r2Err.error_code,
        missingBinding: r2Err.missingBinding,
        error: r2Err.error,
      });
    }

    const appRes = await approveOperationPlan(c.env.DB, {
      opId: c.req.param('opId'),
      expectedInstanceId: identity.instanceId,
      expectedPlanHash,
      expectedArtifactType: 'core',
      approvedBySub: actor.sub,
      approvedBySid: actor.sid,
      approvalNonce: generateToken(16),
      approvalTtlSeconds,
    });
    if (!appRes.ok) {
      const err = appRes as { ok: false; status: 400 | 403 | 404 | 409 | 500; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }

    const dispatch = await dispatchApprovedOperation({
      enabled: c.env.EXECUTOR_DISPATCH_ENABLED === 'true',
      dispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
      dispatchToken: c.env.EXECUTOR_DISPATCH_TOKEN,
      instanceId: identity.instanceId,
      opId: appRes.row.op_id,
      planHash: appRes.row.plan_hash,
      nowIso: new Date().toISOString(),
    });
    await recordOperationDispatch(c.env.DB, {
      opId: appRes.row.op_id,
      expectedPlanHash: appRes.row.plan_hash,
      dispatch,
    });

    const refreshed = (await c.env.DB.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
      .bind(appRes.row.op_id)
      .first()) as OperationJournalRow;
    const isBudgetExhausted =
      dispatch.accepted === false && dispatch.httpStatus === 429 && dispatch.errorCode === 'DAILY_BUDGET_EXHAUSTED';
    const instanceTimezone = isBudgetExhausted ? await readInstanceTimezoneSetting(c.env.DB) : null;
    return jsonResponse(200, {
      success: true,
      data: sanitizeOperationForAdmin(refreshed),
      dispatch,
      ...(isBudgetExhausted
        ? {
            dailyBudgetExhausted: true,
            resetAtUtc: dispatch.resetAtUtc ?? null,
            instanceTimezone,
          }
        : {}),
    });
  }
);

app.post(
  '/plans/:opId/redispatch',
  authMiddleware,
  checkPermission('settings:edit'),
  async (c) => {
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const actor = getHumanPrincipal(c);
    if (!actor) {
      return jsonResponse(403, { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Re-dispatching plans requires a human session JWT.' });
    }
    const identity = getInstanceIdentity(c.env);
    if (!identity) {
      return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
    }
    await reconcileStuckExecutorUpgradeLocks(c.env.DB, {
      lockKey: identity.lockKey,
      executorDispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
      nowIso: new Date().toISOString(),
    }).catch(() => {});
    const opId = c.req.param('opId');
    const row = (await c.env.DB.prepare(
      `SELECT * FROM wb_operation_journal WHERE op_id = ?1 AND operation_type = 'core_update' LIMIT 1`
    )
      .bind(opId)
      .first()) as OperationJournalRow | null;
    if (!row) return jsonResponse(404, { success: false, error_code: 'OPERATION_NOT_FOUND', error: 'Operation not found' });
    if (row.state !== 'approved') {
      return jsonResponse(409, { success: false, error_code: 'OPERATION_NOT_APPROVED', error: `Only approved operations can be re-dispatched (state=${row.state}).` });
    }
    const nowIso = new Date().toISOString();
    const expiredCheck = await expireUnclaimedApprovedOperationIfNeeded(c.env.DB, row, nowIso);
    if (expiredCheck.expired) {
      return jsonResponse(409, {
        success: false,
        error_code: 'OPERATION_EXPIRED',
        error: 'Approval window expired before executor claim; operation was closed so you can start a fresh update.',
        data: sanitizeOperationForAdmin(expiredCheck.row),
      });
    }
    const dispatch = await dispatchApprovedOperation({
      enabled: c.env.EXECUTOR_DISPATCH_ENABLED === 'true',
      dispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
      dispatchToken: c.env.EXECUTOR_DISPATCH_TOKEN,
      instanceId: identity.instanceId,
      opId: row.op_id,
      planHash: row.plan_hash,
      nowIso,
    });
    await recordOperationDispatch(c.env.DB, {
      opId: row.op_id,
      expectedPlanHash: row.plan_hash,
      dispatch,
    });
    const refreshed = (await c.env.DB.prepare(
      `SELECT * FROM wb_operation_journal WHERE op_id = ?1 AND operation_type = 'core_update' LIMIT 1`
    )
      .bind(row.op_id)
      .first()) as OperationJournalRow;
    const isBudgetExhausted =
      dispatch.accepted === false && dispatch.httpStatus === 429 && dispatch.errorCode === 'DAILY_BUDGET_EXHAUSTED';
    const instanceTimezone = isBudgetExhausted ? await readInstanceTimezoneSetting(c.env.DB) : null;
    return jsonResponse(200, {
      success: true,
      data: sanitizeOperationForAdmin(refreshed),
      dispatch,
      ...(isBudgetExhausted
        ? {
            dailyBudgetExhausted: true,
            resetAtUtc: dispatch.resetAtUtc ?? null,
            instanceTimezone,
          }
        : {}),
    });
  }
);

app.post(
  '/plans/:opId/cancel',
  authMiddleware,
  checkPermission('settings:edit'),
  async (c) => {
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const actor = getHumanPrincipal(c);
    if (!actor) {
      return jsonResponse(403, { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Cancelling plans requires a human session JWT.' });
    }
    const opId = c.req.param('opId');
    let expectedPlanHash: string | null = null;
    try {
      const rawText = await c.req.text();
      if (rawText.trim()) {
        const parsed = JSON.parse(rawText) as Record<string, unknown>;
        if (parsed && typeof parsed === 'object' && typeof parsed.expectedPlanHash === 'string' && parsed.expectedPlanHash.trim()) {
          expectedPlanHash = parsed.expectedPlanHash.trim().toLowerCase();
        }
      }
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body.' });
    }
    const row = (await c.env.DB.prepare(
      `SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`
    )
      .bind(opId)
      .first()) as OperationJournalRow | null;
    if (!row) return jsonResponse(404, { success: false, error_code: 'OPERATION_NOT_FOUND', error: 'Operation not found' });
    if (expectedPlanHash && row.plan_hash.toLowerCase() !== expectedPlanHash) {
      return jsonResponse(409, { success: false, error_code: 'PLAN_HASH_MISMATCH', error: 'expectedPlanHash does not match plan.' });
    }
    const cancelled = await cancelUnclaimedOperationPlan(c.env.DB, row, actor.sub, new Date().toISOString());
    if (!cancelled.ok) {
      const err = cancelled as { ok: false; code: string; error: string };
      return jsonResponse(409, { success: false, error_code: err.code, error: err.error });
    }
    return jsonResponse(200, { success: true, data: sanitizeOperationForAdmin(cancelled.row) });
  }
);

// ============================================================
// Provider-Neutral Authenticated Executor Boundary (D-LC-04)
// ============================================================

app.post(
  '/operations/:opId/claim',
  createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', maxJsonDepth: 3, requireNonEmptyJson: true }),
  async (c) => {
    const reqUrl = new URL(c.req.url);
    const auth = await authenticateExecutorCaller(
      c.env,
      c.req.header('authorization'),
      c.req.header('x-webbios-executor-assertion'),
      'POST',
      reqUrl.pathname
    );
    if (!auth.ok) {
      const err = auth as { ok: false; status: 401 | 503; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const identity = getInstanceIdentity(c.env);
    if (!identity) return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(body)) return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    for (const k of Object.keys(body)) {
      if (!ALLOWED_CLAIM_FIELDS.has(k)) return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
    }
    const publisherKeys = parseTrustedJwksJson(c.env.RELEASE_PUBLISHER_JWKS_JSON);
    if (!publisherKeys) {
      return jsonResponse(503, {
        success: false,
        error_code: 'PUBLISHER_JWKS_UNCONFIGURED',
        error: 'RELEASE_PUBLISHER_JWKS_JSON must be configured to verify release trust at claim time.',
      });
    }
    const customDomainReady =
      (c.env.CORE_DOMAIN_MODE || 'free_domain').trim() === 'custom_domain' &&
      (c.env.CORE_DOMAIN_READINESS || 'pending').trim() === 'verified';
    // Finding 9: For repair plans, re-observe live Dashboard digest before claiming
    let liveDashboardDigest: string | null = null;
    {
      const peekRow = (await c.env.DB
        .prepare(`SELECT steps_json FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
        .bind(c.req.param('opId'))
        .first()) as { steps_json?: string } | null;
      const peekEnv = peekRow?.steps_json ? parseOperationEnvelope(peekRow.steps_json) : null;
      if (peekEnv?.plan?.repair) {
        const obsRes = await observeOperationFromExecutor(c.env, {
          instanceId: identity.instanceId,
          opId: peekEnv.plan.repair.sourceOpId,
          planHash: peekEnv.plan.repair.sourcePlanHash,
        });
        if (!obsRes.ok) {
          const err = obsRes as { ok: false; status: 502 | 503; code: string; error: string };
          return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
        }
        const dash = obsRes.observation.live.dashboard;
        if (dash.status === 'verified' && dash.htmlSha256 && dash.dashboardReleaseDigest && dash.htmlSha256 === dash.dashboardReleaseDigest) {
          liveDashboardDigest = dash.dashboardReleaseDigest;
        }
      }
    }

    const res = await claimOperationPlan(c.env.DB, {
      opId: c.req.param('opId'),
      expectedInstanceId: identity.instanceId,
      expectedPlanHash: typeof body.expectedPlanHash === 'string' ? body.expectedPlanHash.trim() : '',
      claimId: typeof body.claimId === 'string' ? body.claimId.trim() : '',
      claimedBy:
        auth.authMode === 'es256_assertion'
          ? auth.principal
          : typeof body.claimedBy === 'string' && body.claimedBy.trim()
            ? body.claimedBy.trim().slice(0, 64)
            : 'executor',
      claimNonce: typeof body.claimNonce === 'string' ? body.claimNonce.trim() : '',
      resolvePublisherKey: async (kid) => publisherKeys.get(kid) ?? null,
      coreEnv: c.env,
      customDomainReady,
      expectedInstanceBinding: resolveInstanceBindingSnapshot(c.env),
      leaseTtlSeconds: typeof body.leaseTtlSeconds === 'number' ? body.leaseTtlSeconds : undefined,
      liveDashboardDigest,
    });
    if (!res.ok) {
      const err = res as { ok: false; status: 400 | 401 | 404 | 409 | 500 | 503; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    return jsonResponse(200, {
      success: true,
      supportsReturnedReceipt: true,
      data: sanitizeOperationForAdmin(res.row),
      plan: res.envelope.plan,
      approval: res.envelope.approval,
      approvalHash: res.envelope.approvalHash,
      effectiveInstallationEpoch: res.effectiveInstallationEpoch,
      leaseExpiresAt: res.leaseExpiresAt,
    });
  }
);

app.post(
  '/operations/:opId/verifying',
  createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', maxJsonDepth: 3, requireNonEmptyJson: true }),
  async (c) => {
    const reqUrl = new URL(c.req.url);
    const auth = await authenticateExecutorCaller(
      c.env,
      c.req.header('authorization'),
      c.req.header('x-webbios-executor-assertion'),
      'POST',
      reqUrl.pathname
    );
    if (!auth.ok) {
      const err = auth as { ok: false; status: 401 | 503; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const identity = getInstanceIdentity(c.env);
    if (!identity) return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(body)) return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    for (const k of Object.keys(body)) {
      if (!ALLOWED_VERIFY_FIELDS.has(k)) return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
    }
    const res = await markOperationVerifying(c.env.DB, {
      opId: c.req.param('opId'),
      expectedInstanceId: identity.instanceId,
      claimId: typeof body.claimId === 'string' ? body.claimId.trim() : '',
      planHash: typeof body.planHash === 'string' ? body.planHash.trim() : '',
    });
    if (!res.ok) {
      const err = res as { ok: false; status: 400 | 401 | 404 | 409 | 500; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    return jsonResponse(200, { success: true, data: sanitizeOperationForAdmin(res.row) });
  }
);

app.post(
  '/operations/:opId/receipt',
  createBodyLimitMiddleware({ maxBytes: 48 * 1024, mode: 'json', maxJsonDepth: 5, requireNonEmptyJson: true }),
  async (c) => {
    const reqUrl = new URL(c.req.url);
    const auth = await authenticateExecutorCaller(
      c.env,
      c.req.header('authorization'),
      c.req.header('x-webbios-executor-assertion'),
      'POST',
      reqUrl.pathname
    );
    if (!auth.ok) {
      const err = auth as { ok: false; status: 401 | 503; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    const identity = getInstanceIdentity(c.env);
    if (!identity) return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
    const expectedIssuer = (c.env.EXECUTOR_ISSUER || '').trim();
    const adapterKeys = parseTrustedJwksJson(c.env.ADAPTER_SIGNING_JWKS_JSON);
    const publisherKeys = parseTrustedJwksJson(c.env.RELEASE_PUBLISHER_JWKS_JSON);
    if (!expectedIssuer || !adapterKeys || !publisherKeys) {
      return jsonResponse(503, {
        success: false,
        error_code: 'RECEIPT_VERIFICATION_UNCONFIGURED',
        error: 'EXECUTOR_ISSUER, ADAPTER_SIGNING_JWKS_JSON, and RELEASE_PUBLISHER_JWKS_JSON must be configured.',
      });
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(body)) return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    for (const k of Object.keys(body)) {
      if (!ALLOWED_RECEIPT_FIELDS.has(k)) return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
    }
    const receiptJwt = typeof body.receiptJwt === 'string' ? body.receiptJwt.trim() : '';
    const res = await commitOperationReceipt(c.env.DB, {
      opId: c.req.param('opId'),
      receiptJwt,
      expectedIssuer,
      expectedInstanceId: identity.instanceId,
      allowedZoneSuffix: c.env.GATEWAY_ALLOWED_ZONE_SUFFIX,
      expectedInstanceBinding: resolveInstanceBindingSnapshot(c.env),
      resolvePublisherKey: async (kid) => publisherKeys.get(kid) ?? null,
      resolveAdapterKey: async (kid) => adapterKeys.get(kid) ?? null,
    });
    if (!res.ok) {
      const err = res as { ok: false; status: 400 | 401 | 404 | 409 | 500; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    return jsonResponse(200, {
      success: res.finalState === 'succeeded',
      finalState: res.finalState,
      detail: res.detail ?? null,
      data: sanitizeOperationForAdmin(res.row),
    });
  }
);

app.post(
  '/operations/:opId/fence-recovery',
  authMiddleware,
  checkPermission('settings:edit'),
  createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', maxJsonDepth: 3, requireNonEmptyJson: true }),
  async (c) => {
    const actor = getHumanPrincipal(c);
    if (!actor) {
      return jsonResponse(403, {
        success: false,
        error_code: 'HUMAN_SESSION_REQUIRED',
        error: 'Fencing an interrupted execution requires a human session JWT.',
      });
    }
    const identity = getInstanceIdentity(c.env);
    if (!identity) {
      return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });
    }
    await reconcileStuckExecutorUpgradeLocks(c.env.DB, {
      lockKey: identity.lockKey,
      executorDispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
      nowIso: new Date().toISOString(),
    }).catch(() => {});

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(body)) return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    for (const k of Object.keys(body)) {
      if (!ALLOWED_FENCE_RECOVERY_FIELDS.has(k)) {
        return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
      }
    }

    const res = await fenceInterruptedOperationToRecovery(c.env.DB, {
      opId: c.req.param('opId'),
      expectedInstanceId: identity.instanceId,
      expectedPlanHash: typeof body.expectedPlanHash === 'string' ? body.expectedPlanHash : '',
      expectedClaimId: typeof body.expectedClaimId === 'string' ? body.expectedClaimId : '',
      actorSub: actor.sub,
      actorSid: actor.sid,
      resolutionNote: typeof body.resolutionNote === 'string' ? body.resolutionNote : '',
      confirmPhysicalAmbiguity: body.confirmPhysicalAmbiguity === true,
    });
    if (!res.ok) {
      const err = res as { ok: false; status: 400 | 401 | 404 | 409 | 500; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    return jsonResponse(200, { success: true, data: sanitizeOperationForAdmin(res.row) });
  }
);

app.post(
  '/operations/:opId/reconcile',
  authMiddleware,
  checkPermission('settings:edit'),
  createBodyLimitMiddleware({ maxBytes: 8192, mode: 'json', maxJsonDepth: 4, requireNonEmptyJson: true }),
  async (c) => {
    const actor = getHumanPrincipal(c);
    if (!actor) {
      return jsonResponse(403, { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Reconciliation requires a human session JWT.' });
    }
    const identity = getInstanceIdentity(c.env);
    if (!identity) return jsonResponse(503, { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' });

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return jsonResponse(400, { success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' });
    }
    if (!isPlainObject(body)) return jsonResponse(400, { success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' });
    for (const k of Object.keys(body)) {
      if (!ALLOWED_RECONCILE_FIELDS.has(k)) return jsonResponse(400, { success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` });
    }
    const res = await reconcileOperationRecovery(c.env.DB, {
      opId: c.req.param('opId'),
      expectedInstanceId: identity.instanceId,
      actorSub: actor.sub,
      actorSid: actor.sid,
      resolutionNote: typeof body.resolutionNote === 'string' ? body.resolutionNote : '',
      resetAppToDisabled: body.resetAppToDisabled === true,
      confirmExternalExecutorStopped: body.confirmExternalExecutorStopped === true,
      stoppedExecutorEvidence: isPlainObject(body.stoppedExecutorEvidence)
        ? (body.stoppedExecutorEvidence as unknown as StoppedExecutorEvidence)
        : null,
      restoreObservedCore: isPlainObject(body.restoreObservedCore)
        ? (body.restoreObservedCore as unknown as RestoreObservedCoreEvidence)
        : null,
      coreEnv: c.env,
    });
    if (!res.ok) {
      const err = res as { ok: false; status: 400 | 401 | 404 | 409 | 500; code: string; error: string };
      return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
    }
    return jsonResponse(200, { success: true, data: sanitizeOperationForAdmin(res.row) });
  }
);

/**
 * Legacy POST /v1/admin/updates/install — kept permanently fail-closed (503 CORE_UPDATE_DISPATCH_DEFERRED).
 */
app.post(
  '/install',
  authMiddleware,
  checkPermission('settings:edit'),
  createBodyLimitMiddleware({
    maxBytes: MAX_INSTALL_BODY_BYTES,
    mode: 'json',
    maxJsonDepth: MAX_UPDATE_JSON_DEPTH,
    requireNonEmptyJson: true,
  }),
  async (c) => {
    if (!isJsonContentType(c.req.header('content-type'))) {
      return jsonResponse(415, {
        success: false,
        error_code: 'UNSUPPORTED_MEDIA_TYPE',
        error: 'Content-Type must be application/json',
        message: 'Content-Type must be application/json',
      });
    }

    try {
      const body: unknown = await c.req.json();
      if (!isPlainObject(body)) {
        return jsonResponse(400, {
          success: false,
          error_code: 'INVALID_UPDATE_REQUEST',
          error: 'Update request body must be a JSON object',
          message: 'Update request body must be a JSON object',
        });
      }

      for (const key of Object.keys(body)) {
        if (!ALLOWED_INSTALL_KEYS.has(key)) {
          return jsonResponse(400, {
            success: false,
            error_code: 'UNKNOWN_FIELDS',
            error: 'Update request contains unsupported fields',
            message: 'Update request contains unsupported fields',
          });
        }
      }

      const shopId = typeof body.shopId === 'string' ? body.shopId.trim() : '';
      const targetId = typeof body.targetId === 'string' ? body.targetId.trim() : '';
      const version = typeof body.version === 'string' ? body.version.trim() : '';
      const type = typeof body.type === 'string' ? body.type.trim().toLowerCase() : '';
      const rawPrev = body.previousVersion;

      if (!SAFE_IDENTIFIER_RE.test(shopId)) {
        return jsonResponse(400, {
          success: false,
          error_code: 'INVALID_UPDATE_REQUEST',
          error: 'Missing or invalid shopId',
          message: 'Missing or invalid shopId',
        });
      }
      if (!SAFE_IDENTIFIER_RE.test(targetId)) {
        return jsonResponse(400, {
          success: false,
          error_code: 'INVALID_UPDATE_REQUEST',
          error: 'Missing or invalid targetId',
          message: 'Missing or invalid targetId',
        });
      }
      if (!version || version.length > 64 || !SAFE_VERSION_RE.test(version)) {
        return jsonResponse(400, {
          success: false,
          error_code: 'INVALID_UPDATE_REQUEST',
          error: 'Missing or invalid version',
          message: 'Missing or invalid version',
        });
      }
      if (!ALLOWED_UPDATE_TYPES.has(type)) {
        return jsonResponse(400, {
          success: false,
          error_code: 'INVALID_UPDATE_REQUEST',
          error: 'Invalid update type (allowed: core, app, theme)',
          message: 'Invalid update type (allowed: core, app, theme)',
        });
      }
      if (rawPrev !== undefined && rawPrev !== '') {
        if (
          typeof rawPrev !== 'string' ||
          rawPrev.trim().length > 64 ||
          !SAFE_VERSION_RE.test(rawPrev.trim())
        ) {
          return jsonResponse(400, {
            success: false,
            error_code: 'INVALID_UPDATE_REQUEST',
            error: 'Invalid previousVersion format',
            message: 'Invalid previousVersion format',
          });
        }
      }

      const msg =
        'Legacy direct update dispatch is deferred and unavailable. Use signed plans via POST /v1/admin/updates/plans.';
      return jsonResponse(503, {
        success: false,
        deferred: true,
        error_code: 'CORE_UPDATE_DISPATCH_DEFERRED',
        error: msg,
        message: msg,
      });
    } catch {
      return jsonResponse(400, {
        success: false,
        error_code: 'INVALID_JSON_BODY',
        error: 'Malformed JSON request body',
        message: 'Malformed JSON request body',
      });
    }
  }
);

/**
 * POST /v1/admin/updates/upgrade-db — permanently disabled fail-closed (503 HTTP_SCHEMA_UPGRADE_DISABLED).
 */
app.post(
  '/upgrade-db',
  authMiddleware,
  checkPermission('settings:edit'),
  createBodyLimitMiddleware({
    maxBytes: MAX_UPGRADE_DB_BODY_BYTES,
    mode: 'json',
    maxJsonDepth: MAX_UPDATE_JSON_DEPTH,
    requireNonEmptyJson: false,
  }),
  async (c) => {
    try {
      const rawText = await c.req.text();
      if (rawText.trim().length > 0) {
        if (!isJsonContentType(c.req.header('content-type'))) {
          return jsonResponse(415, {
            success: false,
            error_code: 'UNSUPPORTED_MEDIA_TYPE',
            error: 'Content-Type must be application/json',
            message: 'Content-Type must be application/json',
          });
        }
        const parsed: unknown = JSON.parse(rawText);
        if (!isPlainObject(parsed) || Object.keys(parsed).length > 0) {
          return jsonResponse(400, {
            success: false,
            error_code: 'INVALID_UPGRADE_REQUEST',
            error: 'Upgrade request does not accept payload parameters',
            message: 'Upgrade request does not accept payload parameters',
          });
        }
      }

      const msg =
        'HTTP-triggered database schema upgrades are disabled. Apply versioned migrations via approved operator workflows.';
      return jsonResponse(503, {
        success: false,
        deferred: true,
        dataPreserved: true,
        error_code: 'HTTP_SCHEMA_UPGRADE_DISABLED',
        error: msg,
        message: msg,
      });
    } catch {
      return jsonResponse(400, {
        success: false,
        error_code: 'INVALID_JSON_BODY',
        error: 'Malformed JSON request body',
        message: 'Malformed JSON request body',
      });
    }
  }
);

// ─────────────────────────────────────────────────────────────────────────────
// L2 / M1 / M4 / M6: Signed same-version Core R2 storage bind (Dashboard-driven)
// ─────────────────────────────────────────────────────────────────────────────
app.get('/storage-bind/status', authMiddleware, checkPermission('settings:view'), async (c) => {
  try {
    const identity = getInstanceIdentity(c.env);
    const storageConfigured = Boolean(c.env.STORAGE);
    const publicStorageConfigured = Boolean(c.env.PUBLIC_STORAGE);
    const publicCdnUrl = (c.env.CORE_PUBLIC_CDN_URL || '').trim() || null;

    let activeOperation: Record<string, unknown> | null = null;
    let latestOperation: Record<string, unknown> | null = null;
    if (identity) {
      const nowIso = new Date(Date.now()).toISOString();
      // Read only the exact columns and at most 2 storage-bind rows needed.
      const rows = (await c.env.DB.prepare(
        `SELECT op_id, instance_lock_key, operation_type, operation_subtype, target_slug, plan_hash, state, steps_json, created_at, updated_at
         FROM wb_operation_journal
         WHERE instance_lock_key = ?1
           AND operation_type = 'core_update'
           AND (
             json_extract(steps_json, '$.plan.r2StorageBind') IN (1, 'true')
             OR json_extract(steps_json, '$.r2StorageBind') IN (1, 'true')
           )
         ORDER BY created_at DESC
         LIMIT 2`
      )
        .bind(identity.lockKey)
        .all()) as { results?: OperationJournalRow[] };
      for (const rawRow of rows.results ?? []) {
        // M4(b): Expire stale unclaimed approved storage-bind operations immediately
        const row =
          rawRow.state === 'approved'
            ? (await expireUnclaimedApprovedOperationIfNeeded(c.env.DB, rawRow, nowIso)).row
            : rawRow;
        const sanitized = sanitizeOperationForAdmin(row);
        const dispatchAccepted =
          sanitized.dispatch && typeof sanitized.dispatch.accepted === 'boolean'
            ? sanitized.dispatch.accepted
            : null;
        const errorCode =
          (sanitized.receipt as { errorCode?: string | null } | null)?.errorCode ??
          (dispatchAccepted === false ? sanitized.dispatch?.errorCode ?? 'EXECUTOR_DISPATCH_FAILED' : null);
        const summary: Record<string, unknown> = {
          opId: sanitized.opId,
          state: sanitized.state,
          dispatchAccepted,
          errorCode,
          updatedAt: sanitized.updatedAt,
        };
        if (!latestOperation) latestOperation = summary;
        const isActivelyRunning =
          row.state === 'locked_executing' ||
          row.state === 'verifying' ||
          (row.state === 'approved' && dispatchAccepted !== false);
        if (!activeOperation && isActivelyRunning) {
          activeOperation = summary;
        }
      }
    }

    return jsonResponse(200, {
      success: true,
      data: {
        storageConfigured,
        publicStorageConfigured,
        publicCdnUrl,
        bound: storageConfigured && (c.env.CORE_DOMAIN_MODE !== 'custom_domain' || publicStorageConfigured),
        activeOperation,
        latestOperation,
      },
    });
  } catch {
    return jsonResponse(500, {
      success: false,
      error_code: 'STORAGE_BIND_STATUS_FAILED',
      error: 'Failed to read image storage bind status.',
    });
  }
});

app.post('/storage-bind', authMiddleware, checkPermission('settings:edit'), async (c) => {
  const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
  if (!originCheck.ok) {
    const err = originCheck as { ok: false; status: 403; code: string; error: string };
    return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
  }
  const actor = getHumanPrincipal(c);
  if (!actor) {
    return jsonResponse(403, {
      success: false,
      error_code: 'HUMAN_SESSION_REQUIRED',
      error: 'Binding image storage requires a human session JWT.',
    });
  }
  const identity = getInstanceIdentity(c.env);
  if (!identity) {
    return jsonResponse(503, {
      success: false,
      error_code: 'INSTANCE_UNCONFIGURED',
      error: 'CORE_INSTANCE_ID must be configured.',
    });
  }

  // Already bound -> idempotent 200
  if (c.env.STORAGE && (c.env.CORE_DOMAIN_MODE !== 'custom_domain' || c.env.PUBLIC_STORAGE)) {
    return jsonResponse(200, {
      success: true,
      data: {
        alreadyBound: true,
        storageConfigured: true,
        publicStorageConfigured: Boolean(c.env.PUBLIC_STORAGE),
        publicCdnUrl: (c.env.CORE_PUBLIC_CDN_URL || '').trim() || null,
      },
    });
  }

  const nowIso = new Date(Date.now()).toISOString();
  await reconcileStuckExecutorUpgradeLocks(c.env.DB, {
    lockKey: identity.lockKey,
    executorDispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
    nowIso,
  }).catch(() => {});

  // M4(b): Inspect existing active storage-bind operations.
  // - Expire stale unclaimed `approved` operations so they are closed and replaced.
  // - Re-dispatch an unexpired `approved` operation whose previous dispatch was refused/not accepted.
  // - Cancel an expired `planned` operation so it does not block a fresh bind.
  const existingRows = (await c.env.DB.prepare(
    `SELECT op_id, instance_lock_key, operation_type, operation_subtype, target_slug, plan_hash, state, steps_json, created_at, updated_at
     FROM wb_operation_journal
     WHERE instance_lock_key = ?1
       AND operation_type = 'core_update'
       AND state IN ('planned', 'approved', 'locked_executing', 'verifying')
       AND (
         json_extract(steps_json, '$.plan.r2StorageBind') IN (1, 'true')
         OR json_extract(steps_json, '$.r2StorageBind') IN (1, 'true')
       )
     ORDER BY created_at DESC
     LIMIT 5`
  )
    .bind(identity.lockKey)
    .all()) as { results?: OperationJournalRow[] };

  for (const rawRow of existingRows.results ?? []) {
    if (rawRow.state === 'approved') {
      const expCheck = await expireUnclaimedApprovedOperationIfNeeded(c.env.DB, rawRow, nowIso);
      if (expCheck.expired) {
        continue;
      }
      const envObj = parseOperationEnvelope(rawRow.steps_json);
      if (envObj?.dispatch?.accepted !== true) {
        const redispatch = await dispatchApprovedOperation({
          enabled: c.env.EXECUTOR_DISPATCH_ENABLED === 'true',
          dispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
          dispatchToken: c.env.EXECUTOR_DISPATCH_TOKEN,
          instanceId: identity.instanceId,
          opId: rawRow.op_id,
          planHash: rawRow.plan_hash,
          nowIso,
        });
        await recordOperationDispatch(c.env.DB, {
          opId: rawRow.op_id,
          expectedPlanHash: rawRow.plan_hash,
          dispatch: redispatch,
        });
        const refreshed = (await c.env.DB.prepare(
          `SELECT op_id, instance_lock_key, operation_type, operation_subtype, target_slug, plan_hash, state, steps_json, created_at, updated_at
           FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`
        )
          .bind(rawRow.op_id)
          .first()) as OperationJournalRow;
        if (!redispatch.accepted) {
          return jsonResponse(502, {
            success: false,
            error_code: redispatch.errorCode || 'EXECUTOR_DISPATCH_FAILED',
            error: redispatch.note || 'Executor refused the storage-bind dispatch.',
            data: {
              operation: sanitizeOperationForAdmin(refreshed),
              dispatch: redispatch,
            },
          });
        }
        return jsonResponse(200, {
          success: true,
          data: {
            redispatched: true,
            operation: sanitizeOperationForAdmin(refreshed),
            dispatch: redispatch,
          },
        });
      }
      return jsonResponse(200, {
        success: true,
        data: {
          alreadyInProgress: true,
          operation: sanitizeOperationForAdmin(rawRow),
        },
      });
    }
    if (rawRow.state === 'planned') {
      const envObj = parseOperationEnvelope(rawRow.steps_json);
      const planExp = envObj?.plan?.expiresAt;
      if (typeof planExp === 'string' && Number.isFinite(Date.parse(planExp)) && Date.parse(planExp) <= Date.parse(nowIso)) {
        await cancelUnclaimedOperationPlan(c.env.DB, rawRow, actor.sub, nowIso).catch(() => {});
        continue;
      }
      return jsonResponse(200, {
        success: true,
        data: {
          alreadyInProgress: true,
          operation: sanitizeOperationForAdmin(rawRow),
        },
      });
    }
    return jsonResponse(200, {
      success: true,
      data: {
        alreadyInProgress: true,
        operation: sanitizeOperationForAdmin(rawRow),
      },
    });
  }

  const publisherKeys = parseTrustedJwksJson(c.env.RELEASE_PUBLISHER_JWKS_JSON);
  if (!publisherKeys) {
    return jsonResponse(503, {
      success: false,
      error_code: 'PUBLISHER_JWKS_UNCONFIGURED',
      error: 'RELEASE_PUBLISHER_JWKS_JSON is not configured.',
    });
  }
  const baseUrl = resolveNormalizedHttpsBaseUrl(c.env.PLATFORM_CONTROL_PLANE_URL);
  const readToken = (c.env.PLATFORM_RELEASE_READ_TOKEN || '').trim();
  if (!baseUrl || !readToken) {
    return jsonResponse(503, {
      success: false,
      error_code: 'CONTROL_PLANE_UNCONFIGURED',
      error: 'Control Plane URL or release:read token is not configured.',
    });
  }

  const observed = await getObservedCoreState(c.env.DB, c.env);
  const currentVersion = observed.coreReleaseVersion || observed.apiVersion;
  if (!currentVersion) {
    return jsonResponse(503, {
      success: false,
      error_code: 'INSTANCE_CONFIG_INCOMPLETE',
      error: 'Current Core version is unavailable.',
    });
  }

  // M1: Reuse the exact same Control Plane channel lookup (`plans/from-catalog` helper)
  // against `/api/v1/control-plane/channels/core/{slug}/{channel}` reading `descriptorJwt`.
  let signedDescriptorJwt = '';
  for (const ch of ['preview', 'dev'] as const) {
    const resolved = await resolveSignedCoreDescriptorFromControlPlane({
      baseUrl,
      readToken,
      channel: ch,
      targetVersion: currentVersion,
    });
    if (resolved.ok) {
      signedDescriptorJwt = resolved.descriptorJwt;
      break;
    }
    const resolvedErr = resolved as { ok: false; status: 404 | 409 | 502 | 503 | 504; code: string; error: string };
    if (resolvedErr.code === 'RELEASE_REVOKED') {
      return jsonResponse(409, {
        success: false,
        error_code: resolvedErr.code,
        error: resolvedErr.error,
      });
    }
  }
  if (!signedDescriptorJwt) {
    return jsonResponse(502, {
      success: false,
      error_code: 'CORE_DESCRIPTOR_UNAVAILABLE',
      error: `Could not fetch signed Core descriptor for current version "${currentVersion}".`,
    });
  }

  // 1. Create verified same-version r2StorageBind plan
  const planRes = await createVerifiedCoreUpdatePlan({
    env: c.env,
    actor,
    identity,
    publisherKeys,
    descriptorJwt: signedDescriptorJwt,
    expectedTargetVersion: currentVersion,
    r2StorageBind: true,
  });
  if (!planRes.ok) {
    return planRes;
  }
  const planJson = (await planRes.json()) as { data?: { opId?: string; planHash?: string } };
  const opId = planJson.data?.opId || '';
  const planHash = planJson.data?.planHash || '';
  if (!opId || !planHash) {
    return jsonResponse(500, {
      success: false,
      error_code: 'STORAGE_BIND_PLAN_MALFORMED',
      error: 'Created storage-bind plan missing opId or planHash.',
    });
  }

  // 2. Approve plan atomically
  const appRes = await approveOperationPlan(c.env.DB, {
    opId,
    expectedInstanceId: identity.instanceId,
    expectedPlanHash: planHash,
    expectedArtifactType: 'core',
    approvedBySub: actor.sub,
    approvedBySid: actor.sid,
    approvalNonce: generateToken(16),
  });
  if (!appRes.ok) {
    const err = appRes as { ok: false; status: 400 | 403 | 404 | 409 | 500; code: string; error: string };
    return jsonResponse(err.status, { success: false, error_code: err.code, error: err.error });
  }

  // 3. Dispatch to Executor
  const dispatch = await dispatchApprovedOperation({
    enabled: c.env.EXECUTOR_DISPATCH_ENABLED === 'true',
    dispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
    dispatchToken: c.env.EXECUTOR_DISPATCH_TOKEN,
    instanceId: identity.instanceId,
    opId: appRes.row.op_id,
    planHash: appRes.row.plan_hash,
    nowIso: new Date().toISOString(),
  });
  await recordOperationDispatch(c.env.DB, {
    opId: appRes.row.op_id,
    expectedPlanHash: appRes.row.plan_hash,
    dispatch,
  });

  const refreshed = (await c.env.DB.prepare(
    `SELECT op_id, instance_lock_key, operation_type, operation_subtype, target_slug, plan_hash, state, steps_json, created_at, updated_at
     FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`
  )
    .bind(appRes.row.op_id)
    .first()) as OperationJournalRow;

  if (!dispatch.accepted) {
    return jsonResponse(502, {
      success: false,
      error_code: dispatch.errorCode || 'EXECUTOR_DISPATCH_FAILED',
      error: dispatch.note || 'Executor refused the storage-bind dispatch.',
      data: {
        operation: sanitizeOperationForAdmin(refreshed),
        dispatch,
      },
    });
  }

  return jsonResponse(200, {
    success: true,
    data: {
      operation: sanitizeOperationForAdmin(refreshed),
      dispatch,
    },
  });
});

export default app;
