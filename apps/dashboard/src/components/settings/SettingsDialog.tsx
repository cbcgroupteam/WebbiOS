import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  Activity,
  ArrowLeft,
  ArrowUpRight,
  Palette,
  SlidersHorizontal,
  Sparkles,
  User,
  X,
} from 'lucide-react';
import { ConfirmDialog, SearchInput, hasOpenPopover, normalizeTypeahead } from '@webbios/ui';
import { useAuth } from '../../App';
import { AccountSection } from './AccountSection';
import { AppearanceSection } from './AppearanceSection';
import { GeneralSection } from './GeneralSection';
import { AiSettingsSection } from './AiSettingsSection';
import { AiUsageSection } from './AiUsageSection';
import { SettingsNoPermissionState } from './SettingsRow';

export type SettingsSectionId = 'account' | 'appearance' | 'general' | 'ai' | 'ai-usage';

interface SectionDef {
  id: SettingsSectionId;
  group: 'personal' | 'system' | 'ai';
  label: string;
  icon: ReactNode;
  visible: boolean;
  keywords: Array<{ rowId: string; title: string; subtitle: string }>;
}

export function SettingsDialog() {
  const { section: routeSection } = useParams<{ section?: string }>();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { user, permissions } = useAuth();

  const hasPerm = useCallback(
    (perm: string): boolean => {
      if (user?.role === 'owner' || permissions.includes('*')) return true;
      return permissions.includes(perm);
    },
    [user?.role, permissions]
  );

  const canViewGeneral = hasPerm('settings:view');
  const canViewAudit = hasPerm('audit:view');
  const canViewAi = user?.role === 'owner';

  const [isSmallScreen, setIsSmallScreen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 760 : false
  );
  const [mobileShowList, setMobileShowList] = useState<boolean>(() => !routeSection);
  const [searchQuery, setSearchQuery] = useState('');
  const [highlightedRow, setHighlightedRow] = useState<string | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);
  const paneRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const onResize = () => setIsSmallScreen(window.innerWidth <= 760);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const sections: SectionDef[] = useMemo(
    () => [
      {
        id: 'account',
        group: 'personal',
        label: t('settingsModal.sections.account', 'Account'),
        icon: <User className="w-[18px] h-[18px] flex-none" strokeWidth={1.75} />,
        visible: true,
        keywords: [
          { rowId: 'photo', title: t('settingsModal.account.photo', 'Photo'), subtitle: t('settingsModal.sections.account', 'Account') },
          { rowId: 'firstName', title: t('account.profile.firstName', 'First name'), subtitle: t('settingsModal.sections.account', 'Account') },
          { rowId: 'lastName', title: t('account.profile.lastName', 'Last name'), subtitle: t('settingsModal.sections.account', 'Account') },
          { rowId: 'email', title: t('settingsModal.account.email', 'Sign-in email'), subtitle: t('settingsModal.sections.account', 'Account') },
          { rowId: 'password', title: t('settingsModal.account.password', 'Password'), subtitle: t('settingsModal.sections.account', 'Account') },
        ],
      },
      {
        id: 'appearance',
        group: 'personal',
        label: t('settingsModal.sections.appearance', 'Appearance'),
        icon: <Palette className="w-[18px] h-[18px] flex-none" strokeWidth={1.75} />,
        visible: true,
        keywords: [
          { rowId: 'theme', title: t('settingsModal.appearance.theme', 'Color mode'), subtitle: t('settingsModal.sections.appearance', 'Appearance') },
          { rowId: 'language', title: t('settingsModal.appearance.language', 'Language'), subtitle: t('settingsModal.sections.appearance', 'Appearance') },
        ],
      },
      {
        id: 'general',
        group: 'system',
        label: t('settingsModal.sections.general', 'General'),
        icon: <SlidersHorizontal className="w-[18px] h-[18px] flex-none" strokeWidth={1.75} />,
        visible: canViewGeneral,
        keywords: [
          { rowId: 'siteName', title: t('settings.general.siteName', 'Business name'), subtitle: t('settingsModal.sections.general', 'General') },
          { rowId: 'sitePhone', title: t('settings.general.sitePhone', 'Contact phone'), subtitle: t('settingsModal.sections.general', 'General') },
          { rowId: 'logo', title: t('settings.general.logo', 'Logo'), subtitle: t('settingsModal.sections.general', 'General') },
          { rowId: 'favicon', title: t('settings.general.favicon', 'Favicon'), subtitle: t('settingsModal.sections.general', 'General') },
          { rowId: 'instanceLanguage', title: t('settingsModal.general.instanceLanguage', 'Instance language'), subtitle: t('settingsModal.sections.general', 'General') },
          { rowId: 'maintenance', title: t('settings.general.maintenance', 'Maintenance mode'), subtitle: t('settingsModal.sections.general', 'General') },
        ],
      },
      {
        id: 'ai',
        group: 'ai',
        label: t('settingsModal.sections.ai', 'AI settings'),
        icon: <Sparkles className="w-[18px] h-[18px] flex-none" strokeWidth={1.75} />,
        visible: canViewAi,
        keywords: [
          { rowId: 'defaultModel', title: t('workspace.settings.defaultModel', 'Default model'), subtitle: t('settingsModal.sections.ai', 'AI settings') },
          { rowId: 'dailyCap', title: t('workspace.settings.dailyCap', 'Local daily Neuron cap'), subtitle: t('settingsModal.sections.ai', 'AI settings') },
          { rowId: 'maxOut', title: t('workspace.settings.maxOutput', 'Max output tokens'), subtitle: t('settingsModal.sections.ai', 'AI settings') },
        ],
      },
      {
        id: 'ai-usage',
        group: 'ai',
        label: t('settingsModal.sections.aiUsage', 'AI usage'),
        icon: <Activity className="w-[18px] h-[18px] flex-none" strokeWidth={1.75} />,
        visible: canViewAi,
        keywords: [
          { rowId: 'neurons', title: t('workspace.usage.neuronsUsed', 'Estimated Neurons used'), subtitle: t('settingsModal.sections.aiUsage', 'AI usage') },
          { rowId: 'requests', title: t('workspace.usage.requests', 'Requests today'), subtitle: t('settingsModal.sections.aiUsage', 'AI usage') },
        ],
      },
    ],
    [canViewAi, canViewGeneral, t]
  );

  const validSectionIds = new Set<SettingsSectionId>(['account', 'appearance', 'general', 'ai', 'ai-usage']);
  const activeSection: SettingsSectionId =
    routeSection && validSectionIds.has(routeSection as SettingsSectionId)
      ? (routeSection as SettingsSectionId)
      : 'account';

  // Redirect bare /settings to /settings/account on desktop (keeps mobile list option)
  useEffect(() => {
    if (!routeSection && !isSmallScreen) {
      navigate('/settings/account', { replace: true });
    }
  }, [routeSection, isSmallScreen, navigate]);

  useEffect(() => {
    if (routeSection) {
      setMobileShowList(false);
    }
  }, [routeSection]);

  // Warn on browser reload/close if unsaved text edits exist
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);

  const guardDirty = useCallback(
    (action: () => void) => {
      if (isDirty) {
        setPendingAction(() => action);
        return;
      }
      action();
    },
    [isDirty]
  );

  const handleClose = useCallback(() => {
    guardDirty(() => {
      setIsDirty(false);
      navigate('/');
    });
  }, [guardDirty, navigate]);

  // Esc closes Settings dialog only if no nested menu/select or ConfirmDialog is open
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !hasOpenPopover() && !pendingAction) {
        e.preventDefault();
        handleClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleClose, pendingAction]);

  const selectSection = (secId: SettingsSectionId, hitRow?: string) => {
    if (secId === activeSection && !mobileShowList) {
      if (hitRow) setHighlightedRow(hitRow);
      return;
    }
    guardDirty(() => {
      setIsDirty(false);
      setHighlightedRow(hitRow || null);
      setMobileShowList(false);
      navigate(`/settings/${secId}`);
      window.requestAnimationFrame(() => paneRef.current?.focus());
    });
  };

  const visibleSections = sections.filter((s) => s.visible);
  const groupedSections = useMemo(() => {
    const groups: Array<SectionDef[]> = [];
    for (const g of ['personal', 'system', 'ai'] as const) {
      const items = visibleSections.filter((s) => s.group === g);
      if (items.length > 0) groups.push(items);
    }
    return groups;
  }, [visibleSections]);

  const searchHits = useMemo(() => {
    const q = normalizeTypeahead(searchQuery);
    if (!q) return [];
    const results: Array<{ sectionId: SettingsSectionId; icon: ReactNode; title: string; subtitle: string; rowId?: string }> = [];
    for (const sec of visibleSections) {
      if (normalizeTypeahead(sec.label).includes(q)) {
        results.push({ sectionId: sec.id, icon: sec.icon, title: sec.label, subtitle: t('settingsModal.title', 'Settings') });
      }
      for (const kw of sec.keywords) {
        if (normalizeTypeahead(`${kw.title} ${kw.subtitle}`).includes(q)) {
          results.push({
            sectionId: sec.id,
            icon: sec.icon,
            title: kw.title,
            subtitle: kw.subtitle,
            rowId: kw.rowId,
          });
        }
      }
    }
    return results.slice(0, 14);
  }, [searchQuery, visibleSections, t]);

  const activeDef = sections.find((s) => s.id === activeSection);
  const inMobileDetail = isSmallScreen && !mobileShowList;

  const renderSectionContent = () => {
    if (activeSection === 'account') {
      return <AccountSection onDirtyChange={setIsDirty} highlightedRow={highlightedRow} />;
    }
    if (activeSection === 'appearance') {
      return <AppearanceSection highlightedRow={highlightedRow} />;
    }
    if (activeSection === 'general') {
      return canViewGeneral ? (
        <GeneralSection onDirtyChange={setIsDirty} highlightedRow={highlightedRow} />
      ) : (
        <SettingsNoPermissionState />
      );
    }
    if (activeSection === 'ai') {
      return <AiSettingsSection onDirtyChange={setIsDirty} highlightedRow={highlightedRow} />;
    }
    if (activeSection === 'ai-usage') {
      return <AiUsageSection highlightedRow={highlightedRow} />;
    }
    return null;
  };

  return (
    <div
      className="fixed inset-0 z-[90] bg-black/40 flex items-center justify-center max-[760px]:p-0 p-6"
      onClick={handleClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        onClick={(e) => e.stopPropagation()}
        className="w-[min(1024px,calc(100vw-48px))] h-[min(640px,calc(100dvh-56px))] max-[760px]:w-screen max-[760px]:h-[100dvh] max-[760px]:rounded-none rounded-[16px] bg-[var(--ws-bg)] text-[var(--ws-ink)] shadow-[var(--ws-shadow-modal)] flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center gap-2 px-4 pr-2.5 py-[7px] border-b border-[var(--ws-line)] flex-none">
          {inMobileDetail && (
            <button
              type="button"
              onClick={() =>
                guardDirty(() => {
                  setIsDirty(false);
                  setMobileShowList(true);
                })
              }
              aria-label={t('settingsModal.backToList', 'Back to settings list')}
              className="w-[30px] h-[30px] ws-touch-icon rounded-[8px] flex items-center justify-center text-[var(--ws-ink)] hover:bg-[var(--ws-selected)]"
            >
              <ArrowLeft className="w-[18px] h-[18px]" strokeWidth={1.75} />
            </button>
          )}
          <h2 id="settings-modal-title" className="flex-1 text-[16px] font-semibold tracking-[-0.005em] truncate">
            {inMobileDetail && activeDef ? activeDef.label : t('settingsModal.title', 'Settings')}
          </h2>
          <button
            type="button"
            onClick={handleClose}
            aria-label={t('settingsModal.close', 'Close settings')}
            className="w-[30px] h-[30px] ws-touch-icon rounded-[8px] flex items-center justify-center text-[var(--ws-ink)] hover:bg-[var(--ws-selected)]"
          >
            <X className="w-[18px] h-[18px]" strokeWidth={1.75} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 flex min-h-0">
          {/* Left Navigation Column (220px desktop, full width on mobile list) */}
          <nav
            aria-label={t('settingsModal.navLabel', 'Settings sections')}
            className={`w-[220px] flex-none border-r border-[var(--ws-line)] flex flex-col max-[760px]:w-full max-[760px]:border-r-0 ${
              inMobileDetail ? 'hidden' : 'flex'
            }`}
          >
            <div className="px-4 pt-4 pb-2.5">
              <SearchInput
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('settingsModal.searchPlaceholder', 'Search settings')}
                aria-label={t('settingsModal.searchPlaceholder', 'Search settings')}
              />
            </div>

            <div className="flex-1 overflow-y-auto px-4 pb-2.5">
              {searchQuery.trim() ? (
                <div>
                  <p className="text-[13px] text-[var(--ws-muted)] px-2 pb-1.5">
                    {t('settingsModal.searchCount', {
                      count: searchHits.length,
                      defaultValue: `${searchHits.length} results`,
                    })}
                  </p>
                  {searchHits.length === 0 ? (
                    <p className="text-[14px] text-[var(--ws-muted)] px-2">
                      {t('settingsModal.searchEmpty', 'Try a shorter keyword, such as "password".')}
                    </p>
                  ) : (
                    searchHits.map((hit, idx) => (
                      <button
                        key={`${hit.sectionId}-${hit.rowId || idx}`}
                        type="button"
                        onClick={() => selectSection(hit.sectionId, hit.rowId)}
                        className="w-full min-h-[32px] ws-touch-target px-2 py-1.5 mb-[2px] rounded-[8px] flex items-start gap-3 text-left text-[14px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]"
                      >
                        <span className="mt-0.5">{hit.icon}</span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{hit.title}</span>
                          <span className="block text-[13px] text-[var(--ws-muted)] truncate">
                            {hit.subtitle}
                          </span>
                        </span>
                      </button>
                    ))
                  )}
                </div>
              ) : (
                groupedSections.map((group, gIdx) => (
                  <div key={gIdx}>
                    {gIdx > 0 && (
                      <hr className="my-[11px] mx-[10px] border-0 border-t border-[var(--ws-line)]" />
                    )}
                    {group.map((sec) => {
                      const active = sec.id === activeSection && !mobileShowList;
                      return (
                        <button
                          key={sec.id}
                          type="button"
                          aria-current={active ? 'true' : undefined}
                          onClick={() => selectSection(sec.id)}
                          className={`w-full min-h-[32px] ws-touch-target px-2 py-[5px] mb-[2px] rounded-[8px] flex items-center gap-3 text-left text-[14px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors ${
                            active ? 'bg-[var(--ws-selected)]' : ''
                          }`}
                        >
                          {sec.icon}
                          <span className="flex-1 truncate">{sec.label}</span>
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>

            {canViewAudit && (
              <button
                type="button"
                onClick={() =>
                  guardDirty(() => {
                    setIsDirty(false);
                    navigate('/audit');
                  })
                }
                className="flex items-center justify-between px-6 py-3 border-t border-[var(--ws-line)] text-[14px] text-[var(--ws-muted)] hover:text-[var(--ws-ink)] transition-colors ws-touch-target"
              >
                <span>{t('settingsModal.auditLog', 'Audit log')}</span>
                <ArrowUpRight className="w-[17px] h-[17px]" strokeWidth={1.75} />
              </button>
            )}
          </nav>

          {/* Right Content Pane */}
          <section
            ref={paneRef}
            tabIndex={-1}
            className={`flex-1 overflow-y-auto px-6 pt-5 pb-9 max-[760px]:px-4 max-[760px]:pt-4 outline-none ${
              isSmallScreen && mobileShowList ? 'hidden' : 'block'
            }`}
          >
            {renderSectionContent()}
          </section>
        </div>
      </div>

      {/* Unsaved Text Confirmation Dialog */}
      <ConfirmDialog
        isOpen={Boolean(pendingAction)}
        onClose={() => setPendingAction(null)}
        onConfirm={() => {
          const fn = pendingAction;
          setPendingAction(null);
          setIsDirty(false);
          fn?.();
        }}
        title={t('settingsModal.unsavedConfirmTitle', 'Discard unsaved changes?')}
        description={t(
          'settingsModal.unsavedConfirmDesc',
          'The text you entered has not been saved and will be lost.'
        )}
        confirmText={t('settingsModal.discardChanges', 'Discard changes')}
        cancelText={t('settingsModal.keepEditing', 'Keep editing')}
        variant="danger"
      />
    </div>
  );
}
