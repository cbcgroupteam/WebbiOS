import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

test('[A11] chatImageIntent matches all positive VI/EN sentences (NFC & NFD) and rejects all negative sentences', async () => {
  const mod = await import('../src/pages/workspace/chatImageIntent.ts');
  const mustMatch = [
    'thiết kế ảnh bìa cho bài viết hướng dẫn sửa máy giặt',
    'vẽ ảnh minh họa một kỹ thuật viên đang sửa điều hòa',
    'tạo hình đại diện cho bài viết công nghệ',
    'Tạo cho tôi một ảnh banner sản phẩm',
    'Thiết kế giúp anh ảnh đại diện cho bài viết này',
    'thiết kế cho anh cái ảnh bìa',
    'Design a featured image for this article',
    'draw a cat',
    'create an image of a modern minimalist desk',
    'generate a cover image for a solar energy article',
    // C2: clear picture requests containing outline/script/slide/hình ảnh thương hiệu/lỗi khi tạo ảnh as context
    'Create an image for my slides',
    'Design a banner for the script launch',
    'Vẽ hình ảnh thương hiệu cho shop',
    'tạo ảnh bìa cho bài viết về lỗi khi tạo ảnh',
  ];
  const mustNotMatch = [
    'phân tích ảnh này giúp tôi',
    'viết bài về thiết kế ảnh cho website bán hàng',
    'mô tả bức ảnh này có gì',
    'Vì sao không tạo ảnh được?',
    'đừng tạo ảnh, chỉ viết bài',
    'do not create an image, just write',
    'Hướng dẫn tạo ảnh bằng AI',
    'Viết bài giới thiệu dịch vụ thiết kế logo',
    'tạo hình thức thanh toán mới',
    'thiết kế hình học là gì',
    'analyze this image for SEO issues',
    'write an article about image design best practices',
    'how to design an image for social media',
    'xin chào, bạn khỏe không?',
    // B9: additional negative sentences from audit round 2
    'Viết bài: 5 lỗi khi tạo ảnh sản phẩm',
    'lỗi khi tạo ảnh',
    'tạo hình ảnh thương hiệu chuyên nghiệp là gì',
    'make a poster presentation outline',
  ];

  for (const s of mustMatch) {
    assert.equal(mod.matchesChatImageIntent(s), true, `Expected MUST match (NFC): "${s}"`);
    assert.equal(mod.matchesChatImageIntent(s.normalize('NFD')), true, `Expected MUST match (NFD): "${s}"`);
  }
  for (const s of mustNotMatch) {
    assert.equal(mod.matchesChatImageIntent(s), false, `Expected MUST NOT match (NFC): "${s}"`);
    assert.equal(mod.matchesChatImageIntent(s.normalize('NFD')), false, `Expected MUST NOT match (NFD): "${s}"`);
  }
});

test('[A15] SafeMarkdown SVG renderer uses isolated data:image/svg+xml img only, caps at 200 KB, and preserves viewBox ratio for PNG export', async () => {
  const src = fs.readFileSync(path.join(root, 'src/pages/workspace/SafeMarkdown.tsx'), 'utf8');
  assert.ok(src.includes('data:image/svg+xml;charset=utf-8,'));
  assert.ok(src.includes('200 * 1024'));
  assert.ok(!src.includes('dangerouslySetInnerHTML'));

  const mod = await import('../src/pages/workspace/SafeMarkdown.tsx');
  const smallVb = mod.computeSvgPngDimensions('<svg viewBox="0 0 286 150"></svg>', 286, 150);
  assert.equal(smallVb.width, 1600);
  assert.equal(smallVb.height, Math.round((150 * 1600) / 286));

  const wideVb = mod.computeSvgPngDimensions('<svg viewBox="0 0 4000 1000"></svg>', 4000, 1000);
  assert.equal(wideVb.width, 2048);
  assert.equal(wideVb.height, 512);
});

test('[G1 & B2] RoleFormPage filters system permissions, shows localized names/descriptions & owner-only badge, and Select All / Unselect All preserve hidden grants', async () => {
  const roleFormSrc = fs.readFileSync(path.join(root, 'src/pages/system/RoleFormPage.tsx'), 'utf8');
  assert.ok(roleFormSrc.includes('isSystemPermission'), 'B2: RoleFormPage must filter out system permissions');
  assert.ok(roleFormSrc.includes('getPermissionDisplayName'), 'B2: RoleFormPage must use localized permission display names');
  assert.ok(roleFormSrc.includes('getPermissionDisplayDescription'), 'B2: RoleFormPage must use localized permission descriptions');
  assert.ok(roleFormSrc.includes('getOwnerOnlyPermissionBadge'), 'B2: RoleFormPage must show owner-only badge');
  assert.ok(roleFormSrc.includes('selectAllVisiblePermissions'), 'G1: RoleFormPage must use selectAllVisiblePermissions');
  assert.ok(roleFormSrc.includes('unselectAllVisiblePermissions'), 'G1: RoleFormPage must use unselectAllVisiblePermissions');

  const mod = await import('../src/utils/permissionPresentation.ts');
  const perms = [
    {
      id: 'p_vis',
      slug: 'demo.items.read',
      name: 'demo.items.read',
      description: 'demo.items.read',
      translations: JSON.stringify({
        audience: 'person',
        ownerOnly: true,
        names: { vi: 'Xem mục', en: 'View items' },
        descriptions: { vi: 'Xem danh sách mục.', en: 'View items list.' },
      }),
    },
    {
      id: 'p_sys',
      slug: 'demo.broker.internal',
      name: 'demo.broker.internal',
      description: 'Internal',
      translations: JSON.stringify({ audience: 'system' }),
    },
  ];
  const visiblePerms = perms.filter((p) => !mod.isSystemPermission(p));
  assert.equal(visiblePerms.length, 1, 'B2: system permission must be filtered out');
  assert.equal(mod.getPermissionDisplayName(visiblePerms[0], true), 'Xem mục');
  assert.equal(mod.getPermissionDisplayName(visiblePerms[0], false), 'View items');
  assert.equal(mod.getPermissionDisplayDescription(visiblePerms[0], true), 'Xem danh sách mục.');
  assert.equal(mod.isOwnerOnlyPermission(visiblePerms[0]), true);
  assert.equal(mod.getOwnerOnlyPermissionBadge(false), 'Only the owner can use this');

  const initial = ['perm_visible_1', 'perm_system_hidden', 'perm_undeclared_hidden'];
  const visible = ['perm_visible_1', 'perm_visible_2'];

  const afterSelectAll = mod.selectAllVisiblePermissions(initial, visible);
  assert.ok(afterSelectAll.includes('perm_system_hidden'));
  assert.ok(afterSelectAll.includes('perm_undeclared_hidden'));
  assert.ok(afterSelectAll.includes('perm_visible_1'));
  assert.ok(afterSelectAll.includes('perm_visible_2'));

  const afterUnselectAll = mod.unselectAllVisiblePermissions(initial, visible);
  assert.deepEqual(afterUnselectAll, ['perm_system_hidden', 'perm_undeclared_hidden']);
});

test('[B3 & C3] Model menu first entry uses "Default ({{model}})" in EN and "Mặc định ({{model}})" in VI; picture dialog MODEL_UNAVAILABLE names Settings > AI only', () => {
  const en = JSON.parse(fs.readFileSync(path.join(root, 'src/locales/en.json'), 'utf8'));
  const vi = JSON.parse(fs.readFileSync(path.join(root, 'src/locales/vi.json'), 'utf8'));
  assert.equal(en.workspace.composer.followSettings, 'Default ({{model}})');
  assert.equal(vi.workspace.composer.followSettings, 'Mặc định ({{model}})');
  assert.match(en.workspace.chatImage.modelUnavailableInSettings, /Settings > AI/);
  assert.ok(!/chat menu/i.test(en.workspace.chatImage.modelUnavailableInSettings));
  assert.match(vi.workspace.chatImage.modelUnavailableInSettings, /Cài đặt > AI/);
  assert.ok(!/menu trò chuyện/i.test(vi.workspace.chatImage.modelUnavailableInSettings));
});

test('[Timeline #80 P3] Draft saved date, Vietnamese given-name greeting, and shared person initials', async () => {
  const mod = await import('../src/utils/personPresentation.ts');
  const now = new Date(2027, 0, 1, 20, 0, 0); // 2027-01-01 20:00 local

  // 1. Time alone for today; time + date for earlier day
  const todayIso = new Date(2027, 0, 1, 19, 30, 0).toISOString();
  const prevDayIso = new Date(2026, 11, 31, 19, 30, 0).toISOString();
  assert.equal(mod.formatDraftSavedTime(todayIso, 'vi', now), '19:30');
  assert.equal(mod.formatDraftSavedTime(prevDayIso, 'vi', now), '19:30, 31/12');
  assert.equal(mod.formatDraftSavedTime(todayIso, 'en', now), '19:30');
  assert.match(mod.formatDraftSavedTime(prevDayIso, 'en', now), /^19:30, Dec 31$/);

  // 2. Greeting: VI uses last word of full name; EN keeps first name
  const vnUser = { firstName: 'Nguyễn', lastName: 'Minh Đức' };
  assert.equal(mod.getGreetingDisplayName(vnUser, 'vi', 'Bạn'), 'Đức');
  assert.equal(mod.getGreetingDisplayName(vnUser, 'en', 'You'), 'Nguyễn');

  // 3. Avatar initials: shared NĐ (never B for Bạn)
  assert.equal(mod.getPersonInitials('Nguyễn Minh Đức'), 'NĐ');
  assert.equal(mod.getPersonInitials('Lê Lan'), 'LL');
});

test('[PERMISSIONS] permissionPresentation hides system permissions, localizes VI/EN, and marks owner-only', async () => {
  const mod = await import('../src/utils/permissionPresentation.ts');
  const sysPerm = { id: 'p1', slug: 'ai-services.broker.text.generate', translations: { audience: 'system' } };
  assert.equal(mod.isSystemPermission(sysPerm), true);

  const ownerPerm = {
    id: 'p2',
    slug: 'ai-services.settings.manage',
    translations: {
      audience: 'person',
      ownerOnly: true,
      names: { vi: 'Quản lý cài đặt AI', en: 'Manage AI settings' },
      descriptions: { vi: 'Cấu hình nhà cung cấp AI', en: 'Configure AI providers' },
    },
  };
  assert.equal(mod.isSystemPermission(ownerPerm), false);
  assert.equal(mod.isOwnerOnlyPermission(ownerPerm), true);
  assert.equal(mod.getPermissionDisplayName(ownerPerm, true), 'Quản lý cài đặt AI');
  assert.equal(mod.getPermissionDisplayName(ownerPerm, false), 'Manage AI settings');
  assert.equal(mod.getPermissionDisplayDescription(ownerPerm, true), 'Cấu hình nhà cung cấp AI');
  assert.equal(mod.getOwnerOnlyPermissionBadge(true), 'Chỉ chủ sở hữu dùng được');
  assert.equal(mod.getOwnerOnlyPermissionBadge(false), 'Only the owner can use this');

  // Legacy App without new fields
  const legacyPerm = { id: 'p3', slug: 'crm.leads.view', name: 'crm.leads.view', description: 'View leads' };
  assert.equal(mod.isSystemPermission(legacyPerm), false);
  assert.equal(mod.getPermissionDisplayName(legacyPerm, true), 'crm.leads.view');
  assert.equal(mod.getPermissionDisplayDescription(legacyPerm, true), 'View leads');
});
