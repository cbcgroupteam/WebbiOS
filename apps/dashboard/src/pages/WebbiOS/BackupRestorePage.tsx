import { useState, useRef } from 'react';
import {  DatabaseBackup, Download, UploadCloud, Loader2 , HelpCircle } from 'lucide-react';
import { Button, useToast, UI_ICON_STROKE } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import { webbios } from '../../api';

export function BackupRestorePage() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [isExporting, setIsExporting] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleExport = async () => {
    try {
      setIsExporting(true);
      const data = await webbios.backup.exportSnapshot();

      const blob = new Blob([JSON.stringify(data.snapshot, null, 2)], { type: 'application/json' });
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `webbios-config-snapshot-${new Date().toISOString().split('T')[0]}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      window.URL.revokeObjectURL(url);

      showToast('success', t('common.messages.saveSuccess', 'Export successful'));
    } catch (error) {
      console.error('Export error:', error);
      showToast('error', t('common.messages.saveFailed', 'Export failed'));
    } finally {
      setIsExporting(false);
    }
  };

  const handleImportClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    try {
      setIsImporting(true);
      const text = await file.text();
      const snapshot = JSON.parse(text);

      if (!snapshot.version || !snapshot.data) {
        throw new Error('Invalid snapshot format');
      }

      await webbios.backup.importSnapshot(snapshot);
      showToast('success', t('common.messages.saveSuccess', 'Import successful. Please reload to apply.'));

      event.target.value = '';
    } catch (error) {
      console.error('Import error:', error);
      showToast('error', t('common.messages.saveFailed', 'Import failed'));
    } finally {
      setIsImporting(false);
    }
  };

  return (
    <div className="space-y-6">
      <div>
        <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold text-cf-text dark:text-slate-100">{t('webbios.backupRestore.title')}</h1>
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('webbios:open-support', { detail: { docId: t('webbios.backupRestoreGuideDocId') } }))}
              className="text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 transition-colors focus:outline-none mt-1"
              title={t('common.viewGuide', 'View user guide')}
            >
              <HelpCircle size={18} strokeWidth={UI_ICON_STROKE} />
            </button>
          </div>
        <p className="mt-2 text-sm text-cf-gray-text dark:text-slate-400">
          {t('webbios.backupRestore.description')}
        </p>
      </div>

      <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800/50 rounded-lg p-4">
        <div className="flex">
          <div className="flex-shrink-0">
            <svg className="h-5 w-5 text-blue-400 dark:text-blue-500" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
              <path fillRule="evenodd" d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a.75.75 0 000 1.5h.253a.25.25 0 01.244.304l-.459 2.066A1.75 1.75 0 0010.747 15H11a.75.75 0 000-1.5h-.253a.25.25 0 01-.244-.304l.459-2.066A1.75 1.75 0 009.253 9H9z" clipRule="evenodd" />
            </svg>
          </div>
          <div className="ml-3 flex-1 md:flex md:justify-between">
            <p className="text-sm text-blue-700 dark:text-blue-300">
              {t('webbios.backupRestore.infoMessage', 'All transaction data and files are safely encrypted and stored in Cloudflare D1 and R2, and backed up automatically every minute. You can view and restore raw data directly in the Cloudflare Dashboard.')}
            </p>
            <p className="mt-3 text-sm md:ml-6 md:mt-0">
              <a href="https://dash.cloudflare.com" target="_blank" rel="noreferrer" className="whitespace-nowrap font-medium text-blue-700 dark:text-blue-400 hover:text-blue-600 dark:hover:text-blue-300">
                {t('webbios.backupRestore.openCloudflare', 'Open Cloudflare')} <span aria-hidden="true">&rarr;</span>
              </a>
            </p>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="rounded-xl border border-cf-border dark:border-slate-800 bg-surface dark:bg-slate-900 shadow-sm overflow-hidden">
          <div className="flex flex-col space-y-1.5 p-6 bg-gray-50/50 dark:bg-slate-800/50 border-b border-cf-border dark:border-slate-800">
            <h3 className="text-lg font-semibold leading-none tracking-tight flex items-center gap-2 text-gray-900 dark:text-slate-100">
              <DatabaseBackup className="h-5 w-5 text-blue-500 dark:text-blue-400" />
              {t('webbios.backupRestore.export.title')}
            </h3>
          </div>
          <div className="p-6">
            <p className="text-sm text-gray-500 dark:text-slate-400 mb-6 min-h-[40px]">
              {t('webbios.backupRestore.export.description')}
            </p>
            <Button
              variant="primary"
              className="w-full flex items-center justify-center gap-2"
              onClick={handleExport}
              disabled={isExporting || isImporting}
            >
              {isExporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
              {isExporting ? t('common.actions.saving', 'Exporting...') : t('webbios.backupRestore.export.button')}
            </Button>
          </div>
        </div>

        <div className="rounded-xl border border-cf-border dark:border-slate-800 bg-surface dark:bg-slate-900 shadow-sm overflow-hidden">
          <div className="flex flex-col space-y-1.5 p-6 bg-gray-50/50 dark:bg-slate-800/50 border-b border-cf-border dark:border-slate-800">
            <h3 className="text-lg font-semibold leading-none tracking-tight flex items-center gap-2 text-gray-900 dark:text-slate-100">
              <UploadCloud className="h-5 w-5 text-green-500 dark:text-green-400" />
              {t('webbios.backupRestore.restore.title')}
            </h3>
          </div>
          <div className="p-6">
            <p className="text-sm text-gray-500 dark:text-slate-400 mb-6 min-h-[40px]">
              {t('webbios.backupRestore.restore.description')}
            </p>
            <input
              type="file"
              accept=".json"
              className="hidden"
              ref={fileInputRef}
              onChange={handleFileChange}
            />
            <Button
              variant="outline"
              className="w-full flex items-center justify-center gap-2 text-green-600 dark:text-green-400 border-green-200 dark:border-green-900/50 hover:bg-green-50 dark:hover:bg-green-900/20"
              onClick={handleImportClick}
              disabled={isExporting || isImporting}
            >
              {isImporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <UploadCloud className="h-4 w-4" />}
              {isImporting ? t('common.actions.saving', 'Importing...') : t('webbios.backupRestore.restore.button')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
