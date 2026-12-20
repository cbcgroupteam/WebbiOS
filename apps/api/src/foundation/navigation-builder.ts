/**
 * Authoritative Core Sidebar Navigation Zone & Dynamic App Grouping Engine (WB-47-UX-01 Addendum).
 *
 * Enforces canonical navigation zones & ownership:
 *   1. Dashboard (standalone top-level)
 *   2. App Store (standalone top-level; removes redundant APP STORE heading & Installed Apps)
 *   3. Application Navigation (dynamic collapsible app-owned parent groups, sorted deterministically)
 *   4. Storefront (preserved, including Media Library) + any non-reserved custom menus
 *   5. System (system administration)
 *   6. WebbiOS (platform & Core administration — always final)
 *
 * Security & Lifecycle Invariants:
 * - Zero app-specific hardcoding in Core.
 * - Applications cannot override or inject entries into reserved Core paths or zones.
 * - Applications whose installation status is not `active` are fail-closed hidden.
 * - Duplicate app routes/IDs are deduplicated deterministically.
 */

export interface RawMenuRecord {
  id: string;
  label: string;
  icon?: string | null;
  path?: string | null;
  parentId?: string | null;
  permissionSlug?: string | null;
  appSlug?: string | null;
  position?: number | null;
  isVisible?: boolean | number | null;
  isSystem?: boolean | number | null;
  isCategory?: boolean | number | null;
  isBeta?: boolean | number | null;
  translations?: string | Record<string, unknown> | null;
}

export interface InstalledAppNavMetadata {
  slug: string;
  status: string;
  displayName?: string | null;
  icon?: string | null;
}

export interface CanonicalNavNode {
  id: string;
  label: string;
  icon: string | null;
  path: string;
  parentId: string | null;
  permissionSlug: string | null;
  appSlug: string | null;
  position: number;
  isVisible: boolean;
  isSystem: boolean;
  isCategory: boolean;
  isAppGroup?: boolean;
  isBeta?: boolean;
  zone: 'dashboard' | 'app_store' | 'applications' | 'storefront' | 'custom' | 'system' | 'webbios';
  translations: Record<string, string>;
  children: CanonicalNavNode[];
}

const RESERVED_CORE_EXACT_PATHS = new Set([
  '/',
  '/apps',
  '/apps/installed',
  '/apps/store',
  '/apps/updates',
  '/media',
  '/users',
  '/audit',
  '/api-keys',
  '/settings',
]);

const RESERVED_CORE_PREFIXES = ['/system/', '/webbios/', '/settings/'];

export function isReservedCoreNavigationPath(rawPath: string | null | undefined): boolean {
  const normalized = normalizeNavPath(rawPath);
  if (!normalized) return false;
  if (RESERVED_CORE_EXACT_PATHS.has(normalized)) return true;
  return RESERVED_CORE_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function normalizeNavPath(rawPath: string | null | undefined): string {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, '') : withSlash;
}

function parseTranslations(raw: RawMenuRecord['translations']): Record<string, string> {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if ((k === 'en' || k === 'vi') && typeof v === 'string' && v.trim()) {
            out[k] = v.trim();
          }
        }
        return out;
      }
    } catch {
      return {};
    }
    return {};
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if ((k === 'en' || k === 'vi') && typeof v === 'string' && v.trim()) {
        out[k] = v.trim();
      }
    }
    return out;
  }
  return {};
}

function formatSlugAsTitle(slug: string): string {
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (part.length <= 3 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)))
    .join(' ');
}

function getCanonicalSortLabel(node: { label: string; translations: Record<string, string> }): string {
  return (node.translations.en || node.label || '').trim().toLowerCase();
}

function isLegacyAppsCategory(row: RawMenuRecord): boolean {
  if (row.id === 'sys_menu_cat_apps') return true;
  const isCat = Boolean(row.isCategory);
  if (!isCat) return false;
  const t = parseTranslations(row.translations);
  const en = (t.en || row.label || '').trim().toUpperCase();
  return en === 'APP STORE' || en === 'APPS' || en === 'APPS STORE';
}

function isLegacyInstalledAppsRow(row: RawMenuRecord): boolean {
  if (row.id === 'sys_menu_apps_installed') return true;
  return normalizeNavPath(row.path) === '/apps';
}

function isDashboardRow(row: RawMenuRecord): boolean {
  return row.id === 'sys_menu_dashboard' || (Boolean(row.isSystem) && normalizeNavPath(row.path) === '/');
}

function isAppStoreRow(row: RawMenuRecord): boolean {
  return row.id === 'sys_menu_apps_store' || normalizeNavPath(row.path) === '/apps/store';
}

function classifySystemCategoryZone(row: RawMenuRecord): 'storefront' | 'system' | 'webbios' | null {
  if (row.id === 'sys_menu_cat_storefront') return 'storefront';
  if (row.id === 'sys_menu_cat_system') return 'system';
  if (row.id === 'sys_menu_cat_webbios') return 'webbios';

  if (Boolean(row.isCategory)) {
    const t = parseTranslations(row.translations);
    const labelUpper = (t.en || row.label || '').trim().toUpperCase();
    if (labelUpper === 'STOREFRONT') return 'storefront';
    if (labelUpper === 'SYSTEM') return 'system';
    if (labelUpper === 'WEBBIOS') return 'webbios';
  }
  return null;
}

function toBaseNode(
  row: RawMenuRecord,
  zone: CanonicalNavNode['zone'],
  children: CanonicalNavNode[] = []
): CanonicalNavNode {
  const translations = parseTranslations(row.translations);
  const normalizedPath = normalizeNavPath(row.path);
  let label = row.label;
  if (normalizedPath === '/apps/store') {
    if (label === 'Apps Store') label = 'App Store';
    if (translations.en === 'Apps Store') translations.en = 'App Store';
    if (!translations.en) translations.en = 'App Store';
    if (!translations.vi) translations.vi = 'Kho ứng dụng';
  }
  return {
    id: row.id,
    label,
    icon: row.icon ?? null,
    path: normalizedPath,
    parentId: row.parentId ?? null,
    permissionSlug: row.permissionSlug ?? null,
    appSlug: row.appSlug ?? null,
    position: typeof row.position === 'number' ? row.position : 0,
    isVisible: row.isVisible !== false && row.isVisible !== 0,
    isSystem: Boolean(row.isSystem),
    isCategory: Boolean(row.isCategory),
    isBeta: Boolean(row.isBeta),
    zone,
    translations,
    children,
  };
}

function buildAppNavigationGroups(
  appRows: RawMenuRecord[],
  installationsBySlug?: Map<string, InstalledAppNavMetadata>
): CanonicalNavNode[] {
  const rowsBySlug = new Map<string, RawMenuRecord[]>();

  for (const row of appRows) {
    const slug = (row.appSlug || '').trim();
    if (!slug) continue;
    // Fail-closed lifecycle check: if installation registry is provided, only active apps are visible
    if (installationsBySlug) {
      const inst = installationsBySlug.get(slug);
      if (!inst || inst.status !== 'active') continue;
    }
    // Prevent apps from injecting into reserved Core routes
    if (isReservedCoreNavigationPath(row.path)) continue;

    const list = rowsBySlug.get(slug) ?? [];
    list.push(row);
    rowsBySlug.set(slug, list);
  }

  const groups: CanonicalNavNode[] = [];

  for (const [slug, rawList] of rowsBySlug.entries()) {
    // Deduplicate by id and by normalized non-empty path
    const seenIds = new Set<string>();
    const seenPaths = new Set<string>();
    const deduped: RawMenuRecord[] = [];
    const sortedRaw = [...rawList].sort((a, b) => {
      const posDiff = (a.position ?? 0) - (b.position ?? 0);
      if (posDiff !== 0) return posDiff;
      return a.id.localeCompare(b.id);
    });

    for (const row of sortedRaw) {
      if (seenIds.has(row.id)) continue;
      const p = normalizeNavPath(row.path);
      if (p && seenPaths.has(p)) continue;
      seenIds.add(row.id);
      if (p) seenPaths.add(p);
      deduped.push(row);
    }

    if (deduped.length === 0) continue;

    const inst = installationsBySlug?.get(slug);
    const appBasePath = `/apps/${slug}`;

    // Check if the app already declared explicit parent-child links inside its own rows
    const idSet = new Set(deduped.map((r) => r.id));
    const explicitRoots = deduped.filter((r) => !r.parentId || !idSet.has(r.parentId));
    const hasExplicitHierarchy = deduped.some((r) => r.parentId && idSet.has(r.parentId));

    let groupLabel = inst?.displayName?.trim() || formatSlugAsTitle(slug);
    let groupTranslations: Record<string, string> = { en: groupLabel };
    let groupIcon: string | null = inst?.icon || null;
    let groupChildren: CanonicalNavNode[] = [];

    if (hasExplicitHierarchy && explicitRoots.length === 1) {
      const rootRow = explicitRoots[0];
      const rootTrans = parseTranslations(rootRow.translations);
      groupLabel = rootRow.label || groupLabel;
      groupTranslations = Object.keys(rootTrans).length > 0 ? rootTrans : groupTranslations;
      groupIcon = rootRow.icon || groupIcon || 'Package';

      const buildSub = (parentId: string): CanonicalNavNode[] =>
        deduped
          .filter((r) => r.parentId === parentId)
          .map((r) => toBaseNode(r, 'applications', buildSub(r.id)));

      groupChildren = buildSub(rootRow.id);
    } else {
      // Flat manifest menus: identify root entry (`/apps/<slug>`) if present
      const rootIdx = deduped.findIndex((r) => normalizeNavPath(r.path) === appBasePath);
      const rootRow = rootIdx >= 0 ? deduped[rootIdx] : null;
      const childRows = rootIdx >= 0 ? deduped.filter((_, i) => i !== rootIdx) : deduped;

      if (rootRow) {
        const rootTrans = parseTranslations(rootRow.translations);
        groupLabel = rootRow.label || groupLabel;
        groupTranslations = Object.keys(rootTrans).length > 0 ? rootTrans : groupTranslations;
        groupIcon = rootRow.icon || groupIcon || 'Package';

        if (childRows.length > 0) {
          // Multi-item app: root becomes the collapsible parent group; sub-routes are nested children
          groupChildren = childRows.map((r) => toBaseNode(r, 'applications', []));
        } else {
          // Single-item app: keep the navigable leaf inside the app's collapsible parent group
          groupChildren = [toBaseNode(rootRow, 'applications', [])];
          if (inst?.displayName && inst.displayName.trim()) {
            groupLabel = inst.displayName.trim();
            groupTranslations = { en: groupLabel, vi: rootTrans.vi || groupLabel };
          }
        }
      } else {
        // No `/apps/<slug>` root entry; synthesize parent group from installation metadata or slug
        const firstIcon = deduped.find((r) => r.icon)?.icon || null;
        groupIcon = groupIcon || firstIcon || 'Package';
        groupChildren = deduped.map((r) => toBaseNode(r, 'applications', []));
      }
    }

    if (groupChildren.length === 0) continue;

    groups.push({
      id: `app_group:${slug}`,
      label: groupLabel,
      icon: groupIcon || 'Package',
      path: '',
      parentId: null,
      permissionSlug: null,
      appSlug: slug,
      position: 0,
      isVisible: true,
      isSystem: false,
      isCategory: false,
      isAppGroup: true,
      zone: 'applications',
      translations: groupTranslations,
      children: groupChildren,
    });
  }

  // Deterministic alphabetical ordering by default English/canonical group label, tie-break by appSlug
  groups.sort((a, b) => {
    const labelDiff = getCanonicalSortLabel(a).localeCompare(getCanonicalSortLabel(b));
    if (labelDiff !== 0) return labelDiff;
    return (a.appSlug || '').localeCompare(b.appSlug || '');
  });

  return groups;
}

/**
 * Builds the canonical, zone-ordered Sidebar navigation tree from flat authorized `wb_menus` rows.
 */
export function buildCanonicalNavigationTree(params: {
  menus: RawMenuRecord[];
  installations?: InstalledAppNavMetadata[];
}): CanonicalNavNode[] {
  const { menus, installations } = params;
  const installationsBySlug = installations
    ? new Map(installations.map((inst) => [inst.slug, inst]))
    : undefined;

  // Separate app-owned rows from system/custom rows
  const appRows: RawMenuRecord[] = [];
  const coreAndCustomRows: RawMenuRecord[] = [];

  for (const row of menus) {
    if (row.isVisible === false || row.isVisible === 0) continue;
    if (isLegacyInstalledAppsRow(row)) continue;

    if (row.appSlug && !row.isSystem) {
      appRows.push(row);
    } else {
      coreAndCustomRows.push(row);
    }
  }

  // Build parent -> children map for core/custom rows, unwrapping legacy APP STORE category
  const legacyAppsCatIds = new Set(coreAndCustomRows.filter(isLegacyAppsCategory).map((r) => r.id));
  const coreVisible = coreAndCustomRows.filter((r) => !legacyAppsCatIds.has(r.id));

  const byParent = new Map<string | null, RawMenuRecord[]>();
  for (const row of coreVisible) {
    const effectiveParent =
      row.parentId && legacyAppsCatIds.has(row.parentId) ? null : (row.parentId ?? null);
    const list = byParent.get(effectiveParent) ?? [];
    list.push(row);
    byParent.set(effectiveParent, list);
  }

  const sortRows = (rows: RawMenuRecord[]) =>
    [...rows].sort((a, b) => {
      const posDiff = (a.position ?? 0) - (b.position ?? 0);
      if (posDiff !== 0) return posDiff;
      return a.id.localeCompare(b.id);
    });

  const buildSubtree = (parentId: string, zone: CanonicalNavNode['zone']): CanonicalNavNode[] => {
    const children = sortRows(byParent.get(parentId) ?? []);
    return children.map((child) => toBaseNode(child, zone, buildSubtree(child.id, zone)));
  };

  const roots = sortRows(byParent.get(null) ?? []);

  let dashboardNode: CanonicalNavNode | null = null;
  let appStoreNode: CanonicalNavNode | null = null;
  const storefrontNodes: CanonicalNavNode[] = [];
  const customNodes: CanonicalNavNode[] = [];
  const systemNodes: CanonicalNavNode[] = [];
  const webbiosNodes: CanonicalNavNode[] = [];

  for (const root of roots) {
    if (isDashboardRow(root)) {
      if (!dashboardNode) {
        dashboardNode = toBaseNode(root, 'dashboard', []);
        dashboardNode.parentId = null;
        dashboardNode.position = 1;
      }
      continue;
    }

    if (isAppStoreRow(root)) {
      if (!appStoreNode) {
        appStoreNode = toBaseNode(root, 'app_store', []);
        appStoreNode.parentId = null;
        appStoreNode.position = 2;
      }
      continue;
    }

    const catZone = classifySystemCategoryZone(root);
    if (catZone === 'storefront') {
      const children = buildSubtree(root.id, 'storefront');
      if (children.length > 0) storefrontNodes.push(toBaseNode(root, 'storefront', children));
      continue;
    }
    if (catZone === 'system') {
      const children = buildSubtree(root.id, 'system');
      if (children.length > 0) systemNodes.push(toBaseNode(root, 'system', children));
      continue;
    }
    if (catZone === 'webbios') {
      const children = buildSubtree(root.id, 'webbios');
      if (children.length > 0) webbiosNodes.push(toBaseNode(root, 'webbios', children));
      continue;
    }

    // Any remaining non-reserved custom root menu
    if (!root.isSystem && isReservedCoreNavigationPath(root.path)) continue;
    const children = buildSubtree(root.id, 'custom');
    customNodes.push(toBaseNode(root, 'custom', children));
  }

  // Zone 3: Dynamic application-owned collapsible parent groups
  const appGroups = buildAppNavigationGroups(appRows, installationsBySlug);

  // Assemble exact canonical zone order:
  // 1. Dashboard -> 2. App Store -> 3. Applications -> 4. Storefront & Custom -> 5. System -> 6. WebbiOS
  const result: CanonicalNavNode[] = [];
  if (dashboardNode) result.push(dashboardNode);
  if (appStoreNode) result.push(appStoreNode);
  result.push(...appGroups);
  result.push(...storefrontNodes);
  result.push(...customNodes);
  result.push(...systemNodes);
  result.push(...webbiosNodes);

  return result;
}
