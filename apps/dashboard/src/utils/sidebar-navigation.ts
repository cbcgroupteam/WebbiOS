/**
 * Pure Sidebar Navigation Helpers (WB-47-UX-01 Addendum).
 *
 * - Resolves Lucide icon names from PascalCase, kebab-case, snake_case, or lowercase.
 * - Enforces defense-in-depth canonical navigation zone order:
 *     1. Dashboard -> 2. App Store -> 3. Application Groups -> 4. Storefront/Custom -> 5. System -> 6. WebbiOS
 * - Computes active route matching and ancestor group auto-expansion.
 */

export interface SidebarNavNode {
  id: string;
  label: string;
  path?: string;
  iconName?: string | null;
  appSlug?: string | null;
  zone?: string;
  isCategory?: boolean;
  isAppGroup?: boolean;
  isBeta?: boolean;
  position?: number;
  permission?: string;
  translations?: Record<string, string>;
  children?: SidebarNavNode[];
}

export const SIDEBAR_EXPANDED_STORAGE_KEY = 'webbios_sidebar_expanded_menus';

const ICON_ALIASES: Record<string, string> = {
  box: 'Box',
  boxes: 'Boxes',
  package: 'Package',
  grid: 'LayoutGrid',
  store: 'Store',
  home: 'Home',
  users: 'Users',
  user: 'User',
  wrench: 'Wrench',
  settings: 'Settings',
  'shopping-bag': 'ShoppingBag',
  'shopping-cart': 'ShoppingCart',
  'refresh-cw': 'RefreshCw',
  'file-text': 'FileText',
  'shield-check': 'ShieldCheck',
  'database-backup': 'DatabaseBackup',
  'pie-chart': 'PieChart',
  'terminal-square': 'TerminalSquare',
  'clipboard-list': 'ClipboardList',
  ticket: 'Ticket',
  layers: 'Layers',
  briefcase: 'Briefcase',
  tag: 'Tag',
  tags: 'Tags',
  image: 'Image',
  key: 'Key',
  lock: 'Lock',
  shield: 'Shield',
  menu: 'Menu',
  clock: 'Clock',
  activity: 'Activity',
  sparkles: 'Sparkles',
};

export function resolveLucideIconName(
  rawIcon: string | null | undefined,
  fallback?: string
): string | null {
  if (!rawIcon || typeof rawIcon !== 'string' || !rawIcon.trim()) {
    return fallback ?? null;
  }
  const trimmed = rawIcon.trim();
  const lower = trimmed.toLowerCase();
  if (ICON_ALIASES[lower]) {
    return ICON_ALIASES[lower];
  }
  // Already PascalCase (e.g. "ShieldCheck", "LayoutGrid")
  if (/^[A-Z][A-Za-z0-9]*$/.test(trimmed)) {
    return trimmed;
  }
  // Convert kebab-case or snake_case to PascalCase
  return trimmed
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join('');
}

export function normalizeSidebarPath(rawPath: string | null | undefined): string {
  if (!rawPath || typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const withSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, '') : withSlash;
}

export function isMenuItemRouteActive(
  itemPath: string | null | undefined,
  pathname: string
): boolean {
  const target = normalizeSidebarPath(itemPath);
  const current = normalizeSidebarPath(pathname) || '/';
  if (!target) return false;
  if (target === '/') return current === '/';
  if (current === target) return true;
  return current.startsWith(`${target}/`);
}

export function findActiveAncestorIds<T extends { id: string; path?: string; children?: T[] }>(
  items: readonly T[],
  pathname: string
): string[] {
  const ancestors = new Set<string>();

  const visit = (node: T, trail: string[]): boolean => {
    const selfActive = isMenuItemRouteActive(node.path, pathname);
    let childActive = false;
    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        if (visit(child, [...trail, node.id])) {
          childActive = true;
        }
      }
    }
    if (selfActive || childActive) {
      for (const id of trail) {
        ancestors.add(id);
      }
      if (childActive) {
        ancestors.add(node.id);
      }
      return true;
    }
    return false;
  };

  for (const item of items) {
    visit(item, []);
  }
  return Array.from(ancestors);
}

function getZoneRank(node: SidebarNavNode): number {
  const p = normalizeSidebarPath(node.path);
  if (node.zone === 'dashboard' || node.id === 'sys_menu_dashboard' || p === '/') return 1;
  if (node.zone === 'workspace' || node.id === 'sys_menu_workspace' || p === '/workspace') return 1.5;
  if (node.zone === 'app_store' || node.id === 'sys_menu_apps_store' || p === '/apps/store') return 2;
  if (node.zone === 'applications' || node.isAppGroup || (node.appSlug && !node.isCategory)) return 3;

  const upper = (node.translations?.en || node.label || '').trim().toUpperCase();
  if (node.zone === 'storefront' || node.id === 'sys_menu_cat_storefront' || (node.isCategory && upper === 'STOREFRONT')) {
    return 4;
  }
  if (node.zone === 'system' || node.id === 'sys_menu_cat_system' || (node.isCategory && upper === 'SYSTEM')) {
    return 6;
  }
  if (node.zone === 'webbios' || node.id === 'sys_menu_cat_webbios' || (node.isCategory && upper === 'WEBBIOS')) {
    return 7;
  }
  return 5; // custom non-reserved menus between Storefront and System
}

function isLegacyAppsCategoryNode(node: SidebarNavNode): boolean {
  if (node.id === 'sys_menu_cat_apps') return true;
  if (!node.isCategory) return false;
  const upper = (node.translations?.en || node.label || '').trim().toUpperCase();
  return upper === 'APP STORE' || upper === 'APPS' || upper === 'APPS STORE';
}

function isLegacyInstalledNode(node: SidebarNavNode): boolean {
  return node.id === 'sys_menu_apps_installed' || normalizeSidebarPath(node.path) === '/apps';
}

/**
 * Defense-in-depth canonical zone normalization on the client side.
 */
export function normalizeSidebarMenuTree<T extends SidebarNavNode>(items: readonly T[]): T[] {
  const unwrapped: T[] = [];

  for (const item of items) {
    if (isLegacyInstalledNode(item)) continue;
    if (isLegacyAppsCategoryNode(item)) {
      if (Array.isArray(item.children)) {
        for (const child of item.children) {
          if (!isLegacyInstalledNode(child)) {
            unwrapped.push(child as T);
          }
        }
      }
      continue;
    }
    const nextChildren = Array.isArray(item.children)
      ? (item.children.filter((c) => !isLegacyInstalledNode(c)) as T[])
      : [];
    unwrapped.push({ ...item, children: nextChildren });
  }

  return unwrapped.sort((a, b) => {
    const rankDiff = getZoneRank(a) - getZoneRank(b);
    if (rankDiff !== 0) return rankDiff;
    if (getZoneRank(a) === 3) {
      const aLabel = (a.translations?.en || a.label || '').trim().toLowerCase();
      const bLabel = (b.translations?.en || b.label || '').trim().toLowerCase();
      const cmp = aLabel.localeCompare(bLabel);
      if (cmp !== 0) return cmp;
      return (a.appSlug || a.id).localeCompare(b.appSlug || b.id);
    }
    const posDiff = (a.position ?? 0) - (b.position ?? 0);
    if (posDiff !== 0) return posDiff;
    return a.id.localeCompare(b.id);
  });
}

export function loadPersistedExpandedMenus(storage: Storage | null | undefined): Record<string, boolean> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(SIDEBAR_EXPANDED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const out: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === 'boolean') out[k] = v;
      }
      return out;
    }
  } catch {
    return {};
  }
  return {};
}

export function savePersistedExpandedMenus(
  storage: Storage | null | undefined,
  state: Record<string, boolean>
): void {
  if (!storage) return;
  try {
    storage.setItem(SIDEBAR_EXPANDED_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Ensures the thin `/workspace` entry is present once alongside existing menus
 * without altering any locked system menu IDs or existing App menus.
 */
export function ensureWorkspaceNavItem<T extends SidebarNavNode>(
  items: readonly T[],
  workspaceLabel: string,
  iconNode?: unknown
): T[] {
  const exists = items.some(
    (n) => n.id === 'sys_menu_workspace' || normalizeSidebarPath(n.path) === '/workspace'
  );
  if (exists) return [...items];
  return [
    ...items,
    {
      id: 'sys_menu_workspace',
      label: workspaceLabel,
      path: '/workspace',
      iconName: 'Sparkles',
      ...(iconNode !== undefined ? { icon: iconNode } : {}),
      zone: 'workspace',
      position: 1,
      translations: {
        en: 'Workspace',
        vi: 'Không gian làm việc',
      },
      children: [],
    } as unknown as T,
  ];
}
