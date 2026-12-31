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
  extractVerifiedAppPresentationMetadata,
  isValidCanonicalReleaseSlug,
  satisfiesSemVerRange,
  verifySignedReleaseDescriptor,
} from '../../foundation/manifest-validator';
import {
  MIN_EXECUTOR_VERSION_FOR_PUBLIC_ADDRESS,
  deriveMinExecutorVersion,
  evaluateExecutorPrerequisite,
  probeExecutorHealth,
  type ExecutorPrerequisiteEvaluation,
} from '../../foundation/executor-prerequisite';
import {
  probePublicAddressReachability,
  resolveVerifiedSiteCustomDomain,
} from '../../foundation/public-address';
import { observeOperationFromExecutor } from '../../foundation/recovery-engine';
import {
  LocalInstallationRecord,
  MaterialCompatibilityItem,
  OperationJournalRow,
  RetainedResourceSnapshotEntry,
  SanitizedMaterialSummary,
  approveOperationPlan,
  buildAppMaterialMetadata,
  buildVerifiedAppMaterialPreview,
  cancelUnclaimedOperationPlan,
  canonicalJsonSerialize,
  captureDependencySnapshot,
  checkLocalResourceOwnershipConflicts,
  checkRequiredDependencies,
  closeAttachAddressOperation,
  createAttachAddressPlan,
  createOperationPlan,
  disableLocalInstallationGuarded,
  dispatchApprovedOperation,
  enableLocalInstallationGuarded,
  expireUnclaimedApprovedOperationIfNeeded,
  fetchBoundedControlPlaneJson,
  getAppPublicAddressRecord,
  getObservedCoreState,
  isAppTransportReady,
  isValidProvisionedOriginHost,
  listLocalResources,
  parseAppProvisioningPolicyJson,
  parseOperationEnvelope,
  parseTrustedJwksJson,
  readInstanceTimezoneSetting,
  reconcileAttachAddressFromExecutorObservation,
  reconcileStuckExecutorUpgradeLocks,
  recordOperationDispatch,
  resolveAppProvisioningPolicyEntry,
  resolveNormalizedHttpsBaseUrl,
  sanitizeOperationForAdmin,
  uninstallLocalInstallationGuarded,
  updateAppPublicAddressProbeResult,
  validateAppResourceRefsAgainstManifest,
  validateRetainedResourcesForReinstall,
  verifyAdminMutationOrigin,
  verifyManifestTransportCapabilityForHost,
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
const ALLOWED_CATALOG_PLAN_FIELDS = new Set([
  'operationType',
  'slug',
  'channel',
  'targetVersion',
  'quiesceOnDeploy',
  'expiresInSeconds',
]);
const ALLOWED_APPROVE_FIELDS = new Set(['expectedPlanHash', 'approvalTtlSeconds', 'requireOriginalCreator']);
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
  return isAppTransportReady(env);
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

const MFE_ENTRY_ASSET_PATH = 'frontend/remoteEntry.js';
const MFE_PUBLIC_ENTRY_PATH = '/_mfe/remoteEntry.js';
const SHA256_HEX_64_RE = /^[a-f0-9]{64}$/;

function sha256HexToSri(hex: string): string {
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return `sha256-${btoa(binary)}`;
}

/**
 * Least-privilege runtime descriptor for opening an installed first-party Dynamic MFE app.
 *
 * Security invariants:
 * - Strictly requires an authenticated human JWT session (API keys denied fail-closed).
 * - Authoritatively verifies active DB principal, current DB role, and current DB role permissions.
 * - Does NOT broaden `apps:view`: caller must be active DB `owner`, hold `apps:view`, or hold at
 *   least one permission namespaced to `:slug` declared in the verified installation manifest.
 * - Derives all release & integrity metadata exclusively from persisted D1 `wb_local_installations`
 *   (fail-closed if inactive, out-of-sync, non-first-party, or missing verified MFE artifact digest).
 */
app.get('/:slug/runtime', async (c) => {
  const slug = (c.req.param('slug') || '').trim();
  if (!SLUG_RE.test(slug)) {
    return c.json(
      { success: false, error_code: 'INVALID_APP_SLUG', error: 'Invalid application slug.' },
      400,
      SECURITY_HEADERS
    );
  }

  const human = getHumanPrincipal(c);
  if (!human) {
    return c.json(
      {
        success: false,
        error_code: 'HUMAN_SESSION_REQUIRED',
        error: 'An authenticated human session is required to load application runtime metadata.',
      },
      403,
      SECURITY_HEADERS
    );
  }

  const identity = getInstanceIdentity(c.env);
  if (!identity) {
    return c.json(
      {
        success: false,
        error_code: 'CORE_INSTANCE_UNCONFIGURED',
        error: 'Core instance identity is not configured.',
      },
      503,
      SECURITY_HEADERS
    );
  }

  try {
    const dbUser = (await c.env.DB.prepare(
      `SELECT u.id AS user_id, u.status AS user_status, u.role_id AS role_id, r.slug AS role_slug
       FROM wb_users u
       LEFT JOIN wb_roles r ON r.id = u.role_id
       WHERE u.id = ?1
       LIMIT 1`
    )
      .bind(human.sub)
      .first()) as {
      user_id: string;
      user_status: string;
      role_id: string | null;
      role_slug: string | null;
    } | null;

    if (!dbUser || dbUser.user_status !== 'active') {
      return c.json(
        { success: false, error_code: 'PRINCIPAL_INACTIVE', error: 'User account is inactive or unavailable.' },
        401,
        SECURITY_HEADERS
      );
    }

    const row = (await c.env.DB.prepare(
      `SELECT *
       FROM wb_local_installations
       WHERE slug = ?1
       LIMIT 1`
    )
      .bind(slug)
      .first()) as LocalInstallationRecord | null;

    if (!row || row.status === 'uninstalled') {
      return c.json(
        { success: false, error_code: 'APP_NOT_FOUND', error: 'Application is not installed.' },
        404,
        SECURITY_HEADERS
      );
    }

    let parsedManifest: {
      identity?: { name?: string; publisher?: string };
      permissions?: Array<{ slug?: string }>;
      frontend?: { mode?: string; entryAssetPath?: string; publicEntryPath?: string; contractVersion?: string };
      backend?: {
        routes?: {
          public?: Array<{ method?: string; path?: string; requiredScopes?: string[] }>;
        };
      };
    } | null = null;
    try {
      parsedManifest = JSON.parse(row.manifest_json);
    } catch {
      return c.json(
        { success: false, error_code: 'APP_METADATA_CORRUPT', error: 'Installed application manifest is corrupt.' },
        503,
        SECURITY_HEADERS
      );
    }

    const declaredAppPermissions = new Set<string>();
    for (const perm of parsedManifest?.permissions ?? []) {
      if (typeof perm?.slug === 'string' && perm.slug.startsWith(`${slug}.`) && !perm.slug.includes('*')) {
        declaredAppPermissions.add(perm.slug);
      }
    }

    const isOwner = dbUser.role_slug === 'owner';
    let authorized = isOwner;
    if (!authorized) {
      const callerPerms = new Set<string>();
      if (dbUser.role_id) {
        const permRows = await c.env.DB.prepare(
          `SELECT p.slug AS slug
           FROM wb_role_permissions rp
           INNER JOIN wb_permissions p ON p.id = rp.permission_id
           WHERE rp.role_id = ?1`
        )
          .bind(dbUser.role_id)
          .all();
        for (const p of (permRows.results ?? []) as Array<{ slug?: string }>) {
          if (typeof p.slug === 'string' && p.slug) callerPerms.add(p.slug);
        }
      }
      try {
        const userPermRows = await c.env.DB.prepare(
          `SELECT p.slug AS slug
           FROM wb_user_permissions up
           INNER JOIN wb_permissions p ON p.id = up.permission_id
           WHERE up.user_id = ?1`
        )
          .bind(dbUser.user_id)
          .all();
        for (const p of (userPermRows.results ?? []) as Array<{ slug?: string }>) {
          if (typeof p.slug === 'string' && p.slug) callerPerms.add(p.slug);
        }
      } catch {
        // fail closed: ignore missing optional override grants without granting access
      }
      if (callerPerms.has('apps:view')) {
        authorized = true;
      } else {
        for (const appPerm of declaredAppPermissions) {
          if (callerPerms.has(appPerm)) {
            authorized = true;
            break;
          }
        }
      }
    }

    if (!authorized) {
      return c.json(
        {
          success: false,
          error_code: 'APP_ACCESS_DENIED',
          error: 'You do not have permission to access this application.',
        },
        403,
        SECURITY_HEADERS
      );
    }

    if (row.status !== 'active') {
      return c.json(
        {
          success: false,
          error_code: 'APP_NOT_ACTIVE',
          error: 'Application is currently disabled or inactive.',
        },
        409,
        SECURITY_HEADERS
      );
    }

    const inSync =
      row.observed_version !== null &&
      row.observed_digest !== null &&
      row.observed_version === row.desired_version &&
      row.observed_digest === row.desired_digest;
    if (!inSync) {
      return c.json(
        {
          success: false,
          error_code: 'APP_OUT_OF_SYNC',
          error: 'Installed application release is out of sync and cannot be loaded.',
        },
        409,
        SECURITY_HEADERS
      );
    }

    const publisher = (parsedManifest?.identity?.publisher || '').trim();
    if (publisher !== 'first-party') {
      return c.json(
        {
          success: false,
          error_code: 'MFE_PUBLISHER_NOT_ALLOWED',
          error: 'Dynamic MFE loading is restricted strictly to verified first-party applications.',
        },
        403,
        SECURITY_HEADERS
      );
    }

    const frontendDeclared =
      parsedManifest?.frontend?.mode === 'single-bundle-sri' &&
      parsedManifest?.frontend?.entryAssetPath === MFE_ENTRY_ASSET_PATH &&
      parsedManifest?.frontend?.publicEntryPath === MFE_PUBLIC_ENTRY_PATH &&
      parsedManifest?.frontend?.contractVersion === '1.0.0';
    if (!frontendDeclared) {
      return c.json(
        {
          success: false,
          error_code: 'MFE_NOT_DECLARED',
          error: 'Application manifest does not declare supported single-bundle-sri frontend contract v1.0.0.',
        },
        404,
        SECURITY_HEADERS
      );
    }

    const pubRoutes = Array.isArray(parsedManifest?.backend?.routes?.public)
      ? parsedManifest.backend.routes.public
      : [];
    const hasPublicMfeRoute = pubRoutes.some(
      (r) =>
        r &&
        r.method === 'GET' &&
        r.path === MFE_PUBLIC_ENTRY_PATH &&
        Array.isArray(r.requiredScopes) &&
        r.requiredScopes.includes(`${slug}.public.mfe`)
    );
    if (!hasPublicMfeRoute) {
      return c.json(
        {
          success: false,
          error_code: 'MFE_ROUTE_NOT_DECLARED',
          error: 'Application manifest does not declare public MFE entry route.',
        },
        404,
        SECURITY_HEADERS
      );
    }

    const provisionedHost = (await c.env.DB.prepare(
      `SELECT origin_host, status, instance_id, release_digest
       FROM wb_provisioned_hosts
       WHERE slug = ?1
       LIMIT 1`
    )
      .bind(slug)
      .first()) as {
      origin_host: string;
      status: string;
      instance_id: string;
      release_digest: string;
    } | null;
    if (
      !provisionedHost ||
      provisionedHost.status !== 'provisioned' ||
      provisionedHost.instance_id !== identity.instanceId ||
      provisionedHost.release_digest !== row.observed_digest ||
      !isValidProvisionedOriginHost(provisionedHost.origin_host, c.env.GATEWAY_ALLOWED_ZONE_SUFFIX?.trim() || undefined).ok
    ) {
      return c.json(
        {
          success: false,
          error_code: 'APP_HOST_NOT_PROVISIONED',
          error: 'Application provisioned host is unavailable or does not match observed release.',
        },
        409,
        SECURITY_HEADERS
      );
    }

    let assetIntegrity: Record<string, unknown> = {};
    try {
      const parsedIntegrity = JSON.parse(row.asset_integrity_json || '{}');
      if (parsedIntegrity && typeof parsedIntegrity === 'object' && !Array.isArray(parsedIntegrity)) {
        assetIntegrity = parsedIntegrity as Record<string, unknown>;
      }
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'MFE_INTEGRITY_METADATA_CORRUPT',
          error: 'Application asset integrity metadata is corrupt.',
        },
        503,
        SECURITY_HEADERS
      );
    }

    const rawEntrySha = assetIntegrity[MFE_ENTRY_ASSET_PATH];
    const entrySha256 = typeof rawEntrySha === 'string' ? rawEntrySha.trim().toLowerCase() : '';
    if (!SHA256_HEX_64_RE.test(entrySha256)) {
      return c.json(
        {
          success: false,
          error_code: 'MFE_ARTIFACT_UNAVAILABLE',
          error: 'No verified single-bundle MFE artifact digest is registered for this application.',
        },
        404,
        SECURITY_HEADERS
      );
    }

    const versionTag = entrySha256.slice(0, 12);
    return c.json(
      {
        success: true,
        data: {
          slug: row.slug,
          name: parsedManifest?.identity?.name || row.slug,
          publisher,
          status: row.status,
          observedVersion: row.observed_version,
          observedDigest: row.observed_digest,
          inSync: true,
          revocationEpoch: row.revocation_epoch,
          instanceId: identity.instanceId,
          mfe: {
            mode: 'single-bundle-sri',
            contractVersion: '1.0.0',
            entryAssetPath: MFE_ENTRY_ASSET_PATH,
            publicEntryPath: MFE_PUBLIC_ENTRY_PATH,
            gatewayEntryPath: `/v1/public/apps/${row.slug}${MFE_PUBLIC_ENTRY_PATH}?v=${versionTag}`,
            integritySha256: entrySha256,
            integritySri: sha256HexToSri(entrySha256),
          },
        },
      },
      200,
      SECURITY_HEADERS
    );
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'ADMIN_APPS_RUNTIME_ERROR',
        error: 'Failed to load application runtime metadata.',
      },
      500,
      SECURITY_HEADERS
    );
  }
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
      let developerName: string | undefined;
      let icon: string | undefined;
      let iconBgColor: string | undefined;
      let description: string | undefined;
      let descriptions: Record<string, string> | undefined;
      let dependencies: unknown = { required: [], optional: [] };
      let metadataCorrupt = false;
      try {
        const m = JSON.parse(row.manifest_json) as Record<string, unknown>;
        const presentation = extractVerifiedAppPresentationMetadata(m);
        if (presentation.name) name = presentation.name;
        if (presentation.publisher) publisher = presentation.publisher;
        developerName = presentation.developerName;
        icon = presentation.icon;
        iconBgColor = presentation.iconBgColor;
        description = presentation.description;
        descriptions = presentation.descriptions;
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
        ...(developerName ? { developerName } : {}),
        ...(icon ? { icon } : {}),
        ...(iconBgColor ? { iconBgColor } : {}),
        ...(description ? { description } : {}),
        ...(descriptions ? { descriptions } : {}),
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
    descriptorJwt?: string;
    manifestJson?: string;
    availableReleases?: Array<{ version?: string; status?: string; descriptorJwt?: string; manifestJson?: string }>;
    releases?: Array<{ version?: string; status?: string; descriptorJwt?: string; manifestJson?: string }>;
  }>;
  const publisherKeys = parseTrustedJwksJson(c.env.RELEASE_PUBLISHER_JWKS_JSON);

  const findSignedCatalogRelease = (
    entry: (typeof catalogItems)[number] | undefined,
    targetVer: string
  ): { descriptorJwt: string; manifestJson: string | null } => {
    if (!entry) return { descriptorJwt: '', manifestJson: null };
    const pool = [
      ...(Array.isArray(entry.availableReleases) ? entry.availableReleases.slice(0, 25) : []),
      ...(Array.isArray(entry.releases) ? entry.releases.slice(0, 25) : []),
      entry,
    ];
    const matched = pool.find((r) => {
      if (!r || r.status === 'revoked') return false;
      const v = (r.version || (r as { latestVersion?: string }).latestVersion || '').trim();
      return v === targetVer;
    });
    return {
      descriptorJwt: typeof matched?.descriptorJwt === 'string' ? matched.descriptorJwt.trim() : '',
      manifestJson: typeof matched?.manifestJson === 'string' ? matched.manifestJson : null,
    };
  };

  const extractAvailableVersions = (entry: (typeof catalogItems)[number] | undefined): string[] => {
    if (!entry || entry.status === 'revoked') return [];
    const list = Array.isArray(entry.availableReleases)
      ? entry.availableReleases
      : Array.isArray(entry.releases)
        ? entry.releases
        : [];
    const set = new Set<string>();
    for (const rel of list) {
      if (rel && rel.status !== 'revoked' && typeof rel.version === 'string' && rel.version.trim()) {
        set.add(rel.version.trim());
      }
    }
    const primary = (entry.latestVersion || entry.version || '').trim();
    if (primary) set.add(primary);
    return Array.from(set).sort((a, b) => {
      try {
        return compareSemVer(b, a);
      } catch {
        return 0;
      }
    });
  };

  const includeUninstalled = (c.req.query('includeUninstalled') || '').trim().toLowerCase() === 'true';
  const installedRows = await c.env.DB.prepare(
    includeUninstalled
      ? `SELECT slug, desired_version, observed_version, status FROM wb_local_installations`
      : `SELECT slug, desired_version, observed_version, status FROM wb_local_installations WHERE status != 'uninstalled'`
  ).all();

  const executorHealth = c.env.EXECUTOR_DISPATCH_URL
    ? await probeExecutorHealth(c.env.EXECUTOR_DISPATCH_URL)
    : null;
  const adminReturnOrigin = c.req.header('origin') ?? undefined;
  const resolveAppExecutorPrereq = (
    opType: 'install' | 'update' | 'reinstall',
    slug: string,
    manifestRaw: string | Record<string, unknown> | null | undefined
  ): ExecutorPrerequisiteEvaluation | null => {
    if (!c.env.EXECUTOR_DISPATCH_URL) return null;
    let manifestJson: Record<string, unknown> | null = null;
    if (typeof manifestRaw === 'string' && manifestRaw.trim()) {
      try {
        manifestJson = JSON.parse(manifestRaw) as Record<string, unknown>;
      } catch {
        manifestJson = null;
      }
    } else if (manifestRaw && typeof manifestRaw === 'object') {
      manifestJson = manifestRaw;
    }
    const resources = manifestJson?.resources as Record<string, unknown> | undefined;
    const requiresAi = Boolean(resources && resources.ai);
    const minReq = deriveMinExecutorVersion({
      operationType: opType,
      manifestRequiresAiBinding: requiresAi,
      explicitMinExecutorVersion:
        typeof (manifestJson?.compatibility as Record<string, unknown> | undefined)?.minExecutorVersion === 'string'
          ? String((manifestJson?.compatibility as Record<string, unknown>).minExecutorVersion)
          : null,
    });
    return evaluateExecutorPrerequisite({
      instanceId: (c.env.CORE_INSTANCE_ID ?? '').trim() || 'unknown',
      minRequiredVersion: minReq,
      executorHealth,
      platformBootstrapOrigin: resolveNormalizedHttpsBaseUrl(c.env.PLATFORM_CONTROL_PLANE_URL) ?? 'https://api.webbios.dev',
      adminReturnOrigin: adminReturnOrigin ?? ((c.env.CORE_ADMIN_ORIGIN || '').trim() || undefined),
      resumeSlug: slug,
      resumeOperationType: opType,
    });
  };

  const updates: Array<{
    slug: string;
    currentVersion: string;
    candidateVersion: string;
    availableVersions: string[];
    channel: string;
    materialPreview: SanitizedMaterialSummary;
    executorPrerequisite: ExecutorPrerequisiteEvaluation | null;
  }> = [];
  const reinstallCandidates: Array<{
    slug: string;
    previousVersion: string;
    candidateVersion: string;
    availableVersions: string[];
    channel: string;
    materialPreview: SanitizedMaterialSummary;
    executorPrerequisite: ExecutorPrerequisiteEvaluation | null;
  }> = [];
  for (const row of (installedRows.results ?? []) as Array<{
    slug: string;
    desired_version: string;
    observed_version: string | null;
    status: string;
  }>) {
    const entry = catalogItems.find((item) => item && item.slug === row.slug && item.status !== 'revoked');
    const availableVersions = extractAvailableVersions(entry);
    const candidate = (entry?.latestVersion || entry?.version || availableVersions[0] || '').trim();
    const current = (row.observed_version || row.desired_version).trim();
    if (!candidate) continue;
    try {
      if (row.status === 'uninstalled') {
        const eligible = availableVersions.filter((v) => {
          try {
            return compareSemVer(v, row.desired_version.trim()) >= 0;
          } catch {
            return false;
          }
        });
        if (compareSemVer(candidate, row.desired_version.trim()) >= 0) {
          const signedMeta = findSignedCatalogRelease(entry, candidate);
          const materialPreview = await buildVerifiedAppMaterialPreview({
            db: c.env.DB,
            env: c.env,
            publisherKeys,
            slug: row.slug,
            targetVersion: candidate,
            operationType: 'reinstall',
            descriptorJwt: signedMeta.descriptorJwt,
            manifestJson: signedMeta.manifestJson,
          });
          reinstallCandidates.push({
            slug: row.slug,
            previousVersion: row.desired_version.trim(),
            candidateVersion: candidate,
            availableVersions: eligible,
            channel: rawChannel,
            materialPreview,
            executorPrerequisite: resolveAppExecutorPrereq('reinstall', row.slug, signedMeta.manifestJson),
          });
        }
      } else if (compareSemVer(candidate, current) > 0) {
        const eligible = availableVersions.filter((v) => {
          try {
            return compareSemVer(v, current) > 0;
          } catch {
            return false;
          }
        });
        const signedMeta = findSignedCatalogRelease(entry, candidate);
        const materialPreview = await buildVerifiedAppMaterialPreview({
          db: c.env.DB,
          env: c.env,
          publisherKeys,
          slug: row.slug,
          targetVersion: candidate,
          operationType: 'update',
          descriptorJwt: signedMeta.descriptorJwt,
          manifestJson: signedMeta.manifestJson,
        });
        updates.push({
          slug: row.slug,
          currentVersion: current,
          candidateVersion: candidate,
          availableVersions: eligible,
          channel: rawChannel,
          materialPreview,
          executorPrerequisite: resolveAppExecutorPrereq('update', row.slug, signedMeta.manifestJson),
        });
      }
    } catch {
      // Skip non-SemVer entries fail-closed
    }
  }

  return c.json(
    {
      success: true,
      channel: rawChannel,
      data: updates,
      ...(includeUninstalled ? { reinstallCandidates } : {}),
    },
    200,
    SECURITY_HEADERS
  );
});

app.get('/operations', checkPermission('apps:view'), async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT * FROM wb_operation_journal WHERE operation_type != 'core_update' ORDER BY created_at DESC LIMIT 50`
  ).all();
  const nowIso = new Date().toISOString();
  const rawRows = ((rows.results ?? []) as unknown as OperationJournalRow[]).filter(
    (r) =>
      r.operation_subtype !== 'attach_address' &&
      parseOperationEnvelope(r.steps_json)?.plan?.operationType !== 'attach_address'
  );
  const resolved: OperationJournalRow[] = [];
  for (const r of rawRows) {
    if (r.state === 'approved') {
      const checked = await expireUnclaimedApprovedOperationIfNeeded(c.env.DB, r, nowIso);
      resolved.push(checked.row);
    } else {
      resolved.push(r);
    }
  }
  const data = resolved.map(sanitizeOperationForAdmin);
  return c.json({ success: true, data }, 200, SECURITY_HEADERS);
});

app.get('/operations/:opId', checkPermission('apps:view'), async (c) => {
  const opId = c.req.param('opId');
  const row = (await c.env.DB.prepare(
    `SELECT * FROM wb_operation_journal WHERE op_id = ?1 AND operation_type != 'core_update' LIMIT 1`
  )
    .bind(opId)
    .first()) as OperationJournalRow | null;
  if (
    !row ||
    row.operation_subtype === 'attach_address' ||
    parseOperationEnvelope(row.steps_json)?.plan?.operationType === 'attach_address'
  ) {
    return c.json({ success: false, error_code: 'OPERATION_NOT_FOUND', error: 'Operation not found' }, 404, SECURITY_HEADERS);
  }
  const resolved = row.state === 'approved'
    ? (await expireUnclaimedApprovedOperationIfNeeded(c.env.DB, row, new Date().toISOString())).row
    : row;
  return c.json({ success: true, data: sanitizeOperationForAdmin(resolved) }, 200, SECURITY_HEADERS);
});

async function createVerifiedAppLifecyclePlan(
  c: any,
  input: {
    actor: { sub: string; sid: string };
    identity: { instanceId: string; lockKey: string };
    publisherKeys: Map<string, any>;
    operationType: 'install' | 'update' | 'reinstall';
    signedDescriptorJwt: string;
    manifest: unknown;
    expectedSlug?: string;
    expectedVersion?: string;
    targetOriginHost?: string;
    resourceRefs?: Array<{ logicalName: string; resourceType: 'd1' | 'r2' | 'kv'; physicalRef: string }>;
    provisioningPolicy?: Extract<ReturnType<typeof parseAppProvisioningPolicyJson>, { ok: true }>;
    quiesceOnDeploy: boolean;
    expiresInSeconds?: number;
  }
) {
  const { actor, identity, publisherKeys, operationType, signedDescriptorJwt, manifest: manifestInput } = input;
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
  if ((input.expectedSlug && descriptor.slug !== input.expectedSlug) || (input.expectedVersion && descriptor.version !== input.expectedVersion)) {
    return c.json(
      {
        success: false,
        error_code: 'CATALOG_DESCRIPTOR_MISMATCH',
        error: 'Signed descriptor identity does not match requested catalog slug/version.',
      },
      502,
      SECURITY_HEADERS
    );
  }

  // Verify exact publisher-signed UTF-8 app.manifest.json bytes BEFORE JSON parse or v2 validation (LC2-R11-OBS-02)
  const manifestRes = await verifySignedAppManifestSource({
    manifestSource: manifestInput,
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

  let targetOriginHostInput = input.targetOriginHost ?? '';
  let resourceRefs = input.resourceRefs ?? [];
  if (input.provisioningPolicy) {
    const resolvedEntry = resolveAppProvisioningPolicyEntry(input.provisioningPolicy, descriptor.slug, manifest);
    if (!resolvedEntry.ok) {
      const err = resolvedEntry as { ok: false; code: string; error: string };
      const status = err.code === 'APP_NOT_IN_PROVISIONING_POLICY' || err.code === 'APP_SLUG_RESERVED' ? 403 : 400;
      return c.json({ success: false, error_code: err.code, error: err.error }, status, SECURITY_HEADERS);
    }
    targetOriginHostInput = resolvedEntry.entry.targetOriginHost;
    resourceRefs = resolvedEntry.entry.resourceRefs;
  }

  const hostRes = isValidProvisionedOriginHost(targetOriginHostInput, c.env.GATEWAY_ALLOWED_ZONE_SUFFIX, {
    requireZoneSuffix: true,
  });
  if (!hostRes.ok) {
    return c.json({ success: false, error_code: 'INVALID_ORIGIN_HOST', error: (hostRes as { ok: false; error: string }).error }, 400, SECURITY_HEADERS);
  }
  const normalizedOriginHost = hostRes.normalizedHost;

  const transportCapCheck = verifyManifestTransportCapabilityForHost(manifest, normalizedOriginHost);
  if (!transportCapCheck.ok) {
    const err = transportCapCheck as { ok: false; code: string; error: string };
    return c.json({ success: false, error_code: err.code, error: err.error }, 409, SECURITY_HEADERS);
  }

  // Core compatibility & aligned state check against observed runtime Core state (LC-R3-01 / LC-AUD-07)
  const observedCore = await getObservedCoreState(c.env.DB, c.env);
  if (observedCore.versionState === 'db_error' || observedCore.versionState === 'corrupt_state') {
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
  const existingLocalResources = await listLocalResources(c.env.DB, descriptor.slug);
  const depMaterialChecks: MaterialCompatibilityItem[] = manifest.dependencies.required.map((dep) => ({
    slug: dep.slug,
    status: 'active',
    requiredRange: dep.slug === 'core' ? (dep.versionRange ?? manifest.compatibility.core ?? null) : (dep.versionRange ?? null),
    compatible: true,
  }));
  const materialMetadata = buildAppMaterialMetadata({
    operationType,
    descriptor,
    manifestSha256,
    requiredCoreRange: manifest.compatibility.core ?? null,
    activeCoreVersion,
    coreCompatible: true,
    targetOriginHost: normalizedOriginHost,
    resourceRefs: resourceDeclCheck.normalized,
    existingLocalResources,
    dependencyChecks: depMaterialChecks,
  });
  const nowMs = Date.now();
  const ttlRaw = typeof input.expiresInSeconds === 'number' ? input.expiresInSeconds : 900;
  const ttlSec = Math.max(60, Math.min(3600, Math.floor(ttlRaw)));
  const opId = `op_${ulid()}`;

  const planRes = await createOperationPlan(c.env.DB, {
    schemaVersion: '1.0.0',
    opId,
    instanceId: identity.instanceId,
    instanceLockKey: identity.lockKey,
    operationType,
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
    materialMetadata,
    quiesceOnDeploy: input.quiesceOnDeploy,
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

  const planExecutorHealth = c.env.EXECUTOR_DISPATCH_URL
    ? await probeExecutorHealth(c.env.EXECUTOR_DISPATCH_URL)
    : null;
  const manifestObj = manifest as unknown as Record<string, unknown>;
  const planExecutorPrerequisite = c.env.EXECUTOR_DISPATCH_URL
    ? evaluateExecutorPrerequisite({
        instanceId: identity.instanceId,
        minRequiredVersion: deriveMinExecutorVersion({
          operationType,
          manifestRequiresAiBinding: Boolean(
            (manifestObj.resources as Record<string, unknown> | undefined)?.ai
          ),
          explicitMinExecutorVersion:
            typeof (manifestObj.compatibility as Record<string, unknown> | undefined)?.minExecutorVersion === 'string'
              ? String((manifestObj.compatibility as Record<string, unknown>).minExecutorVersion)
              : null,
        }),
        executorHealth: planExecutorHealth,
        platformBootstrapOrigin: resolveNormalizedHttpsBaseUrl(c.env.PLATFORM_CONTROL_PLANE_URL) ?? 'https://api.webbios.dev',
        adminReturnOrigin: c.req.header('origin') ?? ((c.env.CORE_ADMIN_ORIGIN || '').trim() || undefined),
        resumeSlug: descriptor.slug,
        resumeOpId: opId,
        resumeOperationType: operationType,
      })
    : null;

  return c.json(
    {
      success: true,
      data: sanitizeOperationForAdmin(planRes.row),
      retainedResources,
      ...(planExecutorPrerequisite ? { executorPrerequisite: planExecutorPrerequisite } : {}),
      note: 'Plan created in "planned" state (zero deployment executed). Approve and execute via an authorized executor.',
    },
    201,
    SECURITY_HEADERS
  );
}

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
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string };
      return c.json({ success: false, error_code: err.code, error: err.error }, err.status, SECURITY_HEADERS);
    }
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

    return createVerifiedAppLifecyclePlan(c, {
      actor,
      identity,
      publisherKeys,
      operationType: operationType as 'install' | 'update' | 'reinstall',
      signedDescriptorJwt: typeof rec.signedDescriptorJwt === 'string' ? rec.signedDescriptorJwt.trim() : '',
      manifest: rec.manifest,
      targetOriginHost: rec.targetOriginHost,
      resourceRefs,
      quiesceOnDeploy: Boolean(rec.quiesceOnDeploy === true),
      expiresInSeconds: typeof rec.expiresInSeconds === 'number' ? rec.expiresInSeconds : undefined,
    });
  }
);

/**
 * Server-side catalog-backed App lifecycle plan creation (`POST /v1/admin/apps/plans/from-catalog`).
 * Resolves signed `descriptorJwt` + exact UTF-8 `manifestJson` strictly from the authenticated Control Plane
 * feed, and resolves `targetOriginHost` + `resourceRefs` strictly from env-bound `APP_PROVISIONING_POLICY_JSON`.
 * Browser clients never supply artifact URLs, host overrides, or physical D1/R2/KV database IDs.
 */
app.post(
  '/plans/from-catalog',
  checkPermission('apps:manage'),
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
      return c.json({ success: false, error_code: err.code, error: err.error }, err.status, SECURITY_HEADERS);
    }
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
      return c.json({ success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' }, 503, SECURITY_HEADERS);
    }
    await reconcileStuckExecutorUpgradeLocks(c.env.DB, {
      lockKey: identity.lockKey,
      executorDispatchUrl: c.env.EXECUTOR_DISPATCH_URL,
      nowIso: new Date().toISOString(),
    }).catch(() => {});
    const publisherKeys = parseTrustedJwksJson(c.env.RELEASE_PUBLISHER_JWKS_JSON);
    if (!publisherKeys) {
      return c.json(
        { success: false, error_code: 'PUBLISHER_JWKS_UNCONFIGURED', error: 'RELEASE_PUBLISHER_JWKS_JSON is not configured or invalid.' },
        503,
        SECURITY_HEADERS
      );
    }
    const baseUrl = resolveNormalizedHttpsBaseUrl(c.env.PLATFORM_CONTROL_PLANE_URL);
    const readToken = (c.env.PLATFORM_RELEASE_READ_TOKEN || '').trim();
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
      if (!ALLOWED_CATALOG_PLAN_FIELDS.has(key)) {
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
    const rawChannel = typeof rec.channel === 'string' ? rec.channel.trim().toLowerCase() : 'preview';
    if (rawChannel === 'stable') {
      return c.json({ success: false, deferred: true, error_code: 'STABLE_CHANNEL_DEFERRED', error: 'Stable channel is deferred.' }, 503, SECURITY_HEADERS);
    }
    if (!ALLOWED_DISCOVERY_CHANNELS.has(rawChannel)) {
      return c.json({ success: false, error_code: 'INVALID_CHANNEL', error: 'Channel must be dev or preview.' }, 400, SECURITY_HEADERS);
    }
    const slug = typeof rec.slug === 'string' ? rec.slug.trim() : '';
    if (!isValidCanonicalReleaseSlug(slug)) {
      return c.json({ success: false, error_code: 'INVALID_SLUG', error: 'Invalid canonical app slug.' }, 400, SECURITY_HEADERS);
    }
    const targetVersion = typeof rec.targetVersion === 'string' ? rec.targetVersion.trim() : '';
    if (!targetVersion || targetVersion.length > 64) {
      return c.json({ success: false, error_code: 'INVALID_TARGET_VERSION', error: 'targetVersion is required.' }, 400, SECURITY_HEADERS);
    }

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

    const policyRes = parseAppProvisioningPolicyJson(c.env.APP_PROVISIONING_POLICY_JSON);
    if (!policyRes.ok) {
      const err = policyRes as { ok: false; code: string; error: string };
      return c.json({ success: false, error_code: err.code, error: err.error }, 503, SECURITY_HEADERS);
    }
    if (policyRes.schemaVersion === '1.0.0' && !policyRes.apps.has(slug)) {
      return c.json(
        {
          success: false,
          error_code: 'APP_NOT_IN_PROVISIONING_POLICY',
          error: `App "${slug}" is not allowlisted in instance APP_PROVISIONING_POLICY_JSON.`,
        },
        403,
        SECURITY_HEADERS
      );
    }
    if (policyRes.schemaVersion === '2.0.0' && policyRes.dynamic.reservedSubdomains.has(slug)) {
      return c.json(
        {
          success: false,
          error_code: 'APP_SLUG_RESERVED',
          error: `App slug "${slug}" collides with a reserved instance subdomain.`,
        },
        403,
        SECURITY_HEADERS
      );
    }

    const catalogRes = await fetchBoundedControlPlaneJson({
      baseUrl,
      pathWithQuery: `/api/v1/control-plane/catalog?artifactType=app&channel=${encodeURIComponent(rawChannel)}&limit=50`,
      bearerToken: readToken,
      maxBytes: 1024 * 1024,
    });
    if (!catalogRes.ok) {
      const err = catalogRes as { ok: false; status: number; code: string; error: string };
      const status = (err.status === 404 || err.status === 502 || err.status === 503 || err.status === 504 ? err.status : 502) as
        | 404
        | 502
        | 503
        | 504;
      return c.json({ success: false, error_code: err.code, error: err.error }, status, SECURITY_HEADERS);
    }
    const items = (Array.isArray(catalogRes.data.items)
      ? catalogRes.data.items
      : Array.isArray(catalogRes.data.data)
        ? catalogRes.data.data
        : []) as Array<Record<string, unknown>>;
    const appItem = items.find((it) => it && typeof it === 'object' && it.slug === slug);
    if (!appItem) {
      return c.json(
        { success: false, error_code: 'APP_RELEASE_NOT_FOUND', error: `App "${slug}" was not found on channel "${rawChannel}".` },
        404,
        SECURITY_HEADERS
      );
    }
    const releasePool: Array<Record<string, unknown>> = [];
    const nested = Array.isArray(appItem.availableReleases)
      ? appItem.availableReleases
      : Array.isArray(appItem.releases)
        ? appItem.releases
        : [];
    for (const rel of nested.slice(0, 25)) {
      if (rel && typeof rel === 'object' && !Array.isArray(rel)) releasePool.push(rel as Record<string, unknown>);
    }
    releasePool.push(appItem);
    const matched = releasePool.find((rel) => {
      const v = typeof rel.version === 'string' ? rel.version.trim() : typeof rel.latestVersion === 'string' ? rel.latestVersion.trim() : '';
      return v === targetVersion;
    });
    if (!matched) {
      return c.json(
        {
          success: false,
          error_code: 'RELEASE_VERSION_NOT_FOUND',
          error: `Release "${slug}@${targetVersion}" was not found on channel "${rawChannel}".`,
        },
        404,
        SECURITY_HEADERS
      );
    }
    if (appItem.status === 'revoked' || matched.status === 'revoked') {
      return c.json(
        { success: false, error_code: 'RELEASE_REVOKED', error: `Release "${slug}@${targetVersion}" has been revoked.` },
        410,
        SECURITY_HEADERS
      );
    }
    const signedDescriptorJwt = typeof matched.descriptorJwt === 'string' ? matched.descriptorJwt.trim() : '';
    const manifestJson = typeof matched.manifestJson === 'string' ? matched.manifestJson : null;
    if (!signedDescriptorJwt || !manifestJson) {
      return c.json(
        {
          success: false,
          error_code: 'CATALOG_MISSING_SIGNED_METADATA',
          error: `Catalog record for "${slug}@${targetVersion}" must supply signed descriptorJwt and raw UTF-8 manifestJson.`,
        },
        502,
        SECURITY_HEADERS
      );
    }

    return createVerifiedAppLifecyclePlan(c, {
      actor,
      identity,
      publisherKeys,
      operationType: operationType as 'install' | 'update' | 'reinstall',
      signedDescriptorJwt,
      manifest: manifestJson,
      expectedSlug: slug,
      expectedVersion: targetVersion,
      provisioningPolicy: policyRes,
      quiesceOnDeploy: Boolean(rec.quiesceOnDeploy === true),
      expiresInSeconds: typeof rec.expiresInSeconds === 'number' ? rec.expiresInSeconds : undefined,
    });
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
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string };
      return c.json({ success: false, error_code: err.code, error: err.error }, err.status, SECURITY_HEADERS);
    }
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
    const requireOriginalCreator = p.requireOriginalCreator === true;

    const opId = c.req.param('opId');
    const preApproveRow = (await c.env.DB.prepare(
      `SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`
    )
      .bind(opId)
      .first()) as OperationJournalRow | null;
    if (
      preApproveRow &&
      (preApproveRow.operation_subtype === 'attach_address' ||
        parseOperationEnvelope(preApproveRow.steps_json)?.plan?.operationType === 'attach_address')
    ) {
      return c.json(
        {
          success: false,
          error_code: 'ATTACH_ADDRESS_USE_DEDICATED_ROUTE',
          error: 'Public address plans must be approved through the App public address route.',
        },
        409,
        SECURITY_HEADERS
      );
    }
    if (requireOriginalCreator) {
      const existingRow = (await c.env.DB.prepare(
        `SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`
      )
        .bind(opId)
        .first()) as OperationJournalRow | null;
      if (!existingRow) {
        return c.json({ success: false, error_code: 'OPERATION_NOT_FOUND', error: 'Operation plan not found.' }, 404, SECURITY_HEADERS);
      }
      if (existingRow.state !== 'planned') {
        return c.json(
          { success: false, error_code: 'RESUME_OPERATION_NOT_PLANNED', error: 'Resumed operation is no longer in planned state.' },
          409,
          SECURITY_HEADERS
        );
      }
      const envMeta = parseOperationEnvelope(existingRow.steps_json);
      if (!envMeta?.plan || envMeta.plan.createdBySub !== actor.sub || envMeta.plan.instanceId !== identity.instanceId) {
        return c.json(
          {
            success: false,
            error_code: 'RESUME_ACTOR_MISMATCH',
            error: 'Automatic post-bootstrap resumption requires the exact authenticated Owner and instance that created the plan.',
          },
          403,
          SECURITY_HEADERS
        );
      }
    }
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
    const isBudgetExhausted =
      dispatch.accepted === false && dispatch.httpStatus === 429 && dispatch.errorCode === 'DAILY_BUDGET_EXHAUSTED';
    const instanceTimezone = isBudgetExhausted ? await readInstanceTimezoneSetting(c.env.DB) : null;

    return c.json(
      {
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
      },
      200,
      SECURITY_HEADERS
    );
  }
);

app.post('/plans/:opId/redispatch', checkPermission('apps:manage'), async (c) => {
  const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
  if (!originCheck.ok) {
    const err = originCheck as { ok: false; status: 403; code: string; error: string };
    return c.json({ success: false, error_code: err.code, error: err.error }, err.status, SECURITY_HEADERS);
  }
  const actor = getHumanPrincipal(c);
  if (!actor) {
    return c.json(
      { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Re-dispatching plans requires a human session JWT.' },
      403,
      SECURITY_HEADERS
    );
  }
  const identity = getInstanceIdentity(c.env);
  if (!identity) {
    return c.json({ success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' }, 503, SECURITY_HEADERS);
  }
  const opId = c.req.param('opId');
  const row = (await c.env.DB.prepare(
    `SELECT * FROM wb_operation_journal WHERE op_id = ?1 AND operation_type != 'core_update' LIMIT 1`
  )
    .bind(opId)
    .first()) as OperationJournalRow | null;
  if (!row || row.operation_subtype === 'attach_address' || parseOperationEnvelope(row.steps_json)?.plan?.operationType === 'attach_address') {
    return c.json({ success: false, error_code: 'OPERATION_NOT_FOUND', error: 'App lifecycle operation not found.' }, 404, SECURITY_HEADERS);
  }
  if (row.state !== 'approved') {
    return c.json(
      { success: false, error_code: 'OPERATION_NOT_APPROVED', error: `Only approved app operations can be re-dispatched (state=${row.state}).` },
      409,
      SECURITY_HEADERS
    );
  }
  const nowIso = new Date().toISOString();
  const expiredCheck = await expireUnclaimedApprovedOperationIfNeeded(c.env.DB, row, nowIso);
  if (expiredCheck.expired) {
    return c.json(
      {
        success: false,
        error_code: 'OPERATION_EXPIRED',
        error: 'Approval window expired before executor claim; operation was closed so you can start a fresh action.',
        data: sanitizeOperationForAdmin(expiredCheck.row),
      },
      409,
      SECURITY_HEADERS
    );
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
  const refreshed = (await c.env.DB.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(row.op_id)
    .first()) as OperationJournalRow;
  const isBudgetExhausted =
    dispatch.accepted === false && dispatch.httpStatus === 429 && dispatch.errorCode === 'DAILY_BUDGET_EXHAUSTED';
  const instanceTimezone = isBudgetExhausted ? await readInstanceTimezoneSetting(c.env.DB) : null;
  return c.json(
    {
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
    },
    200,
    SECURITY_HEADERS
  );
});

async function handleDisable(c: any, slug: string) {
  const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
  if (!originCheck.ok) {
    const err = originCheck as { ok: false; status: 403; code: string; error: string };
    return c.json({ success: false, error_code: err.code, error: err.error }, err.status, SECURITY_HEADERS);
  }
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
  const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
  if (!originCheck.ok) {
    const err = originCheck as { ok: false; status: 403; code: string; error: string };
    return c.json({ success: false, error_code: err.code, error: err.error }, err.status, SECURITY_HEADERS);
  }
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
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string };
      return c.json({ success: false, error_code: err.code, error: err.error }, err.status, SECURITY_HEADERS);
    }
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
  const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
  if (!originCheck.ok) {
    const err = originCheck as { ok: false; status: 403; code: string; error: string };
    return c.json({ success: false, error_code: err.code, error: err.error }, err.status, SECURITY_HEADERS);
  }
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

app.post('/plans/:opId/cancel', checkPermission('apps:manage'), async (c) => {
  const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
  if (!originCheck.ok) {
    const err = originCheck as { ok: false; status: 403; code: string; error: string };
    return c.json({ success: false, error_code: err.code, error: err.error }, err.status, SECURITY_HEADERS);
  }
  const actor = getHumanPrincipal(c);
  if (!actor) {
    return c.json(
      { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Cancelling plans requires a human session JWT.' },
      403,
      SECURITY_HEADERS
    );
  }
  const opId = c.req.param('opId');
  const row = (await c.env.DB.prepare(
    `SELECT * FROM wb_operation_journal WHERE op_id = ?1 AND operation_type != 'core_update' LIMIT 1`
  )
    .bind(opId)
    .first()) as OperationJournalRow | null;
  if (!row || row.operation_subtype === 'attach_address' || parseOperationEnvelope(row.steps_json)?.plan?.operationType === 'attach_address') {
    return c.json({ success: false, error_code: 'OPERATION_NOT_FOUND', error: 'App lifecycle operation not found.' }, 404, SECURITY_HEADERS);
  }
  const cancelled = await cancelUnclaimedOperationPlan(c.env.DB, row, actor.sub, new Date().toISOString());
  if (!cancelled.ok) {
    const err = cancelled as { ok: false; code: string; error: string };
    return c.json({ success: false, error_code: err.code, error: err.error }, 409, SECURITY_HEADERS);
  }
  return c.json({ success: true, data: sanitizeOperationForAdmin(cancelled.row) }, 200, SECURITY_HEADERS);
});

app.post('/operations/:opId/reconcile-readiness', checkPermission('apps:manage'), async (c) => {
  const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
  if (!originCheck.ok) {
    const err = originCheck as { ok: false; status: 403; code: string; error: string };
    return c.json({ success: false, error_code: err.code, error: err.error }, err.status, SECURITY_HEADERS);
  }
  const actor = getHumanPrincipal(c);
  if (!actor) {
    return c.json(
      { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Reconciling operations requires a human session JWT.' },
      403,
      SECURITY_HEADERS
    );
  }
  const identity = getInstanceIdentity(c.env);
  if (!identity) {
    return c.json({ success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'CORE_INSTANCE_ID must be configured.' }, 503, SECURITY_HEADERS);
  }
  const opId = c.req.param('opId');
  const row = (await c.env.DB.prepare(
    `SELECT * FROM wb_operation_journal WHERE op_id = ?1 AND operation_type != 'core_update' LIMIT 1`
  )
    .bind(opId)
    .first()) as OperationJournalRow | null;
  if (!row || row.operation_subtype === 'attach_address' || parseOperationEnvelope(row.steps_json)?.plan?.operationType === 'attach_address') {
    return c.json({ success: false, error_code: 'OPERATION_NOT_FOUND', error: 'App lifecycle operation not found.' }, 404, SECURITY_HEADERS);
  }
  if (row.state !== 'recovery_required') {
    return c.json(
      { success: false, error_code: 'OPERATION_NOT_IN_RECOVERY', error: `Only recovery_required operations can run readiness reconciliation (state=${row.state}).` },
      409,
      SECURITY_HEADERS
    );
  }
  const dispatchBase = resolveNormalizedHttpsBaseUrl(c.env.EXECUTOR_DISPATCH_URL);
  const dispatchToken = (c.env.EXECUTOR_DISPATCH_TOKEN ?? '').trim();
  if (c.env.EXECUTOR_DISPATCH_ENABLED !== 'true' || !dispatchBase || !dispatchToken) {
    return c.json(
      {
        success: false,
        error_code: 'EXECUTOR_RECONCILE_UNCONFIGURED',
        error: 'Executor readiness reconciliation endpoint is not configured on this instance.',
      },
      503,
      SECURITY_HEADERS
    );
  }

  const envelope = parseOperationEnvelope(row.steps_json);
  const reconcileUrl = `${new URL(dispatchBase).origin}/v1/reconcile-readiness`;

  // Forward strictly operation identity; Executor reads authoritative signed descriptor, live D1 migrations,
  // live Worker Custom Domain binding, and app client public key independently over ES256-authenticated channels.
  let execRes: Response;
  try {
    execRes = await fetch(reconcileUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${dispatchToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        schemaVersion: '1.0.0',
        instanceId: identity.instanceId,
        opId: row.op_id,
        planHash: row.plan_hash,
        claimId: envelope?.claim?.claimId ?? undefined,
        targetOriginHost: envelope?.plan?.targetOriginHost ?? undefined,
      }),
      redirect: 'manual',
    });
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'EXECUTOR_UNREACHABLE',
        error: 'Could not reach Executor readiness reconciliation service.',
      },
      502,
      SECURITY_HEADERS
    );
  }

  const execBody = (await execRes.json().catch(() => null)) as Record<string, unknown> | null;
  const refreshed = (await c.env.DB.prepare(
    `SELECT * FROM wb_operation_journal WHERE op_id = ?1 AND operation_type != 'core_update' LIMIT 1`
  )
    .bind(row.op_id)
    .first()) as OperationJournalRow | null;

  if (!execRes.ok || execBody?.success !== true) {
    return c.json(
      {
        success: false,
        error_code: typeof execBody?.error_code === 'string' ? execBody.error_code : 'READINESS_RECONCILIATION_FAILED',
        error: typeof execBody?.error === 'string' ? execBody.error : `Executor returned HTTP ${execRes.status}.`,
        data: sanitizeOperationForAdmin(refreshed ?? row),
      },
      execRes.status >= 400 && execRes.status < 600 ? (execRes.status as 400 | 403 | 409 | 502) : 502,
      SECURITY_HEADERS
    );
  }

  return c.json(
    {
      success: true,
      data: sanitizeOperationForAdmin(refreshed ?? row),
      reconciliation: execBody.data ?? null,
      message: 'Live application readiness verified and operation reconciled safely.',
    },
    200,
    SECURITY_HEADERS
  );
});

// ============================================================================
// Generic App Public Address Setup (`attach_address`)
// ============================================================================

app.get('/:slug/public-address', checkPermission('apps:view'), async (c) => {
  const slug = (c.req.param('slug') || '').trim().toLowerCase();
  const inst = (await c.env.DB.prepare(`SELECT * FROM wb_local_installations WHERE slug = ?1 LIMIT 1`)
    .bind(slug)
    .first()) as LocalInstallationRecord | null;
  if (!inst || inst.status === 'uninstalled') {
    return c.json({ success: false, error_code: 'APP_NOT_FOUND', error: 'App is not installed.' }, 404, SECURITY_HEADERS);
  }

  let publicAddressDecl: { suggestedLabel: string; purpose: { vi: string; en: string } } | null = null;
  try {
    const parsed = JSON.parse(inst.manifest_json) as { publicAddress?: { suggestedLabel?: string; purpose?: { vi?: string; en?: string } } };
    if (
      parsed?.publicAddress &&
      typeof parsed.publicAddress.suggestedLabel === 'string' &&
      typeof parsed.publicAddress.purpose?.vi === 'string' &&
      typeof parsed.publicAddress.purpose?.en === 'string'
    ) {
      publicAddressDecl = {
        suggestedLabel: parsed.publicAddress.suggestedLabel.trim().toLowerCase(),
        purpose: {
          vi: parsed.publicAddress.purpose.vi.trim(),
          en: parsed.publicAddress.purpose.en.trim(),
        },
      };
    }
  } catch {
    publicAddressDecl = null;
  }

  if (!publicAddressDecl) {
    return c.json(
      {
        success: true,
        supported: false,
        reasonCode: 'APP_PUBLIC_ADDRESS_NOT_DECLARED',
        data: null,
      },
      200,
      SECURITY_HEADERS
    );
  }

  const siteDomain = resolveVerifiedSiteCustomDomain(c.env);
  const addressRecord = await getAppPublicAddressRecord(c.env.DB, slug);
  // C-7: Prioritize any unfinished operation (locked_executing, verifying, recovery_required) over newer planned/failed rows
  // so an unfinished operation can NEVER be hidden or orphaned behind a newer unapproved plan.
  let latestOpRow = (await c.env.DB.prepare(
    `SELECT * FROM wb_operation_journal
     WHERE target_slug = ?1 AND operation_subtype = 'attach_address'
     ORDER BY
       CASE state
         WHEN 'locked_executing' THEN 0
         WHEN 'verifying' THEN 1
         WHEN 'recovery_required' THEN 2
         ELSE 3
       END ASC,
       created_at DESC
     LIMIT 1`
  )
    .bind(slug)
    .first()) as OperationJournalRow | null;

  // C-3: Apply expiry on unclaimed approved/planned operations so expired requests never stay "being created"
  const nowIso = new Date().toISOString();
  const nowMs = Date.parse(nowIso);
  if (latestOpRow && latestOpRow.state === 'approved') {
    const expCheck = await expireUnclaimedApprovedOperationIfNeeded(c.env.DB, latestOpRow, nowIso);
    latestOpRow = expCheck.row;
  }

  const latestOp = latestOpRow ? sanitizeOperationForAdmin(latestOpRow) : null;
  const latestEnv = latestOpRow ? parseOperationEnvelope(latestOpRow.steps_json) : null;
  const planExpMs = latestEnv?.plan?.expiresAt ? Date.parse(latestEnv.plan.expiresAt) : NaN;
  const isPlanExpired = Boolean(Number.isFinite(planExpMs) && nowMs >= planExpMs);
  const isDispatchRefused = Boolean(latestOpRow?.state === 'approved' && latestEnv?.dispatch?.accepted === false);
  const isUnapprovedPlan = Boolean(latestOpRow?.state === 'planned');
  const isActiveCreating = Boolean(
    latestOpRow &&
      (latestOpRow.state === 'locked_executing' ||
        latestOpRow.state === 'verifying' ||
        (latestOpRow.state === 'approved' && !isPlanExpired && !isDispatchRefused && latestEnv?.dispatch?.accepted === true))
  );
  const opNeedsRecovery = Boolean(latestOpRow && latestOpRow.state === 'recovery_required');
  const opFailed = Boolean(latestOpRow && latestOpRow.state === 'failed');

  let state:
    | 'not_set_up'
    | 'being_created'
    | 'being_prepared'
    | 'working'
    | 'needs_attention'
    | 'already_in_use'
    | 'workers_dev_unavailable';
  let conflictKind: string | null = null;
  let errorCode: string | null = null;
  let errorDetail: string | null = null;

  if (!siteDomain && !addressRecord) {
    state = 'workers_dev_unavailable';
  } else if (addressRecord) {
    state =
      addressRecord.status === 'working'
        ? 'working'
        : addressRecord.status === 'needs_attention'
          ? 'needs_attention'
          : 'being_prepared';
    errorCode = addressRecord.last_error_code;
    errorDetail = addressRecord.last_error_detail;
  } else if (isActiveCreating) {
    state = 'being_created';
  } else if (isDispatchRefused) {
    state = 'needs_attention';
    errorCode = latestEnv?.dispatch?.errorCode || 'DISPATCH_REFUSED';
    errorDetail = latestEnv?.dispatch?.note || 'Executor refused to start the operation.';
  } else if (isUnapprovedPlan) {
    state = 'needs_attention';
    errorCode = isPlanExpired ? 'PLAN_EXPIRED' : 'PLAN_NOT_APPROVED';
    errorDetail = isPlanExpired ? 'The address setup plan expired before approval.' : 'The address setup plan was not approved yet.';
  } else if (latestOpRow?.state === 'approved' && !latestEnv?.dispatch) {
    state = 'needs_attention';
    errorCode = isPlanExpired ? 'PLAN_EXPIRED' : 'DISPATCH_NOT_SENT';
    errorDetail = isPlanExpired ? 'The approval window expired before execution started.' : 'Dispatch to Executor was not confirmed.';
  } else if (opNeedsRecovery) {
    state = 'needs_attention';
    errorCode = latestEnv?.receipt?.failureCode ?? 'ATTACH_ADDRESS_RECOVERY_REQUIRED';
    errorDetail = latestEnv?.receipt?.failureMessage ?? null;
  } else if (opFailed && latestEnv?.receipt?.failureCode === 'ADDRESS_IN_USE') {
    state = 'already_in_use';
    conflictKind = latestEnv.receipt.publicAddressConflictKind ?? null;
    errorCode = 'ADDRESS_IN_USE';
    errorDetail = latestEnv.receipt.failureMessage ?? null;
  } else if (opFailed) {
    const expiredStep = latestEnv?.steps?.some((s) => s.event === 'APPROVAL_EXPIRED_UNCLAIMED' || s.event === 'ATTACH_ADDRESS_NEVER_STARTED');
    state = 'needs_attention';
    errorCode = latestEnv?.receipt?.failureCode ?? (expiredStep ? 'PLAN_EXPIRED' : 'ATTACH_ADDRESS_FAILED');
    errorDetail = latestEnv?.receipt?.failureMessage ?? null;
  } else {
    state = 'not_set_up';
  }

  let executorPrerequisite: ExecutorPrerequisiteEvaluation | null = null;
  const instanceId = (c.env.CORE_INSTANCE_ID || '').trim();
  if (c.env.EXECUTOR_DISPATCH_URL && instanceId) {
    const health = await probeExecutorHealth(c.env.EXECUTOR_DISPATCH_URL);
    executorPrerequisite = evaluateExecutorPrerequisite({
      instanceId,
      minRequiredVersion: MIN_EXECUTOR_VERSION_FOR_PUBLIC_ADDRESS,
      requiredCapability: 'app_public_address',
      executorHealth: health,
      platformBootstrapOrigin: (c.env as unknown as Record<string, string | undefined>).PLATFORM_BOOTSTRAP_ORIGIN,
      adminReturnOrigin: c.env.CORE_ADMIN_ORIGIN,
      resumeSlug: slug,
      resumeOperationType: 'attach_address',
    });
  }

  return c.json(
    {
      success: true,
      supported: true,
      data: {
        slug,
        siteDomain,
        domainMode: (c.env.CORE_DOMAIN_MODE || 'free_domain').trim(),
        suggestedLabel: publicAddressDecl.suggestedLabel,
        suggestedHostname: siteDomain ? `${publicAddressDecl.suggestedLabel}.${siteDomain}` : null,
        purpose: publicAddressDecl.purpose,
        state,
        hostname: addressRecord?.hostname ?? latestOp?.publicAddressHostname ?? null,
        label: addressRecord?.label ?? latestOp?.publicAddressLabel ?? null,
        attachedAt: addressRecord?.attached_at ?? null,
        lastCheckedAt: addressRecord?.last_checked_at ?? null,
        reachableAt: addressRecord?.reachable_at ?? null,
        conflictKind,
        errorCode,
        errorDetail,
        latestOperation: latestOp,
        executorPrerequisite,
      },
    },
    200,
    SECURITY_HEADERS
  );
});

app.post(
  '/:slug/public-address/plan',
  checkPermission('apps:manage'),
  createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', maxJsonDepth: 3, requireNonEmptyJson: true }),
  async (c) => {
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string };
      return c.json({ success: false, error_code: err.code, error: err.error }, 403, SECURITY_HEADERS);
    }
    const slug = (c.req.param('slug') || '').trim().toLowerCase();
    const user = c.get('user') as { sub?: string; id?: string; sid?: string } | undefined;
    const actorSub = String(user?.sub || user?.id || '').trim();
    const actorSid = String(user?.sid || 'session').trim();
    const instanceId = (c.env.CORE_INSTANCE_ID || '').trim();
    if (!actorSub || !instanceId) {
      return c.json({ success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'Instance identity or actor session missing.' }, 503, SECURITY_HEADERS);
    }

    const siteDomain = resolveVerifiedSiteCustomDomain(c.env);
    if (!siteDomain) {
      return c.json(
        {
          success: false,
          error_code: 'CUSTOM_DOMAIN_REQUIRED',
          error: 'Public addresses require a verified custom domain (workers.dev is not supported).',
        },
        409,
        SECURITY_HEADERS
      );
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body.' }, 400, SECURITY_HEADERS);
    }
    const label = typeof body.label === 'string' ? body.label.trim().toLowerCase() : '';
    const descriptorJwtOverride = typeof body.descriptorJwt === 'string' ? body.descriptorJwt.trim() : null;

    const publisherKeys = parseTrustedJwksJson(c.env.RELEASE_PUBLISHER_JWKS_JSON);
    if (!publisherKeys) {
      return c.json(
        { success: false, error_code: 'PUBLISHER_JWKS_UNCONFIGURED', error: 'RELEASE_PUBLISHER_JWKS_JSON is required.' },
        503,
        SECURITY_HEADERS
      );
    }

    // Check Executor compatibility before creating plan if Executor dispatch is configured
    if (c.env.EXECUTOR_DISPATCH_URL) {
      const health = await probeExecutorHealth(c.env.EXECUTOR_DISPATCH_URL);
      const prereq = evaluateExecutorPrerequisite({
        instanceId,
        minRequiredVersion: MIN_EXECUTOR_VERSION_FOR_PUBLIC_ADDRESS,
        requiredCapability: 'app_public_address',
        executorHealth: health,
        platformBootstrapOrigin: (c.env as unknown as Record<string, string | undefined>).PLATFORM_BOOTSTRAP_ORIGIN,
        adminReturnOrigin: c.env.CORE_ADMIN_ORIGIN,
        resumeSlug: slug,
        resumeOperationType: 'attach_address',
      });
      if (prereq.required) {
        return c.json(
          {
            success: false,
            error_code: prereq.reason || 'EXECUTOR_UPDATE_REQUIRED',
            error: 'Executor must be updated before setting up an App public address.',
            executorPrerequisite: prereq,
          },
          409,
          SECURITY_HEADERS
        );
      }
    }

    const forbiddenHosts = [
      c.env.CORE_API_ORIGIN,
      c.env.CORE_ADMIN_ORIGIN,
      c.env.EXECUTOR_DISPATCH_URL,
    ];

    // C-6: Collect known catalog App slugs (from Control Plane catalog if configured, plus provisioning policy)
    const extraKnownAppSlugs = new Set<string>();
    const policyRes = parseAppProvisioningPolicyJson(c.env.APP_PROVISIONING_POLICY_JSON);
    if (policyRes.ok) {
      for (const s of policyRes.apps.keys()) extraKnownAppSlugs.add(s.toLowerCase());
    }
    const feedBaseUrl = resolveNormalizedHttpsBaseUrl(c.env.PLATFORM_CONTROL_PLANE_URL);
    const feedReadToken = (c.env.PLATFORM_RELEASE_READ_TOKEN ?? '').trim();
    if (feedBaseUrl && feedReadToken) {
      try {
        const catRes = await fetchBoundedControlPlaneJson({
          baseUrl: feedBaseUrl,
          pathWithQuery: `/api/v1/control-plane/catalog?artifactType=app&channel=preview&limit=50`,
          bearerToken: feedReadToken,
          maxBytes: 1024 * 1024,
        });
        if (catRes.ok && Array.isArray((catRes.data as { items?: unknown[] })?.items)) {
          for (const entry of (catRes.data as { items: Array<{ slug?: string }> }).items) {
            if (typeof entry?.slug === 'string' && entry.slug.trim()) {
              extraKnownAppSlugs.add(entry.slug.trim().toLowerCase());
            }
          }
        }
      } catch {
        // Best-effort catalog lookup; Executor and Signer also enforce full catalog slugs
      }
    }

    const planRes = await createAttachAddressPlan(c.env.DB, {
      instanceId,
      instanceLockKey: instanceId,
      slug,
      label,
      siteDomain,
      forbiddenHosts,
      extraKnownAppSlugs: Array.from(extraKnownAppSlugs),
      actorSub,
      actorSid,
      coreEnv: c.env,
      resolvePublisherKey: async (kid) => publisherKeys.get(kid) ?? null,
      descriptorJwtOverride,
    });
    if (!planRes.ok) {
      const err = planRes as { ok: false; status: 400 | 403 | 404 | 409 | 500 | 503; code: string; error: string; conflictKind?: string };
      return c.json(
        {
          success: false,
          error_code: err.code,
          error: err.error,
          ...(err.conflictKind ? { conflictKind: err.conflictKind } : {}),
        },
        err.status,
        SECURITY_HEADERS
      );
    }

    return c.json(
      {
        success: true,
        data: sanitizeOperationForAdmin(planRes.row),
        hostname: planRes.hostname,
        label: planRes.label,
      },
      201,
      SECURITY_HEADERS
    );
  }
);

app.post(
  '/:slug/public-address/approve',
  checkPermission('apps:manage'),
  createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', maxJsonDepth: 3, requireNonEmptyJson: true }),
  async (c) => {
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string };
      return c.json({ success: false, error_code: err.code, error: err.error }, 403, SECURITY_HEADERS);
    }
    const slug = (c.req.param('slug') || '').trim().toLowerCase();
    const user = c.get('user') as { sub?: string; id?: string; sid?: string } | undefined;
    const actorSub = String(user?.sub || user?.id || '').trim();
    const actorSid = String(user?.sid || 'session').trim();
    const instanceId = (c.env.CORE_INSTANCE_ID || '').trim();
    if (!actorSub || !instanceId) {
      return c.json({ success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'Instance identity or actor session missing.' }, 503, SECURITY_HEADERS);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body.' }, 400, SECURITY_HEADERS);
    }
    const opId = typeof body.opId === 'string' ? body.opId.trim() : '';
    const expectedPlanHash = typeof body.expectedPlanHash === 'string' ? body.expectedPlanHash.trim() : '';
    if (!opId || !expectedPlanHash) {
      return c.json({ success: false, error_code: 'INVALID_APPROVAL_INPUT', error: 'opId and expectedPlanHash are required.' }, 400, SECURITY_HEADERS);
    }

    const opRow = (await c.env.DB.prepare(
      `SELECT * FROM wb_operation_journal WHERE op_id = ?1 AND target_slug = ?2 AND operation_subtype = 'attach_address' LIMIT 1`
    )
      .bind(opId, slug)
      .first()) as OperationJournalRow | null;
    if (!opRow) {
      return c.json({ success: false, error_code: 'OPERATION_NOT_FOUND', error: 'Public address plan not found.' }, 404, SECURITY_HEADERS);
    }

    const approveRes = await approveOperationPlan(c.env.DB, {
      opId,
      expectedPlanHash,
      expectedInstanceId: instanceId,
      expectedArtifactType: 'app',
      approvedBySub: actorSub,
      approvedBySid: actorSid,
      approvalNonce: crypto.randomUUID(),
    });
    if (!approveRes.ok) {
      const err = approveRes as { ok: false; status: 400 | 403 | 404 | 409 | 500; code: string; error: string };
      return c.json(
        { success: false, error_code: err.code, error: err.error },
        err.status,
        SECURITY_HEADERS
      );
    }

    let dispatchResult: Record<string, unknown> | null = null;
    const dispatchUrl = (c.env.EXECUTOR_DISPATCH_URL || '').trim();
    const dispatchToken = (c.env.EXECUTOR_DISPATCH_TOKEN || '').trim();
    if (dispatchUrl && dispatchToken) {
      const dispatched = await dispatchApprovedOperation({
        enabled: true,
        dispatchUrl,
        dispatchToken,
        instanceId,
        opId: approveRes.row.op_id,
        planHash: approveRes.row.plan_hash,
        nowIso: new Date().toISOString(),
      });
      await recordOperationDispatch(c.env.DB, {
        opId: approveRes.row.op_id,
        expectedPlanHash: approveRes.row.plan_hash,
        dispatch: dispatched,
      });
      dispatchResult = dispatched as unknown as Record<string, unknown>;
    }

    const refreshed = (await c.env.DB.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
      .bind(approveRes.row.op_id)
      .first()) as OperationJournalRow | null;

    return c.json(
      {
        success: true,
        data: sanitizeOperationForAdmin(refreshed ?? approveRes.row),
        dispatch: dispatchResult,
      },
      200,
      SECURITY_HEADERS
    );
  }
);

app.post('/:slug/public-address/check', checkPermission('apps:view'), async (c) => {
  const slug = (c.req.param('slug') || '').trim().toLowerCase();
  const rec = await getAppPublicAddressRecord(c.env.DB, slug);
  if (!rec) {
    return c.json(
      { success: false, error_code: 'PUBLIC_ADDRESS_NOT_FOUND', error: 'No attached public address found for this App.' },
      404,
      SECURITY_HEADERS
    );
  }
  const probe = await probePublicAddressReachability({ hostname: rec.hostname });
  const updated = await updateAppPublicAddressProbeResult(c.env.DB, {
    slug,
    reachable: probe.reachable,
    reasonCode: probe.reasonCode,
    checkedAt: probe.checkedAt,
  });
  return c.json(
    {
      success: true,
      data: {
        slug,
        hostname: rec.hostname,
        state: updated?.status ?? rec.status,
        reachable: probe.reachable,
        httpStatus: probe.httpStatus,
        reasonCode: probe.reasonCode,
        checkedAt: probe.checkedAt,
        attachedAt: updated?.attached_at ?? rec.attached_at,
        reachableAt: updated?.reachable_at ?? rec.reachable_at,
      },
    },
    200,
    SECURITY_HEADERS
  );
});

app.post(
  '/:slug/public-address/recover',
  checkPermission('apps:manage'),
  createBodyLimitMiddleware({ maxBytes: 4096, mode: 'json', maxJsonDepth: 3, requireNonEmptyJson: true }),
  async (c) => {
    const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
    if (!originCheck.ok) {
      const err = originCheck as { ok: false; status: 403; code: string; error: string };
      return c.json({ success: false, error_code: err.code, error: err.error }, 403, SECURITY_HEADERS);
    }
    const slug = (c.req.param('slug') || '').trim().toLowerCase();
    const user = c.get('user') as { sub?: string; id?: string; sid?: string } | undefined;
    const actorSub = String(user?.sub || user?.id || '').trim();
    const actorSid = String(user?.sid || 'session').trim();
    const instanceId = (c.env.CORE_INSTANCE_ID || '').trim();
    if (!actorSub || !instanceId) {
      return c.json({ success: false, error_code: 'INSTANCE_UNCONFIGURED', error: 'Instance identity or actor session missing.' }, 503, SECURITY_HEADERS);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ success: false, error_code: 'INVALID_JSON_BODY', error: 'Malformed JSON body.' }, 400, SECURITY_HEADERS);
    }
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    const opId = typeof body.opId === 'string' ? body.opId.trim() : '';
    if (!opId || (action !== 'check' && action !== 'close')) {
      return c.json(
        { success: false, error_code: 'INVALID_RECOVERY_INPUT', error: 'opId and action ("check" | "close") are required.' },
        400,
        SECURITY_HEADERS
      );
    }

    // C-7: Always prioritize an unfinished operation (locked_executing, verifying, recovery_required) for this App
    // so "Check again" and "Close" can never be stuck targeting a newer unapproved plan while an older op is unfinished.
    const unfinishedOpRow = (await c.env.DB.prepare(
      `SELECT * FROM wb_operation_journal
       WHERE target_slug = ?1 AND operation_subtype = 'attach_address'
         AND state IN ('locked_executing', 'verifying', 'recovery_required')
       ORDER BY
         CASE state
           WHEN 'locked_executing' THEN 0
           WHEN 'verifying' THEN 1
           WHEN 'recovery_required' THEN 2
           ELSE 3
         END ASC,
         created_at DESC
       LIMIT 1`
    )
      .bind(slug)
      .first()) as OperationJournalRow | null;
    const requestedOpRow = opId
      ? ((await c.env.DB.prepare(
          `SELECT * FROM wb_operation_journal WHERE op_id = ?1 AND target_slug = ?2 AND operation_subtype = 'attach_address' LIMIT 1`
        )
          .bind(opId, slug)
          .first()) as OperationJournalRow | null)
      : null;
    const opRow = unfinishedOpRow ?? requestedOpRow;
    if (!opRow) {
      return c.json({ success: false, error_code: 'OPERATION_NOT_FOUND', error: 'Public address operation not found.' }, 404, SECURITY_HEADERS);
    }
    const targetOpId = opRow.op_id;

    if (action === 'close') {
      // C-2: Always observe Executor before closing an active/approved operation; refuse if still running or unconfirmed!
      let executorObservation: { readonly execution: 'running' | 'stopped' | 'unknown'; readonly chainStatus?: string } | null = null;
      let executorUnreachable = false;
      if (
        c.env.EXECUTOR_DISPATCH_URL &&
        (opRow.state === 'approved' ||
          opRow.state === 'locked_executing' ||
          opRow.state === 'verifying' ||
          opRow.state === 'recovery_required')
      ) {
        const obsRes = await observeOperationFromExecutor(c.env, {
          instanceId,
          opId: opRow.op_id,
          planHash: opRow.plan_hash,
        });
        if (obsRes.ok) {
          executorObservation = {
            execution: obsRes.observation.execution,
            chainStatus: obsRes.observation.chainStatus,
          };
        } else {
          executorUnreachable = true;
        }
      }
      const closed = await closeAttachAddressOperation(c.env.DB, {
        opId: targetOpId,
        slug,
        actorSub,
        actorSid,
        note: typeof body.note === 'string' ? body.note.trim().slice(0, 200) : undefined,
        executorObservation,
        executorUnreachable,
      });
      if (!closed.ok) {
        const err = closed as { ok: false; status: 404 | 409; code: string; error: string };
        return c.json({ success: false, error_code: err.code, error: err.error }, err.status, SECURITY_HEADERS);
      }
      return c.json({ success: true, data: sanitizeOperationForAdmin(closed.row) }, 200, SECURITY_HEADERS);
    }

    // C-2 & C-3: action === 'check' — apply expiry, observe Executor, and reconcile/finish the operation when Executor's record gives the result!
    let currentRow = opRow;
    const nowIso = new Date().toISOString();
    if (currentRow.state === 'approved') {
      const expCheck = await expireUnclaimedApprovedOperationIfNeeded(c.env.DB, currentRow, nowIso);
      currentRow = expCheck.row;
    }
    let observation: Record<string, unknown> | null = null;
    if (c.env.EXECUTOR_DISPATCH_URL && currentRow.state !== 'succeeded' && currentRow.state !== 'compensated') {
      const obsRes = await observeOperationFromExecutor(c.env, {
        instanceId,
        opId: currentRow.op_id,
        planHash: currentRow.plan_hash,
      });
      if (obsRes.ok) {
        observation = obsRes.observation as unknown as Record<string, unknown>;
        const reconciled = await reconcileAttachAddressFromExecutorObservation(c.env.DB, {
          row: currentRow,
          observation: obsRes.observation,
          nowIso,
        });
        currentRow = reconciled.row;
      }
    }
    const refreshed = (await c.env.DB.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
      .bind(targetOpId)
      .first()) as OperationJournalRow | null;
    return c.json(
      {
        success: true,
        data: sanitizeOperationForAdmin(refreshed ?? currentRow),
        observation,
      },
      200,
      SECURITY_HEADERS
    );
  }
);

export default app;
