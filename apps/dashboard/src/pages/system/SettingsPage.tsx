import React, { useState, useEffect } from 'react';
import { Save, Globe, Lock, Bell, Mail, MonitorPlay, HelpCircle, Link as LinkIcon, Bot } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { webbios, resolveApiUrl } from '../../api';
import { ALLOWED_IMAGE_UPLOAD_MIME_TYPES } from '@webbios/sdk';
import { resolveSafeMediaUrl } from '../../utils/security';
import { FormField, Input, Select, useToast, UI_ICON_STROKE } from '@webbios/ui';

const TIMEZONES = typeof Intl !== 'undefined' && (Intl as any).supportedValuesOf 
  ? (Intl as any).supportedValuesOf('timeZone') as string[]
  : ['UTC', 'Asia/Ho_Chi_Minh', 'America/New_York', 'Europe/London', 'Asia/Tokyo'];

const getOffsetValue = (tz: string) => {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' });
    const parts = formatter.formatToParts(new Date());
    const offsetStr = parts.find(p => p.type === 'timeZoneName')?.value || ''; 
    const match = offsetStr.match(/([+-])(\d+)(?::(\d+))?/);
    if (!match) return 0;
    const sign = match[1] === '-' ? -1 : 1;
    const hours = parseInt(match[2], 10);
    const minutes = parseInt(match[3] || '0', 10);
    return sign * (hours * 60 + minutes);
  } catch (e) {
    return 0;
  }
};

const SORTED_TIMEZONES = [...TIMEZONES].sort((a, b) => getOffsetValue(a) - getOffsetValue(b));

const formatTimezone = (tz: string) => {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'shortOffset' });
    const parts = formatter.formatToParts(new Date());
    let offset = parts.find(p => p.type === 'timeZoneName')?.value || 'UTC';
    // Replace GMT with UTC if it returns GMT
    offset = offset.replace('GMT', 'UTC');
    return `(${offset}) ${tz}`;
  } catch (e) {
    return tz;
  }
};

const SettingsPage = () => {
  const { t, i18n } = useTranslation();
  const [activeTab, setActiveTab] = useState('general');
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const { showToast } = useToast();
  const [systemLanguages, setSystemLanguages] = useState<any[]>([]);

  const [isUploadingLogo, setIsUploadingLogo] = useState(false);
  const [isUploadingFavicon, setIsUploadingFavicon] = useState(false);
  const logoInputRef = React.useRef<HTMLInputElement>(null);
  const faviconInputRef = React.useRef<HTMLInputElement>(null);
  const [cdnUrl, setCdnUrl] = useState('');

  // Form State
  const [settings, setSettings] = useState<Record<string, any>>({
    'site.name': '',
    'site.phone': '',
    'site.timezone': Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Ho_Chi_Minh',
    'site.language': 'vi',
    'site.maintenance': false,
    'security.require_2fa': false,
    'security.password_policy': 'medium',
    'smtp.host': '',
    'smtp.port': '587',
    'smtp.user': '',
    'smtp.pass': '',
    'smtp.from': '',
    'system.license_plan': 'free',
    'cloudflare.accountId': '',
    'cloudflare.apiToken': '',
  });

  useEffect(() => {
    fetchSettings();
  }, []);

  useEffect(() => {
    webbios.settings.getSettings().then(st => {
      let url = st['system.cdn_url'] || 'https://cdn.webbios.dev';
      if (url.startsWith('"')) url = JSON.parse(url);
      if (url === 'https://cdn.webbios.dev') {
        url = resolveApiUrl().replace('/v1/admin', '/v1/public');
      }
      setCdnUrl(url);
    }).catch(console.error);
  }, []);

  const fetchSettings = async () => {
    setIsLoading(true);
    try {
      // Fetch all settings and languages
      const [data, languagesData] = await Promise.all([
        webbios.settings.getSettings(),
        webbios.settings.getLanguages()
      ]);
      const parsedData: Record<string, any> = {};
      for (const key in data) {
        try {
          parsedData[key] = JSON.parse(data[key]);
        } catch {
          parsedData[key] = data[key];
        }
      }
      setSettings(prev => ({ ...prev, ...parsedData }));
      setSystemLanguages(languagesData);
    } catch (err) {
      console.error('Failed to load settings', err);
      showToast('error', t('settings.messages.loadFailed', 'Cannot load settings'));
    } finally {
      setIsLoading(false);
    }
  };

  const handleUploadImage = async (e: React.ChangeEvent<HTMLInputElement>, type: 'logo' | 'favicon') => {
    const file = e.target.files?.[0];
    if (!file) return;

    const resetInput = () => {
      if (type === 'logo') {
        if (logoInputRef.current) logoInputRef.current.value = '';
      } else {
        if (faviconInputRef.current) faviconInputRef.current.value = '';
      }
    };

    const mime = (file.type || '').toLowerCase().trim();
    if (!ALLOWED_IMAGE_UPLOAD_MIME_TYPES.has(mime)) {
      showToast(
        'error',
        t(
          'settings.messages.invalidImageMime',
          'Unsupported image format. Core media policy allows PNG, JPEG, WEBP, GIF, or AVIF (SVG/ICO are not permitted).'
        )
      );
      resetInput();
      return;
    }

    try {
      if (type === 'logo') setIsUploadingLogo(true);
      else setIsUploadingFavicon(true);

      // Explicitly mark newly uploaded site logo/favicon as public only (zero mass backfill of existing private assets)
      const res = await webbios.media.upload(file, 'Settings', undefined, 'public');
      if (res.success && res.data?.url) {
        setSettings(prev => ({ ...prev, [`site.${type}`]: res.data.url }));
        showToast('success', t('settings.messages.uploadSuccess', 'Image uploaded successfully'));
      } else {
        showToast('error', res.error || 'Error uploading image');
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Connection error';
      showToast('error', msg);
    } finally {
      if (type === 'logo') {
        setIsUploadingLogo(false);
      } else {
        setIsUploadingFavicon(false);
      }
      resetInput();
    }
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
    const { name, value, type } = e.target;
    if (type === 'checkbox') {
      const checked = (e.target as HTMLInputElement).checked;
      setSettings(prev => ({ ...prev, [name]: checked }));
    } else {
      setSettings(prev => ({ ...prev, [name]: value }));
    }
  };

  const handleSave = async () => {
    setIsSaving(true);
    try {
      const payload: Record<string, any> = {};
      for (const key in settings) {
        payload[key] = JSON.stringify(settings[key]);
      }
      await webbios.settings.updateSettings(payload);
      
      // Update language realtime if it changed
      if (settings['site.language'] !== i18n.language) {
        await i18n.changeLanguage(settings['site.language']);
      }

      window.dispatchEvent(new Event('settingsUpdated'));

      showToast('success', t('settings.messages.saveSuccess', 'Settings updated successfully'));
    } catch (err) {
      console.error('Failed to save settings', err);
      showToast('error', t('settings.messages.saveFailed', 'Error saving settings'));
    } finally {
      setIsSaving(false);
    }
  };

  const tabs = [
    { id: 'general', name: t('settings.tabs.general', 'General Settings'), icon: MonitorPlay },
    { id: 'languages', name: t('settings.tabs.languages', 'Region & Language'), icon: Globe },
    { id: 'security', name: t('settings.tabs.security', 'Security'), icon: Lock },
    { id: 'notifications', name: t('settings.tabs.notifications', 'Notifications'), icon: Bell },
    { id: 'email', name: t('settings.tabs.email', 'Email'), icon: Mail },
    { id: 'integrations', name: t('settings.tabs.integrations', 'Integrations'), icon: LinkIcon },
    { id: 'ai', name: t('settings.tabs.ai', 'Artificial Intelligence'), icon: Bot },
  ];


  return (
    <div className="space-y-6 relative">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold text-cf-text dark:text-slate-100">{t('settings.title', 'System Settings')}</h1>
            <button
              onClick={() => window.dispatchEvent(new CustomEvent('webbios:open-support', { detail: { docId: t('settings.guideDocId') } }))}
              className="text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 transition-colors focus:outline-none mt-1"
              title={t('common.viewGuide', 'View user guide')}
            >
              <HelpCircle size={18} strokeWidth={UI_ICON_STROKE} />
            </button>
          </div>
          <p className="text-sm text-cf-gray-text dark:text-slate-400 mt-1">{t('settings.description', 'Configure system parameters and business standards')}</p>
        </div>
        <button 
          onClick={handleSave}
          disabled={isSaving || isLoading}
          className="flex items-center space-x-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white px-5 py-2 rounded-md transition-colors shadow-sm font-medium"
        >
          <Save size={16} />
          <span>{isSaving ? t('settings.saving', 'Saving...') : t('settings.save', 'Save changes')}</span>
        </button>
      </div>

      <div className="bg-white dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl shadow-sm flex flex-col md:flex-row overflow-hidden min-h-[600px]">
        {/* Settings Sidebar */}
        <div className="w-full md:w-64 border-r border-cf-border dark:border-slate-800 bg-gray-50/50 dark:bg-slate-900/50 flex-shrink-0">
          <div className="p-4">
            <nav className="space-y-1">
              {tabs.map(tab => {
                const Icon = tab.icon;
                const isActive = activeTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    onClick={() => setActiveTab(tab.id)}
                    className={`w-full flex items-center space-x-3 px-3 py-2.5 rounded-lg transition-colors text-sm font-medium ${
                      isActive 
                        ? 'bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-400' 
                        : 'text-gray-600 dark:text-slate-400 hover:bg-gray-100 dark:hover:bg-slate-800 hover:text-gray-900 dark:hover:text-slate-200'
                    }`}
                  >
                    <Icon size={18} className={isActive ? 'text-blue-600 dark:text-blue-400' : 'text-gray-400 dark:text-slate-500'} />
                    <span>{tab.name}</span>
                  </button>
                );
              })}
            </nav>
          </div>
        </div>

        {/* Settings Content */}
        <div className="flex-1 p-6 md:p-8 bg-white dark:bg-slate-900">
          {isLoading ? (
            <div className="flex items-center justify-center h-full">
              <div className="w-8 h-8 border-4 border-[#0051c3] border-t-transparent rounded-full animate-spin"></div>
            </div>
          ) : activeTab === 'general' ? (
            <div className="max-w-2xl space-y-8 animate-in fade-in duration-300">
              <div>
                <h2 className="text-lg font-medium text-cf-text dark:text-slate-200 mb-4">{t('settings.general.siteInfo', 'Business Information')}</h2>
                <div className="space-y-4">
                  <FormField label={t('settings.general.siteName', 'Business Name')}>
                    <Input 
                      name="site.name"
                      value={settings['site.name'] || ''}
                      onChange={handleInputChange}
                      className="dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
                    />
                  </FormField>
                  <FormField label={t('settings.general.sitePhone', 'Contact Phone')}>
                    <Input 
                      name="site.phone"
                      value={settings['site.phone'] || ''}
                      onChange={handleInputChange}
                      className="dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
                    />
                  </FormField>
                </div>
              </div>

              <div className="pt-6 border-t border-cf-border dark:border-slate-800">
                <h2 className="text-lg font-medium text-cf-text dark:text-slate-200 mb-4">{t('settings.general.logo', 'System Logo')} & {t('settings.general.favicon', 'Favicon')}</h2>
                <div className="space-y-6">
                  <div>
                    <div className="flex items-center space-x-2 mb-2">
                      <label className="block text-sm font-medium text-gray-700 dark:text-slate-300">{t('settings.general.logo', 'System Logo')}</label>
                      <div className="relative group flex items-center">
                        <HelpCircle size={14} className="text-gray-400 cursor-help" />
                        <div className="absolute left-1/2 -translate-x-1/2 bottom-full mb-2 w-56 p-2 bg-gray-900 text-white text-xs rounded shadow-lg opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all z-10 text-center pointer-events-none">
                          Logo chính của hệ thống. Kích thước khuyến nghị: 256x256px (tỷ lệ 1:1) hoặc 512x128px (tỷ lệ 4:1). Hỗ trợ PNG, JPEG, WEBP, GIF, AVIF.
                          <div className="absolute left-1/2 -translate-x-1/2 top-full w-0 h-0 border-l-4 border-r-4 border-t-4 border-l-transparent border-r-transparent border-t-gray-900"></div>
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center space-x-4">
                      <div className="w-16 h-16 bg-gray-100 dark:bg-slate-800 rounded border border-gray-200 dark:border-slate-700 flex items-center justify-center overflow-hidden relative group">
                        {isUploadingLogo ? (
                          <div className="w-6 h-6 border-2 border-blue-500 border-t-transparent rounded-full animate-spin"></div>
                        ) : resolveSafeMediaUrl(cdnUrl, settings['site.logo']) ? (
                          <img src={resolveSafeMediaUrl(cdnUrl, settings['site.logo']) || undefined} onError={(e) => { e.currentTarget.style.display = 'none'; }} className="w-full h-full object-contain p-1" />
                        ) : (
                          <img src="/logo.svg" alt="Logo" className="w-8 h-8 opacity-50" />
                        )}
                      </div>
                      <input type="file" ref={logoInputRef} onChange={e => handleUploadImage(e, 'logo')} accept="image/png,image/jpeg,image/webp,image/gif,image/avif" className="hidden" />
                      <button onClick={() => logoInputRef.current?.click()} className="bg-white dark:bg-slate-800 border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-300 px-4 py-2 rounded-md text-sm font-medium hover:bg-gray-50 dark:hover:bg-slate-700 transition-colors">
                        {t('settings.general.uploadBtn', 'Upload Image')}
                      </button>
                    </div>
                  </div>
                  <div>
                    <div className="flex items-center space-x-2 mb-2">
                      <label className="block text-sm font-medium text-gray-700 dark:text-slate-300">{t('settings.general.favicon', 'Favicon')}</label>
                      <div className="relative group flex items-center">
                        <HelpCircle size={14} className="text-gray-400 cursor-help" />
                        <div className="absolute left-1/2 -translate-x-1/2 bottom-full mb-2 w-56 p-2 bg-gray-900 text-white text-xs rounded shadow-lg opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all z-10 text-center pointer-events-none">
                          Biểu tượng nhỏ trên tab trình duyệt. Kích thước chuẩn: 32x32px hoặc 64x64px định dạng PNG, WEBP, GIF hoặc AVIF.
                          <div className="absolute left-1/2 -translate-x-1/2 top-full w-0 h-0 border-l-4 border-r-4 border-t-4 border-l-transparent border-r-transparent border-t-gray-900"></div>
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center space-x-4">
                      <div className="w-10 h-10 bg-gray-100 dark:bg-slate-800 rounded border border-gray-200 dark:border-slate-700 flex items-center justify-center overflow-hidden relative group">
                        {isUploadingFavicon ? (
                          <div className="w-4 h-4 border-2 border-blue-500 border-t-transparent rounded-full animate-spin"></div>
                        ) : resolveSafeMediaUrl(cdnUrl, settings['site.favicon']) ? (
                          <img src={resolveSafeMediaUrl(cdnUrl, settings['site.favicon']) || undefined} onError={(e) => { e.currentTarget.style.display = 'none'; }} className="w-full h-full object-contain p-1" />
                        ) : (
                          <img src="/favicon.svg" alt="Favicon" className="w-5 h-5 opacity-50" />
                        )}
                      </div>
                      <input type="file" ref={faviconInputRef} onChange={e => handleUploadImage(e, 'favicon')} accept="image/png,image/jpeg,image/webp,image/gif,image/avif" className="hidden" />
                      <button onClick={() => faviconInputRef.current?.click()} className="bg-white dark:bg-slate-800 border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-300 px-4 py-2 rounded-md text-sm font-medium hover:bg-gray-50 dark:hover:bg-slate-700 transition-colors">
                        {t('settings.general.uploadBtn', 'Upload Image')}
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              <div className="pt-6 border-t border-cf-border dark:border-slate-800">
                <div className="flex items-start justify-between">
                  <div>
                    <h3 className="text-base font-medium text-gray-900 dark:text-slate-200">{t('settings.general.maintenance', 'Maintenance Mode')}</h3>
                    <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">{t('settings.general.maintenanceDesc', 'When enabled, only Admins can access the system.')}</p>
                  </div>
                  <div className="ml-4">
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input type="checkbox" name="site.maintenance" checked={settings['site.maintenance'] === 'true' || settings['site.maintenance'] === true} onChange={handleInputChange} className="sr-only peer" />
                      <div className="w-11 h-6 bg-gray-200 dark:bg-slate-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-blue-600"></div>
                    </label>
                  </div>
                </div>
              </div>

            </div>
          ) : activeTab === 'languages' ? (
            <div className="max-w-2xl space-y-8 animate-in fade-in duration-300">
              <div>
                <h2 className="text-lg font-medium text-cf-text dark:text-slate-200 mb-1">{t('settings.languages.title', 'Region & Language')}</h2>
                <p className="text-sm text-gray-500 dark:text-slate-400 mb-6">{t('settings.languages.description', 'Choose the timezone and languages your system will support.')}</p>
                
                <div className="space-y-6">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <FormField label={t('settings.languages.timezone', 'Timezone')}>
                      <Select 
                        name="site.timezone"
                        value={settings['site.timezone'] || Intl.DateTimeFormat().resolvedOptions().timeZone}
                        onChange={handleInputChange}
                        className="w-full dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
                      >
                        {SORTED_TIMEZONES.map(tz => (
                          <option key={tz} value={tz}>{formatTimezone(tz)}</option>
                        ))}
                      </Select>
                    </FormField>
                  </div>

                  <div className="pt-6 border-t border-cf-border dark:border-slate-800">
                    <h3 className="text-sm font-medium text-gray-900 dark:text-slate-300 mb-4">{t('settings.languages.activeLanguages', 'Supported Languages')}</h3>
                    <div className="space-y-4">
                      {systemLanguages.map(lang => {
                        const activeLanguages = settings['site.active_languages'] || [];
                        const isChecked = activeLanguages.some((l: any) => l.code === lang.code);
                        const isDefault = activeLanguages.some((l: any) => l.code === lang.code && l.is_default);

                        const handleCheck = (checked: boolean) => {
                          let newActive = [...activeLanguages];
                          if (checked) {
                            // Add language
                            newActive.push({ code: lang.code, is_default: newActive.length === 0 });
                          } else {
                            // Remove language
                            newActive = newActive.filter((l: any) => l.code !== lang.code);
                            // If we removed the default, make the first remaining one default
                            if (isDefault && newActive.length > 0) {
                              newActive[0].is_default = true;
                            }
                          }
                          setSettings(prev => ({ ...prev, 'site.active_languages': newActive }));
                        };

                        const handleSetDefault = () => {
                          const newActive = activeLanguages.map((l: any) => ({
                            ...l,
                            is_default: l.code === lang.code
                          }));
                          setSettings(prev => ({ ...prev, 'site.active_languages': newActive }));
                        };

                        return (
                          <div key={lang.code} className="flex items-center justify-between p-4 border border-cf-border dark:border-slate-800 rounded-lg bg-gray-50/50 dark:bg-slate-800/50">
                            <label className="flex items-center space-x-3 cursor-pointer">
                              <input 
                                type="checkbox" 
                                className="w-4 h-4 text-blue-600 rounded border-gray-300 dark:border-slate-600 dark:bg-slate-700 focus:ring-blue-500" 
                                checked={isChecked}
                                onChange={(e) => handleCheck(e.target.checked)}
                              />
                              <span className="text-sm font-medium text-gray-900 dark:text-slate-200">{lang.name} ({lang.code}) - {lang.nativeName}</span>
                            </label>
                            {isChecked && (
                              <label className="flex items-center space-x-2 cursor-pointer text-sm">
                                <input 
                                  type="radio" 
                                  name="default_language" 
                                  checked={isDefault}
                                  onChange={handleSetDefault}
                                  className="text-blue-600 focus:ring-blue-500"
                                />
                                <span className={isDefault ? "font-medium text-blue-600 dark:text-blue-400" : "text-gray-500 dark:text-slate-400"}>{t('settings.languages.setDefault', 'Default')}</span>
                              </label>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ) : activeTab === 'security' ? (
            <div className="max-w-2xl space-y-8 animate-in fade-in duration-300">
              <div>
                <h2 className="text-lg font-medium text-cf-text dark:text-slate-200 mb-1">{t('settings.security.title', 'System Security')}</h2>
                <div className="space-y-6 mt-6">
                  <div className="flex items-start justify-between">
                    <div>
                      <h3 className="text-sm font-medium text-gray-900 dark:text-slate-200">{t('settings.security.require2fa', 'Require 2-Factor Authentication (2FA)')}</h3>
                      <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">{t('settings.security.require2faDesc', 'Force all employees to set up and use 2FA when logging in.')}</p>
                    </div>
                    <div className="ml-4">
                      <label className="relative inline-flex items-center cursor-pointer">
                        <input type="checkbox" name="security.require_2fa" checked={settings['security.require_2fa'] === 'true' || settings['security.require_2fa'] === true} onChange={handleInputChange} className="sr-only peer" />
                        <div className="w-11 h-6 bg-gray-200 dark:bg-slate-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-blue-600"></div>
                      </label>
                    </div>
                  </div>

                  <div className="pt-6 border-t border-cf-border dark:border-slate-800">
                    <h3 className="text-sm font-medium text-gray-900 dark:text-slate-200">{t('settings.security.passwordPolicy', 'Password Policy')}</h3>
                    <p className="text-sm text-gray-500 dark:text-slate-400 mt-1 mb-4">{t('settings.security.passwordPolicyDesc', 'Define password complexity requirements for all accounts.')}</p>
                    <Select 
                      name="security.password_policy"
                      value={settings['security.password_policy'] || 'medium'}
                      onChange={handleInputChange}
                      className="w-full dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
                    >
                      <option value="low">{t('settings.security.policyLow', 'Low (Minimum 6 characters)')}</option>
                      <option value="medium">{t('settings.security.policyMedium', 'Medium (Minimum 8 characters, with numbers)')}</option>
                      <option value="high">{t('settings.security.policyHigh', 'High (Min 8 chars, uppercase, number, special char)')}</option>
                    </Select>
                  </div>
                </div>
              </div>
            </div>
          ) : activeTab === 'notifications' ? (
            <div className="max-w-2xl space-y-8 animate-in fade-in duration-300">
              <div>
                <h2 className="text-lg font-medium text-cf-text dark:text-slate-200 mb-1">{t('settings.notifications.title', 'Notification Channels')}</h2>
                <p className="text-sm text-gray-500 dark:text-slate-400 mb-6">{t('settings.notifications.description', 'Configure how the system sends notifications to the Admin team.')}</p>
                
                <div className="space-y-4">
                  <label className="flex items-center space-x-3">
                    <input type="checkbox" className="w-4 h-4 text-blue-600 rounded border-gray-300 dark:border-slate-600 dark:bg-slate-700 focus:ring-blue-500" defaultChecked />
                    <span className="text-sm text-gray-700 dark:text-slate-300">{t('settings.notifications.email', 'Receive via Email')}</span>
                  </label>
                  <label className="flex items-center space-x-3">
                    <input type="checkbox" className="w-4 h-4 text-blue-600 rounded border-gray-300 dark:border-slate-600 dark:bg-slate-700 focus:ring-blue-500" defaultChecked />
                    <span className="text-sm text-gray-700 dark:text-slate-300">{t('settings.notifications.inApp', 'Receive via App (Web Push)')}</span>
                  </label>
                  <label className="flex items-center space-x-3 opacity-60">
                    <input type="checkbox" disabled className="w-4 h-4 text-blue-600 rounded border-gray-300 dark:border-slate-600 dark:bg-slate-700 focus:ring-blue-500" />
                    <span className="text-sm text-gray-700 dark:text-slate-300">{t('settings.notifications.zalo', 'Receive via Zalo ZNS (In development)')}</span>
                  </label>
                </div>
              </div>
              
              <div className="pt-6 border-t border-cf-border dark:border-slate-800">
                <h3 className="text-sm font-medium text-gray-900 dark:text-slate-200 mb-4">{t('settings.notifications.events', 'Trigger Events')}</h3>
                <div className="space-y-4">
                  <label className="flex items-center space-x-3">
                    <input type="checkbox" className="w-4 h-4 text-blue-600 rounded border-gray-300 dark:border-slate-600 dark:bg-slate-700 focus:ring-blue-500" defaultChecked />
                    <span className="text-sm text-gray-700 dark:text-slate-300">{t('settings.notifications.onNewOrder', 'On new order')}</span>
                  </label>
                  <label className="flex items-center space-x-3">
                    <input type="checkbox" className="w-4 h-4 text-blue-600 rounded border-gray-300 dark:border-slate-600 dark:bg-slate-700 focus:ring-blue-500" defaultChecked />
                    <span className="text-sm text-gray-700 dark:text-slate-300">{t('settings.notifications.onNewUser', 'On new user registration')}</span>
                  </label>
                </div>
              </div>
            </div>
          ) : activeTab === 'email' ? (
            <div className="max-w-2xl space-y-8 animate-in fade-in duration-300">
              <div>
                <h2 className="text-lg font-medium text-cf-text dark:text-slate-200 mb-1">{t('settings.email.title', 'Email Configuration (SMTP)')}</h2>
                <p className="text-sm text-gray-500 dark:text-slate-400 mb-6">{t('settings.email.description', 'Configure the mail server for the system to send internal notification emails.')}</p>

                <div className="grid grid-cols-1 gap-y-4 gap-x-4 sm:grid-cols-2 mb-6">
                  <div className="sm:col-span-2">
                    <FormField label={t('settings.email.host', 'SMTP Host')}>
                      <Input 
                        name="smtp.host"
                        value={settings['smtp.host'] || ''}
                        onChange={handleInputChange}
                        placeholder="smtp.gmail.com"
                        className="dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
                      />
                    </FormField>
                  </div>
                  <div>
                    <FormField label={t('settings.email.port', 'SMTP Port')}>
                      <Input 
                        name="smtp.port"
                        value={settings['smtp.port'] || '587'}
                        onChange={handleInputChange}
                        className="dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
                      />
                    </FormField>
                  </div>
                  <div>
                    <FormField label={t('settings.email.from', 'Sender Email (From)')}>
                      <Input 
                        type="email" 
                        name="smtp.from"
                        value={settings['smtp.from'] || ''}
                        onChange={handleInputChange}
                        placeholder="no-reply@domain.com"
                        className="dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
                      />
                    </FormField>
                  </div>
                  <div>
                    <FormField label={t('settings.email.user', 'Username')}>
                      <Input 
                        name="smtp.user"
                        value={settings['smtp.user'] || ''}
                        onChange={handleInputChange}
                        className="dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
                      />
                    </FormField>
                  </div>
                  <div>
                    <FormField label={t('settings.email.pass', 'Password')}>
                      <Input 
                        type="password" 
                        name="smtp.pass"
                        value={settings['smtp.pass'] || ''}
                        onChange={handleInputChange}
                        className="dark:bg-slate-800 dark:text-slate-200 dark:border-slate-700"
                      />
                    </FormField>
                  </div>
                </div>

                <div className="bg-gradient-to-r from-blue-50 to-indigo-50 dark:from-blue-900/20 dark:to-indigo-900/20 border border-blue-100 dark:border-blue-800/30 rounded-lg p-5 mt-8">
                  <div className="flex items-start">
                    <div className="flex-shrink-0 mt-1">
                      <Mail className="w-6 h-6 text-blue-600 dark:text-blue-400" />
                    </div>
                    <div className="ml-4">
                      <h3 className="text-sm font-medium text-blue-900 dark:text-blue-300">{t('settings.email.upsellBanner', 'Need to send bulk Email Marketing?')}</h3>
                      <p className="text-sm text-blue-800 dark:text-blue-400/80 mt-1 mb-4">{t('settings.email.upsellDesc', 'Explore the professional Mailer App in the App Store with bulk templates and detailed statistics.')}</p>
                      <button className="text-sm bg-blue-600 text-white px-4 py-1.5 rounded font-medium hover:bg-blue-700 transition-colors shadow-sm">
                        {t('settings.email.exploreApps', 'Explore App Store')}
                      </button>
                    </div>
                  </div>
                </div>

              </div>
            </div>
          ) : activeTab === 'integrations' ? (
            <div className="max-w-2xl space-y-8 animate-in fade-in duration-300">
              <div>
                <h2 className="text-lg font-medium text-cf-text dark:text-slate-200 mb-1">{t('settings.integrations.cloudflare.title', 'Cloudflare Integration')}</h2>
                <p className="text-sm text-gray-500 dark:text-slate-400 mb-6">{t('settings.integrations.cloudflare.description', 'Configure Cloudflare API credentials to fetch analytics and usage data.')}</p>
                <div className="space-y-4">
                  <FormField label={t('settings.integrations.cloudflare.accountId', 'Cloudflare Account ID')}>
                    <Input 
                      name="cloudflare.accountId"
                      value={settings['cloudflare.accountId'] || ''}
                      onChange={handleInputChange}
                      placeholder="Enter Account ID"
                      className="w-full"
                    />
                  </FormField>
                  <FormField label={t('settings.integrations.cloudflare.apiToken', 'Cloudflare API Token')}>
                    <Input 
                      name="cloudflare.apiToken"
                      type="password"
                      value={settings['cloudflare.apiToken'] || ''}
                      onChange={handleInputChange}
                      placeholder="Enter API Token (needs Analytics Read permissions)"
                      className="w-full"
                    />
                  </FormField>
                </div>
              </div>
            </div>
          ) : activeTab === 'ai' ? (
            <div className="max-w-2xl space-y-8 animate-in fade-in duration-300">
              <div>
                <h2 className="text-lg font-medium text-cf-text dark:text-slate-200 mb-1">{t('settings.ai.title', 'AI Configuration')}</h2>
                <p className="text-sm text-gray-500 dark:text-slate-400 mb-6">{t('settings.ai.description', 'Configure global AI providers such as Cloudflare AI, Gemini, OpenAI, etc. used by apps like Chatbot and Wiki.')}</p>
                
                <div className="space-y-6">
                  <div className="pt-4">
                    <h3 className="text-base font-medium mb-4">Cloudflare AI</h3>
                    <div className="space-y-4">
                      <FormField label={t('settings.ai.cfToken', 'Cloudflare Workers AI Token (Optional)')}>
                        <Input 
                          name="ai.cfToken"
                          type="password"
                          value={settings['ai.cfToken'] || ''}
                          onChange={handleInputChange}
                          placeholder="Leave blank to use the default platform Cloudflare AI binding"
                          className="w-full"
                        />
                      </FormField>
                    </div>
                  </div>

                  <div className="pt-6 border-t border-cf-border dark:border-slate-800">
                    <h3 className="text-base font-medium mb-4">Google Gemini</h3>
                    <div className="space-y-4">
                      <FormField label={t('settings.ai.geminiKey', 'Gemini API Key')}>
                        <Input 
                          name="ai.geminiKey"
                          type="password"
                          value={settings['ai.geminiKey'] || ''}
                          onChange={handleInputChange}
                          placeholder="Enter your Gemini API Key"
                          className="w-full"
                        />
                      </FormField>
                    </div>
                  </div>
                  
                  <div className="pt-6 border-t border-cf-border dark:border-slate-800">
                    <h3 className="text-base font-medium mb-4">OpenAI / Claude (Coming soon)</h3>
                    <p className="text-sm text-muted-foreground">Support for ChatGPT and Anthropic Claude is coming in future updates.</p>
                  </div>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
};

export default SettingsPage;
