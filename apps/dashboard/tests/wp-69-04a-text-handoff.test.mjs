import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createMfeHostBridge, MFE_TEXT_HANDOFF_MAX_CHARS } from '../src/utils/mfe-host-bridge.ts';

const MOCK_DESCRIPTOR = {
  slug: 'sample-app',
  name: 'Sample App',
  observedVersion: '1.0.0',
  observedDigest: 'a'.repeat(64),
  revocationEpoch: 1,
  entryUrl: 'https://api.example.com/v1/public/apps/sample-app/_mfe/remoteEntry.js?v=1',
  integritySha256: 'b'.repeat(64),
  contractVersion: '1.0.0',
};

test('WP-69-04A: consumeInitialTextHandoff delivers plain Markdown once, enforces size cap, and returns null after abort or consumption', () => {
  const ac = new AbortController();
  let dirtyState = false;

  const bridge = createMfeHostBridge({
    descriptor: MOCK_DESCRIPTOR,
    subPath: '/items/new',
    locale: 'vi',
    signal: ac.signal,
    user: { id: 'u1', role: 'owner', permissions: ['sample-app.items.write'] },
    navigateImpl: () => {},
    requestAppGatewayImpl: async () => ({}),
    initialTextHandoff: { text: '# Tiêu đề\n\nNội dung thử nghiệm.', maxChars: 2000 },
    onUnsavedChangesChange: (d) => {
      dirtyState = d;
    },
    onLifecycleRevoked: () => {},
  });

  // First call returns frozen one-shot Markdown handoff
  const first = bridge.consumeInitialTextHandoff?.();
  assert.deepEqual(first, {
    format: 'markdown',
    text: '# Tiêu đề\n\nNội dung thử nghiệm.',
    source: 'workspace-chat',
  });
  assert.equal(Object.isFrozen(first), true);

  // Second call returns null (one-shot only)
  assert.equal(bridge.consumeInitialTextHandoff?.(), null);

  // Cross-remount one-time delivery (F4): a second bridge with the same handoffId returns null
  const hid = 'handoff_remount_test_1';
  const bridgeA = createMfeHostBridge({
    descriptor: MOCK_DESCRIPTOR,
    subPath: '/items/new',
    locale: 'en',
    signal: ac.signal,
    user: { id: 'u1', role: 'owner', permissions: ['sample-app.items.write'] },
    navigateImpl: () => {},
    requestAppGatewayImpl: async () => ({}),
    initialTextHandoff: { handoffId: hid, text: '# Once only', maxChars: 2000 },
    onLifecycleRevoked: () => {},
  });
  assert.equal(bridgeA.consumeInitialTextHandoff?.()?.text, '# Once only');
  const bridgeB = createMfeHostBridge({
    descriptor: MOCK_DESCRIPTOR,
    subPath: '/items/new',
    locale: 'en',
    signal: ac.signal,
    user: { id: 'u1', role: 'owner', permissions: ['sample-app.items.write'] },
    navigateImpl: () => {},
    requestAppGatewayImpl: async () => ({}),
    initialTextHandoff: { handoffId: hid, text: '# Once only', maxChars: 2000 },
    onLifecycleRevoked: () => {},
  });
  assert.equal(bridgeB.consumeInitialTextHandoff?.(), null);

  // reportUnsavedChanges forwards boolean state until signal is aborted
  bridge.reportUnsavedChanges?.(true);
  assert.equal(dirtyState, true);
  bridge.reportUnsavedChanges?.(false);
  assert.equal(dirtyState, false);

  ac.abort();
  bridge.reportUnsavedChanges?.(true);
  assert.equal(dirtyState, false);
});

test('WP-69-04A: oversized handoff text is strictly bounded to maxChars / MFE_TEXT_HANDOFF_MAX_CHARS and older Apps work without handoff', () => {
  const ac = new AbortController();
  const huge = 'x'.repeat(MFE_TEXT_HANDOFF_MAX_CHARS + 5000);
  const bridge = createMfeHostBridge({
    descriptor: MOCK_DESCRIPTOR,
    subPath: '/items/new',
    locale: 'en',
    signal: ac.signal,
    user: { id: 'u1', role: 'owner', permissions: [] },
    navigateImpl: () => {},
    requestAppGatewayImpl: async () => ({}),
    initialTextHandoff: { text: huge },
    onLifecycleRevoked: () => {},
  });

  const got = bridge.consumeInitialTextHandoff?.();
  assert.ok(got);
  assert.equal(got.text.length, MFE_TEXT_HANDOFF_MAX_CHARS);

  // Backward compatibility: no initialTextHandoff -> returns null
  const legacyBridge = createMfeHostBridge({
    descriptor: MOCK_DESCRIPTOR,
    subPath: '',
    locale: 'en',
    signal: ac.signal,
    user: { id: 'u1', role: 'owner', permissions: [] },
    navigateImpl: () => {},
    requestAppGatewayImpl: async () => ({}),
    onLifecycleRevoked: () => {},
  });
  assert.equal(legacyBridge.consumeInitialTextHandoff?.(), null);
});

test('WP-69-04A: Core Workspace source remains generic (zero hardcoded ai-content slug or article logic)', () => {
  const wsPage = fs.readFileSync(new URL('../src/pages/workspace/WorkspacePage.tsx', import.meta.url), 'utf8');
  const wsPane = fs.readFileSync(new URL('../src/pages/workspace/WorkspaceAppPane.tsx', import.meta.url), 'utf8');
  assert.equal(/ai-content/i.test(wsPage), false, 'WorkspacePage.tsx must not hardcode ai-content');
  assert.equal(/ai-content/i.test(wsPane), false, 'WorkspaceAppPane.tsx must not hardcode ai-content');
});
