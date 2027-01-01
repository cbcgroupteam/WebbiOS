import { useState, useEffect, useMemo, useRef, createContext, useContext } from 'react';
import { createBrowserRouter, RouterProvider, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import type { Location } from 'react-router-dom';
import Login from './pages/Login';
import ForgotPassword from './pages/ForgotPassword';
import SetupOwnerPage from './pages/SetupOwnerPage';
import TimelinePage from './pages/timeline/TimelinePage';
import WorkspacePage from './pages/workspace/WorkspacePage';
import { WorkspaceProvider } from './contexts/WorkspaceContext';
import { TimelineProvider } from './contexts/TimelineContext';
import { LifecycleProvider } from './contexts/LifecycleContext';
import { webbios, resolveApiUrl, getRuntimeConfig, isRuntimeConfigInitialized } from './api';
import { resolveSafeMediaUrl } from './utils/security';
import { decodeSettingsMap, resolveEffectiveLanguage, toBooleanSetting } from './utils/settings-codec';
import { isSettingsDialogPath } from './utils/settings-routing';
import i18n, { getSavedUserLanguage } from './i18n';
import { DashboardLayout } from './layouts/DashboardLayout';
import { SettingsDialog } from './components/settings/SettingsDialog';
import { Loading, ToastProvider, ThemeProvider } from '@webbios/ui';

// --- Simple Auth Context ---
interface AuthContextType {
  isAuthenticated: boolean;
  token: string | null;
  user: any | null;
  permissions: string[];
  login: (token: string, refreshToken: string, rememberMe: boolean) => Promise<boolean>;
  logout: (options?: { skipServerRevoke?: boolean }) => Promise<void>;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  isAuthenticated: false,
  token: null,
  user: null,
  permissions: [],
  login: async () => false,
  logout: async () => {},
  refreshUser: async () => {}
});

export const useAuth = () => useContext(AuthContext);

export const PublicSettingsContext = createContext<any>({});
export const SettingsOverlayOpenContext = createContext<boolean>(false);
const BackgroundPathContext = createContext<string | undefined>(undefined);

import MenusPage from './pages/system/MenusPage';
import { CloudflareQuotasPage } from './pages/WebbiOS/CloudflareQuotasPage';
import RolesPage from './pages/system/RolesPage';
import { UpdatesPage } from './pages/WebbiOS/UpdatesPage';
import MediaPage from './pages/media/MediaPage';
import AppsStorePage from './pages/apps/AppsStorePage';
import UsersPage from './pages/system/UsersPage';
import AuditLogsPage from './pages/system/AuditLogsPage';
import DomainsPage from './pages/system/DomainsPage';
import ApiKeysPage from './pages/system/ApiKeysPage';
import AppContainer from './pages/apps/AppContainer';
import ThemesPage from './pages/themes/ThemesPage';

/**
 * UI route visibility guard ONLY.
 * Server-side Core API `authMiddleware` + `checkPermission` remain the sole authoritative
 * authorization enforcement boundary.
 */
export function hasRouteAccess(
  user: { role?: string | null } | null,
  permissions: string[],
  requiredPermission?: string
): boolean {
  if (!user) return false;
  if (!requiredPermission) return true;
  if (user.role === 'owner') return true;
  return Array.isArray(permissions) && permissions.includes(requiredPermission);
}

const ProtectedRoute = ({
  children,
  requiredPermission,
}: {
  children: React.ReactNode;
  requiredPermission?: string;
}) => {
  const { isAuthenticated, user, permissions } = useAuth();
  const settings = useContext(PublicSettingsContext);
  const backgroundPathname = useContext(BackgroundPathContext);
  const location = useLocation();

  if (!isAuthenticated || !user) return <Navigate to="/login" state={{ from: location }} replace />;

  if (toBooleanSetting(settings['site.maintenance'])) {
     if (user?.role !== 'owner' && user?.role !== 'admin') {
        return (
          <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-slate-900">
            <div className="text-center p-8 max-w-md">
              <div className="w-16 h-16 mx-auto bg-blue-100 dark:bg-blue-900/30 rounded-full flex items-center justify-center mb-6">
                <svg className="w-8 h-8 text-blue-600 dark:text-blue-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                </svg>
              </div>
              <h1 className="text-2xl font-bold text-gray-900 dark:text-white mb-2">Hệ thống đang bảo trì</h1>
              <p className="text-gray-500 dark:text-slate-400">Chúng tôi đang tiến hành nâng cấp hệ thống. Vui lòng quay lại sau ít phút.</p>
            </div>
          </div>
        );
     }
  }

  if (!hasRouteAccess(user, permissions, requiredPermission)) {
    return (
      <DashboardLayout backgroundPathname={backgroundPathname}>
        <div className="p-8 text-center">
          <h2 className="text-xl font-semibold text-gray-900 dark:text-white mb-2">403 — Access Denied</h2>
          <p className="text-sm text-gray-500 dark:text-slate-400">You do not have permission to access this section.</p>
        </div>
      </DashboardLayout>
    );
  }

  return <DashboardLayout backgroundPathname={backgroundPathname}>{children}</DashboardLayout>;
};

const DEFAULT_BACKGROUND_LOCATION: Location = {
  pathname: '/',
  search: '',
  hash: '',
  state: null,
  key: 'default',
};

const NON_DASHBOARD_BG_PATHS = new Set([
  '/login',
  '/forgot-password',
  '/setup-owner',
  '/webbios/updates',
]);

function AppRoutes() {
  const location = useLocation();
  const { isAuthenticated, user } = useAuth();
  const settings = useContext(PublicSettingsContext);
  const isSettingsOverlay = isSettingsDialogPath(location.pathname);
  const lastNonSettingsRef = useRef<Location | null>(null);

  if (!isSettingsOverlay && !NON_DASHBOARD_BG_PATHS.has(location.pathname)) {
    lastNonSettingsRef.current = location;
  }

  const stateBg = (location.state as { backgroundLocation?: Location } | null)?.backgroundLocation;
  const effectiveBackground: Location = isSettingsOverlay
    ? stateBg && !isSettingsDialogPath(stateBg.pathname) && !NON_DASHBOARD_BG_PATHS.has(stateBg.pathname)
      ? stateBg
      : lastNonSettingsRef.current || DEFAULT_BACKGROUND_LOCATION
    : location;

  const isMaintenanceBlocked =
    toBooleanSetting(settings['site.maintenance']) &&
    user?.role !== 'owner' &&
    user?.role !== 'admin';

  const isSettingsDialogOpen = isSettingsOverlay && isAuthenticated && Boolean(user) && !isMaintenanceBlocked;

  return (
    <SettingsOverlayOpenContext.Provider value={isSettingsDialogOpen}>
    <BackgroundPathContext.Provider value={effectiveBackground.pathname}>
      <Routes location={effectiveBackground}>
        <Route path="/login" element={<Login />} />
        <Route path="/forgot-password" element={<ForgotPassword />} />
        <Route path="/setup-owner" element={<SetupOwnerPage />} />
        <Route path="/" element={<ProtectedRoute><TimelinePage /></ProtectedRoute>} />
        <Route path="/c/:conversationId" element={<ProtectedRoute><WorkspacePage /></ProtectedRoute>} />
        <Route path="/products" element={<Navigate to="/" replace />} />
        <Route path="/settings/security" element={<Navigate to="/" replace />} />
        <Route path="/settings/webhooks" element={<Navigate to="/" replace />} />
        <Route path="/settings/domains" element={<ProtectedRoute requiredPermission="settings:view"><DomainsPage /></ProtectedRoute>} />
        <Route path="/settings" element={<Navigate to="/settings/account" replace />} />
        <Route path="/account" element={<Navigate to="/settings/account" replace />} />
        <Route path="/system/menus" element={<ProtectedRoute requiredPermission="menus:view"><MenusPage /></ProtectedRoute>} />
        <Route path="/system/permissions" element={<Navigate to="/system/roles" replace />} />
        <Route path="/system/roles" element={<ProtectedRoute requiredPermission="roles:view"><RolesPage /></ProtectedRoute>} />
        <Route path="/system/roles/create" element={<ProtectedRoute requiredPermission="roles:manage"><Navigate to="/system/roles" replace /></ProtectedRoute>} />
        <Route path="/system/roles/:id" element={<ProtectedRoute requiredPermission="roles:manage"><Navigate to="/system/roles" replace /></ProtectedRoute>} />
        <Route path="/platform/licenses" element={<Navigate to="/" replace />} />
        <Route path="/platform/shops" element={<Navigate to="/" replace />} />
        <Route path="/platform/versions" element={<Navigate to="/" replace />} />
        <Route path="/webbios/updates" element={<UpdatesPage />} />
        <Route path="/webbios/backup-restore" element={<Navigate to="/" replace />} />
        <Route path="/webbios/cloudflare-quotas" element={<ProtectedRoute requiredPermission="settings:view"><CloudflareQuotasPage /></ProtectedRoute>} />
        <Route path="/media" element={<ProtectedRoute requiredPermission="media:view"><MediaPage /></ProtectedRoute>} />
        <Route path="/apps" element={<ProtectedRoute requiredPermission="apps:view"><Navigate to="/apps/store?filter=installed" replace /></ProtectedRoute>} />
        <Route path="/apps/installed" element={<ProtectedRoute requiredPermission="apps:view"><Navigate to="/apps/store?filter=installed" replace /></ProtectedRoute>} />
        <Route path="/apps/updates" element={<ProtectedRoute requiredPermission="apps:view"><Navigate to="/apps/store?filter=updates" replace /></ProtectedRoute>} />
        <Route path="/apps/store" element={<ProtectedRoute requiredPermission="apps:view"><AppsStorePage /></ProtectedRoute>} />
        <Route path="/workspace" element={<ProtectedRoute><WorkspacePage /></ProtectedRoute>} />
        <Route path="/apps/:appSlug/*" element={<ProtectedRoute><AppContainer /></ProtectedRoute>} />
        <Route path="/users" element={<ProtectedRoute requiredPermission="users:view"><UsersPage /></ProtectedRoute>} />
        <Route path="/users/create" element={<ProtectedRoute requiredPermission="users:manage"><Navigate to="/users" replace /></ProtectedRoute>} />
        <Route path="/users/:id/edit" element={<ProtectedRoute requiredPermission="users:manage"><Navigate to="/users" replace /></ProtectedRoute>} />
        <Route path="/audit" element={<ProtectedRoute requiredPermission="audit:view"><AuditLogsPage /></ProtectedRoute>} />
        <Route path="/system/cron-jobs" element={<Navigate to="/" replace />} />
        <Route path="/api-keys" element={<ProtectedRoute requiredPermission="api_keys:view"><ApiKeysPage /></ProtectedRoute>} />
        <Route path="/notifications" element={<Navigate to="/" replace />} />
        <Route path="/themes" element={<ProtectedRoute requiredPermission="apps:view"><ThemesPage /></ProtectedRoute>} />
        <Route path="/themes/:themeId/builder" element={<Navigate to="/themes" replace />} />

        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>

      {isSettingsDialogOpen && (
        <SettingsDialog backgroundLocation={effectiveBackground} />
      )}
    </BackgroundPathContext.Provider>
    </SettingsOverlayOpenContext.Provider>
  );
}

import { useTranslation } from 'react-i18next';

const getToken = (key: string) => localStorage.getItem(key) || sessionStorage.getItem(key);
const setToken = (key: string, value: string, remember: boolean) => {
  if (remember) {
    localStorage.setItem(key, value);
  } else {
    sessionStorage.setItem(key, value);
  }
};
const removeToken = (key: string) => {
  localStorage.removeItem(key);
  sessionStorage.removeItem(key);
};

function App() {
  const { t } = useTranslation();
  const [isAuthenticated, setIsAuthenticated] = useState(() => !!getToken('webbios_token'));
  const [token, setTokenState] = useState<string | null>(() => getToken('webbios_token'));
  const [, setRefreshTokenState] = useState<string | null>(() => getToken('webbios_refresh_token'));
  const [user, setUser] = useState<any>(null);
  const [permissions, setPermissions] = useState<string[]>([]);
  const [isInitializing, setIsInitializing] = useState(true);
  const [authGeneration, setAuthGeneration] = useState(0);
  const [publicSettings, setPublicSettings] = useState<any>({});
  const logoutInFlightRef = useRef(false);
  const authGenerationRef = useRef(0);
  const activeSessionRef = useRef(!!getToken('webbios_token'));
  const rememberSessionRef = useRef(!!localStorage.getItem('webbios_token'));

  // Initialize SDK with tokens and setup generation-fenced auto-refresh listener
  useEffect(() => {
    const savedToken = getToken('webbios_token');
    const savedRefresh = getToken('webbios_refresh_token');

    if (savedToken && savedRefresh) {
      webbios.client.setSessionTokens(savedToken, savedRefresh);
      activeSessionRef.current = true;
    } else if (savedToken) {
      webbios.setToken(savedToken);
      activeSessionRef.current = true;
    } else {
      webbios.client.clearAuth();
      activeSessionRef.current = false;
    }

    webbios.onTokensRefreshed((newAccess, newRefresh) => {
      // Fence persistence strictly against concurrent logout or account switch
      if (!activeSessionRef.current || logoutInFlightRef.current) {
        return;
      }
      const remember = rememberSessionRef.current;
      removeToken('webbios_token');
      removeToken('webbios_refresh_token');
      setToken('webbios_token', newAccess, remember);
      setToken('webbios_refresh_token', newRefresh, remember);
      setTokenState(newAccess);
      setRefreshTokenState(newRefresh);
    });
  }, []);

  const fetchPublicSettings = async () => {
    try {
      const publicEndpoint = resolveApiUrl().replace('/v1/admin', '/v1/public/settings');
      const res = await fetch(publicEndpoint, { credentials: 'omit', redirect: 'manual', cache: 'no-store' });
      if (res.ok) {
        const json = await res.json();
        if (json.data) {
          const settingsData = decodeSettingsMap(json.data);
          setPublicSettings(settingsData);

          // Set document title and favicon
          if (typeof settingsData['site.name'] === 'string' && settingsData['site.name']) {
            document.title = settingsData['site.name'];
          }
          if (typeof settingsData['site.favicon'] === 'string' && settingsData['site.favicon']) {
            let cdnUrl =
              typeof settingsData['system.cdn_url'] === 'string' && settingsData['system.cdn_url']
                ? settingsData['system.cdn_url']
                : 'https://cdn.webbios.dev';
            if (cdnUrl === 'https://cdn.webbios.dev') {
              cdnUrl = resolveApiUrl().replace('/v1/admin', '/v1/public');
            }
            const safeFaviconUrl = resolveSafeMediaUrl(cdnUrl, settingsData['site.favicon']);
            if (safeFaviconUrl) {
              let link = document.querySelector("link[rel~='icon']") as HTMLLinkElement;
              if (!link) {
                link = document.createElement('link');
                link.rel = 'icon';
                document.getElementsByTagName('head')[0].appendChild(link);
              }
              link.href = safeFaviconUrl;
            }
          }

          // Language precedence: user > instance > en
          const instanceLang =
            typeof settingsData['site.language'] === 'string' ? settingsData['site.language'] : null;
          const effectiveLang = resolveEffectiveLanguage(getSavedUserLanguage(), instanceLang);
          if (i18n.language !== effectiveLang) {
            void i18n.changeLanguage(effectiveLang);
          }
        }
      }
    } catch (err) {
      console.error('Failed to load public settings', err);
    }
  };

  useEffect(() => {
    const initApp = async () => {
      await fetchPublicSettings();

      if (token) {
        await fetchUserInfo(token, authGenerationRef.current);
      } else {
        setIsInitializing(false);
      }
    };
    initApp();

    const handleSettingsUpdate = () => fetchPublicSettings();
    window.addEventListener('settingsUpdated', handleSettingsUpdate);
    return () => window.removeEventListener('settingsUpdated', handleSettingsUpdate);
  }, []);

  useEffect(() => {
    const handleForceLogout = () => {
      void logout({ skipServerRevoke: true });
    };
    window.addEventListener('auth:logout', handleForceLogout);
    
    // Configure WebbiSDK to trigger this event on 401
    webbios.onAuthError(handleForceLogout);
    
    return () => {
      window.removeEventListener('auth:logout', handleForceLogout);
    };
  }, []);

  const clearLocalAuthState = (options: { preserveSdkInFlightRefresh?: boolean } = {}) => {
    authGenerationRef.current += 1;
    setAuthGeneration(authGenerationRef.current);
    activeSessionRef.current = false;
    removeToken('webbios_token');
    removeToken('webbios_refresh_token');
    setTokenState(null);
    setRefreshTokenState(null);
    setUser(null);
    setPermissions([]);
    setIsAuthenticated(false);
    if (!options.preserveSdkInFlightRefresh) {
      webbios.client.clearAuth();
    }
  };

  const fetchUserInfo = async (t: string, expectedGeneration = authGenerationRef.current): Promise<boolean> => {
    try {
      if (authGenerationRef.current !== expectedGeneration) {
        return false;
      }
      if (!webbios.client.getAuthGeneration() && t) {
        webbios.setToken(t);
      }
      const res = await webbios.auth.me();
      if (authGenerationRef.current !== expectedGeneration || !activeSessionRef.current) {
        return false;
      }
      if (!res || !res.user) {
        clearLocalAuthState();
        return false;
      }
      setUser(res.user);
      setPermissions(res.permissions || []);
      return true;
    } catch (err) {
      console.error('Failed to fetch user info', err);
      if (authGenerationRef.current === expectedGeneration) {
        clearLocalAuthState();
      }
      return false;
    } finally {
      setIsInitializing(false);
    }
  };

  const refreshUser = async () => {
    if (token && activeSessionRef.current) {
      await fetchUserInfo(token, authGenerationRef.current);
    }
  };

  const login = async (newToken: string, newRefreshToken: string, rememberMe: boolean): Promise<boolean> => {
    authGenerationRef.current += 1;
    setAuthGeneration(authGenerationRef.current);
    const loginGen = authGenerationRef.current;
    rememberSessionRef.current = rememberMe;
    activeSessionRef.current = true;
    removeToken('webbios_token');
    removeToken('webbios_refresh_token');
    setToken('webbios_token', newToken, rememberMe);
    setToken('webbios_refresh_token', newRefreshToken, rememberMe);
    setTokenState(newToken);
    setRefreshTokenState(newRefreshToken);
    webbios.client.setSessionTokens(newToken, newRefreshToken);
    const hydrated = await fetchUserInfo(newToken, loginGen);
    if (hydrated && authGenerationRef.current === loginGen && activeSessionRef.current) {
      setIsAuthenticated(true);
      return true;
    }
    return false;
  };

  const logout = async (options: { skipServerRevoke?: boolean } = {}): Promise<void> => {
    if (logoutInFlightRef.current) return;
    logoutInFlightRef.current = true;
    // Immediately clear browser storage & UI state and advance authGeneration BEFORE server revoke
    // so any concurrent refresh callback cannot resurrect credentials while logout is in flight.
    clearLocalAuthState({ preserveSdkInFlightRefresh: !options.skipServerRevoke });
    const logoutGen = authGenerationRef.current;
    try {
      await webbios.auth.logout({ skipServerRevoke: options.skipServerRevoke }).catch(() => {
        // Local auth state is already cleared and fenced; proceed safely if server returned 401/409
      });
    } finally {
      if (authGenerationRef.current === logoutGen) {
        clearLocalAuthState();
      }
      logoutInFlightRef.current = false;
    }
  };

  const router = useMemo(
    () =>
      createBrowserRouter([
        {
          path: '*',
          element: <AppRoutes />,
        },
      ]),
    []
  );

  if (isInitializing) {
    return <Loading fullScreen text={t('common.messages.initializingSystem', 'Initializing system...')} />;
  }

  return (
    <ThemeProvider defaultTheme="system">
    <ToastProvider>
      <PublicSettingsContext.Provider value={publicSettings}>
      <AuthContext.Provider value={{ isAuthenticated, token: token, user, permissions, login, logout, refreshUser }}>
      <WorkspaceProvider
        enabled={isAuthenticated && Boolean(user?.id)}
        sessionKey={
          isAuthenticated && user?.id
            ? `${isRuntimeConfigInitialized() ? getRuntimeConfig().instanceId : 'unknown'}:${user.id}:${authGeneration}`
            : null
        }
      >
        <TimelineProvider>
        <LifecycleProvider
          enabled={isAuthenticated && Boolean(user?.id)}
          sessionKey={
            isAuthenticated && user?.id
              ? `${isRuntimeConfigInitialized() ? getRuntimeConfig().instanceId : 'unknown'}:${user.id}:${authGeneration}`
              : null
          }
        >
          <RouterProvider router={router} />
        </LifecycleProvider>
        </TimelineProvider>
      </WorkspaceProvider>
    </AuthContext.Provider>
    </PublicSettingsContext.Provider>
    </ToastProvider>
    </ThemeProvider>
  );
}

export default App;
