import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ACTIVE_LIFECYCLE_POLL_STATES,
  buildMaterialPlanSummary,
  executeAppPlanFlow,
  executeCoreOneClickFlow,
  formatLifecycleDate,
  isCompleteMaterialSummary,
  isMaterialPreviewActionable,
  mapOperationToProgress,
  resolveAuthorizedDiscoveryChannel,
  resolveSelectedCoreUpdateCandidate,
  verifyMaterialAppPlanBinding,
  verifyMaterialCorePlanBinding,
  verifyMaterialSummaryExactMatch,
} from '../src/utils/lifecycle-policy.ts';
import { getTemporaryReleaseNotes } from '../src/content/release-notes.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_SRC = path.resolve(__dirname, '../src');

function makeCompleteCoreMaterial(overrides = {}) {
  return {
    complete: true,
    targetReleaseId: 'core_rel_1_0_0_rc_3',
    targetDigest: 'b'.repeat(64),
    manifestSha256: null,
    coreApiReleaseDigest: '1'.repeat(64),
    coreDashboardReleaseDigest: '2'.repeat(64),
    expectedOverlayConfigVersion: 1,
    targetOriginHost: null,
    compatibilityReport: {
      allCompatible: true,
      requiredCoreRange: null,
      activeCoreVersion: '1.0.0-rc.2',
      checks: [
        { slug: 'crm', status: 'installed', requiredRange: '^1.0.0-rc.2', compatible: true },
      ],
    },
    resourceDiff: [
      { logicalName: 'webbios-core-api', resourceType: 'worker', action: 'update' },
      { logicalName: 'webbios-core-dashboard', resourceType: 'pages', action: 'update' },
    ],
    migrations: [],
    ...overrides,
  };
}

function makeCompleteAppMaterial(operationType = 'update', overrides = {}) {
  return {
    complete: true,
    targetReleaseId: 'crm_rel_1_0_0_rc_3',
    targetDigest: 'e'.repeat(64),
    manifestSha256: '3'.repeat(64),
    coreApiReleaseDigest: null,
    coreDashboardReleaseDigest: null,
    expectedOverlayConfigVersion: null,
    targetOriginHost: 'crm.example.invalid',
    compatibilityReport: {
      allCompatible: true,
      requiredCoreRange: '^1.0.0-rc.2',
      activeCoreVersion: '1.0.0-rc.3',
      checks: [
        { slug: 'webbios-core', status: 'installed', requiredRange: '^1.0.0-rc.2', compatible: true },
      ],
    },
    resourceDiff: [
      { logicalName: 'crm_worker', resourceType: 'worker', action: operationType === 'install' ? 'create' : 'update' },
      { logicalName: 'crm_db', resourceType: 'd1', action: operationType === 'install' ? 'create' : 'reuse' },
      { logicalName: 'crm.example.invalid', resourceType: 'custom_domain', action: operationType === 'install' ? 'create' : 'reuse' },
    ],
    migrations: [
      { id: '0001_init.sql', sha256: '4'.repeat(64) },
    ],
    ...overrides,
  };
}

function makeLegacyIncompleteMaterial() {
  return {
    complete: false,
    reason: 'LEGACY_PLAN_MATERIAL_UNAVAILABLE',
    targetReleaseId: null,
    targetDigest: 'b'.repeat(64),
    manifestSha256: null,
    coreApiReleaseDigest: null,
    coreDashboardReleaseDigest: null,
    expectedOverlayConfigVersion: null,
    targetOriginHost: null,
    compatibilityReport: null,
    resourceDiff: null,
    migrations: null,
  };
}

test('1. Channel policy enforces authorized channels and never silently switches deferred stable to preview', () => {
  assert.deepEqual(resolveAuthorizedDiscoveryChannel(undefined), { ok: true, channel: 'preview' });
  assert.deepEqual(resolveAuthorizedDiscoveryChannel('preview'), { ok: true, channel: 'preview' });
  assert.deepEqual(resolveAuthorizedDiscoveryChannel('dev'), { ok: true, channel: 'dev' });
  assert.deepEqual(resolveAuthorizedDiscoveryChannel('stable'), { ok: false, code: 'CHANNEL_NOT_AUTHORIZED' });
  assert.deepEqual(resolveAuthorizedDiscoveryChannel('canary'), { ok: false, code: 'CHANNEL_NOT_AUTHORIZED' });
});

test('2. Core one-click material plan binding verifies exact full material effects and fails closed on any drift or legacy incompleteness', () => {
  const validHash = 'a'.repeat(64);
  const material = makeCompleteCoreMaterial();
  const reviewed = {
    version: '1.0.0-rc.3',
    bundleSha256: material.targetDigest,
    signatureVerified: true,
    planEligible: true,
    allAppsCompatible: true,
    isDowngrade: false,
    materialPreview: material,
  };
  const validCreated = {
    opId: 'op_01TESTCORE0001',
    planHash: validHash,
    state: 'planned',
    targetSlug: 'webbios-core',
    targetVersion: '1.0.0-rc.3',
    targetDigest: material.targetDigest,
    materialSummary: makeCompleteCoreMaterial(),
  };

  assert.deepEqual(verifyMaterialCorePlanBinding(reviewed, validCreated), {
    ok: true,
    opId: 'op_01TESTCORE0001',
    planHash: validHash,
  });

  // Fail-closed negatives: pre-click flags & identity
  assert.deepEqual(verifyMaterialCorePlanBinding({ ...reviewed, signatureVerified: false }, validCreated), {
    ok: false,
    reason: 'SIGNATURE_NOT_VERIFIED',
  });
  assert.deepEqual(verifyMaterialCorePlanBinding({ ...reviewed, allAppsCompatible: false }, validCreated), {
    ok: false,
    reason: 'APP_INCOMPATIBLE',
  });
  assert.deepEqual(verifyMaterialCorePlanBinding({ ...reviewed, isDowngrade: true }, validCreated), {
    ok: false,
    reason: 'DOWNGRADE_BLOCKED',
  });
  assert.deepEqual(verifyMaterialCorePlanBinding(reviewed, { ...validCreated, planHash: 'short' }), {
    ok: false,
    reason: 'INVALID_PLAN_IDENTITY',
  });
  assert.deepEqual(verifyMaterialCorePlanBinding(reviewed, { ...validCreated, state: 'approved' }), {
    ok: false,
    reason: 'UNEXPECTED_PLAN_STATE',
  });
  assert.deepEqual(verifyMaterialCorePlanBinding(reviewed, { ...validCreated, targetVersion: '1.0.0-rc.4' }), {
    ok: false,
    reason: 'TARGET_VERSION_MISMATCH',
  });
  assert.deepEqual(verifyMaterialCorePlanBinding(reviewed, { ...validCreated, targetDigest: 'c'.repeat(64) }), {
    ok: false,
    reason: 'TARGET_DIGEST_UNVERIFIED_OR_MISMATCH',
  });

  // Fail-closed negatives: material effects drift (resourceDiff, migrations, compatibility, legacy incomplete)
  assert.deepEqual(
    verifyMaterialCorePlanBinding(reviewed, {
      ...validCreated,
      materialSummary: makeCompleteCoreMaterial({
        resourceDiff: [{ logicalName: 'webbios-core-api', resourceType: 'worker', action: 'create' }],
      }),
    }),
    { ok: false, reason: 'RESOURCE_DIFF_MISMATCH' }
  );
  assert.deepEqual(
    verifyMaterialCorePlanBinding(reviewed, {
      ...validCreated,
      materialSummary: makeCompleteCoreMaterial({
        migrations: [{ id: '0099_unexpected.sql', sha256: '9'.repeat(64) }],
      }),
    }),
    { ok: false, reason: 'MIGRATION_LIST_MISMATCH' }
  );
  assert.deepEqual(
    verifyMaterialCorePlanBinding(reviewed, {
      ...validCreated,
      materialSummary: makeCompleteCoreMaterial({
        compatibilityReport: {
          ...material.compatibilityReport,
          checks: [{ slug: 'crm', status: 'installed', requiredRange: '^1.0.0-rc.3', compatible: true }],
        },
      }),
    }),
    { ok: false, reason: 'COMPATIBILITY_REPORT_MISMATCH' }
  );
  assert.deepEqual(
    verifyMaterialCorePlanBinding(reviewed, {
      ...validCreated,
      materialSummary: makeLegacyIncompleteMaterial(),
    }),
    { ok: false, reason: 'MATERIAL_SUMMARY_INCOMPLETE' }
  );
  assert.equal(isCompleteMaterialSummary(makeLegacyIncompleteMaterial()), false);
});

test('3. App one-click material plan binding verifies install/update parity and rejects any drift or missing preview/summary', () => {
  const validHash = 'd'.repeat(64);
  for (const opType of ['install', 'update']) {
    const material = makeCompleteAppMaterial(opType);
    const reviewed = {
      slug: 'crm',
      operationType: opType,
      targetVersion: '1.0.0-rc.3',
      bundleSha256: material.targetDigest,
      materialPreview: material,
    };
    const created = {
      opId: `op_01TESTAPP_${opType}`,
      planHash: validHash,
      state: 'planned',
      targetSlug: 'crm',
      operationType: opType,
      targetVersion: '1.0.0-rc.3',
      targetDigest: material.targetDigest,
      materialSummary: makeCompleteAppMaterial(opType),
    };
    assert.deepEqual(verifyMaterialAppPlanBinding(reviewed, created), {
      ok: true,
      opId: `op_01TESTAPP_${opType}`,
      planHash: validHash,
    });
  }

  const updateMat = makeCompleteAppMaterial('update');
  const reviewed = {
    slug: 'crm',
    operationType: 'update',
    targetVersion: '1.0.0-rc.3',
    bundleSha256: updateMat.targetDigest,
    materialPreview: updateMat,
  };
  const created = {
    opId: 'op_01TESTAPP0001',
    planHash: validHash,
    state: 'planned',
    targetSlug: 'crm',
    operationType: 'update',
    targetVersion: '1.0.0-rc.3',
    targetDigest: updateMat.targetDigest,
    materialSummary: makeCompleteAppMaterial('update'),
  };

  assert.deepEqual(verifyMaterialAppPlanBinding(reviewed, { ...created, targetSlug: 'other-app' }), {
    ok: false,
    reason: 'TARGET_SLUG_MISMATCH',
  });
  assert.deepEqual(verifyMaterialAppPlanBinding(reviewed, { ...created, operationType: 'reinstall' }), {
    ok: false,
    reason: 'OPERATION_TYPE_MISMATCH',
  });
  assert.deepEqual(verifyMaterialAppPlanBinding(reviewed, { ...created, targetVersion: '1.0.0-rc.2' }), {
    ok: false,
    reason: 'TARGET_VERSION_MISMATCH',
  });
  assert.deepEqual(
    verifyMaterialAppPlanBinding(reviewed, {
      ...created,
      materialSummary: makeCompleteAppMaterial('update', { targetDigest: 'f'.repeat(64) }),
    }),
    { ok: false, reason: 'TARGET_DIGEST_MISMATCH' }
  );
  assert.deepEqual(
    verifyMaterialAppPlanBinding(reviewed, {
      ...created,
      materialSummary: makeCompleteAppMaterial('update', {
        resourceDiff: [{ logicalName: 'crm_worker', resourceType: 'worker', action: 'create' }],
      }),
    }),
    { ok: false, reason: 'RESOURCE_DIFF_MISMATCH' }
  );
  assert.deepEqual(
    verifyMaterialAppPlanBinding(reviewed, {
      ...created,
      materialSummary: makeCompleteAppMaterial('update', {
        migrations: [{ id: '0002_extra.sql', sha256: '5'.repeat(64) }],
      }),
    }),
    { ok: false, reason: 'MIGRATION_LIST_MISMATCH' }
  );
  assert.deepEqual(
    verifyMaterialAppPlanBinding(reviewed, {
      ...created,
      materialSummary: makeCompleteAppMaterial('update', {
        compatibilityReport: {
          allCompatible: false,
          requiredCoreRange: '^2.0.0',
          activeCoreVersion: '1.0.0-rc.3',
          checks: [{ slug: 'webbios-core', status: 'installed', requiredRange: '^2.0.0', compatible: false }],
        },
      }),
    }),
    { ok: false, reason: 'COMPATIBILITY_NOT_SATISFIED' }
  );
  assert.deepEqual(verifyMaterialAppPlanBinding({ ...reviewed, materialPreview: null }, created), {
    ok: false,
    reason: 'MATERIAL_PLAN_REQUIRES_EXPLICIT_REVIEW',
  });
  assert.deepEqual(
    verifyMaterialAppPlanBinding(reviewed, { ...created, materialSummary: makeLegacyIncompleteMaterial() }),
    { ok: false, reason: 'MATERIAL_SUMMARY_INCOMPLETE' }
  );
  assert.deepEqual(
    verifyMaterialSummaryExactMatch(updateMat, { ...updateMat, migrations: null }),
    { ok: false, reason: 'MATERIAL_SUMMARY_INCOMPLETE' }
  );
});

test('4. Real progress mapping uses indeterminate phases when backend % is unknown and only 100% on verified succeeded', () => {
  const baseOp = {
    opId: 'op_1',
    operationType: 'core_update',
    targetSlug: 'webbios-core',
    targetVersion: '1.0.0-rc.3',
    planHash: 'a'.repeat(64),
    state: 'approved',
    createdAt: '2026-12-14T10:00:00Z',
    updatedAt: '2026-12-14T10:00:05Z',
  };

  const pCreate = mapOperationToProgress(null, 'creating_plan');
  assert.equal(pCreate.indeterminate, true);
  assert.equal(pCreate.percent, null);

  for (const st of ['approved', 'locked_executing', 'verifying']) {
    assert.equal(ACTIVE_LIFECYCLE_POLL_STATES.has(st), true);
    const p = mapOperationToProgress({ ...baseOp, state: st, dispatch: { accepted: true } });
    assert.equal(p.active, true);
    assert.equal(p.indeterminate, true, `state ${st} must remain indeterminate (no fake %)`);
    assert.equal(p.percent, null);
  }

  const pPending = mapOperationToProgress({ ...baseOp, state: 'approved', dispatch: { accepted: false } });
  assert.equal(pPending.active, false);
  assert.equal(pPending.variant, 'warning');
  assert.equal(pPending.phaseKey, 'lifecycle.progress.dispatchPending');

  const pDone = mapOperationToProgress({ ...baseOp, state: 'succeeded' });
  assert.equal(pDone.percent, 100);
  assert.equal(pDone.indeterminate, false);
  assert.equal(pDone.variant, 'success');

  for (const errSt of ['failed', 'recovery_required']) {
    const pErr = mapOperationToProgress({ ...baseOp, state: errSt });
    assert.equal(pErr.active, false);
    assert.equal(pErr.percent, null);
    assert.equal(pErr.variant, 'error');
  }

  assert.ok(formatLifecycleDate('2026-12-14T10:00:00Z', 'vi').length > 4);
  assert.ok(formatLifecycleDate('2026-12-14T10:00:00Z', 'en').length > 4);
  assert.equal(formatLifecycleDate(null, 'en'), '—');
});

test('5. Temporary VI/EN release notes are version-keyed, public-safe, and never fabricate unknown versions', () => {
  for (const [slug, ver] of [
    ['webbios-core', '1.0.0-rc.3'],
    ['webbios-core', '1.0.0-rc.2'],
    ['crm', '1.0.0-rc.3'],
    ['crm', '1.0.0-rc.2'],
  ]) {
    for (const loc of ['vi', 'en']) {
      const notes = getTemporaryReleaseNotes(slug, ver, loc);
      assert.ok(notes, `Expected release notes for ${slug}@${ver} (${loc})`);
      assert.equal(notes.productSlug, slug);
      assert.equal(notes.version, ver);
      assert.ok(notes.summary.length > 10);
      assert.ok(notes.highlights.length >= 2);
      const combined = `${notes.summary} ${notes.highlights.join(' ')}`.toLowerCase();
      assert.equal(combined.includes('https://'), false, 'Public-safe notes must not hardcode tenant URLs');
      assert.equal(combined.includes('account_id'), false, 'Public-safe notes must never mention infrastructure IDs');
      assert.equal(combined.includes('wrangler'), false, 'Public-safe notes must never expose private deploy tooling');
    }
  }

  // Unknown versions MUST return null (safe absent-notes fallback, zero fabrication)
  assert.equal(getTemporaryReleaseNotes('webbios-core', '9.9.9', 'vi'), null);
  assert.equal(getTemporaryReleaseNotes('unknown-app', '1.0.0-rc.3', 'en'), null);
  assert.equal(getTemporaryReleaseNotes('crm', '', 'vi'), null);
});

test('6. VI and EN locale bundles have 100% key parity under lifecycle namespace (including material preview keys)', () => {
  const vi = JSON.parse(fs.readFileSync(path.join(DASHBOARD_SRC, 'locales/vi.json'), 'utf8'));
  const en = JSON.parse(fs.readFileSync(path.join(DASHBOARD_SRC, 'locales/en.json'), 'utf8'));

  function flattenKeys(obj, prefix = '') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        Object.assign(out, flattenKeys(v, next));
      } else {
        out[next] = v;
      }
    }
    return out;
  }

  const viFlat = flattenKeys(vi.lifecycle || {});
  const enFlat = flattenKeys(en.lifecycle || {});
  assert.ok(Object.keys(viFlat).length >= 65, 'Expected full lifecycle + material localization keys');
  assert.ok(viFlat['material.verifiedHeading'], 'Expected lifecycle.material.verifiedHeading');
  assert.ok(viFlat['material.incompleteTitle'], 'Expected lifecycle.material.incompleteTitle');
  assert.deepEqual(Object.keys(viFlat).sort(), Object.keys(enFlat).sort(), 'VI and EN lifecycle keys must match 100%');
  for (const [k, v] of Object.entries(viFlat)) {
    assert.equal(typeof v, 'string');
    assert.ok(v.trim().length > 0, `Empty VI value for lifecycle.${k}`);
  }
  for (const [k, v] of Object.entries(enFlat)) {
    assert.equal(typeof v, 'string');
    assert.ok(v.trim().length > 0, `Empty EN value for lifecycle.${k}`);
  }
});

test('7. Lifecycle pages render pre-click MaterialEffectsSummary, hide channel selectors, isolate diagnostics, and keep ModalConfirm/PlanReviewModal fail-closed', () => {
  const updatesSrc = fs.readFileSync(path.join(DASHBOARD_SRC, 'pages/WebbiOS/UpdatesPage.tsx'), 'utf8');
  const appsSrc = fs.readFileSync(path.join(DASHBOARD_SRC, 'pages/apps/AppsPage.tsx'), 'utf8');
  const storeSrc = fs.readFileSync(path.join(DASHBOARD_SRC, 'pages/apps/AppsStorePage.tsx'), 'utf8');
  const planModalSrc = fs.readFileSync(path.join(DASHBOARD_SRC, 'components/lifecycle/PlanReviewModal.tsx'), 'utf8');

  // No customer-facing channel dropdowns
  assert.equal(updatesSrc.includes('<select'), false, 'UpdatesPage must not render customer channel selector');
  assert.equal(storeSrc.includes('<select'), false, 'AppsStorePage must not render customer channel selector');

  // No raw protocol warning in Store default UI
  assert.equal(storeSrc.includes('POST /v1/admin/apps/plans'), false, 'AppsStorePage must not expose raw API paths');

  // Conditional diagnostics (not CSS display:none)
  assert.equal(updatesSrc.includes('{showDiagnostics && ('), true);
  assert.equal(appsSrc.includes('{diagOpen && ('), true);

  // Pre-click MaterialEffectsSummary + True One-Click flows + PlanReviewModal + destructive ModalConfirm
  assert.equal(updatesSrc.includes('<MaterialEffectsSummary'), true);
  assert.equal(updatesSrc.includes('executeCoreOneClickFlow'), true);
  assert.equal(updatesSrc.includes('expectedPlanHash'), true);
  assert.equal(updatesSrc.includes('<PlanReviewModal'), true);

  assert.equal(appsSrc.includes('<MaterialEffectsSummary'), true);
  assert.equal(appsSrc.includes('executeAppPlanFlow'), true);
  assert.equal(appsSrc.includes('<PlanReviewModal'), true);
  assert.equal(appsSrc.includes('<ModalConfirm'), true);

  assert.equal(storeSrc.includes('<MaterialEffectsSummary'), true);
  assert.equal(storeSrc.includes('executeAppPlanFlow'), true);
  assert.equal(storeSrc.includes('<PlanReviewModal'), true);
  assert.equal(storeSrc.includes('<ModalConfirm'), true);

  // PlanReviewModal must render MaterialEffectsSummary, gate Confirm on canConfirm, and keep Cancel clickable
  assert.equal(planModalSrc.includes('<MaterialEffectsSummary'), true);
  assert.equal(planModalSrc.includes('disabled={loading || !canConfirm}'), true);
  assert.equal(planModalSrc.includes('onClick={onClose} disabled={loading}'), true);
});

test('8. Behavioral True One-Click Core Update flow: exact material match approves once; any drift or legacy incomplete summary stops fail-closed with 0 unsafe calls', async () => {
  const validHash = 'a'.repeat(64);
  const material = makeCompleteCoreMaterial();
  const reviewed = {
    version: '1.0.0-rc.3',
    bundleSha256: material.targetDigest,
    signatureVerified: true,
    planEligible: true,
    allAppsCompatible: true,
    isDowngrade: false,
    materialPreview: material,
  };
  const createdPlan = {
    opId: 'op_core_behav_1',
    operationType: 'core_update',
    targetSlug: 'webbios-core',
    targetVersion: '1.0.0-rc.3',
    targetDigest: material.targetDigest,
    planHash: validHash,
    state: 'planned',
    materialSummary: makeCompleteCoreMaterial(),
    createdAt: '2026-12-14T12:00:00Z',
    updatedAt: '2026-12-14T12:00:00Z',
  };

  // 8a. Happy path: exact material binding passes -> approve called once with exact expectedPlanHash
  const approvedCalls = [];
  const resOk = await executeCoreOneClickFlow({
    reviewed,
    channel: 'preview',
    createPlan: async () => ({ ok: true, data: createdPlan }),
    approvePlan: async (opId, expectedPlanHash) => {
      approvedCalls.push({ opId, expectedPlanHash });
      return { success: true, dispatch: { accepted: true } };
    },
  });
  assert.equal(resOk.status, 'queued');
  assert.deepEqual(approvedCalls, [{ opId: 'op_core_behav_1', expectedPlanHash: validHash }]);

  // 8b. resourceDiff drift: MUST NOT call approve
  let approveCountDrift = 0;
  const resDrift = await executeCoreOneClickFlow({
    reviewed,
    channel: 'preview',
    createPlan: async () => ({
      ok: true,
      data: {
        ...createdPlan,
        materialSummary: makeCompleteCoreMaterial({
          resourceDiff: [{ logicalName: 'webbios-core-api', resourceType: 'worker', action: 'create' }],
        }),
      },
    }),
    approvePlan: async () => {
      approveCountDrift += 1;
      return { success: true };
    },
  });
  assert.equal(resDrift.status, 'requires_explicit_review');
  assert.equal(resDrift.reason, 'RESOURCE_DIFF_MISMATCH');
  assert.equal(approveCountDrift, 0, 'Drifted resourceDiff plan must never be auto-approved');

  // 8c. Legacy incomplete materialSummary (migrations: null): MUST NOT call approve, summary marks incomplete
  let approveCountLegacy = 0;
  const legacyPlan = { ...createdPlan, materialSummary: makeLegacyIncompleteMaterial() };
  const resLegacy = await executeCoreOneClickFlow({
    reviewed,
    channel: 'preview',
    createPlan: async () => ({ ok: true, data: legacyPlan }),
    approvePlan: async () => {
      approveCountLegacy += 1;
      return { success: true };
    },
  });
  assert.equal(resLegacy.status, 'requires_explicit_review');
  assert.equal(resLegacy.reason, 'MATERIAL_SUMMARY_INCOMPLETE');
  assert.equal(approveCountLegacy, 0, 'Incomplete legacy Core plan must never be auto-approved');
  assert.equal(buildMaterialPlanSummary(legacyPlan, 'vi').materialComplete, false);

  // 8d. Dispatch not accepted: stops fail-closed with 0 auto-retries
  let approveCountDispatch = 0;
  const resPending = await executeCoreOneClickFlow({
    reviewed,
    channel: 'preview',
    createPlan: async () => ({ ok: true, data: createdPlan }),
    approvePlan: async () => {
      approveCountDispatch += 1;
      return { success: true, dispatch: { accepted: false, note: 'executor unavailable' } };
    },
  });
  assert.equal(resPending.status, 'dispatch_pending');
  assert.equal(approveCountDispatch, 1, 'No automatic retry on dispatch_pending');
});

test('9. Behavioral True One-Click App Install & App Update flows: exact material match approves once; drift or missing preview stops fail-closed (0 silent approve)', async () => {
  const validHash = 'd'.repeat(64);

  // 9a & 9b. True One-Click Happy Paths for BOTH App Install and App Update
  for (const opType of ['install', 'update']) {
    const material = makeCompleteAppMaterial(opType);
    const createdAppPlan = {
      opId: `op_app_behav_${opType}`,
      operationType: opType,
      targetSlug: 'crm',
      targetVersion: '1.0.0-rc.3',
      targetDigest: material.targetDigest,
      targetOriginHost: material.targetOriginHost,
      planHash: validHash,
      state: 'planned',
      expiresAt: '2026-12-14T13:00:00Z',
      materialSummary: makeCompleteAppMaterial(opType),
      createdAt: '2026-12-14T12:00:00Z',
      updatedAt: '2026-12-14T12:00:00Z',
    };

    const approveCalls = [];
    const res = await executeAppPlanFlow({
      reviewed: {
        slug: 'crm',
        operationType: opType,
        targetVersion: '1.0.0-rc.3',
        bundleSha256: material.targetDigest,
        materialPreview: material,
      },
      channel: 'preview',
      createPlan: async () => ({ success: true, data: createdAppPlan }),
      approvePlan: async (opId, expectedPlanHash) => {
        approveCalls.push({ opId, expectedPlanHash });
        return { success: true, dispatch: { accepted: true } };
      },
    });
    assert.equal(res.status, 'queued', `Expected True One-Click queued for App ${opType}`);
    assert.deepEqual(approveCalls, [{ opId: `op_app_behav_${opType}`, expectedPlanHash: validHash }]);
    assert.equal(buildMaterialPlanSummary(createdAppPlan, 'en').materialComplete, true);
  }

  // 9c. Fail-closed negatives: migrations drift, resourceDiff drift, missing preview, incomplete summary
  const baseMat = makeCompleteAppMaterial('update');
  const basePlan = {
    opId: 'op_app_behav_neg',
    operationType: 'update',
    targetSlug: 'crm',
    targetVersion: '1.0.0-rc.3',
    targetDigest: baseMat.targetDigest,
    targetOriginHost: baseMat.targetOriginHost,
    planHash: validHash,
    state: 'planned',
    expiresAt: '2026-12-14T13:00:00Z',
    materialSummary: makeCompleteAppMaterial('update'),
    createdAt: '2026-12-14T12:00:00Z',
    updatedAt: '2026-12-14T12:00:00Z',
  };

  let approveCount = 0;
  const negCases = [
    {
      name: 'missing pre-click preview',
      reviewed: { slug: 'crm', operationType: 'update', targetVersion: '1.0.0-rc.3', bundleSha256: null, materialPreview: null },
      plan: basePlan,
      expectedReason: 'MATERIAL_PLAN_REQUIRES_EXPLICIT_REVIEW',
    },
    {
      name: 'migration list drift',
      reviewed: { slug: 'crm', operationType: 'update', targetVersion: '1.0.0-rc.3', bundleSha256: baseMat.targetDigest, materialPreview: baseMat },
      plan: {
        ...basePlan,
        materialSummary: makeCompleteAppMaterial('update', {
          migrations: [{ id: '0001_init.sql', sha256: '9'.repeat(64) }],
        }),
      },
      expectedReason: 'MIGRATION_LIST_MISMATCH',
    },
    {
      name: 'resourceDiff drift',
      reviewed: { slug: 'crm', operationType: 'update', targetVersion: '1.0.0-rc.3', bundleSha256: baseMat.targetDigest, materialPreview: baseMat },
      plan: {
        ...basePlan,
        materialSummary: makeCompleteAppMaterial('update', {
          resourceDiff: [{ logicalName: 'crm_worker', resourceType: 'worker', action: 'retain' }],
        }),
      },
      expectedReason: 'RESOURCE_DIFF_MISMATCH',
    },
    {
      name: 'legacy incomplete summary',
      reviewed: { slug: 'crm', operationType: 'update', targetVersion: '1.0.0-rc.3', bundleSha256: baseMat.targetDigest, materialPreview: baseMat },
      plan: { ...basePlan, materialSummary: makeLegacyIncompleteMaterial() },
      expectedReason: 'MATERIAL_SUMMARY_INCOMPLETE',
    },
  ];

  for (const tc of negCases) {
    const res = await executeAppPlanFlow({
      reviewed: tc.reviewed,
      channel: 'preview',
      createPlan: async () => ({ success: true, data: tc.plan }),
      approvePlan: async () => {
        approveCount += 1;
        return { success: true };
      },
    });
    assert.equal(res.status, 'requires_explicit_review', `Case ${tc.name} must stop fail-closed`);
    assert.equal(res.reason, tc.expectedReason, `Case ${tc.name} reason mismatch`);
  }
  assert.equal(approveCount, 0, 'No fail-closed App case may ever call /approve');

  // Verify immutable plan summary formatting in both VI and EN
  const summaryVi = buildMaterialPlanSummary(basePlan, 'vi');
  const summaryEn = buildMaterialPlanSummary(basePlan, 'en');
  assert.equal(summaryVi.opId, 'op_app_behav_neg');
  assert.equal(summaryVi.targetOriginHost, 'crm.example.invalid');
  assert.equal(summaryVi.targetDigest.startsWith('eeeeeeeeeeeeeeee'), true);
  assert.equal(summaryEn.planHash.startsWith('dddddddddddddddd'), true);
  assert.equal(summaryEn.materialComplete, true);
});

test('10. IR39-R3-01 regression: Reinstall enforces full pre-confirmation Material Plan Review on AppsPage & AppsStorePage and fail-closed binding/reconnect', async () => {
  const appsSrc = fs.readFileSync(path.join(DASHBOARD_SRC, 'pages/apps/AppsPage.tsx'), 'utf8');
  const storeSrc = fs.readFileSync(path.join(DASHBOARD_SRC, 'pages/apps/AppsStorePage.tsx'), 'utf8');

  // AppsPage MUST render MaterialEffectsSummary for uninstalled reinstallInfo on card AND inside reinstall ModalConfirm
  assert.equal(appsSrc.includes('material={reinstallInfo.materialPreview}'), true);
  assert.equal(appsSrc.includes('material={pendingConfirm.info.materialPreview}'), true);
  assert.equal(appsSrc.includes('isMaterialPreviewActionable(reinstallInfo.materialPreview)'), true);
  assert.equal(appsSrc.includes('isMaterialPreviewActionable(current.info.materialPreview)'), true);

  // AppsStorePage MUST also render MaterialEffectsSummary inside reinstall ModalConfirm and gate actions
  assert.equal(storeSrc.includes('material={confirmReinstall.materialPreview}'), true);
  assert.equal(storeSrc.includes('isMaterialPreviewActionable(target.materialPreview)'), true);

  // Behavioral Reinstall flow: complete reviewed material with retained resources approves once with exact expectedPlanHash
  const validHash = '7'.repeat(64);
  const reinstallMat = makeCompleteAppMaterial('reinstall', {
    resourceDiff: [
      { logicalName: 'crm_worker', resourceType: 'worker', action: 'update' },
      { logicalName: 'primary_db', resourceType: 'd1', action: 'retain' },
    ],
  });
  const createdReinstallPlan = {
    opId: 'op_app_reinstall_1',
    operationType: 'reinstall',
    targetSlug: 'crm',
    targetVersion: '1.0.0-rc.3',
    targetDigest: reinstallMat.targetDigest,
    targetOriginHost: reinstallMat.targetOriginHost,
    planHash: validHash,
    state: 'planned',
    expiresAt: '2026-12-14T14:00:00Z',
    materialSummary: makeCompleteAppMaterial('reinstall', {
      resourceDiff: [
        { logicalName: 'crm_worker', resourceType: 'worker', action: 'update' },
        { logicalName: 'primary_db', resourceType: 'd1', action: 'retain' },
      ],
    }),
    createdAt: '2026-12-14T13:00:00Z',
    updatedAt: '2026-12-14T13:00:00Z',
  };

  const approvedCalls = [];
  const resReinstallOk = await executeAppPlanFlow({
    reviewed: {
      slug: 'crm',
      operationType: 'reinstall',
      targetVersion: '1.0.0-rc.3',
      bundleSha256: reinstallMat.targetDigest,
      materialPreview: reinstallMat,
    },
    channel: 'preview',
    createPlan: async () => ({ success: true, data: createdReinstallPlan }),
    approvePlan: async (opId, expectedPlanHash) => {
      approvedCalls.push({ opId, expectedPlanHash });
      return { success: true, dispatch: { accepted: true } };
    },
  });
  assert.equal(resReinstallOk.status, 'queued');
  assert.deepEqual(approvedCalls, [{ opId: 'op_app_reinstall_1', expectedPlanHash: validHash }]);

  // Reinstall pending/reconnect path: dispatch_pending stops with 0 retries, reconnect progress maps accurately
  let pendingApproveCalls = 0;
  const resReinstallPending = await executeAppPlanFlow({
    reviewed: {
      slug: 'crm',
      operationType: 'reinstall',
      targetVersion: '1.0.0-rc.3',
      bundleSha256: reinstallMat.targetDigest,
      materialPreview: reinstallMat,
    },
    channel: 'preview',
    createPlan: async () => ({ success: true, data: createdReinstallPlan }),
    approvePlan: async () => {
      pendingApproveCalls += 1;
      return { success: true, dispatch: { accepted: false, note: 'executor queued' } };
    },
  });
  assert.equal(resReinstallPending.status, 'dispatch_pending');
  assert.equal(pendingApproveCalls, 1);
  assert.equal(
    mapOperationToProgress({ ...createdReinstallPlan, state: 'approved', dispatch: { accepted: false } }).phaseKey,
    'lifecycle.progress.dispatchPending'
  );
  assert.equal(
    mapOperationToProgress({ ...createdReinstallPlan, state: 'locked_executing' }).active,
    true
  );

  // Reinstall fail-closed negatives: missing preview OR retained-resource drift -> 0 approve calls
  let unsafeApproveCalls = 0;
  const resMissingPreview = await executeAppPlanFlow({
    reviewed: {
      slug: 'crm',
      operationType: 'reinstall',
      targetVersion: '1.0.0-rc.3',
      bundleSha256: null,
      materialPreview: null,
    },
    channel: 'preview',
    createPlan: async () => ({ success: true, data: createdReinstallPlan }),
    approvePlan: async () => {
      unsafeApproveCalls += 1;
      return { success: true };
    },
  });
  assert.equal(resMissingPreview.status, 'requires_explicit_review');
  assert.equal(resMissingPreview.reason, 'MATERIAL_PLAN_REQUIRES_EXPLICIT_REVIEW');

  const resResourceDrift = await executeAppPlanFlow({
    reviewed: {
      slug: 'crm',
      operationType: 'reinstall',
      targetVersion: '1.0.0-rc.3',
      bundleSha256: reinstallMat.targetDigest,
      materialPreview: reinstallMat,
    },
    channel: 'preview',
    createPlan: async () => ({
      success: true,
      data: {
        ...createdReinstallPlan,
        materialSummary: makeCompleteAppMaterial('reinstall', {
          resourceDiff: [
            { logicalName: 'crm_worker', resourceType: 'worker', action: 'update' },
            { logicalName: 'primary_db', resourceType: 'd1', action: 'create' },
          ],
        }),
      },
    }),
    approvePlan: async () => {
      unsafeApproveCalls += 1;
      return { success: true };
    },
  });
  assert.equal(resResourceDrift.status, 'requires_explicit_review');
  assert.equal(resResourceDrift.reason, 'RESOURCE_DIFF_MISMATCH');
  assert.equal(unsafeApproveCalls, 0, 'Unsafe reinstall must never call /approve');
});

test('11. IR39-R3-02 regression: exact comparison rejects requiredCoreRange/activeCoreVersion drift (even with empty checks[]) and top-level targetDigest drift', async () => {
  const validHash = '8'.repeat(64);
  const crmEmptyChecksMat = makeCompleteAppMaterial('install', {
    compatibilityReport: {
      allCompatible: true,
      requiredCoreRange: '>=1.0.0-rc.1 <2.0.0-0',
      activeCoreVersion: '1.0.0-rc.3',
      checks: [],
    },
  });

  // Drift in requiredCoreRange with empty checks[] MUST fail closed
  assert.deepEqual(
    verifyMaterialSummaryExactMatch(
      crmEmptyChecksMat,
      makeCompleteAppMaterial('install', {
        compatibilityReport: {
          allCompatible: true,
          requiredCoreRange: '>=9.9.9',
          activeCoreVersion: '1.0.0-rc.3',
          checks: [],
        },
      })
    ),
    { ok: false, reason: 'COMPATIBILITY_REPORT_MISMATCH' }
  );

  // Drift in activeCoreVersion with empty checks[] MUST fail closed
  assert.deepEqual(
    verifyMaterialSummaryExactMatch(
      crmEmptyChecksMat,
      makeCompleteAppMaterial('install', {
        compatibilityReport: {
          allCompatible: true,
          requiredCoreRange: '>=1.0.0-rc.1 <2.0.0-0',
          activeCoreVersion: '0.0.1',
          checks: [],
        },
      })
    ),
    { ok: false, reason: 'COMPATIBILITY_REPORT_MISMATCH' }
  );

  // Top-level created.targetDigest mismatch even when nested materialSummary.targetDigest matches MUST fail closed
  const reviewed = {
    slug: 'crm',
    operationType: 'install',
    targetVersion: '1.0.0-rc.3',
    bundleSha256: crmEmptyChecksMat.targetDigest,
    materialPreview: crmEmptyChecksMat,
  };
  const topDigestDriftCreated = {
    opId: 'op_top_digest_drift',
    operationType: 'install',
    targetSlug: 'crm',
    targetVersion: '1.0.0-rc.3',
    targetDigest: '0'.repeat(64),
    planHash: validHash,
    state: 'planned',
    materialSummary: crmEmptyChecksMat,
    createdAt: '2026-12-14T13:00:00Z',
    updatedAt: '2026-12-14T13:00:00Z',
  };
  assert.deepEqual(verifyMaterialAppPlanBinding(reviewed, topDigestDriftCreated), {
    ok: false,
    reason: 'TARGET_DIGEST_UNVERIFIED_OR_MISMATCH',
  });
  assert.deepEqual(verifyMaterialAppPlanBinding(reviewed, { ...topDigestDriftCreated, targetDigest: null }), {
    ok: false,
    reason: 'TARGET_DIGEST_UNVERIFIED_OR_MISMATCH',
  });

  // End-to-end executeAppPlanFlow stops with 0 approve calls on top-level targetDigest drift
  let driftApproveCalls = 0;
  const flowDrift = await executeAppPlanFlow({
    reviewed,
    channel: 'preview',
    createPlan: async () => ({ success: true, data: topDigestDriftCreated }),
    approvePlan: async () => {
      driftApproveCalls += 1;
      return { success: true };
    },
  });
  assert.equal(flowDrift.status, 'requires_explicit_review');
  assert.equal(flowDrift.reason, 'TARGET_DIGEST_UNVERIFIED_OR_MISMATCH');
  assert.equal(driftApproveCalls, 0);
});

test('12. IR39-R3-03 regression: MaterialEffectsSummary exposes component/host/check details and App buttons gate on actionable preview', () => {
  const matCompSrc = fs.readFileSync(
    path.join(DASHBOARD_SRC, 'components/lifecycle/MaterialEffectsSummary.tsx'),
    'utf8'
  );
  const appsSrc = fs.readFileSync(path.join(DASHBOARD_SRC, 'pages/apps/AppsPage.tsx'), 'utf8');
  const storeSrc = fs.readFileSync(path.join(DASHBOARD_SRC, 'pages/apps/AppsStorePage.tsx'), 'utf8');

  // MaterialEffectsSummary renders Core component digests, overlay version, App targetOriginHost, activeCoreVersion & checks[]
  assert.equal(matCompSrc.includes('material.coreApiReleaseDigest'), true);
  assert.equal(matCompSrc.includes('material.coreDashboardReleaseDigest'), true);
  assert.equal(matCompSrc.includes('material.expectedOverlayConfigVersion'), true);
  assert.equal(matCompSrc.includes('material.targetOriginHost'), true);
  assert.equal(matCompSrc.includes('compatChecks.map'), true);
  assert.equal(matCompSrc.includes('activeCoreVersion'), true);

  // Action gating helper: only complete + allCompatible returns true
  assert.equal(isMaterialPreviewActionable(makeCompleteAppMaterial('install')), true);
  assert.equal(isMaterialPreviewActionable(makeCompleteCoreMaterial()), true);
  assert.equal(isMaterialPreviewActionable(null), false);
  assert.equal(isMaterialPreviewActionable(makeLegacyIncompleteMaterial()), false);
  assert.equal(
    isMaterialPreviewActionable(
      makeCompleteAppMaterial('install', {
        compatibilityReport: {
          allCompatible: false,
          requiredCoreRange: '^2.0.0',
          activeCoreVersion: '1.0.0-rc.3',
          checks: [{ slug: 'core', status: 'active', requiredRange: '^2.0.0', compatible: false }],
        },
      })
    ),
    false
  );

  // AppsPage & AppsStorePage disable Update/Install/Reinstall when preview is not actionable
  assert.equal(appsSrc.includes('disabled={isBusy || !isMaterialPreviewActionable(updateInfo.materialPreview)}'), true);
  assert.equal(appsSrc.includes('disabled={isBusy || !isMaterialPreviewActionable(reinstallInfo.materialPreview)}'), true);
  assert.equal(storeSrc.includes('const materialActionable = isMaterialPreviewActionable(app.materialPreview);'), true);
  assert.equal(storeSrc.includes('disabled={isBusy || isRevoked || candidateVer === \'unknown\' || !materialActionable}'), true);
  assert.equal(storeSrc.includes('disabled={isBusy || isRevoked || !materialActionable}'), true);
});

test('13. IR39-R3-04 regression: UpdatesPage evaluates selected-version compatibility independently of top-level candidateVersion and preserves rc.2 compatibility', async () => {
  const updatesSrc = fs.readFileSync(path.join(DASHBOARD_SRC, 'pages/WebbiOS/UpdatesPage.tsx'), 'utf8');
  assert.equal(updatesSrc.includes('resolveSelectedCoreUpdateCandidate(checkResult)'), true);
  assert.equal(updatesSrc.includes('checkResult.allAppsCompatible'), false, 'UpdatesPage must not rely on top-level checkResult.allAppsCompatible');

  // Case A: Top-level 2.0.0 is incompatible with installed CRM, while availableReleases[1] (1.0.0-rc.3) IS compatible & eligible
  const rc3Mat = makeCompleteCoreMaterial({ targetReleaseId: 'rel_core_rc3', targetDigest: 'b'.repeat(64) });
  const v2Mat = makeCompleteCoreMaterial({
    targetReleaseId: 'rel_core_200',
    targetDigest: '9'.repeat(64),
    compatibilityReport: {
      allCompatible: false,
      checks: [{ slug: 'crm', status: 'active', requiredRange: '>=1.0.0-rc.1 <2.0.0-0', compatible: false }],
    },
  });
  const mixedCheck = {
    candidateVersion: '2.0.0',
    bundleSha256: '9'.repeat(64),
    hasUpdate: true,
    isDowngrade: false,
    signatureVerified: true,
    planEligible: false,
    allAppsCompatible: false,
    materialPreview: v2Mat,
    availableReleases: [
      {
        version: '2.0.0',
        bundleSha256: '9'.repeat(64),
        hasUpdate: true,
        isDowngrade: false,
        signatureVerified: true,
        planEligible: false,
        materialPreview: v2Mat,
      },
      {
        version: '1.0.0-rc.3',
        bundleSha256: 'b'.repeat(64),
        hasUpdate: true,
        isDowngrade: false,
        signatureVerified: true,
        planEligible: true,
        materialPreview: rc3Mat,
      },
    ],
  };

  const resolvedA = resolveSelectedCoreUpdateCandidate(mixedCheck);
  assert.equal(resolvedA.selectedVersion, '1.0.0-rc.3');
  assert.equal(resolvedA.allAppsCompatible, true);
  assert.equal(resolvedA.canStartOneClick, true);
  assert.equal(resolvedA.materialPreview?.targetReleaseId, 'rel_core_rc3');

  // Execute True One-Click against the selected 1.0.0-rc.3 candidate
  const coreApproved = [];
  const validHash = '6'.repeat(64);
  const flowA = await executeCoreOneClickFlow({
    reviewed: {
      version: resolvedA.selectedVersion,
      bundleSha256: resolvedA.bundleSha256,
      signatureVerified: resolvedA.signatureVerified,
      planEligible: resolvedA.planEligible,
      allAppsCompatible: resolvedA.allAppsCompatible,
      isDowngrade: resolvedA.isDowngrade,
      materialPreview: resolvedA.materialPreview,
    },
    channel: 'preview',
    createPlan: async (ver) => ({
      ok: true,
      data: {
        opId: 'op_core_sel_rc3',
        operationType: 'core_update',
        targetSlug: 'webbios-core',
        targetVersion: ver,
        targetDigest: 'b'.repeat(64),
        planHash: validHash,
        state: 'planned',
        materialSummary: makeCompleteCoreMaterial({ targetReleaseId: 'rel_core_rc3', targetDigest: 'b'.repeat(64) }),
        createdAt: '2026-12-14T13:00:00Z',
        updatedAt: '2026-12-14T13:00:00Z',
      },
    }),
    approvePlan: async (opId, expectedPlanHash) => {
      coreApproved.push({ opId, expectedPlanHash });
      return { success: true, dispatch: { accepted: true } };
    },
  });
  assert.equal(flowA.status, 'queued');
  assert.deepEqual(coreApproved, [{ opId: 'op_core_sel_rc3', expectedPlanHash: validHash }]);

  // Case B: Selected preferredRelease has incompatible materialPreview even when top-level allAppsCompatible is true -> fail closed!
  const resolvedB = resolveSelectedCoreUpdateCandidate({
    ...mixedCheck,
    allAppsCompatible: true,
    availableReleases: [
      {
        version: '1.0.0-rc.3',
        bundleSha256: 'b'.repeat(64),
        hasUpdate: true,
        isDowngrade: false,
        signatureVerified: true,
        planEligible: true,
        materialPreview: makeCompleteCoreMaterial({
          compatibilityReport: {
            allCompatible: false,
            checks: [{ slug: 'crm', status: 'active', requiredRange: '^1.0.0-rc.2', compatible: false }],
          },
        }),
      },
    ],
  });
  assert.equal(resolvedB.allAppsCompatible, false);
  assert.equal(resolvedB.canStartOneClick, false);

  // Case C: rc.2 backward-compatibility response (no materialPreview field at all) -> safe, fail-closed, never crashes
  const resolvedRc2 = resolveSelectedCoreUpdateCandidate({
    candidateVersion: '1.0.0-rc.3',
    bundleSha256: 'b'.repeat(64),
    hasUpdate: true,
    isDowngrade: false,
    signatureVerified: true,
    planEligible: true,
    allAppsCompatible: true,
    availableReleases: [
      {
        version: '1.0.0-rc.3',
        bundleSha256: 'b'.repeat(64),
        hasUpdate: true,
        isDowngrade: false,
        signatureVerified: true,
        planEligible: true,
      },
    ],
  });
  assert.equal(resolvedRc2.selectedVersion, '1.0.0-rc.3');
  assert.equal(resolvedRc2.allAppsCompatible, true);
  assert.equal(resolvedRc2.materialActionable, false);
  assert.equal(resolvedRc2.canStartOneClick, false);

  // Case D: Different preferredRelease version lacking materialPreview NEVER inherits top-level candidateVersion's preview/compat
  const resolvedD = resolveSelectedCoreUpdateCandidate({
    candidateVersion: '2.0.0',
    bundleSha256: '9'.repeat(64),
    hasUpdate: true,
    isDowngrade: false,
    signatureVerified: true,
    planEligible: false,
    allAppsCompatible: true,
    materialPreview: rc3Mat,
    availableReleases: [
      {
        version: '1.0.0-rc.3',
        bundleSha256: 'b'.repeat(64),
        hasUpdate: true,
        isDowngrade: false,
        signatureVerified: true,
        planEligible: true,
      },
    ],
  });
  assert.equal(resolvedD.selectedVersion, '1.0.0-rc.3');
  assert.equal(resolvedD.materialPreview, null);
  assert.equal(resolvedD.allAppsCompatible, false);
  assert.equal(resolvedD.canStartOneClick, false);
});
