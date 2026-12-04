import { useState, useEffect, createContext, useContext } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import Login from './pages/Login';
import ForgotPassword from './pages/ForgotPassword';
import Dashboard from './pages/Dashboard';
import ProductsPage from './pages/products/ProductsPage';
import { webbios, resolveApiUrl } from './api';
import i18n from './i18n';
import { DashboardLayout } from './layouts/DashboardLayout';
import { Loading, ToastProvider, ThemeProvider } from '@webbios/ui';

// --- Simple Auth Context ---
interface AuthContextType {
  isAuthenticated: boolean;
  token: string | null;
  user: any | null;
  permissions: string[];
  login: (token: string, refreshToken: string, rememberMe: boolean) => void;
  logout: () => void;
  refreshUser: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  isAuthenticated: false,
  token: null,
  user: null,
  permissions: [],
  login: () => {},
  logout: () => {},
  refreshUser: async () => {}
});

export const useAuth = () => useContext(AuthContext);

export const PublicSettingsContext = createContext<any>({});

import MenusPage from './pages/system/MenusPage';
import PermissionsPage from './pages/system/PermissionsPage';
import { lazy, Suspense } from 'react';
import RolesPage from './pages/system/RolesPage';
import RoleFormPage from './pages/system/RoleFormPage';
import { UpdatesPage } from './pages/WebbiOS/UpdatesPage';
import { BackupRestorePage } from './pages/WebbiOS/BackupRestorePage';
import { CloudflareQuotasPage } from './pages/WebbiOS/CloudflareQuotasPage';

// Remote Modules
const PlatformShopsPage = lazy(() => import('platformSuite/ShopsPage'));
const PlatformLicensesPage = lazy(() => import('platformSuite/LicensesPage'));
const PlatformVersionsPage = lazy(() => import('platformSuite/VersionsPage'));
import MediaPage from './pages/media/MediaPage';
import AppsPage from './pages/apps/AppsPage';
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

const ProtectedRoute = ({ children }: { children: React.ReactNode }) => {
  const { isAuthenticated, user } = useAuth();
  const settings = useContext(PublicSettingsContext);
  const location = useLocation();

  if (!isAuthenticated) return <Navigate to="/login" state={{ from: location }} replace />;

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

  return <DashboardLayout>{children}</DashboardLayout>;
};

const FullScreenProtectedRoute = ({ children }: { children: React.ReactNode }) => {
  const { isAuthenticated, user } = useAuth();
  const settings = useContext(PublicSettingsContext);
  const location = useLocation();

  if (!isAuthenticated) return <Navigate to="/login" state={{ from: location }} replace />;

  if (settings['site.maintenance'] === true || settings['site.maintenance'] === 'true') {
     if (user?.role !== 'owner' && user?.role !== 'admin') {
        return <Navigate to="/login" state={{ from: location }} replace />;
     }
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
  const [publicSettings, setPublicSettings] = useState<any>({});

  // Initialize SDK with tokens and setup auto-refresh listener
  useEffect(() => {
    const savedToken = getToken('webbios_token');
    const savedRefresh = getToken('webbios_refresh_token');
    
    if (savedToken) webbios.setToken(savedToken);
    if (savedRefresh) webbios.setRefreshToken(savedRefresh);
    
    webbios.onTokensRefreshed((newAccess, newRefresh) => {
      // Keep in the same storage type that it was originally stored in
      const remember = !!localStorage.getItem('webbios_token');
      setToken('webbios_token', newAccess, remember);
      setToken('webbios_refresh_token', newRefresh, remember);
      setTokenState(newAccess);
      setRefreshTokenState(newRefresh);
    });
  }, []);

  const fetchPublicSettings = async () => {
    try {
      const publicEndpoint = resolveApiUrl().replace('/v1/admin', '/v1/public/settings');
      const res = await fetch(publicEndpoint);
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
            let link = document.querySelector("link[rel~='icon']") as HTMLLinkElement;
            if (!link) {
              link = document.createElement('link');
              link.rel = 'icon';
              document.getElementsByTagName('head')[0].appendChild(link);
            }
            const cdnUrl = settingsData['system.cdn_url'] || 'https://cdn.webbios.dev';
            const faviconUrl = settingsData['site.favicon'];
            link.href = `${cdnUrl.replace(/\/$/, '')}${faviconUrl.startsWith('/') ? '' : '/'}${faviconUrl}`;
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
        await fetchUserInfo(token);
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
    const handleForceLogout = () => logout();
    window.addEventListener('auth:logout', handleForceLogout);
    
    // Configure WebbiSDK to trigger this event on 401
    webbios.onAuthError(handleForceLogout);
    
    return () => {
      window.removeEventListener('auth:logout', handleForceLogout);
    };
  }, []);

  const fetchUserInfo = async (t: string) => {
    try {
      webbios.setToken(t);
      const res = await webbios.auth.me();
      
      setUser(res.user);
      setPermissions(res.permissions || []);
    } catch (err) {
      console.error('Failed to fetch user info', err);
      logout();
    } finally {
      setIsInitializing(false);
    }
  };

  const refreshUser = async () => {
    if (token) await fetchUserInfo(token);
  };

  const login = (newToken: string, newRefreshToken: string, rememberMe: boolean) => {
    setToken('webbios_token', newToken, rememberMe);
    setToken('webbios_refresh_token', newRefreshToken, rememberMe);
    setTokenState(newToken);
    setRefreshTokenState(newRefreshToken);
    setIsAuthenticated(true);
    webbios.setToken(newToken);
    webbios.setRefreshToken(newRefreshToken);
    fetchUserInfo(newToken);
  };

  const logout = () => {
    removeToken('webbios_token');
    removeToken('webbios_refresh_token');
    setTokenState(null);
    setRefreshTokenState(null);
    setUser(null);
    setPermissions([]);
    setIsAuthenticated(false);
  };

  if (isInitializing) {
    return <Loading fullScreen text={t('common.messages.initializingSystem', 'Initializing system...')} />;
  }

  return (
    <ThemeProvider defaultTheme="system">
    <ToastProvider>
      <PublicSettingsContext.Provider value={publicSettings}>
      <AuthContext.Provider value={{ isAuthenticated, token: token, user, permissions, login, logout, refreshUser }}>
        <BrowserRouter>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route 
            path="/" 
            element={
              <ProtectedRoute>
                <Dashboard />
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
            path="/orders" 
            element={
              <ProtectedRoute>
                <div className="p-6">Orders Page</div>
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/customers" 
            element={
              <ProtectedRoute>
                <div className="p-6">Customers Page</div>
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/settings/security" 
            element={
              <ProtectedRoute>
                <div className="p-6">Security Settings Placeholder</div>
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/system/menus" 
            element={
              <ProtectedRoute>
                <MenusPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/system/permissions" 
            element={
              <ProtectedRoute>
                <PermissionsPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/system/roles" 
            element={
              <ProtectedRoute>
                <RolesPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/system/roles/create" 
            element={
              <ProtectedRoute>
                <RoleFormPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/system/roles/:id" 
            element={
              <ProtectedRoute>
                <RoleFormPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/platform/licenses" 
            element={
              <ProtectedRoute>
                <Suspense fallback={<Loading className="py-20" text={t('common.messages.loadingData', 'Loading data...')} />}>
                  <div id="remote-platform" className="h-full">
                    <PlatformLicensesPage />
                  </div>
                </Suspense>
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/platform/shops" 
            element={
              <ProtectedRoute>
                <Suspense fallback={<Loading className="py-20" text={t('common.messages.loadingData', 'Loading data...')} />}>
                  <div id="remote-platform" className="h-full">
                    <PlatformShopsPage />
                  </div>
                </Suspense>
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/platform/versions" 
            element={
              <ProtectedRoute>
                <Suspense fallback={<Loading className="py-20" text={t('common.messages.loadingData', 'Loading data...')} />}>
                  <div id="remote-platform" className="h-full">
                    <PlatformVersionsPage />
                  </div>
                </Suspense>
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/webbios/updates" 
            element={
              <ProtectedRoute>
                <UpdatesPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/webbios/backup-restore" 
            element={<ProtectedRoute><BackupRestorePage /></ProtectedRoute>} 
          />
          <Route 
            path="/webbios/cloudflare-quotas" 
            element={<ProtectedRoute><CloudflareQuotasPage /></ProtectedRoute>} 
          />
          <Route path="/media" element={<ProtectedRoute><MediaPage /></ProtectedRoute>} />
          <Route path="/apps" element={<ProtectedRoute><AppsPage /></ProtectedRoute>} />
          <Route path="/apps/store" element={<ProtectedRoute><AppsStorePage /></ProtectedRoute>} />
          <Route path="/apps/:appSlug/*" element={<ProtectedRoute><AppContainer /></ProtectedRoute>} />
          <Route path="/users" element={<ProtectedRoute><UsersPage /></ProtectedRoute>} />
          <Route path="/users/create" element={<ProtectedRoute><UserFormPage /></ProtectedRoute>} />
          <Route path="/users/:id/edit" element={<ProtectedRoute><UserFormPage /></ProtectedRoute>} />
          <Route path="/audit" element={<ProtectedRoute><AuditLogsPage /></ProtectedRoute>} />
          <Route path="/system/cron-jobs" element={<ProtectedRoute><CronJobsPage /></ProtectedRoute>} />
          <Route path="/settings" element={<ProtectedRoute><SettingsPage /></ProtectedRoute>} />
          <Route path="/settings/domains" element={<ProtectedRoute><DomainsPage /></ProtectedRoute>} />
          <Route path="/settings/webhooks" element={<ProtectedRoute><WebhooksPage /></ProtectedRoute>} />
          <Route path="/api-keys" element={<ProtectedRoute><ApiKeysPage /></ProtectedRoute>} />
          <Route path="/account" element={<ProtectedRoute><AccountPage /></ProtectedRoute>} />
          <Route path="/notifications" element={<ProtectedRoute><NotificationsPage /></ProtectedRoute>} />
          <Route path="/themes" element={<ProtectedRoute><ThemesPage /></ProtectedRoute>} />
          <Route path="/themes/:themeId/builder" element={<FullScreenProtectedRoute><ThemeBuilderPage /></FullScreenProtectedRoute>} />

          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </AuthContext.Provider>
    </PublicSettingsContext.Provider>
    </ToastProvider>
    </ThemeProvider>
  );
}

export default App;
