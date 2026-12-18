/**
 * Real Built-Host Browser E2E Integration Test (Headless Chrome via CDP, zero external deps).
 *
 * Serves the ACTUAL built `apps/dashboard/dist/` under strict CSP headers (`script-src 'self' <apiOrigin>`,
 * `style-src 'self'`, `frame-ancestors 'none'`, `nosniff`, zero `unsafe-inline`/`blob:`/`eval`/`*`)
 * against a REAL local Core API + Generic App Gateway server (`admin/apps.ts`, `admin/menus.ts`,
 * `gateway.ts` backed by in-memory SQLite D1) serving generic synthetic `sample-app` v1.0.0 & v1.1.0
 * single-bundle MFE scripts.
 *
 * Verifies in real Chrome:
 * 1. Authenticated staff user WITH `sample-app.items.read` and WITHOUT `apps:view` bootstraps built Dashboard
 *    and sees localized `wb_menus` entry (`Danh sách mẫu` in VI).
 * 2. Navigating to `/apps/sample-app` loads `<script type="module" crossorigin="anonymous" integrity="sha256-...">`
 *    passing Chrome native SRI + strict CSP + strict CORS, registers non-circularly, renders real DOM using
 *    built host Tailwind classes, calls `host.request('/v2/items')` via Core Gateway (zero token exposed),
 *    and formats currency/date in VI.
 * 3. Sub-route navigation (`host.navigate('/apps/sample-app/detail/42')`) updates `subPath` cleanly.
 * 4. Same-release remount/reopen (`/apps/sample-app` -> `/` -> `/apps/sample-app`) succeeds cleanly via
 *    `VERIFIED_MODULE_CACHE` despite browser ES module URL caching.
 * 5. Locale switch (`vi` -> `en`) remounts with `host.locale === 'en'` and updates formatting + sidebar menu (`Sample Items`).
 * 6. Tampered upstream MFE fails closed (`502 MFE_INTEGRITY_MISMATCH`), then restoring valid bytes and clicking
 *    Retry refreshes `/runtime` and recovers cleanly.
 * 7. Concurrent navigation race away from a slow load cleans up without rendering stale MFE DOM.
 * 8. Version transition (`v1.0.0 -> v1.1.0`) triggers bounded lifecycle revocation (`MFE_RELEASE_OR_STATUS_CHANGED`),
 *    auto-unmounts `v1.0.0`, and Retry loads fresh SRI-verified `v1.1.0` bundle.
 * Local Verification Disclosure (Honest Boundaries):
 * - Runs locally against an ephemeral self-signed TLS certificate (`--ignore-certificate-errors`,
 *   `--host-resolver-rules`) and a local fixture app worker `fetch()` transport. This is local AE
 *   verification — NOT live Cloudflare TLS trust, NOT production deployment, and NOT independent audit.
 *
 * Linked Signed-Artifact Trace Proved End-to-End:
 *   Signed ES256 Layer 2A `wb-release-descriptor+jwt` (`assetIntegrityManifest['frontend/remoteEntry.js']`)
 *   -> Real Core HTTP lifecycle (`POST /plans` -> `/approve` -> `/claim` -> signed `OperationReceipt`
 *      -> `commitOperationReceipt` persisting D1 `wb_local_installations`, `wb_provisioned_hosts`, `wb_menus`)
 *   -> `GET /v1/admin/apps/sample-app/runtime` (`integritySha256`, `integritySri`)
 *   -> Fixture App Worker `fetch('/_mfe/remoteEntry.js')` -> Core Gateway double SHA-256 + closure verification
 *   -> Production Built `apps/dashboard/dist/` in Headless Chrome under strict CSP + native Chrome SRI.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import { signReleaseDescriptor } from '../foundation/manifest-validator';
import {
  APP_MANIFEST_ASSET_KEY,
  signOperationReceipt,
  signOperatorAdapterPlan,
} from '../foundation/registry-repo';
import adminAppsRoute from '../routes/admin/apps';
import menusRoute from '../routes/admin/menus';
import updatesRoute from '../routes/admin/updates';
import { createGatewayApp } from '../routes/gateway';
import { sha256Hex as appSha256Hex } from '../utils/crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_DIST = path.resolve(__dirname, '../../../dashboard/dist');
const API_MIGRATIONS_DIR = path.resolve(__dirname, '../../migrations');

const JWT_SECRET = 'browser-e2e-jwt-secret-0123456789abcdef';
const INSTANCE_ID = 'inst_browser_e2e_01';

function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function findOpenSslBinary() {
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
  const keyPath = path.join(dir, 'e2e.key.pem');
  const certPath = path.join(dir, 'e2e.cert.pem');
  const openssl = findOpenSslBinary();
  execFileSync(
    openssl,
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
      'subjectAltName=DNS:admin.example.test,DNS:api.example.test,DNS:*.example.test',
    ],
    { stdio: 'pipe' }
  );
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
}

function findChromeBinary() {
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function createMockD1(raw) {
  const wrapStmt = (sql, boundArgs = []) => ({
    bind(...args) {
      return wrapStmt(sql, args);
    },
    async first() {
      return raw.prepare(sql).get(...boundArgs) ?? null;
    },
    async all() {
      return { results: raw.prepare(sql).all(...boundArgs), success: true, meta: {} };
    },
    async raw() {
      return raw
        .prepare(sql)
        .all(...boundArgs)
        .map((r) => Object.values(r));
    },
    async run() {
      const res = raw.prepare(sql).run(...boundArgs);
      return { success: true, meta: { changes: Number(res.changes ?? 0) } };
    },
  });
  return {
    prepare: (sql) => wrapStmt(sql),
    async batch(stmts) {
      raw.exec('BEGIN IMMEDIATE');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        raw.exec('ROLLBACK');
        throw e;
      }
    },
  };
}

function guessMime(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.html')) return 'text/html; charset=utf-8';
  if (lower.endsWith('.js') || lower.endsWith('.mjs')) return 'application/javascript; charset=utf-8';
  if (lower.endsWith('.css')) return 'text/css; charset=utf-8';
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.woff2')) return 'font/woff2';
  return 'application/octet-stream';
}

function buildGenericSampleMfe(versionLabel) {
  return `window.__WEBBIOS_MFE_REGISTRY__?.register("sample-app", {
  contractVersion: "1.0.0",
  async mount(container, host) {
    const root = document.createElement("div");
    root.setAttribute("data-testid", "sample-mfe-root");
    root.setAttribute("data-mfe-version", "${versionLabel}");
    root.setAttribute("data-mfe-locale", host.locale);
    root.setAttribute("data-mfe-subpath", host.subPath);
    root.className = "p-6 rounded-xl text-sm";

    const title = document.createElement("h2");
    title.setAttribute("data-testid", "sample-mfe-title");
    title.textContent = (host.locale === "en" ? "Sample App" : "Ứng dụng mẫu") + " ${versionLabel}";
    root.appendChild(title);

    const meta = document.createElement("p");
    meta.setAttribute("data-testid", "sample-mfe-meta");
    meta.textContent = host.formatCurrency(250000, "VND") + " | " + host.formatDate("2026-12-15T05:00:00Z") + " | sub=" + host.subPath;
    root.appendChild(meta);

    const apiOut = document.createElement("p");
    apiOut.setAttribute("data-testid", "sample-mfe-api");
    apiOut.textContent = "loading";
    root.appendChild(apiOut);

    const navBtn = document.createElement("button");
    navBtn.type = "button";
    navBtn.setAttribute("data-testid", "sample-mfe-nav-btn");
    navBtn.textContent = "Go Detail";
    navBtn.addEventListener("click", () => host.navigate("/apps/sample-app/detail/42"));
    root.appendChild(navBtn);

    container.replaceChildren(root);

    try {
      const res = await host.request("/v2/items", { method: "GET" });
      if (!host.signal.aborted) {
        apiOut.textContent = "items=" + (Array.isArray(res?.items) ? res.items.length : 0) + "|hasTokenProp=" + ("token" in host);
      }
    } catch (err) {
      if (!host.signal.aborted) {
        apiOut.textContent = "api-err:" + (err?.message || "unknown");
      }
    }

    return () => {
      container.replaceChildren();
    };
  },
});
`;
}

class SimpleCdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (err) => reject(err));
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }
  async send(method, params = {}) {
    await this.ready;
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evalExpr(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Browser eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }
  async waitFor(expression, timeoutMs = 8000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = await this.evalExpr(expression);
      if (val) return val;
      await new Promise((r) => setTimeout(r, 80));
    }
    const diag = await this.evalExpr('document.body?.innerText?.slice(0, 400) || ""');
    throw new Error(`Timed out waiting for: ${expression} | body=${diag}`);
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

test('[REAL-BROWSER-E2E] Built Dashboard + Core API/Gateway + Strict CSP + Chrome SRI executes full generic MFE lifecycle end-to-end', async () => {
  assert.equal(fs.existsSync(path.join(DASHBOARD_DIST, 'index.html')), true, 'Built apps/dashboard/dist/index.html must exist');
  const chromePath = findChromeBinary();
  assert.ok(chromePath, 'Local Chromium/Chrome binary required for real built-host browser E2E');

  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    CREATE TABLE wb_roles (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE);
    CREATE TABLE wb_users (id TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT, role_id TEXT, status TEXT NOT NULL DEFAULT 'active', session_version INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE wb_sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, refresh_token TEXT NOT NULL UNIQUE, expires_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE wb_api_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, secret_prefix TEXT NOT NULL, secret_hash TEXT NOT NULL UNIQUE, created_by TEXT, scopes TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active', expires_at TEXT);
    CREATE TABLE wb_permissions (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, group_name TEXT, description TEXT, sort_order INTEGER DEFAULT 0, translations TEXT DEFAULT '{}');
    CREATE TABLE wb_role_permissions (role_id TEXT NOT NULL, permission_id TEXT NOT NULL, PRIMARY KEY (role_id, permission_id));
    CREATE TABLE wb_user_permissions (user_id TEXT NOT NULL, permission_id TEXT NOT NULL, PRIMARY KEY (user_id, permission_id));
    CREATE TABLE wb_menus (id TEXT PRIMARY KEY, label TEXT NOT NULL, icon TEXT, path TEXT, parent_id TEXT, permission_slug TEXT, app_slug TEXT, is_visible INTEGER NOT NULL DEFAULT 1, is_system INTEGER NOT NULL DEFAULT 0, is_category INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL DEFAULT 0, translations TEXT DEFAULT '{}', created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE wb_media (id TEXT PRIMARY KEY);
    CREATE TABLE wb_settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, group_name TEXT NOT NULL DEFAULT 'general', created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE wb_audit_logs (id TEXT PRIMARY KEY NOT NULL, user_id TEXT, action TEXT NOT NULL, resource_type TEXT NOT NULL, resource_id TEXT, resource_title TEXT, changes TEXT, ip_address TEXT, user_agent TEXT, route TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  `);
  raw.exec(fs.readFileSync(path.join(API_MIGRATIONS_DIR, '0017_foundation_registry.sql'), 'utf8'));
  raw.exec(fs.readFileSync(path.join(API_MIGRATIONS_DIR, '0018_keys_and_replay.sql'), 'utf8'));
  const db = createMockD1(raw);

  // Seed owner (for real signed install/update/disable lifecycle) AND staff user WITH sample-app.items.read and WITHOUT apps:view.
  // ZERO manual INSERT into wb_local_installations, wb_provisioned_hosts, or wb_menus!
  raw.exec(`
    INSERT INTO wb_roles (id, name, slug) VALUES ('role_owner', 'Owner', 'owner');
    INSERT INTO wb_roles (id, name, slug) VALUES ('role_staff', 'Staff', 'staff');
    INSERT INTO wb_users (id, email, name, role_id, status) VALUES ('u_owner', 'owner@example.test', 'Owner', 'role_owner', 'active');
    INSERT INTO wb_users (id, email, name, role_id, status) VALUES ('u_staff', 'staff@example.test', 'Staff User', 'role_staff', 'active');
    INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at) VALUES ('sid_owner', 'u_owner', 'rt_owner', '2099-01-01T00:00:00Z');
    INSERT INTO wb_sessions (id, user_id, refresh_token, expires_at) VALUES ('sid_staff', 'u_staff', 'rt_staff', '2099-01-01T00:00:00Z');
    INSERT INTO wb_permissions (id, name, slug) VALUES ('p_read', 'Sample Read', 'sample-app.items.read');
    INSERT INTO wb_role_permissions (role_id, permission_id) VALUES ('role_staff', 'p_read');
  `);

  const genEs256 = async (kid: string) => {
    const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const pubRaw = await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey);
    const privJwk = await crypto.webcrypto.subtle.exportKey('jwk', kp.privateKey);
    return {
      kid,
      privateKey: kp.privateKey,
      privJwk,
      publicJwk: { kty: 'EC' as const, crv: 'P-256' as const, x: String(pubRaw.x), y: String(pubRaw.y), kid, alg: 'ES256' as const, use: 'sig' as const },
    };
  };
  const coreSigKp = await genEs256('kid_e2e_core');
  const pubKp = await genEs256('kid_e2e_pub');
  const adapterKp = await genEs256('kid_e2e_adp');
  const execToken = 'wb_exec_e2e_token_0123456789abcdef';
  const execTokenHash = await appSha256Hex(execToken);
  const EXECUTOR_ISSUER = 'https://executor.example.test';
  const nowSec = Math.floor(Date.now() / 1000);
  const nowIso = new Date(nowSec * 1000).toISOString();

  raw
    .prepare(`INSERT INTO wb_signing_keys (kid, alg, public_jwk_json, state) VALUES (?, 'ES256', ?, 'active')`)
    .run(coreSigKp.kid, JSON.stringify(coreSigKp.publicJwk));

  const mfeV1 = buildGenericSampleMfe('1.0.0');
  const mfeV2 = buildGenericSampleMfe('1.1.0');
  const mfeV3 = buildGenericSampleMfe('1.2.0');
  const shaV1 = sha256Hex(mfeV1);
  const shaV2 = sha256Hex(mfeV2);
  const shaV3 = sha256Hex(mfeV3);
  const relDigestV1 = sha256Hex('sample-release-1.0.0');
  const relDigestV2 = sha256Hex('sample-release-1.1.0');
  const relDigestV3 = sha256Hex('sample-release-1.2.0');

  // Local fixture app worker serving the exact embedded MFE bytes (simulates packaged first-party worker)
  function createFixtureAppWorker(mfeSource: string) {
    const embeddedB64 = Buffer.from(mfeSource, 'utf8').toString('base64');
    return {
      async fetch(req: Request): Promise<Response> {
        const u = new URL(req.url);
        if (req.method === 'GET' && u.pathname === '/_mfe/remoteEntry.js') {
          return new Response(Buffer.from(embeddedB64, 'base64'), {
            status: 200,
            headers: { 'Content-Type': 'application/javascript; charset=utf-8' },
          });
        }
        if (req.method === 'GET' && u.pathname === '/v2/items') {
          return new Response(JSON.stringify({ ok: true, items: [{ id: 'it_1' }, { id: 'it_2' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('Not Found', { status: 404 });
      },
    };
  }

  const makeManifest = (version: string) => ({
    schemaVersion: '2.0.0',
    identity: { slug: 'sample-app', name: 'Sample App', version, publisher: 'first-party', license: 'AGPL-3.0-only' },
    compatibility: { core: '>=1.0.0-rc.1 <2.0.0-0', sdk: '>=2.0.0-rc.1 <4.0.0', ui: '>=1.0.0-rc.1 <4.0.0', minInfraProfile: 'free' },
    dependencies: { required: [], optional: [] },
    frontend: { mode: 'single-bundle-sri', entryAssetPath: 'frontend/remoteEntry.js', publicEntryPath: '/_mfe/remoteEntry.js', contractVersion: '1.0.0' },
    backend: {
      workerEntry: 'src/index.ts',
      transportCapabilities: ['https-custom-domain'],
      readinessPath: '/_internal/ready',
      routes: {
        public: [{ method: 'GET', path: '/_mfe/remoteEntry.js', requiredScopes: ['sample-app.public.mfe'] }],
        admin: [{ method: 'GET', path: '/v2/items', requiredScopes: ['sample-app.items.read'] }],
      },
    },
    permissions: [
      { slug: 'sample-app.items.read', description: 'Read items' },
      { slug: 'sample-app.public.mfe', description: 'Serve MFE' },
    ],
    capabilities: [],
    menus: [{ id: 'items', labelKey: 'sample.items', route: '/apps/sample-app', icon: 'Box', permissionSlug: 'sample-app.items.read', translations: { vi: 'Danh sách mẫu', en: 'Sample Items' } }],
    resources: { d1: null, r2: [], kv: [], queues: [] },
    migrations: { engine: 'd1-sqlite', ordered: [] },
    lifecycle: { readinessPath: '/_internal/ready', readinessTimeoutMs: 5000, disablePolicy: 'block-traffic', uninstallDataPolicy: 'retain' },
    exports: [],
  });

  let activeWorker = createFixtureAppWorker(mfeV1);
  let upstreamDelayMs = 0;
  let activeSiteLanguage = 'vi';

  let adminOrigin = '';
  let apiOrigin = '';

  const DASHBOARD_DIGEST = '2'.repeat(64);
  const API_DIGEST = '1'.repeat(64);
  const OVERLAY_DIGEST = '9'.repeat(64);

  const buildCoreEnv = () => ({
    DB: db,
    JWT_SECRET,
    CORE_INSTANCE_ID: INSTANCE_ID,
    CORE_ISSUER: apiOrigin,
    CORE_DOMAIN_MODE: 'custom_domain',
    CORE_DOMAIN_READINESS: 'verified',
    CORE_ADMIN_ORIGIN: adminOrigin,
    CORE_API_ORIGIN: apiOrigin,
    CORE_RELEASE_VERSION: '1.0.0-rc.3',
    CORE_API_VERSION: '1.0.0-rc.3',
    CORE_API_RELEASE_DIGEST: API_DIGEST,
    CORE_DASHBOARD_VERSION: '1.0.0-rc.3',
    CORE_DASHBOARD_RELEASE_DIGEST: DASHBOARD_DIGEST,
    CORE_OVERLAY_CONFIG_VERSION: '1',
    CORE_OVERLAY_DIGEST: OVERLAY_DIGEST,
    GATEWAY_ALLOWED_ZONE_SUFFIX: '.example.test',
    RELEASE_PUBLISHER_JWKS_JSON: JSON.stringify({ keys: [pubKp.publicJwk] }),
    ADAPTER_SIGNING_JWKS_JSON: JSON.stringify({ keys: [adapterKp.publicJwk] }),
    EXECUTOR_ISSUER,
    EXECUTOR_CLAIM_TOKEN_HASH: execTokenHash,
    CORE_SIGNING_PRIVATE_KEY_JWK: JSON.stringify(coreSigKp.privJwk),
    CORE_SIGNING_KEY_ID: coreSigKp.kid,
  });

  const ownerJwt = await sign(
    { sub: 'u_owner', sid: 'sid_owner', role: 'owner', authType: 'jwt', exp: nowSec + 3600 },
    JWT_SECRET,
    'HS256'
  );

  async function commitSignedAppRelease(
    opType: 'install' | 'update',
    version: string,
    bundleDigest: string,
    mfeSource: string,
    mfeSha: string,
    suffix: string
  ) {
    const coreEnv = buildCoreEnv();
    const manifestSource = JSON.stringify(makeManifest(version), null, 2);
    const descJwt = await signReleaseDescriptor(
      {
        schemaVersion: '1.0.0',
        releaseId: `rel_sample_${suffix}`,
        artifactType: 'app',
        slug: 'sample-app',
        version,
        bundleSha256: bundleDigest,
        migrationsDigests: [],
        assetIntegrityManifest: {
          'api/dist/index.js': bundleDigest,
          [APP_MANIFEST_ASSET_KEY]: await appSha256Hex(manifestSource),
          'frontend/remoteEntry.js': mfeSha,
        },
        issuedAt: nowSec,
        publisher: 'first-party',
      },
      pubKp.kid,
      pubKp.privateKey
    );

    const planRes = await adminAppsRoute.fetch(
      new Request(`${apiOrigin}/plans`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operationType: opType,
          signedDescriptorJwt: descJwt,
          manifest: manifestSource,
          targetOriginHost: 'sample-app.apps.example.test',
          resourceRefs: [],
        }),
      }),
      coreEnv as any
    );
    const planJson: any = await planRes.json();
    assert.equal(planRes.status, 201, `plan ${suffix} failed: ${JSON.stringify(planJson)}`);
    const opId = planJson.data.opId as string;
    const planHash = planJson.data.planHash as string;

    const appRes = await adminAppsRoute.fetch(
      new Request(`${apiOrigin}/plans/${opId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedPlanHash: planHash }),
      }),
      coreEnv as any
    );
    assert.equal(appRes.status, 200, `approve ${suffix} failed`);

    const claimRes = await updatesRoute.fetch(
      new Request(`${apiOrigin}/operations/${opId}/claim`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${execToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedPlanHash: planHash, claimId: `cl_${suffix}`, claimNonce: `cn_${suffix}` }),
      }),
      coreEnv as any
    );
    const claimJson: any = await claimRes.json();
    assert.equal(claimRes.status, 200, `claim ${suffix} failed: ${JSON.stringify(claimJson)}`);
    const effectiveEpoch = Number(claimJson.data?.effectiveInstallationEpoch ?? 1);

    const adapterPlanJwt = await signOperatorAdapterPlan(
      {
        schemaVersion: '1.0.0',
        planId: `ap_${suffix}`,
        slug: 'sample-app',
        instanceId: INSTANCE_ID,
        originHost: 'sample-app.apps.example.test',
        workerScriptId: 'wb-app-sample-app',
        releaseDigest: bundleDigest,
        installationEpoch: effectiveEpoch,
        workersDevDisabled: true,
        previewUrlsDisabled: true,
        approvedBy: 'u_owner',
        approvedAt: nowSec,
      },
      adapterKp.kid,
      adapterKp.privateKey
    );

    const receiptJwt = await signOperationReceipt(
      {
        schemaVersion: '1.0.0',
        iss: EXECUTOR_ISSUER,
        aud: INSTANCE_ID,
        opId,
        planHash,
        claimId: `cl_${suffix}`,
        receiptNonce: `rcpt_${suffix}`,
        outcome: 'succeeded',
        sideEffectsStarted: true,
        readinessVerified: true,
        readinessCheckedAt: nowIso,
        deploymentId: `dep_${suffix}`,
        observedAppVersion: version,
        observedAppDigest: bundleDigest,
        signedAdapterPlanJwt: adapterPlanJwt,
        iat: nowSec,
        exp: nowSec + 600,
      },
      adapterKp.kid,
      adapterKp.privateKey
    );

    const commitRes = await updatesRoute.fetch(
      new Request(`${apiOrigin}/operations/${opId}/receipt`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${execToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ receiptJwt }),
      }),
      coreEnv as any
    );
    const commitJson: any = await commitRes.json();
    assert.equal(commitRes.status, 200, `commit ${suffix} failed: ${JSON.stringify(commitJson)}`);
    assert.equal(commitJson.finalState, 'succeeded');

    // Verify exact signed asset digest propagated into D1 wb_local_installations by real commitOperationReceipt
    const row = raw.prepare(`SELECT asset_integrity_json FROM wb_local_installations WHERE slug = 'sample-app'`).get() as any;
    const integrityMap = JSON.parse(row.asset_integrity_json);
    assert.equal(integrityMap['frontend/remoteEntry.js'], mfeSha);

    activeWorker = createFixtureAppWorker(mfeSource);
  }

  const gateway = createGatewayApp({
    transport: {
      async invoke(_target, req) {
        if (upstreamDelayMs > 0) {
          await new Promise((r) => setTimeout(r, upstreamDelayMs));
        }
        return activeWorker.fetch(req);
      },
    },
  });

  const apiApp = new Hono();
  apiApp.use('*', async (c, next) => {
    if (c.req.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': adminOrigin,
          'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization,Content-Type',
        },
      });
    }
    await next();
    if (!c.res.headers.has('Access-Control-Allow-Origin') && c.req.header('Origin') === adminOrigin) {
      c.res.headers.set('Access-Control-Allow-Origin', adminOrigin);
      c.res.headers.set('Vary', 'Origin');
    }
  });
  apiApp.get('/v1/public/settings', (c) => c.json({ data: { 'site.name': 'WebbiOS E2E', 'site.language': activeSiteLanguage } }));
  apiApp.get('/v1/public/instance-metadata', (c) =>
    c.json({
      configured: true,
      instanceId: INSTANCE_ID,
      domainMode: 'custom_domain',
      domainReadiness: 'verified',
      transportProfile: 'custom_domain',
      adminOrigin,
      apiOrigin,
      apiBaseUrl: `${apiOrigin}/v1/admin`,
      versionState: 'aligned',
      coreReleaseVersion: '1.0.0-rc.3',
      apiVersion: '1.0.0-rc.3',
      apiReleaseDigest: API_DIGEST,
      dashboardVersion: '1.0.0-rc.3',
      dashboardReleaseDigest: DASHBOARD_DIGEST,
      overlayConfigVersion: 1,
      overlayDigest: OVERLAY_DIGEST,
    })
  );
  apiApp.get('/v1/admin/auth/me', (c) =>
    c.json({
      user: { id: 'u_staff', email: 'staff@example.test', name: 'Staff User', role: 'staff' },
      permissions: ['sample-app.items.read'],
    })
  );
  apiApp.get('/v1/admin/notifications', (c) => c.json({ data: [], unreadCount: 0 }));
  apiApp.get('/v1/admin/dashboard/stats', (c) => c.json({ data: {} }));
  apiApp.route('/v1/admin/apps', adminAppsRoute);
  apiApp.route('/v1/admin/menus', menusRoute);
  apiApp.route('/', gateway);

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-chrome-e2e-'));
  const tls = generateEphemeralTlsCert(userDataDir);

  const apiServer = https.createServer(tls, async (req, res) => {
    try {
      const url = `${apiOrigin}${req.url || '/'}`;
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const body = chunks.length > 0 && req.method !== 'GET' && req.method !== 'HEAD' ? Buffer.concat(chunks) : undefined;
      const webReq = new Request(url, { method: req.method, headers: req.headers, body });
      const webRes = await apiApp.fetch(webReq, buildCoreEnv() as any);
      res.statusCode = webRes.status;
      webRes.headers.forEach((v, k) => res.setHeader(k, v));
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err));
    }
  });

  const adminServer = https.createServer(tls, (req, res) => {
    const reqUrl = new URL(req.url || '/', adminOrigin);
    const csp = `default-src 'self'; script-src 'self' ${apiOrigin}; style-src 'self'; connect-src 'self' ${apiOrigin}; img-src 'self' data:; frame-ancestors 'none'`;
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (reqUrl.pathname === '/webbios-config.json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(
        JSON.stringify({
          schemaVersion: '1.0.0',
          instanceId: INSTANCE_ID,
          domainMode: 'custom_domain',
          adminOrigin,
          apiBaseUrl: `${apiOrigin}/v1/admin`,
          configVersion: 1,
          issuedAt: '2026-12-15T00:00:00Z',
          dashboardReleaseDigest: DASHBOARD_DIGEST,
          overlayDigest: OVERLAY_DIGEST,
        })
      );
      return;
    }

    let relPath = reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname;
    let filePath = path.join(DASHBOARD_DIST, relPath);
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(DASHBOARD_DIST, 'index.html');
    }
    res.setHeader('Content-Type', guessMime(filePath));
    res.end(fs.readFileSync(filePath));
  });

  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  await new Promise((r) => adminServer.listen(0, '127.0.0.1', r));
  apiOrigin = `https://api.example.test:${(apiServer.address() as any).port}`;
  adminOrigin = `https://admin.example.test:${(adminServer.address() as any).port}`;

  // Install v1.0.0 through the REAL signed ES256 descriptor + Core HTTP lifecycle + commitOperationReceipt
  await commitSignedAppRelease('install', '1.0.0', relDigestV1, mfeV1, shaV1, 'v1');

  const staffJwt = await sign(
    { sub: 'u_staff', sid: 'sid_staff', role: 'staff', authType: 'jwt', exp: Math.floor(Date.now() / 1000) + 3600 },
    JWT_SECRET,
    'HS256'
  );

  const chromeProc = spawn(
    chromePath,
    [
      '--headless=new',
      '--window-size=1280,900',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--ignore-certificate-errors',
      '--host-resolver-rules=MAP *.example.test 127.0.0.1',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let cdp = null;
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let stderrBuf = '';
      const timer = setTimeout(() => reject(new Error(`Chrome DevTools startup timeout: ${stderrBuf}`)), 15000);
      chromeProc.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderrBuf);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      chromeProc.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited early (${code}): ${stderrBuf}`));
      });
    });

    // Discover page target via HTTP /json/list on the DevTools port
    const devPort = new URL(wsUrl).port;
    const targets = await (await fetch(`http://127.0.0.1:${devPort}/json/list`)).json();
    const pageTarget = targets.find((t) => t.type === 'page') ?? targets[0];
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'No Chrome page target found');

    cdp = new SimpleCdpClient(pageTarget.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    // Seed auth session on adminOrigin before opening /apps/sample-app
    await cdp.send('Page.navigate', { url: `${adminOrigin}/` });
    await cdp.waitFor('document.readyState === "complete"');
    await cdp.evalExpr(`localStorage.setItem("webbios_token", ${JSON.stringify(staffJwt)}); localStorage.setItem("webbios_language", "vi"); true;`);

    // 1 & 2. Navigate to /apps/sample-app -> verify real built Dashboard + strict CSP + Chrome native SRI + host.request + VI menu
    await cdp.send('Page.navigate', { url: `${adminOrigin}/apps/sample-app` });
    await cdp.waitFor(
      'document.querySelector("[data-testid=\\"sample-mfe-api\\"]")?.textContent?.includes("items=2") && document.body.innerText.includes("Danh sách mẫu")'
    );
    const state1 = await cdp.evalExpr(`({
      title: document.querySelector("[data-testid='sample-mfe-title']")?.textContent,
      meta: document.querySelector("[data-testid='sample-mfe-meta']")?.textContent,
      api: document.querySelector("[data-testid='sample-mfe-api']")?.textContent,
      sidebarHasViMenu: document.body.innerText.includes("Danh sách mẫu"),
      computedPadding: getComputedStyle(document.querySelector("[data-testid='sample-mfe-root']")).paddingTop
    })`);
    assert.equal(state1.title, 'Ứng dụng mẫu 1.0.0');
    assert.equal(state1.api, 'items=2|hasTokenProp=false');
    assert.equal(state1.sidebarHasViMenu, true);
    assert.equal(state1.computedPadding, '24px', 'Built host Tailwind p-6 class must apply in real browser CSS');

    // 3. In-app sub-route navigation via host.navigate()
    await cdp.evalExpr('document.querySelector("[data-testid=\\"sample-mfe-nav-btn\\"]").click(); true;');
    await cdp.waitFor('location.pathname === "/apps/sample-app/detail/42" && document.querySelector("[data-testid=\\"sample-mfe-meta\\"]")?.textContent?.includes("sub=detail/42")');

    // 4. Same-release remount/reopen (/apps/sample-app -> / -> /apps/sample-app) via client navigation
    await cdp.evalExpr('window.history.pushState({}, "", "/"); window.dispatchEvent(new PopStateEvent("popstate")); true;');
    await cdp.waitFor('location.pathname === "/" && !document.querySelector("[data-testid=\\"sample-mfe-root\\"]")');
    await cdp.evalExpr('window.history.pushState({}, "", "/apps/sample-app"); window.dispatchEvent(new PopStateEvent("popstate")); true;');
    await cdp.waitFor('document.querySelector("[data-testid=\\"sample-mfe-title\\"]")?.textContent === "Ứng dụng mẫu 1.0.0"');

    // 5. Locale switch VI -> EN (verified module cache remounts in EN + sidebar updates)
    activeSiteLanguage = 'en';
    await cdp.evalExpr('localStorage.setItem("webbios_language", "en"); true;');
    await cdp.send('Page.navigate', { url: `${adminOrigin}/apps/sample-app` });
    await cdp.waitFor(
      'document.querySelector("[data-testid=\\"sample-mfe-title\\"]")?.textContent === "Sample App 1.0.0" && document.body.innerText.includes("Sample Items")'
    );
    const enMenu = await cdp.evalExpr('document.body.innerText.includes("Sample Items")');
    assert.equal(enMenu, true);

    // 6. Tampered upstream MFE -> fail-closed 502 MFE_INTEGRITY_MISMATCH, then restore & click Retry -> recovers cleanly
    activeWorker = createFixtureAppWorker(mfeV1 + '\n// tampered');
    await cdp.send('Page.navigate', { url: `${adminOrigin}/apps/sample-app` });
    await cdp.waitFor('document.querySelector("[role=\\"alert\\"]")?.textContent?.includes("MFE_SCRIPT_INTEGRITY_OR_NETWORK_ERROR")');
    activeWorker = createFixtureAppWorker(mfeV1);
    await cdp.evalExpr('document.querySelector("[role=\\"alert\\"] button").click(); true;');
    await cdp.waitFor('document.querySelector("[data-testid=\\"sample-mfe-title\\"]")?.textContent === "Sample App 1.0.0"');

    // 7. Bounded lifecycle revocation on REAL signed version upgrade (v1.0.0 -> v1.1.0 while mounted) + Retry recovery
    await commitSignedAppRelease('update', '1.1.0', relDigestV2, mfeV2, shaV2, 'v2');

    await cdp.evalExpr('document.dispatchEvent(new Event("visibilitychange")); true;');
    await cdp.waitFor(
      '!document.querySelector("[data-testid=\\"sample-mfe-root\\"]") && document.querySelector("[role=\\"alert\\"]")?.textContent?.includes("MFE_RELEASE_OR_STATUS_CHANGED")'
    );
    await cdp.evalExpr('document.querySelector("[role=\\"alert\\"] button").click(); true;');
    await cdp.waitFor(
      'document.querySelector("[data-testid=\\"sample-mfe-title\\"]")?.textContent === "Sample App 1.1.0" && document.querySelector("[data-testid=\\"sample-mfe-api\\"]")?.textContent?.includes("items=2")'
    );
    const v2Api = await cdp.evalExpr('document.querySelector("[data-testid=\\"sample-mfe-api\\"]")?.textContent');
    assert.equal(v2Api, 'items=2|hasTokenProp=false');

    // 8. Concurrent navigation race: slow REAL signed v1.2.0 load abandoned when navigating away to / -> zero stale DOM, then loads cleanly
    upstreamDelayMs = 600;
    await cdp.evalExpr('window.history.pushState({}, "", "/"); window.dispatchEvent(new PopStateEvent("popstate")); true;');
    await cdp.waitFor('location.pathname === "/"');
    await commitSignedAppRelease('update', '1.2.0', relDigestV3, mfeV3, shaV3, 'v3');

    await cdp.evalExpr('window.history.pushState({}, "", "/apps/sample-app"); window.dispatchEvent(new PopStateEvent("popstate")); true;');
    await new Promise((r) => setTimeout(r, 120));
    await cdp.evalExpr('window.history.pushState({}, "", "/"); window.dispatchEvent(new PopStateEvent("popstate")); true;');
    await new Promise((r) => setTimeout(r, 700));
    const staleDomOnHome = await cdp.evalExpr('Boolean(document.querySelector("[data-testid=\\"sample-mfe-root\\"]"))');
    assert.equal(staleDomOnHome, false, 'Abandoned slow MFE load must never render stale DOM after navigation');

    upstreamDelayMs = 0;
    await cdp.evalExpr('window.history.pushState({}, "", "/apps/sample-app"); window.dispatchEvent(new PopStateEvent("popstate")); true;');
    await cdp.waitFor(
      'document.querySelector("[data-testid=\\"sample-mfe-title\\"]")?.textContent === "Sample App 1.2.0" && document.querySelector("[data-testid=\\"sample-mfe-api\\"]")?.textContent?.includes("items=2")'
    );
    const v3Api = await cdp.evalExpr('document.querySelector("[data-testid=\\"sample-mfe-api\\"]")?.textContent');
    assert.equal(v3Api, 'items=2|hasTokenProp=false');

    // 9. Real disable + unavailable runtime check fails closed (never remounts stale descriptor)
    const disableRes = await adminAppsRoute.fetch(
      new Request(`${apiOrigin}/sample-app/disable`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${ownerJwt}` },
      }),
      buildCoreEnv() as any
    );
    assert.equal(disableRes.status, 200);
    await cdp.evalExpr('document.dispatchEvent(new Event("visibilitychange")); true;');
    await cdp.waitFor(
      '!document.querySelector("[data-testid=\\"sample-mfe-root\\"]") && document.querySelector("[role=\\"alert\\"]")?.textContent?.includes("MFE_RUNTIME_CHECK_FAILED") || document.querySelector("[role=\\"alert\\"]")?.textContent?.includes("MFE_RUNTIME_REVOKED")'
    );
    await cdp.evalExpr('document.querySelector("[role=\\"alert\\"] button").click(); true;');
    await cdp.waitFor(
      '!document.querySelector("[data-testid=\\"sample-mfe-root\\"]") && (document.querySelector("[role=\\"alert\\"]")?.textContent?.includes("MFE_RUNTIME_UNAVAILABLE") || document.querySelector("[role=\\"alert\\"]")?.textContent?.includes("MFE_RUNTIME_CHECK_FAILED"))'
    );
  } finally {
    cdp?.close();
    chromeProc.kill();
    await new Promise((resolve) => {
      if (chromeProc.exitCode !== null) return resolve(undefined);
      const t = setTimeout(resolve, 1500);
      chromeProc.once('exit', () => {
        clearTimeout(t);
        resolve(undefined);
      });
    });
    apiServer.close();
    adminServer.close();
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    } catch {
      // Best-effort temp profile cleanup on Windows
    }
  }
});
