/**
 * Directive 2B Stage 1 — Dashboard Unit Tests (U1, K8, B1, B3).
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { splitMarkdownWithTables, isSafeHref } from '../src/pages/workspace/SafeMarkdown.tsx';
import { createMfeHostBridge } from '../src/utils/mfe-host-bridge.ts';
import { waitForNewAssetsReady, UPDATE_RELOAD_TIMEOUT_WARNING } from '../src/utils/update-reload-guard.ts';

const DASH_DIR = path.resolve(import.meta.dirname, '..');

test('[K8] vite.config.ts reads build label from package.json and has no hardcoded 1.0.0-rc.6 fallback', () => {
  const viteSrc = fs.readFileSync(path.join(DASH_DIR, 'vite.config.ts'), 'utf8');
  assert.equal(viteSrc.includes('1.0.0-rc.6'), false, 'K8: hardcoded 1.0.0-rc.6 fallback must be removed');
  assert.ok(viteSrc.includes('package.json'), 'K8: vite.config.ts must read version from package.json');
});

test('[U1.1] public/assets/404.html and public/boot-guard.js exist and index.html loads boot-guard.js without inline scripts', () => {
  assert.ok(fs.existsSync(path.join(DASH_DIR, 'public/assets/404.html')));
  assert.ok(fs.existsSync(path.join(DASH_DIR, 'public/boot-guard.js')));
  const html = fs.readFileSync(path.join(DASH_DIR, 'index.html'), 'utf8');
  assert.ok(html.includes('<script src="/boot-guard.js" defer></script>'));
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, 'U1.2: index.html must contain zero inline scripts');
});

test('[U1.3] waitForNewAssetsReady requires 2 consecutive verified passes and falls back with warning on timeout', async () => {
  const jsBytes = Buffer.from('export const ok = true;\n', 'utf8');
  const jsSha = crypto.createHash('sha256').update(jsBytes).digest('hex');
  const manifestJson = JSON.stringify({
    schemaVersion: '1.0.0',
    buildLabel: '1.1.0-rc.14',
    files: [{ path: '/assets/app.js', sha256: jsSha, contentType: 'application/javascript' }],
  });

  // Fail first attempt (HTML 200), then succeed twice -> ready!
  let assetCalls = 0;
  const mockFetch = async (url) => {
    if (String(url) === '/assets-manifest.json') {
      return new Response(manifestJson, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    assetCalls += 1;
    if (assetCalls === 1) {
      return new Response('<!doctype html><html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    return new Response(jsBytes, { status: 200, headers: { 'Content-Type': 'application/javascript' } });
  };
  const readyRes = await waitForNewAssetsReady({
    pollIntervalMs: 10,
    timeoutMs: 2000,
    requiredConsecutivePasses: 2,
    fetchImpl: mockFetch,
  });
  assert.equal(readyRes.status, 'ready');
  assert.equal(readyRes.consecutivePasses, 2);
  assert.equal(readyRes.canReload, true);
  assert.equal(readyRes.warningMessage, null);

  // Timeout case -> allows reload with exact warning message
  const failingFetch = async () => new Response('not found', { status: 404 });
  const timeoutRes = await waitForNewAssetsReady({
    pollIntervalMs: 10,
    timeoutMs: 40,
    requiredConsecutivePasses: 2,
    fetchImpl: failingFetch,
  });
  assert.equal(timeoutRes.status, 'timeout_allow_reload');
  assert.equal(timeoutRes.canReload, true);
  assert.deepEqual(timeoutRes.warningMessage, UPDATE_RELOAD_TIMEOUT_WARNING);
});

test('[B1] splitMarkdownWithTables parses 6-column GFM tables and blocks unsafe javascript: hrefs', () => {
  const md = [
    'Intro paragraph.',
    '',
    '| C1 | C2 | C3 | C4 | C5 | C6 |',
    '| :--- | :---: | ---: | --- | --- | --- |',
    '| A | [safe](https://example.com) | [bad](javascript:alert(1)) | <img src=x onerror=alert(1)> | 5 | 6 |',
    '',
    'Outro paragraph.',
  ].join('\n');
  const segs = splitMarkdownWithTables(md);
  const tbl = segs.find((s) => s.kind === 'table');
  assert.ok(tbl, 'Must parse GFM table');
  assert.equal(tbl.headers.length, 6);
  assert.equal(tbl.rows.length, 1);
  assert.equal(tbl.alignments[0], 'left');
  assert.equal(tbl.alignments[1], 'center');
  assert.equal(tbl.alignments[2], 'right');
  assert.equal(isSafeHref('https://example.com'), true);
  assert.equal(isSafeHref('javascript:alert(1)'), false);
});

test('[B3] createMfeHostBridge exposes displayName (never email/phone), origin, and content-free notifyContentSaved', () => {
  let savedCount = 0;
  const ac = new AbortController();
  const baseDescriptor = {
    slug: 'sample-app',
    observedVersion: '1.0.0',
    observedDigest: 'a'.repeat(64),
    status: 'active',
    inSync: true,
    revocationEpoch: 1,
    mfe: { entryPath: '/_mfe/remoteEntry.js', integritySha256: 'b'.repeat(64), integritySri: 'sha256-test' },
  };

  // Full name passes; email is stripped to null
  const b1 = createMfeHostBridge({
    descriptor: baseDescriptor,
    subPath: '/new',
    locale: 'vi',
    signal: ac.signal,
    user: { id: 'u1', role: 'owner', permissions: [], displayName: 'Nguyen Van A' },
    navigateImpl: () => {},
    requestAppGatewayImpl: async () => ({}),
    initialTextHandoff: {
      handoffId: 'h1',
      text: '# Hello',
      origin: { conversationId: 'conv_1', messageId: 'msg_1' },
    },
    onContentSaved: () => {
      savedCount += 1;
    },
    onLifecycleRevoked: () => {},
  });
  assert.equal(b1.contractVersion, '1.0.0');
  assert.equal(b1.user.displayName, 'Nguyen Van A');
  const handoff = b1.consumeInitialTextHandoff();
  assert.deepEqual(handoff?.origin, { conversationId: 'conv_1', messageId: 'msg_1' });
  b1.notifyContentSaved?.();
  assert.equal(savedCount, 1);

  // Email or phone as displayName MUST become null (B3 privacy rule)
  const bEmail = createMfeHostBridge({
    descriptor: baseDescriptor,
    subPath: '/new',
    locale: 'en',
    signal: ac.signal,
    user: { id: 'u2', role: 'staff', permissions: [], displayName: 'owner@example.com' },
    navigateImpl: () => {},
    requestAppGatewayImpl: async () => ({}),
    onLifecycleRevoked: () => {},
  });
  assert.equal(bEmail.user.displayName, null);

  const bPhone = createMfeHostBridge({
    descriptor: baseDescriptor,
    subPath: '/new',
    locale: 'en',
    signal: ac.signal,
    user: { id: 'u3', role: 'staff', permissions: [], displayName: '+84 912 345 678' },
    navigateImpl: () => {},
    requestAppGatewayImpl: async () => ({}),
    onLifecycleRevoked: () => {},
  });
  assert.equal(bPhone.user.displayName, null);
});
