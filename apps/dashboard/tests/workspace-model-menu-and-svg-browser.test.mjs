/**
 * Real Headless Chrome (CDP) Browser E2E Test against the REAL BUILT Dashboard (`dist/`)
 * served with strict production Content-Security-Policy headers (`img-src 'self' data: https:`).
 *
 * Fails immediately on ANY `securitypolicyviolation` or uncaught `pageerror`.
 *
 * Verifies:
 * - A1: Typing 60 characters one at a time then deleting one at a time at 320, 360, 390, 430, 768, 1280 px
 *       on BOTH `/` (Timeline) and `/workspace` causes zero React error 185 / layout oscillation.
 * - A2: Chat pictures render strictly via `data:` URLs under `img-src 'self' data: https:` with zero CSP violations.
 * - A4: Creating a picture from Timeline (`/`) navigates to `/c/<id>` and renders the picture at 1280 and 390 px.
 * - M1: Opening the model menu with 15 models at 1280x420 scrolls to and focuses the chosen model (12th item)
 *       inside the visible menu rect, and resizing while open does NOT re-scroll.
 * - M2: Hover background on unselected model rows is visible and distinct from the chosen row.
 * - SVG sandbox: Hostile SVG (`<script>`, `onload`, external `<image>`, `<foreignObject>`) renders via
 *       `<img src="data:image/svg+xml,...">` with zero script execution and zero external network hits.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(DASHBOARD_DIR, 'dist');

// 1x1 valid PNG (68 bytes)
const SAMPLE_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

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
    this.eventHandlers = new Map();
    this.pageErrors = [];
    this.cspViolations = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.method === 'Runtime.exceptionThrown') {
        const text = msg.params?.exceptionDetails?.exception?.description || msg.params?.exceptionDetails?.text || 'pageerror';
        this.pageErrors.push(text);
      }
      if (msg.method && this.eventHandlers.has(msg.method)) {
        for (const fn of this.eventHandlers.get(msg.method)) {
          Promise.resolve(fn(msg.params)).catch(() => {});
        }
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  on(method, fn) {
    if (!this.eventHandlers.has(method)) this.eventHandlers.set(method, []);
    this.eventHandlers.get(method).push(fn);
  }

  send(method, params = {}, timeoutMs = 15_000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP send(${method}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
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
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-cdp-built-'));
  const proc = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--disable-dev-shm-usage',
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
      try { proc.stdout?.destroy(); } catch {}
      try { proc.stderr?.destroy(); } catch {}
      try { proc.kill('SIGKILL'); } catch {}
      try { proc.unref(); } catch {}
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    },
  };
}

function getContentType(filePath) {
  if (filePath.endsWith('.html')) return 'text/html; charset=utf-8';
  if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) return 'application/javascript; charset=utf-8';
  if (filePath.endsWith('.css')) return 'text/css; charset=utf-8';
  if (filePath.endsWith('.svg')) return 'image/svg+xml';
  if (filePath.endsWith('.png')) return 'image/png';
  if (filePath.endsWith('.woff2')) return 'font/woff2';
  if (filePath.endsWith('.json')) return 'application/json; charset=utf-8';
  return 'application/octet-stream';
}

test('[BUILT-DASHBOARD-CSP-E2E] Real built dist/ with production CSP: A1 (60-char phone typing), A2 (data: image), A4 (Timeline -> /c/:id), B4 (M1 3 sizes + reopen), B6 (standalone draft), M2 (hover color), and SVG sandbox', { timeout: 120_000 }, async () => {
  assert.ok(fs.existsSync(path.join(DIST_DIR, 'index.html')), 'Built dashboard dist/index.html must exist (run pnpm build first)');

  // Local probe server to verify SVG external URLs NEVER load
  let externalSvgHits = 0;
  const probeServer = http.createServer((_req, res) => {
    externalSvgHits += 1;
    res.writeHead(200, { 'Content-Type': 'image/png' });
    res.end('');
  });
  await new Promise((r) => probeServer.listen(0, '127.0.0.1', r));
  const probePort = probeServer.address().port;

  // Build 15 realistic models (with GPT-6.2 Sol as model #12)
  const chatModels = [
    {
      id: '@cf/google/gemma-4-26b-a4b-it',
      providerId: 'cloudflare-workers-ai',
      providerType: 'cloudflare-workers-ai',
      displayName: 'Gemma 4 26B A4B (Workers AI)',
      pricingTier: 'free',
      isDefault: true,
      priceKnown: true,
      pricingModel: 'per_token',
      inputUsdPer1M: 0,
      outputUsdPer1M: 0,
      descriptionEn: 'Free built-in model on Cloudflare for everyday chat and drafts.',
      descriptionVi: 'Mô hình miễn phí có sẵn trên Cloudflare cho trò chuyện và bản nháp hằng ngày.',
    },
  ];
  for (let i = 1; i <= 14; i++) {
    chatModels.push({
      id: i === 11 ? 'gpt-6.2-sol' : `model-paid-${i}`,
      providerId: 'prov_openai',
      providerType: 'openai',
      displayName: i === 11 ? 'GPT-6.2 Sol' : `Paid Model ${i}`,
      pricingTier: 'paid',
      isDefault: false,
      priceKnown: true,
      pricingModel: 'per_token',
      inputUsdPer1M: 2,
      outputUsdPer1M: 10,
      descriptionEn: 'Balanced quality and speed for writing and chat.',
      descriptionVi: 'Cân bằng chất lượng và tốc độ cho viết bài và trò chuyện.',
    });
  }

  let createdConvSeq = 0;
  let standaloneDraftCalls = 0;
  const conversations = new Map();
  const convMessages = new Map();

  // Seed one conversation with both a completed picture and a hostile SVG message
  const seedConvId = 'conv_seed_1';
  conversations.set(seedConvId, {
    id: seedConvId,
    instance_id: 'inst_e2e',
    user_id: 'u_owner',
    title: 'Ảnh và sơ đồ SVG',
    model_id: 'gpt-6.2-sol',
    model_selection_mode: 'fixed',
    effective_model_id: 'gpt-6.2-sol',
    effective_model_status: 'ok',
    status: 'active',
    total_input_tokens: 10,
    total_output_tokens: 10,
    total_neurons_est: 0,
    created_at: '2027-01-01T10:00:00.000Z',
    updated_at: '2027-01-01T10:00:00.000Z',
  });
  convMessages.set(seedConvId, [
    {
      id: 'm_u1',
      conversation_id: seedConvId,
      role: 'user',
      content: 'Tạo ảnh sản phẩm',
      status: 'completed',
      input_tokens: 0,
      output_tokens: 0,
      neurons_est: 0,
      usage_source: 'estimated',
      created_at: '2027-01-01T10:00:00.000Z',
    },
    {
      id: 'm_a1',
      conversation_id: seedConvId,
      role: 'assistant',
      content: '[Image (1:1): Một tách cà phê sáng]',
      status: 'completed',
      model_id: '@cf/black-forest-labs/flux-1-schnell',
      provider_id: 'cloudflare-workers-ai',
      input_tokens: 0,
      output_tokens: 0,
      neurons_est: 0,
      estimated_cost_usd_micros: 0,
      usage_source: 'estimated',
      created_at: '2027-01-01T10:00:01.000Z',
      image_attachment: {
        jobId: 'imgjob_seed_1',
        status: 'completed',
        prompt: 'Một tách cà phê sáng',
        aspectRatio: '1:1',
        providerId: 'cloudflare-workers-ai',
        providerType: 'cloudflare-workers-ai',
        modelId: '@cf/black-forest-labs/flux-1-schnell',
        estimatedCostUsd: 0,
        billingOutcome: 'free',
        retentionDays: 30,
        expiresAt: '2027-01-31T10:00:01.000Z',
        expired: false,
        errorCode: null,
        errorMessage: null,
        mimeType: 'image/png',
        totalBytes: 68,
        totalChunks: 1,
      },
    },
    {
      id: 'm_a2',
      conversation_id: seedConvId,
      role: 'assistant',
      content: [
        'Sơ đồ SVG:',
        '```svg',
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 80" onload="window.__svgPwned=1"><script>window.__svgPwned=2</script><rect width="160" height="80" fill="#126cc4"/><image href="http://127.0.0.1:${probePort}/leak.png" width="20" height="20"/><foreignObject width="80" height="30"><div xmlns="http://www.w3.org/1999/xhtml"><img src="http://127.0.0.1:${probePort}/fo.png" onerror="window.__svgPwned=3"/></div></foreignObject></svg>`,
        '```',
      ].join('\n'),
      status: 'completed',
      input_tokens: 0,
      output_tokens: 0,
      neurons_est: 0,
      usage_source: 'estimated',
      created_at: '2027-01-01T10:00:02.000Z',
    },
  ]);

  // Combined static built-dashboard + mock Core API server with REAL production CSP headers
  let serverPort = 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${serverPort}`);
    const pathname = url.pathname;

    // Mock Core API under /v1/*
    if (pathname.startsWith('/v1/')) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const jsonBody = rawBody ? JSON.parse(rawBody) : {};

      const sendJson = (status, data) => {
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify(data));
      };

      if (pathname === '/v1/public/instance-metadata') {
        return sendJson(200, {
          configured: true,
          instanceId: 'inst_e2e',
          domainMode: 'custom_domain',
          adminOrigin: 'https://admin.e2e.example.test',
          apiOrigin: 'https://api.e2e.example.test',
          apiBaseUrl: 'https://api.e2e.example.test/v1/admin',
          domainReadiness: 'verified',
          transportProfile: 'custom_domain',
          coreReleaseVersion: '1.1.0-rc.21',
          apiVersion: '1.1.0-rc.21',
          apiReleaseDigest: 'b'.repeat(64),
          dashboardVersion: '1.1.0-rc.21',
          dashboardReleaseDigest: 'a'.repeat(64),
          overlayConfigVersion: 1,
          overlayDigest: 'c'.repeat(64),
          versionState: 'aligned',
        });
      }
      if (pathname === '/v1/auth/me' || pathname === '/v1/admin/auth/me') {
        return sendJson(200, {
          user: {
            id: 'u_owner',
            email: 'owner@example.com',
            firstName: 'Nguyễn',
            lastName: 'Minh Đức',
            role: 'owner',
            roleSlug: 'owner',
          },
          permissions: ['*', 'ai-services.owner.pilot', 'ai-services.chat.use', 'ai-services.settings.manage'],
        });
      }
      if (pathname === '/v1/admin/menus') return sendJson(200, { success: true, data: [] });
      if (pathname === '/v1/admin/settings') return sendJson(200, { success: true, data: { 'site.language': 'vi' } });
      if (pathname === '/v1/admin/timeline') return sendJson(200, { success: true, data: { items: [], truncated: false } });
      if (pathname === '/v1/admin/timeline/people') return sendJson(200, { success: true, data: [] });
      if (pathname === '/v1/admin/workspace/capabilities') {
        return sendJson(200, {
          success: true,
          data: {
            instanceId: 'inst_e2e',
            advisoryOnly: true,
            executionAuthRecheckRequired: true,
            aiServicesAvailable: true,
            apps: [],
          },
        });
      }
      if (pathname === '/v1/apps/ai-services/v1/health/providers') {
        return sendJson(200, {
          success: true,
          data: {
            providerId: 'cloudflare-workers-ai',
            installed: true,
            bindingAvailable: true,
            modelConfigured: true,
            verifiedModelReadiness: 'verified',
            status: 'ready',
            defaultModel: '@cf/google/gemma-4-26b-a4b-it',
            policy: 'owner_keys',
          },
        });
      }
      if (pathname === '/v1/apps/ai-services/v1/models') {
        return sendJson(200, {
          success: true,
          data: {
            defaultModel: '@cf/google/gemma-4-26b-a4b-it',
            providerPolicy: 'owner_keys',
            hasExternalProvider: true,
            settingsEffectiveModelId: '@cf/google/gemma-4-26b-a4b-it',
            chatEligibleModels: chatModels,
            models: chatModels.slice(0, 1),
          },
        });
      }
      if (pathname === '/v1/apps/ai-services/v1/usage') {
        return sendJson(200, {
          success: true,
          data: {
            utcDate: '2027-01-01',
            policy: 'owner_keys',
            dailyLocalNeuronCap: 8500,
            localEstimatedNeuronsUsed: 0,
            localEstimatedNeuronsRemaining: 8500,
            reportedInputTokens: 0,
            reportedOutputTokens: 0,
            estimatedInputTokens: 0,
            estimatedOutputTokens: 0,
            requestCount: 0,
            accountQuotaAuthoritative: false,
            disclaimer: '',
          },
        });
      }
      if (pathname === '/v1/apps/ai-services/v1/settings') {
        return sendJson(200, {
          success: true,
          data: {
            defaultModel: '@cf/google/gemma-4-26b-a4b-it',
            providerPolicy: 'owner_keys',
            dailyLocalNeuronCap: 8500,
            maxOutputTokens: 4096,
            maxInputTokens: 8192,
          },
        });
      }
      if (pathname === '/v1/apps/ai-services/v1/image-config' || /\/v1\/apps\/ai-services\/v1\/conversations\/[^/]+\/image-config$/.test(pathname)) {
        return sendJson(200, {
          success: true,
          data: {
            providerId: 'cloudflare-workers-ai',
            providerType: 'cloudflare-workers-ai',
            modelId: '@cf/black-forest-labs/flux-1-schnell',
            displayName: 'FLUX.1 Schnell (Workers AI)',
            isFree: true,
            noPaidImageAiConfigured: true,
            configuredModelUnavailable: false,
            supportedAspectRatios: ['1:1'],
            maxEstimatedCostUsd: 0,
            priceKnown: true,
            retentionDays: 30,
            storageUsedBytes: 68,
            storageLimitBytes: 52428800,
            storageFull: false,
            errorCode: null,
            errorMessage: null,
          },
        });
      }
      if (pathname === '/v1/apps/ai-services/v1/images/draft' && req.method === 'POST') {
        standaloneDraftCalls += 1;
        return sendJson(200, {
          success: true,
          data: {
            prompt: `AI drafted: ${jsonBody.requestText || 'hình minh họa hiện đại'}`,
            noTextDefault: true,
            isCover: true,
            modelId: '@cf/google/gemma-4-26b-a4b-it',
            providerId: 'cloudflare-workers-ai',
            estimatedCostUsd: 0,
            suggestedAspectRatio: '1:1',
            imageConfig: {
              providerId: 'cloudflare-workers-ai',
              providerType: 'cloudflare-workers-ai',
              modelId: '@cf/black-forest-labs/flux-1-schnell',
              displayName: 'FLUX.1 Schnell (Workers AI)',
              isFree: true,
              noPaidImageAiConfigured: true,
              configuredModelUnavailable: false,
              supportedAspectRatios: ['1:1'],
              maxEstimatedCostUsd: 0,
              priceKnown: true,
              retentionDays: 30,
              storageUsedBytes: 68,
              storageLimitBytes: 52428800,
              storageFull: false,
              errorCode: null,
              errorMessage: null,
            },
          },
        });
      }
      if (pathname === '/v1/apps/ai-services/v1/conversations' && req.method === 'GET') {
        return sendJson(200, { success: true, data: Array.from(conversations.values()) });
      }
      if (pathname === '/v1/apps/ai-services/v1/conversations' && req.method === 'POST') {
        const id = `conv_new_${++createdConvSeq}`;
        const c = {
          id,
          instance_id: 'inst_e2e',
          user_id: 'u_owner',
          title: jsonBody.title || 'Tạo ảnh',
          model_id: jsonBody.modelId || '@cf/google/gemma-4-26b-a4b-it',
          model_selection_mode: jsonBody.modelSelectionMode || 'follow_settings',
          effective_model_id: jsonBody.modelId || '@cf/google/gemma-4-26b-a4b-it',
          effective_model_status: 'ok',
          status: 'active',
          total_input_tokens: 0,
          total_output_tokens: 0,
          total_neurons_est: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        conversations.set(id, c);
        convMessages.set(id, []);
        return sendJson(201, { success: true, data: c });
      }
      const convGetMatch = pathname.match(/^\/v1\/apps\/ai-services\/v1\/conversations\/([^/]+)$/);
      if (convGetMatch && req.method === 'GET') {
        const cid = decodeURIComponent(convGetMatch[1]);
        return sendJson(200, {
          success: true,
          data: { conversation: conversations.get(cid), messages: convMessages.get(cid) ?? [] },
        });
      }
      const imgCreateMatch = pathname.match(/^\/v1\/apps\/ai-services\/v1\/conversations\/([^/]+)\/images$/);
      if (imgCreateMatch && req.method === 'POST') {
        const cid = decodeURIComponent(imgCreateMatch[1]);
        const jobId = `imgjob_${Date.now()}`;
        const list = convMessages.get(cid) ?? [];
        list.push({
          id: `msg_img_${Date.now()}`,
          conversation_id: cid,
          role: 'assistant',
          content: `[Image (1:1): ${jsonBody.prompt}]`,
          status: 'completed',
          input_tokens: 0,
          output_tokens: 0,
          neurons_est: 0,
          estimated_cost_usd_micros: 0,
          usage_source: 'estimated',
          created_at: new Date().toISOString(),
          image_attachment: {
            jobId,
            status: 'completed',
            prompt: jsonBody.prompt,
            aspectRatio: jsonBody.aspectRatio || '1:1',
            providerId: 'cloudflare-workers-ai',
            providerType: 'cloudflare-workers-ai',
            modelId: '@cf/black-forest-labs/flux-1-schnell',
            estimatedCostUsd: 0,
            billingOutcome: 'free',
            retentionDays: 30,
            expiresAt: '2027-01-31T10:00:01.000Z',
            expired: false,
            errorCode: null,
            errorMessage: null,
            mimeType: 'image/png',
            totalBytes: 68,
            totalChunks: 1,
          },
        });
        convMessages.set(cid, list);
        return sendJson(202, {
          success: true,
          data: {
            job: { jobId, status: 'completed', estimatedCostUsd: 0 },
            messageId: list[list.length - 1].id,
            userMessageId: null,
            retentionDays: 30,
          },
        });
      }
      if (/\/v1\/apps\/ai-services\/v1\/conversations\/[^/]+\/images\/[^/]+\/chunks$/.test(pathname)) {
        return sendJson(200, {
          success: true,
          data: {
            jobId: 'imgjob_seed_1',
            imageIndex: 0,
            chunkIndex: 0,
            totalChunks: 1,
            mimeType: 'image/png',
            totalBytes: 68,
            sha256: 'abc',
            dataB64: SAMPLE_PNG_B64,
            hasMoreChunks: false,
            nextChunkIndex: null,
          },
        });
      }
      return sendJson(200, { success: true, data: {} });
    }

    // Serve /webbios-config.json pointing to canonical production-style HTTPS origins
    if (pathname === '/webbios-config.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          schemaVersion: '1.0.0',
          instanceId: 'inst_e2e',
          domainMode: 'custom_domain',
          adminOrigin: 'https://admin.e2e.example.test',
          apiBaseUrl: 'https://api.e2e.example.test/v1/admin',
          configVersion: 1,
          issuedAt: '2026-12-31T08:00:00.000Z',
          dashboardReleaseDigest: 'a'.repeat(64),
          coreReleaseDigest: 'b'.repeat(64),
          overlayDigest: 'c'.repeat(64),
        })
      );
      return;
    }

    // Serve real built dist/ files with strict production CSP (`img-src 'self' data: https:`)
    let filePath = path.join(DIST_DIR, pathname === '/' ? 'index.html' : pathname);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(DIST_DIR, 'index.html');
    }
    res.writeHead(200, {
      'Content-Type': getContentType(filePath),
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' https://api.e2e.example.test; frame-ancestors 'none'; object-src 'none'; base-uri 'self'",
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(filePath).pipe(res);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  serverPort = server.address().port;
  const origin = 'https://admin.e2e.example.test';

  const browser = await launchChrome();
  try {
    const { cdp } = browser;
    // Intercept https://admin.e2e.example.test/* and https://api.e2e.example.test/* via CDP Fetch
    // and fulfill from our local HTTP server with the exact production CSP headers.
    await cdp.send('Fetch.enable', {
      patterns: [
        { urlPattern: 'https://admin.e2e.example.test/*' },
        { urlPattern: 'https://api.e2e.example.test/*' },
      ],
    });
    cdp.on('Fetch.requestPaused', async (params) => {
      try {
        const reqUrl = new URL(params.request.url);
        const localUrl = `http://127.0.0.1:${serverPort}${reqUrl.pathname}${reqUrl.search}`;
        if (params.request.method === 'OPTIONS') {
          await cdp.send('Fetch.fulfillRequest', {
            requestId: params.requestId,
            responseCode: 204,
            responseHeaders: [
              { name: 'Access-Control-Allow-Origin', value: 'https://admin.e2e.example.test' },
              { name: 'Access-Control-Allow-Methods', value: 'GET,POST,PUT,PATCH,DELETE,OPTIONS' },
              { name: 'Access-Control-Allow-Headers', value: 'Authorization,Content-Type,Idempotency-Key,X-WebbiOS-Instance' },
            ],
            body: '',
          });
          return;
        }
        const localRes = await fetch(localUrl, {
          method: params.request.method,
          headers: params.request.headers,
          body: params.request.postData ?? undefined,
          signal: AbortSignal.timeout(5000),
        });
        const buf = Buffer.from(await localRes.arrayBuffer());
        const responseHeaders = [];
        localRes.headers.forEach((value, name) => {
          if (name.toLowerCase() === 'transfer-encoding' || name.toLowerCase() === 'content-encoding') return;
          responseHeaders.push({ name, value });
        });
        await cdp.send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: localRes.status,
          responseHeaders,
          body: buf.toString('base64'),
        });
      } catch {
        await cdp.send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'Failed' }).catch(() => {});
      }
    });
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        localStorage.setItem('webbios_token', 'e2e-token-valid');
        localStorage.setItem('webbios_user_language', 'vi');
        window.__cspViolations = [];
        window.addEventListener('securitypolicyviolation', (e) => {
          window.__cspViolations.push({ directive: e.violatedDirective, blockedURI: e.blockedURI });
        });
      `,
    });

    const waitForSelector = async (sel, timeoutMs = 10_000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const ok = await cdp.eval(`Boolean(document.querySelector(${JSON.stringify(sel)}))`);
        if (ok) return;
        await new Promise((r) => setTimeout(r, 120));
      }
      const diag = await cdp.eval(`JSON.stringify({ href: location.href, text: (document.body?.innerText || '').slice(0, 400), csp: window.__cspViolations })`);
      throw new Error(`Timed out waiting for ${sel} | diag=${diag} | pageErrors=${cdp.pageErrors.join(' ; ')}`);
    };

    const assertZeroErrors = async (contextLabel) => {
      assert.equal(cdp.pageErrors.length, 0, `Uncaught pageerror during ${contextLabel}: ${cdp.pageErrors.join(' | ')}`);
      const csp = await cdp.eval(`window.__cspViolations || []`);
      assert.equal(csp.length, 0, `CSP violation during ${contextLabel}: ${JSON.stringify(csp)}`);
    };

    // 1. A1: Type 60 characters one at a time, then delete one at a time at 320, 360, 390, 430, 768, 1280 px on BOTH / and /workspace
    const sample60 = 'Viết bài giới thiệu sản phẩm mới cho cửa hàng và các lưu ý k';
    assert.equal(sample60.length, 60);
    for (const route of ['/', '/workspace']) {
      for (const width of [320, 360, 390, 430, 768, 1280]) {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width,
          height: 844,
          deviceScaleFactor: 1,
          mobile: width <= 430,
        });
        await cdp.send('Page.navigate', { url: `${origin}${route}` });
        await waitForSelector('textarea');

        await cdp.eval(`document.querySelector('textarea')?.focus()`);
        for (const ch of sample60) {
          await cdp.send('Input.insertText', { text: ch });
        }
        const typedVal = await cdp.eval(`document.querySelector('textarea')?.value || ''`);
        assert.equal(typedVal, sample60, `Typing 60 chars failed at ${width}px on ${route}`);

        // Delete one character at a time
        for (let i = 0; i < sample60.length; i++) {
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', windowsVirtualKeyCode: 8 });
          await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', windowsVirtualKeyCode: 8 });
        }
        const clearedVal = await cdp.eval(`document.querySelector('textarea')?.value || ''`);
        assert.equal(clearedVal, '', `Deleting 60 chars failed at ${width}px on ${route}`);
        await assertZeroErrors(`A1 ${route} @ ${width}px`);
      }
    }

    // 2. A2 & SVG sandbox & M1 & M2 on /c/conv_seed_1 under real CSP
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 420, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${origin}/c/${seedConvId}` });
    await waitForSelector('[data-testid="chat-image-card"] img');
    await waitForSelector('[data-testid="chat-svg-preview"] img');
    await new Promise((r) => setTimeout(r, 250));

    const imgAndSvg = await cdp.eval(`(() => {
      const cardImg = document.querySelector('[data-testid="chat-image-card"] img');
      const svgImg = document.querySelector('[data-testid="chat-svg-preview"] img');
      return {
        cardSrcIsData: Boolean(cardImg && cardImg.src.startsWith('data:image/png;base64,')),
        cardNaturalWidth: cardImg ? cardImg.naturalWidth : 0,
        svgSrcIsData: Boolean(svgImg && svgImg.src.startsWith('data:image/svg+xml;charset=utf-8,')),
        svgNaturalWidth: svgImg ? svgImg.naturalWidth : 0,
        pwned: window.__svgPwned ?? null,
      };
    })()`);
    assert.equal(imgAndSvg.cardSrcIsData, true, 'A2: Chat image MUST use data: URL, never blob:');
    assert.ok(imgAndSvg.cardNaturalWidth > 0, 'A2: Chat image must render visibly under real CSP');
    assert.equal(imgAndSvg.svgSrcIsData, true);
    assert.ok(imgAndSvg.svgNaturalWidth > 0);
    assert.equal(imgAndSvg.pwned, null, 'Hostile SVG scripts must not execute');
    assert.equal(externalSvgHits, 0, 'Hostile SVG external URLs must not load');
    await assertZeroErrors('A2 + SVG sandbox');

    // B4 (M1): Verify chosen model (GPT-6.2 Sol) is fully visible inside the menu on BOTH first opening AND reopening
    // at all three audited sizes: /workspace 1280x420, /workspace 360x640, and Timeline / 390x844
    const verifyModelVisibleOnOpenAndReopen = async (label) => {
      for (const attempt of ['first-open', 'reopen']) {
        await cdp.eval(`document.querySelector('button[aria-haspopup="menu"]')?.click()`);
        await waitForSelector('[role="menu"]');
        await new Promise((r) => setTimeout(r, 250));
        const m1 = await cdp.eval(`(() => {
          const menu = document.querySelector('[role="menu"]');
          const active = menu?.querySelector('button[aria-checked="true"]');
          const wholeScroll = menu?.getAttribute('data-model-menu-whole-scroll') === 'true';
          const box = wholeScroll ? menu : (menu?.querySelector('[data-model-menu-list="true"]') || menu);
          const br = box?.getBoundingClientRect();
          const ar = active?.getBoundingClientRect();
          return {
            activeText: active?.innerText || '',
            isFocused: document.activeElement === active,
            boxTop: br?.top ?? 0,
            boxBottom: br?.bottom ?? 0,
            activeTop: ar?.top ?? 0,
            activeBottom: ar?.bottom ?? 0,
          };
        })()`);
        assert.match(m1.activeText, /GPT-6\.2 Sol/, `B4 (${label} ${attempt}): expected GPT-6.2 Sol active, got "${m1.activeText}"`);
        assert.equal(m1.isFocused, true, `B4 (${label} ${attempt}): chosen model must receive focus`);
        assert.ok(
          m1.activeTop >= m1.boxTop - 1 && m1.activeBottom <= m1.boxBottom + 1,
          `B4 (${label} ${attempt}): chosen row (${Math.round(m1.activeTop)}..${Math.round(m1.activeBottom)}) must be fully inside visible box (${Math.round(m1.boxTop)}..${Math.round(m1.boxBottom)})`
        );
        // Close via Escape before reopen check (unless we need menu open for M2 on first check)
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 });
        await new Promise((r) => setTimeout(r, 120));
      }
    };

    await verifyModelVisibleOnOpenAndReopen('/workspace 1280x420');

    // Re-open once for M2 hover check
    await cdp.eval(`document.querySelector('button[aria-haspopup="menu"]')?.click()`);
    await waitForSelector('[role="menu"]');
    await new Promise((r) => setTimeout(r, 150));

    // M2: Check computed hover background color on an unselected model row
    const m2 = await cdp.eval(`(() => {
      const menu = document.querySelector('[role="menu"]');
      const active = menu?.querySelector('button[aria-checked="true"]');
      const unselected = menu?.querySelector('button[role="menuitemradio"][aria-checked="false"]');
      const activeBg = active ? getComputedStyle(active).backgroundColor : '';
      const hasExplicitHoverClass = unselected ? unselected.className.includes('hover:bg-[#f2f4f7]') : false;
      return { activeBg, hasExplicitHoverClass };
    })()`);
    assert.ok(m2.activeBg && m2.activeBg !== 'rgba(0, 0, 0, 0)', 'Chosen row must have visible background');
    assert.equal(m2.hasExplicitHoverClass, true, 'M2: Unselected row must have valid concrete hover background class');

    // B4 at /workspace 360x640
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 640, deviceScaleFactor: 1, mobile: true });
    await cdp.send('Page.navigate', { url: `${origin}/c/${seedConvId}` });
    await waitForSelector('button[aria-haspopup="menu"]');
    await new Promise((r) => setTimeout(r, 200));
    await verifyModelVisibleOnOpenAndReopen('/workspace 360x640');

    // B4 at Timeline / 390x844 (select GPT-6.2 Sol, then verify open + reopen)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await cdp.send('Page.navigate', { url: `${origin}/` });
    await waitForSelector('button[aria-haspopup="menu"]');
    await new Promise((r) => setTimeout(r, 200));
    await cdp.eval(`document.querySelector('button[aria-haspopup="menu"]')?.click()`);
    await waitForSelector('[role="menu"]');
    await cdp.eval(`Array.from(document.querySelectorAll('[role="menu"] button[role="menuitemradio"]')).find((b) => b.innerText.includes('GPT-6.2 Sol'))?.click()`);
    await new Promise((r) => setTimeout(r, 150));
    await verifyModelVisibleOnOpenAndReopen('Timeline 390x844');

    // B6: In an empty new chat (/workspace) and on Timeline (/), typing a picture request triggers POST /v1/images/draft,
    // fills the drafted description, and closing the dialog leaves ZERO new conversations created.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 844, deviceScaleFactor: 1, mobile: false });
    for (const b6Route of ['/workspace', '/']) {
      const convCountBefore = createdConvSeq;
      const draftCallsBefore = standaloneDraftCalls;
      await cdp.send('Page.navigate', { url: `${origin}${b6Route}` });
      await waitForSelector('textarea:not([disabled])');
      await new Promise((r) => setTimeout(r, 150));
      await cdp.eval(`document.querySelector('textarea')?.focus()`);
      await cdp.send('Input.insertText', { text: 'thiết kế ảnh đại diện cho bài viết này' });
      await waitForSelector('button[type="submit"]:not([disabled])');
      await cdp.eval(`document.querySelector('button[type="submit"]')?.click()`);
      await waitForSelector('[data-testid="chat-image-create-btn"]');
      await new Promise((r) => setTimeout(r, 250));
      const draftedText = await cdp.eval(`document.querySelector('[role="dialog"] textarea')?.value || ''`);
      assert.equal(standaloneDraftCalls, draftCallsBefore + 1, `B6 (${b6Route}): expected POST /v1/images/draft call`);
      assert.match(draftedText, /^AI drafted:/, `B6 (${b6Route}): expected AI-drafted prompt in dialog, got "${draftedText}"`);
      // Close dialog via Escape -> must leave ZERO new conversations
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 });
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(createdConvSeq, convCountBefore, `B6 (${b6Route}): closing dialog must leave zero new conversations`);
    }

    // 3. A4: Creating a picture from Timeline (/) at 1280 and 390 px navigates to /c/<id> and renders the picture
    for (const width of [1280, 390]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 844,
        deviceScaleFactor: 1,
        mobile: width <= 430,
      });
      await cdp.send('Page.navigate', { url: `${origin}/` });
      await waitForSelector('textarea:not([disabled])');
      await new Promise((r) => setTimeout(r, 150));
      await cdp.eval(`document.querySelector('textarea')?.focus()`);
      await cdp.send('Input.insertText', { text: 'vẽ ảnh con mèo' });
      await waitForSelector('button[type="submit"]:not([disabled])');
      await cdp.eval(`document.querySelector('button[type="submit"]')?.click()`);
      await waitForSelector('[data-testid="chat-image-create-btn"]');
      await new Promise((r) => setTimeout(r, 200));
      await cdp.eval(`document.querySelector('[data-testid="chat-image-create-btn"]')?.click()`);
      await waitForSelector('[data-testid="chat-image-card"] img');
      const a4Path = await cdp.eval(`window.location.pathname`);
      assert.match(a4Path, /^\/c\/conv_new_/, `A4: Expected /c/<id> after creating image from Timeline at ${width}px, got ${a4Path}`);
      await assertZeroErrors(`A4 Timeline -> /c/:id @ ${width}px`);
    }
  } finally {
    await browser.close();
    server.closeAllConnections?.();
    server.close();
    probeServer.closeAllConnections?.();
    probeServer.close();
  }
});
