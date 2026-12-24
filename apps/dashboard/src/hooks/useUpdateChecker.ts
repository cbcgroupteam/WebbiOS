import { useState, useEffect, useCallback } from 'react';
import { clearLegacyUpdateCaches } from '../utils/security';
import {
  resolveAuthorizedDiscoveryChannel,
  type AuthorizedDiscoveryChannel,
  type SanitizedMaterialSummary,
} from '../utils/lifecycle-policy';
import type { MaterialExecutorPrerequisite } from '../components/lifecycle/MaterialEffectsSummary';
import { webbios } from '../api';

export type DiscoveryChannel = AuthorizedDiscoveryChannel;

export interface CoreRuntimeStatusData {
  releaseSlug: string;
  instanceId: string | null;
  coreReleaseVersion: string | null;
  apiVersion: string | null;
  apiReleaseDigest: string | null;
  dashboardVersion: string | null;
  dashboardReleaseDigest: string | null;
  sdkCompatVersion: string | null;
  overlayConfigVersion: number | null;
  overlayDigest: string | null;
  schemaVersion: string | null;
  appliedCount: number;
  schemaObserved: boolean;
  versionState: 'aligned' | 'intermediate_mismatch' | 'unverified_local';
  source: 'receipt_verified' | 'env_metadata' | 'unverified';
  lastDeploymentId: string | null;
  lastOpId: string | null;
  observedAt: string | null;
  domainMode: 'free_domain' | 'custom_domain';
  transportProfile: 'custom_domain' | 'basic_t2';
  controlPlaneConfigured: boolean;
  executorDispatchConfigured: boolean;
  activeBlockingOperation: { opId: string; state: string } | null;
}

export interface CoreAvailableReleaseItem {
  version: string;
  releaseId: string | null;
  bundleSha256: string | null;
  hasUpdate: boolean;
  isDowngrade: boolean;
  signatureVerified: boolean;
  hasSignedComponentDigests: boolean;
  planEligible: boolean;
  materialPreview?: SanitizedMaterialSummary | null;
}

export interface CoreUpdateCheckData {
  channel: DiscoveryChannel;
  releaseSlug: string;
  currentVersion: string | null;
  candidateVersion: string;
  bundleSha256: string | null;
  releaseId: string | null;
  hasUpdate: boolean;
  isDowngrade: boolean;
  signatureVerified: boolean;
  hasSignedComponentDigests?: boolean;
  planEligible?: boolean;
  allAppsCompatible: boolean;
  executorPrerequisite?: MaterialExecutorPrerequisite | null;
  appCompatibility: Array<{
    slug: string;
    status: string;
    requiredCoreRange: string | null;
    compatible: boolean;
  }>;
  materialPreview?: SanitizedMaterialSummary | null;
  availableReleases?: CoreAvailableReleaseItem[];
}

/**
 * Queries Core API `/v1/admin/updates/status` and `/v1/admin/updates/check` only.
 * Never polls external legacy Platform endpoints from the browser and never invents
 * hardcoded fallback versions when runtime metadata is unavailable.
 */
export function useUpdateChecker(autoCheck = false, initialChannel?: DiscoveryChannel) {
  const resolvedDefault = resolveAuthorizedDiscoveryChannel(initialChannel);
  const [channel, setChannel] = useState<DiscoveryChannel>(
    resolvedDefault.ok ? resolvedDefault.channel : 'preview'
  );
  const [status, setStatus] = useState<CoreRuntimeStatusData | null>(null);
  const [checkResult, setCheckResult] = useState<CoreUpdateCheckData | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [loadingCheck, setLoadingCheck] = useState(false);
  const [creatingPlan, setCreatingPlan] = useState(false);

  const loadStatus = useCallback(async () => {
    clearLegacyUpdateCaches(typeof window !== 'undefined' ? window.localStorage : null);
    setLoadingStatus(true);
    try {
      const res = (await webbios.client.get('/updates/status')) as {
        success?: boolean;
        data?: CoreRuntimeStatusData;
        error?: string;
        error_code?: string;
      };
      if (res?.success && res.data) {
        setStatus(res.data);
      } else {
        setErrorCode(res?.error_code || 'STATUS_UNAVAILABLE');
        setMessage(res?.error || 'Unable to inspect observed Core runtime version.');
      }
    } catch (err: unknown) {
      setErrorCode('STATUS_UNAVAILABLE');
      setMessage(err instanceof Error ? err.message : 'Unable to inspect observed Core runtime version.');
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  const checkUpdate = useCallback(
    async (targetChannel: DiscoveryChannel = channel) => {
      clearLegacyUpdateCaches(typeof window !== 'undefined' ? window.localStorage : null);
      setLoadingCheck(true);
      setErrorCode(null);
      setMessage(null);
      try {
        const res = (await webbios.client.get(
          `/updates/check?channel=${encodeURIComponent(targetChannel)}`
        )) as {
          success?: boolean;
          data?: CoreUpdateCheckData;
          error?: string;
          error_code?: string;
        };
        if (res?.success && res.data) {
          setCheckResult(res.data);
          return { ok: true as const, data: res.data };
        }
        setCheckResult(null);
        const code = res?.error_code || 'UPDATE_CHECK_FAILED';
        const msg = res?.error || 'Control plane update check unavailable.';
        setErrorCode(code);
        setMessage(msg);
        return { ok: false as const, code, message: msg };
      } catch (err: unknown) {
        setCheckResult(null);
        const msg = err instanceof Error ? err.message : 'Control plane update check unavailable.';
        setErrorCode('UPDATE_CHECK_UNAVAILABLE');
        setMessage(msg);
        return { ok: false as const, code: 'UPDATE_CHECK_UNAVAILABLE', message: msg };
      } finally {
        setLoadingCheck(false);
      }
    },
    [channel]
  );

  const createPlanFromCatalog = useCallback(
    async (targetVersion: string, targetChannel: DiscoveryChannel = channel) => {
      setCreatingPlan(true);
      setErrorCode(null);
      setMessage(null);
      try {
        const res = (await webbios.client.post('/updates/plans/from-catalog', {
          channel: targetChannel,
          targetVersion,
        })) as {
          success?: boolean;
          data?: {
            opId: string;
            planHash: string;
            targetSlug?: string | null;
            targetVersion?: string | null;
            targetDigest?: string | null;
            targetOriginHost?: string | null;
            expiresAt?: string | null;
            operationType?: string | null;
            materialSummary?: SanitizedMaterialSummary | null;
            state: string;
          };
          note?: string;
          error?: string;
          error_code?: string;
        };
        if (res?.success && res.data) {
          return { ok: true as const, data: res.data, note: res.note };
        }
        const code = res?.error_code || 'PLAN_CREATE_FAILED';
        const msg = res?.error || 'Failed to create signed Core update plan.';
        setErrorCode(code);
        setMessage(msg);
        return { ok: false as const, code, message: msg };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to create signed Core update plan.';
        setErrorCode('PLAN_CREATE_FAILED');
        setMessage(msg);
        return { ok: false as const, code: 'PLAN_CREATE_FAILED', message: msg };
      } finally {
        setCreatingPlan(false);
      }
    },
    [channel]
  );

  useEffect(() => {
    if (autoCheck) {
      void loadStatus();
    } else {
      clearLegacyUpdateCaches(typeof window !== 'undefined' ? window.localStorage : null);
    }
  }, [autoCheck, loadStatus]);

  return {
    channel,
    setChannel,
    status,
    checkResult,
    hasUpdate: Boolean(checkResult?.hasUpdate),
    latestVersion: checkResult?.candidateVersion ?? null,
    errorCode,
    deferredMessage: message,
    loadingStatus,
    loadingCheck,
    creatingPlan,
    loadStatus,
    checkUpdate,
    createPlanFromCatalog,
  };
}
