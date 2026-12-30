import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';

function generateLocalTlsCert(dir: string): { key: Buffer; cert: Buffer } {
  const keyPath = path.join(dir, 'u1.key.pem');
  const certPath = path.join(dir, 'u1.cert.pem');
  const openssl = ['C:\\Program Files\\Git\\usr\\bin\\openssl.exe', '/usr/bin/openssl', 'openssl'].find(
    (c) => c === 'openssl' || fs.existsSync(c)
  )!;
  execFileSync(
    openssl,
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '1',
      '-subj', '/CN=admin.u1.test',
      '-addext', 'subjectAltName=DNS:admin.u1.test,IP:127.0.0.1',
    ],
    { stdio: 'pipe' }
  );
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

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
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

test('[DIR2B-U1-REAL-BROWSER] U1-1, U1-2, U1-5, U1-6, U1-7: every startup asset broken individually (200 HTML & 404) shows boot-guard in <=2s, 1-click Reload reaches real Sign-in screen, Retry after config error still catches failures, webbios_user_language respected', async () => {
  const chromePath = findChrome();
  assert.ok(chromePath, 'Chrome/Chromium required for U1 real-browser E2E');
  assert.ok(fs.existsSync(path.join(DASH_DIST, 'index.html')), 'Built dashboard required');
  assert.ok(fs.existsSync(path.join(DASH_DIST, 'assets/404.html')), 'Built assets/404.html required');
  assert.ok(fs.existsSync(path.join(DASH_DIST, 'boot-guard.js')), 'Built boot-guard.js required');
  assert.ok(fs.existsSync(path.join(DASH_DIST, 'assets-manifest.json')), 'Built assets-manifest.json required');

  const manifest = JSON.parse(fs.readFileSync(path.join(DASH_DIST, 'assets-manifest.json'), 'utf8')) as {
    buildLabel: string;
    files: Array<{ path: string; sha256: string }>;
  };
  assert.ok(manifest.files.length >= 10, 'assets-manifest.json must list built assets');

  let brokenAssetPath: string | null = null;
  let brokenMode: 'html200' | 'notfound404' = 'html200';
  let breakConfig = false;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-u1-chrome-'));
  const tls = generateLocalTlsCert(userDataDir);

  const server = https.createServer(tls, (req, res) => {
    const url = new URL(req.url || '/', 'https://admin.u1.test');
    const pathname = url.pathname;
    const origin = `https://admin.u1.test:${(server.address() as { port: number }).port}`;

    // Valid runtime config so real Sign-in screen boots (U1-5.2)
    if (pathname === '/webbios-config.json') {
      if (breakConfig) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'config temporarily unavailable' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          schemaVersion: '1.0.0',
          instanceId: 'inst_u1_browser_test',
          domainMode: 'custom_domain',
          adminOrigin: origin,
          apiBaseUrl: `${origin}/v1/admin`,
          configVersion: 1,
          issuedAt: '2026-12-30T00:00:00Z',
          dashboardReleaseDigest: 'a'.repeat(64),
          overlayDigest: 'b'.repeat(64),
        })
      );
      return;
    }

    if (pathname === '/v1/public/instance-metadata') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(
        JSON.stringify({
          configured: true,
          instanceId: 'inst_u1_browser_test',
          domainMode: 'custom_domain',
          domainReadiness: 'verified',
          transportProfile: 'custom_domain',
          adminOrigin: origin,
          apiOrigin: origin,
          apiBaseUrl: `${origin}/v1/admin`,
          versionState: 'aligned',
          coreReleaseVersion: manifest.buildLabel,
          apiVersion: manifest.buildLabel,
          apiReleaseDigest: 'c'.repeat(64),
          dashboardVersion: manifest.buildLabel,
          dashboardReleaseDigest: 'a'.repeat(64),
          overlayConfigVersion: 1,
          overlayDigest: 'b'.repeat(64),
        })
      );
      return;
    }

    if (pathname === '/v1/public/settings') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ data: { 'site.name': 'WebbiOS U1 E2E', 'site.language': 'en' } }));
      return;
    }

    if (pathname.startsWith('/v1/')) {
      res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
      return;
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
      if (brokenAssetPath && pathname === brokenAssetPath) {
        if (brokenMode === 'html200') {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'public, max-age=14400',
          });
          res.end('<!doctype html><html><body>SPA fallback HTML</body></html>');
          return;
        }
        res.writeHead(404, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(fs.readFileSync(path.join(DASH_DIST, 'assets/404.html')));
        return;
      }

      const filePath = path.join(DASH_DIST, pathname.replace(/^\//, ''));
      if (fs.existsSync(filePath)) {
        const ct = pathname.endsWith('.css')
          ? 'text/css; charset=utf-8'
          : pathname.endsWith('.js') || pathname.endsWith('.mjs')
            ? 'application/javascript; charset=utf-8'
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

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(fs.readFileSync(path.join(DASH_DIST, 'index.html')));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const baseUrl = `https://admin.u1.test:${port}`;
  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-sandbox',
      '--ignore-certificate-errors',
      '--host-resolver-rules=MAP admin.u1.test 127.0.0.1',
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
    await cdp.send('Network.enable');

    // First verify normal boot reaches the real Sign-in screen (U1-5.2) and collect ALL startup-loaded assets
    const requestedAssets = new Set<string>();
    // Track requests via Performance API after normal load
    await cdp.send('Page.navigate', { url: `${baseUrl}/login` });
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('input[type="password"]'))`)),
      10000,
      'Real Sign-in screen renders on clean boot'
    );
    const perfAssets = await cdp.evalJs<string[]>(
      `performance.getEntriesByType('resource').map(e => new URL(e.name).pathname).filter(p => p.startsWith('/assets/') && /\\.(m?js|css)$/.test(p))`
    );
    for (const p of perfAssets) requestedAssets.add(p);
    assert.ok(requestedAssets.size >= 8, `Expected >=8 startup assets, got ${requestedAssets.size}`);

    // U1-7: Set webbios_user_language = 'vi' (without i18nextLng) and verify Vietnamese fallback message!
    await cdp.evalJs(`localStorage.removeItem('i18nextLng'); localStorage.setItem('webbios_user_language', 'vi');`);

    // U1-1, U1-2, U1-5.1: Break EVERY startup-loaded asset ALONE in BOTH modes (200 HTML & 404) -> fallback in <= 2s!
    for (const assetPath of requestedAssets) {
      for (const mode of ['html200', 'notfound404'] as const) {
        brokenAssetPath = assetPath;
        brokenMode = mode;
        await cdp.send('Network.clearBrowserCache');
        // Pre-set auto-reload guard so we measure immediate fallback overlay timing cleanly
        await cdp.evalJs(`sessionStorage.setItem('wb_boot_guard_auto_reloaded_v1', '1');`);
        const t0 = Date.now();
        await cdp.send('Page.navigate', { url: `${baseUrl}/login?t=${t0}` });
        await waitUntil(
          async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="boot-guard-reload-btn"]'))`)),
          2000,
          `boot-guard fallback within 2s for ${assetPath} (${mode})`
        );
        const msg = await cdp.evalJs<string>(`document.querySelector('[data-testid="boot-guard-message"]')?.textContent || ''`);
        assert.equal(msg, 'Giao diện chưa tải xong. Hãy tải lại trang.', `U1-7: Vietnamese message expected for ${assetPath}`);
      }
    }

    // U1-5.2: With 4-hour cached wrong response on index-*.js, 1 click on Reload boots the REAL Sign-in screen!
    const indexAsset = Array.from(requestedAssets).find((p) => p.includes('/assets/index-'));
    assert.ok(indexAsset, 'index-*.js must be in startup assets');
    brokenAssetPath = indexAsset;
    brokenMode = 'html200';
    await cdp.send('Network.clearBrowserCache');
    await cdp.evalJs(`sessionStorage.setItem('wb_boot_guard_auto_reloaded_v1', '1');`);
    await cdp.send('Page.navigate', { url: `${baseUrl}/login` });
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="boot-guard-reload-btn"]'))`)),
      2000,
      'boot-guard shown for cached 200 HTML index-*.js'
    );
    brokenAssetPath = null;
    await cdp.evalJs(`document.querySelector('[data-testid="boot-guard-reload-btn"]').click()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('input[type="password"]'))`)),
      10000,
      '1-click Reload clears 4-hour cached wrong response and boots REAL Sign-in screen'
    );

    // U1-6: Config error screen -> Retry when App chunk is broken -> boot-guard STILL catches it!
    const appAsset = Array.from(requestedAssets).find((p) => p.includes('/assets/App-'));
    assert.ok(appAsset, 'App-*.js must be in startup assets');
    breakConfig = true;
    brokenAssetPath = null;
    await cdp.send('Network.clearBrowserCache');
    await cdp.evalJs(`sessionStorage.setItem('wb_boot_guard_auto_reloaded_v1', '1');`);
    await cdp.send('Page.navigate', { url: `${baseUrl}/login` });
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[role="alert"] button'))`)),
      6000,
      'Config error screen with Retry button'
    );
    // Now config succeeds, but App-*.js is broken -> press Retry -> boot-guard MUST show fallback!
    breakConfig = false;
    brokenAssetPath = appAsset;
    brokenMode = 'notfound404';
    await cdp.evalJs(`document.querySelector('[role="alert"] button').click()`);
    await waitUntil(
      async () => Boolean(await cdp!.evalJs(`Boolean(document.querySelector('[data-testid="boot-guard-reload-btn"]'))`)),
      2000,
      'U1-6: boot-guard catches broken App chunk after Retry from config error screen'
    );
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
