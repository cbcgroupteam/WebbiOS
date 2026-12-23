import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import * as LucideIcons from 'lucide-react';
import { Search, ChevronRight, ChevronDown, Menu, HelpCircle, User, PanelLeftClose, PanelLeftOpen, Bell, LogOut, Settings as SettingsIcon, Globe, Check } from 'lucide-react';
import { Breadcrumb, useTheme } from '@webbios/ui';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth, PublicSettingsContext } from '../App';
import { useContext, useEffect } from 'react';
import { webbios } from '../api';
import { useUpdateChecker } from '../hooks/useUpdateChecker';
import { CommandPalette } from '../components/CommandPalette';
import { InternalChatWidget } from '../components/InternalChatWidget';
import { SupportDrawer } from '../components/SupportDrawer';
import { DomainModeBanner } from '../components/DomainModeBanner';
import { LifecycleActivityBar } from '../components/lifecycle/LifecycleActivityBar';
import { buildSafeSupportUrl, resolveSafeMediaUrl } from '../utils/security';
import {
  ensureWorkspaceNavItem,
  findActiveAncestorIds,
  isMenuItemRouteActive,
  loadPersistedExpandedMenus,
  normalizeSidebarMenuTree,
  resolveLucideIconName,
  savePersistedExpandedMenus,
  type SidebarNavNode,
} from '../utils/sidebar-navigation';

interface LayoutProps {
  children: ReactNode;
}

type MenuItemType = SidebarNavNode & {
  title?: string;
  icon?: any;
  isActive?: boolean;
  children?: MenuItemType[];
};

export const DashboardLayout = ({ children }: LayoutProps) => {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const { user, permissions, logout } = useAuth();
  const { theme, setTheme } = useTheme();
  const { hasUpdate } = useUpdateChecker();
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(() => {
    return localStorage.getItem('webbios_sidebar_collapsed') === 'true';
  });
  const [isHoverExpanded, setIsHoverExpanded] = useState(false);
  const [isUserMenuOpen, setIsUserMenuOpen] = useState(false);
  const [isSupportDrawerOpen, setIsSupportDrawerOpen] = useState(false);
  const [supportUrl, setSupportUrl] = useState('https://wiki.webbios.dev');
  const [supportDocId, setSupportDocId] = useState<string | undefined>();
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isCmdOpen, setCmdOpen] = useState(false);
  const [isNotificationsOpen, setIsNotificationsOpen] = useState(false);
  const [notificationTab, setNotificationTab] = useState<'system' | 'internal'>('system');
  const [sysNotifs, setSysNotifs] = useState<any[]>([]);
  const [intNotifs, setIntNotifs] = useState<any[]>([]);
  const [isMobile, setIsMobile] = useState(window.innerWidth < 768);
  const [cdnUrl, setCdnUrl] = useState('https://cdn.webbios.dev');
  const [displayTimezone, setDisplayTimezone] = useState(localStorage.getItem('displayTimezone') || 'Local');
  const [activeLanguages, setActiveLanguages] = useState<any[]>([
    { code: 'vi', name: 'Tiếng Việt' },
    { code: 'en', name: 'English' }
  ]);
  const publicSettings = useContext(PublicSettingsContext);
  const siteName = publicSettings?.['site.name'] || 'WebbiOS';
  const siteLogo =
    (publicSettings?.['site.logo'] ? resolveSafeMediaUrl(cdnUrl, publicSettings['site.logo']) : null) ||
    '/favicon.svg';

  const searchParams = new URLSearchParams(location.search);
  const isHiddenHeader = searchParams.get('hideHeader') === 'true';

  useEffect(() => {
    Promise.all([
      webbios.settings.getSettings(),
      webbios.settings.getLanguages()
    ]).then(([settings, systemLangs]) => {
      if (settings['system.cdn_url']) {
        let url = settings['system.cdn_url'];
        if (url.startsWith('"')) url = JSON.parse(url);
        setCdnUrl(url);
      }

      if (settings['site.active_languages']) {
        let activeLangs = settings['site.active_languages'];
        if (typeof activeLangs === 'string') {
          try { activeLangs = JSON.parse(activeLangs); } catch (e) { }
        }
        if (Array.isArray(activeLangs) && activeLangs.length > 0) {
          const mappedLangs = activeLangs.map((al: any) => {
            const found = systemLangs.find((sl: any) => sl.code === al.code);
            return { code: al.code, name: found?.name || al.code };
          });
          setActiveLanguages(mappedLangs);
        }
      }
    }).catch(console.error);
  }, []);

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth < 768);
    const handleKeydown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
        e.preventDefault();
        setCmdOpen(true);
      }
    };
    window.addEventListener('resize', handleResize);
    window.addEventListener('keydown', handleKeydown);
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('keydown', handleKeydown);
    };
  }, []);

  useEffect(() => {
    const handleOpenSupport = (e: Event) => {
      const customEvent = e as CustomEvent;
      if (customEvent.detail?.url) {
        const checked = buildSafeSupportUrl({ url: String(customEvent.detail.url), lang: i18n.language });
        if (checked.ok) {
          setSupportUrl(checked.resolvedUrl);
        } else {
          setSupportUrl('https://wiki.webbios.dev');
        }
      }
      if (customEvent.detail?.docId) {
        setSupportDocId(String(customEvent.detail.docId));
      } else {
        setSupportDocId(undefined); // Reset if not provided
      }
      setIsSupportDrawerOpen(true);
    };
    window.addEventListener('webbios:open-support', handleOpenSupport);
    return () => window.removeEventListener('webbios:open-support', handleOpenSupport);
  }, [i18n.language]);

  const [expandedMenus, setExpandedMenus] = useState<Record<string, boolean>>(() => ({
    investigate: true,
    logExplorer: true,
    commerce: true,
    webbios: true,
    ...loadPersistedExpandedMenus(typeof window !== 'undefined' ? window.localStorage : null),
  }));
  const [dynamicMenus, setDynamicMenus] = useState<any[]>([]);

  useEffect(() => {
    const fetchMenus = async () => {
      try {
        const res = await webbios.menus.getMenus();
        setDynamicMenus(res.data || []);
      } catch (error) {
        console.error('Failed to load menus:', error);
      }
    };
    if (user) {
      fetchMenus();
    }

    const handleUpdate = () => fetchMenus();
    window.addEventListener('menusUpdated', handleUpdate);
    return () => window.removeEventListener('menusUpdated', handleUpdate);
  }, [user]);

  useEffect(() => {
    if (user) {
      webbios.notifications.getSystem().then(res => setSysNotifs(res.data || [])).catch(console.error);
      webbios.notifications.getInternal().then(res => setIntNotifs(res.data || [])).catch(console.error);
    }
  }, [user]);

  const effectivelyCollapsed = isSidebarCollapsed && !isHoverExpanded;


  const toggleMenu = (id: string) => {
    if (effectivelyCollapsed) {
      setIsSidebarCollapsed(false);
      setIsHoverExpanded(false);
    }
    setExpandedMenus((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      savePersistedExpandedMenus(typeof window !== 'undefined' ? window.localStorage : null, next);
      return next;
    });
  };

  const hasPermission = (perm?: string) => {
    if (!perm) return true;
    if (user?.role === 'owner') return true;
    return permissions?.includes(perm);
  };

  // Map API menu format to MenuItemType
  const mapApiMenu = (apiItem: any): MenuItemType => {
    const isAppGroup = Boolean(apiItem.isAppGroup);
    const resolvedIconName = resolveLucideIconName(apiItem.icon, isAppGroup ? 'Package' : undefined);
    const IconCmp = resolvedIconName ? (LucideIcons as any)[resolvedIconName] : null;

    // Determine localized label
    const currentLang = i18n.language; // 'en' or 'vi'

    let translationsObj: any = apiItem.translations;
    if (typeof translationsObj === 'string') {
      try {
        translationsObj = JSON.parse(translationsObj);
      } catch (e) {
        translationsObj = {};
      }
    }

    const rawLocalizedLabel = translationsObj?.[currentLang] || apiItem.label || apiItem.title;
    const localizedLabel =
      apiItem.path === '/apps/store' && rawLocalizedLabel === 'Apps Store' ? 'App Store' : rawLocalizedLabel;

    const isCategory = apiItem.isCategory === true || apiItem.isCategory === 1 || apiItem.is_category === true || apiItem.is_category === 1 || false;

    let iconEl = IconCmp ? <IconCmp size={16} strokeWidth={1.5} /> : null;

    if (apiItem.path === '/webbios/updates' && hasUpdate) {
      iconEl = (
        <div className="relative">
          {iconEl}
          <span className="absolute -top-1 -right-1 w-2 h-2 bg-red-500 rounded-full border border-surface"></span>
        </div>
      );
    }

    const filteredChildren = apiItem.children
      ? [...apiItem.children]
          .filter((child) => child.path !== '/apps' && child.id !== 'sys_menu_apps_installed')
          .sort((a, b) => (a.position || 0) - (b.position || 0))
          .map(mapApiMenu)
      : [];

    return {
      id: apiItem.id,
      label: localizedLabel,
      icon: iconEl,
      iconName: resolvedIconName,
      path: apiItem.path,
      appSlug: apiItem.appSlug ?? apiItem.app_slug ?? null,
      zone: apiItem.zone,
      position: apiItem.position,
      permission: apiItem.permissionSlug ?? apiItem.permission,
      translations: translationsObj && typeof translationsObj === 'object' ? translationsObj : undefined,
      isBeta: apiItem.isBeta,
      isAppGroup,
      children: filteredChildren,
      isCategory,
    };
  };

  const menuData: MenuItemType[] = normalizeSidebarMenuTree(
    ensureWorkspaceNavItem(
      dynamicMenus.map(mapApiMenu),
      t('workspace.title', 'Workspace'),
      <LucideIcons.Sparkles size={16} strokeWidth={1.5} />
    )
  );

  // Auto-expand any collapsible parent group containing the currently active route
  useEffect(() => {
    const activeAncestors = findActiveAncestorIds(menuData, location.pathname);
    if (activeAncestors.length === 0) return;
    setExpandedMenus((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of activeAncestors) {
        if (!next[id]) {
          next[id] = true;
          changed = true;
        }
      }
      if (!changed) return prev;
      savePersistedExpandedMenus(typeof window !== 'undefined' ? window.localStorage : null, next);
      return next;
    });
  }, [location.pathname, dynamicMenus]);

  const renderMenuItem = (item: MenuItemType, level: number = 0) => {
    // Permission check
    if (!hasPermission(item.permission)) return null;

    if (item.isCategory) {
      const visibleChildren = item.children?.filter(child => hasPermission(child.permission)) || [];
      return (
        <div key={item.id} className="flex flex-col space-y-0.5">
          {!effectivelyCollapsed && (
            <div className="px-3 text-[11px] font-semibold text-cf-gray-text pt-4 pb-2 text-[#6b7280] uppercase tracking-wider">
              {item.label}
            </div>
          )}
          {effectivelyCollapsed && <div className="pt-2" />}
          {visibleChildren.map(child => renderMenuItem(child, level))}
        </div>
      );
    }

    const visibleChildren = item.children?.filter(child => hasPermission(child.permission)) || [];
    const hasChildren = visibleChildren.length > 0;
    const isExpanded = Boolean(expandedMenus[item.id]);

    const isActive = item.path ? isMenuItemRouteActive(item.path, location.pathname) : Boolean(item.isActive);
    const hasActiveDescendant = hasChildren && findActiveAncestorIds([item], location.pathname).includes(item.id);

    const activeStyle = isActive && !effectivelyCollapsed
      ? 'bg-[#f3f4f6] text-[#1f2937] font-semibold dark:bg-slate-800 dark:text-slate-100'
      : hasActiveDescendant && !effectivelyCollapsed
        ? 'text-[#1f2937] dark:text-slate-100 hover:bg-[#f9fafb] dark:hover:bg-slate-800'
        : effectivelyCollapsed && (isActive || hasActiveDescendant)
          ? 'text-[#1f2937] bg-[#f3f4f6] dark:bg-slate-800 dark:text-slate-100'
          : 'text-[#6b7280] hover:bg-[#f9fafb] hover:text-[#1f2937] dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200';

    const paddingClass = level === 0 ? 'px-3' : 'pl-2.5 pr-3';

    return (
      <div key={item.id} className="flex flex-col space-y-0.5">
        <button
          type="button"
          aria-expanded={hasChildren ? isExpanded : undefined}
          aria-current={isActive ? 'page' : undefined}
          onClick={() => {
            if (hasChildren) toggleMenu(item.id);
            else if (item.path) {
              const navigatePath = item.path.startsWith('/') ? item.path : `/${item.path}`;
              navigate(navigatePath);
              if (isMobile) setIsMobileMenuOpen(false);
            }
          }}
          className={`flex items-center justify-between py-1.5 rounded-md transition-colors w-full ${paddingClass} ${activeStyle} ${effectivelyCollapsed ? 'justify-center !px-0' : ''}`}
        >
          <div className={`flex items-center truncate ${effectivelyCollapsed ? 'w-full justify-center' : 'space-x-3'}`}>
            {item.icon && <div className="flex-shrink-0 text-current opacity-80">{item.icon}</div>}
            {!item.icon && level > 0 && <div className="w-1.5 h-1.5 rounded-full bg-gray-400 dark:bg-slate-500 flex-shrink-0 mx-[5px]"></div>}

            {!effectivelyCollapsed && (
              <span className="truncate text-[13px] font-medium">{item.label}</span>
            )}
            {!effectivelyCollapsed && item.isBeta && (
              <span className="text-[10px] bg-gray-100 text-cf-gray-text px-1.5 py-0.5 rounded border border-gray-200 dark:bg-slate-800 dark:border-slate-700 dark:text-slate-300">Beta</span>
            )}
          </div>
          {!effectivelyCollapsed && hasChildren && (
            <div className="flex-shrink-0 text-cf-gray-text dark:text-slate-400">
              {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </div>
          )}
        </button>

        {!effectivelyCollapsed && hasChildren && isExpanded && (
          <div className="flex flex-col space-y-0.5 mt-0.5 ml-[19px] border-l border-cf-border dark:border-slate-800 pl-2">
            {visibleChildren.map(child => renderMenuItem(child, level + 1))}
          </div>
        )}
      </div>
    );
  };

  const getBreadcrumbItems = () => {
    const traverse = (menu: MenuItemType[], currentPath: MenuItemType[]): MenuItemType[] | null => {
      for (const item of menu) {
        if (item.path === location.pathname) {
          return [...currentPath, item];
        }
        if (item.children && item.children.length > 0) {
          const found = traverse(item.children, [...currentPath, item]);
          if (found) return found;
        }
      }
      return null;
    }
    const foundPath = traverse(menuData, []);

    if (foundPath) {
      return foundPath.map(p => ({ label: p.label, href: p.path }));
    }
    return [{ label: siteName, href: "/" }];
  };

  if (isHiddenHeader) {
    return <div className="h-screen w-full bg-white dark:bg-slate-900 overflow-hidden">{children}</div>;
  }

  return (
    <div className="flex h-screen w-full bg-background font-sans text-cf-text dark:bg-slate-950 dark:text-slate-200">
      {/* Mobile Sidebar Overlay */}
      {isMobile && isMobileMenuOpen && (
        <div
          className="fixed inset-0 bg-black/50 z-40"
          onClick={() => setIsMobileMenuOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside
        onMouseEnter={() => { if (isSidebarCollapsed && !isMobile) setIsHoverExpanded(true); }}
        onMouseLeave={() => { if (isSidebarCollapsed && !isMobile) setIsHoverExpanded(false); }}
        className={`bg-surface border-r border-cf-border flex-col flex-shrink-0 transition-all duration-300 h-full dark:bg-slate-900 dark:border-slate-800 
          ${isMobile ? 'absolute z-50' : 'relative z-20'}
          ${isMobile ? (isMobileMenuOpen ? 'flex w-64 translate-x-0' : 'hidden -translate-x-full') : 'flex'} 
          ${effectivelyCollapsed && !isMobile ? 'w-[56px]' : 'w-64'}`}
      >
        <div className="p-4 border-b border-cf-border flex items-center justify-center h-14 dark:border-slate-800">
          <div className="flex items-center space-x-3 w-full justify-center">
            <button onClick={() => navigate('/')} className="flex items-center space-x-3 w-full hover:opacity-80 transition-opacity">
              <div className="flex-shrink-0">
                <img src={siteLogo} alt={siteName} width={28} height={28} className="object-contain max-h-[28px]" onError={(e) => { e.currentTarget.src = '/favicon.svg'; }} />
              </div>
              {!effectivelyCollapsed && (
                <div className="truncate text-sm font-medium text-cf-text dark:text-white flex-1 text-left max-w-[20ch]" title={siteName}>
                  {siteName}
                </div>
              )}
            </button>
          </div>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 pb-4 thin-scrollbar">
          <div className="pt-3 pb-2">
            <button
              onClick={() => setCmdOpen(true)}
              className={`w-full flex items-center space-x-2 bg-surface border border-cf-border rounded-md px-3 py-1.5 text-[#6b7280] text-sm hover:bg-gray-50 transition-colors dark:bg-slate-800 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-700 ${effectivelyCollapsed ? 'justify-center !px-0 bg-transparent border-transparent hover:bg-cf-hover dark:hover:bg-slate-800' : ''}`}
            >
              <Search size={16} strokeWidth={1.5} className="text-[#6b7280] flex-shrink-0" />
              {!effectivelyCollapsed && (
                <>
                  <span className="flex-1 truncate text-left text-gray-500">{t('sidebar.quickSearch') || 'Quick Search...'}</span>
                  <span className="text-xs flex items-center space-x-1 text-gray-400 flex-shrink-0">
                    <span>Ctrl</span>
                    <span className="text-cf-text font-medium border border-cf-border rounded px-1.5 py-0.5 bg-background shadow-sm dark:bg-slate-800 dark:border-slate-700 dark:text-slate-300">K</span>
                  </span>
                </>
              )}
            </button>
          </div>

          <div className="space-y-0.5">
            {menuData.map(item => renderMenuItem(item))}
          </div>
        </nav>

        {/* Collapse Button */}
        <div className="p-3 border-t border-cf-border dark:border-slate-800">
          <button
            onClick={() => {
              const nextState = !isSidebarCollapsed;
              setIsSidebarCollapsed(nextState);
              localStorage.setItem('webbios_sidebar_collapsed', String(nextState));
              setIsHoverExpanded(false);
            }}
            className={`flex items-center w-full p-2 text-cf-gray-text hover:bg-cf-hover rounded-md hover:text-cf-text transition-colors ${effectivelyCollapsed ? 'justify-center' : 'justify-start space-x-3'}`}
            title={isSidebarCollapsed ? t('sidebar.expandSidebar') : t('sidebar.collapseSidebar')}
          >
            {effectivelyCollapsed ? <PanelLeftOpen size={16} strokeWidth={1.5} /> : <PanelLeftClose size={16} strokeWidth={1.5} />}
            {!effectivelyCollapsed && <span className="text-[13px] font-medium">{t('sidebar.collapseSidebar')}</span>}
          </button>
        </div>
      </aside>

      {/* Main Content */}
      <main className="flex-1 flex flex-col overflow-hidden min-w-0 bg-[#f9fafb] dark:bg-slate-950">
        <header className="h-14 bg-surface border-b border-cf-border dark:bg-slate-900 dark:border-slate-800 flex items-center justify-between px-4 lg:px-6">
          <div className="flex items-center space-x-4">
            <button
              className="md:hidden text-cf-gray-text"
              onClick={() => setIsMobileMenuOpen(true)}
            >
              <Menu size={20} />
            </button>
            <div className="hidden sm:flex items-center text-sm text-cf-gray-text space-x-2">
              <Breadcrumb items={getBreadcrumbItems()} />
            </div>
          </div>

          <div className="flex items-center space-x-4 text-sm font-medium">
            <button
              onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
              className="relative flex items-center w-14 h-8 p-1 bg-slate-200 dark:bg-slate-700 rounded-full cursor-pointer transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500/50 ring-1 ring-inset ring-transparent dark:ring-slate-600"
              title={theme === 'dark' ? "Sáng" : "Tối"}
            >
              <div className="flex-1 flex items-center justify-center z-10 text-amber-500">
                <LucideIcons.Sun size={16} />
              </div>
              <div className="flex-1 flex items-center justify-center z-10 text-slate-400 dark:text-slate-300">
                <LucideIcons.Moon size={16} />
              </div>
              <div className={`absolute left-1 top-1 w-6 h-6 bg-white dark:bg-slate-900 rounded-full shadow transform transition-transform duration-300 ease-in-out ${theme === 'dark' ? 'translate-x-[24px]' : 'translate-x-0'}`}></div>
            </button>
            <button 
              onClick={() => setIsSupportDrawerOpen(!isSupportDrawerOpen)}
              className="flex items-center space-x-2 text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
            >
              <HelpCircle size={16} strokeWidth={1.5} />
              <span>{t('header.support')}</span>
            </button>
            <div className="relative">
              <button
                onClick={() => setIsNotificationsOpen(!isNotificationsOpen)}
                className="flex items-center space-x-2 text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 relative focus:outline-none transition-colors"
              >
                <Bell size={20} strokeWidth={1.5} />
                {(sysNotifs.some(n => !n.isRead) || intNotifs.some(n => !n.isRead)) && (
                  <span className="absolute -top-1 left-2.5 w-2 h-2 bg-red-500 rounded-full border-2 border-surface dark:border-slate-900"></span>
                )}
                <span className="ml-1 font-medium">{t('header.notifications')}</span>
              </button>

              {isNotificationsOpen && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setIsNotificationsOpen(false)}></div>
                  <div className="absolute right-0 mt-2 w-80 bg-surface border border-cf-border rounded-lg shadow-lg z-50 animate-in fade-in slide-in-from-top-2 duration-200 dark:bg-slate-900 dark:border-slate-800">
                    <div className="px-4 py-3 border-b border-cf-border flex justify-between items-center rounded-t-lg bg-gray-50/50 dark:bg-slate-800/50 dark:border-slate-800">
                      <h3 className="font-semibold text-cf-text dark:text-slate-200">{t('notifications.title')}</h3>
                    </div>

                    <div className="flex border-b border-cf-border dark:border-slate-800">
                      <button
                        className={`flex-1 py-2 text-sm text-center font-medium ${notificationTab === 'system' ? 'text-blue-600 border-b-2 border-blue-600' : 'text-cf-gray-text hover:bg-gray-50 dark:hover:bg-slate-800'}`}
                        onClick={() => setNotificationTab('system')}
                      >
                        {t('notifications.tabs.system')}
                      </button>
                      <button
                        className={`flex-1 py-2 text-sm text-center font-medium ${notificationTab === 'internal' ? 'text-blue-600 border-b-2 border-blue-600' : 'text-cf-gray-text hover:bg-gray-50 dark:hover:bg-slate-800'}`}
                        onClick={() => setNotificationTab('internal')}
                      >
                        {t('notifications.tabs.internal')}
                      </button>
                    </div>

                    <div className="max-h-[300px] overflow-y-auto thin-scrollbar">
                      {(notificationTab === 'system' ? sysNotifs : intNotifs).slice(0, 5).length === 0 ? (
                        <div className="py-8 text-center text-cf-gray-text text-sm">
                          {t('notifications.empty')}
                        </div>
                      ) : (
                        (notificationTab === 'system' ? sysNotifs : intNotifs).slice(0, 5).map(n => (
                          <div key={n.id} className={`p-3 border-b border-cf-border dark:border-slate-800 hover:bg-gray-50 dark:hover:bg-slate-800/50 cursor-pointer transition-colors ${!n.isRead ? 'bg-blue-50/30 dark:bg-blue-900/10' : ''}`}
                            onClick={() => {
                              if (notificationTab === 'internal' && !n.isRead) {
                                webbios.notifications.markAsRead(n.id).then(() => {
                                  setIntNotifs(prev => prev.map(p => p.id === n.id ? { ...p, isRead: true } : p));
                                });
                              }
                              if (n.link) navigate(n.link);
                              setIsNotificationsOpen(false);
                            }}
                          >
                            <div className="flex justify-between items-start mb-1">
                              <h4 className={`text-sm pr-2 leading-tight ${!n.isRead ? 'font-semibold text-cf-text dark:text-slate-200' : 'font-medium text-gray-700 dark:text-gray-300'}`}>{n.title}</h4>
                              {!n.isRead && <span className="w-2 h-2 bg-blue-500 rounded-full mt-1.5 flex-shrink-0"></span>}
                            </div>
                            <p className="text-xs text-cf-gray-text line-clamp-2 mt-1 leading-snug">{n.content}</p>
                            <span className="text-[10px] text-gray-400 mt-2 block font-medium">
                              {new Date(n.createdAt).toLocaleDateString()}
                            </span>
                          </div>
                        ))
                      )}
                    </div>

                    <div className="p-2 border-t border-cf-border bg-gray-50/50 dark:bg-slate-800/50 dark:border-slate-800 rounded-b-lg">
                      <button
                        onClick={() => {
                          setIsNotificationsOpen(false);
                          navigate('/notifications');
                        }}
                        className="w-full py-1.5 text-sm text-blue-600 hover:bg-blue-50 hover:text-blue-700 rounded-md font-medium text-center dark:hover:bg-blue-900/20 transition-colors"
                      >
                        {t('notifications.viewAll')}
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>

            <div className="relative">
              <button
                className="flex items-center space-x-2 text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 ml-2 focus:outline-none transition-colors"
                onClick={() => setIsUserMenuOpen(!isUserMenuOpen)}
              >
                <div className="w-7 h-7 rounded-full bg-gradient-to-br from-blue-100 to-blue-200 flex items-center justify-center text-blue-700 font-bold border border-blue-200 overflow-hidden">
                  {user?.avatarUrl ? (
                    <img src={`${cdnUrl.replace(/\/$/, '')}${user.avatarUrl.startsWith('/') ? '' : '/'}${user.avatarUrl}`} className="w-full h-full object-cover" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                  ) : (
                    user?.firstName?.charAt(0) || <User size={14} />
                  )}
                </div>
              </button>

              {isUserMenuOpen && (
                <>
                  <div className="fixed inset-0 z-40" onClick={() => setIsUserMenuOpen(false)}></div>
                  <div className="absolute right-0 mt-2 w-56 bg-surface border border-cf-border rounded-lg shadow-lg z-50 animate-in fade-in slide-in-from-top-2 duration-200 dark:bg-slate-900 dark:border-slate-800">
                    <div className="px-4 py-3 border-b border-cf-border bg-gray-50/50 rounded-t-lg dark:bg-slate-800/50 dark:border-slate-800">
                      <p className="text-sm font-medium text-cf-text truncate dark:text-gray-200">{user?.firstName} {user?.lastName}</p>
                      <p className="text-xs text-gray-500 truncate mt-0.5 dark:text-gray-400">{user?.email}</p>
                    </div>
                    <div className="py-1">
                      <button
                        className="w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 flex items-center space-x-2 transition-colors dark:text-gray-300 dark:hover:bg-slate-800"
                        onClick={() => {
                          setIsUserMenuOpen(false);
                          navigate('/account');
                        }}
                      >
                        <User size={16} className="text-gray-400" />
                        <span>{t('header.account')}</span>
                      </button>
                      <button
                        className="w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 flex items-center space-x-2 transition-colors dark:text-gray-300 dark:hover:bg-slate-800"
                        onClick={() => {
                          setIsUserMenuOpen(false);
                          navigate('/settings');
                        }}
                      >
                        <SettingsIcon size={16} className="text-gray-400" />
                        <span>Cài đặt</span>
                      </button>

                      <div className="relative group mt-1 border-t border-cf-border pt-1 dark:border-slate-800">
                        <button
                          className="w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 flex items-center justify-between transition-colors dark:text-gray-300 dark:hover:bg-slate-800"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="flex items-center space-x-2">
                            <Globe size={16} className="text-gray-400" />
                            <span>Language</span>
                          </div>
                          <ChevronRight size={14} className="text-gray-400" />
                        </button>

                        <div className="absolute right-[calc(100%-4px)] top-0 w-40 bg-surface border border-cf-border rounded-lg shadow-lg hidden group-hover:block z-50 overflow-hidden dark:bg-slate-900 dark:border-slate-800">
                          {activeLanguages.map((lang) => (
                            <button
                              key={lang.code}
                              className="w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 flex items-center justify-between dark:text-gray-300 dark:hover:bg-slate-800"
                              onClick={async () => {
                                await webbios.settings.updateSettings({ 'site.language': JSON.stringify(lang.code) });
                                await i18n.changeLanguage(lang.code);
                                setIsUserMenuOpen(false);
                              }}
                            >
                              <span>{lang.name}</span>
                              {i18n.language === lang.code && <Check size={14} className="text-blue-500" />}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="relative group mt-1 border-t border-cf-border pt-1 dark:border-slate-800">
                        <button
                          className="w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 flex items-center justify-between transition-colors dark:text-gray-300 dark:hover:bg-slate-800"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="flex items-center space-x-2">
                            <LucideIcons.Clock size={16} className="text-gray-400" />
                            <span>Timezone</span>
                          </div>
                          <ChevronRight size={14} className="text-gray-400" />
                        </button>

                        <div className="absolute right-[calc(100%-4px)] top-0 w-40 bg-surface border border-cf-border rounded-lg shadow-lg hidden group-hover:block z-50 overflow-hidden dark:bg-slate-900 dark:border-slate-800">
                          {[{ val: 'UTC', label: 'Standard (UTC)' }, { val: 'Local', label: 'Local' }].map((tz) => (
                            <button
                              key={tz.val}
                              className="w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 flex items-center justify-between dark:text-gray-300 dark:hover:bg-slate-800"
                              onClick={() => {
                                setDisplayTimezone(tz.val);
                                localStorage.setItem('displayTimezone', tz.val);
                                setIsUserMenuOpen(false);
                                // A real implementation might fire an event so tables re-render
                                window.dispatchEvent(new Event('timezoneChanged'));
                              }}
                            >
                              <span>{tz.label}</span>
                              {displayTimezone === tz.val && <Check size={14} className="text-blue-500" />}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                    <div className="py-1 border-t border-cf-border dark:border-slate-800">
                      <button
                        className="w-full text-left px-4 py-2 text-sm text-red-600 hover:bg-red-50 flex items-center space-x-2 transition-colors font-medium rounded-b-lg dark:hover:bg-red-900/20"
                        onClick={async () => {
                          setIsUserMenuOpen(false);
                          await logout();
                          navigate('/login', { replace: true });
                        }}
                      >
                        <LogOut size={16} />
                        <span>{t('header.logout')}</span>
                      </button>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </header>

        <div className="flex-1 flex overflow-hidden">
          <div className="flex-1 overflow-auto p-6 md:p-8 transition-all duration-300">
            <div className="mx-auto">
              <DomainModeBanner />
              <LifecycleActivityBar />
              {children}
            </div>
          </div>
          
          <SupportDrawer 
            isOpen={isSupportDrawerOpen} 
            onClose={() => setIsSupportDrawerOpen(false)} 
            url={supportUrl}
            docId={supportDocId}
          />
        </div>
      </main>

      {/* Global Search Command Palette */}
      <CommandPalette isOpen={isCmdOpen} onClose={() => setCmdOpen(false)} />
      
      {/* Internal Chatbot Widget */}
      <InternalChatWidget />
    </div>
  );
};
