import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiClient, ApiHttpError } from '../client';

test('ApiClient.requestAppGateway scopes requests strictly to /v1/apps/:slug/*, strips forged auth headers, blocks traversal, and preserves /v1/admin confinement', async () => {
  const seenCalls: Array<{ url: string; headers: Headers; method: string }> = [];
  const origFetch = globalThis.fetch;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers = new Headers(init?.headers || {});
    seenCalls.push({ url, headers, method: init?.method || 'GET' });
    return new Response(JSON.stringify({ ok: true, items: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const client = new ApiClient({
      endpoint: 'https://api.example.test/v1/admin',
      requireExplicitEndpoint: true,
      token: 'tok_host_session_123',
    });

    // 1. Scoped app gateway request routes to /v1/apps/sample-app/v2/items and strips forged headers
    const data = await client.requestAppGateway('sample-app', '/v2/items?page=1', {
      method: 'GET',
      headers: {
        Authorization: 'Bearer forged_token',
        'X-WebbiOS-Delegation': 'forged',
        'X-Custom-Header': 'allowed',
      },
    });
    assert.deepEqual(data, { ok: true, items: [] });
    assert.equal(seenCalls.length, 1);
    assert.equal(seenCalls[0].url, 'https://api.example.test/v1/apps/sample-app/v2/items?page=1');
    assert.equal(seenCalls[0].headers.get('authorization'), 'Bearer tok_host_session_123');
    assert.equal(seenCalls[0].headers.get('x-webbios-delegation'), null);
    assert.equal(seenCalls[0].headers.get('x-custom-header'), 'allowed');

    // 2. Reject invalid slug & path traversal & token query
    await assert.rejects(
      () => client.requestAppGateway('../admin', '/users'),
      (err: unknown) => err instanceof ApiHttpError && err.errorCode === 'INVALID_APP_SLUG'
    );
    await assert.rejects(
      () => client.requestAppGateway('sample-app', '/../admin/users'),
      /path traversal/i
    );
    await assert.rejects(
      () => client.requestAppGateway('sample-app', '/v2/items?token=leak'),
      /Credentials or tokens/i
    );

    // 3. Existing /v1/admin fetch() remains strictly confined to /v1/admin
    await assert.rejects(
      () => client.fetch('/../apps/sample-app/v2/items'),
      /path traversal/i
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});
