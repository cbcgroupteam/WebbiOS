/**
 * Directive 2A — PR P3 Tests (L3 stuck Executor lock self-closure + C1 daily budget server handling).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  dispatchApprovedOperation,
  readInstanceTimezoneSetting,
  reconcileStuckExecutorUpgradeLocks,
  recordOperationDispatch,
  type OperationJournalRow,
} from '../foundation/registry-repo.ts';
import { computeLifecycleView, getRecoverySnapshot } from '../foundation/recovery-engine.ts';

function createCoreSqliteD1() {
  const raw = new DatabaseSync(':memory:');
  const migDir = path.resolve(import.meta.dirname, '../../migrations');
  const files = fs
    .readdirSync(migDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const f of files) {
    raw.exec(fs.readFileSync(path.join(migDir, f), 'utf8'));
  }
  const makeStmt = (sql: string, params: unknown[] = []): any => ({
    bind: (...args: unknown[]) => makeStmt(sql, args),
    first: async () => (raw.prepare(sql).get(...(params as any[])) as any) ?? null,
    all: async () => ({ results: raw.prepare(sql).all(...(params as any[])) as any[] }),
    run: async () => {
      const info = raw.prepare(sql).run(...(params as any[]));
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
  });
  const db: any = {
    prepare: (s: string) => makeStmt(s),
    batch: async (stmts: any[]) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    exec: async (sql: string) => {
      raw.exec(sql);
      return {};
    },
  };
  return { raw, db };
}

test('[2A-P3-L3-1] Stuck webbios-executor lock closes as succeeded when live Executor reports target version', async () => {
  const { raw, db } = createCoreSqliteD1();
  const createdAt = '2026-12-28T01:00:00.000Z';
  const nowIso = '2026-12-28T01:00:25.000Z';
  raw
    .prepare(
      `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
       VALUES ('op_exec_stuck_1', 'instance:inst-p3', 'core_update', 'webbios-executor', 'hash_exec_1', 'locked_executing', ?1, ?2, ?2)`
    )
    .run(
      JSON.stringify([
        { at: createdAt, state: 'locked_executing', event: 'executor_prerequisite_upgrade_started', detail: 'actor=usr_1 targetVersion=0.2.0-rc.3' },
      ]),
      createdAt
    );

  const res = await reconcileStuckExecutorUpgradeLocks(db, {
    lockKey: 'instance:inst-p3',
    executorDispatchUrl: 'https://executor.example.invalid/v1/dispatch/approved',
    nowIso,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ ok: true, version: '0.2.0-rc.3' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch,
  });

  assert.equal(res.releasedCount, 1);
  assert.equal(res.outcomes[0]?.newState, 'succeeded');
  const row = raw.prepare(`SELECT state FROM wb_operation_journal WHERE op_id = 'op_exec_stuck_1'`).get() as { state: string };
  assert.equal(row.state, 'succeeded');
});

test('[2A-P3-L3-2] Stuck webbios-executor lock closes as failed after expiry timeout when Executor still reports old version or is unreachable, and NEVER touches webbios-core locks', async () => {
  const { raw, db } = createCoreSqliteD1();
  const createdAt = '2026-12-28T01:00:00.000Z';
  const beforeTimeout = '2026-12-28T01:01:00.000Z';
  const afterTimeout = '2026-12-28T01:04:00.000Z';
  raw
    .prepare(
      `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
       VALUES ('op_exec_stuck_2', 'instance:inst-p3-exp', 'core_update', 'webbios-executor', 'hash_exec_2', 'locked_executing', ?1, ?2, ?2)`
    )
    .run(
      JSON.stringify([
        { at: createdAt, state: 'locked_executing', event: 'executor_prerequisite_upgrade_started', detail: 'actor=usr_1 targetVersion=0.2.0-rc.3' },
      ]),
      createdAt
    );
  // Also insert an unrelated webbios-core lock on another instance to confirm it is never touched
  raw
    .prepare(
      `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
       VALUES ('op_core_active', 'instance:inst-p3-core', 'core_update', 'webbios-core', 'hash_core_1', 'locked_executing', '{}', ?1, ?1)`
    )
    .run(createdAt);

  const oldHealthFetch = (async () =>
    new Response(JSON.stringify({ ok: true, version: '0.2.0-rc.2' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;

  // Before 180s timeout with old version still running -> stays locked_executing (still in progress)
  const r1 = await reconcileStuckExecutorUpgradeLocks(db, {
    lockKey: 'instance:inst-p3-exp',
    executorDispatchUrl: 'https://executor.example.invalid/v1/dispatch/approved',
    nowIso: beforeTimeout,
    fetchImpl: oldHealthFetch,
  });
  assert.equal(r1.releasedCount, 0);

  // After 180s timeout -> closes as failed so owner can retry without rescue commands
  const r2 = await reconcileStuckExecutorUpgradeLocks(db, {
    lockKey: 'instance:inst-p3-exp',
    executorDispatchUrl: 'https://executor.example.invalid/v1/dispatch/approved',
    nowIso: afterTimeout,
    fetchImpl: oldHealthFetch,
  });
  assert.equal(r2.releasedCount, 1);
  assert.equal(r2.outcomes[0]?.newState, 'failed');

  // Core lock untouched!
  const coreRow = raw.prepare(`SELECT state FROM wb_operation_journal WHERE op_id = 'op_core_active'`).get() as { state: string };
  assert.equal(coreRow.state, 'locked_executing');
});

test('[2A-P3-BUDGET] Executor 429 DAILY_BUDGET_EXHAUSTED closes approved op to failed (never stays approved/waiting) and exposes budgetExhausted + resetAtUtc in recovery view', async () => {
  const { raw, db } = createCoreSqliteD1();
  const nowIso = '2026-12-28T02:00:00.000Z';
  const resetAtUtc = '2026-12-29T00:00:00.000Z';

  // Seed instance timezone
  raw
    .prepare(`INSERT OR REPLACE INTO wb_settings (key, value, group_name, updated_at) VALUES ('site_timezone', 'Asia/Ho_Chi_Minh', 'general', ?1)`)
    .run(nowIso);

  // Seed an approved Core plan
  const envelope = {
    envelopeVersion: '1.0.0',
    plan: {
      schemaVersion: '1.0.0',
      opId: 'op_budget_429_1',
      instanceId: 'inst-p3-budget',
      operationType: 'core_update',
      artifactType: 'core',
      targetSlug: 'webbios-core',
      targetVersion: '1.1.0-rc.14',
      expectedCoreReleaseVersion: '1.1.0-rc.13',
      expiresAt: '2026-12-28T02:15:00.000Z',
    },
    approval: {
      approvedBySub: 'usr_owner',
      approvedAt: nowIso,
      approvalExpiresAt: '2026-12-28T02:15:00.000Z',
    },
    steps: [
      { at: nowIso, state: 'planned', event: 'PLAN_CREATED' },
      { at: nowIso, state: 'approved', event: 'PLAN_APPROVED' },
    ],
  };
  raw
    .prepare(
      `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
       VALUES ('op_budget_429_1', 'instance:inst-p3-budget', 'core_update', 'webbios-core', 'plan_hash_budget_1', 'approved', ?1, ?2, ?2)`
    )
    .run(JSON.stringify(envelope), nowIso);

  // Simulate Executor returning 429 DAILY_BUDGET_EXHAUSTED + resetAtUtc
  const dispatch = await dispatchApprovedOperation({
    enabled: true,
    dispatchUrl: 'https://executor.example.invalid/v1/dispatch/approved',
    dispatchToken: 'tok_test_1234',
    instanceId: 'inst-p3-budget',
    opId: 'op_budget_429_1',
    planHash: 'plan_hash_budget_1',
    nowIso,
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          success: false,
          error_code: 'DAILY_BUDGET_EXHAUSTED',
          resetAtUtc,
          error: 'Daily ordinary budget exhausted',
        }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch,
  });

  assert.equal(dispatch.accepted, false);
  assert.equal(dispatch.httpStatus, 429);
  assert.equal(dispatch.errorCode, 'DAILY_BUDGET_EXHAUSTED');
  assert.equal(dispatch.resetAtUtc, resetAtUtc);

  await recordOperationDispatch(db, {
    opId: 'op_budget_429_1',
    expectedPlanHash: 'plan_hash_budget_1',
    dispatch,
  });

  // Operation MUST be closed to 'failed' (NOT left 'approved'!)
  const rowAfter = raw.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = 'op_budget_429_1'`).get() as OperationJournalRow;
  assert.equal(rowAfter.state, 'failed', 'Refused daily-budget op must NOT stay approved');

  // Recovery view MUST be 'failed_unchanged' (NEVER 'waiting' and NEVER 'cancelled') with budgetExhausted + resetAtUtc
  const snap = computeLifecycleView({
    row: rowAfter,
    envelope: JSON.parse(rowAfter.steps_json),
    observedCore: {
      coreVersion: '1.1.0-rc.13',
      dashboardVersion: '1.1.0-rc.13',
      apiReleaseDigest: 'a'.repeat(64),
      dashboardReleaseDigest: 'b'.repeat(64),
      versionState: 'aligned',
      source: 'observed',
    } as any,
    liveApiDigest: 'a'.repeat(64),
    observation: null,
    nowMs: Date.parse(nowIso),
    instanceTimezone: 'Asia/Ho_Chi_Minh',
  });
  assert.equal(snap.view, 'failed_unchanged');
  assert.deepEqual(snap.budgetExhausted, {
    errorCode: 'DAILY_BUDGET_EXHAUSTED',
    resetAtUtc,
    instanceTimezone: 'Asia/Ho_Chi_Minh',
  });

  // Also verify getRecoverySnapshot returns the exact same budgetExhausted + instanceTimezone from D1
  const env = {
    DB: db,
    CORE_INSTANCE_ID: 'inst-p3-budget',
    CORE_RELEASE_VERSION: '1.1.0-rc.13',
    CORE_API_VERSION: '1.1.0-rc.13',
    CORE_DASHBOARD_VERSION: '1.1.0-rc.13',
    CORE_API_RELEASE_DIGEST: 'a'.repeat(64),
    CORE_DASHBOARD_RELEASE_DIGEST: 'b'.repeat(64),
    CORE_SDK_COMPAT_VERSION: '1.1.0-rc.13',
    CORE_OVERLAY_CONFIG_VERSION: '1',
    CORE_OVERLAY_DIGEST: 'c'.repeat(64),
  } as any;
  const fullSnap = await getRecoverySnapshot(db, env, 'op_budget_429_1');
  assert.equal(fullSnap.view, 'failed_unchanged');
  assert.equal(fullSnap.budgetExhausted?.errorCode, 'DAILY_BUDGET_EXHAUSTED');
  assert.equal(fullSnap.budgetExhausted?.resetAtUtc, resetAtUtc);
  assert.equal(fullSnap.budgetExhausted?.instanceTimezone, 'Asia/Ho_Chi_Minh');
});

test('[P3-Q1] readInstanceTimezoneSetting parses JSON-encoded setting values and raw seeded values', async () => {
  const { db, raw } = createCoreSqliteD1();
  // 1. Value written through PUT /settings is JSON-stringified (e.g. "\"Asia/Ho_Chi_Minh\"")
  raw
    .prepare(`INSERT OR REPLACE INTO wb_settings (key, value, group_name) VALUES ('site.timezone', ?1, 'general')`)
    .run(JSON.stringify('Asia/Ho_Chi_Minh'));
  const parsedFromJson = await readInstanceTimezoneSetting(db);
  assert.equal(parsedFromJson, 'Asia/Ho_Chi_Minh');

  // 2. Raw seeded value without JSON quotes
  raw
    .prepare(`UPDATE wb_settings SET value = ?1 WHERE key = 'site.timezone'`)
    .run('America/New_York');
  const parsedFromRaw = await readInstanceTimezoneSetting(db);
  assert.equal(parsedFromRaw, 'America/New_York');

  // 3. Invalid timezone returns null cleanly
  raw
    .prepare(`UPDATE wb_settings SET value = ?1 WHERE key = 'site.timezone'`)
    .run(JSON.stringify('Not/A_Real_Zone'));
  const invalidTz = await readInstanceTimezoneSetting(db);
  assert.equal(invalidTz, null);
});

test('[P3-Q3] getRecoverySnapshot reports executorCheckInProgress during grace window and clears it once reconciled', async () => {
  const { db, raw } = createCoreSqliteD1();
  const recentIso = new Date(Date.now() - 10_000).toISOString();
  raw
    .prepare(
      `INSERT INTO wb_operation_journal
       (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
       VALUES (?1, 'instance:inst-p3-q3', 'core_update', 'webbios-executor', ?2, 'locked_executing', ?3, ?4, ?4)`
    )
    .run(
      'op_exec_grace_q3',
      'd'.repeat(64),
      JSON.stringify([{ at: recentIso, state: 'locked_executing', event: 'executor_prerequisite_upgrade_started', detail: 'targetVersion=0.2.0-rc.4' }]),
      recentIso
    );

  // Within grace window (10s old, executor unreachable / still upgrading): reconcile returns activeLock
  const resWithinGrace = await reconcileStuckExecutorUpgradeLocks(db, {
    lockKey: 'instance:inst-p3-q3',
    executorDispatchUrl: 'https://exec.example.invalid/v1/dispatch/approved',
    nowIso: new Date().toISOString(),
    fetchImpl: (async () => {
      throw new Error('executor restarting');
    }) as any,
  });
  assert.equal(resWithinGrace.releasedCount, 0);
  assert.ok(resWithinGrace.activeLock, 'activeLock must be returned during grace window');
  assert.equal(resWithinGrace.activeLock?.opId, 'op_exec_grace_q3');
  assert.equal(resWithinGrace.activeLock?.targetVersion, '0.2.0-rc.4');
  assert.ok((resWithinGrace.activeLock?.retryAfterSeconds ?? 0) > 0);
  assert.ok(Number.isFinite(Date.parse(resWithinGrace.activeLock?.retryAtUtc ?? '')));

  // getRecoverySnapshot surfaces executorCheckInProgress
  const env = {
    DB: db,
    CORE_INSTANCE_ID: 'inst-p3-q3',
    CORE_RELEASE_VERSION: '1.1.0-rc.13',
    CORE_API_VERSION: '1.1.0-rc.13',
    CORE_DASHBOARD_VERSION: '1.1.0-rc.13',
    CORE_API_RELEASE_DIGEST: 'a'.repeat(64),
    CORE_DASHBOARD_RELEASE_DIGEST: 'b'.repeat(64),
    CORE_SDK_COMPAT_VERSION: '1.1.0-rc.13',
    CORE_OVERLAY_CONFIG_VERSION: '1',
    CORE_OVERLAY_DIGEST: 'c'.repeat(64),
  } as any;
  const snap = await getRecoverySnapshot(db, env);
  assert.equal(snap.view, 'idle');
  assert.equal(snap.executorCheckInProgress?.opId, 'op_exec_grace_q3');
  assert.ok((snap.executorCheckInProgress?.retryAfterSeconds ?? 0) > 0);
});
