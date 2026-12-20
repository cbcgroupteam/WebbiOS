import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateApiDeployGuard, validateDashboardDeployGuard } from '../../../tools/deploy-guard.mjs';
import {
  clearLegacyUpdateCachesAndDefer,
  sanitizeInternalRedirectPath,
  sanitizeSafeExternalUrl,
  buildSafeSupportUrl,
  resolveSafeMediaUrl,
  validateTrustedMfeReleaseMetadata,
  inspectModuleImportGraph,
  verifyRemoteMfeEntryFailClosed,
  sha256HexBytes,
} from '../src/utils/security.ts';

function buildInternalChatIframeUrl(botId) {
  const safeId = encodeURIComponent(String(botId || '').trim());
  return `/apps/chatbot/chat/${safeId}?hideHeader=true`;
}

function validateRemoteAppTarget(appSlug, workerUrl, moduleName, options = {}) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(appSlug || '')) {
    return { ok: false, error: 'Untrusted or invalid application slug' };
  }
  if (!/^\.\/[A-Za-z0-9_/-]+$/.test(moduleName || '') || moduleName.includes('..')) {
    return { ok: false, error: 'Invalid remote module identifier' };
  }
  let parsed;
  try {
    parsed = new URL(workerUrl);
  } catch {
    return { ok: false, error: 'Invalid remote application URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Remote URL must not contain embedded credentials' };
  }
  const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol === 'http:') {
    if (!options.allowDevLocalhost || !isLocalhost) {
      return { ok: false, error: 'Remote application must use HTTPS' };
    }
  } else if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Unsupported remote URL protocol' };
  }
  const origin = parsed.origin;
  const allowlist = (options.allowedOrigins || [])
    .map((entry) => {
      try {
        return new URL(entry).origin;
      } catch {
        return '';
      }
    })
    .filter(Boolean);
  const isSameOrigin = Boolean(options.currentOrigin && origin === options.currentOrigin);
  const isExplicitlyAllowed = allowlist.includes(origin);
  const isAllowedDevLocalhost = Boolean(options.allowDevLocalhost && isLocalhost);
  if (!isSameOrigin && !isExplicitlyAllowed && !isAllowedDevLocalhost) {
    return { ok: false, error: `Untrusted remote origin blocked: ${origin}` };
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, normalizedBaseUrl: `${origin}${normalizedPath}` };
}

function hasRouteAccess(user, permissions, requiredPermission) {
  if (!user) return false;
  if (!requiredPermission) return true;
  if (user.role === 'owner') return true;
  return Array.isArray(permissions) && permissions.includes(requiredPermission);
}

test('InternalChatWidget: iframe URL never includes JWT token query parameter', () => {
  const url = buildInternalChatIframeUrl('bot_123');
  assert.equal(url, '/apps/chatbot/chat/bot_123?hideHeader=true');
  assert.equal(url.includes('token='), false);

  const src = readFileSync(resolve('apps/dashboard/src/components/InternalChatWidget.tsx'), 'utf8');
  assert.equal(src.includes('?token='), false, 'InternalChatWidget source must not embed JWT in query string');
  assert.equal(src.includes('buildInternalChatIframeUrl'), true);
});

test('RemoteAppLoader (SEC-R2A-01): strict origin allowlist only (no prefix/suffix/wildcard hostname trust) and redirect check', () => {
  // Explicit allowlist & same-origin allowed
  assert.equal(
    validateRemoteAppTarget('crm', 'https://wb-app-crm.pages.dev', './App', {
      allowedOrigins: ['https://wb-app-crm.pages.dev'],
    }).ok,
    true
  );
  assert.equal(
    validateRemoteAppTarget('wiki', 'https://admin.webbios.dev/mfe/wiki', './App', {
      currentOrigin: 'https://admin.webbios.dev',
    }).ok,
    true
  );

  // Prefix/suffix wildcard hosts MUST be blocked when not explicitly allowlisted
  assert.equal(validateRemoteAppTarget('crm', 'https://wb-app-crm.pages.dev', './App').ok, false);
  assert.equal(validateRemoteAppTarget('crm', 'https://wb-app-attacker.pages.dev', './App').ok, false);
  assert.equal(validateRemoteAppTarget('wiki', 'https://sub.webbios.dev', './App').ok, false);
  assert.equal(validateRemoteAppTarget('crm', 'https://evil.example.com', './App').ok, false);
  assert.equal(validateRemoteAppTarget('crm', 'http://wb-app-crm.pages.dev', './App').ok, false);
  assert.equal(validateRemoteAppTarget('crm', 'javascript:alert(1)', './App').ok, false);
  assert.equal(validateRemoteAppTarget('crm', 'https://user:pass@wb-app-crm.pages.dev', './App').ok, false);
  assert.equal(
    validateRemoteAppTarget('crm', 'https://wb-app-crm.pages.dev', './../Evil', {
      allowedOrigins: ['https://wb-app-crm.pages.dev'],
    }).ok,
    false
  );
  assert.equal(
    validateRemoteAppTarget('CRM_BAD!', 'https://wb-app-crm.pages.dev', './App', {
      allowedOrigins: ['https://wb-app-crm.pages.dev'],
    }).ok,
    false
  );
  assert.equal(
    validateRemoteAppTarget('crm', 'http://localhost:5174', './App', { allowDevLocalhost: false }).ok,
    false
  );
  assert.equal(
    validateRemoteAppTarget('crm', 'http://localhost:5174', './App', { allowDevLocalhost: true }).ok,
    true
  );

  const src = readFileSync(resolve('apps/dashboard/src/components/RemoteAppLoader.tsx'), 'utf8');
  assert.equal(src.includes('validateRemoteAppTarget'), true);
  assert.equal(src.includes(".endsWith('.webbios.dev')"), false, 'Must not trust suffix hostname');
  assert.equal(src.includes(".endsWith('.pages.dev')"), false, 'Must not trust pages.dev prefix/suffix');
  assert.equal(src.includes("mode: 'no-cors'"), false, 'Must not use opaque no-cors probe');
  assert.equal(src.includes("redirect: 'manual'"), true, 'Must check redirects explicitly');
});

test('App ProtectedRoute: fail-closed when user is null or lacks requiredPermission', () => {
  assert.equal(hasRouteAccess(null, ['users:view'], 'users:view'), false);
  assert.equal(hasRouteAccess({ role: 'staff' }, ['media:view'], 'users:manage'), false);
  assert.equal(hasRouteAccess({ role: 'staff' }, ['users:view'], 'users:view'), true);
  assert.equal(hasRouteAccess({ role: 'owner' }, [], 'users:manage'), true);
  assert.equal(hasRouteAccess({ role: 'staff' }, [], undefined), true);

  const src = readFileSync(resolve('apps/dashboard/src/App.tsx'), 'utf8');
  assert.equal(src.includes('hasRouteAccess'), true);
  assert.equal(src.includes('requiredPermission="users:manage"'), true);
  assert.equal(src.includes('platformSuite/'), false, 'Static platformSuite MFE imports must be removed');
});

test('R2-B / R2-B1 public-boundary, static MFE, SeoCard, xlsx removal & deploy-guard checks', () => {
  const viteCfg = readFileSync(resolve('apps/dashboard/vite.config.ts'), 'utf8');
  assert.equal(viteCfg.includes('platformSuite'), false);
  assert.equal(/pages\.dev\/assets\/remoteEntry/i.test(viteCfg), false);

  const apiIdx = readFileSync(resolve('apps/dashboard/src/api/index.ts'), 'utf8');
  assert.equal(/\.workers\.dev/i.test(apiIdx), false);
  assert.equal(/VITE_API_URL/.test(apiIdx), false, 'Production Dashboard API adapter must not read VITE_API_URL directly');

  const themesSrc = readFileSync(resolve('apps/dashboard/src/pages/themes/ThemesPage.tsx'), 'utf8');
  assert.equal(themesSrc.includes('127.0.0.1:8787'), false);
  assert.equal(themesSrc.includes('(MOCK)'), false);
  assert.equal(themesSrc.includes('WEBBIOS_PLATFORM'), false);

  const cliPack = readFileSync(resolve('packages/cli/src/commands/pack.ts'), 'utf8');
  assert.equal(/\.\.\/Webbi[A-Z]/.test(cliPack), false);

  const seoCard = readFileSync(resolve('packages/ui/src/components/SeoCard.tsx'), 'utf8');
  assert.equal(seoCard.includes('https://example.com/'), true);

  const auditPage = readFileSync(resolve('apps/dashboard/src/pages/system/AuditLogsPage.tsx'), 'utf8');
  assert.equal(auditPage.includes('value="xlsx"'), false);

  // Cross-platform deploy guard negative & positive tests (no real deploy, temp mock config only)
  const tmpDir = mkdtempSync(join(tmpdir(), 'webbios-guard-'));
  try {
    const validCfg = join(tmpDir, 'wrangler.valid.toml');
    writeFileSync(validCfg, 'name = "wb-staging-api"\nmain = "src/index.ts"\n', 'utf8');

    const cronCfg = join(tmpDir, 'wrangler.cron.toml');
    writeFileSync(cronCfg, 'name = "wb-staging-api"\n[triggers]\ncrons = ["* * * * *"]\n', 'utf8');

    const placeholderCfg = join(tmpDir, 'wrangler.placeholder.toml');
    writeFileSync(placeholderCfg, 'name = "wb-staging-api"\ndatabase_id = "REPLACE_WITH_YOUR_CORE_D1_ID"\n', 'utf8');

    const legacyNameCfg = join(tmpDir, 'wrangler.legacy.toml');
    writeFileSync(legacyNameCfg, 'name = "webbios-api"\n', 'utf8');

    // Missing env / legacy target / template config / placeholders / cron / CLI override bypass -> ALL BLOCKED
    assert.equal(validateApiDeployGuard({ env: {}, repoRoot: resolve('.') }).ok, false);
    assert.equal(
      validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'webbios-api', WEBBIOS_API_WRANGLER_CONFIG: validCfg },
        repoRoot: resolve('.'),
      }).ok,
      false
    );
    assert.equal(
      validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-staging-api', WEBBIOS_API_WRANGLER_CONFIG: 'apps/api/wrangler.toml' },
        repoRoot: resolve('.'),
      }).ok,
      false
    );
    assert.equal(
      validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-staging-api', WEBBIOS_API_WRANGLER_CONFIG: cronCfg },
        repoRoot: resolve('.'),
      }).ok,
      false
    );
    assert.equal(
      validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-staging-api', WEBBIOS_API_WRANGLER_CONFIG: placeholderCfg },
        repoRoot: resolve('.'),
      }).ok,
      false
    );
    assert.equal(
      validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-staging-api', WEBBIOS_API_WRANGLER_CONFIG: legacyNameCfg },
        repoRoot: resolve('.'),
      }).ok,
      false
    );
    assert.equal(
      validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-staging-api', WEBBIOS_API_WRANGLER_CONFIG: validCfg },
        extraArgs: ['--name=webbios-api'],
        repoRoot: resolve('.'),
      }).ok,
      false
    );
    assert.equal(
      validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-staging-api', WEBBIOS_API_WRANGLER_CONFIG: validCfg },
        extraArgs: ['-c', 'apps/api/wrangler.toml'],
        repoRoot: resolve('.'),
      }).ok,
      false
    );

    // Valid non-legacy config & matching target -> ALLOWED
    assert.equal(
      validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-staging-api', WEBBIOS_API_WRANGLER_CONFIG: validCfg },
        repoRoot: resolve('.'),
      }).ok,
      true
    );

    // Dashboard deploy guard
    assert.equal(validateDashboardDeployGuard({ env: {} }).ok, false);
    assert.equal(
      validateDashboardDeployGuard({ env: { WEBBIOS_DASHBOARD_PAGES_PROJECT: 'webbios-dashboard-webbios-platform' } }).ok,
      false
    );
    assert.equal(
      validateDashboardDeployGuard({
        env: { WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-staging-dashboard' },
        extraArgs: ['--project-name=webbios-dashboard-webbios-platform'],
      }).ok,
      false
    );
    assert.equal(
      validateDashboardDeployGuard({ env: { WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-staging-dashboard' } }).ok,
      true
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WP-P2-04 MFE Integrity (behavioral negatives): fail-closed metadata, inactive app, redirect/MIME/size, changed bytes, unpinned chunk & zero second-fetch TOCTOU', async () => {
  const cleanEntrySource = `import './chunk-a.js';\nexport function mount() { return 'ok'; }\n`;
  const cleanEntryBytes = new TextEncoder().encode(cleanEntrySource);
  const cleanEntryHash = await sha256HexBytes(cleanEntryBytes);
  const chunkAHash = 'a'.repeat(64);

  const validMeta = {
    schemaVersion: '1.0.0',
    artifactType: 'app',
    releaseId: 'rel_01JTEST000000000000000000',
    slug: 'crm',
    version: '1.0.0',
    instanceId: 'inst_01',
    origin: 'https://wb-app-crm.pages.dev',
    entryAssetPath: 'assets/remoteEntry.js',
    assetIntegrityManifest: {
      'assets/remoteEntry.js': cleanEntryHash,
      'assets/chunk-a.js': chunkAHash,
    },
    descriptorVerifiedByCore: true,
  };

  let fetchCalls = 0;
  const failIfFetched = async () => {
    fetchCalls += 1;
    throw new Error('fetch should not have been called');
  };

  // 1. Inactive/stopped app blocked BEFORE any network fetch
  for (const badStatus of ['stopped', 'inactive', '', undefined, null]) {
    const res = await verifyRemoteMfeEntryFailClosed({
      appSlug: 'crm',
      appStatus: badStatus,
      normalizedBaseUrl: 'https://wb-app-crm.pages.dev',
      releaseMetadata: validMeta,
      fetchImpl: failIfFetched,
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'MFE_APP_NOT_ACTIVE');
  }
  assert.equal(fetchCalls, 0);

  // 2. Missing / untrusted / mismatched Layer 2A release metadata blocked BEFORE any fetch
  const badMetaCases = [
    [null, 'MFE_MISSING_TRUSTED_RELEASE_METADATA'],
    [{ ...validMeta, descriptorVerifiedByCore: false }, 'MFE_UNVERIFIED_RELEASE_DESCRIPTOR'],
    [{ ...validMeta, schemaVersion: '2.0.0' }, 'MFE_UNSUPPORTED_DESCRIPTOR_SCHEMA'],
    [{ ...validMeta, artifactType: 'theme' }, 'MFE_INVALID_ARTIFACT_TYPE'],
    [{ ...validMeta, slug: 'wiki' }, 'MFE_SLUG_MISMATCH'],
    [{ ...validMeta, instanceId: 'inst_other' }, 'MFE_INSTANCE_MISMATCH'],
    [{ ...validMeta, origin: 'https://evil.example' }, 'MFE_ORIGIN_BINDING_MISMATCH'],
    [{ ...validMeta, assetIntegrityManifest: { 'assets/other.js': chunkAHash } }, 'MFE_ENTRY_DIGEST_MISSING'],
  ];
  for (const [meta, expectedCode] of badMetaCases) {
    const res = await verifyRemoteMfeEntryFailClosed({
      appSlug: 'crm',
      appStatus: 'running',
      normalizedBaseUrl: 'https://wb-app-crm.pages.dev',
      releaseMetadata: meta,
      expectedInstanceId: 'inst_01',
      fetchImpl: failIfFetched,
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, expectedCode);
  }
  assert.equal(fetchCalls, 0);

  // Also test validateTrustedMfeReleaseMetadata directly rejects bad digest format
  assert.equal(
    validateTrustedMfeReleaseMetadata(
      { ...validMeta, assetIntegrityManifest: { 'assets/remoteEntry.js': 'not-a-sha256' } },
      { appSlug: 'crm', expectedOrigin: 'https://wb-app-crm.pages.dev' }
    ).ok,
    false
  );

  // 3. Redirect on entry GET blocked (redirect: 'manual', credentials: 'omit')
  let capturedInit;
  const redirectRes = await verifyRemoteMfeEntryFailClosed({
    appSlug: 'crm',
    appStatus: 'active',
    normalizedBaseUrl: 'https://wb-app-crm.pages.dev',
    releaseMetadata: validMeta,
    fetchImpl: async (_url, init) => {
      capturedInit = init;
      return new Response('', { status: 302, headers: { Location: 'https://evil.example/payload.js' } });
    },
  });
  assert.equal(redirectRes.ok, false);
  assert.equal(redirectRes.code, 'MFE_REDIRECT_BLOCKED');
  assert.equal(capturedInit?.redirect, 'manual');
  assert.equal(capturedInit?.credentials, 'omit');

  // 4. Non-JavaScript MIME rejected fail-closed
  const badMimeRes = await verifyRemoteMfeEntryFailClosed({
    appSlug: 'crm',
    appStatus: 'active',
    normalizedBaseUrl: 'https://wb-app-crm.pages.dev',
    releaseMetadata: validMeta,
    fetchImpl: async () => new Response('<script>alert(1)</script>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
  });
  assert.equal(badMimeRes.ok, false);
  assert.equal(badMimeRes.code, 'MFE_INVALID_MIME_TYPE');

  // 5. Oversized actual stream WITHOUT Content-Length aborted early & rejected
  let streamCanceled = false;
  let chunksPulled = 0;
  const oversizedRes = await verifyRemoteMfeEntryFailClosed({
    appSlug: 'crm',
    appStatus: 'active',
    normalizedBaseUrl: 'https://wb-app-crm.pages.dev',
    releaseMetadata: validMeta,
    maxBytes: 1024,
    fetchImpl: async () => {
      const stream = new ReadableStream({
        pull(controller) {
          chunksPulled += 1;
          controller.enqueue(new Uint8Array(1024).fill(65));
        },
        cancel() {
          streamCanceled = true;
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/javascript' } });
    },
  });
  assert.equal(oversizedRes.ok, false);
  assert.equal(oversizedRes.code, 'MFE_ENTRY_TOO_LARGE');
  assert.equal(streamCanceled, true);
  assert.ok(chunksPulled <= 3, `Expected early stream cancel, pulled ${chunksPulled} chunks`);

  // 6. Changed bytes (1-byte tamper) fails SHA-256 verification
  const tamperedBytes = new TextEncoder().encode(cleanEntrySource + ' ');
  const tamperedRes = await verifyRemoteMfeEntryFailClosed({
    appSlug: 'crm',
    appStatus: 'active',
    normalizedBaseUrl: 'https://wb-app-crm.pages.dev',
    releaseMetadata: validMeta,
    fetchImpl: async () => new Response(tamperedBytes, { status: 200, headers: { 'Content-Type': 'application/javascript' } }),
  });
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.code, 'MFE_INTEGRITY_MISMATCH');

  // 7. Secondary chunk & non-literal dynamic import bypasses blocked even when entry hash matches
  const unpinnedSource = `import './unpinned-evil.js';\nexport default 1;\n`;
  const unpinnedBytes = new TextEncoder().encode(unpinnedSource);
  const unpinnedHash = await sha256HexBytes(unpinnedBytes);
  const unpinnedRes = await verifyRemoteMfeEntryFailClosed({
    appSlug: 'crm',
    appStatus: 'active',
    normalizedBaseUrl: 'https://wb-app-crm.pages.dev',
    releaseMetadata: {
      ...validMeta,
      assetIntegrityManifest: { 'assets/remoteEntry.js': unpinnedHash },
    },
    fetchImpl: async () => new Response(unpinnedBytes, { status: 200, headers: { 'Content-Type': 'application/javascript' } }),
  });
  assert.equal(unpinnedRes.ok, false);
  assert.equal(unpinnedRes.code, 'MFE_UNPINNED_SECONDARY_CHUNK');

  assert.equal(
    inspectModuleImportGraph(`const mod = import(dynamicVar);`, 'assets/remoteEntry.js', validMeta.assetIntegrityManifest).ok,
    false
  );
  assert.equal(
    inspectModuleImportGraph(`import 'https://evil.example/x.js';`, 'assets/remoteEntry.js', validMeta.assetIntegrityManifest).ok,
    false
  );

  // 8. Valid bytes + pinned graph => single bounded GET ONLY (fetchCalls === 1, ZERO second-fetch TOCTOU) & explicit deferral
  let singleFetchCount = 0;
  const verifiedDeferred = await verifyRemoteMfeEntryFailClosed({
    appSlug: 'crm',
    appStatus: 'active',
    normalizedBaseUrl: 'https://wb-app-crm.pages.dev',
    releaseMetadata: validMeta,
    fetchImpl: async () => {
      singleFetchCount += 1;
      return new Response(cleanEntryBytes, { status: 200, headers: { 'Content-Type': 'text/javascript; charset=utf-8' } });
    },
  });
  assert.equal(singleFetchCount, 1, 'Must issue exactly one bounded GET and never refetch');
  assert.equal(verifiedDeferred.ok, false);
  assert.equal(verifiedDeferred.code, 'MFE_VERIFIED_EXECUTION_DEFERRED');
  assert.equal(verifiedDeferred.verifiedSha256, cleanEntryHash);

  // 9. Source boundary verification: zero verify-then-refetch, zero Blob execution workaround, Error Boundary wired
  const loaderSrc = readFileSync(resolve('apps/dashboard/src/components/RemoteAppLoader.tsx'), 'utf8');
  assert.equal(loaderSrc.includes('__federation_method_getRemote'), false);
  assert.equal(loaderSrc.includes('createObjectURL'), false);
  assert.equal(loaderSrc.includes('RemoteErrorBoundary'), true);
  assert.equal(loaderSrc.includes('generationRef'), true);

  const containerSrc = readFileSync(resolve('apps/dashboard/src/pages/apps/AppContainer.tsx'), 'utf8');
  assert.equal(containerSrc.includes('isActiveAppStatus'), true);
  assert.equal(containerSrc.includes('RemoteErrorBoundary'), true);
  assert.equal(containerSrc.includes('AbortController'), true);
});

test('WP-P2-04 URL, Redirect, SupportDrawer & Media URL sanitization (behavioral negatives)', () => {
  // 1. Internal redirect sanitization (open redirect / backslash / loop / token query negatives)
  for (const badRedirect of [
    '',
    'https://evil.example/phish',
    '//evil.example/phish',
    '/\\evil.example',
    '/apps\\evil',
    '/apps/../admin',
    '/dashboard?token=secret_jwt',
    '/login',
    '/forgot-password',
    '/apps\r\nSet-Cookie: a=b',
  ]) {
    assert.equal(sanitizeInternalRedirectPath(badRedirect, '/'), '/', `Expected unsafe redirect rejected: ${badRedirect}`);
  }
  assert.equal(sanitizeInternalRedirectPath('/apps/crm?tab=orders#top', '/'), '/apps/crm?tab=orders#top');

  // 2. External URL sanitization
  for (const badUrl of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'blob:https://wiki.webbios.dev/123',
    'http://wiki.webbios.dev/docs',
    '//wiki.webbios.dev/docs',
    'https://user:pass@wiki.webbios.dev/docs',
    'https://wiki.webbios.dev/docs?token=leaked',
    'https://evil.example/docs',
  ]) {
    assert.equal(
      sanitizeSafeExternalUrl(badUrl, { allowedOrigins: ['https://wiki.webbios.dev'] }),
      null,
      `Expected unsafe external URL rejected: ${badUrl}`
    );
  }
  assert.equal(
    sanitizeSafeExternalUrl('https://wiki.webbios.dev/document/intro', { allowedOrigins: ['https://wiki.webbios.dev'] }),
    'https://wiki.webbios.dev/document/intro'
  );

  // 3. SupportDrawer URL & docId safety
  assert.equal(buildSafeSupportUrl({ url: 'https://evil.example/guide' }).ok, false);
  assert.equal(buildSafeSupportUrl({ url: 'javascript:alert(1)' }).ok, false);
  assert.equal(buildSafeSupportUrl({ docId: '../secrets' }).ok, false);
  assert.equal(buildSafeSupportUrl({ docId: 'guide?token=abc' }).ok, false);
  const safeDoc = buildSafeSupportUrl({ docId: 'media.guide_01', lang: 'vi' });
  assert.equal(safeDoc.ok, true);
  if (safeDoc.ok) {
    assert.equal(safeDoc.resolvedUrl, 'https://wiki.webbios.dev/document/media.guide_01?lang=vi');
    assert.equal(safeDoc.embedUrl, 'https://wiki.webbios.dev/document/media.guide_01?lang=vi&embed=true');
  }

  // 4. Media URL sanitization
  assert.equal(resolveSafeMediaUrl('https://cdn.webbios.dev', 'javascript:alert(1)'), null);
  assert.equal(resolveSafeMediaUrl('https://cdn.webbios.dev', '//evil.example/x.png'), null);
  assert.equal(resolveSafeMediaUrl('https://cdn.webbios.dev', '/../secret.png'), null);
  assert.equal(resolveSafeMediaUrl('https://cdn.webbios.dev', '/img.png?token=jwt'), null);
  assert.equal(resolveSafeMediaUrl('http://cdn.webbios.dev', '/img.png'), null);
  assert.equal(resolveSafeMediaUrl('https://cdn.webbios.dev', '/Uploads/logo.png'), 'https://cdn.webbios.dev/Uploads/logo.png');

  // 5. Dashboard wiring checks (Login, SupportDrawer, DashboardLayout, App RBAC)
  const loginSrc = readFileSync(resolve('apps/dashboard/src/pages/Login.tsx'), 'utf8');
  assert.equal(loginSrc.includes('sanitizeInternalRedirectPath'), true);

  const supportSrc = readFileSync(resolve('apps/dashboard/src/components/SupportDrawer.tsx'), 'utf8');
  assert.equal(supportSrc.includes('buildSafeSupportUrl'), true);
  assert.equal(supportSrc.includes('referrerPolicy="no-referrer"'), true);

  const layoutSrc = readFileSync(resolve('apps/dashboard/src/layouts/DashboardLayout.tsx'), 'utf8');
  assert.equal(layoutSrc.includes('resolveSafeMediaUrl'), true);
  assert.equal(layoutSrc.includes('buildSafeSupportUrl'), true);

  const appSrc = readFileSync(resolve('apps/dashboard/src/App.tsx'), 'utf8');
  assert.equal(appSrc.includes('path="/themes" element={<ProtectedRoute requiredPermission="apps:view">'), true);
  assert.equal(appSrc.includes('path="/themes/:themeId/builder" element={<FullScreenProtectedRoute requiredPermission="apps:manage">'), true);
  assert.equal(appSrc.includes('path="/settings/security"'), true);
  assert.equal(appSrc.includes('resolveSafeMediaUrl'), true);
});

test('WP-P2-04 Legacy Platform polling disabled, stale cache cleared, 503 deferred, Media 207/409 & Theme Manager real API wiring', () => {
  // 1. Behavioral test: clears stale legacy update keys and issues ZERO fetch calls
  const store = new Map([
    ['webbios_update_status', '{"hasUpdate":true,"latestVersion":"9.9.9"}'],
    ['webbios_active_update_job', 'job_stale_123'],
    ['unrelated_key', 'keep_me'],
  ]);
  const mockStorage = {
    removeItem(k) {
      store.delete(k);
    },
  };

  const origFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = () => {
    fetchCalled = true;
    throw new Error('Legacy platform polling must not execute');
  };
  try {
    const state = clearLegacyUpdateCachesAndDefer(mockStorage);
    assert.equal(state.hasUpdate, false);
    assert.equal(state.latestVersion, null);
    assert.equal(state.deferred, true);
    assert.equal(state.errorCode, 'CORE_UPDATE_DISPATCH_DEFERRED');
    assert.equal(fetchCalled, false);
    assert.equal(store.has('webbios_update_status'), false);
    assert.equal(store.has('webbios_active_update_job'), false);
    assert.equal(store.get('unrelated_key'), 'keep_me');
  } finally {
    globalThis.fetch = origFetch;
  }

  // 2. Zero legacy Platform polling / zero WEBBIOS_PLATFORM / zero simInterval across update & app pages
  for (const relPath of [
    'apps/dashboard/src/hooks/useUpdateChecker.ts',
    'apps/dashboard/src/pages/WebbiOS/UpdatesPage.tsx',
    'apps/dashboard/src/pages/apps/AppsStorePage.tsx',
  ]) {
    const src = readFileSync(resolve(relPath), 'utf8');
    assert.equal(src.includes('platform.webbios.dev'), false, `${relPath} must not poll platform.webbios.dev`);
    assert.equal(src.includes('WEBBIOS_PLATFORM'), false, `${relPath} must not use WEBBIOS_PLATFORM fallback`);
    assert.equal(src.includes('simInterval'), false, `${relPath} must not simulate fake progress`);
    assert.equal(src.includes('VITE_PLATFORM_API_URL'), false, `${relPath} must not poll VITE_PLATFORM_API_URL`);
  }

  // 3. Unified AppsStorePage & AppDetailModal truthful uninstall dataRetained & safe workerUrl link
  const storePageSrc = readFileSync(resolve('apps/dashboard/src/pages/apps/AppsStorePage.tsx'), 'utf8');
  const detailModalSrc = readFileSync(resolve('apps/dashboard/src/components/lifecycle/AppDetailModal.tsx'), 'utf8');
  assert.equal(storePageSrc.includes('dataRetained === true'), true);
  assert.equal(detailModalSrc.includes('sanitizeSafeExternalUrl'), true);
  assert.equal(detailModalSrc.includes('rel="noopener noreferrer"'), true);

  // 4. ThemesPage real Core Themes API + CAS 409 + RBAC + honest registry vs live status + zero mocks
  const themesPageSrc = readFileSync(resolve('apps/dashboard/src/pages/themes/ThemesPage.tsx'), 'utf8');
  assert.equal(themesPageSrc.includes('webbios.themes.list'), true);
  assert.equal(themesPageSrc.includes('webbios.themes.activate'), true);
  assert.equal(themesPageSrc.includes('webbios.themes.deactivate'), true);
  assert.equal(themesPageSrc.includes('expectedUpdatedAt'), true);
  assert.equal(themesPageSrc.includes('apps:manage'), true);
  assert.equal(themesPageSrc.includes('wiki01'), false);
  assert.equal(themesPageSrc.includes('theme-ecommerce01'), false);

  // 5. MediaPage & SettingsPage private Blob auth, revokeObjectURL, 409 CAS, 207 partial, explicit public logo/favicon
  const mediaPageSrc = readFileSync(resolve('apps/dashboard/src/pages/media/MediaPage.tsx'), 'utf8');
  assert.equal(mediaPageSrc.includes('fetchContentBlob'), true);
  assert.equal(mediaPageSrc.includes('revokeObjectURL'), true);
  assert.equal(mediaPageSrc.includes('VISIBILITY_CONFLICT'), true);
  assert.equal(mediaPageSrc.includes('res.partial'), true);
  assert.equal(mediaPageSrc.includes('retryableIds'), true);
  assert.equal(mediaPageSrc.includes('window.open('), false);

  const settingsPageSrc = readFileSync(resolve('apps/dashboard/src/pages/system/SettingsPage.tsx'), 'utf8');
  assert.equal(settingsPageSrc.includes('ALLOWED_IMAGE_UPLOAD_MIME_TYPES'), true);
  assert.equal(settingsPageSrc.includes("'public'"), true);
  assert.equal(settingsPageSrc.includes('resolveSafeMediaUrl'), true);
});
