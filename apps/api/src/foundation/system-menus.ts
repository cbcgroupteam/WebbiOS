/**
 * Authoritative WebbiOS Core System Menu Bootstrap (Option M1 — Additive & Idempotent).
 *
 * Security & Integrity Invariants:
 * - Strictly additive `wb_menus` bootstrap ONLY; zero DDL, zero schema/migration changes,
 *   zero mutations to `wb_users`, `wb_roles`, `wb_permissions`, `wb_settings`, or `wb_local_installations`.
 * - Authoritative 24 system menu nodes matching `packages/db/src/seeds/index.ts` (categories, groups, leaves).
 * - Never triggers for unauthenticated, non-owner, API-key, or inactive/missing DB principals (caller-enforced).
 * - Validates exact semantic identities & parent hierarchy (NOT count-only):
 *   - Complete legacy (random ULID) or deterministic tree => 0 writes, preserves all customizations.
 *   - Empty system tree + non-conflicting custom menus => atomic `db.batch` `INSERT OR IGNORE` of 24 nodes.
 *   - Partial/ambiguous system tree or reserved-ID/path conflict => fail-closed with 0 writes.
 * - No per-isolate cache masking partial or failed writes.
 */

export interface CoreSystemMenuNode {
  readonly id: string;
  readonly parentId: string | null;
  readonly key: string;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly icon: string | null;
  readonly path: string;
  readonly permissionSlug: string | null;
  readonly position: number;
  readonly isCategory: 0 | 1;
}

export const CORE_SYSTEM_MENUS: readonly CoreSystemMenuNode[] = Object.freeze([
  // Top Level
  {
    id: 'sys_menu_dashboard',
    parentId: null,
    key: 'dashboard',
    labelVi: 'Tổng quan',
    labelEn: 'Dashboard',
    icon: 'Home',
    path: '/',
    permissionSlug: 'dashboard:view',
    position: 1,
    isCategory: 0,
  },

  // Storefront Category
  {
    id: 'sys_menu_cat_storefront',
    parentId: null,
    key: 'storefront_category',
    labelVi: 'KÊNH BÁN HÀNG',
    labelEn: 'STOREFRONT',
    icon: null,
    path: '',
    permissionSlug: null,
    position: 2,
    isCategory: 1,
  },
  {
    id: 'sys_menu_media',
    parentId: 'sys_menu_cat_storefront',
    key: 'media',
    labelVi: 'Thư viện media',
    labelEn: 'Media Library',
    icon: 'Image',
    path: '/media',
    permissionSlug: 'media:view',
    position: 1,
    isCategory: 0,
  },

  // Apps Category
  {
    id: 'sys_menu_cat_apps',
    parentId: null,
    key: 'apps_category',
    labelVi: 'KHO ỨNG DỤNG',
    labelEn: 'APP STORE',
    icon: null,
    path: '',
    permissionSlug: null,
    position: 5,
    isCategory: 1,
  },
  {
    id: 'sys_menu_apps_installed',
    parentId: 'sys_menu_cat_apps',
    key: 'installed_apps',
    labelVi: 'Đã cài đặt',
    labelEn: 'Installed Apps',
    icon: 'Package',
    path: '/apps',
    permissionSlug: 'apps:view',
    position: 1,
    isCategory: 0,
  },
  {
    id: 'sys_menu_apps_store',
    parentId: 'sys_menu_cat_apps',
    key: 'apps_store',
    labelVi: 'Kho ứng dụng',
    labelEn: 'Apps Store',
    icon: 'Grid',
    path: '/apps/store',
    permissionSlug: 'apps:view',
    position: 2,
    isCategory: 0,
  },

  // System Category
  {
    id: 'sys_menu_cat_system',
    parentId: null,
    key: 'system_category',
    labelVi: 'HỆ THỐNG',
    labelEn: 'SYSTEM',
    icon: null,
    path: '',
    permissionSlug: null,
    position: 10,
    isCategory: 1,
  },

  // System > Security
  {
    id: 'sys_menu_system_security',
    parentId: 'sys_menu_cat_system',
    key: 'system_security',
    labelVi: 'Bảo mật & Phân quyền',
    labelEn: 'Access Control',
    icon: 'ShieldCheck',
    path: '',
    permissionSlug: null,
    position: 1,
    isCategory: 0,
  },
  {
    id: 'sys_menu_users',
    parentId: 'sys_menu_system_security',
    key: 'users',
    labelVi: 'Người dùng',
    labelEn: 'Users',
    icon: 'Users',
    path: '/users',
    permissionSlug: 'users:view',
    position: 1,
    isCategory: 0,
  },
  {
    id: 'sys_menu_roles',
    parentId: 'sys_menu_system_security',
    key: 'roles',
    labelVi: 'Vai trò',
    labelEn: 'Roles',
    icon: 'Shield',
    path: '/system/roles',
    permissionSlug: 'roles:view',
    position: 2,
    isCategory: 0,
  },
  {
    id: 'sys_menu_permissions',
    parentId: 'sys_menu_system_security',
    key: 'permissions',
    labelVi: 'Phân quyền',
    labelEn: 'Permissions',
    icon: 'Lock',
    path: '/system/permissions',
    permissionSlug: 'permissions:view',
    position: 3,
    isCategory: 0,
  },
  {
    id: 'sys_menu_api_keys',
    parentId: 'sys_menu_system_security',
    key: 'api_keys',
    labelVi: 'API Keys',
    labelEn: 'API Keys',
    icon: 'Key',
    path: '/api-keys',
    permissionSlug: 'api_keys:view',
    position: 4,
    isCategory: 0,
  },

  // System > Advanced
  {
    id: 'sys_menu_system_advanced',
    parentId: 'sys_menu_cat_system',
    key: 'system_advanced',
    labelVi: 'Nâng cao',
    labelEn: 'Advanced',
    icon: 'TerminalSquare',
    path: '',
    permissionSlug: null,
    position: 2,
    isCategory: 0,
  },
  {
    id: 'sys_menu_menus',
    parentId: 'sys_menu_system_advanced',
    key: 'menus',
    labelVi: 'Menu',
    labelEn: 'Menus',
    icon: 'Menu',
    path: '/system/menus',
    permissionSlug: 'menus:view',
    position: 1,
    isCategory: 0,
  },
  {
    id: 'sys_menu_audit',
    parentId: 'sys_menu_system_advanced',
    key: 'audit',
    labelVi: 'Nhật ký',
    labelEn: 'Audit Logs',
    icon: 'FileText',
    path: '/audit',
    permissionSlug: 'audit:view',
    position: 2,
    isCategory: 0,
  },
  {
    id: 'sys_menu_cron_jobs',
    parentId: 'sys_menu_system_advanced',
    key: 'cron_jobs',
    labelVi: 'Cron Jobs',
    labelEn: 'Cron Jobs',
    icon: 'Clock',
    path: '/system/cron-jobs',
    permissionSlug: 'settings:view',
    position: 3,
    isCategory: 0,
  },

  // System > Settings
  {
    id: 'sys_menu_system_settings',
    parentId: 'sys_menu_cat_system',
    key: 'system_settings',
    labelVi: 'Cài đặt',
    labelEn: 'Settings',
    icon: 'Settings',
    path: '',
    permissionSlug: 'settings:view',
    position: 3,
    isCategory: 0,
  },
  {
    id: 'sys_menu_settings_system',
    parentId: 'sys_menu_system_settings',
    key: 'settings_system',
    labelVi: 'Hệ thống',
    labelEn: 'System',
    icon: null,
    path: '/settings',
    permissionSlug: 'settings:view',
    position: 1,
    isCategory: 0,
  },
  {
    id: 'sys_menu_settings_domains',
    parentId: 'sys_menu_system_settings',
    key: 'settings_domains',
    labelVi: 'Tên miền',
    labelEn: 'Domains',
    icon: null,
    path: '/settings/domains',
    permissionSlug: 'settings:view',
    position: 2,
    isCategory: 0,
  },
  {
    id: 'sys_menu_settings_webhooks',
    parentId: 'sys_menu_system_settings',
    key: 'settings_webhooks',
    labelVi: 'Webhooks',
    labelEn: 'Webhooks',
    icon: null,
    path: '/settings/webhooks',
    permissionSlug: 'settings:view',
    position: 3,
    isCategory: 0,
  },

  // WebbiOS Category
  {
    id: 'sys_menu_cat_webbios',
    parentId: null,
    key: 'webbios_category',
    labelVi: 'WEBBIOS',
    labelEn: 'WEBBIOS',
    icon: null,
    path: '',
    permissionSlug: null,
    position: 20,
    isCategory: 1,
  },
  {
    id: 'sys_menu_backup_restore',
    parentId: 'sys_menu_cat_webbios',
    key: 'backup_restore',
    labelVi: 'Sao lưu & Khôi phục',
    labelEn: 'Backup & Restore',
    icon: 'DatabaseBackup',
    path: '/webbios/backup-restore',
    permissionSlug: null,
    position: 1,
    isCategory: 0,
  },
  {
    id: 'sys_menu_cloudflare_quotas',
    parentId: 'sys_menu_cat_webbios',
    key: 'cloudflare_quotas',
    labelVi: 'Hạn mức Cloudflare',
    labelEn: 'Cloudflare Quotas',
    icon: 'PieChart',
    path: '/webbios/cloudflare-quotas',
    permissionSlug: null,
    position: 2,
    isCategory: 0,
  },
  {
    id: 'sys_menu_updates',
    parentId: 'sys_menu_cat_webbios',
    key: 'updates',
    labelVi: 'Cập nhật',
    labelEn: 'Updates',
    icon: 'CloudUpload',
    path: '/webbios/updates',
    permissionSlug: null,
    position: 3,
    isCategory: 0,
  },
]);

export interface ExistingMenuRow {
  readonly id: string;
  readonly parent_id: string | null;
  readonly label: string;
  readonly path: string | null;
  readonly app_slug: string | null;
  readonly is_system: number | boolean | null;
  readonly is_category: number | boolean | null;
  readonly translations: string | Record<string, unknown> | null;
}

export interface CoreSystemMenuBootstrapResult {
  readonly action: 'noop_complete' | 'seeded' | 'fail_closed';
  readonly inserted: number;
  readonly reason: string;
}

const RESERVED_SYSTEM_IDS = new Set<string>(CORE_SYSTEM_MENUS.map((n) => n.id));
const RESERVED_SYSTEM_PATHS = new Set<string>(
  CORE_SYSTEM_MENUS.map((n) => n.path.trim()).filter((p) => p.length > 0)
);
const CHILDREN_BY_NODE_ID = new Map<string, CoreSystemMenuNode[]>();
for (const node of CORE_SYSTEM_MENUS) {
  if (node.parentId) {
    const list = CHILDREN_BY_NODE_ID.get(node.parentId) ?? [];
    list.push(node);
    CHILDREN_BY_NODE_ID.set(node.parentId, list);
  }
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function parseTranslations(raw: ExistingMenuRow['translations']): {
  vi?: string;
  en?: string;
  isCategory?: boolean;
} {
  if (!raw) return {};
  if (typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    return {
      vi: typeof rec.vi === 'string' ? rec.vi : undefined,
      en: typeof rec.en === 'string' ? rec.en : undefined,
      isCategory: typeof rec.isCategory === 'boolean' ? rec.isCategory : undefined,
    };
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      vi: typeof parsed.vi === 'string' ? parsed.vi : undefined,
      en: typeof parsed.en === 'string' ? parsed.en : undefined,
      isCategory: typeof parsed.isCategory === 'boolean' ? parsed.isCategory : undefined,
    };
  } catch {
    return {};
  }
}

function isRowCategory(row: ExistingMenuRow): boolean {
  if (row.is_category === 1 || row.is_category === true) return true;
  const trans = parseTranslations(row.translations);
  return trans.isCategory === true;
}

/**
 * Verifies whether `systemRows` represent a complete, unambiguous 24-node Core system menu tree
 * (either deterministic `sys_menu_*` IDs OR legacy random ULIDs with optional label/icon/order edits).
 * Uses bottom-up path matching + parent-graph resolution so even renamed legacy category/group rows
 * are recognized unambiguously by their exact routed children.
 */
function hasCompleteValidSystemTree(systemRows: readonly ExistingMenuRow[]): boolean {
  if (systemRows.length < CORE_SYSTEM_MENUS.length) return false;

  const byId = new Map<string, ExistingMenuRow>();
  for (const row of systemRows) {
    byId.set(row.id, row);
  }

  // Fast path: exact deterministic IDs + exact parent_id graph
  const deterministicMatch = CORE_SYSTEM_MENUS.every((node) => {
    const row = byId.get(node.id);
    if (!row) return false;
    return (row.parent_id ?? null) === node.parentId && (row.path ?? '') === node.path;
  });
  if (deterministicMatch) {
    // Reject duplicate system rows sharing a Core system path
    const seenPaths = new Set<string>();
    for (const row of systemRows) {
      const p = (row.path ?? '').trim();
      if (p.length > 0) {
        if (seenPaths.has(p)) return false;
        seenPaths.add(p);
      }
    }
    return true;
  }

  // Semantic legacy path: match all 17 routed leaf nodes by unique path, then resolve parent chain upward
  const rowsByPath = new Map<string, ExistingMenuRow[]>();
  for (const row of systemRows) {
    const p = (row.path ?? '').trim();
    if (p.length > 0) {
      const list = rowsByPath.get(p) ?? [];
      list.push(row);
      rowsByPath.set(p, list);
    }
  }

  const matchedRowIdByNodeId = new Map<string, string>();
  const usedRowIds = new Set<string>();

  // 1. Bind all 17 routed leaf nodes strictly by unique path
  for (const node of CORE_SYSTEM_MENUS) {
    if (node.path.length === 0) continue;
    const candidates = rowsByPath.get(node.path) ?? [];
    if (candidates.length !== 1) return false;
    const row = candidates[0];
    if (usedRowIds.has(row.id)) return false;
    matchedRowIdByNodeId.set(node.id, row.id);
    usedRowIds.add(row.id);
  }

  // 2. Resolve non-routed parent nodes bottom-up via their already-matched children
  const unresolvedParents = CORE_SYSTEM_MENUS.filter((n) => n.path.length === 0);
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const node of unresolvedParents) {
      if (matchedRowIdByNodeId.has(node.id)) continue;
      const children = CHILDREN_BY_NODE_ID.get(node.id) ?? [];
      if (children.length === 0) return false;
      if (!children.every((ch) => matchedRowIdByNodeId.has(ch.id))) continue;

      const parentIds = new Set<string>();
      for (const ch of children) {
        const chRow = byId.get(matchedRowIdByNodeId.get(ch.id)!);
        if (!chRow || !chRow.parent_id) return false;
        parentIds.add(chRow.parent_id);
      }
      if (parentIds.size !== 1) return false;
      const resolvedParentId = Array.from(parentIds)[0];
      const parentRow = byId.get(resolvedParentId);
      if (!parentRow || usedRowIds.has(parentRow.id)) return false;
      if (node.isCategory === 1 && !isRowCategory(parentRow)) {
        // Accept legacy seed rows where is_category column defaulted 0 but translations.isCategory === true
        const trans = parseTranslations(parentRow.translations);
        const labelNorm = normalizeText(parentRow.label);
        const matchesKnownLabel =
          labelNorm === normalizeText(node.labelVi) ||
          labelNorm === normalizeText(node.labelEn) ||
          normalizeText(trans.vi) === normalizeText(node.labelVi) ||
          normalizeText(trans.en) === normalizeText(node.labelEn);
        if (!matchesKnownLabel) return false;
      }
      matchedRowIdByNodeId.set(node.id, parentRow.id);
      usedRowIds.add(parentRow.id);
      progressed = true;
    }
  }

  if (matchedRowIdByNodeId.size !== CORE_SYSTEM_MENUS.length) return false;

  // 3. Verify root parent_id === null and exact parent linkage for every node
  for (const node of CORE_SYSTEM_MENUS) {
    const row = byId.get(matchedRowIdByNodeId.get(node.id)!)!;
    if (node.parentId === null) {
      if (row.parent_id !== null && row.parent_id !== '') return false;
    } else {
      const expectedParentRowId = matchedRowIdByNodeId.get(node.parentId);
      if (!expectedParentRowId || row.parent_id !== expectedParentRowId) return false;
    }
  }

  return true;
}

function sqlStringLiteral(value: string | null): string {
  if (value === null) return 'NULL';
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Compile-time immutable single-statement atomic SQL for seeding all 24 Core system menus.
 *
 * Uses a single SQLite CTE + plain `INSERT INTO wb_menus` (NO `OR IGNORE`) with all guards
 * evaluated atomically inside the SAME SQL statement/implicit transaction as the 24-row write:
 * 1. `NOT EXISTS (SELECT 1 FROM wb_menus WHERE is_system = 1)` — prevents partial/duplicate/race writes.
 * 2. `NOT EXISTS (SELECT 1 FROM wb_menus WHERE id IN (...))` — blocks any reserved deterministic ID collision.
 * 3. `NOT EXISTS (SELECT 1 FROM wb_menus WHERE TRIM(COALESCE(path, '')) IN (...))` — blocks any reserved
 *    Core path collision (including custom and app-owned rows).
 * 4. `EXISTS (SELECT 1 FROM wb_users u INNER JOIN wb_roles r ... WHERE u.id = ?1 AND u.status = 'active' AND r.slug = 'owner')`
 *    — blocks concurrent owner revocation/downgrade inside the same atomic statement.
 *
 * Only 1 bind parameter (`?1 = ownerUserId`), well below Cloudflare D1's 100-parameter limit.
 */
const ATOMIC_SEED_CORE_SYSTEM_MENUS_SQL: string = (() => {
  const valueTuples = CORE_SYSTEM_MENUS.map((node) => {
    const translationsJson = JSON.stringify({
      vi: node.labelVi,
      en: node.labelEn,
      isCategory: node.isCategory === 1,
    });
    return `(${sqlStringLiteral(node.id)}, ${sqlStringLiteral(node.labelVi)}, ${sqlStringLiteral(node.icon)}, ${sqlStringLiteral(node.path)}, ${sqlStringLiteral(node.parentId)}, ${sqlStringLiteral(node.permissionSlug)}, ${node.position}, ${node.isCategory}, ${sqlStringLiteral(translationsJson)})`;
  }).join(',\n    ');

  const reservedIdList = Array.from(RESERVED_SYSTEM_IDS).map(sqlStringLiteral).join(', ');
  const reservedPathList = Array.from(RESERVED_SYSTEM_PATHS).map(sqlStringLiteral).join(', ');

  return `WITH seed(id, label, icon, path, parent_id, permission_slug, position, is_category, translations) AS (
  VALUES
    ${valueTuples}
)
INSERT INTO wb_menus (
  id, label, icon, path, parent_id, permission_slug, app_slug,
  position, is_visible, is_system, is_category, translations
)
SELECT
  id, label, icon, path, parent_id, permission_slug, NULL,
  position, 1, 1, is_category, translations
FROM seed
WHERE NOT EXISTS (SELECT 1 FROM wb_menus WHERE is_system = 1)
  AND NOT EXISTS (SELECT 1 FROM wb_menus WHERE id IN (${reservedIdList}))
  AND NOT EXISTS (SELECT 1 FROM wb_menus WHERE TRIM(COALESCE(path, '')) IN (${reservedPathList}))
  AND EXISTS (
    SELECT 1
    FROM wb_users u
    INNER JOIN wb_roles r ON u.role_id = r.id
    WHERE u.id = ?1 AND u.status = 'active' AND r.slug = 'owner'
  )`;
})();

export async function ensureCoreSystemMenus(
  db: D1Database,
  ownerUserId: string
): Promise<CoreSystemMenuBootstrapResult> {
  const normalizedOwnerId = typeof ownerUserId === 'string' ? ownerUserId.trim() : '';
  if (!normalizedOwnerId) {
    return {
      action: 'fail_closed',
      inserted: 0,
      reason: 'OWNER_PRINCIPAL_REQUIRED',
    };
  }

  // Fast read-only steady-state check: avoid write lock when tree is already complete or conflicted
  const existingRes = await db
    .prepare(
      `SELECT id, parent_id, label, path, app_slug, is_system, is_category, translations
       FROM wb_menus`
    )
    .all<ExistingMenuRow>();

  const rows = existingRes.results ?? [];
  const systemRows = rows.filter((r) => r.is_system === 1 || r.is_system === true);
  const nonSystemRows = rows.filter((r) => !(r.is_system === 1 || r.is_system === true));

  if (systemRows.length > 0) {
    if (hasCompleteValidSystemTree(systemRows)) {
      return {
        action: 'noop_complete',
        inserted: 0,
        reason: 'COMPLETE_SYSTEM_MENU_TREE_PRESENT',
      };
    }
    return {
      action: 'fail_closed',
      inserted: 0,
      reason: 'PARTIAL_OR_AMBIGUOUS_SYSTEM_MENU_TREE',
    };
  }

  for (const row of nonSystemRows) {
    if (RESERVED_SYSTEM_IDS.has(row.id)) {
      return {
        action: 'fail_closed',
        inserted: 0,
        reason: `RESERVED_SYSTEM_MENU_ID_CONFLICT:${row.id}`,
      };
    }
    const p = (row.path ?? '').trim();
    if (p.length > 0 && RESERVED_SYSTEM_PATHS.has(p)) {
      return {
        action: 'fail_closed',
        inserted: 0,
        reason: `RESERVED_SYSTEM_MENU_PATH_CONFLICT:${p}`,
      };
    }
  }

  // Single-statement atomic conditional insert (NO TOCTOU, NO OR IGNORE partial skips, 0 partial commits)
  const runRes = await db.prepare(ATOMIC_SEED_CORE_SYSTEM_MENUS_SQL).bind(normalizedOwnerId).run();
  const changes = Number((runRes as { meta?: { changes?: number } })?.meta?.changes ?? 0);

  if (changes === CORE_SYSTEM_MENUS.length) {
    return {
      action: 'seeded',
      inserted: CORE_SYSTEM_MENUS.length,
      reason: 'CORE_SYSTEM_MENUS_SEEDED',
    };
  }

  // changes === 0: concurrent identical Owner seeded first, OR concurrent conflict/owner revocation blocked all 24 rows atomically
  if (changes === 0) {
    const postRes = await db
      .prepare(
        `SELECT id, parent_id, label, path, app_slug, is_system, is_category, translations
         FROM wb_menus
         WHERE is_system = 1`
      )
      .all<ExistingMenuRow>();
    const postSystemRows = postRes.results ?? [];
    if (hasCompleteValidSystemTree(postSystemRows)) {
      return {
        action: 'noop_complete',
        inserted: 0,
        reason: 'CONCURRENT_COMPLETE_SYSTEM_MENU_TREE_PRESENT',
      };
    }
    return {
      action: 'fail_closed',
      inserted: 0,
      reason: 'ATOMIC_GUARD_REJECTED_CONCURRENT_CONFLICT_OR_REVOCATION',
    };
  }

  // Should be unreachable with plain single-statement INSERT of 24 static rows
  return {
    action: 'fail_closed',
    inserted: changes,
    reason: `UNEXPECTED_ATOMIC_INSERT_COUNT:${changes}`,
  };
}
