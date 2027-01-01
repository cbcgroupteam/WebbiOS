/**
 * Real Headless Chrome (CDP) Browser E2E Test for `AppPublicAddressModal`.
 *
 * Mounts the real `AppPublicAddressModal` component with real Tailwind styles and i18n
 * through Vite against a local HTTP mock API server, then drives headless Chrome at:
 * - Desktop (`1280x800`) and small phone (`360x640`)
 * - Vietnamese (`vi`) and English (`en`)
 *
 * Verifies:
 * 1. Every public address UI state: `not_set_up`, `being_created`, `being_prepared`,
 *    `working`, `needs_attention`, `already_in_use`, `workers_dev_unavailable`.
 * 2. Refused "Close" (`409 OPERATION_STILL_RUNNING`) renders a visible localized error
 *    banner (`data-testid="public-address-error-banner"`) in non-form states.
 * 3. Failed initial loading (`HTTP 503`) renders `data-testid="public-address-state-load-failed"`
 *    with a "Try again" / "Thử lại" button (never falsely claims unsupported App).
 * 4. Vietnamese mode never leaks raw English `errorDetail` strings from Core/Executor.
 * 5. At `360x640`, the modal stays within the 640px viewport (`top >= 0`, `bottom <= 640`),
 *    scrolls vertically when needed without clipping, and has zero horizontal overflow.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIR = path.resolve(__dirname, '..');

function findChromeExecutable() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.pageErrors = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const desc = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'page error';
        this.pageErrors.push(String(desc));
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    const client = new CdpClient(ws);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    return client;
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForSelector(cdp, selector, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
    if (found) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  const html = await cdp.eval(`document.body.innerText.slice(0, 600)`);
  throw new Error(`Timed out waiting for selector "${selector}". Body text: ${html}`);
}

const RAW_ENGLISH_LEAK_MARKER = 'RAW_ENGLISH_INTERNAL_STACK_DETAIL_NEVER_SHOWN_IN_VI';

function buildScenarioPayload(stateKey) {
  const base = {
    slug: 'sample-app',
    siteDomain: 'example.invalid',
    domainMode: 'custom_domain',
    suggestedLabel: 's',
    suggestedHostname: 's.example.invalid',
    purpose: {
      vi: 'Dùng làm địa chỉ công khai gọn đẹp cho ứng dụng mẫu.',
      en: 'Used as a clean public address for the sample app.',
    },
    hostname: null,
    label: null,
    attachedAt: null,
    lastCheckedAt: null,
    reachableAt: null,
    conflictKind: null,
    errorCode: null,
    errorDetail: null,
    latestOperation: null,
    executorPrerequisite: {
      required: false,
      mode: 'compatible',
      currentVersion: '0.2.0-rc.6',
      minRequiredVersion: '0.2.0-rc.6',
    },
  };

  switch (stateKey) {
    case 'not_set_up':
      return { ...base, state: 'not_set_up' };
    case 'being_created':
      return {
        ...base,
        state: 'being_created',
        hostname: 's.example.invalid',
        label: 's',
        latestOperation: { opId: 'op_creating_1', planHash: 'a'.repeat(64), state: 'locked_executing' },
      };
    case 'being_prepared':
      return {
        ...base,
        state: 'being_prepared',
        hostname: 's.example.invalid',
        label: 's',
        attachedAt: '2026-12-31T08:00:00.000Z',
        latestOperation: { opId: 'op_prep_1', planHash: 'b'.repeat(64), state: 'succeeded' },
      };
    case 'working':
      return {
        ...base,
        state: 'working',
        hostname: 's.example.invalid',
        label: 's',
        attachedAt: '2026-12-31T08:00:00.000Z',
        lastCheckedAt: '2026-12-31T08:01:00.000Z',
        reachableAt: '2026-12-31T08:01:00.000Z',
      };
    case 'needs_attention':
      return {
        ...base,
        state: 'needs_attention',
        hostname: 's.example.invalid',
        label: 's',
        errorCode: 'ATTACH_ADDRESS_PUT_UNCONFIRMED',
        errorDetail: RAW_ENGLISH_LEAK_MARKER,
        latestOperation: { opId: 'op_recover_1', planHash: 'c'.repeat(64), state: 'recovery_required' },
      };
    case 'already_in_use':
      return {
        ...base,
        state: 'already_in_use',
        hostname: 's.example.invalid',
        label: 's',
        conflictKind: 'dns_record',
        errorCode: 'ADDRESS_IN_USE',
        errorDetail: RAW_ENGLISH_LEAK_MARKER,
      };
    case 'workers_dev_unavailable':
      return {
        ...base,
        siteDomain: null,
        domainMode: 'free_domain',
        suggestedHostname: null,
        state: 'workers_dev_unavailable',
      };
    default:
      throw new Error(`Unknown scenario: ${stateKey}`);
  }
}

test('Real AppPublicAddressModal in headless Chrome (1280x800 & 360x640, VI & EN): all states, refused Close banner, 503 load error, no VI raw leak, scrollable mobile layout', async (t) => {
  const chromePath = findChromeExecutable();
  if (!chromePath) {
    t.skip('Chrome/Chromium executable not found on this host');
    return;
  }

  let activeScenario = 'not_set_up';
  let statusGetCount = 0;
  let checkPostCount = 0;
  let fifthCheckMode = false;

  // 1. Local mock API server implementing the exact Core admin public-address endpoints
  const apiServer = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const origin = req.headers.origin || '*';
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] || 'Authorization, Content-Type');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && url.pathname === '/v1/admin/apps/sample-app/public-address') {
      statusGetCount += 1;
      if (activeScenario === 'load_failed_503') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error_code: 'EXECUTOR_UNREACHABLE', error: 'Service temporarily unavailable' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, supported: true, data: buildScenarioPayload(activeScenario) }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/admin/apps/sample-app/public-address/recover') {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          success: false,
          error_code: 'OPERATION_STILL_RUNNING',
          error: RAW_ENGLISH_LEAK_MARKER,
        })
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/admin/apps/sample-app/public-address/check') {
      checkPostCount += 1;
      if (fifthCheckMode) {
        // C-5: Checks 1-3 stay being_prepared, check 4 fails with HTTP 503, check 5 becomes working!
        if (checkPostCount === 4) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error_code: 'TEMPORARY_NETWORK_ERROR', error: 'Transient 503' }));
          return;
        }
        if (checkPostCount >= 5) {
          activeScenario = 'working';
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, supported: true, data: buildScenarioPayload(activeScenario) }));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'Not found' }));
  });

  await new Promise((resolve) => apiServer.listen(0, '127.0.0.1', resolve));
  const apiPort = apiServer.address().port;
  const apiBaseUrl = `http://127.0.0.1:${apiPort}/v1/admin`;

  // 2. Vite dev server mounting the REAL AppPublicAddressModal + Tailwind CSS + i18n
  const virtualPlugin = {
    name: 'public-address-modal-test-harness',
    configureServer(server) {
      server.middlewares.use('/webbios-config.json', (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            schemaVersion: '1.0.0',
            instanceId: 'inst_modal_test',
            domainMode: 'free_domain',
            adminOrigin: `http://127.0.0.1:${server.httpServer.address().port}`,
            apiBaseUrl,
            configVersion: 1,
            issuedAt: '2026-12-31T08:00:00.000Z',
            dashboardReleaseDigest: 'a'.repeat(64),
            coreReleaseDigest: 'b'.repeat(64),
            overlayDigest: 'c'.repeat(64),
          })
        );
      });
      server.middlewares.use('/__test_modal.html', async (req, res, next) => {
        try {
          const rawHtml = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>AppPublicAddressModal Test</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/@id/__x00__virtual:modal-harness"></script>
  </body>
</html>`;
          const html = await server.transformIndexHtml(req.url || '/__test_modal.html', rawHtml);
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(html);
        } catch (err) {
          next(err);
        }
      });
    },
    resolveId(id) {
      if (id === 'virtual:modal-harness' || id === '\0virtual:modal-harness') {
        return '\0virtual:modal-harness';
      }
      return null;
    },
    load(id) {
      if (id === '\0virtual:modal-harness') {
        return `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import '/src/index.css';
import { initializeRuntimeConfig } from '/src/api/index.ts';
import AppPublicAddressModal, { translatePublicAddressErrorCode } from '/src/components/AppPublicAddressModal.tsx';
window.__translateCode = translatePublicAddressErrorCode;

await i18n.use(initReactI18next).init({
  lng: 'vi',
  fallbackLng: 'vi',
  resources: { vi: { translation: {} }, en: { translation: {} } },
  interpolation: { escapeValue: false },
});

const cfgRes = await initializeRuntimeConfig({
  currentOrigin: window.location.origin,
  verifyInstanceMetadata: false,
  forceReload: true,
});
if (!cfgRes.ok) throw new Error('Runtime config init failed: ' + cfgRes.code + ' ' + cfgRes.error);

function Harness() {
  const [mountKey, setMountKey] = useState(1);
  const [pollDelays, setPollDelays] = useState(undefined);
  window.__remountModal = async (lang, customDelays) => {
    await i18n.changeLanguage(lang);
    setPollDelays(customDelays);
    setMountKey((k) => k + 1);
  };
  return React.createElement(AppPublicAddressModal, {
    key: mountKey,
    open: true,
    appSlug: 'sample-app',
    appName: 'Sample App',
    pollDelaysMs: pollDelays,
    onClose: () => {},
  });
}

createRoot(document.getElementById('root')).render(React.createElement(Harness));
window.__harnessReady = true;
`;
      }
      return null;
    },
  };

  const prevCwd = process.cwd();
  process.chdir(DASHBOARD_DIR);
  const vite = await createViteServer({
    root: DASHBOARD_DIR,
    logLevel: 'error',
    server: { port: 0, host: '127.0.0.1' },
    plugins: [virtualPlugin],
  });
  await vite.listen();
  const vitePort = vite.httpServer.address().port;
  const pageUrl = `http://127.0.0.1:${vitePort}/__test_modal.html`;

  // 3. Launch headless Chrome via CDP
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbios-modal-test-'));
  const debugPort = 19222 + Math.floor(Math.random() * 5000);
  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  let cdp = null;
  try {
    let wsUrl = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        const listRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const pages = await listRes.json();
        const page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
        if (page) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(wsUrl, 'Failed to connect to headless Chrome CDP');
    cdp = await CdpClient.connect(wsUrl);

    await cdp.send('Page.navigate', { url: pageUrl });
    const readyDeadline = Date.now() + 20000;
    while (Date.now() < readyDeadline) {
      const ready = await cdp.eval(`Boolean(window.__harnessReady)`);
      if (ready) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(
      await cdp.eval(`Boolean(window.__harnessReady)`),
      true,
      `Modal harness did not boot. pageErrors=${JSON.stringify(cdp.pageErrors)}`
    );

    const viewports = [
      { name: 'desktop', width: 1280, height: 800 },
      { name: 'mobile', width: 360, height: 640 },
    ];
    const locales = ['vi', 'en'];
    const states = [
      { key: 'not_set_up', testId: 'public-address-confirm-btn' },
      { key: 'being_created', testId: 'public-address-state-creating' },
      { key: 'being_prepared', testId: 'public-address-state-preparing' },
      { key: 'working', testId: 'public-address-state-working' },
      { key: 'needs_attention', testId: 'public-address-state-needs-attention' },
      { key: 'already_in_use', testId: 'public-address-state-already-in-use' },
      { key: 'workers_dev_unavailable', testId: 'public-address-state-workers-dev' },
      { key: 'load_failed_503', testId: 'public-address-state-load-failed' },
    ];

    for (const vp of viewports) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: vp.width <= 400,
      });

      for (const lang of locales) {
        for (const st of states) {
          activeScenario = st.key;
          await cdp.eval(`window.__remountModal(${JSON.stringify(lang)})`);
          await waitForSelector(cdp, `[data-testid="${st.testId}"]`);

          const metrics = await cdp.eval(`(() => {
            const dialog = document.querySelector('[role="dialog"]');
            const card = dialog ? dialog.firstElementChild : null;
            const rect = card ? card.getBoundingClientRect() : null;
            const style = card ? getComputedStyle(card) : null;
            return {
              text: document.body.innerText,
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
              dialogTop: rect ? Math.round(rect.top) : -1,
              dialogBottom: rect ? Math.round(rect.bottom) : -1,
              dialogOverflowY: style ? style.overflowY : '',
            };
          })()`);

          // Zero horizontal overflow on every viewport
          assert.ok(
            metrics.scrollWidth <= vp.width,
            `${vp.name}/${lang}/${st.key}: horizontal overflow (${metrics.scrollWidth} > ${vp.width})`
          );

          // C-6: At 360x640, modal MUST fit inside viewport height (top >= 0, bottom <= 640) and be vertically scrollable
          if (vp.name === 'mobile') {
            assert.ok(
              metrics.dialogTop >= 0 && metrics.dialogBottom <= vp.height,
              `mobile/${lang}/${st.key}: modal clipped outside 360x640 (top=${metrics.dialogTop}, bottom=${metrics.dialogBottom})`
            );
            assert.ok(
              metrics.dialogOverflowY === 'auto' || metrics.dialogOverflowY === 'scroll',
              `mobile/${lang}/${st.key}: modal must allow vertical scrolling (overflowY=${metrics.dialogOverflowY})`
            );
          }

          // C-6: Vietnamese must NEVER leak raw English errorDetail
          if (lang === 'vi') {
            assert.ok(
              !metrics.text.includes(RAW_ENGLISH_LEAK_MARKER),
              `${vp.name}/vi/${st.key}: leaked raw English errorDetail`
            );
          }

          // C-5: On 503 load failure, must offer "Try again" / "Thử lại" and NEVER claim App does not support public address
          if (st.key === 'load_failed_503') {
            assert.ok(
              metrics.text.includes(lang === 'vi' ? 'Thử lại' : 'Try again'),
              `${vp.name}/${lang}/load_failed_503: missing Try again button`
            );
            assert.ok(
              !metrics.text.toLowerCase().includes('does not declare') && !metrics.text.toLowerCase().includes('không khai báo'),
              `${vp.name}/${lang}/load_failed_503: falsely claims unsupported App`
            );
          }

          // C-5: On needs_attention, clicking "Close" when Core refuses (409 OPERATION_STILL_RUNNING) MUST show error banner!
          if (st.key === 'needs_attention') {
            const clicked = await cdp.eval(`(() => {
              const btn = document.querySelector('[data-testid="public-address-close-op-btn"]');
              if (!btn) return false;
              btn.click();
              return true;
            })()`);
            assert.equal(clicked, true, `${vp.name}/${lang}/needs_attention: Close button missing`);
            await waitForSelector(cdp, '[data-testid="public-address-error-banner"]');
            const bannerText = await cdp.eval(
              `document.querySelector('[data-testid="public-address-error-banner"]').innerText`
            );
            assert.ok(bannerText.trim().length > 0, `${vp.name}/${lang}: error banner is empty`);
            if (lang === 'vi') {
              assert.ok(
                !bannerText.includes(RAW_ENGLISH_LEAK_MARKER),
                `${vp.name}/vi: refused Close banner leaked raw English error`
              );
              assert.ok(
                bannerText.includes('đang chạy'),
                `${vp.name}/vi: refused Close banner should be localized in Vietnamese (got: ${bannerText})`
              );
            } else {
              assert.ok(
                bannerText.toLowerCase().includes('still running'),
                `${vp.name}/en: refused Close banner should explain still running (got: ${bannerText})`
              );
            }
          }
        }
      }
    }

    // C-5 (Round 3): Address becomes ready ONLY after the 5th automatic /check (with a 503 error on check #4),
    // with ZERO clicks while the modal is open!
    activeScenario = 'being_prepared';
    checkPostCount = 0;
    fifthCheckMode = true;
    await cdp.eval(`window.__remountModal('vi', [100, 120, 140, 160, 180])`);
    await waitForSelector(cdp, '[data-testid="public-address-state-preparing"]');
    await waitForSelector(cdp, '[data-testid="public-address-state-working"]', 10000);
    fifthCheckMode = false;
    assert.ok(
      checkPostCount >= 5,
      `C-5: modal must keep polling past same state and check #4 error until check #5 becomes working (checkPostCount=${checkPostCount})`
    );

    // C-9: Verify all 5 previously missing error codes have distinct VI & EN messages (not generic fallback)
    const c9Codes = [
      'APPROVAL_CONFLICT',
      'APP_NOT_ACTIVE',
      'APP_WORKER_NOT_FOUND',
      'APP_WORKER_OWNERSHIP_UNVERIFIED',
      'CF_PAGINATION_LIMIT_EXCEEDED',
    ];
    for (const code of c9Codes) {
      const msgs = await cdp.eval(`({
        vi: window.__translateCode(${JSON.stringify(code)}, true),
        en: window.__translateCode(${JSON.stringify(code)}, false),
        viDef: window.__translateCode('UNKNOWN_FALLBACK_CODE', true),
        enDef: window.__translateCode('UNKNOWN_FALLBACK_CODE', false),
      })`);
      assert.notEqual(msgs.vi, msgs.viDef, `C-9: ${code} must have its own Vietnamese sentence`);
      assert.notEqual(msgs.en, msgs.enDef, `C-9: ${code} must have its own English sentence`);
    }

    assert.equal(cdp.pageErrors.length, 0, `Uncaught page errors: ${cdp.pageErrors.join('; ')}`);
  } finally {
    if (cdp) cdp.close();
    try {
      chrome.kill();
    } catch {
      // ignore
    }
    await vite.close();
    process.chdir(prevCwd);
    await new Promise((resolve) => apiServer.close(resolve));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});
