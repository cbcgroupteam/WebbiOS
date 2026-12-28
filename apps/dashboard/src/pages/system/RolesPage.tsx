import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Pencil,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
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
  uiIconProps,
  useToast,
} from '@webbios/ui';
import { webbios } from '../../api';
import { hasRouteAccess, useAuth } from '../../App';
import {
  localizeBilingualText,
  localizePermissionLabel,
  localizeRoleName,
  sanitizeAdminError,
} from '../../utils/admin-i18n';

interface RoleRecord {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  isSystem: boolean;
  userCount?: number;
}

interface PermissionRecord {
  id: string;
  slug: string;
  name: string;
  groupName: string;
  description?: string | null;
}

const GROUP_LABELS: Record<string, { vi: string; en: string }> = {
  dashboard: { vi: 'Bảng điều khiển', en: 'Dashboard' },
  users: { vi: 'Tài khoản', en: 'Users' },
  roles: { vi: 'Vai trò', en: 'Roles' },
  permissions: { vi: 'Danh sách quyền', en: 'Permissions' },
  api_keys: { vi: 'Khóa API', en: 'API Keys' },
  audit: { vi: 'Nhật ký hoạt động', en: 'Audit log' },
  apps: { vi: 'Ứng dụng', en: 'Applications' },
  media: { vi: 'Thư viện tệp', en: 'Media library' },
  menus: { vi: 'Thanh điều hướng', en: 'Navigation' },
  settings: { vi: 'Cài đặt hệ thống', en: 'System settings' },
};

function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== new Set(b).size) return false;
  for (const id of b) {
    if (!setA.has(id)) return false;
  }
  return true;
}

export default function RolesPage() {
  const { i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const { user, permissions: callerPerms } = useAuth();
  const { showToast } = useToast();

  const canManageRoles = hasRouteAccess(user, callerPerms, 'roles:manage');
  const isOwner = user?.role === 'owner';

  const [roles, setRoles] = useState<RoleRecord[]>([]);
  const [perms, setPerms] = useState<PermissionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showSlugs, setShowSlugs] = useState(false);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingRole, setEditingRole] = useState<RoleRecord | null>(null);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [selectedPermIds, setSelectedPermIds] = useState<string[]>([]);
  const [initialPermIds, setInitialPermIds] = useState<string[]>([]);
  const [permsLoadStatus, setPermsLoadStatus] = useState<'idle' | 'loading' | 'loaded' | 'error'>('idle');
  const [permsLoadError, setPermsLoadError] = useState<string | null>(null);
  const permReqSeqRef = useRef(0);

  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RoleRecord | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [rRes, pRes] = await Promise.all([
        webbios.client.get('/roles') as Promise<{ data?: RoleRecord[]; error?: string }>,
        webbios.client.get('/permissions').catch(() => ({ data: [] })) as Promise<{ data?: PermissionRecord[] }>,
      ]);
      if (Array.isArray(rRes?.data)) {
        setRoles(rRes.data);
      } else {
        setError(sanitizeAdminError(rRes, 'Không thể tải danh sách vai trò.', 'Could not load roles.', isVi));
      }
      if (Array.isArray(pRes?.data)) {
        setPerms(pRes.data);
      }
    } catch (err: any) {
      setError(sanitizeAdminError(err, 'Không thể tải danh sách vai trò.', 'Could not load roles.', isVi));
    } finally {
      setLoading(false);
    }
  }, [isVi]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const groupedPerms = useMemo(() => {
    const map = new Map<string, PermissionRecord[]>();
    for (const p of perms) {
      const g = p.groupName || 'other';
      const arr = map.get(g) ?? [];
      arr.push(p);
      map.set(g, arr);
    }
    return Array.from(map.entries());
  }, [perms]);

  const loadRolePermissions = useCallback(
    async (role: RoleRecord) => {
      const reqId = ++permReqSeqRef.current;
      setPermsLoadStatus('loading');
      setPermsLoadError(null);
      try {
        const res = (await webbios.client.get(`/roles/${encodeURIComponent(role.id)}/permissions`)) as {
          data?: string[];
          error?: string;
        };
        if (permReqSeqRef.current !== reqId) return; // Ignore stale response
        if (!Array.isArray(res?.data)) {
          setPermsLoadStatus('error');
          setPermsLoadError(
            sanitizeAdminError(res, 'Không thể tải quyền hiện tại của vai trò này.', 'Could not load current permissions for this role.', isVi)
          );
          return;
        }
        setSelectedPermIds(res.data);
        setInitialPermIds(res.data);
        setPermsLoadStatus('loaded');
      } catch (err: any) {
        if (permReqSeqRef.current !== reqId) return;
        setPermsLoadStatus('error');
        setPermsLoadError(
          sanitizeAdminError(err, 'Không thể tải quyền hiện tại của vai trò này.', 'Could not load current permissions for this role.', isVi)
        );
      }
    },
    [isVi]
  );

  const openCreate = () => {
    permReqSeqRef.current += 1;
    setEditingRole(null);
    setName('');
    setSlug('');
    setDescription('');
    setSelectedPermIds([]);
    setInitialPermIds([]);
    setPermsLoadStatus('loaded');
    setPermsLoadError(null);
    setFormError(null);
    setDrawerOpen(true);
  };

  const openEdit = (role: RoleRecord) => {
    setEditingRole(role);
    setName(role.name);
    setSlug(role.slug);
    setDescription(role.description || '');
    setSelectedPermIds([]);
    setInitialPermIds([]);
    setFormError(null);
    setDrawerOpen(true);
    if (role.slug === 'owner') {
      permReqSeqRef.current += 1;
      setPermsLoadStatus('loaded');
      setPermsLoadError(null);
    } else {
      void loadRolePermissions(role);
    }
  };

  const canSaveRole = !saving && (editingRole?.slug === 'owner' || permsLoadStatus === 'loaded');

  const handleSave = async () => {
    if (!canSaveRole) return;
    if (!name.trim() || (!editingRole && !slug.trim())) {
      setFormError(isVi ? 'Vui lòng nhập tên và mã vai trò.' : 'Name and slug are required.');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const isEditingOwner = editingRole?.slug === 'owner';
      const permsChanged = !editingRole || !sameIdSet(selectedPermIds, initialPermIds);
      const payload: Record<string, unknown> = {
        name: name.trim(),
        slug: editingRole?.isSystem ? editingRole.slug : slug.trim().toLowerCase(),
        description: description.trim() || null,
        ...(!isEditingOwner && permsChanged ? { permissionIds: selectedPermIds } : {}),
      };
      const res = editingRole
        ? ((await webbios.client.put(`/roles/${encodeURIComponent(editingRole.id)}`, payload)) as {
            success?: boolean;
            error?: string;
            error_code?: string;
          })
        : ((await webbios.client.post('/roles', payload)) as {
            success?: boolean;
            error?: string;
            error_code?: string;
          });
      if (res?.success) {
        setDrawerOpen(false);
        showToast(
          'success',
          editingRole
            ? isVi
              ? 'Đã cập nhật vai trò.'
              : 'Role updated.'
            : isVi
              ? 'Đã tạo vai trò mới.'
              : 'Role created.'
        );
        await loadData();
      } else {
        setFormError(sanitizeAdminError(res, 'Lưu vai trò thất bại.', 'Could not save role.', isVi));
      }
    } catch (err: any) {
      setFormError(sanitizeAdminError(err, 'Lưu vai trò thất bại.', 'Could not save role.', isVi));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    try {
      const res = (await webbios.client.delete(`/roles/${encodeURIComponent(target.id)}`)) as {
        success?: boolean;
        error?: string;
        error_code?: string;
      };
      if (res?.success) {
        const displayName = localizeRoleName(target.slug, target.name, isVi);
        showToast('success', isVi ? `Đã xóa vai trò "${displayName}".` : `Deleted role "${displayName}".`);
        await loadData();
      } else {
        showToast('error', sanitizeAdminError(res, 'Không thể xóa vai trò.', 'Could not delete role.', isVi));
      }
    } catch (err: any) {
      showToast('error', sanitizeAdminError(err, 'Không thể xóa vai trò.', 'Could not delete role.', isVi));
    }
  };

  return (
    <div className="space-y-5 max-w-5xl" data-testid="roles-page">
      <PageHeader
        title={isVi ? 'Vai trò và quyền hạn' : 'Roles & permissions'}
        description={
          isVi
            ? 'Phân nhóm quyền theo chức năng cho từng vai trò trong hệ thống.'
            : 'Organize function-based permissions for each role.'
        }
        actions={
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={() => void loadData()} disabled={loading}>
              <RefreshCw {...uiIconProps('small')} className={loading ? 'animate-spin' : ''} />
              <span>{isVi ? 'Làm mới' : 'Refresh'}</span>
            </Button>
            {canManageRoles && (
              <Button variant="primary" onClick={openCreate} data-testid="roles-add-btn">
                <Plus {...uiIconProps('small')} />
                <span>{isVi ? 'Tạo vai trò' : 'New role'}</span>
              </Button>
            )}
          </div>
        }
      />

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
          <div className="h-4 w-44 rounded bg-[var(--ws-fill)] animate-pulse" />
          <div className="h-4 w-64 rounded bg-[var(--ws-fill)] animate-pulse" />
        </div>
      ) : roles.length === 0 ? (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-8 text-center text-[14px] text-[var(--ws-muted)]">
          <Shield {...uiIconProps('tile')} className="mx-auto mb-2 opacity-60" />
          {isVi ? 'Chưa có vai trò nào.' : 'No roles found.'}
        </div>
      ) : (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] divide-y divide-[var(--ws-line-soft)]">
          {roles.map((r) => {
            const count = Number(r.userCount ?? 0);
            const isOwnerRole = r.slug === 'owner';
            const displayRoleName = localizeRoleName(r.slug, r.name, isVi);
            const displayDesc = localizeBilingualText(r.description, isVi);
            return (
              <div key={r.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[14px] font-medium text-[var(--ws-ink)]">{displayRoleName}</span>
                    {r.isSystem && (
                      <Badge variant="outline">{isVi ? 'Hệ thống' : 'System'}</Badge>
                    )}
                    <Badge variant="default">
                      {isVi ? `${count} tài khoản` : `${count} ${count === 1 ? 'user' : 'users'}`}
                    </Badge>
                  </div>
                  {displayDesc && (
                    <div className="text-[13px] text-[var(--ws-muted)] mt-0.5">{displayDesc}</div>
                  )}
                </div>
                {canManageRoles && (!isOwnerRole || isOwner) && (
                  <div className="flex items-center gap-1.5">
                    <Button variant="secondary" size="sm" onClick={() => openEdit(r)} data-testid={`role-edit-${r.slug}`}>
                      <Pencil {...uiIconProps('small')} />
                      <span>{isVi ? 'Sửa' : 'Edit'}</span>
                    </Button>
                    {!r.isSystem && !isOwnerRole && (
                      <Button variant="secondary" size="sm" onClick={() => setDeleteTarget(r)}>
                        <Trash2 {...uiIconProps('small')} />
                        <span>{isVi ? 'Xóa' : 'Delete'}</span>
                      </Button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {perms.length > 0 && (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-[15px] font-semibold text-[var(--ws-ink)]">
                {isVi ? 'Danh sách quyền hệ thống' : 'System permissions'}
              </h3>
              <p className="text-[13px] text-[var(--ws-muted)]">
                {isVi
                  ? 'Các quyền được nhóm theo chức năng.'
                  : 'Permissions grouped by function.'}
              </p>
            </div>
            <Button variant="ghost" size="sm" onClick={() => setShowSlugs((v) => !v)}>
              {showSlugs ? <ChevronDown {...uiIconProps('small')} /> : <ChevronRight {...uiIconProps('small')} />}
              <span>{isVi ? 'Mã kỹ thuật' : 'Technical details'}</span>
            </Button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {groupedPerms.map(([group, list]) => (
              <div key={group} className="rounded-[10px] border border-[var(--ws-line-soft)] bg-[var(--ws-fill)] p-3 space-y-1.5">
                <div className="text-[13px] font-medium text-[var(--ws-ink)]">
                  {GROUP_LABELS[group]?.[isVi ? 'vi' : 'en'] || group}
                </div>
                <ul className="space-y-1 text-[13px] text-[var(--ws-muted)]">
                  {list.map((p) => (
                    <li key={p.id} className="flex items-center justify-between gap-2">
                      <span>{localizePermissionLabel(p.slug, p.name, p.description, isVi)}</span>
                      {showSlugs && <code className="text-[11.5px] opacity-80">{p.slug}</code>}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>
      )}

      <Drawer
        isOpen={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={
          editingRole
            ? isVi
              ? `Chỉnh sửa vai trò: ${localizeRoleName(editingRole.slug, editingRole.name, isVi)}`
              : `Edit role: ${localizeRoleName(editingRole.slug, editingRole.name, isVi)}`
            : isVi
              ? 'Tạo vai trò mới'
              : 'Create role'
        }
      >
        <div className="space-y-4">
          {formError && (
            <div role="alert" className="rounded-[8px] border border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] p-3 text-[13px] text-[var(--ws-danger)]">
              {formError}
            </div>
          )}
          <FormField label={isVi ? 'Tên vai trò' : 'Role name'} required>
            <Input value={name} onChange={(e) => setName(e.target.value)} />
          </FormField>
          {!editingRole?.isSystem && (
            <FormField label={isVi ? 'Mã vai trò (slug)' : 'Role slug'} required>
              <Input
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="content_manager"
              />
            </FormField>
          )}
          <FormField label={isVi ? 'Mô tả' : 'Description'}>
            <Input value={description} onChange={(e) => setDescription(e.target.value)} />
          </FormField>

          {editingRole?.slug !== 'owner' && (
            <div className="space-y-2.5">
              <div className="text-[13.5px] font-medium text-[var(--ws-ink)]">
                {isVi ? 'Quyền theo chức năng' : 'Permissions by function'}
              </div>
              {permsLoadStatus === 'loading' ? (
                <div className="rounded-[8px] border border-[var(--ws-line)] p-4 text-[13px] text-[var(--ws-muted)]" aria-busy="true">
                  {isVi ? 'Đang tải danh sách quyền hiện tại…' : 'Loading current permissions…'}
                </div>
              ) : permsLoadStatus === 'error' ? (
                <div
                  role="alert"
                  data-testid="role-perms-load-error"
                  className="rounded-[8px] border border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] p-3 flex items-center justify-between gap-2 text-[13px] text-[var(--ws-danger)]"
                >
                  <span>{permsLoadError || (isVi ? 'Không thể tải quyền hiện tại.' : 'Could not load current permissions.')}</span>
                  {editingRole && (
                    <Button variant="secondary" size="sm" onClick={() => void loadRolePermissions(editingRole)}>
                      {isVi ? 'Thử lại' : 'Retry'}
                    </Button>
                  )}
                </div>
              ) : (
                <div className="max-h-[300px] overflow-y-auto space-y-3 rounded-[8px] border border-[var(--ws-line)] p-3">
                  {groupedPerms.map(([group, list]) => (
                    <div key={group} className="space-y-1.5">
                      <div className="text-[12.5px] font-medium text-[var(--ws-muted)]">
                        {GROUP_LABELS[group]?.[isVi ? 'vi' : 'en'] || group}
                      </div>
                      {list.map((p) => {
                        const canGrant = isOwner || callerPerms.includes(p.slug);
                        return (
                          <label
                            key={p.id}
                            className={`flex items-center gap-2 text-[13.5px] ${canGrant ? 'text-[var(--ws-ink)] cursor-pointer' : 'text-[var(--ws-muted)] opacity-50 cursor-not-allowed'}`}
                          >
                            <Checkbox
                              disabled={!canGrant}
                              checked={selectedPermIds.includes(p.id)}
                              onChange={() =>
                                setSelectedPermIds((prev) =>
                                  prev.includes(p.id) ? prev.filter((id) => id !== p.id) : [...prev, p.id]
                                )
                              }
                            />
                            <span>{localizePermissionLabel(p.slug, p.name, p.description, isVi)}</span>
                          </label>
                        );
                      })}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setDrawerOpen(false)} disabled={saving}>
              {isVi ? 'Hủy' : 'Cancel'}
            </Button>
            <Button
              variant="primary"
              onClick={() => void handleSave()}
              disabled={!canSaveRole}
              data-testid="role-drawer-save-btn"
            >
              {saving ? (isVi ? 'Đang lưu…' : 'Saving…') : isVi ? 'Lưu' : 'Save'}
            </Button>
          </div>
        </div>
      </Drawer>

      <ConfirmDialog
        isOpen={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => { void handleDelete(); }}
        title={isVi ? 'Xóa vai trò?' : 'Delete role?'}
        description={
          isVi
            ? `Bạn có chắc muốn xóa vai trò "${localizeRoleName(deleteTarget?.slug, deleteTarget?.name, isVi)}"?`
            : `Are you sure you want to delete the role "${localizeRoleName(deleteTarget?.slug, deleteTarget?.name, isVi)}"?`
        }
        confirmText={isVi ? 'Xóa' : 'Delete'}
        cancelText={isVi ? 'Hủy' : 'Cancel'}
        variant="danger"
      />
    </div>
  );
}
