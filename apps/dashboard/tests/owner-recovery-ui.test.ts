import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOwnerRecoveryReconcilePayload,
  extractVerifiedStoppedExecutorProof,
  type LifecycleOperationRecord,
} from '../src/utils/lifecycle-policy';

function makeRecoveryOp(overrides: Partial<LifecycleOperationRecord> = {}): LifecycleOperationRecord {
  return {
    opId: 'op_test_recovery_01',
    operationType: 'install',
    targetSlug: 'sample-app',
    targetVersion: '1.0.0-rc.1',
    planHash: 'a'.repeat(64),
    state: 'recovery_required',
    createdAt: '2026-12-26T06:40:00.000Z',
    updatedAt: '2026-12-26T06:43:00.000Z',
    claimedAt: '2026-12-26T06:41:00.000Z',
    dispatch: {
      accepted: true,
      externalRef: 'wf_exec_01',
    },
    receipt: {
      claimId: 'claim_exec_01',
      outcome: 'recovery_required',
      deploymentId: 'dep_01',
      failureCode: 'APP_UNAUTH_PROBE_NOT_DENIED',
      failureMessage: 'T2 custom domain unauthorized probe /v1/probe-unauth returned HTTP 404, expected 401/403',
      readinessCheckedAt: '2026-12-26T06:42:55.000Z',
    },
    ...overrides,
  };
}

test('Owner Recovery UI fails closed when no signed Executor receipt or interruption fence proof exists (checkbox alone is never sufficient)', () => {
  const opNoProof = makeRecoveryOp({ receipt: null, interruptionFence: null });
  const proof = extractVerifiedStoppedExecutorProof(opNoProof);
  assert.equal(proof.available, false);
  if (!proof.available) {
    assert.equal(proof.reason, 'NO_VERIFIED_STOPPED_EXECUTOR_PROOF');
  }
  const built = buildOwnerRecoveryReconcilePayload({
    op: opNoProof,
    resolutionNote: 'Owner checked box without technical proof',
    confirmStopped: true,
  });
  assert.equal(built.ok, false);
  if (!built.ok) assert.equal(built.code, 'NO_VERIFIED_STOPPED_EXECUTOR_PROOF');
});

test('Owner Recovery UI accepts signed Executor recovery receipt and builds strict reconcileOperationRecovery payload', () => {
  const op = makeRecoveryOp();
  const proof = extractVerifiedStoppedExecutorProof(op);
  assert.equal(proof.available, true);
  if (proof.available) {
    assert.equal(proof.source, 'signed_executor_receipt');
    assert.equal(proof.evidence.claimId, 'claim_exec_01');
    assert.equal(proof.evidence.observedStatus, 'errored');
  }

  // Rejects unconfirmed checkbox or short note
  const unconfirmed = buildOwnerRecoveryReconcilePayload({
    op,
    resolutionNote: 'Closing failed rc.1 operation to install rc.2',
    confirmStopped: false,
  });
  assert.equal(unconfirmed.ok, false);

  const shortNote = buildOwnerRecoveryReconcilePayload({
    op,
    resolutionNote: 'short',
    confirmStopped: true,
  });
  assert.equal(shortNote.ok, false);

  // Accepts valid Owner confirmation + technical proof + audit note
  const valid = buildOwnerRecoveryReconcilePayload({
    op,
    resolutionNote: 'Verified T2 probe defect on rc.1; closing operation to install rc.2.',
    confirmStopped: true,
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.payload.resetAppToDisabled, true);
    assert.equal(valid.payload.confirmExternalExecutorStopped, true);
    assert.equal(valid.payload.stoppedExecutorEvidence.claimId, 'claim_exec_01');
    assert.equal(valid.payload.stoppedExecutorEvidence.observedStatus, 'errored');
  }
});

test('Owner Recovery UI accepts server interruptionFence proof and rejects timestamps predating claim', () => {
  const fencedOp = makeRecoveryOp({
    receipt: null,
    interruptionFence: {
      claimId: 'claim_fenced_02',
      fencedAt: '2026-12-26T06:45:00.000Z',
      reason: 'Lease expired while verifying',
    },
  });
  const proof = extractVerifiedStoppedExecutorProof(fencedOp);
  assert.equal(proof.available, true);
  if (proof.available) {
    assert.equal(proof.source, 'interruption_fence');
    assert.equal(proof.evidence.observedStatus, 'terminated');
    assert.equal(proof.evidence.claimId, 'claim_fenced_02');
  }

  const staleTsOp = makeRecoveryOp({
    receipt: null,
    interruptionFence: {
      claimId: 'claim_fenced_02',
      fencedAt: '2026-12-26T06:40:00.000Z', // earlier than claimedAt 06:41:00
      reason: 'Stale timestamp',
    },
  });
  const staleProof = extractVerifiedStoppedExecutorProof(staleTsOp);
  assert.equal(staleProof.available, false);
  if (!staleProof.available) {
    assert.equal(staleProof.reason, 'INVALID_PROOF_TIMESTAMP');
  }
});
