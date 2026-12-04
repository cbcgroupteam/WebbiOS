import { useState, useEffect, useRef } from 'react';
import { useAuth } from '../App';
import { User, Mail, Shield, Save } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { webbios, resolveApiUrl } from '../api';
import { Button, Input, Tabs, FormField, PageHeader, useToast } from '@webbios/ui';

const AccountPage = () => {
  const { user, refreshUser } = useAuth();
  const [activeTab, setActiveTab] = useState('profile');
  const { t } = useTranslation();
  const { showToast } = useToast();

  const [firstName, setFirstName] = useState(user?.firstName || '');
  const [lastName, setLastName] = useState(user?.lastName || '');
  const [isUpdatingProfile, setIsUpdatingProfile] = useState(false);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isUpdatingPassword, setIsUpdatingPassword] = useState(false);

  const [isUploadingAvatar, setIsUploadingAvatar] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [cdnUrl, setCdnUrl] = useState('');

  useEffect(() => {
    webbios.settings.getSettings().then(settings => {
      let url = settings['system.cdn_url'] || 'https://cdn.webbios.dev';
      if (url.startsWith('"')) url = JSON.parse(url);
      
      // Fallback: If no real CDN is configured, use the Core API to serve media
      if (url === 'https://cdn.webbios.dev') {
        url = resolveApiUrl().replace('/v1/admin', '/v1/public');
      }
      setCdnUrl(url);
    }).catch(console.error);
  }, []);

  const handleAvatarClick = () => {
    fileInputRef.current?.click();
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      showToast('error', t('account.messages.pleaseSelectImage', 'Please select an image file'));
      return;
    }

    try {
      setIsUploadingAvatar(true);
      const res = await webbios.media.upload(file, 'UserProfiles');
      if (res.success && res.data?.url) {
        const updateRes = await webbios.auth.updateProfile({ firstName, lastName, avatarUrl: res.data.url });
        if (updateRes.success) {
          showToast('success', t('account.messages.avatarUpdated', 'Avatar updated successfully'));
          await refreshUser();
        } else {
          showToast('error', updateRes.error || t('account.messages.errorSavingAvatar', 'Error saving avatar'));
        }
      } else {
        showToast('error', res.error || t('account.messages.errorUploadingImage', 'Error uploading image'));
      }
    } catch (error: any) {
      showToast('error', error.message || t('common.messages.connectionError', 'Connection error'));
    } finally {
      setIsUploadingAvatar(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  useEffect(() => {
    if (user) {
      setFirstName(user.firstName || '');
      setLastName(user.lastName || '');
    }
  }, [user]);


  const handleUpdateProfile = async () => {
    if (!firstName || !lastName) {
      showToast('error', t('account.messages.pleaseEnterFullName', 'Please enter full name'));
      return;
    }

    try {
      setIsUpdatingProfile(true);
      const res = await webbios.auth.updateProfile({ firstName, lastName });
      if (res.success) {
        showToast('success', t('account.messages.profileUpdated', 'Profile updated successfully!'));
        await refreshUser();
      } else {
        showToast('error', res.error || t('account.messages.updateFailed', 'Update failed'));
      }
    } catch (error: any) {
      showToast('error', error.message || t('common.messages.connectionError', 'Connection error'));
    } finally {
      setIsUpdatingProfile(false);
    }
  };

  const handleUpdatePassword = async () => {
    if (!currentPassword || !newPassword || !confirmPassword) {
      showToast('error', t('account.messages.pleaseEnterPassword', 'Please enter password information'));
      return;
    }
    if (newPassword !== confirmPassword) {
      showToast('error', t('account.messages.passwordsDoNotMatch', 'Passwords do not match'));
      return;
    }
    if (newPassword.length < 8) {
      showToast('error', t('account.messages.passwordTooShort', 'New password must be at least 8 characters'));
      return;
    }

    try {
      setIsUpdatingPassword(true);
      const res = await webbios.auth.changePassword({ currentPassword, newPassword });
      if (res.success) {
        showToast('success', t('account.messages.passwordChanged', 'Password changed successfully!'));
        setCurrentPassword('');
        setNewPassword('');
        setConfirmPassword('');
      } else {
        showToast('error', res.error || t('account.messages.passwordChangeFailed', 'Password change failed'));
      }
    } catch (error: any) {
      showToast('error', error.message || t('common.messages.connectionError', 'Connection error'));
    } finally {
      setIsUpdatingPassword(false);
    }
  };

  return (
    <div className="max-w-4xl mx-auto space-y-6 relative">

      <PageHeader 
        title={t('account.title')}
          guideDocId={t('account.guideDocId')} 
        description={t('account.description')} 
      />

      <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl shadow-sm overflow-hidden">
        <Tabs
          className="px-6 pt-4 bg-gray-50/50 dark:bg-slate-800/50"
          activeTab={activeTab}
          onChange={setActiveTab}
          tabs={[
            {
              id: 'profile',
              label: (
                <div className="flex items-center space-x-2">
                  <User size={16} />
                  <span>{t('account.tabs.profile')}</span>
                </div>
              )
            },
            {
              id: 'password',
              label: (
                <div className="flex items-center space-x-2">
                  <Shield size={16} />
                  <span>{t('account.tabs.security')}</span>
                </div>
              )
            }
          ]}
        />

        <div className="p-6 md:p-8">
          {activeTab === 'profile' && (
            <div className="space-y-8 animate-in fade-in duration-300">
              <div className="flex items-center space-x-6">
                <div 
                  onClick={handleAvatarClick}
                  className="h-24 w-24 rounded-full bg-gradient-to-br from-blue-100 to-blue-200 flex items-center justify-center text-blue-700 text-3xl font-bold border-4 border-white shadow-md relative group cursor-pointer overflow-hidden"
                >
                  {isUploadingAvatar ? (
                    <div className="w-6 h-6 border-2 border-blue-500 border-t-transparent rounded-full animate-spin"></div>
                  ) : user?.avatarUrl ? (
                    <img src={`${cdnUrl.replace(/\/$/, '')}${user.avatarUrl.startsWith('/') ? '' : '/'}${user.avatarUrl}`} onError={(e) => { e.currentTarget.style.display = 'none'; }} className="w-full h-full object-cover" />
                  ) : (
                    <span>{firstName.charAt(0) || 'U'}</span>
                  )}
                  <div className="absolute inset-0 bg-black/40 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
                    <span className="text-white text-xs font-medium">{t('users.actions.edit')}</span>
                  </div>
                </div>
                <input 
                  type="file" 
                  ref={fileInputRef} 
                  onChange={handleFileChange} 
                  accept="image/*" 
                  className="hidden" 
                />
                <div>
                  <h3 className="text-lg font-medium text-gray-900 dark:text-slate-100">{firstName} {lastName}</h3>
                  <div className="flex items-center text-sm text-gray-500 dark:text-gray-400 mt-1">
                    <Mail size={14} className="mr-1.5" />
                    {user?.email}
                  </div>
                  <div className="mt-2 inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-blue-50 text-blue-700 border border-blue-100 dark:bg-blue-900/30 dark:text-blue-300 dark:border-blue-800">
                    {t('account.profile.role')} {user?.roleName || (user?.role === 'owner' ? t('system.roles.modal.namePlaceholder', 'Admin') : user?.role)}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                <FormField label={t('account.profile.firstName')}>
                  <Input type="text" value={firstName} onChange={e => setFirstName(e.target.value)} className="w-full" />
                </FormField>
                <FormField label={t('account.profile.lastName')}>
                  <Input type="text" value={lastName} onChange={e => setLastName(e.target.value)} className="w-full" />
                </FormField>
                <FormField label={t('account.profile.email')} className="md:col-span-2">
                  <Input type="email" value={user?.email || ''} disabled className="w-full" />
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">{t('account.profile.emailNote')}</p>
                </FormField>
              </div>

              <div className="flex justify-end pt-4 border-t border-cf-border dark:border-slate-800">
                <Button onClick={handleUpdateProfile} disabled={isUpdatingProfile} variant="primary" className="space-x-2">
                  <Save size={16} />
                  <span>{isUpdatingProfile ? t('common.messages.saving', 'Saving...') : t('account.profile.update')}</span>
                </Button>
              </div>
            </div>
          )}

          {activeTab === 'password' && (
            <div className="space-y-6 max-w-md animate-in fade-in duration-300">
              <FormField label={t('account.security.currentPassword')}>
                <Input type="password" value={currentPassword} onChange={e => setCurrentPassword(e.target.value)} placeholder="••••••••" className="w-full" />
              </FormField>
              <FormField label={t('account.security.newPassword')}>
                <Input type="password" value={newPassword} onChange={e => setNewPassword(e.target.value)} placeholder="••••••••" className="w-full" />
              </FormField>
              <FormField label={t('account.security.confirmPassword')}>
                <Input type="password" value={confirmPassword} onChange={e => setConfirmPassword(e.target.value)} placeholder="••••••••" className="w-full" />
              </FormField>

              <div className="pt-4 border-t border-cf-border dark:border-slate-800">
                <Button onClick={handleUpdatePassword} disabled={isUpdatingPassword} variant="primary" className="w-full space-x-2 h-10">
                  <Shield size={16} />
                  <span>{isUpdatingPassword ? t('account.security.changing', 'Changing...') : t('account.security.update')}</span>
                </Button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default AccountPage;
