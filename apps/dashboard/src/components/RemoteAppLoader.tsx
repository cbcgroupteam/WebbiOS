import { useState, useEffect, useRef, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { RefreshCw, AlertTriangle } from 'lucide-react';
import { RemoteErrorBoundary } from './RemoteErrorBoundary';
import { verifyRemoteMfeEntryFailClosed } from '../utils/security';

interface RemoteAppLoaderProps {
  appSlug: string;
  workerUrl: string;
  moduleName: string;
  appStatus?: string;
  releaseMetadata?: unknown;
  instanceId?: string;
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

/**
 * Fail-closed Dynamic MFE Loader (WP-P2-04).
 *
 * Security invariants:
 * - Fail closed by default (zero optional strict bypass, zero legacy unverified fallback).
 * - Requires authoritative active/running app state AND OFFICIAL Layer 2A release metadata
 *   bound to exact app/instance/release/origin/artifact.
 * - Performs bounded GET (`<= 2 MiB`, timeout, `redirect: 'manual'`, `credentials: 'omit'`, JS MIME),
 *   exact Web Crypto SHA-256 verification, and static/dynamic import-graph pinning verification.
 * - Explicitly blocks/defers live dynamic ES Module Federation execution (`MFE_VERIFIED_EXECUTION_DEFERRED`)
 *   to prevent verify-then-refetch TOCTOU, unverified secondary chunk bypass, or unsafe Blob/CSP workarounds.
 * - Enforces generation/AbortController guards and clears previous app state immediately on navigation.
 */
export default function RemoteAppLoader({
  appSlug,
  workerUrl,
  moduleName,
  appStatus,
  releaseMetadata,
  instanceId,
}: RemoteAppLoaderProps) {
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorType, setErrorType] = useState<'network' | 'integrity' | 'status' | 'deferred' | 'unknown'>('unknown');
  const [isLoading, setIsLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);
  const [retryCount, setRetryCount] = useState(0);

  const generationRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const loadRemote = useCallback(async () => {
    // Cancel any in-flight verification from previous navigation/retry and advance generation
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const generation = ++generationRef.current;

    setIsLoading(true);
    setError(null);
    setErrorCode(null);
    setErrorType('unknown');

    try {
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
        if (generation !== generationRef.current || controller.signal.aborted) return;
        setErrorType('integrity');
        setErrorCode('MFE_UNTRUSTED_TARGET');
        setError(validation.error);
        return;
      }

      // Bounded GET with redirect: 'manual', JS MIME check, SHA-256 verification, import-graph check & fail-closed gate
      const outcome = await verifyRemoteMfeEntryFailClosed({
        appSlug,
        appStatus,
        normalizedBaseUrl: validation.normalizedBaseUrl,
        releaseMetadata,
        expectedInstanceId: instanceId,
        signal: controller.signal,
      });

      if (generation !== generationRef.current || controller.signal.aborted) {
        return;
      }

      setErrorType(outcome.errorType);
      setErrorCode(outcome.code);
      setError(outcome.error);
    } catch (err: unknown) {
      if (generation !== generationRef.current || controller.signal.aborted) {
        return;
      }
      setErrorType('unknown');
      setErrorCode('MFE_LOAD_ERROR');
      setError(err instanceof Error ? err.message : 'Failed to verify remote application');
    } finally {
      if (generation === generationRef.current) {
        setIsLoading(false);
      }
    }
  }, [appSlug, workerUrl, moduleName, appStatus, releaseMetadata, instanceId]);

  useEffect(() => {
    void loadRemote();
    return () => {
      generationRef.current += 1;
      abortControllerRef.current?.abort();
    };
  }, [loadRemote]);

  const handleRetry = async () => {
    setRetrying(true);
    setRetryCount((prev) => prev + 1);
    await loadRemote();
    setRetrying(false);
  };

  return (
    <RemoteErrorBoundary appSlug={appSlug} resetKey={`${appSlug}:${workerUrl}:${moduleName}`}>
      {isLoading ? (
        <div className="flex items-center justify-center p-8 text-gray-500">
          <div className="text-center">
            <div className="w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin mx-auto mb-3"></div>
            <p className="text-sm">{t('common.appLoader.loadingApp')}</p>
          </div>
        </div>
      ) : (
        <div className="p-6 max-w-xl mx-auto mt-8" role="alert">
          <div className="border border-red-200 dark:border-red-900/50 rounded-xl bg-red-50 dark:bg-red-950/30 overflow-hidden">
            <div className="px-5 py-4 border-b border-red-200 dark:border-red-900/50 bg-red-100/50 dark:bg-red-900/20 flex items-center gap-3">
              <AlertTriangle size={20} className="text-red-600 dark:text-red-400 flex-shrink-0" />
              <h3 className="text-base font-semibold text-red-800 dark:text-red-300">
                {t('common.appLoader.errorTitle')}
              </h3>
            </div>

            <div className="p-5 space-y-4">
              <p className="text-sm text-red-700 dark:text-red-300 leading-relaxed">
                {error || 'Remote application execution blocked by integrity policy.'}
              </p>

              {errorCode && (
                <p className="text-xs font-mono text-red-600/80 dark:text-red-400/80">
                  Code: {errorCode}
                </p>
              )}

              {(errorType === 'integrity' || errorType === 'deferred' || errorType === 'status') && (
                <div className="p-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/50 rounded-lg">
                  <p className="text-xs text-amber-800 dark:text-amber-300 font-medium mb-1">
                    MFE Integrity Enforcement (Fail-Closed)
                  </p>
                  <p className="text-xs text-amber-700 dark:text-amber-400 leading-relaxed">
                    Dynamic Module Federation runs in the host browser origin (not a sandbox). Remote execution remains blocked until verified Layer 2A Release Descriptor metadata and verified-bytes-only chunk execution are authorized.
                  </p>
                </div>
              )}

              {errorType === 'network' && (
                <div className="p-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/50 rounded-lg">
                  <p className="text-xs text-amber-800 dark:text-amber-300 font-medium mb-1">
                    {t('common.appLoader.networkTipTitle')}
                  </p>
                  <ul className="text-xs text-amber-700 dark:text-amber-400 space-y-1 list-disc list-inside">
                    <li>{t('common.appLoader.networkTip1')}</li>
                    <li>
                      {t('common.appLoader.networkTip2')}{' '}
                      <code className="bg-amber-100 dark:bg-amber-900/40 px-1 rounded text-[11px]">{workerUrl}</code>
                    </li>
                    <li>{t('common.appLoader.networkTip3')}</li>
                  </ul>
                </div>
              )}

              <div className="flex items-center gap-3 pt-1">
                <button
                  type="button"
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
                  <span className="text-xs text-gray-500">
                    {t('common.appLoader.retriedCount', { count: retryCount })}
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </RemoteErrorBoundary>
  );
}
