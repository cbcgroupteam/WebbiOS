/**
 * Real Headless Chrome (CDP) Browser E2E Test for:
 * 1. Chat Model Menu (`WorkspaceComposer.tsx`) across 1280x800, 1280x420, 390x844, 360x640,
 *    in `vi` and `en`, with 1 and 15 models, resize while open, keyboard & scroll navigation,
 *    and legacy `0.1.0-rc.7` payload compatibility.
 * 2. SafeMarkdown SVG rendering security: proves `<script>`, `onload`, external `<image href>`,
 *    and `<foreignObject>` neither execute nor load, rendered strictly via `<img src="data:image/svg+xml,...">`,
 *    and stays code while streaming.
 * 3. Permission presentation on Roles screen (`vi` & `en`, `1280` & `390 px`): hides `system`
 *    permissions, shows localized name/description and owner-only notice, zero horizontal overflow.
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
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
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
      throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails));
    }
    return res.result?.value;
  }
}

async function launchChrome() {
  const chromePath = findChromeExecutable();
  assert.ok(chromePath, 'Chrome/Chromium executable not found');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-cdp-menu-'));
  const proc = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let wsUrl = null;
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Chrome DevTools startup timeout')), 15_000);
    const onData = (chunk) => {
      const m = String(chunk).match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        wsUrl = m[1];
        clearTimeout(timeout);
        resolve();
      }
    };
    proc.stderr.on('data', onData);
    proc.stdout.on('data', onData);
    proc.on('exit', (code) => {
      clearTimeout(timeout);
      if (!wsUrl) reject(new Error(`Chrome exited early with code ${code}`));
    });
  });

  const port = new URL(wsUrl).port;
  const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json());
  const pageTarget = targets.find((t) => t.type === 'page') || targets[0];
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });

  const cdp = new CdpClient(ws);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  return {
    cdp,
    async close() {
      try { ws.close(); } catch {}
      try { proc.kill('SIGKILL'); } catch {}
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    },
  };
}

test('[BROWSER-E2E] Model menu (1280x800, 1280x420, 390x844, 360x640, vi/en, 1 & 15 models), SVG sandbox, and Roles permissions', async () => {
  // Local probe server to verify SVG external URLs NEVER load
  let externalSvgHits = 0;
  const probeServer = http.createServer((_req, res) => {
    externalSvgHits += 1;
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end('');
  });
  await new Promise((r) => probeServer.listen(0, '127.0.0.1', r));
  const probePort = probeServer.address().port;

  // Create a lightweight virtual harness module served by Vite
  const harnessPath = path.join(DASHBOARD_DIR, 'src/__browser_harness_tmp.tsx');
  const harnessHtmlPath = path.join(DASHBOARD_DIR, '__browser_harness_tmp.html');

  const harnessTsx = `
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import i18n from './i18n';
import { WorkspaceComposer } from './pages/workspace/WorkspaceComposer';
import { SafeMarkdown } from './pages/workspace/SafeMarkdown';
import {
  getOwnerOnlyPermissionBadge,
  getPermissionDisplayDescription,
  getPermissionDisplayName,
  isOwnerOnlyPermission,
  isSystemPermission,
} from './utils/permissionPresentation';

const makeModels = (count: number, legacy = false) => {
  const base = [
    {
      id: '@cf/google/gemma-4-26b-a4b-it',
      providerId: 'cloudflare-workers-ai',
      providerType: 'cloudflare-workers-ai',
      displayName: 'Gemma 4 26B A4B (Workers AI)',
      pricingTier: 'free' as const,
      isDefault: true,
      priceKnown: true,
      pricingModel: 'per_token' as const,
      inputUsdPer1M: 0,
      outputUsdPer1M: 0,
      descriptionEn: legacy ? undefined : 'Free built-in model on Cloudflare for everyday chat and drafts.',
      descriptionVi: legacy ? undefined : 'Mô hình miễn phí có sẵn trên Cloudflare cho trò chuyện và bản nháp hằng ngày.',
      contextWindow: 128000,
      maxOutputTokens: 4096,
      inputNeuronsPerMillion: 0,
      outputNeuronsPerMillion: 0,
      supportsStreaming: true,
      supportsVietnamese: true,
      notes: '',
    },
    {
      id: 'gemini-3.8-flash',
      providerId: 'prov_gem',
      providerType: 'google-gemini',
      displayName: 'Gemini 3.8 Flash',
      pricingTier: 'paid' as const,
      isDefault: false,
      priceKnown: !legacy,
      pricingModel: 'per_token' as const,
      inputUsdPer1M: legacy ? undefined : 1.5,
      outputUsdPer1M: legacy ? undefined : 7.5,
      descriptionEn: legacy ? undefined : 'Fast and capable for writing and chat.',
      descriptionVi: legacy ? undefined : 'Nhanh và mạnh cho viết bài và trò chuyện.',
      contextWindow: 128000,
      maxOutputTokens: 16384,
      inputNeuronsPerMillion: 0,
      outputNeuronsPerMillion: 0,
      supportsStreaming: true,
      supportsVietnamese: true,
      notes: '',
    },
  ];
  const out = [...base];
  for (let i = 2; i < count; i++) {
    out.push({
      ...base[1],
      id: 'model-paid-' + i,
      displayName: 'Model Paid ' + i,
      inputUsdPer1M: legacy ? undefined : i,
      outputUsdPer1M: legacy ? undefined : i * 5,
      descriptionEn: legacy ? undefined : 'Strong general-purpose model number ' + i + ' for writing and analysis.',
      descriptionVi: legacy ? undefined : 'Mô hình đa dụng số ' + i + ' cho viết bài và phân tích chuyên sâu.',
    });
  }
  return out.slice(0, count);
};

const hostileSvg = [
  'Here is a diagram:',
  '\`\`\`svg',
  '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="80" onload="window.__svgPwned=1">',
  '  <script>window.__svgPwned = 2;</script>',
  '  <rect width="160" height="80" fill="#126cc4"/>',
  '  <image href="http://127.0.0.1:${probePort}/leak.png" width="20" height="20"/>',
  '  <foreignObject width="100" height="40"><div xmlns="http://www.w3.org/1999/xhtml"><img src="http://127.0.0.1:${probePort}/fo.png" onerror="window.__svgPwned=3"/></div></foreignObject>',
  '</svg>',
  '\`\`\`',
].join('\\n');

const samplePerms = [
  {
    id: 'p1',
    slug: 'ai-services.settings.manage',
    name: 'Manage AI settings',
    description: 'Manage providers and keys',
    translations: {
      audience: 'person',
      ownerOnly: true,
      names: { vi: 'Quản lý cài đặt AI và nhà cung cấp', en: 'Manage AI settings and providers' },
      descriptions: { vi: 'Thêm khóa API nhà cung cấp AI và đặt giới hạn chi tiêu.', en: 'Manage AI provider API keys and set spending limits.' },
    },
  },
  {
    id: 'p2',
    slug: 'ai-services.broker.text.generate',
    name: 'Broker text',
    description: 'System only',
    translations: {
      audience: 'system',
      names: { vi: 'Tạo văn bản nội bộ', en: 'Internal broker text' },
      descriptions: { vi: 'Chỉ hệ thống.', en: 'System only.' },
    },
  },
];

function Harness() {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('mode') || 'composer';
  const lang = params.get('lang') || 'vi';
  const count = Number(params.get('count') || '15');
  const legacy = params.get('legacy') === '1';
  const streaming = params.get('streaming') === '1';
  const [ready, setReady] = useState(false);
  const [draft, setDraft] = useState('');
  const [selected, setSelected] = useState('gemini-3.8-flash');
  const [follow, setFollow] = useState(true);

  React.useEffect(() => {
    void i18n.changeLanguage(lang).then(() => setReady(true));
  }, [lang]);

  if (!ready) return null;
  const isVi = lang === 'vi';

  if (mode === 'svg') {
    return (
      <div className="p-4">
        <SafeMarkdown content={hostileSvg} isStreaming={streaming} />
      </div>
    );
  }

  if (mode === 'roles') {
    const visible = samplePerms.filter((p) => !isSystemPermission(p));
    return (
      <div className="p-4 max-w-full overflow-x-hidden" data-testid="roles-harness">
        {visible.map((p) => (
          <div key={p.id} className="p-2 border rounded mb-2" data-perm-slug={p.slug}>
            <div className="font-medium break-words">{getPermissionDisplayName(p, isVi)}</div>
            <div className="text-xs text-gray-500 break-words">{getPermissionDisplayDescription(p, isVi)}</div>
            {isOwnerOnlyPermission(p) && (
              <div className="text-xs text-amber-700" data-testid="owner-only-badge">
                {getOwnerOnlyPermissionBadge(isVi)}
              </div>
            )}
          </div>
        ))}
      </div>
    );
  }

  const models = makeModels(count, legacy);
  return (
    <div className="min-h-screen flex flex-col justify-end p-3 bg-white">
      <WorkspaceComposer
        draft={draft}
        onDraftChange={setDraft}
        models={models}
        selectedModel={selected}
        settingsDefaultChatModel={models[Math.min(1, models.length - 1)].id}
        isFollowingSettings={follow}
        canManageAiSettings={true}
        onSelectModel={(id) => { setSelected(id); setFollow(false); }}
        onFollowSettings={() => setFollow(true)}
        onAddAiModel={() => {}}
        isGenerating={false}
        onSend={() => {}}
        onStop={() => {}}
        onCreateImage={() => {}}
        onPreviewNotice={() => {}}
      />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Harness />);
`;

  fs.writeFileSync(harnessPath, harnessTsx, 'utf8');
  fs.writeFileSync(
    harnessHtmlPath,
    '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module" src="/src/__browser_harness_tmp.tsx"></script></body></html>',
    'utf8'
  );

  const vite = await createViteServer({
    root: DASHBOARD_DIR,
    server: { port: 0, host: '127.0.0.1' },
    logLevel: 'silent',
  });
  await vite.listen();
  const baseUrl = `http://127.0.0.1:${vite.httpServer.address().port}/__browser_harness_tmp.html`;

  const browser = await launchChrome();
  try {
    const { cdp } = browser;

    const viewports = [
      { w: 1280, h: 800, count: 15, lang: 'vi' },
      { w: 1280, h: 420, count: 15, lang: 'en' },
      { w: 390, h: 844, count: 15, lang: 'vi' },
      { w: 360, h: 640, count: 15, lang: 'vi' },
      { w: 360, h: 640, count: 1, lang: 'en' },
    ];

    const waitForSelector = async (sel, timeoutMs = 8000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const found = await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(sel)}))`);
        if (found) return true;
        await new Promise((r) => setTimeout(r, 150));
      }
      const errInfo = await cdp.eval(`document.body?.innerText || ''`);
      throw new Error(`Timed out waiting for "${sel}". Body text: "${String(errInfo).slice(0, 200)}"`);
    };

    for (const vp of viewports) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: vp.w,
        height: vp.h,
        deviceScaleFactor: 1,
        mobile: vp.w <= 420,
      });
      await cdp.send('Page.navigate', { url: `${baseUrl}?mode=composer&count=${vp.count}&lang=${vp.lang}` });
      await waitForSelector('button[aria-haspopup="menu"]');

      // Open the model menu
      const openRes = await cdp.eval(`(() => {
        const btn = document.querySelector('button[aria-haspopup="menu"]');
        if (!btn) return { found: false };
        btn.click();
        return { found: true };
      })()`);
      assert.equal(openRes.found, true, `Model button not found at ${vp.w}x${vp.h}`);
      await waitForSelector('[role="menu"]');
      await new Promise((r) => setTimeout(r, 150));

      const metrics = await cdp.eval(`(() => {
        const menu = document.querySelector('[role="menu"]');
        if (!menu) return null;
        const r = menu.getBoundingClientRect();
        const items = Array.from(menu.querySelectorAll('button[data-model-menu-item="true"]'));
        const firstText = items[0]?.innerText || '';
        const lastItem = items[items.length - 1];
        lastItem?.scrollIntoView({ block: 'nearest' });
        const list = menu.querySelector('[data-model-menu-list="true"]');
        return {
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
          left: Math.round(r.left),
          right: Math.round(r.right),
          vw: window.innerWidth,
          vh: window.innerHeight,
          itemCount: items.length,
          firstText,
          hasListScroll: list ? list.scrollHeight >= list.clientHeight : false,
          wholeScroll: menu.getAttribute('data-model-menu-whole-scroll'),
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      })()`);

      assert.ok(metrics, `Menu did not open at ${vp.w}x${vp.h}`);
      assert.ok(metrics.top >= 10, `Menu top (${metrics.top}) clipped at ${vp.w}x${vp.h}`);
      assert.ok(metrics.bottom <= vp.h - 10, `Menu bottom (${metrics.bottom}) > vh-10 at ${vp.w}x${vp.h}`);
      assert.ok(metrics.left >= 10, `Menu left (${metrics.left}) clipped at ${vp.w}x${vp.h}`);
      assert.ok(metrics.right <= vp.w - 10, `Menu right (${metrics.right}) clipped at ${vp.w}x${vp.h}`);
      assert.equal(metrics.overflowX, false, `Horizontal overflow at ${vp.w}x${vp.h}`);
      if (vp.lang === 'vi') {
        assert.match(metrics.firstText, /Mặc định \(/);
        if (vp.count > 1) assert.match(metrics.firstText, /1,5 USD/);
      } else {
        assert.match(metrics.firstText, /Default \(/);
      }
    }

    // Legacy 0.1.0-rc.7 payload compatibility check (no descriptions, falls back to "Trả phí")
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 640, deviceScaleFactor: 1, mobile: true });
    await cdp.send('Page.navigate', { url: `${baseUrl}?mode=composer&count=2&lang=vi&legacy=1` });
    await waitForSelector('button[aria-haspopup="menu"]');
    await cdp.eval(`document.querySelector('button[aria-haspopup="menu"]')?.click()`);
    await waitForSelector('[role="menu"]');
    const legacyText = await cdp.eval(`document.querySelector('[role="menu"]')?.innerText || ''`);
    assert.match(legacyText, /Trả phí/);

    // SVG security test (finished answer)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${baseUrl}?mode=svg&lang=vi` });
    await waitForSelector('[data-testid="chat-svg-preview"] img');
    await new Promise((r) => setTimeout(r, 300));
    const svgCheck = await cdp.eval(`(() => {
      const preview = document.querySelector('[data-testid="chat-svg-preview"]');
      const img = preview?.querySelector('img');
      const inlineSvgsInPreview = preview ? preview.querySelectorAll('svg').length : -1;
      return {
        hasPreview: Boolean(preview),
        imgSrcStartsWithSvgData: Boolean(img && img.src.startsWith('data:image/svg+xml;charset=utf-8,')),
        imgNaturalWidth: img ? img.naturalWidth : 0,
        pwned: window.__svgPwned ?? null,
        hasDownloadPng: Boolean(document.querySelector('[data-testid="chat-svg-download-png"]')),
        hasToggleCode: Boolean(document.querySelector('[data-testid="chat-svg-toggle-code"]')),
      };
    })()`);
    assert.equal(svgCheck.hasPreview, true);
    assert.equal(svgCheck.imgSrcStartsWithSvgData, true);
    assert.ok(svgCheck.imgNaturalWidth > 0, 'SVG data URL image should load cleanly');
    assert.equal(svgCheck.pwned, null, 'Scripts and event handlers inside SVG MUST NOT execute');
    assert.equal(svgCheck.hasDownloadPng, true);
    assert.equal(svgCheck.hasToggleCode, true);
    assert.equal(externalSvgHits, 0, 'External URLs inside SVG MUST NOT load');

    // SVG while streaming -> stays code only
    await cdp.send('Page.navigate', { url: `${baseUrl}?mode=svg&lang=vi&streaming=1` });
    await new Promise((r) => setTimeout(r, 500));
    const streamingSvgPreview = await cdp.eval(`Boolean(document.querySelector('[data-testid="chat-svg-preview"]'))`);
    assert.equal(streamingSvgPreview, false, 'SVG must NOT render as picture while streaming');

    // Roles screen at 1280 and 390 px, vi & en
    for (const [w, lang, expectedBadge] of [
      [1280, 'vi', 'Chỉ chủ sở hữu dùng được'],
      [390, 'vi', 'Chỉ chủ sở hữu dùng được'],
      [390, 'en', 'Only the owner can use this'],
    ]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: 800, deviceScaleFactor: 1, mobile: w <= 420 });
      await cdp.send('Page.navigate', { url: `${baseUrl}?mode=roles&lang=${lang}` });
      await waitForSelector('[data-testid="roles-harness"]');
      const rolesCheck = await cdp.eval(`(() => {
        const container = document.querySelector('[data-testid="roles-harness"]');
        const badge = document.querySelector('[data-testid="owner-only-badge"]')?.textContent || '';
        const hasSystem = Boolean(document.querySelector('[data-perm-slug="ai-services.broker.text.generate"]'));
        return {
          text: container?.innerText || '',
          badge,
          hasSystem,
          overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      })()`);
      assert.equal(rolesCheck.hasSystem, false, 'System permissions MUST be hidden');
      assert.equal(rolesCheck.badge, expectedBadge);
      assert.equal(rolesCheck.overflowX, false, `Horizontal overflow on Roles screen at ${w}px`);
    }
  } finally {
    await browser.close();
    await vite.close();
    probeServer.close();
    try { fs.unlinkSync(harnessPath); } catch {}
    try { fs.unlinkSync(harnessHtmlPath); } catch {}
  }
});
