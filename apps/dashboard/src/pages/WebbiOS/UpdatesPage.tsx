import { useState, useEffect, useCallback } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  DownloadCloud,
  HelpCircle,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { Badge, Button } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import { useUpdateChecker } from '../../hooks/useUpdateChecker';
import { webbios } from '../../api';
import {
  ACTIVE_LIFECYCLE_POLL_STATES,
  TERMINAL_ERROR_STATES,
  executeCoreOneClickFlow,
  isOperationActivelyPolling,
  resolveSelectedCoreUpdateCandidate,
  type ClientLifecycleStage,
  type LifecycleOperationRecord,
} from '../../utils/lifecycle-policy';
import { ReleaseNotesCard } from '../../components/lifecycle/ReleaseNotesCard';
import { OperationProgressBanner } from '../../components/lifecycle/OperationProgressBanner';
import { OperationHistoryList } from '../../components/lifecycle/OperationHistoryList';
import {
  RecoveryStatusPanel,
  type LifecycleRecoverySnapshot,
  type RecoveryAction,
} from '../../components/lifecycle/RecoveryStatusPanel';
import { PlanReviewModal } from '../../components/lifecycle/PlanReviewModal';
import { MaterialEffectsSummary } from '../../components/lifecycle/MaterialEffectsSummary';

const MAX_POLL_TICKS = 60;
const POLL_INTERVAL_MS = 3500;

export const UpdatesPage = () => {
  const { t, i18n } = useTranslation();
  const {
    channel,
    status,
    checkResult,
    errorCode,
    deferredMessage,
    loadingStatus,
    loadingCheck,
    creatingPlan,
    loadStatus,
    checkUpdate,
    createPlanFromCatalog,
  } = useUpdateChecker(true);

  const [operations, setOperations] = useState<LifecycleOperationRecord[]>([]);
  const [actionNotice, setActionNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [clientStage, setClientStage] = useState<ClientLifecycleStage>('idle');
  const [busyOpId, setBusyOpId] = useState<string | null>(null);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [pollingExhausted, setPollingExhausted] = useState(false);
  const [recoverySnapshot, setRecoverySnapshot] = useState<LifecycleRecoverySnapshot | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [recoveryStatusMsg, setRecoveryStatusMsg] = useState<string | null>(null);

  const loadRecoverySnapshot = useCallback(async () => {
    try {
      const res = (await webbios.client.get('/updates/recovery')) as { data?: LifecycleRecoverySnapshot };
      if (res?.data) {
        setRecoverySnapshot(res.data);
      }
    } catch {
      // keep existing snapshot; handled by notice on explicit check
    }
  }, []);
  const [trackedOpId, setTrackedOpId] = useState<string | null>(null);
  const [reviewingPlan, setReviewingPlan] = useState<LifecycleOperationRecord | null>(null);

  const loadOperations = useCallback(async () => {
    try {
      const res = (await webbios.client.get('/updates/operations')) as {
        success?: boolean;
        data?: LifecycleOperationRecord[];
      };
      if (res?.success && Array.isArray(res.data)) {
        // RC-6 defensive client guard: UpdatesPage only displays core_update operations
        setOperations(res.data.filter((op) => op.operationType === 'core_update'));
      }
    } catch {
      // Preserve last observed operation history on transient connectivity drop
    }
  }, []);

  useEffect(() => {
    void loadOperations();
    void checkUpdate(channel);
  }, [loadOperations, checkUpdate, channel]);

  const activeOperation =
    operations.find((op) => isOperationActivelyPolling(op)) ||
    operations.find((op) => ACTIVE_LIFECYCLE_POLL_STATES.has(op.state)) ||
    (trackedOpId ? operations.find((op) => op.opId === trackedOpId) ?? null : null) ||
    (operations[0] && (operations[0].state === 'planned' || TERMINAL_ERROR_STATES.has(operations[0].state))
      ? operations[0]
      : null);

  const hasActiveOperation = operations.some((op) => isOperationActivelyPolling(op));

  useEffect(() => {
    if (!hasActiveOperation) {
      setPollingExhausted(false);
      return;
    }
    let ticks = 0;
    let timerId = 0;
    let cancelled = false;
    setPollingExhausted(false);
    const schedule = () => {
      const delay = ticks >= MAX_POLL_TICKS ? 15000 : POLL_INTERVAL_MS;
      timerId = window.setTimeout(() => {
        if (cancelled) return;
        ticks += 1;
        if (ticks >= MAX_POLL_TICKS) {
          setPollingExhausted(true);
        }
        void loadOperations();
        void loadStatus();
        void loadRecoverySnapshot();
        schedule();
      }, delay);
    };
    schedule();
    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
    };
  }, [hasActiveOperation, loadOperations, loadStatus, loadRecoverySnapshot]);

  useEffect(() => {
    void loadRecoverySnapshot();
  }, [loadRecoverySnapshot]);

  const handleRecoveryCheck = async () => {
    if (recoveryBusy) return;
    setRecoveryBusy(true);
    setRecoveryStatusMsg(null);
    try {
      const opId = recoverySnapshot?.subject?.opId;
      if (opId) {
        const res = (await webbios.client.post(`/updates/recovery/${encodeURIComponent(opId)}/check`, {})) as {
          data?: LifecycleRecoverySnapshot;
        };
        if (res?.data) setRecoverySnapshot(res.data);
      } else {
        await loadRecoverySnapshot();
      }
      await loadOperations();
      await loadStatus();
    } catch {
      await loadRecoverySnapshot();
      setRecoveryStatusMsg('Network error while checking status. Refreshed live state before retry.');
    } finally {
      setRecoveryBusy(false);
    }
  };

  const handleRecoveryAction = async (action: NonNullable<RecoveryAction>, snap: LifecycleRecoverySnapshot) => {
    if (recoveryBusy) return;
    if (action === 'check_again') {
      await handleRecoveryCheck();
      return;
    }
    const opId = snap.subject?.opId;
    const planHash = snap.subject?.planHash;
    if (!opId || !planHash) return;
    setRecoveryBusy(true);
    setRecoveryStatusMsg(null);
    try {
      if (action === 'cancel') {
        await webbios.client.post(`/updates/plans/${encodeURIComponent(opId)}/cancel`, {
          expectedPlanHash: planHash,
        });
        await loadRecoverySnapshot();
        await loadOperations();
        await loadStatus();
        return;
      }
      const res = (await webbios.client.post(`/updates/recovery/${encodeURIComponent(opId)}/resolve`, {
        expectedPlanHash: planHash,
        expectedView: snap.view,
        action,
      })) as { data?: { repairPlan?: { opId: string; planHash: string; alreadyApproved?: boolean } } };
      if (action === 'finish_update' && res?.data?.repairPlan) {
        const rep = res.data.repairPlan;
        const startRes = (rep.alreadyApproved
          ? await webbios.client.post(`/updates/operations/${encodeURIComponent(rep.opId)}/redispatch`, {})
          : await webbios.client.post(`/updates/plans/${encodeURIComponent(rep.opId)}/approve`, {
              expectedPlanHash: rep.planHash,
            })) as { dispatch?: { accepted?: boolean } };
        if (startRes?.dispatch?.accepted !== true) {
          setRecoveryStatusMsg(
            i18n.language?.toLowerCase().startsWith('vi')
              ? 'Kế hoạch hoàn tất chưa thể bắt đầu. Hãy bấm "Hoàn tất cập nhật" để thử lại.'
              : 'The repair plan could not be started yet. Click "Finish the update" to retry.'
          );
        }
      }
      await loadRecoverySnapshot();
      await loadOperations();
      await loadStatus();
    } catch {
      await loadRecoverySnapshot();
      setRecoveryStatusMsg(
        i18n.language?.toLowerCase().startsWith('vi')
          ? 'Mất kết nối trong khi gửi yêu cầu. Trạng thái đã được đọc lại.'
          : 'Connection interrupted while submitting recovery action. State has been re-read.'
      );
    } finally {
      setRecoveryBusy(false);
    }
  };

  const handleManualCheck = async () => {
    setActionNotice(null);
    await loadStatus();
    await loadOperations();
    const res = await checkUpdate(channel);
    if (!res.ok) {
      setActionNotice({ kind: 'error', text: `${res.code}: ${res.message}` });
    }
  };

  const approvePlanByHash = async (opId: string, expectedPlanHash: string, targetVersion: string | null) => {
    setBusyOpId(opId);
    setClientStage('approving');
    try {
      const res = (await webbios.client.post(`/updates/plans/${encodeURIComponent(opId)}/approve`, {
        expectedPlanHash,
      })) as { success?: boolean; dispatch?: { accepted?: boolean; note?: string | null }; error?: string };
      if (res?.success) {
        setTrackedOpId(opId);
        setActionNotice({
          kind: res.dispatch?.accepted === false ? 'error' : 'info',
          text:
            res.dispatch?.accepted === false
              ? t('lifecycle.updates.redispatchPending')
              : t('lifecycle.updates.approvedQueued', { version: targetVersion ?? '' }),
        });
        await loadOperations();
        await loadStatus();
      } else {
        setActionNotice({ kind: 'error', text: res?.error || t('lifecycle.progress.failed') });
      }
    } catch (err: unknown) {
      setActionNotice({ kind: 'error', text: err instanceof Error ? err.message : t('lifecycle.progress.failed') });
    } finally {
      setBusyOpId(null);
      setClientStage('idle');
    }
  };

  const handleOneClickUpdate = async () => {
    if (!checkResult || status?.activeBlockingOperation) return;
    const candidate = resolveSelectedCoreUpdateCandidate(checkResult);
    if (!candidate.canStartOneClick || !candidate.selectedVersion) return;
    const targetVersion = candidate.selectedVersion;
    const reviewed = {
      version: targetVersion,
      bundleSha256: candidate.bundleSha256,
      signatureVerified: candidate.signatureVerified,
      planEligible: candidate.planEligible,
      allAppsCompatible: candidate.allAppsCompatible,
      isDowngrade: candidate.isDowngrade,
      materialPreview: candidate.materialPreview,
    };

    setActionNotice(null);
    setClientStage('creating_plan');
    const flow = await executeCoreOneClickFlow({
      reviewed,
      channel: checkResult.channel,
      createPlan: async (ver, ch) => {
        const res = await createPlanFromCatalog(ver, ch);
        if (!res.ok) return res;
        return {
          ok: true as const,
          data: {
            opId: res.data.opId,
            operationType: res.data.operationType ?? 'core_update',
            targetSlug: res.data.targetSlug ?? 'webbios-core',
            targetVersion: res.data.targetVersion ?? null,
            targetDigest: res.data.targetDigest ?? null,
            targetOriginHost: res.data.targetOriginHost ?? null,
            expiresAt: res.data.expiresAt ?? null,
            materialSummary: res.data.materialSummary ?? null,
            planHash: res.data.planHash,
            state: res.data.state,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        };
      },
      approvePlan: async (opId, expectedPlanHash) => {
        const prereq = checkResult.executorPrerequisite;
        if (prereq?.required) {
          if (prereq.mode === 'self_update') {
            const upgradeRes = (await webbios.client.post('/updates/executor/prerequisite-upgrade', {
              channel: checkResult.channel,
              targetVersion: prereq.minRequiredVersion ?? undefined,
            })) as { success?: boolean; error?: string; error_code?: string };
            if (!upgradeRes?.success) {
              return {
                success: false,
                error: upgradeRes?.error || t('lifecycle.material.executorUnreachableTitle'),
              };
            }
          } else if (prereq.mode === 'legacy_oauth_bootstrap' && prereq.bootstrapUrl) {
            window.location.assign(prereq.bootstrapUrl);
            return { success: false, error: 'Redirecting for one-time Executor upgrade authorization.' };
          } else if (prereq.mode === 'unreachable') {
            return { success: false, error: t('lifecycle.material.executorUnreachableTitle') };
          }
        }
        setBusyOpId(opId);
        setClientStage('approving');
        return (await webbios.client.post(`/updates/plans/${encodeURIComponent(opId)}/approve`, {
          expectedPlanHash,
        })) as { success?: boolean; dispatch?: { accepted?: boolean; note?: string | null }; error?: string };
      },
    });
    setBusyOpId(null);
    setClientStage('idle');

    if (flow.status === 'queued') {
      if (flow.opId) setTrackedOpId(flow.opId);
      setActionNotice({
        kind: 'info',
        text: t('lifecycle.updates.approvedQueued', { version: targetVersion }),
      });
      await loadOperations();
      await loadStatus();
    } else if (flow.status === 'dispatch_pending') {
      if (flow.opId) setTrackedOpId(flow.opId);
      setActionNotice({ kind: 'error', text: t('lifecycle.updates.redispatchPending') });
      await loadOperations();
    } else if (flow.status === 'requires_explicit_review' && flow.plan) {
      setTrackedOpId(flow.plan.opId);
      setReviewingPlan(flow.plan);
      setActionNotice({
        kind: 'error',
        text: `${t('lifecycle.common.planBindingMismatch')} (${flow.reason ?? 'REVIEW_REQUIRED'})`,
      });
      await loadOperations();
    } else {
      setActionNotice({
        kind: 'error',
        text: `${flow.reason ? `${flow.reason}: ` : ''}${flow.message || t('lifecycle.progress.failed')}`,
      });
    }
  };

  const handleRequestApprovePending = (op: LifecycleOperationRecord) => {
    setReviewingPlan(op);
  };

  const handleConfirmPendingPlan = async (op: LifecycleOperationRecord) => {
    setReviewingPlan(null);
    setActionNotice(null);
    await approvePlanByHash(op.opId, op.planHash, op.targetVersion);
  };

  const handleCancelUnclaimedPlan = async (op: LifecycleOperationRecord) => {
    setBusyOpId(op.opId);
    setActionNotice(null);
    try {
      const res = (await webbios.client.post(`/updates/plans/${encodeURIComponent(op.opId)}/cancel`, {})) as {
        success?: boolean;
        error?: string;
      };
      if (!res?.success && res?.error) {
        setActionNotice({ kind: 'error', text: res.error });
      }
      await loadOperations();
      await loadStatus();
    } catch (err: unknown) {
      setActionNotice({ kind: 'error', text: err instanceof Error ? err.message : t('lifecycle.progress.failed') });
    } finally {
      setBusyOpId(null);
    }
  };

  const handleRedispatchPlan = async (op: LifecycleOperationRecord) => {
    setBusyOpId(op.opId);
    setActionNotice(null);
    try {
      const res = (await webbios.client.post(`/updates/plans/${encodeURIComponent(op.opId)}/redispatch`, {})) as {
        success?: boolean;
        dispatch?: { accepted?: boolean; note?: string | null };
        error?: string;
        error_code?: string;
      };
      if (res?.success) {
        setTrackedOpId(op.opId);
        setActionNotice({
          kind: res.dispatch?.accepted ? 'info' : 'error',
          text: res.dispatch?.accepted
            ? t('lifecycle.updates.redispatchSent')
            : t('lifecycle.updates.redispatchPending'),
        });
        await loadOperations();
      } else {
        setActionNotice({
          kind: 'error',
          text: `${res?.error_code ? `${res.error_code}: ` : ''}${res?.error || t('lifecycle.progress.failed')}`,
        });
      }
    } catch (err: unknown) {
      setActionNotice({ kind: 'error', text: err instanceof Error ? err.message : t('lifecycle.progress.failed') });
    } finally {
      setBusyOpId(null);
    }
  };

  const observedVersion = status?.coreReleaseVersion || status?.apiVersion || null;
  const selectedCandidate = resolveSelectedCoreUpdateCandidate(checkResult);
  const activeMaterialPreview = selectedCandidate.materialPreview;
  const eligibleVersion = selectedCandidate.selectedVersion;
  const canStartOneClickUpdate = Boolean(
    checkResult &&
      selectedCandidate.canStartOneClick &&
      !status?.activeBlockingOperation &&
      !hasActiveOperation &&
      clientStage === 'idle' &&
      !creatingPlan
  );

  const stateBadge =
    status?.versionState === 'aligned'
      ? { variant: 'success' as const, text: t('lifecycle.updates.aligned') }
      : status?.versionState === 'intermediate_mismatch'
        ? { variant: 'error' as const, text: t('lifecycle.updates.mismatch') }
        : { variant: 'warning' as const, text: t('lifecycle.updates.unverifiedRuntime') };

  const notesVersion = eligibleVersion || observedVersion;

  return (
    <div className="p-6 max-w-4xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold text-cf-text dark:text-slate-100">
              {t('lifecycle.updates.title')}
            </h1>
            <button
              type="button"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent('webbios:open-support', { detail: { docId: t('webbios.updatesGuideDocId') } })
                )
              }
              className="text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 transition-colors focus:outline-none mt-1"
              title={t('common.viewGuide', 'View user guide')}
            >
              <HelpCircle size={18} strokeWidth={1.5} />
            </button>
          </div>
          <p className="text-cf-gray-text dark:text-slate-400 mt-1 text-sm">
            {t('lifecycle.updates.subtitle')}
          </p>
        </div>

        <Button
          type="button"
          variant="outline"
          onClick={() => void handleManualCheck()}
          disabled={loadingCheck || loadingStatus}
          className="flex items-center gap-2"
        >
          <RefreshCw className={loadingCheck ? 'animate-spin' : ''} size={15} />
          <span>{loadingCheck ? t('lifecycle.common.checking') : t('lifecycle.common.checkUpdates')}</span>
        </Button>
      </div>

      {status?.activeBlockingOperation &&
        (!activeOperation || status.activeBlockingOperation.opId !== activeOperation.opId) && (
        <div
          role="alert"
          className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-900/50 dark:bg-amber-950/30 p-4 text-sm text-amber-800 dark:text-amber-300 flex items-start gap-3"
        >
          <AlertTriangle size={18} className="mt-0.5 flex-shrink-0" />
          <div>
            <p className="font-semibold">{t('lifecycle.common.blockingOperationTitle')}</p>
            <p className="text-xs mt-0.5">{t('lifecycle.common.blockingOperationDesc')}</p>
          </div>
        </div>
      )}

      {recoverySnapshot &&
        ['not_responding', 'recovery_old', 'recovery_new', 'recovery_mixed', 'recovery_app', 'recovery_unknown'].includes(
          recoverySnapshot.view
        ) && (
          <RecoveryStatusPanel
            snapshot={recoverySnapshot}
            lang={i18n.language?.toLowerCase().startsWith('vi') ? 'vi' : 'en'}
            busy={recoveryBusy}
            pollingNotice={
              pollingExhausted
                ? i18n.language?.toLowerCase().startsWith('vi')
                  ? 'Đang tự động kiểm tra chậm hơn (mỗi 15 giây).'
                  : 'Automatic polling slowed to every 15 seconds.'
                : null
            }
            statusMessage={recoveryStatusMsg}
            onAction={handleRecoveryAction}
            onCheckAgain={handleRecoveryCheck}
          />
        )}

      <OperationProgressBanner
        operation={activeOperation}
        clientStage={clientStage}
        targetLabel={
          activeOperation?.targetVersion
            ? `WebbiOS Core v${activeOperation.targetVersion}`
            : eligibleVersion && clientStage !== 'idle'
              ? `WebbiOS Core v${eligibleVersion}`
              : 'WebbiOS Core'
        }
        showReloadAction
        pollingExhausted={pollingExhausted}
        onRefresh={() => {
          void loadOperations();
          void loadStatus();
        }}
        onApprovePending={(op) => handleRequestApprovePending(op)}
        onRetryDispatch={(op) => void handleRedispatchPlan(op)}
        onCancelPending={(op) => void handleCancelUnclaimedPlan(op)}
        actionBusy={Boolean(busyOpId) || clientStage !== 'idle'}
      />

      <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-lg shadow-sm overflow-hidden">
        <div className="p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center space-x-4">
              <div className="bg-blue-50 dark:bg-slate-800 p-3 rounded-full text-blue-600 dark:text-blue-400">
                {eligibleVersion ? <DownloadCloud size={26} /> : <CheckCircle2 size={26} className="text-green-600 dark:text-green-400" />}
              </div>
              <div>
                <h2 className="text-lg font-medium text-cf-text dark:text-slate-100">
                  {t('lifecycle.updates.cardTitle')}
                </h2>
                <p className="text-sm text-cf-gray-text dark:text-slate-400 mt-0.5">
                  {t('lifecycle.common.currentVersion')}:{' '}
                  <span className="font-semibold text-cf-text dark:text-slate-100">
                    {observedVersion ? `v${observedVersion}` : t('lifecycle.common.unverified')}
                  </span>
                </p>
              </div>
            </div>

            <Badge variant={stateBadge.variant}>{stateBadge.text}</Badge>
          </div>

          {checkResult && (
            <div className="rounded-lg border border-cf-border dark:border-slate-800 bg-background/50 dark:bg-slate-950/40 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <p className="text-sm font-medium text-cf-text dark:text-slate-100">
                    {eligibleVersion
                      ? `${t('lifecycle.common.updateAvailable')}: ${observedVersion ? `v${observedVersion} → ` : ''}v${eligibleVersion}`
                      : t('lifecycle.common.upToDate')}
                  </p>
                  {selectedCandidate.isDowngrade && (
                    <p className="text-xs text-amber-700 dark:text-amber-300">
                      {t('lifecycle.common.downgradeBlocked')}
                    </p>
                  )}
                  {!selectedCandidate.allAppsCompatible && (
                    <p className="text-xs text-red-600 dark:text-red-400">
                      {t('lifecycle.common.incompatibleApps')}
                    </p>
                  )}
                  {!selectedCandidate.signatureVerified && (
                    <p className="text-xs text-amber-700 dark:text-amber-300">
                      {t('lifecycle.common.signatureUnverified')}
                    </p>
                  )}
                </div>

                {eligibleVersion && (
                  <Button
                    type="button"
                    disabled={!canStartOneClickUpdate}
                    onClick={() => void handleOneClickUpdate()}
                  >
                    {clientStage !== 'idle' || creatingPlan
                      ? t('lifecycle.updates.updatingNow')
                      : t('lifecycle.updates.updateNow', { version: eligibleVersion })}
                  </Button>
                )}
              </div>

              {eligibleVersion && (
                <MaterialEffectsSummary
                  material={activeMaterialPreview}
                  executorPrerequisite={(checkResult as { executorPrerequisite?: any } | null)?.executorPrerequisite ?? null}
                />
              )}

              <ReleaseNotesCard productSlug="webbios-core" version={notesVersion} />
            </div>
          )}

          {!checkResult && observedVersion && (
            <ReleaseNotesCard productSlug="webbios-core" version={observedVersion} />
          )}

          {(actionNotice || deferredMessage) && (
            <div
              role="status"
              className={`p-3.5 rounded-lg border text-xs ${
                actionNotice?.kind === 'info'
                  ? 'bg-blue-50 border-blue-200 text-blue-900 dark:bg-blue-950/20 dark:border-blue-800/60 dark:text-blue-200'
                  : 'bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-950/20 dark:border-amber-800/50 dark:text-amber-300'
              }`}
            >
              {actionNotice ? actionNotice.text : `${errorCode ? `${errorCode}: ` : ''}${deferredMessage}`}
            </div>
          )}

          <div className="pt-2 border-t border-cf-border dark:border-slate-800">
            <button
              type="button"
              onClick={() => setShowDiagnostics((prev) => !prev)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-cf-gray-text hover:text-cf-text dark:text-slate-400 dark:hover:text-slate-200 transition-colors"
            >
              <ShieldCheck size={14} />
              <span>{t('lifecycle.diagnostics.toggle')}</span>
              {showDiagnostics ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            </button>

            {showDiagnostics && (
              <div className="mt-4 space-y-4">
                <dl className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                  <div className="rounded-lg border border-cf-border dark:border-slate-800 p-3">
                    <dt className="text-cf-gray-text dark:text-slate-400">{t('lifecycle.diagnostics.coreApi')}</dt>
                    <dd className="mt-1 font-mono text-cf-text dark:text-slate-100">{status?.apiVersion ?? 'unverified'}</dd>
                    <dd className="mt-0.5 font-mono text-[11px] text-cf-gray-text truncate" title={status?.apiReleaseDigest ?? ''}>
                      {status?.apiReleaseDigest ? `sha256:${status.apiReleaseDigest.slice(0, 16)}...` : 'digest: unverified'}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-cf-border dark:border-slate-800 p-3">
                    <dt className="text-cf-gray-text dark:text-slate-400">{t('lifecycle.diagnostics.adminDashboard')}</dt>
                    <dd className="mt-1 font-mono text-cf-text dark:text-slate-100">{status?.dashboardVersion ?? 'unverified'}</dd>
                    <dd className="mt-0.5 font-mono text-[11px] text-cf-gray-text truncate" title={status?.dashboardReleaseDigest ?? ''}>
                      {status?.dashboardReleaseDigest
                        ? `sha256:${status.dashboardReleaseDigest.slice(0, 16)}...`
                        : 'digest: unverified'}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-cf-border dark:border-slate-800 p-3">
                    <dt className="text-cf-gray-text dark:text-slate-400">{t('lifecycle.diagnostics.coreSchema')}</dt>
                    <dd className="mt-1 font-mono text-cf-text dark:text-slate-100">
                      {status?.schemaObserved ? status.schemaVersion ?? 'empty' : 'unverified'}
                    </dd>
                    <dd className="mt-0.5 text-[11px] text-cf-gray-text">
                      {status?.schemaObserved
                        ? t('lifecycle.diagnostics.migrationsApplied', { count: status.appliedCount })
                        : 'unverified'}
                    </dd>
                  </div>
                </dl>

                <div className="rounded-lg border border-cf-border dark:border-slate-800 p-3 text-xs font-mono text-cf-gray-text dark:text-slate-400 space-y-1">
                  <div>
                    {t('lifecycle.diagnostics.channelPolicy')}: {checkResult?.channel ?? channel} •{' '}
                    {checkResult?.signatureVerified ? 'ES256 verified' : 'unverified'} • source:{' '}
                    {status?.source ?? 'unverified'}
                  </div>
                  <div>
                    {t('lifecycle.diagnostics.dispatchStatus')}:{' '}
                    {status?.executorDispatchConfigured
                      ? t('lifecycle.diagnostics.dispatchConfigured')
                      : t('lifecycle.diagnostics.dispatchDisabled')}
                  </div>
                  {checkResult && (() => {
                    const selectedChecks = selectedCandidate.materialPreview?.compatibilityReport?.checks;
                    const diagCompat =
                      Array.isArray(selectedChecks) && selectedChecks.length > 0
                        ? selectedChecks.map((item) => ({
                            slug: item.slug,
                            status: item.status,
                            requiredRange: item.requiredRange,
                            compatible: item.compatible,
                          }))
                        : checkResult.appCompatibility.map((item) => ({
                            slug: item.slug,
                            status: item.status,
                            requiredRange: item.requiredCoreRange,
                            compatible: item.compatible,
                          }));
                    if (diagCompat.length === 0) return null;
                    return (
                      <div className="pt-1">
                        <div className="font-sans font-medium text-cf-text dark:text-slate-200 mb-1">
                          {t('lifecycle.diagnostics.compatibilityHeading')}
                        </div>
                        <ul className="space-y-0.5">
                          {diagCompat.map((item) => (
                            <li key={item.slug}>
                              {item.slug} ({item.status}) requires {item.requiredRange ?? 'none'} —{' '}
                              {item.compatible ? 'COMPATIBLE' : 'INCOMPATIBLE'}
                            </li>
                          ))}
                        </ul>
                      </div>
                    );
                  })()}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <OperationHistoryList
        title={t('lifecycle.updates.journalTitle')}
        operations={operations}
        busyOpId={busyOpId}
        onApprove={(op) => handleRequestApprovePending(op)}
        onRetryDispatch={(op) => void handleRedispatchPlan(op)}
      />

      <PlanReviewModal
        plan={reviewingPlan}
        displayName="WebbiOS Core"
        scopeKind="core"
        loading={Boolean(busyOpId) || clientStage !== 'idle'}
        onClose={() => setReviewingPlan(null)}
        onConfirm={(op) => void handleConfirmPendingPlan(op)}
      />
    </div>
  );
};
