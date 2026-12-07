import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiClient, ApiHttpError, resolveTrustedCoreRequestUrl } from '../client';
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
