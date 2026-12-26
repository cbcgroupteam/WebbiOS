import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  Activity,
  Bell,
  Bookmark,
  Check,
  CheckCircle2,
  ChevronRight,
  Cloud,
  DatabaseBackup,
  Folder,
  Globe,
  HelpCircle,
  Image as ImageIcon,
  Link2,
  LogOut,
  Menu,
  Moon,
  MoreHorizontal,
  Palette,
  PanelLeft,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  Sliders,
  SlidersHorizontal,
  Sparkles,
  SquarePen,
  Store,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import { useTheme } from '@webbios/ui';
import { PublicSettingsContext, useAuth } from '../App';
import { useWorkspace } from '../contexts/WorkspaceContext';
import type { AiConversation } from '../services/aiWorkspaceService';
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
  onSelect?: () => void;
  dividerBefore?: boolean;
  children?: FlyoutItem[];
  danger?: boolean;
  badge?: string;
}

/**
 * Unified AI Workspace Shell (`WP-P2-04`, `EX-P2-UI-01`).
 *
 * - Full-height unified shell (`100dvh`), zero Global Header, zero Classic/Admin mode switch.
 * - Expanded `264px` sidebar (`#f9f9f9` light / `#171717` dark), collapsed `63px` rail, `720px` mobile drawer.
 * - Refined rounded icons (`strokeWidth={1.5}`), softer muted icon/text palette, compact top nav,
 *   distinct Pinned & Recent groups with Pin + Context Menu (`Ghim`, `Sao chép liên kết`, `Đặt lại tên`, `Xóa`).
 * - Direct `Kho ứng dụng` (`/apps/store`), compact 6-item `Quản trị hệ thống` flyout with `Hệ thống ›` submenu,
 *   and in-sidebar Account popover with section dividers.
 */
export const DashboardLayout = ({ children }: LayoutProps) => {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { user, permissions, logout } = useAuth();
  const { theme, setTheme } = useTheme();
  const publicSettings = useContext(PublicSettingsContext);
  const {
    capabilities,
    conversations,
    activeConversation,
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
    typeof window !== 'undefined' ? window.innerWidth <= 720 : false
  );
  const [activeFlyout, setActiveFlyout] = useState<'admin' | 'account' | null>(null);
  const [flyoutTop, setFlyoutTop] = useState<number>(60);
  const [isSystemSubOpen, setIsSystemSubOpen] = useState(false);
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
  const [copiedConvId, setCopiedConvId] = useState<string | null>(null);
  const [convMenu, setConvMenu] = useState<{ conv: AiConversation; top: number; left: number } | null>(null);

  // Session-isolated pinned conversation IDs (preserves F-06 identity boundary)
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

  const flyoutRef = useRef<HTMLDivElement | null>(null);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);
  const accountBtnRef = useRef<HTMLButtonElement | null>(null);
  const convMenuRef = useRef<HTMLDivElement | null>(null);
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

  // Responsive breakpoint (720px) + global shortcuts (Ctrl+K, Ctrl+Shift+S, Esc)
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
        setIsSystemSubOpen(false);
        setConvMenu(null);
        setIsMobileOpen(false);
        setIsSearchOpen(true);
        setTimeout(() => searchInputRef.current?.focus(), 20);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 's' && !isSearchOpen) {
        e.preventDefault();
        if (!e.repeat) {
          setActiveFlyout(null);
          setIsSystemSubOpen(false);
          setConvMenu(null);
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
        if (convMenu) {
          setConvMenu(null);
        } else if (activeFlyout) {
          setActiveFlyout(null);
          setIsSystemSubOpen(false);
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
  }, [activeFlyout, convMenu, isMobileOpen, isSearchOpen]);

  // Close flyouts / popovers on outside click
  useEffect(() => {
    if (!activeFlyout && !convMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (activeFlyout === 'admin') {
        if (
          flyoutRef.current &&
          !flyoutRef.current.contains(target) &&
          anchorRef.current &&
          !anchorRef.current.contains(target)
        ) {
          setActiveFlyout(null);
          setIsSystemSubOpen(false);
        }
      } else if (activeFlyout === 'account') {
        if (
          accountMenuRef.current &&
          !accountMenuRef.current.contains(target) &&
          accountBtnRef.current &&
          !accountBtnRef.current.contains(target)
        ) {
          setActiveFlyout(null);
        }
      }
      if (convMenu && convMenuRef.current && !convMenuRef.current.contains(target)) {
        setConvMenu(null);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [activeFlyout, convMenu]);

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
    setIsSystemSubOpen(false);
    setConvMenu(null);
    setIsMobileOpen(false);
    setIsSearchOpen(false);
  };

  const toggleRail = () => {
    setActiveFlyout(null);
    setIsSystemSubOpen(false);
    setConvMenu(null);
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

  const openAdminFlyout = (btn: HTMLButtonElement) => {
    setConvMenu(null);
    if (activeFlyout === 'admin') {
      setActiveFlyout(null);
      setIsSystemSubOpen(false);
      return;
    }
    anchorRef.current = btn;
    const rect = btn.getBoundingClientRect();
    setFlyoutTop(Math.max(10, Math.min(rect.top, window.innerHeight - 310)));
    setIsSystemSubOpen(false);
    setActiveFlyout('admin');
  };

  const toggleAccountPopover = () => {
    setConvMenu(null);
    setIsSystemSubOpen(false);
    setActiveFlyout((prev) => (prev === 'account' ? null : 'account'));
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
      setTimeout(() => setCopiedConvId((prev) => (prev === convId ? null : prev)), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const systemSubItems: FlyoutItem[] = useMemo(() => {
    const sub: FlyoutItem[] = [];
    if (hasPerm('users:view') || hasPerm('roles:view') || hasPerm('permissions:view')) {
      sub.push({
        id: 'security',
        label: t('workspace.admin.security', 'Security & Permissions'),
        icon: <Shield className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        onSelect: () => go(hasPerm('users:view') ? '/users' : '/system/roles'),
      });
    }
    if (hasPerm('settings:view')) {
      sub.push({
        id: 'settings',
        label: t('workspace.admin.generalSettings', 'General Settings'),
        icon: <Settings className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        onSelect: () => go('/settings'),
      });
      sub.push({
        id: 'advanced',
        label: t('workspace.admin.advanced', 'Advanced'),
        icon: <Sliders className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        onSelect: () => go(hasPerm('menus:view') ? '/system/menus' : '/system/cron-jobs'),
      });
    }
    const infraStartIdx = sub.length;
    if (hasPerm('settings:edit')) {
      sub.push({
        id: 'backup',
        label: t('workspace.admin.backup', 'Backup & Restore'),
        icon: <DatabaseBackup className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        onSelect: () => go('/webbios/backup-restore'),
        dividerBefore: infraStartIdx > 0,
      });
    }
    if (hasPerm('settings:view')) {
      sub.push({
        id: 'cf-quotas',
        label: t('workspace.admin.cloudflareQuotas', 'Cloudflare Quotas'),
        icon: <Cloud className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        onSelect: () => go('/webbios/cloudflare-quotas'),
        dividerBefore: sub.length === infraStartIdx && infraStartIdx > 0,
      });
    }
    sub.push({
      id: 'ai-usage',
      label: t('workspace.admin.aiUsage', 'AI Usage'),
      icon: <Activity className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
      onSelect: () => go('/workspace?panel=usage'),
      dividerBefore: sub.length === infraStartIdx && infraStartIdx > 0,
    });
    return sub;
  }, [permissions, user, i18n.language]);

  // Compact 6-item System Administration menu with logical dividers & nested System submenu
  const adminFlyoutItems: FlyoutItem[] = useMemo(() => {
    const items: FlyoutItem[] = [];
    if (hasPerm('apps:view')) {
      items.push({
        id: 'app-store',
        label: t('workspace.admin.appStore', 'App Store'),
        icon: <Store className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        onSelect: () => go('/apps/store'),
      });
      items.push({
        id: 'themes',
        label: t('workspace.admin.themes', 'Themes'),
        icon: <Palette className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        onSelect: () => go('/themes'),
      });
    }
    if (hasPerm('media:view')) {
      items.push({
        id: 'media',
        label: t('workspace.admin.media', 'Media Library'),
        icon: <ImageIcon className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        onSelect: () => go('/media'),
      });
    }
    items.push({
      id: 'ai-settings',
      label: t('workspace.admin.aiSettings', 'AI Settings'),
      icon: <Sparkles className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
      onSelect: () => go('/workspace?panel=settings'),
      dividerBefore: items.length > 0,
    });
    if (hasPerm('settings:edit')) {
      items.push({
        id: 'updates',
        label: t('workspace.admin.updates', 'WebbiOS Updates'),
        icon: <RefreshCw className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        onSelect: () => go('/webbios/updates'),
      });
    }
    if (systemSubItems.length > 0) {
      items.push({
        id: 'system-group',
        label: t('workspace.admin.systemGroup', 'System'),
        icon: <Settings className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        dividerBefore: true,
        children: systemSubItems,
      });
    }
    return items;
  }, [permissions, user, i18n.language, systemSubItems]);

  const accountFlyoutItems: FlyoutItem[] = useMemo(
    () => [
      {
        id: 'theme',
        label: isDark
          ? t('workspace.account.lightMode', 'Light Mode')
          : t('workspace.account.darkMode', 'Dark Mode'),
        icon: isDark ? (
          <Sun className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />
        ) : (
          <Moon className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />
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
        icon: <Globe className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        onSelect: () => {
          const nextLang = i18n.language?.startsWith('vi') ? 'en' : 'vi';
          guardNavigationAction(
            t(
              'workspace.handoff.unsavedLanguage',
              'You have unsaved edits in the open application pane. Changing the language will reload the application and discard them.'
            ),
            () => {
              setActiveFlyout(null);
              void i18n.changeLanguage(nextLang);
            }
          );
        },
      },
      {
        id: 'notifications',
        label: t('workspace.account.notifications', 'Notifications'),
        badge: unreadCount > 0 ? String(unreadCount) : undefined,
        icon: <Bell className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        onSelect: () => go('/notifications'),
      },
      {
        id: 'help',
        label: t('workspace.account.help', 'Help & Shortcuts'),
        icon: <HelpCircle className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        dividerBefore: true,
        onSelect: () => {
          setActiveFlyout(null);
          setIsSupportOpen(true);
        },
      },
      {
        id: 'logout',
        label: t('workspace.account.signOut', 'Sign out'),
        icon: <LogOut className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={1.5} />,
        onSelect: () => {
          guardNavigationAction(
            t(
              'workspace.handoff.unsavedSignOut',
              'You have unsaved edits in the open application pane. Signing out will discard them.'
            ),
            () => {
              setActiveFlyout(null);
              logout();
            }
          );
        },
      },
    ],
    [guardNavigationAction, i18n, isDark, logout, setTheme, t, unreadCount]
  );

  const initials = useMemo(() => {
    const name = (user?.fullName || user?.email || 'U').trim();
    const parts = name.split(/\s+/);
    if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    return name.slice(0, 2).toUpperCase();
  }, [user]);

  const pinnedConversations = useMemo(
    () => conversations.filter((c) => pinnedIds.includes(c.id)),
    [conversations, pinnedIds]
  );

  const recentConversations = useMemo(
    () => conversations.filter((c) => !pinnedIds.includes(c.id)),
    [conversations, pinnedIds]
  );

  const allAdminSearchItems = useMemo(() => {
    const flat: Array<{ id: string; label: string; onSelect: () => void }> = [];
    for (const item of adminFlyoutItems) {
      if (item.onSelect) flat.push({ id: item.id, label: item.label, onSelect: item.onSelect });
      if (item.children) {
        for (const child of item.children) {
          if (child.onSelect) flat.push({ id: child.id, label: child.label, onSelect: child.onSelect });
        }
      }
    }
    return flat;
  }, [adminFlyoutItems]);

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
      if (!q || app.name.toLowerCase().includes(q)) {
        matches.push({
          id: `app-${app.slug}`,
          label: app.name,
          group: t('workspace.nav.appStore', 'App Store'),
          onSelect: () => go(app.path),
        });
      }
    }
    for (const adm of allAdminSearchItems) {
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
  }, [allAdminSearchItems, conversations, installedApps, navigate, searchQuery, selectConversation, t]);

  const isWorkspaceRoute =
    location.pathname === '/' ||
    location.pathname === '/workspace' ||
    location.pathname.startsWith('/c/');
  const sidebarWidthPx = isMini && !isSmallScreen ? 63 : 264;

  const renderConversationRow = (conv: AiConversation, isPinned: boolean) => {
    const isActive = activeConversation?.id === conv.id && isWorkspaceRoute;
    const isMenuOpen = convMenu?.conv.id === conv.id;

    return (
      <div
        key={conv.id}
        className={`group relative flex items-center rounded-[10px] hover:bg-[var(--ws-hover)] transition-colors ${
          isActive || isMenuOpen ? 'bg-[var(--ws-hover)] text-[var(--ws-ink)]' : 'text-[var(--ws-nav-ink)]'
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
              className="w-full text-[13.5px] px-2 py-1 rounded-[7px] bg-[var(--ws-surface)] text-[var(--ws-ink)] border border-[var(--ws-brand)] outline-none"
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
              className="flex-1 min-w-0 min-h-[34px] px-[10px] py-[6px] flex items-center text-[13.5px] text-left"
            >
              <span className={`truncate ${isActive ? 'font-medium text-[var(--ws-ink)]' : 'font-normal'}`}>
                {conv.title}
              </span>
            </button>

            <div
              className={`items-center pr-1.5 gap-0.5 flex-none ${
                isMenuOpen ? 'flex' : 'hidden group-hover:flex group-focus-within:flex'
              }`}
            >
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  togglePinConversation(conv.id);
                }}
                title={isPinned ? t('workspace.chat.unpin', 'Unpin') : t('workspace.chat.pin', 'Pin')}
                aria-label={isPinned ? t('workspace.chat.unpin', 'Unpin') : t('workspace.chat.pin', 'Pin')}
                className="w-[26px] h-[26px] rounded-[7px] flex items-center justify-center text-[var(--ws-icon)] hover:text-[var(--ws-ink)] hover:bg-[var(--ws-surface)]/80 transition-colors"
              >
                {isPinned ? (
                  <PinOff className="w-[14px] h-[14px]" strokeWidth={1.5} />
                ) : (
                  <Pin className="w-[14px] h-[14px]" strokeWidth={1.5} />
                )}
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (isMenuOpen) {
                    setConvMenu(null);
                    return;
                  }
                  setActiveFlyout(null);
                  setIsSystemSubOpen(false);
                  const rect = e.currentTarget.getBoundingClientRect();
                  const menuWidth = 212;
                  const menuHeight = 178;
                  const left = Math.min(rect.left, window.innerWidth - menuWidth - 10);
                  const top =
                    rect.bottom + menuHeight + 8 > window.innerHeight
                      ? Math.max(8, rect.top - menuHeight - 6)
                      : rect.bottom + 4;
                  setConvMenu({ conv, top, left: Math.max(8, left) });
                }}
                title={t('workspace.chat.moreActions', 'More actions')}
                aria-label={t('workspace.chat.moreActions', 'More actions')}
                aria-expanded={isMenuOpen}
                className="w-[26px] h-[26px] rounded-[7px] flex items-center justify-center text-[var(--ws-icon)] hover:text-[var(--ws-ink)] hover:bg-[var(--ws-surface)]/80 transition-colors"
              >
                <MoreHorizontal className="w-[15px] h-[15px]" strokeWidth={1.5} />
              </button>
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <div className="flex h-[100dvh] w-full overflow-hidden bg-[var(--ws-bg)] text-[var(--ws-ink)]">
      {/* Mobile Menu Trigger (<= 720px) */}
      {isSmallScreen && (
        <button
          type="button"
          onClick={() => setIsMobileOpen(true)}
          aria-label={t('workspace.nav.openMenu', 'Open menu')}
          className="fixed top-2.5 left-2.5 z-20 w-[36px] h-[36px] rounded-[10px] flex items-center justify-center bg-[var(--ws-surface)] border border-[var(--ws-line)] text-[var(--ws-icon)] shadow-sm"
        >
          <Menu className="w-[17px] h-[17px]" strokeWidth={1.5} />
        </button>
      )}

      {/* Mobile Drawer Backdrop */}
      {isSmallScreen && isMobileOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/30"
          onClick={closeOverlays}
          aria-hidden="true"
        />
      )}

      {/* Unified Sidebar (`264px` expanded / `63px` collapsed rail) */}
      <aside
        className={`flex-none flex flex-col bg-[var(--ws-sidebar-bg)] border-r border-[var(--ws-line)] px-[10px] pt-[10px] pb-[8px] z-40 transition-[width] duration-150 ${
          isSmallScreen
            ? isMobileOpen
              ? 'fixed inset-y-0 left-0 w-[264px] flex shadow-xl'
              : 'hidden'
            : isMini
              ? 'w-[63px]'
              : 'w-[264px]'
        }`}
      >
        {/* Fixed Sidebar Top */}
        <header
          className={`flex items-center mb-[12px] ${
            isMini && !isSmallScreen ? 'flex-col gap-1.5' : 'gap-1'
          }`}
        >
          <button
            ref={brandBtnRef}
            type="button"
            onClick={() => {
              if (isMini && !isSmallScreen) {
                toggleRail();
              } else {
                guardNavigationAction(
                  t(
                    'workspace.handoff.unsavedNewChat',
                    'You have unsaved edits in the open application pane. Starting a new chat will discard them.'
                  ),
                  () => {
                    closeOverlays();
                    startNewChat();
                    navigate('/');
                  }
                );
              }
            }}
            aria-label={
              isMini && !isSmallScreen
                ? t('workspace.nav.openSidebar', 'Open sidebar')
                : `${siteName} · ${t('workspace.title', 'Workspace')}`
            }
            className={`group relative flex items-center justify-center rounded-full hover:bg-[var(--ws-hover)] transition-colors ${
              isMini && !isSmallScreen ? 'w-[38px] h-[38px] p-0' : 'p-1.5 rounded-[10px]'
            }`}
          >
            <img
              src={siteLogo}
              alt={siteName}
              className={`w-[26px] h-[26px] object-contain ${
                isMini && !isSmallScreen ? 'group-hover:invisible group-focus-visible:invisible' : ''
              }`}
            />
            {isMini && !isSmallScreen && (
              <>
                <span className="hidden group-hover:grid group-focus-visible:grid place-items-center absolute inset-0 text-[var(--ws-icon)]">
                  <PanelLeft className="w-[17px] h-[17px]" strokeWidth={1.5} />
                </span>
                <span
                  role="tooltip"
                  className="hidden group-hover:flex group-focus-visible:flex items-center gap-[7px] absolute left-[calc(100%+6px)] bg-[#17191d] text-white text-[12.5px] font-medium px-[10px] py-[6px] rounded-[10px] pointer-events-none shadow-lg whitespace-nowrap z-50"
                >
                  {t('workspace.nav.openSidebar', 'Open sidebar')}
                  <kbd className="bg-white/15 rounded-[5px] px-[4px] py-[1px] text-[11px]">Ctrl+Shift+S</kbd>
                </span>
              </>
            )}
          </button>

          {(!isMini || isSmallScreen) && (
            <span className="flex-1 text-[16px] font-semibold tracking-[-0.015em] truncate px-1 text-[var(--ws-ink)]">
              {siteName}
            </span>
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
            className="w-[34px] h-[34px] rounded-[10px] flex items-center justify-center hover:bg-[var(--ws-hover)] text-[var(--ws-icon)] hover:text-[var(--ws-ink)] transition-colors"
          >
            <Search className="w-[17px] h-[17px]" strokeWidth={1.5} />
          </button>

          {(!isMini || isSmallScreen) && (
            <button
              type="button"
              onClick={toggleRail}
              title={t('workspace.nav.collapseSidebar', 'Collapse sidebar')}
              aria-label={t('workspace.nav.collapseSidebar', 'Collapse sidebar')}
              className="w-[34px] h-[34px] rounded-[10px] flex items-center justify-center hover:bg-[var(--ws-hover)] text-[var(--ws-icon)] hover:text-[var(--ws-ink)] transition-colors"
            >
              <PanelLeft className="w-[17px] h-[17px]" strokeWidth={1.5} />
            </button>
          )}
        </header>

        {/* Independently Scrolling Nav (5px flush scrollbar) */}
        <nav className="ws-sidebar-nav flex-1 overflow-y-auto overflow-x-hidden min-h-0 -mr-[10px] pr-[5px]">
          {/* Primary Navigation Group (compact spacing) */}
          <div className="space-y-[1px]">
            {/* 1. New Chat */}
            <button
              type="button"
              onClick={() => {
                guardNavigationAction(
                  t(
                    'workspace.handoff.unsavedNewChat',
                    'You have unsaved edits in the open application pane. Starting a new chat will discard them.'
                  ),
                  () => {
                    closeOverlays();
                    startNewChat();
                    navigate('/');
                  }
                );
              }}
              title={t('workspace.nav.newChat', 'New Chat')}
              aria-label={t('workspace.nav.newChat', 'New Chat')}
              className={`group w-full min-h-[34px] px-[10px] py-[6px] rounded-[10px] flex items-center gap-[10px] text-[14px] text-left hover:bg-[var(--ws-hover)] transition-colors ${
                isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
              } ${
                isWorkspaceRoute && !activeConversation && !location.search
                  ? 'bg-[var(--ws-hover)] text-[var(--ws-ink)] font-medium'
                  : 'text-[var(--ws-nav-ink)] font-normal'
              }`}
            >
              <SquarePen
                className="w-[17px] h-[17px] flex-none text-[var(--ws-icon)] group-hover:text-[var(--ws-ink)] transition-colors"
                strokeWidth={1.5}
              />
              {(!isMini || isSmallScreen) && <span className="truncate">{t('workspace.nav.newChat', 'New Chat')}</span>}
            </button>

            {/* 2. App Store (Direct Link to /apps/store) */}
            <button
              type="button"
              onClick={() => go('/apps/store')}
              title={t('workspace.nav.appStore', 'App Store')}
              aria-label={t('workspace.nav.appStore', 'App Store')}
              className={`group w-full min-h-[34px] px-[10px] py-[6px] rounded-[10px] flex items-center gap-[10px] text-[14px] text-left hover:bg-[var(--ws-hover)] transition-colors ${
                isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
              } ${
                location.pathname.startsWith('/apps/store')
                  ? 'bg-[var(--ws-hover)] text-[var(--ws-ink)] font-medium'
                  : 'text-[var(--ws-nav-ink)] font-normal'
              }`}
            >
              <Store
                className="w-[17px] h-[17px] flex-none text-[var(--ws-icon)] group-hover:text-[var(--ws-ink)] transition-colors"
                strokeWidth={1.5}
              />
              {(!isMini || isSmallScreen) && (
                <span className="truncate">{t('workspace.nav.appStore', 'App Store')}</span>
              )}
            </button>

            {/* 3. Workspaces (Preview) */}
            <button
              type="button"
              onClick={() => go('/workspace?preview=workspaces')}
              title={t('workspace.nav.workspaces', 'Workspaces')}
              aria-label={t('workspace.nav.workspaces', 'Workspaces')}
              className={`group w-full min-h-[34px] px-[10px] py-[6px] rounded-[10px] flex items-center gap-[10px] text-[14px] text-[var(--ws-nav-ink)] font-normal text-left hover:bg-[var(--ws-hover)] transition-colors ${
                isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
              }`}
            >
              <Folder
                className="w-[17px] h-[17px] flex-none text-[var(--ws-icon)] group-hover:text-[var(--ws-ink)] transition-colors"
                strokeWidth={1.5}
              />
              {(!isMini || isSmallScreen) && (
                <span className="truncate">{t('workspace.nav.workspaces', 'Workspaces')}</span>
              )}
            </button>

            {/* 4. Saved Views (Preview) */}
            <button
              type="button"
              onClick={() => go('/workspace?preview=saved-views')}
              title={t('workspace.nav.savedViews', 'Saved Views')}
              aria-label={t('workspace.nav.savedViews', 'Saved Views')}
              className={`group w-full min-h-[34px] px-[10px] py-[6px] rounded-[10px] flex items-center gap-[10px] text-[14px] text-[var(--ws-nav-ink)] font-normal text-left hover:bg-[var(--ws-hover)] transition-colors ${
                isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
              }`}
            >
              <Bookmark
                className="w-[17px] h-[17px] flex-none text-[var(--ws-icon)] group-hover:text-[var(--ws-ink)] transition-colors"
                strokeWidth={1.5}
              />
              {(!isMini || isSmallScreen) && (
                <span className="truncate">{t('workspace.nav.savedViews', 'Saved Views')}</span>
              )}
            </button>

            {/* 5. Tasks (Preview) */}
            <button
              type="button"
              onClick={() => go('/workspace?preview=tasks')}
              title={t('workspace.nav.tasks', 'Tasks')}
              aria-label={t('workspace.nav.tasks', 'Tasks')}
              className={`group w-full min-h-[34px] px-[10px] py-[6px] rounded-[10px] flex items-center gap-[10px] text-[14px] text-[var(--ws-nav-ink)] font-normal text-left hover:bg-[var(--ws-hover)] transition-colors ${
                isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
              }`}
            >
              <CheckCircle2
                className="w-[17px] h-[17px] flex-none text-[var(--ws-icon)] group-hover:text-[var(--ws-ink)] transition-colors"
                strokeWidth={1.5}
              />
              {(!isMini || isSmallScreen) && <span className="truncate">{t('workspace.nav.tasks', 'Tasks')}</span>}
            </button>

            {/* 6. Approvals (Preview) */}
            <button
              type="button"
              onClick={() => go('/workspace?preview=approvals')}
              title={t('workspace.nav.approvals', 'Approvals')}
              aria-label={t('workspace.nav.approvals', 'Approvals')}
              className={`group w-full min-h-[34px] px-[10px] py-[6px] rounded-[10px] flex items-center gap-[10px] text-[14px] text-[var(--ws-nav-ink)] font-normal text-left hover:bg-[var(--ws-hover)] transition-colors ${
                isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
              }`}
            >
              <ShieldCheck
                className="w-[17px] h-[17px] flex-none text-[var(--ws-icon)] group-hover:text-[var(--ws-ink)] transition-colors"
                strokeWidth={1.5}
              />
              {(!isMini || isSmallScreen) && (
                <span className="truncate">{t('workspace.nav.approvals', 'Approvals')}</span>
              )}
            </button>

            {/* 7. System Administration */}
            <button
              type="button"
              onClick={(e) => openAdminFlyout(e.currentTarget)}
              title={t('workspace.nav.systemAdmin', 'System Administration')}
              aria-label={t('workspace.nav.systemAdmin', 'System Administration')}
              aria-expanded={activeFlyout === 'admin'}
              className={`group w-full min-h-[34px] px-[10px] py-[6px] rounded-[10px] flex items-center gap-[10px] text-[14px] text-left hover:bg-[var(--ws-hover)] transition-colors ${
                isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
              } ${
                activeFlyout === 'admin'
                  ? 'bg-[var(--ws-hover)] text-[var(--ws-ink)] font-medium'
                  : 'text-[var(--ws-nav-ink)] font-normal'
              }`}
            >
              <SlidersHorizontal
                className="w-[17px] h-[17px] flex-none text-[var(--ws-icon)] group-hover:text-[var(--ws-ink)] transition-colors"
                strokeWidth={1.5}
              />
              {(!isMini || isSmallScreen) && (
                <span className="truncate">{t('workspace.nav.systemAdmin', 'System Administration')}</span>
              )}
            </button>
          </div>

          {/* Pinned & Recent Sections — clear visual separation from primary nav */}
          {(!isMini || isSmallScreen) && (
            <>
              <div className="mt-[28px] mb-[6px] mx-[10px] text-[11.5px] font-medium tracking-[0.02em] text-[var(--ws-muted)]">
                {t('workspace.nav.pinned', 'Pinned')}
              </div>
              {pinnedConversations.length === 0 ? (
                <div className="px-[10px] py-1 text-[12.5px] text-[var(--ws-muted)]/80">
                  {t('workspace.nav.noPinned', 'No pinned items yet')}
                </div>
              ) : (
                <div className="space-y-[1px]">
                  {pinnedConversations.map((conv) => renderConversationRow(conv, true))}
                </div>
              )}

              <div className="mt-[20px] mb-[6px] mx-[10px] text-[11.5px] font-medium tracking-[0.02em] text-[var(--ws-muted)]">
                {t('workspace.nav.recent', 'Recent')}
              </div>
              {recentConversations.length === 0 ? (
                <div className="px-[10px] py-1 text-[12.5px] text-[var(--ws-muted)]/80">
                  {t('workspace.nav.noRecent', 'No conversations yet')}
                </div>
              ) : (
                <div className="space-y-[1px]">
                  {recentConversations.map((conv) => renderConversationRow(conv, false))}
                </div>
              )}
            </>
          )}
        </nav>

        {/* Fixed Account Footer with In-Sidebar Account Popover (ChatGPT-style) */}
        <footer className="relative border-t border-[var(--ws-line)] pt-[8px] mt-1">
          {activeFlyout === 'account' && (
            <div
              ref={accountMenuRef}
              role="menu"
              aria-label={t('workspace.account.ariaLabel', 'Account and notifications')}
              className={
                isMini && !isSmallScreen
                  ? 'fixed left-[69px] bottom-[10px] w-[248px] z-50 p-[6px] rounded-[14px] border border-[var(--ws-line)] bg-[var(--ws-surface)] text-[var(--ws-ink)] shadow-[0_8px_30px_rgba(0,0,0,0.12)]'
                  : 'absolute bottom-[calc(100%+6px)] left-0 right-0 z-50 p-[6px] rounded-[14px] border border-[var(--ws-line)] bg-[var(--ws-surface)] text-[var(--ws-ink)] shadow-[0_8px_30px_rgba(0,0,0,0.12)]'
              }
            >
              {/* Profile Header Row */}
              <button
                type="button"
                role="menuitem"
                onClick={() => go('/account')}
                className="w-full px-[10px] py-[8px] rounded-[10px] flex items-center gap-[10px] text-left hover:bg-[var(--ws-hover)] transition-colors"
              >
                <span className="w-[30px] h-[30px] rounded-full bg-[#dceeff] dark:bg-[#1e3a5f] text-[#155399] dark:text-[#83c5ff] font-medium text-[12px] flex items-center justify-center flex-none">
                  {initials}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[13.5px] font-medium truncate text-[var(--ws-ink)]">
                    {user?.fullName || user?.email || 'User'}
                  </span>
                  <span className="block text-[11.5px] truncate text-[var(--ws-muted)]">
                    {t('workspace.account.profile', 'Account')} · {siteName}
                  </span>
                </span>
                <ChevronRight className="w-[15px] h-[15px] text-[var(--ws-muted)] flex-none" strokeWidth={1.5} />
              </button>

              <hr className="my-[6px] mx-[6px] border-t border-[var(--ws-line)]" />

              {accountFlyoutItems.map((item) => (
                <div key={item.id}>
                  {item.dividerBefore && <hr className="my-[6px] mx-[6px] border-t border-[var(--ws-line)]" />}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={item.onSelect}
                    className="w-full min-h-[34px] px-[10px] py-[6px] rounded-[9px] flex items-center gap-[10px] text-[13.5px] text-[var(--ws-nav-ink)] hover:text-[var(--ws-ink)] text-left hover:bg-[var(--ws-hover)] transition-colors"
                  >
                    {item.icon}
                    <span className="truncate flex-1">{item.label}</span>
                    {item.badge && (
                      <span className="px-1.5 py-0.5 rounded-full text-[11px] font-medium bg-[#dceeff] dark:bg-[#1e3a5f] text-[#155399] dark:text-[#83c5ff]">
                        {item.badge}
                      </span>
                    )}
                  </button>
                </div>
              ))}
            </div>
          )}

          <button
            ref={accountBtnRef}
            type="button"
            onClick={toggleAccountPopover}
            aria-label={t('workspace.account.ariaLabel', 'Account and notifications')}
            aria-expanded={activeFlyout === 'account'}
            className={`w-full p-[7px] rounded-[10px] flex items-center gap-[10px] hover:bg-[var(--ws-hover)] transition-colors ${
              isMini && !isSmallScreen ? 'justify-center px-[3px]' : ''
            } ${activeFlyout === 'account' ? 'bg-[var(--ws-hover)]' : ''}`}
          >
            <span className="relative w-[32px] h-[32px] rounded-full bg-[#dceeff] dark:bg-[#1e3a5f] text-[#155399] dark:text-[#83c5ff] font-medium text-[12px] flex items-center justify-center flex-none">
              {initials}
              {unreadCount > 0 && (
                <span className="absolute right-0 top-0 w-[8px] h-[8px] rounded-full bg-[#168bea] border-2 border-[var(--ws-sidebar-bg)]" />
              )}
            </span>
            {(!isMini || isSmallScreen) && (
              <span className="min-w-0 flex-1 text-left">
                <span className="block text-[13.5px] font-medium truncate text-[var(--ws-ink)]">
                  {user?.fullName || user?.email || 'User'}
                </span>
                <span className="block text-[11.5px] truncate text-[var(--ws-muted)]">{siteName}</span>
              </span>
            )}
          </button>
        </footer>
      </aside>

      {/* Compact System Administration Flyout (6 items + nested System submenu) */}
      {activeFlyout === 'admin' && (
        <div
          ref={flyoutRef}
          role="menu"
          style={
            isSmallScreen
              ? { bottom: 8, left: 8, width: 'calc(100% - 16px)' }
              : { left: sidebarWidthPx + 6, top: flyoutTop, width: 244 }
          }
          className="fixed z-50 p-[6px] rounded-[14px] border border-[var(--ws-line)] bg-[var(--ws-surface)] text-[var(--ws-ink)] shadow-[0_8px_30px_rgba(0,0,0,0.12)]"
        >
          {adminFlyoutItems.map((item) => {
            const hasChildren = Boolean(item.children && item.children.length > 0);
            return (
              <div
                key={item.id}
                className="relative"
                onMouseEnter={() => {
                  if (!isSmallScreen) setIsSystemSubOpen(hasChildren);
                }}
              >
                {item.dividerBefore && <hr className="my-[6px] mx-[6px] border-t border-[var(--ws-line)]" />}
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup={hasChildren ? 'menu' : undefined}
                  aria-expanded={hasChildren ? isSystemSubOpen : undefined}
                  onClick={() => {
                    if (hasChildren) {
                      setIsSystemSubOpen((v) => !v);
                    } else if (item.onSelect) {
                      item.onSelect();
                    }
                  }}
                  className={`w-full min-h-[34px] px-[10px] py-[6px] rounded-[9px] flex items-center gap-[10px] text-[13.5px] text-[var(--ws-nav-ink)] hover:text-[var(--ws-ink)] text-left hover:bg-[var(--ws-hover)] transition-colors ${
                    hasChildren && isSystemSubOpen ? 'bg-[var(--ws-hover)] text-[var(--ws-ink)]' : ''
                  }`}
                >
                  {item.icon}
                  <span className="truncate flex-1">{item.label}</span>
                  {hasChildren && (
                    <ChevronRight
                      className={`w-[15px] h-[15px] text-[var(--ws-muted)] flex-none transition-transform ${
                        isSmallScreen && isSystemSubOpen ? 'rotate-90' : ''
                      }`}
                      strokeWidth={1.5}
                    />
                  )}
                </button>

                {/* Nested System Submenu */}
                {hasChildren && isSystemSubOpen && item.children && (
                  <div
                    role="menu"
                    className={
                      isSmallScreen
                        ? 'mt-1 ml-4 pl-2 border-l border-[var(--ws-line)] space-y-0.5'
                        : 'absolute left-[calc(100%+8px)] bottom-0 w-[236px] p-[6px] rounded-[14px] border border-[var(--ws-line)] bg-[var(--ws-surface)] text-[var(--ws-ink)] shadow-[0_8px_30px_rgba(0,0,0,0.12)]'
                    }
                  >
                    {item.children.map((child) => (
                      <div key={child.id}>
                        {child.dividerBefore && <hr className="my-[6px] mx-[6px] border-t border-[var(--ws-line)]" />}
                        <button
                          type="button"
                          role="menuitem"
                          onClick={child.onSelect}
                          className="w-full min-h-[34px] px-[10px] py-[6px] rounded-[9px] flex items-center gap-[10px] text-[13.5px] text-[var(--ws-nav-ink)] hover:text-[var(--ws-ink)] text-left hover:bg-[var(--ws-hover)] transition-colors"
                        >
                          {child.icon}
                          <span className="truncate flex-1">{child.label}</span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Conversation Context Menu (Pin, Copy Link, Rename, Delete) */}
      {convMenu && (
        <div
          ref={convMenuRef}
          role="menu"
          style={{ top: convMenu.top, left: convMenu.left, width: 212 }}
          className="fixed z-50 p-[6px] rounded-[14px] border border-[var(--ws-line)] bg-[var(--ws-surface)] text-[var(--ws-ink)] shadow-[0_8px_30px_rgba(0,0,0,0.12)]"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              togglePinConversation(convMenu.conv.id);
              setConvMenu(null);
            }}
            className="w-full min-h-[34px] px-[10px] py-[6px] rounded-[9px] flex items-center gap-[10px] text-[13.5px] text-[var(--ws-nav-ink)] hover:text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors"
          >
            {pinnedIds.includes(convMenu.conv.id) ? (
              <PinOff className="w-[15px] h-[15px] text-[var(--ws-icon)]" strokeWidth={1.5} />
            ) : (
              <Pin className="w-[15px] h-[15px] text-[var(--ws-icon)]" strokeWidth={1.5} />
            )}
            <span className="truncate">
              {pinnedIds.includes(convMenu.conv.id)
                ? t('workspace.chat.unpin', 'Unpin')
                : t('workspace.chat.pin', 'Pin')}
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              void handleCopyConversationLink(convMenu.conv.id);
              setConvMenu(null);
            }}
            className="w-full min-h-[34px] px-[10px] py-[6px] rounded-[9px] flex items-center gap-[10px] text-[13.5px] text-[var(--ws-nav-ink)] hover:text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors"
          >
            {copiedConvId === convMenu.conv.id ? (
              <Check className="w-[15px] h-[15px] text-emerald-600" strokeWidth={1.75} />
            ) : (
              <Link2 className="w-[15px] h-[15px] text-[var(--ws-icon)]" strokeWidth={1.5} />
            )}
            <span className="truncate">
              {copiedConvId === convMenu.conv.id
                ? t('workspace.chat.linkCopied', 'Link copied')
                : t('workspace.chat.copyLink', 'Copy link')}
            </span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setRenamingId(convMenu.conv.id);
              setRenameValue(convMenu.conv.title);
              setConvMenu(null);
            }}
            className="w-full min-h-[34px] px-[10px] py-[6px] rounded-[9px] flex items-center gap-[10px] text-[13.5px] text-[var(--ws-nav-ink)] hover:text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors"
          >
            <Pencil className="w-[15px] h-[15px] text-[var(--ws-icon)]" strokeWidth={1.5} />
            <span className="truncate">{t('workspace.chat.rename', 'Rename')}</span>
          </button>

          <hr className="my-[6px] mx-[6px] border-t border-[var(--ws-line)]" />

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const id = convMenu.conv.id;
              setConvMenu(null);
              void deleteConversation(id);
            }}
            className="w-full min-h-[34px] px-[10px] py-[6px] rounded-[9px] flex items-center gap-[10px] text-[13.5px] text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors"
          >
            <Trash2 className="w-[15px] h-[15px]" strokeWidth={1.5} />
            <span className="truncate">{t('workspace.chat.delete', 'Delete')}</span>
          </button>
        </div>
      )}

      {/* Search Modal (Ctrl/Cmd+K) */}
      {isSearchOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/30 flex items-start justify-center pt-[12vh] p-4"
          onClick={() => setIsSearchOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t('workspace.nav.search', 'Search')}
            className="w-full max-w-[500px] rounded-[14px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-[14px] shadow-2xl space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center gap-2">
              <input
                ref={searchInputRef}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('workspace.search.placeholder', 'Search conversations, apps, and settings…')}
                className="w-full px-3 py-2 rounded-[10px] bg-[var(--ws-hover)] text-[var(--ws-ink)] text-[14px] outline-none focus:ring-2 focus:ring-[var(--ws-brand)]"
              />
              <button
                type="button"
                onClick={() => setIsSearchOpen(false)}
                className="p-2 rounded-[9px] hover:bg-[var(--ws-hover)] text-[var(--ws-muted)]"
                aria-label={t('common.close', 'Close')}
              >
                <X className="w-4 h-4" strokeWidth={1.5} />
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
                    className="w-full px-3 py-2 rounded-[9px] flex items-center justify-between gap-2 text-left text-[13.5px] text-[var(--ws-nav-ink)] hover:text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]"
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

      {/* Main Content Area (Zero Global Header; edge-to-edge on Workspace for flush scrollbar) */}
      <main
        className={`flex-1 min-w-0 relative flex flex-col ${
          isWorkspaceRoute
            ? 'overflow-hidden p-0 bg-[var(--ws-bg)]'
            : 'overflow-y-auto p-4 sm:p-6 bg-[#f8fafc] dark:bg-[#1c1c1e]'
        } ${isSmallScreen ? 'pt-[54px]' : ''}`}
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
                      className={`px-3 py-1.5 rounded-[9px] text-[13.5px] transition-colors ${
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
