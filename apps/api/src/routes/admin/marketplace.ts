import { Hono } from 'hono';
import { Env } from '../../bindings';
import { authMiddleware } from '../../middlewares/auth';
import { checkPermission } from '../../middlewares/rbac';
import {
  buildVerifiedAppMaterialPreview,
  fetchBoundedControlPlaneJson,
  parseTrustedJwksJson,
  resolveNormalizedHttpsBaseUrl,
  verifySignedAppManifestSource,
} from '../../foundation/registry-repo';
import {
  extractVerifiedAppPresentationMetadata,
  verifySignedReleaseDescriptor,
} from '../../foundation/manifest-validator';
import {
  deriveMinExecutorVersion,
  evaluateExecutorPrerequisite,
  probeExecutorHealth,
} from '../../foundation/executor-prerequisite';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
} as const;

const ALLOWED_DISCOVERY_CHANNELS = new Set(['dev', 'preview']);

const app = new Hono<{ Bindings: Env }>();

app.use('*', authMiddleware, checkPermission('apps:view'));

/**
 * Authenticated read-only app catalog discovery via the configured Control Plane
 * (`/api/v1/control-plane/catalog`). Fails closed when unconfigured or offline without
 * impacting active instance apps. Stable channel remains explicitly deferred (503).
 */
app.get('/apps', async (c) => {
  const rawChannel = (c.req.query('channel') || 'preview').trim().toLowerCase();
  if (rawChannel === 'stable') {
    return c.json(
      {
        success: false,
        deferred: true,
        error_code: 'STABLE_CHANNEL_DEFERRED',
        error: 'Stable release channel discovery is deferred until formal channel promotion approval.',
        data: [],
      },
      503,
      NO_STORE_HEADERS
    );
  }
  if (!ALLOWED_DISCOVERY_CHANNELS.has(rawChannel)) {
    return c.json(
      {
        success: false,
        error_code: 'INVALID_CHANNEL',
        error: 'Channel must be one of: dev, preview',
        data: [],
      },
      400,
      NO_STORE_HEADERS
    );
  }

  const baseUrl = resolveNormalizedHttpsBaseUrl(c.env?.PLATFORM_CONTROL_PLANE_URL);
  const readToken = (c.env?.PLATFORM_RELEASE_READ_TOKEN || '').trim();
  if (!baseUrl || !readToken) {
    return c.json(
      {
        success: false,
        deferred: true,
        error_code: 'CONTROL_PLANE_UNCONFIGURED',
        error: 'Authenticated Control Plane URL or release:read token is not configured for this instance.',
        channel: rawChannel,
        data: [],
      },
      503,
      NO_STORE_HEADERS
    );
  }

  const rawLimit = Number.parseInt(c.req.query('limit') || '20', 10);
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 50 ? rawLimit : 20;

  const res = await fetchBoundedControlPlaneJson({
    baseUrl,
    pathWithQuery: `/api/v1/control-plane/catalog?artifactType=app&channel=${encodeURIComponent(rawChannel)}&limit=${limit}`,
    bearerToken: readToken,
  });

  if (!res.ok) {
    const errRes = res as { ok: false; status: number; code: string; error: string };
    const status = (errRes.status === 404 || errRes.status === 410 || errRes.status === 502 || errRes.status === 503 || errRes.status === 504
      ? errRes.status
      : 502) as 404 | 410 | 502 | 503 | 504;
    return c.json(
      {
        success: false,
        error_code: errRes.code,
        error: errRes.error,
        channel: rawChannel,
        data: [],
      },
      status,
      NO_STORE_HEADERS
    );
  }

  const rawItems = Array.isArray(res.data.items)
    ? res.data.items
    : Array.isArray(res.data.data)
      ? res.data.data
      : [];

  const publisherKeys = parseTrustedJwksJson(c.env.RELEASE_PUBLISHER_JWKS_JSON);
  const [installedRows, executorHealth] = await Promise.all([
    c.env.DB.prepare(`SELECT slug, status FROM wb_local_installations`).all().catch(() => ({ results: [] })),
    c.env.EXECUTOR_DISPATCH_URL ? probeExecutorHealth(c.env.EXECUTOR_DISPATCH_URL) : Promise.resolve(null),
  ]);
  const adminReturnOrigin = c.req.header('origin') ?? ((c.env.CORE_ADMIN_ORIGIN || '').trim() || undefined);
  const platformBootstrapOrigin = resolveNormalizedHttpsBaseUrl(c.env.PLATFORM_CONTROL_PLANE_URL) ?? 'https://api.webbios.dev';
  const installedStatusBySlug = new Map<string, string>();
  for (const r of (installedRows.results ?? []) as Array<{ slug?: string; status?: string }>) {
    if (typeof r?.slug === 'string' && typeof r?.status === 'string') {
      installedStatusBySlug.set(r.slug, r.status);
    }
  }

  // Return strictly sanitized catalog display fields (strip raw descriptorJwt, manifestJson, URLs, credentials)
  const items: Array<Record<string, unknown>> = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const slug = typeof rec.slug === 'string' ? rec.slug.trim() : '';
    if (!slug) continue;
    const version = typeof rec.version === 'string' ? rec.version.trim() : undefined;
    const latestVersion = typeof rec.latestVersion === 'string' ? rec.latestVersion.trim() : undefined;
    const nested = Array.isArray(rec.availableReleases)
      ? rec.availableReleases
      : Array.isArray(rec.releases)
        ? rec.releases
        : [];
    const versionSet = new Set<string>();
    let hasSignedNested = false;
    const releasePool: Array<Record<string, unknown>> = [];
    for (const rel of nested.slice(0, 25)) {
      if (!rel || typeof rel !== 'object' || Array.isArray(rel)) continue;
      const r = rel as Record<string, unknown>;
      if (r.status === 'revoked') continue;
      releasePool.push(r);
      const v = typeof r.version === 'string' ? r.version.trim() : '';
      if (v) versionSet.add(v);
      if (typeof r.descriptorJwt === 'string' && r.descriptorJwt.trim() && typeof r.manifestJson === 'string' && r.manifestJson) {
        hasSignedNested = true;
      }
    }
    releasePool.push(rec);
    if (latestVersion) versionSet.add(latestVersion);
    if (version) versionSet.add(version);
    const hasSignedTop =
      typeof rec.descriptorJwt === 'string' &&
      rec.descriptorJwt.trim().length > 0 &&
      typeof rec.manifestJson === 'string' &&
      rec.manifestJson.length > 0;
    const candidateVer = latestVersion || version || '';
    const existingStatus = installedStatusBySlug.get(slug);
    const opType: 'install' | 'update' | 'reinstall' = !existingStatus
      ? 'install'
      : existingStatus === 'uninstalled'
        ? 'reinstall'
        : 'update';
    const matchedRel = candidateVer
      ? releasePool.find((r) => {
          const rv = typeof r.version === 'string' ? r.version.trim() : typeof r.latestVersion === 'string' ? r.latestVersion.trim() : '';
          return rv === candidateVer && r.status !== 'revoked';
        })
      : undefined;
    const matchedDescriptorJwt = typeof matchedRel?.descriptorJwt === 'string' ? matchedRel.descriptorJwt.trim() : '';
    const matchedManifestJson = typeof matchedRel?.manifestJson === 'string' ? matchedRel.manifestJson : null;
    const materialPreview =
      candidateVer && rec.status !== 'revoked'
        ? await buildVerifiedAppMaterialPreview({
            db: c.env.DB,
            env: c.env,
            publisherKeys,
            slug,
            targetVersion: candidateVer,
            operationType: opType,
            descriptorJwt: matchedDescriptorJwt,
            manifestJson: matchedManifestJson,
          })
        : null;

    // Extract presentation metadata ONLY from cryptographically verified signed manifest bytes
    // when available; otherwise fall back safely to sanitized catalog fields.
    let verifiedManifestObj: unknown = null;
    if (publisherKeys && matchedDescriptorJwt && matchedManifestJson && rec.status !== 'revoked') {
      try {
        const descRes = await verifySignedReleaseDescriptor({
          descriptorJwt: matchedDescriptorJwt,
          resolvePublisherKey: async (kid) => publisherKeys.get(kid) ?? null,
        });
        if (descRes.ok && descRes.descriptor.artifactType === 'app' && descRes.descriptor.slug === slug) {
          const manifestRes = await verifySignedAppManifestSource({
            manifestSource: matchedManifestJson,
            descriptor: descRes.descriptor,
          });
          if (manifestRes.ok) {
            verifiedManifestObj = manifestRes.manifest;
          }
        }
      } catch {
        verifiedManifestObj = null;
      }
    }

    const presentation = extractVerifiedAppPresentationMetadata(verifiedManifestObj, {
      name: typeof rec.name === 'string' ? rec.name : undefined,
      publisher: typeof rec.publisher === 'string' ? rec.publisher : undefined,
      description: typeof rec.description === 'string' ? rec.description : undefined,
    });

    let manifestForPrereq: Record<string, unknown> | null =
      verifiedManifestObj && typeof verifiedManifestObj === 'object'
        ? (verifiedManifestObj as Record<string, unknown>)
        : null;
    if (!manifestForPrereq && matchedManifestJson) {
      try {
        manifestForPrereq = JSON.parse(matchedManifestJson) as Record<string, unknown>;
      } catch {
        manifestForPrereq = null;
      }
    }
    const executorPrerequisite =
      c.env.EXECUTOR_DISPATCH_URL && candidateVer && rec.status !== 'revoked'
        ? evaluateExecutorPrerequisite({
            instanceId: (c.env.CORE_INSTANCE_ID ?? '').trim() || 'unknown',
            minRequiredVersion: deriveMinExecutorVersion({
              operationType: opType,
              manifestRequiresAiBinding: Boolean(
                (manifestForPrereq?.resources as Record<string, unknown> | undefined)?.ai
              ),
              explicitMinExecutorVersion:
                typeof (manifestForPrereq?.compatibility as Record<string, unknown> | undefined)?.minExecutorVersion === 'string'
                  ? String((manifestForPrereq?.compatibility as Record<string, unknown>).minExecutorVersion)
                  : null,
            }),
            executorHealth,
            platformBootstrapOrigin,
            adminReturnOrigin,
            resumeSlug: slug,
            resumeOperationType: opType,
          })
        : null;

    items.push({
      slug,
      ...(presentation.name ? { name: presentation.name } : typeof rec.name === 'string' ? { name: rec.name } : {}),
      ...(version ? { version } : {}),
      ...(latestVersion ? { latestVersion } : {}),
      ...(presentation.publisher
        ? { publisher: presentation.publisher }
        : typeof rec.publisher === 'string'
          ? { publisher: rec.publisher }
          : {}),
      ...(presentation.developerName ? { developerName: presentation.developerName } : {}),
      ...(presentation.icon ? { icon: presentation.icon } : {}),
      ...(presentation.iconBgColor ? { iconBgColor: presentation.iconBgColor } : {}),
      ...(presentation.description
        ? { description: presentation.description }
        : typeof rec.description === 'string'
          ? { description: rec.description }
          : {}),
      ...(presentation.descriptions ? { descriptions: presentation.descriptions } : {}),
      ...(typeof rec.status === 'string' ? { status: rec.status } : {}),
      ...(typeof rec.releaseId === 'string' ? { releaseId: rec.releaseId } : {}),
      ...(typeof rec.bundleSha256 === 'string' ? { bundleSha256: rec.bundleSha256 } : {}),
      availableVersions: Array.from(versionSet),
      planReady: rec.status !== 'revoked' && (hasSignedTop || hasSignedNested),
      ...(materialPreview ? { materialPreview } : {}),
      ...(executorPrerequisite ? { executorPrerequisite } : {}),
    });
  }

  return c.json(
    {
      success: true,
      channel: rawChannel,
      data: items,
    },
    200,
    NO_STORE_HEADERS
  );
});

export default app;
