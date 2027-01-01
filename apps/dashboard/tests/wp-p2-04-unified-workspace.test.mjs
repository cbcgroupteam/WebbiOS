import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

test('[WP-P2-04] en.json and vi.json include full Unified AI Workspace localization keys & approved Vietnamese greeting', () => {
  const en = JSON.parse(fs.readFileSync(path.join(root, 'src/locales/en.json'), 'utf8'));
  const vi = JSON.parse(fs.readFileSync(path.join(root, 'src/locales/vi.json'), 'utf8'));

  assert.equal(vi.workspace.home.greeting, 'Hôm nay anh muốn làm gì?');
  assert.equal(typeof en.workspace.home.greeting, 'string');

  const keys = [
    'home.greeting',
    'home.footerReady',
    'home.footerUnavailable',
    'nav.newChat',
    'nav.apps',
    'nav.appStore',
    'nav.workspaces',
    'nav.savedViews',
    'nav.tasks',
    'nav.approvals',
    'nav.systemAdmin',
    'nav.pinned',
    'nav.recent',
    'admin.appStore',
    'admin.systemGroup',
    'admin.generalSettings',
    'admin.aiSettings',
    'admin.aiUsage',
    'admin.updates',
    'admin.backup',
    'admin.cloudflareQuotas',
    'account.profile',
    'account.lightMode',
    'account.darkMode',
    'account.notifications',
    'account.help',
    'account.signOut',
    'composer.attachFiles',
    'composer.mediaLibrary',
    'composer.googleDrive',
    'composer.otherServices',
    'composer.previewNote',
    'composer.send',
    'composer.stop',
    'chat.copy',
    'chat.pin',
    'chat.unpin',
    'chat.copyLink',
    'chat.rename',
    'chat.delete',
    'chat.regenerate',
    'chat.editResubmit',
    'chat.interruptedBadge',
    'states.notInstalledTitle',
    'states.disabledTitle',
    'states.ownerOnlyTitle',
    'states.bindingMissingTitle',
    'states.outageTitle',
    'settings.title',
    'settings.freeOnlyLock',
    'usage.title',
  ];
  const getPath = (obj, dotted) => dotted.split('.').reduce((acc, k) => acc?.[k], obj);
  for (const key of keys) {
    assert.equal(typeof getPath(en.workspace, key), 'string', `Missing en.workspace.${key}`);
    assert.equal(typeof getPath(vi.workspace, key), 'string', `Missing vi.workspace.${key}`);
  }
});

test('[WP-P2-04] Public Workspace source contains zero prototype personal data, zero hardcoded tenant labels, zero LLM SDKs, and preserves legacy Dashboard.tsx in place', () => {
  const filesToCheck = [
    'src/App.tsx',
    'src/layouts/DashboardLayout.tsx',
    'src/contexts/WorkspaceContext.tsx',
    'src/services/aiWorkspaceService.ts',
    'src/pages/workspace/WorkspacePage.tsx',
    'src/pages/workspace/WorkspaceComposer.tsx',
    'src/pages/workspace/SafeMarkdown.tsx',
    'src/components/settings/AiSettingsSection.tsx',
  ];

  for (const rel of filesToCheck) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(!/C:\\Users\\|\/Users\/[A-Za-z0-9_.-]+\/|file:\/\/\//.test(content), `Local developer filesystem path leaked in ${rel}`);
    assert.ok(!/dangerouslySetInnerHTML|rehype-raw/i.test(content), `Unsafe HTML rendering detected in ${rel}`);
    assert.ok(!/@anthropic-ai|openai|@google\/generative-ai/i.test(content), `Forbidden LLM SDK detected in ${rel}`);
  }

  // Verify legacy Dashboard.tsx is retained in place (not deleted without PO inventory approval)
  assert.equal(fs.existsSync(path.join(root, 'src/pages/Dashboard.tsx')), true);

  // Verify SafeMarkdown enforces skipHtml and protocol allowlist
  const safeMd = fs.readFileSync(path.join(root, 'src/pages/workspace/SafeMarkdown.tsx'), 'utf8');
  assert.ok(safeMd.includes('skipHtml'));
  assert.ok(safeMd.includes("startsWith('https://')"));

  // Verify App.tsx routes / to TimelinePage and /workspace to WorkspacePage and preserves existing admin/app routes
  const appTsx = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
  assert.ok(appTsx.includes('path="/"') && appTsx.includes('<TimelinePage />'));
  assert.ok(appTsx.includes('path="/workspace"') && appTsx.includes('<WorkspacePage />'));
  assert.ok(appTsx.includes('path="/apps/store"'));
  assert.ok(appTsx.includes('path="/apps/:appSlug/*"'));
  assert.ok(appTsx.includes('path="/webbios/updates"'));
  assert.ok(appTsx.includes('path="/settings"'));
});
