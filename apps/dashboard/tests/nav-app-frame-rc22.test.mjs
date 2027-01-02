import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dashboardRoot = path.resolve(__dirname, '..');

test('extractAccessibleAppMenuEntries picks first accessible page per slug and skips reserved store paths', async () => {
  const { extractAccessibleAppMenuEntries } = await import('../src/utils/app-store-view-model.ts');

  const rows = [
    { path: '/apps/store', label: 'App Store' },
    { path: '/apps/installed', label: 'Installed' },
    { path: '/apps/updates', label: 'Updates' },
    {
      path: null,
      label: 'Apps',
      children: [
        {
          path: '/apps/crm/customers',
          label: 'Customers',
          translations: { vi: 'Khách hàng', en: 'Customers' },
        },
        {
          path: '/apps/crm/orders',
          label: 'Orders',
        },
        {
          path: '/apps/ai-content',
          label: 'Content',
          translations: { vi: 'Bài viết', en: 'Content' },
        },
      ],
    },
  ];

  const entries = extractAccessibleAppMenuEntries(rows);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], {
    slug: 'crm',
    label: 'Customers',
    path: '/apps/crm/customers',
    translations: { vi: 'Khách hàng', en: 'Customers' },
  });
  assert.deepEqual(entries[1], {
    slug: 'ai-content',
    label: 'Content',
    path: '/apps/ai-content',
    translations: { vi: 'Bài viết', en: 'Content' },
  });
});

test('WORKSPACE_AI_PROVIDER_APP_SLUG is exported as a single shared constant', async () => {
  const { WORKSPACE_AI_PROVIDER_APP_SLUG } = await import('../src/services/aiWorkspaceService.ts');
  assert.equal(WORKSPACE_AI_PROVIDER_APP_SLUG, 'ai-services');
});

test('VI and EN locales use Home/Trang chủ, Thư viện Media, Website themes, Apps group, and omit workspace.nav.more', () => {
  const en = JSON.parse(fs.readFileSync(path.join(dashboardRoot, 'src/locales/en.json'), 'utf8'));
  const vi = JSON.parse(fs.readFileSync(path.join(dashboardRoot, 'src/locales/vi.json'), 'utf8'));

  assert.equal(en.timeline.navTitle, 'Home');
  assert.equal(vi.timeline.navTitle, 'Trang chủ');
  assert.equal(en.timeline.summaryLoading, 'Loading…');
  assert.equal(vi.timeline.summaryLoading, 'Đang tải dữ liệu…');
  assert.equal(en.timeline.disclosure.summary, 'What does Home record?');
  assert.equal(vi.timeline.disclosure.summary, 'Trang chủ ghi lại những gì?');

  assert.equal(en.workspace.nav.more, undefined);
  assert.equal(vi.workspace.nav.more, undefined);

  assert.equal(en.workspace.admin.media, 'Media Library');
  assert.equal(vi.workspace.admin.media, 'Thư viện Media');
  assert.equal(vi.workspace.composer.mediaLibrary, 'Thư viện Media');

  assert.equal(en.settingsModal.links.themes, 'Website themes');
  assert.equal(vi.settingsModal.links.themes, 'Giao diện website');
  assert.equal(en.workspace.admin.themes, 'Website themes');
  assert.equal(vi.workspace.admin.themes, 'Giao diện website');

  assert.equal(en.workspace.search.appsGroup, 'Apps');
  assert.equal(vi.workspace.search.appsGroup, 'Ứng dụng');
});

test('Shared 1120px App frame token and release notes for 1.1.0-rc.22 are present', async () => {
  const css = fs.readFileSync(path.join(dashboardRoot, 'src/index.css'), 'utf8');
  assert.match(css, /--ws-app-frame-width:\s*1120px;/);
  assert.match(css, /\.ws-app-frame\s*\{/);
  assert.match(css, /\.ws-app-scroll\s*\{[\s\S]*scrollbar-gutter:\s*stable;/);

  const layout = fs.readFileSync(path.join(dashboardRoot, 'src/layouts/DashboardLayout.tsx'), 'utf8');
  assert.ok(!layout.includes('workspace.nav.more'), 'More menu must be removed from DashboardLayout');
  assert.ok(!layout.includes('appSubMenus'), 'App top sub-menu bar state must be removed');
  assert.ok(!layout.includes('toggleAppFilter'), 'Sidebar App filter code must be removed');

  const { getTemporaryReleaseNotes } = await import('../src/content/release-notes.ts');
  const viNotes = getTemporaryReleaseNotes('webbios-core', '1.1.0-rc.22', 'vi');
  const enNotes = getTemporaryReleaseNotes('webbios-core', '1.1.0-rc.22', 'en');
  assert.ok(viNotes && viNotes.highlights.some((h) => h.includes('Thư viện Media') && h.includes('Giao diện website')));
  assert.ok(enNotes && enNotes.highlights.some((h) => h.includes('Media Library') && h.includes('Website themes')));
});
