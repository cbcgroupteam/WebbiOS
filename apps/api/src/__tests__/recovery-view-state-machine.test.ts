import assert from 'node:assert/strict';
import test from 'node:test';
import {
  actionForView,
  computeLifecycleView,
  resolveRecoveryOperation,
  type LifecycleView,
  type ServerExecutorObservation,
} from '../foundation/recovery-engine';
import {
  fenceInterruptedOperationToRecovery,
  type JournalOperationState,
  type ObservedCoreRuntimeRecord,
  type OperationJournalEnvelope,
  type OperationJournalRow,
} from '../foundation/registry-repo';
import { DatabaseSync } from 'node:sqlite';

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

/** Uses ONLY real stored JournalOperationState values written by registry-repo.ts */
function makeRow(state: JournalOperationState, overrides: Partial<OperationJournalRow> = {}): OperationJournalRow {
  return {
    op_id: 'op_state_test_01',
    instance_lock_key: 'inst_test:global',
    operation_type: 'core_update',
    target_slug: 'webbios-core',
    plan_hash: PLAN_HASH,
    state,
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
  hasReconciliation?: boolean;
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
      expectedPrevOverlayConfigVersion: 1,
      expectedPrevOverlayDigest: 'f'.repeat(64),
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
    reconciliation: overrides.hasReconciliation
      ? {
          reconciledAt: PAST_ISO,
          reconciledBySub: 'u_owner',
          reconciledBySid: 'sid_owner',
          resolutionNote: 'Closed cleanly',
        }
      : null,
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
    lastCompletedStep: 'cf-create-worker-deployment',
    uncertainStep: null,
    stepNumber: 2,
    totalSteps: 3,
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

test('computeLifecycleView maps all 15 canonical LifecycleView states using ONLY real stored JournalOperationState values', () => {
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

  // 3. not_started (planned or approved with expired plan)
  for (const st of ['planned', 'approved'] as const) {
    const s = computeLifecycleView({
      row: makeRow(st),
      envelope: makeEnvelope({ hasClaim: false, expiresAt: PAST_ISO }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'not_started');
    assert.equal(s.action, 'try_again');
    seen.add(s.view);
  }

  // 4. running (locked_executing with valid lease)
  {
    const s = computeLifecycleView({
      row: makeRow('locked_executing'),
      envelope: makeEnvelope({ leaseExpiresAt: FUTURE_ISO }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: makeObs({ execution: 'running', stepNumber: 1, totalSteps: 3 }),
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'running');
    assert.equal(s.action, null);
    assert.equal(s.progress?.stepNumber, 1);
    assert.equal(s.progress?.totalSteps, 3);
    seen.add(s.view);
  }

  // 5. finishing (verifying with valid lease)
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

  // 6. not_responding (locked_executing or verifying with expired lease and no observation)
  for (const st of ['locked_executing', 'verifying'] as const) {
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
    assert.equal(s.liveDashboard?.version, '1.1.0-rc.12');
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
    assert.equal(s.liveDashboard?.version, '1.1.0-rc.13');
    seen.add(s.view);
  }

  // 9. recovery_mixed (stopped + API=new & Dash=old, or API=old & Dash=new) + Finding 12 liveDashboard.version populated
  for (const [apiDig, dashDig, expectedDashVer] of [
    [NEW_API_DIG, OLD_DASH_DIG, '1.1.0-rc.12'],
    [OLD_API_DIG, NEW_DASH_DIG, '1.1.0-rc.13'],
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
    assert.equal(s.liveDashboard?.version, expectedDashVer);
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

  // 11. recovery_unknown (including Finding 7: claimId === null on a claimed op MUST be recovery_unknown!)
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
        label: 'observation execution=unknown without expired-root proof',
        snap: computeLifecycleView({
          row: makeRow('recovery_required'),
          envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
          observedCore: makeObservedCore('intermediate_mismatch'),
          liveApiDigest: OLD_API_DIG,
          observation: makeObs({ execution: 'unknown', chainStatus: 'provider_error', ledgerRunMatched: false }),
          nowMs: NOW_MS,
        }),
      },
      {
        label: 'Finding 7: missing claimId (null) on claimed Core op',
        snap: computeLifecycleView({
          row: makeRow('recovery_required'),
          envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
          observedCore: makeObservedCore('intermediate_mismatch'),
          liveApiDigest: NEW_API_DIG,
          observation: makeObs({ claimId: null }),
          nowMs: NOW_MS,
        }),
      },
      {
        label: 'Finding 7: missing claimId (null) on claimed App op',
        snap: computeLifecycleView({
          row: makeRow('recovery_required', { operation_type: 'install', target_slug: 'crm' }),
          envelope: makeEnvelope({ artifactType: 'app', operationType: 'install', leaseExpiresAt: PAST_ISO }),
          observedCore: makeObservedCore('aligned'),
          liveApiDigest: OLD_API_DIG,
          observation: makeObs({ claimId: null }),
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

  // 12. succeeded (and Finding 12: transitions to idle + update when releaseCheck.status === 'available')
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

    const nextAvailable = computeLifecycleView({
      row: makeRow('succeeded'),
      envelope: makeEnvelope({ hasReceipt: true, receiptOutcome: 'succeeded' }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: NEW_API_DIG,
      observation: null,
      nowMs: NOW_MS,
      releaseCheck: { status: 'available', checkedAt: '2026-12-27T01:00:00.000Z' },
    });
    assert.equal(nextAvailable.view, 'idle');
    assert.equal(nextAvailable.action, 'update');
  }

  // 13. failed_unchanged (failed receipt with sideEffectsStarted=false)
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

  // 14. closed (failed with reconciliation or compensated after claim)
  {
    const s = computeLifecycleView({
      row: makeRow('failed'),
      envelope: makeEnvelope({ hasReconciliation: true }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'closed');
    assert.equal(s.action, null);
    seen.add(s.view);
  }

  // 15. cancelled (Finding 10: real code stores cancelled plan as failed without claim, receipt, or reconciliation)
  {
    const s = computeLifecycleView({
      row: makeRow('failed'),
      envelope: makeEnvelope({ hasClaim: false, hasReceipt: false, hasReconciliation: false }),
      observedCore: makeObservedCore('aligned'),
      liveApiDigest: OLD_API_DIG,
      observation: null,
      nowMs: NOW_MS,
    });
    assert.equal(s.view, 'cancelled');
    assert.equal(s.action, null);
    seen.add(s.view);
  }

  // Finding 4: root_absent_or_expired + ledgerRunMatched=true + expired lease -> treated as stopped!
  {
    const expiredRootStopped = computeLifecycleView({
      row: makeRow('locked_executing'),
      envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
      observedCore: makeObservedCore('intermediate_mismatch'),
      liveApiDigest: OLD_API_DIG,
      observation: makeObs({
        execution: 'unknown',
        chainStatus: 'root_absent_or_expired',
        ledgerRunMatched: true,
      }),
      nowMs: NOW_MS,
    });
    assert.equal(expiredRootStopped.view, 'recovery_old');

    // Without ledgerRunMatched -> MUST stay recovery_unknown
    const noLedger = computeLifecycleView({
      row: makeRow('locked_executing'),
      envelope: makeEnvelope({ leaseExpiresAt: PAST_ISO }),
      observedCore: makeObservedCore('intermediate_mismatch'),
      liveApiDigest: OLD_API_DIG,
      observation: makeObs({
        execution: 'unknown',
        chainStatus: 'root_absent_or_expired',
        ledgerRunMatched: false,
      }),
      nowMs: NOW_MS,
    });
    assert.equal(noLedger.view, 'recovery_unknown');
  }

  assert.equal(seen.size, 15, `Expected all 15 LifecycleView values, got ${seen.size}: ${[...seen].join(', ')}`);
  for (const v of seen) {
    assert.notEqual(actionForView(v), undefined);
  }
});

test('Protection 6: fenceInterruptedOperationToRecovery SQL WHERE lease guard rejects concurrent heartbeat extension', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE wb_operation_journal (
      op_id TEXT PRIMARY KEY,
      instance_lock_key TEXT NOT NULL,
      operation_type TEXT NOT NULL,
      target_slug TEXT NOT NULL,
      plan_hash TEXT NOT NULL,
      state TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE wb_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      group_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE wb_audit_logs (
      id TEXT PRIMARY KEY,
      actor_type TEXT,
      actor_id TEXT,
      action TEXT,
      resource_type TEXT,
      resource_id TEXT,
      detail_json TEXT,
      created_at TEXT
    );
  `);

  const opId = 'op_fence_sql_race_01';
  const makeRealEnv = (leaseIso: string) => ({
    ...makeEnvelope({ leaseExpiresAt: leaseIso }),
    envelopeVersion: '1.0.0',
  });
  const expiredEnv = makeRealEnv(PAST_ISO);
  sqlite
    .prepare(
      `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
       VALUES (?, 'inst_test:global', 'core_update', 'webbios-core', ?, 'locked_executing', ?, ?, ?)`
    )
    .run(opId, PLAN_HASH, JSON.stringify(expiredEnv), PAST_ISO, PAST_ISO);

  // Wrap SQLite as D1Database: right after SELECT reads expired lease, simulate a concurrent heartbeat extending leaseExpiresAt into the future!
  let heartbeatInjected = false;
  const makeStmt = (sql: string, bound: unknown[] = []) => ({
    bind: (...args: unknown[]) => makeStmt(sql, args),
    async first() {
      const row = sqlite.prepare(sql).get(...(bound as any[]));
      if (!heartbeatInjected && sql.includes('FROM wb_operation_journal') && sql.includes('WHERE op_id =')) {
        heartbeatInjected = true;
        const extendedEnv = makeRealEnv(FUTURE_ISO);
        // Keep updated_at identical to isolate the SQL WHERE leaseExpiresAt <= ? guard specifically!
        sqlite
          .prepare(`UPDATE wb_operation_journal SET steps_json = ? WHERE op_id = ?`)
          .run(JSON.stringify(extendedEnv), opId);
      }
      return row ?? null;
    },
    async all() {
      return { results: sqlite.prepare(sql).all(...(bound as any[])) };
    },
    async run() {
      const r = sqlite.prepare(sql).run(...(bound as any[]));
      return { success: true, meta: { changes: Number(r.changes) } };
    },
    _execSync() {
      const r = sqlite.prepare(sql).run(...(bound as any[]));
      return { success: true, meta: { changes: Number(r.changes) } };
    },
  });
  const db = {
    prepare: (sql: string) => makeStmt(sql),
    async batch(stmts: any[]) {
      return stmts.map((s) => s._execSync());
    },
    async exec(sql: string) {
      sqlite.exec(sql);
    },
  } as unknown as D1Database;

  const res = await fenceInterruptedOperationToRecovery(db, {
    opId,
    expectedInstanceId: 'inst_test',
    expectedPlanHash: PLAN_HASH,
    expectedClaimId: 'cl_state_01',
    actorSub: 'u_owner',
    actorSid: 'sid_owner',
    resolutionNote: 'Testing SQL WHERE lease guard against concurrent heartbeat.',
    confirmPhysicalAmbiguity: true,
    nowIso: '2026-12-27T01:00:00.000Z',
  });
  assert.equal(res.ok, false, 'SQL WHERE lease guard MUST reject fence when concurrent heartbeat extended lease');
  const finalRow = sqlite.prepare(`SELECT state FROM wb_operation_journal WHERE op_id = ?`).get(opId) as { state: string };
  assert.equal(finalRow.state, 'locked_executing');
});

function createResolveTestSqlite() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE wb_operation_journal (
      op_id TEXT PRIMARY KEY,
      instance_lock_key TEXT NOT NULL,
      operation_type TEXT NOT NULL,
      target_slug TEXT NOT NULL,
      plan_hash TEXT NOT NULL,
      state TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE wb_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      group_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE wb_local_installations (
      slug TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE wb_provisioned_hosts (
      slug TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      revoked_at TEXT
    );
  `);
  return sqlite;
}

function wrapSqliteAsD1(sqlite: DatabaseSync, onBeforeBatch?: () => void): D1Database {
  const makeStmt = (sql: string, bound: unknown[] = []) => ({
    bind: (...args: unknown[]) => makeStmt(sql, args),
    async first() {
      return sqlite.prepare(sql).get(...(bound as any[])) ?? null;
    },
    async all() {
      return { results: sqlite.prepare(sql).all(...(bound as any[])) };
    },
    async run() {
      const r = sqlite.prepare(sql).run(...(bound as any[]));
      return { success: true, meta: { changes: Number(r.changes) } };
    },
    _execSync() {
      const r = sqlite.prepare(sql).run(...(bound as any[]));
      return { success: true, meta: { changes: Number(r.changes) } };
    },
  });
  return {
    prepare: (sql: string) => makeStmt(sql),
    async batch(stmts: any[]) {
      if (onBeforeBatch) onBeforeBatch();
      return stmts.map((s) => s._execSync());
    },
    async exec(sql: string) {
      sqlite.exec(sql);
    },
  } as unknown as D1Database;
}

test('C4-1: close_failed_app EXISTS guards leave wb_local_installations and wb_provisioned_hosts untouched on concurrent modification', async () => {
  const sqlite = createResolveTestSqlite();
  const opId = 'op_c4_app_race_01';
  const appEnv = {
    ...makeEnvelope({ artifactType: 'app', operationType: 'install', leaseExpiresAt: PAST_ISO }),
    envelopeVersion: '1.0.0',
  };
  sqlite
    .prepare(
      `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
       VALUES (?, 'inst_test:global', 'install', 'crm', ?, 'recovery_required', ?, ?, ?)`
    )
    .run(opId, PLAN_HASH, JSON.stringify(appEnv), PAST_ISO, PAST_ISO);
  sqlite
    .prepare(`INSERT INTO wb_local_installations (slug, status, updated_at) VALUES ('crm', 'recovery_required', ?)`)
    .run(PAST_ISO);
  sqlite
    .prepare(`INSERT INTO wb_provisioned_hosts (slug, status, revoked_at) VALUES ('crm', 'provisioned', NULL)`)
    .run();

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        success: true,
        schemaVersion: '1.0.0',
        opId,
        planHash: PLAN_HASH,
        execution: 'stopped',
        chainStatus: 'errored',
        claimId: 'cl_state_01',
        checkedAt: '2026-12-27T01:00:00.000Z',
        lastCompletedStep: null,
        uncertainStep: null,
        live: { dashboard: { status: 'unknown' } },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    )) as typeof fetch;

  try {
    // Inject a concurrent updated_at bump right before db.batch() runs!
    const db = wrapSqliteAsD1(sqlite, () => {
      sqlite
        .prepare(`UPDATE wb_operation_journal SET updated_at = '2026-12-27T01:05:00.000Z' WHERE op_id = ?`)
        .run(opId);
    });
    const res = await resolveRecoveryOperation(db, {
      CORE_INSTANCE_ID: 'inst_test',
      CORE_API_RELEASE_DIGEST: OLD_API_DIG,
      EXECUTOR_DISPATCH_URL: 'https://executor.example.invalid/v1/dispatch/approved',
      EXECUTOR_DISPATCH_TOKEN: 'tok_test',
    } as any, {
      instanceId: 'inst_test',
      opId,
      expectedPlanHash: PLAN_HASH,
      expectedView: 'recovery_app',
      action: 'close_failed_app',
      actorSub: 'u_owner',
      actorSid: 'sid_owner',
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, 'CONCURRENT_RECOVERY_MODIFICATION');
    const instRow = sqlite.prepare(`SELECT status FROM wb_local_installations WHERE slug = 'crm'`).get() as { status: string };
    const hostRow = sqlite.prepare(`SELECT status FROM wb_provisioned_hosts WHERE slug = 'crm'`).get() as { status: string };
    assert.equal(instRow.status, 'recovery_required', 'C4-1: wb_local_installations MUST remain untouched on concurrent modification');
    assert.equal(hostRow.status, 'provisioned', 'C4-1: wb_provisioned_hosts MUST remain untouched on concurrent modification');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('C4-2 & C4-3: resolveRecoveryOperation enforces ANOTHER_OPERATION_ACTIVE and SOURCE_NOT_LATEST_CORE_OP', async () => {
  const origFetch = globalThis.fetch;
  const mockStoppedOldFetch = (opId: string) =>
    (async () =>
      new Response(
        JSON.stringify({
          success: true,
          schemaVersion: '1.0.0',
          opId,
          planHash: PLAN_HASH,
          execution: 'stopped',
          chainStatus: 'errored',
          claimId: 'cl_state_01',
          checkedAt: '2026-12-27T01:00:00.000Z',
          lastCompletedStep: null,
          uncertainStep: null,
          live: {
            dashboard: {
              status: 'verified',
              htmlSha256: OLD_DASH_DIG,
              dashboardReleaseDigest: OLD_DASH_DIG,
              configVersion: 1,
              overlayDigest: 'f'.repeat(64),
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

  // C4-2: Another active operation blocks Core recovery resolve (409 ANOTHER_OPERATION_ACTIVE)
  {
    const sqlite = createResolveTestSqlite();
    const opMain = 'op_c4_main_01';
    const opOther = 'op_c4_other_active_02';
    const coreEnv = {
      ...makeEnvelope({ artifactType: 'core', operationType: 'core_update', leaseExpiresAt: PAST_ISO }),
      envelopeVersion: '1.0.0',
    };
    const appEnv = {
      ...makeEnvelope({ artifactType: 'app', operationType: 'install', leaseExpiresAt: FUTURE_ISO }),
      envelopeVersion: '1.0.0',
    };
    sqlite
      .prepare(
        `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
         VALUES (?, 'inst_test:global', 'core_update', 'webbios-core', ?, 'recovery_required', ?, ?, ?)`
      )
      .run(opMain, PLAN_HASH, JSON.stringify(coreEnv), '2026-12-27T00:50:00.000Z', PAST_ISO);
    sqlite
      .prepare(
        `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
         VALUES (?, 'inst_test:global', 'install', 'crm', ?, 'locked_executing', ?, ?, ?)`
      )
      .run(opOther, '2'.repeat(64), JSON.stringify(appEnv), '2026-12-27T00:55:00.000Z', FUTURE_ISO);

    globalThis.fetch = mockStoppedOldFetch(opMain);
    try {
      const res = await resolveRecoveryOperation(wrapSqliteAsD1(sqlite), {
        CORE_INSTANCE_ID: 'inst_test',
        CORE_API_RELEASE_DIGEST: OLD_API_DIG,
        EXECUTOR_DISPATCH_URL: 'https://executor.example.invalid/v1/dispatch/approved',
        EXECUTOR_DISPATCH_TOKEN: 'tok_test',
      } as any, {
        instanceId: 'inst_test',
        opId: opMain,
        expectedPlanHash: PLAN_HASH,
        expectedView: 'recovery_old',
        action: 'close_old',
        actorSub: 'u_owner',
        actorSid: 'sid_owner',
      });
      assert.equal(res.ok, false, 'C4-2: Another active operation MUST block Core recovery resolve');
      if (!res.ok) assert.equal(res.code, 'ANOTHER_OPERATION_ACTIVE');
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // C4-3: Older claimed Core op cannot be resolved when a newer claimed Core op exists (409 SOURCE_NOT_LATEST_CORE_OP)
  {
    const sqlite = createResolveTestSqlite();
    const opOlder = 'op_c4_older_core_01';
    const opNewer = 'op_c4_newer_core_02';
    const olderEnv = {
      ...makeEnvelope({ artifactType: 'core', operationType: 'core_update', leaseExpiresAt: PAST_ISO }),
      envelopeVersion: '1.0.0',
    };
    const newerEnv = {
      ...makeEnvelope({ artifactType: 'core', operationType: 'core_update', leaseExpiresAt: PAST_ISO }),
      envelopeVersion: '1.0.0',
    };
    sqlite
      .prepare(
        `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
         VALUES (?, 'inst_test:global', 'core_update', 'webbios-core', ?, 'recovery_required', ?, ?, ?)`
      )
      .run(opOlder, PLAN_HASH, JSON.stringify(olderEnv), '2026-12-27T00:40:00.000Z', PAST_ISO);
    sqlite
      .prepare(
        `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
         VALUES (?, 'inst_test:global', 'core_update', 'webbios-core', ?, 'recovery_required', ?, ?, ?)`
      )
      .run(opNewer, '3'.repeat(64), JSON.stringify(newerEnv), '2026-12-27T00:50:00.000Z', PAST_ISO);

    globalThis.fetch = mockStoppedOldFetch(opOlder);
    try {
      const res = await resolveRecoveryOperation(wrapSqliteAsD1(sqlite), {
        CORE_INSTANCE_ID: 'inst_test',
        CORE_API_RELEASE_DIGEST: OLD_API_DIG,
        EXECUTOR_DISPATCH_URL: 'https://executor.example.invalid/v1/dispatch/approved',
        EXECUTOR_DISPATCH_TOKEN: 'tok_test',
      } as any, {
        instanceId: 'inst_test',
        opId: opOlder,
        expectedPlanHash: PLAN_HASH,
        expectedView: 'recovery_old',
        action: 'close_old',
        actorSub: 'u_owner',
        actorSid: 'sid_owner',
      });
      assert.equal(res.ok, false, 'C4-3: Older claimed Core op MUST be rejected with SOURCE_NOT_LATEST_CORE_OP');
      if (!res.ok) assert.equal(res.code, 'SOURCE_NOT_LATEST_CORE_OP');
    } finally {
      globalThis.fetch = origFetch;
    }
  }
});
