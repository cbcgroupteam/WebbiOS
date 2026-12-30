/**
 * U1-8 Real Browser Verification:
 * - Loads built Dashboard on HTTPS origin via CDP Fetch interception (`https://dash.u18.example` + `https://api.u18.example`).
 * - Starts on RecoveryApp in `updating` state, then metadata transitions to `aligned` with `dashboardVersion`.
 * - Case A (new files ready): screen switches to "Update complete" / preparing new interface and reloads within 20s.
 * - Case B (old release served for 30s): screen shows preparing new interface and does NOT reload during those 30s.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const DASH_DIR = path.resolve(import.meta.dirname, '..');
const DIST_DIR = path.join(DASH_DIR, 'dist');

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.method && this.listeners.has(msg.method)) {
        for (const fn of this.listeners.get(msg.method)) fn(msg.params);
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evalJs(expression) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true });
    return r?.result?.value;
  }
  close() {
    try { this.ws.close(); } catch {}
  }
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

test('[U1-8-BROWSER] Recovery screen transitions updating -> aligned (preparing new interface), reloads within 20s when ready, and holds for 30s when old release is served', { timeout: 90_000 }, async () => {
  const chromePath = findChrome();
  assert.ok(chromePath, 'Chrome/Chromium required');
  assert.ok(fs.existsSync(path.join(DIST_DIR, 'assets-manifest.json')), 'Built dashboard dist/ required');

  const realManifest = JSON.parse(fs.readFileSync(path.join(DIST_DIR, 'assets-manifest.json'), 'utf8'));
  const targetVersion = realManifest.buildLabel;
  assert.ok(targetVersion, 'assets-manifest.json must have buildLabel');

  const ADMIN_ORIGIN = 'https://dash.u18.example';
  const API_ORIGIN = 'https://api.u18.example';
  const digestDash = 'a'.repeat(64);
  const digestApi = 'b'.repeat(64);
  const digestOverlay = 'c'.repeat(64);

  let metaState = 'updating';
  let serveOldManifest = false;
  let indexHits = 0;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-u18-chrome-'));
  const cdpPort = 9300 + Math.floor(Math.random() * 500);
  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--ignore-certificate-errors',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  let cdp;
  try {
    await waitFor(async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
        return r.ok;
      } catch {
        return false;
      }
    }, 15_000, 'Chrome CDP');

    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    cdp = new CDP((targets.find((t) => t.type === 'page') || targets[0]).webSocketDebuggerUrl);
    await cdp.connect();
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: 'https://*.u18.example/*' }] });

    cdp.on('Fetch.requestPaused', async ({ requestId, request }) => {
      const u = new URL(request.url);
      const p = u.pathname;
      const fulfill = (status, contentType, bodyBuf, extraHeaders = []) =>
        cdp
          .send('Fetch.fulfillRequest', {
            requestId,
            responseCode: status,
            responseHeaders: [
              { name: 'Content-Type', value: contentType },
              { name: 'Cache-Control', value: 'no-store' },
              ...extraHeaders,
            ],
            body: Buffer.from(bodyBuf).toString('base64'),
          })
          .catch(() => {});

      if (u.origin === API_ORIGIN && p === '/v1/public/instance-metadata') {
        const cors = [{ name: 'Access-Control-Allow-Origin', value: ADMIN_ORIGIN }];
        if (metaState === 'updating') {
          await fulfill(
            503,
            'application/json',
            JSON.stringify({
              error_code: 'CORE_INTERMEDIATE_MISMATCH',
              error: 'Core update in progress',
              recoveryRequired: true,
              instanceId: 'inst_u18_test',
              domainMode: 'custom_domain',
              domainReadiness: 'verified',
              transportProfile: 'custom_domain',
              adminOrigin: ADMIN_ORIGIN,
              apiOrigin: API_ORIGIN,
              apiBaseUrl: `${API_ORIGIN}/v1/admin`,
              overlayConfigVersion: 1,
              overlayDigest: digestOverlay,
              versionState: 'updating',
              coreReleaseVersion: '1.1.0-rc.14',
              apiVersion: '1.1.0-rc.14',
              apiReleaseDigest: digestApi,
              dashboardVersion: '1.1.0-rc.14',
              dashboardReleaseDigest: digestDash,
            }),
            cors
          );
          return;
        }
        await fulfill(
          200,
          'application/json',
          JSON.stringify({
            instanceId: 'inst_u18_test',
            domainMode: 'custom_domain',
            domainReadiness: 'verified',
            transportProfile: 'custom_domain',
            adminOrigin: ADMIN_ORIGIN,
            apiOrigin: API_ORIGIN,
            apiBaseUrl: `${API_ORIGIN}/v1/admin`,
            overlayConfigVersion: 1,
            overlayDigest: digestOverlay,
            versionState: 'aligned',
            coreReleaseVersion: targetVersion,
            apiVersion: targetVersion,
            apiReleaseDigest: digestApi,
            dashboardVersion: targetVersion,
            dashboardReleaseDigest: digestDash,
          }),
          cors
        );
        return;
      }

      if (u.origin === ADMIN_ORIGIN && p === '/webbios-config.json') {
        await fulfill(
          200,
          'application/json',
          JSON.stringify({
            schemaVersion: '1.0.0',
            instanceId: 'inst_u18_test',
            domainMode: 'custom_domain',
            adminOrigin: ADMIN_ORIGIN,
            apiBaseUrl: `${API_ORIGIN}/v1/admin`,
            configVersion: 1,
            issuedAt: '2026-12-30T00:00:00.000Z',
            dashboardReleaseDigest: digestDash,
            overlayDigest: digestOverlay,
          })
        );
        return;
      }

      if (u.origin === ADMIN_ORIGIN && p === '/assets-manifest.json') {
        const m = serveOldManifest ? { ...realManifest, buildLabel: '1.1.0-rc.13-old' } : realManifest;
        await fulfill(200, 'application/json', JSON.stringify(m));
        return;
      }

      if (u.origin === ADMIN_ORIGIN) {
        if (p === '/') indexHits += 1;
        const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
        const filePath = path.join(DIST_DIR, rel);
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          const ct =
            ext === '.html'
              ? 'text/html; charset=utf-8'
              : ext === '.js' || ext === '.mjs'
                ? 'application/javascript; charset=utf-8'
                : ext === '.css'
                  ? 'text/css; charset=utf-8'
                  : ext === '.json'
                    ? 'application/json; charset=utf-8'
                    : ext === '.woff2'
                      ? 'font/woff2'
                      : 'application/octet-stream';
          await fulfill(200, ct, fs.readFileSync(filePath));
          return;
        }
      }

      await fulfill(404, 'text/plain', 'Not found');
    });

    // Case A: updating -> aligned with all files ready -> shows preparing_reload and reloads within 20s
    metaState = 'updating';
    serveOldManifest = false;
    indexHits = 0;

    await cdp.send('Page.navigate', { url: `${ADMIN_ORIGIN}/` });
    await waitFor(
      async () => Boolean(await cdp.evalJs(`Boolean(document.querySelector('[data-testid="recovery-updating-view"]'))`)),
      10_000,
      'recovery-updating-view'
    );
    const hitsBeforeAligned = indexHits;
    const tAligned = Date.now();
    metaState = 'aligned';

    await waitFor(
      async () => Boolean(await cdp.evalJs(`Boolean(document.querySelector('[data-testid="recovery-preparing-reload-view"]'))`)),
      10_000,
      'recovery-preparing-reload-view (update finished, preparing new interface)'
    );

    // Must reload within 20 seconds (new files ready -> 2 passes ~5s apart)
    await waitFor(async () => indexHits > hitsBeforeAligned, 20_000, 'aligned reload within 20s');
    const reloadElapsedMs = Date.now() - tAligned;
    assert.ok(reloadElapsedMs < 20_000, `Expected reload within 20s, took ${reloadElapsedMs}ms`);

    // Case B: updating -> aligned while OLD release is served for 30s -> must NOT reload during those 30s!
    metaState = 'updating';
    serveOldManifest = true;
    await cdp.evalJs(`sessionStorage.clear()`);
    await cdp.send('Page.navigate', { url: `${ADMIN_ORIGIN}/` });
    await waitFor(
      async () => Boolean(await cdp.evalJs(`Boolean(document.querySelector('[data-testid="recovery-updating-view"]'))`)),
      10_000,
      'Case B recovery-updating-view'
    );
    const hitsCaseBStart = indexHits;
    metaState = 'aligned';

    await waitFor(
      async () => Boolean(await cdp.evalJs(`Boolean(document.querySelector('[data-testid="recovery-preparing-reload-view"]'))`)),
      10_000,
      'Case B recovery-preparing-reload-view'
    );

    // Wait 30 seconds while old release is served -> must NOT reload!
    await new Promise((r) => setTimeout(r, 30_000));
    assert.equal(indexHits, hitsCaseBStart, 'Must NOT reload during 30s while old release is still served');
  } finally {
    cdp?.close();
    try { chrome.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
});
