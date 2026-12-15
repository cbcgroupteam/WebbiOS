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
  executeBoundedMfeCleanup,
  executeBoundedMfeMount,
  loadSingleBundleMfeScript,
  runWithBoundedAbortTimeout,
  startMfeLifecycleMonitor,
} from '../src/utils/mfe-host-bridge.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_ROOT = path.resolve(__dirname, '..');

function makeValidDescriptor(shaHex, version = '1.0.0', releaseTag = 'release-1') {
  const sri = sha256HexToSri(shaHex);
  return {
    slug: 'sample-app',
    name: 'Sample App',
    publisher: 'first-party',
    status: 'active',
    observedVersion: version,
    observedDigest: crypto.createHash('sha256').update(releaseTag).digest('hex'),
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

  const thirdParty = makeValidDescriptor(sha);
  thirdParty.publisher = 'third-party';
  assert.equal(
    validateMfeRuntimeDescriptor(thirdParty, { appSlug: 'sample-app', apiOrigin: 'https://api.example.test' }).ok,
    false
  );

  const badSri = makeValidDescriptor(sha);
  badSri.mfe.integritySri = 'sha256-AAAA';
  assert.equal(
    validateMfeRuntimeDescriptor(badSri, { appSlug: 'sample-app', apiOrigin: 'https://api.example.test' }).ok,
    false
  );

  const escaped = makeValidDescriptor(sha);
  escaped.mfe.gatewayEntryPath = '/v1/public/apps/other-app/_mfe/remoteEntry.js';
  assert.equal(
    validateMfeRuntimeDescriptor(escaped, { appSlug: 'sample-app', apiOrigin: 'https://api.example.test' }).ok,
    false
  );
});

test('createMfeHostBridge confines navigation, hides credentials, formats VI/EN currency & dates, chains host.signal, and traps 401/403/503', async () => {
  const sha = crypto.createHash('sha256').update('mfe-bytes').digest('hex');
  const descriptor = makeValidDescriptor(sha);
  const navTargets = [];
  const revocations = [];
  const seenReq = [];
  const mountCtrl = new AbortController();

  const bridge = createMfeHostBridge({
    descriptor,
    subPath: 'items',
    locale: 'vi',
    signal: mountCtrl.signal,
    user: { id: 'u_1', role: 'staff', permissions: ['sample-app.items.read'] },
    navigateImpl: (p) => navTargets.push(p),
    requestAppGatewayImpl: async (slug, relPath, init) => {
      seenReq.push({ slug, relPath, headers: init?.headers, aborted: init?.signal?.aborted });
      if (relPath === '/v2/forbidden') {
        const err = new Error('Forbidden');
        err.status = 403;
        throw err;
      }
      return { ok: true };
    },
    onLifecycleRevoked: (code) => revocations.push(code),
  });

  assert.equal(Object.isFrozen(bridge), true);
  assert.equal('token' in bridge, false);
  assert.equal(bridge.locale, 'vi');
  assert.deepEqual(bridge.user.permissions, ['sample-app.items.read']);
  assert.ok(bridge.formatCurrency(150000, 'VND').includes('150'));
  assert.ok(bridge.formatDate('2026-12-15T05:00:00Z').length > 4);

  bridge.navigate('/apps/sample-app/detail/1');
  bridge.navigate('/settings/security');
  assert.deepEqual(navTargets, ['/apps/sample-app/detail/1', '/apps/sample-app']);

  await bridge.request('/v2/items', {
    method: 'GET',
    headers: { Authorization: 'Bearer evil', 'X-WebbiOS-Delegation': 'evil', 'X-Trace': 'ok' },
  });
  assert.equal(seenReq[0].slug, 'sample-app');
  assert.equal(seenReq[0].headers.Authorization, undefined);
  assert.equal(seenReq[0].headers['X-WebbiOS-Delegation'], undefined);
  assert.equal(seenReq[0].headers['X-Trace'], 'ok');

  await assert.rejects(() => bridge.request('/v2/forbidden'), /Forbidden/);
  assert.deepEqual(revocations, ['MFE_GATEWAY_HTTP_403']);

  // Aborting host.signal immediately blocks further requests
  mountCtrl.abort();
  await assert.rejects(() => bridge.request('/v2/items'), /aborted/i);
});

test('loadSingleBundleMfeScript uses non-circular register(slug, mod), caches verified same-release remounts, and loads fresh bytes on version transition', async () => {
  clearMfeGlobalRegistryForTests();
  const shaV1 = crypto.createHash('sha256').update('sample-mfe-v1').digest('hex');
  const shaV2 = crypto.createHash('sha256').update('sample-mfe-v2').digest('hex');
  const d1 = makeValidDescriptor(shaV1, '1.0.0', 'rel-v1');
  const d2 = makeValidDescriptor(shaV2, '1.1.0', 'rel-v2');

  const fakeWin = {};
  const appendedScripts = [];
  const fakeHead = {
    appendChild(node) {
      node.parentNode = fakeHead;
      appendedScripts.push(node);
      const reg = ensureMfeGlobalRegistry(fakeWin);
      const label = node.src.includes(shaV2.slice(0, 12)) ? 'v2' : 'v1';
      // Non-circular registration: bundle calls register(appSlug, mod) without self-hash
      reg.register('sample-app', {
        contractVersion: '1.0.0',
        mount(container) {
          container.textContent = `Mounted ${label}`;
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

  // 1. Initial load of v1
  const modV1 = await loadSingleBundleMfeScript({
    descriptor: d1,
    resolvedEntryUrl: `https://api.example.test${d1.mfe.gatewayEntryPath}`,
    doc: fakeDoc,
    win: fakeWin,
  });
  assert.equal(appendedScripts.length, 1);
  assert.equal(appendedScripts[0].type, 'module');
  assert.equal(appendedScripts[0].crossOrigin, 'anonymous');
  assert.equal(appendedScripts[0].integrity, d1.mfe.integritySri);
  const c1 = { textContent: '' };
  modV1.mount(c1);
  assert.equal(c1.textContent, 'Mounted v1');

  // 2. Same-release remount/reopen uses VERIFIED_MODULE_CACHE without re-appending <script>
  const modV1Again = await loadSingleBundleMfeScript({
    descriptor: d1,
    resolvedEntryUrl: `https://api.example.test${d1.mfe.gatewayEntryPath}`,
    doc: fakeDoc,
    win: fakeWin,
  });
  assert.equal(appendedScripts.length, 1);
  assert.strictEqual(modV1Again, modV1);

  // 3. Version transition v1 -> v2 (new integritySha256 & ?v= URL) loads fresh verified <script>
  const modV2 = await loadSingleBundleMfeScript({
    descriptor: d2,
    resolvedEntryUrl: `https://api.example.test${d2.mfe.gatewayEntryPath}`,
    doc: fakeDoc,
    win: fakeWin,
  });
  assert.equal(appendedScripts.length, 2);
  assert.equal(appendedScripts[1].integrity, d2.mfe.integritySri);
  const c2 = { textContent: '' };
  modV2.mount(c2);
  assert.equal(c2.textContent, 'Mounted v2');
});

test('startMfeLifecycleMonitor triggers revocation on visibilitychange digest change AND fails closed on slow/timed-out check', async () => {
  const sha1 = crypto.createHash('sha256').update('v1').digest('hex');
  const d1 = makeValidDescriptor(sha1, '1.0.0', 'rel-1');
  const d2 = makeValidDescriptor(sha1, '1.1.0', 'rel-2');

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
    current = d2;
    fakeDoc.visibilityState = 'visible';
    listeners.get('visibilitychange')?.();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(revoked, ['MFE_RELEASE_OR_STATUS_CHANGED']);
  } finally {
    handle.stop();
  }

  // Slow/hanging runtime check fails closed within bounded checkTimeoutMs
  const timeoutRevoked = [];
  const slowHandle = startMfeLifecycleMonitor({
    expectedSlug: d1.slug,
    expectedObservedDigest: d1.observedDigest,
    expectedRevocationEpoch: d1.revocationEpoch,
    checkTimeoutMs: 250,
    intervalMs: 60_000,
    checkRuntime: (signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
    onRevoked: (code) => timeoutRevoked.push(code),
    doc: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
  });
  try {
    await slowHandle.triggerCheck();
    assert.deepEqual(timeoutRevoked, ['MFE_RUNTIME_CHECK_TIMEOUT']);
  } finally {
    slowHandle.stop();
  }
});

test('executeBoundedMfeMount, executeBoundedMfeCleanup & runWithBoundedAbortTimeout enforce bounded deadlines, stale mount isolation, and error absorption', async () => {
  const makeScope = () => {
    const children = [];
    let removed = false;
    return {
      get children() {
        return children;
      },
      get removed() {
        return removed;
      },
      append(node) {
        children.push(node);
      },
      replaceChildren(...nodes) {
        children.length = 0;
        children.push(...nodes);
      },
      remove() {
        removed = true;
      },
    };
  };

  // 1. Hanging async mount fails closed with MFE_MOUNT_TIMEOUT and runs late cleanup if it resolves later
  let resolveHangingMount;
  let lateCleanupCalled = false;
  const hangCtrl = new AbortController();
  const hangScope = makeScope();
  const hangMod = {
    contractVersion: '1.0.0',
    mount(el) {
      el.append('partial-node');
      return new Promise((resolve) => {
        resolveHangingMount = resolve;
      });
    },
  };
  await assert.rejects(
    () =>
      executeBoundedMfeMount({
        mod: hangMod,
        mountContainer: hangScope,
        host: {},
        mountController: hangCtrl,
        isStale: () => false,
        mountTimeoutMs: 60,
        cleanupTimeoutMs: 50,
      }),
    (err) => err?.code === 'MFE_MOUNT_TIMEOUT'
  );
  assert.equal(hangCtrl.signal.aborted, true);
  assert.equal(hangScope.children.length, 0);
  assert.equal(hangScope.removed, true);
  resolveHangingMount(() => {
    lateCleanupCalled = true;
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(lateCleanupCalled, true, 'Late-resolving timed-out mount must invoke cleanup automatically');

  // 2. Rejecting async mount aborts host.signal and clears/detaches its scope
  const rejectCtrl = new AbortController();
  const rejectScope = makeScope();
  await assert.rejects(
    () =>
      executeBoundedMfeMount({
        mod: {
          contractVersion: '1.0.0',
          async mount(el) {
            el.append('bad-node');
            throw new Error('Mount exploded');
          },
        },
        mountContainer: rejectScope,
        host: {},
        mountController: rejectCtrl,
        isStale: () => false,
        mountTimeoutMs: 200,
      }),
    /Mount exploded/
  );
  assert.equal(rejectCtrl.signal.aborted, true);
  assert.equal(rejectScope.children.length, 0);
  assert.equal(rejectScope.removed, true);

  // 3. Stale mount isolation: slow Mount #1 superseded by Mount #2 cleans up ONLY its own scope without touching Mount #2
  let generation = 1;
  let resolveSlow1;
  let staleCleanupRan = false;
  const scope1 = makeScope();
  const scope2 = makeScope();
  const ctrl1 = new AbortController();
  const ctrl2 = new AbortController();

  const p1 = executeBoundedMfeMount({
    mod: {
      contractVersion: '1.0.0',
      mount(el) {
        el.append('stale-v1');
        return new Promise((resolve) => {
          resolveSlow1 = resolve;
        });
      },
    },
    mountContainer: scope1,
    host: {},
    mountController: ctrl1,
    isStale: () => generation !== 1,
    mountTimeoutMs: 500,
    cleanupTimeoutMs: 50,
  });

  // Supersede Mount #1 with Mount #2 before Mount #1 resolves
  generation = 2;
  ctrl1.abort();
  await assert.rejects(() => p1, (err) => err?.code === 'MFE_MOUNT_ABORTED');

  const active2 = await executeBoundedMfeMount({
    mod: {
      contractVersion: '1.0.0',
      async mount(el) {
        el.append('active-v2');
      },
    },
    mountContainer: scope2,
    host: {},
    mountController: ctrl2,
    isStale: () => generation !== 2,
    mountTimeoutMs: 500,
  });
  assert.deepEqual(scope2.children, ['active-v2']);

  // Now Mount #1 resolves late -> cleans up scope1 ONLY, leaves scope2 untouched!
  resolveSlow1(() => {
    staleCleanupRan = true;
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(staleCleanupRan, true);
  assert.equal(scope1.children.length, 0);
  assert.deepEqual(scope2.children, ['active-v2'], 'Active mount scope must remain 100% isolated from late stale mount');
  await active2.cleanup();
  assert.equal(scope2.children.length, 0);

  // 4. Bounded cleanup absorbs sync throws, async rejections, and bounds hanging async unmount
  const syncErr = await executeBoundedMfeCleanup(() => {
    throw new Error('sync cleanup error');
  }, 50);
  assert.deepEqual(syncErr, { completed: true, timedOut: false });

  const asyncErr = await executeBoundedMfeCleanup(async () => {
    throw new Error('async cleanup error');
  }, 50);
  assert.deepEqual(asyncErr, { completed: true, timedOut: false });

  const hangClean = await executeBoundedMfeCleanup(() => new Promise(() => {}), 50);
  assert.deepEqual(hangClean, { completed: false, timedOut: true });

  // 5. runWithBoundedAbortTimeout fails closed on timeout & parent abort
  await assert.rejects(
    () => runWithBoundedAbortTimeout(() => new Promise(() => {}), 60),
    (err) => err?.code === 'MFE_RUNTIME_CHECK_TIMEOUT'
  );
  const parentCtrl = new AbortController();
  const pendingCheck = runWithBoundedAbortTimeout(() => new Promise(() => {}), 500, parentCtrl.signal);
  parentCtrl.abort();
  await assert.rejects(() => pendingCheck, (err) => err?.code === 'MFE_LOAD_ABORTED');
});

test('App.tsx removes legacy vertical /orders and /customers placeholder routes while preserving /apps/:appSlug/*', () => {
  const appTsx = fs.readFileSync(path.join(DASHBOARD_ROOT, 'src', 'App.tsx'), 'utf8');
  assert.equal(appTsx.includes('path="/orders"'), false);
  assert.equal(appTsx.includes('path="/customers"'), false);
  assert.equal(appTsx.includes('path="/apps/:appSlug/*"'), true);
});
