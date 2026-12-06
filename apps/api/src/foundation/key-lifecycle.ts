/**
 * Asymmetric ES256 Key Lifecycle & Rotation Manager (Core Signing Keys & Per-App Client Keys).
 *
 * Security invariants:
 * - Only key metadata and PUBLIC JWKs are stored in Core D1 (private key parameter `d` is rejected fail-closed).
 * - Private signing keys remain strictly in Cloudflare Worker Secrets at runtime.
 * - Controlled overlap rotation: pending -> active (previous active -> verify_only until retire_after) -> revoked.
 * - Emergency revocation immediately transitions a key to `revoked` (immutable by SQL trigger).
 */

import { Es256PublicJwk, validatePublicEs256Jwk } from './delegation-jwt';

export type KeyState = 'pending' | 'active' | 'verify_only' | 'revoked';

export interface CoreSigningKeyRecord {
  kid: string;
  alg: 'ES256';
  public_jwk_json: string;
  state: KeyState;
  activated_at: string | null;
  retire_after: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AppClientKeyRecord {
  id: string;
  slug: string;
  kid: string;
  alg: 'ES256';
  public_jwk_json: string;
  state: KeyState;
  activated_at: string | null;
  retire_after: string | null;
  revoked_at: string | null;
  created_at: string;
  updated_at: string;
}

const KID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$/;
const SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;

function assertValidKid(kid: string): void {
  if (!KID_RE.test(kid)) {
    throw new Error(`Invalid key identifier (kid): "${kid}"`);
  }
}

function assertValidPublicJwk(jwk: unknown): asserts jwk is Es256PublicJwk {
  if (!validatePublicEs256Jwk(jwk)) {
    throw new Error('Refusing to store invalid or private ES256 JWK in D1');
  }
}

function toIso(nowMs: number): string {
  return new Date(nowMs).toISOString();
}

export async function registerCoreSigningKey(
  db: D1Database,
  params: { kid: string; publicJwk: Es256PublicJwk; nowMs?: number }
): Promise<void> {
  assertValidKid(params.kid);
  assertValidPublicJwk(params.publicJwk);
  const nowIso = toIso(params.nowMs ?? Date.now());
  await db
    .prepare(
      `INSERT INTO wb_signing_keys (kid, alg, public_jwk_json, state, created_at, updated_at)
       VALUES (?1, 'ES256', ?2, 'pending', ?3, ?3)`
    )
    .bind(params.kid, JSON.stringify(params.publicJwk), nowIso)
    .run();
}

export async function activateCoreSigningKey(
  db: D1Database,
  params: { kid: string; overlapSeconds?: number; nowMs?: number }
): Promise<{ ok: true; retiredPreviousUntil: string } | { ok: false; error: string }> {
  assertValidKid(params.kid);
  const overlapSeconds = params.overlapSeconds ?? 300;
  if (!Number.isInteger(overlapSeconds) || overlapSeconds < 60 || overlapSeconds > 3600) {
    return { ok: false, error: 'overlapSeconds must be an integer between 60 and 3600' };
  }

  const target = (await db
    .prepare(`SELECT kid, state FROM wb_signing_keys WHERE kid = ?1 LIMIT 1`)
    .bind(params.kid)
    .first()) as { kid: string; state: KeyState } | null;

  if (!target) {
    return { ok: false, error: `Core signing key not found: ${params.kid}` };
  }
  if (target.state === 'revoked') {
    return { ok: false, error: `Cannot activate revoked key: ${params.kid}` };
  }
  if (target.state === 'active') {
    return { ok: false, error: `Key is already active: ${params.kid}` };
  }

  const nowMs = params.nowMs ?? Date.now();
  const nowIso = toIso(nowMs);
  const retireAfterIso = toIso(nowMs + overlapSeconds * 1000);

  // Move any currently active key into verify_only with bounded overlap window, then activate target
  await db.batch([
    db
      .prepare(
        `UPDATE wb_signing_keys
         SET state = 'verify_only', retire_after = ?1, updated_at = ?2
         WHERE state = 'active' AND kid != ?3`
      )
      .bind(retireAfterIso, nowIso, params.kid),
    db
      .prepare(
        `UPDATE wb_signing_keys
         SET state = 'active', activated_at = ?1, retire_after = NULL, updated_at = ?1
         WHERE kid = ?2 AND state IN ('pending', 'verify_only')`
      )
      .bind(nowIso, params.kid),
  ]);

  return { ok: true, retiredPreviousUntil: retireAfterIso };
}

export async function revokeCoreSigningKey(
  db: D1Database,
  params: { kid: string; nowMs?: number }
): Promise<{ ok: boolean; error?: string }> {
  assertValidKid(params.kid);
  const nowIso = toIso(params.nowMs ?? Date.now());
  const res = await db
    .prepare(
      `UPDATE wb_signing_keys
       SET state = 'revoked', revoked_at = COALESCE(revoked_at, ?1), updated_at = ?1
       WHERE kid = ?2`
    )
    .bind(nowIso, params.kid)
    .run();

  if (!res.meta?.changes) {
    return { ok: false, error: `Core signing key not found: ${params.kid}` };
  }
  return { ok: true };
}

export async function retireExpiredCoreVerifyKeys(
  db: D1Database,
  nowMs: number = Date.now()
): Promise<number> {
  const nowIso = toIso(nowMs);
  const res = await db
    .prepare(
      `UPDATE wb_signing_keys
       SET state = 'revoked', revoked_at = ?1, updated_at = ?1
       WHERE state = 'verify_only' AND retire_after IS NOT NULL AND retire_after <= ?1`
    )
    .bind(nowIso)
    .run();
  return res.meta?.changes ?? 0;
}

export async function resolveVerifiableCoreKey(
  db: D1Database,
  kid: string,
  nowMs: number = Date.now()
): Promise<Es256PublicJwk | null> {
  if (!KID_RE.test(kid)) return null;
  const row = (await db
    .prepare(
      `SELECT kid, public_jwk_json, state, retire_after
       FROM wb_signing_keys
       WHERE kid = ?1
       LIMIT 1`
    )
    .bind(kid)
    .first()) as Pick<CoreSigningKeyRecord, 'kid' | 'public_jwk_json' | 'state' | 'retire_after'> | null;

  if (!row) return null;
  if (row.state === 'pending' || row.state === 'revoked') return null;
  if (row.state === 'verify_only' && row.retire_after) {
    if (Date.parse(row.retire_after) <= nowMs) {
      return null;
    }
  }

  try {
    const parsed = JSON.parse(row.public_jwk_json);
    return validatePublicEs256Jwk(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface ActiveCoreSigningKey {
  kid: string;
  alg: 'ES256';
  publicJwk: Es256PublicJwk;
  activatedAt: string | null;
}

export interface CorePublicJwkEntry {
  kty: 'EC';
  crv: 'P-256';
  alg: 'ES256';
  use: 'sig';
  kid: string;
  x: string;
  y: string;
}

/**
 * Authoritative D1 read (zero isolate caching) for the currently active Core ES256 signing key.
 * Fails closed (returns null) if no active key exists, if multiple ambiguous active keys exist,
 * if an expectedKid is not active, or if stored JWK metadata is invalid/contains private material.
 */
export async function getActiveCoreSigningKey(
  db: D1Database,
  expectedKid?: string
): Promise<ActiveCoreSigningKey | null> {
  if (expectedKid !== undefined) {
    if (!KID_RE.test(expectedKid)) return null;
    const row = (await db
      .prepare(
        `SELECT kid, public_jwk_json, activated_at
         FROM wb_signing_keys
         WHERE state = 'active' AND kid = ?1
         LIMIT 1`
      )
      .bind(expectedKid)
      .first()) as Pick<CoreSigningKeyRecord, 'kid' | 'public_jwk_json' | 'activated_at'> | null;

    if (!row) return null;
    try {
      const parsed = JSON.parse(row.public_jwk_json);
      if (!validatePublicEs256Jwk(parsed)) return null;
      return {
        kid: row.kid,
        alg: 'ES256',
        publicJwk: { kty: 'EC', crv: 'P-256', x: parsed.x, y: parsed.y },
        activatedAt: row.activated_at,
      };
    } catch {
      return null;
    }
  }

  const res = await db
    .prepare(
      `SELECT kid, public_jwk_json, activated_at
       FROM wb_signing_keys
       WHERE state = 'active'
       LIMIT 2`
    )
    .all();

  const rows = (res.results ?? []) as Array<
    Pick<CoreSigningKeyRecord, 'kid' | 'public_jwk_json' | 'activated_at'>
  >;
  if (rows.length !== 1) {
    return null;
  }

  const row = rows[0];
  try {
    const parsed = JSON.parse(row.public_jwk_json);
    if (!validatePublicEs256Jwk(parsed)) return null;
    return {
      kid: row.kid,
      alg: 'ES256',
      publicJwk: { kty: 'EC', crv: 'P-256', x: parsed.x, y: parsed.y },
      activatedAt: row.activated_at,
    };
  } catch {
    return null;
  }
}

/**
 * Authoritative D1 read (zero isolate caching) returning strictly public ES256 JWK fields
 * for Core keys in `active` or unexpired `verify_only` state.
 * Never exposes `pending`, `revoked`, expired `verify_only`, or private key material (`d`).
 */
export async function listVerifiableCoreJwks(
  db: D1Database,
  nowMs: number = Date.now()
): Promise<CorePublicJwkEntry[]> {
  const res = await db
    .prepare(
      `SELECT kid, public_jwk_json, state, retire_after
       FROM wb_signing_keys
       WHERE state IN ('active', 'verify_only')
       ORDER BY CASE state WHEN 'active' THEN 0 ELSE 1 END, activated_at DESC`
    )
    .all();

  const rows = (res.results ?? []) as Array<
    Pick<CoreSigningKeyRecord, 'kid' | 'public_jwk_json' | 'state' | 'retire_after'>
  >;

  const keys: CorePublicJwkEntry[] = [];
  for (const row of rows) {
    if (!KID_RE.test(row.kid)) continue;
    if (row.state === 'verify_only') {
      if (!row.retire_after) continue;
      const retireMs = Date.parse(row.retire_after);
      if (!Number.isFinite(retireMs) || retireMs <= nowMs) {
        continue;
      }
    } else if (row.state !== 'active') {
      continue;
    }

    try {
      const parsed = JSON.parse(row.public_jwk_json);
      if (!validatePublicEs256Jwk(parsed)) continue;
      keys.push({
        kty: 'EC',
        crv: 'P-256',
        alg: 'ES256',
        use: 'sig',
        kid: row.kid,
        x: parsed.x,
        y: parsed.y,
      });
    } catch {
      continue;
    }
  }

  return keys;
}

export async function registerAppClientKey(
  db: D1Database,
  params: { id?: string; slug: string; kid: string; publicJwk: Es256PublicJwk; nowMs?: number }
): Promise<string> {
  if (!SLUG_RE.test(params.slug)) {
    throw new Error(`Invalid app slug: "${params.slug}"`);
  }
  assertValidKid(params.kid);
  assertValidPublicJwk(params.publicJwk);
  const id = params.id?.trim() || crypto.randomUUID();
  const nowIso = toIso(params.nowMs ?? Date.now());
  await db
    .prepare(
      `INSERT INTO wb_app_client_keys (id, slug, kid, alg, public_jwk_json, state, created_at, updated_at)
       VALUES (?1, ?2, ?3, 'ES256', ?4, 'pending', ?5, ?5)`
    )
    .bind(id, params.slug, params.kid, JSON.stringify(params.publicJwk), nowIso)
    .run();
  return id;
}

export async function activateAppClientKey(
  db: D1Database,
  params: { slug: string; kid: string; overlapSeconds?: number; nowMs?: number }
): Promise<{ ok: true; retiredPreviousUntil: string } | { ok: false; error: string }> {
  if (!SLUG_RE.test(params.slug)) {
    return { ok: false, error: `Invalid app slug: ${params.slug}` };
  }
  assertValidKid(params.kid);
  const overlapSeconds = params.overlapSeconds ?? 120;
  if (!Number.isInteger(overlapSeconds) || overlapSeconds < 30 || overlapSeconds > 3600) {
    return { ok: false, error: 'overlapSeconds must be an integer between 30 and 3600' };
  }

  const target = (await db
    .prepare(`SELECT id, state FROM wb_app_client_keys WHERE slug = ?1 AND kid = ?2 LIMIT 1`)
    .bind(params.slug, params.kid)
    .first()) as { id: string; state: KeyState } | null;

  if (!target) {
    return { ok: false, error: `App client key not found: ${params.slug}/${params.kid}` };
  }
  if (target.state === 'revoked') {
    return { ok: false, error: `Cannot activate revoked app client key: ${params.slug}/${params.kid}` };
  }

  const nowMs = params.nowMs ?? Date.now();
  const nowIso = toIso(nowMs);
  const retireAfterIso = toIso(nowMs + overlapSeconds * 1000);

  await db.batch([
    db
      .prepare(
        `UPDATE wb_app_client_keys
         SET state = 'verify_only', retire_after = ?1, updated_at = ?2
         WHERE slug = ?3 AND state = 'active' AND kid != ?4`
      )
      .bind(retireAfterIso, nowIso, params.slug, params.kid),
    db
      .prepare(
        `UPDATE wb_app_client_keys
         SET state = 'active', activated_at = ?1, retire_after = NULL, updated_at = ?1
         WHERE slug = ?2 AND kid = ?3 AND state IN ('pending', 'verify_only')`
      )
      .bind(nowIso, params.slug, params.kid),
  ]);

  return { ok: true, retiredPreviousUntil: retireAfterIso };
}

export async function revokeAppClientKey(
  db: D1Database,
  params: { slug: string; kid: string; nowMs?: number }
): Promise<{ ok: boolean; error?: string }> {
  if (!SLUG_RE.test(params.slug)) {
    return { ok: false, error: `Invalid app slug: ${params.slug}` };
  }
  assertValidKid(params.kid);
  const nowIso = toIso(params.nowMs ?? Date.now());
  const res = await db
    .prepare(
      `UPDATE wb_app_client_keys
       SET state = 'revoked', revoked_at = COALESCE(revoked_at, ?1), updated_at = ?1
       WHERE slug = ?2 AND kid = ?3`
    )
    .bind(nowIso, params.slug, params.kid)
    .run();

  if (!res.meta?.changes) {
    return { ok: false, error: `App client key not found: ${params.slug}/${params.kid}` };
  }
  return { ok: true };
}

export async function resolveVerifiableAppClientKey(
  db: D1Database,
  slug: string,
  kid: string,
  nowMs: number = Date.now()
): Promise<Es256PublicJwk | null> {
  if (!SLUG_RE.test(slug) || !KID_RE.test(kid)) return null;
  const row = (await db
    .prepare(
      `SELECT public_jwk_json, state, retire_after
       FROM wb_app_client_keys
       WHERE slug = ?1 AND kid = ?2
       LIMIT 1`
    )
    .bind(slug, kid)
    .first()) as Pick<AppClientKeyRecord, 'public_jwk_json' | 'state' | 'retire_after'> | null;

  if (!row) return null;
  if (row.state === 'pending' || row.state === 'revoked') return null;
  if (row.state === 'verify_only' && row.retire_after) {
    if (Date.parse(row.retire_after) <= nowMs) {
      return null;
    }
  }

  try {
    const parsed = JSON.parse(row.public_jwk_json);
    return validatePublicEs256Jwk(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
