import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ApiClient,
  ApiHttpError,
  HARD_RAW_MAX_BYTES,
  MAX_REFRESH_RESPONSE_BYTES,
  normalizePositiveByteLimit,
  resolveTrustedCoreRequestUrl,
} from '../client';
import { MediaModule } from '../modules/media';
import { ThemesModule } from '../modules/themes';

test('SDK ApiClient (WP-P2-04 raw/blob security): enforces trusted Core origin/path, blocks redirects & token queries, bounds stream size, and preserves 401 refresh', async () => {
  // 1. Path & origin validation negatives
  for (const badPath of [
    '',
    'media/123/content',
    '//evil.example/media/123',
    'https://evil.example/media/123',
    '/media/../admin/secrets',
    '/media/%2e%2e/secrets',
    '/media\\123',
    '/media/123/content?token=secret_jwt',
    '/media/123/content?foo=1&access_token=secret',
  ]) {
    assert.throws(
      () => resolveTrustedCoreRequestUrl('https://api.example.test/v1/admin', badPath),
      `Expected path to be rejected: ${badPath}`
    );
  }
  assert.equal(
    resolveTrustedCoreRequestUrl('https://api.example.test/v1/admin', '/media/m_1/content'),
    'https://api.example.test/v1/admin/media/m_1/content'
  );

  const origFetch = globalThis.fetch;
  try {
    // 2. Redirect blocked fail-closed (redirect: 'manual' enforced)
    let capturedRedirect: RequestRedirect | undefined;
    globalThis.fetch = (async (_url: any, init?: RequestInit) => {
      capturedRedirect = init?.redirect;
      return new Response('', { status: 302, headers: { Location: 'https://evil.example/steal' } });
    }) as typeof fetch;

    const client = new ApiClient({ endpoint: 'https://api.example.test/v1/admin', token: 'tok_initial' });
    await assert.rejects(
      () => client.getBlob('/media/m_1/content'),
      (err: unknown) => err instanceof ApiHttpError && err.errorCode === 'API_REDIRECT_BLOCKED'
    );
    assert.equal(capturedRedirect, 'manual');

    // 3. Oversized actual streamed response WITHOUT Content-Length is canceled & rejected before consuming further chunks
    let streamCanceled = false;
    let chunksPulled = 0;
    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksPulled += 1;
          controller.enqueue(new Uint8Array(1024).fill(65));
        },
        cancel() {
          streamCanceled = true;
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }) as typeof fetch;

    await assert.rejects(
      () => client.getBlob('/media/m_1/content', { maxBytes: 1024 }),
      (err: unknown) => err instanceof ApiHttpError && err.status === 413 && err.errorCode === 'API_RESPONSE_TOO_LARGE'
    );
    assert.equal(streamCanceled, true);
    assert.ok(chunksPulled <= 3, `Expected bounded streaming abort, got ${chunksPulled} chunks pulled`);

    // 4. 401 refresh semantics preserved on fetchRaw/getBlob (token sent ONLY in Authorization header)
    let callCount = 0;
    const seenUrls: string[] = [];
    const seenAuthHeaders: Array<string | null> = [];
    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      const urlStr = String(url);
      seenUrls.push(urlStr);
      if (urlStr.endsWith('/auth/refresh-token')) {
        return new Response(
          JSON.stringify({ accessToken: 'tok_refreshed', refreshToken: 'ref_new' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      callCount += 1;
      const hdrs = new Headers(init?.headers);
      seenAuthHeaders.push(hdrs.get('Authorization'));
      if (callCount === 1) {
        return new Response(JSON.stringify({ error: 'Expired' }), { status: 401 });
      }
      return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    }) as typeof fetch;

    const refreshClient = new ApiClient({ endpoint: 'https://api.example.test/v1/admin', token: 'tok_expired' });
    refreshClient.setRefreshToken('ref_old');
    const refreshedBlob = await refreshClient.getBlob('/media/m_1/content');
    assert.equal(refreshedBlob.byteLength, 4);
    assert.deepEqual(seenAuthHeaders, ['Bearer tok_expired', 'Bearer tok_refreshed']);
    assert.equal(seenUrls.some((u) => u.includes('tok_')), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SDK MediaModule (WP-P2-04): safe MIME clamping (blocks active HTML/SVG), explicit visibility upload, 409 CAS & 207 partial bulkDelete', async () => {
  const client = new ApiClient({ endpoint: 'https://api.example.test/v1/admin', token: 'tok_media' });
  const media = new MediaModule(client);

  // Reject invalid media IDs & visibility fail-closed
  await assert.rejects(() => media.fetchContentBlob('../etc/passwd'), /Invalid media ID/);
  await assert.rejects(() => media.update('m_1', { visibility: 'everyone' as any }), /Invalid media visibility/);

  const origFetch = globalThis.fetch;
  try {
    // 1. Safe inline PNG preserved; active HTML & SVG clamped to application/octet-stream + isSafeInline=false
    const mimeCases: Array<{ serverMime: string; expectedMime: string; expectedInline: boolean }> = [
      { serverMime: 'image/png', expectedMime: 'image/png', expectedInline: true },
      { serverMime: 'image/svg+xml', expectedMime: 'application/octet-stream', expectedInline: false },
      { serverMime: 'text/html; charset=utf-8', expectedMime: 'application/octet-stream', expectedInline: false },
    ];
    for (const tc of mimeCases) {
      globalThis.fetch = (async () =>
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'Content-Type': tc.serverMime },
        })) as typeof fetch;

      const res = await media.fetchContentBlob('media_01');
      assert.equal(res.mimeType, tc.expectedMime);
      assert.equal(res.isSafeInline, tc.expectedInline);
      assert.equal(res.blob.type, tc.expectedMime);
    }

    // 2. HTTP 207 Multi-Status partial bulkDelete returns deletedIds + retryableIds cleanly
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: false,
          partial: true,
          error_code: 'PARTIAL_DELETE_FAILURE',
          deletedCount: 1,
          deletedIds: ['m_ok'],
          failed: [{ id: 'm_retry', code: 'STORAGE_DELETE_FAILED' }],
          retryableIds: ['m_retry'],
        }),
        { status: 207, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    const bulkRes = await media.bulkDelete(['m_ok', 'm_retry']);
    assert.equal(bulkRes.success, false);
    assert.equal(bulkRes.partial, true);
    assert.deepEqual(bulkRes.deletedIds, ['m_ok']);
    assert.deepEqual(bulkRes.retryableIds, ['m_retry']);

    // 3. HTTP 409 VISIBILITY_CONFLICT propagates structured ApiHttpError
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: false,
          error_code: 'VISIBILITY_CONFLICT',
          error: 'Media visibility was modified concurrently; please retry',
        }),
        { status: 409, headers: { 'Content-Type': 'application/json' } }
      )) as typeof fetch;

    await assert.rejects(
      () => media.update('m_1', { visibility: 'public' }),
      (err: unknown) => err instanceof ApiHttpError && err.status === 409 && err.errorCode === 'VISIBILITY_CONFLICT'
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SDK ThemesModule (WP-P2-04): wraps exact 5 /themes endpoints with canonical slug validation, CAS fields & 409 conflict propagation', async () => {
  const client = new ApiClient({ endpoint: 'https://api.example.test/v1/admin', token: 'tok_themes' });
  const themes = new ThemesModule(client);

  // Fail-closed on non-canonical slugs and mutually exclusive filters before network
  await assert.rejects(() => themes.get('INVALID_SLUG'), /Invalid theme slug/);
  await assert.rejects(() => themes.activate('../evil'), /Invalid theme slug/);
  await assert.rejects(() => themes.list({ slot: 'default', domain: 'shop.example.com' }), /not both/);

  const origFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  try {
    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      const urlStr = String(url);
      calls.push({ url: urlStr, method: init?.method || 'GET', body: typeof init?.body === 'string' ? init.body : undefined });
      if (urlStr.endsWith('/themes/conflict-theme/activate')) {
        return new Response(
          JSON.stringify({
            success: false,
            error_code: 'THEME_ACTIVATION_CONFLICT',
            error: 'Concurrent theme state change detected; previous state preserved',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          success: true,
          data: [],
          pagination: { page: 1, limit: 50, total: 0 },
          deploymentVerification: 'NOT_VERIFIED',
          liveRoutingManaged: false,
          liveRoutingChanged: false,
          dataRetained: true,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    await themes.list({ page: 1, limit: 20, status: 'active', domain: 'shop.example.com' });
    await themes.get('storefront-v1');
    await themes.register({
      slug: 'storefront-v1',
      name: 'Storefront V1',
      framework: 'astro',
      version: '1.0.0',
      mappedDomain: null,
    });
    await themes.activate('storefront-v1', {
      expectedVersion: '1.0.0',
      expectedUpdatedAt: '2026-12-07T00:00:00.000Z',
    });
    await themes.deactivate('storefront-v1', {
      expectedVersion: '1.0.0',
      expectedUpdatedAt: '2026-12-07T00:00:01.000Z',
    });

    assert.equal(calls.length, 5);
    assert.equal(calls[0].url, 'https://api.example.test/v1/admin/themes?page=1&limit=20&status=active&domain=shop.example.com');
    assert.equal(calls[1].url, 'https://api.example.test/v1/admin/themes/storefront-v1');
    assert.equal(calls[2].url, 'https://api.example.test/v1/admin/themes');
    assert.equal(calls[2].method, 'POST');
    assert.equal(calls[3].url, 'https://api.example.test/v1/admin/themes/storefront-v1/activate');
    assert.equal(JSON.parse(calls[3].body!).expectedVersion, '1.0.0');
    assert.equal(calls[4].url, 'https://api.example.test/v1/admin/themes/storefront-v1/deactivate');

    await assert.rejects(
      () => themes.activate('conflict-theme', { expectedVersion: '1.0.0' }),
      (err: unknown) => err instanceof ApiHttpError && err.status === 409 && err.errorCode === 'THEME_ACTIVATION_CONFLICT'
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('F-R19-01 fetchRaw & getBlob (behavioral negatives): enforces maxBytes/deadline through body, rejects non-finite limits, handles hanging cancel & preserves headers/status', async () => {
  const client = new ApiClient({ endpoint: 'https://api.example.test/v1/admin', token: 'tok_raw' });

  // 1. Non-finite & invalid numeric limits rejected fail-closed BEFORE any fetch; hard cap preserved
  assert.equal(normalizePositiveByteLimit(HARD_RAW_MAX_BYTES * 5), HARD_RAW_MAX_BYTES);

  const origFetch = globalThis.fetch;
  let unexpectedFetchCalls = 0;
  try {
    globalThis.fetch = (async () => {
      unexpectedFetchCalls += 1;
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1, 0.5]) {
      await assert.rejects(
        () => client.fetchRaw('/media/m_1/content', { maxBytes: badMax }),
        (err: unknown) => err instanceof ApiHttpError && err.status === 400 && err.errorCode === 'INVALID_LIMIT'
      );
      await assert.rejects(
        () => client.getBlob('/media/m_1/content', { maxBytes: badMax }),
        (err: unknown) => err instanceof ApiHttpError && err.status === 400 && err.errorCode === 'INVALID_LIMIT'
      );
    }
    for (const badTimeout of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -100]) {
      await assert.rejects(
        () => client.fetchRaw('/media/m_1/content', { timeoutMs: badTimeout }),
        (err: unknown) => err instanceof ApiHttpError && err.status === 400 && err.errorCode === 'INVALID_TIMEOUT'
      );
      await assert.rejects(
        () => client.getBlob('/media/m_1/content', { timeoutMs: badTimeout }),
        (err: unknown) => err instanceof ApiHttpError && err.status === 400 && err.errorCode === 'INVALID_TIMEOUT'
      );
    }
    assert.equal(unexpectedFetchCalls, 0);

    // 2. Oversized successful fetchRaw body WITHOUT Content-Length rejected & stream canceled early
    let noClCanceled = false;
    let noClPulled = 0;
    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          noClPulled += 1;
          controller.enqueue(new Uint8Array(600).fill(65));
        },
        cancel() {
          noClCanceled = true;
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }) as typeof fetch;

    await assert.rejects(
      () => client.fetchRaw('/media/m_1/content', { maxBytes: 1024 }),
      (err: unknown) => err instanceof ApiHttpError && err.status === 413 && err.errorCode === 'API_RESPONSE_TOO_LARGE'
    );
    assert.equal(noClCanceled, true);
    assert.ok(noClPulled <= 3, `Expected bounded streaming abort, got ${noClPulled} chunks`);

    // 3. Oversized successful fetchRaw body WITH misleading small Content-Length rejected on actual streamed bytes
    let misleadingClCanceled = false;
    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(700).fill(66));
        },
        cancel() {
          misleadingClCanceled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '10' },
      });
    }) as typeof fetch;

    await assert.rejects(
      () => client.fetchRaw('/media/m_1/content', { maxBytes: 1024 }),
      (err: unknown) => err instanceof ApiHttpError && err.status === 413 && err.errorCode === 'API_RESPONSE_TOO_LARGE'
    );
    assert.equal(misleadingClCanceled, true);

    // 4. Stalled body AFTER 200 headers hits timeoutMs deadline through body consumption
    let stalledCanceled = false;
    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull() {
          return new Promise(() => {}); // stalls forever after headers
        },
        cancel() {
          stalledCanceled = true;
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }) as typeof fetch;

    const t0 = Date.now();
    await assert.rejects(
      () => client.fetchRaw('/media/m_1/content', { timeoutMs: 250 }),
      (err: unknown) => err instanceof ApiHttpError && err.status === 408 && err.errorCode === 'REQUEST_ABORTED'
    );
    assert.equal(stalledCanceled, true);
    assert.ok(Date.now() - t0 < 2500, 'Stalled body timeout took too long');

    // 5. External abort AFTER 200 headers mid-stream rejects cleanly (no stale success)
    const extAbort = new AbortController();
    let midStreamCanceled = false;
    let midChunkIdx = 0;
    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          midChunkIdx += 1;
          if (midChunkIdx === 1) {
            controller.enqueue(new Uint8Array([1, 2, 3, 4]));
            setTimeout(() => extAbort.abort(), 15);
          } else {
            return new Promise(() => {});
          }
        },
        cancel() {
          midStreamCanceled = true;
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }) as typeof fetch;

    await assert.rejects(
      () => client.fetchRaw('/media/m_1/content', { signal: extAbort.signal, timeoutMs: 5000 }),
      (err: unknown) => err instanceof ApiHttpError && err.status === 408 && err.errorCode === 'REQUEST_ABORTED'
    );
    assert.equal(midStreamCanceled, true);

    // 6. Hanging upstream stream.cancel() cannot hang fetchRaw/getBlob indefinitely
    let hangingCancelInvoked = false;
    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(2048).fill(99));
        },
        cancel() {
          hangingCancelInvoked = true;
          return new Promise(() => {}); // deliberately never settles
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/octet-stream' } });
    }) as typeof fetch;

    const hangStart = Date.now();
    await assert.rejects(
      () => client.fetchRaw('/media/m_1/content', { maxBytes: 512 }),
      (err: unknown) => err instanceof ApiHttpError && err.status === 413 && err.errorCode === 'API_RESPONSE_TOO_LARGE'
    );
    assert.equal(hangingCancelInvoked, true);
    assert.ok(Date.now() - hangStart < 1000, 'Hanging stream cancel must not block cleanup');

    // 7. Valid fetchRaw & getBlob regression: preserves status, statusText, headers & exact bytes (including 204)
    const sampleBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    globalThis.fetch = (async (url: any) => {
      if (String(url).endsWith('/empty')) {
        return new Response(null, { status: 204, statusText: 'No Content', headers: { 'X-Empty': '1' } });
      }
      return new Response(sampleBytes, {
        status: 200,
        statusText: 'OK',
        headers: {
          'Content-Type': 'image/png',
          'Content-Disposition': 'inline; filename="logo.png"',
          'X-Trace': 'trace_ok',
        },
      });
    }) as typeof fetch;

    const rawRes = await client.fetchRaw('/media/m_1/content', { maxBytes: 1024, timeoutMs: 2000 });
    assert.equal(rawRes.status, 200);
    assert.equal(rawRes.headers.get('content-type'), 'image/png');
    assert.equal(rawRes.headers.get('x-trace'), 'trace_ok');
    assert.deepEqual(new Uint8Array(await rawRes.arrayBuffer()), sampleBytes);

    const emptyRes = await client.fetchRaw('/empty', { maxBytes: 1024 });
    assert.equal(emptyRes.status, 204);
    assert.equal(emptyRes.headers.get('x-empty'), '1');

    const blobRes = await client.getBlob('/media/m_1/content', { maxBytes: 1024, timeoutMs: 2000 });
    assert.equal(blobRes.byteLength, sampleBytes.byteLength);
    assert.equal(blobRes.contentType, 'image/png');
    assert.equal(blobRes.contentDisposition, 'inline; filename="logo.png"');
    assert.deepEqual(blobRes.bytes, sampleBytes);
    assert.deepEqual(new Uint8Array(await blobRes.blob.arrayBuffer()), sampleBytes);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('F-R19-02 tryRefresh & endpoint hardening (behavioral negatives): endpoint HTTPS/query/fragment/creds, refresh redirects/opaque, stalled/oversized/malformed refresh, concurrent single-flight & canceled waiter isolation', async () => {
  // 1. Endpoint URL hardening: reject non-local HTTP, creds, query, fragment; allow HTTPS and explicit local dev
  for (const badEndpoint of [
    'http://api.example.test/v1/admin',
    'http://localhost.evil.test/v1/admin',
    'https://user:pass@api.example.test/v1/admin',
    'https://api.example.test/v1/admin?foo=bar',
    'https://api.example.test/v1/admin?',
    'https://api.example.test/v1/admin#frag',
    'https://api.example.test/v1/admin#',
    'ftp://api.example.test/v1/admin',
    'javascript:alert(1)',
  ]) {
    assert.throws(
      () => resolveTrustedCoreRequestUrl(badEndpoint, '/auth/refresh-token'),
      `Expected untrusted endpoint to be rejected: ${badEndpoint}`
    );
  }
  for (const goodEndpoint of [
    'https://api.example.test/v1/admin',
    'http://127.0.0.1:8787/v1/admin',
    'http://localhost:8787/v1/admin',
    'http://[::1]:8787/v1/admin',
  ]) {
    assert.ok(resolveTrustedCoreRequestUrl(goodEndpoint, '/auth/refresh-token').endsWith('/v1/admin/auth/refresh-token'));
  }

  const origFetch = globalThis.fetch;
  try {
    // Untrusted endpoint never forwards credentials on refresh or fetchRaw
    let untrustedFetchCount = 0;
    globalThis.fetch = (async () => {
      untrustedFetchCount += 1;
      return new Response('', { status: 200 });
    }) as typeof fetch;
    const untrustedClient = new ApiClient({
      endpoint: 'http://untrusted.example/v1/admin',
      token: 'tok_secret',
    });
    untrustedClient.setRefreshToken('ref_secret');
    await assert.rejects(() => untrustedClient.fetchRaw('/media/m_1/content'), /HTTPS/);
    assert.equal(untrustedFetchCount, 0);

    // 2. Refresh HTTP 302 redirect AND opaque redirect rejected (redirect: 'manual', credentials: 'omit')
    for (const redirectMode of ['http302', 'opaque'] as const) {
      let refreshInit: RequestInit | undefined;
      let logoutCount = 0;
      let resourceCalls = 0;

      globalThis.fetch = (async (url: any, init?: RequestInit) => {
        if (String(url).endsWith('/auth/refresh-token')) {
          refreshInit = init;
          if (redirectMode === 'http302') {
            return new Response('', { status: 302, headers: { Location: 'https://evil.example/steal-refresh' } });
          }
          return {
            type: 'opaqueredirect',
            status: 0,
            ok: false,
            headers: new Headers(),
            body: null,
          } as unknown as Response;
        }
        resourceCalls += 1;
        return new Response(JSON.stringify({ error: 'Expired' }), { status: 401 });
      }) as typeof fetch;

      const c = new ApiClient({ endpoint: 'https://api.example.test/v1/admin', token: 'tok_old' });
      c.setRefreshToken('ref_old');
      c.setRefreshCallback(() => {
        logoutCount += 1;
      });

      await assert.rejects(
        () => c.fetchRaw('/media/m_1/content'),
        (err: unknown) => err instanceof ApiHttpError && err.status === 401 && err.errorCode === 'UNAUTHORIZED'
      );
      assert.equal(refreshInit?.redirect, 'manual');
      assert.equal(refreshInit?.credentials, 'omit');
      assert.equal(resourceCalls, 1, 'Must not retry when refresh redirects');
      assert.equal(logoutCount, 1);
    }

    // 3. Stalled refresh body after 200 headers times out via shared refresh bounded lifetime
    {
      let refreshStreamCanceled = false;
      let logoutCount = 0;
      globalThis.fetch = (async (url: any) => {
        if (String(url).endsWith('/auth/refresh-token')) {
          const stalled = new ReadableStream<Uint8Array>({
            pull() {
              return new Promise(() => {});
            },
            cancel() {
              refreshStreamCanceled = true;
            },
          });
          return new Response(stalled, { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ error: 'Expired' }), { status: 401 });
      }) as typeof fetch;

      const c = new ApiClient({
        endpoint: 'https://api.example.test/v1/admin',
        token: 'tok_old',
        refreshTimeoutMs: 250,
      });
      c.setRefreshToken('ref_old');
      c.setRefreshCallback(() => {
        logoutCount += 1;
      });

      const started = Date.now();
      await assert.rejects(
        () => c.fetchRaw('/media/m_1/content', { timeoutMs: 5000 }),
        (err: unknown) => err instanceof ApiHttpError && err.status === 401 && err.errorCode === 'UNAUTHORIZED'
      );
      assert.equal(refreshStreamCanceled, true);
      assert.equal(logoutCount, 1);
      assert.ok(Date.now() - started < 2500, 'Stalled refresh body must time out promptly');
    }

    // 4. Oversized refresh body (> MAX_REFRESH_RESPONSE_BYTES) and malformed token payloads rejected fail-closed
    const malformedCases: Array<{ label: string; makeRes: () => Response }> = [
      {
        label: 'oversized refresh stream',
        makeRes: () =>
          new Response(new Uint8Array(MAX_REFRESH_RESPONSE_BYTES + 2048).fill(97), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
      {
        label: 'non-json HTML content-type',
        makeRes: () =>
          new Response(JSON.stringify({ accessToken: 'a', refreshToken: 'b' }), {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          }),
      },
      {
        label: 'missing refreshToken',
        makeRes: () =>
          new Response(JSON.stringify({ accessToken: 'tok_only' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
      {
        label: 'whitespace/control chars in token',
        makeRes: () =>
          new Response(JSON.stringify({ accessToken: 'bad token\r\nX-Inject: 1', refreshToken: 'ref_ok' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
      {
        label: 'invalid JSON',
        makeRes: () =>
          new Response('{not-json', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      },
    ];

    for (const tc of malformedCases) {
      let logoutCount = 0;
      let rotated = false;
      globalThis.fetch = (async (url: any) => {
        if (String(url).endsWith('/auth/refresh-token')) {
          return tc.makeRes();
        }
        return new Response(JSON.stringify({ error: 'Expired' }), { status: 401 });
      }) as typeof fetch;

      const c = new ApiClient({ endpoint: 'https://api.example.test/v1/admin', token: 'tok_old' });
      c.setRefreshToken('ref_old');
      c.onTokensRefreshed(() => {
        rotated = true;
      });
      c.setRefreshCallback(() => {
        logoutCount += 1;
      });

      await assert.rejects(
        () => c.fetchRaw('/media/m_1/content'),
        (err: unknown) => err instanceof ApiHttpError && err.status === 401,
        `Malformed refresh case must fail closed: ${tc.label}`
      );
      assert.equal(rotated, false, `Tokens must not rotate on ${tc.label}`);
      assert.equal(logoutCount, 1, `Logout must fire on ${tc.label}`);
    }

    // 5. Concurrent single-flight refresh + canceled waiter isolation:
    //    Waiter A cancels while refresh is in flight -> Waiter A gets 408 & NEVER retries/logs out,
    //    shared refresh is NOT canceled, Waiter B succeeds on single retry with rotated token!
    {
      let refreshCalls = 0;
      let refreshSignalAborted = false;
      let resolveRefreshGate!: () => void;
      const refreshGate = new Promise<void>((r) => {
        resolveRefreshGate = r;
      });
      const resourceLog: Array<{ path: string; auth: string | null }> = [];
      let logoutCount = 0;
      let rotatedPair: [string, string] | null = null;

      globalThis.fetch = (async (url: any, init?: RequestInit) => {
        const u = new URL(String(url));
        if (u.pathname.endsWith('/auth/refresh-token')) {
          refreshCalls += 1;
          init?.signal?.addEventListener('abort', () => {
            refreshSignalAborted = true;
          });
          await refreshGate;
          return new Response(
            JSON.stringify({ accessToken: 'tok_rotated_2', refreshToken: 'ref_rotated_2' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }

        const auth = new Headers(init?.headers).get('Authorization');
        resourceLog.push({ path: u.pathname, auth });
        if (auth === 'Bearer tok_expired_1') {
          return new Response(JSON.stringify({ error: 'Expired' }), { status: 401 });
        }
        return new Response(new Uint8Array([7, 8, 9]), {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' },
        });
      }) as typeof fetch;

      const c = new ApiClient({ endpoint: 'https://api.example.test/v1/admin', token: 'tok_expired_1' });
      c.setRefreshToken('ref_expired_1');
      c.onTokensRefreshed((a, r) => {
        rotatedPair = [a, r];
      });
      c.setRefreshCallback(() => {
        logoutCount += 1;
      });

      const waiterAAbort = new AbortController();
      const waiterAPromise = c.fetchRaw('/media/waiter_a/content', { signal: waiterAAbort.signal });
      const waiterBPromise = c.fetchRaw('/media/waiter_b/content');

      // Wait a tick for both waiters to receive 401 and enter shared single-flight refresh
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(refreshCalls, 1, 'Concurrent 401 waiters must share a single refresh call');

      // Cancel Waiter A while shared refresh is still in flight
      waiterAAbort.abort();
      await assert.rejects(
        () => waiterAPromise,
        (err: unknown) => err instanceof ApiHttpError && err.status === 408 && err.errorCode === 'REQUEST_ABORTED'
      );
      assert.equal(refreshSignalAborted, false, 'Canceled waiter must NOT abort shared refresh');
      assert.equal(logoutCount, 0, 'Canceled waiter must NOT trigger global logout');

      // Release shared refresh so Waiter B completes its single retry
      resolveRefreshGate();
      const waiterBRes = await waiterBPromise;
      assert.equal(waiterBRes.status, 200);
      assert.deepEqual(new Uint8Array(await waiterBRes.arrayBuffer()), new Uint8Array([7, 8, 9]));

      assert.equal(refreshCalls, 1);
      assert.deepEqual(rotatedPair, ['tok_rotated_2', 'ref_rotated_2']);
      assert.equal(logoutCount, 0);
      assert.equal(
        resourceLog.filter((r) => r.path.endsWith('/waiter_a/content')).length,
        1,
        'Canceled Waiter A must NOT retry after abort'
      );
      assert.deepEqual(
        resourceLog.filter((r) => r.path.endsWith('/waiter_b/content')).map((r) => r.auth),
        ['Bearer tok_expired_1', 'Bearer tok_rotated_2']
      );
    }

    // 6. Single-retry invariant: if retry after valid refresh STILL returns 401, triggers logout once & stops
    {
      let refreshCalls = 0;
      let resourceCalls = 0;
      let logoutCount = 0;
      globalThis.fetch = (async (url: any) => {
        if (String(url).endsWith('/auth/refresh-token')) {
          refreshCalls += 1;
          return new Response(
            JSON.stringify({ accessToken: 'tok_still_rejected', refreshToken: 'ref_next' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        resourceCalls += 1;
        return new Response(JSON.stringify({ error: 'Revoked' }), { status: 401 });
      }) as typeof fetch;

      const c = new ApiClient({ endpoint: 'https://api.example.test/v1/admin', token: 'tok_1' });
      c.setRefreshToken('ref_1');
      c.setRefreshCallback(() => {
        logoutCount += 1;
      });

      await assert.rejects(
        () => c.fetchRaw('/media/m_1/content'),
        (err: unknown) => err instanceof ApiHttpError && err.status === 401 && err.errorCode === 'UNAUTHORIZED'
      );
      assert.equal(refreshCalls, 1, 'Must refresh at most once per request');
      assert.equal(resourceCalls, 2, 'Must attempt initial + single retry only');
      assert.equal(logoutCount, 1);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});
