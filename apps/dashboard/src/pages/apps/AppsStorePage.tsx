import { Clock, RefreshCw, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { webbios } from '../../api';
import { useAuth } from '../../App';
import { PageHeader, Button, ModalConfirm } from '@webbios/ui';
import {
  buildOwnerRecoveryReconcilePayload,
  executeAppPlanFlow,
  isOperationActivelyPolling,
  resolveAuthorizedDiscoveryChannel,
  type ClientLifecycleStage,
  type LifecycleOperationRecord,
  type SanitizedMaterialSummary,
} from '../../utils/lifecycle-policy';
import {
  computeAppStoreCounts,
  filterUnifiedApps,
  parseAppStoreFilterParam,
  reconcileUnifiedApps,
  type AppStoreFilter,
  type CatalogAppRecord,
  type InstalledAppRecord,
  type UnifiedAppItem,
} from '../../utils/app-store-view-model';
import { AppStoreCard } from '../../components/lifecycle/AppStoreCard';
import { AppDetailModal } from '../../components/lifecycle/AppDetailModal';
import { OperationHistoryModal } from '../../components/lifecycle/OperationHistoryModal';
import { PlanReviewModal } from '../../components/lifecycle/PlanReviewModal';
import { MaterialEffectsSummary, type ExecutorPrerequisiteSummary } from '../../components/lifecycle/MaterialEffectsSummary';

const MAX_APP_POLL_TICKS = 60;
const POLL_INTERVAL_MS = 3500;
const WEBBIOS_EXU_RESUME_KEY = 'webbios_executor_upgrade_resume_v1';

interface ExecutorResumeContinuation {
  readonly opId: string;
  readonly expectedPlanHash: string;
  readonly targetSlug: string;
  readonly targetVersion: string;
  readonly operationType: 'install' | 'update' | 'reinstall';
  readonly actorSub: string;
  readonly adminOrigin: string;
  readonly targetDigest: string;
  readonly manifestSha256: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

function consumeResumeContinuation(): ExecutorResumeContinuation | null {
  try {
    const raw = window.sessionStorage.getItem(WEBBIOS_EXU_RESUME_KEY);
    window.sessionStorage.removeItem(WEBBIOS_EXU_RESUME_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ExecutorResumeContinuation>;
    if (
      !parsed ||
      typeof parsed.opId !== 'string' ||
      typeof parsed.expectedPlanHash !== 'string' ||
      typeof parsed.targetSlug !== 'string' ||
      typeof parsed.targetVersion !== 'string' ||
      (parsed.operationType !== 'install' && parsed.operationType !== 'update' && parsed.operationType !== 'reinstall') ||
      typeof parsed.actorSub !== 'string' ||
      typeof parsed.adminOrigin !== 'string' ||
      typeof parsed.targetDigest !== 'string' ||
      typeof parsed.manifestSha256 !== 'string' ||
      typeof parsed.expiresAt !== 'string'
    ) {
      return null;
    }
    return parsed as ExecutorResumeContinuation;
  } catch {
    return null;
  }
}

const AppsStorePage = () => {
  const { t, i18n } = useTranslation();
  const { user, permissions } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const channelResolution = resolveAuthorizedDiscoveryChannel();
  const authorizedChannel = channelResolution.ok ? channelResolution.channel : 'preview';

  const canManageApps =
    user?.role === 'owner' ||
    (Array.isArray(permissions) && permissions.includes('apps:manage'));

  const [storeApps, setStoreApps] = useState<CatalogAppRecord[]>([]);
  const [installedApps, setInstalledApps] = useState<InstalledAppRecord[]>([]);
  const [operations, setOperations] = useState<LifecycleOperationRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [busyOpId, setBusyOpId] = useState<string | null>(null);
  const [clientStage, setClientStage] = useState<ClientLifecycleStage>('idle');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<AppStoreFilter>(() =>
    parseAppStoreFilterParam(searchParams.get('filter'))
  );
  const [statusNotice, setStatusNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [pollingExhausted, setPollingExhausted] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [detailAppSlug, setDetailAppSlug] = useState<string | null>(null);

  const [confirmReinstall, setConfirmReinstall] = useState<{
    slug: string;
    name: string;
    version: string;
    bundleSha256?: string | null;
    materialPreview?: SanitizedMaterialSummary | null;
    executorPrerequisite?: ExecutorPrerequisiteSummary | null;
  } | null>(null);
  const [confirmPrerequisiteAction, setConfirmPrerequisiteAction] = useState<{
    slug: string;
    name: string;
    operationType: 'install' | 'update';
    version: string;
    bundleSha256?: string | null;
    materialPreview?: SanitizedMaterialSummary | null;
    executorPrerequisite: ExecutorPrerequisiteSummary;
  } | null>(null);
  const resumedOpIdsRef = useRef<Set<string>>(new Set());
  const [confirmApprovePlan, setConfirmApprovePlan] = useState<{
    name: string;
    plan: LifecycleOperationRecord;
  } | null>(null);
  const [confirmToggleAction, setConfirmToggleAction] = useState<{
    slug: string;
    name: string;
    action: 'disable' | 'uninstall';
  } | null>(null);

  // Sync URL ?filter= changes (e.g. legacy /apps -> /apps/store?filter=installed redirect)
  useEffect(() => {
    const paramFilter = parseAppStoreFilterParam(searchParams.get('filter'));
    setActiveFilter(paramFilter);
  }, [searchParams]);

  const selectFilter = (next: AppStoreFilter) => {
    setActiveFilter(next);
    const nextParams = new URLSearchParams(searchParams);
    if (next === 'all') nextParams.delete('filter');
    else nextParams.set('filter', next);
    setSearchParams(nextParams, { replace: true });
  };

  const fetchData = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const [storeRes, installedRes, opsRes] = await Promise.all([
          webbios.client
            .get(`/marketplace/apps?channel=${encodeURIComponent(authorizedChannel)}`)
            .catch((err: unknown) => ({
              success: false,
              error: err instanceof Error ? err.message : t('lifecycle.common.controlPlaneUnavailable'),
            })),
          webbios.client.get('/apps').catch(() => ({ success: false, data: [] })),
          webbios.client.get('/apps/operations').catch(() => ({ success: false, data: [] })),
        ]);

        if (storeRes?.success && Array.isArray(storeRes.data)) {
          setStoreApps(storeRes.data as CatalogAppRecord[]);
        } else if (!silent) {
          setStoreApps([]);
          setStatusNotice({
            kind: 'error',
            text: storeRes?.error || t('lifecycle.common.controlPlaneUnavailable'),
          });
        }

        if (installedRes?.success && Array.isArray(installedRes.data)) {
          setInstalledApps(installedRes.data as InstalledAppRecord[]);
        }
        if (opsRes?.success && Array.isArray(opsRes.data)) {
          setOperations(opsRes.data as LifecycleOperationRecord[]);
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [authorizedChannel, t]
  );

  useEffect(() => {
    void fetchData(false);
  }, [fetchData]);

  // Handle automatic return from one-time customer-initiated Executor OAuth bootstrap (`F-EX-01`, `F-EX-02`, `F-EX-07`, `F-EX-09`).
  // SECURITY INVARIANT (`F-EX-09`): URL parameters alone NEVER authorise an installation or update.
  // Continuation requires a single-use same-origin browser-session continuation record written when the
  // authenticated Owner explicitly confirmed the prerequisite modal, bound to exact (actorSub, adminOrigin,
  // opId, expectedPlanHash, targetSlug, targetVersion, operationType, targetDigest, manifestSha256, expiresAt).
  useEffect(() => {
    const upgraded = searchParams.get('executorUpgraded');
    const upgradeErr = searchParams.get('executorUpgradeError');
    const resumeInstall = searchParams.get('resumeInstall');
    const resumeOpId = searchParams.get('resumeOpId');
    if (!upgraded && !upgradeErr) return;

    const cleaned = new URLSearchParams(searchParams);
    cleaned.delete('executorUpgraded');
    cleaned.delete('executorUpgradeError');
    cleaned.delete('resumeInstall');
    cleaned.delete('resumeOpId');
    cleaned.delete('resumeOpType');
    setSearchParams(cleaned, { replace: true });

    // Consume single-use continuation record immediately so replay / refresh can never reuse it.
    const continuation = consumeResumeContinuation();

    if (upgradeErr) {
      setStatusNotice({
        kind: 'error',
        text: `${t('lifecycle.material.executorUnreachableTitle')} (${upgradeErr})`,
      });
      return;
    }

    if (!upgraded) return;
    setStatusNotice({
      kind: 'info',
      text: t('lifecycle.material.executorSelfUpdateTitle', { version: upgraded }),
    });

    const validSlug = resumeInstall && /^[a-z][a-z0-9-]{1,31}$/.test(resumeInstall) ? resumeInstall : null;
    const validOpId = resumeOpId && /^op_[A-Za-z0-9_-]{8,48}$/.test(resumeOpId) ? resumeOpId : null;
    if (!validSlug) return;

    if (!validOpId || !canManageApps) {
      setDetailAppSlug(validSlug);
      return;
    }
    if (resumedOpIdsRef.current.has(validOpId)) return;
    resumedOpIdsRef.current.add(validOpId);

    void (async () => {
      setBusySlug(validSlug);
      setClientStage('approving');
      try {
        const [opRes, freshCatalogRes] = await Promise.all([
          webbios.client.get(`/apps/operations/${encodeURIComponent(validOpId)}`).catch(() => null) as Promise<{
            success?: boolean;
            data?: LifecycleOperationRecord;
          } | null>,
          webbios.client
            .get(`/marketplace/apps?channel=${encodeURIComponent(authorizedChannel)}`)
            .catch(() => null) as Promise<{
            success?: boolean;
            data?: CatalogAppRecord[];
          } | null>,
        ]);

        const op = opRes?.success ? opRes.data : null;
        const freshCatalog = freshCatalogRes?.success && Array.isArray(freshCatalogRes.data) ? freshCatalogRes.data : [];
        const freshItem = freshCatalog.find((item) => item.slug === validSlug) ?? null;

        const nowMs = Date.now();
        const continuationValid = Boolean(
          continuation &&
            user?.id &&
            continuation.actorSub === user.id &&
            continuation.adminOrigin === window.location.origin &&
            continuation.opId === validOpId &&
            continuation.targetSlug === validSlug &&
            Number.isFinite(Date.parse(continuation.expiresAt)) &&
            Date.parse(continuation.expiresAt) > nowMs
        );
        const notExpired = !op?.expiresAt || (Number.isFinite(Date.parse(op.expiresAt)) && Date.parse(op.expiresAt) > nowMs);
        const executorNowReady = Boolean(freshItem && !freshItem.executorPrerequisite?.required);
        const materialUnchanged = Boolean(
          continuationValid &&
            continuation &&
            op &&
            op.state === 'planned' &&
            op.opId === continuation.opId &&
            op.planHash === continuation.expectedPlanHash &&
            op.targetSlug === continuation.targetSlug &&
            op.targetVersion === continuation.targetVersion &&
            op.operationType === continuation.operationType &&
            notExpired &&
            op.materialSummary?.complete &&
            op.materialSummary?.compatibilityReport?.allCompatible &&
            op.materialSummary.targetDigest === continuation.targetDigest &&
            op.materialSummary.manifestSha256 === continuation.manifestSha256 &&
            freshItem?.materialPreview?.complete &&
            freshItem.materialPreview.targetDigest === continuation.targetDigest &&
            freshItem.materialPreview.manifestSha256 === continuation.manifestSha256
        );

        if (op && continuation && executorNowReady && materialUnchanged) {
          const approveRes = (await webbios.client.post(`/apps/plans/${encodeURIComponent(op.opId)}/approve`, {
            expectedPlanHash: continuation.expectedPlanHash,
            requireOriginalCreator: true,
          })) as { success?: boolean; dispatch?: { accepted?: boolean }; error?: string; error_code?: string };
          if (approveRes?.success) {
            setStatusNotice({
              kind: approveRes.dispatch?.accepted === false ? 'error' : 'info',
              text:
                approveRes.dispatch?.accepted === false
                  ? t('lifecycle.updates.redispatchPending')
                  : t('lifecycle.apps.notices.operationQueued', {
                      name: freshItem?.name || validSlug,
                      version: op.targetVersion ?? '',
                    }),
            });
          } else {
            setStatusNotice({
              kind: 'error',
              text: `${approveRes?.error_code ? `${approveRes.error_code}: ` : ''}${approveRes?.error || t('lifecycle.progress.failed')}`,
            });
          }
          await fetchData(true);
          return;
        }

        // No valid bound continuation, material effects changed, plan expired, or actor mismatch -> require renewed confirmation
        if (op && op.state === 'planned') {
          setConfirmApprovePlan({ name: freshItem?.name || validSlug, plan: op });
        } else {
          setDetailAppSlug(validSlug);
        }
        await fetchData(true);
      } finally {
        setBusySlug(null);
        setClientStage('idle');
      }
    })();
  }, [searchParams, setSearchParams, canManageApps, user?.id, authorizedChannel, fetchData, t]);

  const hasActiveOp = operations.some((op) => isOperationActivelyPolling(op));
  useEffect(() => {
    if (!hasActiveOp) {
      setPollingExhausted(false);
      return;
    }
    let ticks = 0;
    setPollingExhausted(false);
    const timer = window.setInterval(() => {
      ticks += 1;
      void fetchData(true);
      if (ticks >= MAX_APP_POLL_TICKS) {
        window.clearInterval(timer);
        setPollingExhausted(true);
      }
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hasActiveOp, fetchData]);

  const unifiedApps = useMemo(
    () =>
      reconcileUnifiedApps({
        catalogApps: storeApps,
        installedApps,
        operations,
        canManageApps,
        language: i18n.language,
      }),
    [storeApps, installedApps, operations, canManageApps, i18n.language]
  );

  const counts = useMemo(() => computeAppStoreCounts(unifiedApps), [unifiedApps]);
  const visibleApps = useMemo(
    () => filterUnifiedApps(unifiedApps, activeFilter, searchQuery),
    [unifiedApps, activeFilter, searchQuery]
  );

  const productNamesMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const app of unifiedApps) {
      map[app.slug] = app.name;
    }
    return map;
  }, [unifiedApps]);

  const handleReconcileReadiness = async (op: LifecycleOperationRecord) => {
    setBusySlug(op.targetSlug);
    setBusyOpId(op.opId);
    try {
      const res = (await webbios.client.post(`/apps/operations/${encodeURIComponent(op.opId)}/reconcile-readiness`, {})) as {
        success?: boolean;
        message?: string;
        error?: string;
      };
      setStatusNotice({
        kind: res?.success ? 'info' : 'error',
        text: res?.message || res?.error || t('lifecycle.recovery.verifyDispatched', 'Readiness verification requested.'),
      });
      await fetchData(true);
    } finally {
      setBusySlug(null);
      setBusyOpId(null);
    }
  };

  const handleCloseFailedRecovery = async (op: LifecycleOperationRecord, resolutionNote: string) => {
    const built = buildOwnerRecoveryReconcilePayload({
      op,
      resolutionNote,
      confirmStopped: true,
    });
    if (!built.ok) {
      setStatusNotice({
        kind: 'error',
        text: t(
          'lifecycle.recovery.proofMissing',
          'Closing this operation is blocked because no signed Executor termination receipt or interruption fence proof is recorded yet.'
        ),
      });
      return;
    }
    setBusySlug(op.targetSlug);
    setBusyOpId(op.opId);
    try {
      const res = (await webbios.client.post(
        `/updates/operations/${encodeURIComponent(op.opId)}/reconcile`,
        built.payload
      )) as {
        success?: boolean;
        error?: string;
      };
      setStatusNotice({
        kind: res?.success ? 'info' : 'error',
        text: res?.success
          ? t(
              'lifecycle.recovery.closeOperationSuccess',
              'Recovery operation closed safely. You can now create a new installation plan for a replacement release.'
            )
          : res?.error || 'Recovery reconciliation failed.',
      });
      await fetchData(true);
    } finally {
      setBusySlug(null);
      setBusyOpId(null);
    }
  };

  const handleCancelUnclaimed = async (op: LifecycleOperationRecord) => {
    setBusySlug(op.targetSlug);
    setBusyOpId(op.opId);
    try {
      const res = (await webbios.client.post(`/apps/plans/${encodeURIComponent(op.opId)}/cancel`, {})) as {
        success?: boolean;
        error?: string;
      };
      if (!res?.success && res?.error) {
        setStatusNotice({ kind: 'error', text: res.error });
      }
      await fetchData(true);
    } finally {
      setBusySlug(null);
      setBusyOpId(null);
    }
  };

  const handleAppLifecycleToggle = async (slug: string, name: string, action: 'enable' | 'disable' | 'uninstall') => {
    setBusySlug(slug);
    setStatusNotice(null);
    try {
      const res = (
        action === 'uninstall'
          ? await webbios.client.delete(`/apps/${encodeURIComponent(slug)}`)
          : await webbios.client.post(`/apps/${encodeURIComponent(slug)}/${action}`, {})
      ) as {
        success?: boolean;
        dataRetained?: boolean;
        dependents?: string[];
        error?: string;
        error_code?: string;
      };
      if (res?.success) {
        window.dispatchEvent(new Event('menusUpdated'));
        const noticeKey =
          action === 'uninstall'
            ? res.dataRetained === true
              ? 'lifecycle.apps.notices.uninstalled'
              : 'lifecycle.apps.notices.disabled'
            : action === 'disable'
              ? 'lifecycle.apps.notices.disabled'
              : 'lifecycle.apps.notices.enabled';
        setStatusNotice({
          kind: 'info',
          text: t(noticeKey, { name }),
        });
        await fetchData(true);
      } else {
        const depNote =
          Array.isArray(res?.dependents) && res.dependents.length > 0 ? ` [${res.dependents.join(', ')}]` : '';
        setStatusNotice({
          kind: 'error',
          text: `${res?.error_code ? `${res.error_code}: ` : ''}${res?.error || t('lifecycle.progress.failed')}${depNote}`,
        });
      }
    } finally {
      setBusySlug(null);
    }
  };

  const approveAppOperation = async (
    opId: string,
    expectedPlanHash: string,
    appName: string,
    targetVersion: string | null
  ) => {
    setBusyOpId(opId);
    setClientStage('approving');
    try {
      const res = (await webbios.client.post(`/apps/plans/${encodeURIComponent(opId)}/approve`, {
        expectedPlanHash,
      })) as { success?: boolean; dispatch?: { accepted?: boolean }; error?: string; error_code?: string };
      if (res?.success) {
        setStatusNotice({
          kind: res.dispatch?.accepted === false ? 'error' : 'info',
          text:
            res.dispatch?.accepted === false
              ? t('lifecycle.updates.redispatchPending')
              : t('lifecycle.apps.notices.operationQueued', { name: appName, version: targetVersion ?? '' }),
        });
        await fetchData();
      } else {
        setStatusNotice({
          kind: 'error',
          text: `${res?.error_code ? `${res.error_code}: ` : ''}${res?.error || t('lifecycle.progress.failed')}`,
        });
      }
    } finally {
      setBusyOpId(null);
    }
  };

  const handleOneClickStoreAction = async (
    slug: string,
    name: string,
    operationType: 'install' | 'update' | 'reinstall',
    targetVersion: string,
    bundleSha256?: string | null,
    materialPreview?: SanitizedMaterialSummary | null
  ) => {
    setBusySlug(slug);
    setClientStage('creating_plan');
    setStatusNotice(null);
    try {
      let planExecutorPrereq: ExecutorPrerequisiteSummary | null = null;
      let createdPlanRecord: LifecycleOperationRecord | null = null;
      let redirectedForBootstrap = false;
      const outcome = await executeAppPlanFlow({
        reviewed: {
          slug,
          operationType,
          targetVersion,
          bundleSha256: materialPreview?.targetDigest ?? bundleSha256 ?? null,
          materialPreview: materialPreview ?? null,
        },
        channel: authorizedChannel,
        createPlan: async () => {
          const res = (await webbios.client.post('/apps/plans/from-catalog', {
            slug,
            operationType,
            targetVersion,
            channel: authorizedChannel,
          })) as {
            success?: boolean;
            data?: LifecycleOperationRecord;
            executorPrerequisite?: ExecutorPrerequisiteSummary | null;
            error?: string;
            error_code?: string;
          };
          planExecutorPrereq = res?.executorPrerequisite ?? null;
          createdPlanRecord = res?.data ?? null;
          return res;
        },
        approvePlan: async (opId, expectedPlanHash) => {
          if (planExecutorPrereq?.required) {
            if (planExecutorPrereq.mode === 'legacy_oauth_bootstrap') {
              if (planExecutorPrereq.bootstrapUrl) {
                if (
                  user?.id &&
                  createdPlanRecord?.materialSummary?.targetDigest &&
                  createdPlanRecord?.materialSummary?.manifestSha256
                ) {
                  const nowIso = new Date().toISOString();
                  const maxExpiryMs = Date.now() + 10 * 60_000;
                  const planExpiryMs = createdPlanRecord.expiresAt ? Date.parse(createdPlanRecord.expiresAt) : maxExpiryMs;
                  const boundedExpiryIso = new Date(
                    Number.isFinite(planExpiryMs) ? Math.min(planExpiryMs, maxExpiryMs) : maxExpiryMs
                  ).toISOString();
                  const continuation: ExecutorResumeContinuation = {
                    opId,
                    expectedPlanHash,
                    targetSlug: slug,
                    targetVersion,
                    operationType,
                    actorSub: user.id,
                    adminOrigin: window.location.origin,
                    targetDigest: createdPlanRecord.materialSummary.targetDigest,
                    manifestSha256: createdPlanRecord.materialSummary.manifestSha256,
                    createdAt: nowIso,
                    expiresAt: boundedExpiryIso,
                  };
                  try {
                    window.sessionStorage.setItem(WEBBIOS_EXU_RESUME_KEY, JSON.stringify(continuation));
                  } catch {
                    // Fail closed: without sessionStorage continuation, post-OAuth return will require explicit confirmation.
                  }
                }
                redirectedForBootstrap = true;
                window.location.assign(planExecutorPrereq.bootstrapUrl);
                return { success: false, error_code: 'LEGACY_EXECUTOR_BOOTSTRAP_REDIRECT', error: 'Redirecting for one-time Executor upgrade authorization.' };
              }
              return { success: false, error_code: 'LEGACY_EXECUTOR_BOOTSTRAP_UNAVAILABLE', error: t('lifecycle.material.executorUnreachableTitle') };
            }
            if (planExecutorPrereq.mode === 'self_update') {
              const upgradeRes = (await webbios.client.post('/updates/executor/prerequisite-upgrade', {
                channel: authorizedChannel,
                targetVersion: planExecutorPrereq.minRequiredVersion ?? undefined,
              })) as { success?: boolean; error?: string; error_code?: string };
              if (!upgradeRes?.success) {
                return {
                  success: false,
                  error_code: upgradeRes?.error_code || 'EXECUTOR_SELF_UPDATE_FAILED',
                  error: upgradeRes?.error || t('lifecycle.material.executorUnreachableTitle'),
                };
              }
            } else if (planExecutorPrereq.mode === 'unreachable') {
              return {
                success: false,
                error_code: 'EXECUTOR_HEALTH_UNREACHABLE',
                error: t('lifecycle.material.executorUnreachableTitle'),
              };
            }
          }
          setClientStage('approving');
          return (await webbios.client.post(`/apps/plans/${encodeURIComponent(opId)}/approve`, {
            expectedPlanHash,
          })) as {
            success?: boolean;
            dispatch?: { accepted?: boolean };
            error?: string;
            error_code?: string;
          };
        },
      });

      if (redirectedForBootstrap) return;

      if (outcome.status === 'error') {
        setStatusNotice({ kind: 'error', text: `${outcome.reason ?? 'ERROR'}: ${outcome.message ?? t('lifecycle.progress.failed')}` });
        await fetchData(true);
        return;
      }
      if (outcome.status === 'requires_explicit_review' && outcome.plan) {
        setConfirmApprovePlan({ name, plan: outcome.plan });
        await fetchData(true);
        return;
      }
      setStatusNotice({
        kind: outcome.status === 'dispatch_pending' ? 'error' : 'info',
        text:
          outcome.status === 'dispatch_pending'
            ? t('lifecycle.updates.redispatchPending')
            : t('lifecycle.apps.notices.operationQueued', { name, version: targetVersion }),
      });
      await fetchData(true);
    } catch (err: unknown) {
      setStatusNotice({
        kind: 'error',
        text: err instanceof Error ? err.message : t('lifecycle.progress.failed'),
      });
    } finally {
      setBusySlug(null);
      setClientStage('idle');
    }
  };

  const handleApproveFromHistory = async (op: LifecycleOperationRecord) => {
    if (!op.planHash) return;
    setBusySlug(op.targetSlug);
    try {
      await approveAppOperation(op.opId, op.planHash, productNamesMap[op.targetSlug] || op.targetSlug, op.targetVersion);
    } finally {
      setBusySlug(null);
      setClientStage('idle');
    }
  };

  const handleRetryDispatchFromHistory = async (op: LifecycleOperationRecord) => {
    setBusySlug(op.targetSlug);
    setBusyOpId(op.opId);
    try {
      const res = (await webbios.client.post(`/apps/plans/${encodeURIComponent(op.opId)}/dispatch`, {})) as {
        success?: boolean;
        error?: string;
      };
      if (!res?.success && res?.error) {
        setStatusNotice({ kind: 'error', text: res.error });
      }
      await fetchData(true);
    } finally {
      setBusySlug(null);
      setBusyOpId(null);
    }
  };

  const triggerInstall = (item: UnifiedAppItem) => {
    const ver = item.catalogVersion || item.displayVersion;
    if (item.executorPrerequisite?.required) {
      setConfirmPrerequisiteAction({
        slug: item.slug,
        name: item.name,
        operationType: 'install',
        version: ver,
        bundleSha256: item.bundleSha256,
        materialPreview: item.materialPreview,
        executorPrerequisite: item.executorPrerequisite,
      });
      return;
    }
    void handleOneClickStoreAction(item.slug, item.name, 'install', ver, item.bundleSha256, item.materialPreview);
  };

  const triggerUpdate = (item: UnifiedAppItem) => {
    const ver = item.updateVersion || item.catalogVersion || item.displayVersion;
    if (item.executorPrerequisite?.required) {
      setConfirmPrerequisiteAction({
        slug: item.slug,
        name: item.name,
        operationType: 'update',
        version: ver,
        bundleSha256: item.bundleSha256,
        materialPreview: item.materialPreview,
        executorPrerequisite: item.executorPrerequisite,
      });
      return;
    }
    void handleOneClickStoreAction(item.slug, item.name, 'update', ver, item.bundleSha256, item.materialPreview);
  };

  const triggerReinstall = (item: UnifiedAppItem) => {
    const ver = item.catalogVersion || item.displayVersion;
    setConfirmReinstall({
      slug: item.slug,
      name: item.name,
      version: ver,
      bundleSha256: item.bundleSha256,
      materialPreview: item.materialPreview,
      executorPrerequisite: item.executorPrerequisite ?? null,
    });
  };

  const filterTabs: Array<{ id: AppStoreFilter; label: string; count: number }> = [
    { id: 'all', label: t('lifecycle.apps.filters.all', 'All Apps'), count: counts.all },
    { id: 'installed', label: t('lifecycle.apps.filters.installed', 'Installed'), count: counts.installed },
    { id: 'updates', label: t('lifecycle.apps.filters.updates', 'Updates Available'), count: counts.updates },
  ];

  const detailApp = detailAppSlug ? unifiedApps.find((a) => a.slug === detailAppSlug) ?? null : null;
  const detailAppOps = detailApp ? operations.filter((op) => op.targetSlug === detailApp.slug) : [];

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('lifecycle.apps.storeTitle', 'App Store')}
        guideDocId={t('apps.storeGuideDocId')}
        description={t('lifecycle.apps.storeSubtitle', 'Discover, install and manage applications for WebbiOS.')}
        actions={
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setHistoryOpen(true)}
              aria-label={t('lifecycle.apps.actions.history', 'History')}
            >
              <Clock size={14} className="mr-1.5" />
              <span>{t('lifecycle.apps.actions.history', 'History')}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void fetchData(false)}
              disabled={loading}
              aria-label={t('common.refresh', 'Refresh')}
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
            </Button>
          </div>
        }
      />

      {statusNotice && (
        <div
          role="status"
          className={`rounded-lg border px-4 py-3 text-sm ${
            statusNotice.kind === 'error'
              ? 'bg-red-50 dark:bg-red-950/30 border-red-200 dark:border-red-900 text-red-700 dark:text-red-300'
              : 'bg-blue-50 dark:bg-blue-950/30 border-blue-200 dark:border-blue-900 text-blue-700 dark:text-blue-300'
          }`}
        >
          {statusNotice.text}
        </div>
      )}

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search
            size={15}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-cf-gray-text dark:text-slate-400 pointer-events-none"
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('lifecycle.apps.searchPlaceholder', 'Search applications...')}
            aria-label={t('lifecycle.apps.searchPlaceholder', 'Search applications...')}
            className="w-full pl-9 pr-3 py-2 text-sm rounded-lg border border-cf-border dark:border-slate-700 bg-surface dark:bg-slate-900 text-cf-text dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-blue-500/40"
          />
        </div>

        <div
          role="tablist"
          aria-label={t('lifecycle.apps.filters.ariaLabel', 'Filter applications')}
          className="inline-flex items-center gap-1 p-1 rounded-lg bg-gray-100/80 dark:bg-slate-800/80 border border-cf-border/70 dark:border-slate-700/70 self-start sm:self-auto"
        >
          {filterTabs.map((tab) => {
            const selected = activeFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => selectFilter(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                  selected
                    ? 'bg-surface dark:bg-slate-900 text-cf-text dark:text-slate-100 shadow-sm'
                    : 'text-cf-gray-text dark:text-slate-400 hover:text-cf-text dark:hover:text-slate-200'
                }`}
              >
                <span>{tab.label}</span>
                <span
                  className={`px-1.5 py-0.5 rounded-full text-[11px] leading-none ${
                    selected
                      ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400'
                      : 'bg-gray-200/70 dark:bg-slate-700/70 text-cf-gray-text dark:text-slate-300'
                  }`}
                >
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map((idx) => (
            <div
              key={idx}
              className="h-52 rounded-xl border border-cf-border dark:border-slate-800 bg-surface dark:bg-slate-900 animate-pulse"
            />
          ))}
        </div>
      ) : visibleApps.length === 0 ? (
        <div className="rounded-xl border border-cf-border dark:border-slate-800 bg-surface dark:bg-slate-900 p-10 text-center space-y-2">
          <p className="text-sm font-medium text-cf-text dark:text-slate-200">
            {activeFilter === 'updates'
              ? t('lifecycle.apps.emptyUpdates', 'All installed applications are up to date.')
              : activeFilter === 'installed'
                ? t('lifecycle.apps.emptyInstalled', 'No applications are installed yet.')
                : t('lifecycle.apps.emptyCatalog', 'No matching applications found.')}
          </p>
          {activeFilter !== 'all' && (
            <Button type="button" size="sm" variant="outline" onClick={() => selectFilter('all')}>
              {t('lifecycle.apps.filters.all', 'All Apps')}
            </Button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {visibleApps.map((item) => (
            <AppStoreCard
              key={item.slug}
              item={item}
              busy={busySlug === item.slug}
              canManageApps={canManageApps}
              clientStage={clientStage}
              pollingExhausted={pollingExhausted}
              onRefreshStatus={() => void fetchData(true)}
              onOpenDetails={(slug) => setDetailAppSlug(slug)}
              onInstall={triggerInstall}
              onUpdate={triggerUpdate}
              onReinstall={triggerReinstall}
              onEnable={(app) => void handleAppLifecycleToggle(app.slug, app.name, 'enable')}
              onDisable={(app) => setConfirmToggleAction({ slug: app.slug, name: app.name, action: 'disable' })}
              onUninstall={(app) => setConfirmToggleAction({ slug: app.slug, name: app.name, action: 'uninstall' })}
              onReconcileReadiness={(op) => void handleReconcileReadiness(op)}
              onCancelPending={(op) => void handleCancelUnclaimed(op)}
            />
          ))}
        </div>
      )}

      <AppDetailModal
        open={Boolean(detailApp)}
        onClose={() => setDetailAppSlug(null)}
        slug={detailApp?.slug ?? ''}
        name={detailApp?.name ?? ''}
        publisher={detailApp?.publisher}
        developerName={detailApp?.developerName}
        icon={detailApp?.icon ?? null}
        iconBgColor={detailApp?.iconBgColor ?? null}
        description={detailApp?.displayDescription}
        version={detailApp?.displayVersion ?? 'unknown'}
        updateVersion={detailApp?.updateVersion ?? null}
        installedVersion={detailApp?.installedVersion ?? null}
        installedStatus={detailApp?.installedRecord?.status ?? null}
        installedRecord={detailApp?.installedRecord ?? null}
        materialPreview={detailApp?.materialPreview ?? null}
        executorPrerequisite={detailApp?.executorPrerequisite ?? null}
        latestOp={detailApp?.latestOp ?? null}
        appOperations={detailAppOps}
        primaryActionLabel={
          !detailApp || !canManageApps
            ? null
            : detailApp.primaryAction === 'install'
              ? t('lifecycle.apps.actions.installShort', 'Install')
              : detailApp.primaryAction === 'update'
                ? t('lifecycle.apps.actions.updateShort', 'Update')
                : detailApp.primaryAction === 'reinstall'
                  ? t('lifecycle.apps.actions.reinstall', 'Reinstall')
                  : detailApp.primaryAction === 'enable'
                    ? t('lifecycle.apps.actions.enable', 'Enable')
                    : null
        }
        primaryActionDisabled={
          !detailApp ||
          busySlug === detailApp.slug ||
          (detailApp.primaryAction !== 'enable' &&
            (detailApp.catalogRevoked || detailApp.displayVersion === 'unknown' || !detailApp.materialActionable))
        }
        onPrimaryAction={
          !detailApp
            ? undefined
            : () => {
                const target = detailApp;
                setDetailAppSlug(null);
                if (target.primaryAction === 'install') triggerInstall(target);
                else if (target.primaryAction === 'update') triggerUpdate(target);
                else if (target.primaryAction === 'reinstall') triggerReinstall(target);
                else if (target.primaryAction === 'enable') void handleAppLifecycleToggle(target.slug, target.name, 'enable');
              }
        }
        onEnable={
          detailApp && canManageApps
            ? () => {
                const target = detailApp;
                setDetailAppSlug(null);
                void handleAppLifecycleToggle(target.slug, target.name, 'enable');
              }
            : undefined
        }
        onDisable={
          detailApp && canManageApps
            ? () => {
                const target = detailApp;
                setDetailAppSlug(null);
                setConfirmToggleAction({ slug: target.slug, name: target.name, action: 'disable' });
              }
            : undefined
        }
        onUninstall={
          detailApp && canManageApps
            ? () => {
                const target = detailApp;
                setDetailAppSlug(null);
                setConfirmToggleAction({ slug: target.slug, name: target.name, action: 'uninstall' });
              }
            : undefined
        }
        onReinstall={
          detailApp && canManageApps && detailApp.inCatalog && !detailApp.catalogRevoked
            ? () => {
                const target = detailApp;
                setDetailAppSlug(null);
                triggerReinstall(target);
              }
            : undefined
        }
        lifecycleActionBusy={Boolean(detailApp && busySlug === detailApp.slug)}
        onReconcileReadiness={(op) => void handleReconcileReadiness(op)}
        onCloseFailedRecovery={(op, note) => void handleCloseFailedRecovery(op, note)}
        onCancelUnclaimed={(op) => void handleCancelUnclaimed(op)}
        onApprovePending={(op) => void handleApproveFromHistory(op)}
        onRetryDispatch={(op) => void handleRetryDispatchFromHistory(op)}
        busyOpId={busyOpId}
      />

      <OperationHistoryModal
        open={historyOpen}
        onClose={() => setHistoryOpen(false)}
        operations={operations}
        productNames={productNamesMap}
        busyOpId={busyOpId}
        onApprove={(op) => void handleApproveFromHistory(op)}
        onRetryDispatch={(op) => void handleRetryDispatchFromHistory(op)}
      />

      {confirmPrerequisiteAction && (
        <ModalConfirm
          isOpen={true}
          onClose={() => setConfirmPrerequisiteAction(null)}
          onConfirm={() => {
            const target = confirmPrerequisiteAction;
            setConfirmPrerequisiteAction(null);
            void handleOneClickStoreAction(
              target.slug,
              target.name,
              target.operationType,
              target.version,
              target.bundleSha256,
              target.materialPreview
            );
          }}
          title={
            confirmPrerequisiteAction.operationType === 'install'
              ? `${t('lifecycle.apps.actions.install', 'Install')} ${confirmPrerequisiteAction.name}`
              : `${t('lifecycle.apps.actions.update', 'Update')} ${confirmPrerequisiteAction.name}`
          }
          description={
            <div className="space-y-3 text-left">
              {confirmPrerequisiteAction.materialPreview && (
                <MaterialEffectsSummary
                  material={confirmPrerequisiteAction.materialPreview}
                  executorPrerequisite={confirmPrerequisiteAction.executorPrerequisite}
                  compact
                />
              )}
            </div>
          }
          confirmText={
            confirmPrerequisiteAction.operationType === 'install'
              ? t('lifecycle.apps.actions.install', 'Install')
              : t('lifecycle.apps.actions.update', 'Update')
          }
        />
      )}

      {confirmReinstall && (
        <ModalConfirm
          isOpen={true}
          onClose={() => setConfirmReinstall(null)}
          onConfirm={() => {
            const target = confirmReinstall;
            setConfirmReinstall(null);
            void handleOneClickStoreAction(
              target.slug,
              target.name,
              'reinstall',
              target.version,
              target.bundleSha256,
              target.materialPreview
            );
          }}
          title={t('lifecycle.apps.confirm.reinstallTitle', { name: confirmReinstall.name })}
          description={
            <div className="space-y-3 text-left">
              <p className="text-sm text-cf-gray-text dark:text-slate-300">
                {t('lifecycle.apps.confirm.reinstallMessage', {
                  name: confirmReinstall.name,
                  version: confirmReinstall.version,
                })}
              </p>
              {confirmReinstall.materialPreview && (
                <MaterialEffectsSummary
                  material={confirmReinstall.materialPreview}
                  executorPrerequisite={(confirmReinstall as { executorPrerequisite?: any }).executorPrerequisite ?? null}
                  compact
                />
              )}
            </div>
          }
          confirmText={t('lifecycle.apps.actions.reinstall', 'Reinstall')}
        />
      )}

      {confirmToggleAction && (
        <ModalConfirm
          isOpen={true}
          onClose={() => setConfirmToggleAction(null)}
          onConfirm={() => {
            const target = confirmToggleAction;
            setConfirmToggleAction(null);
            void handleAppLifecycleToggle(target.slug, target.name, target.action);
          }}
          title={t(
            confirmToggleAction.action === 'disable'
              ? 'lifecycle.apps.confirm.disableTitle'
              : 'lifecycle.apps.confirm.uninstallTitle',
            { name: confirmToggleAction.name }
          )}
          description={t(
            confirmToggleAction.action === 'disable'
              ? 'lifecycle.apps.confirm.disableMessage'
              : 'lifecycle.apps.confirm.uninstallMessage',
            { name: confirmToggleAction.name }
          )}
          confirmText={t(
            confirmToggleAction.action === 'disable'
              ? 'lifecycle.apps.actions.disable'
              : 'lifecycle.apps.actions.uninstall'
          )}
          variant={confirmToggleAction.action === 'uninstall' ? 'danger' : 'warning'}
        />
      )}

      {confirmApprovePlan && (
        <PlanReviewModal
          plan={confirmApprovePlan.plan}
          displayName={confirmApprovePlan.name}
          scopeKind="app"
          loading={busySlug !== null}
          onClose={() => setConfirmApprovePlan(null)}
          onConfirm={(plan) => {
            const name = confirmApprovePlan.name;
            setConfirmApprovePlan(null);
            if (plan.planHash) {
              void approveAppOperation(plan.opId, plan.planHash, name, plan.targetVersion);
            }
          }}
        />
      )}
    </div>
  );
};

export default AppsStorePage;
