import { useState, useEffect } from 'react';
import {  Clock, Play, Pause, Calendar, Trash2 , HelpCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { webbios } from '../../api';
import type { CronJob } from '@webbios/sdk';
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell, SearchInput, Button, Modal, Select, UI_ICON_STROKE } from '@webbios/ui';

const CronJobsPage = () => {
  const { t } = useTranslation();
  const [jobs, setJobs] = useState<CronJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  
  // Modal states
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [formData, setFormData] = useState({
    name: '',
    taskType: 'http_request',
    scheduleType: 'day', // 'minute', 'hour', 'day', 'week', 'month', 'custom'
    scheduleTime: '00:00', // HH:mm
    scheduleDayOfWeek: '1',
    scheduleDayOfMonth: '1',
    customCron: '',
    
    // HTTP Request
    httpUrl: '',
    httpMethod: 'POST',
    
    // App Event
    appEventTrigger: 'order.created',
    appEventAction: 'send_email',
    
    // System Cleanup
    cleanupTarget: 'temp_files',
    
    // RAG Pipeline
    ragSource: 'wiki'
  });

  // Debounce search
  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearch(searchQuery);
    }, 500);
    return () => clearTimeout(handler);
  }, [searchQuery]);

  const fetchJobs = async () => {
    try {
      setLoading(true);
      const res = await webbios.cronJobs.list({ search: debouncedSearch });
      setJobs(res.data);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchJobs();
  }, [debouncedSearch]);

  const handleCreate = async () => {
    if (!formData.name) return;
    
    // 1. Build Cron Expression
    let finalCron = formData.customCron;
    if (formData.scheduleType !== 'custom') {
      const [h, m] = formData.scheduleTime.split(':');
      if (formData.scheduleType === 'minute') finalCron = '* * * * *';
      else if (formData.scheduleType === 'hour') finalCron = `0 * * * *`;
      else if (formData.scheduleType === 'day') finalCron = `${m || 0} ${h || 0} * * *`;
      else if (formData.scheduleType === 'week') finalCron = `${m || 0} ${h || 0} * * ${formData.scheduleDayOfWeek}`;
      else if (formData.scheduleType === 'month') finalCron = `${m || 0} ${h || 0} ${formData.scheduleDayOfMonth} * *`;
    }
    if (!finalCron) return;

    // 2. Build Payload
    let finalPayload: any = {};
    if (formData.taskType === 'http_request') {
      finalPayload = { url: formData.httpUrl, method: formData.httpMethod };
    } else if (formData.taskType === 'app_event') {
      finalPayload = { event: formData.appEventTrigger, action: formData.appEventAction };
    } else if (formData.taskType === 'system_cleanup') {
      finalPayload = { target: formData.cleanupTarget };
      if (formData.cleanupTarget === 'create_chunks') {
        finalPayload.source = formData.ragSource;
      }
    }
    
    try {
      setCreating(true);
      const res = await webbios.cronJobs.create({
        name: formData.name,
        taskType: formData.taskType,
        cronExpression: finalCron,
        payload: JSON.stringify(finalPayload)
      });
      
      if (res.success) {
        setIsCreateModalOpen(false);
        // Reset
        setFormData(prev => ({ ...prev, name: '', customCron: '', httpUrl: '' }));
        fetchJobs();
      } else {
        alert(res.error || t('cronJobs.messages.error'));
      }
    } catch (err: any) {
      alert(err.message);
    } finally {
      setCreating(false);
    }
  };

  const handleToggleStatus = async (job: CronJob) => {
    try {
      const newStatus = job.status === 'active' ? 'paused' : 'active';
      const res = await webbios.cronJobs.updateStatus(job.id, newStatus);
      if (res.success) {
        setJobs(jobs.map(j => j.id === job.id ? { ...j, status: newStatus } : j));
      }
    } catch (err) {
      console.error(err);
    }
  };

  const handleDelete = async (id: string) => {
    if (!confirm(t('common.actions.delete') + '?')) return;
    try {
      const res = await webbios.cronJobs.delete(id);
      if (res.success) {
        fetchJobs();
      }
    } catch (err) {
      console.error(err);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold text-cf-text dark:text-slate-100">{t('cronJobs.title')}</h1>
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('webbios:open-support', { detail: { docId: t('cronJobs.guideDocId') } }))}
              className="text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 transition-colors focus:outline-none mt-1"
              title={t('common.viewGuide', 'View user guide')}
            >
              <HelpCircle size={18} strokeWidth={UI_ICON_STROKE} />
            </button>
          </div>
          <p className="text-sm text-cf-gray-text dark:text-slate-400 mt-1">{t('cronJobs.description')}</p>
        </div>
        <div className="flex space-x-2">
          <Button onClick={() => setIsCreateModalOpen(true)}>
            {t('cronJobs.createJob')}
          </Button>
        </div>
      </div>

      {/* Toolbar */}
      <div className="bg-white dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-lg shadow-sm overflow-hidden">
        <div className="p-4 border-b border-cf-border dark:border-slate-800 flex flex-wrap items-center gap-4 bg-gray-50/50 dark:bg-slate-800/50">
          <div className="relative flex-1 min-w-[200px] max-w-sm">
            <SearchInput 
              placeholder={t('cronJobs.search')} 
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClear={() => setSearchQuery('')}
            />
          </div>
        </div>

        {/* Table List */}
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('cronJobs.columns.jobName')}</TableHead>
              <TableHead>{t('cronJobs.columns.schedule')}</TableHead>
              <TableHead>{t('cronJobs.columns.nextRun')}</TableHead>
              <TableHead>{t('cronJobs.columns.lastRun')}</TableHead>
              <TableHead>{t('cronJobs.columns.status')}</TableHead>
              <TableHead className="text-right">{t('cronJobs.columns.actions')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {loading ? (
              <TableRow>
                <TableCell colSpan={6} className="h-24 text-center text-cf-gray-text dark:text-slate-400">
                  {t('common.loading')}
                </TableCell>
              </TableRow>
            ) : jobs.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="h-48 text-center text-cf-gray-text dark:text-slate-400">
                  <div className="flex flex-col items-center justify-center space-y-3">
                    <Clock className="h-10 w-10 text-cf-light-text dark:text-slate-600" />
                    <p className="text-lg font-medium text-cf-text dark:text-slate-300">{t('cronJobs.noJobs')}</p>
                    <p className="text-sm">{t('cronJobs.getStarted')}</p>
                  </div>
                </TableCell>
              </TableRow>
            ) : (
              jobs.map((job) => (
                <TableRow key={job.id}>
                  <TableCell>
                    <div className="flex items-center">
                      <div className="w-8 h-8 rounded-lg bg-indigo-50 dark:bg-indigo-900/30 flex items-center justify-center mr-3 flex-shrink-0">
                        <Clock className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                      </div>
                      <div>
                        <div className="font-medium text-cf-text dark:text-slate-200">{job.name}</div>
                        <div className="text-xs text-cf-gray-text dark:text-slate-400 mt-0.5">{job.taskType}</div>
                      </div>
                    </div>
                  </TableCell>
                  <TableCell>
                    <span className="inline-flex items-center px-2.5 py-1 rounded-md text-xs font-medium bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300 font-mono">
                      {job.cronExpression || '-'}
                    </span>
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center text-sm text-cf-text dark:text-slate-300">
                      <Calendar className="w-4 h-4 mr-2 text-cf-gray-text dark:text-slate-500" />
                      {new Date(job.nextRunAt).toLocaleString()}
                    </div>
                  </TableCell>
                  <TableCell className="text-cf-gray-text dark:text-slate-400">
                    {job.lastRunAt ? new Date(job.lastRunAt).toLocaleString() : '-'}
                  </TableCell>
                  <TableCell>
                    {job.status === 'active' ? (
                      <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-100 dark:border-emerald-500/20">
                        <span className="w-1.5 h-1.5 bg-emerald-500 rounded-full mr-1.5 animate-pulse"></span>
                        {t('cronJobs.status.active')}
                      </span>
                    ) : (
                      <span className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-100 dark:border-amber-500/20">
                        <span className="w-1.5 h-1.5 bg-amber-500 rounded-full mr-1.5"></span>
                        {t('cronJobs.status.paused')}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex items-center justify-end gap-2">
                      {job.status === 'active' ? (
                        <button onClick={() => handleToggleStatus(job)} className="p-1.5 text-cf-gray-text dark:text-slate-400 hover:text-amber-600 dark:hover:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-500/10 rounded-lg transition-colors" title={t('cronJobs.actions.pause')}>
                          <Pause className="w-4 h-4" />
                        </button>
                      ) : (
                        <button onClick={() => handleToggleStatus(job)} className="p-1.5 text-cf-gray-text dark:text-slate-400 hover:text-emerald-600 dark:hover:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-500/10 rounded-lg transition-colors" title={t('cronJobs.actions.resume')}>
                          <Play className="w-4 h-4" />
                        </button>
                      )}
                      <button onClick={() => handleDelete(job.id)} className="p-1.5 text-cf-gray-text dark:text-slate-400 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 rounded-lg transition-colors" title={t('cronJobs.actions.delete')}>
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </div>

      <Modal
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
        title={t('cronJobs.modal.createTitle')}
        maxWidth="md"
        footer={
          <>
            <Button variant="outline" onClick={() => setIsCreateModalOpen(false)}>
              {t('cronJobs.modal.cancel')}
            </Button>
            <Button onClick={handleCreate} disabled={creating || !formData.name}>
              {t('cronJobs.modal.create')}
            </Button>
          </>
        }
      >
        <div className="space-y-4 pt-2">
          {/* General info */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-cf-text dark:text-slate-300 mb-1">{t('cronJobs.modal.nameLabel')}</label>
              <input
                type="text"
                value={formData.name}
                onChange={e => setFormData({ ...formData, name: e.target.value })}
                placeholder={t('cronJobs.modal.namePlaceholder')}
                className="w-full px-3 py-2 bg-white dark:bg-slate-900 text-cf-text dark:text-slate-100 border border-cf-border dark:border-slate-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-cf-text dark:text-slate-300 mb-1">{t('cronJobs.modal.typeLabel')}</label>
              <Select
                value={formData.taskType}
                onChange={(e) => setFormData({ ...formData, taskType: e.target.value })}
              >
                <option value="http_request">{t('cronJobs.modal.typeHttpRequest')}</option>
                <option value="app_event">{t('cronJobs.modal.typeAppEvent')}</option>
                <option value="system_cleanup">{t('cronJobs.modal.typeSystemCleanup')}</option>
              </Select>
            </div>
          </div>

          <div className="border-t border-cf-border dark:border-slate-800 pt-4">
            <h4 className="text-sm font-medium text-cf-text dark:text-slate-300 mb-3">{t('cronJobs.modal.frequencyLabel')}</h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <Select
                  value={formData.scheduleType}
                  onChange={(e) => setFormData({ ...formData, scheduleType: e.target.value })}
                >
                  <option value="minute">{t('cronJobs.modal.freqMinute')}</option>
                  <option value="hour">{t('cronJobs.modal.freqHour')}</option>
                  <option value="day">{t('cronJobs.modal.freqDay')}</option>
                  <option value="week">{t('cronJobs.modal.freqWeek')}</option>
                  <option value="month">{t('cronJobs.modal.freqMonth')}</option>
                  <option value="custom">{t('cronJobs.modal.freqCustom')}</option>
                </Select>
              </div>

              {['day', 'week', 'month'].includes(formData.scheduleType) && (
                <div>
                  <input
                    type="time"
                    value={formData.scheduleTime}
                    onChange={(e) => setFormData({ ...formData, scheduleTime: e.target.value })}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-900 text-cf-text dark:text-slate-100 border border-cf-border dark:border-slate-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              )}
              
              {formData.scheduleType === 'week' && (
                <div>
                  <Select value={formData.scheduleDayOfWeek} onChange={(e) => setFormData({ ...formData, scheduleDayOfWeek: e.target.value })}>
                    <option value="1">Monday</option>
                    <option value="2">Tuesday</option>
                    <option value="3">Wednesday</option>
                    <option value="4">Thursday</option>
                    <option value="5">Friday</option>
                    <option value="6">Saturday</option>
                    <option value="0">Sunday</option>
                  </Select>
                </div>
              )}

              {formData.scheduleType === 'month' && (
                <div>
                  <input
                    type="number"
                    min="1" max="31"
                    placeholder="Day of Month (1-31)"
                    value={formData.scheduleDayOfMonth}
                    onChange={(e) => setFormData({ ...formData, scheduleDayOfMonth: e.target.value })}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-900 text-cf-text dark:text-slate-100 border border-cf-border dark:border-slate-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              )}
            </div>

            {formData.scheduleType === 'custom' && (
              <div className="mt-4">
                <label className="block text-sm font-medium text-cf-text dark:text-slate-300 mb-1">{t('cronJobs.modal.cronLabel')}</label>
                <input
                  type="text"
                  value={formData.customCron}
                  onChange={e => setFormData({ ...formData, customCron: e.target.value })}
                  placeholder={t('cronJobs.modal.cronPlaceholder')}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-900 text-cf-text dark:text-slate-100 border border-cf-border dark:border-slate-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                />
              </div>
            )}
          </div>

          <div className="border-t border-cf-border dark:border-slate-800 pt-4">
            {formData.taskType === 'http_request' && (
              <div className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-cf-text dark:text-slate-300 mb-1">{t('cronJobs.modal.methodLabel')}</label>
                  <div className="sm:w-1/2">
                    <Select value={formData.httpMethod} onChange={(e) => setFormData({ ...formData, httpMethod: e.target.value })}>
                      <option value="GET">GET</option>
                      <option value="POST">POST</option>
                      <option value="PUT">PUT</option>
                      <option value="DELETE">DELETE</option>
                    </Select>
                  </div>
                </div>
                <div>
                  <label className="block text-sm font-medium text-cf-text dark:text-slate-300 mb-1">{t('cronJobs.modal.urlLabel')}</label>
                  <input
                    type="url"
                    value={formData.httpUrl}
                    onChange={e => setFormData({ ...formData, httpUrl: e.target.value })}
                    placeholder={t('cronJobs.modal.urlPlaceholder')}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-900 text-cf-text dark:text-slate-100 border border-cf-border dark:border-slate-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              </div>
            )}

            {formData.taskType === 'app_event' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-cf-text dark:text-slate-300 mb-1">{t('cronJobs.modal.triggerEventLabel')}</label>
                  <Select value={formData.appEventTrigger} onChange={(e) => setFormData({ ...formData, appEventTrigger: e.target.value })}>
                    <option value="order.created">{t('cronJobs.modal.triggerEventOrderCreated')}</option>
                    <option value="user.registered">{t('cronJobs.modal.triggerEventUserRegistered')}</option>
                    <option value="system.daily">{t('cronJobs.modal.triggerEventDaily')}</option>
                  </Select>
                </div>
                <div>
                  <label className="block text-sm font-medium text-cf-text dark:text-slate-300 mb-1">{t('cronJobs.modal.actionLabel')}</label>
                  <Select value={formData.appEventAction} onChange={(e) => setFormData({ ...formData, appEventAction: e.target.value })}>
                    <option value="send_email">{t('cronJobs.modal.actionSendEmail')}</option>
                    <option value="notify_slack">{t('cronJobs.modal.actionNotifySlack')}</option>
                    <option value="update_crm">{t('cronJobs.modal.actionUpdateCrm')}</option>
                  </Select>
                </div>
              </div>
            )}

            {formData.taskType === 'system_cleanup' && (
              <div className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-cf-text dark:text-slate-300 mb-1">{t('cronJobs.modal.targetLabel')}</label>
                  <Select value={formData.cleanupTarget} onChange={(e) => setFormData({ ...formData, cleanupTarget: e.target.value })}>
                    <option value="temp_files">{t('cronJobs.modal.targetTempFiles')}</option>
                    <option value="expired_sessions">{t('cronJobs.modal.targetExpiredSessions')}</option>
                    <option value="audit_logs">{t('cronJobs.modal.targetOldAuditLogs')}</option>
                    <option value="create_chunks">{t('cronJobs.modal.targetCreateChunks', 'Tạo Chunking dữ liệu')}</option>
                    <option value="save_vectorize">{t('cronJobs.modal.targetSaveVectorize', 'Tạo Embedding & Lưu Vectorize')}</option>
                  </Select>
                </div>
                {formData.cleanupTarget === 'create_chunks' && (
                  <div>
                    <label className="block text-sm font-medium text-cf-text dark:text-slate-300 mb-1">{t('cronJobs.modal.sourceLabel', 'Nguồn dữ liệu')}</label>
                    <Select value={formData.ragSource} onChange={(e) => setFormData({ ...formData, ragSource: e.target.value })}>
                      <option value="wiki">Wiki</option>
                      <option value="crm">CRM (Sắp tới)</option>
                      <option value="pm">Project Management (Sắp tới)</option>
                    </Select>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default CronJobsPage;
