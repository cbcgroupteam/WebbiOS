import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const REPO_ROOT = path.resolve(process.cwd());
const DASH_DIST = path.resolve(REPO_ROOT, 'apps/dashboard/dist');

function findChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean) as string[];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

async function connectCdp(wsUrl: string) {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = (e) => reject(new Error(`WebSocket error: ${String(e)}`));
  });
  let idSeq = 1;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    }
  };
  return {
    send(method: string, params: Record<string, unknown> = {}) {
      const id = idSeq++;
      return new Promise<any>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    async evalJs<T = any>(expression: string): Promise<T> {
      const res = await this.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res?.exceptionDetails) {
        throw new Error(`Browser eval exception: ${res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)}`);
      }
      return res?.result?.value as T;
    },
    close() {
      try {
        ws.close();
      } catch {
        // ignore
      }
    },
  };
}

async function waitUntil(fn: () => Promise<boolean>, timeoutMs: number, label: string) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

test('[DIR2B-U1-REAL-BROWSER] Broken /assets/*.js (200 HTML & 404) shows boot-guard message + Reload button and recovers on 1 click; /assets/404.html present', async () => {
  const chromePath = findChrome();
  assert.ok(chromePath, 'Chrome/Chromium required for U1 real-browser E2E');
  assert.ok(fs.existsSync(path.join(DASH_DIST, 'index.html')), 'Built dashboard required');
  assert.ok(fs.existsSync(path.join(DASH_DIST, 'assets/404.html')), 'Built assets/404.html required');
  assert.ok(fs.existsSync(path.join(DASH_DIST, 'boot-guard.js')), 'Built boot-guard.js required');
  assert.ok(fs.existsSync(path.join(DASH_DIST, 'assets-manifest.json')), 'Built assets-manifest.json required');

  let assetMode: 'html200' | 'notfound404' | 'ok' = 'html200';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    // Simulate cache recovery when assetMode === 'ok'
    if (pathname.startsWith('/assets/') && pathname.endsWith('.js')) {
      if (assetMode === 'ok') {
        const filePath = path.join(DASH_DIST, pathname.replace(/^\//, ''));
        if (fs.existsSync(filePath)) {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
          res.end(fs.readFileSync(filePath));
          return;
        }
      }
      if (assetMode === 'html200') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'public, max-age=14400',
        });
        res.end('<!doctype html><html><body>SPA fallback HTML</body></html>');
        return;
      }
      if (assetMode === 'notfound404') {
        res.writeHead(404, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(fs.readFileSync(path.join(DASH_DIST, 'assets/404.html')));
        return;
      }
    }

    if (pathname === '/assets-manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(path.join(DASH_DIST, 'assets-manifest.json')));
      return;
    }

    if (pathname === '/boot-guard.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(fs.readFileSync(path.join(DASH_DIST, 'boot-guard.js')));
      return;
    }

    if (pathname.startsWith('/assets/')) {
      const filePath = path.join(DASH_DIST, pathname.replace(/^\//, ''));
      if (fs.existsSync(filePath)) {
        const ct = pathname.endsWith('.css')
          ? 'text/css; charset=utf-8'
          : pathname.endsWith('.woff2')
            ? 'font/woff2'
            : 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': ct });
        res.end(fs.readFileSync(filePath));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(fs.readFileSync(path.join(DASH_DIST, 'assets/404.html')));
      return;
    }

    // SPA routes (/settings/updates, /c/conv-1, /)
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(path.join(DASH_DIST, 'index.html')));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-u1-chrome-'));
  const chrome = spawn(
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

  let cdp: Awaited<ReturnType<typeof connectCdp>> | null = null;
  try {
    let wsEndpoint = '';
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome DevTools startup timeout')), 15000);
      chrome.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        const m = text.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          wsEndpoint = m[1];
          clearTimeout(timer);
          resolve();
        }
      });
    });

    const pagesRes = await fetch(wsEndpoint.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list'));
    const pages = (await pagesRes.json()) as Array<{ webSocketDebuggerUrl?: string; type?: string }>;
    const pageTarget = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'Page CDP target required');

    cdp = await connectCdp(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    // Case 1: Every /assets/*.js returns 200 HTML with 4-hour Cache-Control -> NEVER empty #root
    assetMode = 'html200';
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/settings/updates` });
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`document.querySelector('[data-testid="boot-guard-reload-btn"]')`)),
      16000,
      'boot-guard fallback UI on 200 HTML script error'
    );
    const guardText1 = await cdp.evalJs<string>(`document.getElementById('root')?.textContent || ''`);
    assert.ok(guardText1.length > 20, 'Root must display visible recovery message, never empty');

    // Clicking Reload refreshes browser cache (cache: 'reload') and recovers cleanly on 1 click!
    assetMode = 'ok';
    await cdp.evalJs(`document.querySelector('[data-testid="boot-guard-reload-btn"]').click()`);
    await waitUntil(
      async () => {
        const hasFallback = await cdp!.evalJs<boolean>(`Boolean(document.querySelector('[data-testid="boot-guard-fallback"]'))`);
        const rootLen = await cdp!.evalJs<number>(`(document.getElementById('root')?.innerHTML || '').length`);
        return !hasFallback && rootLen > 0;
      },
      12000,
      '1-click Reload clears 4-hour cached wrong response and boots real Dashboard app'
    );

    // Case 2: Every /assets/*.js returns 404 (assets/404.html) -> NEVER empty #root
    assetMode = 'notfound404';
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/c/conv-123` });
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`document.querySelector('[data-testid="boot-guard-reload-btn"]')`)),
      16000,
      'boot-guard fallback UI on 404 script error'
    );

    // Case 3: Missing /assets/nonexistent.js returns 404 no-store, while /settings/updates & /c/conv-123 return 200 HTML
    const missingAssetRes = await fetch(`http://127.0.0.1:${port}/assets/nonexistent-hash.js`);
    assert.equal(missingAssetRes.status, 404);
    assert.match(missingAssetRes.headers.get('cache-control') || '', /no-store/i);

    const spaUpdates = await fetch(`http://127.0.0.1:${port}/settings/updates`);
    assert.equal(spaUpdates.status, 200);
    const spaChat = await fetch(`http://127.0.0.1:${port}/c/conv-123`);
    assert.equal(spaChat.status, 200);
  } finally {
    cdp?.close();
    chrome.kill('SIGKILL');
    server.close();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});
