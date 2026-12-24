import test from 'node:test';
import assert from 'node:assert/strict';
import {
  areRoutesAllowlistsEqualV2,
  validateAppManifestV2,
} from '../foundation/manifest-validator';
import {
  authorizeCallerScopesForRoute,
  type VerifiedGatewayPolicyV2,
} from '../gateway/route-policy';
import {
  createBoundedSsePassthroughResponse,
  GatewayTransportError,
  HttpsCustomDomainTransport,
  SSE_FIRST_BYTE_TIMEOUT_MS,
  SSE_IDLE_CHUNK_TIMEOUT_MS,
  SSE_MAX_RESPONSE_BYTES,
  SSE_MAX_TOTAL_DURATION_MS,
} from '../gateway/app-transport';
import { ApiClient } from '../../../../packages/sdk/src/client';

function makeBaseAiServicesManifest(overrides?: {
  aiResource?: unknown;
  includeAiResource?: boolean;
  adminResponseMode?: unknown;
  publicResponseMode?: unknown;
}) {
  const resources: Record<string, unknown> = {
    d1: { logicalName: 'app_primary_db', required: true },
    r2: [],
    kv: [],
    queues: [],
  };
  if (overrides?.includeAiResource !== false) {
    resources.ai = overrides?.aiResource !== undefined ? overrides.aiResource : { binding: 'AI', required: true };
  }
  return {
    schemaVersion: '2.0.0',
    identity: {
      slug: 'ai-services',
      name: 'AI Services',
      version: '0.1.0-rc.1',
      publisher: 'first-party',
      license: 'AGPL-3.0-only',
    },
    compatibility: {
      core: '>=1.0.0-rc.4 <2.0.0-0',
      sdk: '>=2.0.0-rc.1 <4.0.0',
      ui: '>=1.0.0-rc.1 <4.0.0',
      minInfraProfile: 'free',
    },
    dependencies: {
      required: [
        {
          slug: 'core',
          contractId: 'core.audit.v1',
          versionRange: '^1.0.0',
          serviceScopes: ['core.audit.write'],
        },
      ],
      optional: [],
    },
    backend: {
      workerEntry: 'src/index.ts',
      transportCapabilities: ['https-custom-domain', 'workers-dev-account-bound'],
      readinessPath: '/_internal/ready',
      routes: {
        public: overrides?.publicResponseMode !== undefined
          ? [{ method: 'GET', path: '/v1/public/ping', requiredScopes: ['ai-services.public.ping'], responseMode: overrides.publicResponseMode }]
          : [],
        admin: [
          {
            method: 'POST',
            path: '/v1/conversations/:id/messages/stream',
            requiredScopes: ['ai-services.chat.use'],
            responseMode: overrides?.adminResponseMode !== undefined ? overrides.adminResponseMode : 'stream-sse',
          },
          {
            method: 'GET',
            path: '/v1/conversations',
            requiredScopes: ['ai-services.chat.use'],
          },
        ],
      },
    },
    permissions: [
      { slug: 'ai-services.chat.use', description: 'Use AI conversations' },
      ...(overrides?.publicResponseMode !== undefined
        ? [{ slug: 'ai-services.public.ping', description: 'Public ping' }]
        : []),
    ],
    capabilities: [],
    menus: [],
    resources,
    migrations: {
      engine: 'd1-sqlite',
      ordered: [{ id: '0001_init', path: 'migrations/0001_init.sql' }],
    },
    lifecycle: {
      readinessPath: '/_internal/ready',
      readinessTimeoutMs: 5000,
      disablePolicy: 'block-traffic',
      uninstallDataPolicy: 'retain',
    },
    exports: [],
  };
}

test('[UNIT] Manifest v2 validates optional resources.ai and admin-only responseMode fail-closed', () => {
  // Valid headless ai-services manifest with resources.ai + stream-sse
  const okRes = validateAppManifestV2(makeBaseAiServicesManifest());
  assert.equal(okRes.ok, true);

  // Backward compatibility: omitting resources.ai still passes
  const omittedAi = validateAppManifestV2(makeBaseAiServicesManifest({ includeAiResource: false }));
  assert.equal(omittedAi.ok, true);

  // Reject wrong AI binding name
  const badBinding = validateAppManifestV2(
    makeBaseAiServicesManifest({ aiResource: { binding: 'CUSTOM_AI', required: true } })
  );
  assert.equal(badBinding.ok, false);

  // Reject extra properties in resources.ai
  const extraProp = validateAppManifestV2(
    makeBaseAiServicesManifest({ aiResource: { binding: 'AI', required: true, accountId: '123' } })
  );
  assert.equal(extraProp.ok, false);

  // Reject responseMode on public route
  const publicSse = validateAppManifestV2(makeBaseAiServicesManifest({ publicResponseMode: 'stream-sse' }));
  assert.equal(publicSse.ok, false);

  // Reject invalid responseMode value on admin route
  const badMode = validateAppManifestV2(makeBaseAiServicesManifest({ adminResponseMode: 'websocket' }));
  assert.equal(badMode.ok, false);

  // Route allowlist equality detects responseMode drift
  const routesA = {
    public: [],
    admin: [{ method: 'POST' as const, path: '/v1/stream', requiredScopes: ['ai-services.chat.use'], responseMode: 'stream-sse' as const }],
  };
  const routesB = {
    public: [],
    admin: [{ method: 'POST' as const, path: '/v1/stream', requiredScopes: ['ai-services.chat.use'], responseMode: 'buffered' as const }],
  };
  assert.equal(areRoutesAllowlistsEqualV2(routesA, routesB), false);
});

test('[UNIT] Bounded SSE passthrough streams incrementally, enforces security headers, byte/idle/duration caps, abort & non-2xx sanitization', async () => {
  assert.equal(SSE_FIRST_BYTE_TIMEOUT_MS, 15_000);
  assert.equal(SSE_IDLE_CHUNK_TIMEOUT_MS, 20_000);
  assert.equal(SSE_MAX_TOTAL_DURATION_MS, 120_000);
  assert.equal(SSE_MAX_RESPONSE_BYTES, 512 * 1024);

  const enc = new TextEncoder();

  // 1. Valid incremental SSE stream
  const validUpstream = new Response(
    new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(enc.encode('event: delta\ndata: {"text":"Xin "}\n\n'));
        ctrl.enqueue(enc.encode('event: delta\ndata: {"text":"chao"}\n\n'));
        ctrl.enqueue(enc.encode('event: done\ndata: {"completed":true}\n\n'));
        ctrl.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }
  );
  const res = await createBoundedSsePassthroughResponse({
    upstreamResponse: validUpstream,
    method: 'POST',
    correlationId: 'corr-1',
    serverTiming: 'reg;dur=1.0',
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('cache-control'), 'private, no-store, no-transform');
  assert.equal(res.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");
  const fullText = await res.text();
  assert.ok(fullText.includes('event: delta'));
  assert.ok(fullText.includes('event: done'));

  // 2. Invalid Content-Type on 200 fails closed with 502 INVALID_STREAM_CONTENT_TYPE
  await assert.rejects(
    () =>
      createBoundedSsePassthroughResponse({
        upstreamResponse: new Response('<html>evil</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
        method: 'POST',
        correlationId: 'corr-2',
        serverTiming: 'reg;dur=1.0',
      }),
    (err: unknown) => err instanceof GatewayTransportError && err.status === 502 && err.code === 'INVALID_STREAM_CONTENT_TYPE'
  );

  // 3. Non-2xx upstream JSON error is forwarded sanitized
  const errRes = await createBoundedSsePassthroughResponse({
    upstreamResponse: new Response(JSON.stringify({ success: false, error_code: 'FREE_QUOTA_EXHAUSTED' }), {
      status: 429,
      headers: { 'Content-Type': 'application/json' },
    }),
    method: 'POST',
    correlationId: 'corr-3',
    serverTiming: 'reg;dur=1.0',
  });
  assert.equal(errRes.status, 429);
  const errJson = (await errRes.json()) as any;
  assert.equal(errJson.error_code, 'FREE_QUOTA_EXHAUSTED');

  // 4. Byte limit exceeded aborts upstream and emits interrupted error frame (never done)
  const upstreamAbort = new AbortController();
  const oversizedUpstream = new Response(
    new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(enc.encode('data: ' + 'a'.repeat(128) + '\n\n'));
        ctrl.enqueue(enc.encode('data: ' + 'b'.repeat(256) + '\n\n'));
        ctrl.close();
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  );
  const cappedRes = await createBoundedSsePassthroughResponse({
    upstreamResponse: oversizedUpstream,
    method: 'POST',
    correlationId: 'corr-4',
    serverTiming: 'reg;dur=1.0',
    maxBytes: 200,
    upstreamAbortController: upstreamAbort,
  });
  const cappedText = await cappedRes.text();
  assert.equal(upstreamAbort.signal.aborted, true);
  assert.ok(cappedText.includes('STREAM_BYTE_LIMIT_EXCEEDED'));
  assert.ok(cappedText.includes('"interrupted":true'));
  assert.ok(!cappedText.includes('event: done'));

  // 5. Idle timeout aborts upstream and emits STREAM_IDLE_TIMEOUT
  const idleAbort = new AbortController();
  const stalledUpstream = new Response(
    new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(enc.encode('event: delta\ndata: {"text":"hi"}\n\n'));
        // never sends next chunk
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  );
  const idleRes = await createBoundedSsePassthroughResponse({
    upstreamResponse: stalledUpstream,
    method: 'POST',
    correlationId: 'corr-5',
    serverTiming: 'reg;dur=1.0',
    idleTimeoutMs: 40,
    maxTotalDurationMs: 5_000,
    upstreamAbortController: idleAbort,
  });
  const idleText = await idleRes.text();
  assert.equal(idleAbort.signal.aborted, true);
  assert.ok(idleText.includes('STREAM_IDLE_TIMEOUT'));
  assert.ok(idleText.includes('"interrupted":true'));

  // 6. Client abort propagates immediately to upstream
  const clientCtrl = new AbortController();
  const upCtrl = new AbortController();
  const hangUpstream = new Response(
    new ReadableStream<Uint8Array>({
      start(ctrl) {
        ctrl.enqueue(enc.encode('event: delta\ndata: {"text":"part"}\n\n'));
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
  );
  const abortRes = await createBoundedSsePassthroughResponse({
    upstreamResponse: hangUpstream,
    method: 'POST',
    correlationId: 'corr-6',
    serverTiming: 'reg;dur=1.0',
    idleTimeoutMs: 5_000,
    maxTotalDurationMs: 5_000,
    clientSignal: clientCtrl.signal,
    upstreamAbortController: upCtrl,
  });
  const reader = abortRes.body!.getReader();
  const firstChunk = await reader.read();
  assert.equal(firstChunk.done, false);
  clientCtrl.abort();
  const afterAbort = await reader.read();
  assert.equal(afterAbort.done, true);
  assert.equal(upCtrl.signal.aborted, true);
});

test('[UNIT] HttpsCustomDomainTransport.invokeStreamSse enforces first-byte timeout and blocks 3xx redirects', async () => {
  const target = {
    appSlug: 'ai-services',
    instanceId: 'inst_1',
    releaseVersion: '0.1.0',
    transportType: 'https-custom-domain' as const,
    endpoint: 'ai-services.example.com',
  };

  // Redirect blocked
  const redirectTransport = new HttpsCustomDomainTransport({
    fetchImpl: async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example.com' } }),
  });
  await assert.rejects(
    () =>
      redirectTransport.invokeStreamSse(
        target,
        new Request('https://ai-services.example.com/v1/stream', { method: 'POST' }),
        1000
      ),
    (err: unknown) => err instanceof GatewayTransportError && err.status === 502 && err.code === 'GATEWAY_REDIRECT_BLOCKED'
  );

  // First-byte timeout enforced
  const slowTransport = new HttpsCustomDomainTransport({
    fetchImpl: (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')));
      }),
  });
  await assert.rejects(
    () =>
      slowTransport.invokeStreamSse(
        target,
        new Request('https://ai-services.example.com/v1/stream', { method: 'POST' }),
        35
      ),
    (err: unknown) =>
      err instanceof GatewayTransportError && err.status === 504 && err.code === 'GATEWAY_STREAM_FIRST_BYTE_TIMEOUT'
  );
});

test('[UNIT] SDK ApiClient.streamAppGatewaySse parses incremental frames and never marks interrupted streams complete', async () => {
  const originalFetch = globalThis.fetch;
  const enc = new TextEncoder();

  try {
    const client = new ApiClient({ endpoint: 'https://api.example.com/v1/admin' });
    client.setToken('test-jwt');

    // 1. Complete stream (explicit event: done)
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(enc.encode('event: delta\ndata: {"text":"Hello"}\n\n'));
            ctrl.enqueue(enc.encode('event: done\ndata: {"completed":true}\n\n'));
            ctrl.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      )) as typeof fetch;

    const received: Array<{ event: string; data: string }> = [];
    const okResult = await client.streamAppGatewaySse('ai-services', '/v1/conversations/c1/messages/stream', {
      method: 'POST',
      body: JSON.stringify({ content: 'Hi' }),
      onEvent: (ev) => received.push({ event: ev.event, data: ev.data }),
    });
    assert.equal(okResult.completed, true);
    assert.equal(okResult.interrupted, false);
    assert.equal(received.length, 2);

    // 2. Incomplete EOF without done -> MUST be marked interrupted, NOT completed
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(enc.encode('event: delta\ndata: {"text":"Partial"}\n\n'));
            ctrl.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      )) as typeof fetch;

    const incompleteResult = await client.streamAppGatewaySse('ai-services', '/v1/conversations/c1/messages/stream', {
      method: 'POST',
      onEvent: () => undefined,
    });
    assert.equal(incompleteResult.completed, false);
    assert.equal(incompleteResult.interrupted, true);
    assert.equal(incompleteResult.errorCode, 'STREAM_INCOMPLETE');

    // 3. Terminal error event from Gateway -> interrupted
    globalThis.fetch = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(ctrl) {
            ctrl.enqueue(enc.encode('event: error\ndata: {"code":"STREAM_IDLE_TIMEOUT","interrupted":true}\n\n'));
            ctrl.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } }
      )) as typeof fetch;

    const errorResult = await client.streamAppGatewaySse('ai-services', '/v1/conversations/c1/messages/stream', {
      method: 'POST',
      onEvent: () => undefined,
    });
    assert.equal(errorResult.completed, false);
    assert.equal(errorResult.interrupted, true);
    assert.equal(errorResult.errorCode, 'STREAM_IDLE_TIMEOUT');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('[F-01] Core Gateway authorizeCallerScopesForRoute enforces ownerOnly routes against non-owners (even with chat/pilot scopes), API keys, and inactive owners', async () => {
  const manifest = makeBaseAiServicesManifest();
  manifest.permissions.push({ slug: 'ai-services.owner.pilot', description: 'Owner-only pilot gate' });
  (manifest.backend.routes.admin[0] as Record<string, unknown>).requiredScopes = [
    'ai-services.owner.pilot',
    'ai-services.chat.use',
  ];
  (manifest.backend.routes.admin[0] as Record<string, unknown>).ownerOnly = true;

  const validated = validateAppManifestV2(manifest);
  assert.equal(validated.ok, true);

  // Public route declaring ownerOnly MUST fail closed
  const badPublic = makeBaseAiServicesManifest({ publicResponseMode: undefined });
  (badPublic.backend.routes.public as Array<Record<string, unknown>>).push({
    method: 'GET',
    path: '/v1/public/ping',
    requiredScopes: ['ai-services.public.ping'],
    ownerOnly: true,
  });
  badPublic.permissions.push({ slug: 'ai-services.public.ping', description: 'Public ping' });
  assert.equal(validateAppManifestV2(badPublic).ok, false);

  const policy = {
    slug: 'ai-services',
    manifest: validated.ok ? validated.manifest : ({} as never),
    declaredPermissions: new Set(['ai-services.owner.pilot', 'ai-services.chat.use']),
    publicRoutes: [],
    adminRoutes: [],
    brokerRoutes: [],
  } as VerifiedGatewayPolicyV2;

  const makeMockDb = (caller: { id: string; status: string; roleSlug: string } | null, grantedPerms: string[] = []) =>
    ({
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('FROM wb_users u')) return caller;
                return null;
              },
              async all() {
                if (sql.includes('wb_role_permissions')) {
                  return { results: grantedPerms.map((slug) => ({ slug })) };
                }
                return { results: [] };
              },
            };
          },
        };
      },
    }) as unknown as D1Database;

  const requiredScopes = ['ai-services.owner.pilot', 'ai-services.chat.use'];

  // 1. Active Owner human session succeeds and receives exact route requiredScopes
  const ownerRes = await authorizeCallerScopesForRoute({
    db: makeMockDb({ id: 'u_owner', status: 'active', roleSlug: 'owner' }),
    user: { sub: 'u_owner', authType: 'jwt' },
    policy,
    requiredScopes,
    ownerOnly: true,
  });
  assert.equal(ownerRes.ok, true);
  if (ownerRes.ok) {
    assert.deepEqual([...ownerRes.grantedScopes], requiredScopes);
  }

  // 2. Non-Owner human user DENIED 403 OWNER_ONLY_ROUTE even if granted BOTH chat & pilot scopes
  const staffRes = await authorizeCallerScopesForRoute({
    db: makeMockDb({ id: 'u_staff', status: 'active', roleSlug: 'editor' }, requiredScopes),
    user: { sub: 'u_staff', authType: 'jwt' },
    policy,
    requiredScopes,
    ownerOnly: true,
  });
  assert.equal(staffRes.ok, false);
  if (!staffRes.ok) {
    assert.equal(staffRes.status, 403);
    assert.equal(staffRes.code, 'OWNER_ONLY_ROUTE');
  }

  // 3. API key DENIED 403 OWNER_SESSION_REQUIRED even if carrying BOTH chat & pilot scopes
  const apiKeyRes = await authorizeCallerScopesForRoute({
    db: makeMockDb(null),
    user: { sub: 'key_1', authType: 'api_key', scopes: requiredScopes },
    policy,
    requiredScopes,
    ownerOnly: true,
  });
  assert.equal(apiKeyRes.ok, false);
  if (!apiKeyRes.ok) {
    assert.equal(apiKeyRes.status, 403);
    assert.equal(apiKeyRes.code, 'OWNER_SESSION_REQUIRED');
  }

  // 4. Inactive Owner DENIED 401 ACCOUNT_INACTIVE
  const inactiveRes = await authorizeCallerScopesForRoute({
    db: makeMockDb({ id: 'u_owner', status: 'suspended', roleSlug: 'owner' }),
    user: { sub: 'u_owner', authType: 'jwt' },
    policy,
    requiredScopes,
    ownerOnly: true,
  });
  assert.equal(inactiveRes.ok, false);
  if (!inactiveRes.ok) {
    assert.equal(inactiveRes.status, 401);
    assert.equal(inactiveRes.code, 'ACCOUNT_INACTIVE');
  }
});
