import { useCallback, useEffect, useMemo, useState } from 'react';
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
}

export default function UsersPage() {
  const { i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const { user: currentUser, permissions: callerPerms } = useAuth();
  const { showToast } = useToast();

  const canManage = hasRouteAccess(currentUser, callerPerms, 'users:manage');
  const isOwner = currentUser?.role === 'owner';

  const [users, setUsers] = useState<UserItem[]>([]);
  const [roles, setRoles] = useState<RoleItem[]>([]);
  const [allPerms, setAllPerms] = useState<PermissionItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');

  // Drawer state (Add / Edit)
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingUser, setEditingUser] = useState<UserItem | null>(null);
  const [email, setEmail] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [password, setPassword] = useState('');
  const [roleId, setRoleId] = useState('');
  const [extraPermIds, setExtraPermIds] = useState<string[]>([]);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Confirm status change & reset password
  const [statusTarget, setStatusTarget] = useState<{ user: UserItem; nextStatus: 'active' | 'locked' | 'archived' } | null>(null);
  const [resetTarget, setResetTarget] = useState<UserItem | null>(null);
  const [tempPassword, setTempPassword] = useState<{ email: string; value: string } | null>(null);
  const [copiedPw, setCopiedPw] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams({ limit: '100' });
      if (search.trim()) qs.set('search', search.trim());
      if (statusFilter !== 'all') qs.set('status', statusFilter);

      const uRes = (await webbios.client.get(`/users?${qs.toString()}`)) as {
        data?: UserItem[];
        error?: string;
      };
      if (Array.isArray(uRes?.data)) {
        setUsers(uRes.data);
      } else {
        setError(uRes?.error || (isVi ? 'Không thể tải danh sách tài khoản.' : 'Could not load users.'));
      }

      if (canManage) {
        const [rRes, pRes] = await Promise.all([
          webbios.client.get('/roles').catch(() => null) as Promise<{ data?: RoleItem[] } | null>,
          webbios.client.get('/permissions').catch(() => null) as Promise<{ data?: PermissionItem[] } | null>,
        ]);
        if (Array.isArray(rRes?.data)) {
          setRoles(isOwner ? rRes.data : rRes.data.filter((r) => r.slug !== 'owner'));
        }
        if (Array.isArray(pRes?.data)) {
          setAllPerms(isOwner ? pRes.data : pRes.data.filter((p) => callerPerms.includes(p.slug)));
        }
      }
    } catch (err: any) {
      setError(err?.message || (isVi ? 'Không thể tải danh sách tài khoản.' : 'Could not load users.'));
    } finally {
      setLoading(false);
    }
  }, [callerPerms, canManage, isOwner, isVi, search, statusFilter]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const openAddDrawer = () => {
    setEditingUser(null);
    setEmail('');
    setFirstName('');
    setLastName('');
    setPassword('');
    setRoleId(roles[0]?.id || '');
    setExtraPermIds([]);
    setAdvancedOpen(false);
    setFormError(null);
    setDrawerOpen(true);
  };

  const openEditDrawer = async (u: UserItem) => {
    setEditingUser(u);
    setEmail(u.email);
    setFirstName(u.firstName || '');
    setLastName(u.lastName || '');
    setPassword('');
    setRoleId(u.roleId || '');
    setAdvancedOpen(false);
    setFormError(null);
    setDrawerOpen(true);
    try {
      const pRes = (await webbios.client.get(`/users/${encodeURIComponent(u.id)}/permissions`)) as {
        data?: string[];
      };
      setExtraPermIds(Array.isArray(pRes?.data) ? pRes.data : []);
    } catch {
      setExtraPermIds([]);
    }
  };

  const handleSave = async () => {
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
    }
    if (!roleId) {
      setFormError(isVi ? 'Vui lòng chọn vai trò.' : 'Please select a role.');
      return;
    }

    setSaving(true);
    try {
      const res = editingUser
        ? ((await webbios.client.put(`/users/${encodeURIComponent(editingUser.id)}`, {
            firstName: firstName.trim(),
            lastName: lastName.trim(),
            roleId,
            permissionIds: extraPermIds,
          })) as { success?: boolean; error?: string })
        : ((await webbios.client.post('/users', {
            email: email.trim(),
            firstName: firstName.trim(),
            lastName: lastName.trim(),
            password,
            roleId,
            permissionIds: extraPermIds,
          })) as { success?: boolean; error?: string });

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
        await loadData();
      } else {
        setFormError(res?.error || (isVi ? 'Lưu tài khoản thất bại.' : 'Could not save user.'));
      }
    } catch (err: any) {
      setFormError(err?.message || (isVi ? 'Lưu tài khoản thất bại.' : 'Could not save user.'));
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
      })) as { success?: boolean; error?: string };
      if (res?.success) {
        showToast('success', isVi ? 'Đã cập nhật trạng thái tài khoản.' : 'Account status updated.');
        await loadData();
      } else {
        showToast('error', res?.error || (isVi ? 'Không thể cập nhật trạng thái.' : 'Could not update status.'));
      }
    } catch (err: any) {
      showToast('error', err?.message || (isVi ? 'Không thể cập nhật trạng thái.' : 'Could not update status.'));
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
      };
      if (res?.success && res.data?.temporaryPassword) {
        setTempPassword({ email: u.email, value: res.data.temporaryPassword });
      } else {
        showToast('error', res?.error || (isVi ? 'Đặt lại mật khẩu thất bại.' : 'Could not reset password.'));
      }
    } catch (err: any) {
      showToast('error', err?.message || (isVi ? 'Đặt lại mật khẩu thất bại.' : 'Could not reset password.'));
    }
  };

  const roleOptions = useMemo(() => roles.map((r) => ({ value: r.id, label: r.name })), [roles]);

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
            <Button variant="secondary" onClick={() => void loadData()} disabled={loading}>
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

      <div className="flex flex-wrap items-center gap-2.5">
        <div className="flex-1 min-w-[200px]">
          <SearchInput
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={isVi ? 'Tìm theo tên hoặc email…' : 'Search by name or email…'}
          />
        </div>
        <div className="w-[170px]">
          <Select
            value={statusFilter}
            onValueChange={setStatusFilter}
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
          <Button variant="secondary" onClick={() => void loadData()}>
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
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] divide-y divide-[var(--ws-line-soft)]">
          {users.map((u) => {
            const fullName = [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.email;
            const isTargetOwner = u.roleSlug === 'owner';
            const canEditThisUser = canManage && (!isTargetOwner || isOwner);
            const isSelf = currentUser?.id === u.id;
            return (
              <div key={u.id} className="p-3.5 flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[14px] font-medium text-[var(--ws-ink)] truncate">{fullName}</span>
                    <Badge variant={u.status === 'active' ? 'success' : u.status === 'locked' ? 'error' : 'default'}>
                      {u.status === 'active'
                        ? isVi
                          ? 'Hoạt động'
                          : 'Active'
                        : u.status === 'locked'
                          ? isVi
                            ? 'Đã khóa'
                            : 'Locked'
                          : isVi
                            ? 'Lưu trữ'
                            : 'Archived'}
                    </Badge>
                    {u.roleName && <Badge variant="outline">{u.roleName}</Badge>}
                  </div>
                  <div className="text-[13px] text-[var(--ws-muted)] truncate">{u.email}</div>
                </div>
                {canEditThisUser && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button variant="secondary" size="sm" onClick={() => void openEditDrawer(u)}>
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
          <FormField label={isVi ? 'Vai trò' : 'Role'} required>
            <Select value={roleId} onValueChange={setRoleId} options={roleOptions} />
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
            {advancedOpen && (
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
                    <span>{p.name}</span>
                  </label>
                ))}
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setDrawerOpen(false)} disabled={saving}>
              {isVi ? 'Hủy' : 'Cancel'}
            </Button>
            <Button variant="primary" onClick={() => void handleSave()} disabled={saving}>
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
