/**
 * Core Timeline Read Routes (`GET /v1/admin/timeline` and `GET /v1/admin/timeline/people`).
 *
 * Security & Architecture Invariants:
 * - Fail-closed human session auth (API keys 403, inactive principals 401, customer accounts 403).
 * - Least privilege: no `audit:view` required; non-owners see only their own Core actions;
 *   `owner` sees all Core actions. Succeeded `wb_operation_journal` rows are visible only to
 *   `owner` and users holding `apps:view`, with `actorUserId: null` (never guesses an actor).
 * - Never exposes IP address, user agent, route, raw `changes`, email, phone, role, or status.
 * - Fixed allowlist of Core `(action, resource_type)` pairs; unknown types, logins, and
 *   `event_source: "app_declared"` rows are excluded.
 * - Zero hardcoded App names or App-specific rules.
 */

import { Hono } from 'hono';
import { Env } from '../../bindings';
import { authMiddleware } from '../../middlewares/auth';
import { extractVerifiedAppPresentationMetadata } from '../../foundation/manifest-validator';

const SECURITY_HEADERS = {
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
} as const;

const DEFAULT_LOOKBACK_DAYS = 7;
const MAX_LOOKBACK_DAYS = 90;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const MAX_RAW_AUDIT_ROWS = 300;
const MAX_OP_JOURNAL_ROWS = 100;
const GROUP_WINDOW_MS = 60 * 60 * 1000; // 60 minutes
const MAX_STEPS_PER_ITEM = 20;
const MAX_PEOPLE_IDS = 50;
const MAX_STAFF_LIST = 20;

export interface LocalizedText {
  vi: string;
  en: string;
}

export interface TimelineStep {
  at: string;
  actorUserId: string | null;
  text: LocalizedText;
}

export interface CoreTimelineItem {
  id: string;
  state: 'done';
  source: 'core';
  category: string;
  title: string;
  kind: LocalizedText;
  verb: LocalizedText;
  detail: LocalizedText | null;
  reason: null;
  actorUserId: string | null;
  onBehalfOfUserId: null;
  aiAssisted: false;
  at: string;
  progress: null;
  actions: [];
  preview: null;
  steps: TimelineStep[];
}

export interface TimelinePerson {
  id: string;
  displayName: string;
  avatarUrl: string | null;
}

interface CoreAuditTemplate {
  category: string;
  kind: LocalizedText;
  verb: LocalizedText;
  groupedVerb: LocalizedText;
  stepText: (title: string) => LocalizedText;
}

const CORE_AUDIT_ALLOWLIST: Record<string, CoreAuditTemplate> = {
  'upload:media': {
    category: 'media',
    kind: { vi: 'tệp Media', en: 'media file' },
    verb: { vi: 'tải lên', en: 'uploaded' },
    groupedVerb: { vi: 'tải lên nhiều tệp Media', en: 'uploaded media files' },
    stepText: (t) => ({ vi: `Tải lên ${t}`, en: `Uploaded ${t}` }),
  },
  'delete:media': {
    category: 'media',
    kind: { vi: 'tệp Media', en: 'media file' },
    verb: { vi: 'xóa', en: 'deleted' },
    groupedVerb: { vi: 'xóa nhiều tệp Media', en: 'deleted media files' },
    stepText: (t) => ({ vi: `Xóa ${t}`, en: `Deleted ${t}` }),
  },
  'update:media': {
    category: 'media',
    kind: { vi: 'tệp Media', en: 'media file' },
    verb: { vi: 'cập nhật', en: 'updated' },
    groupedVerb: { vi: 'cập nhật nhiều tệp Media', en: 'updated media files' },
    stepText: (t) => ({ vi: `Cập nhật ${t}`, en: `Updated ${t}` }),
  },
  'update:setting': {
    category: 'system',
    kind: { vi: 'cài đặt', en: 'setting' },
    verb: { vi: 'đổi cài đặt', en: 'updated setting' },
    groupedVerb: { vi: 'đổi nhiều cài đặt', en: 'updated settings' },
    stepText: (t) => ({ vi: `Đổi cài đặt ${t}`, en: `Updated setting ${t}` }),
  },
  'create:user': {
    category: 'system',
    kind: { vi: 'tài khoản', en: 'account' },
    verb: { vi: 'tạo tài khoản', en: 'created account' },
    groupedVerb: { vi: 'tạo nhiều tài khoản', en: 'created accounts' },
    stepText: (t) => ({ vi: `Tạo tài khoản ${t}`, en: `Created account ${t}` }),
  },
  'update:user': {
    category: 'system',
    kind: { vi: 'tài khoản', en: 'account' },
    verb: { vi: 'cập nhật tài khoản', en: 'updated account' },
    groupedVerb: { vi: 'cập nhật nhiều tài khoản', en: 'updated accounts' },
    stepText: (t) => ({ vi: `Cập nhật tài khoản ${t}`, en: `Updated account ${t}` }),
  },
  'update_status:user': {
    category: 'system',
    kind: { vi: 'tài khoản', en: 'account' },
    verb: { vi: 'đổi trạng thái tài khoản', en: 'changed account status' },
    groupedVerb: { vi: 'đổi trạng thái nhiều tài khoản', en: 'changed account statuses' },
    stepText: (t) => ({ vi: `Đổi trạng thái ${t}`, en: `Changed status of ${t}` }),
  },
  'reset_password:user': {
    category: 'system',
    kind: { vi: 'tài khoản', en: 'account' },
    verb: { vi: 'đặt lại mật khẩu cho', en: 'reset password for' },
    groupedVerb: { vi: 'đặt lại mật khẩu nhiều tài khoản', en: 'reset passwords' },
    stepText: (t) => ({ vi: `Đặt lại mật khẩu ${t}`, en: `Reset password for ${t}` }),
  },
  'create:role': {
    category: 'system',
    kind: { vi: 'vai trò', en: 'role' },
    verb: { vi: 'tạo vai trò', en: 'created role' },
    groupedVerb: { vi: 'tạo nhiều vai trò', en: 'created roles' },
    stepText: (t) => ({ vi: `Tạo vai trò ${t}`, en: `Created role ${t}` }),
  },
  'update:role': {
    category: 'system',
    kind: { vi: 'vai trò', en: 'role' },
    verb: { vi: 'cập nhật vai trò', en: 'updated role' },
    groupedVerb: { vi: 'cập nhật nhiều vai trò', en: 'updated roles' },
    stepText: (t) => ({ vi: `Cập nhật vai trò ${t}`, en: `Updated role ${t}` }),
  },
  'delete:role': {
    category: 'system',
    kind: { vi: 'vai trò', en: 'role' },
    verb: { vi: 'xóa vai trò', en: 'deleted role' },
    groupedVerb: { vi: 'xóa nhiều vai trò', en: 'deleted roles' },
    stepText: (t) => ({ vi: `Xóa vai trò ${t}`, en: `Deleted role ${t}` }),
  },
  'create:permission': {
    category: 'system',
    kind: { vi: 'quyền', en: 'permission' },
    verb: { vi: 'tạo quyền', en: 'created permission' },
    groupedVerb: { vi: 'tạo nhiều quyền', en: 'created permissions' },
    stepText: (t) => ({ vi: `Tạo quyền ${t}`, en: `Created permission ${t}` }),
  },
  'update:permission': {
    category: 'system',
    kind: { vi: 'quyền', en: 'permission' },
    verb: { vi: 'cập nhật quyền', en: 'updated permission' },
    groupedVerb: { vi: 'cập nhật nhiều quyền', en: 'updated permissions' },
    stepText: (t) => ({ vi: `Cập nhật quyền ${t}`, en: `Updated permission ${t}` }),
  },
  'delete:permission': {
    category: 'system',
    kind: { vi: 'quyền', en: 'permission' },
    verb: { vi: 'xóa quyền', en: 'deleted permission' },
    groupedVerb: { vi: 'xóa nhiều quyền', en: 'deleted permissions' },
    stepText: (t) => ({ vi: `Xóa quyền ${t}`, en: `Deleted permission ${t}` }),
  },
  'create:api_key': {
    category: 'system',
    kind: { vi: 'khóa API', en: 'API key' },
    verb: { vi: 'tạo khóa API', en: 'created API key' },
    groupedVerb: { vi: 'tạo nhiều khóa API', en: 'created API keys' },
    stepText: (t) => ({ vi: `Tạo khóa API ${t}`, en: `Created API key ${t}` }),
  },
  'revoke:api_key': {
    category: 'system',
    kind: { vi: 'khóa API', en: 'API key' },
    verb: { vi: 'thu hồi khóa API', en: 'revoked API key' },
    groupedVerb: { vi: 'thu hồi nhiều khóa API', en: 'revoked API keys' },
    stepText: (t) => ({ vi: `Thu hồi khóa API ${t}`, en: `Revoked API key ${t}` }),
  },
  'delete:api_key': {
    category: 'system',
    kind: { vi: 'khóa API', en: 'API key' },
    verb: { vi: 'xóa khóa API', en: 'deleted API key' },
    groupedVerb: { vi: 'xóa nhiều khóa API', en: 'deleted API keys' },
    stepText: (t) => ({ vi: `Xóa khóa API ${t}`, en: `Deleted API key ${t}` }),
  },
  'theme.registered:theme': {
    category: 'system',
    kind: { vi: 'giao diện', en: 'theme' },
    verb: { vi: 'đăng ký giao diện', en: 'registered theme' },
    groupedVerb: { vi: 'đăng ký nhiều giao diện', en: 'registered themes' },
    stepText: (t) => ({ vi: `Đăng ký giao diện ${t}`, en: `Registered theme ${t}` }),
  },
  'theme.activated:theme': {
    category: 'system',
    kind: { vi: 'giao diện', en: 'theme' },
    verb: { vi: 'kích hoạt giao diện', en: 'activated theme' },
    groupedVerb: { vi: 'kích hoạt giao diện', en: 'activated themes' },
    stepText: (t) => ({ vi: `Kích hoạt giao diện ${t}`, en: `Activated theme ${t}` }),
  },
  'theme.deactivated:theme': {
    category: 'system',
    kind: { vi: 'giao diện', en: 'theme' },
    verb: { vi: 'tắt giao diện', en: 'deactivated theme' },
    groupedVerb: { vi: 'tắt giao diện', en: 'deactivated themes' },
    stepText: (t) => ({ vi: `Tắt giao diện ${t}`, en: `Deactivated theme ${t}` }),
  },
  'create:ai_provider': {
    category: 'system',
    kind: { vi: 'nhà cung cấp AI', en: 'AI provider' },
    verb: { vi: 'thêm nhà cung cấp AI', en: 'added AI provider' },
    groupedVerb: { vi: 'thêm nhà cung cấp AI', en: 'added AI providers' },
    stepText: (t) => ({ vi: `Thêm nhà cung cấp AI ${t}`, en: `Added AI provider ${t}` }),
  },
  'update:ai_provider': {
    category: 'system',
    kind: { vi: 'nhà cung cấp AI', en: 'AI provider' },
    verb: { vi: 'cập nhật nhà cung cấp AI', en: 'updated AI provider' },
    groupedVerb: { vi: 'cập nhật nhà cung cấp AI', en: 'updated AI providers' },
    stepText: (t) => ({ vi: `Cập nhật nhà cung cấp AI ${t}`, en: `Updated AI provider ${t}` }),
  },
  'delete:ai_provider': {
    category: 'system',
    kind: { vi: 'nhà cung cấp AI', en: 'AI provider' },
    verb: { vi: 'xóa nhà cung cấp AI', en: 'deleted AI provider' },
    groupedVerb: { vi: 'xóa nhà cung cấp AI', en: 'deleted AI providers' },
    stepText: (t) => ({ vi: `Xóa nhà cung cấp AI ${t}`, en: `Deleted AI provider ${t}` }),
  },
  'create:ai_model_config': {
    category: 'system',
    kind: { vi: 'mô hình AI', en: 'AI model' },
    verb: { vi: 'thêm mô hình AI', en: 'added AI model' },
    groupedVerb: { vi: 'thêm nhiều mô hình AI', en: 'added AI models' },
    stepText: (t) => ({ vi: `Thêm mô hình AI ${t}`, en: `Added AI model ${t}` }),
  },
  'update:ai_model_config': {
    category: 'system',
    kind: { vi: 'mô hình AI', en: 'AI model' },
    verb: { vi: 'cập nhật mô hình AI', en: 'updated AI model' },
    groupedVerb: { vi: 'cập nhật nhiều mô hình AI', en: 'updated AI models' },
    stepText: (t) => ({ vi: `Cập nhật mô hình AI ${t}`, en: `Updated AI model ${t}` }),
  },
  'delete:ai_model_config': {
    category: 'system',
    kind: { vi: 'mô hình AI', en: 'AI model' },
    verb: { vi: 'xóa mô hình AI', en: 'deleted AI model' },
    groupedVerb: { vi: 'xóa nhiều mô hình AI', en: 'deleted AI models' },
    stepText: (t) => ({ vi: `Xóa mô hình AI ${t}`, en: `Deleted AI model ${t}` }),
  },
};

const OPERATION_JOURNAL_VERBS: Record<string, LocalizedText> = {
  install: { vi: 'đã được cài đặt', en: 'was installed' },
  update: { vi: 'đã được cập nhật', en: 'was updated' },
  disable: { vi: 'đã được tắt', en: 'was disabled' },
  uninstall: { vi: 'đã được gỡ cài đặt', en: 'was uninstalled' },
  reinstall: { vi: 'đã được cài đặt lại', en: 'was reinstalled' },
  rollback: { vi: 'đã được khôi phục phiên bản trước', en: 'was rolled back' },
  core_update: { vi: 'đã được cập nhật', en: 'was updated' },
};

function getHumanPrincipal(c: any): { sub: string; sid: string } | null {
  const user = c.get('user');
  if (!user || typeof user !== 'object') return null;
  if (user.type === 'api_key' || user.authType === 'api_key' || user.role === 'api_client') return null;
  const sub = typeof user.sub === 'string' && user.sub.trim() ? user.sub.trim() : null;
  const sid = typeof user.sid === 'string' && user.sid.trim() ? user.sid.trim() : null;
  if (!sub || !sid) return null;
  return { sub, sid };
}

function toSqliteUtc(d: Date): string {
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

function sqliteUtcToIso(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return new Date().toISOString();
  if (trimmed.includes('T') && (trimmed.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(trimmed))) {
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : trimmed;
  }
  const normalized = trimmed.replace(' ', 'T') + (trimmed.endsWith('Z') ? '' : 'Z');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : normalized;
}

function isAppDeclaredAuditRow(changesRaw: unknown): boolean {
  if (!changesRaw) return false;
  try {
    let parsed: unknown = typeof changesRaw === 'string' ? JSON.parse(changesRaw) : changesRaw;
    if (typeof parsed === 'string') parsed = JSON.parse(parsed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      if (rec.event_source === 'app_declared') return true;
    }
  } catch {
    // ignore malformed JSON
  }
  return false;
}

export function deriveTimelineDisplayName(row: {
  first_name?: string | null;
  last_name?: string | null;
  username?: string | null;
}): string | null {
  const first = typeof row.first_name === 'string' ? row.first_name.trim() : '';
  const last = typeof row.last_name === 'string' ? row.last_name.trim() : '';
  const full = [first, last].filter(Boolean).join(' ').trim();
  if (full) return full;

  const username = typeof row.username === 'string' ? row.username.trim() : '';
  if (username) {
    // First part of username only — never fall back to email
    const firstPart = username.split(/[@.\s_-]+/).find((p) => p.length > 0) || username;
    return firstPart;
  }
  return null;
}

async function resolveAuthenticatedDashboardUser(c: any): Promise<
  | {
      ok: true;
      userId: string;
      roleId: string | null;
      roleSlug: string | null;
      isOwner: boolean;
    }
  | { ok: false; status: 401 | 403; code: string; error: string }
> {
  const human = getHumanPrincipal(c);
  if (!human) {
    return {
      ok: false,
      status: 403,
      code: 'HUMAN_SESSION_REQUIRED',
      error: 'An authenticated human session is required for timeline access.',
    };
  }

  const dbUser = (await c.env.DB.prepare(
    `SELECT u.id AS user_id, u.status AS user_status, u.role_id AS role_id, r.slug AS role_slug
     FROM wb_users u
     LEFT JOIN wb_roles r ON r.id = u.role_id
     WHERE u.id = ?1
     LIMIT 1`
  )
    .bind(human.sub)
    .first()) as {
    user_id: string;
    user_status: string;
    role_id: string | null;
    role_slug: string | null;
  } | null;

  if (!dbUser || dbUser.user_status !== 'active') {
    return {
      ok: false,
      status: 401,
      code: 'PRINCIPAL_INACTIVE',
      error: 'User account is inactive or unavailable.',
    };
  }

  const roleSlug = typeof dbUser.role_slug === 'string' ? dbUser.role_slug.trim().toLowerCase() : null;
  if (roleSlug === 'customer') {
    return {
      ok: false,
      status: 403,
      code: 'CUSTOMER_ACCOUNT_FORBIDDEN',
      error: 'Customer accounts cannot access the admin timeline.',
    };
  }

  return {
    ok: true,
    userId: dbUser.user_id,
    roleId: dbUser.role_id,
    roleSlug,
    isOwner: roleSlug === 'owner',
  };
}

async function callerHasAppsView(
  db: D1Database,
  user: { userId: string; roleId: string | null; isOwner: boolean }
): Promise<boolean> {
  if (user.isOwner) return true;
  if (user.roleId) {
    const row = await db
      .prepare(
        `SELECT 1 AS ok
         FROM wb_role_permissions rp
         INNER JOIN wb_permissions p ON p.id = rp.permission_id
         WHERE rp.role_id = ?1 AND p.slug = 'apps:view'
         LIMIT 1`
      )
      .bind(user.roleId)
      .first();
    if (row) return true;
  }
  try {
    const row = await db
      .prepare(
        `SELECT 1 AS ok
         FROM wb_user_permissions up
         INNER JOIN wb_permissions p ON p.id = up.permission_id
         WHERE up.user_id = ?1 AND p.slug = 'apps:view'
         LIMIT 1`
      )
      .bind(user.userId)
      .first();
    if (row) return true;
  } catch {
    // Fail closed
  }
  return false;
}

const timelineApp = new Hono<{ Bindings: Env }>();

timelineApp.use('*', authMiddleware);

/**
 * GET /v1/admin/timeline
 * Returns Core's own `done` timeline events from `wb_audit_logs` and succeeded `wb_operation_journal`.
 */
timelineApp.get('/', async (c) => {
  const auth = await resolveAuthenticatedDashboardUser(c);
  if (auth.ok === false) {
    return c.json(
      { success: false, error_code: auth.code, error: auth.error },
      auth.status,
      SECURITY_HEADERS
    );
  }

  const now = new Date();
  const rawBefore = (c.req.query('before') || '').trim();
  let beforeDate = now;
  if (rawBefore) {
    const parsed = Date.parse(rawBefore);
    if (!Number.isFinite(parsed)) {
      return c.json(
        { success: false, error_code: 'INVALID_BEFORE', error: 'Invalid before timestamp.' },
        400,
        SECURITY_HEADERS
      );
    }
    beforeDate = new Date(Math.min(parsed, now.getTime() + 60_000));
  }

  const rawSince = (c.req.query('since') || '').trim();
  let sinceDate: Date;
  if (rawSince) {
    const parsed = Date.parse(rawSince);
    if (!Number.isFinite(parsed)) {
      return c.json(
        { success: false, error_code: 'INVALID_SINCE', error: 'Invalid since timestamp.' },
        400,
        SECURITY_HEADERS
      );
    }
    sinceDate = new Date(parsed);
  } else {
    sinceDate = new Date(beforeDate.getTime() - DEFAULT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  }

  const minAllowedSince = new Date(beforeDate.getTime() - MAX_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  if (sinceDate.getTime() < minAllowedSince.getTime()) {
    sinceDate = minAllowedSince;
  }

  const rawLimit = Number.parseInt(c.req.query('limit') || String(DEFAULT_LIMIT), 10);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(MAX_LIMIT, rawLimit))
    : DEFAULT_LIMIT;

  const sinceSql = toSqliteUtc(sinceDate);
  const beforeSql = toSqliteUtc(beforeDate);
  const rawAuditFetchLimit = Math.min(MAX_RAW_AUDIT_ROWS, limit * 3);

  try {
    const auditStmt = auth.isOwner
      ? c.env.DB.prepare(
          `SELECT id, user_id, action, resource_type, resource_id, resource_title, changes, created_at
           FROM wb_audit_logs
           WHERE created_at >= ?1 AND created_at <= ?2
           ORDER BY created_at DESC
           LIMIT ?3`
        ).bind(sinceSql, beforeSql, rawAuditFetchLimit)
      : c.env.DB.prepare(
          `SELECT id, user_id, action, resource_type, resource_id, resource_title, changes, created_at
           FROM wb_audit_logs
           WHERE user_id = ?1 AND created_at >= ?2 AND created_at <= ?3
           ORDER BY created_at DESC
           LIMIT ?4`
        ).bind(auth.userId, sinceSql, beforeSql, rawAuditFetchLimit);

    const auditResult = await auditStmt.all();
    const auditRows = (auditResult.results ?? []) as Array<{
      id: string;
      user_id: string | null;
      action: string;
      resource_type: string;
      resource_id: string | null;
      resource_title: string | null;
      changes: string | null;
      created_at: string;
    }>;

    let rowsRead = auditRows.length;
    const auditTruncated = auditRows.length >= rawAuditFetchLimit;

    // Filter allowlisted rows and group small repeats (same actor, action, resource_type within 60 min)
    interface PendingGroup {
      id: string;
      actorUserId: string | null;
      action: string;
      resourceType: string;
      template: CoreAuditTemplate;
      latestAtIso: string;
      latestAtMs: number;
      earliestAtMs: number;
      titles: string[];
      steps: TimelineStep[];
    }

    const groups: PendingGroup[] = [];

    for (const row of auditRows) {
      if (!auth.isOwner && row.user_id !== auth.userId) continue;
      if (!row.user_id) continue;
      if (isAppDeclaredAuditRow(row.changes)) continue;

      const key = `${String(row.action || '').trim()}:${String(row.resource_type || '').trim()}`;
      const template = CORE_AUDIT_ALLOWLIST[key];
      if (!template) continue;

      const atIso = sqliteUtcToIso(String(row.created_at || ''));
      const atMs = Date.parse(atIso);
      if (!Number.isFinite(atMs)) continue;

      const rawTitle = (row.resource_title || row.resource_id || template.kind.en || '').trim().slice(0, 140);
      const step: TimelineStep = {
        at: atIso,
        actorUserId: row.user_id,
        text: template.stepText(rawTitle || template.kind.vi),
      };

      const existing = groups.find(
        (g) =>
          g.actorUserId === row.user_id &&
          g.action === row.action &&
          g.resourceType === row.resource_type &&
          Math.abs(g.earliestAtMs - atMs) <= GROUP_WINDOW_MS
      );

      if (existing) {
        existing.earliestAtMs = Math.min(existing.earliestAtMs, atMs);
        if (rawTitle) existing.titles.push(rawTitle);
        existing.steps.push(step);
      } else {
        groups.push({
          id: `core:${row.id}`,
          actorUserId: row.user_id,
          action: row.action,
          resourceType: row.resource_type,
          template,
          latestAtIso: atIso,
          latestAtMs: atMs,
          earliestAtMs: atMs,
          titles: rawTitle ? [rawTitle] : [],
          steps: [step],
        });
      }
    }

    const coreItems: CoreTimelineItem[] = groups.map((g) => {
      const count = g.steps.length;
      // Keep newest 20 steps, ordered oldest-first
      const orderedSteps = g.steps.slice(0, MAX_STEPS_PER_ITEM).reverse();
      const firstTitle = g.titles[0] || g.template.kind.vi;
      const isGrouped = count > 1;
      return {
        id: g.id,
        state: 'done',
        source: 'core',
        category: g.template.category,
        title: isGrouped ? `${count} ${g.template.kind.vi}` : firstTitle,
        kind: g.template.kind,
        verb: isGrouped ? g.template.groupedVerb : g.template.verb,
        detail: isGrouped
          ? { vi: `${count} mục đã gom lại`, en: `${count} items grouped` }
          : null,
        reason: null,
        actorUserId: g.actorUserId,
        onBehalfOfUserId: null,
        aiAssisted: false,
        at: g.latestAtIso,
        progress: null,
        actions: [],
        preview: null,
        steps: orderedSteps,
      };
    });

    // Succeeded operation journal rows (owner or apps:view only; never guesses an actor)
    let opTruncated = false;
    const canViewOps = await callerHasAppsView(c.env.DB, auth);
    if (canViewOps) {
      try {
        const opLimit = Math.min(MAX_OP_JOURNAL_ROWS, limit);
        const opResult = await c.env.DB.prepare(
          `SELECT op_id, operation_type, target_slug, updated_at
           FROM wb_operation_journal
           WHERE state = 'succeeded' AND updated_at >= ?1 AND updated_at <= ?2
           ORDER BY updated_at DESC
           LIMIT ?3`
        )
          .bind(sinceSql, beforeSql, opLimit)
          .all();
        const opRows = (opResult.results ?? []) as Array<{
          op_id: string;
          operation_type: string;
          target_slug: string;
          updated_at: string;
        }>;
        rowsRead += opRows.length;
        opTruncated = opRows.length >= opLimit;

        const slugs = Array.from(
          new Set(opRows.map((r) => r.target_slug).filter((s) => s && s !== 'core'))
        );
        const slugNameMap = new Map<string, string>();
        if (slugs.length > 0) {
          const placeholders = slugs.map((_, idx) => `?${idx + 1}`).join(', ');
          const instRes = await c.env.DB.prepare(
            `SELECT slug, manifest_json FROM wb_local_installations WHERE slug IN (${placeholders})`
          )
            .bind(...slugs)
            .all();
          for (const inst of (instRes.results ?? []) as Array<{
            slug: string;
            manifest_json: string;
          }>) {
            try {
              const parsed = JSON.parse(inst.manifest_json) as Record<string, unknown>;
              const meta = extractVerifiedAppPresentationMetadata(parsed);
              if (meta.name) slugNameMap.set(inst.slug, meta.name);
            } catch {
              // ignore malformed manifest JSON
            }
          }
        }

        for (const op of opRows) {
          const verb = OPERATION_JOURNAL_VERBS[op.operation_type];
          if (!verb) continue;
          const targetName =
            op.target_slug === 'core'
              ? 'WebbiOS Core'
              : slugNameMap.get(op.target_slug) || op.target_slug;
          const atIso = sqliteUtcToIso(String(op.updated_at || ''));
          coreItems.push({
            id: `op:${op.op_id}`,
            state: 'done',
            source: 'core',
            category: 'system',
            title: targetName,
            kind: { vi: 'hệ thống', en: 'system' },
            verb,
            detail: null,
            reason: null,
            actorUserId: null,
            onBehalfOfUserId: null,
            aiAssisted: false,
            at: atIso,
            progress: null,
            actions: [],
            preview: null,
            steps: [
              {
                at: atIso,
                actorUserId: null,
                text: {
                  vi: `${targetName} ${verb.vi}`,
                  en: `${targetName} ${verb.en}`,
                },
              },
            ],
          });
        }
      } catch {
        // Table may not exist in older minimal DB fixtures; degrade gracefully
      }
    }

    coreItems.sort((a, b) => b.at.localeCompare(a.at));
    const truncated = auditTruncated || opTruncated || coreItems.length > limit;
    const items = coreItems.slice(0, limit);

    return c.json(
      {
        success: true,
        data: {
          items,
          truncated,
          rowsRead,
        },
      },
      200,
      SECURITY_HEADERS
    );
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'TIMELINE_UNAVAILABLE',
        error: 'Unable to load Core timeline events.',
      },
      503,
      SECURITY_HEADERS
    );
  }
});

/**
 * GET /v1/admin/timeline/people
 * - With `?ids=id1,id2,...` (at most 50): returns only `id`, `displayName`, `avatarUrl`
 *   for non-customer accounts. Missing name falls back to first part of username, never email.
 * - Without `ids`: `owner` only; returns active staff accounts (at most 20) for the left menu.
 */
timelineApp.get('/people', async (c) => {
  const auth = await resolveAuthenticatedDashboardUser(c);
  if (auth.ok === false) {
    return c.json(
      { success: false, error_code: auth.code, error: auth.error },
      auth.status,
      SECURITY_HEADERS
    );
  }

  const rawIds = c.req.query('ids');

  try {
    if (rawIds !== undefined) {
      const parsedIds = Array.from(
        new Set(
          rawIds
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s.length > 0 && s.length <= 64)
        )
      );

      if (parsedIds.length === 0) {
        return c.json({ success: true, data: { people: [] } }, 200, SECURITY_HEADERS);
      }

      if (parsedIds.length > MAX_PEOPLE_IDS) {
        return c.json(
          {
            success: false,
            error_code: 'TOO_MANY_IDS',
            error: `At most ${MAX_PEOPLE_IDS} IDs may be requested at once.`,
          },
          400,
          SECURITY_HEADERS
        );
      }

      const placeholders = parsedIds.map((_, idx) => `?${idx + 1}`).join(', ');
      const rows = await c.env.DB.prepare(
        `SELECT u.id, u.first_name, u.last_name, u.username, u.avatar_url
         FROM wb_users u
         INNER JOIN wb_roles r ON r.id = u.role_id
         WHERE u.id IN (${placeholders})
           AND LOWER(r.slug) != 'customer'`
      )
        .bind(...parsedIds)
        .all();

      const people: TimelinePerson[] = [];
      for (const row of (rows.results ?? []) as Array<{
        id: string;
        first_name: string | null;
        last_name: string | null;
        username: string | null;
        avatar_url: string | null;
      }>) {
        const displayName = deriveTimelineDisplayName(row);
        if (!displayName) continue;
        people.push({
          id: row.id,
          displayName,
          avatarUrl: typeof row.avatar_url === 'string' && row.avatar_url.trim() ? row.avatar_url.trim() : null,
        });
      }

      return c.json({ success: true, data: { people } }, 200, SECURITY_HEADERS);
    }

    // Without `ids`: owner only, active staff accounts (at most 20)
    if (!auth.isOwner) {
      return c.json(
        {
          success: false,
          error_code: 'OWNER_REQUIRED',
          error: 'Only the instance owner can list staff accounts.',
        },
        403,
        SECURITY_HEADERS
      );
    }

    const rows = await c.env.DB.prepare(
      `SELECT u.id, u.first_name, u.last_name, u.username, u.avatar_url
       FROM wb_users u
       INNER JOIN wb_roles r ON r.id = u.role_id
       WHERE u.status = 'active'
         AND LOWER(r.slug) != 'customer'
       ORDER BY u.created_at ASC
       LIMIT ?1`
    )
      .bind(MAX_STAFF_LIST)
      .all();

    const people: TimelinePerson[] = [];
    for (const row of (rows.results ?? []) as Array<{
      id: string;
      first_name: string | null;
      last_name: string | null;
      username: string | null;
      avatar_url: string | null;
    }>) {
      const displayName = deriveTimelineDisplayName(row);
      if (!displayName) continue;
      people.push({
        id: row.id,
        displayName,
        avatarUrl: typeof row.avatar_url === 'string' && row.avatar_url.trim() ? row.avatar_url.trim() : null,
      });
    }

    return c.json({ success: true, data: { people } }, 200, SECURITY_HEADERS);
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'TIMELINE_PEOPLE_UNAVAILABLE',
        error: 'Unable to load timeline people.',
      },
      503,
      SECURITY_HEADERS
    );
  }
});

export default timelineApp;
