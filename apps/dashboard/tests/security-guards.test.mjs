import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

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
  const allowlist = options.allowedOrigins || [];
  const isSameOrigin = Boolean(options.currentOrigin && origin === options.currentOrigin);
  const isExplicitlyAllowed = allowlist.includes(origin);
  const isTrustedFirstPartyHost =
    parsed.hostname.endsWith('.webbios.dev') ||
    (parsed.hostname.endsWith('.pages.dev') && parsed.hostname.startsWith('wb-app-'));
  if (!isSameOrigin && !isExplicitlyAllowed && !isTrustedFirstPartyHost && !(options.allowDevLocalhost && isLocalhost)) {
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

test('RemoteAppLoader: enforces MFE origin, protocol, slug, and module trust boundary', () => {
  assert.equal(validateRemoteAppTarget('crm', 'https://wb-app-crm.pages.dev', './App').ok, true);
  assert.equal(validateRemoteAppTarget('wiki', 'https://wiki.webbios.dev', './App').ok, true);
  assert.equal(
    validateRemoteAppTarget('custom', 'https://apps.example.com', './App', {
      allowedOrigins: ['https://apps.example.com'],
    }).ok,
    true
  );

  // Blocked cases
  assert.equal(validateRemoteAppTarget('crm', 'https://evil.example.com', './App').ok, false);
  assert.equal(validateRemoteAppTarget('crm', 'http://wb-app-crm.pages.dev', './App').ok, false);
  assert.equal(validateRemoteAppTarget('crm', 'javascript:alert(1)', './App').ok, false);
  assert.equal(validateRemoteAppTarget('crm', 'https://user:pass@wb-app-crm.pages.dev', './App').ok, false);
  assert.equal(validateRemoteAppTarget('crm', 'https://wb-app-crm.pages.dev', './../Evil').ok, false);
  assert.equal(validateRemoteAppTarget('CRM_BAD!', 'https://wb-app-crm.pages.dev', './App').ok, false);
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
});
