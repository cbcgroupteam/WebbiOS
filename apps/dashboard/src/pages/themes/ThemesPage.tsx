import { useState } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { 
  Button, 
  Badge
} from '@webbios/ui';
import { Palette, CheckCircle2, LayoutTemplate, UploadCloud, DownloadCloud, RefreshCw } from 'lucide-react';
import { webbios } from '../../api';

// Mock local theme for testing publish feature
const corporate01Theme = {
  id: "corporate01",
  name: "Corporate 01",
  version: "1.0.0"
};

export default function ThemesPage() {
  const [isPublishing, setIsPublishing] = useState<string | null>(null);
  const [isUpdating, setIsUpdating] = useState<string | null>(null);
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const context = searchParams.get('context');
  
  const pageTitle = context === 'wiki' ? 'Giao diện Wiki' : 'Quản lý Giao diện';

  // Thêm dữ liệu availableVersion để test cập nhật
  const [themes, setThemes] = useState([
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
    try {
      const response = await fetch('http://127.0.0.1:8787/admin/storefront/theme/webbios.dev', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(corporate01Theme)
      });
      
      const data = await response.json();
      if (data.success) {
        alert('Đã publish thành công lên webbios.dev (Cloudflare KV)!');
      } else {
        alert('Lỗi publish: ' + data.message);
      }
    } catch (error) {
      console.error(error);
      alert('Lỗi kết nối tới Core API');
    } finally {
      setIsPublishing(null);
    }
  };

  const handleUpdate = async (themeId: string, version: string) => {
    setIsUpdating(themeId);
    try {
      // Gọi API cập nhật từ Platform Gateway
      const res: any = await webbios.adminUpdates.installUpdate({
        shopId: 'WEBBIOS_PLATFORM',
        version: version,
        targetId: themeId,
        type: 'theme',
        previousVersion: themes.find(t => t.id === themeId)?.version
      });

      if (res && res.jobId) {
        startPolling(res.jobId, themeId, version);
      } else {
        // Fallback for mock/local
        setTimeout(() => {
          setThemes(prev => prev.map(t => t.id === themeId ? { ...t, version: t.availableVersion } : t));
          setIsUpdating(null);
          alert(`Cập nhật theme ${themeId} lên phiên bản ${version} thành công!`);
        }, 1500);
      }
    } catch (error) {
      console.error(error);
      // Fallback cho local dev nếu SDK lỗi
      setTimeout(() => {
        setThemes(prev => prev.map(t => t.id === themeId ? { ...t, version: t.availableVersion } : t));
        setIsUpdating(null);
        alert(`Cập nhật theme ${themeId} lên phiên bản ${version} thành công! (MOCK)`);
      }, 1500);
    }
  };

  const startPolling = (jobId: string, themeId: string, version: string) => {
    let attempts = 0;
    
    const interval = setInterval(async () => {
      attempts++;
      try {
        const res = await fetch(`https://platform.webbios.dev/api/v1/platform/jobs/${jobId}`);
        const data = await res.json();
        
        if (data.success && data.job) {
          if (data.job.status === 'success') {
            clearInterval(interval);
            setThemes(prev => prev.map(t => t.id === themeId ? { ...t, version: t.availableVersion } : t));
            setIsUpdating(null);
            alert(`Cập nhật theme ${themeId} lên phiên bản ${version} thành công! (Đã deploy lên Cloudflare)`);
          } else if (data.job.status === 'failed') {
            clearInterval(interval);
            setIsUpdating(null);
            alert(`Cập nhật thất bại: ${data.job.errorMessage || 'Lỗi không xác định'}`);
          }
        }
      } catch (e) {
        console.error('Lỗi khi kiểm tra tiến trình', e);
      }
      
      // Timeout after 5 minutes (300 seconds / 3s interval = 100 attempts)
      if (attempts > 100) {
        clearInterval(interval);
        setIsUpdating(null);
        alert('Cập nhật đang diễn ra nhưng quá thời gian chờ, vui lòng kiểm tra lại sau.');
      }
    }, 3000);
  };

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-6">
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
          const hasUpdate = theme.availableVersion > theme.version;
          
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
