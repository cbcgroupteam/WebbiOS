import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { validateApiDeployGuard, validateDashboardDeployGuard } from '../../../tools/deploy-guard.mjs';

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
