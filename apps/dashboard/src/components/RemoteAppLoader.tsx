import { useState, useEffect, lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
// @ts-ignore
import { __federation_method_setRemote, __federation_method_getRemote } from '__federation__';
import { RefreshCw, AlertTriangle } from 'lucide-react';

interface RemoteAppLoaderProps {
  appSlug: string;
  workerUrl: string;
  moduleName: string;
}

export interface RemoteValidationOptions {
  currentOrigin?: string;
  allowedOrigins?: string[];
  allowDevLocalhost?: boolean;
}

export function validateRemoteAppTarget(
  appSlug: string,
  workerUrl: string,
  moduleName: string,
  options: RemoteValidationOptions = {}
): { ok: true; normalizedBaseUrl: string } | { ok: false; error: string } {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(appSlug || '')) {
    return { ok: false, error: 'Untrusted or invalid application slug' };
  }

  if (!/^\.\/[A-Za-z0-9_/-]+$/.test(moduleName || '') || moduleName.includes('..')) {
    return { ok: false, error: 'Invalid remote module identifier' };
  }

  let parsed: URL;
  try {
    parsed = new URL(workerUrl);
  } catch {
    return { ok: false, error: 'Invalid remote application URL' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Remote URL must not contain embedded credentials' };
  }

  const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol === 'http:') {
    if (!options.allowDevLocalhost || !isLocalhost) {
      return { ok: false, error: 'Remote application must use HTTPS' };
    }
  } else if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Unsupported remote URL protocol' };
  }

  const origin = parsed.origin;
  const allowlist = (options.allowedOrigins || [])
    .map((entry) => {
      try {
        return new URL(entry).origin;
      } catch {
        return '';
      }
    })
    .filter(Boolean);

  const isSameOrigin = Boolean(options.currentOrigin && origin === options.currentOrigin);
  const isExplicitlyAllowed = allowlist.includes(origin);
  const isAllowedDevLocalhost = Boolean(options.allowDevLocalhost && isLocalhost);

  // Strict origin allowlist only: never trust prefix/suffix hostname patterns or wildcards.
  if (!isSameOrigin && !isExplicitlyAllowed && !isAllowedDevLocalhost) {
    return { ok: false, error: `Untrusted remote origin blocked: ${origin}` };
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, normalizedBaseUrl: `${origin}${normalizedPath}` };
}

export default function RemoteAppLoader({ appSlug, workerUrl, moduleName }: RemoteAppLoaderProps) {
  const { t } = useTranslation();
  const [Component, setComponent] = useState<React.LazyExoticComponent<any> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorType, setErrorType] = useState<'network' | 'module' | 'unknown'>('unknown');
  const [retrying, setRetrying] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  const loadRemote = async () => {
    try {
      setError(null);
      setErrorType('unknown');

      const viteEnv = import.meta.env as Record<string, string | boolean | undefined>;
      const configuredOrigins = String(viteEnv?.VITE_ALLOWED_MFE_ORIGINS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const validation = validateRemoteAppTarget(appSlug, workerUrl, moduleName, {
        currentOrigin: typeof window !== 'undefined' ? window.location.origin : undefined,
        allowedOrigins: configuredOrigins,
        allowDevLocalhost: Boolean(viteEnv?.DEV),
      });

      if (!validation.ok) {
        setErrorType('unknown');
        throw new Error(validation.error);
      }

      const remoteName = `webbios${appSlug.charAt(0).toUpperCase() + appSlug.slice(1)}`;
      const url = `${validation.normalizedBaseUrl}/assets/remoteEntry.js?t=${Date.now()}`;
      
      // Step 1: Check if the remote entry URL is accessible without following redirects
      try {
        const probeRes = await fetch(url, { method: 'HEAD', redirect: 'manual' });
        if (probeRes.type === 'opaqueredirect' || (probeRes.status >= 300 && probeRes.status < 400)) {
          setErrorType('network');
          throw new Error('Remote application entry redirect blocked');
        }
      } catch (fetchErr: unknown) {
        setErrorType('network');
        if (fetchErr instanceof Error && fetchErr.message === 'Remote application entry redirect blocked') {
          throw fetchErr;
        }
        throw new Error(t('common.appLoader.networkError', { url: workerUrl }), { cause: fetchErr });
      }
      
      // Step 2: Register the dynamic remote
      __federation_method_setRemote(remoteName, {
        url: () => Promise.resolve(url),
        format: 'esm',
        from: 'vite'
      });

      // Step 3: Load the module
      const factory = await __federation_method_getRemote(remoteName, moduleName);
      
      if (!factory) {
        setErrorType('module');
        throw new Error(t('common.appLoader.moduleError', { module: moduleName, app: appSlug }));
      }

      setComponent(() => lazy(() => Promise.resolve({ default: factory })));
    } catch (err: any) {
      console.error('RemoteAppLoader Error:', err);
      if (!error) {
        // Only set if not already set by specific error type handlers above
        setError(err.message);
      } else {
        setError(err.message);
      }
    }
  };

  useEffect(() => {
    let isMounted = true;
    
    const init = async () => {
      await loadRemote();
    };

    if (isMounted) {
      init();
    }

    return () => {
      isMounted = false;
    };
  }, [appSlug, workerUrl, moduleName]);

  const handleRetry = async () => {
    setRetrying(true);
    setRetryCount(prev => prev + 1);
    setComponent(null);
    setError(null);
    
    // Small delay before retrying
    await new Promise(resolve => setTimeout(resolve, 1000));
    await loadRemote();
    setRetrying(false);
  };

  if (error) {
    return (
      <div className="p-6 max-w-xl mx-auto mt-8">
        <div className="border border-red-200 rounded-xl bg-red-50 overflow-hidden">
          <div className="px-5 py-4 border-b border-red-200 bg-red-100/50 flex items-center gap-3">
            <AlertTriangle size={20} className="text-red-600 flex-shrink-0" />
            <h3 className="text-base font-semibold text-red-800">
              {t('common.appLoader.errorTitle')}
            </h3>
          </div>
          
          <div className="p-5 space-y-4">
            <p className="text-sm text-red-700 leading-relaxed">
              {error}
            </p>
            
            {errorType === 'network' && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
                <p className="text-xs text-amber-800 font-medium mb-1">{t('common.appLoader.networkTipTitle')}</p>
                <ul className="text-xs text-amber-700 space-y-1 list-disc list-inside">
                  <li>{t('common.appLoader.networkTip1')}</li>
                  <li>{t('common.appLoader.networkTip2')} <code className="bg-amber-100 px-1 rounded text-[11px]">{workerUrl}</code></li>
                  <li>{t('common.appLoader.networkTip3')}</li>
                </ul>
              </div>
            )}
            
            {errorType === 'module' && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg">
                <p className="text-xs text-amber-800 font-medium mb-1">{t('common.appLoader.moduleTipTitle')}</p>
                <ul className="text-xs text-amber-700 space-y-1 list-disc list-inside">
                  <li>{t('common.appLoader.moduleTip1')}</li>
                  <li>{t('common.appLoader.moduleTip2')}</li>
                  <li>{t('common.appLoader.moduleTip3')} <code className="bg-amber-100 px-1 rounded text-[11px]">{moduleName}</code></li>
                </ul>
              </div>
            )}
            
            <div className="flex items-center gap-3 pt-1">
              <button 
                onClick={handleRetry}
                disabled={retrying}
                className={`flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium transition-colors ${
                  retrying 
                    ? 'bg-gray-200 text-gray-400 cursor-not-allowed' 
                    : 'bg-red-600 text-white hover:bg-red-700'
                }`}
              >
                <RefreshCw size={14} className={retrying ? 'animate-spin' : ''} />
                {retrying ? t('common.appLoader.retrying') : t('common.appLoader.retry')}
              </button>
              {retryCount > 0 && (
                <span className="text-xs text-gray-500">{t('common.appLoader.retriedCount', { count: retryCount })}</span>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!Component) {
    return (
      <div className="flex items-center justify-center p-8 text-gray-500">
        <div className="text-center">
          <div className="w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin mx-auto mb-3"></div>
          <p className="text-sm">{t('common.appLoader.loadingApp')}</p>
        </div>
      </div>
    );
  }

  return (
    <Suspense fallback={
      <div className="flex items-center justify-center p-8 text-gray-500">
        <div className="text-center">
          <div className="w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin mx-auto mb-3"></div>
          <p className="text-sm">{t('common.appLoader.initializing')}</p>
        </div>
      </div>
    }>
      <Component />
    </Suspense>
  );
}
