import React, { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import {  Webhook, Plus, Trash2, Edit2 , HelpCircle } from 'lucide-react';
import { webbios } from '../../api';
import { Button, SearchInput, Modal, FormField, Input, Select, Checkbox, UI_ICON_STROKE } from '@webbios/ui';

const AVAILABLE_EVENTS = [
  { id: 'order.created', label: 'New order created' },
  { id: 'order.paid', label: 'Order paid' },
  { id: 'product.created', label: 'New product created' },
  { id: 'product.updated', label: 'Product updated' },
  { id: 'user.registered', label: 'New customer registered' },
];

const WebhooksPage = () => {
  const { t } = useTranslation();
  const [webhooks, setWebhooks] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  
  // Modal State
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isEditMode, setIsEditMode] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  
  const [formData, setFormData] = useState({
    name: '',
    url: '',
    events: [] as string[],
    secret: '',
    status: 'active'
  });
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    fetchWebhooks();
  }, []);

  const fetchWebhooks = async () => {
    setIsLoading(true);
    try {
      const data = await webbios.webhooks.getWebhooks();
      setWebhooks(data);
    } catch (error) {
      console.error('Failed to fetch webhooks', error);
    } finally {
      setIsLoading(false);
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData(prev => ({ ...prev, [name]: value }));
  };

  const handleEventToggle = (eventId: string) => {
    setFormData(prev => {
      if (prev.events.includes(eventId)) {
        return { ...prev, events: prev.events.filter(id => id !== eventId) };
      } else {
        return { ...prev, events: [...prev.events, eventId] };
      }
    });
  };

  const handleCreateOrUpdate = async () => {
    setIsSaving(true);
    try {
      if (isEditMode && editingId) {
        await webbios.webhooks.updateWebhook(editingId, formData);
      } else {
        await webbios.webhooks.createWebhook(formData);
      }
      setIsModalOpen(false);
      resetForm();
      fetchWebhooks();
    } catch (error) {
      console.error('Failed to save webhook', error);
    } finally {
      setIsSaving(false);
    }
  };

  const openEditModal = (webhook: any) => {
    setIsEditMode(true);
    setEditingId(webhook.id);
    setFormData({
      name: webhook.name,
      url: webhook.url,
      events: webhook.events || [],
      secret: webhook.secret || '',
      status: webhook.status || 'active'
    });
    setIsModalOpen(true);
  };

  const resetForm = () => {
    setIsEditMode(false);
    setEditingId(null);
    setFormData({ name: '', url: '', events: [], secret: '', status: 'active' });
  };

  const handleDelete = async (id: string) => {
    if (!window.confirm(t('webhooks.confirmDelete', 'Are you sure you want to delete this Webhook?'))) return;
    try {
      await webbios.webhooks.deleteWebhook(id);
      fetchWebhooks();
    } catch (error) {
      console.error('Failed to delete webhook', error);
    }
  };

  return (
    <div className="space-y-6 relative">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold text-cf-text dark:text-slate-100">{t('sidebar.webhooks', 'Webhooks')}</h1>
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('webbios:open-support', { detail: { docId: t('webhooks.guideDocId') } }))}
              className="text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 transition-colors focus:outline-none mt-1"
              title={t('common.viewGuide', 'View user guide')}
            >
              <HelpCircle size={18} strokeWidth={UI_ICON_STROKE} />
            </button>
          </div>
          <p className="text-sm text-cf-gray-text dark:text-slate-400 mt-1">{t('webhooks.description', 'Synchronize real-time data with external applications and systems.')}</p>
        </div>
        <Button onClick={() => { resetForm(); setIsModalOpen(true); }} variant="primary">
          <Plus size={16} className="mr-2" />
          <span>{t('webhooks.create', 'Create Webhook')}</span>
        </Button>
      </div>

      <div className="bg-surface border border-cf-border dark:bg-slate-900 dark:border-slate-800 rounded-xl shadow-sm overflow-hidden min-h-[400px]">
        <div className="p-4 border-b border-cf-border dark:border-slate-800 flex justify-between items-center bg-gray-50/50 dark:bg-slate-900/50">
          <div className="w-64">
            <SearchInput placeholder={t('common.placeholders.search', 'Search...')} />
          </div>
        </div>
        
        {isLoading ? (
          <div className="flex items-center justify-center py-20">
            <div className="w-8 h-8 border-4 border-[#0051c3] border-t-transparent rounded-full animate-spin"></div>
          </div>
        ) : webhooks.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20 text-center animate-in fade-in">
            <div className="w-16 h-16 bg-blue-50 dark:bg-blue-900/30 rounded-full flex items-center justify-center mb-4">
              <Webhook className="w-8 h-8 text-blue-500 dark:text-blue-400" />
            </div>
            <h3 className="text-lg font-medium text-gray-900 dark:text-slate-200">{t('webhooks.empty.title', 'No Webhooks found')}</h3>
            <p className="text-sm text-gray-500 dark:text-slate-400 max-w-md mt-2">
              {t('webhooks.empty.description', 'Webhooks allow you to receive notifications via HTTP request whenever there is a data change event in the ERP (e.g., New order created).')}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-gray-50/50 dark:bg-slate-800/50 text-xs uppercase text-gray-500 dark:text-slate-400 font-semibold border-b border-cf-border dark:border-slate-800">
                  <th className="px-6 py-3">{t('webhooks.table.name', 'Webhook Name')}</th>
                  <th className="px-6 py-3">Endpoint URL</th>
                  <th className="px-6 py-3">{t('webhooks.table.events', 'Events')}</th>
                  <th className="px-6 py-3">{t('webhooks.table.status', 'Status')}</th>
                  <th className="px-6 py-3 text-right">{t('webhooks.table.actions', 'Actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200 dark:divide-slate-800">
                {webhooks.map((wh) => (
                  <tr key={wh.id} className="hover:bg-gray-50/50 dark:hover:bg-slate-800/30 transition-colors">
                    <td className="px-6 py-4">
                      <div className="font-medium text-gray-900 dark:text-slate-200">{wh.name}</div>
                      <div className="text-xs text-gray-500 dark:text-slate-400 mt-1">ID: {wh.id}</div>
                    </td>
                    <td className="px-6 py-4 text-sm text-blue-600 dark:text-blue-400 truncate max-w-[200px]" title={wh.url}>
                      {wh.url}
                    </td>
                    <td className="px-6 py-4">
                      <div className="flex flex-wrap gap-1">
                        {Array.isArray(wh.events) && wh.events.map((ev: string) => (
                          <span key={ev} className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-100 text-blue-800 dark:bg-blue-900/30 dark:text-blue-300">
                            {ev}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td className="px-6 py-4">
                      <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${wh.status === 'active' ? 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300' : 'bg-gray-100 text-gray-800 dark:bg-slate-800 dark:text-slate-300'}`}>
                        {wh.status === 'active' ? t('webhooks.status.active', 'Active') : t('webhooks.status.inactive', 'Inactive')}
                      </span>
                    </td>
                    <td className="px-6 py-4 text-right">
                      <div className="flex justify-end space-x-2">
                        <button onClick={() => openEditModal(wh)} className="text-gray-400 hover:text-gray-900 dark:hover:text-slate-200 transition-colors">
                          <Edit2 size={16} />
                        </button>
                        <button onClick={() => handleDelete(wh.id)} className="text-gray-400 hover:text-red-600 dark:hover:text-red-400 transition-colors">
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Create/Edit Modal */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => { setIsModalOpen(false); resetForm(); }}
        title={isEditMode ? t('webhooks.modal.editTitle', 'Edit Webhook') : t('webhooks.modal.createTitle', 'Create new Webhook')}
        maxWidth="lg"
        footer={
          <div className="flex justify-end space-x-3 w-full">
            <Button 
              variant="outline"
              onClick={() => { setIsModalOpen(false); resetForm(); }}
            >
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button 
              variant="primary"
              onClick={handleCreateOrUpdate}
              disabled={isSaving || !formData.name || !formData.url}
            >
              {isSaving ? t('common.saving', 'Saving...') : t('webhooks.modal.save', 'Save Webhook')}
            </Button>
          </div>
        }
      >
        <div className="space-y-6">
          <FormField label={t('webhooks.modal.name', 'Webhook Name')}>
            <Input 
              name="name"
              value={formData.name}
              onChange={handleInputChange}
              placeholder={t('webhooks.modal.namePlaceholder', 'e.g. Sync order to ERP')}
              className="dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
            />
          </FormField>

          <FormField label={t('webhooks.modal.url', 'Endpoint URL')} description={t('webhooks.modal.urlHelp', 'Ensure your URL can receive HTTPS POST requests.')}>
            <Input 
              type="url" 
              name="url"
              value={formData.url}
              onChange={handleInputChange}
              placeholder="https://api.your-system.com/webhook"
              className="dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
            />
          </FormField>

          <FormField label={t('webhooks.modal.secret', 'Secret Key (Authentication code)')}>
            <Input 
              type="text" 
              name="secret"
              value={formData.secret}
              onChange={handleInputChange}
              placeholder={t('webhooks.modal.secretPlaceholder', 'Leave empty if signature authentication is not required')}
              className="dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
            />
          </FormField>

          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-2">{t('webhooks.modal.events', 'Subscribe to events')}</label>
            <div className="space-y-3 bg-gray-50 dark:bg-slate-800/50 p-4 rounded-lg border border-gray-200 dark:border-slate-700">
              {AVAILABLE_EVENTS.map(event => (
                <label key={event.id} className="flex items-center space-x-3 cursor-pointer">
                  <Checkbox 
                    checked={formData.events.includes(event.id)}
                    onChange={() => handleEventToggle(event.id)}
                  />
                  <div>
                    <div className="text-sm font-medium text-gray-900 dark:text-slate-200">{t(`webhooks.events.${event.id}`, event.label)}</div>
                    <div className="text-xs text-gray-500 dark:text-slate-400">{event.id}</div>
                  </div>
                </label>
              ))}
            </div>
          </div>
          
          {isEditMode && (
            <FormField label={t('webhooks.modal.status', 'Status')}>
              <Select
                name="status"
                value={formData.status}
                onChange={(e) => setFormData(prev => ({ ...prev, status: e.target.value }))}
                className="w-full"
              >
                <option value="active">{t('webhooks.status.active', 'Active')}</option>
                <option value="inactive">{t('webhooks.status.inactive', 'Inactive')}</option>
              </Select>
            </FormField>
          )}
        </div>
      </Modal>

    </div>
  );
};

export default WebhooksPage;
