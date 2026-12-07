import * as LucideIcons from 'lucide-react';
import { Search, Download, Star, CheckCircle, ArrowUpCircle, AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useState, useEffect } from 'react';
import { webbios } from '../../api';
import { PageHeader, Badge, Button } from '@webbios/ui';

// Helper: Compare semver versions (returns true if v2 > v1)
function isNewerVersion(v1: string, v2: string): boolean {
  const parts1 = v1.split('.').map(Number);
  const parts2 = v2.split('.').map(Number);
  for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
    const a = parts1[i] || 0;
    const b = parts2[i] || 0;
    if (b > a) return true;
    if (b < a) return false;
  }
  return false;
}

const AppsStorePage = () => {
  const { t, i18n } = useTranslation();
  const [storeApps, setStoreApps] = useState<any[]>([]);
  const [installedApps, setInstalledApps] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const getLocalizedText = (text: string) => {
    if (!text) return '';
    try {
      const parsed = JSON.parse(text);
      return parsed[i18n.resolvedLanguage || 'en'] || parsed['en'] || text;
    } catch {
      return text;
    }
  };

  // Live marketplace provisioning, simulated progress, and legacy Platform job polling are explicitly disabled.
  const handleDeferredStoreAction = (action: 'install' | 'update', app: any) => {
    const appLabel = getLocalizedText(app.name) || app.slug || 'app';
    setStatusNotice(
      action === 'install'
        ? `Live installation for "${appLabel}" is disabled: marketplace provisioning and unauthenticated Platform dispatch are deferred until a signed release contract is approved.`
        : `Live update for "${appLabel}" is disabled: remote update dispatch and legacy Platform job polling are deferred until a signed release contract is approved.`
    );
  };

  useEffect(() => {
    const fetchData = async () => {
      try {
        const [storeRes, installedRes] = await Promise.all([
          webbios.client.get('/marketplace/apps'),
          webbios.client.get('/apps'),
        ]);

        if (storeRes.success && storeRes.data) {
          setStoreApps(storeRes.data);
        }
        if (installedRes.success && installedRes.data) {
          setInstalledApps(installedRes.data);
        }
      } catch (err) {
        console.error('Failed to fetch apps', err);
      } finally {
        setLoading(false);
      }
    };
    void fetchData();
  }, []);

  // Determine app status: 'installed' | 'update_available' | 'not_installed'
  const getAppStatus = (storeApp: any) => {
    const installed = installedApps.find(
      (a) => a.slug === storeApp.slug || a.id === storeApp.id
    );
    if (!installed) return { status: 'not_installed', installedVersion: null };

    const latestVersion = storeApp.latestVersion || storeApp.version;
    const hasUpdate = latestVersion && installed.version && isNewerVersion(installed.version, latestVersion);

    return {
      status: hasUpdate ? 'update_available' : 'installed',
      installedVersion: installed.version,
    };
  };

  const categories = [
    t('media.all'),
    t('apps.store.categories.marketing'),
    t('apps.store.categories.sales'),
    t('apps.store.categories.design'),
    t('apps.store.categories.inventory'),
    t('apps.store.categories.support'),
  ];

  const filteredStoreApps = storeApps.filter((app) => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    return (
      getLocalizedText(app.name).toLowerCase().includes(q) ||
      getLocalizedText(app.description).toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('apps.store.title')}
        guideDocId={t('apps.storeGuideDocId')}
        description={t('apps.store.description')}
      />

      <div
        role="status"
        className="rounded-lg border border-amber-300 bg-amber-50 dark:border-amber-800/50 dark:bg-amber-950/20 px-4 py-3 text-sm text-amber-900 dark:text-amber-300 flex items-start gap-2.5"
      >
        <AlertTriangle size={16} className="mt-0.5 flex-shrink-0 text-amber-600 dark:text-amber-400" />
        <div>
          <p className="font-medium">Read-only Catalog Mode — Live Marketplace Provisioning Deferred</p>
          <p className="text-xs mt-0.5">
            {statusNotice ||
              'Automated app installation, updates, simulated progress, and legacy Platform polling are disabled until a signed release and provisioning workflow are explicitly authorized.'}
          </p>
        </div>
      </div>

      <div className="flex flex-col md:flex-row gap-6">
        {/* Sidebar Filters */}
        <div className="w-full md:w-64 flex-shrink-0 space-y-6">
          <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-lg p-4">
            <h3 className="font-medium text-cf-text dark:text-slate-100 mb-4">{t('apps.store.filter')}</h3>
            <div className="space-y-2">
              {categories.map((cat, i) => (
                <label key={i} className="flex items-center space-x-2 cursor-pointer group">
                  <input type="checkbox" className="rounded border-gray-300 dark:border-slate-700 text-blue-600 focus:ring-blue-500 bg-white dark:bg-slate-800" defaultChecked={i === 0} />
                  <span className="text-sm text-gray-600 dark:text-slate-400 group-hover:text-cf-text dark:group-hover:text-slate-200 transition-colors">{cat}</span>
                </label>
              ))}
            </div>
          </div>

          <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-lg p-4">
            <h3 className="font-medium text-cf-text dark:text-slate-100 mb-4">{t('products.columns.price')}</h3>
            <div className="space-y-2">
              <label className="flex items-center space-x-2 cursor-pointer group">
                <input type="radio" name="price" className="border-gray-300 dark:border-slate-700 text-blue-600 focus:ring-blue-500 bg-white dark:bg-slate-800" defaultChecked />
                <span className="text-sm text-gray-600 dark:text-slate-400 group-hover:text-cf-text dark:group-hover:text-slate-200 transition-colors">{t('media.all')}</span>
              </label>
              <label className="flex items-center space-x-2 cursor-pointer group">
                <input type="radio" name="price" className="border-gray-300 dark:border-slate-700 text-blue-600 focus:ring-blue-500 bg-white dark:bg-slate-800" />
                <span className="text-sm text-gray-600 dark:text-slate-400 group-hover:text-cf-text dark:group-hover:text-slate-200 transition-colors">{t('apps.store.free')}</span>
              </label>
              <label className="flex items-center space-x-2 cursor-pointer group">
                <input type="radio" name="price" className="border-gray-300 dark:border-slate-700 text-blue-600 focus:ring-blue-500 bg-white dark:bg-slate-800" />
                <span className="text-sm text-gray-600 dark:text-slate-400 group-hover:text-cf-text dark:group-hover:text-slate-200 transition-colors">{t('apps.store.paid')}</span>
              </label>
            </div>
          </div>
        </div>

        {/* Main Content */}
        <div className="flex-1 space-y-6">
          <div className="flex relative">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 dark:text-gray-500" size={18} />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('apps.store.search')}
              className="w-full pl-11 pr-4 py-3 bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-700 rounded-lg shadow-sm focus:outline-none focus:ring-2 focus:ring-blue-500 transition-shadow dark:text-slate-200"
            />
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
            {filteredStoreApps.map((app) => {
              const { status, installedVersion } = getAppStatus(app);

              return (
                <div key={app.id} className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl p-5 hover:border-blue-300 dark:hover:border-blue-700 hover:shadow-lg transition-all group flex gap-5">
                  <div className="w-12 h-12 bg-gray-50 dark:bg-slate-800 text-2xl flex items-center justify-center rounded-lg border border-cf-border dark:border-slate-700 text-gray-500 dark:text-slate-400 flex-shrink-0">
                    {(() => {
                      const IconComponent = app.icon ? (LucideIcons as any)[app.icon] : (LucideIcons as any)['Box'];
                      return IconComponent ? <IconComponent size={24} /> : null;
                    })()}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex justify-between items-start mb-1">
                      <h3 className="text-base font-semibold text-cf-text dark:text-slate-100 truncate pr-2">{getLocalizedText(app.name)}</h3>
                      <span className="text-sm font-medium text-cf-text dark:text-slate-300 flex items-center">
                        {app.price === 0 ? <Badge variant="success">{t('apps.store.free', 'Free')}</Badge> : app.price}
                      </span>
                    </div>
                    <div className="flex items-center space-x-3 text-xs text-cf-gray-text dark:text-slate-400 mb-2">
                      <span>{app.category}</span>
                      <span className="w-1 h-1 rounded-full bg-gray-300 dark:bg-slate-600"></span>
                      <div className="flex items-center text-amber-500">
                        <Star size={12} fill="currentColor" className="mr-1" />
                        <span className="font-medium">{app.ratingAvg || 0}</span>
                        <span className="text-gray-400 dark:text-slate-500 ml-1">({app.downloadCount || 0})</span>
                      </div>
                    </div>
                    <p className="text-sm text-gray-600 dark:text-slate-400 line-clamp-2 mb-4">
                      {getLocalizedText(app.description)}
                    </p>

                    {status === 'installed' ? (
                      <div className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-400 border border-green-200 dark:border-green-800/50 w-fit">
                        <CheckCircle size={16} />
                        {t('apps.store.installed', 'Installed')} • v{installedVersion}
                      </div>
                    ) : status === 'update_available' ? (
                      <Button
                        onClick={() => handleDeferredStoreAction('update', app)}
                        variant="outline"
                        className="w-full sm:w-auto"
                      >
                        <ArrowUpCircle size={16} className="mr-2" />
                        {`${t('apps.store.updateDeferred', 'Update deferred')} v${installedVersion} → v${app.latestVersion || app.version}`}
                      </Button>
                    ) : (
                      <Button
                        onClick={() => handleDeferredStoreAction('install', app)}
                        variant="outline"
                        className="w-full sm:w-auto"
                      >
                        <Download size={16} className="mr-2" />
                        {t('apps.store.installDeferred', 'Install deferred')}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
            {loading && <div className="p-4 text-center text-gray-500 dark:text-slate-400">{t('common.loading')}</div>}
          </div>
        </div>
      </div>
    </div>
  );
};

export default AppsStorePage;
