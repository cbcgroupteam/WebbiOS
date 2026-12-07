import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { sign } from 'hono/jwt';
import {
  DELEGATION_HEADER_NAME,
  DELEGATION_JWT_TYP,
  INSTANCE_HEADER_NAME,
  Es256PublicJwk,
  authMiddleware,
  checkPermission,
  createDelegationAuthMiddleware,
  createJwksKeyResolver,
  getDelegationContext,
  requireDelegatedScopes,
  validatePublicEs256Jwk,
  validateTrustedJwksUrl,
} from '../server';
import { ApiClient } from '../client';
import { AdminUpdatesClient } from '../modules/admin/updates';

function b64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function generateTestEs256KeyPair(): Promise<{
  privateKey: CryptoKey;
  publicJwk: Es256PublicJwk;
  privateJwk: JsonWebKey;
}> {
  const pair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const pubRaw = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as JsonWebKey;
  const privRaw = (await crypto.subtle.exportKey('jwk', pair.privateKey)) as JsonWebKey;
  return {
    privateKey: pair.privateKey,
    publicJwk: {
      kty: 'EC',
      crv: 'P-256',
      x: String(pubRaw.x),
      y: String(pubRaw.y),
    },
    privateJwk: privRaw,
  };
}

async function signEs256Jwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: CryptoKey
): Promise<string> {
  const enc = new TextEncoder();
  const h = b64UrlEncode(enc.encode(JSON.stringify(header)));
  const p = b64UrlEncode(enc.encode(JSON.stringify(payload)));
  const signingInput = `${h}.${p}`;
  const sigBuf = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    enc.encode(signingInput)
  );
  return `${signingInput}.${b64UrlEncode(new Uint8Array(sigBuf))}`;
}

/**
 * Real Core-issued golden fixtures minted directly by Core's
 * `apps/api/src/foundation/delegation-jwt.ts` (`mintDelegationJwt`) for
 * `sample-app.example.test` at fixed `nowSec = 1778544000` (ephemeral test public key only;
 * zero private key material is stored in this repository).
 */
const CORE_GOLDEN_FIXTURE = {
  nowSec: 1778544000,
  kid: 'core-key-2026-01',
  issuer: 'wb-inst:inst-core-interop-01',
  instanceId: 'inst-core-interop-01',
  targetSlug: 'sample-app',
  audience: 'sample-app.example.test',
  publicJwk: {
    kty: 'EC',
    crv: 'P-256',
    x: 'B3H4zy8Ob9V6hOXA6bckzfJP4MeGKWZ4FvcQhcZi088',
    y: '6xW09Ezp6QOBMe5Q75SZd7p4avtA9Kn2T6HdLcW3thE',
  } as Es256PublicJwk,
  userToken:
    'eyJhbGciOiJFUzI1NiIsInR5cCI6IndiLWRlbGVnYXRpb24rand0Iiwia2lkIjoiY29yZS1rZXktMjAyNi0wMSJ9' +
    '.eyJpc3MiOiJ3Yi1pbnN0Omluc3QtY29yZS1pbnRlcm9wLTAxIiwiYXVkIjoic2FtcGxlLWFwcC5leGFtcGxlLnRlc3QiLCJpbnN0IjoiaW5zdC1jb3JlLWludGVyb3AtMDEiLCJjYWxsZXJfc2VydmljZSI6ImNvcmUtZ2F0ZXdheSIsImF1dGhfY3R4IjoidXNlcl9kZWxlZ2F0ZWQiLCJzdWIiOiJ1c3JfaW50ZXJvcF8wMSIsInNjb3BlIjpbInNhbXBsZS1hcHAuaXRlbXMucmVhZCIsInNhbXBsZS1hcHAuaXRlbXMud3JpdGUiXSwiZXBvY2giOjMsImlhdCI6MTc3ODU0NDAwMCwiZXhwIjoxNzc4NTQ0MDQ1LCJqdGkiOiJqdGktY29yZS11c2VyLTAxIn0' +
    '.YZxUV6KnQ9S1oNK4Bh5MFtvy4cgWb2PK15W4edbI7FH4v78QBIDFcOMOZtmAxZ-xd5MUTZZeYf7NSXgbFehpig',
  serviceToken:
    'eyJhbGciOiJFUzI1NiIsInR5cCI6IndiLWRlbGVnYXRpb24rand0Iiwia2lkIjoiY29yZS1rZXktMjAyNi0wMSJ9' +
    '.eyJpc3MiOiJ3Yi1pbnN0Omluc3QtY29yZS1pbnRlcm9wLTAxIiwiYXVkIjoic2FtcGxlLWFwcC5leGFtcGxlLnRlc3QiLCJpbnN0IjoiaW5zdC1jb3JlLWludGVyb3AtMDEiLCJjYWxsZXJfc2VydmljZSI6ImJpbGxpbmctYXBwIiwiYXV0aF9jdHgiOiJzZXJ2aWNlX29ubHkiLCJzdWIiOm51bGwsInNjb3BlIjpbInNhbXBsZS1hcHAuaXRlbXMucmVhZCJdLCJlcG9jaCI6MywiaWF0IjoxNzc4NTQ0MDAwLCJleHAiOjE3Nzg1NDQwNDUsImp0aSI6Imp0aS1jb3JlLXNlcnZpY2UtMDEifQ' +
    '.nbh6CNDjbYqA-WoKXS_By71-McvBaIP4c2SfPwdilJYhJ6tycXgc0J5WFmq2ZA_3Q0T8lBDDEiV6FXpRL2wYwQ',
  anonToken:
    'eyJhbGciOiJFUzI1NiIsInR5cCI6IndiLWRlbGVnYXRpb24rand0Iiwia2lkIjoiY29yZS1rZXktMjAyNi0wMSJ9' +
    '.eyJpc3MiOiJ3Yi1pbnN0Omluc3QtY29yZS1pbnRlcm9wLTAxIiwiYXVkIjoic2FtcGxlLWFwcC5leGFtcGxlLnRlc3QiLCJpbnN0IjoiaW5zdC1jb3JlLWludGVyb3AtMDEiLCJjYWxsZXJfc2VydmljZSI6ImNvcmUtZ2F0ZXdheSIsImF1dGhfY3R4IjoiYW5vbnltb3VzX3B1YmxpYyIsInN1YiI6bnVsbCwic2NvcGUiOlsic2FtcGxlLWFwcC5wdWJsaWMuY2F0YWxvZyJdLCJlcG9jaCI6MywiaWF0IjoxNzc4NTQ0MDAwLCJleHAiOjE3Nzg1NDQwNDUsImp0aSI6Imp0aS1jb3JlLWFub24tMDEifQ' +
    '.zdwJdsoUrvmRtq2z88FJ9J_asd5kzWAxvesDVwjMD8L_ErGhJ_8Xo7kUS2MBQg9s4m7g4J_tg6QcAxXzoUPEWA',
};

test('SDK Delegation (Core Interop): verifies Core-issued ES256 fixtures across all 3 auth_ctx modes with ZERO DB and ZERO JWT_SECRET', async () => {
  const app = new Hono();
  const delegationAuth = createDelegationAuthMiddleware({
    expectedIssuer: CORE_GOLDEN_FIXTURE.issuer,
    expectedAudience: CORE_GOLDEN_FIXTURE.audience,
    expectedInstanceId: CORE_GOLDEN_FIXTURE.instanceId,
    expectedTargetSlug: CORE_GOLDEN_FIXTURE.targetSlug,
    resolveMinRevocationEpoch: () => 3,
    resolvePublicKey: async (kid) => (kid === CORE_GOLDEN_FIXTURE.kid ? CORE_GOLDEN_FIXTURE.publicJwk : null),
    nowMs: () => (CORE_GOLDEN_FIXTURE.nowSec + 10) * 1000,
  });

  app.use('*', delegationAuth);
  app.post(
    '/v1/items',
    requireDelegatedScopes(['sample-app.items.read', 'sample-app.items.write'], {
      allowedContexts: ['user_delegated'],
    }),
    (c) => {
      const ctx = getDelegationContext(c)!;
      return c.json({ ok: true, authCtx: ctx.authCtx, sub: ctx.sub, caller: ctx.callerService });
    }
  );
  app.get(
    '/v1/items',
    requireDelegatedScopes(['sample-app.items.read'], {
      allowedContexts: ['user_delegated', 'service_only'],
      allowedCallerServices: ['core-gateway', 'billing-app'],
    }),
    (c) => {
      const ctx = getDelegationContext(c)!;
      return c.json({ ok: true, authCtx: ctx.authCtx, sub: ctx.sub, caller: ctx.callerService });
    }
  );
  app.get(
    '/v1/public/catalog',
    requireDelegatedScopes(['sample-app.public.catalog'], {
      allowedContexts: ['anonymous_public'],
    }),
    (c) => {
      const ctx = getDelegationContext(c)!;
      return c.json({ ok: true, authCtx: ctx.authCtx, sub: ctx.sub, scopes: ctx.scopes });
    }
  );

  // Empty env: ZERO DB, ZERO JWT_SECRET
  const emptyEnv = {};

  // 1. user_delegated Core-minted fixture -> 200
  const resUser = await app.fetch(
    new Request('https://sample-app.example.test/v1/items', {
      method: 'POST',
      headers: {
        [DELEGATION_HEADER_NAME]: CORE_GOLDEN_FIXTURE.userToken,
        [INSTANCE_HEADER_NAME]: CORE_GOLDEN_FIXTURE.instanceId,
      },
    }),
    emptyEnv
  );
  assert.equal(resUser.status, 200);
  const bodyUser = (await resUser.json()) as any;
  assert.equal(bodyUser.authCtx, 'user_delegated');
  assert.equal(bodyUser.sub, 'usr_interop_01');
  assert.equal(bodyUser.caller, 'core-gateway');

  // 2. service_only Core-minted fixture -> 200 on read, 403 on user_delegated-only mutation
  const resServiceRead = await app.fetch(
    new Request('https://sample-app.example.test/v1/items', {
      method: 'GET',
      headers: { [DELEGATION_HEADER_NAME]: CORE_GOLDEN_FIXTURE.serviceToken },
    }),
    emptyEnv
  );
  assert.equal(resServiceRead.status, 200);
  const bodySvc = (await resServiceRead.json()) as any;
  assert.equal(bodySvc.authCtx, 'service_only');
  assert.equal(bodySvc.sub, null);
  assert.equal(bodySvc.caller, 'billing-app');

  const resServiceWrite = await app.fetch(
    new Request('https://sample-app.example.test/v1/items', {
      method: 'POST',
      headers: { [DELEGATION_HEADER_NAME]: CORE_GOLDEN_FIXTURE.serviceToken },
    }),
    emptyEnv
  );
  assert.equal(resServiceWrite.status, 403);

  // 3. anonymous_public Core-minted fixture -> 200 on explicit public route, 403 on protected route
  const resAnonPub = await app.fetch(
    new Request('https://sample-app.example.test/v1/public/catalog', {
      method: 'GET',
      headers: { [DELEGATION_HEADER_NAME]: CORE_GOLDEN_FIXTURE.anonToken },
    }),
    emptyEnv
  );
  assert.equal(resAnonPub.status, 200);
  const bodyAnon = (await resAnonPub.json()) as any;
  assert.equal(bodyAnon.authCtx, 'anonymous_public');
  assert.equal(bodyAnon.sub, null);

  const resAnonProtected = await app.fetch(
    new Request('https://sample-app.example.test/v1/items', {
      method: 'GET',
      headers: { [DELEGATION_HEADER_NAME]: CORE_GOLDEN_FIXTURE.anonToken },
    }),
    emptyEnv
  );
  assert.equal(resAnonProtected.status, 403);
});

test('SDK Delegation (Headers & Crypto Negatives): rejects missing header, Authorization fallback, spoofed identity headers, forbidden JWT headers, alg/typ/signature tampering', async () => {
  const kp = await generateTestEs256KeyPair();
  const otherKp = await generateTestEs256KeyPair();
  const nowSec = 1778550000;

  const baseClaims = {
    iss: 'wb-inst:inst-1',
    aud: 'crm.example.test',
    inst: 'inst-1',
    caller_service: 'core-gateway',
    auth_ctx: 'user_delegated',
    sub: 'usr_1',
    scope: ['crm.orders.read'],
    epoch: 2,
    iat: nowSec,
    exp: nowSec + 45,
    jti: 'jti-neg-1',
  };

  const validToken = await signEs256Jwt(
    { alg: 'ES256', typ: DELEGATION_JWT_TYP, kid: 'k-1' },
    baseClaims,
    kp.privateKey
  );

  const app = new Hono();
  app.use(
    '*',
    createDelegationAuthMiddleware({
      expectedIssuer: 'wb-inst:inst-1',
      expectedAudience: 'crm.example.test',
      expectedInstanceId: 'inst-1',
      expectedTargetSlug: 'crm',
      resolveMinRevocationEpoch: () => 2,
      resolvePublicKey: async (kid) => (kid === 'k-1' ? kp.publicJwk : null),
      nowMs: () => (nowSec + 5) * 1000,
    })
  );
  app.get('/ping', requireDelegatedScopes(['crm.orders.read']), (c) => c.json({ ok: true }));

  // Missing X-WebbiOS-Delegation -> 401
  assert.equal((await app.fetch(new Request('https://crm.example.test/ping'))).status, 401);

  // Token sent in Authorization: Bearer instead of X-WebbiOS-Delegation -> 401 (no fallback)
  assert.equal(
    (
      await app.fetch(
        new Request('https://crm.example.test/ping', {
          headers: { Authorization: `Bearer ${validToken}` },
        })
      )
    ).status,
    401
  );

  // Spoofed identity headers rejected fail-closed -> 400
  for (const spoofHeader of ['x-user-id', 'x-poc-subject', 'x-forwarded-user', 'x-webbios-roles']) {
    const res = await app.fetch(
      new Request('https://crm.example.test/ping', {
        headers: {
          [DELEGATION_HEADER_NAME]: validToken,
          [spoofHeader]: 'owner_spoof',
        },
      })
    );
    assert.equal(res.status, 400, `Expected 400 for spoofed header ${spoofHeader}`);
    assert.equal(((await res.json()) as any).error_code, 'UNTRUSTED_IDENTITY_HEADER');
  }

  // Mismatched X-WebbiOS-Instance header -> 403
  const resInstHdr = await app.fetch(
    new Request('https://crm.example.test/ping', {
      headers: {
        [DELEGATION_HEADER_NAME]: validToken,
        [INSTANCE_HEADER_NAME]: 'inst-other',
      },
    })
  );
  assert.equal(resInstHdr.status, 403);

  // Forbidden key-injection JWT headers (jku, jwk, x5u, x5c, crit) -> 401
  for (const badHdr of [
    { alg: 'ES256', typ: DELEGATION_JWT_TYP, kid: 'k-1', jku: 'https://evil.example/jwks.json' },
    { alg: 'ES256', typ: DELEGATION_JWT_TYP, kid: 'k-1', jwk: kp.publicJwk },
    { alg: 'ES256', typ: DELEGATION_JWT_TYP, kid: 'k-1', x5u: 'https://evil.example/cert.pem' },
    { alg: 'ES256', typ: DELEGATION_JWT_TYP, kid: 'k-1', x5c: ['MIIB...'] },
    { alg: 'ES256', typ: DELEGATION_JWT_TYP, kid: 'k-1', crit: ['exp'] },
  ]) {
    const tok = await signEs256Jwt(badHdr, baseClaims, kp.privateKey);
    const res = await app.fetch(
      new Request('https://crm.example.test/ping', { headers: { [DELEGATION_HEADER_NAME]: tok } })
    );
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as any).error_code, 'FORBIDDEN_JWT_HEADER');
  }

  // Algorithm downgrade (HS256 / none) -> 401
  const hs256Token = await sign(baseClaims, 'some-shared-secret', 'HS256');
  assert.equal(
    (
      await app.fetch(
        new Request('https://crm.example.test/ping', { headers: { [DELEGATION_HEADER_NAME]: hs256Token } })
      )
    ).status,
    401
  );

  const algNoneTok = await signEs256Jwt(
    { alg: 'none', typ: DELEGATION_JWT_TYP, kid: 'k-1' },
    baseClaims,
    kp.privateKey
  );
  assert.equal(
    (
      await app.fetch(
        new Request('https://crm.example.test/ping', { headers: { [DELEGATION_HEADER_NAME]: algNoneTok } })
      )
    ).status,
    401
  );

  // Wrong typ -> 401
  const wrongTypTok = await signEs256Jwt(
    { alg: 'ES256', typ: 'JWT', kid: 'k-1' },
    baseClaims,
    kp.privateKey
  );
  assert.equal(
    (
      await app.fetch(
        new Request('https://crm.example.test/ping', { headers: { [DELEGATION_HEADER_NAME]: wrongTypTok } })
      )
    ).status,
    401
  );

  // Signed by wrong private key -> 401 INVALID_SIGNATURE
  const wrongKeyTok = await signEs256Jwt(
    { alg: 'ES256', typ: DELEGATION_JWT_TYP, kid: 'k-1' },
    baseClaims,
    otherKp.privateKey
  );
  const resWrongKey = await app.fetch(
    new Request('https://crm.example.test/ping', { headers: { [DELEGATION_HEADER_NAME]: wrongKeyTok } })
  );
  assert.equal(resWrongKey.status, 401);
  assert.equal(((await resWrongKey.json()) as any).error_code, 'INVALID_SIGNATURE');

  // Tampered payload segment -> 401 INVALID_SIGNATURE
  const parts = validToken.split('.');
  const tamperedPayload = b64UrlEncode(new TextEncoder().encode(JSON.stringify({ ...baseClaims, sub: 'usr_admin' })));
  const resTampered = await app.fetch(
    new Request('https://crm.example.test/ping', {
      headers: { [DELEGATION_HEADER_NAME]: `${parts[0]}.${tamperedPayload}.${parts[2]}` },
    })
  );
  assert.equal(resTampered.status, 401);
});

test('SDK Delegation (Claims, TTL, Skew, Auth Context & Scope Namespaces): enforces strict OFFICIAL bounds', async () => {
  const kp = await generateTestEs256KeyPair();
  const nowSec = 1778560000;

  const base = {
    iss: 'wb-inst:inst-1',
    aud: 'crm.example.test',
    inst: 'inst-1',
    caller_service: 'core-gateway',
    auth_ctx: 'user_delegated',
    sub: 'usr_1',
    scope: ['crm.orders.read'],
    epoch: 2,
    iat: nowSec,
    exp: nowSec + 45,
    jti: 'jti-claims-1',
  };

  const app = new Hono();
  app.use(
    '*',
    createDelegationAuthMiddleware({
      expectedIssuer: 'wb-inst:inst-1',
      expectedAudience: 'crm.example.test',
      expectedInstanceId: 'inst-1',
      expectedTargetSlug: 'crm',
      resolveMinRevocationEpoch: () => 2,
      resolvePublicKey: async () => kp.publicJwk,
      nowMs: () => nowSec * 1000,
    })
  );
  app.get('/ping', requireDelegatedScopes(['crm.orders.read']), (c) => c.json({ ok: true }));

  const cases: Array<{ name: string; override: Record<string, unknown>; expectedStatus: number; expectedCode?: string }> = [
    { name: 'TTL 61s rejected', override: { iat: nowSec, exp: nowSec + 61 }, expectedStatus: 401, expectedCode: 'TTL_EXCEEDED' },
    { name: 'Expired token rejected', override: { iat: nowSec - 30, exp: nowSec }, expectedStatus: 401, expectedCode: 'TOKEN_EXPIRED' },
    { name: 'Future iat +6s rejected', override: { iat: nowSec + 6, exp: nowSec + 40 }, expectedStatus: 401, expectedCode: 'TOKEN_NOT_YET_VALID' },
    { name: 'Valid clock skew iat +5s accepted', override: { iat: nowSec + 5, exp: nowSec + 45 }, expectedStatus: 200 },
    { name: 'Issuer mismatch', override: { iss: 'wb-inst:wrong' }, expectedStatus: 401, expectedCode: 'ISSUER_MISMATCH' },
    { name: 'Audience mismatch', override: { aud: 'other.example.test' }, expectedStatus: 403, expectedCode: 'AUDIENCE_MISMATCH' },
    { name: 'Instance mismatch', override: { inst: 'inst-2' }, expectedStatus: 403, expectedCode: 'INSTANCE_MISMATCH' },
    { name: 'Missing jti', override: { jti: '' }, expectedStatus: 401, expectedCode: 'MISSING_JTI' },
    { name: 'user_delegated with sub null', override: { auth_ctx: 'user_delegated', sub: null }, expectedStatus: 401, expectedCode: 'INVALID_SUB' },
    { name: 'service_only with non-null sub', override: { auth_ctx: 'service_only', caller_service: 'billing', sub: 'usr_1' }, expectedStatus: 401, expectedCode: 'INVALID_SUB' },
    { name: 'service_only from core-gateway', override: { auth_ctx: 'service_only', caller_service: 'core-gateway', sub: null }, expectedStatus: 401, expectedCode: 'INVALID_CALLER_SERVICE' },
    { name: 'anonymous_public with non-null sub', override: { auth_ctx: 'anonymous_public', sub: 'usr_1', scope: ['crm.public.list'] }, expectedStatus: 401, expectedCode: 'INVALID_SUB' },
    { name: 'anonymous_public from non-gateway', override: { auth_ctx: 'anonymous_public', caller_service: 'billing', sub: null, scope: ['crm.public.list'] }, expectedStatus: 401, expectedCode: 'INVALID_CALLER_SERVICE' },
    { name: 'anonymous_public with non-public scope', override: { auth_ctx: 'anonymous_public', sub: null, scope: ['crm.orders.read'] }, expectedStatus: 403, expectedCode: 'SCOPE_NAMESPACE_VIOLATION' },
    { name: 'Foreign app scope rejected', override: { scope: ['other.orders.read'] }, expectedStatus: 403, expectedCode: 'SCOPE_NAMESPACE_VIOLATION' },
    { name: 'Wildcard scope rejected', override: { scope: ['crm.*'] }, expectedStatus: 403, expectedCode: 'SCOPE_NAMESPACE_VIOLATION' },
  ];

  for (const tc of cases) {
    const tok = await signEs256Jwt(
      { alg: 'ES256', typ: DELEGATION_JWT_TYP, kid: 'k-1' },
      { ...base, ...tc.override },
      kp.privateKey
    );
    const res = await app.fetch(
      new Request('https://crm.example.test/ping', { headers: { [DELEGATION_HEADER_NAME]: tok } })
    );
    assert.equal(res.status, tc.expectedStatus, `Failed case: ${tc.name}`);
    if (tc.expectedCode) {
      assert.equal(((await res.json()) as any).error_code, tc.expectedCode, `Wrong code for ${tc.name}`);
    }
  }
});

test('SDK Delegation (JWKS Security): HTTPS-only validation, redirect-block, byte limit, timeout, private-JWK rejection, bounded <=30s cache & unknown-kid cooldown refresh', async () => {
  // 1. Trusted URL validation negatives
  for (const badUrl of [
    'http://core.example.test/.well-known/jwks.json',
    'https://localhost/.well-known/jwks.json',
    'https://sub.localhost./.well-known/jwks.json',
    'https://127.0.0.1/.well-known/jwks.json',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/.well-known/jwks.json',
    'https://user:pass@core.example.test/jwks.json',
    'https://core.example.test/jwks.json#frag',
    'https://api.internal/jwks.json',
  ]) {
    assert.throws(() => validateTrustedJwksUrl(badUrl), `Should reject unsafe JWKS URL: ${badUrl}`);
  }
  assert.equal(
    validateTrustedJwksUrl('https://core.example.test/.well-known/jwks.json'),
    'https://core.example.test/.well-known/jwks.json'
  );

  // Reject cacheTtlMs > 30000ms
  assert.throws(() =>
    createJwksKeyResolver({ jwksUrl: 'https://core.example.test/jwks.json', cacheTtlMs: 30_001 })
  );

  const kp1 = await generateTestEs256KeyPair();
  const kp2 = await generateTestEs256KeyPair();

  // Reject private JWK containing `d`
  assert.equal(validatePublicEs256Jwk(kp1.publicJwk), true);
  assert.equal(validatePublicEs256Jwk(kp1.privateJwk), false);

  // 2. Redirect response (302) must fail closed (never follow redirects; verify redirect: 'manual')
  let capturedRedirectMode: RequestRedirect | undefined;
  const redirectResolver = createJwksKeyResolver({
    jwksUrl: 'https://core.example.test/jwks.json',
    fetchImpl: async (_url, init) => {
      capturedRedirectMode = init?.redirect;
      return new Response('', { status: 302, headers: { Location: 'https://evil.example/jwks.json' } });
    },
  });
  await assert.rejects(() => redirectResolver('k-1'), /JWKS_HTTP_ERROR/);
  assert.equal(capturedRedirectMode, 'manual');

  // 3. Oversized streamed JWKS body without Content-Length fails closed
  const oversizedResolver = createJwksKeyResolver({
    jwksUrl: 'https://core.example.test/jwks.json',
    maxResponseBytes: 1024,
    fetchImpl: async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(2048).fill(65));
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    },
  });
  await assert.rejects(() => oversizedResolver('k-1'), /JWKS_RESPONSE_TOO_LARGE/);

  // 4. Fetch timeout fails closed
  const timeoutResolver = createJwksKeyResolver({
    jwksUrl: 'https://core.example.test/jwks.json',
    timeoutMs: 250,
    fetchImpl: async (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')));
      }),
  });
  await assert.rejects(() => timeoutResolver('k-1'), /JWKS_FETCH_FAILED/);

  // 5. Private JWK (`d` present) inside JWKS payload is strictly ignored / rejected
  const privKeyJwksResolver = createJwksKeyResolver({
    jwksUrl: 'https://core.example.test/jwks.json',
    fetchImpl: async () =>
      new Response(JSON.stringify({ keys: [{ ...kp1.privateJwk, kid: 'k-priv' }] }), { status: 200 }),
  });
  assert.equal(await privKeyJwksResolver('k-priv'), null);

  // 6. Bounded cache (<=30s), key rotation unknown-kid controlled refresh, and cooldown throttling
  let clockMs = 1_000_000;
  let fetchCount = 0;
  let servedKeys: Array<Record<string, unknown>> = [{ ...kp1.publicJwk, kid: 'k-1', alg: 'ES256', use: 'sig' }];

  const cachingResolver = createJwksKeyResolver({
    jwksUrl: 'https://core.example.test/jwks.json',
    cacheTtlMs: 30_000,
    unknownKidRefreshCooldownMs: 5_000,
    nowMs: () => clockMs,
    fetchImpl: async () => {
      fetchCount += 1;
      return new Response(JSON.stringify({ keys: servedKeys }), { status: 200 });
    },
  });

  // Initial fetch caches k-1
  assert.deepEqual(await cachingResolver('k-1'), kp1.publicJwk);
  assert.equal(fetchCount, 1);

  // Within 30s TTL -> cache hit, zero extra fetch
  clockMs += 10_000;
  assert.deepEqual(await cachingResolver('k-1'), kp1.publicJwk);
  assert.equal(fetchCount, 1);

  // Key rotation introduces k-2 -> first unknown kid triggers 1 controlled refresh
  servedKeys = [
    { ...kp1.publicJwk, kid: 'k-1', alg: 'ES256', use: 'sig' },
    { ...kp2.publicJwk, kid: 'k-2', alg: 'ES256', use: 'sig' },
  ];
  assert.deepEqual(await cachingResolver('k-2'), kp2.publicJwk);
  assert.equal(fetchCount, 2);

  // Immediate unknown kid flood within 5s cooldown -> throttled (no extra fetch!)
  clockMs += 1_000;
  assert.equal(await cachingResolver('k-unknown-flood'), null);
  assert.equal(fetchCount, 2);

  // After cache TTL expires (> 30s) -> fresh fetch triggered
  clockMs += 31_000;
  assert.deepEqual(await cachingResolver('k-2'), kp2.publicJwk);
  assert.equal(fetchCount, 3);
});

test('SDK Delegation (Revocation Epoch): fails closed when authoritative source unavailable/invalid or token epoch stale', async () => {
  const kp = await generateTestEs256KeyPair();
  const nowSec = 1778570000;
  let epochBehavior: () => number | Promise<number> = () => 5;

  const app = new Hono();
  app.use(
    '*',
    createDelegationAuthMiddleware({
      expectedIssuer: 'wb-inst:inst-1',
      expectedAudience: 'crm.example.test',
      expectedInstanceId: 'inst-1',
      expectedTargetSlug: 'crm',
      resolveMinRevocationEpoch: () => epochBehavior(),
      resolvePublicKey: async () => kp.publicJwk,
      nowMs: () => nowSec * 1000,
    })
  );
  app.get('/ping', requireDelegatedScopes(['crm.orders.read']), (c) => c.json({ ok: true }));

  const makeToken = (epoch: number) =>
    signEs256Jwt(
      { alg: 'ES256', typ: DELEGATION_JWT_TYP, kid: 'k-1' },
      {
        iss: 'wb-inst:inst-1',
        aud: 'crm.example.test',
        inst: 'inst-1',
        caller_service: 'core-gateway',
        auth_ctx: 'user_delegated',
        sub: 'usr_1',
        scope: ['crm.orders.read'],
        epoch,
        iat: nowSec,
        exp: nowSec + 45,
        jti: `jti-ep-${epoch}`,
      },
      kp.privateKey
    );

  // Stale epoch (4 < 5) -> 401 STALE_EPOCH
  const resStale = await app.fetch(
    new Request('https://crm.example.test/ping', { headers: { [DELEGATION_HEADER_NAME]: await makeToken(4) } })
  );
  assert.equal(resStale.status, 401);
  assert.equal(((await resStale.json()) as any).error_code, 'STALE_EPOCH');

  // Matching epoch (5 >= 5) -> 200
  const resOk = await app.fetch(
    new Request('https://crm.example.test/ping', { headers: { [DELEGATION_HEADER_NAME]: await makeToken(5) } })
  );
  assert.equal(resOk.status, 200);

  // Authoritative source throws -> 503 REVOCATION_EPOCH_UNAVAILABLE
  epochBehavior = async () => {
    throw new Error('epoch store offline');
  };
  const resThrow = await app.fetch(
    new Request('https://crm.example.test/ping', { headers: { [DELEGATION_HEADER_NAME]: await makeToken(5) } })
  );
  assert.equal(resThrow.status, 503);
  assert.equal(((await resThrow.json()) as any).error_code, 'REVOCATION_EPOCH_UNAVAILABLE');

  // Invalid epoch values (0, -1, 1.5) -> 503 REVOCATION_EPOCH_UNAVAILABLE
  for (const invalidVal of [0, -1, 1.5, Number.NaN]) {
    epochBehavior = () => invalidVal;
    const resBad = await app.fetch(
      new Request('https://crm.example.test/ping', { headers: { [DELEGATION_HEADER_NAME]: await makeToken(5) } })
    );
    assert.equal(resBad.status, 503);
  }
});

test('SDK Delegation (Scope Enforcement & Sealed Context): ALL scopes required, zero owner/* bypass, rejects forged plain context', async () => {
  // Wildcard or empty required scopes throw at middleware registration
  assert.throws(() => requireDelegatedScopes([]));
  assert.throws(() => requireDelegatedScopes(['crm.*']));
  assert.throws(() => requireDelegatedScopes(['*']));

  const kp = await generateTestEs256KeyPair();
  const nowSec = 1778580000;

  // Forged plain context & legacy owner user object must NEVER satisfy requireDelegatedScopes
  const forgedApp = new Hono<{ Variables: Record<string, unknown> }>();
  forgedApp.use('*', async (c, next) => {
    c.set('user', { sub: 'u_owner', role: 'owner', scopes: ['*'] });
    c.set('delegation', {
      authCtx: 'user_delegated',
      sub: 'u_owner',
      callerService: 'core-gateway',
      scopes: ['crm.orders.read', 'crm.orders.write'],
    });
    await next();
  });
  forgedApp.get('/forged', requireDelegatedScopes(['crm.orders.read']), (c) => c.json({ ok: true }));
  const resForged = await forgedApp.fetch(new Request('https://crm.example.test/forged'));
  assert.equal(resForged.status, 401);
  assert.equal(((await resForged.json()) as any).error_code, 'DELEGATION_CONTEXT_REQUIRED');

  // Real verified token holding only 1 of 2 required scopes -> 403
  const app = new Hono();
  app.use(
    '*',
    createDelegationAuthMiddleware({
      expectedIssuer: 'wb-inst:inst-1',
      expectedAudience: 'crm.example.test',
      expectedInstanceId: 'inst-1',
      expectedTargetSlug: 'crm',
      resolveMinRevocationEpoch: () => 1,
      resolvePublicKey: async () => kp.publicJwk,
      nowMs: () => nowSec * 1000,
    })
  );
  app.post(
    '/orders',
    requireDelegatedScopes(['crm.orders.read', 'crm.orders.write'], {
      allowedCallerServices: ['core-gateway'],
    }),
    (c) => c.json({ ok: true })
  );

  const partialTok = await signEs256Jwt(
    { alg: 'ES256', typ: DELEGATION_JWT_TYP, kid: 'k-1' },
    {
      iss: 'wb-inst:inst-1',
      aud: 'crm.example.test',
      inst: 'inst-1',
      caller_service: 'core-gateway',
      auth_ctx: 'user_delegated',
      sub: 'usr_1',
      scope: ['crm.orders.read'],
      epoch: 1,
      iat: nowSec,
      exp: nowSec + 45,
      jti: 'jti-partial',
    },
    kp.privateKey
  );
  const resPartial = await app.fetch(
    new Request('https://crm.example.test/orders', {
      method: 'POST',
      headers: { [DELEGATION_HEADER_NAME]: partialTok },
    })
  );
  assert.equal(resPartial.status, 403);
  assert.equal(((await resPartial.json()) as any).error_code, 'INSUFFICIENT_DELEGATED_SCOPE');

  // Caller service not in allowlist -> 403 CALLER_SERVICE_FORBIDDEN
  const wrongCallerTok = await signEs256Jwt(
    { alg: 'ES256', typ: DELEGATION_JWT_TYP, kid: 'k-1' },
    {
      iss: 'wb-inst:inst-1',
      aud: 'crm.example.test',
      inst: 'inst-1',
      caller_service: 'other-app',
      auth_ctx: 'service_only',
      sub: null,
      scope: ['crm.orders.read', 'crm.orders.write'],
      epoch: 1,
      iat: nowSec,
      exp: nowSec + 45,
      jti: 'jti-caller',
    },
    kp.privateKey
  );
  const resWrongCaller = await app.fetch(
    new Request('https://crm.example.test/orders', {
      method: 'POST',
      headers: { [DELEGATION_HEADER_NAME]: wrongCallerTok },
    })
  );
  assert.equal(resWrongCaller.status, 403);
  assert.equal(((await resWrongCaller.json()) as any).error_code, 'CALLER_SERVICE_FORBIDDEN');
});

test('SDK Delegation (No Legacy Downgrade): legacy authMiddleware & checkPermission strictly refuse delegation headers/tokens/contexts', async () => {
  const legacySecret = 'legacy-test-secret-for-isolation-check';
  const legacyJwt = await sign(
    { sub: 'u_legacy', role: 'staff', exp: Math.floor(Date.now() / 1000) + 3600 },
    legacySecret
  );

  // 1. Legacy authMiddleware refuses X-WebbiOS-Delegation even alongside valid legacy HS256 JWT
  const legacyAuthApp = new Hono<{ Bindings: any }>();
  legacyAuthApp.get('/legacy', authMiddleware, (c) => c.json({ ok: true }));

  const resMixed = await legacyAuthApp.fetch(
    new Request('https://legacy.example.test/legacy', {
      headers: {
        Authorization: `Bearer ${legacyJwt}`,
        [DELEGATION_HEADER_NAME]: CORE_GOLDEN_FIXTURE.userToken,
      },
    }),
    { JWT_SECRET: legacySecret }
  );
  assert.equal(resMixed.status, 401);

  // 2. Legacy authMiddleware refuses ES256 delegation JWT presented in Authorization: Bearer
  const resBearerDelegation = await legacyAuthApp.fetch(
    new Request('https://legacy.example.test/legacy', {
      headers: { Authorization: `Bearer ${CORE_GOLDEN_FIXTURE.userToken}` },
    }),
    { JWT_SECRET: legacySecret }
  );
  assert.equal(resBearerDelegation.status, 401);

  // 3. Legacy authMiddleware still accepts pure legacy HS256 JWT without delegation headers
  const resLegacyOk = await legacyAuthApp.fetch(
    new Request('https://legacy.example.test/legacy', {
      headers: { Authorization: `Bearer ${legacyJwt}` },
    }),
    { JWT_SECRET: legacySecret }
  );
  assert.equal(resLegacyOk.status, 200);

  // 4. Legacy checkPermission refuses verified delegation context -> 403 (no downgrade to shared-D1 RBAC)
  const mixedRbacApp = new Hono<{ Bindings: any }>();
  mixedRbacApp.use(
    '*',
    createDelegationAuthMiddleware({
      expectedIssuer: CORE_GOLDEN_FIXTURE.issuer,
      expectedAudience: CORE_GOLDEN_FIXTURE.audience,
      expectedInstanceId: CORE_GOLDEN_FIXTURE.instanceId,
      expectedTargetSlug: CORE_GOLDEN_FIXTURE.targetSlug,
      resolveMinRevocationEpoch: () => 3,
      resolvePublicKey: async (kid) => (kid === CORE_GOLDEN_FIXTURE.kid ? CORE_GOLDEN_FIXTURE.publicJwk : null),
      nowMs: () => (CORE_GOLDEN_FIXTURE.nowSec + 10) * 1000,
    })
  );
  mixedRbacApp.get('/downgrade', checkPermission('settings:edit'), (c) => c.json({ ok: true }));

  const resDowngrade = await mixedRbacApp.fetch(
    new Request('https://sample-app.example.test/downgrade', {
      headers: { [DELEGATION_HEADER_NAME]: CORE_GOLDEN_FIXTURE.userToken },
    }),
    {}
  );
  assert.equal(resDowngrade.status, 403);
});

test('SDK AdminUpdatesClient (WP-P2-03): preserves signature, validates fail-closed client payload & propagates 503 deferred error honestly', async () => {
  const client = new ApiClient({ endpoint: 'https://api.example.test/v1/admin', token: 'tok_test' });
  const updates = new AdminUpdatesClient(client);

  // Client-side fail-closed validation rejects bad inputs before network
  await assert.rejects(
    () => updates.installUpdate({ shopId: '../bad', version: '2.0.45', targetId: 'webbios-core', type: 'core' }),
    /shopId/
  );
  await assert.rejects(
    () => updates.installUpdate({ shopId: 'WEBBIOS_PLATFORM', version: 'bad!!', targetId: 'webbios-core', type: 'core' }),
    /version/
  );
  await assert.rejects(
    () => updates.installUpdate({ shopId: 'WEBBIOS_PLATFORM', version: '2.0.45', targetId: 'webbios-core', type: 'shell' }),
    /type/
  );

  // Valid payload calls POST /updates/install and propagates Core's 503 deferred error (no fake jobId)
  const origFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedBody = '';
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    capturedUrl = String(url);
    capturedBody = String(init?.body ?? '');
    return new Response(
      JSON.stringify({
        success: false,
        deferred: true,
        error_code: 'CORE_UPDATE_DISPATCH_DEFERRED',
        error: 'Core update dispatch is deferred and unavailable.',
      }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    await assert.rejects(
      () =>
        updates.installUpdate({
          shopId: 'WEBBIOS_PLATFORM',
          version: 'v2.0.45',
          targetId: 'webbios-core',
          type: 'core',
          previousVersion: '2.0.44',
        }),
      /Core update dispatch is deferred/
    );
    assert.equal(capturedUrl, 'https://api.example.test/v1/admin/updates/install');
    const parsed = JSON.parse(capturedBody);
    assert.deepEqual(parsed, {
      shopId: 'WEBBIOS_PLATFORM',
      version: 'v2.0.45',
      targetId: 'webbios-core',
      type: 'core',
      previousVersion: '2.0.44',
    });
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('SDK Delegation (F-R16-02 Fresh Clock): rejects tokens expiring during async epoch lookup, delayed JWKS/key resolution, or pre-scope middleware (no stale now snapshot)', async () => {
  const kp = await generateTestEs256KeyPair();
  const baseSec = 1778600000;
  let clockMs = baseSec * 1000;
  let handlerCalls = 0;

  const makeShortLivedToken = (iat: number, exp: number, jti: string) =>
    signEs256Jwt(
      { alg: 'ES256', typ: DELEGATION_JWT_TYP, kid: 'k-clock' },
      {
        iss: 'wb-inst:inst-clock',
        aud: 'crm.example.test',
        inst: 'inst-clock',
        caller_service: 'core-gateway',
        auth_ctx: 'user_delegated',
        sub: 'usr_clock',
        scope: ['crm.orders.read'],
        epoch: 1,
        iat,
        exp,
        jti,
      },
      kp.privateKey
    );

  // 1. Delayed JWKS/key resolver crosses exp (valid at request arrival T+0, expired at T+6 when resolver returns)
  clockMs = baseSec * 1000;
  const tokDelayKey = await makeShortLivedToken(baseSec, baseSec + 5, 'jti-delay-key');
  const appDelayKey = new Hono();
  appDelayKey.use(
    '*',
    createDelegationAuthMiddleware({
      expectedIssuer: 'wb-inst:inst-clock',
      expectedAudience: 'crm.example.test',
      expectedInstanceId: 'inst-clock',
      expectedTargetSlug: 'crm',
      resolveMinRevocationEpoch: () => 1,
      jwks: {
        jwksUrl: 'https://core.example.test/.well-known/jwks.json',
        fetchImpl: async () => {
          // Simulate slow JWKS fetch advancing trusted clock past exp (baseSec + 5)
          clockMs = (baseSec + 6) * 1000;
          return new Response(
            JSON.stringify({ keys: [{ ...kp.publicJwk, kid: 'k-clock', alg: 'ES256', use: 'sig' }] }),
            { status: 200 }
          );
        },
      },
      nowMs: () => clockMs,
    })
  );
  appDelayKey.get('/orders', requireDelegatedScopes(['crm.orders.read']), (c) => {
    handlerCalls += 1;
    return c.json({ ok: true });
  });

  const resDelayKey = await appDelayKey.fetch(
    new Request('https://crm.example.test/orders', { headers: { [DELEGATION_HEADER_NAME]: tokDelayKey } })
  );
  assert.equal(resDelayKey.status, 401);
  assert.equal(((await resDelayKey.json()) as any).error_code, 'TOKEN_EXPIRED');
  assert.equal(handlerCalls, 0);

  // 2. Delayed authoritative epoch lookup crosses exp -> 401 TOKEN_EXPIRED
  clockMs = baseSec * 1000;
  const tokDelayEpoch = await makeShortLivedToken(baseSec, baseSec + 5, 'jti-delay-epoch');
  const appDelayEpoch = new Hono();
  appDelayEpoch.use(
    '*',
    createDelegationAuthMiddleware({
      expectedIssuer: 'wb-inst:inst-clock',
      expectedAudience: 'crm.example.test',
      expectedInstanceId: 'inst-clock',
      expectedTargetSlug: 'crm',
      resolveMinRevocationEpoch: async () => {
        clockMs = (baseSec + 5) * 1000; // exact boundary exp <= nowSec -> expired
        return 1;
      },
      resolvePublicKey: async () => kp.publicJwk,
      nowMs: () => clockMs,
    })
  );
  appDelayEpoch.get('/orders', requireDelegatedScopes(['crm.orders.read']), (c) => {
    handlerCalls += 1;
    return c.json({ ok: true });
  });

  const resDelayEpoch = await appDelayEpoch.fetch(
    new Request('https://crm.example.test/orders', { headers: { [DELEGATION_HEADER_NAME]: tokDelayEpoch } })
  );
  assert.equal(resDelayEpoch.status, 401);
  assert.equal(((await resDelayEpoch.json()) as any).error_code, 'TOKEN_EXPIRED');
  assert.equal(handlerCalls, 0);

  // 3. Intermediate async middleware between auth and requireDelegatedScopes crosses exp -> 401 TOKEN_EXPIRED before handler
  clockMs = baseSec * 1000;
  const tokPreScope = await makeShortLivedToken(baseSec, baseSec + 10, 'jti-pre-scope');
  const appPreScope = new Hono();
  appPreScope.use(
    '*',
    createDelegationAuthMiddleware({
      expectedIssuer: 'wb-inst:inst-clock',
      expectedAudience: 'crm.example.test',
      expectedInstanceId: 'inst-clock',
      expectedTargetSlug: 'crm',
      resolveMinRevocationEpoch: () => 1,
      resolvePublicKey: async () => kp.publicJwk,
      nowMs: () => clockMs,
    })
  );
  appPreScope.use('*', async (_c, next) => {
    clockMs = (baseSec + 12) * 1000;
    await next();
  });
  appPreScope.get('/orders', requireDelegatedScopes(['crm.orders.read']), (c) => {
    handlerCalls += 1;
    return c.json({ ok: true });
  });

  const resPreScope = await appPreScope.fetch(
    new Request('https://crm.example.test/orders', { headers: { [DELEGATION_HEADER_NAME]: tokPreScope } })
  );
  assert.equal(resPreScope.status, 401);
  assert.equal(((await resPreScope.json()) as any).error_code, 'TOKEN_EXPIRED');
  assert.equal(handlerCalls, 0);

  // 4. Valid token that stays before exp (and respects <=5s skew / <=60s TTL) succeeds cleanly -> 200
  clockMs = baseSec * 1000;
  const tokValid = await makeShortLivedToken(baseSec + 5, baseSec + 60, 'jti-valid-skew');
  const appValid = new Hono();
  appValid.use(
    '*',
    createDelegationAuthMiddleware({
      expectedIssuer: 'wb-inst:inst-clock',
      expectedAudience: 'crm.example.test',
      expectedInstanceId: 'inst-clock',
      expectedTargetSlug: 'crm',
      resolveMinRevocationEpoch: async () => {
        clockMs = (baseSec + 2) * 1000;
        return 1;
      },
      resolvePublicKey: async () => {
        clockMs = (baseSec + 4) * 1000;
        return kp.publicJwk;
      },
      nowMs: () => clockMs,
    })
  );
  appValid.get('/orders', requireDelegatedScopes(['crm.orders.read']), (c) => {
    handlerCalls += 1;
    return c.json({ ok: true });
  });
  const resValid = await appValid.fetch(
    new Request('https://crm.example.test/orders', { headers: { [DELEGATION_HEADER_NAME]: tokValid } })
  );
  assert.equal(resValid.status, 200);
  assert.equal(handlerCalls, 1);

  // 5. Invalid/broken trusted clock fails closed with 503 CLOCK_UNAVAILABLE
  const appBrokenClock = new Hono();
  appBrokenClock.use(
    '*',
    createDelegationAuthMiddleware({
      expectedIssuer: 'wb-inst:inst-clock',
      expectedAudience: 'crm.example.test',
      expectedInstanceId: 'inst-clock',
      expectedTargetSlug: 'crm',
      resolveMinRevocationEpoch: () => 1,
      resolvePublicKey: async () => kp.publicJwk,
      nowMs: () => Number.NaN,
    })
  );
  appBrokenClock.get('/orders', requireDelegatedScopes(['crm.orders.read']), (c) => c.json({ ok: true }));
  const resBrokenClock = await appBrokenClock.fetch(
    new Request('https://crm.example.test/orders', { headers: { [DELEGATION_HEADER_NAME]: tokValid } })
  );
  assert.equal(resBrokenClock.status, 503);
  assert.equal(((await resBrokenClock.json()) as any).error_code, 'CLOCK_UNAVAILABLE');
});

test('SDK Delegation (JWKS Resolver Hardening): aborts stalled response body stream at timeout, rejects duplicate kid, and coalesces concurrent unknown-kid refresh', async () => {
  const kp1 = await generateTestEs256KeyPair();
  const kp2 = await generateTestEs256KeyPair();

  // 1. Upstream returns 200 headers immediately then stalls body stream -> aborts cleanly at timeoutMs
  const stalledBodyResolver = createJwksKeyResolver({
    jwksUrl: 'https://core.example.test/jwks.json',
    timeoutMs: 250,
    fetchImpl: async () => {
      const stalledStream = new ReadableStream<Uint8Array>({
        start() {
          // Never enqueues or closes (simulates slowloris / stalled upstream body)
        },
      });
      return new Response(stalledStream, { status: 200 });
    },
  });
  await assert.rejects(() => stalledBodyResolver('k-1'), /JWKS_TIMEOUT/);

  // 2. Duplicate kid in JWKS payload fails closed
  const dupKidResolver = createJwksKeyResolver({
    jwksUrl: 'https://core.example.test/jwks.json',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          keys: [
            { ...kp1.publicJwk, kid: 'k-dup', alg: 'ES256', use: 'sig' },
            { ...kp2.publicJwk, kid: 'k-dup', alg: 'ES256', use: 'sig' },
          ],
        }),
        { status: 200 }
      ),
  });
  await assert.rejects(() => dupKidResolver('k-dup'), /JWKS_DUPLICATE_KID/);

  // 3. Concurrent unknown-kid rotation coalesces onto ONE single-flight refresh (no spurious cooldown rejection)
  let clockMs = 2_000_000;
  let fetchCount = 0;
  let releaseSecondFetch: (() => void) | null = null;
  const secondFetchGate = new Promise<void>((resolve) => {
    releaseSecondFetch = resolve;
  });

  const coalescingResolver = createJwksKeyResolver({
    jwksUrl: 'https://core.example.test/jwks.json',
    cacheTtlMs: 30_000,
    unknownKidRefreshCooldownMs: 5_000,
    nowMs: () => clockMs,
    fetchImpl: async () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return new Response(
          JSON.stringify({ keys: [{ ...kp1.publicJwk, kid: 'k-1', alg: 'ES256', use: 'sig' }] }),
          { status: 200 }
        );
      }
      await secondFetchGate;
      return new Response(
        JSON.stringify({
          keys: [
            { ...kp1.publicJwk, kid: 'k-1', alg: 'ES256', use: 'sig' },
            { ...kp2.publicJwk, kid: 'k-2', alg: 'ES256', use: 'sig' },
          ],
        }),
        { status: 200 }
      );
    },
  });

  assert.deepEqual(await coalescingResolver('k-1'), kp1.publicJwk);
  assert.equal(fetchCount, 1);

  const pA = coalescingResolver('k-2');
  const pB = coalescingResolver('k-2');
  releaseSecondFetch!();
  const [kA, kB] = await Promise.all([pA, pB]);
  assert.deepEqual(kA, kp2.publicJwk);
  assert.deepEqual(kB, kp2.publicJwk);
  assert.equal(fetchCount, 2);
});
