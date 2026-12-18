import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  isOperationActivelyPolling,
  isOperationExpiredUnclaimed,
  type LifecycleOperationRecord,
} from '../src/utils/lifecycle-policy';

function makeOp(overrides: Partial<LifecycleOperationRecord>): LifecycleOperationRecord {
  return {
    opId: 'op_test_1',
    operationType: 'install',
    targetSlug: 'catalog',
    targetVersion: '1.0.0-rc.1',
    state: 'approved',
    planHash: 'a'.repeat(64),
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    expiresAt: '2026-12-18T00:15:00.000Z',
    dispatch: { accepted: true, httpStatus: 202 },
    ...overrides,
  };
}

describe('RC-7 Lifecycle Polling & Expiry Guards', () => {
  const nowActive = Date.parse('2026-12-18T00:05:00.000Z');
  const nowExpired = Date.parse('2026-12-18T00:20:00.000Z');

  it('polls accepted unexpired approved, locked_executing, and verifying operations', () => {
    assert.equal(isOperationActivelyPolling(makeOp({ state: 'approved', dispatch: { accepted: true } }), nowActive), true);
    assert.equal(isOperationActivelyPolling(makeOp({ state: 'locked_executing' }), nowActive), true);
    assert.equal(isOperationActivelyPolling(makeOp({ state: 'verifying' }), nowActive), true);
  });

  it('stops polling immediately when approved dispatch was rejected (accepted=false) or expired', () => {
    assert.equal(isOperationActivelyPolling(makeOp({ state: 'approved', dispatch: { accepted: false, httpStatus: 502 } }), nowActive), false);
    assert.equal(isOperationExpiredUnclaimed(makeOp({ state: 'approved' }), nowExpired), true);
    assert.equal(isOperationActivelyPolling(makeOp({ state: 'approved', dispatch: { accepted: true } }), nowExpired), false);
    assert.equal(isOperationActivelyPolling(makeOp({ state: 'recovery_required' }), nowActive), false);
    assert.equal(isOperationActivelyPolling(makeOp({ state: 'failed' }), nowActive), false);
    assert.equal(isOperationActivelyPolling(makeOp({ state: 'succeeded' }), nowActive), false);
  });
});
