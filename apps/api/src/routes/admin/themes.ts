/**
 * Minimal Theme Manager Inventory & Controlled Activation Routes (WP-P2-02C Batch C).
 *
 * Mounted at `/v1/admin/themes` — strictly 5 minimal inventory operations ONLY:
 * - GET  /v1/admin/themes                   (apps:view)   — List theme inventory (bounded pagination & filters)
 * - GET  /v1/admin/themes/:slug             (apps:view)   — Get single theme record by canonical slug
 * - POST /v1/admin/themes                   (apps:manage) — Register new theme strictly in `inactive` state
 * - POST /v1/admin/themes/:slug/activate    (apps:manage) — Atomically activate theme for canonical domain/default slot
 * - POST /v1/admin/themes/:slug/deactivate  (apps:manage) — Non-destructively deactivate theme (data retained)
 *
 * Security & Architecture invariants:
 * - Fail-closed authentication (`authMiddleware`) + deny-by-default least-privilege RBAC (`apps:view` / `apps:manage`);
 *   zero anonymous access, zero new permissions, zero auth middleware edits.
 * - Reuses shared pre-parser `createBodyLimitMiddleware` (`16 KiB`, JSON depth `<= 6`) verbatim.
 * - Strictly validates canonical slug, canonical mapped_domain (or explicit NULL default slot), SemVer 2.0.0 version,
 *   canonical framework identifier, and opaque deploymentRef (rejecting URLs, userinfo, credentials, secrets, unknown keys).
 * - Reuses existing Layer 2A `verifySignedReleaseDescriptor` (`schemaVersion: "1.0.0"` OFFICIAL) unchanged when
 *   `releaseDescriptorJwt` is supplied, resolving publisher public keys strictly from server-trusted configuration
 *   (NEVER from caller payloads or Core's own `wb_signing_keys`).
 * - Caller-supplied `deploymentRef` and `mappedDomain` are inventory metadata ONLY (`deploymentVerification: 'NOT_VERIFIED'`,
 *   `liveRoutingChanged: false`); zero arbitrary fetch, deploy, DNS routing, or Cloudflare provisioning calls.
 * - Atomic activation/deactivation uses CAS-guarded writes + D1 `db.batch()` + DB-level `uq_wb_themes_active_slot`
 *   partial unique index (migration 0019) + fail-closed preflight & post-write verification without destructive cleanup.
 * - Records mutations via existing `logAuditAction` (`wb_audit_logs`) with sanitized metadata (zero raw credentials/JWTs).
 */

import { Hono } from 'hono';
import { Env } from '../../bindings';
import { authMiddleware } from '../../middlewares/auth';
import { checkPermission } from '../../middlewares/rbac';
import { createBodyLimitMiddleware } from '../../middlewares/body-limit';
import {
  Es256PublicJwk,
  validatePublicEs256Jwk,
} from '../../foundation/delegation-jwt';
import {
  RESERVED_APP_SLUGS,
  ReleaseDescriptorPayload,
  verifySignedReleaseDescriptor,
} from '../../foundation/manifest-validator';
import { logAuditAction } from '../../utils/auditLogger';

export const THEME_MAX_JSON_BYTES = 16 * 1024; // 16 KiB
export const THEME_MAX_JSON_DEPTH = 6;
export const THEME_MAX_LIST_LIMIT = 100;
export const THEME_DEFAULT_LIST_LIMIT = 50;
export const THEME_MAX_DESCRIPTOR_JWT_LENGTH = 8192;

const THEME_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const THEME_FRAMEWORK_RE = /^[a-z][a-z0-9._-]{0,31}$/;
const THEME_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const DNS_HOSTNAME_RE =
  /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const DEPLOYMENT_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/;
const FORBIDDEN_CREDENTIAL_PATTERN_RE =
  /(?:^|[\s:/._-])(?:wb_sk_|eyJ[A-Za-z0-9_-]{8,}|[g]hp_|[g]ithub_pat_|[s]k-[A-Za-z0-9]{16,}|[A]KIA[0-9A-Z]{16}|[A]Iza[0-9A-Za-z_-]{20,}|bearer\s+)|(?:token|secret|password|passwd|apikey|api_key|authorization)\s*=|-----BEGIN\s+[A-Z ]*PRIVATE KEY-----/i;
const KID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$/;

const ALLOWED_REGISTER_KEYS = new Set([
  'slug',
  'name',
  'framework',
  'version',
  'mappedDomain',
  'deploymentRef',
  'releaseDescriptorJwt',
]);

const ALLOWED_ACTIVATE_KEYS = new Set([
  'expectedVersion',
  'expectedUpdatedAt',
  'releaseDescriptorJwt',
]);

const ALLOWED_DEACTIVATE_KEYS = new Set([
  'expectedVersion',
  'expectedUpdatedAt',
]);

export interface ThemesRuntimeBindings extends Env {
  RELEASE_PUBLISHER_JWKS_JSON?: string;
}

export interface CreateThemesAppOptions {
  resolvePublisherKey?: (kid: string) => Promise<Es256PublicJwk | null>;
  nowMs?: () => number;
}

export interface ThemeDbRow {
  slug: string;
  name: string;
  framework: string;
  version: string;
  mapped_domain: string | null;
  deployment_ref: string | null;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface ThemeInventoryDto {
  slug: string;
  name: string;
  framework: string;
  version: string;
  mappedDomain: string | null;
  slot: 'default' | 'domain';
  deploymentRef: string | null;
  deploymentVerification: 'NOT_VERIFIED';
  status: 'active' | 'inactive';
  createdAt: string;
  updatedAt: string;
}

export type DescriptorVerificationSummary =
  | {
      verified: true;
      status: 'VERIFIED';
      releaseId: string;
      kid: string;
      publisher: string;
      bundleSha256: string;
    }
  | {
      verified: false;
      status: 'NOT_PROVIDED';
    };

function secureJsonResponse(
  status: 200 | 201 | 400 | 401 | 403 | 404 | 409 | 413 | 415 | 499 | 500 | 504,
  body: Record<string, unknown>
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      Pragma: 'no-cache',
      Vary: 'Authorization',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    },
  });
}

function themeErrorResponse(
  status: 400 | 401 | 403 | 404 | 409 | 415 | 500,
  code: string,
  message: string
): Response {
  return secureJsonResponse(status, {
    success: false,
    error_code: code,
    error: message,
    message,
  });
}

function isSqliteConstraintError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /SQLITE_CONSTRAINT|UNIQUE constraint failed|PRIMARY KEY constraint failed|CHECK constraint failed|ERR_WB_THEMES_NONCANONICAL_ROW/i.test(
    msg
  );
}

function isNonCanonicalTriggerError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /ERR_WB_THEMES_NONCANONICAL_ROW/i.test(msg);
}

export function validateCanonicalThemeSlug(
  raw: unknown
): { ok: true; slug: string } | { ok: false; code: string; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'INVALID_THEME_SLUG', error: 'Theme slug must be a string' };
  }
  if (raw !== raw.trim().toLowerCase() || !THEME_SLUG_RE.test(raw)) {
    return {
      ok: false,
      code: 'INVALID_THEME_SLUG',
      error: 'Theme slug must be canonical lowercase (2-32 chars: ^[a-z][a-z0-9-]{1,31}$)',
    };
  }
  if (RESERVED_APP_SLUGS.has(raw)) {
    return {
      ok: false,
      code: 'RESERVED_THEME_SLUG',
      error: 'Theme slug is reserved for platform use',
    };
  }
  return { ok: true, slug: raw };
}

export function validateCanonicalThemeDomain(
  raw: unknown
):
  | { ok: true; mappedDomain: string | null; slotKey: string }
  | { ok: false; code: string; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, mappedDomain: null, slotKey: '' };
  }
  if (typeof raw !== 'string') {
    return {
      ok: false,
      code: 'INVALID_MAPPED_DOMAIN',
      error: 'mappedDomain must be a canonical DNS hostname string or null for the default slot',
    };
  }
  if (
    raw.length === 0 ||
    raw !== raw.trim().toLowerCase() ||
    CONTROL_CHAR_RE.test(raw) ||
    raw.includes('://') ||
    raw.includes('/') ||
    raw.includes(':') ||
    raw.includes('@') ||
    raw.includes('*') ||
    raw.includes('?') ||
    raw.includes('#') ||
    raw.endsWith('.') ||
    raw.startsWith('.')
  ) {
    return {
      ok: false,
      code: 'INVALID_MAPPED_DOMAIN',
      error:
        'mappedDomain must be a canonical lowercase bare DNS hostname (no whitespace, scheme, port, path, wildcards, or trailing dot), or null for default slot',
    };
  }
  if (raw === 'localhost' || raw.endsWith('.localhost') || IPV4_RE.test(raw)) {
    return {
      ok: false,
      code: 'INVALID_MAPPED_DOMAIN',
      error: 'mappedDomain must not be localhost or an IP address',
    };
  }
  if (raw.endsWith('.workers.dev') || raw.endsWith('.pages.dev')) {
    return {
      ok: false,
      code: 'INVALID_MAPPED_DOMAIN',
      error: 'mappedDomain must be a canonical custom domain, never workers.dev or pages.dev',
    };
  }
  if (!DNS_HOSTNAME_RE.test(raw)) {
    return {
      ok: false,
      code: 'INVALID_MAPPED_DOMAIN',
      error: 'mappedDomain is not a valid canonical DNS hostname',
    };
  }
  return { ok: true, mappedDomain: raw, slotKey: raw };
}

export function validateThemeName(
  raw: unknown
): { ok: true; name: string } | { ok: false; code: string; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'INVALID_THEME_NAME', error: 'Theme name must be a string' };
  }
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 100 || CONTROL_CHAR_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'INVALID_THEME_NAME',
      error: 'Theme name must be 1-100 printable characters without control characters',
    };
  }
  if (FORBIDDEN_CREDENTIAL_PATTERN_RE.test(trimmed)) {
    return {
      ok: false,
      code: 'CREDENTIAL_LIKE_INPUT_REJECTED',
      error: 'Theme name must not contain credentials or private key material',
    };
  }
  return { ok: true, name: trimmed };
}

export function validateThemeFramework(
  raw: unknown
): { ok: true; framework: string } | { ok: false; code: string; error: string } {
  if (typeof raw !== 'string' || raw !== raw.trim().toLowerCase() || !THEME_FRAMEWORK_RE.test(raw)) {
    return {
      ok: false,
      code: 'INVALID_THEME_FRAMEWORK',
      error: 'framework must be a canonical lowercase identifier (1-32 chars: ^[a-z][a-z0-9._-]{0,31}$)',
    };
  }
  return { ok: true, framework: raw };
}

export function validateThemeVersion(
  raw: unknown
): { ok: true; version: string } | { ok: false; code: string; error: string } {
  if (typeof raw !== 'string' || raw.length > 64 || !THEME_SEMVER_RE.test(raw)) {
    return {
      ok: false,
      code: 'INVALID_THEME_VERSION',
      error: 'version must be a valid SemVer 2.0.0 string (max 64 chars)',
    };
  }
  return { ok: true, version: raw };
}

export function validateThemeDeploymentRef(
  raw: unknown
): { ok: true; deploymentRef: string | null } | { ok: false; code: string; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, deploymentRef: null };
  }
  if (typeof raw !== 'string') {
    return {
      ok: false,
      code: 'INVALID_DEPLOYMENT_REF',
      error: 'deploymentRef must be an opaque string reference or null',
    };
  }
  if (
    raw.length < 1 ||
    raw.length > 160 ||
    CONTROL_CHAR_RE.test(raw) ||
    raw.includes('://') ||
    raw.includes('//') ||
    raw.includes('..') ||
    raw.includes('@') ||
    raw.includes('?') ||
    raw.includes('#') ||
    !DEPLOYMENT_REF_RE.test(raw)
  ) {
    return {
      ok: false,
      code: 'INVALID_DEPLOYMENT_REF',
      error:
        'deploymentRef must be a bounded opaque identifier (1-160 chars: a-zA-Z0-9._:/-; no URLs, userinfo, query/fragment, or traversal)',
    };
  }
  if (FORBIDDEN_CREDENTIAL_PATTERN_RE.test(raw)) {
    return {
      ok: false,
      code: 'CREDENTIAL_LIKE_INPUT_REJECTED',
      error: 'deploymentRef must not contain raw tokens, secrets, or credentials',
    };
  }
  return { ok: true, deploymentRef: raw };
}

/**
 * Parse server-trusted Layer 2A Release Publisher public JWKs from environment config.
 * Supports either `{ keys: [{ kid, kty, crv, x, y }] }` (JWKS) or `{ [kid]: { kty, crv, x, y } }`.
 * Strictly rejects any JWK containing private key parameter `d` (fail-closed).
 */
export function resolvePublisherKeyFromEnvJson(
  rawJson: string | undefined,
  kid: string
): Es256PublicJwk | null {
  if (!rawJson || !rawJson.trim() || !KID_RE.test(kid)) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const rec = parsed as Record<string, unknown>;
  let candidate: unknown = null;

  if (Array.isArray(rec.keys)) {
    for (const item of rec.keys) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const jwkObj = item as Record<string, unknown>;
        if (jwkObj.kid === kid) {
          candidate = jwkObj;
          break;
        }
      }
    }
  } else if (Object.prototype.hasOwnProperty.call(rec, kid)) {
    candidate = rec[kid];
  }

  if (!validatePublicEs256Jwk(candidate)) {
    return null;
  }
  return {
    kty: 'EC',
    crv: 'P-256',
    x: candidate.x,
    y: candidate.y,
  };
}

function isRowCanonical(row: ThemeDbRow): boolean {
  const slugCheck = validateCanonicalThemeSlug(row.slug);
  if (!slugCheck.ok) return false;
  const domCheck = validateCanonicalThemeDomain(row.mapped_domain);
  if (!domCheck.ok) return false;
  if (row.status !== 'active' && row.status !== 'inactive') return false;
  return true;
}

function toThemeDto(row: ThemeDbRow): ThemeInventoryDto {
  const status: 'active' | 'inactive' = row.status === 'active' ? 'active' : 'inactive';
  return {
    slug: row.slug,
    name: row.name,
    framework: row.framework,
    version: row.version,
    mappedDomain: row.mapped_domain,
    slot: row.mapped_domain === null ? 'default' : 'domain',
    deploymentRef: row.deployment_ref,
    deploymentVerification: 'NOT_VERIFIED',
    status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function nextMonotonicIsoTimestamp(nowMs: number, priorIsos: ReadonlyArray<string | null | undefined>): string {
  let targetMs = nowMs;
  for (const iso of priorIsos) {
    if (!iso) continue;
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed) && parsed >= targetMs) {
      targetMs = parsed + 1;
    }
  }
  return new Date(targetMs).toISOString();
}

function validateAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>
): { ok: true } | { ok: false; unexpectedKey: string } {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return { ok: false, unexpectedKey: key };
    }
  }
  return { ok: true };
}

function hasJsonContentType(contentTypeHeader: string | undefined): boolean {
  if (!contentTypeHeader) return false;
  const mediaType = contentTypeHeader.split(';')[0]?.trim().toLowerCase() ?? '';
  return mediaType === 'application/json';
}

async function parseOptionalJsonObjectBody(
  raw: Request,
  requireJsonContentTypeWhenNonEmpty: boolean = true
): Promise<
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; status: 400 | 415; code: string; error: string }
> {
  const text = await raw.text();
  if (!text.trim()) {
    return { ok: true, body: {} };
  }
  if (requireJsonContentTypeWhenNonEmpty && !hasJsonContentType(raw.headers.get('content-type') ?? undefined)) {
    return {
      ok: false,
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      error: 'Content-Type must be application/json when sending a request body',
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, code: 'INVALID_JSON_BODY', error: 'Malformed JSON request body' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, status: 400, code: 'VALIDATION_ERROR', error: 'Request body must be a JSON object' };
  }
  return { ok: true, body: parsed as Record<string, unknown> };
}

async function verifyOptionalThemeReleaseDescriptor(params: {
  rawDescriptorJwt: unknown;
  expectedSlug: string;
  expectedVersion: string;
  resolvePublisherKey: (kid: string) => Promise<Es256PublicJwk | null>;
}): Promise<
  | { ok: true; summary: DescriptorVerificationSummary }
  | { ok: false; status: 400 | 403; code: string; error: string }
> {
  if (params.rawDescriptorJwt === undefined) {
    return { ok: true, summary: { verified: false, status: 'NOT_PROVIDED' } };
  }
  if (
    typeof params.rawDescriptorJwt !== 'string' ||
    !params.rawDescriptorJwt.trim() ||
    params.rawDescriptorJwt.length > THEME_MAX_DESCRIPTOR_JWT_LENGTH
  ) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RELEASE_DESCRIPTOR',
      error: 'releaseDescriptorJwt must be a non-empty bounded JWT string when provided',
    };
  }

  const verRes = await verifySignedReleaseDescriptor({
    descriptorJwt: params.rawDescriptorJwt.trim(),
    resolvePublisherKey: params.resolvePublisherKey,
  });
  if (!verRes.ok) {
    const fail = verRes as { ok: false; code: string; error: string };
    const status: 400 | 403 =
      fail.code === 'UNTRUSTED_PUBLISHER_KEY' || fail.code === 'INVALID_DESCRIPTOR_SIGNATURE'
        ? 403
        : 400;
    return {
      ok: false,
      status,
      code: fail.code,
      error: 'Signed theme release descriptor verification failed',
    };
  }

  const verified = verRes as { ok: true; kid: string; descriptor: ReleaseDescriptorPayload };
  if (verified.descriptor.artifactType !== 'theme') {
    return {
      ok: false,
      status: 400,
      code: 'NOT_A_THEME_DESCRIPTOR',
      error: 'Signed release descriptor artifactType must strictly equal "theme"',
    };
  }
  if (verified.descriptor.slug !== params.expectedSlug) {
    return {
      ok: false,
      status: 400,
      code: 'DESCRIPTOR_SLUG_MISMATCH',
      error: 'Signed release descriptor slug does not match theme slug',
    };
  }
  if (verified.descriptor.version !== params.expectedVersion) {
    return {
      ok: false,
      status: 400,
      code: 'DESCRIPTOR_VERSION_MISMATCH',
      error: 'Signed release descriptor version does not match theme version',
    };
  }

  return {
    ok: true,
    summary: {
      verified: true,
      status: 'VERIFIED',
      releaseId: verified.descriptor.releaseId,
      kid: verified.kid,
      publisher: verified.descriptor.publisher,
      bundleSha256: verified.descriptor.bundleSha256,
    },
  };
}

const registerBodyLimit = createBodyLimitMiddleware({
  maxBytes: THEME_MAX_JSON_BYTES,
  mode: 'json',
  maxJsonDepth: THEME_MAX_JSON_DEPTH,
  requireNonEmptyJson: true,
});

const lifecycleBodyLimit = createBodyLimitMiddleware({
  maxBytes: THEME_MAX_JSON_BYTES,
  mode: 'json',
  maxJsonDepth: THEME_MAX_JSON_DEPTH,
  requireNonEmptyJson: false,
});

export function createThemesApp(options: CreateThemesAppOptions = {}) {
  const themesApp = new Hono<{ Bindings: ThemesRuntimeBindings }>();
  const nowMs = options.nowMs ?? (() => Date.now());

  const getPublisherKeyResolver = (env: ThemesRuntimeBindings | undefined) => {
    if (options.resolvePublisherKey) {
      return options.resolvePublisherKey;
    }
    const rawJwks = env?.RELEASE_PUBLISHER_JWKS_JSON;
    return async (kid: string): Promise<Es256PublicJwk | null> =>
      resolvePublisherKeyFromEnvJson(rawJwks, kid);
  };

  // All routes require fail-closed Core auth (JWT session or active scoped API key); zero anonymous access
  themesApp.use('*', authMiddleware);

  // ============================================================
  // 1. GET /v1/admin/themes — List registered themes (apps:view)
  // ============================================================
  themesApp.get('/', checkPermission('apps:view'), async (c) => {
    if (!c.env?.DB) {
      return themeErrorResponse(500, 'STORAGE_UNAVAILABLE', 'Theme inventory storage unavailable');
    }

    const rawStatus = c.req.query('status');
    let statusFilter: 'active' | 'inactive' | null = null;
    if (rawStatus !== undefined && rawStatus !== '') {
      if (rawStatus !== 'active' && rawStatus !== 'inactive') {
        return themeErrorResponse(400, 'VALIDATION_ERROR', 'status filter must be "active" or "inactive"');
      }
      statusFilter = rawStatus;
    }

    const rawSlot = c.req.query('slot');
    const rawDomain = c.req.query('domain');
    if (rawSlot !== undefined && rawSlot !== '' && rawDomain !== undefined && rawDomain !== '') {
      return themeErrorResponse(400, 'VALIDATION_ERROR', 'Specify either slot=default or domain, not both');
    }

    let filterDefaultSlot = false;
    let domainFilter: string | null = null;
    if (rawSlot !== undefined && rawSlot !== '') {
      if (rawSlot !== 'default') {
        return themeErrorResponse(400, 'VALIDATION_ERROR', 'slot filter only supports "default"');
      }
      filterDefaultSlot = true;
    } else if (rawDomain !== undefined && rawDomain !== '') {
      const domCheck = validateCanonicalThemeDomain(rawDomain);
      if (!domCheck.ok) {
        return themeErrorResponse(400, (domCheck as { ok: false; code: string }).code, 'Invalid domain query filter');
      }
      domainFilter = domCheck.mappedDomain;
    }

    const rawPage = c.req.query('page');
    const rawLimit = c.req.query('limit');
    let page = 1;
    let limit = THEME_DEFAULT_LIST_LIMIT;

    if (rawPage !== undefined && rawPage !== '') {
      if (!/^\d{1,5}$/.test(rawPage)) {
        return themeErrorResponse(400, 'VALIDATION_ERROR', 'page must be a positive integer');
      }
      page = Math.max(1, Math.min(10000, Number.parseInt(rawPage, 10)));
    }
    if (rawLimit !== undefined && rawLimit !== '') {
      if (!/^\d{1,3}$/.test(rawLimit)) {
        return themeErrorResponse(400, 'VALIDATION_ERROR', `limit must be an integer between 1 and ${THEME_MAX_LIST_LIMIT}`);
      }
      const parsedLimit = Number.parseInt(rawLimit, 10);
      if (parsedLimit < 1 || parsedLimit > THEME_MAX_LIST_LIMIT) {
        return themeErrorResponse(400, 'VALIDATION_ERROR', `limit must be between 1 and ${THEME_MAX_LIST_LIMIT}`);
      }
      limit = parsedLimit;
    }

    const whereClauses: string[] = [];
    const bindings: unknown[] = [];
    if (statusFilter !== null) {
      bindings.push(statusFilter);
      whereClauses.push(`status = ?${bindings.length}`);
    }
    if (filterDefaultSlot) {
      whereClauses.push(`mapped_domain IS NULL`);
    } else if (domainFilter !== null) {
      bindings.push(domainFilter);
      whereClauses.push(`mapped_domain = ?${bindings.length}`);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const offset = (page - 1) * limit;

    try {
      const countRow = (await c.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM wb_themes ${whereSql}`)
        .bind(...bindings)
        .first()) as { cnt: number } | null;
      const total = Number(countRow?.cnt ?? 0);

      const listRes = await c.env.DB.prepare(
        `SELECT slug, name, framework, version, mapped_domain, deployment_ref, status, created_at, updated_at
         FROM wb_themes
         ${whereSql}
         ORDER BY created_at DESC, slug ASC
         LIMIT ?${bindings.length + 1} OFFSET ?${bindings.length + 2}`
      )
        .bind(...bindings, limit, offset)
        .all();

      const rows = (listRes.results ?? []) as unknown as ThemeDbRow[];
      const data = rows.map(toThemeDto);

      return secureJsonResponse(200, {
        success: true,
        data,
        pagination: {
          page,
          limit,
          total,
        },
        deploymentVerification: 'NOT_VERIFIED',
        liveRoutingManaged: false,
      });
    } catch {
      return themeErrorResponse(500, 'THEME_LIST_FAILED', 'Failed to list theme inventory');
    }
  });

  // ============================================================
  // 2. GET /v1/admin/themes/:slug — Get theme details (apps:view)
  // ============================================================
  themesApp.get('/:slug', checkPermission('apps:view'), async (c) => {
    if (!c.env?.DB) {
      return themeErrorResponse(500, 'STORAGE_UNAVAILABLE', 'Theme inventory storage unavailable');
    }

    const slugCheck = validateCanonicalThemeSlug(c.req.param('slug') ?? '');
    if (!slugCheck.ok) {
      const fail = slugCheck as { ok: false; code: string; error: string };
      return themeErrorResponse(400, fail.code, fail.error);
    }

    try {
      const row = (await c.env.DB.prepare(
        `SELECT slug, name, framework, version, mapped_domain, deployment_ref, status, created_at, updated_at
         FROM wb_themes
         WHERE slug = ?1
         LIMIT 1`
      )
        .bind(slugCheck.slug)
        .first()) as ThemeDbRow | null;

      if (!row) {
        return themeErrorResponse(404, 'THEME_NOT_FOUND', 'Theme not found');
      }

      return secureJsonResponse(200, {
        success: true,
        data: toThemeDto(row),
        deploymentVerification: 'NOT_VERIFIED',
        liveRoutingManaged: false,
      });
    } catch {
      return themeErrorResponse(500, 'THEME_READ_FAILED', 'Failed to load theme record');
    }
  });

  // ============================================================
  // 3. POST /v1/admin/themes — Register inactive theme (apps:manage)
  // ============================================================
  themesApp.post('/', checkPermission('apps:manage'), registerBodyLimit, async (c) => {
    if (!c.env?.DB) {
      return themeErrorResponse(500, 'STORAGE_UNAVAILABLE', 'Theme inventory storage unavailable');
    }

    if (!hasJsonContentType(c.req.header('content-type'))) {
      return themeErrorResponse(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
    }

    const parsedBody = await parseOptionalJsonObjectBody(c.req.raw, true);
    if (!parsedBody.ok) {
      const fail = parsedBody as { ok: false; status: 400 | 415; code: string; error: string };
      return themeErrorResponse(fail.status, fail.code, fail.error);
    }
    const body = parsedBody.body;

    const keyCheck = validateAllowedKeys(body, ALLOWED_REGISTER_KEYS);
    if (!keyCheck.ok) {
      return themeErrorResponse(
        400,
        'VALIDATION_ERROR',
        'Request contains unsupported or forbidden field'
      );
    }

    const slugCheck = validateCanonicalThemeSlug(body.slug);
    if (!slugCheck.ok) {
      const fail = slugCheck as { ok: false; code: string; error: string };
      return themeErrorResponse(400, fail.code, fail.error);
    }

    const nameCheck = validateThemeName(body.name);
    if (!nameCheck.ok) {
      const fail = nameCheck as { ok: false; code: string; error: string };
      return themeErrorResponse(400, fail.code, fail.error);
    }

    const fwCheck = validateThemeFramework(body.framework);
    if (!fwCheck.ok) {
      const fail = fwCheck as { ok: false; code: string; error: string };
      return themeErrorResponse(400, fail.code, fail.error);
    }

    const verCheck = validateThemeVersion(body.version);
    if (!verCheck.ok) {
      const fail = verCheck as { ok: false; code: string; error: string };
      return themeErrorResponse(400, fail.code, fail.error);
    }

    const domCheck = validateCanonicalThemeDomain(body.mappedDomain);
    if (!domCheck.ok) {
      const fail = domCheck as { ok: false; code: string; error: string };
      return themeErrorResponse(400, fail.code, fail.error);
    }

    const refCheck = validateThemeDeploymentRef(body.deploymentRef);
    if (!refCheck.ok) {
      const fail = refCheck as { ok: false; code: string; error: string };
      return themeErrorResponse(400, fail.code, fail.error);
    }

    // Verify optional signed Layer 2A Release Descriptor against server-trusted publisher keys ONLY
    const descCheck = await verifyOptionalThemeReleaseDescriptor({
      rawDescriptorJwt: body.releaseDescriptorJwt,
      expectedSlug: slugCheck.slug,
      expectedVersion: verCheck.version,
      resolvePublisherKey: getPublisherKeyResolver(c.env),
    });
    if (!descCheck.ok) {
      const fail = descCheck as { ok: false; status: 400 | 403; code: string; error: string };
      return themeErrorResponse(fail.status, fail.code, fail.error);
    }

    const nowIso = new Date(nowMs()).toISOString();

    try {
      await c.env.DB.prepare(
        `INSERT INTO wb_themes
          (slug, name, framework, version, mapped_domain, deployment_ref, status, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'inactive', ?7, ?7)`
      )
        .bind(
          slugCheck.slug,
          nameCheck.name,
          fwCheck.framework,
          verCheck.version,
          domCheck.mappedDomain,
          refCheck.deploymentRef,
          nowIso
        )
        .run();
    } catch (err: unknown) {
      if (isNonCanonicalTriggerError(err)) {
        return themeErrorResponse(400, 'NONCANONICAL_THEME_INPUT', 'Theme slug or mappedDomain failed canonical DB guard');
      }
      if (isSqliteConstraintError(err)) {
        return themeErrorResponse(409, 'THEME_ALREADY_EXISTS', 'A theme with this slug is already registered');
      }
      return themeErrorResponse(500, 'THEME_REGISTER_FAILED', 'Failed to register theme');
    }

    const createdRow = (await c.env.DB.prepare(
      `SELECT slug, name, framework, version, mapped_domain, deployment_ref, status, created_at, updated_at
       FROM wb_themes
       WHERE slug = ?1
       LIMIT 1`
    )
      .bind(slugCheck.slug)
      .first()) as ThemeDbRow | null;

    if (!createdRow) {
      return themeErrorResponse(500, 'THEME_REGISTER_FAILED', 'Failed to confirm registered theme');
    }

    const caller = c.get('user');
    await logAuditAction(c, {
      userId: caller?.authType === 'api_key' ? undefined : caller?.sub,
      action: 'theme.registered',
      resourceType: 'theme',
      resourceId: createdRow.slug,
      resourceTitle: createdRow.name,
      changes: {
        actorType: caller?.authType === 'api_key' ? 'api_key' : 'user',
        actorId: caller?.sub ?? null,
        slug: createdRow.slug,
        version: createdRow.version,
        framework: createdRow.framework,
        mappedDomain: createdRow.mapped_domain,
        slot: createdRow.mapped_domain === null ? 'default' : 'domain',
        status: createdRow.status,
        descriptorVerified: descCheck.summary.verified,
        descriptorReleaseId: descCheck.summary.verified ? descCheck.summary.releaseId : null,
        descriptorKid: descCheck.summary.verified ? descCheck.summary.kid : null,
        deploymentVerification: 'NOT_VERIFIED',
      },
    });

    return secureJsonResponse(201, {
      success: true,
      data: toThemeDto(createdRow),
      descriptorVerification: descCheck.summary,
      deploymentVerification: 'NOT_VERIFIED',
      liveRoutingChanged: false,
    });
  });

  // ============================================================
  // 4. POST /v1/admin/themes/:slug/activate — Atomic guarded activation (apps:manage)
  // ============================================================
  themesApp.post('/:slug/activate', checkPermission('apps:manage'), lifecycleBodyLimit, async (c) => {
    if (!c.env?.DB) {
      return themeErrorResponse(500, 'STORAGE_UNAVAILABLE', 'Theme inventory storage unavailable');
    }

    const slugCheck = validateCanonicalThemeSlug(c.req.param('slug') ?? '');
    if (!slugCheck.ok) {
      const fail = slugCheck as { ok: false; code: string; error: string };
      return themeErrorResponse(400, fail.code, fail.error);
    }

    const parsedBody = await parseOptionalJsonObjectBody(c.req.raw, true);
    if (!parsedBody.ok) {
      const fail = parsedBody as { ok: false; status: 400 | 415; code: string; error: string };
      return themeErrorResponse(fail.status, fail.code, fail.error);
    }
    const body = parsedBody.body;

    const keyCheck = validateAllowedKeys(body, ALLOWED_ACTIVATE_KEYS);
    if (!keyCheck.ok) {
      return themeErrorResponse(400, 'VALIDATION_ERROR', 'Request contains unsupported or forbidden field');
    }

    let expectedVersion: string | undefined;
    if (body.expectedVersion !== undefined) {
      const evCheck = validateThemeVersion(body.expectedVersion);
      if (!evCheck.ok) {
        return themeErrorResponse(400, 'INVALID_THEME_VERSION', 'expectedVersion must be valid SemVer 2.0.0');
      }
      expectedVersion = evCheck.version;
    }

    let expectedUpdatedAt: string | undefined;
    if (body.expectedUpdatedAt !== undefined) {
      if (
        typeof body.expectedUpdatedAt !== 'string' ||
        body.expectedUpdatedAt.length < 10 ||
        body.expectedUpdatedAt.length > 64 ||
        !Number.isFinite(Date.parse(body.expectedUpdatedAt))
      ) {
        return themeErrorResponse(400, 'VALIDATION_ERROR', 'expectedUpdatedAt must be a valid ISO-8601 timestamp');
      }
      expectedUpdatedAt = body.expectedUpdatedAt;
    }

    try {
      const target = (await c.env.DB.prepare(
        `SELECT slug, name, framework, version, mapped_domain, deployment_ref, status, created_at, updated_at
         FROM wb_themes
         WHERE slug = ?1
         LIMIT 1`
      )
        .bind(slugCheck.slug)
        .first()) as ThemeDbRow | null;

      if (!target) {
        return themeErrorResponse(404, 'THEME_NOT_FOUND', 'Theme not found');
      }

      // Fail-closed preflight: refuse activation on non-canonical rows without destructive cleanup
      if (!isRowCanonical(target)) {
        return themeErrorResponse(
          409,
          'NONCANONICAL_THEME_STATE',
          'Target theme row contains non-canonical slug, domain, or status and must be reconciled explicitly'
        );
      }

      if (expectedVersion !== undefined && target.version !== expectedVersion) {
        return themeErrorResponse(
          409,
          'THEME_VERSION_CONFLICT',
          'Theme version changed since preflight; previous state preserved'
        );
      }
      if (expectedUpdatedAt !== undefined && target.updated_at !== expectedUpdatedAt) {
        return themeErrorResponse(
          409,
          'THEME_CONFLICT',
          'Theme state changed since preflight; previous state preserved'
        );
      }

      // Verify optional signed Layer 2A Release Descriptor BEFORE checking idempotency or mutating state
      const descCheck = await verifyOptionalThemeReleaseDescriptor({
        rawDescriptorJwt: body.releaseDescriptorJwt,
        expectedSlug: target.slug,
        expectedVersion: target.version,
        resolvePublisherKey: getPublisherKeyResolver(c.env),
      });
      if (!descCheck.ok) {
        const fail = descCheck as { ok: false; status: 400 | 403; code: string; error: string };
        return themeErrorResponse(fail.status, fail.code, fail.error);
      }

      const slotKey = target.mapped_domain === null ? '' : target.mapped_domain;

      // Preflight all rows sharing the same canonical domain/default slot (detects non-canonical, trailing-dot, or duplicate active rows fail-closed)
      const slotRes = await c.env.DB.prepare(
        `SELECT slug, name, framework, version, mapped_domain, deployment_ref, status, created_at, updated_at
         FROM wb_themes
         WHERE rtrim(COALESCE(lower(trim(mapped_domain)), ''), '.') = ?1`
      )
        .bind(slotKey)
        .all();

      const slotRows = (slotRes.results ?? []) as unknown as ThemeDbRow[];
      for (const row of slotRows) {
        if (!isRowCanonical(row)) {
          return themeErrorResponse(
            409,
            'NONCANONICAL_THEME_STATE',
            'Slot contains a non-canonical theme row; activation refused without destructive cleanup'
          );
        }
      }

      const activeInSlot = slotRows.filter((r) => r.status === 'active');
      if (activeInSlot.length > 1) {
        return themeErrorResponse(
          409,
          'DUPLICATE_ACTIVE_THEME_STATE',
          'Multiple active themes detected in target slot; activation refused without destructive cleanup'
        );
      }

      const prevActive = activeInSlot[0] ?? null;

      // Already solely active in its slot -> idempotent 200 without redundant write
      if (target.status === 'active' && prevActive && prevActive.slug === target.slug) {
        return secureJsonResponse(200, {
          success: true,
          changed: false,
          previousActiveSlug: target.slug,
          data: toThemeDto(target),
          descriptorVerification: descCheck.summary,
          deploymentVerification: 'NOT_VERIFIED',
          liveRoutingChanged: false,
        });
      }

      const writeTimestamp = nextMonotonicIsoTimestamp(nowMs(), [
        target.updated_at,
        prevActive?.updated_at,
      ]);

      try {
        if (!prevActive) {
          // Case A: Slot currently has NO active theme -> single guarded atomic UPDATE
          const res = await c.env.DB.prepare(
            `UPDATE wb_themes
             SET status = 'active', updated_at = ?1
             WHERE slug = ?2
               AND status = 'inactive'
               AND version = ?3
               AND updated_at = ?4
               AND ((?5 IS NULL AND mapped_domain IS NULL) OR mapped_domain = ?5)
               AND NOT EXISTS (
                 SELECT 1 FROM wb_themes other
                 WHERE other.status = 'active'
                   AND COALESCE(lower(trim(other.mapped_domain)), '') = ?6
               )`
          )
            .bind(
              writeTimestamp,
              target.slug,
              target.version,
              target.updated_at,
              target.mapped_domain,
              slotKey
            )
            .run();

          if (Number(res.meta?.changes ?? 0) !== 1) {
            return themeErrorResponse(
              409,
              'THEME_ACTIVATION_CONFLICT',
              'Concurrent theme state change detected; previous state preserved'
            );
          }
        } else {
          // Case B: Slot has one observed active occupant -> atomic transactional db.batch()
          // Statement 1 deactivates ONLY the exact observed occupant if and only if target still matches CAS.
          // Statement 2 activates ONLY the exact observed target if and only if NO other active theme remains.
          // Any DB constraint/error aborts the entire batch and rolls back Statement 1, preserving previous active theme.
          const batchRes = await c.env.DB.batch([
            c.env.DB.prepare(
              `UPDATE wb_themes
               SET status = 'inactive', updated_at = ?1
               WHERE slug = ?2
                 AND status = 'active'
                 AND updated_at = ?3
                 AND ((?4 IS NULL AND mapped_domain IS NULL) OR mapped_domain = ?4)
                 AND EXISTS (
                   SELECT 1 FROM wb_themes t
                   WHERE t.slug = ?5
                     AND t.status = 'inactive'
                     AND t.version = ?6
                     AND t.updated_at = ?7
                     AND ((?4 IS NULL AND t.mapped_domain IS NULL) OR t.mapped_domain = ?4)
                 )`
            ).bind(
              writeTimestamp,
              prevActive.slug,
              prevActive.updated_at,
              target.mapped_domain,
              target.slug,
              target.version,
              target.updated_at
            ),
            c.env.DB.prepare(
              `UPDATE wb_themes
               SET status = 'active', updated_at = ?1
               WHERE slug = ?2
                 AND status = 'inactive'
                 AND version = ?3
                 AND updated_at = ?4
                 AND ((?5 IS NULL AND mapped_domain IS NULL) OR mapped_domain = ?5)
                 AND changes() = 1
                 AND EXISTS (
                   SELECT 1 FROM wb_themes p
                   WHERE p.slug = ?7
                     AND p.status = 'inactive'
                     AND p.updated_at = ?1
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM wb_themes other
                   WHERE other.status = 'active'
                     AND COALESCE(lower(trim(other.mapped_domain)), '') = ?6
                 )`
            ).bind(
              writeTimestamp,
              target.slug,
              target.version,
              target.updated_at,
              target.mapped_domain,
              slotKey,
              prevActive.slug
            ),
          ]);

          const deactivatedChanges = Number(batchRes[0]?.meta?.changes ?? 0);
          const activatedChanges = Number(batchRes[1]?.meta?.changes ?? 0);

          if (deactivatedChanges !== 1 || activatedChanges !== 1) {
            return themeErrorResponse(
              409,
              'THEME_ACTIVATION_CONFLICT',
              'Concurrent theme state change detected; previous state preserved'
            );
          }
        }
      } catch (err: unknown) {
        if (isSqliteConstraintError(err)) {
          return themeErrorResponse(
            409,
            'THEME_ACTIVATION_CONFLICT',
            'Theme activation violated slot uniqueness or canonical guard; previous state preserved'
          );
        }
        return themeErrorResponse(
          500,
          'THEME_ACTIVATION_FAILED',
          'Theme activation transaction failed; previous state preserved'
        );
      }

      // Fail-closed post-write consistency verification
      const postRes = await c.env.DB.prepare(
        `SELECT slug, name, framework, version, mapped_domain, deployment_ref, status, created_at, updated_at
         FROM wb_themes
         WHERE COALESCE(lower(trim(mapped_domain)), '') = ?1 AND status = 'active'`
      )
        .bind(slotKey)
        .all();
      const postActive = (postRes.results ?? []) as unknown as ThemeDbRow[];

      if (postActive.length !== 1 || postActive[0].slug !== target.slug || postActive[0].updated_at !== writeTimestamp) {
        return themeErrorResponse(
          409,
          'THEME_POST_WRITE_CONFLICT',
          'Post-write slot verification detected concurrent mutation'
        );
      }

      const activatedRow = postActive[0];
      const caller = c.get('user');
      await logAuditAction(c, {
        userId: caller?.authType === 'api_key' ? undefined : caller?.sub,
        action: 'theme.activated',
        resourceType: 'theme',
        resourceId: activatedRow.slug,
        resourceTitle: activatedRow.name,
        changes: {
          actorType: caller?.authType === 'api_key' ? 'api_key' : 'user',
          actorId: caller?.sub ?? null,
          slug: activatedRow.slug,
          version: activatedRow.version,
          mappedDomain: activatedRow.mapped_domain,
          slot: activatedRow.mapped_domain === null ? 'default' : 'domain',
          previousActiveSlug: prevActive?.slug ?? null,
          status: 'active',
          descriptorVerified: descCheck.summary.verified,
          descriptorReleaseId: descCheck.summary.verified ? descCheck.summary.releaseId : null,
          descriptorKid: descCheck.summary.verified ? descCheck.summary.kid : null,
          liveRoutingChanged: false,
        },
      });

      return secureJsonResponse(200, {
        success: true,
        changed: true,
        previousActiveSlug: prevActive?.slug ?? null,
        data: toThemeDto(activatedRow),
        descriptorVerification: descCheck.summary,
        deploymentVerification: 'NOT_VERIFIED',
        liveRoutingChanged: false,
      });
    } catch {
      return themeErrorResponse(500, 'THEME_ACTIVATION_FAILED', 'Failed to activate theme');
    }
  });

  // ============================================================
  // 5. POST /v1/admin/themes/:slug/deactivate — Non-destructive guarded deactivation (apps:manage)
  // ============================================================
  themesApp.post('/:slug/deactivate', checkPermission('apps:manage'), lifecycleBodyLimit, async (c) => {
    if (!c.env?.DB) {
      return themeErrorResponse(500, 'STORAGE_UNAVAILABLE', 'Theme inventory storage unavailable');
    }

    const slugCheck = validateCanonicalThemeSlug(c.req.param('slug') ?? '');
    if (!slugCheck.ok) {
      const fail = slugCheck as { ok: false; code: string; error: string };
      return themeErrorResponse(400, fail.code, fail.error);
    }

    const parsedBody = await parseOptionalJsonObjectBody(c.req.raw, true);
    if (!parsedBody.ok) {
      const fail = parsedBody as { ok: false; status: 400 | 415; code: string; error: string };
      return themeErrorResponse(fail.status, fail.code, fail.error);
    }
    const body = parsedBody.body;

    const keyCheck = validateAllowedKeys(body, ALLOWED_DEACTIVATE_KEYS);
    if (!keyCheck.ok) {
      return themeErrorResponse(400, 'VALIDATION_ERROR', 'Request contains unsupported or forbidden field');
    }

    let expectedVersion: string | undefined;
    if (body.expectedVersion !== undefined) {
      const evCheck = validateThemeVersion(body.expectedVersion);
      if (!evCheck.ok) {
        return themeErrorResponse(400, 'INVALID_THEME_VERSION', 'expectedVersion must be valid SemVer 2.0.0');
      }
      expectedVersion = evCheck.version;
    }

    let expectedUpdatedAt: string | undefined;
    if (body.expectedUpdatedAt !== undefined) {
      if (
        typeof body.expectedUpdatedAt !== 'string' ||
        body.expectedUpdatedAt.length < 10 ||
        body.expectedUpdatedAt.length > 64 ||
        !Number.isFinite(Date.parse(body.expectedUpdatedAt))
      ) {
        return themeErrorResponse(400, 'VALIDATION_ERROR', 'expectedUpdatedAt must be a valid ISO-8601 timestamp');
      }
      expectedUpdatedAt = body.expectedUpdatedAt;
    }

    try {
      const target = (await c.env.DB.prepare(
        `SELECT slug, name, framework, version, mapped_domain, deployment_ref, status, created_at, updated_at
         FROM wb_themes
         WHERE slug = ?1
         LIMIT 1`
      )
        .bind(slugCheck.slug)
        .first()) as ThemeDbRow | null;

      if (!target) {
        return themeErrorResponse(404, 'THEME_NOT_FOUND', 'Theme not found');
      }

      if (!isRowCanonical(target)) {
        return themeErrorResponse(
          409,
          'NONCANONICAL_THEME_STATE',
          'Target theme row contains non-canonical slug, domain, or status and must be reconciled explicitly'
        );
      }

      if (expectedVersion !== undefined && target.version !== expectedVersion) {
        return themeErrorResponse(
          409,
          'THEME_VERSION_CONFLICT',
          'Theme version changed since preflight; previous state preserved'
        );
      }
      if (expectedUpdatedAt !== undefined && target.updated_at !== expectedUpdatedAt) {
        return themeErrorResponse(
          409,
          'THEME_CONFLICT',
          'Theme state changed since preflight; previous state preserved'
        );
      }

      if (target.status === 'inactive') {
        return secureJsonResponse(200, {
          success: true,
          changed: false,
          dataRetained: true,
          data: toThemeDto(target),
          deploymentVerification: 'NOT_VERIFIED',
          liveRoutingChanged: false,
        });
      }

      const writeTimestamp = nextMonotonicIsoTimestamp(nowMs(), [target.updated_at]);
      const res = await c.env.DB.prepare(
        `UPDATE wb_themes
         SET status = 'inactive', updated_at = ?1
         WHERE slug = ?2
           AND status = 'active'
           AND version = ?3
           AND updated_at = ?4`
      )
        .bind(writeTimestamp, target.slug, target.version, target.updated_at)
        .run();

      if (Number(res.meta?.changes ?? 0) !== 1) {
        return themeErrorResponse(
          409,
          'THEME_DEACTIVATION_CONFLICT',
          'Concurrent theme state change detected; previous state preserved'
        );
      }

      const updatedRow = (await c.env.DB.prepare(
        `SELECT slug, name, framework, version, mapped_domain, deployment_ref, status, created_at, updated_at
         FROM wb_themes
         WHERE slug = ?1
         LIMIT 1`
      )
        .bind(target.slug)
        .first()) as ThemeDbRow | null;

      if (!updatedRow || updatedRow.status !== 'inactive') {
        return themeErrorResponse(
          409,
          'THEME_POST_WRITE_CONFLICT',
          'Post-write verification detected concurrent mutation'
        );
      }

      const caller = c.get('user');
      await logAuditAction(c, {
        userId: caller?.authType === 'api_key' ? undefined : caller?.sub,
        action: 'theme.deactivated',
        resourceType: 'theme',
        resourceId: updatedRow.slug,
        resourceTitle: updatedRow.name,
        changes: {
          actorType: caller?.authType === 'api_key' ? 'api_key' : 'user',
          actorId: caller?.sub ?? null,
          slug: updatedRow.slug,
          version: updatedRow.version,
          mappedDomain: updatedRow.mapped_domain,
          slot: updatedRow.mapped_domain === null ? 'default' : 'domain',
          previousStatus: 'active',
          status: 'inactive',
          dataRetained: true,
          liveRoutingChanged: false,
        },
      });

      return secureJsonResponse(200, {
        success: true,
        changed: true,
        dataRetained: true,
        data: toThemeDto(updatedRow),
        deploymentVerification: 'NOT_VERIFIED',
        liveRoutingChanged: false,
      });
    } catch {
      return themeErrorResponse(500, 'THEME_DEACTIVATION_FAILED', 'Failed to deactivate theme');
    }
  });

  return themesApp;
}

const themesApp = createThemesApp();
export default themesApp;
