import { useState, useEffect, useRef, createContext, useContext } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import Login from './pages/Login';
import ForgotPassword from './pages/ForgotPassword';
import SetupOwnerPage from './pages/SetupOwnerPage';
import WorkspacePage from './pages/workspace/WorkspacePage';
import { WorkspaceProvider } from './contexts/WorkspaceContext';
import ProductsPage from './pages/products/ProductsPage';
import { webbios, resolveApiUrl, getRuntimeConfig, isRuntimeConfigInitialized } from './api';
import { resolveSafeMediaUrl } from './utils/security';
import i18n from './i18n';
import { DashboardLayout } from './layouts/DashboardLayout';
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

import MenusPage from './pages/system/MenusPage';
import PermissionsPage from './pages/system/PermissionsPage';
import RolesPage from './pages/system/RolesPage';
import RoleFormPage from './pages/system/RoleFormPage';
import { UpdatesPage } from './pages/WebbiOS/UpdatesPage';
import { BackupRestorePage } from './pages/WebbiOS/BackupRestorePage';
import { CloudflareQuotasPage } from './pages/WebbiOS/CloudflareQuotasPage';

const PlatformModuleUnavailable = ({ moduleName }: { moduleName: string }) => (
  <div className="p-8 text-center">
    <h2 className="text-xl font-semibold text-gray-900 dark:text-white mb-2">{moduleName} Unavailable</h2>
    <p className="text-sm text-gray-500 dark:text-slate-400">
      Static external Platform MFE remotes are disabled. Configure an approved dynamic app integration to access this module.
    </p>
  </div>
);
import MediaPage from './pages/media/MediaPage';
import AppsStorePage from './pages/apps/AppsStorePage';
import UsersPage from './pages/system/UsersPage';
import UserFormPage from './pages/system/UserFormPage';
import AuditLogsPage from './pages/system/AuditLogsPage';
import CronJobsPage from './pages/system/CronJobsPage';
import SettingsPage from './pages/system/SettingsPage';
import DomainsPage from './pages/system/DomainsPage';
import WebhooksPage from './pages/system/WebhooksPage';
import ApiKeysPage from './pages/system/ApiKeysPage';
import AccountPage from './pages/AccountPage';
import AppContainer from './pages/apps/AppContainer';
import { NotificationsPage } from './pages/notifications/NotificationsPage';
import ThemesPage from './pages/themes/ThemesPage';
import ThemeBuilderPage from './pages/themes/ThemeBuilderPage';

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

const ProtectedRoute = ({ children, requiredPermission }: { children: React.ReactNode; requiredPermission?: string }) => {
  const { isAuthenticated, user, permissions } = useAuth();
  const settings = useContext(PublicSettingsContext);
  const location = useLocation();

  if (!isAuthenticated || !user) return <Navigate to="/login" state={{ from: location }} replace />;

  if (settings['site.maintenance'] === true || settings['site.maintenance'] === 'true') {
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
      <DashboardLayout>
        <div className="p-8 text-center">
          <h2 className="text-xl font-semibold text-gray-900 dark:text-white mb-2">403 — Access Denied</h2>
          <p className="text-sm text-gray-500 dark:text-slate-400">You do not have permission to access this section.</p>
        </div>
      </DashboardLayout>
    );
  }

  return <DashboardLayout>{children}</DashboardLayout>;
};

const FullScreenProtectedRoute = ({ children, requiredPermission }: { children: React.ReactNode; requiredPermission?: string }) => {
  const { isAuthenticated, user, permissions } = useAuth();
  const settings = useContext(PublicSettingsContext);
  const location = useLocation();

  if (!isAuthenticated || !user) return <Navigate to="/login" state={{ from: location }} replace />;

  if (settings['site.maintenance'] === true || settings['site.maintenance'] === 'true') {
     if (user?.role !== 'owner' && user?.role !== 'admin') {
        return <Navigate to="/login" state={{ from: location }} replace />;
     }
  }

  if (!hasRouteAccess(user, permissions, requiredPermission)) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-slate-900 p-8 text-center">
        <div>
          <h2 className="text-xl font-semibold text-gray-900 dark:text-white mb-2">403 — Access Denied</h2>
          <p className="text-sm text-gray-500 dark:text-slate-400">You do not have permission to access this section.</p>
        </div>
      </div>
    );
  }

  return <>{children}</>;
};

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
          const settingsData = json.data;
          for (const key in settingsData) {
            if (typeof settingsData[key] === 'string' && settingsData[key].startsWith('"')) {
              try { settingsData[key] = JSON.parse(settingsData[key]); } catch (e) {}
            }
          }
          setPublicSettings(settingsData);
          
          // Set document title and favicon
          if (settingsData['site.name']) document.title = settingsData['site.name'];
          if (settingsData['site.favicon']) {
            const cdnUrl = settingsData['system.cdn_url'] || 'https://cdn.webbios.dev';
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

          if (settingsData['site.language']) {
            i18n.changeLanguage(settingsData['site.language']);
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
        <BrowserRouter>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/setup-owner" element={<SetupOwnerPage />} />
          <Route 
            path="/" 
            element={
              <ProtectedRoute>
                <WorkspacePage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/c/:conversationId" 
            element={
              <ProtectedRoute>
                <WorkspacePage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/products" 
            element={
              <ProtectedRoute>
                <ProductsPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/settings/security" 
            element={
              <ProtectedRoute requiredPermission="settings:view">
                <div className="p-6">Security Settings Placeholder</div>
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/system/menus" 
            element={
              <ProtectedRoute requiredPermission="menus:view">
                <MenusPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/system/permissions" 
            element={
              <ProtectedRoute requiredPermission="permissions:view">
                <PermissionsPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/system/roles" 
            element={
              <ProtectedRoute requiredPermission="roles:view">
                <RolesPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/system/roles/create" 
            element={
              <ProtectedRoute requiredPermission="roles:manage">
                <RoleFormPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/system/roles/:id" 
            element={
              <ProtectedRoute requiredPermission="roles:manage">
                <RoleFormPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/platform/licenses" 
            element={
              <ProtectedRoute requiredPermission="settings:view">
                <PlatformModuleUnavailable moduleName="Platform Licenses" />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/platform/shops" 
            element={
              <ProtectedRoute requiredPermission="settings:view">
                <PlatformModuleUnavailable moduleName="Platform Shops" />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/platform/versions" 
            element={
              <ProtectedRoute requiredPermission="settings:view">
                <PlatformModuleUnavailable moduleName="Platform Versions" />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/webbios/updates" 
            element={
              <ProtectedRoute requiredPermission="settings:edit">
                <UpdatesPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/webbios/backup-restore" 
            element={<ProtectedRoute requiredPermission="settings:edit"><BackupRestorePage /></ProtectedRoute>} 
          />
          <Route 
            path="/webbios/cloudflare-quotas" 
            element={<ProtectedRoute requiredPermission="settings:view"><CloudflareQuotasPage /></ProtectedRoute>} 
          />
          <Route path="/media" element={<ProtectedRoute requiredPermission="media:view"><MediaPage /></ProtectedRoute>} />
          <Route path="/apps" element={<ProtectedRoute requiredPermission="apps:view"><Navigate to="/apps/store?filter=installed" replace /></ProtectedRoute>} />
          <Route path="/apps/installed" element={<ProtectedRoute requiredPermission="apps:view"><Navigate to="/apps/store?filter=installed" replace /></ProtectedRoute>} />
          <Route path="/apps/updates" element={<ProtectedRoute requiredPermission="apps:view"><Navigate to="/apps/store?filter=updates" replace /></ProtectedRoute>} />
          <Route path="/apps/store" element={<ProtectedRoute requiredPermission="apps:view"><AppsStorePage /></ProtectedRoute>} />
          <Route path="/workspace" element={<ProtectedRoute><WorkspacePage /></ProtectedRoute>} />
          <Route path="/apps/:appSlug/*" element={<ProtectedRoute><AppContainer /></ProtectedRoute>} />
          <Route path="/users" element={<ProtectedRoute requiredPermission="users:view"><UsersPage /></ProtectedRoute>} />
          <Route path="/users/create" element={<ProtectedRoute requiredPermission="users:manage"><UserFormPage /></ProtectedRoute>} />
          <Route path="/users/:id/edit" element={<ProtectedRoute requiredPermission="users:manage"><UserFormPage /></ProtectedRoute>} />
          <Route path="/audit" element={<ProtectedRoute requiredPermission="audit:view"><AuditLogsPage /></ProtectedRoute>} />
          <Route path="/system/cron-jobs" element={<ProtectedRoute requiredPermission="settings:view"><CronJobsPage /></ProtectedRoute>} />
          <Route path="/settings" element={<ProtectedRoute requiredPermission="settings:view"><SettingsPage /></ProtectedRoute>} />
          <Route path="/settings/domains" element={<ProtectedRoute requiredPermission="settings:view"><DomainsPage /></ProtectedRoute>} />
          <Route path="/settings/webhooks" element={<ProtectedRoute requiredPermission="settings:view"><WebhooksPage /></ProtectedRoute>} />
          <Route path="/api-keys" element={<ProtectedRoute requiredPermission="api_keys:view"><ApiKeysPage /></ProtectedRoute>} />
          <Route path="/account" element={<ProtectedRoute><AccountPage /></ProtectedRoute>} />
          <Route path="/notifications" element={<ProtectedRoute><NotificationsPage /></ProtectedRoute>} />
          <Route path="/themes" element={<ProtectedRoute requiredPermission="apps:view"><ThemesPage /></ProtectedRoute>} />
          <Route path="/themes/:themeId/builder" element={<FullScreenProtectedRoute requiredPermission="apps:manage"><ThemeBuilderPage /></FullScreenProtectedRoute>} />

          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
      </WorkspaceProvider>
    </AuthContext.Provider>
    </PublicSettingsContext.Provider>
    </ToastProvider>
    </ThemeProvider>
  );
}

export default App;
