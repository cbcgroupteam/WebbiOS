import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FIRST_PARTY_DEVELOPER_NAME,
  filterUnifiedApps,
  normalizeSafeHexColor,
  reconcileUnifiedApps,
  resolveDeveloperDisplayName,
  resolveLocalizedAppDescription,
} from '../src/utils/app-store-view-model.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_SRC = path.resolve(__dirname, '../src');

test('RC.11-UI-01: metadata-driven developerName, icon, iconBgColor, localized EN/VI descriptions & backward-compatible fallbacks', () => {
  const enItems = reconcileUnifiedApps({
    catalogApps: [
      {
        slug: 'crm',
        name: 'AI CRM',
        version: '1.0.0-rc.8',
        publisher: 'first-party',
        developerName: 'WebbiOS Team',
        icon: 'users',
        iconBgColor: '#2563EB',
        descriptions: {
          en: 'Manage customers, orders, and payment history.',
          vi: 'Quản lý khách hàng, đơn hàng và lịch sử thanh toán.',
        },
        status: 'published',
      },
      {
        slug: 'legacy-app',
        name: 'Legacy First-Party App',
        version: '1.0.0',
        publisher: 'first-party',
        description: 'Legacy description without localized map.',
        status: 'published',
      },
      {
        slug: 'partner-app',
        name: 'Partner Analytics',
        version: '1.2.0',
        publisher: 'partner-verified',
        developerName: 'Acme Studio',
        icon: 'sparkles',
        iconBgColor: 'not-a-hex',
        description: 'Third-party analytics app.',
        status: 'published',
      },
    ],
    installedApps: [],
    operations: [],
    canManageApps: true,
    language: 'en-US',
  });

  const crmEn = enItems.find((i) => i.slug === 'crm');
  assert.ok(crmEn);
  assert.equal(crmEn.name, 'AI CRM');
  assert.equal(crmEn.developerName, 'WebbiOS Team');
  assert.equal(crmEn.icon, 'users');
  assert.equal(crmEn.iconBgColor, '#2563EB');
  assert.equal(crmEn.displayDescription, 'Manage customers, orders, and payment history.');

  const legacy = enItems.find((i) => i.slug === 'legacy-app');
  assert.ok(legacy);
  assert.equal(legacy.developerName, FIRST_PARTY_DEVELOPER_NAME);
  assert.equal(legacy.icon, null);
  assert.equal(legacy.iconBgColor, null);

  const partner = enItems.find((i) => i.slug === 'partner-app');
  assert.ok(partner);
  assert.equal(partner.developerName, 'Acme Studio');
  assert.equal(partner.iconBgColor, null);

  // Vietnamese localization & fallback to English for unknown locale
  assert.equal(
    resolveLocalizedAppDescription(crmEn.descriptions, '', 'vi-VN'),
    'Quản lý khách hàng, đơn hàng và lịch sử thanh toán.'
  );
  assert.equal(
    resolveLocalizedAppDescription(crmEn.descriptions, '', 'fr-FR'),
    'Manage customers, orders, and payment history.'
  );
  assert.equal(resolveDeveloperDisplayName(undefined, 'first-party'), 'WebbiOS Team');
  assert.equal(normalizeSafeHexColor('#0d9488'), '#0D9488');
  assert.equal(normalizeSafeHexColor('javascript:alert(1)'), null);

  // Search matches developerName
  const byDev = filterUnifiedApps(enItems, 'all', 'acme studio');
  assert.deepEqual(
    byDev.map((i) => i.slug),
    ['partner-app']
  );
});

test('RC.11-UI-02: AppStoreCard is generic metadata-driven (no hardcoded app slugs, version moved to AppDetailModal)', () => {
  const cardSource = fs.readFileSync(
    path.join(DASHBOARD_SRC, 'components/lifecycle/AppStoreCard.tsx'),
    'utf8'
  );
  const modalSource = fs.readFileSync(
    path.join(DASHBOARD_SRC, 'components/lifecycle/AppDetailModal.tsx'),
    'utf8'
  );

  // Card renders AppIconBadge + developerName and does NOT render version text on primary card
  assert.match(cardSource, /<AppIconBadge/);
  assert.match(cardSource, /item\.developerName/);
  assert.doesNotMatch(cardSource, /v\{item\.displayVersion\}/);
  // Zero hardcoded app-specific slugs or hex colors in AppStoreCard
  assert.doesNotMatch(cardSource, /repair-service|#2563EB|#0D9488|#EA580C/i);

  // Version remains in AppDetailModal
  assert.match(modalSource, /v\{version\}/);
  assert.match(modalSource, /<AppIconBadge/);
});
