import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { Button, Input, PageHeader, FormField, Checkbox, useToast } from '@webbios/ui';
import { webbios } from '../../api';
import {
  getOwnerOnlyPermissionBadge,
  getPermissionDisplayDescription,
  getPermissionDisplayName,
  isOwnerOnlyPermission,
  isSystemPermission,
  selectAllVisiblePermissions,
  unselectAllVisiblePermissions,
} from '../../utils/permissionPresentation';

interface Permission {
  id: string;
  name?: string;
  slug: string;
  description: string | null;
  groupName?: string;
  translations?: unknown;
}

export default function RoleFormPage() {
  const { t, i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const navigate = useNavigate();
  const { id } = useParams();
  const isEdit = !!id;
  const { showToast } = useToast();

  const [permissions, setPermissions] = useState<Permission[]>([]);
  const [loading, setLoading] = useState(isEdit);
  const [saving, setSaving] = useState(false);
  
  const [formData, setFormData] = useState({
    name: '',
    slug: '',
    description: '',
    isSystem: false,
    permissionIds: [] as string[]
  });

  useEffect(() => {
    const fetchData = async () => {
      try {
        const permsRes = await webbios.permissions.getPermissions();
        setPermissions((permsRes.data || []).filter((p: Permission) => !isSystemPermission(p)));

        if (isEdit) {
          const rolesRes = await webbios.roles.getRoles();
          const role = rolesRes.data.find((r: any) => r.id === id);
          if (role) {
            setFormData(prev => ({
              ...prev,
              name: role.name,
              slug: role.slug,
              description: role.description || '',
              isSystem: role.isSystem
            }));
            
            const rpRes = await webbios.roles.getRolePermissions(id);
            setFormData(prev => ({ ...prev, permissionIds: rpRes.data }));
          }
        }
      } catch (err) {
        console.error(err);
      } finally {
        setLoading(false);
      }
    };

    fetchData();
  }, [id, isEdit]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      if (isEdit) {
        await webbios.roles.updateRole(id!, formData);
      } else {
        await webbios.roles.createRole(formData);
      }
      showToast('success', isEdit ? t('common.messages.saveSuccess', 'Saved successfully') : t('common.messages.createSuccess', 'Created successfully'));
      navigate('/system/roles');
    } catch (err: any) {
      alert(err.message || t('system.roles.errorSaving'));
      setSaving(false);
    }
  };

  const togglePermission = (permId: string) => {
    setFormData(prev => {
      const exists = prev.permissionIds.includes(permId);
      if (exists) {
        return { ...prev, permissionIds: prev.permissionIds.filter(pid => pid !== permId) };
      } else {
        return { ...prev, permissionIds: [...prev.permissionIds, permId] };
      }
    });
  };

  const selectAll = () =>
    setFormData((prev) => ({
      ...prev,
      permissionIds: selectAllVisiblePermissions(prev.permissionIds, permissions.map((p) => p.id)),
    }));
  const unselectAll = () =>
    setFormData((prev) => ({
      ...prev,
      permissionIds: unselectAllVisiblePermissions(prev.permissionIds, permissions.map((p) => p.id)),
    }));

  const groupedPermissions = permissions.reduce((acc, p) => {
    const group = p.groupName || 'custom';
    if (!acc[group]) acc[group] = [];
    acc[group].push(p);
    return acc;
  }, {} as Record<string, Permission[]>);

  if (loading) {
    return <div className="p-8 text-center text-gray-500 dark:text-slate-400">{t('common.loading', 'Loading...')}</div>;
  }

  return (
    <div className="space-y-6 font-sans max-w-5xl mx-auto">
      <PageHeader
        title={isEdit ? t('system.roles.modal.edit', 'Edit Role') : t('system.roles.modal.add', 'Add Role')}
        actions={
          <div className="flex justify-end gap-3">
            <Button variant="outline" type="button" onClick={() => navigate('/system/roles')} disabled={saving}>
              {t('common.actions.cancel', 'Cancel')}
            </Button>
            <Button variant="primary" type="button" onClick={handleSubmit} disabled={saving}>
              {saving ? t('common.actions.saving', 'Saving...') : t('common.actions.save', 'Save')}
            </Button>
          </div>
        }
      />

      <form id="role-form" onSubmit={handleSubmit} className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl p-6 shadow-sm space-y-8">
        
        {/* Basic Info */}
        <div className="space-y-4">
          <h3 className="text-sm font-semibold text-gray-900 dark:text-slate-100 uppercase tracking-wider mb-2">
            {t('system.roles.modal.basicInfo', 'Basic Information')}
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <FormField label={t('system.roles.modal.nameLabel')} required>
              <Input 
                value={formData.name} 
                onChange={e => setFormData({...formData, name: e.target.value})} 
                required 
                placeholder={t('system.roles.modal.namePlaceholder')} 
              />
            </FormField>
            
            <FormField label={t('system.roles.modal.slugLabel')} required>
              <Input 
                value={formData.slug} 
                onChange={e => setFormData({...formData, slug: e.target.value})} 
                required 
                placeholder={t('system.roles.modal.slugPlaceholder')} 
                disabled={formData.isSystem} 
              />
            </FormField>
            
            <div className="md:col-span-2">
              <FormField label={t('system.roles.modal.descriptionLabel')}>
                <Input 
                  value={formData.description} 
                  onChange={e => setFormData({...formData, description: e.target.value})} 
                />
              </FormField>
            </div>
          </div>

          <div className="pt-2">
            <label className="flex items-center space-x-2 cursor-pointer group w-max">
              <Checkbox 
                checked={formData.isSystem}
                onChange={(e) => setFormData({...formData, isSystem: e.target.checked})}
                disabled={isEdit ? formData.isSystem : false}
              />
              <span className="text-sm font-medium text-gray-700 dark:text-slate-300 group-hover:text-gray-900 dark:group-hover:text-slate-100 transition-colors">
                {t('system.roles.modal.isSystemLabel')}
              </span>
            </label>
          </div>
        </div>

        {/* Permissions */}
        <div className="border-t border-cf-border dark:border-slate-800 pt-6">
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center mb-6 gap-3">
            <div>
              <h3 className="text-sm font-semibold text-gray-900 dark:text-slate-100 uppercase tracking-wider">
                {t('system.roles.modal.permissionsLabel', 'Permissions')}
              </h3>
              <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">
                {t('system.roles.modal.permissionsDesc', 'Select the permissions to assign to this role.')}
              </p>
            </div>
            <div className="space-x-3 text-sm font-medium">
              <button type="button" onClick={selectAll} className="text-blue-600 dark:text-blue-400 hover:underline">
                {t('system.roles.modal.selectAll')}
              </button>
              <span className="text-gray-300 dark:text-slate-700">|</span>
              <button type="button" onClick={unselectAll} className="text-gray-600 dark:text-slate-400 hover:underline">
                {t('system.roles.modal.unselectAll')}
              </button>
            </div>
          </div>
          
          <div className="space-y-6">
            {Object.entries(groupedPermissions).map(([group, perms]) => (
              <div key={group} className="flex flex-col md:flex-row md:gap-8 border-b border-cf-border dark:border-slate-800/50 pb-6 last:border-0 last:pb-0">
                <div className="md:w-1/4 mb-3 md:mb-0">
                  <h4 className="text-[13px] font-semibold text-gray-700 dark:text-slate-300 uppercase tracking-wider mt-1">
                    {t(`permissions.groups.${group}`, group)}
                  </h4>
                </div>
                <div className="md:w-3/4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3">
                    {perms.map(p => {
                      const displayName = getPermissionDisplayName(p, isVi);
                      const displayDesc = getPermissionDisplayDescription(p, isVi);
                      const ownerOnly = isOwnerOnlyPermission(p);
                      return (
                        <label key={p.id} className="flex items-start space-x-2 cursor-pointer group w-full min-w-0">
                          <div className="pt-0.5 flex-shrink-0">
                            <Checkbox 
                              checked={formData.permissionIds.includes(p.id)}
                              onChange={() => togglePermission(p.id)}
                            />
                          </div>
                          <div className="flex flex-col min-w-0 flex-1">
                            <span className="text-sm font-medium text-gray-800 dark:text-slate-200 group-hover:text-gray-900 dark:group-hover:text-slate-100 transition-colors break-words">
                              {displayName}
                            </span>
                            {displayDesc && (
                              <span className="text-xs text-gray-500 dark:text-slate-400 mt-0.5 break-words">
                                {displayDesc}
                              </span>
                            )}
                            {ownerOnly && (
                              <span className="text-[11px] font-medium text-amber-700 dark:text-amber-400 mt-0.5">
                                {getOwnerOnlyPermissionBadge(isVi)}
                              </span>
                            )}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              </div>
            ))}
            {permissions.length === 0 && (
              <div className="text-center text-sm text-gray-500 dark:text-slate-400 py-6">
                {t('system.menus.noData', 'No data available.')}
              </div>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}
