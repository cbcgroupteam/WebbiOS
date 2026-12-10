import {
  AlertTriangle,
  Box,
  CheckCircle2,
  Database,
  Play,
  RefreshCw,
  Search,
  Square,
  Store,
  Trash2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { webbios } from '../../api';
import { sanitizeSafeExternalUrl } from '../../utils/security';
import { PageHeader, Badge, Button } from '@webbios/ui';

interface InstalledRegistryApp {
  id: string;
  slug: string;
  name: string;
  publisher: string;
  desiredVersion: string;
  observedVersion: string | null;
  inSync: boolean;
  status: 'installed_inactive' | 'active' | 'disabled' | 'uninstalled' | 'recovery_required';
  revocationEpoch: number;
  originHost: string | null;
  hostStatus: string | null;
  activeResourcesCount: number;
  retainedResourcesCount: number;
  lastReadinessAt: string | null;
}

const AppsPage = () => {
  const { t, i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const navigate = useNavigate();

  const [installedApps, setInstalledApps] = useState<InstalledRegistryApp[]>([]);
  const [loading, setLoading] = useState(true);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusNotice, setStatusNotice] = useState<{ type: 'info' | 'error'; text: string } | null>(null);

  const fetchApps = useCallback(async () => {
    setLoading(true);
    try {
      const json = (await webbios.client.get('/apps')) as {
        success?: boolean;
        data?: InstalledRegistryApp[];
        error?: string;
      };
      if (json?.success && Array.isArray(json.data)) {
        setInstalledApps(json.data);
      } else {
        setStatusNotice({
          type: 'error',
          text: json?.error || t('apps.installed.loadFailed', 'Failed to load installed applications.'),
        });
      }
    } catch (err: unknown) {
      setStatusNotice({
        type: 'error',
        text: err instanceof Error ? err.message : t('apps.installed.loadFailed', 'Failed to load installed applications.'),
      });
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void fetchApps();
  }, [fetchApps]);

  const handleLifecycleAction = async (app: InstalledRegistryApp, action: 'disable' | 'enable' | 'uninstall') => {
    if (action === 'uninstall') {
      const confirmMsg = t(
        'apps.installed.confirmUninstallSafe',
        isVi
          ? `Gỡ cài đặt "${app.slug}" khỏi Local Registry? Route, host và menu sẽ được thu hồi; dữ liệu D1/R2 và tombstone được giữ nguyên (retain).`
          : `Uninstall "${app.slug}" from Local Registry? Routes, host mapping, and menus will be revoked; D1/R2 data and tombstone are retained.`
      );
      if (!confirm(confirmMsg)) return;
    }

    setBusySlug(app.slug);
    setStatusNotice(null);
    try {
      const res = (
        action === 'uninstall'
          ? await webbios.client.delete(`/apps/${encodeURIComponent(app.slug)}`)
          : await webbios.client.post(`/apps/${encodeURIComponent(app.slug)}/${action}`, {})
      ) as {
        success?: boolean;
        dataRetained?: boolean;
        revocationEpoch?: number;
        dependents?: string[];
        error?: string;
        error_code?: string;
        message?: string;
      };

      if (res?.success) {
        window.dispatchEvent(new Event('menusUpdated'));
        setStatusNotice({
          type: 'info',
          text:
            action === 'uninstall'
              ? `${app.slug}: uninstalled (dataRetained: ${String(res.dataRetained === true)}, epoch: ${res.revocationEpoch ?? '—'}).`
              : `${app.slug}: ${action} succeeded (epoch: ${res.revocationEpoch ?? '—'}).`,
        });
        await fetchApps();
      } else {
        const depNote =
          Array.isArray(res?.dependents) && res.dependents.length > 0
            ? ` [${res.dependents.join(', ')}]`
            : '';
        setStatusNotice({
          type: 'error',
          text: `${res?.error_code ? `${res.error_code}: ` : ''}${res?.error || `Failed to ${action} ${app.slug}`}${depNote}`,
        });
      }
    } catch (err: unknown) {
      setStatusNotice({ type: 'error', text: err instanceof Error ? err.message : 'Connection error' });
    } finally {
      setBusySlug(null);
    }
  };

  const filteredApps = installedApps.filter(
    (app) =>
      app.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      app.slug.toLowerCase().includes(searchQuery.toLowerCase())
  );

  const badgeForStatus = (status: InstalledRegistryApp['status']) => {
    if (status === 'active') return 'success' as const;
    if (status === 'recovery_required') return 'error' as const;
    if (status === 'disabled' || status === 'installed_inactive') return 'warning' as const;
    return 'default' as const;
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('apps.installed.title', isVi ? 'Ứng dụng đã cài đặt' : 'Installed Applications')}
        guideDocId={t('apps.guideDocId')}
        description={t(
          'apps.installed.description',
          isVi
            ? 'Danh bạ Local Installation Registry (tách trạng thái desired vs observed, hoạt động độc lập khi Control Plane offline).'
            : 'Authoritative Local Installation Registry showing desired vs observed release states (operates offline from Control Plane).'
        )}
        actions={
          <div className="flex items-center gap-3">
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <Search size={18} className="text-gray-400 dark:text-gray-500" />
              </div>
              <input
                type="text"
                className="block w-full pl-10 pr-3 py-2 border border-gray-300 dark:border-slate-700 rounded-lg focus:ring-blue-500 focus:border-blue-500 sm:text-sm bg-white dark:bg-slate-800 dark:text-slate-200 transition-colors"
                placeholder={t('apps.store.searchPlaceholder', 'Search apps...')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
            <Button type="button" variant="outline" onClick={() => void fetchApps()} disabled={loading}>
              <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
            </Button>
            <Button onClick={() => navigate('/apps/store')} className="flex items-center gap-2 whitespace-nowrap">
              <Store size={18} />
              {t('apps.installed.appStore', 'App Store')}
            </Button>
          </div>
        }
      />

      {statusNotice && (
        <div
          role="alert"
          className={`rounded-lg border px-4 py-3 text-sm ${
            statusNotice.type === 'error'
              ? 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300'
              : 'border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-800 dark:bg-blue-950/30 dark:text-blue-300'
          }`}
        >
          {statusNotice.text}
        </div>
      )}

      {!loading && filteredApps.length === 0 ? (
        <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl p-10 text-center text-sm text-cf-gray-text dark:text-slate-400">
          {isVi ? 'Chưa có ứng dụng nào trong Local Registry.' : 'No applications registered in Local Installation Registry.'}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
          {filteredApps.map((app) => {
            const isBusy = busySlug === app.slug;
            return (
              <div
                key={app.slug}
                className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl shadow-sm flex flex-col"
              >
                <div className="p-5 flex-1 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center space-x-3 min-w-0">
                      <div className="w-10 h-10 flex-shrink-0 bg-blue-50 dark:bg-slate-800 flex items-center justify-center rounded-lg border border-blue-100 dark:border-slate-700 text-blue-600 dark:text-blue-400">
                        <Box size={20} />
                      </div>
                      <div className="min-w-0">
                        <h3 className="text-base font-medium text-cf-text dark:text-slate-100 truncate">{app.name}</h3>
                        <p className="text-xs font-mono text-cf-gray-text dark:text-slate-400 truncate">
                          {app.slug} • {app.publisher}
                        </p>
                      </div>
                    </div>
                    <Badge variant={badgeForStatus(app.status)} className="flex items-center gap-1 whitespace-nowrap">
                      {app.status === 'active' ? (
                        <CheckCircle2 size={12} />
                      ) : app.status === 'recovery_required' ? (
                        <AlertTriangle size={12} />
                      ) : (
                        <Square size={12} />
                      )}
                      {app.status}
                    </Badge>
                  </div>

                  <dl className="text-xs space-y-1 font-mono text-cf-gray-text dark:text-slate-400">
                    <div>
                      desired: <span className="text-cf-text dark:text-slate-200">{app.desiredVersion}</span> | observed:{' '}
                      <span className="text-cf-text dark:text-slate-200">{app.observedVersion ?? 'none'}</span>
                    </div>
                    <div>
                      epoch: {app.revocationEpoch} • {app.inSync ? 'in-sync' : 'drift/pending'}
                    </div>
                    {app.originHost && (() => {
                      const safeHostUrl = sanitizeSafeExternalUrl(`https://${app.originHost}`);
                      return (
                        <div className="truncate" title={app.originHost}>
                          host:{' '}
                          {safeHostUrl ? (
                            <a
                              href={safeHostUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="underline hover:text-cf-orange"
                            >
                              {app.originHost}
                            </a>
                          ) : (
                            app.originHost
                          )}{' '}
                          ({app.hostStatus ?? 'unknown'})
                        </div>
                      );
                    })()}
                    <div className="flex items-center gap-1 pt-0.5">
                      <Database size={12} />
                      <span>
                        resources: {app.activeResourcesCount} active / {app.retainedResourcesCount} retained
                      </span>
                    </div>
                  </dl>
                </div>

                <div className="border-t border-cf-border dark:border-slate-800 px-5 py-3 bg-background/50 dark:bg-slate-900/50 flex items-center justify-between rounded-b-xl">
                  <div className="flex items-center gap-2">
                    {app.status === 'active' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() => void handleLifecycleAction(app, 'disable')}
                      >
                        <Square size={13} className="mr-1.5" />
                        {isVi ? 'Tắt' : 'Disable'}
                      </Button>
                    )}
                    {app.status === 'disabled' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() => void handleLifecycleAction(app, 'enable')}
                      >
                        <Play size={13} className="mr-1.5" />
                        {isVi ? 'Bật' : 'Enable'}
                      </Button>
                    )}
                    {app.status !== 'uninstalled' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() => void handleLifecycleAction(app, 'uninstall')}
                      >
                        <Trash2 size={13} className="mr-1.5 text-red-500" />
                        {isVi ? 'Gỡ (giữ data)' : 'Uninstall'}
                      </Button>
                    )}
                  </div>
                  <span className="text-[11px] text-cf-gray-text">
                    {app.status === 'uninstalled' ? (isVi ? 'Dữ liệu đang giữ' : 'Data retained') : ''}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default AppsPage;
