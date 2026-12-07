import { ExternalLink, Trash2, CheckCircle2, Play, Square, Search, ArrowUpCircle, Store } from 'lucide-react';
import * as LucideIcons from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { webbios } from '../../api';
import { isActiveAppStatus, sanitizeSafeExternalUrl } from '../../utils/security';
import { PageHeader, Badge, Button } from '@webbios/ui';

const AppsPage = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [installedApps, setInstalledApps] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusNotice, setStatusNotice] = useState<{ type: 'info' | 'error'; text: string } | null>(null);

  useEffect(() => {
    const fetchApps = async () => {
      try {
        const json = await webbios.client.get('/apps');
        if (json.success && json.data) {
          setInstalledApps(json.data);
        }
      } catch (err) {
        console.error('Failed to fetch installed apps', err);
        setStatusNotice({
          type: 'error',
          text: t('apps.installed.loadFailed', 'Failed to load installed applications.'),
        });
      } finally {
        setLoading(false);
      }
    };
    void fetchApps();
  }, [t]);

  const handleUninstall = async (app: any) => {
    const confirmMsg = t(
      'apps.installed.confirmUninstallSafe',
      'Uninstall this app from Core Registry? App menus will be removed while existing D1 data/tables and external deployments are retained.'
    );
    if (!confirm(confirmMsg)) return;
    setStatusNotice(null);
    try {
      const json = (await webbios.client.delete(`/apps/${encodeURIComponent(app.id)}`)) as {
        success?: boolean;
        dataRetained?: boolean;
        message?: string;
        error?: string;
      };
      if (json.success) {
        setInstalledApps((prev) => prev.filter((item) => item.id !== app.id));
        window.dispatchEvent(new Event('menusUpdated'));
        setStatusNotice({
          type: 'info',
          text:
            json.dataRetained === true
              ? `${app.name}: ${json.message || 'App uninstalled safely (data retained).'} (dataRetained: true)`
              : `${app.name}: ${json.message || 'App uninstalled.'}`,
        });
      } else {
        setStatusNotice({
          type: 'error',
          text: json.error || t('apps.installed.uninstallFailed', 'Failed to uninstall app.'),
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Connection error';
      setStatusNotice({
        type: 'error',
        text: msg,
      });
    }
  };

  const handleUpdate = (app: any) => {
    // Legacy Platform job polling and unverified in-place app update dispatch are explicitly disabled.
    setStatusNotice({
      type: 'error',
      text: `In-place update for "${app.name}" (v${app.version} -> v${app.latestVersion || app.version}) is deferred until a signed release contract and operator-approved rollout workflow are authorized.`,
    });
  };

  const handleToggleStatus = async (appId: string) => {
    setStatusNotice(null);
    try {
      const res = await webbios.client.post(`/apps/${encodeURIComponent(appId)}/toggle-status`, {});
      if (res.success) {
        setInstalledApps((prev) => prev.map((a) => (a.id === appId ? { ...a, status: res.status } : a)));
        window.dispatchEvent(new Event('menusUpdated'));
      } else {
        setStatusNotice({ type: 'error', text: res.error || 'Failed to toggle status' });
      }
    } catch (err: unknown) {
      setStatusNotice({ type: 'error', text: err instanceof Error ? err.message : 'Connection error' });
    }
  };

  const filteredApps = installedApps.filter(
    (app) =>
      String(app.name || '').toLowerCase().includes(searchQuery.toLowerCase()) ||
      (app.description && String(app.description).toLowerCase().includes(searchQuery.toLowerCase()))
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('apps.installed.title')}
        guideDocId={t('apps.guideDocId')}
        description={t('apps.installed.description')}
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

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
        {filteredApps.map((app) => {
          const isRunning = isActiveAppStatus(app.status);
          const safeWorkerUrl = sanitizeSafeExternalUrl(app.workerUrl, {
            allowHttpLocalhost: Boolean(import.meta.env.DEV),
            forbidTokenQuery: true,
          });

          return (
            <div
              key={app.id}
              className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl shadow-sm hover:shadow-md transition-shadow flex flex-col relative"
            >
              {/* Status Badge Positioned Absolute */}
              <div className="absolute top-4 right-4">
                <Badge variant={isRunning ? 'success' : 'default'} className="flex items-center gap-1 font-medium px-2 py-0.5">
                  {isRunning ? <CheckCircle2 size={12} /> : <Square size={12} />}
                  {isRunning ? t('apps.installed.running', 'Running') : t('apps.installed.stopped', 'Stopped')}
                </Badge>
              </div>

              <div className="p-5 flex-1">
                <div className="flex items-start justify-between mb-4 mt-2">
                  <div className="flex items-center space-x-4 min-w-0 pr-20">
                    <div className="w-12 h-12 flex-shrink-0 bg-blue-50 dark:bg-slate-800 text-2xl flex items-center justify-center rounded-lg border border-blue-100 dark:border-slate-700 text-blue-600 dark:text-blue-400">
                      {(() => {
                        const IconComponent = app.icon ? (LucideIcons as any)[app.icon] : (LucideIcons as any)['Box'];
                        return IconComponent ? <IconComponent size={24} /> : null;
                      })()}
                    </div>
                    <div className="min-w-0 flex-1">
                      <h3 className="text-lg font-medium text-cf-text dark:text-slate-100 truncate" title={app.name}>
                        {app.name}
                      </h3>
                      <p className="text-sm text-cf-gray-text dark:text-slate-400 truncate">
                        {app.author} • v{app.version}
                      </p>
                    </div>
                  </div>
                </div>

                {/* Update notification banner (in-place dispatch deferred — no legacy polling / no fake version bump) */}
                {app.hasUpdate && (
                  <div className="mb-3 p-3 border rounded-lg bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800/50">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <ArrowUpCircle size={18} className="text-amber-600 dark:text-amber-500 flex-shrink-0" />
                        <div>
                          <p className="text-sm font-medium text-amber-800 dark:text-amber-400">
                            {t('apps.installed.updateAvailable', 'Update available')}
                          </p>
                          <p className="text-xs text-amber-600 dark:text-amber-500">
                            v{app.version} → v{app.latestVersion}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleUpdate(app)}
                        className="px-3 py-1.5 rounded-md text-xs font-medium transition-colors bg-gray-200 dark:bg-slate-700 text-gray-700 dark:text-slate-200 hover:bg-gray-300 dark:hover:bg-slate-600"
                      >
                        {t('apps.installed.updateDeferred', 'Deferred')}
                      </button>
                    </div>
                  </div>
                )}

                <p className="text-sm text-gray-600 dark:text-slate-400 line-clamp-2">{app.description}</p>
              </div>

              <div className="border-t border-cf-border dark:border-slate-800 px-5 py-4 bg-background/50 dark:bg-slate-900/50 flex items-center justify-between rounded-b-xl">
                <div className="flex space-x-2">
                  {isRunning ? (
                    <button
                      onClick={() => void handleToggleStatus(app.id)}
                      className="p-2 text-gray-500 dark:text-slate-400 hover:text-amber-600 dark:hover:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-900/30 rounded-md transition-colors"
                      title={t('apps.installed.stop', 'Stop')}
                    >
                      <Square size={18} />
                    </button>
                  ) : (
                    <button
                      onClick={() => void handleToggleStatus(app.id)}
                      className="p-2 text-gray-500 dark:text-slate-400 hover:text-green-600 dark:hover:text-green-400 hover:bg-green-50 dark:hover:bg-green-900/30 rounded-md transition-colors"
                      title={t('apps.installed.restart', 'Start')}
                    >
                      <Play size={18} />
                    </button>
                  )}
                  <button
                    onClick={() => void handleUninstall(app)}
                    className="p-2 text-gray-500 dark:text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 rounded-md transition-colors"
                    title={t('apps.installed.uninstall')}
                  >
                    <Trash2 size={18} />
                  </button>
                </div>
                {safeWorkerUrl && (
                  <a
                    href={safeWorkerUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center space-x-1 text-sm font-medium text-blue-600 hover:text-blue-700 dark:text-blue-400 dark:hover:text-blue-300"
                  >
                    <span>{t('apps.installed.openApp')}</span>
                    <ExternalLink size={14} />
                  </a>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {loading && <div className="p-4 text-center text-gray-500 dark:text-slate-400">{t('common.loading')}</div>}
      {!loading && installedApps.length === 0 && (
        <div className="p-8 text-center text-gray-500 dark:text-slate-400 bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl">
          {t('apps.installed.empty', 'No applications installed yet.')}
        </div>
      )}
    </div>
  );
};

export default AppsPage;
