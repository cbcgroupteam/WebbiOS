import { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { RefreshCw, AlertTriangle } from 'lucide-react';
import { Button, ConfirmDialog, MediaManager } from '@webbios/ui';
import { RemoteErrorBoundary } from './RemoteErrorBoundary';
import AppPublicAddressModal from './AppPublicAddressModal';
import { webbios } from '../api';
import { launchTurnOnImageStorageFlow } from '../utils/r2-storage-action';
import { useAuth } from '../App';
import { useOptionalLifecycle } from '../contexts/LifecycleContext';
import {
  type MfeRuntimeDescriptor,
  validateMfeRuntimeDescriptor,
  verifyRemoteMfeEntryFailClosed,
} from '../utils/security';
import {
  type MfeAppPublicAddressSetupResult,
  type MfeAppPublicAddressStatus,
  type MfeMediaAssetMetadata,
  type MfeMediaPickerOptions,
  type MfeMediaPickerResult,
  type MfeModuleExportsV1,
  MFE_DEFAULT_CHECK_TIMEOUT_MS,
  createMfeHostBridge,
  executeBoundedMfeCleanup,
  executeBoundedMfeMount,
  hasConsumedTextHandoff,
  loadSingleBundleMfeScript,
  runWithBoundedAbortTimeout,
  startMfeLifecycleMonitor,
} from '../utils/mfe-host-bridge';

interface RemoteAppLoaderProps {
  appSlug: string;
  workerUrl?: string;
  moduleName?: string;
  appStatus?: string;
  releaseMetadata?: unknown;
  instanceId?: string;
  runtimeDescriptor?: MfeRuntimeDescriptor | null;
  apiOrigin?: string;
  subPath?: string;
  initialTextHandoff?: {
    readonly handoffId?: string;
    readonly text: string;
    readonly maxChars?: number;
    readonly origin?: { readonly conversationId: string; readonly messageId: string };
  } | null;
  onUnsavedChangesChange?: (dirty: boolean) => void;
  onContentSaved?: () => void;
  onNavigateRequest?: (safePath: string) => void;
  onReloadAfterHandoffConsumed?: () => void;
  onRefreshRuntime?: (signal: AbortSignal) => Promise<MfeRuntimeDescriptor | null>;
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

  if (!isSameOrigin && !isExplicitlyAllowed && !isAllowedDevLocalhost) {
    return { ok: false, error: `Untrusted remote origin blocked: ${origin}` };
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return { ok: true, normalizedBaseUrl: `${origin}${normalizedPath}` };
}

/**
 * Generic First-Party Single-Bundle MFE Loader.
 *
 * Security invariants:
 * - Fail closed by default: requires a verified `/v1/admin/apps/:slug/runtime` descriptor for
 *   an active, in-sync, first-party application with valid SHA-256 / SRI binding.
 * - Executes verified single-bundle ES modules via `<script type="module" crossorigin="anonymous" integrity="sha256-...">`
 *   (zero verify-then-refetch TOCTOU, zero Blob URLs, zero eval/unsafe-inline).
 * - Performs at most 1 authoritative descriptor refresh on SRI mismatch during an app upgrade race,
 *   and refreshes the authoritative descriptor before retrying failed or revoked mounts.
 * - Enforces bounded active-tab revocation (30s heartbeat with 8s per-check timeout +
 *   `visibilitychange` + 401/403/503 trap) aborting `host.signal`, invoking `unmount()`, and clearing DOM.
 * - Falls back to strict fail-closed deferral if invoked without a verified `runtimeDescriptor`.
 */
export default function RemoteAppLoader({
  appSlug,
  workerUrl = '',
  moduleName = './App',
  appStatus,
  releaseMetadata,
  instanceId,
  runtimeDescriptor,
  apiOrigin,
  subPath = '',
  initialTextHandoff = null,
  onUnsavedChangesChange,
  onContentSaved,
  onNavigateRequest,
  onReloadAfterHandoffConsumed,
  onRefreshRuntime,
}: RemoteAppLoaderProps) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { user, permissions } = useAuth();
  const lifecycle = useOptionalLifecycle();
  const lang: 'en' | 'vi' = i18n.language?.toLowerCase().startsWith('vi') ? 'vi' : 'en';
  const [activeDescriptor, setActiveDescriptor] = useState<MfeRuntimeDescriptor | null>(runtimeDescriptor ?? null);
  const [pendingReleaseUpdate, setPendingReleaseUpdate] = useState<MfeRuntimeDescriptor | null>(null);
  const [confirmLoadNewOpen, setConfirmLoadNewOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorType, setErrorType] = useState<'network' | 'integrity' | 'status' | 'deferred' | 'revoked' | 'unknown'>('unknown');
  const [isLoading, setIsLoading] = useState(true);
  const [isMounted, setIsMounted] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [mediaPickerSession, setMediaPickerSession] = useState<{
    options: MfeMediaPickerOptions;
    resolve: (result: MfeMediaPickerResult) => void;
  } | null>(null);
  const mediaPickerSessionRef = useRef<{
    options: MfeMediaPickerOptions;
    resolve: (result: MfeMediaPickerResult) => void;
  } | null>(null);
  const [publicAddressSession, setPublicAddressSession] = useState<{
    resolve: (result: MfeAppPublicAddressSetupResult) => void;
  } | null>(null);
  const publicAddressSessionRef = useRef<{
    resolve: (result: MfeAppPublicAddressSetupResult) => void;
  } | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const generationRef = useRef(0);
  const successfulMountsRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const retryAbortControllerRef = useRef<AbortController | null>(null);
  const mountSignalControllerRef = useRef<AbortController | null>(null);
  const activeUnmountRef = useRef<(() => void | Promise<void>) | null>(null);
  const monitorStopRef = useRef<(() => void) | null>(null);
  const monitorTriggerRef = useRef<(() => Promise<void>) | null>(null);
  const isDirtyRef = useRef(false);
  const descriptorNeedsRefreshRef = useRef(false);
  const activeDescriptorRef = useRef<MfeRuntimeDescriptor | null>(runtimeDescriptor ?? null);
  const registerDirtyAppRef = useRef(lifecycle?.registerDirtyApp);
  useEffect(() => {
    registerDirtyAppRef.current = lifecycle?.registerDirtyApp;
  }, [lifecycle?.registerDirtyApp]);
  const initialTextHandoffRef = useRef<{
    readonly handoffId?: string;
    readonly text: string;
    readonly maxChars?: number;
    readonly origin?: { readonly conversationId: string; readonly messageId: string };
  } | null>(initialTextHandoff);
  const onUnsavedChangesRef = useRef<((dirty: boolean) => void) | undefined>(onUnsavedChangesChange);
  const onContentSavedRef = useRef<(() => void) | undefined>(onContentSaved);
  const onNavigateRequestRef = useRef<((safePath: string) => void) | undefined>(onNavigateRequest);
  const onReloadAfterHandoffConsumedRef = useRef<(() => void) | undefined>(onReloadAfterHandoffConsumed);
  const onRefreshRuntimeRef = useRef<((signal: AbortSignal) => Promise<MfeRuntimeDescriptor | null>) | undefined>(onRefreshRuntime);
  const navigateRef = useRef(navigate);
  const tRef = useRef(t);
  const userRef = useRef(user);
  const permissionsRef = useRef(permissions);
  const isUnmountedRef = useRef(false);

  initialTextHandoffRef.current = initialTextHandoff;
  onUnsavedChangesRef.current = onUnsavedChangesChange;
  onContentSavedRef.current = onContentSaved;
  onNavigateRequestRef.current = onNavigateRequest;
  onReloadAfterHandoffConsumedRef.current = onReloadAfterHandoffConsumed;
  onRefreshRuntimeRef.current = onRefreshRuntime;
  navigateRef.current = navigate;
  tRef.current = t;
  userRef.current = user;
  permissionsRef.current = permissions;

  const userId = typeof user?.id === 'string' ? user.id : '';
  const userRole = typeof user?.role === 'string' ? user.role : '';
  const permissionsKey = Array.isArray(permissions) ? permissions.join('\u0000') : '';
  const descriptorIdentityKey = runtimeDescriptor
    ? `${runtimeDescriptor.slug}|${runtimeDescriptor.observedDigest}|${runtimeDescriptor.revocationEpoch}|${runtimeDescriptor.mfe?.integritySha256 ?? ''}|${runtimeDescriptor.status}`
    : '';

  useEffect(() => {
    isUnmountedRef.current = false;
    return () => {
      isUnmountedRef.current = true;
      retryAbortControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    descriptorNeedsRefreshRef.current = false;
    activeDescriptorRef.current = runtimeDescriptor ?? null;
    setActiveDescriptor(runtimeDescriptor ?? null);
  }, [runtimeDescriptor]);

  const closeMediaPickerSession = useCallback((result: MfeMediaPickerResult) => {
    const active = mediaPickerSessionRef.current;
    mediaPickerSessionRef.current = null;
    setMediaPickerSession(null);
    active?.resolve(result);
  }, []);

  const teardownMountedApp = useCallback(() => {
    closeMediaPickerSession({ status: 'unavailable', code: 'MFE_SESSION_ABORTED' });
    monitorStopRef.current?.();
    monitorStopRef.current = null;
    monitorTriggerRef.current = null;
    mountSignalControllerRef.current?.abort();
    mountSignalControllerRef.current = null;
    const unmountFn = activeUnmountRef.current;
    activeUnmountRef.current = null;
    if (unmountFn) {
      void executeBoundedMfeCleanup(unmountFn);
    }
    if (containerRef.current) {
      containerRef.current.replaceChildren();
    }
    isDirtyRef.current = false;
    registerDirtyAppRef.current?.(appSlug, false);
    onUnsavedChangesRef.current?.(false);
    setPendingReleaseUpdate(null);
    setConfirmLoadNewOpen(false);
    setIsMounted(false);
  }, [appSlug, closeMediaPickerSession]);

  const loadRemote = useCallback(
    async (overrideDescriptor?: MfeRuntimeDescriptor | null) => {
      teardownMountedApp();
      abortControllerRef.current?.abort();
      const controller = new AbortController();
      abortControllerRef.current = controller;
      const generation = ++generationRef.current;

      setIsLoading(true);
      setError(null);
      setErrorCode(null);
      setErrorType('unknown');

      let effectiveDescriptor =
        overrideDescriptor !== undefined ? overrideDescriptor : activeDescriptorRef.current;

      try {
        // Never reuse a revoked/stale descriptor on subsequent remounts (e.g., locale or subPath changes):
        // require a fresh bounded authoritative runtime check and fail closed if unavailable or timed out.
        if (overrideDescriptor === undefined && descriptorNeedsRefreshRef.current && onRefreshRuntimeRef.current) {
          try {
            const refreshed = await runWithBoundedAbortTimeout(
              onRefreshRuntimeRef.current,
              MFE_DEFAULT_CHECK_TIMEOUT_MS,
              controller.signal
            );
            if (generation !== generationRef.current || controller.signal.aborted) return;
            if (!refreshed) {
              setErrorType('status');
              setErrorCode('MFE_RUNTIME_UNAVAILABLE');
              setError(
                tRef.current(
                  'common.appLoader.revokedMessage',
                  'This application was disabled, updated, or your access changed. Reload to continue.'
                )
              );
              return;
            }
            descriptorNeedsRefreshRef.current = false;
            activeDescriptorRef.current = refreshed;
            setActiveDescriptor(refreshed);
            effectiveDescriptor = refreshed;
          } catch (refreshErr: unknown) {
            if (generation !== generationRef.current || controller.signal.aborted) return;
            const refreshCode =
              refreshErr && typeof refreshErr === 'object' && 'code' in refreshErr
                ? String((refreshErr as { code?: unknown }).code)
                : 'MFE_RUNTIME_CHECK_FAILED';
            setErrorType('status');
            setErrorCode(refreshCode);
            setError(
              tRef.current(
                'common.appLoader.revokedMessage',
                'This application was disabled, updated, or your access changed. Reload to continue.'
              )
            );
            return;
          }
        }

        // Legacy fallback path (no verified runtimeDescriptor): preserve strict fail-closed deferral
        // (`verifyRemoteMfeEntryFailClosed` enforces bounded GET with `redirect: 'manual'`, `credentials: 'omit'`, and SHA-256)
        if (!effectiveDescriptor || !apiOrigin) {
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

          const outcome = await verifyRemoteMfeEntryFailClosed({
            appSlug,
            appStatus,
            normalizedBaseUrl: validation.normalizedBaseUrl,
            releaseMetadata,
            expectedInstanceId: instanceId,
            signal: controller.signal,
          });

          if (generation !== generationRef.current || controller.signal.aborted) return;
          setErrorType(outcome.errorType);
          setErrorCode(outcome.code);
          setError(outcome.error);
          return;
        }

        const attemptMount = async (
          candidateDescriptor: MfeRuntimeDescriptor,
          allowRaceRetry: boolean
        ): Promise<void> => {
          const validated = validateMfeRuntimeDescriptor(candidateDescriptor, {
            appSlug,
            apiOrigin,
            expectedInstanceId: instanceId,
          });
          if (!validated.ok) {
            const fail = validated as { ok: false; code: string; error: string };
            setErrorType('integrity');
            setErrorCode(fail.code);
            setError(fail.error);
            return;
          }

          let mod: MfeModuleExportsV1;
          try {
            mod = await loadSingleBundleMfeScript({
              descriptor: validated.descriptor,
              resolvedEntryUrl: validated.resolvedEntryUrl,
              signal: controller.signal,
            });
          } catch (loadErr: unknown) {
            if (generation !== generationRef.current || controller.signal.aborted) return;
            const code =
              loadErr && typeof loadErr === 'object' && 'code' in loadErr
                ? String((loadErr as { code?: unknown }).code)
                : 'MFE_SCRIPT_LOAD_FAILED';
            // Upgrade race recovery: refresh runtime descriptor at most 1 time on SRI/load error
            if (allowRaceRetry && onRefreshRuntimeRef.current && code === 'MFE_SCRIPT_INTEGRITY_OR_NETWORK_ERROR') {
              const refreshed = await runWithBoundedAbortTimeout(
                onRefreshRuntimeRef.current,
                MFE_DEFAULT_CHECK_TIMEOUT_MS,
                controller.signal
              ).catch(() => null);
              if (generation !== generationRef.current || controller.signal.aborted) return;
              if (
                refreshed &&
                refreshed.mfe?.integritySha256 !== validated.descriptor.mfe.integritySha256
              ) {
                descriptorNeedsRefreshRef.current = false;
                activeDescriptorRef.current = refreshed;
                setActiveDescriptor(refreshed);
                await attemptMount(refreshed, false);
                return;
              }
            }
            setErrorType('integrity');
            setErrorCode(code);
            setError(
              loadErr instanceof Error
                ? loadErr.message
                : tRef.current('common.appLoader.integrityError', 'Remote application bundle failed integrity verification.')
            );
            return;
          }

          if (generation !== generationRef.current || controller.signal.aborted) return;

          const hostEl = containerRef.current;
          if (!hostEl) {
            setErrorType('unknown');
            setErrorCode('MFE_CONTAINER_UNAVAILABLE');
            setError(tRef.current('common.appLoader.containerUnavailable', 'Application mount container is unavailable.'));
            return;
          }

          const handleRevoked = (reasonCode: string, nextDescriptor?: MfeRuntimeDescriptor | null) => {
            if (generation !== generationRef.current) return;

            // Section 7 items 3, 4, 5:
            // ONLY when the App is still active, in-sync, same revocationEpoch, and ONLY its release digest changed:
            // - without unsaved work -> load the new version automatically
            // - with unsaved work -> keep the App on screen and show "A new version is ready" + "Load new version"
            // Any disable, removal, revocation, epoch change, or check failure MUST close immediately (security rule).
            const isPureReleaseUpdate = Boolean(
              reasonCode === 'MFE_RELEASE_OR_STATUS_CHANGED' &&
                nextDescriptor &&
                nextDescriptor.slug === validated.descriptor.slug &&
                nextDescriptor.status === 'active' &&
                nextDescriptor.inSync === true &&
                nextDescriptor.revocationEpoch === validated.descriptor.revocationEpoch &&
                nextDescriptor.observedDigest !== validated.descriptor.observedDigest
            );

            if (isPureReleaseUpdate && nextDescriptor) {
              const nextCheck = validateMfeRuntimeDescriptor(nextDescriptor, {
                appSlug,
                apiOrigin,
                expectedInstanceId: instanceId,
              });
              if (nextCheck.ok) {
                if (!isDirtyRef.current) {
                  descriptorNeedsRefreshRef.current = false;
                  activeDescriptorRef.current = nextDescriptor;
                  setActiveDescriptor(nextDescriptor);
                  void loadRemote(nextDescriptor);
                  return;
                }
                // Has unsaved work: preserve mounted DOM & typed text, show banner, and keep security revocation monitoring active
                setPendingReleaseUpdate(nextDescriptor);
                if (onRefreshRuntimeRef.current) {
                  monitorStopRef.current?.();
                  const followUpMonitor = startMfeLifecycleMonitor({
                    expectedSlug: nextDescriptor.slug,
                    expectedObservedDigest: nextDescriptor.observedDigest,
                    expectedRevocationEpoch: nextDescriptor.revocationEpoch,
                    checkRuntime: (sig) =>
                      onRefreshRuntimeRef.current ? onRefreshRuntimeRef.current(sig) : Promise.resolve(null),
                    onRevoked: (followReason, followDesc) => handleRevoked(followReason, followDesc),
                  });
                  monitorStopRef.current = () => followUpMonitor.stop();
                  monitorTriggerRef.current = () => followUpMonitor.triggerCheck();
                }
                return;
              }
            }

            descriptorNeedsRefreshRef.current = true;
            teardownMountedApp();
            setErrorType('revoked');
            setErrorCode(reasonCode);
            setError(
              tRef.current(
                'common.appLoader.revokedMessage',
                'This application was disabled, updated, or your access changed. Reload to continue.'
              )
            );
          };

          const mountController = new AbortController();
          mountSignalControllerRef.current = mountController;

          const currentHandoff = initialTextHandoffRef.current;
          const isReloadAfterConsumedHandoff = Boolean(
            successfulMountsRef.current > 0 &&
              currentHandoff?.handoffId &&
              hasConsumedTextHandoff(currentHandoff.handoffId)
          );

          const bridge = createMfeHostBridge({
            descriptor: validated.descriptor,
            subPath,
            locale: i18n.language || 'vi',
            signal: mountController.signal,
            user: userRef.current
              ? {
                  id: typeof userRef.current.id === 'string' ? userRef.current.id : '',
                  role: typeof userRef.current.role === 'string' ? userRef.current.role : '',
                  permissions: permissionsRef.current,
                  displayName: (() => {
                    const u = userRef.current as Record<string, unknown>;
                    const first = typeof u.firstName === 'string' ? u.firstName.trim() : typeof u.first_name === 'string' ? u.first_name.trim() : '';
                    const last = typeof u.lastName === 'string' ? u.lastName.trim() : typeof u.last_name === 'string' ? u.last_name.trim() : '';
                    const full = [first, last].filter(Boolean).join(' ').trim();
                    return full || null;
                  })(),
                }
              : null,
            navigateImpl: (safePath) => {
              if (onNavigateRequestRef.current) {
                onNavigateRequestRef.current(safePath);
              } else {
                navigateRef.current(safePath);
              }
            },
            requestAppGatewayImpl: (slug, relPath, init) =>
              webbios.client.requestAppGateway(slug, relPath, init),
            openMediaPickerImpl: (pickerOptions, pickerSignal) =>
              new Promise<MfeMediaPickerResult>((resolve) => {
                if (pickerSignal.aborted || isUnmountedRef.current) {
                  resolve({ status: 'unavailable', code: 'MFE_SESSION_ABORTED' });
                  return;
                }
                if (mediaPickerSessionRef.current) {
                  mediaPickerSessionRef.current.resolve({ status: 'cancelled' });
                }
                const session = { options: pickerOptions, resolve };
                mediaPickerSessionRef.current = session;
                setMediaPickerSession(session);
              }),
            getAppPublicAddressStatusImpl: async (reqSignal) => {
              if (reqSignal.aborted || isUnmountedRef.current) return null;
              try {
                const res = (await webbios.client.get(
                  `/apps/${encodeURIComponent(validated.descriptor.slug)}/public-address`
                )) as {
                  success?: boolean;
                  supported?: boolean;
                  data?: MfeAppPublicAddressStatus | null;
                };
                if (!res?.supported || !res.data) return null;
                return { ...res.data, supported: true };
              } catch {
                return null;
              }
            },
            checkAppPublicAddressStatusImpl: async (reqSignal) => {
              if (reqSignal.aborted || isUnmountedRef.current) return null;
              const slugEnc = encodeURIComponent(validated.descriptor.slug);
              const readStatus = async () => {
                const res = (await webbios.client.get(`/apps/${slugEnc}/public-address`)) as {
                  success?: boolean;
                  supported?: boolean;
                  data?: (MfeAppPublicAddressStatus & { latestOperation?: { opId?: string } | null }) | null;
                };
                if (!res?.supported || !res.data) return null;
                return { ...res.data, supported: true };
              };
              try {
                const cur = await readStatus();
                if (!cur || reqSignal.aborted || isUnmountedRef.current) return cur;
                if (cur.state === 'being_prepared') {
                  try {
                    await webbios.client.post(`/apps/${slugEnc}/public-address/check`, {});
                  } catch {
                    // Best-effort reachability probe; re-read status below
                  }
                  if (reqSignal.aborted || isUnmountedRef.current) return null;
                  return await readStatus();
                }
                if (cur.state === 'being_created' && cur.latestOperation?.opId) {
                  try {
                    await webbios.client.post(`/apps/${slugEnc}/public-address/recover`, {
                      opId: cur.latestOperation.opId,
                      action: 'check',
                    });
                  } catch {
                    // Best-effort check; re-read status below
                  }
                  if (reqSignal.aborted || isUnmountedRef.current) return null;
                  return await readStatus();
                }
                return cur;
              } catch {
                return null;
              }
            },
            openAppPublicAddressSetupImpl: (setupSignal) =>
              new Promise<MfeAppPublicAddressSetupResult>((resolve) => {
                if (setupSignal.aborted || isUnmountedRef.current) {
                  resolve({ status: 'unavailable', code: 'MFE_SESSION_ABORTED' });
                  return;
                }
                if (publicAddressSessionRef.current) {
                  publicAddressSessionRef.current.resolve({ status: 'closed', data: null });
                }
                const session = { resolve };
                publicAddressSessionRef.current = session;
                setPublicAddressSession(session);
              }),
            initialTextHandoff: currentHandoff,
            onContentSaved: () => {
              onContentSavedRef.current?.();
            },
            onUnsavedChangesChange: (dirty) => {
              isDirtyRef.current = Boolean(dirty);
              registerDirtyAppRef.current?.(appSlug, Boolean(dirty));
              onUnsavedChangesRef.current?.(dirty);
            },
            onLifecycleRevoked: (reasonCode) => handleRevoked(reasonCode, null),
          });

          // Per-generation isolated mount scope prevents delayed/stale async mounts from clobbering newer DOM
          hostEl.replaceChildren();
          const mountScopeEl = document.createElement('div');
          mountScopeEl.className = 'h-full w-full';
          mountScopeEl.dataset.mfeMountGeneration = String(generation);
          hostEl.appendChild(mountScopeEl);

          let mountedHandle: { cleanup: () => Promise<unknown> };
          try {
            mountedHandle = await executeBoundedMfeMount({
              mod,
              mountContainer: mountScopeEl,
              host: bridge,
              mountController,
              isStale: () => generation !== generationRef.current || controller.signal.aborted,
            });
          } catch (mountErr: unknown) {
            if (generation !== generationRef.current || controller.signal.aborted) return;
            const mountCode =
              mountErr && typeof mountErr === 'object' && 'code' in mountErr
                ? String((mountErr as { code?: unknown }).code)
                : 'MFE_MOUNT_ERROR';
            setErrorType('unknown');
            setErrorCode(mountCode);
            setError(
              mountErr instanceof Error
                ? mountErr.message
                : t('common.appLoader.errorTitle', 'Application Load Error')
            );
            return;
          }

          if (generation !== generationRef.current || controller.signal.aborted) {
            void mountedHandle.cleanup();
            return;
          }

          activeUnmountRef.current = () => {
            void mountedHandle.cleanup();
          };
          successfulMountsRef.current += 1;
          if (isReloadAfterConsumedHandoff) {
            onReloadAfterHandoffConsumedRef.current?.();
          }
          setIsMounted(true);

          if (onRefreshRuntimeRef.current) {
            const monitor = startMfeLifecycleMonitor({
              expectedSlug: validated.descriptor.slug,
              expectedObservedDigest: validated.descriptor.observedDigest,
              expectedRevocationEpoch: validated.descriptor.revocationEpoch,
              checkRuntime: (sig) =>
                onRefreshRuntimeRef.current ? onRefreshRuntimeRef.current(sig) : Promise.resolve(null),
              onRevoked: (reasonCode, nextDesc) => handleRevoked(reasonCode, nextDesc),
            });
            monitorStopRef.current = () => monitor.stop();
            monitorTriggerRef.current = () => monitor.triggerCheck();
          }
        };

        await attemptMount(effectiveDescriptor, true);
      } catch (err: unknown) {
        if (generation !== generationRef.current || controller.signal.aborted) return;
        setErrorType('unknown');
        setErrorCode('MFE_LOAD_ERROR');
        setError(err instanceof Error ? err.message : tRef.current('common.appLoader.errorTitle'));
      } finally {
        if (generation === generationRef.current) {
          setIsLoading(false);
        }
      }
    },
    [
      appSlug,
      workerUrl,
      moduleName,
      appStatus,
      releaseMetadata,
      instanceId,
      descriptorIdentityKey,
      apiOrigin,
      subPath,
      i18n.language,
      userId,
      userRole,
      permissionsKey,
      teardownMountedApp,
    ]
  );

  useEffect(() => {
    void loadRemote();
    return () => {
      generationRef.current += 1;
      abortControllerRef.current?.abort();
      teardownMountedApp();
    };
  }, [loadRemote, teardownMountedApp]);

  // Trigger an immediate bounded runtime check when LifecycleProvider observes any App change
  const appChangeToken = lifecycle?.appChangeToken ?? 0;
  useEffect(() => {
    if (appChangeToken > 0 && monitorTriggerRef.current) {
      void monitorTriggerRef.current();
    }
  }, [appChangeToken]);

  const handleConfirmLoadNewVersion = () => {
    const next = pendingReleaseUpdate;
    setConfirmLoadNewOpen(false);
    if (!next) return;
    setPendingReleaseUpdate(null);
    descriptorNeedsRefreshRef.current = false;
    activeDescriptorRef.current = next;
    setActiveDescriptor(next);
    void loadRemote(next);
  };

  const handleRetry = async () => {
    setRetrying(true);
    setRetryCount((prev) => prev + 1);
    retryAbortControllerRef.current?.abort();
    const retryController = new AbortController();
    retryAbortControllerRef.current = retryController;
    try {
      if (onRefreshRuntime) {
        let latest: MfeRuntimeDescriptor | null = null;
        let retryFailureCode = 'MFE_RUNTIME_UNAVAILABLE';
        try {
          latest = await runWithBoundedAbortTimeout(
            onRefreshRuntime,
            MFE_DEFAULT_CHECK_TIMEOUT_MS,
            retryController.signal
          );
        } catch (refreshErr: unknown) {
          if (retryController.signal.aborted) return;
          retryFailureCode =
            refreshErr && typeof refreshErr === 'object' && 'code' in refreshErr
              ? String((refreshErr as { code?: unknown }).code)
              : 'MFE_RUNTIME_CHECK_FAILED';
        }
        if (retryController.signal.aborted) return;
        if (latest) {
          descriptorNeedsRefreshRef.current = false;
          activeDescriptorRef.current = latest;
          setActiveDescriptor(latest);
          await loadRemote(latest);
          return;
        }
        descriptorNeedsRefreshRef.current = true;
        teardownMountedApp();
        setErrorType('status');
        setErrorCode(retryFailureCode);
        setError(
          t(
            'common.appLoader.revokedMessage',
            'This application was disabled, updated, or your access changed. Reload to continue.'
          )
        );
        return;
      }
      await loadRemote();
    } finally {
      if (retryAbortControllerRef.current === retryController) {
        retryAbortControllerRef.current = null;
      }
      if (!isUnmountedRef.current) {
        setRetrying(false);
      }
    }
  };

  return (
    <RemoteErrorBoundary
      appSlug={appSlug}
      resetKey={`${appSlug}:${activeDescriptor?.observedDigest ?? workerUrl}:${subPath}`}
    >
      {isMounted && !error && pendingReleaseUpdate && (
        <div
          role="status"
          data-testid="mfe-new-version-banner"
          className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-2.5 border-b border-[var(--ws-brand-border)] bg-[var(--ws-tint)] text-[var(--ws-ink)] text-[13.5px]"
        >
          <span>
            {lang === 'vi' ? 'Đã có phiên bản mới' : 'A new version is ready'}
            {pendingReleaseUpdate.observedVersion ? ` (${pendingReleaseUpdate.observedVersion})` : ''}
          </span>
          <Button
            type="button"
            size="sm"
            variant="primary"
            data-testid="mfe-load-new-version-btn"
            onClick={() => setConfirmLoadNewOpen(true)}
          >
            {lang === 'vi' ? 'Tải phiên bản mới' : 'Load new version'}
          </Button>
        </div>
      )}
      <div
        ref={containerRef}
        data-mfe-host-container={appSlug}
        className={isMounted && !error ? 'h-full w-full' : 'hidden'}
      />
      <ConfirmDialog
        isOpen={confirmLoadNewOpen}
        onClose={() => setConfirmLoadNewOpen(false)}
        onConfirm={handleConfirmLoadNewVersion}
        title={lang === 'vi' ? 'Tải phiên bản mới và bỏ thay đổi chưa lưu?' : 'Discard unsaved changes and load new version?'}
        description={
          lang === 'vi'
            ? 'Nội dung bạn đang nhập chưa được lưu và sẽ bị mất khi tải phiên bản mới của ứng dụng.'
            : 'Your unsaved edits in this application will be discarded when loading the new version.'
        }
        confirmText={lang === 'vi' ? 'Tải phiên bản mới' : 'Load new version'}
        cancelText={lang === 'vi' ? 'Tiếp tục chỉnh sửa' : 'Keep editing'}
        variant="danger"
      />
      {isLoading && (
        <div className="flex items-center justify-center p-8 text-gray-500">
          <div className="text-center">
            <div className="w-8 h-8 border-4 border-blue-500 border-t-transparent rounded-full animate-spin mx-auto mb-3"></div>
            <p className="text-sm">{t('common.appLoader.loadingApp')}</p>
          </div>
        </div>
      )}
      {!isLoading && error && (
        <div className="p-6 max-w-xl mx-auto mt-8" role="alert">
          <div className="border border-red-200 dark:border-red-900/50 rounded-xl bg-red-50 dark:bg-red-950/30 overflow-hidden">
            <div className="px-5 py-4 border-b border-red-200 dark:border-red-900/50 bg-red-100/50 dark:bg-red-900/20 flex items-center gap-3">
              <AlertTriangle size={20} className="text-red-600 dark:text-red-400 flex-shrink-0" />
              <h3 className="text-base font-semibold text-red-800 dark:text-red-300">
                {errorType === 'revoked'
                  ? t('common.appLoader.revokedTitle', 'Application Session Updated')
                  : t('common.appLoader.errorTitle')}
              </h3>
            </div>

            <div className="p-5 space-y-4">
              <p className="text-sm text-red-700 dark:text-red-300 leading-relaxed">{error}</p>

              {errorCode && (
                <p className="text-xs font-mono text-red-600/80 dark:text-red-400/80">
                  Code: {errorCode}
                </p>
              )}

              {(errorType === 'integrity' || errorType === 'deferred' || errorType === 'status') && (
                <div className="p-3 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/50 rounded-lg">
                  <p className="text-xs text-amber-800 dark:text-amber-300 font-medium mb-1">
                    {t('common.appLoader.integrityNoticeTitle', 'MFE Integrity Enforcement (Fail-Closed)')}
                  </p>
                  <p className="text-xs text-amber-700 dark:text-amber-400 leading-relaxed">
                    {t(
                      'common.appLoader.integrityNoticeBody',
                      'First-party MFE bundles require active release state, server-verified SHA-256, and browser SRI matching.'
                    )}
                  </p>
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
      {mediaPickerSession && (
        <MediaManager
          client={webbios}
          isOpen={true}
          multiple={Boolean(mediaPickerSession.options.multiple)}
          allowPrivate={mediaPickerSession.options.allowPrivate !== false}
          title={mediaPickerSession.options.title}
          canManageStorage={Boolean(
            user?.role === 'owner' ||
              (Array.isArray(permissions) && permissions.includes('settings:edit'))
          )}
          onTurnOnStorage={async () => {
            const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
            const res = await launchTurnOnImageStorageFlow(isVi);
            if (res.ok && res.action === 'executor_upgrade_required') {
              closeMediaPickerSession({ status: 'cancelled' });
              navigate(res.updatesPath);
            }
          }}
          onClose={() => closeMediaPickerSession({ status: 'cancelled' })}
          onSelect={(selected: string | string[], selectedItems?: Array<{ id?: string; url: string; filename?: string; mimeType?: string; visibility?: 'public' | 'private' }>) => {
            const rawList = Array.isArray(selected) ? selected : typeof selected === 'string' ? [selected] : [];
            const itemByUrl = new Map((selectedItems ?? []).map((it) => [it.url, it]));
            const items: MfeMediaAssetMetadata[] = rawList
              .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
              .map((rawUrl) => {
                const trimmed = rawUrl.trim();
                const realRecord = itemByUrl.get(trimmed);
                let filename: string | null = realRecord?.filename ?? null;
                if (!filename) {
                  try {
                    const parsed = new URL(trimmed, 'https://placeholder.local');
                    const seg = parsed.pathname.split('/').filter(Boolean).pop();
                    filename = seg ? decodeURIComponent(seg) : null;
                  } catch {
                    filename = null;
                  }
                }
                return {
                  id: realRecord?.id ?? null,
                  url: trimmed,
                  filename,
                  mimeType: realRecord?.mimeType ?? null,
                  visibility: realRecord?.visibility ?? (mediaPickerSession.options.allowPrivate === false ? 'public' : 'private'),
                };
              });
            closeMediaPickerSession(
              items.length > 0 ? { status: 'selected', items } : { status: 'cancelled' }
            );
          }}
        />
      )}
      {publicAddressSession && (
        <AppPublicAddressModal
          open={true}
          appSlug={appSlug}
          onClose={(latest) => {
            const active = publicAddressSessionRef.current;
            publicAddressSessionRef.current = null;
            setPublicAddressSession(null);
            active?.resolve(
              latest ? { status: 'updated', data: latest } : { status: 'closed', data: null }
            );
          }}
          onNavigateUpdates={() => navigateRef.current('/webbios/updates')}
        />
      )}
    </RemoteErrorBoundary>
  );
}
