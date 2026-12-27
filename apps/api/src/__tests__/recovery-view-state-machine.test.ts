import assert from 'node:assert/strict';
import test from 'node:test';
import {
  actionForView,
  computeLifecycleView,
  type LifecycleView,
  type ServerExecutorObservation,
} from '../foundation/recovery-engine';
import type {
  ObservedCoreRuntimeRecord,
  OperationJournalEnvelope,
  OperationJournalRow,
} from '../foundation/registry-repo';

const NOW_MS = Date.parse('2026-12-27T01:00:00.000Z');
const FUTURE_ISO = '2026-12-27T01:10:00.000Z';
const PAST_ISO = '2026-12-27T00:50:00.000Z';

const OLD_API_DIG = 'a'.repeat(64);
const OLD_DASH_DIG = 'b'.repeat(64);
const NEW_API_DIG = 'c'.repeat(64);
const NEW_DASH_DIG = 'd'.repeat(64);
const OTHER_DIG = 'e'.repeat(64);
const PLAN_HASH = '1'.repeat(64);

function makeObservedCore(versionState: 'aligned' | 'intermediate_mismatch'): ObservedCoreRuntimeRecord {
  return {
    versionState,
    coreReleaseVersion: '1.1.0-rc.12',
    apiVersion: '1.1.0-rc.12',
    apiReleaseDigest: OLD_API_DIG,
    dashboardVersion: '1.1.0-rc.12',
    dashboardReleaseDigest: OLD_DASH_DIG,
    overlayConfigVersion: 1,
    overlayDigest: 'f'.repeat(64),
    updatedAt: PAST_ISO,
    lastOpId: null,
  };
}

function makeRow(state: string, overrides: Partial<OperationJournalRow> = {}): OperationJournalRow {
  return {
    op_id: 'op_state_test_01',
    instance_lock_key: 'inst_test:global',
    operation_type: 'core_update',
    target_slug: 'webbios-core',
    plan_hash: PLAN_HASH,
    state: state as OperationJournalRow['state'],
    steps_json: '{}',
    created_at: PAST_ISO,
    updated_at: PAST_ISO,
    ...overrides,
  };
}

function makeEnvelope(overrides: {
  artifactType?: 'core' | 'app';
  operationType?: 'core_update' | 'install' | 'update' | 'uninstall';
  expiresAt?: string;
  leaseExpiresAt?: string;
  hasClaim?: boolean;
  hasReceipt?: boolean;
  receiptOutcome?: 'succeeded' | 'failed' | 'recovery_required';
} = {}): OperationJournalEnvelope {
  const artifactType = overrides.artifactType ?? 'core';
  const operationType = overrides.operationType ?? (artifactType === 'core' ? 'core_update' : 'install');
  return {
    schemaVersion: '1.0.0',
    plan: {
      schemaVersion: '1.0.0',
      opId: 'op_state_test_01',
      instanceId: 'inst_test',
      instanceLockKey: 'inst_test:global',
      operationType,
      artifactType,
      targetSlug: artifactType === 'core' ? 'webbios-core' : 'crm',
      targetReleaseId: artifactType === 'core' ? 'rel_core_next' : 'rel_crm_1',
      targetVersion: artifactType === 'core' ? '1.1.0-rc.13' : '1.0.0',
      targetDigest: NEW_API_DIG,
      expectedObservedVersion: artifactType === 'core' ? '1.1.0-rc.12' : null,
      expectedObservedDigest: artifactType === 'core' ? OLD_API_DIG : null,
      expectedCoreReleaseVersion: '1.1.0-rc.12',
      expectedPrevCoreApiDigest: OLD_API_DIG,
      expectedPrevCoreDashboardDigest: OLD_DASH_DIG,
      coreApiVersion: '1.1.0-rc.13',
      coreDashboardVersion: '1.1.0-rc.13',
      coreApiReleaseDigest: NEW_API_DIG,
      coreDashboardReleaseDigest: NEW_DASH_DIG,
      expectedOverlayConfigVersion: 2,
      createdBySub: 'u_owner',
      createdBySid: 'sid_owner',
      createdAt: PAST_ISO,
      expiresAt: overrides.expiresAt ?? FUTURE_ISO,
    },
    approval: {
      approvedBySub: 'u_owner',
      approvedBySid: 'sid_owner',
      approvedAt: PAST_ISO,
      expectedPlanHash: PLAN_HASH,
    },
    claim:
      overrides.hasClaim === false
        ? null
        : {
            claimId: 'cl_state_01',
            claimedBy: 'executor',
            claimNonce: 'nonce_01',
            claimedAt: PAST_ISO,
            leaseExpiresAt: overrides.leaseExpiresAt ?? FUTURE_ISO,
            lastHeartbeatAt: PAST_ISO,
          },
    receiptReservation: null,
    receipt:
      overrides.hasReceipt === true
        ? {
            receiptNonce: 'rc_01',
            committedAt: PAST_ISO,
            outcome: overrides.receiptOutcome ?? 'succeeded',
            sideEffectsStarted: overrides.receiptOutcome !== 'failed',
            readinessVerified: overrides.receiptOutcome === 'succeeded',
            readinessCheckedAt: PAST_ISO,
            deploymentId: 'dep_01',
          }
        : null,
    interruptionFence: null,
    reconciliation: null,
    steps: [],
  };
}

function makeObs(overrides: Partial<ServerExecutorObservation> = {}): ServerExecutorObservation {
  return {
    schemaVersion: '1.0.0',
    opId: 'op_state_test_01',
    planHash: PLAN_HASH,
    execution: 'stopped',
    chainStatus: 'errored',
    claimId: 'cl_state_01',
    checkedAt: '2026-12-27T01:00:00.000Z',
    lastCompletedStep: 'cf-deploy-worker',
    uncertainStep: null,
    live: {
      dashboard: {
        status: 'verified',
        htmlSha256: OLD_DASH_DIG,
        dashboardReleaseDigest: OLD_DASH_DIG,
        configVersion: 1,
      },
    },
    ...overrides,
  };
}

test('computeLifecycleView maps all 15 canonical LifecycleView states deterministically', () => {
  const seen = new Set<LifecycleView>();

  // 1. idle (no row + Core aligned)
  {
    const s = computeLifecycleView({
      row: null,
      envelope: null,
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'idle');
    assert.equal(s.action, 'update');
    seen.add(s.view);
  }

  // 2. waiting (planned or approved, plan valid)
  for (const st of ['planned', 'approved'] as const) {
    const s = computeLifecycleView({
      row: makeRow(st),
      envelope: makeEnvelope({ hasClaim: false, expiresAt: FUTURE_ISO }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'waiting');
    assert.equal(s.action, 'cancel');
    seen.add(s.view);
  }

  // 3. not_started (approved/planned with expired plan, or expired state)
  for (const [st, exp] of [
    ['approved', PAST_ISO],
    ['planned', PAST_ISO],
    ['expired', PAST_ISO],
  ] as const) {
    const s = computeLifecycleView({
      row: makeRow(st),
      envelope: makeEnvelope({ hasClaim: false, expiresAt: exp }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'not_started');
    assert.equal(s.action, 'try_again');
    seen.add(s.view);
  }

  // 4. running (claimed or locked_executing with valid lease)
  for (const st of ['claimed', 'locked_executing'] as const) {
    const s = computeLifecycleView({
      row: makeRow(st),
      envelope: makeEnvelope({ leaseExpiresAt: FUTURE_ISO }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'running');
    assert.equal(s.action, null);
    seen.add(s.view);
  }

  // 5. finishing (verifying with valid lease, or verifying with running observation)
  {
    const s = computeLifecycleView({
      row: makeRow('verifying'),
      envelope: makeEnvelope({ leaseExpiresAt: FUTURE_ISO }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: NEW_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'finishing');
    assert.equal(s.action, null);
    seen.add(s.view);
  }

  // 6. not_responding (claimed/locked_executing/verifying with expired lease and no observation)
  for (const st of ['claimed', 'locked_executing', 'verifying'] as const) {
    const s = computeLifecycleView({
      row: makeRow(st),
      envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'not_responding');
    assert.equal(s.action, 'check_again');
    seen.add(s.view);
  }

  // 7. recovery_old (stopped + live API=old + live Dash=old)
  {
    const s = computeLifecycleView({
      row: makeRow('recovery_required'),
      envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
      observedCore: makeObservedCore('intermediate_mismatch'),
      liveApiDigest: OLD_API_DIG,
      observation: makeObs({
        execution: 'stopped',
        live: { dashboard: { status: 'verified', htmlSha256: OLD_DASH_DIG, dashboardReleaseDigest: OLD_DASH_DIG } },
      }),
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'recovery_old');
    assert.equal(s.action, 'close_old');
    seen.add(s.view);
  }

  // 8. recovery_new (stopped + live API=new + live Dash=new)
  {
    const s = computeLifecycleView({
      row: makeRow('recovery_required'),
      envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
      observedCore: makeObservedCore('intermediate_mismatch'),
      liveApiDigest: NEW_API_DIG,
      observation: makeObs({
        execution: 'stopped',
        live: { dashboard: { status: 'verified', htmlSha256: NEW_DASH_DIG, dashboardReleaseDigest: NEW_DASH_DIG } },
      }),
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'recovery_new');
    assert.equal(s.action, 'confirm_new');
    seen.add(s.view);
  }

  // 9. recovery_mixed (stopped + API=new & Dash=old, or API=old & Dash=new)
  for (const [apiDig, dashDig] of [
    [NEW_API_DIG, OLD_DASH_DIG],
    [OLD_API_DIG, NEW_DASH_DIG],
  ] as const) {
    const s = computeLifecycleView({
      row: makeRow('recovery_required'),
      envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
      observedCore: makeObservedCore('intermediate_mismatch'),
      liveApiDigest: apiDig,
      observation: makeObs({
        execution: 'stopped',
        live: { dashboard: { status: 'verified', htmlSha256: dashDig, dashboardReleaseDigest: dashDig } },
      }),
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'recovery_mixed');
    assert.equal(s.action, 'finish_update');
    seen.add(s.view);
  }

  // 10. recovery_app (App op in recovery_required + stopped observation)
  {
    const s = computeLifecycleView({
      row: makeRow('recovery_required', { operation_type: 'install', target_slug: 'crm' }),
      envelope: makeEnvelope({ artifactType: 'app', operationType: 'install', leaseExpiresAt: PAST_ISO }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: makeObs({ execution: 'stopped' }),
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'recovery_app');
    assert.equal(s.action, 'close_failed_app');
    seen.add(s.view);
  }

  // 11. recovery_unknown (no observation, unknown execution, mismatched claimId, htmlSha256 != dashboardReleaseDigest, unknown digests, or no row + intermediate_mismatch)
  {
    const unknownCases: Array<{ label: string; snap: ReturnType<typeof computeLifecycleView> }> = [
      {
        label: 'no row + intermediate_mismatch',
        snap: computeLifecycleView({
          row: null,
          envelope: null,
          observedCore: makeObservedCore('intermediate_mismatch'),
          liveApiDigest: OLD_API_DIG,
          observation: null,
          nowMs: NOW_MS,
        }),
      },
      {
        label: 'recovery_required without observation',
        snap: computeLifecycleView({
          row: makeRow('recovery_required'),
          envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
          observedCore: makeObservedCore('intermediate_mismatch'),
          liveApiDigest: OLD_API_DIG,
          observation: null,
          nowMs: NOW_MS,
        }),
      },
      {
        label: 'observation execution=unknown',
        snap: computeLifecycleView({
          row: makeRow('recovery_required'),
          envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
          observedCore: makeObservedCore('intermediate_mismatch'),
          liveApiDigest: OLD_API_DIG,
          observation: makeObs({ execution: 'unknown' }),
          nowMs: NOW_MS,
        }),
      },
      {
        label: 'observation claimId mismatch',
        snap: computeLifecycleView({
          row: makeRow('recovery_required'),
          envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
          observedCore: makeObservedCore('intermediate_mismatch'),
          liveApiDigest: OLD_API_DIG,
          observation: makeObs({ claimId: 'cl_wrong' }),
          nowMs: NOW_MS,
        }),
      },
      {
        label: 'live dashboard htmlSha256 disagrees with dashboardReleaseDigest',
        snap: computeLifecycleView({
          row: makeRow('recovery_required'),
          envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
          observedCore: makeObservedCore('intermediate_mismatch'),
          liveApiDigest: OLD_API_DIG,
          observation: makeObs({
            live: { dashboard: { status: 'verified', htmlSha256: OLD_DASH_DIG, dashboardReleaseDigest: NEW_DASH_DIG } },
          }),
          nowMs: NOW_MS,
        }),
      },
      {
        label: 'live dashboard status=unknown',
        snap: computeLifecycleView({
          row: makeRow('recovery_required'),
          envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
          observedCore: makeObservedCore('intermediate_mismatch'),
          liveApiDigest: OLD_API_DIG,
          observation: makeObs({ live: { dashboard: { status: 'unknown', reason: 'fetch_failed' } } }),
          nowMs: NOW_MS,
        }),
      },
      {
        label: 'unrecognized API digest',
        snap: computeLifecycleView({
          row: makeRow('recovery_required'),
          envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
          observedCore: makeObservedCore('intermediate_mismatch'),
          liveApiDigest: OTHER_DIG,
          observation: makeObs(),
          nowMs: NOW_MS,
        }),
      },
    ];
    for (const c of unknownCases) {
      assert.equal(c.snap.view, 'recovery_unknown', `Expected recovery_unknown for: ${c.label}`);
      assert.equal(c.snap.action, 'check_again', `Expected check_again for: ${c.label}`);
    }
    seen.add('recovery_unknown');
  }

  // 12. succeeded (journal succeeded + Core aligned; if Core still mismatched -> recovery_unknown)
  {
    const s = computeLifecycleView({
      row: makeRow('succeeded'),
      envelope: makeEnvelope({ hasReceipt: true, receiptOutcome: 'succeeded' }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: NEW_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'succeeded');
    assert.equal(s.action, null);
    seen.add(s.view);

    const mismatched = computeLifecycleView({
      row: makeRow('succeeded'),
      envelope: makeEnvelope({ hasReceipt: true, receiptOutcome: 'succeeded' }),
      observedCore: makeObservedCore('intermediate_mismatch'),
      liveApiDigest: NEW_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(mismatched.view, 'recovery_unknown');
  }

  // 13. failed_unchanged (journal failed + Core aligned)
  {
    const s = computeLifecycleView({
      row: makeRow('failed'),
      envelope: makeEnvelope({ hasReceipt: true, receiptOutcome: 'failed' }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'failed_unchanged');
    assert.equal(s.action, 'try_again');
    seen.add(s.view);
  }

  // 14. closed (journal compensated + Core aligned)
  {
    const s = computeLifecycleView({
      row: makeRow('compensated'),
      envelope: makeEnvelope(),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'closed');
    assert.equal(s.action, null);
    seen.add(s.view);
  }

  // 15. cancelled (journal cancelled + Core aligned)
  {
    const s = computeLifecycleView({
      row: makeRow('cancelled'),
      envelope: makeEnvelope({ hasClaim: false }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'cancelled');
    assert.equal(s.action, null);
    seen.add(s.view);
  }

  // Verify ALL 15 canonical views were exercised and actionForView is total
  assert.equal(seen.size, 15, `Expected all 15 LifecycleView values, got ${seen.size}: ${[...seen].join(', ')}`);
  for (const v of seen) {
    assert.notEqual(actionForView(v), undefined);
  }

  // Running observation on an expired lease keeps running/finishing (never falsely declares recovery)
  {
    const stillRunning = computeLifecycleView({
      row: makeRow('locked_executing'),
      envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: makeObs({ execution: 'running', chainStatus: 'running' }),
      nowMs: NOW_MS,
    });
    assert.equal(stillRunning.view, 'running');

    const stillFinishing = computeLifecycleView({
      row: makeRow('verifying'),
      envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: makeObs({ execution: 'running', chainStatus: 'running' }),
      nowMs: NOW_MS,
    });
    assert.equal(stillFinishing.view, 'finishing');
  }
});
