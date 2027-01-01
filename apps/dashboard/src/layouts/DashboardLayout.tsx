import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Check,
  ChevronDown,
  CircleArrowUp,
  HelpCircle,
  Home,
  Images,
  LayoutGrid,
  Link2,
  LogOut,
  Menu as MenuIcon,
  MessageCirclePlus,
  MoreHorizontal,
  Palette,
  PanelLeft,
  Pencil,
  Pin,
  PinOff,
  Search,
  Settings,
  ShoppingBag,
  Trash2,
} from 'lucide-react';
import {
  ConfirmDialog,
  Dialog,
  Menu,
  MenuItem,
  MenuSeparator,
  SearchInput,
  normalizeTypeahead,
  uiIconProps,
  useToast, UI_ICON_STROKE } from '@webbios/ui';
import { PublicSettingsContext, useAuth } from '../App';
import { useLifecycle } from '../contexts/LifecycleContext';
import { useTimeline } from '../contexts/TimelineContext';
import { useWorkspace } from '../contexts/WorkspaceContext';
import type { AiConversation } from '../services/aiWorkspaceService';
import { webbios, resolveApiUrl } from '../api';
import { SupportDrawer } from '../components/SupportDrawer';
import { DomainModeBanner } from '../components/DomainModeBanner';
import { LifecycleActivityBar } from '../components/lifecycle/LifecycleActivityBar';
import { buildSafeSupportUrl, resolveSafeMediaUrl } from '../utils/security';
import { decodeSettingValue } from '../utils/settings-codec';
import { isSettingsDialogPath } from '../utils/settings-routing';

interface LayoutProps {
  children: ReactNode;
  backgroundPathname?: string;
}

export const DashboardLayout = ({ children, backgroundPathname }: LayoutProps) => {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { user, permissions, logout } = useAuth();
  const { availableUpdateCount, appChangeToken } = useLifecycle();
  const { showToast } = useToast();
  const publicSettings = useContext(PublicSettingsContext);
  const {
    needsYouCount,
    staffPeople,
    feedApps,
    sidebarFilter,
    togglePersonFilter,
    toggleAppFilter,
    clearSidebarFilter,
  } = useTimeline();
  const {
    capabilities,
    conversations,
    activeConversation,
    refreshCapabilitiesOnly,
    startNewChat,
    selectConversation,
    renameConversation,
    deleteConversation,
    guardNavigationAction,
  } = useWorkspace();

  const [isMini, setIsMini] = useState<boolean>(() => {
    try {
      return localStorage.getItem('webbios_sidebar_collapsed') === 'true';
    } catch {
      return false;
    }
  });
  const [isMobileOpen, setIsMobileOpen] = useState(false);
  const [isSmallScreen, setIsSmallScreen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 760 : false
  );
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [isSupportOpen, setIsSupportOpen] = useState(false);
  const [supportUrl, setSupportUrl] = useState('https://wiki.webbios.dev');
  const [supportDocId, setSupportDocId] = useState<string | undefined>();
  const [installedApps, setInstalledApps] = useState<Array<{ slug: string; name: string; path: string }>>([]);
  const [appSubMenus, setAppSubMenus] = useState<
    Array<{ id: string; slug: string; label: string; path: string; translations?: Record<string, string> }>
  >([]);
  const [cdnUrl, setCdnUrl] = useState('https://cdn.webbios.dev');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [copiedConvId, setCopiedConvId] = useState<string | null>(null);
  const [pendingDeleteConv, setPendingDeleteConv] = useState<AiConversation | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<{ pinned: boolean; recent: boolean }>({
    pinned: false,
    recent: false,
  });

  const pinnedStorageKey = useMemo(() => {
    if (!user?.id) return null;
    const inst = capabilities?.instanceId || 'default';
    return `webbios_pinned_convs:${user.id}:${inst}`;
  }, [user?.id, capabilities?.instanceId]);

  const [pinnedIds, setPinnedIds] = useState<string[]>([]);

  useEffect(() => {
    if (!pinnedStorageKey) {
      setPinnedIds([]);
      return;
    }
    try {
      const raw = localStorage.getItem(pinnedStorageKey);
      const parsed = raw ? JSON.parse(raw) : [];
      setPinnedIds(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []);
    } catch {
      setPinnedIds([]);
    }
  }, [pinnedStorageKey]);

  const togglePinConversation = (convId: string) => {
    setPinnedIds((prev) => {
      const next = prev.includes(convId) ? prev.filter((id) => id !== convId) : [convId, ...prev];
      if (pinnedStorageKey) {
        try {
          localStorage.setItem(pinnedStorageKey, JSON.stringify(next));
        } catch {
          // ignore storage quota errors
        }
      }
      return next;
    });
  };

  const brandBtnRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const siteName = String(decodeSettingValue(publicSettings?.['site.name']) || 'WebbiOS');
  const effectiveCdn =
    cdnUrl === 'https://cdn.webbios.dev'
      ? resolveApiUrl().replace('/v1/admin', '/v1/public')
      : cdnUrl;
  const siteLogo =
    (publicSettings?.['site.logo']
      ? resolveSafeMediaUrl(effectiveCdn, String(decodeSettingValue(publicSettings['site.logo']) || ''))
      : null) || '/favicon.svg';

  const hasPerm = (perm?: string): boolean => {
    if (!perm) return true;
    if (user?.role === 'owner' || permissions.includes('*')) return true;
    return permissions.includes(perm);
  };

  const loadSidebarMenus = useCallback(() => {
    if (!user) return;
    webbios.menus
      .getMenus()
      .then((res) => {
        const rows = Array.isArray(res?.data) ? res.data : [];
        const seen = new Set<string>();
        const appItems: Array<{ slug: string; name: string; path: string }> = [];
        const subItems: Array<{
          id: string;
          slug: string;
          label: string;
          path: string;
          translations?: Record<string, string>;
        }> = [];
        const collect = (items: any[]) => {
          for (const r of items) {
            const p = typeof r?.path === 'string' ? r.path : '';
            if (p.startsWith('/apps/') && p !== '/apps/store' && p !== '/apps/installed' && p !== '/apps/updates') {
              const slug = p.split('/')[2] || '';
              if (slug) {
                const tr = r?.translations && typeof r.translations === 'object' ? r.translations : undefined;
                const label = r?.label || slug;
                if (!seen.has(slug)) {
                  seen.add(slug);
                  appItems.push({ slug, name: label, path: p });
                }
                subItems.push({ id: String(r.id || p), slug, label, path: p, translations: tr });
              }
            }
            if (Array.isArray(r?.children) && r.children.length > 0) {
              collect(r.children);
            }
          }
        };
        collect(rows);
        setInstalledApps(appItems);
        setAppSubMenus(subItems);
      })
      .catch(() => undefined);
  }, [user]);

  useEffect(() => {
    if (!user) return;
    webbios.settings
      .getSettings()
      .then((s: Record<string, unknown>) => {
        const rawCdn = decodeSettingValue(s['system.cdn_url']);
        if (typeof rawCdn === 'string' && rawCdn.trim()) {
          setCdnUrl(rawCdn.trim());
        }
      })
      .catch(() => undefined);

    loadSidebarMenus();
  }, [user, loadSidebarMenus]);

  // Section 7.1 & 7.2: Reload menus and Workspace actions without reloading the page
  // whenever an App changes (in this tab or another tab) or `menusUpdated` is dispatched.
  useEffect(() => {
    const onMenusUpdated = () => {
      loadSidebarMenus();
    };
    window.addEventListener('menusUpdated', onMenusUpdated);
    return () => window.removeEventListener('menusUpdated', onMenusUpdated);
  }, [loadSidebarMenus]);

  const loadSidebarMenusRef = useRef(loadSidebarMenus);
  const refreshCapabilitiesOnlyRef = useRef(refreshCapabilitiesOnly);
  useEffect(() => {
    loadSidebarMenusRef.current = loadSidebarMenus;
    refreshCapabilitiesOnlyRef.current = refreshCapabilitiesOnly;
  }, [loadSidebarMenus, refreshCapabilitiesOnly]);

  useEffect(() => {
    if (appChangeToken <= 0) return;
    loadSidebarMenusRef.current();
    void refreshCapabilitiesOnlyRef.current();
  }, [appChangeToken]);

  useEffect(() => {
    const onResize = () => {
      const small = window.innerWidth <= 760;
      setIsSmallScreen(small);
      if (small) setIsMini(false);
      else setIsMobileOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsMobileOpen(false);
        setIsSearchOpen(true);
        window.setTimeout(() => searchInputRef.current?.focus(), 20);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 's' && !isSearchOpen) {
        e.preventDefault();
        if (!e.repeat) {
          if (window.innerWidth <= 760) {
            setIsMobileOpen((v) => !v);
          } else {
            setIsMini((prev) => {
              const next = !prev;
              try {
                localStorage.setItem('webbios_sidebar_collapsed', String(next));
              } catch {
                // ignore
              }
              if (next) window.setTimeout(() => brandBtnRef.current?.focus(), 20);
              return next;
            });
          }
        }
        return;
      }
      if (e.key === 'Escape' && isMobileOpen) {
        setIsMobileOpen(false);
      }
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isMobileOpen, isSearchOpen]);

  useEffect(() => {
    const handleOpenSupport = (e: Event) => {
      const customEvent = e as CustomEvent;
      if (customEvent.detail?.url) {
        const checked = buildSafeSupportUrl({ url: String(customEvent.detail.url), lang: i18n.language });
        setSupportUrl(checked.ok ? checked.resolvedUrl : 'https://wiki.webbios.dev');
      }
      setSupportDocId(customEvent.detail?.docId ? String(customEvent.detail.docId) : undefined);
      setIsSupportOpen(true);
    };
    window.addEventListener('webbios:open-support', handleOpenSupport);
    return () => window.removeEventListener('webbios:open-support', handleOpenSupport);
  }, [i18n.language]);

  const closeOverlays = () => {
    setIsMobileOpen(false);
    setIsSearchOpen(false);
  };

  const toggleRail = () => {
    if (isSmallScreen) {
      setIsMobileOpen((v) => !v);
      return;
    }
    setIsMini((prev) => {
      const next = !prev;
      try {
        localStorage.setItem('webbios_sidebar_collapsed', String(next));
      } catch {
        // ignore
      }
      if (next) window.setTimeout(() => brandBtnRef.current?.focus(), 20);
      return next;
    });
  };

  const go = (path: string) => {
    guardNavigationAction(
      t(
        'workspace.handoff.unsavedNavigate',
        'You have unsaved edits in the open application pane. Leaving this page will discard them.'
      ),
      () => {
        closeOverlays();
        navigate(path);
      }
    );
  };

  const handleCopyConversationLink = async (convId: string) => {
    try {
      const url = `${window.location.origin}/c/${encodeURIComponent(convId)}`;
      await navigator.clipboard.writeText(url);
      setCopiedConvId(convId);
      showToast('success', t('workspace.chat.linkCopied', 'Link copied'));
      window.setTimeout(() => setCopiedConvId((prev) => (prev === convId ? null : prev)), 1800);
    } catch {
      showToast('error', t('common.messages.copyFailed', 'Could not copy link'));
    }
  };

  const displayName = useMemo(() => {
    const full =
      user?.fullName ||
      [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim() ||
      user?.email ||
      'User';
    return full;
  }, [user]);

  const roleLabel = useMemo(() => {
    const slug = (user?.role || '').trim().toLowerCase();
    const rawName = (user?.roleName || '').trim();
    const isViLang = (i18n.resolvedLanguage || i18n.language || 'en').toLowerCase().startsWith('vi');
    const defaultRoles: Record<string, { en: string; vi: string; seedNames: readonly string[] }> = {
      owner: { en: 'Owner', vi: 'Chủ sở hữu', seedNames: ['owner'] },
      admin: { en: 'Administrator', vi: 'Quản trị viên', seedNames: ['administrator', 'admin'] },
      editor: { en: 'Editor', vi: 'Biên tập viên', seedNames: ['editor'] },
      staff: { en: 'Staff', vi: 'Nhân viên', seedNames: ['staff'] },
      viewer: { en: 'Viewer', vi: 'Người xem', seedNames: ['viewer'] },
    };
    const def = slug ? defaultRoles[slug] : undefined;
    if (def && (!rawName || def.seedNames.includes(rawName.toLowerCase()))) {
      return isViLang ? def.vi : def.en;
    }
    if (rawName) return rawName;
    return user?.role || '';
  }, [user, i18n.resolvedLanguage, i18n.language]);

  const initials = useMemo(() => {
    const parts = displayName.trim().split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    return displayName.slice(0, 2).toUpperCase();
  }, [displayName]);

  const [avatarFailed, setAvatarFailed] = useState(false);

  const avatarSrc = useMemo(() => {
    if (!user?.avatarUrl) return null;
    return resolveSafeMediaUrl(effectiveCdn, String(user.avatarUrl));
  }, [effectiveCdn, user?.avatarUrl]);

  useEffect(() => {
    setAvatarFailed(false);
  }, [avatarSrc]);

  const pinnedConversations = useMemo(
    () => conversations.filter((c) => pinnedIds.includes(c.id)),
    [conversations, pinnedIds]
  );

  const recentConversations = useMemo(
    () => conversations.filter((c) => !pinnedIds.includes(c.id)),
    [conversations, pinnedIds]
  );

  const openSettings = (sectionPath = '/settings/account') => {
    const targetBg = isSettingsDialogPath(location.pathname)
      ? (location.state as { backgroundLocation?: typeof location } | null)?.backgroundLocation || {
          pathname: '/',
          search: '',
          hash: '',
          state: null,
          key: 'default',
        }
      : location;
    guardNavigationAction(
      t(
        'workspace.handoff.unsavedNavigate',
        'You have unsaved edits in the open application pane. Leaving this page will discard them.'
      ),
      () => {
        closeOverlays();
        navigate(sectionPath, { state: { backgroundLocation: targetBg } });
      }
    );
  };
  const canShowMedia = hasPerm('media:view');
  const canShowThemes = hasPerm('apps:view');
  const canShowMore = canShowMedia || canShowThemes;

  const searchResults = useMemo(() => {
    const q = normalizeTypeahead(searchQuery);
    const matches: Array<{ id: string; label: string; group: string; onSelect: () => void }> = [];

    for (const c of conversations) {
      if (!q || normalizeTypeahead(c.title).includes(q)) {
        matches.push({
          id: `conv-${c.id}`,
          label: c.title,
          group: t('workspace.nav.recent', 'Recent'),
          onSelect: () => {
            guardNavigationAction(
              t(
                'workspace.handoff.unsavedSwitchConversation',
                'You have unsaved edits in the open application pane. Switching conversations will discard them.'
              ),
              () => {
                closeOverlays();
                navigate(`/c/${encodeURIComponent(c.id)}`);
                void selectConversation(c.id);
              }
            );
          },
        });
      }
    }

    for (const app of installedApps) {
      if (!q || normalizeTypeahead(app.name).includes(q)) {
        matches.push({
          id: `app-${app.slug}`,
          label: app.name,
          group: t('workspace.nav.appStore', 'App Store'),
          onSelect: () => go(app.path),
        });
      }
    }

    const quickNav: Array<{ id: string; label: string; onSelect: () => void; show: boolean }> = [
      { id: 'set-account', label: t('settingsModal.sections.account', 'Account'), onSelect: () => openSettings('/settings/account'), show: true },
      { id: 'set-appearance', label: t('settingsModal.sections.appearance', 'Appearance'), onSelect: () => openSettings('/settings/appearance'), show: true },
      { id: 'set-general', label: t('settingsModal.sections.general', 'General'), onSelect: () => openSettings('/settings/general'), show: hasPerm('settings:view') },
      { id: 'set-ai', label: t('settingsModal.sections.ai', 'AI settings'), onSelect: () => openSettings('/settings/ai'), show: user?.role === 'owner' },
      { id: 'set-ai-usage', label: t('settingsModal.sections.aiUsage', 'AI usage'), onSelect: () => openSettings('/settings/ai-usage'), show: user?.role === 'owner' },
      { id: 'nav-users', label: t('settingsModal.links.users', 'Users'), onSelect: () => go('/users'), show: hasPerm('users:view') },
      { id: 'nav-roles', label: t('settingsModal.links.roles', 'Roles & permissions'), onSelect: () => go('/system/roles'), show: hasPerm('roles:view') },
      { id: 'nav-api-keys', label: t('settingsModal.links.apiKeys', 'API Keys'), onSelect: () => go('/api-keys'), show: hasPerm('api_keys:view') },
      { id: 'nav-domains', label: t('settingsModal.links.domains', 'Domains'), onSelect: () => go('/settings/domains'), show: hasPerm('settings:view') },
      { id: 'nav-media', label: t('workspace.admin.media', 'Media Library'), onSelect: () => go('/media'), show: canShowMedia },
      { id: 'nav-themes', label: t('workspace.admin.themes', 'Website Themes'), onSelect: () => go('/themes'), show: canShowThemes },
      { id: 'nav-updates', label: t('workspace.admin.updates', 'Updates'), onSelect: () => openSettings('/settings/updates'), show: hasPerm('settings:view') },
      { id: 'nav-audit', label: t('settingsModal.auditLog', 'Audit log'), onSelect: () => go('/audit'), show: hasPerm('audit:view') },
    ];

    for (const item of quickNav) {
      if (item.show && (!q || normalizeTypeahead(item.label).includes(q))) {
        matches.push({
          id: item.id,
          label: item.label,
          group: t('settingsModal.title', 'Settings'),
          onSelect: item.onSelect,
        });
      }
    }

    return matches.slice(0, 20);
  }, [canShowMedia, canShowThemes, conversations, installedApps, navigate, searchQuery, selectConversation, t, user?.role, permissions]);

  const effectivePath = backgroundPathname || location.pathname;
  const isWorkspaceRoute =
    effectivePath === '/' ||
    effectivePath === '/workspace' ||
    effectivePath.startsWith('/c/');

  const isCollapsedDesktop = isMini && !isSmallScreen;

  const renderConversationRow = (conv: AiConversation, isPinned: boolean) => {
    const isActive =
      activeConversation?.id === conv.id &&
      location.pathname.startsWith('/c/');

    return (
      <div
        key={conv.id}
        className={`group relative flex items-center rounded-[8px] mb-[2px] hover:bg-[var(--ws-hover)] transition-colors ${
          isActive ? 'bg-[var(--ws-selected)]' : ''
        }`}
      >
        {renamingId === conv.id ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (renameValue.trim()) {
                void renameConversation(conv.id, renameValue.trim());
              }
              setRenamingId(null);
            }}
            className="flex-1 flex items-center px-1.5 py-0.5"
          >
            <input
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              autoFocus
              onBlur={() => setRenamingId(null)}
              className="w-full text-[14px] px-2 py-1 rounded-[7px] bg-[var(--ws-surface)] text-[var(--ws-ink)] border border-[var(--ws-brand)] outline-none"
            />
          </form>
        ) : (
          <>
            <button
              type="button"
              onClick={() => {
                guardNavigationAction(
                  t(
                    'workspace.handoff.unsavedSwitchConversation',
                    'You have unsaved edits in the open application pane. Switching conversations will discard them.'
                  ),
                  () => {
                    closeOverlays();
                    navigate(`/c/${encodeURIComponent(conv.id)}`);
                    void selectConversation(conv.id);
                  }
                );
              }}
              title={conv.title}
              aria-current={isActive ? 'page' : undefined}
              className="flex-1 min-w-0 min-h-[32px] ws-touch-target pl-[8px] pr-[34px] py-[5px] flex items-center text-[14px] font-normal text-[var(--ws-ink)] text-left"
            >
              <span className="truncate">{conv.title}</span>
            </button>

            <div className="absolute right-[3px] top-1/2 -translate-y-1/2 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-within:opacity-100 transition-opacity">
              <Menu
                align="right"
                ariaLabel={t('workspace.chat.moreActions', 'More actions')}
                trigger={
                  <button
                    type="button"
                    aria-label={`${t('workspace.chat.moreActions', 'More actions')}: ${conv.title}`}
                    className="w-[26px] h-[26px] ws-touch-icon rounded-[7px] flex items-center justify-center text-[var(--ws-muted)] hover:text-[var(--ws-ink)] hover:bg-[var(--ws-selected)] transition-colors"
                  >
                    <MoreHorizontal className="w-[16px] h-[16px]" strokeWidth={UI_ICON_STROKE} />
                  </button>
                }
              >
                <MenuItem
                  icon={isPinned ? <PinOff strokeWidth={UI_ICON_STROKE} /> : <Pin strokeWidth={UI_ICON_STROKE} />}
                  onClick={() => togglePinConversation(conv.id)}
                >
                  {isPinned ? t('workspace.chat.unpin', 'Unpin') : t('workspace.chat.pin', 'Pin')}
                </MenuItem>
                <MenuItem
                  icon={
                    copiedConvId === conv.id ? (
                      <Check className="text-[var(--ws-ok)]" strokeWidth={UI_ICON_STROKE} />
                    ) : (
                      <Link2 strokeWidth={UI_ICON_STROKE} />
                    )
                  }
                  onClick={() => void handleCopyConversationLink(conv.id)}
                >
                  {copiedConvId === conv.id
                    ? t('workspace.chat.linkCopied', 'Link copied')
                    : t('workspace.chat.copyLink', 'Copy link')}
                </MenuItem>
                <MenuItem
                  icon={<Pencil strokeWidth={UI_ICON_STROKE} />}
                  onClick={() => {
                    setRenamingId(conv.id);
                    setRenameValue(conv.title);
                  }}
                >
                  {t('workspace.chat.rename', 'Rename')}
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  variant="danger"
                  icon={<Trash2 strokeWidth={UI_ICON_STROKE} />}
                  onClick={() => setPendingDeleteConv(conv)}
                >
                  {t('workspace.chat.delete', 'Delete')}
                </MenuItem>
              </Menu>
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <div className="flex h-[100dvh] w-full overflow-hidden bg-[var(--ws-bg)] text-[var(--ws-ink)]">
      {/* Mobile Drawer Backdrop */}
      {isSmallScreen && isMobileOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/40"
          onClick={closeOverlays}
          aria-hidden="true"
        />
      )}

      {/* Sidebar: 264px expanded / 55px collapsed rail / mobile drawer */}
      <aside
        aria-label={t('workspace.nav.sidebar', 'Sidebar')}
        className={`flex-none flex flex-col bg-[var(--ws-sidebar-bg)] border-r border-[var(--ws-line)] px-[8px] pt-[10px] pb-[8px] z-40 transition-[width] duration-150 ${
          isSmallScreen
            ? isMobileOpen
              ? 'fixed inset-y-0 left-0 w-[min(290px,86vw)] flex shadow-[var(--ws-shadow-modal)]'
              : 'hidden'
            : isCollapsedDesktop
              ? 'w-[55px]'
              : 'w-[264px]'
        }`}
      >
        {/* Brand Header */}
        <header
          className={`flex items-center mb-[10px] ${
            isCollapsedDesktop ? 'flex-col gap-2 px-0' : 'gap-[2px] pl-[8px]'
          }`}
        >
          <button
            ref={brandBtnRef}
            type="button"
            onClick={() => {
              if (isCollapsedDesktop) {
                toggleRail();
              } else {
                guardNavigationAction(
                  t(
                    'workspace.handoff.unsavedNavigate',
                    'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                  ),
                  () => {
                    closeOverlays();
                    clearSidebarFilter();
                    navigate('/');
                  }
                );
              }
            }}
            aria-label={
              isCollapsedDesktop
                ? t('workspace.nav.openSidebar', 'Open sidebar')
                : `${siteName} · ${t('workspace.title', 'Workspace')}`
            }
            className="flex items-center gap-[10px] min-w-0 flex-1 text-left rounded-[8px] py-1"
          >
            <img
              src={siteLogo}
              alt={siteName}
              className="w-[24px] h-[24px] object-contain flex-none"
            />
            {!isCollapsedDesktop && (
              <span className="flex-1 text-[15px] font-semibold tracking-normal truncate text-[var(--ws-ink)]">
                {siteName}
              </span>
            )}
          </button>

          {!isCollapsedDesktop && (
            <button
              type="button"
              onClick={() => {
                closeOverlays();
                setIsSearchOpen(true);
                window.setTimeout(() => searchInputRef.current?.focus(), 20);
              }}
              title={`${t('workspace.nav.search', 'Search')} · Ctrl+K`}
              aria-label={t('workspace.nav.search', 'Search')}
              className="w-[30px] h-[30px] ws-touch-icon rounded-[8px] flex items-center justify-center text-[var(--ws-muted)] hover:bg-[var(--ws-selected)] hover:text-[var(--ws-ink)] transition-colors flex-none"
            >
              <Search {...uiIconProps('menu')} />
            </button>
          )}

          {!isSmallScreen && (
            <button
              type="button"
              onClick={toggleRail}
              title={
                isCollapsedDesktop
                  ? t('workspace.nav.openSidebar', 'Open sidebar')
                  : t('workspace.nav.collapseSidebar', 'Collapse sidebar')
              }
              aria-label={
                isCollapsedDesktop
                  ? t('workspace.nav.openSidebar', 'Open sidebar')
                  : t('workspace.nav.collapseSidebar', 'Collapse sidebar')
              }
              className="w-[30px] h-[30px] ws-touch-icon rounded-[8px] flex items-center justify-center text-[var(--ws-muted)] hover:bg-[var(--ws-selected)] hover:text-[var(--ws-ink)] transition-colors flex-none"
            >
              <PanelLeft {...uiIconProps('menu')} />
            </button>
          )}
        </header>

        {/* Primary Nav + Conversations */}
        <nav
          aria-label={t('workspace.nav.primary', 'Primary')}
          className="ws-sidebar-nav flex-1 overflow-y-auto overflow-x-hidden min-h-0"
        >
          {/* 1. Timeline (Home) */}
          <button
            type="button"
            data-testid="sidebar-nav-timeline"
            onClick={() => {
              guardNavigationAction(
                t(
                  'workspace.handoff.unsavedNavigate',
                  'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                ),
                () => {
                  closeOverlays();
                  clearSidebarFilter();
                  navigate('/');
                }
              );
            }}
            title={isCollapsedDesktop ? t('timeline.navTitle', 'Timeline') : undefined}
            aria-label={t('timeline.navTitle', 'Timeline')}
            aria-current={location.pathname === '/' ? 'page' : undefined}
            className={`w-full min-h-[32px] ws-touch-target px-[8px] py-[5px] mb-[2px] rounded-[8px] flex items-center gap-[12px] text-[14px] font-normal text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors ${
              isCollapsedDesktop ? 'justify-center px-0' : ''
            } ${location.pathname === '/' ? 'bg-[var(--ws-selected)]' : ''}`}
          >
            <Home className="flex-none text-[var(--ws-ink)]" {...uiIconProps('menu')} />
            {!isCollapsedDesktop && (
              <>
                <span className="truncate flex-1 text-left">{t('timeline.navTitle', 'Timeline')}</span>
                {needsYouCount > 0 && (
                  <span
                    data-testid="sidebar-timeline-badge"
                    className="text-[12.5px] text-[var(--ws-muted)] tabular-nums"
                  >
                    {needsYouCount}
                  </span>
                )}
              </>
            )}
          </button>

          {/* 2. New Chat */}
          <button
            type="button"
            data-testid="sidebar-nav-new-chat"
            onClick={() => {
              guardNavigationAction(
                t(
                  'workspace.handoff.unsavedNewChat',
                  'You have unsaved edits in the open application pane. Starting a new chat will discard them.'
                ),
                () => {
                  closeOverlays();
                  startNewChat();
                  navigate('/workspace');
                }
              );
            }}
            title={isCollapsedDesktop ? t('workspace.nav.newChat', 'New Chat') : undefined}
            aria-label={t('workspace.nav.newChat', 'New Chat')}
            aria-current={location.pathname === '/workspace' && !activeConversation ? 'page' : undefined}
            className={`w-full min-h-[32px] ws-touch-target px-[8px] py-[5px] mb-[2px] rounded-[8px] flex items-center gap-[12px] text-[14px] font-normal text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors ${
              isCollapsedDesktop ? 'justify-center px-0' : ''
            } ${location.pathname === '/workspace' && !activeConversation ? 'bg-[var(--ws-selected)]' : ''}`}
          >
            <MessageCirclePlus className="flex-none text-[var(--ws-ink)]" {...uiIconProps('menu')} />
            {!isCollapsedDesktop && <span className="truncate">{t('workspace.nav.newChat', 'New Chat')}</span>}
          </button>

          {/* 2. App Store */}
          {hasPerm('apps:view') && (
            <button
              type="button"
              onClick={() => go('/apps/store')}
              title={isCollapsedDesktop ? t('workspace.nav.appStore', 'App Store') : undefined}
              aria-label={t('workspace.nav.appStore', 'App Store')}
              aria-current={location.pathname.startsWith('/apps/') ? 'page' : undefined}
              className={`w-full min-h-[32px] ws-touch-target px-[8px] py-[5px] mb-[2px] rounded-[8px] flex items-center gap-[12px] text-[14px] font-normal text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors ${
                isCollapsedDesktop ? 'justify-center px-0' : ''
              } ${location.pathname.startsWith('/apps/') ? 'bg-[var(--ws-selected)]' : ''}`}
            >
              <ShoppingBag className="flex-none text-[var(--ws-ink)]" {...uiIconProps('menu')} />
              {!isCollapsedDesktop && (
                <span className="truncate">{t('workspace.nav.appStore', 'App Store')}</span>
              )}
            </button>
          )}

          {/* 3. More (Media Library, Website Themes) */}
          {canShowMore && (
            <Menu
              align="left"
              matchTriggerWidth={!isCollapsedDesktop}
              ariaLabel={t('workspace.nav.more', 'More')}
              trigger={
                <button
                  type="button"
                  title={isCollapsedDesktop ? t('workspace.nav.more', 'More') : undefined}
                  aria-label={t('workspace.nav.more', 'More')}
                  aria-current={
                    location.pathname === '/media' || location.pathname === '/themes' ? 'page' : undefined
                  }
                  className={`w-full min-h-[32px] ws-touch-target px-[8px] py-[5px] mb-[2px] rounded-[8px] flex items-center gap-[12px] text-[14px] font-normal text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors ${
                    isCollapsedDesktop ? 'justify-center px-0' : ''
                  } ${
                    location.pathname === '/media' || location.pathname === '/themes'
                      ? 'bg-[var(--ws-selected)]'
                      : ''
                  }`}
                >
                  <MoreHorizontal className="flex-none text-[var(--ws-ink)]" {...uiIconProps('menu')} />
                  {!isCollapsedDesktop && (
                    <span className="truncate">{t('workspace.nav.more', 'More')}</span>
                  )}
                </button>
              }
            >
              {canShowMedia && (
                <MenuItem
                  icon={<Images {...uiIconProps('small')} />}
                  onClick={() => go('/media')}
                >
                  {t('workspace.admin.media', 'Media Library')}
                </MenuItem>
              )}
              {canShowThemes && (
                <MenuItem
                  icon={<Palette {...uiIconProps('small')} />}
                  onClick={() => go('/themes')}
                >
                  {t('workspace.admin.themes', 'Website Themes')}
                </MenuItem>
              )}
            </Menu>
          )}

          {/* Team / Apps Timeline Filter Group */}
          {!isCollapsedDesktop && ((user?.role === 'owner' && staffPeople.length > 0) || feedApps.length > 0) && (
            <div className="mt-[16px]" data-testid="sidebar-timeline-group">
              <div className="px-[8px] py-[4px] text-[13px] font-medium text-[var(--ws-muted)]">
                {user?.role === 'owner'
                  ? t('timeline.navTeam', 'Your team')
                  : t('timeline.navApps', 'Apps')}
              </div>
              {user?.role === 'owner' &&
                staffPeople.map((person) => {
                  const pressed =
                    location.pathname === '/' &&
                    sidebarFilter.kind === 'person' &&
                    sidebarFilter.id === person.id;
                  return (
                    <button
                      key={person.id}
                      type="button"
                      aria-pressed={pressed}
                      onClick={() => {
                        guardNavigationAction(
                          t(
                            'workspace.handoff.unsavedNavigate',
                            'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                          ),
                          () => {
                            closeOverlays();
                            togglePersonFilter(person.id);
                            if (location.pathname !== '/') navigate('/');
                          }
                        );
                      }}
                      className={`w-full min-h-[32px] ws-touch-target px-[8px] py-[4px] mb-[2px] rounded-[8px] flex items-center gap-[10px] text-[14px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors ${
                        pressed ? 'bg-[var(--ws-selected)]' : ''
                      }`}
                    >
                      <span className="w-[22px] h-[22px] rounded-full bg-[var(--ws-tint)] text-[var(--ws-brand)] text-[11px] font-semibold flex items-center justify-center flex-none">
                        {person.displayName.slice(0, 1).toUpperCase()}
                      </span>
                      <span className="truncate flex-1 text-left">{person.displayName}</span>
                    </button>
                  );
                })}
              {feedApps.map((app) => {
                const pressed =
                  location.pathname === '/' &&
                  sidebarFilter.kind === 'app' &&
                  sidebarFilter.slug === app.slug;
                return (
                  <button
                    key={app.slug}
                    type="button"
                    aria-pressed={pressed}
                    onClick={() => {
                      guardNavigationAction(
                        t(
                          'workspace.handoff.unsavedNavigate',
                          'You have unsaved edits in the open application pane. Leaving this page will discard them.'
                        ),
                        () => {
                          closeOverlays();
                          toggleAppFilter(app.slug);
                          if (location.pathname !== '/') navigate('/');
                        }
                      );
                    }}
                    className={`w-full min-h-[32px] ws-touch-target px-[8px] py-[4px] mb-[2px] rounded-[8px] flex items-center gap-[10px] text-[14px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors ${
                      pressed ? 'bg-[var(--ws-selected)]' : ''
                    }`}
                  >
                    <span className="w-[22px] h-[22px] rounded-[7px] bg-[var(--ws-tint)] text-[var(--ws-brand)] flex items-center justify-center flex-none">
                      <LayoutGrid className="w-[13px] h-[13px]" strokeWidth={UI_ICON_STROKE} />
                    </span>
                    <span className="truncate flex-1 text-left">{app.name}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Pinned & Recent Conversations */}
          {!isCollapsedDesktop && (
            <>
              {pinnedConversations.length > 0 && (
                <div>
                  <button
                    type="button"
                    aria-expanded={!collapsedGroups.pinned}
                    onClick={() =>
                      setCollapsedGroups((prev) => ({ ...prev, pinned: !prev.pinned }))
                    }
                    className="inline-flex items-center gap-[5px] text-[13px] text-[var(--ws-muted)] hover:text-[var(--ws-ink)] px-[8px] py-[4px] mt-[18px] mb-[3px] rounded-[6px] transition-colors"
                  >
                    <span>{t('workspace.nav.pinned', 'Pinned')}</span>
                    <ChevronDown
                      className={`w-[14px] h-[14px] transition-transform duration-150 ${
                        collapsedGroups.pinned ? '-rotate-90' : ''
                      }`}
                      strokeWidth={UI_ICON_STROKE}
                    />
                  </button>
                  {!collapsedGroups.pinned &&
                    pinnedConversations.map((conv) => renderConversationRow(conv, true))}
                </div>
              )}

              {recentConversations.length > 0 && (
                <div>
                  <button
                    type="button"
                    aria-expanded={!collapsedGroups.recent}
                    onClick={() =>
                      setCollapsedGroups((prev) => ({ ...prev, recent: !prev.recent }))
                    }
                    className="inline-flex items-center gap-[5px] text-[13px] text-[var(--ws-muted)] hover:text-[var(--ws-ink)] px-[8px] py-[4px] mt-[18px] mb-[3px] rounded-[6px] transition-colors"
                  >
                    <span>{t('workspace.nav.recent', 'Recent')}</span>
                    <ChevronDown
                      className={`w-[14px] h-[14px] transition-transform duration-150 ${
                        collapsedGroups.recent ? '-rotate-90' : ''
                      }`}
                      strokeWidth={UI_ICON_STROKE}
                    />
                  </button>
                  {!collapsedGroups.recent &&
                    recentConversations.map((conv) => renderConversationRow(conv, false))}
                </div>
              )}
            </>
          )}
        </nav>

        {/* Account Footer Menu */}
        <footer className="border-t border-[var(--ws-line)] pt-[8px] mt-1">
          <Menu
            align="left"
            preferUp
            matchTriggerWidth={!isCollapsedDesktop}
            ariaLabel={t('workspace.account.ariaLabel', 'Account menu')}
            trigger={
              <button
                type="button"
                data-testid="account-menu-trigger"
                aria-label={`${t('workspace.account.profile', 'Account')} ${displayName}`}
                className={`w-full min-h-[40px] ws-touch-target px-[8px] py-[5px] rounded-[8px] flex items-center gap-[10px] text-[14px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors ${
                  isCollapsedDesktop ? 'justify-center px-0' : ''
                }`}
              >
                <span className="relative w-[26px] h-[26px] flex-none">
                  <span className="w-[26px] h-[26px] rounded-full bg-[var(--ws-tint)] text-[var(--ws-brand)] font-semibold text-[11px] flex items-center justify-center overflow-hidden">
                    {avatarSrc && !avatarFailed ? (
                      <img
                        src={avatarSrc}
                        alt={displayName}
                        className="w-full h-full object-cover"
                        onError={() => setAvatarFailed(true)}
                      />
                    ) : (
                      initials
                    )}
                  </span>
                  {hasPerm('settings:view') && availableUpdateCount > 0 && (
                    <span
                      role="img"
                      aria-label={t('settingsModal.updates.availableDot', 'New updates available')}
                      data-testid="account-avatar-update-dot"
                      className="absolute -top-[1px] -right-[1px] w-[8px] h-[8px] rounded-full bg-[var(--ws-brand)] ring-2 ring-[var(--ws-sidebar-bg)]"
                    />
                  )}
                </span>
                {!isCollapsedDesktop && (
                  <span className="flex-1 min-w-0 truncate text-left">
                    {displayName}
                    {roleLabel ? (
                      <span className="text-[var(--ws-muted)]"> · {roleLabel}</span>
                    ) : null}
                  </span>
                )}
              </button>
            }
          >
            <MenuItem
              icon={<Settings {...uiIconProps('small')} />}
              onClick={() => openSettings('/settings/account')}
            >
              {t('settingsModal.title', 'Settings')}
            </MenuItem>
            {hasPerm('settings:view') && (
              <MenuItem
                icon={<CircleArrowUp {...uiIconProps('small')} />}
                onClick={() => openSettings('/settings/updates')}
              >
                <span className="flex items-center justify-between gap-2 w-full">
                  <span>{t('workspace.admin.updates', 'Updates')}</span>
                  {availableUpdateCount > 0 && (
                    <span
                      data-testid="account-menu-updates-count"
                      className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1.5 rounded-full bg-[var(--ws-brand)] text-[var(--ws-on-primary)] text-[11px] font-semibold"
                    >
                      {availableUpdateCount}
                    </span>
                  )}
                </span>
              </MenuItem>
            )}
            <MenuItem
              icon={<HelpCircle {...uiIconProps('small')} />}
              onClick={() => setIsSupportOpen(true)}
            >
              {t('workspace.account.help', 'Help')}
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              icon={<LogOut {...uiIconProps('small')} />}
              onClick={() => {
                guardNavigationAction(
                  t(
                    'workspace.handoff.unsavedSignOut',
                    'You have unsaved edits in the open application pane. Signing out will discard them.'
                  ),
                  () => {
                    void logout();
                  }
                );
              }}
            >
              {t('workspace.account.signOut', 'Sign out')}
            </MenuItem>
          </Menu>
        </footer>
      </aside>

      {/* Main Content Column */}
      <main
        className={`flex-1 min-w-0 relative flex flex-col ${
          isWorkspaceRoute
            ? 'overflow-hidden p-0 bg-[var(--ws-bg)]'
            : 'overflow-y-auto p-4 sm:p-6 bg-[var(--ws-bg)]'
        }`}
      >
        {/* Mobile Top Bar (<= 760px) */}
        {isSmallScreen && (
          <div className="flex items-center gap-2 px-2.5 py-1.5 border-b border-[var(--ws-line)] bg-[var(--ws-bg)] flex-none">
            <button
              type="button"
              onClick={() => setIsMobileOpen(true)}
              aria-label={t('workspace.nav.openMenu', 'Open menu')}
              className="w-[36px] h-[36px] ws-touch-icon rounded-[8px] flex items-center justify-center text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]"
            >
              <MenuIcon {...uiIconProps('menu')} />
            </button>
            <span className="font-semibold text-[15px] truncate">{siteName}</span>
          </div>
        )}

        <DomainModeBanner />
        <LifecycleActivityBar />

        {location.pathname.startsWith('/apps/') &&
          !location.pathname.startsWith('/apps/store') &&
          (() => {
            const activeSlug = location.pathname.split('/')[2] || '';
            const items = appSubMenus.filter((m) => m.slug === activeSlug);
            if (items.length === 0) return null;
            const langKey = i18n.language?.startsWith('vi') ? 'vi' : 'en';
            return (
              <div className="mb-4 flex flex-wrap items-center gap-1.5 border-b border-[var(--ws-line)] pb-2.5">
                {items.map((item) => {
                  const localizedLabel = item.translations?.[langKey] || item.label;
                  const active = location.pathname === item.path;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => go(item.path)}
                      className={`px-3 py-1.5 rounded-[8px] text-[13.5px] transition-colors ${
                        active
                          ? 'bg-[var(--ws-selected)] text-[var(--ws-ink)] font-medium'
                          : 'text-[var(--ws-muted)] hover:bg-[var(--ws-hover)] hover:text-[var(--ws-ink)]'
                      }`}
                    >
                      {localizedLabel}
                    </button>
                  );
                })}
              </div>
            );
          })()}

        {children}
      </main>

      {/* Global Search Dialog (Ctrl/Cmd+K) */}
      <Dialog
        isOpen={isSearchOpen}
        onClose={() => setIsSearchOpen(false)}
        maxWidth="md"
        title={t('workspace.nav.search', 'Search')}
        closeLabel={t('common.close', 'Close')}
      >
        <div className="space-y-3 pb-3">
          <SearchInput
            ref={searchInputRef}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('workspace.search.placeholder', 'Search conversations, apps, and settings…')}
            aria-label={t('workspace.nav.search', 'Search')}
          />
          <div className="max-h-[45dvh] overflow-y-auto space-y-0.5">
            {searchResults.length === 0 ? (
              <div className="py-8 text-center text-[14px] text-[var(--ws-muted)]">
                {t('workspace.search.empty', 'No matching results')}
              </div>
            ) : (
              searchResults.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={item.onSelect}
                  className="w-full min-h-[34px] ws-touch-target px-3 py-1.5 rounded-[8px] flex items-center justify-between gap-2 text-left text-[14px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]"
                >
                  <span className="truncate">{item.label}</span>
                  <span className="text-[12px] text-[var(--ws-muted)] flex-none">{item.group}</span>
                </button>
              ))
            )}
          </div>
        </div>
      </Dialog>

      {/* Delete Conversation Confirmation */}
      <ConfirmDialog
        isOpen={Boolean(pendingDeleteConv)}
        onClose={() => setPendingDeleteConv(null)}
        onConfirm={() => {
          if (!pendingDeleteConv) return;
          const id = pendingDeleteConv.id;
          setPendingDeleteConv(null);
          void deleteConversation(id);
          showToast('success', t('workspace.chat.deleted', 'Conversation deleted'));
        }}
        title={t('workspace.chat.deleteConfirmTitle', 'Delete conversation?')}
        description={t('workspace.chat.deleteConfirmDesc', {
          title: pendingDeleteConv?.title || '',
          defaultValue: `"${pendingDeleteConv?.title || ''}" will be permanently deleted.`,
        })}
        confirmText={t('workspace.chat.delete', 'Delete')}
        cancelText={t('common.cancel', 'Cancel')}
        variant="danger"
      />

      <SupportDrawer
        isOpen={isSupportOpen}
        onClose={() => setIsSupportOpen(false)}
        url={supportUrl}
        docId={supportDocId}
      />
    </div>
  );
};
