import { useContext, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button, SegmentedControl, useTheme, useToast } from '@webbios/ui';
import type { Theme } from '@webbios/ui';
import { PublicSettingsContext } from '../../App';
import { useWorkspace } from '../../contexts/WorkspaceContext';
import { getSavedUserLanguage, setSavedUserLanguage } from '../../i18n';
import { decodeSettingValue, resolveEffectiveLanguage } from '../../utils/settings-codec';
import { SettingsHeader, SettingsRow } from './SettingsRow';

interface AppearanceSectionProps {
  highlightedRow?: string | null;
}

export function AppearanceSection({ highlightedRow }: AppearanceSectionProps) {
  const { t, i18n } = useTranslation();
  const { theme, setTheme } = useTheme();
  const { showToast } = useToast();
  const { guardNavigationAction } = useWorkspace();
  const publicSettings = useContext(PublicSettingsContext);
  const [userLang, setUserLang] = useState<string | null>(() => getSavedUserLanguage());

  const instanceLang = String(decodeSettingValue(publicSettings?.['site.language']) || '') || null;
  const effectiveLang = resolveEffectiveLanguage(userLang, instanceLang);

  const handleThemeChange = (nextTheme: Theme) => {
    setTheme(nextTheme);
    showToast('success', t('settingsModal.appearance.themeSaved', 'Theme updated'));
  };

  const handleLanguageChange = (nextLang: string) => {
    if (nextLang === effectiveLang && userLang === nextLang) return;
    guardNavigationAction(
      t(
        'workspace.handoff.unsavedLanguage',
        'You have unsaved edits in the open application pane. Changing the language will reload the application and discard them.'
      ),
      () => {
        setSavedUserLanguage(nextLang);
        setUserLang(nextLang);
        void i18n.changeLanguage(nextLang);
        showToast('success', t('settingsModal.appearance.languageSaved', 'Language updated'));
      }
    );
  };

  const handleResetLanguage = () => {
    guardNavigationAction(
      t(
        'workspace.handoff.unsavedLanguage',
        'You have unsaved edits in the open application pane. Changing the language will reload the application and discard them.'
      ),
      () => {
        setSavedUserLanguage(null);
        setUserLang(null);
        const fallback = resolveEffectiveLanguage(null, instanceLang);
        void i18n.changeLanguage(fallback);
        showToast('success', t('settingsModal.appearance.languageReset', 'Using instance language'));
      }
    );
  };

  return (
    <div>
      <SettingsHeader
        title={t('settingsModal.sections.appearance', 'Appearance')}
        description={t(
          'settingsModal.appearance.description',
          'Theme and language. Applies only to your account on this browser.'
        )}
      />

      <SettingsRow
        title={t('settingsModal.appearance.theme', 'Color mode')}
        highlighted={highlightedRow === 'theme'}
        control={
          <SegmentedControl<Theme>
            ariaLabel={t('settingsModal.appearance.theme', 'Color mode')}
            value={theme}
            onChange={handleThemeChange}
            options={[
              { value: 'system', label: t('settingsModal.appearance.themeSystem', 'System') },
              { value: 'light', label: t('settingsModal.appearance.themeLight', 'Light') },
              { value: 'dark', label: t('settingsModal.appearance.themeDark', 'Dark') },
            ]}
          />
        }
      />

      <SettingsRow
        title={t('settingsModal.appearance.language', 'Language')}
        description={
          userLang
            ? t(
                'settingsModal.appearance.languageOverrideNote',
                'Overrides the instance language for your account.'
              )
            : t(
                'settingsModal.appearance.languageDefaultNote',
                'Following instance language (fallback: English).'
              )
        }
        highlighted={highlightedRow === 'language'}
        control={
          <div className="flex items-center gap-2 flex-wrap justify-end">
            <SegmentedControl<string>
              ariaLabel={t('settingsModal.appearance.language', 'Language')}
              value={effectiveLang === 'vi' ? 'vi' : 'en'}
              onChange={handleLanguageChange}
              options={[
                { value: 'vi', label: 'Tiếng Việt' },
                { value: 'en', label: 'English' },
              ]}
            />
            {userLang && (
              <Button variant="ghost" size="sm" onClick={handleResetLanguage}>
                {t('settingsModal.appearance.useInstanceDefault', 'Use default')}
              </Button>
            )}
          </div>
        }
      />
    </div>
  );
}
