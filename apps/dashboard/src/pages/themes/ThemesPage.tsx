import { useState } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { 
  Button, 
  Badge
} from '@webbios/ui';
import { Palette, CheckCircle2, LayoutTemplate, UploadCloud, DownloadCloud, RefreshCw } from 'lucide-react';
import { webbios } from '../../api';

function isNewerSemver(current: string, candidate: string): boolean {
  const c = current.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const n = candidate.replace(/^v/, '').split('.').map((v) => Number.parseInt(v, 10) || 0);
  const len = Math.max(c.length, n.length);
  for (let i = 0; i < len; i++) {
    const cv = c[i] || 0;
    const nv = n[i] || 0;
    if (nv > cv) return true;
    if (nv < cv) return false;
  }
  return false;
}

export default function ThemesPage() {
  const [isPublishing, setIsPublishing] = useState<string | null>(null);
  const [isUpdating, setIsUpdating] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const context = searchParams.get('context');
  
  const pageTitle = context === 'wiki' ? 'Giao diện Wiki' : 'Quản lý Giao diện';

  const [themes] = useState([
    {
      id: 'wiki01',
      name: 'Wiki 01',
      version: '1.0.2',
      availableVersion: '1.0.3',
      isActive: true,
      thumbnail: 'https://placehold.co/600x400/2563EB/ffffff?text=Wiki+01'
    },
    {
      id: 'theme-ecommerce01',
      name: 'E-Commerce 01',
      version: '1.2.0',
      availableVersion: '1.2.0',
      isActive: false,
      thumbnail: 'https://placehold.co/600x400/10b981/ffffff?text=E-Commerce+01'
    }
  ]);

  const handlePublish = async (themeId: string) => {
    setIsPublishing(themeId);
    setStatusError(null);
    try {
      // Legacy localhost storefront publish endpoint removed; fail clearly until Theme Manager API is wired.
      setStatusError(`Không thể publish theme "${themeId}": Theme publish backend chưa được cấu hình.`);
    } finally {
      setIsPublishing(null);
    }
  };

  const handleUpdate = async (themeId: string, version: string) => {
    setIsUpdating(themeId);
    setStatusError(null);
    try {
      const configuredShopId = (import.meta.env as Record<string, string | undefined>).VITE_SHOP_ID;
      if (!configuredShopId) {
        setStatusError(`Không thể cập nhật theme "${themeId}": Thiếu cấu hình instance (VITE_SHOP_ID).`);
        return;
      }

      const res = (await webbios.adminUpdates.installUpdate({
        shopId: configuredShopId,
        version,
        targetId: themeId,
        type: 'theme',
        previousVersion: themes.find((t) => t.id === themeId)?.version,
      })) as { jobId?: string; message?: string } | null;

      if (!res?.jobId) {
        setStatusError(
          res?.message || `Yêu cầu cập nhật theme "${themeId}" không trả về mã tiến trình hợp lệ (không giả lập thành công).`
        );
        return;
      }

      setStatusError(
        `Đã gửi yêu cầu cập nhật theme "${themeId}" (jobId: ${res.jobId}). Theo dõi trạng thái qua kênh quản trị đã xác thực.`
      );
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Lỗi kết nối tới Core API';
      setStatusError(`Cập nhật theme "${themeId}" thất bại: ${msg}`);
    } finally {
      setIsUpdating(null);
    }
  };

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
      {statusError && (
        <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {statusError}
        </div>
      )}
      <div className="flex justify-between items-center">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">{pageTitle}</h1>
          <p className="text-muted-foreground mt-2">
            Quản lý các mẫu giao diện và cấu hình thiết kế cho kênh của bạn.
          </p>
        </div>
        <Button>
          <LayoutTemplate className="mr-2 h-4 w-4" />
          Kho Theme
        </Button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
        {themes.map((theme) => {
          const hasUpdate = isNewerSemver(theme.version, theme.availableVersion);
          
          return (
            <div key={theme.id} className={`overflow-hidden rounded-xl border bg-card text-card-foreground shadow ${theme.isActive ? 'border-blue-600 ring-1 ring-blue-600' : ''}`}>
              <div className="aspect-video relative overflow-hidden bg-slate-100">
                <img 
                  src={theme.thumbnail} 
                  alt={theme.name} 
                  className="object-cover w-full h-full transition-transform hover:scale-105"
                />
                {theme.isActive && (
                  <div className="absolute top-2 right-2">
                    <Badge variant="default" className="flex items-center gap-1">
                      <CheckCircle2 className="h-3 w-3" /> Đang dùng
                    </Badge>
                  </div>
                )}
              </div>
              <div className="p-6">
                <div className="flex justify-between items-start">
                  <div>
                    <h3 className="font-semibold leading-none tracking-tight">{theme.name}</h3>
                    <div className="flex items-center mt-2 space-x-2">
                      <p className="text-sm text-muted-foreground">Phiên bản: {theme.version}</p>
                      {hasUpdate && (
                        <>
                          <span className="text-gray-300 dark:text-slate-600">→</span>
                          <span className="text-sm text-blue-600 dark:text-blue-400 font-medium">v{theme.availableVersion}</span>
                        </>
                      )}
                    </div>
                  </div>
                  
                  {hasUpdate && (
                    <Button 
                      size="sm" 
                      variant="outline" 
                      className="border-blue-200 text-blue-600 hover:bg-blue-50"
                      onClick={() => handleUpdate(theme.id, theme.availableVersion)}
                      disabled={isUpdating === theme.id}
                    >
                      {isUpdating === theme.id ? <RefreshCw className="h-4 w-4 mr-1 animate-spin" /> : <DownloadCloud className="h-4 w-4 mr-1" />}
                      Cập nhật
                    </Button>
                  )}
                </div>
              </div>
              <div className="flex items-center p-6 pt-0 justify-between">
                {theme.isActive ? (
                  <div className="w-full flex gap-2">
                    <Button 
                      className="flex-1 bg-blue-600 hover:bg-blue-700"
                      onClick={() => navigate(`/themes/${theme.id}/builder`)}
                    >
                      <Palette className="mr-2 h-4 w-4" />
                      Tuỳ chỉnh
                    </Button>
                    <Button 
                      className="flex-1 bg-emerald-600 hover:bg-emerald-700" 
                      onClick={() => handlePublish(theme.id)}
                      disabled={isPublishing === theme.id}
                    >
                      <UploadCloud className="mr-2 h-4 w-4" />
                      {isPublishing === theme.id ? 'Đang Publish...' : 'Publish to Live'}
                    </Button>
                  </div>
                ) : (
                  <Button variant="outline" className="w-full">
                    Kích hoạt
                  </Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
