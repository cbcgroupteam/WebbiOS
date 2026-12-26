import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildDirtySettingsPayload,
  decodeSettingValue,
  decodeSettingsMap,
  isClientReservedSettingKey,
  resolveEffectiveLanguage,
  toBooleanSetting,
} from '../src/utils/settings-codec.ts';

const root = path.resolve(import.meta.dirname, '..');

test('[UI Foundation] decodeSettingValue unwraps single- and legacy double-encoded values safely', () => {
  assert.equal(decodeSettingValue('"My Business"'), 'My Business');
  assert.equal(decodeSettingValue('"\\"My Business\\""'), 'My Business');
  assert.equal(decodeSettingValue('"true"'), true);
  assert.equal(decodeSettingValue('"\\"true\\""'), true);
  assert.equal(decodeSettingValue('false'), false);
  assert.equal(decodeSettingValue(true), true);
  assert.equal(decodeSettingValue('plain string'), 'plain string');
  assert.equal(toBooleanSetting('"\\"true\\""'), true);
  assert.equal(toBooleanSetting('"false"'), false);

  const decoded = decodeSettingsMap({
    'site.name': '"\\"WebbiOS Store\\""',
    'site.maintenance': '"true"',
    'site.language': '"vi"',
  });
  assert.deepEqual(decoded, {
    'site.name': 'WebbiOS Store',
    'site.maintenance': true,
    'site.language': 'vi',
  });
});

test('[UI Foundation] buildDirtySettingsPayload sends only changed allowed keys, never reserved cloudflare.* keys, and never double-encodes', () => {
  const initial = {
    'site.name': 'Old Name',
    'site.phone': '0900111222',
    'cloudflare.accountId': 'acc',
    'cloudflare.apiToken': 'tok',
  };
  const current = {
    'site.name': 'New Name',
    'site.phone': '0900111222',
    'cloudflare.accountId': 'changed',
    'cloudflare.apiToken': 'changed',
  };
  const payload = buildDirtySettingsPayload(initial, current, [
    'site.name',
    'site.phone',
    'cloudflare.accountId',
    'cloudflare.apiToken',
  ]);
  assert.deepEqual(payload, { 'site.name': 'New Name' });
  assert.equal(isClientReservedSettingKey('cloudflare.apiToken'), true);
  assert.equal(isClientReservedSettingKey('site.name'), false);
});

test('[UI Foundation] resolveEffectiveLanguage strictly follows user > instance > en', () => {
  assert.equal(resolveEffectiveLanguage('vi', 'en'), 'vi');
  assert.equal(resolveEffectiveLanguage('en', 'vi'), 'en');
  assert.equal(resolveEffectiveLanguage(null, 'vi'), 'vi');
  assert.equal(resolveEffectiveLanguage('', 'vi'), 'vi');
  assert.equal(resolveEffectiveLanguage(null, null), 'en');
  assert.equal(resolveEffectiveLanguage(undefined, ''), 'en');
});

test('[UI Foundation] Self-hosted Inter fonts (400, 500, 600 + Vietnamese) and OFL license are served from Dashboard origin with contrast-corrected tokens', () => {
  const fontDir = path.join(root, 'public/fonts/inter');
  for (const subset of ['vietnamese', 'latin-ext', 'latin']) {
    for (const weight of ['400', '500', '600']) {
      const file = path.join(fontDir, `inter-${subset}-${weight}-normal.woff2`);
      assert.equal(fs.existsSync(file), true, `Missing font file: ${file}`);
      assert.ok(fs.statSync(file).size > 1000, `Font file unexpectedly small: ${file}`);
    }
  }
  assert.equal(fs.existsSync(path.join(fontDir, 'OFL.txt')), true, 'Missing Inter OFL.txt license');

  const indexCss = fs.readFileSync(path.join(root, 'src/index.css'), 'utf8');
  assert.ok(indexCss.includes("url('/fonts/inter/inter-vietnamese-400-normal.woff2')"));
  assert.ok(indexCss.includes("url('/fonts/inter/inter-vietnamese-500-normal.woff2')"));
  assert.ok(indexCss.includes("url('/fonts/inter/inter-vietnamese-600-normal.woff2')"));
  assert.ok(!indexCss.includes('fonts.googleapis.com'), 'Must not load fonts from external CDN');
  assert.ok(indexCss.includes('--ws-brand: #176ac4'));
  assert.ok(indexCss.includes('--ws-muted: #656565'));
  assert.ok(indexCss.includes('--ws-switch-off: #8c8c8c'));
  assert.ok(indexCss.includes('--ws-switch-off: #757575'));

  const twConfig = fs.readFileSync(path.join(root, 'tailwind.config.js'), 'utf8');
  assert.ok(twConfig.includes("primary: '#176ac4'"));
  assert.ok(twConfig.includes("'cf-border'"), 'Legacy cf-border token must be retained for App compatibility');
});

test('[UI Foundation] Converted screens and shared Select contain no browser <select>, alert(), or confirm()', () => {
  const convertedFiles = [
    path.join(root, '../../packages/ui/src/components/Select.tsx'),
    path.join(root, 'src/layouts/DashboardLayout.tsx'),
    path.join(root, 'src/pages/ForgotPassword.tsx'),
    path.join(root, 'src/components/settings/SettingsDialog.tsx'),
    path.join(root, 'src/components/settings/AccountSection.tsx'),
    path.join(root, 'src/components/settings/AppearanceSection.tsx'),
    path.join(root, 'src/components/settings/GeneralSection.tsx'),
    path.join(root, 'src/components/settings/AiSettingsSection.tsx'),
    path.join(root, 'src/components/settings/AiUsageSection.tsx'),
  ];
  for (const file of convertedFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(!/<select[\s>]/.test(content), `Browser <select> found in ${file}`);
    assert.ok(!/\b(?:window\.)?(?:alert|confirm)\s*\(/i.test(content), `Browser alert/confirm found in ${file}`);
  }
});

test('[UI Foundation] Maintenance mode text states Dashboard-only blocking (not API) in EN and VI', () => {
  const en = JSON.parse(fs.readFileSync(path.join(root, 'src/locales/en.json'), 'utf8'));
  const vi = JSON.parse(fs.readFileSync(path.join(root, 'src/locales/vi.json'), 'utf8'));
  assert.ok(
    /Dashboard/i.test(en.settingsModal.general.maintenanceDashboardOnlyDesc) &&
      /API/i.test(en.settingsModal.general.maintenanceDashboardOnlyDesc)
  );
  assert.ok(
    /trang quản trị/i.test(vi.settingsModal.general.maintenanceDashboardOnlyDesc) &&
      /API/i.test(vi.settingsModal.general.maintenanceDashboardOnlyDesc)
  );
});
