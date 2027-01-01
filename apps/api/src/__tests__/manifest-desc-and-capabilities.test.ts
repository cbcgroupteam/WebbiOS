import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyWorkspaceActionRisk } from '../routes/admin/workspace';

test('[CAPABILITIES] aiBlocked true or wrong type always fails closed', () => {
  const blockedTrue = classifyWorkspaceActionRisk({
    method: 'POST',
    risk: 'write_low',
    aiBlocked: true,
  });
  assert.equal(blockedTrue.aiBlocked, true);
  assert.equal(blockedTrue.aiExecutionAllowed, false);
  assert.equal(blockedTrue.requiresHumanApproval, true);

  for (const badVal of ['false', 0, {}, [], null]) {
    const blockedWrongType = classifyWorkspaceActionRisk({
      method: 'GET',
      risk: 'read_only',
      aiReadable: true,
      aiBlocked: badVal,
    });
    assert.equal(blockedWrongType.aiBlocked, true, `Expected aiBlocked=true for ${JSON.stringify(badVal)}`);
    assert.equal(blockedWrongType.aiExecutionAllowed, false);
  }

  const allowedRead = classifyWorkspaceActionRisk({
    method: 'GET',
    risk: 'read_only',
    aiReadable: true,
    aiBlocked: false,
  });
  assert.equal(Boolean(allowedRead.aiBlocked), false);
  assert.equal(allowedRead.aiExecutionAllowed, true);
});
