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
import { formatDailyBudgetExhaustedCopy } from '../src/utils/recovery-actions.ts';
import { sanitizeAdminError } from '../src/utils/admin-i18n.ts';
import { getTemporaryReleaseNotes } from '../src/content/release-notes.ts';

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

test('[UI Foundation] Self-hosted Hanken Grotesk Variable fonts (latin, latin-ext, vietnamese) and OFL license are served from Dashboard origin with contrast-corrected tokens', () => {
  const fontDir = path.join(root, 'public/fonts/hanken-grotesk');
  for (const subset of ['vietnamese', 'latin-ext', 'latin']) {
    const file = path.join(fontDir, `hanken-grotesk-${subset}-wght-normal.woff2`);
    assert.equal(fs.existsSync(file), true, `Missing font file: ${file}`);
    assert.ok(fs.statSync(file).size > 1000, `Font file unexpectedly small: ${file}`);
  }
  assert.equal(fs.existsSync(path.join(fontDir, 'LICENSE')), true, 'Missing Hanken Grotesk OFL LICENSE');

  const indexCss = fs.readFileSync(path.join(root, 'src/index.css'), 'utf8');
  assert.ok(indexCss.includes("url('/fonts/hanken-grotesk/hanken-grotesk-vietnamese-wght-normal.woff2')"));
  assert.ok(indexCss.includes("url('/fonts/hanken-grotesk/hanken-grotesk-latin-wght-normal.woff2')"));
  assert.ok(!indexCss.includes('fonts.googleapis.com'), 'Must not load fonts from external CDN');
  assert.ok(!indexCss.includes('/fonts/inter/'), 'Must not reference legacy Inter fonts');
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
    path.join(root, 'src/components/settings/UpdatesSection.tsx'),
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

test('[UI Foundation] Settings routing helpers distinguish dialog sections from /settings/domains and validate section IDs', async () => {
  const { isSettingsDialogPath, isValidSettingsSection, extractSettingsSection, translateServerError } = await import(
    '../src/utils/settings-routing.ts'
  );
  assert.equal(isSettingsDialogPath('/settings'), true);
  assert.equal(isSettingsDialogPath('/settings/account'), true);
  assert.equal(isSettingsDialogPath('/settings/bogus'), true);
  assert.equal(isSettingsDialogPath('/settings/domains'), false);
  assert.equal(isSettingsDialogPath('/settings/security'), false);
  assert.equal(isSettingsDialogPath('/settings/webhooks'), false);
  assert.equal(isSettingsDialogPath('/apps/store'), false);

  assert.equal(isValidSettingsSection('account'), true);
  assert.equal(isValidSettingsSection('updates'), true);
  assert.equal(isValidSettingsSection('ai-usage'), true);
  assert.equal(isValidSettingsSection('bogus'), false);
  assert.equal(extractSettingsSection('/settings/general'), 'general');
  assert.equal(extractSettingsSection('/settings'), undefined);

  const mockT = (key) => `TR:${key}`;
  assert.equal(
    translateServerError('Incorrect current password', mockT, 'fallback', 'fb'),
    'TR:settingsModal.errors.incorrectCurrentPassword'
  );
  assert.equal(
    translateServerError('Forbidden: Insufficient permissions', mockT, 'fallback', 'fb'),
    'TR:settingsModal.errors.forbidden'
  );
});

test('[UI Foundation] Every t() key used in packages/ui, components/settings, and layouts exists in both en.json and vi.json', () => {
  const en = JSON.parse(fs.readFileSync(path.join(root, 'src/locales/en.json'), 'utf8'));
  const vi = JSON.parse(fs.readFileSync(path.join(root, 'src/locales/vi.json'), 'utf8'));
  const hasKey = (obj, dotted) => {
    const parts = dotted.split('.');
    let cur = obj;
    for (const p of parts) {
      if (cur == null || typeof cur !== 'object' || !(p in cur)) return false;
      cur = cur[p];
    }
    return typeof cur === 'string' && cur.length > 0;
  };

  const scanDirs = [
    path.join(root, '../../packages/ui/src'),
    path.join(root, 'src/components/settings'),
    path.join(root, 'src/layouts'),
  ];
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) files.push(full);
    }
  };
  for (const d of scanDirs) walk(d);

  const keyRe = /\bt\(\s*['"]([a-zA-Z0-9_.-]+)['"]/g;
  const missingEn = [];
  const missingVi = [];

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    let m;
    while ((m = keyRe.exec(src)) !== null) {
      const key = m[1];
      if (!key.includes('.')) continue;
      const rel = path.relative(path.join(root, '../..'), file);
      if (!hasKey(en, key)) missingEn.push(`${key} (${rel})`);
      if (!hasKey(vi, key)) missingVi.push(`${key} (${rel})`);
    }
  }

  assert.deepEqual(missingEn, [], `Missing keys in en.json:\n${missingEn.join('\n')}`);
  assert.deepEqual(missingVi, [], `Missing keys in vi.json:\n${missingVi.join('\n')}`);
});

test('[UI Foundation] Q2 daily budget reset copy distinguishes tomorrow (before midnight), today (00:00-07:00 VN), and ready again (after reset)', () => {
  const resetAtUtc = '2026-12-29T00:00:00.000Z'; // 07:00 on 2026-12-29 in Asia/Ho_Chi_Minh

  const beforeMidnight = formatDailyBudgetExhaustedCopy(
    resetAtUtc,
    'Asia/Ho_Chi_Minh',
    undefined,
    Date.parse('2026-12-28T16:00:00.000Z')
  );
  assert.ok(beforeMidnight.title.en.includes('07:00 tomorrow'), beforeMidnight.title.en);
  assert.ok(beforeMidnight.title.vi.includes('07:00 ngày mai'), beforeMidnight.title.vi);

  const afterMidnight = formatDailyBudgetExhaustedCopy(
    resetAtUtc,
    'Asia/Ho_Chi_Minh',
    undefined,
    Date.parse('2026-12-28T18:30:00.000Z')
  );
  assert.ok(afterMidnight.title.en.includes('07:00 today'), afterMidnight.title.en);
  assert.ok(afterMidnight.title.vi.includes('07:00 hôm nay'), afterMidnight.title.vi);

  const afterReset = formatDailyBudgetExhaustedCopy(
    resetAtUtc,
    'Asia/Ho_Chi_Minh',
    undefined,
    Date.parse('2026-12-29T00:05:00.000Z')
  );
  assert.ok(/available again|has reset/i.test(afterReset.title.en), afterReset.title.en);
  assert.ok(/cập nhật lại|làm mới/i.test(afterReset.title.vi), afterReset.title.vi);
});

test('[Stage 3A] R1-R4 leftovers and 1.1.0-rc.14 VI/EN release notes', () => {
  // 1.1.0-rc.14 and 1.1.0-rc.15 release notes present in VI and EN, public-safe
  const viNotes = getTemporaryReleaseNotes('webbios-core', '1.1.0-rc.14', 'vi');
  const enNotes = getTemporaryReleaseNotes('webbios-core', '1.1.0-rc.14', 'en');
  assert.ok(viNotes && viNotes.highlights.length >= 4, 'Missing VI 1.1.0-rc.14 release notes');
  assert.ok(enNotes && enNotes.highlights.length >= 4, 'Missing EN 1.1.0-rc.14 release notes');

  const viNotes15 = getTemporaryReleaseNotes('webbios-core', '1.1.0-rc.15', 'vi');
  const enNotes15 = getTemporaryReleaseNotes('webbios-core', '1.1.0-rc.15', 'en');
  assert.ok(viNotes15 && viNotes15.highlights.length >= 4, 'Missing VI 1.1.0-rc.15 release notes');
  assert.ok(enNotes15 && enNotes15.highlights.length >= 4, 'Missing EN 1.1.0-rc.15 release notes');

  const viNotes16 = getTemporaryReleaseNotes('webbios-core', '1.1.0-rc.16', 'vi');
  const enNotes16 = getTemporaryReleaseNotes('webbios-core', '1.1.0-rc.16', 'en');
  assert.ok(viNotes16 && viNotes16.highlights.length >= 4, 'Missing VI 1.1.0-rc.16 release notes');
  assert.ok(enNotes16 && enNotes16.highlights.length >= 4, 'Missing EN 1.1.0-rc.16 release notes');

  const viNotes17 = getTemporaryReleaseNotes('webbios-core', '1.1.0-rc.17', 'vi');
  const enNotes17 = getTemporaryReleaseNotes('webbios-core', '1.1.0-rc.17', 'en');
  assert.ok(viNotes17 && viNotes17.highlights.length >= 4, 'Missing VI 1.1.0-rc.17 release notes');
  assert.ok(enNotes17 && enNotes17.highlights.length >= 4, 'Missing EN 1.1.0-rc.17 release notes');
  assert.ok(viNotes17.summary.includes('0.1.0-rc.5'), 'VI 1.1.0-rc.17 notes must mention AI Services 0.1.0-rc.5');
  assert.ok(enNotes17.summary.includes('0.1.0-rc.5'), 'EN 1.1.0-rc.17 notes must mention AI Services 0.1.0-rc.5');

  const viAi8 = getTemporaryReleaseNotes('ai-content', '1.0.0-rc.8', 'vi');
  const enAi8 = getTemporaryReleaseNotes('ai-content', '1.0.0-rc.8', 'en');
  assert.ok(viAi8 && viAi8.highlights.length >= 3, 'Missing VI ai-content 1.0.0-rc.8 release notes');
  assert.ok(enAi8 && enAi8.highlights.length >= 3, 'Missing EN ai-content 1.0.0-rc.8 release notes');

  // UI-2, N-4, N-5 static checks
  const recoveryPanelSrc = fs.readFileSync(path.resolve(root, 'src/components/lifecycle/RecoveryStatusPanel.tsx'), 'utf8');
  assert.ok(recoveryPanelSrc.includes("safeSnapshot.view === 'recovery_new'"), 'UI-2: RecoveryStatusPanel must show returnUnavailableReason in recovery_new');
  const mediaPageSrc = fs.readFileSync(path.resolve(root, 'src/pages/media/MediaPage.tsx'), 'utf8');
  assert.ok(mediaPageSrc.includes('storageConfigured'), 'N-4: MediaPage must read storageConfigured from server');
  const layoutSrc = fs.readFileSync(path.resolve(root, 'src/layouts/DashboardLayout.tsx'), 'utf8');
  assert.ok(layoutSrc.includes('Chủ sở hữu') && layoutSrc.includes('Quản trị viên'), 'N-5: DashboardLayout must translate default role labels');

  // R1: Add user drawer does NOT preselect roles[0] (Owner)
  const usersSrc = fs.readFileSync(path.join(root, 'src/pages/system/UsersPage.tsx'), 'utf8');
  assert.ok(!usersSrc.includes("setRoleId(roles[0]?.id || '')"), 'R1: Add user must not preselect roles[0]');
  assert.ok(usersSrc.includes("setRoleId('')"), 'R1: Add user must start with empty roleId');

  // R2: ROLE_IN_USE preserves userCount in both VI and EN
  const r2Vi = sanitizeAdminError(
    { error_code: 'ROLE_IN_USE', userCount: 3, error: 'Cannot delete role because it is assigned to 3 user(s).' },
    'Không thể xóa vai trò.',
    'Could not delete role.',
    true
  );
  const r2En = sanitizeAdminError(
    { error_code: 'ROLE_IN_USE', userCount: 3, error: 'Cannot delete role because it is assigned to 3 user(s).' },
    'Không thể xóa vai trò.',
    'Could not delete role.',
    false
  );
  assert.ok(r2Vi.includes('3'), `R2 VI must include userCount: ${r2Vi}`);
  assert.ok(r2En.includes('3'), `R2 EN must include userCount: ${r2En}`);

  // R3: Raw D1/server errors are sanitized, Themes/Domains/Media use sanitizeAdminError, Media has only 1 load-error block
  const rawErrVi = sanitizeAdminError(new Error('D1_ERROR: SQLITE_ERROR: no such table'), 'Lỗi tải.', 'Load failed.', true);
  assert.equal(rawErrVi, 'Lỗi tải.');
  const domainsSrc = fs.readFileSync(path.join(root, 'src/pages/system/DomainsPage.tsx'), 'utf8');
  const themesSrc = fs.readFileSync(path.join(root, 'src/pages/themes/ThemesPage.tsx'), 'utf8');
  const mediaSrc = fs.readFileSync(path.join(root, 'src/pages/media/MediaPage.tsx'), 'utf8');
  assert.ok(domainsSrc.includes('sanitizeAdminError'), 'R3: DomainsPage must use sanitizeAdminError');
  assert.ok(themesSrc.includes('sanitizeAdminError'), 'R3: ThemesPage must use sanitizeAdminError');
  assert.equal(
    (mediaSrc.match(/data-testid="media-load-error"/g) || []).length,
    1,
    'R3: MediaPage must render only one media-load-error block'
  );

  // R4: UpdatesSection shows remaining seconds inside updates-executor-preparing-banner
  const updatesSrc = fs.readFileSync(path.join(root, 'src/components/settings/UpdatesSection.tsx'), 'utf8');
  assert.ok(updatesSrc.includes('data-testid="updates-executor-retry-hint"'), 'R4: Preparing banner must show remaining retry seconds');
});
