import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Activity,
  Bell,
  Bookmark,
  CheckSquare,
  Cloud,
  DatabaseBackup,
  FolderKanban,
  Globe,
  HelpCircle,
  Image as ImageIcon,
  LayoutGrid,
  LogOut,
  Menu,
  MessageSquare,
  Moon,
  Palette,
  PanelLeft,
  Pencil,
  RefreshCw,
  Search,
  Settings,
  Shield,
  Sliders,
  Sparkles,
  SquarePen,
  Store,
  Sun,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { useTheme } from '@webbios/ui';
import { PublicSettingsContext, useAuth } from '../App';
import { useWorkspace } from '../contexts/WorkspaceContext';
import { webbios } from '../api';
import { SupportDrawer } from '../components/SupportDrawer';
import { DomainModeBanner } from '../components/DomainModeBanner';
import { LifecycleActivityBar } from '../components/lifecycle/LifecycleActivityBar';
import { buildSafeSupportUrl, resolveSafeMediaUrl } from '../utils/security';

interface LayoutProps {
  children: ReactNode;
}

interface FlyoutItem {
  id: string;
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  badge?: string;
}

/**
 * Unified AI Workspace Shell (`WP-P2-04`, `EX-P2-UI-01`).
 *
 * Unified AI Workspace Shell (`WP-P2-04`):
 * - Full-height unified shell (`100dvh`), zero Global Header, zero Classic/Admin mode switch.
 * - Expanded `270px` sidebar, collapsed `63px` rail, `720px` mobile drawer breakpoint.
 * - Fixed top bar (Logo/Home + hover expand with `Ctrl+Shift+S`, Search `Ctrl+K`, Collapse),
 *   independently scrolling nav with `5px` flush scrollbar, fixed bottom Account footer.
 * - Exact approved nav order: New Chat, Apps, Workspaces, Saved Views, Tasks, Approvals,
 *   System Administration, Pinned, Recent (real persisted `ai-services` conversations).
 * - Preserves all existing Core administration, Business App routes, RBAC, i18n, and Light/Dark mode.
 */
export const DashboardLayout = ({ children }: LayoutProps) => {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { user, permissions, logout } = useAuth();
  const { theme, setTheme } = useTheme();
  const publicSettings = useContext(PublicSettingsContext);
  const {
    conversations,
    activeConversation,
    startNewChat,
    selectConversation,
    renameConversation,
    deleteConversation,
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
    typeof window !== 'undefined' ? window.innerWidth <= 720 : false
  );
  const [activeFlyout, setActiveFlyout] = useState<'apps' | 'admin' | 'account' | null>(null);
  const [flyoutTop, setFlyoutTop] = useState<number>(60);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [isSupportOpen, setIsSupportOpen] = useState(false);
  const [supportUrl, setSupportUrl] = useState('https://wiki.webbios.dev');
  const [supportDocId, setSupportDocId] = useState<string | undefined>();
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const [installedApps, setInstalledApps] = useState<Array<{ slug: string; name: string; path: string }>>([]);
  const [appSubMenus, setAppSubMenus] = useState<
    Array<{ id: string; slug: string; label: string; path: string; translations?: Record<string, string> }>
  >([]);
  const [cdnUrl, setCdnUrl] = useState('https://cdn.webbios.dev');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');

  const flyoutRef = useRef<HTMLDivElement | null>(null);
  const anchorRef = useRef<HTMLButtonElement | null>(null);
  const brandBtnRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const siteName = (publicSettings?.['site.name'] as string | undefined) || 'WebbiOS';
  const siteLogo =
    (publicSettings?.['site.logo'] ? resolveSafeMediaUrl(cdnUrl, String(publicSettings['site.logo'])) : null) ||
    '/favicon.svg';

  const isDark =
    theme === 'dark' ||
    (theme === 'system' &&
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-color-scheme: dark)').matches);

  const hasPerm = (perm?: string): boolean => {
    if (!perm) return true;
    if (user?.role === 'owner' || permissions.includes('*')) return true;
    return permissions.includes(perm);
  };

  // Load real installed apps & unread notifications count
  useEffect(() => {
    if (!user) return;
    webbios.settings
      .getSettings()
      .then((s: Record<string, string>) => {
        if (s['system.cdn_url']) {
          let u = s['system.cdn_url'];
          if (u.startsWith('"')) u = JSON.parse(u);
          setCdnUrl(u);
        }
      })
      .catch(() => undefined);

    webbios.menus
      .getMenus()
      .then((res) => {
        const rows = Array.isArray(res?.data) ? res.data : [];
        const seen = new Set<string>();
        const appItems: Array<{ slug: string; name: string; path: string }> = [];
        const subItems: Array<{ id: string; slug: string; label: string; path: string; translations?: Record<string, string> }> = [];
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

    webbios.client
      .get('/notifications')
      .then((res: any) => {
        const list = Array.isArray(res?.data) ? res.data : [];
        const unread = list.filter((n: any) => !n.is_read && !n.read_at).length;
        setUnreadCount(unread);
      })
      .catch(() => undefined);
  }, [user]);

  // Responsive breakpoint (720px per prototype) + global shortcuts (Ctrl+K, Ctrl+Shift+S, Esc)
  useEffect(() => {
    const onResize = () => {
      const small = window.innerWidth <= 720;
      setIsSmallScreen(small);
      if (small) setIsMini(false);
      else setIsMobileOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setActiveFlyout(null);
        setIsMobileOpen(false);
        setIsSearchOpen(true);
        setTimeout(() => searchInputRef.current?.focus(), 20);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 's' && !isSearchOpen) {
        e.preventDefault();
        if (!e.repeat) {
          setActiveFlyout(null);
          if (window.innerWidth <= 720) {
            setIsMobileOpen((v) => !v);
          } else {
            setIsMini((prev) => {
              const next = !prev;
              try {
                localStorage.setItem('webbios_sidebar_collapsed', String(next));
              } catch {
                // ignore
              }
              if (next) setTimeout(() => brandBtnRef.current?.focus(), 20);
              return next;
            });
          }
        }
        return;
      }
      if (e.key === 'Escape') {
        if (activeFlyout) {
          setActiveFlyout(null);
          anchorRef.current?.focus();
        } else if (isSearchOpen) {
          setIsSearchOpen(false);
        } else if (isMobileOpen) {
          setIsMobileOpen(false);
        }
      }
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [activeFlyout, isMobileOpen, isSearchOpen]);

  // Close flyout on outside click
  useEffect(() => {
    if (!activeFlyout) return;
    const onPointerDown = (e: PointerEvent) => {
      if (
        flyoutRef.current &&
        !flyoutRef.current.contains(e.target as Node) &&
        anchorRef.current &&
        !anchorRef.current.contains(e.target as Node)
      ) {
        setActiveFlyout(null);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [activeFlyout]);

  // Support drawer event bridge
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
    setActiveFlyout(null);
    setIsMobileOpen(false);
    setIsSearchOpen(false);
  };

  const toggleRail = () => {
    setActiveFlyout(null);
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
      if (next) setTimeout(() => brandBtnRef.current?.focus(), 20);
      return next;
    });
  };

  const openFlyout = (kind: 'apps' | 'admin' | 'account', btn: HTMLButtonElement) => {
    if (activeFlyout === kind) {
      setActiveFlyout(null);
      return;
    }
    anchorRef.current = btn;
    const rect = btn.getBoundingClientRect();
    setFlyoutTop(Math.max(8, Math.min(rect.top, window.innerHeight - 360)));
    setActiveFlyout(kind);
  };

  const go = (path: string) => {
    closeOverlays();
    navigate(path);
  };

  const adminFlyoutItems: FlyoutItem[] = useMemo(() => {
    const items: FlyoutItem[] = [];
    if (hasPerm('apps:view')) {
      items.push({
        id: 'app-store',
        label: t('workspace.admin.appStore', 'App Store'),
        icon: <Store className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => go('/apps/store'),
      });
      items.push({
        id: 'themes',
        label: t('workspace.admin.themes', 'Themes'),
        icon: <Palette className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => go('/themes'),
      });
    }
    if (hasPerm('media:view')) {
      items.push({
        id: 'media',
        label: t('workspace.admin.media', 'Media Library'),
        icon: <ImageIcon className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => go('/media'),
      });
    }
    if (hasPerm('users:view') || hasPerm('roles:view') || hasPerm('permissions:view')) {
      items.push({
        id: 'security',
        label: t('workspace.admin.security', 'Security & Permissions'),
        icon: <Shield className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => go(hasPerm('users:view') ? '/users' : '/system/roles'),
      });
    }
    if (hasPerm('settings:view')) {
      items.push({
        id: 'settings',
        label: t('workspace.admin.systemSettings', 'System Settings'),
        icon: <Settings className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => go('/settings'),
      });
      items.push({
        id: 'advanced',
        label: t('workspace.admin.advanced', 'Advanced'),
        icon: <Sliders className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => go(hasPerm('menus:view') ? '/system/menus' : '/system/cron-jobs'),
      });
    }
    items.push({
      id: 'ai-settings',
      label: t('workspace.admin.aiSettings', 'AI Settings'),
      icon: <Sparkles className="w-[17px] h-[17px]" strokeWidth={1.75} />,
      onSelect: () => go('/workspace?panel=settings'),
    });
    items.push({
      id: 'ai-usage',
      label: t('workspace.admin.aiUsage', 'AI Usage'),
      icon: <Activity className="w-[17px] h-[17px]" strokeWidth={1.75} />,
      onSelect: () => go('/workspace?panel=usage'),
    });
    if (hasPerm('settings:edit')) {
      items.push({
        id: 'updates',
        label: t('workspace.admin.updates', 'WebbiOS Updates'),
        icon: <RefreshCw className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => go('/webbios/updates'),
      });
      items.push({
        id: 'backup',
        label: t('workspace.admin.backup', 'Backup & Restore'),
        icon: <DatabaseBackup className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => go('/webbios/backup-restore'),
      });
    }
    if (hasPerm('settings:view')) {
      items.push({
        id: 'cf-quotas',
        label: t('workspace.admin.cloudflareQuotas', 'Cloudflare Quotas'),
        icon: <Cloud className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => go('/webbios/cloudflare-quotas'),
      });
    }
    return items;
  }, [permissions, user, i18n.language]);

  const appsFlyoutItems: FlyoutItem[] = useMemo(() => {
    const list: FlyoutItem[] = installedApps.map((app) => ({
      id: `app-${app.slug}`,
      label: app.name,
      icon: <LayoutGrid className="w-[17px] h-[17px]" strokeWidth={1.75} />,
      onSelect: () => go(app.path),
    }));
    if (hasPerm('apps:view')) {
      list.push({
        id: 'browse-store',
        label: t('workspace.admin.appStore', 'App Store'),
        icon: <Store className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => go('/apps/store'),
      });
    }
    return list;
  }, [installedApps, permissions, user, i18n.language]);

  const accountFlyoutItems: FlyoutItem[] = useMemo(
    () => [
      {
        id: 'account',
        label: t('workspace.account.profile', 'Account'),
        icon: <User className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => go('/account'),
      },
      {
        id: 'theme',
        label: isDark
          ? t('workspace.account.lightMode', 'Light Mode')
          : t('workspace.account.darkMode', 'Dark Mode'),
        icon: isDark ? (
          <Sun className="w-[17px] h-[17px]" strokeWidth={1.75} />
        ) : (
          <Moon className="w-[17px] h-[17px]" strokeWidth={1.75} />
        ),
        onSelect: () => {
          setTheme(isDark ? 'light' : 'dark');
          setActiveFlyout(null);
        },
      },
      {
        id: 'language',
        label:
          i18n.language?.startsWith('vi')
            ? t('workspace.account.switchToEn', 'Language · English')
            : t('workspace.account.switchToVi', 'Ngôn ngữ · Tiếng Việt'),
        icon: <Globe className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => {
          const nextLang = i18n.language?.startsWith('vi') ? 'en' : 'vi';
          void i18n.changeLanguage(nextLang);
          setActiveFlyout(null);
        },
      },
      {
        id: 'notifications',
        label:
          unreadCount > 0
            ? `${t('workspace.account.notifications', 'Notifications')} · ${unreadCount}`
            : t('workspace.account.notifications', 'Notifications'),
        icon: <Bell className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => go('/notifications'),
      },
      {
        id: 'help',
        label: t('workspace.account.help', 'Help & Shortcuts'),
        icon: <HelpCircle className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => {
          setActiveFlyout(null);
          setIsSupportOpen(true);
        },
      },
      {
        id: 'logout',
        label: t('workspace.account.signOut', 'Sign out'),
        icon: <LogOut className="w-[17px] h-[17px]" strokeWidth={1.75} />,
        onSelect: () => {
          setActiveFlyout(null);
          logout();
        },
      },
    ],
    [i18n, isDark, logout, setTheme, t, unreadCount]
  );

  const initials = useMemo(() => {
    const name = (user?.fullName || user?.email || 'U').trim();
    const parts = name.split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    return name.slice(0, 2).toUpperCase();
  }, [user]);

  const searchResults = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const matches: Array<{ id: string; label: string; group: string; onSelect: () => void }> = [];
    for (const c of conversations) {
      if (!q || c.title.toLowerCase().includes(q)) {
        matches.push({
          id: `conv-${c.id}`,
          label: c.title,
          group: t('workspace.nav.recent', 'Recent'),
          onSelect: () => {
            closeOverlays();
            navigate(`/c/${encodeURIComponent(c.id)}`);
            void selectConversation(c.id);
          },
        });
      }
    }
    for (const a of appsFlyoutItems) {
      if (!q || a.label.toLowerCase().includes(q)) {
        matches.push({ id: a.id, label: a.label, group: t('workspace.nav.apps', 'Apps'), onSelect: a.onSelect });
      }
    }
    for (const adm of adminFlyoutItems) {
      if (!q || adm.label.toLowerCase().includes(q)) {
        matches.push({
          id: adm.id,
          label: adm.label,
          group: t('workspace.nav.systemAdmin', 'System Administration'),
          onSelect: adm.onSelect,
        });
      }
    }
    return matches.slice(0, 20);
  }, [adminFlyoutItems, appsFlyoutItems, conversations, navigate, searchQuery, selectConversation, t]);

  const isWorkspaceRoute = location.pathname === '/' || location.pathname === '/workspace';
  const sidebarWidthPx = isMini && !isSmallScreen ? 63 : 270;

  return (
    <div className="flex h-[100dvh] w-full overflow-hidden bg-[var(--ws-bg)] text-[var(--ws-ink)]">
      {/* Mobile Menu Trigger (<= 720px) */}
      {isSmallScreen && (
        <button
          type="button"
          onClick={() => setIsMobileOpen(true)}
          aria-label={t('workspace.nav.openMenu', 'Open menu')}
          className="fixed top-2 left-2 z-20 w-[39px] h-[39px] rounded-[9px] flex items-center justify-center bg-[var(--ws-surface)] border border-[var(--ws-line)] text-[var(--ws-ink)] shadow-sm"
        >
          <Menu className="w-[18px] h-[18px]" strokeWidth={1.75} />
        </button>
      )}

      {/* Mobile Drawer Backdrop */}
      {isSmallScreen && isMobileOpen && (
        <div
          className="fixed inset-0 z-30 bg-slate-900/35"
          onClick={closeOverlays}
          aria-hidden="true"
        />
      )}

      {/* Unified Sidebar (`270px` expanded / `63px` collapsed rail) */}
      <aside
        className={`flex-none flex flex-col bg-[var(--ws-surface)] border-r border-[var(--ws-line)] p-[10px] z-40 transition-[width] duration-150 ${
          isSmallScreen
            ? isMobileOpen
              ? 'fixed inset-y-0 left-0 w-[270px] flex shadow-xl'
              : 'hidden'
            : isMini
              ? 'w-[63px]'
              : 'w-[270px]'
        }`}
      >
        {/* Fixed Sidebar Top */}
        <header
          className={`flex items-center mb-[18px] ${
            isMini && !isSmallScreen ? 'flex-col gap-2' : 'gap-1'
          }`}
        >
          <button
            ref={brandBtnRef}
            type="button"
            onClick={() => {
              if (isMini && !isSmallScreen) {
                toggleRail();
              } else {
                startNewChat();
                go('/');
              }
            }}
            aria-label={
              isMini && !isSmallScreen
                ? t('workspace.nav.openSidebar', 'Open sidebar')
                : `${siteName} · ${t('workspace.title', 'Workspace')}`
            }
            className={`group relative flex items-center justify-center rounded-full hover:bg-[var(--ws-hover)] transition-colors ${
              isMini && !isSmallScreen ? 'w-[40px] h-[40px] p-0' : 'p-1.5 rounded-[9px]'
            }`}
          >
            <img
              src={siteLogo}
              alt={siteName}
              className={`w-[29px] h-[29px] object-contain ${
                isMini && !isSmallScreen ? 'group-hover:invisible group-focus-visible:invisible' : ''
              }`}
            />
            {isMini && !isSmallScreen && (
              <>
                <span className="hidden group-hover:grid group-focus-visible:grid place-items-center absolute inset-0 text-[var(--ws-ink)]">
                  <PanelLeft className="w-[17px] h-[17px]" strokeWidth={1.75} />
                </span>
                <span
                  role="tooltip"
                  className="hidden group-hover:flex group-focus-visible:flex items-center gap-[7px] absolute left-[calc(100%+6px)] bg-[#17191d] text-white text-[13px] font-medium px-[10px] py-[6px] rounded-[12px] pointer-events-none shadow-lg whitespace-nowrap z-50"
                >
                  {t('workspace.nav.openSidebar', 'Open sidebar')}
                  <kbd className="bg-white/15 rounded-[5px] px-[4px] py-[1px] text-[12px]">Ctrl+Shift+S</kbd>
                </span>
              </>
            )}
          </button>

          {(!isMini || isSmallScreen) && (
            <strong className="flex-1 text-[17px] font-semibold tracking-tight truncate px-1 text-[var(--ws-ink)]">
              {siteName}
            </strong>
          )}

          <button
            type="button"
            onClick={() => {
              closeOverlays();
              setIsSearchOpen(true);
              setTimeout(() => searchInputRef.current?.focus(), 20);
            }}
            title={`${t('workspace.nav.search', 'Search')} · Ctrl+K`}
            aria-label={t('workspace.nav.search', 'Search')}
            className="w-[39px] h-[39px] rounded-[9px] flex items-center justify-center hover:bg-[var(--ws-hover)] text-[var(--ws-ink)] transition-colors"
          >
            <Search className="w-[17px] h-[17px]" strokeWidth={1.75} />
          </button>

          {(!isMini || isSmallScreen) && (
            <button
              type="button"
              onClick={toggleRail}
              title={t('workspace.nav.collapseSidebar', 'Collapse sidebar')}
              aria-label={t('workspace.nav.collapseSidebar', 'Collapse sidebar')}
              className="w-[39px] h-[39px] rounded-[9px] flex items-center justify-center hover:bg-[var(--ws-hover)] text-[var(--ws-ink)] transition-colors"
            >
              <PanelLeft className="w-[17px] h-[17px]" strokeWidth={1.75} />
            </button>
          )}
        </header>

        {/* Independently Scrolling Nav (5px flush scrollbar) */}
        <nav className="ws-sidebar-nav flex-1 overflow-y-auto overflow-x-hidden min-h-0 -mr-[10px] pr-[5px] space-y-0.5">
          {/* 1. New Chat */}
          <button
            type="button"
            onClick={() => {
              startNewChat();
              go('/');
            }}
            title={t('workspace.nav.newChat', 'New Chat')}
            aria-label={t('workspace.nav.newChat', 'New Chat')}
            className={`w-full min-h-[40px] px-[10px] py-[8px] rounded-[9px] flex items-center gap-[10px] text-[15px] text-left hover:bg-[var(--ws-hover)] transition-colors ${
              isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
            } ${isWorkspaceRoute && !activeConversation && !location.search ? 'bg-[var(--ws-hover)] font-medium' : ''}`}
          >
            <SquarePen className="w-[17px] h-[17px] flex-none" strokeWidth={1.75} />
            {(!isMini || isSmallScreen) && <span className="truncate">{t('workspace.nav.newChat', 'New Chat')}</span>}
          </button>

          {/* 2. Apps */}
          <button
            type="button"
            onClick={(e) => openFlyout('apps', e.currentTarget)}
            title={t('workspace.nav.apps', 'Apps')}
            aria-label={t('workspace.nav.apps', 'Apps')}
            aria-expanded={activeFlyout === 'apps'}
            className={`w-full min-h-[40px] px-[10px] py-[8px] rounded-[9px] flex items-center gap-[10px] text-[15px] text-left hover:bg-[var(--ws-hover)] transition-colors ${
              isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
            } ${activeFlyout === 'apps' ? 'bg-[var(--ws-hover)]' : ''}`}
          >
            <LayoutGrid className="w-[17px] h-[17px] flex-none" strokeWidth={1.75} />
            {(!isMini || isSmallScreen) && <span className="truncate">{t('workspace.nav.apps', 'Apps')}</span>}
          </button>

          {/* 3. Workspaces (Preview) */}
          <button
            type="button"
            onClick={() => go('/workspace?preview=workspaces')}
            title={t('workspace.nav.workspaces', 'Workspaces')}
            aria-label={t('workspace.nav.workspaces', 'Workspaces')}
            className={`w-full min-h-[40px] px-[10px] py-[8px] rounded-[9px] flex items-center gap-[10px] text-[15px] text-left hover:bg-[var(--ws-hover)] transition-colors ${
              isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
            }`}
          >
            <FolderKanban className="w-[17px] h-[17px] flex-none" strokeWidth={1.75} />
            {(!isMini || isSmallScreen) && <span className="truncate">{t('workspace.nav.workspaces', 'Workspaces')}</span>}
          </button>

          {/* 4. Saved Views (Preview) */}
          <button
            type="button"
            onClick={() => go('/workspace?preview=saved-views')}
            title={t('workspace.nav.savedViews', 'Saved Views')}
            aria-label={t('workspace.nav.savedViews', 'Saved Views')}
            className={`w-full min-h-[40px] px-[10px] py-[8px] rounded-[9px] flex items-center gap-[10px] text-[15px] text-left hover:bg-[var(--ws-hover)] transition-colors ${
              isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
            }`}
          >
            <Bookmark className="w-[17px] h-[17px] flex-none" strokeWidth={1.75} />
            {(!isMini || isSmallScreen) && <span className="truncate">{t('workspace.nav.savedViews', 'Saved Views')}</span>}
          </button>

          {/* 5. Tasks (Preview) */}
          <button
            type="button"
            onClick={() => go('/workspace?preview=tasks')}
            title={t('workspace.nav.tasks', 'Tasks')}
            aria-label={t('workspace.nav.tasks', 'Tasks')}
            className={`w-full min-h-[40px] px-[10px] py-[8px] rounded-[9px] flex items-center gap-[10px] text-[15px] text-left hover:bg-[var(--ws-hover)] transition-colors ${
              isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
            }`}
          >
            <CheckSquare className="w-[17px] h-[17px] flex-none" strokeWidth={1.75} />
            {(!isMini || isSmallScreen) && <span className="truncate">{t('workspace.nav.tasks', 'Tasks')}</span>}
          </button>

          {/* 6. Approvals (Preview) */}
          <button
            type="button"
            onClick={() => go('/workspace?preview=approvals')}
            title={t('workspace.nav.approvals', 'Approvals')}
            aria-label={t('workspace.nav.approvals', 'Approvals')}
            className={`w-full min-h-[40px] px-[10px] py-[8px] rounded-[9px] flex items-center gap-[10px] text-[15px] text-left hover:bg-[var(--ws-hover)] transition-colors ${
              isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
            }`}
          >
            <Shield className="w-[17px] h-[17px] flex-none" strokeWidth={1.75} />
            {(!isMini || isSmallScreen) && <span className="truncate">{t('workspace.nav.approvals', 'Approvals')}</span>}
          </button>

          {/* 7. System Administration */}
          <button
            type="button"
            onClick={(e) => openFlyout('admin', e.currentTarget)}
            title={t('workspace.nav.systemAdmin', 'System Administration')}
            aria-label={t('workspace.nav.systemAdmin', 'System Administration')}
            aria-expanded={activeFlyout === 'admin'}
            className={`w-full min-h-[40px] px-[10px] py-[8px] rounded-[9px] flex items-center gap-[10px] text-[15px] text-left hover:bg-[var(--ws-hover)] transition-colors ${
              isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
            } ${activeFlyout === 'admin' ? 'bg-[var(--ws-hover)]' : ''}`}
          >
            <Sliders className="w-[17px] h-[17px] flex-none" strokeWidth={1.75} />
            {(!isMini || isSmallScreen) && (
              <span className="truncate">{t('workspace.nav.systemAdmin', 'System Administration')}</span>
            )}
          </button>

          {/* Pinned & Recent Sections (Hidden in collapsed rail per prototype) */}
          {(!isMini || isSmallScreen) && (
            <>
              <div className="mt-[22px] mb-[6px] mx-[11px] text-[12px] font-semibold tracking-[0.7px] uppercase text-[var(--ws-muted)]">
                {t('workspace.nav.pinned', 'Pinned')}
              </div>
              <div className="px-[11px] py-1 text-[12px] text-[var(--ws-muted)]">
                {t('workspace.nav.noPinned', 'No pinned items yet')}
              </div>

              <div className="mt-[20px] mb-[6px] mx-[11px] text-[12px] font-semibold tracking-[0.7px] uppercase text-[var(--ws-muted)]">
                {t('workspace.nav.recent', 'Recent')}
              </div>
              {conversations.length === 0 ? (
                <div className="px-[11px] py-1 text-[12px] text-[var(--ws-muted)]">
                  {t('workspace.nav.noRecent', 'No conversations yet')}
                </div>
              ) : (
                <div className="space-y-0.5">
                  {conversations.map((conv) => {
                    const isActive = activeConversation?.id === conv.id && isWorkspaceRoute;
                    return (
                      <div
                        key={conv.id}
                        className={`group flex items-center rounded-[9px] hover:bg-[var(--ws-hover)] ${
                          isActive ? 'bg-[var(--ws-hover)] font-medium' : ''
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
                            className="flex-1 flex items-center px-2 py-1 gap-1"
                          >
                            <input
                              value={renameValue}
                              onChange={(e) => setRenameValue(e.target.value)}
                              autoFocus
                              onBlur={() => setRenamingId(null)}
                              className="w-full text-[13px] px-2 py-1 rounded bg-[var(--ws-surface)] border border-[var(--ws-brand)] outline-none"
                            />
                          </form>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                closeOverlays();
                                navigate(`/c/${encodeURIComponent(conv.id)}`);
                                void selectConversation(conv.id);
                              }}
                              title={conv.title}
                              className="flex-1 min-w-0 min-h-[38px] px-[10px] py-[7px] flex items-center gap-[10px] text-[14px] text-left"
                            >
                              <MessageSquare className="w-[16px] h-[16px] flex-none text-[var(--ws-muted)]" strokeWidth={1.75} />
                              <span className="truncate">{conv.title}</span>
                            </button>
                            <div className="hidden group-hover:flex items-center pr-1 gap-0.5">
                              <button
                                type="button"
                                onClick={() => {
                                  setRenamingId(conv.id);
                                  setRenameValue(conv.title);
                                }}
                                title={t('workspace.chat.rename', 'Rename')}
                                aria-label={t('workspace.chat.rename', 'Rename')}
                                className="p-1 rounded hover:bg-[var(--ws-surface)] text-[var(--ws-muted)] hover:text-[var(--ws-ink)]"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => void deleteConversation(conv.id)}
                                title={t('workspace.chat.delete', 'Delete')}
                                aria-label={t('workspace.chat.delete', 'Delete')}
                                className="p-1 rounded hover:bg-[var(--ws-surface)] text-[var(--ws-muted)] hover:text-red-600"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </nav>

        {/* Fixed Account Footer */}
        <footer className="border-t border-[var(--ws-line)] pt-[8px] mt-1">
          <button
            type="button"
            onClick={(e) => openFlyout('account', e.currentTarget)}
            aria-label={t('workspace.account.ariaLabel', 'Account and notifications')}
            aria-expanded={activeFlyout === 'account'}
            className={`w-full p-[8px] rounded-[9px] flex items-center gap-[10px] hover:bg-[var(--ws-hover)] transition-colors ${
              isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
            }`}
          >
            <span className="relative w-[34px] h-[34px] rounded-full bg-[#dceeff] text-[#155399] font-semibold text-[13px] flex items-center justify-center flex-none">
              {initials}
              {unreadCount > 0 && (
                <span className="absolute right-0 top-0 w-[8px] h-[8px] rounded-full bg-[#168bea] border-2 border-[var(--ws-surface)]" />
              )}
            </span>
            {(!isMini || isSmallScreen) && (
              <span className="min-w-0 flex-1 text-left">
                <span className="block text-[14px] font-medium truncate text-[var(--ws-ink)]">
                  {user?.fullName || user?.email || 'User'}
                </span>
                <span className="block text-[12px] truncate text-[var(--ws-muted)]">{siteName}</span>
              </span>
            )}
          </button>
        </footer>
      </aside>

      {/* Flyout Popover (Apps / System Administration / Account) */}
      {activeFlyout && (
        <div
          ref={flyoutRef}
          role="menu"
          style={
            isSmallScreen
              ? { bottom: 8, left: 8, width: 'calc(100% - 16px)' }
              : { left: sidebarWidthPx + 6, top: flyoutTop, width: 260 }
          }
          className="fixed z-50 max-h-[85dvh] overflow-y-auto p-[7px] rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] text-[var(--ws-ink)] shadow-[0_8px_32px_rgba(22,39,73,0.14)] space-y-0.5"
        >
          {(activeFlyout === 'apps'
            ? appsFlyoutItems
            : activeFlyout === 'admin'
              ? adminFlyoutItems
              : accountFlyoutItems
          ).map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              onClick={item.onSelect}
              className="w-full min-h-[40px] px-[10px] py-[8px] rounded-[9px] flex items-center gap-[10px] text-[14px] text-left hover:bg-[var(--ws-hover)] transition-colors"
            >
              {item.icon}
              <span className="truncate flex-1">{item.label}</span>
            </button>
          ))}
        </div>
      )}

      {/* Search Modal (Ctrl/Cmd+K) */}
      {isSearchOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/35 flex items-start justify-center pt-[12vh] p-4"
          onClick={() => setIsSearchOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t('workspace.nav.search', 'Search')}
            className="w-full max-w-[500px] rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-[17px] shadow-2xl space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2">
              <input
                ref={searchInputRef}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('workspace.search.placeholder', 'Search conversations, apps, and settings…')}
                className="w-full px-3 py-2.5 rounded-[6px] bg-[var(--ws-hover)] text-[var(--ws-ink)] text-[14px] outline-none focus:ring-2 focus:ring-[var(--ws-brand)]"
              />
              <button
                type="button"
                onClick={() => setIsSearchOpen(false)}
                className="p-2 rounded-lg hover:bg-[var(--ws-hover)] text-[var(--ws-muted)]"
                aria-label={t('common.close', 'Close')}
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="max-h-[50dvh] overflow-y-auto space-y-0.5">
              {searchResults.length === 0 ? (
                <div className="py-6 text-center text-sm text-[var(--ws-muted)]">
                  {t('workspace.search.empty', 'No matching results')}
                </div>
              ) : (
                searchResults.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={item.onSelect}
                    className="w-full px-3 py-2 rounded-[8px] flex items-center justify-between gap-2 text-left text-[14px] hover:bg-[var(--ws-hover)]"
                  >
                    <span className="truncate">{item.label}</span>
                    <span className="text-[11px] text-[var(--ws-muted)] flex-none">{item.group}</span>
                  </button>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Main Content Area (Zero Global Header) */}
      <main
        className={`flex-1 min-w-0 overflow-y-auto relative flex flex-col ${
          isWorkspaceRoute ? 'p-[clamp(20px,4vw,48px)]' : 'p-4 sm:p-6'
        } ${isSmallScreen ? 'pt-[58px]' : ''}`}
      >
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
                      className={`px-3 py-1.5 rounded-lg text-sm transition-colors ${
                        active
                          ? 'bg-[var(--ws-hover)] text-[var(--ws-ink)] font-medium'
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

      <SupportDrawer
        isOpen={isSupportOpen}
        onClose={() => setIsSupportOpen(false)}
        url={supportUrl}
        docId={supportDocId}
      />
    </div>
  );
};
