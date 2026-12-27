import test from 'node:test';
import assert from 'node:assert/strict';
import * as lifecyclePolicy from '../src/utils/lifecycle-policy';
import {
  getLifecycleViewCopy,
  isRecoveryPanelView,
  normalizeLifecycleSnapshot,
} from '../src/utils/recovery-actions';

test('Legacy second recovery flow (buildOwnerRecoveryReconcilePayload) is removed in favor of server-backed RecoveryStatusPanel', () => {
  assert.equal(
    'buildOwnerRecoveryReconcilePayload' in lifecyclePolicy,
    false,
    'buildOwnerRecoveryReconcilePayload must be removed'
  );
  assert.equal(
    'extractVerifiedStoppedExecutorProof' in lifecyclePolicy,
    false,
    'extractVerifiedStoppedExecutorProof must be removed'
  );
});

test('Server recovery_app snapshot normalizes to close_failed_app with plain EN/VI copy', () => {
  const snap = normalizeLifecycleSnapshot({
    schemaVersion: '1.0.0',
    view: 'recovery_app',
    subject: {
      opId: 'op_test_recovery_01',
      operationType: 'update',
      artifactType: 'app',
      targetSlug: 'crm',
      fromVersion: '1.0.0',
      toVersion: '1.1.0',
      planHash: 'a'.repeat(64),
    },
    progress: null,
    releaseCheck: { status: 'up_to_date', checkedAt: null },
    blockedBy: null,
    liveDashboard: null,
    action: 'close_failed_app',
    observation: null,
  });
  assert.equal(snap.view, 'recovery_app');
  assert.equal(snap.action, 'close_failed_app');
  assert.equal(isRecoveryPanelView(snap.view), true);
  const copy = getLifecycleViewCopy(snap, { subjectDisplayName: 'CRM Foundation' });
  assert.match(copy.threeAnswers?.whatHappened.en ?? '', /CRM Foundation/);
});
