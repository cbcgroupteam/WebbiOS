/**
 * Inter-App Broker Client Assertion Verifier & Atomic jti Replay Guard.
 *
 * Security invariants:
 * - Asymmetric ES256 verification using per-App public JWKs from wb_app_client_keys.
 * - Strict max TTL = 30 seconds (fail-closed on exp - iat > 30, expired, or future-skewed iat).
 * - Mandatory body_sha256 binding for all mutating HTTP methods (POST, PUT, PATCH, DELETE).
 * - Atomic D1 INSERT into wb_broker_jti_replay (PRIMARY KEY (caller_service, jti)): duplicate jti
 *   fails closed with REPLAY_DETECTED (HTTP 409).
 */

import {
  BROKER_ASSERTION_TYP,
  BrokerAssertionClaims,
  MAX_BROKER_ASSERTION_TTL_SECONDS,
  MAX_CLOCK_SKEW_SECONDS,
  importEs256PublicKey,
  parseCompactJwtUnverified,
  sha256HexBytes,
  sha256HexString,
  verifyEs256Signature,
} from './delegation-jwt';
import { resolveVerifiableAppClientKey } from './key-lifecycle';

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;

export type BrokerReplayResult =
  | { ok: true; callerService: string; kid: string; claims: BrokerAssertionClaims }
  | { ok: false; status: 401 | 403 | 409; code: string; error: string };

export interface VerifyBrokerAssertionOptions {
  assertionJwt: string;
  expectedInstanceId: string;
  expectedTargetSlug: string;
  method: string;
  path: string;
  bodyBytes?: Uint8Array;
  enforceReplayOnReads?: boolean;
  nowMs?: number;
}

function isUniqueConstraintError(err: unknown): boolean {
  const msg = String((err as any)?.message || err || '').toLowerCase();
  return msg.includes('unique') || msg.includes('primary key') || msg.includes('constraint');
}

export async function verifyAndConsumeBrokerAssertion(
  db: D1Database,
  opts: VerifyBrokerAssertionOptions
): Promise<BrokerReplayResult> {
  const parsed = parseCompactJwtUnverified(opts.assertionJwt);
  if (!parsed) {
    return { ok: false, status: 401, code: 'MALFORMED_ASSERTION', error: 'Malformed broker assertion JWT' };
  }

  const { header, payload, signingInput, signatureBytes } = parsed;

  if (header.alg !== 'ES256') {
    return { ok: false, status: 401, code: 'INVALID_ALG', error: 'Broker assertion must use ES256' };
  }
  if (header.typ !== BROKER_ASSERTION_TYP) {
    return { ok: false, status: 401, code: 'INVALID_TYP', error: 'Invalid broker assertion token type' };
  }
  if (typeof header.kid !== 'string' || !header.kid.trim()) {
    return { ok: false, status: 401, code: 'MISSING_KID', error: 'Broker assertion missing kid' };
  }

  const callerService = typeof payload.iss === 'string' ? payload.iss.trim() : '';
  if (!SLUG_RE.test(callerService)) {
    return { ok: false, status: 401, code: 'INVALID_CALLER_ISS', error: 'Invalid caller app slug in iss' };
  }

  const nowMs = opts.nowMs ?? Date.now();
  const nowSec = Math.floor(nowMs / 1000);

  const publicJwk = await resolveVerifiableAppClientKey(db, callerService, header.kid, nowMs);
  if (!publicJwk) {
    return {
      ok: false,
      status: 401,
      code: 'KEY_UNTRUSTED_OR_REVOKED',
      error: 'App client key not active or revoked',
    };
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await importEs256PublicKey(publicJwk);
  } catch {
    return { ok: false, status: 401, code: 'INVALID_PUBLIC_KEY', error: 'Failed to import app client public key' };
  }

  const validSig = await verifyEs256Signature(signingInput, signatureBytes, cryptoKey);
  if (!validSig) {
    return { ok: false, status: 401, code: 'INVALID_SIGNATURE', error: 'Broker assertion signature invalid' };
  }

  const iat = payload.iat;
  const exp = payload.exp;
  if (typeof iat !== 'number' || typeof exp !== 'number' || !Number.isFinite(iat) || !Number.isFinite(exp)) {
    return { ok: false, status: 401, code: 'INVALID_TIMESTAMPS', error: 'Invalid iat/exp claims' };
  }
  if (exp <= iat || exp - iat > MAX_BROKER_ASSERTION_TTL_SECONDS) {
    return {
      ok: false,
      status: 401,
      code: 'TTL_EXCEEDED',
      error: `Broker assertion TTL exceeds ${MAX_BROKER_ASSERTION_TTL_SECONDS}s maximum`,
    };
  }
  if (exp <= nowSec) {
    return { ok: false, status: 401, code: 'ASSERTION_EXPIRED', error: 'Broker assertion has expired' };
  }
  if (iat > nowSec + MAX_CLOCK_SKEW_SECONDS) {
    return { ok: false, status: 401, code: 'ASSERTION_NOT_YET_VALID', error: 'Broker assertion iat is in the future' };
  }

  if (payload.aud !== 'wb-core-broker') {
    return { ok: false, status: 401, code: 'AUDIENCE_MISMATCH', error: 'Invalid broker assertion audience' };
  }
  if (payload.inst !== opts.expectedInstanceId) {
    return { ok: false, status: 403, code: 'INSTANCE_MISMATCH', error: 'Broker assertion instance mismatch' };
  }
  if (payload.target !== opts.expectedTargetSlug) {
    return { ok: false, status: 403, code: 'TARGET_MISMATCH', error: 'Broker assertion target mismatch' };
  }

  const expectedMethod = opts.method.toUpperCase();
  if (payload.method !== expectedMethod) {
    return { ok: false, status: 403, code: 'METHOD_MISMATCH', error: 'Broker assertion method mismatch' };
  }

  const expectedPathHash = await sha256HexString(opts.path);
  if (payload.path_hash !== expectedPathHash) {
    return { ok: false, status: 403, code: 'PATH_HASH_MISMATCH', error: 'Broker assertion path_hash mismatch' };
  }

  const isMutation = MUTATING_METHODS.has(expectedMethod);
  let verifiedBodyHash: string | null = null;
  if (isMutation) {
    if (typeof payload.body_sha256 !== 'string' || !payload.body_sha256) {
      return { ok: false, status: 403, code: 'MISSING_BODY_HASH', error: 'Mutating broker assertion requires body_sha256' };
    }
    const actualBodyHash = await sha256HexBytes(opts.bodyBytes ?? new Uint8Array(0));
    if (payload.body_sha256 !== actualBodyHash) {
      return { ok: false, status: 403, code: 'BODY_HASH_MISMATCH', error: 'Mutating broker assertion body_sha256 mismatch' };
    }
    verifiedBodyHash = actualBodyHash;
  } else if (typeof payload.body_sha256 === 'string') {
    const actualBodyHash = await sha256HexBytes(opts.bodyBytes ?? new Uint8Array(0));
    if (payload.body_sha256 !== actualBodyHash) {
      return { ok: false, status: 403, code: 'BODY_HASH_MISMATCH', error: 'Broker assertion body_sha256 mismatch' };
    }
    verifiedBodyHash = actualBodyHash;
  }

  if (typeof payload.jti !== 'string' || payload.jti.trim().length < 8) {
    return { ok: false, status: 401, code: 'INVALID_JTI', error: 'Broker assertion requires valid jti' };
  }

  // Atomic jti replay guard: mandatory for all mutations, enabled by default for reads too
  const mustRecordReplay = isMutation || (opts.enforceReplayOnReads ?? true);
  if (mustRecordReplay) {
    const expiresAtIso = new Date(exp * 1000).toISOString();
    const createdAtIso = new Date(nowMs).toISOString();
    try {
      await db
        .prepare(
          `INSERT INTO wb_broker_jti_replay
            (caller_service, jti, target_slug, method, path_hash, body_sha256, expires_at, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`
        )
        .bind(
          callerService,
          payload.jti,
          opts.expectedTargetSlug,
          expectedMethod,
          expectedPathHash,
          verifiedBodyHash,
          expiresAtIso,
          createdAtIso
        )
        .run();
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return {
          ok: false,
          status: 409,
          code: 'REPLAY_DETECTED',
          error: 'Broker assertion jti replay rejected',
        };
      }
      throw err;
    }
  }

  const claims: BrokerAssertionClaims = {
    iss: callerService,
    aud: 'wb-core-broker',
    inst: payload.inst as string,
    target: payload.target as string,
    method: expectedMethod,
    path_hash: expectedPathHash,
    ...(verifiedBodyHash ? { body_sha256: verifiedBodyHash } : {}),
    iat,
    exp,
    jti: payload.jti,
  };

  return { ok: true, callerService, kid: header.kid, claims };
}

/**
 * Bounded lazy cleanup of expired replay entries (no background cron required).
 */
export async function pruneExpiredBrokerJtis(
  db: D1Database,
  nowMs: number = Date.now(),
  limit: number = 100
): Promise<number> {
  const safeLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
  const nowIso = new Date(nowMs).toISOString();
  const res = await db
    .prepare(
      `DELETE FROM wb_broker_jti_replay
       WHERE rowid IN (
         SELECT rowid FROM wb_broker_jti_replay
         WHERE expires_at <= ?1
         LIMIT ?2
       )`
    )
    .bind(nowIso, safeLimit)
    .run();
  return res.meta?.changes ?? 0;
}
