import { AlertTriangle, Box, CheckCircle, RefreshCw, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useState, useEffect, useCallback } from 'react';
import { webbios } from '../../api';
import { PageHeader, Badge, Button } from '@webbios/ui';

interface CatalogAppItem {
  slug: string;
  name?: string;
  version?: string;
  latestVersion?: string;
  publisher?: string;
  description?: string;
  status?: string;
}

interface InstalledLite {
  slug: string;
  desiredVersion: string;
  observedVersion: string | null;
  status: string;
}

const AppsStorePage = () => {
  const { t, i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');

  const [channel, setChannel] = useState<'preview' | 'dev'>('preview');
  const [storeApps, setStoreApps] = useState<CatalogAppItem[]>([]);
  const [installedApps, setInstalledApps] = useState<InstalledLite[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const fetchData = useCallback(
    async (targetChannel: 'preview' | 'dev') => {
      setLoading(true);
      setStatusNotice(null);
      try {
        const [storeRes, installedRes] = await Promise.all([
          webbios.client.get(`/marketplace/apps?channel=${encodeURIComponent(targetChannel)}`).catch((err: unknown) => ({
            success: false,
            error: err instanceof Error ? err.message : 'Control Plane unavailable',
          })),
          webbios.client.get('/apps').catch(() => ({ success: false, data: [] })),
        ]);

        if (storeRes?.success && Array.isArray(storeRes.data)) {
          setStoreApps(storeRes.data);
        } else {
          setStoreApps([]);
          setStatusNotice(
            `${storeRes?.error_code ? `${storeRes.error_code}: ` : ''}${
              storeRes?.error ||
              (isVi
                ? 'Control Plane chưa được cấu hình hoặc đang offline. Các ứng dụng đang chạy vẫn hoạt động độc lập.'
                : 'Control Plane catalog is unconfigured or offline. Active installed apps remain unaffected.')
            }`
          );
        }

        if (installedRes?.success && Array.isArray(installedRes.data)) {
          setInstalledApps(installedRes.data);
        }
      } finally {
        setLoading(false);
      }
    },
    [isVi]
  );

  useEffect(() => {
    void fetchData(channel);
  }, [channel, fetchData]);

  const filteredStoreApps = storeApps.filter((app) => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    return (
      String(app.slug || '').toLowerCase().includes(q) ||
      String(app.name || '').toLowerCase().includes(q) ||
      String(app.description || '').toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('apps.store.title', isVi ? 'Kho ứng dụng' : 'App Catalog')}
        guideDocId={t('apps.storeGuideDocId')}
        description={t(
          'apps.store.description',
          isVi
            ? 'Danh mục phát hành có chữ ký qua Control Plane (kênh dev/preview; kênh stable đang khóa).'
            : 'Authenticated signed release catalog from the configured Control Plane (dev/preview channels; stable deferred).'
        )}
        actions={
          <div className="flex items-center gap-2">
            <select
              aria-label={isVi ? 'Kênh catalog' : 'Catalog channel'}
              value={channel}
              onChange={(e) => setChannel(e.target.value as 'preview' | 'dev')}
              className="border border-cf-border dark:border-slate-700 bg-surface dark:bg-slate-900 text-cf-text dark:text-slate-200 rounded-md px-3 py-2 text-sm"
            >
              <option value="preview">preview (RC)</option>
              <option value="dev">dev (RC)</option>
              <option value="stable" disabled>
                stable ({isVi ? 'đang khóa' : 'deferred'})
              </option>
            </select>
            <Button type="button" variant="outline" onClick={() => void fetchData(channel)} disabled={loading}>
              <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
            </Button>
          </div>
        }
      />

      <div
        role="status"
        className="rounded-lg border border-amber-300 bg-amber-50 dark:border-amber-800/50 dark:bg-amber-950/20 px-4 py-3 text-xs text-amber-900 dark:text-amber-300 flex items-start gap-2.5"
      >
        <AlertTriangle size={16} className="mt-0.5 flex-shrink-0 text-amber-600 dark:text-amber-400" />
        <p>
          {statusNotice ||
            (isVi
              ? 'Cài đặt/cập nhật yêu cầu kế hoạch ký số (POST /v1/admin/apps/plans), chế độ custom_domain đã xác minh và Executor/CLI được ủy quyền (không mô phỏng tiến trình giả).'
              : 'Install and update require a signed operation plan (POST /v1/admin/apps/plans), verified custom_domain transport, and an authorized executor/CLI (no simulated progress).')}
        </p>
      </div>

      <div className="flex relative">
        <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 dark:text-gray-500" size={18} />
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={t('apps.store.search', 'Search catalog...')}
          className="w-full pl-11 pr-4 py-2.5 bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-700 rounded-lg shadow-sm focus:outline-none focus:ring-2 focus:ring-blue-500 dark:text-slate-200 text-sm"
        />
      </div>

      {loading ? (
        <div className="p-6 text-center text-sm text-cf-gray-text dark:text-slate-400">{t('common.loading', 'Loading...')}</div>
      ) : filteredStoreApps.length === 0 ? (
        <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl p-10 text-center text-sm text-cf-gray-text dark:text-slate-400">
          {isVi ? 'Không có release nào khả dụng trên kênh này.' : 'No releases available on this channel.'}
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
          {filteredStoreApps.map((app) => {
            const installed = installedApps.find((a) => a.slug === app.slug);
            const candidateVer = app.latestVersion || app.version || 'unknown';
            return (
              <div
                key={app.slug}
                className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl p-5 flex gap-4"
              >
                <div className="w-11 h-11 bg-gray-50 dark:bg-slate-800 flex items-center justify-center rounded-lg border border-cf-border dark:border-slate-700 text-gray-500 dark:text-slate-400 flex-shrink-0">
                  <Box size={22} />
                </div>
                <div className="flex-1 min-w-0 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="text-base font-semibold text-cf-text dark:text-slate-100 truncate">
                        {app.name || app.slug}
                      </h3>
                      <p className="text-xs font-mono text-cf-gray-text dark:text-slate-400">
                        {app.slug} • v{candidateVer} • {channel}
                      </p>
                    </div>
                    <Badge variant={app.status === 'revoked' ? 'error' : 'default'}>{app.status || 'published'}</Badge>
                  </div>
                  {app.description && (
                    <p className="text-sm text-gray-600 dark:text-slate-400 line-clamp-2">{app.description}</p>
                  )}
                  <div className="pt-1 flex items-center gap-2">
                    {installed ? (
                      <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md text-xs font-medium bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-400 border border-green-200 dark:border-green-800/50">
                        <CheckCircle size={14} />
                        {installed.status} • v{installed.observedVersion ?? installed.desiredVersion}
                      </span>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          setStatusNotice(
                            isVi
                              ? `Tạo kế hoạch cài "${app.slug}@${candidateVer}" qua POST /v1/admin/apps/plans với Layer 2A descriptor đã ký và thực thi bằng webbi apply-plan.`
                              : `Create a signed install plan for "${app.slug}@${candidateVer}" via POST /v1/admin/apps/plans and execute via authorized executor.`
                          )
                        }
                      >
                        {isVi ? 'Hướng dẫn cài đặt có chữ ký' : 'Signed install plan info'}
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default AppsStorePage;
