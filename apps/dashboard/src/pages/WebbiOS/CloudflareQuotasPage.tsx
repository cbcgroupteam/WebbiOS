import {  Database, Server, ExternalLink, HardDrive, LayoutGrid, Loader2 , HelpCircle } from 'lucide-react';
import { Button } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import { useState, useEffect } from 'react';
import { webbios } from '../../api';
import type { CloudflareQuotas } from '@webbios/sdk';

interface QuotaItemProps {
  label: string;
  usage: number;
  limit: number;
  unit: string;
  bgClass: string;
}

function QuotaProgressBar({ label, usage, limit, unit, bgClass }: QuotaItemProps) {
  const percentage = Math.min(100, Math.max(0, (usage / limit) * 100));
  
  // Format numbers with commas
  const formatNumber = (num: number) => new Intl.NumberFormat('en-US').format(num);

  return (
    <div className="mb-5 last:mb-0">
      <div className="flex justify-between items-end mb-1.5">
        <span className="text-sm font-medium text-cf-text dark:text-slate-200">{label}</span>
        <div className="text-right">
          <span className="text-sm font-semibold text-cf-text dark:text-slate-200">{formatNumber(usage)}</span>
          <span className="text-xs text-cf-gray-text dark:text-slate-500 ml-1">/ {formatNumber(limit)} {unit}</span>
        </div>
      </div>
      <div className="w-full bg-gray-100 dark:bg-slate-800 rounded-full h-2 shadow-inner">
        <div className={`${bgClass} h-2 rounded-full transition-all duration-500`} style={{ width: `${percentage}%` }}></div>
      </div>
    </div>
  );
}

export function CloudflareQuotasPage() {
  const { t } = useTranslation();
  const [quotas, setQuotas] = useState<CloudflareQuotas | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    async function fetchQuotas() {
      try {
        setLoading(true);
        const res = await webbios.cloudflare.getQuotas();
        setQuotas(res.data);
        setError(null);
      } catch (err: any) {
        console.error('Failed to fetch Cloudflare Quotas:', err);
        setError(err.message || 'Failed to load quotas');
        
        // Fallback default values
        setQuotas({
          workers: { requests: 0, cpuTime: 0 },
          d1: { reads: 0, writes: 0, storage: 0 },
          r2: { storage: 0, classA: 0, classB: 0 },
          do: { requests: 0, duration: 0, sqlReads: 0 }
        });
      } finally {
        setLoading(false);
      }
    }
    fetchQuotas();
  }, []);
  
  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold text-cf-text dark:text-slate-100">{t('webbios.cloudflareQuotas.title', 'Cloudflare Quotas')}</h1>
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('webbios:open-support', { detail: { docId: t('webbios.cloudflareQuotasGuideDocId') } }))}
              className="text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 transition-colors focus:outline-none mt-1"
              title={t('common.viewGuide', 'View user guide')}
            >
              <HelpCircle size={18} strokeWidth={1.5} />
            </button>
          </div>
          <p className="mt-2 text-sm text-cf-gray-text dark:text-slate-400">
            {t('webbios.cloudflareQuotas.description', 'Monitor and manage Cloudflare system resources utilized by WebbiOS.')}
          </p>
        </div>
        <Button 
          onClick={() => window.open('https://dash.cloudflare.com', '_blank')}
          variant="outline"
          className="flex items-center gap-2"
        >
          {t('webbios.cloudflareQuotas.dashboardBtn', 'Open Cloudflare Dashboard')}
          <ExternalLink className="h-4 w-4" />
        </Button>
      </div>

      {error && (
        <div className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 text-red-600 dark:text-red-400 px-4 py-3 rounded-lg text-sm">
          {error}
        </div>
      )}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
        
        {/* Workers Quota */}
        <div className="rounded-xl border border-cf-border dark:border-slate-800 bg-surface dark:bg-slate-900 shadow-sm overflow-hidden flex flex-col">
          <div className="flex flex-row items-center justify-between p-5 bg-gray-50/50 dark:bg-slate-800/50 border-b border-cf-border dark:border-slate-800">
            <h3 className="text-lg font-semibold leading-none tracking-tight flex items-center gap-2 text-cf-text dark:text-slate-100">
              <Server className="h-5 w-5 text-orange-500" />
              {t('webbios.cloudflareQuotas.workers.title', 'Workers (Compute)')}
            </h3>
            <a href="https://developers.cloudflare.com/workers/platform/pricing/" target="_blank" rel="noreferrer" className="text-xs text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1">
              {t('webbios.cloudflareQuotas.upgradePaid', 'Upgrade to Paid')}
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
          <div className="p-5 flex-1 relative">
            {loading && (
              <div className="absolute inset-0 bg-white/50 dark:bg-slate-900/50 flex items-center justify-center z-10 rounded-b-xl">
                <Loader2 className="h-6 w-6 text-cf-brand animate-spin" />
              </div>
            )}
            <QuotaProgressBar label={t('webbios.cloudflareQuotas.workers.requests', 'Requests')} usage={quotas?.workers.requests || 0} limit={100000} unit="req/day" bgClass="bg-orange-500" />
            <QuotaProgressBar label={t('webbios.cloudflareQuotas.workers.cpu', 'CPU Time')} usage={quotas?.workers.cpuTime || 0} limit={10} unit="ms/req" bgClass="bg-orange-400" />
          </div>
        </div>

        {/* D1 Quota */}
        <div className="rounded-xl border border-cf-border dark:border-slate-800 bg-surface dark:bg-slate-900 shadow-sm overflow-hidden flex flex-col">
          <div className="flex flex-row items-center justify-between p-5 bg-gray-50/50 dark:bg-slate-800/50 border-b border-cf-border dark:border-slate-800">
            <h3 className="text-lg font-semibold leading-none tracking-tight flex items-center gap-2 text-cf-text dark:text-slate-100">
              <Database className="h-5 w-5 text-blue-500" />
              {t('webbios.cloudflareQuotas.d1.title', 'D1 (Database)')}
            </h3>
            <a href="https://developers.cloudflare.com/d1/platform/pricing/" target="_blank" rel="noreferrer" className="text-xs text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1">
              {t('webbios.cloudflareQuotas.upgradePaid', 'Upgrade to Paid')}
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
          <div className="p-5 flex-1 relative">
            {loading && (
              <div className="absolute inset-0 bg-white/50 dark:bg-slate-900/50 flex items-center justify-center z-10 rounded-b-xl">
                <Loader2 className="h-6 w-6 text-cf-brand animate-spin" />
              </div>
            )}
            <QuotaProgressBar label={t('webbios.cloudflareQuotas.d1.reads', 'Rows Read')} usage={quotas?.d1.reads || 0} limit={5000000} unit="rows/day" bgClass="bg-blue-500" />
            <QuotaProgressBar label={t('webbios.cloudflareQuotas.d1.writes', 'Rows Written')} usage={quotas?.d1.writes || 0} limit={100000} unit="rows/day" bgClass="bg-indigo-500" />
            <QuotaProgressBar label={t('webbios.cloudflareQuotas.d1.storage', 'Storage')} usage={quotas?.d1.storage || 0} limit={5} unit="GB" bgClass="bg-cyan-500" />
          </div>
        </div>

        {/* R2 Storage Quota */}
        <div className="rounded-xl border border-cf-border dark:border-slate-800 bg-surface dark:bg-slate-900 shadow-sm overflow-hidden flex flex-col">
          <div className="flex flex-row items-center justify-between p-5 bg-gray-50/50 dark:bg-slate-800/50 border-b border-cf-border dark:border-slate-800">
            <h3 className="text-lg font-semibold leading-none tracking-tight flex items-center gap-2 text-cf-text dark:text-slate-100">
              <HardDrive className="h-5 w-5 text-purple-500" />
              {t('webbios.cloudflareQuotas.r2.title', 'R2 (Object Storage)')}
            </h3>
            <a href="https://developers.cloudflare.com/r2/pricing/" target="_blank" rel="noreferrer" className="text-xs text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1">
              {t('webbios.cloudflareQuotas.upgradePaid', 'Upgrade to Paid')}
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
          <div className="p-5 flex-1 relative">
            {loading && (
              <div className="absolute inset-0 bg-white/50 dark:bg-slate-900/50 flex items-center justify-center z-10 rounded-b-xl">
                <Loader2 className="h-6 w-6 text-cf-brand animate-spin" />
              </div>
            )}
            <QuotaProgressBar label={t('webbios.cloudflareQuotas.r2.storage', 'Storage')} usage={quotas?.r2.storage || 0} limit={10} unit="GB" bgClass="bg-purple-500" />
            <QuotaProgressBar label={t('webbios.cloudflareQuotas.r2.classA', 'Class A Operations')} usage={quotas?.r2.classA || 0} limit={1000000} unit="ops/mo" bgClass="bg-fuchsia-500" />
            <QuotaProgressBar label={t('webbios.cloudflareQuotas.r2.classB', 'Class B Operations')} usage={quotas?.r2.classB || 0} limit={10000000} unit="ops/mo" bgClass="bg-pink-500" />
          </div>
        </div>

        {/* Durable Objects Quota */}
        <div className="rounded-xl border border-cf-border dark:border-slate-800 bg-surface dark:bg-slate-900 shadow-sm overflow-hidden flex flex-col">
          <div className="flex flex-row items-center justify-between p-5 bg-gray-50/50 dark:bg-slate-800/50 border-b border-cf-border dark:border-slate-800">
            <h3 className="text-lg font-semibold leading-none tracking-tight flex items-center gap-2 text-cf-text dark:text-slate-100">
              <LayoutGrid className="h-5 w-5 text-emerald-500" />
              {t('webbios.cloudflareQuotas.do.title', 'Durable Objects')}
            </h3>
            <a href="https://developers.cloudflare.com/durable-objects/platform/pricing/" target="_blank" rel="noreferrer" className="text-xs text-blue-600 dark:text-blue-400 hover:underline flex items-center gap-1">
              {t('webbios.cloudflareQuotas.upgradePaid', 'Upgrade to Paid')}
              <ExternalLink className="h-3 w-3" />
            </a>
          </div>
          <div className="p-5 flex-1 relative">
            {loading && (
              <div className="absolute inset-0 bg-white/50 dark:bg-slate-900/50 flex items-center justify-center z-10 rounded-b-xl">
                <Loader2 className="h-6 w-6 text-cf-brand animate-spin" />
              </div>
            )}
            <QuotaProgressBar label={t('webbios.cloudflareQuotas.do.requests', 'Requests')} usage={quotas?.do.requests || 0} limit={100000} unit="req/day" bgClass="bg-emerald-500" />
            <QuotaProgressBar label={t('webbios.cloudflareQuotas.do.duration', 'Duration')} usage={quotas?.do.duration || 0} limit={13000} unit="GB-s/day" bgClass="bg-teal-500" />
            <QuotaProgressBar label={t('webbios.cloudflareQuotas.do.sqlReads', 'SQL Rows Read')} usage={quotas?.do.sqlReads || 0} limit={50000000} unit="rows/day" bgClass="bg-green-500" />
          </div>
        </div>

      </div>
    </div>
  );
}
