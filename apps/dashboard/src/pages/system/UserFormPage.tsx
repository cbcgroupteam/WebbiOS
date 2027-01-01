import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { webbios } from '../../api';
import { Button, Input, Select, PageHeader, FormField, useToast, Loading, Modal } from '@webbios/ui';
import { HelpCircle, Copy, CheckCircle } from 'lucide-react';
import {
  getOwnerOnlyPermissionBadge,
  getPermissionDisplayDescription,
  getPermissionDisplayName,
  isOwnerOnlyPermission,
  isSystemPermission,
} from '../../utils/permissionPresentation';

interface Role {
  id: string;
  name: string;
}

interface Permission {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  translations?: unknown;
}

const UserFormPage = () => {
  const { t, i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const { showToast } = useToast();
  const navigate = useNavigate();
  const { id } = useParams<{ id: string }>();
  const isEdit = !!id;

  const [loading, setLoading] = useState(isEdit);
  const [submitting, setSubmitting] = useState(false);
  const [roles, setRoles] = useState<Role[]>([]);
  const [allPermissions, setAllPermissions] = useState<Permission[]>([]);
  const [showGenModal, setShowGenModal] = useState(false);
  const [copied, setCopied] = useState(false);
  const [rolePermissions, setRolePermissions] = useState<string[]>([]);
  
  const [formData, setFormData] = useState({
    email: '',
    firstName: '',
    lastName: '',
    password: '',
    roleId: '',
    status: 'active',
    permissionIds: [] as string[]
  });

  useEffect(() => {
    const fetchDependencies = async () => {
      try {
        const [rolesRes, permsRes] = await Promise.all([
          webbios.roles.getRoles(),
          webbios.permissions.getPermissions()
        ]);
        setRoles(rolesRes.data);
        setAllPermissions(
          ((permsRes.data as unknown as Permission[]) || []).filter((p) => !isSystemPermission(p))
        );
        
        if (isEdit && id) {
          const userRes = await webbios.users.get(id);
          const user = userRes.data;
          setFormData({
            email: user.email,
            firstName: user.firstName || '',
            lastName: user.lastName || '',
            password: '',
            roleId: user.roleId,
            status: user.status,
            permissionIds: []
          });
          
          const userPermsRes = await webbios.users.getPermissions(id);
          setFormData(prev => ({ ...prev, permissionIds: userPermsRes.data }));
        } else if (rolesRes.data.length > 0) {
          setFormData(prev => ({ ...prev, roleId: rolesRes.data[0].id }));
        }
      } catch (err) {
        console.error("Failed to fetch data", err);
        showToast('error', t('common.messages.loadError', 'Failed to load data'));
      } finally {
        setLoading(false);
      }
    };
    
    fetchDependencies();
  }, [id, isEdit]);

  useEffect(() => {
    if (formData.roleId) {
      webbios.roles.getRolePermissions(formData.roleId)
        .then(res => {
          if (res.data) setRolePermissions(res.data);
        })
        .catch(console.error);
    } else {
      setRolePermissions([]);
    }
  }, [formData.roleId]);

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

  const generatePassword = () => {
    const charset = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()_+";
    let pwd = "";
    for (let i = 0, n = charset.length; i < 12; ++i) {
      pwd += charset.charAt(Math.floor(Math.random() * n));
    }
    setFormData(prev => ({ ...prev, password: pwd }));
    setShowGenModal(true);
    setCopied(false);
  };

  const handleCopyPassword = () => {
    navigator.clipboard.writeText(formData.password);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleSave = async (e?: React.FormEvent | React.MouseEvent) => {
    e?.preventDefault?.();
    setSubmitting(true);
    try {
      if (isEdit && id) {
        await webbios.users.update(id, formData);
        showToast('success', t('common.messages.saveSuccess', 'Changes saved successfully'));
      } else {
        await webbios.users.create(formData);
        showToast('success', t('common.messages.createSuccess', 'Created successfully'));
      }
      navigate('/users');
    } catch (err: any) {
      showToast('error', err.message || "Operation failed");
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return <Loading fullScreen text={t('common.loading', 'Loading...')} />;
  }

  return (
    <div className="space-y-6 max-w-5xl mx-auto pb-12">
      <PageHeader
        title={isEdit ? t('users.modal.edit', 'Edit User') : t('users.modal.add', 'Add User')}
        actions={
          <div className="flex justify-end gap-3">
            <Button variant="ghost" onClick={() => navigate('/users')} type="button">
              {t('common.actions.cancel', 'Cancel')}
            </Button>
            <Button variant="primary" type="submit" form="user-form" onClick={handleSave} disabled={submitting}>
              {submitting ? t('common.actions.saving', 'Saving...') : t('common.actions.save', 'Save')}
            </Button>
          </div>
        }
      />

      <form id="user-form" onSubmit={handleSave} className="space-y-6">
        <div className="bg-white dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-lg shadow-sm p-6">
          <h3 className="font-semibold text-gray-800 dark:text-slate-200 mb-4">{t('users.modal.personalInfo', 'Personal Information')}</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <FormField label={t('users.modal.firstName', 'First Name')}>
              <Input 
                value={formData.firstName} 
                onChange={e => setFormData({...formData, firstName: e.target.value})} 
              />
            </FormField>
            <FormField label={t('users.modal.lastName', 'Last Name')}>
              <Input 
                value={formData.lastName} 
                onChange={e => setFormData({...formData, lastName: e.target.value})} 
              />
            </FormField>
            <FormField label={t('users.modal.email', 'Email')} required>
              <Input 
                type="email" 
                required 
                value={formData.email} 
                onChange={e => setFormData({...formData, email: e.target.value})} 
                disabled={isEdit}
                autoComplete="off"
              />
            </FormField>
            {!isEdit ? (
              <FormField label={t('users.modal.password', 'Password')} required>
                <div className="flex space-x-2">
                  <Input 
                    type="password" 
                    required 
                    value={formData.password} 
                    onChange={e => setFormData({...formData, password: e.target.value})} 
                    autoComplete="new-password"
                  />
                  <Button variant="outline" type="button" onClick={generatePassword} title={t('users.modal.autoGenerate', 'Auto Generate')}>
                    {t('common.actions.create', 'Create')}
                  </Button>
                </div>
              </FormField>
            ) : (
              <FormField label={t('users.modal.password', 'Password')}>
                <div className="flex space-x-2">
                  <Input 
                    type="password" 
                    value="********" 
                    disabled
                  />
                </div>
              </FormField>
            )}
            <FormField label={t('users.modal.role', 'Role')} required>
              <Select
                value={formData.roleId}
                onChange={e => setFormData({...formData, roleId: e.target.value})}
                required
              >
                <option value="">-- {t('users.modal.selectRole', 'Select Role')} --</option>
                {roles.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
              </Select>
            </FormField>
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-lg shadow-sm p-6">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
            {/* Left: Role permissions */}
            <div>
              <h4 className="flex items-center font-medium text-gray-700 dark:text-slate-300 mb-3 border-b border-gray-100 dark:border-slate-800 pb-2">
                {t('users.modal.permissionsTitle', 'Permissions')}
                <div className="relative group flex items-center">
                  <HelpCircle size={14} className="ml-2 text-gray-400 cursor-help" />
                  <div className="absolute left-1/2 -translate-x-1/2 bottom-full mb-2 hidden group-hover:block w-64 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-10 text-center">
                    {t('users.modal.rolePermsHelp', 'Quyền hạn mặc định được gán tự động dựa theo vai trò đã chọn. Không thể thay đổi các quyền này.')}
                    <div className="absolute top-full left-1/2 -translate-x-1/2 border-4 border-transparent border-t-gray-800"></div>
                  </div>
                </div>
              </h4>
              <div className="space-y-2 max-h-96 overflow-y-auto pr-2 thin-scrollbar">
                {rolePermissions.length > 0 ? allPermissions.filter(p => rolePermissions.includes(p.id)).map(p => {
                  const displayName = getPermissionDisplayName(p, isVi);
                  const displayDesc = getPermissionDisplayDescription(p, isVi);
                  const ownerOnly = isOwnerOnlyPermission(p);
                  return (
                    <label key={p.id} className="flex items-start space-x-3 p-2.5 rounded border bg-gray-50 dark:bg-slate-800/80 border-gray-200 dark:border-slate-700 opacity-70 cursor-not-allowed">
                      <input 
                        type="checkbox" 
                        checked={true}
                        disabled={true}
                        className="mt-0.5 w-4 h-4 text-blue-600 rounded border-gray-300 dark:border-slate-600 dark:bg-slate-800" 
                      />
                      <div className="flex flex-col min-w-0">
                        <span className="text-sm font-medium text-gray-900 dark:text-slate-300 break-words">{displayName}</span>
                        {displayDesc && <span className="text-xs text-gray-500 dark:text-slate-400 mt-0.5 break-words">{displayDesc}</span>}
                        {ownerOnly && <span className="text-[11px] font-medium text-amber-700 dark:text-amber-400 mt-0.5">{getOwnerOnlyPermissionBadge(isVi)}</span>}
                      </div>
                    </label>
                  );
                }) : (
                  <div className="text-sm text-gray-500 dark:text-slate-400 p-2 italic bg-gray-50 dark:bg-slate-800/50 rounded border border-dashed border-gray-200 dark:border-slate-700">
                    {t('users.modal.noRoleSelected', 'No role selected or role has no default permissions.')}
                  </div>
                )}
              </div>
            </div>

            {/* Right: Additional permissions */}
            <div>
              <h4 className="flex items-center font-medium text-gray-700 dark:text-slate-300 mb-3 border-b border-gray-100 dark:border-slate-800 pb-2">
                {t('users.modal.additionalPermissions', 'Additional Permissions')}
                <div className="relative group flex items-center">
                  <HelpCircle size={14} className="ml-2 text-gray-400 cursor-help" />
                  <div className="absolute left-1/2 -translate-x-1/2 bottom-full mb-2 hidden group-hover:block w-64 p-2 bg-gray-800 text-white text-xs rounded shadow-lg z-10 text-center">
                    {t('users.modal.additionalPermsHelp', 'Các quyền hạn mở rộng nằm ngoài vai trò chính. Bạn có thể cấp thêm cho người dùng này nếu cần.')}
                    <div className="absolute top-full left-1/2 -translate-x-1/2 border-4 border-transparent border-t-gray-800"></div>
                  </div>
                </div>
              </h4>
              <div className="space-y-2 max-h-96 overflow-y-auto pr-2 thin-scrollbar">
                {allPermissions.filter(p => !rolePermissions.includes(p.id)).length > 0 ? allPermissions.filter(p => !rolePermissions.includes(p.id)).map(p => {
                  const displayName = getPermissionDisplayName(p, isVi);
                  const displayDesc = getPermissionDisplayDescription(p, isVi);
                  const ownerOnly = isOwnerOnlyPermission(p);
                  return (
                    <label key={p.id} className="flex items-start space-x-3 p-2.5 rounded border border-transparent hover:border-cf-border dark:hover:border-slate-700 hover:bg-gray-50 dark:hover:bg-slate-800/50 cursor-pointer transition-colors group">
                      <input 
                        type="checkbox" 
                        checked={formData.permissionIds.includes(p.id)}
                        onChange={() => togglePermission(p.id)}
                        className="mt-0.5 w-4 h-4 text-blue-600 rounded border-gray-300 dark:border-slate-600 dark:bg-slate-800 group-hover:border-blue-400" 
                      />
                      <div className="flex flex-col min-w-0">
                        <span className="text-sm font-medium text-gray-900 dark:text-slate-300 break-words">{displayName}</span>
                        {displayDesc && <span className="text-xs text-gray-500 dark:text-slate-400 mt-0.5 break-words">{displayDesc}</span>}
                        {ownerOnly && <span className="text-[11px] font-medium text-amber-700 dark:text-amber-400 mt-0.5">{getOwnerOnlyPermissionBadge(isVi)}</span>}
                      </div>
                    </label>
                  );
                }) : (
                  <div className="text-sm text-gray-500 dark:text-slate-400 p-3 italic bg-gray-50 dark:bg-slate-800/50 rounded border border-gray-100 dark:border-slate-700/50">
                    {t('users.modal.allPermsGranted', 'Vai trò {{role}} đã có đầy đủ quyền hạn, không cần bổ sung thêm quyền nào khác', { role: roles.find(r => r.id === formData.roleId)?.name || '' })}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </form>

      <Modal
        isOpen={showGenModal}
        onClose={() => setShowGenModal(false)}
        title={t('users.modal.password', 'Password')}
        footer={
          <div className="flex justify-end gap-2 w-full">
            <Button variant="outline" onClick={() => setShowGenModal(false)}>
              {t('common.actions.cancel', 'Cancel')}
            </Button>
            <Button variant="primary" onClick={() => setShowGenModal(false)}>
              {t('common.actions.save', 'Save')}
            </Button>
          </div>
        }
      >
        <div className="pt-4 pb-2 space-y-4">
          <p className="text-sm text-gray-600 dark:text-slate-400">
            {t('users.modal.generatedPasswordMsg', 'Please copy and save this password safely.')}
          </p>
          <div className="flex items-center space-x-2">
            <Input 
              type="text" 
              value={formData.password}
              readOnly
              className="font-mono text-center text-lg"
            />
            <Button variant="outline" type="button" onClick={handleCopyPassword} className="flex items-center gap-2 whitespace-nowrap flex-shrink-0">
              {copied ? <CheckCircle size={16} className="text-green-500" /> : <Copy size={16} />}
              {copied ? t('common.copied', 'Copied') : t('common.copy', 'Copy')}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
};

export default UserFormPage;
