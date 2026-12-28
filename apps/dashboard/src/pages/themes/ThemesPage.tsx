import { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, Badge, PageHeader, uiIconProps } from '@webbios/ui';
import { AlertTriangle, CheckCircle2, Info, Palette, Power, RefreshCw } from 'lucide-react';
import { ApiHttpError, type ThemeInventoryRecord } from '@webbios/sdk';
import { webbios } from '../../api';
import { useAuth, hasRouteAccess } from '../../App';

export default function ThemesPage() {
  const { i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const { user, permissions } = useAuth();
  const [themes, setThemes] = useState<ThemeInventoryRecord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionSlug, setActionSlug] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ type: 'info' | 'error'; text: string } | null>(null);

  const canManageThemes = hasRouteAccess(user, permissions, 'apps:manage');

  const fetchThemes = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const res = await webbios.themes.list({ page: 1, limit: 50 });
      if (res.success && Array.isArray(res.data)) {
        setThemes(res.data);
      } else {
        setLoadError(isVi ? 'Không thể tải danh sách giao diện.' : 'Could not load website themes.');
      }
    } catch (error: unknown) {
      setLoadError(
        error instanceof Error
          ? error.message
          : isVi
            ? 'Không thể kết nối tới máy chủ.'
            : 'Could not connect to server.'
      );
    } finally {
      setIsLoading(false);
    }
  }, [isVi]);

  useEffect(() => {
    void fetchThemes();
  }, [fetchThemes]);

  const handleToggle = async (theme: ThemeInventoryRecord) => {
    if (!canManageThemes) return;
    setActionSlug(theme.slug);
    setStatusMessage(null);
    try {
      const isActive = theme.status === 'active';
      const res = isActive
        ? await webbios.themes.deactivate(theme.slug, {
            expectedVersion: theme.version,
            expectedUpdatedAt: theme.updatedAt,
          })
        : await webbios.themes.activate(theme.slug, {
            expectedVersion: theme.version,
            expectedUpdatedAt: theme.updatedAt,
          });
      await fetchThemes();
      setStatusMessage({
        type: 'info',
        text: isActive
          ? isVi
            ? `Đã tắt giao diện "${theme.name || theme.slug}".`
            : `Deactivated theme "${theme.name || theme.slug}".`
          : res.changed
            ? isVi
              ? `Đã bật giao diện "${theme.name || theme.slug}". Lưu ý: thao tác này chưa thay đổi trang web công khai.`
              : `Activated theme "${theme.name || theme.slug}". Note: this does not change the live website yet.`
            : isVi
              ? `Giao diện "${theme.name || theme.slug}" đang được bật.`
              : `Theme "${theme.name || theme.slug}" is already active.`,
      });
    } catch (error: unknown) {
      if (error instanceof ApiHttpError && error.status === 409) {
        setStatusMessage({
          type: 'error',
          text: isVi
            ? 'Trạng thái giao diện vừa thay đổi. Đang tải lại danh sách.'
            : 'Theme state changed concurrently. Reloading list.',
        });
        await fetchThemes();
      } else {
        setStatusMessage({
          type: 'error',
          text:
            error instanceof Error
              ? error.message
              : isVi
                ? 'Không thể cập nhật trạng thái giao diện.'
                : 'Could not update theme state.',
        });
      }
    } finally {
      setActionSlug(null);
    }
  };

  return (
    <div className="space-y-5 max-w-4xl" data-testid="themes-page">
      <PageHeader
        title={isVi ? 'Giao diện website' : 'Website themes'}
        description={
          isVi
            ? 'Quản lý danh sách giao diện website đã đăng ký trên hệ thống.'
            : 'Manage registered website themes on this instance.'
        }
        actions={
          <Button variant="secondary" onClick={() => void fetchThemes()} disabled={isLoading}>
            <RefreshCw {...uiIconProps('small')} className={isLoading ? 'animate-spin' : ''} />
            <span>{isVi ? 'Làm mới' : 'Refresh'}</span>
          </Button>
        }
      />

      <div
        role="note"
        className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-fill)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-muted)] flex items-start gap-2.5"
      >
        <Info {...uiIconProps('small')} className="mt-0.5 flex-none text-[var(--ws-ink)]" />
        <span>
          {isVi
            ? 'Bật hoặc tắt giao diện tại đây chỉ cập nhật danh sách trong hệ thống và chưa thay đổi trang web công khai.'
            : 'Activating or deactivating a theme here updates the registry only and does not change the live website yet.'}
        </span>
      </div>

      {statusMessage && (
        <div
          role={statusMessage.type === 'error' ? 'alert' : 'status'}
          className={`rounded-[10px] border px-3.5 py-2.5 text-[13.5px] ${
            statusMessage.type === 'error'
              ? 'bg-[var(--ws-danger-bg)] border-[var(--ws-danger-border)] text-[var(--ws-danger)]'
              : 'bg-[var(--ws-ok-bg)] border-[var(--ws-ok-border)] text-[var(--ws-ok)]'
          }`}
        >
          {statusMessage.text}
        </div>
      )}

      {loadError ? (
        <div
          role="alert"
          className="rounded-[12px] border border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] p-4 flex items-start justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 text-[14px] text-[var(--ws-danger)]">
            <AlertTriangle {...uiIconProps('small')} className="mt-0.5 flex-none" />
            <span>{loadError}</span>
          </div>
          <Button variant="secondary" onClick={() => void fetchThemes()}>
            {isVi ? 'Thử lại' : 'Retry'}
          </Button>
        </div>
      ) : isLoading ? (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 space-y-3" aria-busy="true">
          <div className="h-4 w-48 rounded bg-[var(--ws-fill)] animate-pulse" />
          <div className="h-4 w-64 rounded bg-[var(--ws-fill)] animate-pulse" />
        </div>
      ) : themes.length === 0 ? (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-8 text-center text-[14px] text-[var(--ws-muted)]">
          <Palette {...uiIconProps('tile')} className="mx-auto mb-2 opacity-60" />
          {isVi ? 'Chưa có giao diện website nào.' : 'No website themes installed yet.'}
        </div>
      ) : (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] divide-y divide-[var(--ws-line-soft)]">
          {themes.map((theme) => {
            const isActive = theme.status === 'active';
            const busy = actionSlug === theme.slug;
            return (
              <div key={theme.slug} className="p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-[14px] font-medium text-[var(--ws-ink)] truncate">
                      {theme.name || theme.slug}
                    </span>
                    <Badge variant={isActive ? 'success' : 'default'}>
                      {isActive ? (
                        <>
                          <CheckCircle2 {...uiIconProps('small')} className="mr-1 inline" />
                          {isVi ? 'Đang bật' : 'Active'}
                        </>
                      ) : isVi ? (
                        'Đang tắt'
                      ) : (
                        'Inactive'
                      )}
                    </Badge>
                  </div>
                  <div className="text-[13px] text-[var(--ws-muted)] mt-0.5">
                    {isVi ? `Phiên bản ${theme.version}` : `Version ${theme.version}`}
                  </div>
                </div>
                {canManageThemes && (
                  <Button
                    variant={isActive ? 'secondary' : 'primary'}
                    disabled={busy}
                    onClick={() => void handleToggle(theme)}
                  >
                    <Power {...uiIconProps('small')} />
                    <span>
                      {isActive
                        ? isVi
                          ? 'Tắt'
                          : 'Deactivate'
                        : isVi
                          ? 'Bật'
                          : 'Activate'}
                    </span>
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
