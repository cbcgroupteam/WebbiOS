import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ALLOWED_IMAGE_UPLOAD_MIME_TYPES } from '@webbios/sdk';
import { Button, Dialog, Input, useToast } from '@webbios/ui';
import { useAuth } from '../../App';
import { webbios, resolveApiUrl } from '../../api';
import { resolveSafeMediaUrl } from '../../utils/security';
import { decodeSettingValue } from '../../utils/settings-codec';
import { SettingsHeader, SettingsRow, SettingsUnsavedBar } from './SettingsRow';

interface AccountSectionProps {
  onDirtyChange: (dirty: boolean) => void;
  highlightedRow?: string | null;
}

export function AccountSection({ onDirtyChange, highlightedRow }: AccountSectionProps) {
  const { user, refreshUser } = useAuth();
  const { t } = useTranslation();
  const { showToast } = useToast();

  const [firstName, setFirstName] = useState(user?.firstName || '');
  const [lastName, setLastName] = useState(user?.lastName || '');
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileErrors, setProfileErrors] = useState<{ firstName?: string; lastName?: string }>({});

  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const [cdnUrl, setCdnUrl] = useState(() => resolveApiUrl().replace('/v1/admin', '/v1/public'));
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [isPasswordOpen, setIsPasswordOpen] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordErrors, setPasswordErrors] = useState<{
    current?: string;
    next?: string;
    confirm?: string;
    general?: string;
  }>({});

  useEffect(() => {
    if (user) {
      setFirstName(user.firstName || '');
      setLastName(user.lastName || '');
    }
  }, [user?.firstName, user?.lastName]);

  useEffect(() => {
    webbios.settings
      .getSettings()
      .then((st: Record<string, unknown>) => {
        const raw = decodeSettingValue(st['system.cdn_url']);
        if (typeof raw === 'string' && raw.trim() && raw.trim() !== 'https://cdn.webbios.dev') {
          setCdnUrl(raw.trim());
        }
      })
      .catch(() => undefined);
  }, []);

  const isDirty = firstName !== (user?.firstName || '') || lastName !== (user?.lastName || '');

  useEffect(() => {
    onDirtyChange(isDirty);
    return () => onDirtyChange(false);
  }, [isDirty, onDirtyChange]);

  const handleDiscard = () => {
    setFirstName(user?.firstName || '');
    setLastName(user?.lastName || '');
    setProfileErrors({});
  };

  const handleSaveProfile = async () => {
    const errors: { firstName?: string; lastName?: string } = {};
    if (!firstName.trim()) {
      errors.firstName = t('settingsModal.account.firstNameRequired', 'Enter your first name.');
    }
    if (!lastName.trim()) {
      errors.lastName = t('settingsModal.account.lastNameRequired', 'Enter your last name.');
    }
    if (Object.keys(errors).length > 0) {
      setProfileErrors(errors);
      return;
    }

    setSavingProfile(true);
    try {
      const res = await webbios.auth.updateProfile({
        firstName: firstName.trim(),
        lastName: lastName.trim(),
      });
      if (res.success) {
        showToast('success', t('account.messages.profileUpdated', 'Profile updated'));
        await refreshUser();
      } else {
        showToast('error', res.error || t('account.messages.updateFailed', 'Could not update profile'));
      }
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : t('common.messages.connectionError', 'Connection error'));
    } finally {
      setSavingProfile(false);
    }
  };

  const handleAvatarChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reset = () => {
      if (fileInputRef.current) fileInputRef.current.value = '';
    };
    const mime = (file.type || '').toLowerCase().trim();
    if (!ALLOWED_IMAGE_UPLOAD_MIME_TYPES.has(mime)) {
      showToast(
        'error',
        t('settings.messages.invalidImageMime', 'Unsupported image format. Use PNG, JPEG, WEBP, GIF, or AVIF.')
      );
      reset();
      return;
    }

    setUploadingAvatar(true);
    try {
      const uploadRes = await webbios.media.upload(file, 'UserProfiles');
      if (uploadRes.success && uploadRes.data?.url) {
        const updateRes = await webbios.auth.updateProfile({
          firstName: (user?.firstName || firstName || '').trim(),
          lastName: (user?.lastName || lastName || '').trim(),
          avatarUrl: uploadRes.data.url,
        });
        if (updateRes.success) {
          showToast('success', t('account.messages.avatarUpdated', 'Photo updated'));
          await refreshUser();
        } else {
          showToast('error', updateRes.error || t('account.messages.errorSavingAvatar', 'Could not save photo'));
        }
      } else {
        showToast('error', uploadRes.error || t('account.messages.errorUploadingImage', 'Could not upload photo'));
      }
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : t('common.messages.connectionError', 'Connection error'));
    } finally {
      setUploadingAvatar(false);
      reset();
    }
  };

  const closePasswordDialog = () => {
    setIsPasswordOpen(false);
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setPasswordErrors({});
  };

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const errs: typeof passwordErrors = {};
    if (!currentPassword) {
      errs.current = t('settingsModal.account.currentPasswordRequired', 'Enter your current password.');
    }
    if (!newPassword || newPassword.length < 8) {
      errs.next = t('account.messages.passwordTooShort', 'New password must be at least 8 characters.');
    }
    if (newPassword !== confirmPassword) {
      errs.confirm = t('account.messages.passwordsDoNotMatch', 'Passwords do not match.');
    }
    if (Object.keys(errs).length > 0) {
      setPasswordErrors(errs);
      return;
    }

    setSavingPassword(true);
    setPasswordErrors({});
    try {
      const res = await webbios.auth.changePassword({ currentPassword, newPassword });
      if (res.success) {
        showToast('success', t('account.messages.passwordChanged', 'Password updated'));
        closePasswordDialog();
      } else {
        setPasswordErrors({
          general: res.error || t('account.messages.passwordChangeFailed', 'Could not change password'),
        });
      }
    } catch (err: unknown) {
      setPasswordErrors({
        general: err instanceof Error ? err.message : t('common.messages.connectionError', 'Connection error'),
      });
    } finally {
      setSavingPassword(false);
    }
  };

  const avatarSrc = user?.avatarUrl ? resolveSafeMediaUrl(cdnUrl, String(user.avatarUrl)) : null;
  const initials = ((firstName[0] || '') + (lastName[0] || '') || user?.email?.slice(0, 2) || 'U').toUpperCase();

  return (
    <div>
      <SettingsHeader
        title={t('settingsModal.sections.account', 'Account')}
        description={t('settingsModal.account.description', 'Your profile, photo and sign-in details.')}
      />

      <SettingsRow
        title={t('settingsModal.account.photo', 'Photo')}
        description={t('settingsModal.account.photoDesc', 'PNG, JPEG or WEBP.')}
        highlighted={highlightedRow === 'photo'}
        control={
          <div className="flex items-center gap-3">
            <span className="w-9 h-9 rounded-full bg-[var(--ws-tint)] text-[var(--ws-brand)] font-semibold text-[13px] flex items-center justify-center overflow-hidden flex-none">
              {avatarSrc ? (
                <img
                  src={avatarSrc}
                  alt={firstName || 'Avatar'}
                  className="w-full h-full object-cover"
                  onError={(e) => {
                    e.currentTarget.style.display = 'none';
                  }}
                />
              ) : (
                initials
              )}
            </span>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
              onChange={handleAvatarChange}
              className="hidden"
            />
            <Button
              variant="secondary"
              disabled={uploadingAvatar}
              onClick={() => fileInputRef.current?.click()}
            >
              {uploadingAvatar
                ? t('common.uploading', 'Uploading…')
                : t('settingsModal.account.uploadPhoto', 'Upload photo')}
            </Button>
          </div>
        }
      />

      <SettingsRow
        title={t('account.profile.firstName', 'First name')}
        highlighted={highlightedRow === 'firstName'}
        wide
        control={
          <Input
            aria-label={t('account.profile.firstName', 'First name')}
            value={firstName}
            error={profileErrors.firstName}
            onChange={(e) => {
              setFirstName(e.target.value);
              if (profileErrors.firstName) setProfileErrors((prev) => ({ ...prev, firstName: undefined }));
            }}
          />
        }
      />

      <SettingsRow
        title={t('account.profile.lastName', 'Last name')}
        highlighted={highlightedRow === 'lastName'}
        wide
        control={
          <Input
            aria-label={t('account.profile.lastName', 'Last name')}
            value={lastName}
            error={profileErrors.lastName}
            onChange={(e) => {
              setLastName(e.target.value);
              if (profileErrors.lastName) setProfileErrors((prev) => ({ ...prev, lastName: undefined }));
            }}
          />
        }
      />

      <SettingsRow
        title={t('settingsModal.account.email', 'Sign-in email')}
        highlighted={highlightedRow === 'email'}
        control={<span className="text-[14px] text-[var(--ws-muted)]">{user?.email || '—'}</span>}
      />

      <SettingsRow
        title={t('settingsModal.account.role', 'Role')}
        highlighted={highlightedRow === 'role'}
        control={
          <span className="text-[14px] text-[var(--ws-muted)]">
            {user?.roleName || (user?.role === 'owner' ? 'Owner' : user?.role || '—')}
          </span>
        }
      />

      <SettingsRow
        title={t('settingsModal.account.password', 'Password')}
        description={t('settingsModal.account.passwordDesc', 'Update your account password.')}
        highlighted={highlightedRow === 'password'}
        control={
          <Button variant="secondary" onClick={() => setIsPasswordOpen(true)}>
            {t('settingsModal.account.changePassword', 'Change password')}
          </Button>
        }
      />

      <SettingsUnsavedBar
        dirty={isDirty}
        saving={savingProfile}
        onDiscard={handleDiscard}
        onSave={() => void handleSaveProfile()}
      />

      <Dialog
        isOpen={isPasswordOpen}
        onClose={closePasswordDialog}
        maxWidth="md"
        title={t('settingsModal.account.changePassword', 'Change password')}
        description={t(
          'settingsModal.account.changePasswordDesc',
          'Enter your current password and choose a new one with at least 8 characters.'
        )}
        closeLabel={t('common.close', 'Close')}
      >
        <form id="change-password-form" onSubmit={handlePasswordSubmit} noValidate className="space-y-4 pb-2">
          <div>
            <label htmlFor="pw-current" className="block text-[14px] mb-1.5 text-[var(--ws-ink)]">
              {t('account.security.currentPassword', 'Current password')}
            </label>
            <Input
              id="pw-current"
              type="password"
              inputSize="lg"
              autoComplete="current-password"
              value={currentPassword}
              error={passwordErrors.current}
              onChange={(e) => {
                setCurrentPassword(e.target.value);
                if (passwordErrors.current || passwordErrors.general) {
                  setPasswordErrors((p) => ({ ...p, current: undefined, general: undefined }));
                }
              }}
            />
          </div>
          <div>
            <label htmlFor="pw-new" className="block text-[14px] mb-1.5 text-[var(--ws-ink)]">
              {t('account.security.newPassword', 'New password')}
            </label>
            <Input
              id="pw-new"
              type="password"
              inputSize="lg"
              autoComplete="new-password"
              value={newPassword}
              error={passwordErrors.next}
              onChange={(e) => {
                setNewPassword(e.target.value);
                if (passwordErrors.next || passwordErrors.general) {
                  setPasswordErrors((p) => ({ ...p, next: undefined, general: undefined }));
                }
              }}
            />
          </div>
          <div>
            <label htmlFor="pw-confirm" className="block text-[14px] mb-1.5 text-[var(--ws-ink)]">
              {t('account.security.confirmPassword', 'Confirm new password')}
            </label>
            <Input
              id="pw-confirm"
              type="password"
              inputSize="lg"
              autoComplete="new-password"
              value={confirmPassword}
              error={passwordErrors.confirm}
              onChange={(e) => {
                setConfirmPassword(e.target.value);
                if (passwordErrors.confirm || passwordErrors.general) {
                  setPasswordErrors((p) => ({ ...p, confirm: undefined, general: undefined }));
                }
              }}
            />
          </div>
          {passwordErrors.general && (
            <p className="text-[13px] text-[var(--ws-danger)]" role="alert">
              {passwordErrors.general}
            </p>
          )}
          <div className="flex justify-end gap-2 pt-3">
            <Button variant="secondary" onClick={closePasswordDialog} disabled={savingPassword}>
              {t('common.cancel', 'Cancel')}
            </Button>
            <Button type="submit" variant="primary" disabled={savingPassword}>
              {savingPassword
                ? t('account.security.changing', 'Changing…')
                : t('settingsModal.account.changePassword', 'Change password')}
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
