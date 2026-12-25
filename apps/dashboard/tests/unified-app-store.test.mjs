import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeAppStoreCounts,
  filterUnifiedApps,
  parseAppStoreFilterParam,
  reconcileUnifiedApps,
  sanitizeCustomerDescription,
} from '../src/utils/app-store-view-model.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_SRC = path.resolve(__dirname, '../src');

function makeActionablePreview() {
  return {
    complete: true,
    targetReleaseId: 'rel_demo_1',
    targetDigest: 'a'.repeat(64),
    manifestSha256: 'b'.repeat(64),
    coreApiReleaseDigest: null,
    coreDashboardReleaseDigest: null,
    expectedOverlayConfigVersion: null,
    targetOriginHost: 'wb-demo-app.acct.workers.dev',
    compatibilityReport: { allCompatible: true, requiredCoreRange: '>=1.0.0-rc.4 <2.0.0', activeCoreVersion: '1.0.0-rc.9', checks: [] },
    resourceDiff: [],
    migrations: [],
  };
}

test('WB-47-UX-01: reconciles catalog + installed apps with distinct state dimensions & hidden/revoked installed retention', () => {
  const items = reconcileUnifiedApps({
    catalogApps: [
      {
        slug: 'catalog',
        name: 'WebbiOS AI Catalog',
        version: '1.0.0-rc.2',
        description: 'Service & product catalog for WebbiOS (Free Domain & Custom Domain transport).',
        status: 'published',
        materialPreview: makeActionablePreview(),
      },
      {
        slug: 'crm',
        name: 'WebbiOS AI CRM',
        version: '1.0.0-rc.8',
        description: 'Customer relationship management for WebbiOS.',
        status: 'published',
        materialPreview: makeActionablePreview(),
      },
      {
        slug: 'repair-service',
        name: 'WebbiOS Repair Service',
        version: '1.0.0-rc.3',
        description: 'Repair intake, tickets & electronic warranty.',
        status: 'published',
        materialPreview: makeActionablePreview(),
      },
    ],
    installedApps: [
      { slug: 'catalog', name: 'WebbiOS AI Catalog', desiredVersion: '1.0.0-rc.2', observedVersion: '1.0.0-rc.2', status: 'active' },
      { slug: 'crm', name: 'WebbiOS AI CRM', desiredVersion: '1.0.0-rc.7', observedVersion: '1.0.0-rc.7', status: 'disabled' },
      { slug: 'legacy-private', name: 'Legacy Local App', desiredVersion: '1.0.0', observedVersion: '1.0.0', status: 'active' },
    ],
    operations: [],
    canManageApps: true,
  });

  // 1. Installed app missing from catalog remains visible and manageable
  const legacy = items.find((i) => i.slug === 'legacy-private');
  assert.ok(legacy);
  assert.equal(legacy.inCatalog, false);
  assert.equal(legacy.installedState, 'installed');
  assert.equal(legacy.enabledState, 'active');
  assert.equal(legacy.primaryAction, 'details');
  assert.deepEqual(legacy.secondaryActions, ['details', 'disable', 'uninstall']);

  // 2. Disabled app with newer catalog version preserves BOTH disabled state AND updateAvailable!
  const crm = items.find((i) => i.slug === 'crm');
  assert.ok(crm);
  assert.equal(crm.installedState, 'installed');
  assert.equal(crm.enabledState, 'disabled');
  assert.equal(crm.updateAvailable, true);
  assert.equal(crm.updateVersion, '1.0.0-rc.8');
  assert.equal(crm.primaryAction, 'update');
  assert.deepEqual(crm.secondaryActions, ['details', 'enable', 'uninstall']);

  // 3. Active up-to-date app shows Details primary & Disable/Uninstall secondary; infra text stripped
  const cat = items.find((i) => i.slug === 'catalog');
  assert.ok(cat);
  assert.equal(cat.primaryAction, 'details');
  assert.equal(cat.displayDescription, 'Service & product catalog for WebbiOS');

  // 4. Not-installed app shows Install primary & Details-only secondary
  const rep = items.find((i) => i.slug === 'repair-service');
  assert.ok(rep);
  assert.equal(rep.installedState, 'not_installed');
  assert.equal(rep.primaryAction, 'install');
  assert.deepEqual(rep.secondaryActions, ['details']);

  // 5. Accurate counts & filters
  const counts = computeAppStoreCounts(items);
  assert.deepEqual(counts, { all: 4, installed: 3, updates: 1 });
  assert.equal(filterUnifiedApps(items, 'installed', '').length, 3);
  assert.equal(filterUnifiedApps(items, 'updates', '').length, 1);
  assert.equal(filterUnifiedApps(items, 'all', 'repair').length, 1);
});

test('WB-47-UX-01: read-only user sees no destructive secondary actions and legacy routes redirect safely', () => {
  const items = reconcileUnifiedApps({
    catalogApps: [],
    installedApps: [{ slug: 'catalog', name: 'Catalog', desiredVersion: '1.0.0', observedVersion: '1.0.0', status: 'active' }],
    operations: [],
    canManageApps: false,
  });
  assert.deepEqual(items[0].secondaryActions, ['details']);

  assert.equal(parseAppStoreFilterParam('installed'), 'installed');
  assert.equal(parseAppStoreFilterParam('updates'), 'updates');
  assert.equal(parseAppStoreFilterParam('unknown'), 'all');
  assert.equal(sanitizeCustomerDescription('CRM (Free Domain & Custom Domain transport).'), 'CRM');

  // Verify App.tsx redirects legacy /apps, /apps/installed, /apps/updates and removes AppsPage.tsx
  const appTsx = fs.readFileSync(path.join(DASHBOARD_SRC, 'App.tsx'), 'utf8');
  assert.equal(fs.existsSync(path.join(DASHBOARD_SRC, 'pages/apps/AppsPage.tsx')), false);
  assert.equal(appTsx.includes('path="/apps"'), true);
  assert.equal(appTsx.includes('/apps/store?filter=installed'), true);
  assert.equal(appTsx.includes('/apps/store?filter=updates'), true);
  assert.equal(appTsx.includes('path="/apps/:appSlug/*"'), true);
});

test('AppStore allows retrying Install after a failed/expired first-time install plan while keeping view_details_recovery on recovery_required', () => {
  const catalog = [
    {
      slug: 'ai-services',
      name: 'AI Services',
      description: 'Independent AI Services',
      version: '0.1.0-rc.1',
      publisher: 'first-party',
      materialPreview: makeActionablePreview(),
    },
  ];

  const afterFailed = reconcileUnifiedApps({
    catalogApps: catalog,
    installedApps: [],
    operations: [
      {
        opId: 'op_failed_expired_1',
        operationType: 'install',
        targetSlug: 'ai-services',
        targetVersion: '0.1.0-rc.1',
        state: 'failed',
        createdAt: '2026-12-25T02:00:00.000Z',
        updatedAt: '2026-12-25T02:10:00.000Z',
      },
    ],
    canManageApps: true,
  });
  assert.equal(afterFailed[0].installedState, 'not_installed');
  assert.equal(afterFailed[0].operationState, 'failed');
  assert.equal(afterFailed[0].primaryAction, 'install');

  const afterRecovery = reconcileUnifiedApps({
    catalogApps: catalog,
    installedApps: [],
    operations: [
      {
        opId: 'op_rec_1',
        operationType: 'install',
        targetSlug: 'ai-services',
        targetVersion: '0.1.0-rc.1',
        state: 'recovery_required',
        createdAt: '2026-12-25T02:00:00.000Z',
        updatedAt: '2026-12-25T02:10:00.000Z',
      },
    ],
    canManageApps: true,
  });
  assert.equal(afterRecovery[0].primaryAction, 'view_details_recovery');
});
