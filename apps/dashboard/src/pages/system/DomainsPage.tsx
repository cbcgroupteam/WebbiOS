import { useTranslation } from 'react-i18next';
import {  Globe, Plus , HelpCircle } from 'lucide-react';
import { SearchInput, Button } from '@webbios/ui';

const DomainsPage = () => {
  const { t } = useTranslation();

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold text-cf-text dark:text-slate-100">{t('sidebar.domains', 'Domains')}</h1>
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('webbios:open-support', { detail: { docId: t('domains.guideDocId') } }))}
              className="text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 transition-colors focus:outline-none mt-1"
              title={t('common.viewGuide', 'View user guide')}
            >
              <HelpCircle size={18} strokeWidth={1.5} />
            </button>
          </div>
          <p className="text-sm text-cf-gray-text dark:text-slate-400 mt-1">{t('domains.description', 'Manage and register custom domains for your ERP system.')}</p>
        </div>
        <Button variant="primary">
          <Plus size={16} className="mr-2" />
          <span>{t('domains.add', 'Add domain')}</span>
        </Button>
      </div>

      <div className="bg-surface border border-cf-border dark:bg-slate-900 dark:border-slate-800 rounded-xl shadow-sm overflow-hidden min-h-[400px]">
        <div className="p-4 border-b border-cf-border dark:border-slate-800 flex justify-between items-center bg-gray-50/50 dark:bg-slate-900/50">
          <div className="w-64">
            <SearchInput placeholder={t('common.placeholders.search', 'Search...')} />
          </div>
        </div>
        
        <div className="flex flex-col items-center justify-center py-20 text-center animate-in fade-in">
          <div className="w-16 h-16 bg-blue-50 dark:bg-blue-900/30 rounded-full flex items-center justify-center mb-4">
            <Globe className="w-8 h-8 text-blue-500 dark:text-blue-400" />
          </div>
          <h3 className="text-lg font-medium text-gray-900 dark:text-slate-200">{t('domains.empty.title', 'No domains yet')}</h3>
          <p className="text-sm text-gray-500 dark:text-slate-400 max-w-md mt-2">
            {t('domains.empty.description', 'Connect an existing domain or find and register a new one directly through WebbiOS to enhance your brand identity.')}
          </p>
          <Button variant="outline" className="mt-6">
            {t('domains.find', 'Find new domain')}
          </Button>
        </div>
      </div>
    </div>
  );
};

export default DomainsPage;
