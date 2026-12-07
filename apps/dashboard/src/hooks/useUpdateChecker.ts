import { useState, useEffect, useCallback } from 'react';
import { clearLegacyUpdateCachesAndDefer } from '../utils/security';

/**
 * Fail-closed update checker hook (WP-P2-04).
 *
 * Security invariant:
 * - Legacy external Platform update polling is disabled unconditionally (even when an external
 *   platform API URL env variable is configured) until a trusted signed release contract is
 *   separately approved.
 * - Clears any stale `webbios_update_status` / `webbios_active_update_job` cache entries on mount
 *   and on manual refresh, issuing zero outbound network requests.
 */
export function useUpdateChecker(forceRefresh = false) {
  const [deferredState, setDeferredState] = useState(() =>
    clearLegacyUpdateCachesAndDefer(typeof window !== 'undefined' ? window.localStorage : null)
  );
  const [loadingCheck] = useState(false);

  const checkUpdate = useCallback(async (_overrideForce = false) => {
    const next = clearLegacyUpdateCachesAndDefer(
      typeof window !== 'undefined' ? window.localStorage : null
    );
    setDeferredState(next);
    return next;
  }, []);

  useEffect(() => {
    void checkUpdate(forceRefresh);
  }, [forceRefresh, checkUpdate]);

  return {
    hasUpdate: deferredState.hasUpdate,
    latestVersion: deferredState.latestVersion,
    releaseNotes: deferredState.releaseNotes,
    deferred: deferredState.deferred,
    deferredMessage: deferredState.message,
    errorCode: deferredState.errorCode,
    loadingCheck,
    checkUpdate,
  };
}
