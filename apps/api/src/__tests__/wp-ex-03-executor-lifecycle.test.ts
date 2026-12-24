import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MIN_EXECUTOR_VERSION_FOR_AI_BINDING,
  deriveMinExecutorVersion,
  evaluateExecutorPrerequisite,
} from '../foundation/executor-prerequisite';

/**
 * Pinned legacy `webbios-executor@0.1.0-rc.7` `/v1/health` fixture
 * (reports hardcoded `version: "0.1.0-rc.2"` per `IV-FIN-02` and has no `capabilities` array).
 */
const PINNED_LEGACY_RC7_HEALTH = Object.freeze({
  ok: true,
  version: '0.1.0-rc.2',
  oauthVaultBound: true,
  workflowBound: true,
});

test('[WP-EX-03] Non-circular legacy migration: pinned Executor 0.1.0-rc.7 can install transitional Core update without requiring new Executor first', () => {
  const minForCore = deriveMinExecutorVersion({ operationType: 'core_update' });
  assert.equal(minForCore, null, 'Standard Core update must not require a newer Executor');

  const res = evaluateExecutorPrerequisite({
    instanceId: 'inst_legacy_pilot',
    minRequiredVersion: minForCore,
    executorHealth: PINNED_LEGACY_RC7_HEALTH,
    platformBootstrapOrigin: 'https://api.webbios.dev',
    adminReturnOrigin: 'https://admin.demo.example',
  });

  assert.equal(res.required, false);
  assert.equal(res.mode, 'compatible');
  assert.equal(res.supportsSelfUpdate, false);
});

test('[WP-EX-03] Legacy Executor 0.1.0-rc.7 attempting ai-services (resources.ai) triggers one-time customer-initiated UI OAuth bootstrap with zero tokens', () => {
  const minForAi = deriveMinExecutorVersion({
    operationType: 'install',
    manifestRequiresAiBinding: true,
  });
  assert.equal(minForAi, MIN_EXECUTOR_VERSION_FOR_AI_BINDING);

  const res = evaluateExecutorPrerequisite({
    instanceId: 'inst_legacy_pilot',
    minRequiredVersion: minForAi,
    executorHealth: PINNED_LEGACY_RC7_HEALTH,
    platformBootstrapOrigin: 'https://api.webbios.dev',
    adminReturnOrigin: 'https://admin.demo.example',
  });

  assert.equal(res.required, true);
  assert.equal(res.mode, 'legacy_oauth_bootstrap');
  assert.ok(res.bootstrapUrl?.startsWith('https://api.webbios.dev/v1/onboarding/executor-upgrade/start?'));
  assert.ok(!res.bootstrapUrl?.includes('token='), 'Bootstrap URL must never carry credentials');
});

test('[WP-EX-03] Upgraded Executor 0.2.0-rc.1 satisfies ai-services immediately and triggers zero-OAuth self_update for future 0.2.0-rc.2 prerequisites', () => {
  const upgradedHealth = {
    ok: true,
    version: '0.2.0-rc.1',
    capabilities: ['resources.ai', 'executor_self_update'],
    oauthVaultBound: true,
    workflowBound: true,
  };

  // 1. ai-services (requires 0.2.0-rc.1) -> compatible immediately
  const aiRes = evaluateExecutorPrerequisite({
    instanceId: 'inst_modern',
    minRequiredVersion: '0.2.0-rc.1',
    executorHealth: upgradedHealth,
  });
  assert.equal(aiRes.required, false);
  assert.equal(aiRes.mode, 'compatible');

  // 2. Future app requiring 0.2.0-rc.2 -> seamless self_update (zero OAuth popup!)
  const futureRes = evaluateExecutorPrerequisite({
    instanceId: 'inst_modern',
    minRequiredVersion: '0.2.0-rc.2',
    executorHealth: upgradedHealth,
  });
  assert.equal(futureRes.required, true);
  assert.equal(futureRes.mode, 'self_update');
  assert.equal(futureRes.bootstrapUrl, undefined);
});

test('[WP-EX-03] Unreachable Executor fails closed and rejects unsafe non-HTTPS bootstrap origins', () => {
  const unreachable = evaluateExecutorPrerequisite({
    instanceId: 'inst_down',
    minRequiredVersion: '0.2.0-rc.1',
    executorHealth: null,
  });
  assert.equal(unreachable.required, true);
  assert.equal(unreachable.mode, 'unreachable');

  const unsafeOrigin = evaluateExecutorPrerequisite({
    instanceId: 'inst_legacy',
    minRequiredVersion: '0.2.0-rc.1',
    executorHealth: PINNED_LEGACY_RC7_HEALTH,
    platformBootstrapOrigin: 'http://evil.example',
    adminReturnOrigin: 'https://admin.demo.example',
  });
  assert.equal(unsafeOrigin.mode, 'legacy_oauth_bootstrap');
  assert.equal(unsafeOrigin.bootstrapUrl, undefined, 'Non-HTTPS bootstrap origin must be rejected');
});
