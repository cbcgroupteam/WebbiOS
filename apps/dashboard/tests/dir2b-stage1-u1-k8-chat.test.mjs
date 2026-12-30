import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { waitForNewAssetsReady, verifyAssetsManifestPass } from '../src/utils/update-reload-guard.ts';
import { splitMarkdownWithTables, isSafeHref } from '../src/pages/workspace/SafeMarkdown.tsx';
import { createMfeHostBridge } from '../src/utils/mfe-host-bridge.ts';

const DASH_DIR = path.resolve(import.meta.dirname, '..');

test('[K8] vite.config.ts reads build label from package.json and has no hardcoded 1.0.0-rc.6 fallback', () => {
  const viteCfg = fs.readFileSync(path.join(DASH_DIR, 'vite.config.ts'), 'utf8');
  assert.doesNotMatch(viteCfg, /1\.0\.0-rc\.6/, 'Hardcoded 1.0.0-rc.6 fallback must be removed');
  assert.match(viteCfg, /resolveDashboardBuildLabel/, 'Must resolve build label dynamically from package.json');
  assert.match(viteCfg, /webbios-assets-manifest/, 'Must generate assets-manifest.json at build time');
});

test('[U1-1 & U1-7] Built index.html loads blocking /boot-guard.js in <head> BEFORE module script; boot-guard reads webbios_user_language', () => {
  const asset404 = path.join(DASH_DIR, 'public/assets/404.html');
  const bootGuard = path.join(DASH_DIR, 'public/boot-guard.js');
  const srcHtml = fs.readFileSync(path.join(DASH_DIR, 'index.html'), 'utf8');
  const guardJs = fs.readFileSync(bootGuard, 'utf8');

  assert.ok(fs.existsSync(asset404), 'public/assets/404.html must exist');
  assert.ok(fs.existsSync(bootGuard), 'public/boot-guard.js must exist');
  assert.match(guardJs, /webbios_user_language/, 'U1-7: boot-guard.js must read webbios_user_language');
  assert.match(guardJs, /--ws-bg/, 'U1-2: boot-guard.js must check CSS variable to catch broken stylesheet');
  assert.match(guardJs, /MAX_RELOAD_WAIT_MS\s*=\s*15000/, 'U1-4: boot-guard.js must cap reload wait at 15s');

  // Verify source index.html
  assert.match(srcHtml, /<script\s+src="\/boot-guard\.js"\s*><\/script>/, 'U1-1: blocking script without defer/async/module');
  assert.doesNotMatch(srcHtml, /boot-guard\.js[^>]+(?:defer|async|type="module")/, 'U1-1: no defer/async/module on boot-guard.js');

  // Verify BUILT dist/index.html when present (always built before dashboard tests in CI/verification)
  const distIndexPath = path.join(DASH_DIR, 'dist/index.html');
  if (fs.existsSync(distIndexPath)) {
    const builtHtml = fs.readFileSync(distIndexPath, 'utf8');
    const headEnd = builtHtml.indexOf('</head>');
    const guardIdx = builtHtml.indexOf('<script src="/boot-guard.js"></script>');
    const modIdx = builtHtml.indexOf('type="module"');
    assert.ok(guardIdx > 0 && guardIdx < headEnd, 'U1-1: /boot-guard.js must be inside <head> in built dist/index.html');
    assert.ok(modIdx > guardIdx, 'U1-1: /boot-guard.js must appear BEFORE the module script in built dist/index.html');
  }
});

test('[U1-3 & U1-4] waitForNewAssetsReady rejects old buildLabel, verifies /index.html refs, aborts hung requests within timeout, and uses timeout warning when version unknown', async () => {
  const oldJs = 'console.log("old");';
  const oldSha = crypto.createHash('sha256').update(oldJs).digest('hex');
  const newJs = 'console.log("new");';
  const newSha = crypto.createHash('sha256').update(newJs).digest('hex');

  let serveNew = false;
  let manifestHits = 0;

  const fetchImpl = async (url) => {
    if (url === '/assets-manifest.json') {
      manifestHits += 1;
      if (manifestHits >= 3) serveNew = true;
      const manifest = serveNew
        ? { schemaVersion: '1.0.0', buildLabel: '1.1.0-rc.15', files: [{ path: '/assets/index-new.js', sha256: newSha }] }
        : { schemaVersion: '1.0.0', buildLabel: '1.1.0-rc.14', files: [{ path: '/assets/index-old.js', sha256: oldSha }] };
      return new Response(JSON.stringify(manifest), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === '/index.html') {
      const html = serveNew
        ? '<!doctype html><head><script type="module" src="/assets/index-new.js"></script></head>'
        : '<!doctype html><head><script type="module" src="/assets/index-old.js"></script></head>';
      return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (url === '/assets/index-new.js') {
      return new Response(newJs, { status: 200, headers: { 'Content-Type': 'application/javascript' } });
    }
    if (url === '/assets/index-old.js') {
      return new Response(oldJs, { status: 200, headers: { 'Content-Type': 'application/javascript' } });
    }
    return new Response('not found', { status: 404 });
  };

  // U1-3: Old release served for first 2 checks -> must NOT become ready until new buildLabel passes twice!
  const progressEvents = [];
  const res = await waitForNewAssetsReady({
    expectedBuildLabel: '1.1.0-rc.15',
    fetchImpl,
    pollIntervalMs: 15,
    timeoutMs: 2000,
    requiredConsecutivePasses: 2,
    onProgress: (s) => progressEvents.push(s.canReload),
  });
  assert.equal(res.status, 'ready');
  assert.equal(res.canReload, true);
  assert.ok(manifestHits >= 4, 'Must have rejected old manifest passes before accepting 2 consecutive new passes');
  assert.equal(progressEvents[0], false, 'Reload must stay hidden while old release is served');

  // U1-3: When /index.html references an asset NOT in manifest, pass MUST fail
  const mismatchPass = await verifyAssetsManifestPass(
    async (url) => {
      if (url === '/assets-manifest.json') {
        return new Response(
          JSON.stringify({ schemaVersion: '1.0.0', buildLabel: '1.1.0-rc.15', files: [{ path: '/assets/index-new.js', sha256: newSha }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === '/index.html') {
        return new Response('<script type="module" src="/assets/index-stale.js"></script>', { status: 200 });
      }
      return new Response(newJs, { status: 200, headers: { 'Content-Type': 'application/javascript' } });
    },
    { expectedBuildLabel: '1.1.0-rc.15' }
  );
  assert.equal(mismatchPass.ok, false, 'Mismatched /index.html asset reference must fail pass');

  // U1-3: Unknown expectedBuildLabel uses timeout path with warning (never returns ready early)
  const unknownRes = await waitForNewAssetsReady({
    expectedBuildLabel: null,
    fetchImpl,
    pollIntervalMs: 10,
    timeoutMs: 80,
  });
  assert.equal(unknownRes.status, 'timeout_allow_reload');
  assert.equal(unknownRes.canReload, true);
  assert.ok(unknownRes.warningMessage?.vi.includes('chưa sẵn sàng'));

  // U1-4: A request that NEVER answers must be aborted by total timeout (must NOT hang!)
  const t0 = Date.now();
  const hungFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    });
  const hungRes = await waitForNewAssetsReady({
    expectedBuildLabel: '1.1.0-rc.15',
    fetchImpl: hungFetch,
    pollIntervalMs: 20,
    perRequestTimeoutMs: 5000,
    timeoutMs: 120,
  });
  const elapsed = Date.now() - t0;
  assert.equal(hungRes.status, 'timeout_allow_reload');
  assert.ok(elapsed < 800, `Hung request must be aborted by total timeout (took ${elapsed}ms)`);
});

test('[B1 & S11] splitMarkdownWithTables parses 6-column tables, short separators (|-|-|), and blocks javascript: hrefs', () => {
  const md = [
    '| C1 | C2 | C3 | C4 | C5 | C6 |',
    '| --- | :--- | :---: | ---: | --- | --- |',
    '| A | B | C | D | E | [bad](javascript:alert(1)) |',
    '',
    '| Cột 1 | Cột 2 |',
    '|-|-|',
    '| dòng 1<br>dòng 2 | ok |',
  ].join('\n');

  const segs = splitMarkdownWithTables(md);
  const tables = segs.filter((s) => s.kind === 'table');
  assert.equal(tables.length, 2, 'Both 6-column and short-separator |-|-| tables must parse');
  assert.equal(tables[0].headers.length, 6);
  assert.equal(tables[1].headers.length, 2);
  assert.equal(tables[1].rows[0][0], 'dòng 1<br>dòng 2');
  assert.equal(isSafeHref('javascript:alert(1)'), false);
  assert.equal(isSafeHref('https://example.com'), true);
});

test('[B3] createMfeHostBridge exposes displayName (never email/phone), origin, and content-free notifyContentSaved', () => {
  const ac = new AbortController();
  let savedCount = 0;
  const bridge = createMfeHostBridge({
    descriptor: {
      slug: 'sample-app',
      contractVersion: '1.0.0',
      entryUrl: '/v1/admin/apps/sample-app/_mfe/remoteEntry.js',
      integrity: 'sha256-test',
      releaseDigest: 'a'.repeat(64),
      expectedVersion: '1.0.0',
    },
    apiBaseUrl: 'https://core.example.com/v1/admin',
    getAccessToken: () => 'tok',
    locale: 'vi',
    signal: ac.signal,
    user: { id: 'usr_1', role: 'owner', displayName: 'Nguyễn Minh', email: 'secret@example.com', phone: '0901234567', permissions: ['sample.read'] },
    onNavigate: () => {},
    onRevoked: () => {},
    initialTextHandoff: {
      text: '# Test',
      origin: { conversationId: 'conv_1', messageId: 'msg_1' },
    },
    onContentSaved: () => {
      savedCount += 1;
    },
  });

  assert.equal(bridge.user.displayName, 'Nguyễn Minh');
  assert.equal('email' in bridge.user, false);
  assert.equal('phone' in bridge.user, false);

  const handoff = bridge.consumeInitialTextHandoff?.();
  assert.equal(handoff?.origin?.conversationId, 'conv_1');
  assert.equal(handoff?.origin?.messageId, 'msg_1');
  assert.equal(bridge.consumeInitialTextHandoff?.(), null, 'Handoff must be one-time');

  bridge.notifyContentSaved?.();
  assert.equal(savedCount, 1);
});

test('[U1-9] waitForNewAssetsReady aborts within timeout for all 3 stall cases: no headers, stopped body of a file, and stopped body of the manifest list', { timeout: 2500 }, async () => {
  const newJs = 'console.log("ok");';
  const newSha = crypto.createHash('sha256').update(newJs).digest('hex');

  const makeStalledBodyResponse = (contentType, signal) => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{'));
        // Never close the stream — simulates headers received then body stalled forever
        signal?.addEventListener('abort', () => {
          try {
            controller.error(new DOMException('Aborted', 'AbortError'));
          } catch {}
        });
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': contentType } });
  };

  // Case 1: no headers
  const t1 = Date.now();
  const r1 = await waitForNewAssetsReady({
    expectedBuildLabel: '1.1.0-rc.15',
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      }),
    pollIntervalMs: 20,
    perRequestTimeoutMs: 120,
    timeoutMs: 250,
  });
  assert.equal(r1.status, 'timeout_allow_reload');
  assert.ok(Date.now() - t1 < 900, 'Case 1 (no headers) must finish within timeout');

  // Case 2: stopped body of the manifest list (/assets-manifest.json)
  const t2 = Date.now();
  const r2 = await waitForNewAssetsReady({
    expectedBuildLabel: '1.1.0-rc.15',
    fetchImpl: async (url, init) => {
      if (url === '/assets-manifest.json') {
        return makeStalledBodyResponse('application/json', init?.signal);
      }
      return new Response('', { status: 404 });
    },
    pollIntervalMs: 20,
    perRequestTimeoutMs: 120,
    timeoutMs: 250,
  });
  assert.equal(r2.status, 'timeout_allow_reload');
  assert.ok(Date.now() - t2 < 900, `Case 2 (stopped body of manifest list) must finish within timeout (took ${Date.now() - t2}ms)`);

  // Case 3: stopped body of an asset file (/assets/index-new.js)
  const t3 = Date.now();
  const r3 = await waitForNewAssetsReady({
    expectedBuildLabel: '1.1.0-rc.15',
    fetchImpl: async (url, init) => {
      if (url === '/assets-manifest.json') {
        return new Response(
          JSON.stringify({ schemaVersion: '1.0.0', buildLabel: '1.1.0-rc.15', files: [{ path: '/assets/index-new.js', sha256: newSha }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url === '/index.html') {
        return new Response('<script type="module" src="/assets/index-new.js"></script>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      if (url === '/assets/index-new.js') {
        return makeStalledBodyResponse('application/javascript', init?.signal);
      }
      return new Response('', { status: 404 });
    },
    pollIntervalMs: 20,
    perRequestTimeoutMs: 120,
    timeoutMs: 250,
  });
  assert.equal(r3.status, 'timeout_allow_reload');
  assert.ok(Date.now() - t3 < 900, `Case 3 (stopped body of file) must finish within timeout (took ${Date.now() - t3}ms)`);
});

test('[U1-8] RecoveryApp passes dashboardVersion/coreReleaseVersion to triggerAlignedReloadOnce and shows preparing-new-interface state', () => {
  const recoverySrc = fs.readFileSync(path.join(DASH_DIR, 'src/recovery/RecoveryApp.tsx'), 'utf8');
  assert.doesNotMatch(
    recoverySrc,
    /triggerAlignedReloadOnce\(\s*\)/,
    'U1-8: triggerAlignedReloadOnce must receive the version from metadata (not empty args)'
  );
  assert.match(recoverySrc, /dashboardVersion/, 'U1-8: must read dashboardVersion from metadata');
  assert.match(recoverySrc, /coreReleaseVersion/, 'U1-8: must fall back to coreReleaseVersion from metadata');
  assert.match(recoverySrc, /preparing_reload/, 'U1-8: must show update-finished / preparing-new-interface state while checking files');
});
