import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useBlocker, useLocation, useNavigate } from 'react-router-dom';
import type { Location } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  ArrowLeft,
  ArrowUpRight,
  CircleArrowUp,
  Cloud,
  Gauge,
  Globe,
  KeyRound,
  Palette,
  ScrollText,
  Settings2,
  Shield,
  Sparkles,
  UserRound,
  Users,
  X,
} from 'lucide-react';
import {
  ConfirmDialog,
  SearchInput,
  normalizeTypeahead,
  uiIconProps,
  useDialogBehavior,
} from '@webbios/ui';
import { useAuth } from '../../App';
import { useLifecycle } from '../../contexts/LifecycleContext';
import {
  extractSettingsSection,
  isValidSettingsSection,
  type SettingsSectionId,
} from '../../utils/settings-routing';
import { AccountSection } from './AccountSection';
import { AppearanceSection } from './AppearanceSection';
import { GeneralSection } from './GeneralSection';
import { UpdatesSection } from './UpdatesSection';
import { CloudflareSection } from './CloudflareSection';
import { AiSettingsSection } from './AiSettingsSection';
import { AiUsageSection } from './AiUsageSection';
import { SettingsNoPermissionState } from './SettingsRow';

interface SectionDef {
  id: SettingsSectionId;
  group: 'personal' | 'system' | 'ai';
  label: string;
  icon: ReactNode;
  visible: boolean;
  keywords: Array<{ rowId: string; title: string; subtitle: string }>;
}

interface ExternalLinkDef {
  id: string;
  label: string;
  path: string;
  icon: ReactNode;
  visible: boolean;
}

export interface SettingsDialogProps {
  backgroundLocation: Location;
}

export function SettingsDialog({ backgroundLocation }: SettingsDialogProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const { user, permissions } = useAuth();
  const { availableUpdateCount } = useLifecycle();

  const routeSection = extractSettingsSection(location.pathname);

  const hasPerm = useCallback(
    (perm: string): boolean => {
      if (user?.role === 'owner' || permissions.includes('*')) return true;
      return permissions.includes(perm);
    },
    [user?.role, permissions]
  );

  const canViewGeneral = hasPerm('settings:view');
  const canViewUpdates = hasPerm('settings:view');
  const canViewUsers = hasPerm('users:view');
  const canViewRoles = hasPerm('roles:view');
  const canViewApiKeys = hasPerm('api_keys:view');
  const canViewDomains = hasPerm('settings:view');
  const canViewThemes = hasPerm('apps:view');
  const canViewAudit = hasPerm('audit:view');
  const canViewAi = user?.role === 'owner';

  const [isSmallScreen, setIsSmallScreen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 760 : false
  );
  const [mobileShowList, setMobileShowList] = useState<boolean>(() => !routeSection);
  const [searchQuery, setSearchQuery] = useState('');
  const [highlightedRow, setHighlightedRow] = useState<string | null>(null);
  const [isDirty, setIsDirty] = useState(false);
  const [pendingMobileBack, setPendingMobileBack] = useState(false);
  const [discardEpoch, setDiscardEpoch] = useState(0);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const paneRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const onResize = () => setIsSmallScreen(window.innerWidth <= 760);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // A12: Redirect unknown /settings/<bogus> or bare /settings on desktop to /settings/account
  useEffect(() => {
    if (routeSection && !isValidSettingsSection(routeSection)) {
      navigate('/settings/account', { replace: true, state: { backgroundLocation } });
      return;
    }
    if (!routeSection && !isSmallScreen) {
      navigate('/settings/account', { replace: true, state: { backgroundLocation } });
    }
  }, [routeSection, isSmallScreen, navigate, backgroundLocation]);

  useEffect(() => {
    if (routeSection && isValidSettingsSection(routeSection)) {
      setMobileShowList(false);
    }
  }, [routeSection]);

  const activeSection: SettingsSectionId = isValidSettingsSection(routeSection)
    ? routeSection
    : 'account';

  // A2: Unified navigation blocker intercepts Back, Forward, section switch, Close, Esc, overlay click & external links
  const blocker = useBlocker(isDirty);

  // Warn on browser reload / tab close when dirty
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);

  const returnTo = useMemo(() => {
    const p = backgroundLocation?.pathname || '/';
    const s = backgroundLocation?.search || '';
    const h = backgroundLocation?.hash || '';
    return `${p}${s}${h}` || '/';
  }, [backgroundLocation]);

  const handleClose = useCallback(() => {
    navigate(returnTo);
  }, [navigate, returnTo]);

  // A7 & A8: Register on shared dialog stack for top-only Escape, Tab/Shift+Tab focus trap, and focus restoration
  useDialogBehavior({
    isOpen: true,
    containerRef: dialogRef,
    onEscape: handleClose,
  });

  const sections: SectionDef[] = useMemo(
    () => [
      {
        id: 'account',
        group: 'personal',
        label: t('settingsModal.sections.account', 'Account'),
        icon: <UserRound className="flex-none" {...uiIconProps('menu')} />,
        visible: true,
        keywords: [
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
        icon: <Palette className="flex-none" {...uiIconProps('menu')} />,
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
        icon: <Settings2 className="flex-none" {...uiIconProps('menu')} />,
        visible: canViewGeneral,
        keywords: [
          { rowId: 'siteName', title: t('settings.general.siteName', 'Business name'), subtitle: t('settingsModal.sections.general', 'General') },
          { rowId: 'logo', title: t('settings.general.logo', 'Logo'), subtitle: t('settingsModal.sections.general', 'General') },
          { rowId: 'favicon', title: t('settings.general.favicon', 'Favicon'), subtitle: t('settingsModal.sections.general', 'General') },
          { rowId: 'instanceLanguage', title: t('settingsModal.general.instanceLanguage', 'Instance language'), subtitle: t('settingsModal.sections.general', 'General') },
          { rowId: 'maintenance', title: t('settings.general.maintenance', 'Maintenance mode'), subtitle: t('settingsModal.sections.general', 'General') },
        ],
      },
      {
        id: 'updates',
        group: 'system',
        label: t('settingsModal.sections.updates', 'Updates'),
        icon: <CircleArrowUp className="flex-none" {...uiIconProps('menu')} />,
        visible: canViewUpdates,
        keywords: [
          { rowId: 'updates', title: t('settingsModal.sections.updates', 'Updates'), subtitle: t('settingsModal.sections.updates', 'Updates') },
          { rowId: 'history', title: t('settingsModal.updates.history', 'Update history'), subtitle: t('settingsModal.sections.updates', 'Updates') },
        ],
      },
      {
        id: 'cloudflare',
        group: 'system',
        label: t('cloudflareSection.title', 'Cloudflare connection'),
        icon: <Cloud className="flex-none" {...uiIconProps('menu')} />,
        visible: canViewGeneral,
        keywords: [
          { rowId: 'cloudflareStatus', title: t('cloudflareSection.statusTitle', 'Connection status'), subtitle: t('cloudflareSection.title', 'Cloudflare connection') },
          { rowId: 'cloudflareAccount', title: t('cloudflareSection.accountTitle', 'Connected account'), subtitle: t('cloudflareSection.title', 'Cloudflare connection') },
        ],
      },
      {
        id: 'ai',
        group: 'ai',
        label: t('settingsModal.sections.ai', 'AI settings'),
        icon: <Sparkles className="flex-none" {...uiIconProps('menu')} />,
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
        icon: <Gauge className="flex-none" {...uiIconProps('menu')} />,
        visible: canViewAi,
        keywords: [
          { rowId: 'neurons', title: t('workspace.usage.neuronsUsed', 'Estimated Neurons used'), subtitle: t('settingsModal.sections.aiUsage', 'AI usage') },
          { rowId: 'requests', title: t('workspace.usage.requests', 'Requests today'), subtitle: t('settingsModal.sections.aiUsage', 'AI usage') },
        ],
      },
    ],
    [canViewAi, canViewGeneral, canViewUpdates, t]
  );

  // A3: External admin page links shown in Settings nav (same style as Audit log) and Settings search
  const externalLinks: ExternalLinkDef[] = useMemo(
    () => [
      {
        id: 'users',
        label: t('settingsModal.links.users', 'Users'),
        path: '/users',
        icon: <Users className="flex-none" {...uiIconProps('small')} />,
        visible: canViewUsers,
      },
      {
        id: 'roles',
        label: t('settingsModal.links.roles', 'Roles & permissions'),
        path: '/system/roles',
        icon: <Shield className="flex-none" {...uiIconProps('small')} />,
        visible: canViewRoles,
      },
      {
        id: 'api-keys',
        label: t('settingsModal.links.apiKeys', 'API Keys'),
        path: '/api-keys',
        icon: <KeyRound className="flex-none" {...uiIconProps('small')} />,
        visible: canViewApiKeys,
      },
      {
        id: 'domains',
        label: t('settingsModal.links.domains', 'Domains'),
        path: '/settings/domains',
        icon: <Globe className="flex-none" {...uiIconProps('small')} />,
        visible: canViewDomains,
      },
      {
        id: 'themes',
        label: t('settingsModal.links.themes', 'Website themes'),
        path: '/themes',
        icon: <Palette className="flex-none" {...uiIconProps('small')} />,
        visible: canViewThemes,
      },
      {
        id: 'audit',
        label: t('settingsModal.auditLog', 'Audit log'),
        path: '/audit',
        icon: <ScrollText className="flex-none" {...uiIconProps('small')} />,
        visible: canViewAudit,
      },
    ],
    [canViewApiKeys, canViewAudit, canViewDomains, canViewRoles, canViewThemes, canViewUsers, t]
  );

  const visibleExternalLinks = useMemo(
    () => externalLinks.filter((l) => l.visible),
    [externalLinks]
  );

  const selectSection = (secId: SettingsSectionId, hitRow?: string) => {
    if (secId === activeSection && !mobileShowList) {
      if (hitRow) setHighlightedRow(hitRow);
      return;
    }
    setHighlightedRow(hitRow || null);
    setMobileShowList(false);
    navigate(`/settings/${secId}`, { state: { backgroundLocation } });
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
    const results: Array<{
      key: string;
      icon: ReactNode;
      title: string;
      subtitle: string;
      onSelect: () => void;
    }> = [];

    for (const sec of visibleSections) {
      if (normalizeTypeahead(sec.label).includes(q)) {
        results.push({
          key: `sec-${sec.id}`,
          icon: sec.icon,
          title: sec.label,
          subtitle: t('settingsModal.title', 'Settings'),
          onSelect: () => selectSection(sec.id),
        });
      }
      for (const kw of sec.keywords) {
        if (normalizeTypeahead(`${kw.title} ${kw.subtitle}`).includes(q)) {
          results.push({
            key: `kw-${sec.id}-${kw.rowId}`,
            icon: sec.icon,
            title: kw.title,
            subtitle: kw.subtitle,
            onSelect: () => selectSection(sec.id, kw.rowId),
          });
        }
      }
    }

    for (const ext of visibleExternalLinks) {
      if (normalizeTypeahead(ext.label).includes(q)) {
        results.push({
          key: `ext-${ext.id}`,
          icon: ext.icon,
          title: ext.label,
          subtitle: t('settingsModal.title', 'Settings'),
          onSelect: () => navigate(ext.path),
        });
      }
    }

    return results.slice(0, 14);
  }, [searchQuery, visibleSections, visibleExternalLinks, t, navigate]);

  const activeDef = sections.find((s) => s.id === activeSection);
  const inMobileDetail = isSmallScreen && !mobileShowList;

  const renderSectionContent = () => {
    // C1: Do not keep hidden mobile detail forms mounted when showing the section list
    if (isSmallScreen && mobileShowList) {
      return null;
    }
    if (activeSection === 'account') {
      return <AccountSection key={`account-${discardEpoch}`} onDirtyChange={setIsDirty} highlightedRow={highlightedRow} />;
    }
    if (activeSection === 'appearance') {
      return <AppearanceSection highlightedRow={highlightedRow} />;
    }
    if (activeSection === 'general') {
      return canViewGeneral ? (
        <GeneralSection key={`general-${discardEpoch}`} onDirtyChange={setIsDirty} highlightedRow={highlightedRow} />
      ) : (
        <SettingsNoPermissionState />
      );
    }
    if (activeSection === 'updates') {
      return canViewUpdates ? (
        <UpdatesSection highlightedRow={highlightedRow} />
      ) : (
        <SettingsNoPermissionState />
      );
    }
    if (activeSection === 'cloudflare') {
      return canViewGeneral ? (
        <CloudflareSection highlightedRow={highlightedRow} />
      ) : (
        <SettingsNoPermissionState />
      );
    }
    if (activeSection === 'ai') {
      return <AiSettingsSection key={`ai-${discardEpoch}`} onDirtyChange={setIsDirty} highlightedRow={highlightedRow} />;
    }
    if (activeSection === 'ai-usage') {
      return <AiUsageSection highlightedRow={highlightedRow} />;
    }
    return null;
  };

  const isConfirmOpen = blocker.state === 'blocked' || pendingMobileBack;

  const handleConfirmDiscard = () => {
    setIsDirty(false);
    setDiscardEpoch((n) => n + 1);
    if (pendingMobileBack) {
      setPendingMobileBack(false);
      setMobileShowList(true);
    }
    if (blocker.state === 'blocked') {
      blocker.proceed();
    }
  };

  const handleKeepEditing = () => {
    setPendingMobileBack(false);
    if (blocker.state === 'blocked') {
      blocker.reset();
    }
  };

  return (
    <div
      className="fixed inset-0 z-[90] bg-black/40 flex items-center justify-center max-[760px]:p-0 p-6"
      onClick={handleClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="w-[min(1024px,calc(100vw-48px))] h-[min(640px,calc(100dvh-56px))] max-[760px]:w-screen max-[760px]:h-[100dvh] max-[760px]:rounded-none rounded-[16px] bg-[var(--ws-bg)] text-[var(--ws-ink)] shadow-[var(--ws-shadow-modal)] flex flex-col overflow-hidden outline-none"
      >
        {/* Header */}
        <div className="flex items-center gap-2 px-4 pr-2.5 py-[7px] border-b border-[var(--ws-line)] flex-none">
          {inMobileDetail && (
            <button
              type="button"
              onClick={() => {
                if (isDirty) {
                  setPendingMobileBack(true);
                } else {
                  setMobileShowList(true);
                }
              }}
              aria-label={t('settingsModal.backToList', 'Back to settings list')}
              className="w-[28px] h-[28px] ws-touch-icon rounded-[8px] flex items-center justify-center text-[var(--ws-ink)] hover:bg-[var(--ws-selected)]"
            >
              <ArrowLeft {...uiIconProps('menu')} />
            </button>
          )}
          <h2 id="settings-modal-title" className="flex-1 text-[15px] font-semibold tracking-normal truncate">
            {inMobileDetail && activeDef ? activeDef.label : t('settingsModal.title', 'Settings')}
          </h2>
          <button
            type="button"
            onClick={handleClose}
            aria-label={t('settingsModal.close', 'Close settings')}
            className="w-[28px] h-[28px] ws-touch-icon rounded-[8px] flex items-center justify-center text-[var(--ws-ink)] hover:bg-[var(--ws-selected)]"
          >
            <X {...uiIconProps('menu')} />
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
                    searchHits.map((hit) => (
                      <button
                        key={hit.key}
                        type="button"
                        onClick={hit.onSelect}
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
                          className={`w-full min-h-[32px] ws-touch-target px-2 py-[5px] mb-[1px] rounded-[8px] flex items-center gap-3 text-left text-[14px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors ${
                            active ? 'bg-[var(--ws-selected)]' : ''
                          }`}
                        >
                          {sec.icon}
                          <span className="flex-1 truncate">{sec.label}</span>
                          {sec.id === 'updates' && availableUpdateCount > 0 && (
                            <span
                              role="img"
                              aria-label={t('settingsModal.updates.availableDot', 'New updates available')}
                              data-testid="settings-nav-updates-dot"
                              className="w-[7px] h-[7px] rounded-full bg-[var(--ws-brand)] flex-none"
                            />
                          )}
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>

            {visibleExternalLinks.length > 0 && (
              <div className="border-t border-[var(--ws-line)] px-4 py-2 space-y-0.5">
                {visibleExternalLinks.map((ext) => (
                  <button
                    key={ext.id}
                    type="button"
                    onClick={() => navigate(ext.path)}
                    className="w-full min-h-[32px] ws-touch-target px-2 py-1 rounded-[8px] flex items-center justify-between gap-2 text-left text-[14px] text-[var(--ws-muted)] hover:text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors"
                  >
                    <span className="truncate">{ext.label}</span>
                    <ArrowUpRight className="flex-none" {...uiIconProps('small')} />
                  </button>
                ))}
              </div>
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
        isOpen={isConfirmOpen}
        onClose={handleKeepEditing}
        onConfirm={handleConfirmDiscard}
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
