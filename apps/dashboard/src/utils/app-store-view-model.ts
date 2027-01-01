import {
  isMaterialPreviewActionable,
  isOperationActivelyPolling,
  type LifecycleOperationRecord,
  type SanitizedMaterialSummary,
} from './lifecycle-policy';
import type { ExecutorPrerequisiteSummary } from '../components/lifecycle/MaterialEffectsSummary';

export interface CatalogAppRecord {
  slug: string;
  name?: string;
  version?: string;
  latestVersion?: string;
  publisher?: string;
  developerName?: string;
  icon?: string;
  iconBgColor?: string;
  description?: string;
  descriptions?: Record<string, string>;
  status?: string;
  availableVersions?: string[];
  planReady?: boolean;
  bundleSha256?: string | null;
  materialPreview?: SanitizedMaterialSummary | null;
  executorPrerequisite?: ExecutorPrerequisiteSummary | null;
}

export interface InstalledAppRecord {
  slug: string;
  name?: string;
  publisher?: string;
  developerName?: string;
  icon?: string;
  iconBgColor?: string;
  description?: string;
  descriptions?: Record<string, string>;
  desiredVersion: string;
  observedVersion: string | null;
  status: string;
  workerUrl?: string | null;
  originHost?: string | null;
  activeResourcesCount?: number;
  retainedResourcesCount?: number;
  metadataCorrupt?: boolean;
  permissions?: string[];
  dependencies?: { required?: Array<{ slug: string; versionRange?: string }>; optional?: Array<{ slug: string }> };
}

export type AppStoreFilter = 'all' | 'installed' | 'updates';
export type InstalledDimension = 'not_installed' | 'installed' | 'uninstalled';
export type EnabledDimension = 'active' | 'disabled' | 'recovery_required' | 'none';
export type OperationDimension = 'idle' | 'in_progress' | 'planned' | 'failed' | 'recovery_required';

export type PrimaryActionKind =
  | 'install'
  | 'update'
  | 'enable'
  | 'details'
  | 'reinstall'
  | 'in_progress'
  | 'view_details_recovery';

export type SecondaryActionKind = 'details' | 'enable' | 'disable' | 'uninstall' | 'reinstall';

export interface UnifiedAppItem {
  slug: string;
  name: string;
  publisher: string;
  developerName: string;
  icon: string | null;
  iconBgColor: string | null;
  description: string;
  descriptions: Record<string, string> | null;
  displayDescription: string;
  catalogVersion: string | null;
  installedVersion: string | null;
  displayVersion: string;
  inCatalog: boolean;
  catalogRevoked: boolean;
  installedState: InstalledDimension;
  enabledState: EnabledDimension;
  updateAvailable: boolean;
  updateVersion: string | null;
  operationState: OperationDimension;
  latestOp: LifecycleOperationRecord | null;
  bundleSha256: string | null;
  materialPreview: SanitizedMaterialSummary | null;
  executorPrerequisite: ExecutorPrerequisiteSummary | null;
  materialActionable: boolean;
  installedRecord: InstalledAppRecord | null;
  catalogRecord: CatalogAppRecord | null;
  primaryAction: PrimaryActionKind;
  secondaryActions: SecondaryActionKind[];
}

export function compareSemVerLite(a: string, b: string): number {
  const parse = (raw: string) => {
    const clean = raw.trim().replace(/^v/, '').split('+')[0];
    const [core, pre] = clean.split('-', 2);
    const nums = core.split('.').map((n) => Number.parseInt(n, 10) || 0);
    return { major: nums[0] ?? 0, minor: nums[1] ?? 0, patch: nums[2] ?? 0, pre: pre ? pre.split('.') : [] };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null && na !== nb) return na > nb ? 1 : -1;
    if (ia !== ib) return ia > ib ? 1 : -1;
  }
  return 0;
}

/**
 * Removes trailing infrastructure/transport parenthetical qualifiers from customer-facing card descriptions
 * without hardcoding any application-specific names or copy.
 */
export function sanitizeCustomerDescription(raw?: string | null): string {
  if (!raw || typeof raw !== 'string') return '';
  return raw
    .replace(/\s*\([^)]*(?:Free Domain|Custom Domain|transport|workers\.dev|Cloudflare)[^)]*\)\.?/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const SAFE_HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
export const FIRST_PARTY_DEVELOPER_NAME = 'WebbiOS Team';

export function normalizeSafeHexColor(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return SAFE_HEX_COLOR_RE.test(trimmed) ? trimmed.toUpperCase() : null;
}

export function resolveDeveloperDisplayName(
  developerName?: string | null,
  publisher?: string | null
): string {
  const cleanDev = typeof developerName === 'string' ? developerName.trim() : '';
  if (cleanDev) return cleanDev;
  const cleanPub = typeof publisher === 'string' ? publisher.trim() : '';
  if (!cleanPub || cleanPub === 'first-party' || cleanPub === 'WebbiOS') {
    return FIRST_PARTY_DEVELOPER_NAME;
  }
  return cleanPub;
}

export function resolveLocalizedAppDescription(
  descriptions: Record<string, string> | null | undefined,
  fallbackDescription: string | null | undefined,
  language?: string | null
): string {
  if (descriptions && typeof descriptions === 'object') {
    const rawLang = typeof language === 'string' ? language.trim() : '';
    const baseLang = rawLang.split('-')[0]?.toLowerCase() || 'en';
    const candidates = [rawLang, baseLang, 'en'];
    for (const key of candidates) {
      if (key && typeof descriptions[key] === 'string' && descriptions[key].trim()) {
        return descriptions[key].trim();
      }
    }
    const firstNonEmpty = Object.values(descriptions).find((v) => typeof v === 'string' && v.trim());
    if (firstNonEmpty) return firstNonEmpty.trim();
  }
  return typeof fallbackDescription === 'string' ? fallbackDescription.trim() : '';
}

export function resolveOperationDimension(op: LifecycleOperationRecord | null): OperationDimension {
  if (!op) return 'idle';
  if (op.state === 'recovery_required') return 'recovery_required';
  if (isOperationActivelyPolling(op)) return 'in_progress';
  if (op.state === 'planned') return 'planned';
  if (op.state === 'failed') return 'failed';
  return 'idle';
}

export function reconcileUnifiedApps(params: {
  catalogApps: readonly CatalogAppRecord[];
  installedApps: readonly InstalledAppRecord[];
  operations: readonly LifecycleOperationRecord[];
  canManageApps: boolean;
  language?: string;
}): UnifiedAppItem[] {
  const { catalogApps, installedApps, operations, canManageApps, language = 'en' } = params;
  const catalogMap = new Map<string, CatalogAppRecord>();
  for (const c of catalogApps) {
    if (c?.slug) catalogMap.set(c.slug, c);
  }
  const installedMap = new Map<string, InstalledAppRecord>();
  for (const inst of installedApps) {
    if (inst?.slug) installedMap.set(inst.slug, inst);
  }
  const latestOpBySlug = new Map<string, LifecycleOperationRecord>();
  for (const op of operations) {
    if (op?.targetSlug && !latestOpBySlug.has(op.targetSlug)) {
      latestOpBySlug.set(op.targetSlug, op);
    }
  }

  const allSlugs = new Set<string>([...catalogMap.keys(), ...installedMap.keys()]);
  const items: UnifiedAppItem[] = [];

  for (const slug of allSlugs) {
    const cat = catalogMap.get(slug) ?? null;
    const inst = installedMap.get(slug) ?? null;
    const latestOp = latestOpBySlug.get(slug) ?? null;

    const catalogRevoked = cat?.status === 'revoked';
    const catalogVersion = cat ? (cat.latestVersion || cat.version || null) : null;
    const isUninstalledRecord = inst?.status === 'uninstalled';
    const installedState: InstalledDimension = !inst
      ? 'not_installed'
      : isUninstalledRecord
        ? 'uninstalled'
        : 'installed';

    const installedVersion =
      installedState === 'installed' && inst ? inst.observedVersion || inst.desiredVersion || null : null;

    const enabledState: EnabledDimension =
      installedState !== 'installed' || !inst
        ? 'none'
        : inst.status === 'active'
          ? 'active'
          : inst.status === 'disabled'
            ? 'disabled'
            : inst.status === 'recovery_required'
              ? 'recovery_required'
              : 'active';

    const operationState = resolveOperationDimension(latestOp);

    const updateAvailable =
      installedState === 'installed' &&
      !catalogRevoked &&
      Boolean(catalogVersion && installedVersion && compareSemVerLite(catalogVersion, installedVersion) > 0);

    const materialActionable = isMaterialPreviewActionable(cat?.materialPreview ?? null);

    let primaryAction: PrimaryActionKind = 'details';
    if (operationState === 'in_progress') {
      primaryAction = 'in_progress';
    } else if (operationState === 'recovery_required' || enabledState === 'recovery_required') {
      primaryAction = 'view_details_recovery';
    } else if (updateAvailable) {
      primaryAction = 'update';
    } else if (installedState === 'installed' && enabledState === 'disabled') {
      primaryAction = 'enable';
    } else if (installedState === 'installed') {
      primaryAction = 'details';
    } else if (installedState === 'uninstalled') {
      primaryAction = 'reinstall';
    } else {
      primaryAction = 'install';
    }

    const secondaryActions: SecondaryActionKind[] = ['details'];
    const mutationBlocked = operationState === 'in_progress' || operationState === 'recovery_required';
    if (canManageApps && !mutationBlocked) {
      if (installedState === 'installed') {
        if (enabledState === 'active') secondaryActions.push('disable');
        if (enabledState === 'disabled') secondaryActions.push('enable');
        secondaryActions.push('uninstall');
      } else if (installedState === 'uninstalled' && cat && !catalogRevoked && materialActionable) {
        secondaryActions.push('reinstall');
      }
    }

    const mergedDescriptions = cat?.descriptions ?? inst?.descriptions ?? null;
    const rawDesc = resolveLocalizedAppDescription(
      mergedDescriptions,
      cat?.description || inst?.description || '',
      language
    );
    const publisher = cat?.publisher || inst?.publisher || 'first-party';
    const developerName = resolveDeveloperDisplayName(
      cat?.developerName || inst?.developerName,
      publisher
    );
    const icon = (cat?.icon || inst?.icon || '').trim().toLowerCase() || null;
    const iconBgColor = normalizeSafeHexColor(cat?.iconBgColor || inst?.iconBgColor);
    items.push({
      slug,
      name: cat?.name || inst?.name || slug,
      publisher,
      developerName,
      icon,
      iconBgColor,
      description: rawDesc,
      descriptions: mergedDescriptions,
      displayDescription: sanitizeCustomerDescription(rawDesc),
      catalogVersion,
      installedVersion,
      displayVersion: installedVersion || catalogVersion || 'unknown',
      inCatalog: Boolean(cat),
      catalogRevoked,
      installedState,
      enabledState,
      updateAvailable,
      updateVersion: updateAvailable ? catalogVersion : null,
      operationState,
      latestOp,
      bundleSha256: cat?.bundleSha256 ?? null,
      materialPreview: cat?.materialPreview ?? null,
      executorPrerequisite: cat?.executorPrerequisite ?? null,
      materialActionable,
      installedRecord: inst,
      catalogRecord: cat,
      primaryAction,
      secondaryActions,
    });
  }

  return items.sort((a, b) => a.name.localeCompare(b.name));
}

export function computeAppStoreCounts(items: readonly UnifiedAppItem[]): {
  all: number;
  installed: number;
  updates: number;
} {
  let installed = 0;
  let updates = 0;
  for (const item of items) {
    if (item.installedState === 'installed') installed += 1;
    if (item.updateAvailable) updates += 1;
  }
  return { all: items.length, installed, updates };
}

export function filterUnifiedApps(
  items: readonly UnifiedAppItem[],
  filter: AppStoreFilter,
  query: string
): UnifiedAppItem[] {
  const q = query.trim().toLowerCase();
  return items.filter((item) => {
    if (filter === 'installed' && item.installedState !== 'installed') return false;
    if (filter === 'updates' && !item.updateAvailable) return false;
    if (!q) return true;
    return (
      item.name.toLowerCase().includes(q) ||
      item.slug.toLowerCase().includes(q) ||
      item.displayDescription.toLowerCase().includes(q) ||
      item.developerName.toLowerCase().includes(q) ||
      item.publisher.toLowerCase().includes(q)
    );
  });
}

export function parseAppStoreFilterParam(raw: string | null | undefined): AppStoreFilter {
  const clean = (raw || '').trim().toLowerCase();
  if (clean === 'installed') return 'installed';
  if (clean === 'updates') return 'updates';
  return 'all';
}

export interface AccessibleAppMenuEntry {
  readonly slug: string;
  readonly label: string;
  readonly path: string;
  readonly translations?: Record<string, string>;
}

const RESERVED_APP_MENU_PATHS = new Set(['/apps/store', '/apps/installed', '/apps/updates']);

/**
 * Extracts the first accessible page per App slug from `webbios.menus.getMenus()` rows.
 * Never constructs paths from slugs and never hardcodes App lists.
 */
export function extractAccessibleAppMenuEntries(rows: unknown): AccessibleAppMenuEntry[] {
  if (!Array.isArray(rows)) return [];
  const seen = new Set<string>();
  const entries: AccessibleAppMenuEntry[] = [];

  const collect = (items: unknown[]) => {
    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const r = raw as {
        path?: unknown;
        label?: unknown;
        translations?: unknown;
        children?: unknown;
      };
      const p = typeof r.path === 'string' ? r.path.trim() : '';
      if (p.startsWith('/apps/') && !RESERVED_APP_MENU_PATHS.has(p)) {
        const slug = p.split('/')[2] || '';
        if (slug && !seen.has(slug)) {
          seen.add(slug);
          const translations =
            r.translations && typeof r.translations === 'object' && !Array.isArray(r.translations)
              ? (r.translations as Record<string, string>)
              : undefined;
          const label = typeof r.label === 'string' && r.label.trim() ? r.label.trim() : slug;
          entries.push({ slug, label, path: p, translations });
        }
      }
      if (Array.isArray(r.children) && r.children.length > 0) {
        collect(r.children);
      }
    }
  };

  collect(rows);
  return entries;
}
