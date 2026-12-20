import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RUNTIME_CONFIG_PATH,
  loadAndVerifyRuntimeConfig,
  validateRuntimeConfigPayload,
  buildInstancePagesHeaders,
} from '../src/config/runtime-config.ts';
import { shouldDisplayDomainModeBanner } from '../src/utils/security.ts';

const PAGES_SUFFIX = ['pages', 'dev'].join('.');
const WORKERS_SUFFIX = ['workers', 'dev'].join('.');
const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const OVERLAY_A = 'c'.repeat(64);
const OVERLAY_B = 'd'.repeat(64);

function makeValidConfig(overrides = {}) {
  return {
    schemaVersion: '1.0.0',
    instanceId: 'inst-alpha-01',
    domainMode: 'custom_domain',
    adminOrigin: 'https://admin.alpha.example',
    apiBaseUrl: 'https://api.alpha.example/v1/admin',
    configVersion: 1,
    issuedAt: '2026-12-09T09:00:00.000Z',
    dashboardReleaseDigest: DIGEST_A,
    overlayDigest: OVERLAY_A,
    ...overrides,
  };
}

function makeValidMetadata(cfg, overrides = {}) {
  const apiOrigin = new URL(cfg.apiBaseUrl).origin;
  return {
    configured: true,
    instanceId: cfg.instanceId,
    domainMode: cfg.domainMode,
    domainReadiness: cfg.domainMode === 'custom_domain' ? 'verified' : 'pending',
    transportProfile: cfg.domainMode === 'custom_domain' ? 'custom_domain' : 'basic_t2',
    coreReleaseVersion: '2.1.0-rc.1',
    apiVersion: '2.1.0-rc.1',
    apiReleaseDigest: 'e'.repeat(64),
    dashboardVersion: '2.1.0-rc.1',
    dashboardReleaseDigest: cfg.dashboardReleaseDigest,
    overlayConfigVersion: cfg.configVersion,
    overlayDigest: cfg.overlayDigest ?? null,
    adminOrigin: cfg.adminOrigin,
    apiOrigin,
    apiBaseUrl: cfg.apiBaseUrl,
    versionState: 'aligned',
    ...overrides,
  };
}

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
  });
}

test('Two unrelated customer instances load independent endpoints from identical Dashboard config loader with zero credentials sent', async () => {
  const seenInits = [];
  const cfgA = makeValidConfig({
    instanceId: 'inst-alpha',
    adminOrigin: 'https://admin.alpha.example',
    apiBaseUrl: 'https://api.alpha.example/v1/admin',
  });
  const cfgB = makeValidConfig({
    instanceId: 'inst-beta',
    domainMode: 'free_domain',
    adminOrigin: `https://beta-admin.${PAGES_SUFFIX}`,
    apiBaseUrl: `https://beta-api.acct-b.${WORKERS_SUFFIX}/v1/admin`,
  });

  const makeFetch = (cfg) => async (url, init) => {
    seenInits.push({ url, init });
    if (url === `${cfg.adminOrigin}${RUNTIME_CONFIG_PATH}`) {
      return jsonResponse(cfg);
    }
    if (url === `${new URL(cfg.apiBaseUrl).origin}/v1/public/instance-metadata`) {
      return jsonResponse(makeValidMetadata(cfg));
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const resA = await loadAndVerifyRuntimeConfig({ currentOrigin: cfgA.adminOrigin, fetchImpl: makeFetch(cfgA) });
  const resB = await loadAndVerifyRuntimeConfig({ currentOrigin: cfgB.adminOrigin, fetchImpl: makeFetch(cfgB) });

  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.equal(resA.config.apiBaseUrl, 'https://api.alpha.example/v1/admin');
  assert.equal(resB.config.apiBaseUrl, `https://beta-api.acct-b.${WORKERS_SUFFIX}/v1/admin`);
  assert.equal(resB.metadata.transportProfile, 'basic_t2');
  assert.equal(seenInits.length, 4);
  for (const call of seenInits) {
    assert.equal(call.init.credentials, 'omit');
    assert.equal(call.init.redirect, 'manual');
    assert.equal(call.init.cache, 'no-store');
    const headers = new Headers(call.init.headers);
    assert.equal(headers.has('Authorization'), false);
    assert.equal(headers.has('Cookie'), false);
  }
});

test('Runtime config fails closed on Pages SPA 200 text/html fallback, HTTP error, redirect, and malformed JSON', async () => {
  const origin = 'https://admin.alpha.example';

  // Cloudflare Pages _redirects SPA fallback returns 200 text/html when /webbios-config.json is missing
  const spaRes = await loadAndVerifyRuntimeConfig({
    currentOrigin: origin,
    fetchImpl: async () => new Response('<!doctype html><html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
  });
  assert.equal(spaRes.ok, false);
  assert.equal(spaRes.code, 'RUNTIME_CONFIG_INVALID_CONTENT_TYPE');

  const notFound = await loadAndVerifyRuntimeConfig({
    currentOrigin: origin,
    fetchImpl: async () => new Response('missing', { status: 404 }),
  });
  assert.equal(notFound.ok, false);
  assert.equal(notFound.code, 'RUNTIME_CONFIG_HTTP_ERROR');

  const redirect = await loadAndVerifyRuntimeConfig({
    currentOrigin: origin,
    fetchImpl: async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/cfg.json' } }),
  });
  assert.equal(redirect.ok, false);

  const malformed = await loadAndVerifyRuntimeConfig({
    currentOrigin: origin,
    fetchImpl: async () => new Response('{bad json', { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.code, 'RUNTIME_CONFIG_MALFORMED_JSON');
});

test('Runtime config enforces strict 8 KiB byte ceiling on both declared Content-Length and spoofed chunked stream', async () => {
  const origin = 'https://admin.alpha.example';

  const declaredBig = await loadAndVerifyRuntimeConfig({
    currentOrigin: origin,
    fetchImpl: async () =>
      new Response('{}', {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Content-Length': '99999' },
      }),
  });
  assert.equal(declaredBig.ok, false);
  assert.equal(declaredBig.code, 'RUNTIME_CONFIG_TOO_LARGE');

  // Stream sends 10 KiB with spoofed small Content-Length header -> reader must abort before JSON.parse
  let cancelled = false;
  const streamedBig = await loadAndVerifyRuntimeConfig({
    currentOrigin: origin,
    fetchImpl: async () => {
      let sent = 0;
      const stream = new ReadableStream({
        pull(controller) {
          if (sent >= 5) {
            controller.close();
            return;
          }
          sent += 1;
          controller.enqueue(new Uint8Array(2500).fill(0x20));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Content-Length': '128' },
      });
    },
  });
  assert.equal(streamedBig.ok, false);
  assert.equal(streamedBig.code, 'RUNTIME_CONFIG_TOO_LARGE');
  assert.equal(cancelled, true);
});

test('Runtime config validates strict schema keys, HTTPS scheme, canonical /v1/admin path, adminOrigin binding, and domainMode suffixes', () => {
  const base = makeValidConfig();
  const ctx = { currentOrigin: base.adminOrigin, allowHttpLocalhost: false };

  assert.equal(validateRuntimeConfigPayload(base, ctx).ok, true);
  assert.equal(validateRuntimeConfigPayload({ ...base, extraUnexpected: true }, ctx).ok, false);
  assert.equal(validateRuntimeConfigPayload({ ...base, apiBaseUrl: 'http://api.alpha.example/v1/admin' }, ctx).ok, false);
  assert.equal(validateRuntimeConfigPayload({ ...base, apiBaseUrl: 'https://api.alpha.example/v1/admin/' }, ctx).ok, false);
  assert.equal(validateRuntimeConfigPayload({ ...base, apiBaseUrl: 'https://api.alpha.example/v2/admin' }, ctx).ok, false);
  assert.equal(validateRuntimeConfigPayload({ ...base, apiBaseUrl: 'https://api.alpha.example/v1/admin?x=1' }, ctx).ok, false);
  assert.equal(validateRuntimeConfigPayload({ ...base, adminOrigin: 'https://other.alpha.example' }, ctx).ok, false);
  assert.equal(
    validateRuntimeConfigPayload(
      { ...base, domainMode: 'custom_domain', apiBaseUrl: `https://demo.acct.${WORKERS_SUFFIX}/v1/admin` },
      ctx
    ).ok,
    false
  );
  assert.equal(
    validateRuntimeConfigPayload(
      {
        ...base,
        domainMode: 'free_domain',
        adminOrigin: `https://demo.${PAGES_SUFFIX}`,
        apiBaseUrl: 'https://api.alpha.example/v1/admin',
      },
      { currentOrigin: `https://demo.${PAGES_SUFFIX}`, allowHttpLocalhost: false }
    ).ok,
    false
  );
});

test('Cross-binding detects cross-instance mismatch, intermediate Dashboard/overlay digest drift, and timeout', async () => {
  const cfg = makeValidConfig();

  const crossInstance = await loadAndVerifyRuntimeConfig({
    currentOrigin: cfg.adminOrigin,
    fetchImpl: async (url) =>
      url.endsWith(RUNTIME_CONFIG_PATH)
        ? jsonResponse(cfg)
        : jsonResponse(makeValidMetadata(cfg, { instanceId: 'inst-other-tenant' })),
  });
  assert.equal(crossInstance.ok, false);
  assert.equal(crossInstance.code, 'CROSS_INSTANCE_ENDPOINT_MISMATCH');
  assert.equal(crossInstance.recoveryRequired, true);

  const dashDrift = await loadAndVerifyRuntimeConfig({
    currentOrigin: cfg.adminOrigin,
    fetchImpl: async (url) =>
      url.endsWith(RUNTIME_CONFIG_PATH)
        ? jsonResponse(cfg)
        : jsonResponse(makeValidMetadata(cfg, { dashboardReleaseDigest: DIGEST_B })),
  });
  assert.equal(dashDrift.ok, false);
  assert.equal(dashDrift.code, 'DASHBOARD_RELEASE_MISMATCH');
  assert.equal(dashDrift.recoveryRequired, true);

  const overlayDrift = await loadAndVerifyRuntimeConfig({
    currentOrigin: cfg.adminOrigin,
    fetchImpl: async (url) =>
      url.endsWith(RUNTIME_CONFIG_PATH)
        ? jsonResponse(cfg)
        : jsonResponse(makeValidMetadata(cfg, { overlayDigest: OVERLAY_B })),
  });
  assert.equal(overlayDrift.ok, false);
  assert.equal(overlayDrift.code, 'OVERLAY_CONFIG_MISMATCH');
  assert.equal(overlayDrift.recoveryRequired, true);

  const timedOut = await loadAndVerifyRuntimeConfig({
    currentOrigin: cfg.adminOrigin,
    timeoutMs: 250,
    fetchImpl: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.code, 'RUNTIME_CONFIG_TIMEOUT');
});

test('Isolated local-dev API override only activates for isDev=true with loopback origin and target', async () => {
  const okDev = await loadAndVerifyRuntimeConfig({
    currentOrigin: 'http://localhost:5173',
    isDev: true,
    explicitDevApiUrl: 'http://127.0.0.1:8787/v1/admin',
  });
  assert.equal(okDev.ok, true);
  assert.equal(okDev.config.isIsolatedLocalDev, true);
  assert.equal(okDev.config.apiBaseUrl, 'http://127.0.0.1:8787/v1/admin');

  const blockedNonLoopbackOrigin = await loadAndVerifyRuntimeConfig({
    currentOrigin: 'https://admin.alpha.example',
    isDev: true,
    explicitDevApiUrl: 'http://127.0.0.1:8787/v1/admin',
  });
  assert.equal(blockedNonLoopbackOrigin.ok, false);
  assert.equal(blockedNonLoopbackOrigin.code, 'DEV_OVERRIDE_FORBIDDEN_ORIGIN');

  const blockedRemoteTarget = await loadAndVerifyRuntimeConfig({
    currentOrigin: 'http://localhost:5173',
    isDev: true,
    explicitDevApiUrl: 'https://api.alpha.example/v1/admin',
  });
  assert.equal(blockedRemoteTarget.ok, false);
  assert.equal(blockedRemoteTarget.code, 'DEV_OVERRIDE_FORBIDDEN_TARGET');

  // When isDev=false, explicitDevApiUrl is completely ignored and /webbios-config.json is fetched
  let fetchedUrl = '';
  const prodRes = await loadAndVerifyRuntimeConfig({
    currentOrigin: 'http://localhost:5173',
    isDev: false,
    explicitDevApiUrl: 'http://127.0.0.1:8787/v1/admin',
    fetchImpl: async (url) => {
      fetchedUrl = url;
      return new Response('missing', { status: 404 });
    },
  });
  assert.equal(fetchedUrl, 'http://localhost:5173/webbios-config.json');
  assert.equal(prodRes.ok, false);
});

test('buildInstancePagesHeaders emits no-store for /webbios-config.json and exact script-src + connect-src CSP (IV-P1B-03)', () => {
  const customHeaders = buildInstancePagesHeaders('https://api.alpha.example');
  const customCsp = customHeaders.split('\n').find((l) => l.includes('Content-Security-Policy:')) || '';
  assert.ok(customHeaders.includes('/webbios-config.json'));
  assert.ok(customHeaders.includes('Cache-Control: no-store, must-revalidate'));
  assert.ok(customCsp.includes("script-src 'self' https://api.alpha.example;"));
  assert.ok(customCsp.includes("connect-src 'self' https://api.alpha.example;"));
  assert.ok(!customCsp.includes('*'));

  const freeHeaders = buildInstancePagesHeaders('https://wb-demo-core.acct.workers.dev');
  const freeCsp = freeHeaders.split('\n').find((l) => l.includes('Content-Security-Policy:')) || '';
  assert.ok(freeCsp.includes("script-src 'self' https://wb-demo-core.acct.workers.dev;"));
  assert.ok(freeCsp.includes("connect-src 'self' https://wb-demo-core.acct.workers.dev;"));
  assert.ok(!freeCsp.includes('*'));

  assert.throws(() => buildInstancePagesHeaders('http://api.alpha.example'));
  assert.throws(() => buildInstancePagesHeaders('https://*.alpha.example'));
  assert.throws(() => buildInstancePagesHeaders('https://api.alpha.example/v1/admin'));
});

test('shouldDisplayDomainModeBanner follows free/dismissed/pending/failed/verified rules', () => {
  const base = {
    instanceId: 'inst-demo',
    domainMode: 'free_domain',
    readinessStatus: 'pending',
    transportProfile: 'basic_t2',
    adminOrigin: `https://demo.${PAGES_SUFFIX}`,
    apiOrigin: `https://demo.acct.${WORKERS_SUFFIX}`,
    planNotice: 'Cloudflare Free plan ($0) supports custom domains.',
    capabilities: [],
    capabilitiesFingerprint: 'fp-1',
    canViewDomains: true,
    canManageDomains: true,
    dismissed: false,
    dismissedAt: null,
    shouldShowBanner: true,
    dismissible: true,
  };
  assert.equal(shouldDisplayDomainModeBanner(null), false);
  assert.equal(shouldDisplayDomainModeBanner(base), true);
  assert.equal(shouldDisplayDomainModeBanner({ ...base, dismissed: true, shouldShowBanner: false }), false);
  assert.equal(
    shouldDisplayDomainModeBanner({ ...base, domainMode: 'custom_domain', readinessStatus: 'pending', dismissed: true, dismissible: false }),
    true
  );
  assert.equal(
    shouldDisplayDomainModeBanner({ ...base, domainMode: 'custom_domain', readinessStatus: 'failed', dismissed: true, dismissible: false }),
    true
  );
  assert.equal(
    shouldDisplayDomainModeBanner({ ...base, domainMode: 'custom_domain', readinessStatus: 'verified', shouldShowBanner: false, dismissible: false }),
    false
  );
});

test('Lazy SDK proxy pattern binds method receiver (`this`) to resolved target (R2-IR-02)', () => {
  let targetInstance = null;
  class FakeSdk {
    #secret = 'ok-receiver';
    auth = {
      ping: () => this.#secret,
    };
    readPrivate() {
      return this.#secret;
    }
  }
  const getTarget = () => {
    if (!targetInstance) throw new Error('RUNTIME_CONFIG_NOT_INITIALIZED');
    return targetInstance;
  };
  const proxy = new Proxy(
    {},
    {
      get(_t, prop, receiver) {
        const target = getTarget();
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }
  );
  assert.throws(() => proxy.readPrivate(), /RUNTIME_CONFIG_NOT_INITIALIZED/);
  targetInstance = new FakeSdk();
  assert.equal(proxy.readPrivate(), 'ok-receiver');
  assert.equal(proxy.auth.ping(), 'ok-receiver');
});

test('Production runtime config requires aligned metadata, digest, overlay version correspondence, and rejects unverified or partial metadata', async () => {
  const cfg = makeValidConfig();

  // 1. overlayDigest is mandatory in production /webbios-config.json
  const { overlayDigest: _omitted, ...cfgWithoutOverlay } = cfg;
  const noOverlayRes = validateRuntimeConfigPayload(cfgWithoutOverlay, {
    currentOrigin: cfg.adminOrigin,
    allowHttpLocalhost: false,
  });
  assert.equal(noOverlayRes.ok, false);
  assert.equal(noOverlayRes.code, 'INVALID_OVERLAY_DIGEST');

  // 2. Skipping metadata verification is forbidden outside isolated local dev
  const skipBlocked = await loadAndVerifyRuntimeConfig({
    currentOrigin: cfg.adminOrigin,
    isDev: false,
    verifyInstanceMetadata: false,
    fetchImpl: async () => jsonResponse(cfg),
  });
  assert.equal(skipBlocked.ok, false);
  assert.equal(skipBlocked.code, 'METADATA_VERIFICATION_REQUIRED');

  // 3. Reject unverified_local, intermediate_mismatch, missing/null digests, missing versions, and stale overlayConfigVersion
  const invalidMetadataCases = [
    { label: 'unverified_local', patch: { versionState: 'unverified_local' }, expectedCode: 'INSTANCE_METADATA_UNVERIFIED' },
    { label: 'intermediate_mismatch', patch: { versionState: 'intermediate_mismatch' }, expectedCode: 'CORE_INTERMEDIATE_MISMATCH' },
    { label: 'null-dashboard-digest', patch: { dashboardReleaseDigest: null }, expectedCode: 'DASHBOARD_RELEASE_MISMATCH' },
    { label: 'empty-dashboard-digest', patch: { dashboardReleaseDigest: '' }, expectedCode: 'DASHBOARD_RELEASE_MISMATCH' },
    { label: 'null-overlay-digest', patch: { overlayDigest: null }, expectedCode: 'OVERLAY_CONFIG_MISMATCH' },
    { label: 'null-overlay-version', patch: { overlayConfigVersion: null }, expectedCode: 'OVERLAY_VERSION_MISMATCH' },
    { label: 'stale-overlay-version', patch: { overlayConfigVersion: cfg.configVersion + 1 }, expectedCode: 'OVERLAY_VERSION_MISMATCH' },
    { label: 'null-api-digest', patch: { apiReleaseDigest: null }, expectedCode: 'INSTANCE_METADATA_INCOMPLETE' },
    { label: 'missing-core-version', patch: { coreReleaseVersion: null }, expectedCode: 'INSTANCE_METADATA_INCOMPLETE' },
    { label: 'missing-api-version', patch: { apiVersion: '' }, expectedCode: 'INSTANCE_METADATA_INCOMPLETE' },
    { label: 'missing-dashboard-version', patch: { dashboardVersion: null }, expectedCode: 'INSTANCE_METADATA_INCOMPLETE' },
  ];

  for (const tc of invalidMetadataCases) {
    const res = await loadAndVerifyRuntimeConfig({
      currentOrigin: cfg.adminOrigin,
      fetchImpl: async (url) =>
        url.endsWith(RUNTIME_CONFIG_PATH) ? jsonResponse(cfg) : jsonResponse(makeValidMetadata(cfg, tc.patch)),
    });
    assert.equal(res.ok, false, `Case "${tc.label}" must fail closed`);
    assert.equal(res.code, tc.expectedCode, `Case "${tc.label}" expected ${tc.expectedCode}`);
    assert.equal(res.recoveryRequired, true, `Case "${tc.label}" must signal recoveryRequired`);
  }

  // 4. Server 503 INSTANCE_METADATA_INCOMPLETE / CORE_INTERMEDIATE_MISMATCH fails closed with propagated error code
  const server503Incomplete = await loadAndVerifyRuntimeConfig({
    currentOrigin: cfg.adminOrigin,
    fetchImpl: async (url) =>
      url.endsWith(RUNTIME_CONFIG_PATH)
        ? jsonResponse(cfg)
        : jsonResponse(
            { configured: false, error_code: 'INSTANCE_METADATA_INCOMPLETE', error: 'Incomplete metadata' },
            503
          ),
  });
  assert.equal(server503Incomplete.ok, false);
  assert.equal(server503Incomplete.code, 'INSTANCE_METADATA_INCOMPLETE');

  const server503Mismatch = await loadAndVerifyRuntimeConfig({
    currentOrigin: cfg.adminOrigin,
    fetchImpl: async (url) =>
      url.endsWith(RUNTIME_CONFIG_PATH)
        ? jsonResponse(cfg)
        : jsonResponse(
            {
              configured: false,
              error_code: 'CORE_INTERMEDIATE_MISMATCH',
              recoveryRequired: true,
              error: 'Intermediate mismatch',
            },
            503
          ),
  });
  assert.equal(server503Mismatch.ok, false);
  assert.equal(server503Mismatch.code, 'CORE_INTERMEDIATE_MISMATCH');
  assert.equal(server503Mismatch.recoveryRequired, true);
});
