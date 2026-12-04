import { useState, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Pencil } from 'lucide-react';
import { Button, Input, PageHeader, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Badge, Modal, FormField, useToast, SearchInput } from '@webbios/ui';
import { webbios } from '../../api';

interface PermissionData {
  id: string;
  name: string;
  slug: string;
  groupName: string;
  description: string | null;
}

export default function PermissionsPage() {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [permissions, setPermissions] = useState<PermissionData[]>([]);
  const [loading, setLoading] = useState(true);
  
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  
  const [formData, setFormData] = useState({
    description: ''
  });
  
  const [editingPerm, setEditingPerm] = useState<PermissionData | null>(null);

  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 15;

  const fetchPermissions = async () => {
    try {
      setLoading(true);
      const res = await webbios.permissions.getPermissions();
      setPermissions(res.data as unknown as PermissionData[]);
    } catch (err) {
      console.error(err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchPermissions();
  }, []);

  const handleSubmit = async (e?: React.FormEvent | React.MouseEvent) => {
    if (e) e.preventDefault();
    try {
      if (editingId) {
        await webbios.permissions.updatePermission(editingId, { description: formData.description });
        showToast('success', t('common.messages.saveSuccess', 'Saved successfully'));
      }
      setIsModalOpen(false);
      fetchPermissions();
    } catch (err: any) {
      alert(err.message || t('system.permissions.errorSaving'));
    }
  };

  const openEditModal = (p: PermissionData) => {
    setEditingId(p.id);
    setEditingPerm(p);
    setFormData({ description: p.description || '' });
    setIsModalOpen(true);
  };

  const filteredPermissions = useMemo(() => {
    if (!search) return permissions;
    const lowerSearch = search.toLowerCase();
    return permissions.filter(p => 
      p.name?.toLowerCase().includes(lowerSearch) || 
      p.slug.toLowerCase().includes(lowerSearch) ||
      p.groupName.toLowerCase().includes(lowerSearch) ||
      p.description?.toLowerCase().includes(lowerSearch)
    );
  }, [permissions, search]);

  const total = filteredPermissions.length;
  const totalPages = Math.ceil(total / pageSize);
  const paginatedPermissions = filteredPermissions.slice((page - 1) * pageSize, page * pageSize);

  useEffect(() => {
    setPage(1);
  }, [search]);

  return (
    <div className="space-y-6 font-sans">
      <PageHeader
        title={t('system.permissions.title')}
          guideDocId={t('system.permissionsGuideDocId')}
        description={t('system.permissions.description')}
      />

      <div className="bg-surface dark:bg-slate-900 shadow-sm rounded-lg overflow-hidden border border-cf-border dark:border-slate-800 flex flex-col">
        <div className="p-4 border-b border-cf-border dark:border-slate-800 flex items-center justify-between gap-4">
          <div className="w-full max-w-sm">
            <SearchInput
              placeholder={t('common.placeholders.search', 'Search...')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full"
            />
          </div>
        </div>

        <div className="overflow-x-auto min-h-[300px]">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t('system.permissions.columns.name', 'Name')}</TableHead>
                <TableHead>{t('system.permissions.columns.slug', 'Slug')}</TableHead>
                <TableHead>{t('system.permissions.columns.group', 'Group')}</TableHead>
                <TableHead>{t('system.permissions.columns.description', 'Description')}</TableHead>
                <TableHead className="text-right">{t('system.permissions.columns.actions', 'Actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading ? (
                <TableRow>
                  <TableCell colSpan={5} className="text-center text-sm text-gray-500 dark:text-slate-400 py-8">
                    {t('system.menus.loading', 'Loading...')}
                  </TableCell>
                </TableRow>
              ) : paginatedPermissions.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="text-center text-sm text-gray-500 dark:text-slate-400 py-8">
                    {t('common.noData', 'No data available.')}
                  </TableCell>
                </TableRow>
              ) : paginatedPermissions.map((p) => (
                <TableRow key={p.id}>
                  <TableCell>
                    <div className="font-semibold text-gray-900 dark:text-slate-100">{p.name || p.slug}</div>
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className="text-gray-700 bg-gray-50 border-gray-200 dark:text-gray-300 dark:bg-slate-800/50 dark:border-slate-700">
                      {p.slug}
                    </Badge>
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline" className="uppercase text-[10px] tracking-wider text-blue-700 bg-blue-50 border-blue-200 dark:text-blue-400 dark:bg-blue-900/30 dark:border-blue-800/50">
                      {p.groupName}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-sm text-gray-600 dark:text-slate-400">
                    {p.description || <span className="italic text-gray-400 dark:text-slate-500">{t('system.permissions.noDescription', 'No description')}</span>}
                  </TableCell>
                  <TableCell className="text-right space-x-2">
                    <button onClick={() => openEditModal(p)} className="text-blue-600 hover:text-blue-900 dark:text-blue-400 dark:hover:text-blue-300 p-2 rounded hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors">
                      <Pencil size={16} />
                    </button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        <div className="p-4 border-t border-cf-border dark:border-slate-800 flex items-center justify-between text-sm text-gray-500 dark:text-slate-400 bg-surface dark:bg-slate-900">
          <span>{t('users.pagination.total', 'Total')}: {total}</span>
          <div className="flex space-x-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(p => p - 1)}
              disabled={page === 1}
            >
              {t('common.pagination.prev', 'Prev')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setPage(p => p + 1)}
              disabled={page >= totalPages || total === 0}
            >
              {t('common.pagination.next', 'Next')}
            </Button>
          </div>
        </div>
      </div>

      <Modal
        isOpen={isModalOpen}
        onClose={() => setIsModalOpen(false)}
        title={t('system.permissions.modal.edit', 'Edit Permission')}
        footer={
          <div className="flex justify-end gap-3 w-full">
            <Button variant="outline" type="button" onClick={() => setIsModalOpen(false)}>
              {t('system.menus.modal.cancel', 'Cancel')}
            </Button>
            <Button variant="primary" type="button" onClick={handleSubmit}>
              {t('system.menus.modal.save', 'Save')}
            </Button>
          </div>
        }
      >
        <form id="permission-form" onSubmit={handleSubmit} className="space-y-6 pt-4">
          <div className="bg-gray-50 dark:bg-slate-800/50 p-4 rounded-lg border border-gray-200 dark:border-slate-700 space-y-2 mb-4">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider w-16">{t('system.permissions.columns.name', 'Name')}:</span>
              <span className="text-sm font-medium text-gray-900 dark:text-slate-100">{editingPerm?.name || editingPerm?.slug}</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider w-16">{t('system.permissions.columns.slug', 'Slug')}:</span>
              <Badge variant="outline" className="text-gray-700 bg-gray-50 border-gray-200 dark:text-gray-300 dark:bg-slate-800/50 dark:border-slate-700">
                {editingPerm?.slug}
              </Badge>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-gray-500 dark:text-slate-400 uppercase tracking-wider w-16">{t('system.permissions.columns.group', 'Group')}:</span>
              <Badge variant="outline" className="uppercase text-[10px] tracking-wider text-blue-700 bg-blue-50 border-blue-200 dark:text-blue-400 dark:bg-blue-900/30 dark:border-blue-800/50">
                {editingPerm?.groupName}
              </Badge>
            </div>
          </div>

          <FormField label={t('system.permissions.modal.descriptionLabel', 'Description')}>
            <Input 
              value={formData.description} 
              onChange={e => setFormData({ description: e.target.value })}
              placeholder={t('system.permissions.modal.descriptionPlaceholder', 'Enter permission description...')}
              autoFocus
            />
          </FormField>
        </form>
      </Modal>
    </div>
  );
}
