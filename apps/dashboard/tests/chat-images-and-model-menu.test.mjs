import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

test('[CHAT-IMAGES] chatImageIntent matches explicit creation requests and rejects analytical/editorial sentences', async () => {
  const src = fs.readFileSync(path.join(root, 'src/pages/workspace/chatImageIntent.ts'), 'utf8');
  assert.ok(src.includes('NEGATIVE_EXCLUSION_PATTERNS'));
  assert.ok(src.includes('POSITIVE_REQUEST_PATTERNS'));

  // Compile-free dynamic check via regex extraction or tsx import
  const mod = await import('../src/pages/workspace/chatImageIntent.ts');
  const mustMatch = [
    'thiết kế ảnh bìa cho bài viết hướng dẫn sửa máy giặt',
    'vẽ ảnh minh họa một kỹ thuật viên đang sửa điều hòa',
    'tạo hình đại diện cho bài viết công nghệ',
    'Tạo cho tôi một ảnh banner sản phẩm',
    'create an image of a modern minimalist desk',
    'generate a cover image for a solar energy article',
    'draw a picture of a friendly technician',
  ];
  const mustNotMatch = [
    'phân tích ảnh này giúp tôi',
    'viết bài về thiết kế ảnh cho website bán hàng',
    'mô tả bức ảnh này có gì',
    'analyze this image for SEO issues',
    'write an article about image design best practices',
    'how to design an image for social media',
    'xin chào, bạn khỏe không?',
  ];

  for (const s of mustMatch) {
    assert.equal(mod.matchesChatImageIntent(s), true, `Expected MUST match: "${s}"`);
  }
  for (const s of mustNotMatch) {
    assert.equal(mod.matchesChatImageIntent(s), false, `Expected MUST NOT match: "${s}"`);
  }
});

test('[CHAT-IMAGES] SafeMarkdown SVG renderer uses isolated data:image/svg+xml img only and caps at 200 KB', () => {
  const src = fs.readFileSync(path.join(root, 'src/pages/workspace/SafeMarkdown.tsx'), 'utf8');
  assert.ok(src.includes('data:image/svg+xml;charset=utf-8,'));
  assert.ok(src.includes('200 * 1024'));
  assert.ok(!src.includes('dangerouslySetInnerHTML'));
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
