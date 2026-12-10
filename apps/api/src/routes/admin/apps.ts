import { Hono } from 'hono';
import { ulid } from 'ulid';
import { Env } from '../../bindings';
import { authMiddleware } from '../../middlewares/auth';
import { checkPermission } from '../../middlewares/rbac';
import { createBodyLimitMiddleware } from '../../middlewares/body-limit';
import { validatePublicEs256Jwk } from '../../foundation/delegation-jwt';
import { activateAppClientKey, registerAppClientKey } from '../../foundation/key-lifecycle';
import {
  compareSemVer,
  isValidCanonicalReleaseSlug,
  satisfiesSemVerRange,
  verifySignedReleaseDescriptor,
} from '../../foundation/manifest-validator';
import {
  LocalInstallationRecord,
  OperationJournalRow,
  RetainedResourceSnapshotEntry,
  approveOperationPlan,
  canonicalJsonSerialize,
  captureDependencySnapshot,
  checkLocalResourceOwnershipConflicts,
  checkRequiredDependencies,
  createOperationPlan,
  disableLocalInstallationGuarded,
  dispatchApprovedOperation,
  enableLocalInstallationGuarded,
  fetchBoundedControlPlaneJson,
  getObservedCoreState,
  isValidProvisionedOriginHost,
  listLocalResources,
  parseTrustedJwksJson,
  recordOperationDispatch,
  resolveNormalizedHttpsBaseUrl,
  sanitizeOperationForAdmin,
  uninstallLocalInstallationGuarded,
  validateAppResourceRefsAgainstManifest,
  validateRetainedResourcesForReinstall,
  verifySignedAppManifestSource,
} from '../../foundation/registry-repo';
import { generateToken } from '../../utils/crypto';

const MAX_PLAN_BODY_BYTES = 128 * 1024;
const ALLOWED_DISCOVERY_CHANNELS = new Set(['dev', 'preview']);
const ALLOWED_PLAN_OPS = new Set(['install', 'update', 'reinstall']);
const ALLOWED_PLAN_FIELDS = new Set([
  'operationType',
  'signedDescriptorJwt',
  'manifest',
  'targetOriginHost',
  'resourceRefs',
  'quiesceOnDeploy',
  'expiresInSeconds',
]);
const ALLOWED_APPROVE_FIELDS = new Set(['expectedPlanHash', 'approvalTtlSeconds']);
const ALLOWED_CLIENT_KEY_FIELDS = new Set(['kid', 'publicJwk', 'activate', 'overlapSeconds']);
const SAFE_RESOURCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,127}$/;
const KID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$/;
const SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;

const SECURITY_HEADERS = {
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
} as const;

function getInstanceIdentity(env: Env): { instanceId: string; lockKey: string } | null {
  const instanceId = (env.CORE_INSTANCE_ID || '').trim();
  if (!instanceId) return null;
  return { instanceId, lockKey: `instance:${instanceId}` };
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

function isCustomDomainTransportReady(env: Env): boolean {
  const mode = (env.CORE_DOMAIN_MODE || 'free_domain').trim();
  const readiness = (env.CORE_DOMAIN_READINESS || 'pending').trim();
  return mode === 'custom_domain' && readiness === 'verified';
}

const app = new Hono<{ Bindings: Env }>();

app.onError((_err, _c) => {
  return new Response(
    JSON.stringify({
      success: false,
      error_code: 'ADMIN_APPS_INTERNAL_ERROR',
      error: 'Internal error processing application lifecycle request.',
    }),
    {
      status: 500,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        ...SECURITY_HEADERS,
      },
    }
  );
});

app.use('*', authMiddleware);

/**
 * Legacy unverified app install route — permanently disabled fail-closed (RPL-03).
 * Replaces legacy Cloudflare Pages provisioning, hardcoded vertical SQL DDL, and
 * fire-and-forget Platform dispatch that previously emitted fake success.
 */
app.post('/install', checkPermission('apps:manage'), (c) => {
  return c.json(
    {
      success: false,
      deferred: true,
      error_code: 'LEGACY_APP_INSTALL_DISABLED',
      error:
        'Legacy /v1/admin/apps/install is disabled fail-closed. Create and approve a signed plan via POST /v1/admin/apps/plans.',
    },
    503,
    SECURITY_HEADERS
  );
});

/**
 * Legacy unverified app update route — permanently disabled fail-closed (RPL-03).
 * Eliminates mutating version/menus and returning fake active status without verified deploy.
 */
app.post('/update', checkPermission('apps:manage'), (c) => {
  return c.json(
    {
      success: false,
      deferred: true,
      error_code: 'LEGACY_APP_UPDATE_DISABLED',
      error:
        'Legacy /v1/admin/apps/update is disabled fail-closed. Create and approve a signed plan via POST /v1/admin/apps/plans.',
    },
    503,
    SECURITY_HEADERS
  );
});

/**
 * List authoritative Local Installation Registry records (zero outbound Control Plane call,
 * preserving Platform offline independence per AR-06).
 */
app.get('/', checkPermission('apps:view'), async (c) => {
  try {
    const rows = await c.env.DB.prepare(
      `SELECT i.*, h.origin_host, h.status AS host_status, h.worker_script_id
       FROM wb_local_installations i
       LEFT JOIN wb_provisioned_hosts h ON h.slug = i.slug
       ORDER BY i.slug ASC`
    ).all();

    const resCounts = await c.env.DB.prepare(
      `SELECT slug,
              SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_count,
              SUM(CASE WHEN status = 'retained' THEN 1 ELSE 0 END) AS retained_count
       FROM wb_local_resources
       GROUP BY slug`
    ).all();
    const countMap = new Map<string, { active: number; retained: number }>();
    for (const r of (resCounts.results ?? []) as Array<{ slug: string; active_count: number; retained_count: number }>) {
      countMap.set(r.slug, { active: Number(r.active_count ?? 0), retained: Number(r.retained_count ?? 0) });
    }

    const data = ((rows.results ?? []) as unknown as Array<
      LocalInstallationRecord & { origin_host: string | null; host_status: string | null; worker_script_id: string | null }
    >).map((row) => {
      let name = row.slug;
      let publisher = 'unknown';
      let dependencies: unknown = { required: [], optional: [] };
      let metadataCorrupt = false;
      try {
        const m = JSON.parse(row.manifest_json) as { identity?: { name?: string; publisher?: string } };
        if (m.identity?.name) name = m.identity.name;
        if (m.identity?.publisher) publisher = m.identity.publisher;
      } catch {
        metadataCorrupt = true;
      }
      try {
        dependencies = JSON.parse(row.dependencies_json);
      } catch {
        metadataCorrupt = true;
        dependencies = { required: [], optional: [] };
      }
      const counts = countMap.get(row.slug) ?? { active: 0, retained: 0 };
      const inSync =
        !metadataCorrupt &&
        row.observed_version !== null &&
        row.observed_digest !== null &&
        row.observed_version === row.desired_version &&
        row.observed_digest === row.desired_digest;
      return {
        id: row.slug,
        slug: row.slug,
        name,
        publisher,
        metadataCorrupt,
        releaseId: row.release_id,
        desiredVersion: row.desired_version,
        observedVersion: row.observed_version,
        version: row.observed_version ?? row.desired_version,
        desiredDigest: row.desired_digest,
        observedDigest: row.observed_digest,
        inSync,
        status: row.status,
        revocationEpoch: row.revocation_epoch,
        originHost: row.origin_host ?? null,
        hostStatus: row.host_status ?? null,
        workerScriptId: row.worker_script_id ?? null,
        activeResourcesCount: counts.active,
        retainedResourcesCount: counts.retained,
        dependencies,
        lastReadinessAt: row.last_readiness_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });

    return c.json({ success: true, data }, 200, SECURITY_HEADERS);
  } catch {
    return c.json({ success: false, error: 'Failed to load installed applications' }, 500, SECURITY_HEADERS);
  }
});

/**
 * Authenticated update check comparing Local Registry observed/desired versions against the
 * configured Control Plane channel (`dev` or `preview`). Fails closed if unconfigured/offline.
 */
app.get('/check-updates', checkPermission('apps:view'), async (c) => {
  const rawChannel = (c.req.query('channel') || 'preview').trim().toLowerCase();
  if (rawChannel === 'stable') {
    return c.json(
      { success: false, deferred: true, error_code: 'STABLE_CHANNEL_DEFERRED', error: 'Stable channel is deferred' },
      503,
      SECURITY_HEADERS
    );
  }
  if (!ALLOWED_DISCOVERY_CHANNELS.has(rawChannel)) {
    return c.json({ success: false, error_code: 'INVALID_CHANNEL', error: 'Channel must be dev or preview' }, 400, SECURITY_HEADERS);
  }

  const baseUrl = resolveNormalizedHttpsBaseUrl(c.env?.PLATFORM_CONTROL_PLANE_URL);
  const readToken = (c.env?.PLATFORM_RELEASE_READ_TOKEN || '').trim();
  if (!baseUrl || !readToken) {
    return c.json(
      {
        success: false,
        deferred: true,
        error_code: 'CONTROL_PLANE_UNCONFIGURED',
        error: 'Control Plane URL or release:read token is not configured.',
      },
      503,
      SECURITY_HEADERS
    );
  }

  const res = await fetchBoundedControlPlaneJson({
    baseUrl,
    pathWithQuery: `/api/v1/control-plane/catalog?artifactType=app&channel=${encodeURIComponent(rawChannel)}&limit=50`,
    bearerToken: readToken,
  });
  if (!res.ok) {
    const err = res as { ok: false; code: string; error: string };
    return c.json({ success: false, error_code: err.code, error: err.error }, 503, SECURITY_HEADERS);
  }

  const catalogItems = (Array.isArray(res.data.items) ? res.data.items : Array.isArray(res.data.data) ? res.data.data : []) as Array<{
    slug?: string;
    version?: string;
    latestVersion?: string;
    status?: string;
  }>;

  const installedRows = await c.env.DB.prepare(
    `SELECT slug, desired_version, observed_version, status FROM wb_local_installations WHERE status != 'uninstalled'`
  ).all();

  const updates: Array<{ slug: string; currentVersion: string; candidateVersion: string; channel: string }> = [];
  for (const row of (installedRows.results ?? []) as Array<{
    slug: string;
    desired_version: string;
    observed_version: string | null;
    status: string;
  }>) {
    const entry = catalogItems.find((item) => item && item.slug === row.slug && item.status !== 'revoked');
    const candidate = (entry?.latestVersion || entry?.version || '').trim();
    const current = (row.observed_version || row.desired_version).trim();
    if (!candidate) continue;
    try {
      if (compareSemVer(candidate, current) > 0) {
        updates.push({ slug: row.slug, currentVersion: current, candidateVersion: candidate, channel: rawChannel });
      }
    } catch {
      // Skip non-SemVer entries fail-closed
    }
  }

  return c.json({ success: true, channel: rawChannel, data: updates }, 200, SECURITY_HEADERS);
});

app.get('/operations', checkPermission('apps:view'), async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT * FROM wb_operation_journal WHERE operation_type != 'core_update' ORDER BY created_at DESC LIMIT 50`
  ).all();
  const data = ((rows.results ?? []) as unknown as OperationJournalRow[]).map(sanitizeOperationForAdmin);
  return c.json({ success: true, data }, 200, SECURITY_HEADERS);
});

app.get('/operations/:opId', checkPermission('apps:view'), async (c) => {
  const opId = c.req.param('opId');
  const row = (await c.env.DB.prepare(
    `SELECT * FROM wb_operation_journal WHERE op_id = ?1 AND operation_type != 'core_update' LIMIT 1`
  )
    .bind(opId)
    .first()) as OperationJournalRow | null;
  if (!row) {
    return c.json({ success: false, error_code: 'OPERATION_NOT_FOUND', error: 'Operation not found' }, 404, SECURITY_HEADERS);
  }
  return c.json({ success: true, data: sanitizeOperationForAdmin(row) }, 200, SECURITY_HEADERS);
});

/**
 * Create an immutable, integrity-hashed App lifecycle operation plan (`install` | `update` | `reinstall`).
 * Human JWT only; enforces signed Layer 2A descriptor, Manifest v2.0.0, Core SemVer compatibility,
 * required dependency contracts, transport mode preflight (T2 Basic Mode blocks until custom_domain verified),
 * anti-downgrade, retained-resource parity on reinstall, and per-instance lock/recovery checks.
 */
app.post(
  '/plans',
  checkPermission('apps:manage'),
  createBodyLimitMiddleware({
    maxBytes: MAX_PLAN_BODY_BYTES,
    mode: 'json',
    maxJsonDepth: 10,
    requireNonEmptyJson: true,
  }),
  async (c) => {
    const actor = getHumanPrincipal(c);
    if (!actor) {
      return c.json(
        { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Creating lifecycle plans requires a human session JWT.' },
        403,
        SECURITY_HEADERS
      );
    }
    const identity = getInstanceIdentity(c.env);
    if (!identity) {
      return c.json(
        { success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' },
        503,
        SECURITY_HEADERS
      );
    }

    const publisherKeys = parseTrustedJwksJson(c.env.RELEASE_PUBLISHER_JWKS_JSON);
    if (!publisherKeys) {
      return c.json(
        { success: false, error_code: 'PUBLISHER_JWKS_UNCONFIGURED', error: 'RELEASE_PUBLISHER_JWKS_JSON is not configured or invalid.' },
        503,
        SECURITY_HEADERS
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' }, 400, SECURITY_HEADERS);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ success: false, error_code: 'INVALID_PLAN_BODY', error: 'Body must be a JSON object' }, 400, SECURITY_HEADERS);
    }
    const rec = body as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (!ALLOWED_PLAN_FIELDS.has(key)) {
        return c.json({ success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${key}` }, 400, SECURITY_HEADERS);
      }
    }

    const operationType = typeof rec.operationType === 'string' ? rec.operationType.trim().toLowerCase() : '';
    if (operationType === 'rollback') {
      return c.json(
        { success: false, deferred: true, error_code: 'ROLLBACK_DEFERRED', error: 'Automated or self-approved rollback is deferred.' },
        503,
        SECURITY_HEADERS
      );
    }
    if (!ALLOWED_PLAN_OPS.has(operationType)) {
      return c.json(
        { success: false, error_code: 'INVALID_OPERATION_TYPE', error: 'operationType must be install, update, or reinstall' },
        400,
        SECURITY_HEADERS
      );
    }

    // Enforce default T2 Basic Mode honestly until a domainless transport contract is ratified (R2-IR-03/04)
    if (!isCustomDomainTransportReady(c.env)) {
      return c.json(
        {
          success: false,
          error_code: 'CUSTOM_DOMAIN_REQUIRED',
          error:
            'Instance is running in T2 Basic Mode (free_domain or unverified custom_domain). Per-App Custom Domain transport requires a verified custom domain.',
        },
        409,
        SECURITY_HEADERS
      );
    }

    const signedDescriptorJwt = typeof rec.signedDescriptorJwt === 'string' ? rec.signedDescriptorJwt.trim() : '';
    const descRes = await verifySignedReleaseDescriptor({
      descriptorJwt: signedDescriptorJwt,
      resolvePublisherKey: async (kid) => publisherKeys.get(kid) ?? null,
    });
    if (!descRes.ok) {
      const err = descRes as { ok: false; code: string; error: string };
      return c.json({ success: false, error_code: err.code, error: err.error }, 400, SECURITY_HEADERS);
    }
    const { descriptor } = descRes;
    if (descriptor.artifactType !== 'app' || !isValidCanonicalReleaseSlug(descriptor.slug)) {
      return c.json(
        { success: false, error_code: 'NOT_AN_APP_DESCRIPTOR', error: 'Descriptor must reference a canonical app slug' },
        400,
        SECURITY_HEADERS
      );
    }

    // Verify exact publisher-signed UTF-8 app.manifest.json bytes BEFORE JSON parse or v2 validation (LC2-R11-OBS-02)
    const manifestRes = await verifySignedAppManifestSource({
      manifestSource: rec.manifest,
      descriptor,
    });
    if (!manifestRes.ok) {
      const err = manifestRes as { ok: false; code: string; error: string; details?: string[] };
      return c.json(
        {
          success: false,
          error_code: err.code,
          error: err.error,
          ...(err.details ? { details: err.details } : {}),
        },
        400,
        SECURITY_HEADERS
      );
    }
    const { manifest, manifestSource, manifestSha256 } = manifestRes;

    // Target originHost & zone suffix validation strictly preserves ADR-TRANSPORT-001 (T2 mandatory binding)
    if (typeof rec.targetOriginHost !== 'string' || !rec.targetOriginHost.trim()) {
      return c.json(
        {
          success: false,
          error_code: 'TARGET_ORIGIN_HOST_REQUIRED',
          error: 'T2 custom_domain plans require an explicit targetOriginHost bound inside the plan hash.',
        },
        400,
        SECURITY_HEADERS
      );
    }
    const hostRes = isValidProvisionedOriginHost(rec.targetOriginHost, c.env.GATEWAY_ALLOWED_ZONE_SUFFIX, {
      requireZoneSuffix: true,
    });
    if (!hostRes.ok) {
      return c.json({ success: false, error_code: 'INVALID_ORIGIN_HOST', error: (hostRes as { ok: false; error: string }).error }, 400, SECURITY_HEADERS);
    }
    const normalizedOriginHost = hostRes.normalizedHost;

    // Core compatibility & aligned state check against observed runtime Core state (LC-R3-01 / LC-AUD-07)
    const observedCore = await getObservedCoreState(c.env.DB, c.env);
    if (
      observedCore.versionState === 'db_error' ||
      observedCore.versionState === 'corrupt_state'
    ) {
      return c.json(
        {
          success: false,
          error_code: observedCore.errorCode || 'OBSERVED_CORE_STATE_UNVERIFIABLE',
          error: 'Cannot plan app lifecycle operation while Core observed runtime state is unreadable or corrupt.',
        },
        503,
        SECURITY_HEADERS
      );
    }
    if (observedCore.versionState === 'intermediate_mismatch') {
      return c.json(
        {
          success: false,
          error_code: 'CORE_STATE_NOT_ALIGNED',
          error: 'Cannot plan app lifecycle operation while Core is in intermediate_mismatch.',
        },
        409,
        SECURITY_HEADERS
      );
    }
    const activeCoreVersion = observedCore.coreReleaseVersion || observedCore.apiVersion;
    if (!activeCoreVersion) {
      return c.json(
        { success: false, error_code: 'CORE_VERSION_UNVERIFIED', error: 'Cannot verify compatibility without authoritative observed Core version.' },
        409,
        SECURITY_HEADERS
      );
    }
    if (!satisfiesSemVerRange(activeCoreVersion, manifest.compatibility.core)) {
      return c.json(
        {
          success: false,
          error_code: 'INCOMPATIBLE_CORE_VERSION',
          error: `App requires Core "${manifest.compatibility.core}", observed Core is "${activeCoreVersion}".`,
        },
        409,
        SECURITY_HEADERS
      );
    }

    // Required dependency contracts check (DP-01..03)
    const depCheck = await checkRequiredDependencies(c.env.DB, manifest.dependencies.required);
    if (!depCheck.ok) {
      return c.json(
        {
          success: false,
          error_code: 'MISSING_REQUIRED_DEPENDENCY',
          error: 'One or more required dependency contracts are missing or inactive.',
          details: (depCheck as { ok: false; missing: unknown[] }).missing,
        },
        409,
        SECURITY_HEADERS
      );
    }

    const existing = (await c.env.DB.prepare(`SELECT * FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
      .bind(descriptor.slug)
      .first()) as LocalInstallationRecord | null;

    if (existing?.status === 'recovery_required') {
      return c.json(
        { success: false, error_code: 'APP_RECOVERY_REQUIRED', error: `App "${descriptor.slug}" requires operator reconciliation before new operations.` },
        409,
        SECURITY_HEADERS
      );
    }
    if (operationType === 'install' && existing) {
      return c.json(
        {
          success: false,
          error_code: 'APP_ALREADY_EXISTS',
          error:
            existing.status === 'uninstalled'
              ? `App "${descriptor.slug}" has a retained tombstone; use operationType "reinstall".`
              : `App "${descriptor.slug}" is already installed (${existing.status}); use operationType "update".`,
        },
        409,
        SECURITY_HEADERS
      );
    }
    if (operationType === 'update') {
      if (!existing || existing.status === 'uninstalled') {
        return c.json({ success: false, error_code: 'APP_NOT_INSTALLED', error: `App "${descriptor.slug}" is not currently installed.` }, 404, SECURITY_HEADERS);
      }
      if (compareSemVer(descriptor.version, existing.desired_version) <= 0) {
        return c.json(
          {
            success: false,
            error_code: 'DOWNGRADE_BLOCKED',
            error: `Target version "${descriptor.version}" must be strictly greater than "${existing.desired_version}".`,
          },
          409,
          SECURITY_HEADERS
        );
      }
    }

    const resourceRefs: Array<{ logicalName: string; resourceType: 'd1' | 'r2' | 'kv'; physicalRef: string }> = [];
    if (rec.resourceRefs !== undefined) {
      if (!Array.isArray(rec.resourceRefs) || rec.resourceRefs.length > 16) {
        return c.json({ success: false, error_code: 'INVALID_RESOURCE_REFS', error: 'resourceRefs must be an array of at most 16 items' }, 400, SECURITY_HEADERS);
      }
      for (const item of rec.resourceRefs) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          return c.json({ success: false, error_code: 'INVALID_RESOURCE_REFS', error: 'Invalid resourceRef entry' }, 400, SECURITY_HEADERS);
        }
        const entry = item as Record<string, unknown>;
        const logicalName = typeof entry.logicalName === 'string' ? entry.logicalName.trim() : '';
        const physicalRef = typeof entry.physicalRef === 'string' ? entry.physicalRef.trim() : '';
        if (
          !SAFE_RESOURCE_ID_RE.test(logicalName) ||
          !SAFE_RESOURCE_ID_RE.test(physicalRef) ||
          (entry.resourceType !== 'd1' && entry.resourceType !== 'r2' && entry.resourceType !== 'kv')
        ) {
          return c.json(
            {
              success: false,
              error_code: 'INVALID_RESOURCE_REFS',
              error: 'Each resourceRef needs valid logicalName, resourceType (d1|r2|kv), and physicalRef',
            },
            400,
            SECURITY_HEADERS
          );
        }
        resourceRefs.push({
          logicalName,
          resourceType: entry.resourceType,
          physicalRef,
        });
      }
    }

    // Validate resourceRefs against publisher-verified manifest declarations (incl. empty stateless set & duplicates)
    const resourceDeclCheck = validateAppResourceRefsAgainstManifest({
      manifest,
      resourceRefs,
      sourceLabel: 'plan',
    });
    if (!resourceDeclCheck.ok) {
      const err = resourceDeclCheck as { ok: false; code: string; error: string };
      return c.json({ success: false, error_code: err.code, error: err.error }, 400, SECURITY_HEADERS);
    }

    let retainedResources: unknown[] = [];
    let expectedRetainedResourcesSnapshot: RetainedResourceSnapshotEntry[] | undefined;
    if (operationType === 'reinstall') {
      if (!existing || existing.status !== 'uninstalled') {
        return c.json(
          { success: false, error_code: 'APP_NOT_UNINSTALLED', error: `Reinstall requires app "${descriptor.slug}" to be in "uninstalled" state.` },
          409,
          SECURITY_HEADERS
        );
      }
      if (compareSemVer(descriptor.version, existing.desired_version) < 0) {
        return c.json(
          {
            success: false,
            error_code: 'DOWNGRADE_BLOCKED',
            error: `Reinstall version "${descriptor.version}" cannot be lower than previously installed "${existing.desired_version}".`,
          },
          409,
          SECURITY_HEADERS
        );
      }
      const retainCheck = await validateRetainedResourcesForReinstall(c.env.DB, descriptor.slug, resourceDeclCheck.normalized);
      if (!retainCheck.ok) {
        const err = retainCheck as { ok: false; code: string; error: string };
        return c.json({ success: false, error_code: err.code, error: err.error }, 409, SECURITY_HEADERS);
      }
      expectedRetainedResourcesSnapshot = retainCheck.retained.map((r) => ({
        logicalName: r.logical_name,
        resourceType: r.resource_type,
        physicalRef: r.physical_ref,
        status: r.status,
      }));
      retainedResources = retainCheck.retained.map((r) => ({
        logicalName: r.logical_name,
        resourceType: r.resource_type,
        status: r.status,
      }));
    }

    // Enforce cross-owner (active + retained) & same-owner physical resource ownership exclusivity
    const ownershipCheck = await checkLocalResourceOwnershipConflicts(c.env.DB, {
      targetSlug: descriptor.slug,
      resourceRefs: resourceDeclCheck.normalized,
    });
    if (!ownershipCheck.ok) {
      const err = ownershipCheck as { ok: false; code: string; error: string };
      return c.json({ success: false, error_code: err.code, error: err.error }, 409, SECURITY_HEADERS);
    }

    const expectedDependencySnapshot = await captureDependencySnapshot(c.env.DB, manifest.dependencies.required);
    const nowMs = Date.now();
    const ttlRaw = typeof rec.expiresInSeconds === 'number' ? rec.expiresInSeconds : 900;
    const ttlSec = Math.max(60, Math.min(3600, Math.floor(ttlRaw)));
    const opId = `op_${ulid()}`;

    const planRes = await createOperationPlan(c.env.DB, {
      schemaVersion: '1.0.0',
      opId,
      instanceId: identity.instanceId,
      instanceLockKey: identity.lockKey,
      operationType: operationType as 'install' | 'update' | 'reinstall',
      artifactType: 'app',
      targetSlug: descriptor.slug,
      targetReleaseId: descriptor.releaseId,
      targetVersion: descriptor.version,
      targetDigest: descriptor.bundleSha256,
      manifestSha256,
      manifestJson: manifestSource,
      routesAllowlistJson: canonicalJsonSerialize(manifest.backend?.routes ?? { public: [], admin: [] }),
      dependenciesJson: canonicalJsonSerialize(manifest.dependencies),
      assetIntegrityJson: canonicalJsonSerialize(descriptor.assetIntegrityManifest),
      descriptorJwt: signedDescriptorJwt,
      targetOriginHost: normalizedOriginHost,
      resourceRefs: resourceDeclCheck.normalized,
      coreApiVersion: observedCore.apiVersion,
      coreApiReleaseDigest: observedCore.apiReleaseDigest,
      coreDashboardVersion: observedCore.dashboardVersion,
      coreDashboardReleaseDigest: observedCore.dashboardReleaseDigest,
      expectedOverlayConfigVersion: observedCore.overlayConfigVersion,
      expectedStatus: existing?.status ?? 'not_installed',
      expectedRevocationEpoch: existing?.revocation_epoch ?? null,
      expectedDesiredVersion: existing?.desired_version ?? null,
      expectedObservedVersion: existing?.observed_version ?? null,
      expectedObservedDigest: existing?.observed_digest ?? null,
      expectedCoreReleaseVersion: activeCoreVersion,
      expectedDependencySnapshot,
      ...(expectedRetainedResourcesSnapshot !== undefined ? { expectedRetainedResourcesSnapshot } : {}),
      quiesceOnDeploy: Boolean(rec.quiesceOnDeploy === true),
      createdBySub: actor.sub,
      createdBySid: actor.sid,
      nonce: generateToken(16),
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlSec * 1000).toISOString(),
    });

    if (!planRes.ok) {
      const err = planRes as { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string };
      return c.json({ success: false, error_code: err.code, error: err.error }, err.status, SECURITY_HEADERS);
    }

    return c.json(
      {
        success: true,
        data: sanitizeOperationForAdmin(planRes.row),
        retainedResources,
        note: 'Plan created in "planned" state (zero deployment executed). Approve and execute via an authorized executor.',
      },
      201,
      SECURITY_HEADERS
    );
  }
);

app.post(
  '/plans/:opId/approve',
  checkPermission('apps:manage'),
  createBodyLimitMiddleware({
    maxBytes: 4096,
    mode: 'json',
    maxJsonDepth: 3,
    requireNonEmptyJson: true,
  }),
  async (c) => {
    const actor = getHumanPrincipal(c);
    if (!actor) {
      return c.json(
        { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Approving lifecycle plans requires a human session JWT.' },
        403,
        SECURITY_HEADERS
      );
    }
    const identity = getInstanceIdentity(c.env);
    if (!identity) {
      return c.json({ success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' }, 503, SECURITY_HEADERS);
    }

    let expectedPlanHash = '';
    let approvalTtlSeconds: number | undefined;
    let parsed: unknown;
    try {
      parsed = await c.req.json();
    } catch {
      return c.json({ success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' }, 400, SECURITY_HEADERS);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return c.json({ success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' }, 400, SECURITY_HEADERS);
    }
    for (const k of Object.keys(parsed as Record<string, unknown>)) {
      if (!ALLOWED_APPROVE_FIELDS.has(k)) {
        return c.json({ success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` }, 400, SECURITY_HEADERS);
      }
    }
    const p = parsed as Record<string, unknown>;
    if (typeof p.expectedPlanHash !== 'string' || !p.expectedPlanHash.trim()) {
      return c.json(
        { success: false, error_code: 'MISSING_EXPECTED_PLAN_HASH', error: 'Explicit expectedPlanHash is required to approve a plan.' },
        400,
        SECURITY_HEADERS
      );
    }
    expectedPlanHash = p.expectedPlanHash.trim();
    if (typeof p.approvalTtlSeconds === 'number') approvalTtlSeconds = p.approvalTtlSeconds;

    const opId = c.req.param('opId');
    const appRes = await approveOperationPlan(c.env.DB, {
      opId,
      expectedInstanceId: identity.instanceId,
      expectedPlanHash,
      expectedArtifactType: 'app',
      approvedBySub: actor.sub,
      approvedBySid: actor.sid,
      approvalNonce: generateToken(16),
      approvalTtlSeconds,
    });
    if (!appRes.ok) {
      const err = appRes as { ok: false; status: 400 | 403 | 404 | 409 | 500; code: string; error: string };
      return c.json({ success: false, error_code: err.code, error: err.error }, err.status, SECURITY_HEADERS);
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

    return c.json(
      {
        success: true,
        data: sanitizeOperationForAdmin(refreshed),
        dispatch,
      },
      200,
      SECURITY_HEADERS
    );
  }
);

async function handleDisable(c: any, slug: string) {
  const actor = getHumanPrincipal(c);
  if (!actor) {
    return c.json(
      { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Disabling apps requires a human session JWT.' },
      403,
      SECURITY_HEADERS
    );
  }
  const identity = getInstanceIdentity(c.env);
  if (!identity) {
    return c.json({ success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' }, 503, SECURITY_HEADERS);
  }
  const res = await disableLocalInstallationGuarded(c.env.DB, {
    slug,
    instanceLockKey: identity.lockKey,
    actorSub: actor.sub,
    actorSid: actor.sid,
    auditId: `aud_${ulid()}`,
    route: c.req.path,
  });
  if (!res.ok) {
    const err = res as { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string; dependents?: string[] };
    return c.json(
      { success: false, error_code: err.code, error: err.error, dependents: err.dependents },
      err.status,
      SECURITY_HEADERS
    );
  }

  return c.json(
    { success: true, slug, status: 'disabled', revocationEpoch: res.revocationEpoch, dataRetained: true },
    200,
    SECURITY_HEADERS
  );
}

async function handleEnable(c: any, slug: string) {
  const actor = getHumanPrincipal(c);
  if (!actor) {
    return c.json(
      { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Enabling apps requires a human session JWT.' },
      403,
      SECURITY_HEADERS
    );
  }
  const identity = getInstanceIdentity(c.env);
  if (!identity) {
    return c.json({ success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' }, 503, SECURITY_HEADERS);
  }
  const res = await enableLocalInstallationGuarded(c.env.DB, {
    slug,
    expectedInstanceId: identity.instanceId,
    instanceLockKey: identity.lockKey,
    actorSub: actor.sub,
    actorSid: actor.sid,
    auditId: `aud_${ulid()}`,
    route: c.req.path,
  });
  if (!res.ok) {
    const err = res as { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string; details?: unknown };
    return c.json(
      { success: false, error_code: err.code, error: err.error, details: err.details },
      err.status,
      SECURITY_HEADERS
    );
  }
  return c.json(
    {
      success: true,
      slug,
      status: res.record.status,
      revocationEpoch: res.record.revocation_epoch,
      observedVersion: res.record.observed_version,
    },
    200,
    SECURITY_HEADERS
  );
}

app.post('/:slug/disable', checkPermission('apps:manage'), async (c) => handleDisable(c, c.req.param('slug')));
app.post('/:slug/enable', checkPermission('apps:manage'), async (c) => handleEnable(c, c.req.param('slug')));

app.post('/:id/toggle-status', checkPermission('apps:manage'), async (c) => {
  const slug = c.req.param('id');
  const row = (await c.env.DB.prepare(`SELECT status FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(slug)
    .first()) as { status: string } | null;
  if (!row) {
    return c.json({ success: false, error_code: 'INSTALLATION_NOT_FOUND', error: 'App not found' }, 404, SECURITY_HEADERS);
  }
  if (row.status === 'active') {
    return handleDisable(c, slug);
  }
  if (row.status === 'disabled') {
    return handleEnable(c, slug);
  }
  return c.json(
    { success: false, error_code: 'INVALID_STATE_TRANSITION', error: `Cannot toggle app in status "${row.status}"` },
    409,
    SECURITY_HEADERS
  );
});

app.get('/:slug/resources', checkPermission('apps:view'), async (c) => {
  const slug = c.req.param('slug');
  const resources = await listLocalResources(c.env.DB, slug);
  return c.json({ success: true, data: resources }, 200, SECURITY_HEADERS);
});

app.post(
  '/:slug/client-keys',
  checkPermission('apps:manage'),
  createBodyLimitMiddleware({ maxBytes: 8192, mode: 'json', maxJsonDepth: 4, requireNonEmptyJson: true }),
  async (c) => {
    const actor = getHumanPrincipal(c);
    if (!actor) {
      return c.json(
        { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Registering app client keys requires a human session JWT.' },
        403,
        SECURITY_HEADERS
      );
    }
    const slug = (c.req.param('slug') || '').trim();
    if (!SLUG_RE.test(slug)) {
      return c.json({ success: false, error_code: 'INVALID_SLUG', error: 'Invalid app slug' }, 400, SECURITY_HEADERS);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body' }, 400, SECURITY_HEADERS);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ success: false, error_code: 'INVALID_BODY', error: 'Body must be a JSON object' }, 400, SECURITY_HEADERS);
    }
    const rec = body as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      if (!ALLOWED_CLIENT_KEY_FIELDS.has(k)) {
        return c.json({ success: false, error_code: 'UNKNOWN_FIELDS', error: `Unsupported field: ${k}` }, 400, SECURITY_HEADERS);
      }
    }
    const kid = typeof rec.kid === 'string' ? rec.kid.trim() : '';
    if (!KID_RE.test(kid) || !validatePublicEs256Jwk(rec.publicJwk)) {
      return c.json(
        { success: false, error_code: 'INVALID_CLIENT_PUBLIC_KEY', error: 'kid and public-only ES256 JWK are required.' },
        400,
        SECURITY_HEADERS
      );
    }
    try {
      await registerAppClientKey(c.env.DB, { slug, kid, publicJwk: rec.publicJwk });
    } catch {
      return c.json({ success: false, error_code: 'CLIENT_KEY_CONFLICT', error: 'Client key registration failed or duplicate kid.' }, 409, SECURITY_HEADERS);
    }
    if (rec.activate !== false) {
      const overlapSeconds = typeof rec.overlapSeconds === 'number' ? rec.overlapSeconds : 120;
      const act = await activateAppClientKey(c.env.DB, { slug, kid, overlapSeconds });
      if (!act.ok) {
        return c.json({ success: false, error_code: 'CLIENT_KEY_ACTIVATE_FAILED', error: (act as { ok: false; error: string }).error }, 409, SECURITY_HEADERS);
      }
      return c.json({ success: true, slug, kid, state: 'active', retiredPreviousUntil: act.retiredPreviousUntil }, 201, SECURITY_HEADERS);
    }
    return c.json({ success: true, slug, kid, state: 'pending' }, 201, SECURITY_HEADERS);
  }
);

/**
 * Non-destructive uninstall against Local Installation Registry (LC-05, DP-04):
 * - Blocks if active reverse dependents exist (409 REVERSE_DEPENDENCY_ACTIVE).
 * - Preserves tombstone & increments monotonic revocation_epoch, revokes provisioned host,
 *   marks local resources `retained`, executes zero DROP TABLE statements, and issues zero outbound requests.
 */
app.delete('/:id', checkPermission('apps:manage'), async (c) => {
  const actor = getHumanPrincipal(c);
  if (!actor) {
    return c.json(
      { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Uninstalling apps requires a human session JWT.' },
      403,
      SECURITY_HEADERS
    );
  }
  const identity = getInstanceIdentity(c.env);
  if (!identity) {
    return c.json({ success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' }, 503, SECURITY_HEADERS);
  }

  const slug = c.req.param('id');
  const res = await uninstallLocalInstallationGuarded(c.env.DB, {
    slug,
    instanceLockKey: identity.lockKey,
    actorSub: actor.sub,
    actorSid: actor.sid,
    auditId: `aud_${ulid()}`,
    route: c.req.path,
  });
  if (!res.ok) {
    const err = res as { ok: false; status: 400 | 404 | 409 | 500; code: string; error: string; dependents?: string[] };
    return c.json(
      { success: false, error_code: err.code, error: err.error, dependents: err.dependents },
      err.status,
      SECURITY_HEADERS
    );
  }

  return c.json(
    {
      success: true,
      slug,
      status: 'uninstalled',
      revocationEpoch: res.revocationEpoch,
      dataRetained: true,
      message: 'App uninstalled safely from Local Registry (data and tombstone retained).',
    },
    200,
    SECURITY_HEADERS
  );
});

export default app;
