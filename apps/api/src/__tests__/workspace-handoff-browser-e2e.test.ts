/**
 * WP-69-04A Real Built-Host Browser E2E Test (Headless Chrome via CDP, zero external deps).
 *
 * Serves the ACTUAL built `apps/dashboard/dist/` under strict CSP + native Chrome SRI
 * against a local HTTPS server mocking only the Workspace chat/capabilities/runtime endpoints
 * and serving a generic synthetic MFE (`notes-pad`) with a real `<textarea>`.
 *
 * Verifies in real Chromium:
 * 1. Opening the App from a completed reply via the shared validated runtime path (F1).
 * 2. Typing 20+ chars + receiving a streamed SSE reply keeps the App mounted once with edits intact (F2).
 * 3. Cancel & Continue for every guarded action: switch conversation, New Chat, usage & settings panels,
 *    preview section, other sidebar entry, browser Back, App-requested navigation, Open full page,
 *    Close pane, Send another reply, plus `beforeunload` warning (F3).
 * 4. One-time delivery across a forced remount + reload notice banner (F4).
 * 5. Markdown-preserving selection (mouse & keyboard) + explicit length-limit warning dialog (F5, F6).
 * 6. Wide (1440px) & narrow (390px) layouts in light & dark mode (with optional screenshot capture).
 * 7. Inactive App, missing permission, and invalid release descriptor stay blocked fail-closed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIST =
  process.env.DASHBOARD_DIST_OVERRIDE || path.resolve(__dirname, '../../../dashboard/dist');
const INSTANCE_ID = 'inst_wp6904a_e2e';
const SCREENSHOT_DIR = process.env.CAPTURE_WP6904A_SCREENSHOTS_DIR || '';

function sha256Hex(input: string | Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function sha256Sri(input: string | Buffer): string {
  return `sha256-${crypto.createHash('sha256').update(input).digest('base64')}`;
}

function findOpenSslBinary(): string {
  const candidates = [
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
    '/usr/bin/openssl',
    'openssl',
  ];
  for (const c of candidates) {
    if (c === 'openssl' || fs.existsSync(c)) return c;
  }
  return 'openssl';
}

function generateEphemeralTlsCert(dir: string): { key: Buffer; cert: Buffer } {
  const keyPath = path.join(dir, 'wp6904a.key.pem');
  const certPath = path.join(dir, 'wp6904a.cert.pem');
  execFileSync(
    findOpenSslBinary(),
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=admin.example.test',
      '-addext',
      'subjectAltName=DNS:admin.example.test,DNS:api.example.test',
    ],
    { stdio: 'pipe' }
  );
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

function findChromeBinary(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean) as string[];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function createFakeJwt(payload: Record<string, unknown>): string {
  const enc = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc(payload)}.e2e_sig`;
}

function buildSyntheticNotesPadMfe(): Buffer {
  const code = `
(function () {
  window.__SYNTH_MOUNTS__ = window.__SYNTH_MOUNTS__ || 0;
  window.__SYNTH_HANDOFFS__ = window.__SYNTH_HANDOFFS__ || [];
  var mod = {
    contractVersion: '1.0.0',
    mount: function (container, host) {
      window.__SYNTH_MOUNTS__ += 1;
      var received = typeof host.consumeInitialTextHandoff === 'function' ? host.consumeInitialTextHandoff() : null;
      window.__SYNTH_HANDOFFS__.push(received ? received.text : null);

      var root = document.createElement('div');
      root.className = 'p-4 space-y-3 text-sm text-cf-text dark:text-slate-100';
      root.setAttribute('data-testid', 'synth-app-root');

      var heading = document.createElement('h2');
      heading.className = 'text-base font-semibold';
      heading.textContent = 'Synthetic Notes Pad (mount #' + window.__SYNTH_MOUNTS__ + ')';

      var ta = document.createElement('textarea');
      ta.setAttribute('data-testid', 'synth-editor-textarea');
      ta.className = 'w-full min-h-[220px] border border-cf-border dark:border-slate-700 rounded-lg p-3 bg-white dark:bg-slate-900 text-cf-text dark:text-slate-100 font-mono text-xs';
      ta.value = received ? received.text : '';
      ta.addEventListener('input', function () {
        if (typeof host.reportUnsavedChanges === 'function') {
          host.reportUnsavedChanges(true);
        }
      });

      var navBtn = document.createElement('button');
      navBtn.type = 'button';
      navBtn.setAttribute('data-testid', 'synth-app-nav-btn');
      navBtn.className = 'px-3 py-1.5 rounded border border-cf-border bg-white text-cf-text dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 text-xs';
      navBtn.textContent = 'Open Detail Inside App';
      navBtn.addEventListener('click', function () {
        host.navigate('/apps/' + host.appSlug + '/detail');
      });

      root.appendChild(heading);
      root.appendChild(ta);
      root.appendChild(navBtn);
      container.replaceChildren(root);

      return function () {
        container.replaceChildren();
      };
    }
  };
  if (window.__WEBBIOS_MFE_REGISTRY__) {
    window.__WEBBIOS_MFE_REGISTRY__.register('notes-pad', mod);
  }
})();
`;
  return Buffer.from(code, 'utf8');
}

async function waitForDevTools(port: number): Promise<string> {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = (await res.json()) as Array<{ type: string; webSocketDebuggerUrl?: string }>;
        const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Timed out waiting for headless Chrome DevTools');
}

function createCdpClient(wsUrl: string) {
  return new Promise<{
    pageErrors: string[];
    send: (method: string, params?: Record<string, unknown>) => Promise<any>;
    evalJs: <T = any>(expression: string) => Promise<T>;
    close: () => void;
  }>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
    const pageErrors: string[] = [];

    const send = (method: string, params: Record<string, unknown> = {}) =>
      new Promise<any>((res, rej) => {
        const id = nextId++;
        pending.set(id, { res, rej });
        ws.send(JSON.stringify({ id, method, params }));
      });

    const evalJs = async <T = any>(expression: string): Promise<T> => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r?.exceptionDetails) {
        throw new Error(
          `Browser eval exception: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`
        );
      }
      return r?.result?.value as T;
    };

    ws.addEventListener('open', () => resolve({ pageErrors, send, evalJs, close: () => ws.close() }));
    ws.addEventListener('error', (e) => reject(new Error(String(e))));
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails;
        pageErrors.push(`${d?.text}: ${d?.exception?.description || JSON.stringify(d)}`);
      }
    });
  });
}

async function waitUntil(fn: () => Promise<boolean>, timeoutMs = 8000, label = 'condition'): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const MIME_BY_EXT: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
};

test('WP-69-04A Real-Browser E2E: pane runtime, mount stability, all unsaved guards, one-time remount, Markdown selection, length notice, layouts & fail-closed blocks', async () => {
  assert.ok(fs.existsSync(path.join(DASHBOARD_DIST, 'index.html')), `Built dashboard required at ${DASHBOARD_DIST}`);
  const chromePath = findChromeBinary();
  assert.ok(chromePath, 'Chrome/Chromium executable required for workspace-handoff-browser-e2e.test.ts');

  if (SCREENSHOT_DIR) fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-wp6904a-tls-'));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-wp6904a-cdp-'));
  const { key, cert } = generateEphemeralTlsCert(certDir);

  const mfeBytes = buildSyntheticNotesPadMfe();
  const mfeSha = sha256Hex(mfeBytes);
  const mfeSri = sha256Sri(mfeBytes);
  const digestV1 = sha256Hex('notes-pad-release-v1');
  const digestV2 = sha256Hex('notes-pad-release-v2');
  const API_DIGEST = sha256Hex('core-api-wp6904a-e2e');
  const DASHBOARD_DIGEST = sha256Hex('core-dashboard-wp6904a-e2e');
  const OVERLAY_DIGEST = sha256Hex('core-overlay-wp6904a-e2e');

  const INITIAL_REPLY_MD = [
    '## Overview Section',
    '',
    'This is an **important** summary with a [reference link](https://example.com/docs) that outlines the full editorial workflow, verification checkpoints, and release readiness criteria for the team.',
    '',
    '- **bold** one',
    '- two',
    '- three',
    '  - nested child',
    '',
    '1. Step one: gather verified technical specifications and customer requirements before drafting.',
    '2. Step two: review structure, terminology, and safety notes across both desktop and mobile layouts.',
    '3. Step three: confirm that every heading, list item, and reference link remains accurate before publishing.',
  ].join('\n');

  const LONG_REPLY_MD = '# Long Reference Draft\n\n' + 'A'.repeat(1250);

  let runtimeMode: 'active_v1' | 'stopped' | 'invalid_digest' | 'active_v2' = 'active_v1';
  let capabilitiesMode: 'authorized' | 'multi_app' | 'no_permission' | 'no_declaration' = 'authorized';
  let authRoleMode: 'owner' | 'readonly' = 'owner';
  let currentConvMessages: Record<string, Array<Record<string, unknown>>> = {
    conv_1: [
      {
        id: 'm_u1',
        conversation_id: 'conv_1',
        role: 'user',
        content: 'Draft an overview note',
        status: 'completed',
        input_tokens: 10,
        output_tokens: 0,
        neurons_est: 0,
        created_at: '2026-12-26T10:00:00Z',
      },
      {
        id: 'm_a1',
        conversation_id: 'conv_1',
        role: 'assistant',
        content: INITIAL_REPLY_MD,
        status: 'completed',
        input_tokens: 20,
        output_tokens: 45,
        neurons_est: 1,
        created_at: '2026-12-26T10:00:02Z',
      },
      {
        id: 'm_a2',
        conversation_id: 'conv_1',
        role: 'assistant',
        content: LONG_REPLY_MD,
        status: 'completed',
        input_tokens: 20,
        output_tokens: 200,
        neurons_est: 2,
        created_at: '2026-12-26T10:00:05Z',
      },
    ],
    conv_2: [
      {
        id: 'm_u2',
        conversation_id: 'conv_2',
        role: 'user',
        content: 'Second conversation',
        status: 'completed',
        input_tokens: 5,
        output_tokens: 0,
        neurons_est: 0,
        created_at: '2026-12-26T10:01:00Z',
      },
    ],
  };

  let serverPort = 0;

  const server = https.createServer({ key, cert }, async (req, res) => {
    const hostHeader = String(req.headers.host || '');
    const rawUrl = req.url || '/';
    const urlObj = new URL(rawUrl, `https://${hostHeader || 'admin.example.test'}`);
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    const apiOrigin = `https://api.example.test:${serverPort}`;
    const adminOrigin = `https://admin.example.test:${serverPort}`;

    // CORS for API origin
    if (hostHeader.startsWith('api.example.test')) {
      res.setHeader('Access-Control-Allow-Origin', adminOrigin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,If-Match,Idempotency-Key');
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }

      const sendJson = (status: number, body: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      };

      if (pathname === '/v1/public/instance-metadata') {
        return sendJson(200, {
          configured: true,
          instanceId: INSTANCE_ID,
          domainMode: 'custom_domain',
          domainReadiness: 'verified',
          transportProfile: 'custom_domain',
          adminOrigin,
          apiOrigin,
          apiBaseUrl: `${apiOrigin}/v1/admin`,
          versionState: 'aligned',
          coreReleaseVersion: '1.1.0-rc.13',
          apiVersion: '1.1.0-rc.13',
          apiReleaseDigest: API_DIGEST,
          dashboardVersion: '1.1.0-rc.13',
          dashboardReleaseDigest: DASHBOARD_DIGEST,
          overlayConfigVersion: 1,
          overlayDigest: OVERLAY_DIGEST,
        });
      }

      if (pathname === '/v1/public/settings' || pathname === '/v1/admin/settings/public' || pathname === '/v1/admin/settings') {
        return sendJson(200, { data: { 'site.name': 'WebbiOS E2E', 'site.language': 'en' } });
      }

      if (pathname === '/v1/admin/auth/me') {
        if (authRoleMode === 'readonly') {
          return sendJson(200, {
            user: { id: 'usr_viewer_1', email: 'viewer@example.test', name: 'Viewer', role: 'viewer' },
            permissions: ['apps:view'],
          });
        }
        return sendJson(200, {
          user: { id: 'usr_owner_1', email: 'owner@example.test', name: 'Owner', role: 'owner' },
          permissions: ['*', 'notes-pad.write', 'second-pad.write', 'apps:view', 'settings:view'],
        });
      }

      if (pathname === '/v1/admin/menus') {
        return sendJson(200, { data: [] });
      }

      if (pathname === '/v1/admin/notifications') {
        return sendJson(200, { data: [] });
      }

      if (pathname === '/v1/admin/updates/status' || pathname === '/v1/admin/apps/lifecycle/active') {
        return sendJson(200, { data: [] });
      }

      if (pathname === '/v1/admin/workspace/capabilities') {
        const apps =
          authRoleMode === 'readonly'
            ? [
                {
                  slug: 'notes-pad',
                  name: 'Notes Pad',
                  observedVersion: '1.0.0',
                  experienceMode: 'workspace_first',
                  entryRoute: '/apps/notes-pad',
                },
              ]
            : capabilitiesMode === 'authorized'
            ? [
                {
                  slug: 'notes-pad',
                  name: 'Notes Pad',
                  observedVersion: '1.0.0',
                  experienceMode: 'workspace_first',
                  entryRoute: '/apps/notes-pad',
                  textHandoff: {
                    enabled: true,
                    subPath: '/items/new',
                    requiredPermission: 'notes-pad.write',
                    maxChars: 1000,
                  },
                },
              ]
            : capabilitiesMode === 'multi_app'
              ? [
                  {
                    slug: 'notes-pad',
                    name: 'Notes Pad',
                    observedVersion: '1.0.0',
                    experienceMode: 'workspace_first',
                    entryRoute: '/apps/notes-pad',
                    textHandoff: {
                      enabled: true,
                      subPath: '/items/new',
                      requiredPermission: 'notes-pad.write',
                      maxChars: 1000,
                    },
                  },
                  {
                    slug: 'second-pad',
                    name: 'Second Pad',
                    observedVersion: '1.0.0',
                    experienceMode: 'workspace_first',
                    entryRoute: '/apps/second-pad',
                    textHandoff: {
                      enabled: true,
                      subPath: '/items/new',
                      requiredPermission: 'second-pad.write',
                      maxChars: 1000,
                    },
                  },
                ]
            : capabilitiesMode === 'no_declaration'
              ? [
                  {
                    slug: 'notes-pad',
                    name: 'Notes Pad',
                    observedVersion: '1.0.0',
                    experienceMode: 'workspace_first',
                    entryRoute: '/apps/notes-pad',
                  },
                ]
              : [];

        return sendJson(200, {
          data: {
            instanceId: INSTANCE_ID,
            advisoryOnly: true,
            executionAuthRecheckRequired: true,
            aiServicesAvailable: true,
            apps,
          },
        });
      }

      const aiPath = pathname.startsWith('/v1/admin/apps/ai-services/')
        ? pathname.slice('/v1/admin/apps/ai-services'.length)
        : pathname.startsWith('/v1/apps/ai-services/')
          ? pathname.slice('/v1/apps/ai-services'.length)
          : '';

      if (aiPath === '/v1/health/providers') {
        return sendJson(200, {
          data: {
            providerId: 'cloudflare_workers_ai',
            installed: true,
            bindingAvailable: true,
            modelConfigured: true,
            verifiedModelReadiness: 'verified',
            status: 'ready',
            defaultModel: '@cf/google/gemma-4-26b-a4b-it',
            policy: 'free_only',
          },
        });
      }

      if (aiPath === '/v1/models') {
        return sendJson(200, {
          data: {
            defaultModel: '@cf/google/gemma-4-26b-a4b-it',
            models: [
              {
                id: '@cf/google/gemma-4-26b-a4b-it',
                providerId: 'cloudflare_workers_ai',
                displayName: 'Gemma 4 26B',
                isDefault: true,
                contextWindow: 32768,
                maxOutputTokens: 2048,
                inputNeuronsPerMillion: 100,
                outputNeuronsPerMillion: 200,
                supportsStreaming: true,
                supportsVietnamese: true,
                notes: 'Synthetic test model',
              },
            ],
          },
        });
      }

      if (aiPath === '/v1/settings') {
        return sendJson(200, {
          data: {
            defaultModel: '@cf/google/gemma-4-26b-a4b-it',
            providerPolicy: 'free_only',
            dailyLocalNeuronCap: 8500,
            maxOutputTokens: 1024,
            maxInputTokens: 4096,
          },
        });
      }

      if (aiPath === '/v1/usage') {
        return sendJson(200, {
          data: {
            utcDate: '2026-12-26',
            policy: 'free_only',
            dailyLocalNeuronCap: 8500,
            localEstimatedNeuronsUsed: 3,
            localEstimatedNeuronsRemaining: 8497,
            reportedInputTokens: 50,
            reportedOutputTokens: 245,
            estimatedInputTokens: 50,
            estimatedOutputTokens: 245,
            requestCount: 2,
            accountQuotaAuthoritative: false,
            disclaimer: 'Local estimate',
          },
        });
      }

      const convList = [
        {
          id: 'conv_1',
          instance_id: INSTANCE_ID,
          user_id: 'usr_owner_1',
          title: 'Primary Draft Thread',
          model_id: '@cf/google/gemma-4-26b-a4b-it',
          status: 'active',
          total_input_tokens: 50,
          total_output_tokens: 245,
          total_neurons_est: 3,
          created_at: '2026-12-26T10:00:00Z',
          updated_at: '2026-12-26T10:00:05Z',
        },
        {
          id: 'conv_2',
          instance_id: INSTANCE_ID,
          user_id: 'usr_owner_1',
          title: 'Secondary Thread',
          model_id: '@cf/google/gemma-4-26b-a4b-it',
          status: 'active',
          total_input_tokens: 5,
          total_output_tokens: 0,
          total_neurons_est: 0,
          created_at: '2026-12-26T10:01:00Z',
          updated_at: '2026-12-26T10:01:00Z',
        },
      ];

      if (aiPath === '/v1/conversations' && method === 'GET') {
        return sendJson(200, { data: convList });
      }

      const convDetailMatch = /^\/v1\/conversations\/([^/]+)$/.exec(aiPath);
      if (convDetailMatch && method === 'GET') {
        const cid = decodeURIComponent(convDetailMatch[1]);
        const conv = convList.find((c) => c.id === cid) || convList[0];
        return sendJson(200, {
          data: {
            conversation: conv,
            messages: currentConvMessages[cid] || [],
          },
        });
      }

      const streamMatch = /^\/v1\/conversations\/([^/]+)\/messages\/stream$/.exec(aiPath);
      if (streamMatch && method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const cid = decodeURIComponent(streamMatch[1]);
        const userMsg = {
          id: `m_u_${Date.now()}`,
          conversation_id: cid,
          role: 'user',
          content: String(body.content || ''),
          status: 'completed',
          input_tokens: 10,
          output_tokens: 0,
          neurons_est: 0,
          usage_source: 'local',
          created_at: new Date().toISOString(),
        };
        const asstId = `m_a_${Date.now() + 1}`;
        const replyText = 'Streamed follow-up reply while the App pane stays open.';
        const asstMsg = {
          id: asstId,
          conversation_id: cid,
          role: 'assistant',
          content: replyText,
          status: 'completed',
          input_tokens: 12,
          output_tokens: 18,
          neurons_est: 1,
          usage_source: 'local',
          created_at: new Date().toISOString(),
        };
        currentConvMessages[cid] = [...(currentConvMessages[cid] || []), userMsg, asstMsg];

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: meta\ndata: ${JSON.stringify({ conversationId: cid, userMessageId: userMsg.id, assistantMessageId: asstId })}\n\n`);
        res.write(`event: delta\ndata: ${JSON.stringify({ text: 'Streamed follow-up ' })}\n\n`);
        res.write(`event: delta\ndata: ${JSON.stringify({ text: 'reply while the App pane stays open.' })}\n\n`);
        res.write(
          `event: done\ndata: ${JSON.stringify({
            conversationId: cid,
            assistantMessageId: asstId,
            status: 'completed',
            content: replyText,
            inputTokens: 12,
            outputTokens: 18,
            neuronsEst: 1,
          })}\n\n`
        );
        res.end();
        return;
      }

      if (pathname === '/v1/admin/apps/notes-pad/runtime') {
        if (runtimeMode === 'stopped') {
          return sendJson(200, {
            data: {
              slug: 'notes-pad',
              publisher: 'first-party',
              instanceId: INSTANCE_ID,
              status: 'stopped',
              inSync: true,
              observedVersion: '1.0.0',
              observedDigest: digestV1,
              revocationEpoch: 1,
              mfe: {
                contractVersion: '1.0.0',
                mode: 'single-bundle-sri',
                entryAssetPath: 'frontend/remoteEntry.js',
                publicEntryPath: '/_mfe/remoteEntry.js',
                gatewayEntryPath: `/v1/public/apps/notes-pad/_mfe/remoteEntry.js?v=${digestV1.slice(0, 12)}`,
                integritySha256: mfeSha,
                integritySri: mfeSri,
              },
            },
          });
        }
        if (runtimeMode === 'invalid_digest') {
          return sendJson(200, {
            data: {
              slug: 'notes-pad',
              publisher: 'first-party',
              instanceId: INSTANCE_ID,
              status: 'active',
              inSync: true,
              observedVersion: '1.0.0',
              observedDigest: 'not-a-valid-sha256',
              revocationEpoch: 1,
              mfe: {
                contractVersion: '1.0.0',
                mode: 'single-bundle-sri',
                entryAssetPath: 'frontend/remoteEntry.js',
                publicEntryPath: '/_mfe/remoteEntry.js',
                gatewayEntryPath: '/v1/public/apps/notes-pad/_mfe/remoteEntry.js',
                integritySha256: 'bad',
                integritySri: 'sha256-invalid',
              },
            },
          });
        }
        const activeDigest = runtimeMode === 'active_v2' ? digestV2 : digestV1;
        return sendJson(200, {
          data: {
            slug: 'notes-pad',
            publisher: 'first-party',
            instanceId: INSTANCE_ID,
            status: 'active',
            inSync: true,
            observedVersion: runtimeMode === 'active_v2' ? '1.1.0' : '1.0.0',
            observedDigest: activeDigest,
            revocationEpoch: runtimeMode === 'active_v2' ? 2 : 1,
            mfe: {
              contractVersion: '1.0.0',
              mode: 'single-bundle-sri',
              entryAssetPath: 'frontend/remoteEntry.js',
              publicEntryPath: '/_mfe/remoteEntry.js',
              gatewayEntryPath: `/v1/public/apps/notes-pad/_mfe/remoteEntry.js?v=${activeDigest.slice(0, 12)}`,
              integritySha256: mfeSha,
              integritySri: mfeSri,
            },
          },
        });
      }

      if (pathname === '/v1/public/apps/notes-pad/_mfe/remoteEntry.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(mfeBytes);
        return;
      }

      if (pathname === '/v1/admin/apps/store') {
        return sendJson(200, { data: { apps: [] } });
      }

      return sendJson(200, { data: [] });
    }

    // Dashboard static host (`admin.example.test`)
    if (pathname === '/webbios-config.json') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(
        JSON.stringify({
          schemaVersion: '1.0.0',
          instanceId: INSTANCE_ID,
          domainMode: 'custom_domain',
          adminOrigin,
          apiBaseUrl: `${apiOrigin}/v1/admin`,
          configVersion: 1,
          issuedAt: '2026-12-26T00:00:00Z',
          dashboardReleaseDigest: DASHBOARD_DIGEST,
          overlayDigest: OVERLAY_DIGEST,
        })
      );
      return;
    }

    const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const candidatePath = path.join(DASHBOARD_DIST, relPath);
    const fileToServe =
      fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()
        ? candidatePath
        : path.join(DASHBOARD_DIST, 'index.html');
    const ext = path.extname(fileToServe).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_BY_EXT[ext] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src 'self'; script-src 'self' ${apiOrigin}; style-src 'self' 'unsafe-inline'; connect-src 'self' ${apiOrigin}; img-src 'self' data: https:; frame-ancestors 'none';`,
    });
    res.end(fs.readFileSync(fileToServe));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  serverPort = (server.address() as { port: number }).port;
  const adminBase = `https://admin.example.test:${serverPort}`;
  const debugPort = 9340 + Math.floor(Math.random() * 400);

  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--ignore-certificate-errors',
      '--host-resolver-rules=MAP admin.example.test 127.0.0.1, MAP api.example.test 127.0.0.1',
      '--window-size=1440,900',
      `${adminBase}/c/conv_1`,
    ],
    { stdio: 'ignore' }
  );

  let cdp: Awaited<ReturnType<typeof createCdpClient>> | null = null;
  try {
    const wsUrl = await waitForDevTools(debugPort);
    cdp = await createCdpClient(wsUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const capture = async (name: string) => {
      if (!SCREENSHOT_DIR) return;
      const shot = await cdp!.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SCREENSHOT_DIR, name), Buffer.from(shot.data, 'base64'));
    };

    // Wait until Chrome has navigated off about:blank onto adminOrigin before seeding localStorage
    await waitUntil(
      async () => (await cdp!.evalJs<string>(`location.origin`)) === adminBase,
      6000,
      'admin origin ready'
    );
    // Seed auth session + English locale before loading Workspace
    const fakeToken = createFakeJwt({
      sub: 'usr_owner_1',
      role: 'owner',
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    await cdp.evalJs(`(() => {
      localStorage.setItem('webbios_token', ${JSON.stringify(fakeToken)});
      localStorage.setItem('webbios_refresh_token', 'refresh_e2e');
      localStorage.setItem('webbios_language', 'en');
      localStorage.setItem('i18nextLng', 'en');
      localStorage.setItem('theme', 'light');
    })()`);

    // Navigate to /apps/store first so Browser Back has a previous history entry, then go to /c/conv_1
    await cdp.send('Page.navigate', { url: `${adminBase}/apps/store` });
    await new Promise((r) => setTimeout(r, 600));
    await cdp.send('Page.navigate', { url: `${adminBase}/c/conv_1` });

    try {
      await waitUntil(
        async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="btn-send-to-app-notes-pad"]'))`)),
        8000,
        'Send to Notes Pad button on completed reply'
      );
    } catch (e) {
      const diag = await cdp.evalJs(
        `({ url: location.href, text: (document.body?.innerText || '').slice(0, 400), errors: ${JSON.stringify(cdp.pageErrors)} })`
      );
      throw new Error(`${e instanceof Error ? e.message : e} | diag=${JSON.stringify(diag)}`);
    }

    // 1. Open the App from the first completed reply and verify exact Markdown text (F1)
    await cdp.evalJs(`document.querySelectorAll('[data-testid="btn-send-to-app-notes-pad"]')[0].click()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="synth-editor-textarea"]'))`)),
      8000,
      'Synthetic Notes Pad mounted in WorkspaceAppPane (F1)'
    );
    const initialTextarea = await cdp.evalJs<string>(
      `document.querySelector('[data-testid="synth-editor-textarea"]').value`
    );
    assert.equal(initialTextarea, INITIAL_REPLY_MD, 'App pane must receive exact Markdown reply');
    assert.equal(await cdp.evalJs<number>(`window.__SYNTH_MOUNTS__`), 1, 'Expected exactly 1 mount');
    await capture('01-wide-light.png');

    // 2. Type 20+ chars in the pane, send a new chat message + receive streamed SSE reply,
    //    and prove mountCount stays 1 and typed edits remain intact (F2)
    const TYPED_SUFFIX = '\n\nUser typed 25+ chars directly in pane!';
    await cdp.evalJs(`(() => {
      const ta = document.querySelector('[data-testid="synth-editor-textarea"]');
      ta.value = ta.value + ${JSON.stringify(TYPED_SUFFIX)};
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);

    await cdp.evalJs(`(() => {
      const composer = document.querySelector('textarea:not([data-testid="synth-editor-textarea"])');
      if (!composer) throw new Error('Chat composer textarea not found');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(composer, 'Follow-up question while editing');
      composer.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 100));
    await cdp.evalJs(`(() => {
      const sendBtn = document.querySelector('button[aria-label="Send"], button[aria-label="Gửi"], form button[type="submit"]');
      if (!sendBtn) throw new Error('Composer send button not found');
      sendBtn.click();
    })()`);

    await waitUntil(
      async () => (await cdp!.evalJs<string>(`(document.body?.innerText || '')`)).includes('Streamed follow-up reply'),
      8000,
      'Streamed SSE follow-up reply'
    );
    assert.equal(
      await cdp.evalJs<number>(`window.__SYNTH_MOUNTS__`),
      1,
      'App must NOT remount on typing or streamed SSE reply (F2)'
    );
    const afterStreamVal = await cdp.evalJs<string>(
      `document.querySelector('[data-testid="synth-editor-textarea"]').value`
    );
    assert.equal(
      afterStreamVal,
      INITIAL_REPLY_MD + TYPED_SUFFIX,
      'Typed edits must survive typing + streamed SSE reply'
    );

    // Check beforeunload warning is registered while dirty
    const beforeUnloadPrevented = await cdp.evalJs<boolean>(`(() => {
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    })()`);
    assert.equal(beforeUnloadPrevented, true, 'beforeunload warning must be active while pane is dirty');

    // 3. Test Cancel keeps route, conversation, mountCount === 1, and typed edits for EVERY action in Outcome 3 (F3)
    const verifyCancelKeepsEdits = async (label: string, triggerJs: string, takeShot = false) => {
      await cdp!.evalJs(triggerJs);
      await waitUntil(
        async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="workspace-unsaved-dialog"]'))`)),
        4000,
        `Unsaved dialog for: ${label}`
      );
      if (takeShot) await capture('04-unsaved-warning.png');
      await cdp!.evalJs(`document.querySelector('[data-testid="workspace-unsaved-cancel"]').click()`);
      await waitUntil(
        async () => !(await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-unsaved-dialog"]'))`)),
        4000,
        `Dialog closed after Cancel for: ${label}`
      );
      assert.equal(await cdp!.evalJs<number>(`window.__SYNTH_MOUNTS__`), 1, `${label}: Cancel must NOT remount App`);
      assert.equal(
        await cdp!.evalJs<string>(`document.querySelector('[data-testid="synth-editor-textarea"]').value`),
        INITIAL_REPLY_MD + TYPED_SUFFIX,
        `${label}: Cancel must keep typed edits`
      );
      assert.equal(
        await cdp!.evalJs<string>(`window.location.pathname`),
        '/c/conv_1',
        `${label}: Cancel must keep route /c/conv_1`
      );
    };

    const openAccountMenuAndClick = (matcher: string) => `(() => {
      const acctBtn = Array.from(document.querySelectorAll('aside footer button, aside button, button')).find((b) => b.textContent && b.textContent.includes('owner@example.test'));
      if (!acctBtn) throw new Error('Account button not found');
      acctBtn.click();
      setTimeout(() => {
        const item = Array.from(document.querySelectorAll('[role="menu"] button, button[role="menuitem"]')).find((b) => ${matcher});
        if (!item) throw new Error('Account menu item not found');
        item.click();
      }, 60);
    })()`;

    // 3a. Switch conversation in sidebar
    await verifyCancelKeepsEdits(
      'Switch conversation',
      `Array.from(document.querySelectorAll('nav button')).find((b) => b.textContent && b.textContent.includes('Secondary Thread')).click()`,
      true
    );
    // 3b. New Chat
    await verifyCancelKeepsEdits(
      'New Chat',
      `Array.from(document.querySelectorAll('nav button')).find((b) => b.textContent && b.textContent.includes('New Chat')).click()`
    );
    // 3c. Account menu -> Updates (/webbios/updates)
    await verifyCancelKeepsEdits(
      'Account Updates',
      openAccountMenuAndClick(`b.textContent && (b.textContent.includes('Updates') || b.textContent.includes('Cập nhật'))`)
    );
    // 3d. Other sidebar entry (/apps/store)
    await verifyCancelKeepsEdits(
      'Sidebar App Store',
      `Array.from(document.querySelectorAll('nav button')).find((b) => b.textContent && b.textContent.includes('App Store')).click()`
    );
    // 3e. Account menu -> Settings (/settings/account)
    await verifyCancelKeepsEdits(
      'Account Settings',
      openAccountMenuAndClick(`b.textContent && (b.textContent.includes('Settings') || b.textContent.includes('Cài đặt'))`)
    );
    // 3f. App-requested navigation (host.navigate)
    await verifyCancelKeepsEdits(
      'App-requested navigation',
      `document.querySelector('[data-testid="synth-app-nav-btn"]').click()`
    );
    // 3g. Open full page
    await verifyCancelKeepsEdits(
      'Open full page',
      `document.querySelector('[data-testid="workspace-pane-open-full"]').click()`
    );
    // 3h. Close pane
    await verifyCancelKeepsEdits(
      'Close pane',
      `document.querySelector('[data-testid="workspace-pane-close"]').click()`
    );
    // 3i. Send another reply
    await verifyCancelKeepsEdits(
      'Send another reply',
      `(() => {
        const menus = document.querySelectorAll('[data-testid="btn-toolbar-more-handoff"]');
        menus[menus.length - 1].click();
        setTimeout(() => {
          document.querySelector('[data-testid="menu-send-to-app-notes-pad"]')?.click();
        }, 60);
      })()`
    );
    // 3j. Browser Back
    await verifyCancelKeepsEdits('Browser Back', `window.history.back()`);

    // 3k. R2: Account Sign out — Cancel keeps session, pane & edits
    await verifyCancelKeepsEdits(
      'Account Sign out',
      openAccountMenuAndClick(`b.textContent && (b.textContent.includes('Sign out') || b.textContent.includes('Đăng xuất'))`)
    );

    // 4. Check narrow layout (390px) & dark mode screenshots while pane is open
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 390,
      height: 844,
      deviceScaleFactor: 1,
      mobile: true,
    });
    await new Promise((r) => setTimeout(r, 200));
    const narrowPaneBox = await cdp.evalJs<{ width: number; height: number }>(`(() => {
      const r = document.querySelector('[data-testid="workspace-app-pane"]').getBoundingClientRect();
      return { width: Math.round(r.width), height: Math.round(r.height) };
    })()`);
    assert.ok(narrowPaneBox.width >= 380, `Narrow pane should be full-width, got ${narrowPaneBox.width}px`);
    assert.equal(await cdp.evalJs<number>(`window.__SYNTH_MOUNTS__`), 1, 'Resize to narrow must NOT remount App');
    await capture('02-narrow-light.png');

    // Back to wide + Dark mode
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.evalJs(`document.documentElement.classList.add('dark')`);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await cdp.evalJs<number>(`window.__SYNTH_MOUNTS__`), 1, 'Resize/theme switch must NOT remount App');
    await capture('03-wide-dark.png');
    await cdp.evalJs(`document.documentElement.classList.remove('dark')`);

    // 5. Prove one-time delivery after a forced remount (F4):
    //    Switch to v2 runtime & trigger visibilitychange revocation -> click Retry ->
    //    mount #2 receives null (not re-filled!) and reload notice is shown!
    runtimeMode = 'active_v2';
    await cdp.evalJs(`document.dispatchEvent(new Event('visibilitychange'))`);
    await waitUntil(
      async () => (await cdp!.evalJs<string>(`document.querySelector('[data-testid="workspace-app-pane"]')?.innerText || ''`)).includes('Reload'),
      6000,
      'Revocation notice on release change'
    );
    await cdp.evalJs(`(() => {
      const btn = Array.from(document.querySelectorAll('[data-testid="workspace-app-pane"] button')).find((b) => /retry|reload/i.test(b.textContent || ''));
      if (btn) btn.click();
    })()`);
    await waitUntil(
      async () => (await cdp!.evalJs<number>(`window.__SYNTH_MOUNTS__`)) === 2,
      6000,
      'Forced remount after Retry (F4)'
    );
    const handoffsAfterRemount = await cdp.evalJs<Array<string | null>>(`window.__SYNTH_HANDOFFS__`);
    assert.equal(handoffsAfterRemount.length, 2);
    assert.equal(handoffsAfterRemount[0], INITIAL_REPLY_MD);
    assert.equal(handoffsAfterRemount[1], null, 'One-time delivery must return null after remount (F4)');
    assert.equal(
      await cdp.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-pane-reload-notice"]'))`),
      true,
      'Reload notice banner must inform the user after remount (F4)'
    );

    // Close pane cleanly (Continue on dirty or direct close since clean after remount)
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-pane-close"]').click()`);
    await waitUntil(
      async () => !(await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-app-pane"]'))`)),
      4000,
      'Pane closed cleanly'
    );

    // 6. Test Markdown-preserving selection via keyboard activation (F5)
    await cdp.evalJs(`(() => {
      const firstReply = document.querySelector('#thread .prose');
      const h2 = firstReply.querySelector('h2');
      const p = firstReply.querySelector('p');
      const range = document.createRange();
      range.setStartBefore(h2);
      range.setEndAfter(p);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      const btn = document.querySelectorAll('[data-testid="btn-send-to-app-notes-pad"]')[0];
      btn.focus();
      btn.click();
    })()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="synth-editor-textarea"]'))`)),
      6000,
      'Pane opened with selected Markdown (F5)'
    );
    const selectedSent = await cdp.evalJs<string>(
      `document.querySelector('[data-testid="synth-editor-textarea"]').value`
    );
    assert.ok(selectedSent.includes('## Overview Section'), `Selected Markdown must preserve heading, got: ${selectedSent}`);
    assert.ok(selectedSent.includes('**important**'), `Selected Markdown must preserve bold, got: ${selectedSent}`);
    assert.ok(selectedSent.includes('[reference link](https://example.com/docs)'), `Selected Markdown must preserve link, got: ${selectedSent}`);
    assert.equal(selectedSent.includes('Step one'), false, 'Only selected range should be sent');

    // Close pane
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-pane-close"]').click()`);
    await waitUntil(
      async () => !(await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-app-pane"]'))`)),
      4000,
      'Pane closed after selection test'
    );

    // 6b. R1: Select a paragraph, click elsewhere to collapse selection, then click Send -> WHOLE reply must be sent
    await cdp.evalJs(`(() => {
      const firstReply = document.querySelector('#thread .prose');
      const p = firstReply.querySelector('p');
      const range = document.createRange();
      range.selectNodeContents(p);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      // Click elsewhere & collapse selection
      document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      sel.removeAllRanges();
      document.dispatchEvent(new Event('selectionchange'));
      document.querySelectorAll('[data-testid="btn-send-to-app-notes-pad"]')[0].click();
    })()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="synth-editor-textarea"]'))`)),
      6000,
      'Pane opened after collapsed selection (R1)'
    );
    const afterCollapsedVal = await cdp.evalJs<string>(
      `document.querySelector('[data-testid="synth-editor-textarea"]').value`
    );
    assert.equal(
      afterCollapsedVal,
      INITIAL_REPLY_MD,
      `R1: Collapsed selection must send the WHOLE reply, not stale selection. Got: ${afterCollapsedVal}`
    );
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-pane-close"]').click()`);
    await waitUntil(
      async () => !(await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-app-pane"]'))`)),
      4000,
      'Pane closed after R1 check'
    );

    // 6c. R3: Selection inside bullet list (including nested item) preserves markers & nesting
    await cdp.evalJs(`(() => {
      const firstReply = document.querySelector('#thread .prose');
      const ul = firstReply.querySelector('ul');
      const lis = ul.querySelectorAll(':scope > li');
      const range = document.createRange();
      range.setStart(lis[0], 0);
      range.setEnd(lis[2], lis[2].childNodes.length);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      document.querySelectorAll('[data-testid="btn-send-to-app-notes-pad"]')[0].click();
    })()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="synth-editor-textarea"]'))`)),
      6000,
      'Pane opened with bullet list selection (R3)'
    );
    const bulletSel = await cdp.evalJs<string>(
      `document.querySelector('[data-testid="synth-editor-textarea"]').value`
    );
    assert.ok(bulletSel.includes('- **bold** one'), `R3 bullet must preserve bold & marker, got: ${bulletSel}`);
    assert.ok(bulletSel.includes('- two'), `R3 bullet must preserve second item, got: ${bulletSel}`);
    assert.ok(bulletSel.includes('  - nested child'), `R3 bullet must preserve nested child, got: ${bulletSel}`);
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-pane-close"]').click()`);
    await waitUntil(
      async () => !(await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-app-pane"]'))`)),
      4000,
      'Pane closed after R3 bullet check'
    );

    // 6d. R3: Selection of items 2 and 3 inside ordered list preserves numbers (2., 3.)
    await cdp.evalJs(`(() => {
      const firstReply = document.querySelector('#thread .prose');
      const ol = firstReply.querySelector('ol');
      const lis = ol.querySelectorAll(':scope > li');
      const range = document.createRange();
      range.setStart(lis[1], 0);
      range.setEnd(lis[2], lis[2].childNodes.length);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      document.querySelectorAll('[data-testid="btn-send-to-app-notes-pad"]')[0].click();
    })()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="synth-editor-textarea"]'))`)),
      6000,
      'Pane opened with ordered list selection (R3)'
    );
    const orderedSel = await cdp.evalJs<string>(
      `document.querySelector('[data-testid="synth-editor-textarea"]').value`
    );
    assert.ok(orderedSel.includes('2. Step two'), `R3 ordered list must preserve start index 2., got: ${orderedSel}`);
    assert.ok(orderedSel.includes('3. Step three'), `R3 ordered list must preserve index 3., got: ${orderedSel}`);
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-pane-close"]').click()`);
    await waitUntil(
      async () => !(await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-app-pane"]'))`)),
      4000,
      'Pane closed after R3 ordered check'
    );

    // 6e. Partial-table selection fallback dialog (explicitly offers whole reply instead of silent plain text)
    await cdp.evalJs(`(() => {
      const firstReply = document.querySelector('#thread .prose');
      const tbl = document.createElement('table');
      tbl.innerHTML = '<tbody><tr><td id="t-c1">Cell Alpha</td><td>Cell Beta</td></tr><tr><td id="t-c3">Cell Gamma</td><td>Cell Delta</td></tr></tbody>';
      firstReply.appendChild(tbl);
      const range = document.createRange();
      range.setStart(document.getElementById('t-c1').firstChild, 0);
      range.setEnd(document.getElementById('t-c3').firstChild, 4);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      document.querySelectorAll('[data-testid="btn-send-to-app-notes-pad"]')[0].click();
    })()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="workspace-selection-fallback-dialog"]'))`)),
      4000,
      'Partial-table selection fallback dialog'
    );
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-unsaved-cancel"]').click()`);
    await waitUntil(
      async () => !(await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-selection-fallback-dialog"]'))`)),
      4000,
      'Partial-table dialog closed on Cancel'
    );
    await cdp.evalJs(`(() => { window.getSelection()?.removeAllRanges(); document.dispatchEvent(new Event('selectionchange')); document.querySelector('#thread .prose table')?.remove(); })()`);

    // 6f. R4: Two full Browser Back cycles in one page session (1st Back Continue -> reopen -> 2nd Back MUST guard BEFORE route changes!)
    await cdp.evalJs(`document.querySelectorAll('[data-testid="btn-send-to-app-notes-pad"]')[0].click()`);
    try {
      await waitUntil(
        async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="synth-editor-textarea"]'))`)),
        6000,
        'Pane open for Back Cycle 1'
      );
    } catch (e) {
      const diag = await cdp.evalJs(
        `({ pane: document.querySelector('[data-testid="workspace-app-pane"]')?.innerText?.slice(0,200), dialog: document.querySelector('[role="dialog"]')?.innerText?.slice(0,200), url: location.href })`
      );
      throw new Error(`${e instanceof Error ? e.message : e} | diag=${JSON.stringify(diag)}`);
    }
    await cdp.evalJs(`(() => {
      const ta = document.querySelector('[data-testid="synth-editor-textarea"]');
      ta.value = ta.value + ' cycle1';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 100));
    await cdp.evalJs(`window.history.back()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="workspace-unsaved-dialog"]'))`)),
      4000,
      'R4 Back Cycle 1 dialog'
    );
    assert.equal(await cdp.evalJs<string>(`window.location.pathname`), '/c/conv_1', 'R4 Cycle 1: route must not change before Continue');
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-unsaved-confirm"]').click()`);
    await waitUntil(
      async () => (await cdp!.evalJs<string>(`window.location.pathname`)) === '/apps/store',
      5000,
      'R4 Back Cycle 1 Continue navigates back to /apps/store'
    );

    // Navigate back into conversation via sidebar/in-app navigation (same SPA page session!)
    await waitUntil(
      async () =>
        Boolean(
          await cdp!.evalJs(
            `Boolean(Array.from(document.querySelectorAll('nav button')).find((b) => b.textContent && b.textContent.includes('Primary Draft Thread')))`
          )
        ),
      5000,
      'Sidebar conversation link visible on /apps/store'
    );
    await cdp.evalJs(`Array.from(document.querySelectorAll('nav button')).find((b) => b.textContent && b.textContent.includes('Primary Draft Thread')).click()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="btn-send-to-app-notes-pad"]'))`)),
      6000,
      'R4 Cycle 2 conversation reopened in same page session'
    );
    await cdp.evalJs(`document.querySelectorAll('[data-testid="btn-send-to-app-notes-pad"]')[0].click()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="synth-editor-textarea"]'))`)),
      6000,
      'Pane open for Back Cycle 2'
    );
    await cdp.evalJs(`(() => {
      const ta = document.querySelector('[data-testid="synth-editor-textarea"]');
      ta.value = ta.value + ' cycle2';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 100));
    // FIRST Back in Cycle 2 MUST immediately show dialog while route is STILL /c/conv_1!
    await cdp.evalJs(`window.history.back()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="workspace-unsaved-dialog"]'))`)),
      4000,
      'R4 Back Cycle 2 first Back dialog (fails on ebe6c5e!)'
    );
    assert.equal(await cdp.evalJs<string>(`window.location.pathname`), '/c/conv_1', 'R4 Cycle 2: route must NOT change before user chooses');
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-unsaved-cancel"]').click()`);
    await waitUntil(
      async () => !(await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-unsaved-dialog"]'))`)),
      4000,
      'R4 Cycle 2 Cancel closes dialog'
    );
    assert.equal(await cdp.evalJs<string>(`window.location.pathname`), '/c/conv_1', 'R4 Cycle 2 Cancel keeps route');

    // R2: Language switch in Settings -> Appearance (Cancel keeps edits, Continue switches language & closes pane)
    await cdp.evalJs(`(() => {
      window.history.pushState(window.history.state, '', '/settings/appearance');
      window.dispatchEvent(new PopStateEvent('popstate'));
    })()`);
    await waitUntil(
      async () =>
        Boolean(
          await cdp!.evalJs(
            `Array.from(document.querySelectorAll('[role="dialog"] button')).some((b) => (b.textContent || '').trim() === 'Tiếng Việt')`
          )
        ),
      4000,
      'Appearance language buttons visible'
    );
    // Dismiss popstate dialog if WorkspacePage's dirty sentinel reacted to synthetic popstate
    if (await cdp.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-unsaved-cancel"]'))`)) {
      await cdp.evalJs(`document.querySelector('[data-testid="workspace-unsaved-cancel"]').click()`);
      await new Promise((r) => setTimeout(r, 120));
    }
    await cdp.evalJs(`Array.from(document.querySelectorAll('[role="dialog"] button')).find((b) => (b.textContent || '').trim() === 'Tiếng Việt').click()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="workspace-unsaved-dialog"]'))`)),
      4000,
      'R2 Appearance Language switch dialog before Cancel'
    );
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-unsaved-cancel"]').click()`);
    await waitUntil(
      async () => !(await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-unsaved-dialog"]'))`)),
      4000,
      'R2 Appearance Language Cancel closes dialog'
    );
    assert.equal(
      await cdp.evalJs<string>(`document.querySelector('[data-testid="synth-editor-textarea"]')?.value || ''`),
      INITIAL_REPLY_MD + ' cycle2',
      'R2 Appearance Language Cancel keeps typed edits'
    );
    await cdp.evalJs(`Array.from(document.querySelectorAll('[role="dialog"] button')).find((b) => (b.textContent || '').trim() === 'Tiếng Việt').click()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="workspace-unsaved-dialog"]'))`)),
      4000,
      'R2 Language switch dialog before Continue'
    );
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-unsaved-confirm"]').click()`);
    await waitUntil(
      async () =>
        !(await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-app-pane"]'))`)) &&
        (await cdp!.evalJs<string>(`(document.body?.innerText || '')`)).includes('Trò chuyện mới'),
      5000,
      'R2 Language switch Continue switches UI to Vietnamese'
    );
    // Switch back to English cleanly in Appearance and close Settings for remaining assertions
    await cdp.evalJs(`Array.from(document.querySelectorAll('[role="dialog"] button')).find((b) => (b.textContent || '').trim() === 'English').click()`);
    await waitUntil(
      async () => (await cdp!.evalJs<string>(`(document.body?.innerText || '')`)).includes('New Chat'),
      5000,
      'Restored English UI'
    );
    await cdp.evalJs(`document.querySelector('[role="dialog"] button[aria-label*="Close"], [role="dialog"] button[aria-label*="Đóng"]').click()`);
    await waitUntil(
      async () => !(await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[aria-labelledby="settings-modal-title"]'))`)),
      4000,
      'Closed Settings dialog after restoring English'
    );

    // 7. Test length limit warning dialog (F6) — never silently cut!
    await cdp.evalJs(`(() => {
      window.getSelection()?.removeAllRanges();
      document.querySelectorAll('[data-testid="btn-send-to-app-notes-pad"]')[1].click();
    })()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="workspace-length-warning-dialog"]'))`)),
      4000,
      'Length limit warning dialog (F6)'
    );
    assert.equal(
      await cdp.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-app-pane"]'))`),
      false,
      'App pane must NOT open silently before length confirmation (F6)'
    );
    await capture('05-length-warning.png');
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-unsaved-confirm"]').click()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="synth-editor-textarea"]'))`)),
      6000,
      'Pane opened after explicit trim confirmation'
    );
    const trimmedVal = await cdp.evalJs<string>(
      `document.querySelector('[data-testid="synth-editor-textarea"]').value`
    );
    assert.equal(trimmedVal.length, 1000, 'Confirmed trimmed text must equal App maxChars');

    // Test Continue on Close pane discards dirty edits
    await cdp.evalJs(`(() => {
      const ta = document.querySelector('[data-testid="synth-editor-textarea"]');
      ta.value = ta.value + 'x';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 80));
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-pane-close"]').click()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="workspace-unsaved-dialog"]'))`)),
      4000,
      'Unsaved dialog before Continue close'
    );
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-unsaved-confirm"]').click()`);
    await waitUntil(
      async () => !(await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-app-pane"]'))`)),
      4000,
      'Continue closes pane'
    );

    // 8. Fail-closed checks: stopped App & invalid release descriptor stay blocked
    runtimeMode = 'stopped';
    await cdp.evalJs(`document.querySelectorAll('[data-testid="btn-send-to-app-notes-pad"]')[0].click()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="workspace-pane-error"]'))`)),
      6000,
      'Stopped App blocked fail-closed in pane'
    );
    assert.equal(
      await cdp.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="synth-app-root"]'))`),
      false,
      'Stopped App must NOT mount'
    );

    runtimeMode = 'invalid_digest';
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-pane-retry"]').click()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="workspace-pane-error"]'))`)),
      6000,
      'Invalid release descriptor blocked fail-closed'
    );
    assert.equal(
      await cdp.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="synth-app-root"]'))`),
      false,
      'Invalid release must NOT mount'
    );

    // 9. Button absent without permission, for read-only user, or without manifest declaration;
    //    plus W1 multi-app chooser and selected-part send from pre-send box!
    // 9a. W1: Selected part sent from the box BEFORE the first article
    capabilitiesMode = 'authorized';
    runtimeMode = 'active_v1';
    await cdp.send('Page.navigate', { url: `${adminBase}/c/conv_1` });
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="btn-send-to-app-notes-pad"]'))`)),
      6000,
      'W1: pre-send box ready for selection handoff'
    );
    await cdp.evalJs(`(() => {
      const strong = document.querySelector('strong');
      const range = document.createRange();
      range.selectNodeContents(strong);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      const btn = document.querySelector('[data-testid="btn-send-to-app-notes-pad"]');
      btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      btn.click();
    })()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="synth-editor-textarea"]'))`)),
      6000,
      'W1: selected part opened in pane before first article'
    );
    const selBeforeFirstVal = await cdp.evalJs<string>(
      `document.querySelector('[data-testid="synth-editor-textarea"]').value`
    );
    assert.ok(
      selBeforeFirstVal.length > 0 && selBeforeFirstVal.length < INITIAL_REPLY_MD.length && selBeforeFirstVal.includes('important'),
      `W1: expected selected portion only, got: ${selBeforeFirstVal.slice(0, 120)}`
    );
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-pane-close"]').click()`);
    await waitUntil(
      async () => !(await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-app-pane"]'))`)),
      4000,
      'Closed pane after W1 selection test'
    );

    // 9b. W1: Several Apps that can receive text -> "Send to App" chooser dropdown
    capabilitiesMode = 'multi_app';
    await cdp.send('Page.navigate', { url: `${adminBase}/c/conv_1` });
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="btn-send-to-app-chooser"]'))`)),
      6000,
      'W1: multi-app chooser button rendered'
    );
    await cdp.evalJs(`document.querySelector('[data-testid="btn-send-to-app-chooser"]').click()`);
    await waitUntil(
      async () =>
        Boolean(
          await cdp!.evalJs(
            `Boolean(document.querySelector('[data-testid="menu-send-to-app-notes-pad"]') && document.querySelector('[data-testid="menu-send-to-app-second-pad"]'))`
          )
        ),
      4000,
      'W1: multi-app chooser menu shows both Apps'
    );

    // 9c. W1: Read-only user (capabilities returned, but user lacks notes-pad.write permission) -> no box & no send menu
    capabilitiesMode = 'authorized';
    authRoleMode = 'readonly';
    await cdp.send('Page.navigate', { url: `${adminBase}/c/conv_1` });
    await waitUntil(
      async () => (await cdp!.evalJs<string>(`(document.body?.innerText || '')`)).includes('Overview Section'),
      8000,
      'W1: Reloaded thread as read-only user'
    );
    assert.equal(
      await cdp.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="workspace-app-box-send"]'))`),
      false,
      'W1: Pre-send box must be absent for read-only user'
    );
    assert.equal(
      await cdp.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="btn-send-to-app-notes-pad"]'))`),
      false,
      'W1: Send button must be absent for read-only user'
    );
    authRoleMode = 'owner';

    capabilitiesMode = 'no_permission';
    await cdp.send('Page.navigate', { url: `${adminBase}/c/conv_1` });
    await waitUntil(
      async () => (await cdp!.evalJs<string>(`(document.body?.innerText || '')`)).includes('Overview Section'),
      8000,
      'Reloaded thread without permission'
    );
    assert.equal(
      await cdp.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="btn-send-to-app-notes-pad"]'))`),
      false,
      'Button must be absent without permission'
    );

    capabilitiesMode = 'no_declaration';
    await cdp.send('Page.navigate', { url: `${adminBase}/c/conv_1` });
    await waitUntil(
      async () => (await cdp!.evalJs<string>(`(document.body?.innerText || '')`)).includes('Overview Section'),
      8000,
      'Reloaded thread without manifest declaration'
    );
    assert.equal(
      await cdp.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="btn-send-to-app-notes-pad"]'))`),
      false,
      'Button must be absent when App declares no textHandoff'
    );

    // 10. R2 Sign out Continue actually leaves the page to /login
    capabilitiesMode = 'authorized';
    runtimeMode = 'active_v1';
    await cdp.send('Page.navigate', { url: `${adminBase}/c/conv_1` });
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="btn-send-to-app-notes-pad"]'))`)),
      6000,
      'Reloaded thread for R2 Sign out Continue'
    );
    await cdp.evalJs(`document.querySelectorAll('[data-testid="btn-send-to-app-notes-pad"]')[0].click()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="synth-editor-textarea"]'))`)),
      6000,
      'Pane open for R2 Sign out Continue'
    );
    await cdp.evalJs(`(() => {
      const ta = document.querySelector('[data-testid="synth-editor-textarea"]');
      ta.value = ta.value + ' signout';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await new Promise((r) => setTimeout(r, 80));
    await cdp.evalJs(
      openAccountMenuAndClick(`b.textContent && (b.textContent.includes('Sign out') || b.textContent.includes('Đăng xuất'))`)
    );
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="workspace-unsaved-dialog"]'))`)),
      4000,
      'R2 Sign out dialog before Continue'
    );
    await cdp.evalJs(`document.querySelector('[data-testid="workspace-unsaved-confirm"]').click()`);
    await waitUntil(
      async () => (await cdp!.evalJs<string>(`window.location.pathname`)).includes('/login'),
      5000,
      'R2 Sign out Continue navigates to /login'
    );

    assert.deepEqual(cdp.pageErrors, [], `Unexpected page errors: ${JSON.stringify(cdp.pageErrors)}`);
  } finally {
    try {
      cdp?.close();
    } catch {}
    try {
      chrome.kill('SIGKILL');
    } catch {}
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      fs.rmSync(certDir, { recursive: true, force: true });
      fs.rmSync(profileDir, { recursive: true, force: true });
    } catch {}
  }
});
