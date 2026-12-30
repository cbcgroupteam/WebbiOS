/**
 * Shared localization and error-sanitization helpers for Admin screens (Users, Roles, API Keys, Audit Log).
 */

const ROLE_LABELS: Record<string, { vi: string; en: string }> = {
  owner: { vi: 'Chủ sở hữu', en: 'Owner' },
  admin: { vi: 'Quản trị viên', en: 'Administrator' },
  editor: { vi: 'Biên tập viên', en: 'Editor' },
  staff: { vi: 'Nhân viên', en: 'Staff' },
};

const PERMISSION_LABELS: Record<string, { vi: string; en: string }> = {
  'dashboard:view': { vi: 'Xem bảng điều khiển', en: 'View dashboard' },
  'users:view': { vi: 'Xem danh sách tài khoản', en: 'View users' },
  'users:manage': { vi: 'Thêm, sửa, khóa tài khoản', en: 'Manage users' },
  'roles:view': { vi: 'Xem vai trò', en: 'View roles' },
  'roles:manage': { vi: 'Thêm, sửa, xóa vai trò', en: 'Manage roles' },
  'permissions:view': { vi: 'Xem danh sách quyền', en: 'View permissions' },
  'permissions:manage': { vi: 'Quản lý danh sách quyền', en: 'Manage permissions' },
  'api_keys:view': { vi: 'Xem khóa API', en: 'View API keys' },
  'api_keys:manage': { vi: 'Tạo và thu hồi khóa API', en: 'Manage API keys' },
  'audit:view': { vi: 'Xem nhật ký hoạt động', en: 'View audit log' },
  'apps:view': { vi: 'Xem ứng dụng', en: 'View apps' },
  'apps:manage': { vi: 'Quản lý ứng dụng', en: 'Manage apps' },
  'media:view': { vi: 'Xem thư viện tệp', en: 'View media' },
  'media:upload': { vi: 'Tải tệp lên thư viện', en: 'Upload media' },
  'media:delete': { vi: 'Xóa tệp khỏi thư viện', en: 'Delete media' },
  'menus:view': { vi: 'Xem thanh điều hướng', en: 'View navigation' },
  'menus:manage': { vi: 'Quản lý thanh điều hướng', en: 'Manage navigation' },
  'settings:view': { vi: 'Xem cài đặt hệ thống', en: 'View settings' },
  'settings:edit': { vi: 'Thay đổi cài đặt và cập nhật', en: 'Edit settings & updates' },
};

const RESOURCE_LABELS: Record<string, { vi: string; en: string }> = {
  user: { vi: 'tài khoản', en: 'user' },
  role: { vi: 'vai trò', en: 'role' },
  permission: { vi: 'quyền', en: 'permission' },
  api_key: { vi: 'khóa API', en: 'API key' },
  setting: { vi: 'cài đặt', en: 'setting' },
  media: { vi: 'tệp phương tiện', en: 'media file' },
  theme: { vi: 'giao diện', en: 'theme' },
  app: { vi: 'ứng dụng', en: 'app' },
  menu: { vi: 'thanh điều hướng', en: 'menu' },
};

const ERROR_CODE_MESSAGES: Record<string, { vi: string; en: string }> = {
  OWNER_ONLY: {
    vi: 'Chỉ Chủ sở hữu mới có quyền thực hiện thao tác này.',
    en: 'Only an Owner may perform this action.',
  },
  FORBIDDEN_TARGET_SCOPE: {
    vi: 'Bạn không thể thao tác với tài khoản có nhiều quyền hơn bạn.',
    en: 'You cannot modify an account that holds permissions you do not have.',
  },
  FORBIDDEN_PERMISSION_GRANT: {
    vi: 'Không thể cấp quyền hoặc vai trò mà bạn không sở hữu.',
    en: 'Cannot grant a role or permission that you do not hold.',
  },
  FORBIDDEN_ROLE_SCOPE: {
    vi: 'Bạn không thể sửa vai trò có chứa quyền mà bạn không sở hữu.',
    en: 'Cannot edit a role that contains permissions you do not hold.',
  },
  LAST_ACTIVE_OWNER_REQUIRED: {
    vi: 'Hệ thống phải luôn có ít nhất một Chủ sở hữu đang hoạt động.',
    en: 'At least one active Owner must remain.',
  },
  CANNOT_LOCK_SELF: {
    vi: 'Bạn không thể tự khóa tài khoản của chính mình.',
    en: 'You cannot lock your own account.',
  },
  PASSWORD_TOO_SHORT: {
    vi: 'Mật khẩu phải có ít nhất 8 ký tự.',
    en: 'Password must be at least 8 characters.',
  },
  WILDCARD_SCOPE_FORBIDDEN: {
    vi: 'Không cho phép tạo khóa API toàn quyền.',
    en: 'Full-access wildcard scope is not allowed.',
  },
  MEDIA_STORAGE_NOT_CONFIGURED: {
    vi: 'Kho lưu trữ hình ảnh chưa được cấu hình trên hệ thống này.',
    en: 'Image storage is not configured on this instance.',
  },
};

export function localizeBilingualText(text: string | null | undefined, isVi: boolean): string {
  const trimmed = (text || '').trim();
  if (!trimmed) return '';
  if (trimmed.includes('|')) {
    const [viPart, enPart] = trimmed.split('|').map((s) => s.trim());
    return isVi ? viPart || enPart || trimmed : enPart || viPart || trimmed;
  }
  return trimmed;
}

export function localizeRoleName(
  slug: string | null | undefined,
  fallbackName: string | null | undefined,
  isVi: boolean
): string {
  const norm = (slug || '').trim().toLowerCase();
  if (norm && ROLE_LABELS[norm]) {
    // Only override if fallback is empty or matches default English name
    const def = ROLE_LABELS[norm];
    const fb = (fallbackName || '').trim();
    if (!fb || fb.toLowerCase() === def.en.toLowerCase() || fb.toLowerCase() === norm) {
      return isVi ? def.vi : def.en;
    }
  }
  return (fallbackName || slug || '').trim();
}

export function localizePermissionLabel(
  slug: string,
  fallbackName: string | null | undefined,
  description: string | null | undefined,
  isVi: boolean
): string {
  const norm = (slug || '').trim();
  if (PERMISSION_LABELS[norm]) {
    return isVi ? PERMISSION_LABELS[norm].vi : PERMISSION_LABELS[norm].en;
  }
  const fromDesc = localizeBilingualText(description, isVi);
  if (fromDesc) return fromDesc;
  return (fallbackName || norm).trim();
}

export function localizeResourceType(resourceType: string | null | undefined, isVi: boolean): string {
  const norm = (resourceType || '').trim().toLowerCase();
  if (norm && RESOURCE_LABELS[norm]) {
    return isVi ? RESOURCE_LABELS[norm].vi : RESOURCE_LABELS[norm].en;
  }
  return norm || (isVi ? 'mục' : 'item');
}

export function sanitizeAdminError(
  errOrRes: unknown,
  fallbackVi: string,
  fallbackEn: string,
  isVi: boolean
): string {
  const fallback = isVi ? fallbackVi : fallbackEn;
  if (!errOrRes) return fallback;

  const obj = typeof errOrRes === 'object' ? (errOrRes as Record<string, unknown>) : null;
  const code =
    (typeof obj?.error_code === 'string' && obj.error_code) ||
    (typeof (obj?.data as any)?.error_code === 'string' && (obj?.data as any).error_code) ||
    (typeof (obj?.response as any)?.data?.error_code === 'string' && (obj?.response as any).data.error_code) ||
    '';
  if (code === 'ROLE_IN_USE') {
    const rawCount =
      obj?.userCount ?? (obj?.data as any)?.userCount ?? (obj?.response as any)?.data?.userCount;
    const count = typeof rawCount === 'number' && Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : null;
    if (count !== null) {
      return isVi
        ? `Không thể xóa vai trò này vì đang được gán cho ${count} tài khoản.`
        : `Cannot delete this role because it is assigned to ${count} ${count === 1 ? 'user' : 'users'}.`;
    }
    return isVi
      ? 'Không thể xóa vai trò đang được gán cho tài khoản.'
      : 'Cannot delete a role that is assigned to users.';
  }
  if (code && ERROR_CODE_MESSAGES[code]) {
    return isVi ? ERROR_CODE_MESSAGES[code].vi : ERROR_CODE_MESSAGES[code].en;
  }

  const rawMsg =
    (typeof errOrRes === 'string' && errOrRes) ||
    (typeof obj?.error === 'string' && obj.error) ||
    (typeof obj?.message === 'string' && obj.message) ||
    '';

  if (!rawMsg) return fallback;
  // Never show internal SQL/D1/stack errors to the user
  if (/D1_ERROR|SQLITE_|constraint failed|SyntaxError|TypeError|Failed to fetch|NetworkError/i.test(rawMsg)) {
    if (/UNIQUE constraint failed/i.test(rawMsg)) {
      return isVi ? 'Giá trị này đã tồn tại trong hệ thống.' : 'This value already exists.';
    }
    return fallback;
  }
  // Map common English API error strings to Vietnamese when UI is Vietnamese
  if (isVi) {
    if (/email must be unique/i.test(rawMsg)) return 'Email này đã được sử dụng.';
    if (/slug must be unique/i.test(rawMsg)) return 'Mã vai trò này đã tồn tại.';
    if (/user not found/i.test(rawMsg)) return 'Không tìm thấy tài khoản.';
    if (/role not found/i.test(rawMsg)) return 'Không tìm thấy vai trò.';
    if (/assigned to one or more users|in use/i.test(rawMsg)) {
      return 'Không thể xóa vai trò đang được gán cho tài khoản.';
    }
    if (/forbidden|permission|not authorized|403/i.test(rawMsg)) {
      return 'Bạn không có quyền thực hiện thao tác này.';
    }
    // If raw message is purely ASCII English and not recognized, show clean Vietnamese fallback
    if (/^[\x20-\x7E]+$/.test(rawMsg)) {
      return fallback;
    }
  }
  return rawMsg;
}
