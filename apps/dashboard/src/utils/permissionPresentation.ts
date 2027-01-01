/**
 * Shared plain-text presentation helper for Core and App permissions across
 * Roles, Users, and API Keys screens.
 */

export interface PermissionLike {
  id: string;
  slug: string;
  name?: string | null;
  description?: string | null;
  groupName?: string | null;
  translations?: unknown;
}

interface ParsedPermissionMeta {
  names?: { vi?: string; en?: string };
  descriptions?: { vi?: string; en?: string };
  audience?: 'person' | 'system';
  ownerOnly?: boolean;
  declared?: boolean;
}

function parseMeta(raw: unknown): ParsedPermissionMeta {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as ParsedPermissionMeta)
        : {};
    } catch {
      return {};
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as ParsedPermissionMeta;
  }
  return {};
}

function sanitizePlain(val: unknown): string {
  if (typeof val !== 'string') return '';
  return val.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
}

export function isSystemPermission(perm: PermissionLike): boolean {
  const meta = parseMeta(perm.translations);
  return meta.audience === 'system';
}

export function isUndeclaredPermission(perm: PermissionLike): boolean {
  const meta = parseMeta(perm.translations);
  return meta.declared === false;
}

export function isOwnerOnlyPermission(perm: PermissionLike): boolean {
  const meta = parseMeta(perm.translations);
  return meta.ownerOnly === true;
}

export function getPermissionDisplayName(perm: PermissionLike, isVi: boolean): string {
  const meta = parseMeta(perm.translations);
  const localized = isVi
    ? sanitizePlain(meta.names?.vi) || sanitizePlain(meta.names?.en)
    : sanitizePlain(meta.names?.en) || sanitizePlain(meta.names?.vi);
  if (localized) return localized;
  return sanitizePlain(perm.name) || perm.slug;
}

export function getPermissionDisplayDescription(perm: PermissionLike, isVi: boolean): string {
  const meta = parseMeta(perm.translations);
  const localized = isVi
    ? sanitizePlain(meta.descriptions?.vi) || sanitizePlain(meta.descriptions?.en)
    : sanitizePlain(meta.descriptions?.en) || sanitizePlain(meta.descriptions?.vi);
  if (localized) return localized;
  const fallback = sanitizePlain(perm.description);
  if (fallback && fallback !== perm.slug) return fallback;
  return '';
}

export function getOwnerOnlyPermissionBadge(isVi: boolean): string {
  return isVi ? 'Chỉ chủ sở hữu dùng được' : 'Only the owner can use this';
}

/**
 * Select all visible permissions while preserving any existing hidden
 * (e.g. `audience: 'system'` or `declared: false`) grants on the role.
 */
export function selectAllVisiblePermissions(currentIds: string[], visibleIds: string[]): string[] {
  const merged = new Set(currentIds);
  for (const id of visibleIds) merged.add(id);
  return Array.from(merged);
}

/**
 * Unselect all visible permissions while preserving any existing hidden
 * (e.g. `audience: 'system'` or `declared: false`) grants on the role.
 */
export function unselectAllVisiblePermissions(currentIds: string[], visibleIds: string[]): string[] {
  const visibleSet = new Set(visibleIds);
  return currentIds.filter((id) => !visibleSet.has(id));
}
