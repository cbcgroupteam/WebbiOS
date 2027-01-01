import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Check, Copy, KeyRound, Plus, RefreshCw, Trash2 } from 'lucide-react';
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
import { localizePermissionLabel, sanitizeAdminError } from '../../utils/admin-i18n';
import {
  getOwnerOnlyPermissionBadge,
  getPermissionDisplayDescription,
  getPermissionDisplayName,
  isOwnerOnlyPermission,
  isSystemPermission,
} from '../../utils/permissionPresentation';

interface ApiKeyItem {
  id: string;
  name: string;
  secretPrefix: string;
  scopes: string[];
  status: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

interface PermissionRecord {
  id: string;
  slug: string;
  name: string;
  groupName: string;
  description?: string | null;
}

export default function ApiKeysPage() {
  const { i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const { user, permissions: callerPerms } = useAuth();
  const { showToast } = useToast();

  const canManage = hasRouteAccess(user, callerPerms, 'api_keys:manage');

  const [keys, setKeys] = useState<ApiKeyItem[]>([]);
  const [availablePerms, setAvailablePerms] = useState<PermissionRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [name, setName] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<string[]>([]);
  const [expiresAt, setExpiresAt] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [createdSecret, setCreatedSecret] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<ApiKeyItem | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = (await webbios.client.get('/api-keys?limit=100')) as {
        data?: ApiKeyItem[];
        error?: string;
      };
      if (Array.isArray(res?.data)) {
        setKeys(res.data);
      } else {
        setError(sanitizeAdminError(res, 'Không thể tải danh sách khóa API.', 'Could not load API keys.', isVi));
      }
      if (canManage) {
        const pRes = (await webbios.client.get('/permissions').catch(() => null)) as {
          data?: PermissionRecord[];
        } | null;
        if (Array.isArray(pRes?.data)) {
          const isOwner = user?.role === 'owner';
          setAvailablePerms(
            pRes.data.filter(
              (p) =>
                p.slug !== '*' &&
                !isSystemPermission(p as unknown as { id: string; slug: string; translations?: unknown }) &&
                (isOwner || callerPerms.includes(p.slug))
            )
          );
        }
      }
    } catch (err: any) {
      setError(sanitizeAdminError(err, 'Không thể tải danh sách khóa API.', 'Could not load API keys.', isVi));
    } finally {
      setLoading(false);
    }
  }, [canManage, callerPerms, isVi, user?.role]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const toggleScope = (slug: string) => {
    setSelectedScopes((prev) =>
      prev.includes(slug) ? prev.filter((s) => s !== slug) : [...prev, slug]
    );
  };

  const handleCreate = async () => {
    if (!name.trim()) {
      setFormError(isVi ? 'Vui lòng nhập tên khóa API.' : 'Please enter an API key name.');
      return;
    }
    if (selectedScopes.length === 0) {
      setFormError(isVi ? 'Vui lòng chọn ít nhất một quyền.' : 'Please select at least one permission scope.');
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const payload: Record<string, unknown> = {
        name: name.trim(),
        scopes: selectedScopes,
      };
      if (expiresAt.trim()) {
        payload.expiresAt = new Date(expiresAt).toISOString();
      }
      const res = (await webbios.client.post('/api-keys', payload)) as {
        success?: boolean;
        data?: { rawSecret?: string };
        error?: string;
      };
      if (res?.success && res.data?.rawSecret) {
        setCreatedSecret(res.data.rawSecret);
        setDrawerOpen(false);
        setName('');
        setSelectedScopes([]);
        setExpiresAt('');
        await loadData();
      } else {
        setFormError(sanitizeAdminError(res, 'Không thể tạo khóa API.', 'Could not create API key.', isVi));
      }
    } catch (err: any) {
      setFormError(sanitizeAdminError(err, 'Không thể tạo khóa API.', 'Could not create API key.', isVi));
    } finally {
      setSaving(false);
    }
  };

  const handleRevoke = async () => {
    if (!revokeTarget) return;
    const target = revokeTarget;
    setRevokeTarget(null);
    try {
      await webbios.client.post(`/api-keys/${encodeURIComponent(target.id)}/revoke`, {});
      showToast(
        'success',
        isVi ? `Đã thu hồi khóa "${target.name}".` : `Revoked key "${target.name}".`
      );
      await loadData();
    } catch (err: any) {
      showToast('error', sanitizeAdminError(err, 'Thu hồi khóa thất bại.', 'Failed to revoke key.', isVi));
    }
  };

  const handleCopySecret = async () => {
    if (!createdSecret) return;
    try {
      await navigator.clipboard.writeText(createdSecret);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  return (
    <div className="space-y-5 max-w-5xl" data-testid="api-keys-page">
      <PageHeader
        title={isVi ? 'Khóa API' : 'API Keys'}
        description={
          isVi
            ? 'Tạo và thu hồi khóa API với phạm vi quyền cụ thể cho các tích hợp bên ngoài.'
            : 'Create and revoke scoped API keys for external integrations.'
        }
        actions={
          <div className="flex items-center gap-2">
            <Button variant="secondary" onClick={() => void loadData()} disabled={loading}>
              <RefreshCw {...uiIconProps('small')} className={loading ? 'animate-spin' : ''} />
              <span>{isVi ? 'Làm mới' : 'Refresh'}</span>
            </Button>
            {canManage && (
              <Button
                variant="primary"
                onClick={() => {
                  setFormError(null);
                  setDrawerOpen(true);
                }}
                data-testid="api-keys-create-btn"
              >
                <Plus {...uiIconProps('small')} />
                <span>{isVi ? 'Tạo khóa API' : 'New API key'}</span>
              </Button>
            )}
          </div>
        }
      />

      {createdSecret && (
        <div
          role="status"
          className="rounded-[12px] border border-[var(--ws-ok-border)] bg-[var(--ws-ok-bg)] p-4 space-y-2"
          data-testid="api-key-secret-once"
        >
          <div className="text-[14px] font-medium text-[var(--ws-ok)]">
            {isVi
              ? 'Sao chép khóa bí mật ngay bây giờ. Khóa này chỉ hiển thị một lần duy nhất.'
              : 'Copy this secret key now. It is shown only once.'}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <code className="flex-1 min-w-0 break-all rounded-[8px] bg-[var(--ws-surface)] border border-[var(--ws-line)] px-3 py-1.5 text-[13px] text-[var(--ws-ink)]">
              {createdSecret}
            </code>
            <Button variant="secondary" onClick={() => void handleCopySecret()}>
              {copied ? <Check {...uiIconProps('small')} /> : <Copy {...uiIconProps('small')} />}
              <span>{copied ? (isVi ? 'Đã chép' : 'Copied') : isVi ? 'Sao chép' : 'Copy'}</span>
            </Button>
            <Button variant="ghost" onClick={() => setCreatedSecret(null)}>
              {isVi ? 'Đóng' : 'Dismiss'}
            </Button>
          </div>
        </div>
      )}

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
      ) : keys.length === 0 ? (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-8 text-center text-[14px] text-[var(--ws-muted)]">
          <KeyRound {...uiIconProps('tile')} className="mx-auto mb-2 opacity-60" />
          {isVi ? 'Chưa có khóa API nào.' : 'No API keys yet.'}
        </div>
      ) : (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] divide-y divide-[var(--ws-line-soft)]">
          {keys.map((k) => {
            const scopes = Array.isArray(k.scopes) ? k.scopes : [];
            const expMs = k.expiresAt ? Date.parse(k.expiresAt) : NaN;
            const isExpired =
              k.status === 'expired' || (k.status === 'active' && Number.isFinite(expMs) && expMs <= Date.now());
            const isRevoked = !isExpired && k.status !== 'active';
            const canRevoke = !isRevoked && !isExpired;
            return (
              <div key={k.id} className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[14px] font-medium text-[var(--ws-ink)]">{k.name}</span>
                    <code className="text-[12px] text-[var(--ws-muted)]">{k.secretPrefix}…</code>
                    <Badge variant={isExpired ? 'warning' : isRevoked ? 'default' : 'success'}>
                      {isExpired
                        ? isVi
                          ? 'Hết hạn'
                          : 'Expired'
                        : isRevoked
                          ? isVi
                            ? 'Đã thu hồi'
                            : 'Revoked'
                          : isVi
                            ? 'Đang hoạt động'
                            : 'Active'}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {scopes.map((s) => (
                      <Badge key={s} variant="outline">
                        {localizePermissionLabel(s, s, null, isVi)}
                      </Badge>
                    ))}
                  </div>
                  <div className="text-[12.5px] text-[var(--ws-muted)]">
                    {k.expiresAt
                      ? `${isVi ? 'Hết hạn' : 'Expires'}: ${new Intl.DateTimeFormat(isVi ? 'vi-VN' : 'en-US', { dateStyle: 'medium' }).format(new Date(k.expiresAt))}`
                      : isVi
                        ? 'Không có ngày hết hạn'
                        : 'No expiration date'}
                  </div>
                </div>
                {canManage && canRevoke && (
                  <Button variant="secondary" onClick={() => setRevokeTarget(k)}>
                    <Trash2 {...uiIconProps('small')} />
                    <span>{isVi ? 'Thu hồi' : 'Revoke'}</span>
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}

      <Drawer
        isOpen={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={isVi ? 'Tạo khóa API mới' : 'Create API key'}
      >
        <div className="space-y-4">
          {formError && (
            <div role="alert" className="rounded-[8px] border border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] p-3 text-[13px] text-[var(--ws-danger)]">
              {formError}
            </div>
          )}
          <FormField label={isVi ? 'Tên khóa' : 'Key name'} required>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={isVi ? 'Ví dụ: Đồng bộ kho hàng' : 'e.g. Inventory sync'}
            />
          </FormField>
          <FormField label={isVi ? 'Ngày hết hạn (tùy chọn)' : 'Expiration date (optional)'}>
            <Input
              type="date"
              value={expiresAt}
              onChange={(e) => setExpiresAt(e.target.value)}
            />
          </FormField>
          <FormField label={isVi ? 'Phạm vi quyền' : 'Permission scopes'} required>
            <div className="max-h-[280px] overflow-y-auto rounded-[8px] border border-[var(--ws-line)] p-2.5 space-y-2">
              {availablePerms.map((p) => {
                const permObj = p as unknown as {
                  id: string;
                  slug: string;
                  name?: string;
                  description?: string | null;
                  translations?: unknown;
                };
                const hasManifestMeta = Boolean(
                  permObj.translations &&
                    typeof permObj.translations === 'object' &&
                    ('names' in (permObj.translations as Record<string, unknown>) ||
                      'descriptions' in (permObj.translations as Record<string, unknown>))
                );
                const label = hasManifestMeta
                  ? getPermissionDisplayName(permObj, isVi)
                  : localizePermissionLabel(p.slug, p.name, p.description, isVi);
                const desc = hasManifestMeta ? getPermissionDisplayDescription(permObj, isVi) : '';
                const ownerOnly = isOwnerOnlyPermission(permObj);
                return (
                  <label key={p.id} className="flex items-start gap-2.5 text-[13.5px] text-[var(--ws-ink)] cursor-pointer">
                    <div className="pt-0.5 shrink-0">
                      <Checkbox
                        checked={selectedScopes.includes(p.slug)}
                        onChange={() => toggleScope(p.slug)}
                      />
                    </div>
                    <div className="flex flex-col min-w-0">
                      <span className="font-medium break-words">{label}</span>
                      {desc && <span className="text-[12px] text-[var(--ws-muted)] break-words">{desc}</span>}
                      {ownerOnly && (
                        <span className="text-[11px] font-medium text-amber-700 dark:text-amber-400">
                          {getOwnerOnlyPermissionBadge(isVi)}
                        </span>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          </FormField>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setDrawerOpen(false)} disabled={saving}>
              {isVi ? 'Hủy' : 'Cancel'}
            </Button>
            <Button variant="primary" onClick={() => void handleCreate()} disabled={saving}>
              {saving ? (isVi ? 'Đang tạo…' : 'Creating…') : isVi ? 'Tạo khóa' : 'Create key'}
            </Button>
          </div>
        </div>
      </Drawer>

      <ConfirmDialog
        isOpen={Boolean(revokeTarget)}
        onClose={() => setRevokeTarget(null)}
        onConfirm={() => { void handleRevoke(); }}
        title={isVi ? 'Thu hồi khóa API?' : 'Revoke API key?'}
        description={
          isVi
            ? `Khóa "${revokeTarget?.name ?? ''}" sẽ ngừng hoạt động ngay lập tức.`
            : `The key "${revokeTarget?.name ?? ''}" will stop working immediately.`
        }
        confirmText={isVi ? 'Thu hồi' : 'Revoke'}
        cancelText={isVi ? 'Hủy' : 'Cancel'}
        variant="danger"
      />
    </div>
  );
}
