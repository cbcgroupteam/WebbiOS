import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sha256HexToSri,
  validateMfeRuntimeDescriptor,
} from '../src/utils/security.ts';
import {
  clearMfeGlobalRegistryForTests,
  createMfeHostBridge,
  ensureMfeGlobalRegistry,
  loadSingleBundleMfeScript,
  startMfeLifecycleMonitor,
} from '../src/utils/mfe-host-bridge.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_ROOT = path.resolve(__dirname, '..');

function makeValidDescriptor(shaHex) {
  const sri = sha256HexToSri(shaHex);
  return {
    slug: 'sample-app',
    name: 'Sample App',
    publisher: 'first-party',
    status: 'active',
    observedVersion: '1.0.0',
    observedDigest: crypto.createHash('sha256').update('release-1').digest('hex'),
    inSync: true,
    revocationEpoch: 1,
    instanceId: 'inst_01',
    mfe: {
      mode: 'single-bundle-sri',
      contractVersion: '1.0.0',
      entryAssetPath: 'frontend/remoteEntry.js',
      publicEntryPath: '/_mfe/remoteEntry.js',
      gatewayEntryPath: `/v1/public/apps/sample-app/_mfe/remoteEntry.js?v=${shaHex.slice(0, 12)}`,
      integritySha256: shaHex,
      integritySri: sri,
    },
  };
}

test('validateMfeRuntimeDescriptor accepts valid first-party descriptor and rejects tampered/third-party/escaped descriptors', () => {
  const sha = crypto.createHash('sha256').update('export const ok = 1;').digest('hex');
  const valid = validateMfeRuntimeDescriptor(makeValidDescriptor(sha), {
    appSlug: 'sample-app',
    apiOrigin: 'https://api.example.test',
    expectedInstanceId: 'inst_01',
  });
  assert.equal(valid.ok, true);
  assert.equal(
    valid.resolvedEntryUrl,
    `https://api.example.test/v1/public/apps/sample-app/_mfe/remoteEntry.js?v=${sha.slice(0, 12)}`
  );

  // Reject non-first-party publisher
  const thirdParty = makeValidDescriptor(sha);
  thirdParty.publisher = 'third-party';
  assert.equal(
    validateMfeRuntimeDescriptor(thirdParty, { appSlug: 'sample-app', apiOrigin: 'https://api.example.test' }).ok,
    false
  );

  // Reject mismatched SRI
  const badSri = makeValidDescriptor(sha);
  badSri.mfe.integritySri = 'sha256-AAAA';
  assert.equal(
    validateMfeRuntimeDescriptor(badSri, { appSlug: 'sample-app', apiOrigin: 'https://api.example.test' }).ok,
    false
  );

  // Reject gateway path escape
  const escaped = makeValidDescriptor(sha);
  escaped.mfe.gatewayEntryPath = '/v1/public/apps/other-app/_mfe/remoteEntry.js';
  assert.equal(
    validateMfeRuntimeDescriptor(escaped, { appSlug: 'sample-app', apiOrigin: 'https://api.example.test' }).ok,
    false
  );
});

test('createMfeHostBridge confines navigation, hides credentials, and triggers bounded revocation on 401/403/503', async () => {
  const sha = crypto.createHash('sha256').update('mfe-bytes').digest('hex');
  const descriptor = makeValidDescriptor(sha);
  const navTargets = [];
  const revocations = [];
  const seenReq = [];

  const bridge = createMfeHostBridge({
    descriptor,
    subPath: 'items',
    locale: 'vi',
    navigateImpl: (p) => navTargets.push(p),
    requestAppGatewayImpl: async (slug, relPath, init) => {
      seenReq.push({ slug, relPath, headers: init?.headers });
      if (relPath === '/v2/forbidden') {
        const err = new Error('Forbidden');
        err.status = 403;
        throw err;
      }
      return { ok: true };
    },
    onLifecycleRevoked: (code) => revocations.push(code),
  });

  // Frozen bridge exposes zero token properties
  assert.equal(Object.isFrozen(bridge), true);
  assert.equal('token' in bridge, false);

  // Navigation confined strictly under /apps/sample-app
  bridge.navigate('/apps/sample-app/detail/1');
  bridge.navigate('/settings/security');
  assert.deepEqual(navTargets, ['/apps/sample-app/detail/1', '/apps/sample-app']);

  // Request strips forbidden Authorization & X-WebbiOS-* headers
  await bridge.request('/v2/items', {
    method: 'GET',
    headers: { Authorization: 'Bearer evil', 'X-WebbiOS-Delegation': 'evil', 'X-Trace': 'ok' },
  });
  assert.equal(seenReq[0].slug, 'sample-app');
  assert.equal(seenReq[0].headers.Authorization, undefined);
  assert.equal(seenReq[0].headers['X-WebbiOS-Delegation'], undefined);
  assert.equal(seenReq[0].headers['X-Trace'], 'ok');

  // 403 triggers bounded revocation callback
  await assert.rejects(() => bridge.request('/v2/forbidden'), /Forbidden/);
  assert.deepEqual(revocations, ['MFE_GATEWAY_HTTP_403']);
});

test('loadSingleBundleMfeScript enforces <script type="module" crossorigin="anonymous" integrity="sha256-..."> and consumes registered module', async () => {
  clearMfeGlobalRegistryForTests();
  const sha = crypto.createHash('sha256').update('sample-mfe-code').digest('hex');
  const descriptor = makeValidDescriptor(sha);
  const fakeWin = {};
  const appendedScripts = [];
  const fakeHead = {
    appendChild(node) {
      node.parentNode = fakeHead;
      appendedScripts.push(node);
      // Simulate browser SRI check passing & module evaluating registration
      const reg = ensureMfeGlobalRegistry(fakeWin);
      reg.register('sample-app', sha, {
        contractVersion: '1.0.0',
        mount(container) {
          container.textContent = 'Mounted OK';
        },
      });
      queueMicrotask(() => node.onload?.());
    },
    removeChild(node) {
      node.parentNode = null;
    },
  };
  const fakeDoc = {
    head: fakeHead,
    createElement(tag) {
      return { tagName: tag.toUpperCase(), dataset: {}, parentNode: null };
    },
  };

  const mod = await loadSingleBundleMfeScript({
    descriptor,
    resolvedEntryUrl: `https://api.example.test/v1/public/apps/sample-app/_mfe/remoteEntry.js?v=${sha.slice(0, 12)}`,
    doc: fakeDoc,
    win: fakeWin,
  });

  assert.equal(appendedScripts.length, 1);
  assert.equal(appendedScripts[0].type, 'module');
  assert.equal(appendedScripts[0].crossOrigin, 'anonymous');
  assert.equal(appendedScripts[0].integrity, descriptor.mfe.integritySri);
  assert.equal(mod.contractVersion, '1.0.0');
  const container = { textContent: '' };
  mod.mount(container);
  assert.equal(container.textContent, 'Mounted OK');
});

test('startMfeLifecycleMonitor triggers revocation on digest/status change via visibilitychange and heartbeat', async () => {
  const sha1 = crypto.createHash('sha256').update('v1').digest('hex');
  const d1 = makeValidDescriptor(sha1);
  const d2 = { ...d1, observedDigest: crypto.createHash('sha256').update('v2').digest('hex') };

  let current = d1;
  const revoked = [];
  const listeners = new Map();
  const fakeDoc = {
    visibilityState: 'hidden',
    addEventListener(ev, fn) {
      listeners.set(ev, fn);
    },
    removeEventListener(ev) {
      listeners.delete(ev);
    },
  };

  const handle = startMfeLifecycleMonitor({
    expectedSlug: d1.slug,
    expectedObservedDigest: d1.observedDigest,
    expectedRevocationEpoch: d1.revocationEpoch,
    checkRuntime: async () => current,
    onRevoked: (code) => revoked.push(code),
    intervalMs: 60_000,
    doc: fakeDoc,
  });

  try {
    await handle.triggerCheck();
    assert.equal(revoked.length, 0);

    // Simulate app upgrade changing observedDigest + tab becoming visible
    current = d2;
    fakeDoc.visibilityState = 'visible';
    listeners.get('visibilitychange')?.();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(revoked, ['MFE_RELEASE_OR_STATUS_CHANGED']);
  } finally {
    handle.stop();
  }
});

test('App.tsx removes legacy vertical /orders and /customers placeholder routes while preserving /apps/:appSlug/*', () => {
  const appTsx = fs.readFileSync(path.join(DASHBOARD_ROOT, 'src', 'App.tsx'), 'utf8');
  assert.equal(appTsx.includes('path="/orders"'), false);
  assert.equal(appTsx.includes('path="/customers"'), false);
  assert.equal(appTsx.includes('path="/apps/:appSlug/*"'), true);
});
