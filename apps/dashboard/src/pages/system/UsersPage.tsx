import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Unlock,
  Users,
} from 'lucide-react';
import {
  Badge,
  Button,
  Checkbox,
  ConfirmDialog,
  Drawer,
  FormField,
  Input,
  PageHeader,
  SearchInput,
  Select,
  uiIconProps,
  useToast,
} from '@webbios/ui';
import { webbios } from '../../api';
import { hasRouteAccess, useAuth } from '../../App';
import {
  localizePermissionLabel,
  localizeRoleName,
  sanitizeAdminError,
} from '../../utils/admin-i18n';

interface UserItem {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  roleId: string | null;
  roleName: string | null;
  roleSlug?: string | null;
  status: string;
  createdAt: string;
}

interface RoleItem {
  id: string;
  name: string;
  slug: string;
}

interface PermissionItem {
  id: string;
  slug: string;
  name: string;
  groupName: string;
  description?: string | null;
}

function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== new Set(b).size) return false;
  for (const id of b) {
    if (!setA.has(id)) return false;
  }
  return true;
}

function isLockedStatus(status: string): boolean {
  const s = (status || '').toLowerCase();
  return s === 'locked' || s === 'disabled';
}

export default function UsersPage() {
  const { i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const { user: currentUser, permissions: callerPerms } = useAuth();
  const { showToast } = useToast();

  const canManage = hasRouteAccess(currentUser, callerPerms, 'users:manage');
  const isOwner = currentUser?.role === 'owner';

  const [users, setUsers] = useState<UserItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const pageSize = 20;

  const [roles, setRoles] = useState<RoleItem[]>([]);
  const [rolesUnavailable, setRolesUnavailable] = useState(false);
  const [allPerms, setAllPerms] = useState<PermissionItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');

  const listReqSeqRef = useRef(0);
  const permReqSeqRef = useRef(0);

  // Drawer state (Add / Edit)
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<UserItem | null>(null);
  const [email, setEmail] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [password, setPassword] = useState('');
  const [roleId, setRoleId] = useState('');
  const [extraPermIds, setExtraPermIds] = useState<string[]>([]);
  const [initialExtraPermIds, setInitialExtraPermIds] = useState<string[]>([]);
  const [extraPermsStatus, setExtraPermsStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle');
  const [extraPermsError, setExtraPermsError] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Confirm status change & reset password
  const [statusTarget, setStatusTarget] = useState<{ user: UserItem; nextStatus: 'active' | 'locked' | 'archived' } | null>(null);
  const [resetTarget, setResetTarget] = useState<UserItem | null>(null);
  const [tempPassword, setTempPassword] = useState<{ email: string; value: string } | null>(null);
  const [copiedPw, setCopiedPw] = useState(false);

  // Debounce search so each key press does not fire immediately
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Load roles & permissions once when management capability is present (never on each keystroke)
  useEffect(() => {
    if (!canManage) return;
    let cancelled = false;
    (async () => {
      try {
        const rRes = (await webbios.client.get('/roles')) as { data?: RoleItem[] };
        if (!cancelled && Array.isArray(rRes?.data)) {
          setRoles(isOwner ? rRes.data : rRes.data.filter((r) => r.slug !== 'owner'));
          setRolesUnavailable(false);
        } else if (!cancelled) {
          setRolesUnavailable(true);
        }
      } catch {
        if (!cancelled) setRolesUnavailable(true);
      }

      try {
        const pRes = (await webbios.client.get('/permissions')) as { data?: PermissionItem[] };
        if (!cancelled && Array.isArray(pRes?.data)) {
          setAllPerms(isOwner ? pRes.data : pRes.data.filter((p) => callerPerms.includes(p.slug)));
        }
      } catch {
        // Permissions list is optional when user lacks permissions:view
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [callerPerms, canManage, isOwner]);

  const loadUsers = useCallback(async () => {
    const reqId = ++listReqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ page: String(page), limit: String(pageSize) });
      if (debouncedSearch) qs.set('search', debouncedSearch);
      if (statusFilter !== 'all') qs.set('status', statusFilter);

      const uRes = (await webbios.client.get(`/users?${qs.toString()}`)) as {
        data?: UserItem[];
        meta?: { total?: number };
        error?: string;
      };
      if (listReqSeqRef.current !== reqId) return; // Ignore stale out-of-order response
      if (Array.isArray(uRes?.data)) {
        setUsers(uRes.data);
        setTotal(Number(uRes.meta?.total ?? uRes.data.length));
      } else {
        setError(sanitizeAdminError(uRes, 'Không thể tải danh sách tài khoản.', 'Could not load users.', isVi));
      }
    } catch (err: any) {
      if (listReqSeqRef.current !== reqId) return;
      setError(sanitizeAdminError(err, 'Không thể tải danh sách tài khoản.', 'Could not load users.', isVi));
    } finally {
      if (listReqSeqRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [debouncedSearch, isVi, page, statusFilter]);

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  const loadUserExtraPermissions = useCallback(
    async (u: UserItem) => {
      const reqId = ++permReqSeqRef.current;
      setExtraPermsStatus('loading');
      setExtraPermsError(null);
      try {
        const pRes = (await webbios.client.get(`/users/${encodeURIComponent(u.id)}/permissions`)) as {
          data?: string[];
          error?: string;
        };
        if (permReqSeqRef.current !== reqId) return;
        if (!Array.isArray(pRes?.data)) {
          setExtraPermsStatus('error');
          setExtraPermsError(
            sanitizeAdminError(pRes, 'Không thể tải quyền bổ sung hiện tại của tài khoản.', 'Could not load current extra permissions for this account.', isVi)
          );
          return;
        }
        setExtraPermIds(pRes.data);
        setInitialExtraPermIds(pRes.data);
        setExtraPermsStatus('loaded');
      } catch (err: any) {
        if (permReqSeqRef.current !== reqId) return;
        setExtraPermsStatus('error');
        setExtraPermsError(
          sanitizeAdminError(err, 'Không thể tải quyền bổ sung hiện tại của tài khoản.', 'Could not load current extra permissions for this account.', isVi)
        );
      }
    },
    [isVi]
  );

  const openAddDrawer = () => {
    permReqSeqRef.current += 1;
    setEditingUser(null);
    setEmail('');
    setFirstName('');
    setLastName('');
    setPassword('');
    setRoleId('');
    setExtraPermIds([]);
    setInitialExtraPermIds([]);
    setExtraPermsStatus('loaded');
    setExtraPermsError(null);
    setAdvancedOpen(false);
    setFormError(null);
    setDrawerOpen(true);
  };

  const openEditDrawer = (u: UserItem) => {
    setEditingUser(u);
    setEmail(u.email);
    setFirstName(u.firstName || '');
    setLastName(u.lastName || '');
    setPassword('');
    setRoleId(u.roleId || '');
    setExtraPermIds([]);
    setInitialExtraPermIds([]);
    setAdvancedOpen(false);
    setFormError(null);
    setDrawerOpen(true);
    void loadUserExtraPermissions(u);
  };

  const canSaveUser = !saving && (!editingUser || extraPermsStatus === 'loaded');

  const handleSave = async () => {
    if (!canSaveUser) return;
    setFormError(null);
    if (!editingUser) {
      if (!email.trim()) {
        setFormError(isVi ? 'Vui lòng nhập email.' : 'Email is required.');
        return;
      }
      if (password.length < 8) {
        setFormError(isVi ? 'Mật khẩu tối thiểu 8 ký tự.' : 'Password must be at least 8 characters.');
        return;
      }
      if (!roleId) {
        setFormError(isVi ? 'Vui lòng chọn vai trò.' : 'Please select a role.');
        return;
      }
    }

    setSaving(true);
    try {
      let res: { success?: boolean; error?: string; error_code?: string };
      if (editingUser) {
        const payload: Record<string, unknown> = {
          firstName: firstName.trim(),
          lastName: lastName.trim(),
        };
        if (roleId && roleId !== editingUser.roleId) {
          payload.roleId = roleId;
        }
        if (!sameIdSet(extraPermIds, initialExtraPermIds)) {
          payload.permissionIds = extraPermIds;
        }
        res = (await webbios.client.put(`/users/${encodeURIComponent(editingUser.id)}`, payload)) as any;
      } else {
        res = (await webbios.client.post('/users', {
          email: email.trim(),
          firstName: firstName.trim(),
          lastName: lastName.trim(),
          password,
          roleId,
          ...(extraPermIds.length > 0 ? { permissionIds: extraPermIds } : {}),
        })) as any;
      }

      if (res?.success) {
        setDrawerOpen(false);
        showToast(
          'success',
          editingUser
            ? isVi
              ? 'Đã cập nhật tài khoản.'
              : 'User updated.'
            : isVi
              ? 'Đã tạo tài khoản mới.'
              : 'User created.'
        );
        await loadUsers();
      } else {
        setFormError(sanitizeAdminError(res, 'Lưu tài khoản thất bại.', 'Could not save user.', isVi));
      }
    } catch (err: any) {
      setFormError(sanitizeAdminError(err, 'Lưu tài khoản thất bại.', 'Could not save user.', isVi));
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmStatus = async () => {
    if (!statusTarget) return;
    const { user: u, nextStatus } = statusTarget;
    setStatusTarget(null);
    try {
      const res = (await webbios.client.put(`/users/${encodeURIComponent(u.id)}/status`, {
        status: nextStatus,
      })) as { success?: boolean; error?: string; error_code?: string };
      if (res?.success) {
        showToast('success', isVi ? 'Đã cập nhật trạng thái tài khoản.' : 'Account status updated.');
        await loadUsers();
      } else {
        showToast('error', sanitizeAdminError(res, 'Không thể cập nhật trạng thái.', 'Could not update status.', isVi));
      }
    } catch (err: any) {
      showToast('error', sanitizeAdminError(err, 'Không thể cập nhật trạng thái.', 'Could not update status.', isVi));
    }
  };

  const handleConfirmResetPassword = async () => {
    if (!resetTarget) return;
    const u = resetTarget;
    setResetTarget(null);
    try {
      const res = (await webbios.client.post(`/users/${encodeURIComponent(u.id)}/reset-password`, {})) as {
        success?: boolean;
        data?: { temporaryPassword?: string };
        error?: string;
        error_code?: string;
      };
      if (res?.success && res.data?.temporaryPassword) {
        setTempPassword({ email: u.email, value: res.data.temporaryPassword });
      } else {
        showToast('error', sanitizeAdminError(res, 'Đặt lại mật khẩu thất bại.', 'Could not reset password.', isVi));
      }
    } catch (err: any) {
      showToast('error', sanitizeAdminError(err, 'Đặt lại mật khẩu thất bại.', 'Could not reset password.', isVi));
    }
  };

  const roleOptions = useMemo(
    () =>
      roles.map((r) => ({
        value: r.id,
        label: localizeRoleName(r.slug, r.name, isVi),
      })),
    [roles, isVi]
  );

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="space-y-5 max-w-5xl" data-testid="users-page">
      <PageHeader
        title={isVi ? 'Tài khoản' : 'Users'}
        description={
          isVi
            ? 'Quản lý danh sách thành viên, vai trò và trạng thái truy cập.'
            : 'Manage team accounts, roles, and access status.'
        }
        actions={
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={() => void loadUsers()} disabled={loading}>
              <RefreshCw {...uiIconProps('small')} className={loading ? 'animate-spin' : ''} />
              <span>{isVi ? 'Làm mới' : 'Refresh'}</span>
            </Button>
            {canManage && (
              <Button variant="primary" onClick={openAddDrawer} data-testid="users-add-btn">
                <Plus {...uiIconProps('small')} />
                <span>{isVi ? 'Thêm tài khoản' : 'Add user'}</span>
              </Button>
            )}
          </div>
        }
      />

      {tempPassword && (
        <div
          role="status"
          className="rounded-[12px] border border-[var(--ws-ok-border)] bg-[var(--ws-ok-bg)] p-4 space-y-2"
        >
          <div className="text-[14px] font-medium text-[var(--ws-ok)]">
            {isVi
              ? `Mật khẩu tạm thời cho ${tempPassword.email} (chỉ hiển thị một lần, các phiên cũ đã đăng xuất):`
              : `Temporary password for ${tempPassword.email} (shown once; previous sessions signed out):`}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <code className="rounded-[8px] bg-[var(--ws-surface)] border border-[var(--ws-line)] px-3 py-1.5 text-[13.5px] text-[var(--ws-ink)]">
              {tempPassword.value}
            </code>
            <Button
              variant="secondary"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(tempPassword.value);
                  setCopiedPw(true);
                  setTimeout(() => setCopiedPw(false), 2000);
                } catch {
                  // ignore
                }
              }}
            >
              {copiedPw ? <Check {...uiIconProps('small')} /> : <Copy {...uiIconProps('small')} />}
              <span>{copiedPw ? (isVi ? 'Đã chép' : 'Copied') : isVi ? 'Sao chép' : 'Copy'}</span>
            </Button>
            <Button variant="ghost" onClick={() => setTempPassword(null)}>
              {isVi ? 'Đóng' : 'Dismiss'}
            </Button>
          </div>
        </div>
      )}

      <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
        <div className="flex-1 min-w-0">
          <SearchInput
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder={isVi ? 'Tìm theo tên hoặc email…' : 'Search by name or email…'}
          />
        </div>
        <div className="w-full sm:w-[180px]">
          <Select
            value={statusFilter}
            onValueChange={(v) => {
              setStatusFilter(v);
              setPage(1);
            }}
            options={[
              { value: 'all', label: isVi ? 'Mọi trạng thái' : 'All statuses' },
              { value: 'active', label: isVi ? 'Đang hoạt động' : 'Active' },
              { value: 'locked', label: isVi ? 'Đã khóa' : 'Locked' },
              { value: 'archived', label: isVi ? 'Lưu trữ' : 'Archived' },
            ]}
          />
        </div>
      </div>

      {error ? (
        <div
          role="alert"
          className="rounded-[12px] border border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] p-4 flex items-start justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 text-[14px] text-[var(--ws-danger)]">
            <AlertTriangle {...uiIconProps('small')} className="mt-0.5 flex-none" />
            <span>{error}</span>
          </div>
          <Button variant="secondary" onClick={() => void loadUsers()}>
            {isVi ? 'Thử lại' : 'Retry'}
          </Button>
        </div>
      ) : loading ? (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 space-y-3" aria-busy="true">
          <div className="h-4 w-48 rounded bg-[var(--ws-fill)] animate-pulse" />
          <div className="h-4 w-64 rounded bg-[var(--ws-fill)] animate-pulse" />
        </div>
      ) : users.length === 0 ? (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-8 text-center text-[14px] text-[var(--ws-muted)]">
          <Users {...uiIconProps('tile')} className="mx-auto mb-2 opacity-60" />
          {isVi ? 'Không tìm thấy tài khoản nào.' : 'No users found.'}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] divide-y divide-[var(--ws-line-soft)]">
            {users.map((u) => {
              const fullName = [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.email;
              const isTargetOwner = u.roleSlug === 'owner';
              const canEditThisUser = canManage && (!isTargetOwner || isOwner);
              const isSelf = currentUser?.id === u.id;
              const locked = isLockedStatus(u.status);
              const displayRole = localizeRoleName(u.roleSlug, u.roleName, isVi);
              return (
                <div
                  key={u.id}
                  data-testid={`user-row-${u.id}`}
                  className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[14px] font-medium text-[var(--ws-ink)] break-words">
                        {fullName}
                      </span>
                      <Badge variant={u.status === 'active' ? 'success' : locked ? 'error' : 'default'}>
                        {u.status === 'active'
                          ? isVi
                            ? 'Hoạt động'
                            : 'Active'
                          : locked
                            ? isVi
                              ? 'Đã khóa'
                              : 'Locked'
                            : isVi
                              ? 'Lưu trữ'
                              : 'Archived'}
                      </Badge>
                      {displayRole && <Badge variant="outline">{displayRole}</Badge>}
                    </div>
                    <div className="text-[13px] text-[var(--ws-muted)] break-all">{u.email}</div>
                  </div>
                  {canEditThisUser && (
                    <div className="flex flex-wrap items-center gap-1.5 flex-none">
                      <Button variant="secondary" size="sm" onClick={() => openEditDrawer(u)}>
                        <Pencil {...uiIconProps('small')} />
                        <span>{isVi ? 'Sửa' : 'Edit'}</span>
                      </Button>
                      <Button variant="secondary" size="sm" onClick={() => setResetTarget(u)}>
                        <KeyRound {...uiIconProps('small')} />
                        <span>{isVi ? 'Đặt lại mật khẩu' : 'Reset password'}</span>
                      </Button>
                      {!isSelf && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            setStatusTarget({
                              user: u,
                              nextStatus: u.status === 'active' ? 'locked' : 'active',
                            })
                          }
                        >
                          {u.status === 'active' ? <Lock {...uiIconProps('small')} /> : <Unlock {...uiIconProps('small')} />}
                          <span>
                            {u.status === 'active' ? (isVi ? 'Khóa' : 'Lock') : isVi ? 'Mở khóa' : 'Unlock'}
                          </span>
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between text-[13px] text-[var(--ws-muted)]">
              <span>
                {isVi
                  ? `Trang ${page} / ${totalPages} (${total} tài khoản)`
                  : `Page ${page} of ${totalPages} (${total} users)`}
              </span>
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
                  {isVi ? 'Trước' : 'Previous'}
                </Button>
                <Button variant="secondary" size="sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
                  {isVi ? 'Sau' : 'Next'}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      <Drawer
        isOpen={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={
          editingUser
            ? isVi
              ? 'Chỉnh sửa tài khoản'
              : 'Edit user'
            : isVi
              ? 'Thêm tài khoản mới'
              : 'Add user'
        }
      >
        <div className="space-y-4">
          {formError && (
            <div role="alert" className="rounded-[8px] border border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] p-3 text-[13px] text-[var(--ws-danger)]">
              {formError}
            </div>
          )}
          {!editingUser && (
            <FormField label="Email" required>
              <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </FormField>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <FormField label={isVi ? 'Họ' : 'First name'}>
              <Input value={firstName} onChange={(e) => setFirstName(e.target.value)} />
            </FormField>
            <FormField label={isVi ? 'Tên' : 'Last name'}>
              <Input value={lastName} onChange={(e) => setLastName(e.target.value)} />
            </FormField>
          </div>
          {!editingUser && (
            <FormField label={isVi ? 'Mật khẩu (tối thiểu 8 ký tự)' : 'Password (min 8 characters)'} required>
              <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </FormField>
          )}
          <FormField label={isVi ? 'Vai trò' : 'Role'} required={!editingUser}>
            {rolesUnavailable && roleOptions.length === 0 ? (
              <div
                data-testid="roles-unavailable-notice"
                className="rounded-[8px] border border-[var(--ws-line)] bg-[var(--ws-fill)] p-2.5 text-[13px] text-[var(--ws-muted)]"
              >
                {isVi
                  ? 'Tài khoản của bạn không có quyền xem danh sách vai trò. Bạn vẫn có thể sửa họ tên hoặc liên hệ Chủ sở hữu để đổi vai trò.'
                  : 'Your account does not have permission to view roles. You can still edit names, or ask an Owner to change roles.'}
              </div>
            ) : (
              <Select
                value={roleId}
                onValueChange={setRoleId}
                options={roleOptions}
                placeholder={isVi ? 'Chọn vai trò…' : 'Select a role…'}
                data-testid="user-role-select"
              />
            )}
          </FormField>

          <div className="border-t border-[var(--ws-line)] pt-3">
            <button
              type="button"
              onClick={() => setAdvancedOpen((v) => !v)}
              className="flex items-center gap-1.5 text-[13.5px] font-medium text-[var(--ws-muted)] hover:text-[var(--ws-ink)] ws-touch-target"
            >
              {advancedOpen ? <ChevronDown {...uiIconProps('small')} /> : <ChevronRight {...uiIconProps('small')} />}
              <span>{isVi ? 'Nâng cao: Quyền bổ sung' : 'Advanced: Extra permissions'}</span>
            </button>
            {editingUser && extraPermsStatus === 'error' && (
              <div
                role="alert"
                data-testid="user-perms-load-error"
                className="mt-2 rounded-[8px] border border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] p-3 flex items-center justify-between gap-2 text-[13px] text-[var(--ws-danger)]"
              >
                <span>{extraPermsError || (isVi ? 'Không thể tải quyền bổ sung.' : 'Could not load extra permissions.')}</span>
                <Button variant="secondary" size="sm" onClick={() => void loadUserExtraPermissions(editingUser)}>
                  {isVi ? 'Thử lại' : 'Retry'}
                </Button>
              </div>
            )}
            {advancedOpen && (
              extraPermsStatus === 'loading' ? (
                <div className="mt-2.5 rounded-[8px] border border-[var(--ws-line)] p-3 text-[13px] text-[var(--ws-muted)]" aria-busy="true">
                  {isVi ? 'Đang tải quyền bổ sung…' : 'Loading extra permissions…'}
                </div>
              ) : extraPermsStatus === 'error' ? null : (
                <div className="mt-2.5 max-h-[220px] overflow-y-auto rounded-[8px] border border-[var(--ws-line)] p-2.5 space-y-2">
                  {allPerms.map((p) => (
                    <label key={p.id} className="flex items-center gap-2 text-[13.5px] text-[var(--ws-ink)] cursor-pointer">
                      <Checkbox
                        checked={extraPermIds.includes(p.id)}
                        onChange={() =>
                          setExtraPermIds((prev) =>
                            prev.includes(p.id) ? prev.filter((id) => id !== p.id) : [...prev, p.id]
                          )
                        }
                      />
                      <span>{localizePermissionLabel(p.slug, p.name, p.description, isVi)}</span>
                    </label>
                  ))}
                </div>
              )
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setDrawerOpen(false)} disabled={saving}>
              {isVi ? 'Hủy' : 'Cancel'}
            </Button>
            <Button
              variant="primary"
              onClick={() => void handleSave()}
              disabled={!canSaveUser}
              data-testid="user-drawer-save-btn"
            >
              {saving ? (isVi ? 'Đang lưu…' : 'Saving…') : isVi ? 'Lưu' : 'Save'}
            </Button>
          </div>
        </div>
      </Drawer>

      <ConfirmDialog
        isOpen={Boolean(statusTarget)}
        onClose={() => setStatusTarget(null)}
        onConfirm={() => { void handleConfirmStatus(); }}
        title={
          statusTarget?.nextStatus === 'locked'
            ? isVi
              ? 'Khóa tài khoản?'
              : 'Lock user account?'
            : isVi
              ? 'Mở khóa tài khoản?'
              : 'Unlock user account?'
        }
        description={
          statusTarget?.nextStatus === 'locked'
            ? isVi
              ? `Tài khoản ${statusTarget.user.email} sẽ bị đăng xuất khỏi mọi thiết bị và không thể đăng nhập.`
              : `${statusTarget.user.email} will be signed out of all sessions and blocked from signing in.`
            : isVi
              ? `Cho phép ${statusTarget?.user.email ?? ''} đăng nhập trở lại.`
              : `Allow ${statusTarget?.user.email ?? ''} to sign in again.`
        }
        confirmText={
          statusTarget?.nextStatus === 'locked' ? (isVi ? 'Khóa' : 'Lock') : isVi ? 'Mở khóa' : 'Unlock'
        }
        cancelText={isVi ? 'Hủy' : 'Cancel'}
        variant={statusTarget?.nextStatus === 'locked' ? 'danger' : 'info'}
      />

      <ConfirmDialog
        isOpen={Boolean(resetTarget)}
        onClose={() => setResetTarget(null)}
        onConfirm={() => { void handleConfirmResetPassword(); }}
        title={isVi ? 'Đặt lại mật khẩu?' : 'Reset password?'}
        description={
          isVi
            ? `Hệ thống sẽ tạo mật khẩu tạm thời mới cho ${resetTarget?.email ?? ''} và đăng xuất tất cả phiên hiện tại.`
            : `A new temporary password will be generated for ${resetTarget?.email ?? ''} and all active sessions will be signed out.`
        }
        confirmText={isVi ? 'Đặt lại' : 'Reset'}
        cancelText={isVi ? 'Hủy' : 'Cancel'}
        variant="danger"
      />
    </div>
  );
}
