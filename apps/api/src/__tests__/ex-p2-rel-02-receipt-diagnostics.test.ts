import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  commitOperationReceipt,
  resolveReceiptFailureDiagnostics,
  sanitizeReceiptDiagnosticMessage,
  sanitizeReceiptFailureCode,
  type OperationJournalEnvelope,
} from '../foundation/registry-repo';
import type { Es256PublicJwk } from '../foundation/security';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_0017 = path.resolve(__dirname, '../../migrations/0017_foundation_registry.sql');
const REPO_ROOT = path.resolve(__dirname, '../../../..');

function createRealMigratedD1() {
  const raw = new DatabaseSync(':memory:');
  raw.exec('CREATE TABLE wb_media (id TEXT PRIMARY KEY);');
  raw.exec(fs.readFileSync(MIGRATION_0017, 'utf8'));
  const wrap = (sql: string, params: unknown[] = []) => ({
    bind: (...p: unknown[]) => wrap(sql, p),
    first: async <T>() => (raw.prepare(sql).get(...(params as any[])) as T | undefined) ?? null,
    all: async <T>() => ({ results: raw.prepare(sql).all(...(params as any[])) as T[], success: true, meta: {} }),
    run: async () => {
      const info = raw.prepare(sql).run(...(params as any[]));
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
    _execSync: () => {
      const info = raw.prepare(sql).run(...(params as any[]));
      return { success: true, meta: { changes: Number(info.changes ?? 0) } };
    },
  });
  return {
    raw,
    db: {
      prepare: (sql: string) => wrap(sql),
      batch: async (stmts: Array<{ _execSync: () => { success: boolean; meta: { changes: number } } }>) => {
        raw.exec('BEGIN');
        try {
          const out = stmts.map((s) => s._execSync());
          raw.exec('COMMIT');
          return out;
        } catch (err) {
          raw.exec('ROLLBACK');
          throw err;
        }
      },
    } as unknown as D1Database,
  };
}

async function signEs256Jwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKey: CryptoKey
): Promise<string> {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
  const signingInput = `${enc(header)}.${enc(payload)}`;
  const sig = await crypto.webcrypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(signingInput)
  );
  return `${signingInput}.${Buffer.from(sig).toString('base64url')}`;
}

test('Release version metadata across root, api, and dashboard is aligned to 1.1.0-rc.9', async () => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const apiPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/api/package.json'), 'utf8'));
  const dashPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'apps/dashboard/package.json'), 'utf8'));
  assert.equal(rootPkg.version, '1.1.0-rc.9');
  assert.equal(apiPkg.version, '1.1.0-rc.9');
  assert.equal(dashPkg.version, '1.1.0-rc.9');

  // Verify actual Core SemVer compatibility enforcement for >=1.1.0-rc.9 <2.0.0-0
  const { satisfiesSemVerRange } = await import('../foundation/manifest-validator');
  const range = '>=1.1.0-rc.9 <2.0.0-0';
  assert.equal(satisfiesSemVerRange('1.1.0-rc.8', range), false, 'rc.8 must be rejected');
  assert.equal(satisfiesSemVerRange('1.1.0-rc.9', range), true, 'rc.9 must be accepted');
  assert.equal(satisfiesSemVerRange('1.1.0-rc.10', range), true, 'later prerelease rc.10 must be accepted');
  assert.equal(satisfiesSemVerRange('1.1.0', range), true, 'stable 1.1.0 must be accepted');
  assert.equal(satisfiesSemVerRange('1.2.0', range), true, 'stable 1.2.0 must be accepted');
  assert.equal(satisfiesSemVerRange('2.0.0-rc.1', range), false, 'upper bound 2.0.0-rc.1 must be rejected');
  assert.equal(satisfiesSemVerRange('2.0.0', range), false, 'upper bound 2.0.0 must be rejected');
});

test('EX-P2-REL-02: resolveReceiptFailureDiagnostics reconciles errorCode/errorDetail and sanitizes sensitive values', () => {
  // 1. Legacy Executor 0.1.0-rc.7 format (`errorCode` + `errorDetail` only)
  const legacy = resolveReceiptFailureDiagnostics({
    errorCode: 'MIGRATION_DESTRUCTIVE_SQL_FORBIDDEN',
    errorDetail: 'Migration "0019_theme_activation" contains forbidden UPDATE statement',
  });
  assert.equal(legacy.failureCode, 'MIGRATION_DESTRUCTIVE_SQL_FORBIDDEN');
  assert.equal(legacy.failureMessage, 'Migration "0019_theme_activation" contains forbidden UPDATE statement');

  // 2. Canonical `failureCode` / `failureMessage` takes precedence for backward compatibility
  const canonical = resolveReceiptFailureDiagnostics({
    failureCode: 'CANONICAL_CODE',
    failureMessage: 'Canonical failure message',
    errorCode: 'LEGACY_CODE',
    errorDetail: 'Legacy detail',
  });
  assert.equal(canonical.failureCode, 'CANONICAL_CODE');
  assert.equal(canonical.failureMessage, 'Canonical failure message');

  // 3. Sanitizes Bearer tokens, compact JWTs, basic-auth URLs, secret assignments, control chars, and length
  const dirty =
    'Auth failed\r\nwith Bearer super_secret_token_123456 and jwt eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature_part_abcdef ' +
    'at https://user:topsecret@api.example.com and api_key=sk_live_abcdef123456 ' +
    'x'.repeat(600);
  const sanitized = sanitizeReceiptDiagnosticMessage(dirty);
  assert.ok(sanitized);
  assert.ok(!sanitized.includes('super_secret_token_123456'));
  assert.ok(!sanitized.includes('eyJhbGciOiJFUzI1NiJ9'));
  assert.ok(!sanitized.includes('user:topsecret'));
  assert.ok(!sanitized.includes('sk_live_abcdef123456'));
  assert.ok(!/[\r\n\u0000]/.test(sanitized));
  assert.ok(sanitized.includes('Bearer [REDACTED]'));
  assert.ok(sanitized.includes('[REDACTED_JWT]'));
  assert.ok(sanitized.length <= 512);

  // 4. Rejects unsafe failure codes
  assert.equal(sanitizeReceiptFailureCode('BAD CODE WITH SPACES'), null);
  assert.equal(sanitizeReceiptFailureCode('CODE\nINJECT'), null);
  assert.equal(sanitizeReceiptFailureCode('MIGRATION_DESTRUCTIVE_SQL_FORBIDDEN'), 'MIGRATION_DESTRUCTIVE_SQL_FORBIDDEN');
});

test('EX-P2-REL-02: applySignedOperationReceipt preserves sanitized errorCode/errorDetail from legacy Executor without masking', async () => {
  const { db, raw } = createRealMigratedD1();
  const kp = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const pubJwk = (await crypto.webcrypto.subtle.exportKey('jwk', kp.publicKey)) as Es256PublicJwk;
  const nowSec = Math.floor(Date.now() / 1000);
  const nowIso = new Date(nowSec * 1000).toISOString();
  const planHash = 'b'.repeat(64);

  const seedClaimedOp = (opId: string, claimId: string) => {
    const envelope: OperationJournalEnvelope = {
      envelopeVersion: '1.0.0',
      plan: {
        planVersion: '1.0.0',
        opId,
        instanceId: 'inst_test',
        operationType: 'core_update',
        artifactType: 'core',
        targetSlug: 'webbios-core',
        targetReleaseId: 'rel_webbios-core_1.1.0-rc.2',
        targetVersion: '1.1.0-rc.2',
        targetDigest: 'c'.repeat(64),
        descriptorJwt: 'dummy.jwt.sig',
        manifestJson: null,
        manifestSha256: null,
        targetOriginHost: null,
        resourceRefs: [],
        coreApiVersion: '1.1.0-rc.2',
        coreApiReleaseDigest: 'd'.repeat(64),
        coreDashboardVersion: '1.1.0-rc.2',
        coreDashboardReleaseDigest: 'e'.repeat(64),
        expectedOverlayConfigVersion: 2,
        expectedInstanceBinding: null,
        planExpiresAt: new Date((nowSec + 600) * 1000).toISOString(),
      },
      approval: {
        expectedPlanHash: planHash,
        approvedBySub: 'u_owner',
        approvedBySid: 'sid_owner',
        approvedAt: nowIso,
        approvalExpiresAt: new Date((nowSec + 600) * 1000).toISOString(),
        materialEffectsAck: true,
      },
      approvalHash: 'f'.repeat(64),
      dispatch: null,
      claim: {
        claimId,
        executorPrincipal: 'executor:inst_test',
        claimedAt: nowIso,
        leaseExpiresAt: new Date((nowSec + 600) * 1000).toISOString(),
      },
      receipt: null,
      reconciliation: null,
      steps: [{ at: nowIso, state: 'claimed', event: 'CLAIMED' }],
    };
    raw
      .prepare(
        `INSERT INTO wb_operation_journal (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
         VALUES (?, ?, 'core_update', 'webbios-core', ?, 'locked_executing', ?, ?, ?)`
      )
      .run(opId, 'instance:inst_test', planHash, JSON.stringify(envelope), nowIso, nowIso);
  };

  // Case 1: Legacy Executor errorCode + errorDetail (reproducing THODIENTU.VN incident without masking)
  seedClaimedOp('op_ex_rel02_legacy', 'cl_ex_rel02_legacy');
  const legacyReceiptJwt = await signEs256Jwt(
    { alg: 'ES256', typ: 'wb-operation-receipt+jwt', kid: 'adapter-k1' },
    {
      schemaVersion: '1.0.0',
      iss: 'https://executor.example.invalid',
      aud: 'inst_test',
      opId: 'op_ex_rel02_legacy',
      planHash,
      claimId: 'cl_ex_rel02_legacy',
      receiptNonce: 'rc_legacy_1',
      outcome: 'failed',
      sideEffectsStarted: false,
      readinessVerified: false,
      errorCode: 'MIGRATION_DESTRUCTIVE_SQL_FORBIDDEN',
      errorDetail: 'Migration "0019_theme_activation" contains forbidden UPDATE statement (Bearer secret_tok_987654321)',
      iat: nowSec,
      exp: nowSec + 300,
    },
    kp.privateKey
  );

  const res1 = await commitOperationReceipt(db, {
    opId: 'op_ex_rel02_legacy',
    receiptJwt: legacyReceiptJwt,
    expectedIssuer: 'https://executor.example.invalid',
    expectedInstanceId: 'inst_test',
    resolveAdapterKey: async () => pubJwk,
    resolvePublisherKey: async () => pubJwk,
    nowIso,
  });
  assert.equal(res1.ok, true);
  if (!res1.ok) return;
  assert.equal(res1.finalState, 'failed');
  assert.match(res1.detail ?? '', /Migration "0019_theme_activation" contains forbidden UPDATE statement/);
  assert.ok(!(res1.detail ?? '').includes('secret_tok_987654321'), 'Sensitive token must be redacted');
  assert.ok(!(res1.detail ?? '').includes('Readiness check was not verified'), 'Must not mask real errorDetail');
  const env1 = JSON.parse(res1.row.steps_json) as OperationJournalEnvelope;
  assert.equal(env1.receipt?.failureCode, 'MIGRATION_DESTRUCTIVE_SQL_FORBIDDEN');
  assert.match(env1.receipt?.failureMessage ?? '', /Bearer \[REDACTED\]/);

  // Case 2: No failureMessage/errorDetail and no failureCode/errorCode -> fallback preserved
  seedClaimedOp('op_ex_rel02_empty', 'cl_ex_rel02_empty');
  const emptyReceiptJwt = await signEs256Jwt(
    { alg: 'ES256', typ: 'wb-operation-receipt+jwt', kid: 'adapter-k1' },
    {
      schemaVersion: '1.0.0',
      iss: 'https://executor.example.invalid',
      aud: 'inst_test',
      opId: 'op_ex_rel02_empty',
      planHash,
      claimId: 'cl_ex_rel02_empty',
      receiptNonce: 'rc_empty_1',
      outcome: 'failed',
      sideEffectsStarted: false,
      readinessVerified: false,
      iat: nowSec,
      exp: nowSec + 300,
    },
    kp.privateKey
  );
  const res2 = await commitOperationReceipt(db, {
    opId: 'op_ex_rel02_empty',
    receiptJwt: emptyReceiptJwt,
    expectedIssuer: 'https://executor.example.invalid',
    expectedInstanceId: 'inst_test',
    resolveAdapterKey: async () => pubJwk,
    resolvePublisherKey: async () => pubJwk,
    nowIso,
  });
  assert.equal(res2.ok, true);
  if (!res2.ok) return;
  assert.equal(res2.finalState, 'failed');
  assert.equal(res2.detail, 'Readiness check was not verified; activation blocked fail-closed.');
});
