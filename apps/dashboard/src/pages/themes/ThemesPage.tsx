import { useState, useEffect, useCallback } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { Button, Badge } from '@webbios/ui';
import { Palette, CheckCircle2, LayoutTemplate, UploadCloud, RefreshCw, Power } from 'lucide-react';
import { ApiHttpError, type ThemeInventoryRecord } from '@webbios/sdk';
import { webbios } from '../../api';
import { useAuth, hasRouteAccess } from '../../App';

export default function ThemesPage() {
  const { user, permissions } = useAuth();
  const [themes, setThemes] = useState<ThemeInventoryRecord[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [actionSlug, setActionSlug] = useState<string | null>(null);
  const [isPublishing, setIsPublishing] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{ type: 'info' | 'error'; text: string } | null>(null);
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const context = searchParams.get('context');

  // UI visibility check ONLY — Core API `apps:view` / `apps:manage` RBAC remains authoritative.
  const canManageThemes = hasRouteAccess(user, permissions, 'apps:manage');
  const pageTitle = context === 'wiki' ? 'Giao diện Wiki' : 'Quản lý Giao diện';

  const fetchThemes = useCallback(async () => {
    setIsLoading(true);
    try {
      const res = await webbios.themes.list({ page: 1, limit: 50 });
      if (res.success && Array.isArray(res.data)) {
        setThemes(res.data);
      } else {
        setThemes([]);
        setStatusMessage({
          type: 'error',
          text: 'Không thể tải danh sách theme từ Core Registry.',
        });
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Lỗi kết nối tới Core API';
      setStatusMessage({
        type: 'error',
        text: `Tải danh sách theme thất bại: ${msg}`,
      });
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchThemes();
  }, [fetchThemes]);

  const handleActivate = async (theme: ThemeInventoryRecord) => {
    if (!canManageThemes) return;
    setActionSlug(theme.slug);
    setStatusMessage(null);
    try {
      const res = await webbios.themes.activate(theme.slug, {
        expectedVersion: theme.version,
        expectedUpdatedAt: theme.updatedAt,
      });
      await fetchThemes();
      setStatusMessage({
        type: 'info',
        text: res.changed
          ? `Đã kích hoạt theme "${theme.slug}" trong Core Registry (liveRoutingChanged: false, deploymentVerification: ${res.deploymentVerification}). Thao tác này không tự động publish hoặc thay đổi định tuyến live.`
          : `Theme "${theme.slug}" đã ở trạng thái kích hoạt trong Core Registry (liveRoutingChanged: false).`,
      });
    } catch (error: unknown) {
      if (error instanceof ApiHttpError && error.status === 409) {
        setStatusMessage({
          type: 'error',
          text: `Xung đột trạng thái theme "${theme.slug}" (409 CAS): dữ liệu đã thay đổi đồng thời. Đang tải lại danh sách mới nhất.`,
        });
        await fetchThemes();
      } else {
        const msg = error instanceof Error ? error.message : 'Lỗi kết nối tới Core API';
        setStatusMessage({
          type: 'error',
          text: `Kích hoạt theme "${theme.slug}" thất bại: ${msg}`,
        });
      }
    } finally {
      setActionSlug(null);
    }
  };

  const handleDeactivate = async (theme: ThemeInventoryRecord) => {
    if (!canManageThemes) return;
    setActionSlug(theme.slug);
    setStatusMessage(null);
    try {
      const res = await webbios.themes.deactivate(theme.slug, {
        expectedVersion: theme.version,
        expectedUpdatedAt: theme.updatedAt,
      });
      await fetchThemes();
      setStatusMessage({
        type: 'info',
        text: res.changed
          ? `Đã tắt kích hoạt theme "${theme.slug}" trong Core Registry (dataRetained: ${String(res.dataRetained)}, liveRoutingChanged: false).`
          : `Theme "${theme.slug}" đã ở trạng thái không kích hoạt trong Core Registry.`,
      });
    } catch (error: unknown) {
      if (error instanceof ApiHttpError && error.status === 409) {
        setStatusMessage({
          type: 'error',
          text: `Xung đột trạng thái theme "${theme.slug}" (409 CAS): dữ liệu đã thay đổi đồng thời. Đang tải lại danh sách mới nhất.`,
        });
        await fetchThemes();
      } else {
        const msg = error instanceof Error ? error.message : 'Lỗi kết nối tới Core API';
        setStatusMessage({
          type: 'error',
          text: `Tắt kích hoạt theme "${theme.slug}" thất bại: ${msg}`,
        });
      }
    } finally {
      setActionSlug(null);
    }
  };

  const handlePublish = async (themeSlug: string) => {
    setIsPublishing(themeSlug);
    try {
      // Registry activation != live storefront publish; fail closed clearly until a signed publish pipeline is authorized.
      setStatusMessage({
        type: 'error',
        text: `Không thể publish theme "${themeSlug}": Trạng thái kích hoạt trong Core Registry tách biệt với publish live (liveRoutingManaged: false, deploymentVerification: NOT_VERIFIED).`,
      });
    } finally {
      setIsPublishing(null);
    }
  };

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      {statusMessage && (
        <div
          role="alert"
          className={`rounded-lg border px-4 py-3 text-sm ${
            statusMessage.type === 'error'
              ? 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300'
              : 'border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-800 dark:bg-blue-950/30 dark:text-blue-300'
          }`}
        >
          {statusMessage.text}
        </div>
      )}

      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">{pageTitle}</h1>
          <p className="text-muted-foreground mt-2">
            Quản lý danh mục giao diện trong Core Registry (kích hoạt registry không tự động thay đổi định tuyến live).
          </p>
        </div>
        <Button variant="outline" onClick={() => void fetchThemes()} disabled={isLoading}>
          <RefreshCw className={`mr-2 h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} />
          Tải lại
        </Button>
      </div>

      {isLoading ? (
        <div className="flex justify-center items-center py-16">
          <div className="w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin"></div>
        </div>
      ) : themes.length === 0 ? (
        <div className="rounded-xl border bg-card text-card-foreground shadow p-10 text-center space-y-2">
          <LayoutTemplate className="h-10 w-10 mx-auto text-muted-foreground opacity-60" />
          <h3 className="font-semibold">Chưa có giao diện nào được đăng ký</h3>
          <p className="text-sm text-muted-foreground">
            Danh mục Core Theme Registry hiện đang trống. Không hiển thị dữ liệu giả lập.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {themes.map((theme) => {
            const isActive = theme.status === 'active';
            const isBusy = actionSlug === theme.slug;

            return (
              <div
                key={theme.slug}
                className={`overflow-hidden rounded-xl border bg-card text-card-foreground shadow ${
                  isActive ? 'border-blue-600 ring-1 ring-blue-600' : ''
                }`}
              >
                <div className="aspect-video relative overflow-hidden bg-slate-100 dark:bg-slate-800 flex items-center justify-center">
                  <div className="text-center px-4">
                    <LayoutTemplate className="h-10 w-10 mx-auto text-slate-400 mb-2" />
                    <p className="text-sm font-medium text-slate-600 dark:text-slate-300">{theme.framework}</p>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      {theme.slot === 'default' ? 'Slot mặc định' : theme.mappedDomain}
                    </p>
                  </div>
                  <div className="absolute top-2 right-2">
                    <Badge variant={isActive ? 'success' : 'default'} className="flex items-center gap-1">
                      {isActive && <CheckCircle2 className="h-3 w-3" />}
                      {isActive ? 'Registry Active' : 'Inactive'}
                    </Badge>
                  </div>
                </div>
                <div className="p-6">
                  <div className="flex justify-between items-start">
                    <div className="min-w-0">
                      <h3 className="font-semibold leading-none tracking-tight truncate">{theme.name}</h3>
                      <p className="text-xs text-muted-foreground mt-1 font-mono">{theme.slug}</p>
                      <div className="flex items-center mt-2 space-x-2">
                        <p className="text-sm text-muted-foreground">Phiên bản: {theme.version}</p>
                      </div>
                      <p className="text-xs text-muted-foreground mt-1">
                        Triển khai live: {theme.deploymentVerification}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="flex items-center p-6 pt-0 justify-between">
                  {isActive ? (
                    <div className="w-full flex gap-2">
                      {canManageThemes && (
                        <Button
                          className="flex-1 bg-blue-600 hover:bg-blue-700"
                          onClick={() => navigate(`/themes/${encodeURIComponent(theme.slug)}/builder`)}
                        >
                          <Palette className="mr-2 h-4 w-4" />
                          Tuỳ chỉnh
                        </Button>
                      )}
                      {canManageThemes && (
                        <Button
                          variant="outline"
                          className="flex-1"
                          onClick={() => void handleDeactivate(theme)}
                          disabled={isBusy}
                        >
                          <Power className="mr-2 h-4 w-4" />
                          {isBusy ? 'Đang xử lý...' : 'Tắt kích hoạt'}
                        </Button>
                      )}
                      <Button
                        variant="outline"
                        onClick={() => void handlePublish(theme.slug)}
                        disabled={isPublishing === theme.slug}
                        title="Live publish chưa được bật (registry activation != live publish)"
                      >
                        <UploadCloud className="h-4 w-4" />
                      </Button>
                    </div>
                  ) : canManageThemes ? (
                    <Button
                      variant="outline"
                      className="w-full"
                      onClick={() => void handleActivate(theme)}
                      disabled={isBusy}
                    >
                      {isBusy ? 'Đang kích hoạt...' : 'Kích hoạt'}
                    </Button>
                  ) : (
                    <p className="text-xs text-muted-foreground">Chỉ xem (cần quyền apps:manage để kích hoạt)</p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
