import test from 'node:test';
import assert from 'node:assert/strict';
import { createMfeHostBridge } from '../src/utils/mfe-host-bridge.ts';

const MOCK_DESCRIPTOR = {
  slug: 'ai-content',
  status: 'active',
  observedVersion: '0.1.0',
  observedDigest: 'a'.repeat(64),
  mfe: {
    mode: 'single-bundle-sri',
    entryUrl: 'https://api.example.com/v1/public/apps/ai-content/_mfe/remoteEntry.js',
    integritySha256: 'b'.repeat(64),
    contractVersion: '1.0.0',
  },
};

function makeBridge(overrides = {}) {
  const controller = new AbortController();
  const revokedReasons = [];
  const bridge = createMfeHostBridge({
    descriptor: MOCK_DESCRIPTOR,
    subPath: '',
    locale: 'vi',
    signal: controller.signal,
    user: { id: 'u1', role: 'editor', permissions: ['media:view'] },
    navigateImpl: () => {},
    requestAppGatewayImpl: async () => ({}),
    onLifecycleRevoked: (reason) => revokedReasons.push(reason),
    ...overrides,
  });
  return { bridge, controller, revokedReasons };
}

test('EX-61-UI-01: openMediaPicker returns unavailable when host does not provide picker (backward compatibility)', async () => {
  const { bridge } = makeBridge();
  const res = await bridge.openMediaPicker();
  assert.deepEqual(res, { status: 'unavailable', code: 'MEDIA_PICKER_UNAVAILABLE' });
});

test('EX-61-UI-01: openMediaPicker denies access fail-closed when user lacks media permission', async () => {
  let called = false;
  const { bridge } = makeBridge({
    user: { id: 'u2', role: 'viewer', permissions: ['ai-content.articles.read'] },
    openMediaPickerImpl: async () => {
      called = true;
      return { status: 'cancelled' };
    },
  });
  const res = await bridge.openMediaPicker();
  assert.equal(called, false);
  assert.deepEqual(res, { status: 'denied', code: 'MEDIA_PERMISSION_DENIED' });
});

test('EX-61-UI-01: openMediaPicker returns minimal sanitized metadata for authorized user and blocks private assets by default', async () => {
  const { bridge } = makeBridge({
    openMediaPickerImpl: async () => ({
      status: 'selected',
      items: [
        {
          id: 'm1',
          url: 'https://cdn.example.com/uploads/pump-guide.webp',
          filename: 'pump-guide.webp',
          mimeType: 'image/webp',
          visibility: 'public',
          internalSecret: 'must-not-leak',
        },
        {
          id: 'm2',
          url: 'https://cdn.example.com/private/internal.webp',
          filename: 'internal.webp',
          mimeType: 'image/webp',
          visibility: 'private',
        },
      ],
    }),
  });

  const singleRes = await bridge.openMediaPicker({ multiple: false });
  assert.equal(singleRes.status, 'selected');
  assert.equal(singleRes.items.length, 1);
  assert.deepEqual(singleRes.items[0], {
    id: 'm1',
    url: 'https://cdn.example.com/uploads/pump-guide.webp',
    filename: 'pump-guide.webp',
    mimeType: 'image/webp',
    visibility: 'public',
  });
  assert.equal('internalSecret' in singleRes.items[0], false);

  // Private-only selection blocked fail-closed when allowPrivate is not true
  const { bridge: privBridge } = makeBridge({
    openMediaPickerImpl: async () => ({
      status: 'selected',
      items: [
        {
          id: 'm2',
          url: 'https://cdn.example.com/private/internal.webp',
          filename: 'internal.webp',
          mimeType: 'image/webp',
          visibility: 'private',
        },
      ],
    }),
  });
  const blocked = await privBridge.openMediaPicker({ allowPrivate: false });
  assert.deepEqual(blocked, { status: 'denied', code: 'MEDIA_PRIVATE_ASSET_BLOCKED' });
});

test('EX-61-UI-01: openMediaPicker handles cancellation, mid-pick revocation/abort, and HTTP 403 revocation trap', async () => {
  const { bridge: cancelBridge } = makeBridge({
    openMediaPickerImpl: async () => ({ status: 'cancelled' }),
  });
  assert.deepEqual(await cancelBridge.openMediaPicker(), { status: 'cancelled' });

  const { bridge: abortBridge, controller } = makeBridge({
    openMediaPickerImpl: () => new Promise(() => {}),
  });
  const pending = abortBridge.openMediaPicker();
  controller.abort();
  assert.deepEqual(await pending, { status: 'unavailable', code: 'MFE_SESSION_ABORTED' });

  const { bridge: trapBridge, revokedReasons } = makeBridge({
    openMediaPickerImpl: async () => {
      throw Object.assign(new Error('Forbidden'), { status: 403 });
    },
  });
  const trapRes = await trapBridge.openMediaPicker();
  assert.deepEqual(trapRes, { status: 'denied', code: 'MEDIA_PERMISSION_DENIED' });
  assert.deepEqual(revokedReasons, ['MFE_MEDIA_HTTP_403']);
});
