import { useState, useEffect } from 'react';
import { DownloadCloud, RefreshCw, AlertTriangle, HelpCircle } from 'lucide-react';
import { useUpdateChecker } from '../../hooks/useUpdateChecker';
import { useTranslation } from 'react-i18next';
import { clearLegacyUpdateCachesAndDefer } from '../../utils/security';

export const UpdatesPage = () => {
  const { t } = useTranslation();
  const { deferredMessage, loadingCheck, checkUpdate } = useUpdateChecker(true);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const currentVersion = import.meta.env.VITE_APP_VERSION || '1.0.0';

  useEffect(() => {
    // Always clear any stale legacy job/update caches and never poll legacy Platform endpoints
    const deferred = clearLegacyUpdateCachesAndDefer(
      typeof window !== 'undefined' ? window.localStorage : null
    );
    setStatusNotice(deferred.message);
  }, []);

  const handleManualCheck = async () => {
    const state = await checkUpdate(true);
    setStatusNotice(state.message);
  };

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold text-cf-text dark:text-slate-100">{t('webbios.updates.title')}</h1>
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('webbios:open-support', { detail: { docId: t('webbios.updatesGuideDocId') } }))}
              className="text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 transition-colors focus:outline-none mt-1"
              title={t('common.viewGuide', 'View user guide')}
            >
              <HelpCircle size={18} strokeWidth={1.5} />
            </button>
          </div>
          <p className="text-cf-gray-text dark:text-slate-400 mt-1">{t('webbios.updates.subtitle')}</p>
        </div>

        <button
          onClick={() => void handleManualCheck()}
          disabled={loadingCheck}
          className="border border-cf-border hover:bg-gray-50 dark:hover:bg-slate-800 text-cf-text dark:text-slate-200 px-3.5 py-2 rounded-md font-medium text-sm transition-colors flex items-center space-x-2 shadow-xs"
        >
          <RefreshCw className={loadingCheck ? 'animate-spin' : ''} size={15} />
          <span>{loadingCheck ? 'Đang kiểm tra...' : 'Kiểm tra bản mới'}</span>
        </button>
      </div>

      <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-lg shadow-sm overflow-hidden">
        <div className="p-6 border-b border-cf-border dark:border-slate-800">
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-4">
              <div className="bg-gray-100 dark:bg-slate-800 p-3 rounded-full text-cf-gray-text dark:text-slate-400">
                <DownloadCloud size={28} />
              </div>
              <div>
                <h2 className="text-lg font-medium text-cf-text dark:text-slate-100">{t('webbios.updates.versionStatus')}</h2>
                <div className="flex items-center mt-1 space-x-2">
                  <span className="text-sm text-cf-gray-text dark:text-slate-400">
                    {t('webbios.updates.current')} <span className="font-medium text-cf-text dark:text-slate-100">v{currentVersion}</span>
                  </span>
                </div>
              </div>
            </div>

            <div className="bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-300 px-3 py-1.5 rounded-md flex items-center space-x-1.5 border border-amber-200 dark:border-amber-800/40">
              <AlertTriangle size={16} />
              <span className="text-sm font-medium">503 Deferred</span>
            </div>
          </div>

          <div
            role="status"
            className="mt-6 p-4 rounded border bg-amber-50 dark:bg-amber-950/20 border-amber-200 dark:border-amber-800/50"
          >
            <div className="flex items-start space-x-3 text-sm text-amber-900 dark:text-amber-300">
              <AlertTriangle size={16} className="text-amber-600 dark:text-amber-400 mt-0.5 flex-shrink-0" />
              <div className="space-y-1">
                <p className="font-medium">Remote Core Update &amp; Dispatch Deferred</p>
                <p>{statusNotice || deferredMessage}</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
