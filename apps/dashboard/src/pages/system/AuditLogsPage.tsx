import { useState, useEffect } from 'react';
import {  Download, Activity, X , HelpCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { exportData } from '@webbios/sdk';
import type { ExportFormat } from '@webbios/sdk';
import { webbios } from '../../api';
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell, SearchInput, Select, Button, Modal } from '@webbios/ui';

interface AuditLog {
  id: string;
  action: string;
  userEmail?: string;
  resourceType: string;
  resourceTitle?: string;
  createdAt: string;
  changes?: any;
}

const AuditLogsPage = () => {
  const { t } = useTranslation();
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [loading, setLoading] = useState(true);
  const [timeFilter, setTimeFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);

  const [isExportModalOpen, setIsExportModalOpen] = useState(false);
  const [exportTimeRange, setExportTimeRange] = useState('last30Days');
  const [exportFormat, setExportFormat] = useState('csv');

  const [customDateRange, setCustomDateRange] = useState({ start: '', end: '' });
  const [appliedCustomDate, setAppliedCustomDate] = useState({ start: '', end: '' });
  const [showCustomDateModal, setShowCustomDateModal] = useState(false);

  // We use a ref or state to track which context (main or export) opened the custom date modal
  const [customDateContext, setCustomDateContext] = useState<'main' | 'export'>('main');

  const timeFilters = [
    { value: 'all', label: t('audit.timeFilters.all') },
    { value: 'today', label: t('audit.timeFilters.today') },
    { value: 'last7Days', label: t('audit.timeFilters.last7Days') },
    { value: 'last30Days', label: t('audit.timeFilters.last30Days') },
    { value: 'thisYear', label: t('audit.timeFilters.thisYear') },
    { value: 'custom', label: t('audit.timeFilters.custom') }
  ];

  useEffect(() => {
    const handler = setTimeout(() => {
      if (searchQuery !== debouncedSearch) {
        setDebouncedSearch(searchQuery);
        setPage(1);
      }
    }, 500);
    return () => clearTimeout(handler);
  }, [searchQuery, debouncedSearch]);

  useEffect(() => {
    if (timeFilter === 'custom' && (!appliedCustomDate.start || !appliedCustomDate.end)) return;
    fetchLogs();
  }, [timeFilter, debouncedSearch, page, appliedCustomDate.start, appliedCustomDate.end]);

  const fetchLogs = async () => {
    try {
      setLoading(true);
      const res = await webbios.auditLogs.list({ 
        page, 
        limit: 20, 
        timeFilter, 
        startDate: timeFilter === 'custom' ? appliedCustomDate.start : undefined,
        endDate: timeFilter === 'custom' ? appliedCustomDate.end : undefined,
        search: debouncedSearch 
      });
      setLogs(res.data);
      setTotal(res.meta.total);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  const handleExport = async () => {
    try {
      setLoading(true);
      const res = await webbios.auditLogs.list({ 
        page: 1, 
        limit: 1000, 
        timeFilter: exportTimeRange, 
        startDate: exportTimeRange === 'custom' ? appliedCustomDate.start : undefined,
        endDate: exportTimeRange === 'custom' ? appliedCustomDate.end : undefined,
        search: debouncedSearch 
      });
      await exportData({
        data: res.data,
        columns: [
          { label: 'Action', width: 20, getValue: (log) => log.action },
          { label: 'User', width: 30, getValue: (log) => log.userEmail || 'System' },
          { label: 'Resource', width: 35, getValue: (log) => `${log.resourceType} (${log.resourceTitle || ''})` },
          { label: 'Date', width: 25, getValue: (log) => new Date(log.createdAt).toLocaleString() },
          { label: 'Changes', width: 50, getValue: (log) => log.changes ? JSON.stringify(log.changes) : '' }
        ],
        format: exportFormat as ExportFormat,
        filename: `AuditLogs_${exportTimeRange}`,
        txtHeaderTitle: 'AUDIT LOGS EXPORT'
      });
      setIsExportModalOpen(false);
    } catch (err: any) {
      alert('Error exporting logs: ' + err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold text-cf-text dark:text-slate-100">{t('audit.title')}</h1>
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('webbios:open-support', { detail: { docId: t('audit.guideDocId') } }))}
              className="text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 transition-colors focus:outline-none mt-1"
              title={t('common.viewGuide', 'View user guide')}
            >
              <HelpCircle size={18} strokeWidth={1.5} />
            </button>
          </div>
          <p className="text-sm text-cf-gray-text dark:text-slate-400 mt-1">{t('audit.description')}</p>
        </div>
        <div className="flex space-x-2">
          <Button variant="outline" className="flex items-center space-x-2" onClick={() => setIsExportModalOpen(true)}>
            <Download size={16} />
            <span>{t('audit.export')}</span>
          </Button>
        </div>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-lg shadow-sm overflow-hidden">
        <div className="p-4 border-b border-cf-border dark:border-slate-800 flex flex-wrap items-center gap-4 bg-gray-50/50 dark:bg-slate-800/50">
          <div className="relative flex-1 min-w-[200px] max-w-sm">
            <SearchInput 
              placeholder={t('audit.search')} 
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClear={() => setSearchQuery('')}
            />
          </div>
          <div className="relative min-w-[180px] flex items-center gap-2">
             <Select
                value={timeFilter}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === 'custom') {
                    setCustomDateContext('main');
                    setShowCustomDateModal(true);
                  } else {
                    setTimeFilter(val);
                    setPage(1);
                  }
                }}
              >
                {timeFilters.map((filter) => (
                  <option key={filter.value} value={filter.value}>
                    {filter.label}
                  </option>
                ))}
              </Select>
              {timeFilter === 'custom' && appliedCustomDate.start && appliedCustomDate.end && (
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => {
                      setCustomDateContext('main');
                      setShowCustomDateModal(true);
                    }}
                    className="px-3 py-1.5 bg-blue-50 text-blue-700 text-sm font-medium rounded-md border border-blue-200 hover:bg-blue-100 transition-colors whitespace-nowrap"
                  >
                    {new Date(appliedCustomDate.start).toLocaleDateString()} - {new Date(appliedCustomDate.end).toLocaleDateString()}
                  </button>
                  <button
                    onClick={() => {
                      setTimeFilter('all');
                      setPage(1);
                    }}
                    className="p-1.5 text-gray-400 dark:text-slate-500 hover:text-red-500 hover:bg-red-50 rounded-md transition-colors"
                  >
                    <X size={16} />
                  </button>
                </div>
              )}
          </div>
        </div>

        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('audit.columns.action')}</TableHead>
              <TableHead>{t('audit.columns.user')}</TableHead>
              <TableHead>{t('audit.columns.details')}</TableHead>
              <TableHead>{t('audit.columns.date')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading && logs.length === 0 ? (
              <TableRow>
                <TableCell colSpan={4} className="text-center text-gray-500 dark:text-slate-400 py-8">
                  {t('common.loading')}
                </TableCell>
              </TableRow>
            ) : logs.length === 0 ? (
              <TableRow>
                <TableCell colSpan={4} className="text-center text-gray-500 dark:text-slate-400 py-8">
                  {t('common.noData')}
                </TableCell>
              </TableRow>
            ) : (
              logs.map(log => (
                <TableRow key={log.id}>
                  <TableCell>
                    <div className="flex items-center space-x-3">
                      <div className="p-1.5 rounded-full bg-blue-100 dark:bg-blue-900/50 text-blue-600 dark:text-blue-400">
                        <Activity size={14} />
                      </div>
                      <span className="font-medium text-cf-text dark:text-slate-200">{log.action}</span>
                    </div>
                  </TableCell>
                  <TableCell className="text-gray-600 dark:text-slate-400">
                    {log.userEmail || t('common.system')}
                  </TableCell>
                  <TableCell className="text-gray-500 dark:text-slate-400 max-w-xs truncate" title={log.changes ? JSON.stringify(log.changes) : ''}>
                    {log.resourceType}: {log.resourceTitle}
                  </TableCell>
                  <TableCell className="text-gray-500 dark:text-slate-400">
                    {new Date(log.createdAt).toLocaleString()}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
        
        {/* Simple pagination */}
        <div className="p-4 border-t border-cf-border dark:border-slate-800 flex items-center justify-between">
          <span className="text-sm text-gray-500 dark:text-slate-400">
            {t('common.total')}: {total}
          </span>
          <div className="flex items-center space-x-2">
            <Button 
              variant="outline"
              size="sm"
              disabled={page === 1} 
              onClick={() => setPage(p => p - 1)}
            >
              {t('common.prev')}
            </Button>
            <span className="text-sm text-gray-700 dark:text-slate-300 mx-2">{t('common.page')} {page}</span>
            <Button 
              variant="outline"
              size="sm"
              disabled={logs.length < 20} 
              onClick={() => setPage(p => p + 1)}
            >
              {t('common.next')}
            </Button>
          </div>
        </div>
      </div>

      <Modal
        isOpen={isExportModalOpen}
        onClose={() => setIsExportModalOpen(false)}
        title={t('audit.exportModal.title')}
        maxWidth="md"
        footer={
          <>
            <Button variant="outline" onClick={() => setIsExportModalOpen(false)}>
              {t('audit.exportModal.cancel')}
            </Button>
            <Button onClick={handleExport} disabled={loading}>
              {t('audit.exportModal.export')}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row gap-4">
            <div className="flex-1">
              <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">
                {t('audit.exportModal.timeRange')}
              </label>
              <div className="flex flex-col gap-2">
                <Select
                  value={exportTimeRange}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val === 'custom') {
                      setCustomDateContext('export');
                      setShowCustomDateModal(true);
                    } else {
                      setExportTimeRange(val);
                    }
                  }}
                  wrapperClassName="w-full flex"
                >
                  {timeFilters.map((filter) => (
                    <option key={filter.value} value={filter.value}>
                      {filter.label}
                    </option>
                  ))}
                </Select>
                {exportTimeRange === 'custom' && appliedCustomDate.start && appliedCustomDate.end && (
                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => {
                        setCustomDateContext('export');
                        setShowCustomDateModal(true);
                      }}
                      className="px-3 py-1.5 bg-blue-50 text-blue-700 text-sm font-medium rounded-md border border-blue-200 hover:bg-blue-100 transition-colors whitespace-nowrap"
                    >
                      {new Date(appliedCustomDate.start).toLocaleDateString()} - {new Date(appliedCustomDate.end).toLocaleDateString()}
                    </button>
                    <button
                      onClick={() => setExportTimeRange('all')}
                      className="p-1.5 text-gray-400 dark:text-slate-500 hover:text-red-500 hover:bg-red-50 rounded-md transition-colors"
                    >
                      <X size={16} />
                    </button>
                  </div>
                )}
              </div>
            </div>
            <div className="flex-1">
              <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">
                {t('audit.exportModal.format')}
              </label>
              <Select
                value={exportFormat}
                onChange={(e) => setExportFormat(e.target.value)}
                wrapperClassName="w-full flex"
              >
                <option value="txt">{t('audit.exportModal.formatText')}</option>
                <option value="xlsx">{t('audit.exportModal.formatExcel')}</option>
                <option value="csv">{t('audit.exportModal.formatCsv')}</option>
              </Select>
            </div>
          </div>
        </div>
      </Modal>

      {/* ─── Custom Date Modal ────────────────────────── */}
      <Modal
        isOpen={showCustomDateModal}
        onClose={() => setShowCustomDateModal(false)}
        title={t('audit.timeFilters.custom')}
        maxWidth="sm"
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => {
                setShowCustomDateModal(false);
                if (customDateContext === 'main' && timeFilter === 'custom' && (!customDateRange.start || !customDateRange.end)) {
                  setTimeFilter('all');
                } else if (customDateContext === 'export' && exportTimeRange === 'custom' && (!customDateRange.start || !customDateRange.end)) {
                  setExportTimeRange('all');
                }
              }}
            >
              {t('common.actions.cancel')}
            </Button>
            <Button
              onClick={() => {
                setAppliedCustomDate(customDateRange);
                if (customDateContext === 'main') {
                  setTimeFilter('custom');
                  setPage(1);
                } else {
                  setExportTimeRange('custom');
                }
                setShowCustomDateModal(false);
              }}
              disabled={!customDateRange.start || !customDateRange.end}
            >
              {t('audit.timeFilters.apply')}
            </Button>
          </>
        }
      >
        <div className="space-y-4 pt-2">
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">{t('audit.timeFilters.startDate')}</label>
            <input
              type="date"
              value={customDateRange.start}
              onChange={e => setCustomDateRange(p => ({ ...p, start: e.target.value }))}
              className="w-full px-3 py-2 bg-white dark:bg-slate-900 text-cf-text dark:text-slate-100 border border-gray-300 dark:border-slate-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 dark:[color-scheme:dark]"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">{t('audit.timeFilters.endDate')}</label>
            <input
              type="date"
              value={customDateRange.end}
              onChange={e => setCustomDateRange(p => ({ ...p, end: e.target.value }))}
              className="w-full px-3 py-2 bg-white dark:bg-slate-900 text-cf-text dark:text-slate-100 border border-gray-300 dark:border-slate-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 dark:[color-scheme:dark]"
            />
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default AuditLogsPage;
