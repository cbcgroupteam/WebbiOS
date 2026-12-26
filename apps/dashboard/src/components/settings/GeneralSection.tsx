import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ALLOWED_IMAGE_UPLOAD_MIME_TYPES } from '@webbios/sdk';
import { Button, Input, Select, Switch, useToast } from '@webbios/ui';
import { useAuth } from '../../App';
import { webbios, resolveApiUrl } from '../../api';
import { resolveSafeMediaUrl } from '../../utils/security';
import {
  buildDirtySettingsPayload,
  decodeSettingValue,
  decodeSettingsMap,
  toBooleanSetting,
} from '../../utils/settings-codec';
import {
  SettingsErrorState,
  SettingsHeader,
  SettingsLoadingState,
  SettingsNoPermissionState,
  SettingsRow,
  SettingsUnsavedBar,
} from './SettingsRow';

interface GeneralSectionProps {
  onDirtyChange: (dirty: boolean) => void;
  highlightedRow?: string | null;
}

const GENERAL_TEXT_KEYS = ['site.name', 'site.phone'] as const;

export function GeneralSection({ onDirtyChange, highlightedRow }: GeneralSectionProps) {
  const { user, permissions } = useAuth();
  const { t } = useTranslation();
  const { showToast } = useToast();

  const canView = user?.role === 'owner' || permissions.includes('*') || permissions.includes('settings:view');
  const canEdit = user?.role === 'owner' || permissions.includes('*') || permissions.includes('settings:edit');

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingText, setSavingText] = useState(false);
  const [savingKey, setSavingKey] = useState<string | null>(null);

  const [initialValues, setInitialValues] = useState<Record<string, unknown>>({
    'site.name': '',
    'site.phone': '',
    'site.logo': '',
    'site.favicon': '',
    'site.language': 'en',
    'site.maintenance': false,
  });
  const [formValues, setFormValues] = useState<Record<string, unknown>>(initialValues);
  const [languages, setLanguages] = useState<Array<{ code: string; name: string; nativeName?: string }>>([]);
  const [cdnUrl, setCdnUrl] = useState(() => resolveApiUrl().replace('/v1/admin', '/v1/public'));

  const logoInputRef = useRef<HTMLInputElement>(null);
  const faviconInputRef = useRef<HTMLInputElement>(null);

  const loadSettings = useCallback(async () => {
    if (!canView) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const [rawSettings, rawLanguages] = await Promise.all([
        webbios.settings.getSettings(),
        webbios.settings.getLanguages().catch(() => []),
      ]);
      const decoded = decodeSettingsMap(rawSettings || {});
      const rawCdn = decoded['system.cdn_url'];
      if (typeof rawCdn === 'string' && rawCdn.trim() && rawCdn.trim() !== 'https://cdn.webbios.dev') {
        setCdnUrl(rawCdn.trim());
      }
      const next: Record<string, unknown> = {
        'site.name': typeof decoded['site.name'] === 'string' ? decoded['site.name'] : '',
        'site.phone': typeof decoded['site.phone'] === 'string' ? decoded['site.phone'] : '',
        'site.logo': typeof decoded['site.logo'] === 'string' ? decoded['site.logo'] : '',
        'site.favicon': typeof decoded['site.favicon'] === 'string' ? decoded['site.favicon'] : '',
        'site.language': typeof decoded['site.language'] === 'string' && decoded['site.language']
          ? decoded['site.language']
          : 'en',
        'site.maintenance': toBooleanSetting(decoded['site.maintenance']),
      };
      setInitialValues(next);
      setFormValues(next);
      setLanguages(Array.isArray(rawLanguages) ? rawLanguages : []);
    } catch (err: unknown) {
      setLoadError(
        err instanceof Error ? err.message : t('settings.messages.loadFailed', 'Could not load general settings.')
      );
    } finally {
      setLoading(false);
    }
  }, [canView, t]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  const dirtyTextPayload = buildDirtySettingsPayload(initialValues, formValues, GENERAL_TEXT_KEYS);
  const isDirty = Object.keys(dirtyTextPayload).length > 0;

  useEffect(() => {
    onDirtyChange(isDirty);
    return () => onDirtyChange(false);
  }, [isDirty, onDirtyChange]);

  const saveSingleKey = async (key: string, value: unknown, successMsg: string) => {
    if (!canEdit) return;
    setSavingKey(key);
    try {
      await webbios.settings.updateSettings({ [key]: value });
      setInitialValues((prev) => ({ ...prev, [key]: value }));
      setFormValues((prev) => ({ ...prev, [key]: value }));
      window.dispatchEvent(new Event('settingsUpdated'));
      showToast('success', successMsg);
    } catch (err: unknown) {
      showToast(
        'error',
        err instanceof Error ? err.message : t('settings.messages.saveFailed', 'Could not save setting')
      );
    } finally {
      setSavingKey(null);
    }
  };

  const handleSaveText = async () => {
    if (!canEdit || !isDirty) return;
    setSavingText(true);
    try {
      await webbios.settings.updateSettings(dirtyTextPayload);
      setInitialValues((prev) => ({ ...prev, ...dirtyTextPayload }));
      window.dispatchEvent(new Event('settingsUpdated'));
      showToast('success', t('settings.messages.saveSuccess', 'Settings saved'));
    } catch (err: unknown) {
      showToast(
        'error',
        err instanceof Error ? err.message : t('settings.messages.saveFailed', 'Could not save settings')
      );
    } finally {
      setSavingText(false);
    }
  };

  const handleDiscardText = () => {
    setFormValues((prev) => ({
      ...prev,
      'site.name': initialValues['site.name'],
      'site.phone': initialValues['site.phone'],
    }));
  };

  const handleUploadImage = async (e: React.ChangeEvent<HTMLInputElement>, type: 'logo' | 'favicon') => {
    const file = e.target.files?.[0];
    if (!file || !canEdit) return;
    const reset = () => {
      if (type === 'logo' && logoInputRef.current) logoInputRef.current.value = '';
      if (type === 'favicon' && faviconInputRef.current) faviconInputRef.current.value = '';
    };
    const mime = (file.type || '').toLowerCase().trim();
    if (!ALLOWED_IMAGE_UPLOAD_MIME_TYPES.has(mime)) {
      showToast(
        'error',
        t(
          'settings.messages.invalidImageMime',
          'Unsupported image format. Allowed: PNG, JPEG, WEBP, GIF, or AVIF.'
        )
      );
      reset();
      return;
    }

    const settingKey = `site.${type}`;
    setSavingKey(settingKey);
    try {
      const res = await webbios.media.upload(file, 'Settings', undefined, 'public');
      if (res.success && res.data?.url) {
        await webbios.settings.updateSettings({ [settingKey]: res.data.url });
        setInitialValues((prev) => ({ ...prev, [settingKey]: res.data.url }));
        setFormValues((prev) => ({ ...prev, [settingKey]: res.data.url }));
        window.dispatchEvent(new Event('settingsUpdated'));
        showToast('success', t('settings.messages.uploadSuccess', 'Image updated'));
      } else {
        showToast('error', res.error || t('account.messages.errorUploadingImage', 'Could not upload image'));
      }
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : t('common.messages.connectionError', 'Connection error'));
    } finally {
      setSavingKey(null);
      reset();
    }
  };

  if (!canView) {
    return <SettingsNoPermissionState />;
  }

  if (loading) {
    return <SettingsLoadingState />;
  }

  if (loadError) {
    return <SettingsErrorState message={loadError} onRetry={() => void loadSettings()} />;
  }

  const languageOptions =
    languages.length > 0
      ? languages.map((l) => ({
          value: l.code,
          label: l.nativeName ? `${l.nativeName} (${l.code})` : `${l.name} (${l.code})`,
        }))
      : [
          { value: 'en', label: 'English (en)' },
          { value: 'vi', label: 'Tiếng Việt (vi)' },
        ];

  const currentLangVal = String(decodeSettingValue(formValues['site.language']) || 'en');
  if (!languageOptions.some((o) => o.value === currentLangVal)) {
    languageOptions.unshift({ value: currentLangVal, label: currentLangVal });
  }

  const logoSrc = resolveSafeMediaUrl(cdnUrl, String(formValues['site.logo'] || ''));
  const faviconSrc = resolveSafeMediaUrl(cdnUrl, String(formValues['site.favicon'] || ''));

  return (
    <div>
      <SettingsHeader
        title={t('settingsModal.sections.general', 'General')}
        description={t(
          'settingsModal.general.description',
          'Instance name, branding, default language and maintenance mode.'
        )}
      />

      <SettingsRow
        title={t('settings.general.siteName', 'Business name')}
        description={t('settingsModal.general.siteNameDesc', 'Shown in the sidebar and browser title.')}
        highlighted={highlightedRow === 'siteName'}
        wide
        control={
          <Input
            aria-label={t('settings.general.siteName', 'Business name')}
            disabled={!canEdit}
            value={String(formValues['site.name'] || '')}
            onChange={(e) => setFormValues((prev) => ({ ...prev, 'site.name': e.target.value }))}
          />
        }
      />

      <SettingsRow
        title={t('settings.general.sitePhone', 'Contact phone')}
        highlighted={highlightedRow === 'sitePhone'}
        wide
        control={
          <Input
            aria-label={t('settings.general.sitePhone', 'Contact phone')}
            disabled={!canEdit}
            value={String(formValues['site.phone'] || '')}
            onChange={(e) => setFormValues((prev) => ({ ...prev, 'site.phone': e.target.value }))}
          />
        }
      />

      <SettingsRow
        title={t('settings.general.logo', 'Logo')}
        description={t('settingsModal.general.logoDesc', 'PNG, JPEG, WEBP, GIF or AVIF. Recommended 256 × 256 px.')}
        highlighted={highlightedRow === 'logo'}
        control={
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-[8px] bg-[var(--ws-fill)] border border-[var(--ws-line)] flex items-center justify-center overflow-hidden flex-none">
              <img
                src={logoSrc || '/favicon.svg'}
                alt="Logo"
                className="w-full h-full object-contain p-1"
                onError={(e) => {
                  e.currentTarget.src = '/favicon.svg';
                }}
              />
            </div>
            <input
              ref={logoInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
              onChange={(e) => void handleUploadImage(e, 'logo')}
              className="hidden"
            />
            <Button
              variant="secondary"
              disabled={!canEdit || savingKey === 'site.logo'}
              onClick={() => logoInputRef.current?.click()}
            >
              {savingKey === 'site.logo'
                ? t('common.uploading', 'Uploading…')
                : t('settings.general.uploadBtn', 'Upload image')}
            </Button>
          </div>
        }
      />

      <SettingsRow
        title={t('settings.general.favicon', 'Favicon')}
        description={t('settingsModal.general.faviconDesc', 'Browser tab icon. Recommended 32 × 32 or 64 × 64 px.')}
        highlighted={highlightedRow === 'favicon'}
        control={
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-[8px] bg-[var(--ws-fill)] border border-[var(--ws-line)] flex items-center justify-center overflow-hidden flex-none">
              <img
                src={faviconSrc || '/favicon.svg'}
                alt="Favicon"
                className="w-5 h-5 object-contain"
                onError={(e) => {
                  e.currentTarget.src = '/favicon.svg';
                }}
              />
            </div>
            <input
              ref={faviconInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
              onChange={(e) => void handleUploadImage(e, 'favicon')}
              className="hidden"
            />
            <Button
              variant="secondary"
              disabled={!canEdit || savingKey === 'site.favicon'}
              onClick={() => faviconInputRef.current?.click()}
            >
              {savingKey === 'site.favicon'
                ? t('common.uploading', 'Uploading…')
                : t('settings.general.uploadBtn', 'Upload image')}
            </Button>
          </div>
        }
      />

      <SettingsRow
        title={t('settingsModal.general.instanceLanguage', 'Instance language')}
        description={t(
          'settingsModal.general.instanceLanguageDesc',
          'Default language for users who have not chosen a personal language.'
        )}
        highlighted={highlightedRow === 'instanceLanguage'}
        wide
        control={
          <Select
            aria-label={t('settingsModal.general.instanceLanguage', 'Instance language')}
            disabled={!canEdit || savingKey === 'site.language'}
            value={currentLangVal}
            options={languageOptions}
            onValueChange={(val) =>
              void saveSingleKey(
                'site.language',
                val,
                t('settings.messages.saveSuccess', 'Settings saved')
              )
            }
          />
        }
      />

      <SettingsRow
        title={t('settings.general.maintenance', 'Maintenance mode')}
        description={t(
          'settingsModal.general.maintenanceDashboardOnlyDesc',
          'When enabled, only Owners and Admins can open the Dashboard. API endpoints remain active.'
        )}
        highlighted={highlightedRow === 'maintenance'}
        control={
          <Switch
            aria-label={t('settings.general.maintenance', 'Maintenance mode')}
            disabled={!canEdit || savingKey === 'site.maintenance'}
            checked={Boolean(formValues['site.maintenance'])}
            onChange={(e) =>
              void saveSingleKey(
                'site.maintenance',
                e.target.checked,
                t('settings.messages.saveSuccess', 'Settings saved')
              )
            }
          />
        }
      />

      <SettingsUnsavedBar
        dirty={isDirty}
        saving={savingText}
        onDiscard={handleDiscardText}
        onSave={() => void handleSaveText()}
      />
    </div>
  );
}
