/**
 * Unified Updates section inside Settings Dialog (`/settings/updates`).
 *
 * - Reads strictly from `useLifecycle()` (one shared state layer).
 * - Never calls status endpoints directly and never derives UI labels from `versionState`.
 * - Core and Apps share the same row structure, review page, 4-step progress list, and `RecoveryStatusPanel`.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ArrowLeft,
  Box,
  CheckCircle2,
  Database,
  Layers,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  WifiOff,
} from 'lucide-react';
import { Badge, Button, uiIconProps, UI_ICON_STROKE } from '@webbios/ui';
import { useUpdateReloadReadiness, refreshInterfaceAssetsBeforeReload } from '../../utils/update-reload-guard';
import { useLifecycle } from '../../contexts/LifecycleContext';
import { useWorkspace } from '../../contexts/WorkspaceContext';
import {
  formatLifecycleDate,
  isCompleteMaterialSummary,
  type LifecycleOperationRecord,
} from '../../utils/lifecycle-policy';
import {
  getLifecycleViewCopy,
  isProblemLifecycleView,
  isRecoveryPanelView,
  type LifecycleRecoverySnapshot,
  type RecoveryAction,
} from '../../utils/recovery-actions';
import { LifecycleStepProgress, type StepProgressPhase } from '../lifecycle/LifecycleStepProgress';
import { RecoveryStatusPanel } from '../lifecycle/RecoveryStatusPanel';
import { MaterialEffectsSummary } from '../lifecycle/MaterialEffectsSummary';
import { ReleaseNotesCard } from '../lifecycle/ReleaseNotesCard';
import { PlanReviewModal } from '../lifecycle/PlanReviewModal';
import { SettingsNoPermissionState } from './SettingsRow';

interface UpdatesSectionProps {
  readonly highlightedRow?: string | null;
}

function formatTimeHHMM(iso: string | null): string {
  if (!iso) return '--:--';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '--:--';
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function plainHistoryResultLabel(
  op: LifecycleOperationRecord,
  snapshot: LifecycleRecoverySnapshot | undefined,
  lang: 'en' | 'vi'
): { label: string; variant: 'default' | 'info' | 'success' | 'warning' | 'error' | 'outline' } {
  // D5: For finished operations or when the server returns `idle` (which carries Core releaseCheck),
  // ALWAYS show this operation's own result — never "Update available" from an unrelated Core release.
  const isFinishedState =
    op.state === 'succeeded' || op.state === 'compensated' || op.state === 'failed';
  if (snapshot && snapshot.subject?.opId === op.opId && snapshot.view !== 'idle' && !isFinishedState) {
    const unapprovedPlan = snapshot.view === 'waiting' && op.state === 'planned';
    const dispatchRefused = !unapprovedPlan && snapshot.view === 'waiting' && op.dispatch?.accepted === false;
    const copy = getLifecycleViewCopy(snapshot, { dispatchRefused, unapprovedPlan });
    return { label: copy.badge[lang], variant: copy.variant };
  }
  if (op.targetSlug === 'webbios-executor') {
    if (op.state === 'locked_executing') {
      return {
        label: lang === 'vi' ? 'Đang chuẩn bị' : 'Preparing',
        variant: 'info',
      };
    }
    if (op.state === 'succeeded') {
      return {
        label: lang === 'vi' ? 'Thành công' : 'Succeeded',
        variant: 'success',
      };
    }
    return {
      label: lang === 'vi' ? 'Không thành công' : 'Failed',
      variant: 'warning',
    };
  }
  switch (op.state) {
    case 'succeeded':
      return { label: lang === 'vi' ? 'Thành công' : 'Succeeded', variant: 'success' };
    case 'planned':
      return { label: lang === 'vi' ? 'Chưa duyệt' : 'Not approved', variant: 'warning' };
    case 'approved':
      if (op.dispatch?.accepted === false) {
        return { label: lang === 'vi' ? 'Chưa bắt đầu' : 'Not started', variant: 'warning' };
      }
      return { label: lang === 'vi' ? 'Chờ tới lượt' : 'Waiting', variant: 'info' };
    case 'locked_executing':
      return { label: lang === 'vi' ? 'Đang cập nhật' : 'Updating', variant: 'info' };
    case 'verifying':
      return { label: lang === 'vi' ? 'Kiểm tra lại' : 'Checking result', variant: 'info' };
    case 'recovery_required':
      return { label: lang === 'vi' ? 'Cần khôi phục' : 'Needs recovery', variant: 'error' };
    case 'compensated':
      return { label: lang === 'vi' ? 'Đã đóng' : 'Closed', variant: 'outline' };
    case 'failed':
      if (!op.claimedAt && !op.receipt && !op.reconciliation) {
        return { label: lang === 'vi' ? 'Chưa chạy' : 'Did not run', variant: 'outline' };
      }
      return { label: lang === 'vi' ? 'Không thành công' : 'Did not complete', variant: 'warning' };
    default:
      return { label: lang === 'vi' ? 'Chưa xác minh' : 'Unconfirmed', variant: 'outline' };
  }
}

export function UpdatesSection({ highlightedRow }: UpdatesSectionProps) {
  const { t, i18n } = useTranslation();
  const lang: 'en' | 'vi' = i18n.language?.toLowerCase().startsWith('vi') ? 'vi' : 'en';
  const locale = i18n.resolvedLanguage || i18n.language || 'en';
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { guardNavigationAction } = useWorkspace();

  const {
    loading,
    initialized,
    canViewUpdates,
    canEditUpdates,
    canManageApps,
    recoveryForbidden,
    globalRecovery,
    coreRecovery,
    appRecoveries,
    snapshotsByOpId,
    executorUpgradeActive,
    coreStatus,
    observedCoreVersion,
    coreReadFailed,
    allOperations,
    installedApps,
    channel,
    coreCheck,
    coreCheckError,
    selectedCoreCandidate,
    offeredCoreVersion,
    appUpdates,
    appUpdatesError,
    appCheckBySlug,
    checkingUpdates,
    availableUpdateCount,
    clientPrep,
    actionBusy,
    lastActionError,
    clearLastActionError,
    connectionLost,
    lastSyncedAt,
    pollingSlowed,
    dashboardReload,
    isOperationDispatchRefused,
    isOperationDispatchAccepted,
    isOperationUnapprovedPlan,
    getOperationRecord,
    getProductDisplayName,
    watchOperation,
    loadOperationSnapshot,
    refreshNow,
    checkForUpdates,
    startCoreUpdate,
    approveReviewedCorePlan,
    runRecoveryAction,
    cancelUnapprovedPlanForTarget,
    redispatchOperation,
  } = useLifecycle();

  const subParam = searchParams.get('sub');
  const targetParam = searchParams.get('target');
  const opParam = searchParams.get('op');

  const [reviewTechOpen, setReviewTechOpen] = useState(false);
  const [opTechOpen, setOpTechOpen] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [checkErrOpen, setCheckErrOpen] = useState(false);
  const [driftPlan, setDriftPlan] = useState<LifecycleOperationRecord | null>(null);
  const [driftReason, setDriftReason] = useState<string | null>(null);

  // Keep all hooks unconditionally before any early returns (React Rules of Hooks)
  const productNameBySlug = useMemo(() => {
    const map: Record<string, string> = {
      'webbios-core': 'WebbiOS Core',
      'webbios-executor': lang === 'vi' ? 'Hệ thống cập nhật' : 'Update system',
    };
    for (const app of installedApps) {
      map[app.slug] = app.name || app.slug;
    }
    return map;
  }, [installedApps, lang]);

  // Watch the currently open operation so polling always keeps its exact snapshot fresh
  useEffect(() => {
    watchOperation(opParam || null);
    if (opParam) {
      void loadOperationSnapshot(opParam);
    }
    return () => {
      watchOperation(null);
    };
  }, [opParam, watchOperation, loadOperationSnapshot]);

  // Clear transient action error on real route/view changes, EXCEPT on the automatic
  // `preparing` -> `review` return after a failed start (E1).
  const watchedSnap = opParam ? snapshotsByOpId[opParam] ?? null : null;
  const currentOpView = watchedSnap?.view ?? coreRecovery?.view ?? null;
  const prevSubParamRef = useRef(subParam);
  useEffect(() => {
    const prevSub = prevSubParamRef.current;
    prevSubParamRef.current = subParam;
    if (prevSub === 'preparing' && subParam === 'review') {
      return;
    }
    clearLastActionError();
  }, [currentOpView, opParam, subParam, clearLastActionError]);

  const navigateUpdates = (query: string) => {
    navigate(`/settings/updates${query}`, { state: location.state });
  };

  const openList = () => navigateUpdates('');
  const openCoreReview = () => navigateUpdates('?sub=review&target=webbios-core');
  const openOperation = (opId: string) => navigateUpdates(`?op=${encodeURIComponent(opId)}`);

  const reloadReadiness = useUpdateReloadReadiness(dashboardReload.needed, {
    expectedBuildLabel: dashboardReload.liveVersion,
  });

  const handleReloadDashboard = () => {
    guardNavigationAction(
      lang === 'vi'
        ? 'Bạn có thay đổi chưa lưu trong ứng dụng đang mở. Tải lại trang sẽ làm mất các thay đổi đó.'
        : 'You have unsaved work in the open application. Reloading the page will discard it.',
      () => {
        void refreshInterfaceAssetsBeforeReload().finally(() => {
          window.location.reload();
        });
      }
    );
  };

  if (!canViewUpdates) {
    return <SettingsNoPermissionState />;
  }

  if (recoveryForbidden) {
    return (
      <div className="space-y-4" data-testid="updates-forbidden-state">
        <div>
          <h2 className="text-[18px] font-semibold tracking-[-0.01em] text-[var(--ws-ink)]">
            {t('settingsModal.sections.updates', 'Updates')}
          </h2>
          <p className="text-[14px] text-[var(--ws-muted)] mt-1">
            {lang === 'vi'
              ? 'Quản trị viên cần kiểm tra thao tác này.'
              : 'An administrator must check this operation.'}
          </p>
        </div>
      </div>
    );
  }

  // Helper: describe why new operations are blocked using server `blockedBy` (Section 4.6 & D10)
  const blockedBy = globalRecovery?.blockedBy ?? coreRecovery?.blockedBy ?? null;
  const blockedReasonText = (() => {
    if (executorUpgradeActive) {
      return lang === 'vi'
        ? 'Đang chuẩn bị hệ thống cập nhật. Hãy chờ bước này hoàn tất.'
        : 'Preparing the update system. Wait for this step to finish.';
    }
    if (!blockedBy) return null;
    const subjectLabel = getProductDisplayName(
      blockedBy.subject.targetSlug,
      blockedBy.subject.artifactType
    );
    if (blockedBy.subject.operationType === 'attach_address') {
      return lang === 'vi'
        ? `Tạm khóa vì đang thiết lập địa chỉ công khai cho ${subjectLabel}.`
        : `Unavailable while the public address for ${subjectLabel} is being set up.`;
    }
    const viewCopy = getLifecycleViewCopy(
      {
        schemaVersion: '1.0.0',
        view: blockedBy.view,
        subject: blockedBy.subject,
        progress: null,
        releaseCheck: { status: 'not_checked', checkedAt: null },
        blockedBy: null,
        liveDashboard: null,
        action: null,
        observation: null,
      },
      { subjectDisplayName: subjectLabel }
    );
    return lang === 'vi'
      ? `Tạm khóa vì ${subjectLabel} đang ở trạng thái: ${viewCopy.badge.vi}.`
      : `Unavailable while ${subjectLabel} is: ${viewCopy.badge.en}.`;
  })();

  // Connection lost banner (Section 3.2 & Test T7 & D9)
  const renderConnectionBanner = () => {
    if (!connectionLost) return null;
    const hhmm = formatTimeHHMM(lastSyncedAt);
    return (
      <div
        role="status"
        data-testid="lifecycle-connection-lost"
        className="rounded-[10px] border border-[var(--ws-warn-border)] bg-[var(--ws-warn-bg)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-warn)] flex items-center gap-2.5"
      >
        <WifiOff className="w-[16px] h-[16px] flex-none" />
        <span>
          {lang === 'vi'
            ? `Mất kết nối. Đang hiển thị trạng thái lúc ${hhmm}`
            : `Connection lost. Showing the state from ${hhmm}`}
        </span>
      </div>
    );
  };

  // Section 5.4 / U1.3: Reload prompt when `liveDashboard` differs from loaded Dashboard
  const renderDashboardReloadBanner = () => {
    if (!dashboardReload.needed) return null;
    const verLabel = dashboardReload.liveVersion || observedCoreVersion || '';
    const warningText = reloadReadiness.warningMessage
      ? lang === 'vi'
        ? reloadReadiness.warningMessage.vi
        : reloadReadiness.warningMessage.en
      : null;
    return (
      <div
        role="status"
        data-testid="updates-dashboard-reload-banner"
        className="rounded-[10px] border border-[var(--ws-brand-border)] bg-[var(--ws-tint)] px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3"
      >
        <div className="space-y-0.5 text-[13.5px] text-[var(--ws-ink)]">
          <div>
            {reloadReadiness.canReload
              ? lang === 'vi'
                ? `Giao diện quản trị phiên bản mới${verLabel ? ` (${verLabel})` : ''} đã sẵn sàng.`
                : `A newer Dashboard${verLabel ? ` (${verLabel})` : ''} is ready.`
              : lang === 'vi'
                ? `Đang kiểm tra tệp giao diện phiên bản mới${verLabel ? ` (${verLabel})` : ''}...`
                : `Checking new Dashboard files${verLabel ? ` (${verLabel})` : ''}...`}
          </div>
          {warningText && (
            <div data-testid="updates-reload-timeout-warning" className="text-[12px] text-amber-700 dark:text-amber-300">
              {warningText}
            </div>
          )}
        </div>
        {reloadReadiness.canReload && (
          <Button
            type="button"
            size="sm"
            variant="primary"
            data-testid="updates-reload-dashboard-btn"
            onClick={handleReloadDashboard}
          >
            <RefreshCw className="w-[14px] h-[14px]" />
            <span>
              {verLabel
                ? lang === 'vi'
                  ? `Tải lại để dùng phiên bản ${verLabel}`
                  : `Reload to use version ${verLabel}`
                : lang === 'vi'
                  ? 'Tải lại để dùng phiên bản mới'
                  : 'Reload to use the new version'}
            </span>
          </Button>
        )}
      </div>
    );
  };

  // =========================================================================
  // SUB-VIEW 1: REVIEW PAGE (`?sub=review&target=webbios-core`) — Section 4.4
  // =========================================================================
  if (subParam === 'review' && targetParam === 'webbios-core') {
    const candidate = selectedCoreCandidate;
    const reviewVersion = candidate.selectedVersion;
    const material = candidate.materialPreview;
    const materialComplete = isCompleteMaterialSummary(material);
    const migrations = materialComplete ? material.migrations : [];
    const resourceDiff = materialComplete ? material.resourceDiff : [];
    const compatChecks = materialComplete
      ? material.compatibilityReport.checks
      : (coreCheck?.appCompatibility ?? []).map((item) => ({
          slug: item.slug,
          status: item.status,
          requiredRange: item.requiredCoreRange,
          compatible: item.compatible,
        }));

    const isSameOrLowerThanCurrent = Boolean(
      reviewVersion && observedCoreVersion && reviewVersion === observedCoreVersion
    );

    const canApproveNow = Boolean(
      canEditUpdates &&
        reviewVersion &&
        !isSameOrLowerThanCurrent &&
        candidate.canStartOneClick &&
        !blockedBy &&
        !executorUpgradeActive &&
        !actionBusy &&
        clientPrep.stage === 'idle'
    );

    const handleApproveCore = async () => {
      if (!canApproveNow) return;
      setDriftPlan(null);
      setDriftReason(null);
      navigateUpdates('?sub=preparing');
      const outcome = await startCoreUpdate();
      if (outcome.status === 'requires_explicit_review' && outcome.plan) {
        setDriftPlan(outcome.plan);
        setDriftReason(outcome.reason ?? 'PLAN_BINDING_MISMATCH');
        openCoreReview();
        return;
      }
      if (outcome.opId) {
        openOperation(outcome.opId);
      } else if (outcome.status === 'failed') {
        openCoreReview();
      }
    };

    return (
      <div className="space-y-5" data-testid="updates-review-page">
        <div className="flex items-center gap-1.5 text-[13px] text-[var(--ws-muted)]">
          <button
            type="button"
            onClick={openList}
            data-testid="updates-breadcrumb-back"
            className="inline-flex items-center gap-1.5 px-1.5 py-1 -ml-1.5 rounded-[7px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors"
          >
            <ArrowLeft className="w-[15px] h-[15px]" strokeWidth={UI_ICON_STROKE} />
            <span>{t('settingsModal.sections.updates', 'Updates')}</span>
          </button>
          <span>/</span>
          <span className="text-[var(--ws-muted)]">WebbiOS Core</span>
        </div>

        {renderConnectionBanner()}

      {/* C-10: While an App public address operation holds the site lock, explain clearly and link to the App */}
      {blockedBy?.subject.operationType === 'attach_address' && (
        <div
          role="status"
          data-testid="updates-attach-address-blocked-banner"
          className="rounded-[10px] border border-[var(--ws-brand-border)] bg-[var(--ws-tint)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-ink)] flex flex-wrap items-center justify-between gap-2.5"
        >
          <span>
            {lang === 'vi'
              ? `Đang thiết lập địa chỉ công khai cho ${getProductDisplayName(blockedBy.subject.targetSlug, 'app')}. Các thao tác cập nhật tạm chờ bước này hoàn tất.`
              : `Setting up the public address for ${getProductDisplayName(blockedBy.subject.targetSlug, 'app')}. Updates will resume once this finishes.`}
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="updates-attach-address-open-app-btn"
            onClick={() => navigate(`/apps/${encodeURIComponent(blockedBy.subject.targetSlug)}`)}
          >
            {lang === 'vi' ? 'Mở ứng dụng' : 'Open App'}
          </Button>
        </div>
      )}

        {!canEditUpdates && (
          <div className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-fill)] px-3.5 py-2.5 text-[13px] text-[var(--ws-muted)]">
            {lang === 'vi'
              ? 'Bạn chỉ có quyền xem. Quản trị viên cần duyệt để cài đặt bản cập nhật này.'
              : 'You have view-only access. An administrator must approve this update.'}
          </div>
        )}

        <div className="flex items-center gap-3.5">
          <div className="w-[42px] h-[42px] rounded-[11px] bg-[var(--ws-tint)] text-[var(--ws-brand)] flex items-center justify-center flex-none">
            <Layers {...uiIconProps('tile')} />
          </div>
          <div className="min-w-0">
            <h2 className="text-[18px] font-semibold tracking-[-0.01em] text-[var(--ws-ink)]">
              WebbiOS Core
            </h2>
            <p className="text-[14px] text-[var(--ws-muted)]">
              {reviewVersion
                ? `${observedCoreVersion ? `${observedCoreVersion} → ` : ''}${reviewVersion}`
                : observedCoreVersion
                  ? `${lang === 'vi' ? 'Phiên bản hiện tại' : 'Current version'} ${observedCoreVersion}`
                  : lang === 'vi'
                    ? 'Không tìm thấy bản mới phù hợp'
                    : 'No eligible update found'}
            </p>
          </div>
        </div>

        {!reviewVersion || isSameOrLowerThanCurrent ? (
          <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-4 space-y-3">
            <p className="text-[14px] text-[var(--ws-muted)]">
              {coreCheckError
                ? lang === 'vi'
                  ? 'Không thể kiểm tra bản phát hành mới lúc này.'
                  : 'Could not check for a newer release right now.'
                : lang === 'vi'
                  ? 'Không có phiên bản mới hơn để cài đặt.'
                  : 'There is no newer version available to install.'}
            </p>
            <div className="flex items-center gap-2.5">
              <Button type="button" variant="secondary" onClick={openList}>
                {lang === 'vi' ? 'Quay lại' : 'Back'}
              </Button>
              <Button type="button" variant="primary" disabled={checkingUpdates} onClick={() => void checkForUpdates()}>
                {lang === 'vi' ? 'Kiểm tra lại' : 'Check now'}
              </Button>
            </div>
          </div>
        ) : (
          <>
            {/* 1. What is new */}
            <div className="space-y-2">
              <h3 className="text-[14px] font-semibold text-[var(--ws-ink)]">
                {lang === 'vi' ? 'Có gì mới' : 'What is new'}
              </h3>
              <ReleaseNotesCard productSlug="webbios-core" version={reviewVersion} />
            </div>

            {/* 2. Always visible: Signature, Compatibility, Data changes, Permission changes */}
            <div className="space-y-2.5" data-testid="updates-review-checks">
              <h3 className="text-[14px] font-semibold text-[var(--ws-ink)]">
                {lang === 'vi' ? 'Trước khi cập nhật' : 'Before updating'}
              </h3>
              <ul className="space-y-2.5 rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-4 text-[14px]">
                {/* Signature */}
                <li className="flex items-start gap-2.5" data-testid="review-check-signature">
                  {candidate.signatureVerified ? (
                    <ShieldCheck className="w-[17px] h-[17px] mt-0.5 text-[var(--ws-ok)] flex-none" />
                  ) : (
                    <ShieldAlert className="w-[17px] h-[17px] mt-0.5 text-[var(--ws-danger)] flex-none" />
                  )}
                  <span className="text-[var(--ws-ink)]">
                    {candidate.signatureVerified
                      ? lang === 'vi'
                        ? 'Chữ ký: Gói do WebbiOS phát hành, chữ ký hợp lệ.'
                        : 'Signature: Published by WebbiOS, signature verified.'
                      : lang === 'vi'
                        ? 'Chữ ký: Không thể xác minh chữ ký. Không thể duyệt phiên bản này.'
                        : 'Signature: Signature could not be verified. This version cannot be approved.'}
                  </span>
                </li>

                {/* Compatibility */}
                <li className="flex items-start gap-2.5" data-testid="review-check-compatibility">
                  {candidate.allAppsCompatible && !candidate.isDowngrade ? (
                    <CheckCircle2 className="w-[17px] h-[17px] mt-0.5 text-[var(--ws-ok)] flex-none" />
                  ) : (
                    <AlertTriangle className="w-[17px] h-[17px] mt-0.5 text-[var(--ws-danger)] flex-none" />
                  )}
                  <div className="space-y-1 min-w-0">
                    <div className="text-[var(--ws-ink)]">
                      {candidate.isDowngrade
                        ? lang === 'vi'
                          ? 'Độ tương thích: Không cho phép hạ phiên bản.'
                          : 'Compatibility: Downgrades are blocked.'
                        : candidate.allAppsCompatible
                          ? compatChecks.length > 0
                            ? lang === 'vi'
                              ? `Độ tương thích: Cả ${compatChecks.length} ứng dụng đang cài đều tương thích.`
                              : `Compatibility: All ${compatChecks.length} installed Apps are compatible.`
                            : lang === 'vi'
                              ? 'Độ tương thích: Tương thích với hệ thống hiện tại.'
                              : 'Compatibility: Compatible with this instance.'
                          : lang === 'vi'
                            ? 'Độ tương thích: Có ứng dụng đang cài không tương thích với phiên bản này.'
                            : 'Compatibility: One or more installed Apps are incompatible with this version.'}
                    </div>
                    {compatChecks.length > 0 && !candidate.allAppsCompatible && (
                      <ul className="pl-4 list-disc text-[13px] text-[var(--ws-danger)] space-y-0.5">
                        {compatChecks
                          .filter((c) => !c.compatible)
                          .map((c) => (
                            <li key={c.slug}>
                              {c.slug} ({c.requiredRange ?? 'unknown'})
                            </li>
                          ))}
                      </ul>
                    )}
                  </div>
                </li>

                {/* Data changes */}
                <li className="flex items-start gap-2.5" data-testid="review-check-data">
                  {!materialComplete ? (
                    <AlertTriangle className="w-[17px] h-[17px] mt-0.5 text-[var(--ws-warn)] flex-none" />
                  ) : migrations.length > 0 ? (
                    <Database className="w-[17px] h-[17px] mt-0.5 text-[var(--ws-warn)] flex-none" />
                  ) : (
                    <CheckCircle2 className="w-[17px] h-[17px] mt-0.5 text-[var(--ws-ok)] flex-none" />
                  )}
                  <span className="text-[var(--ws-ink)]">
                    {!materialComplete
                      ? lang === 'vi'
                        ? 'Thay đổi dữ liệu: Bản xem trước tác động chưa đầy đủ nên không thể duyệt.'
                        : 'Data changes: Signed impact preview is incomplete; approval is blocked.'
                      : migrations.length > 0
                        ? lang === 'vi'
                          ? `Thay đổi dữ liệu: Cần chạy ${migrations.length} bước cập nhật cấu trúc dữ liệu. Dữ liệu hiện có được giữ nguyên.`
                          : `Data changes: Requires ${migrations.length} database migration(s). Existing data is preserved.`
                        : lang === 'vi'
                          ? 'Thay đổi dữ liệu: Không thay đổi cấu trúc dữ liệu.'
                          : 'Data changes: No database schema changes.'}
                    {materialComplete && resourceDiff.length > 0
                      ? lang === 'vi'
                        ? ` (${resourceDiff.length} thành phần hệ thống được cập nhật.)`
                        : ` (${resourceDiff.length} system component(s) updated.)`
                      : ''}
                  </span>
                </li>

                {/* Permission changes */}
                <li className="flex items-start gap-2.5" data-testid="review-check-permissions">
                  <CheckCircle2 className="w-[17px] h-[17px] mt-0.5 text-[var(--ws-ok)] flex-none" />
                  <span className="text-[var(--ws-ink)]">
                    {lang === 'vi'
                      ? 'Thay đổi quyền: Không có thay đổi quyền ứng dụng (cập nhật hệ thống Core).'
                      : 'Permission changes: No App permission changes (Core system update).'}
                  </span>
                </li>
              </ul>
            </div>

            {/* Executor prerequisite warning if required (always visible when required) */}
            {coreCheck?.executorPrerequisite?.required && (
              <div
                role="status"
                className="rounded-[10px] border border-[var(--ws-brand-border)] bg-[var(--ws-tint)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-ink)]"
              >
                {coreCheck.executorPrerequisite.mode === 'self_update'
                  ? t('lifecycle.material.executorSelfUpdateTitle', {
                      version: coreCheck.executorPrerequisite.minRequiredVersion ?? '',
                    })
                  : coreCheck.executorPrerequisite.mode === 'legacy_oauth_bootstrap'
                    ? t('lifecycle.material.executorBootstrapTitle', {
                        version: coreCheck.executorPrerequisite.minRequiredVersion ?? '',
                      })
                    : t('lifecycle.material.executorUnreachableTitle')}
              </div>
            )}

            {/* Plan binding drift warning */}
            {driftReason && (
              <div
                role="alert"
                className="rounded-[10px] border border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-danger)]"
              >
                {lang === 'vi'
                  ? 'Kế hoạch máy chủ tạo ra khác với bản bạn vừa xem. Cập nhật đã dừng để bạn kiểm tra lại.'
                  : 'The created plan differed from what you reviewed. Approval stopped for your explicit review.'}
              </div>
            )}

            {/* Action error (E1: plain EN/VI sentence; raw server detail stays in Technical details) */}
            {lastActionError && (
              <div
                role="alert"
                data-testid="updates-review-error"
                className="rounded-[10px] border border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-danger)]"
              >
                {lang === 'vi'
                  ? 'Bản cập nhật chưa chạy. Chưa có gì thay đổi.'
                  : 'The update did not start. Nothing changed.'}
              </div>
            )}

            {/* Collapsed technical details (digests, IDs, MaterialEffectsSummary) */}
            <details
              className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-surface)] px-4 py-3 text-[13px] text-[var(--ws-muted)]"
              open={reviewTechOpen}
              onToggle={(e) => setReviewTechOpen((e.currentTarget as HTMLDetailsElement).open)}
              data-testid="updates-review-technical-details"
            >
              <summary className="cursor-pointer select-none font-medium text-[var(--ws-muted)] hover:text-[var(--ws-ink)]">
                {lang === 'vi' ? 'Chi tiết kỹ thuật' : 'Technical details'}
              </summary>
              {reviewTechOpen && (
                <div className="mt-3 space-y-3">
                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-[12px] break-all">
                    <div>
                      <dt className="text-[var(--ws-muted)]">package</dt>
                      <dd className="text-[var(--ws-ink)]">webbios-core@{reviewVersion}</dd>
                    </div>
                    <div>
                      <dt className="text-[var(--ws-muted)]">channel</dt>
                      <dd className="text-[var(--ws-ink)]">{coreCheck?.channel ?? channel}</dd>
                    </div>
                    {candidate.bundleSha256 && (
                      <div className="sm:col-span-2">
                        <dt className="text-[var(--ws-muted)]">bundleSha256</dt>
                        <dd className="text-[var(--ws-ink)]">{candidate.bundleSha256}</dd>
                      </div>
                    )}
                    {(lastActionError?.code || lastActionError?.detail) && (
                      <div className="sm:col-span-2">
                        <dt className="text-[var(--ws-muted)]">lastError</dt>
                        <dd className="text-[var(--ws-ink)]">
                          {[lastActionError.code, lastActionError.detail].filter(Boolean).join(': ')}
                        </dd>
                      </div>
                    )}
                  </dl>
                  <MaterialEffectsSummary
                    material={material}
                    executorPrerequisite={coreCheck?.executorPrerequisite ?? null}
                    compact
                  />
                </div>
              )}
            </details>

            {/* Primary approval buttons (Section 4.4: one approval for this exact version) */}
            <div className="pt-2 flex flex-wrap items-center justify-end gap-2.5">
              <Button
                type="button"
                variant="secondary"
                onClick={openList}
                data-testid="updates-review-later-btn"
              >
                {lang === 'vi' ? 'Để sau' : 'Later'}
              </Button>
              <Button
                type="button"
                variant="primary"
                disabled={!canApproveNow}
                onClick={() => void handleApproveCore()}
                data-testid="updates-review-approve-btn"
              >
                {lang === 'vi'
                  ? `Cập nhật WebbiOS Core lên ${reviewVersion}`
                  : `Update WebbiOS Core to ${reviewVersion}`}
              </Button>
            </div>

            {blockedReasonText && (
              <p className="text-[13px] text-[var(--ws-muted)] text-right" data-testid="updates-review-blocked-reason">
                {blockedReasonText}
              </p>
            )}
          </>
        )}

        <PlanReviewModal
          plan={driftPlan}
          displayName="WebbiOS Core"
          scopeKind="core"
          loading={clientPrep.stage !== 'idle' || actionBusy}
          onClose={() => {
            setDriftPlan(null);
            setDriftReason(null);
          }}
          onConfirm={async (op) => {
            setDriftPlan(null);
            setDriftReason(null);
            const outcome = await approveReviewedCorePlan(op);
            if (outcome.opId) openOperation(outcome.opId);
          }}
        />
      </div>
    );
  }

  // =========================================================================
  // SUB-VIEW 2: OPERATION PROGRESS / RESULT / RECOVERY (`?op=`, `?sub=preparing`, or `?sub=recovery` for D8)
  // =========================================================================
  if (subParam === 'preparing' || subParam === 'recovery' || opParam) {
    const isPreparingLocal = subParam === 'preparing' && clientPrep.stage !== 'idle';
    const opSnap: LifecycleRecoverySnapshot | null = opParam
      ? snapshotsByOpId[opParam] ??
        (coreRecovery?.subject?.opId === opParam ? coreRecovery : null) ??
        (globalRecovery?.subject?.opId === opParam ? globalRecovery : null)
      : coreRecovery ?? globalRecovery;

    const opRecord = opParam ? getOperationRecord(opParam) : null;
    const artifactType: 'core' | 'app' =
      opSnap?.subject?.artifactType ??
      (opRecord ? (opRecord.operationType === 'core_update' ? 'core' : 'app') : 'core');
    const rawSlug = opSnap?.subject?.targetSlug || opRecord?.targetSlug || null;
    const productName = getProductDisplayName(rawSlug, artifactType);
    const isFirstInstall =
      artifactType === 'app' && (opSnap?.subject?.operationType ?? opRecord?.operationType) === 'install';
    const fromVer = isFirstInstall
      ? null
      : (opSnap?.subject?.fromVersion ?? clientPrep.fromVersion ?? observedCoreVersion);
    const toVer = opSnap?.subject?.toVersion ?? opRecord?.targetVersion ?? clientPrep.targetVersion ?? '';
    const canActOnThisOp = artifactType === 'core' ? canEditUpdates : canManageApps;

    const handlePanelAction = async (action: NonNullable<RecoveryAction>, snap: LifecycleRecoverySnapshot) => {
      const result = await runRecoveryAction(action, snap, {
        onOpenReview: async (targetSnap) => {
          // Section 5.3: `try_again` / `update` checks for the current version and opens its review page
          await checkForUpdates();
          if (targetSnap.subject?.artifactType === 'app' && targetSnap.subject.targetSlug) {
            navigate(`/apps/store?app=${encodeURIComponent(targetSnap.subject.targetSlug)}`);
          } else {
            openCoreReview();
          }
        },
      });
      if (result.nextOpId && result.nextOpId !== snap.subject?.opId) {
        openOperation(result.nextOpId);
      }
    };

    if (isPreparingLocal) {
      return (
        <div className="space-y-5" data-testid="updates-operation-page" data-lifecycle-view="preparing">
          <div className="flex items-center gap-1.5 text-[13px] text-[var(--ws-muted)]">
            <button
              type="button"
              onClick={openList}
              data-testid="updates-breadcrumb-back"
              className="inline-flex items-center gap-1.5 px-1.5 py-1 -ml-1.5 rounded-[7px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]"
            >
              <ArrowLeft className="w-[15px] h-[15px]" strokeWidth={UI_ICON_STROKE} />
              <span>{t('settingsModal.sections.updates', 'Updates')}</span>
            </button>
            <span>/</span>
            <span>{productName}</span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-[18px] font-semibold text-[var(--ws-ink)]">
                {lang === 'vi' ? `Đang cập nhật ${productName}` : `Updating ${productName}`}
              </h2>
              {toVer && (
                <p className="text-[14px] text-[var(--ws-muted)]">
                  {fromVer ? `${fromVer} → ${toVer}` : toVer}
                </p>
              )}
            </div>
            <Badge variant="info" data-testid="updates-op-badge">
              {lang === 'vi' ? 'Chuẩn bị' : 'Prepare'}
            </Badge>
          </div>

          <LifecycleStepProgress phase="preparing" lang={lang} />
        </div>
      );
    }

    if (!opSnap) {
      return (
        <div className="space-y-4" data-testid="updates-operation-loading">
          <button
            type="button"
            onClick={openList}
            className="inline-flex items-center gap-1.5 text-[13px] text-[var(--ws-ink)] hover:underline"
          >
            <ArrowLeft className="w-[15px] h-[15px]" />
            <span>{t('settingsModal.sections.updates', 'Updates')}</span>
          </button>
          <div className="flex items-center gap-2 text-[14px] text-[var(--ws-muted)]">
            <Loader2 className="w-[16px] h-[16px] animate-spin" />
            <span>{lang === 'vi' ? 'Đang đọc trạng thái cập nhật...' : 'Loading update status...'}</span>
          </div>
        </div>
      );
    }

    const view = opSnap.view;
    const effectiveOpId = opSnap.subject?.opId ?? opParam;
    const unapprovedPlan = view === 'waiting' && isOperationUnapprovedPlan(effectiveOpId);
    const dispatchRefused = !unapprovedPlan && view === 'waiting' && isOperationDispatchRefused(effectiveOpId);
    const dispatchAccepted = !unapprovedPlan && isOperationDispatchAccepted(effectiveOpId);
    const copy = getLifecycleViewCopy(opSnap, {
      dispatchRefused,
      unapprovedPlan,
      subjectDisplayName: productName,
    });
    const scopedError =
      lastActionError && (!lastActionError.opId || lastActionError.opId === opSnap.subject?.opId)
        ? lastActionError
        : null;

    const handleReviewAgain = async () => {
      const targetSlugForCancel = rawSlug || 'webbios-core';
      if (unapprovedPlan) {
        const cancelRes = await cancelUnapprovedPlanForTarget(targetSlugForCancel);
        if (!cancelRes.ok) {
          return;
        }
      }
      await checkForUpdates();
      if (artifactType === 'app' && rawSlug) {
        navigate(`/apps/store?app=${encodeURIComponent(rawSlug)}&sub=review&opType=${opRecord?.operationType === 'install' ? 'install' : 'update'}`);
      } else {
        openCoreReview();
      }
    };

    return (
      <div
        className="space-y-5"
        data-testid="updates-operation-page"
        data-lifecycle-view={view}
        data-op-id={opSnap.subject?.opId ?? ''}
      >
        <div className="flex items-center gap-1.5 text-[13px] text-[var(--ws-muted)]">
          <button
            type="button"
            onClick={openList}
            data-testid="updates-breadcrumb-back"
            className="inline-flex items-center gap-1.5 px-1.5 py-1 -ml-1.5 rounded-[7px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]"
          >
            <ArrowLeft className="w-[15px] h-[15px]" strokeWidth={UI_ICON_STROKE} />
            <span>{t('settingsModal.sections.updates', 'Updates')}</span>
          </button>
          <span>/</span>
          <span>{productName}</span>
        </div>

        {renderConnectionBanner()}

      {/* C-10: While an App public address operation holds the site lock, explain clearly and link to the App */}
      {blockedBy?.subject.operationType === 'attach_address' && (
        <div
          role="status"
          data-testid="updates-attach-address-blocked-banner"
          className="rounded-[10px] border border-[var(--ws-brand-border)] bg-[var(--ws-tint)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-ink)] flex flex-wrap items-center justify-between gap-2.5"
        >
          <span>
            {lang === 'vi'
              ? `Đang thiết lập địa chỉ công khai cho ${getProductDisplayName(blockedBy.subject.targetSlug, 'app')}. Các thao tác cập nhật tạm chờ bước này hoàn tất.`
              : `Setting up the public address for ${getProductDisplayName(blockedBy.subject.targetSlug, 'app')}. Updates will resume once this finishes.`}
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="updates-attach-address-open-app-btn"
            onClick={() => navigate(`/apps/${encodeURIComponent(blockedBy.subject.targetSlug)}`)}
          >
            {lang === 'vi' ? 'Mở ứng dụng' : 'Open App'}
          </Button>
        </div>
      )}

        {/* Case A0: D4 Unapproved Plan (`waiting` + `op.state === 'planned'`) */}
        {unapprovedPlan && opSnap.subject ? (
          <div
            className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 space-y-4"
            data-testid="lifecycle-unapproved-plan"
            data-lifecycle-view="waiting"
          >
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={copy.variant} data-testid="updates-op-badge">
                  {copy.badge[lang]}
                </Badge>
                <span className="text-[13px] text-[var(--ws-muted)]">
                  {productName}
                  {fromVer ? ` ${fromVer} → ${toVer}` : toVer ? ` ${toVer}` : ''}
                </span>
              </div>
              <h2 className="text-[16px] font-semibold text-[var(--ws-ink)]" data-testid="unapproved-plan-title">
                {copy.title[lang]}
              </h2>
              <p className="text-[14px] text-[var(--ws-muted)]">{copy.description[lang]}</p>
            </div>

            {copy.threeAnswers && (
              <dl className="rounded-[10px] border border-[var(--ws-warn-border)] bg-[var(--ws-warn-bg)] p-3.5 space-y-2.5 text-[13.5px]">
                <div>
                  <dt className="text-[12px] font-medium text-[var(--ws-muted)]">
                    {lang === 'vi' ? 'Chuyện gì xảy ra' : 'What happened'}
                  </dt>
                  <dd className="text-[var(--ws-ink)]">{copy.threeAnswers.whatHappened[lang]}</dd>
                </div>
                <div>
                  <dt className="text-[12px] font-medium text-[var(--ws-muted)]">
                    {lang === 'vi' ? 'Hệ thống còn dùng được không' : 'Does the system still work'}
                  </dt>
                  <dd className="text-[var(--ws-ink)]">{copy.threeAnswers.stillWorks[lang]}</dd>
                </div>
                <div>
                  <dt className="text-[12px] font-medium text-[var(--ws-muted)]">
                    {lang === 'vi' ? 'Bước tiếp theo' : 'What to do next'}
                  </dt>
                  <dd className="text-[var(--ws-ink)]">{copy.threeAnswers.nextStep[lang]}</dd>
                </div>
              </dl>
            )}

            {scopedError?.message && (
              <div
                role="status"
                className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-fill)] px-3 py-2 text-[13px] text-[var(--ws-ink)]"
              >
                {scopedError.message}
              </div>
            )}

            {canActOnThisOp && (
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <Button
                  type="button"
                  variant="primary"
                  disabled={actionBusy}
                  data-testid="lifecycle-review-again-btn"
                  onClick={() => void handleReviewAgain()}
                >
                  {lang === 'vi' ? 'Xem lại' : 'Review again'}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={actionBusy}
                  data-testid="lifecycle-cancel-btn"
                  onClick={() => void handlePanelAction('cancel', opSnap)}
                >
                  {lang === 'vi' ? 'Hủy' : 'Cancel'}
                </Button>
              </div>
            )}

            <details
              className="pt-2.5 border-t border-[var(--ws-line)] text-[13px] text-[var(--ws-muted)]"
              open={opTechOpen}
              onToggle={(e) => setOpTechOpen((e.currentTarget as HTMLDetailsElement).open)}
            >
              <summary className="cursor-pointer select-none font-medium text-[var(--ws-muted)] hover:text-[var(--ws-ink)]">
                {lang === 'vi' ? 'Chi tiết kỹ thuật' : 'Technical details'}
              </summary>
              {opTechOpen && (
                <dl className="mt-2.5 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-[12px] break-all">
                  <div>
                    <dt className="text-[var(--ws-muted)]">view</dt>
                    <dd className="text-[var(--ws-ink)]">{view}</dd>
                  </div>
                  <div>
                    <dt className="text-[var(--ws-muted)]">state</dt>
                    <dd className="text-[var(--ws-ink)]">{opRecord?.state ?? 'planned'}</dd>
                  </div>
                  <div>
                    <dt className="text-[var(--ws-muted)]">opId</dt>
                    <dd className="text-[var(--ws-ink)]">{opSnap.subject.opId}</dd>
                  </div>
                  <div className="sm:col-span-2">
                    <dt className="text-[var(--ws-muted)]">planHash</dt>
                    <dd className="text-[var(--ws-ink)]">{opSnap.subject.planHash}</dd>
                  </div>
                </dl>
              )}
            </details>
          </div>
        ) : dispatchRefused && opSnap.subject ? (
          /* Case A: Section 5.2 Start Request Refused (`waiting` + `dispatch.accepted === false`) */
          <div
            className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 space-y-4"
            data-testid="lifecycle-dispatch-refused"
            data-lifecycle-view="waiting"
          >
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={copy.variant} data-testid="updates-op-badge">
                  {copy.badge[lang]}
                </Badge>
                <span className="text-[13px] text-[var(--ws-muted)]">
                  {productName}
                  {fromVer ? ` ${fromVer} → ${toVer}` : toVer ? ` ${toVer}` : ''}
                </span>
              </div>
              <h2 className="text-[16px] font-semibold text-[var(--ws-ink)]" data-testid="dispatch-refused-title">
                {copy.title[lang]}
              </h2>
              <p className="text-[14px] text-[var(--ws-muted)]">{copy.description[lang]}</p>
            </div>

            {copy.threeAnswers && (
              <dl className="rounded-[10px] border border-[var(--ws-warn-border)] bg-[var(--ws-warn-bg)] p-3.5 space-y-2.5 text-[13.5px]">
                <div>
                  <dt className="text-[12px] font-medium text-[var(--ws-muted)]">
                    {lang === 'vi' ? 'Chuyện gì xảy ra' : 'What happened'}
                  </dt>
                  <dd className="text-[var(--ws-ink)]">{copy.threeAnswers.whatHappened[lang]}</dd>
                </div>
                <div>
                  <dt className="text-[12px] font-medium text-[var(--ws-muted)]">
                    {lang === 'vi' ? 'Hệ thống còn dùng được không' : 'Does the system still work'}
                  </dt>
                  <dd className="text-[var(--ws-ink)]">{copy.threeAnswers.stillWorks[lang]}</dd>
                </div>
                <div>
                  <dt className="text-[12px] font-medium text-[var(--ws-muted)]">
                    {lang === 'vi' ? 'Bước tiếp theo' : 'What to do next'}
                  </dt>
                  <dd className="text-[var(--ws-ink)]">{copy.threeAnswers.nextStep[lang]}</dd>
                </div>
              </dl>
            )}

            {scopedError?.message && (
              <div
                role="status"
                className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-fill)] px-3 py-2 text-[13px] text-[var(--ws-ink)]"
              >
                {scopedError.message}
              </div>
            )}

            {canActOnThisOp && (
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <Button
                  type="button"
                  variant="primary"
                  disabled={actionBusy}
                  data-testid="lifecycle-redispatch-btn"
                  onClick={() => void redispatchOperation(opSnap.subject!.opId, artifactType)}
                >
                  {actionBusy
                    ? lang === 'vi'
                      ? 'Đang gửi...'
                      : 'Sending...'
                    : lang === 'vi'
                      ? 'Gửi lại'
                      : 'Send again'}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={actionBusy}
                  data-testid="lifecycle-cancel-btn"
                  onClick={() => void handlePanelAction('cancel', opSnap)}
                >
                  {lang === 'vi' ? 'Hủy' : 'Cancel'}
                </Button>
              </div>
            )}

            <details
              className="pt-2.5 border-t border-[var(--ws-line)] text-[13px] text-[var(--ws-muted)]"
              open={opTechOpen}
              onToggle={(e) => setOpTechOpen((e.currentTarget as HTMLDetailsElement).open)}
            >
              <summary className="cursor-pointer select-none font-medium text-[var(--ws-muted)] hover:text-[var(--ws-ink)]">
                {lang === 'vi' ? 'Chi tiết kỹ thuật' : 'Technical details'}
              </summary>
              {opTechOpen && (
                <dl className="mt-2.5 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-[12px] break-all">
                  <div>
                    <dt className="text-[var(--ws-muted)]">view</dt>
                    <dd className="text-[var(--ws-ink)]">{view}</dd>
                  </div>
                  <div>
                    <dt className="text-[var(--ws-muted)]">opId</dt>
                    <dd className="text-[var(--ws-ink)]">{opSnap.subject.opId}</dd>
                  </div>
                  <div className="sm:col-span-2">
                    <dt className="text-[var(--ws-muted)]">planHash</dt>
                    <dd className="text-[var(--ws-ink)]">{opSnap.subject.planHash}</dd>
                  </div>
                  {opRecord?.dispatch?.note && (
                    <div className="sm:col-span-2">
                      <dt className="text-[var(--ws-muted)]">dispatchNote</dt>
                      <dd className="text-[var(--ws-ink)]">{opRecord.dispatch.note}</dd>
                    </div>
                  )}
                  {scopedError?.code && (
                    <div className="sm:col-span-2">
                      <dt className="text-[var(--ws-muted)]">lastError</dt>
                      <dd className="text-[var(--ws-ink)]">
                        {[scopedError.code, scopedError.detail].filter(Boolean).join(': ')}
                      </dd>
                    </div>
                  )}
                </dl>
              )}
            </details>
          </div>
        ) : isRecoveryPanelView(view) || view === 'idle' ? (
          /* Case D: Section 5.3 Recovery & Failure views — single RecoveryStatusPanel, zero contradicting banners */
          <RecoveryStatusPanel
            snapshot={opSnap}
            lang={lang}
            busy={actionBusy}
            readOnly={!canActOnThisOp}
            subjectDisplayName={productName}
            pollingNotice={
              pollingSlowed
                ? lang === 'vi'
                  ? 'Đang tự động kiểm tra mỗi 15 giây.'
                  : 'Checking every 15 seconds.'
                : null
            }
            statusMessage={scopedError?.message ?? null}
            technicalError={scopedError ? { code: scopedError.code, detail: scopedError.detail } : null}
            onAction={handlePanelAction}
            onCheckAgain={
              canActOnThisOp
                ? () =>
                    opSnap.subject?.opId
                      ? handlePanelAction('check_again', opSnap)
                      : void refreshNow()
                : undefined
            }
          />
        ) : (
          /* Case B & C: Section 5.1 Active Progress (`waiting` accepted, `running`, `finishing`) or `succeeded` */
          <div className="space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-[18px] font-semibold text-[var(--ws-ink)]" data-testid="updates-op-title">
                  {view === 'succeeded'
                    ? lang === 'vi'
                      ? `${productName} đã được cập nhật`
                      : `${productName} was updated`
                    : lang === 'vi'
                      ? `Đang cập nhật ${productName}`
                      : `Updating ${productName}`}
                </h2>
                <p className="text-[14px] text-[var(--ws-muted)] mt-0.5">
                  {view === 'succeeded'
                    ? lang === 'vi'
                      ? `Đang dùng phiên bản ${toVer}.`
                      : `Now running version ${toVer}.`
                    : fromVer
                      ? `${fromVer} → ${toVer}`
                      : toVer}
                </p>
              </div>
              <Badge variant={copy.variant} data-testid="updates-op-badge">
                {copy.badge[lang]}
              </Badge>
            </div>

            <LifecycleStepProgress
              phase={view as StepProgressPhase}
              lang={lang}
              serverProgress={opSnap.progress}
              dispatchAccepted={dispatchAccepted}
            />

            {pollingSlowed && view !== 'succeeded' && (
              <div className="text-[13px] text-[var(--ws-muted)]">
                {lang === 'vi'
                  ? 'Thao tác đang chạy lâu hơn bình thường. Hệ thống vẫn tự động kiểm tra mỗi 15 giây.'
                  : 'This is taking longer than usual. WebbiOS continues checking every 15 seconds.'}
              </div>
            )}

            {view === 'waiting' && !dispatchRefused && canActOnThisOp && (
              <div className="flex items-center gap-2.5">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={actionBusy}
                  data-testid="lifecycle-cancel-btn"
                  onClick={() => void handlePanelAction('cancel', opSnap)}
                >
                  {lang === 'vi' ? 'Hủy' : 'Cancel'}
                </Button>
              </div>
            )}

            {view === 'succeeded' && (
              <div className="space-y-3">
                {artifactType === 'core' && renderDashboardReloadBanner()}
                <div className="flex items-center justify-end gap-2.5">
                  <Button type="button" variant="primary" onClick={openList} data-testid="updates-op-done-btn">
                    {lang === 'vi' ? 'Xong' : 'Done'}
                  </Button>
                </div>
              </div>
            )}

            <details
              className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-surface)] px-4 py-3 text-[13px] text-[var(--ws-muted)]"
              open={opTechOpen}
              onToggle={(e) => setOpTechOpen((e.currentTarget as HTMLDetailsElement).open)}
            >
              <summary className="cursor-pointer select-none font-medium text-[var(--ws-muted)] hover:text-[var(--ws-ink)]">
                {lang === 'vi' ? 'Chi tiết kỹ thuật' : 'Technical details'}
              </summary>
              {opTechOpen && opSnap.subject && (
                <dl className="mt-2.5 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-[12px] break-all">
                  <div>
                    <dt className="text-[var(--ws-muted)]">view</dt>
                    <dd className="text-[var(--ws-ink)]">{view}</dd>
                  </div>
                  <div>
                    <dt className="text-[var(--ws-muted)]">opId</dt>
                    <dd className="text-[var(--ws-ink)]">{opSnap.subject.opId}</dd>
                  </div>
                  <div className="sm:col-span-2">
                    <dt className="text-[var(--ws-muted)]">planHash</dt>
                    <dd className="text-[var(--ws-ink)]">{opSnap.subject.planHash}</dd>
                  </div>
                  {opSnap.progress?.startedAt && (
                    <div>
                      <dt className="text-[var(--ws-muted)]">startedAt</dt>
                      <dd className="text-[var(--ws-ink)]">{opSnap.progress.startedAt}</dd>
                    </div>
                  )}
                  {opSnap.progress?.lastHeartbeatAt && (
                    <div>
                      <dt className="text-[var(--ws-muted)]">lastHeartbeatAt</dt>
                      <dd className="text-[var(--ws-ink)]">{opSnap.progress.lastHeartbeatAt}</dd>
                    </div>
                  )}
                </dl>
              )}
            </details>
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // SUB-VIEW 3: LIST VIEW (default `/settings/updates`) — Section 4.2 & 4.3
  // =========================================================================
  const coreView = coreRecovery?.view ?? null;
  const coreOpId = coreRecovery?.subject?.opId ?? null;
  const coreUnapprovedPlan = coreView === 'waiting' && isOperationUnapprovedPlan(coreOpId);
  const coreDispatchRefused = !coreUnapprovedPlan && coreView === 'waiting' && isOperationDispatchRefused(coreOpId);
  const coreIsOpen =
    (clientPrep.stage !== 'idle' && clientPrep.artifactType === 'core') ||
    (coreView !== null && (coreView === 'waiting' || coreView === 'running' || coreView === 'finishing'));
  const coreIsProblem = coreView !== null && isProblemLifecycleView(coreView);
  const coreReleaseCheckStatus = coreRecovery?.releaseCheck.status ?? 'not_checked';

  const coreCopy = coreRecovery
    ? getLifecycleViewCopy(coreRecovery, {
        dispatchRefused: coreDispatchRefused,
        unapprovedPlan: coreUnapprovedPlan,
        subjectDisplayName: 'WebbiOS Core',
      })
    : null;

  interface UnifiedProductRow {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly isCore: boolean;
    readonly currentVersion: string | null;
    readonly newVersion: string | null;
    readonly extraHint?: string | null;
    readonly view: LifecycleRecoverySnapshot['view'] | 'preparing' | null;
    readonly badgeLabel: string | null;
    readonly badgeVariant: 'default' | 'info' | 'success' | 'warning' | 'error' | 'outline';
    readonly opId: string | null;
    readonly bucket: 'active' | 'new' | 'off' | 'check_status' | 'up_to_date';
    readonly buttonKind:
      | 'review_update'
      | 'view_progress'
      | 'view_problem'
      | 'check_now'
      | 'open_store'
      | 'retry_read'
      | 'none';
    readonly buttonDisabled: boolean;
    readonly disabledReason: string | null;
    readonly onButtonClick: () => void;
  }

  const productRows: UnifiedProductRow[] = [];

  // 1. WebbiOS Core row (appears ONCE in its single truthful bucket)
  if (coreReadFailed && !coreRecovery) {
    // D7: Failed to read Core operation while latest op is an App — never invent Up to date or Update available
    productRows.push({
      id: 'webbios-core',
      slug: 'webbios-core',
      name: 'WebbiOS Core',
      isCore: true,
      currentVersion: observedCoreVersion,
      newVersion: null,
      extraHint:
        lang === 'vi'
          ? 'Không thể đọc trạng thái cập nhật của WebbiOS Core.'
          : 'Could not read WebbiOS Core update status.',
      view: null,
      badgeLabel: lang === 'vi' ? 'Không đọc được' : 'Could not read',
      badgeVariant: 'warning',
      opId: null,
      bucket: 'check_status',
      buttonKind: 'retry_read',
      buttonDisabled: loading,
      disabledReason: null,
      onButtonClick: () => void refreshNow(),
    });
  } else if (coreIsOpen) {
    productRows.push({
      id: 'webbios-core',
      slug: 'webbios-core',
      name: 'WebbiOS Core',
      isCore: true,
      currentVersion: observedCoreVersion,
      newVersion: coreRecovery?.subject?.toVersion ?? clientPrep.targetVersion,
      view: clientPrep.stage !== 'idle' && clientPrep.artifactType === 'core' ? 'preparing' : coreView,
      badgeLabel:
        clientPrep.stage !== 'idle' && clientPrep.artifactType === 'core'
          ? lang === 'vi'
            ? 'Chuẩn bị'
            : 'Prepare'
          : coreCopy?.badge[lang] ?? null,
      badgeVariant: coreCopy?.variant ?? 'info',
      opId: coreOpId,
      bucket: 'active',
      buttonKind: coreUnapprovedPlan || coreDispatchRefused ? 'view_problem' : 'view_progress',
      buttonDisabled: false,
      disabledReason: null,
      onButtonClick: () => (coreOpId ? openOperation(coreOpId) : navigateUpdates('?sub=preparing')),
    });
  } else if (coreIsProblem) {
    productRows.push({
      id: 'webbios-core',
      slug: 'webbios-core',
      name: 'WebbiOS Core',
      isCore: true,
      currentVersion: observedCoreVersion,
      newVersion: coreRecovery?.subject?.toVersion ?? null,
      view: coreView,
      badgeLabel: coreCopy?.badge[lang] ?? null,
      badgeVariant: coreCopy?.variant ?? 'error',
      opId: coreOpId,
      bucket: 'active',
      buttonKind: 'view_problem',
      buttonDisabled: false,
      disabledReason: null,
      // D8: When recovery_unknown has no subject/opId, still open the recovery panel with "Check again"
      onButtonClick: () => (coreOpId ? openOperation(coreOpId) : navigateUpdates('?sub=recovery')),
    });
  } else if (offeredCoreVersion) {
    const blocked = Boolean(blockedBy || executorUpgradeActive);
    productRows.push({
      id: 'webbios-core',
      slug: 'webbios-core',
      name: 'WebbiOS Core',
      isCore: true,
      currentVersion: observedCoreVersion,
      newVersion: offeredCoreVersion,
      view: 'idle',
      badgeLabel: lang === 'vi' ? 'Có bản mới' : 'Update available',
      badgeVariant: 'info',
      opId: null,
      bucket: 'new',
      buttonKind: 'review_update',
      buttonDisabled: blocked,
      disabledReason: blocked ? blockedReasonText : null,
      onButtonClick: openCoreReview,
    });
  } else if (coreReleaseCheckStatus === 'not_checked' || coreReleaseCheckStatus === 'failed' || coreCheckError) {
    // Section 3.1: `not_checked` or `failed` NEVER reads as "up to date"!
    const isFailed = coreReleaseCheckStatus === 'failed' || Boolean(coreCheckError);
    productRows.push({
      id: 'webbios-core',
      slug: 'webbios-core',
      name: 'WebbiOS Core',
      isCore: true,
      currentVersion: observedCoreVersion,
      newVersion: null,
      view: 'idle',
      badgeLabel: isFailed
        ? lang === 'vi'
          ? 'Không kiểm tra được'
          : 'Could not check'
        : lang === 'vi'
          ? 'Chưa kiểm tra'
          : 'Not checked yet',
      badgeVariant: isFailed ? 'warning' : 'outline',
      opId: null,
      bucket: 'check_status',
      buttonKind: 'check_now',
      buttonDisabled: checkingUpdates,
      disabledReason: null,
      onButtonClick: () => void checkForUpdates(),
    });
  } else {
    productRows.push({
      id: 'webbios-core',
      slug: 'webbios-core',
      name: 'WebbiOS Core',
      isCore: true,
      currentVersion: observedCoreVersion,
      newVersion: null,
      view: 'idle',
      badgeLabel: lang === 'vi' ? 'Đang mới nhất' : 'Up to date',
      badgeVariant: 'success',
      opId: null,
      bucket: 'up_to_date',
      buttonKind: 'none',
      buttonDisabled: false,
      disabledReason: null,
      onButtonClick: () => undefined,
    });
  }

  // 2. Installed App rows (same unified row component — Section 4.2, 4.3, D1, D3)
  const appUpdateBySlug = new Map(appUpdates.map((u) => [u.slug, u]));
  for (const app of installedApps) {
    if (app.status === 'uninstalled') continue;
    const snap = appRecoveries[app.slug] ?? null;
    const snapView = snap?.view ?? null;
    const snapOpId = snap?.subject?.opId ?? null;
    const appUnapprovedPlan = snapView === 'waiting' && isOperationUnapprovedPlan(snapOpId);
    const appDispatchRefused = !appUnapprovedPlan && snapView === 'waiting' && isOperationDispatchRefused(snapOpId);
    const appDisplayName = app.name || app.slug;
    const appCopy = snap
      ? getLifecycleViewCopy(snap, {
          dispatchRefused: appDispatchRefused,
          unapprovedPlan: appUnapprovedPlan,
          subjectDisplayName: appDisplayName,
        })
      : null;
    const upd = appUpdateBySlug.get(app.slug) ?? null;
    const appCheck = appCheckBySlug[app.slug] ?? { status: 'not_checked' as const, checkedAt: null };

    if (snapView && (snapView === 'waiting' || snapView === 'running' || snapView === 'finishing')) {
      productRows.push({
        id: app.slug,
        slug: app.slug,
        name: appDisplayName,
        isCore: false,
        currentVersion: app.observedVersion || app.version,
        newVersion: snap?.subject?.toVersion ?? null,
        view: snapView,
        badgeLabel: appCopy?.badge[lang] ?? null,
        badgeVariant: appCopy?.variant ?? 'info',
        opId: snapOpId,
        bucket: 'active',
        buttonKind: appUnapprovedPlan || appDispatchRefused ? 'view_problem' : 'view_progress',
        buttonDisabled: false,
        disabledReason: null,
        onButtonClick: () => (snapOpId ? openOperation(snapOpId) : undefined),
      });
    } else if (snapView && isProblemLifecycleView(snapView)) {
      productRows.push({
        id: app.slug,
        slug: app.slug,
        name: appDisplayName,
        isCore: false,
        currentVersion: app.observedVersion || app.version,
        newVersion: snap?.subject?.toVersion ?? null,
        view: snapView,
        badgeLabel: appCopy?.badge[lang] ?? null,
        badgeVariant: appCopy?.variant ?? 'error',
        opId: snapOpId,
        bucket: 'active',
        buttonKind: 'view_problem',
        buttonDisabled: false,
        disabledReason: null,
        onButtonClick: () => (snapOpId ? openOperation(snapOpId) : navigateUpdates('?sub=recovery')),
      });
    } else if (app.status === 'disabled') {
      // D3: Disabled App MUST show "Off" with next step — NEVER "Up to date" or part of "Everything is up to date"!
      productRows.push({
        id: app.slug,
        slug: app.slug,
        name: appDisplayName,
        isCore: false,
        currentVersion: app.observedVersion || app.version,
        newVersion: null,
        extraHint:
          lang === 'vi'
            ? 'Ứng dụng đang tắt. Mở Kho ứng dụng để bật lại hoặc cài phiên bản thay thế.'
            : 'App is off. Open App Store to turn it back on or install a replacement version.',
        view: 'idle',
        badgeLabel: lang === 'vi' ? 'Đã tắt' : 'Off',
        badgeVariant: 'warning',
        opId: null,
        bucket: 'off',
        buttonKind: 'open_store',
        buttonDisabled: false,
        disabledReason: null,
        onButtonClick: () => navigate(`/apps/store?app=${encodeURIComponent(app.slug)}`),
      });
    } else if (upd) {
      const blocked = Boolean(blockedBy || executorUpgradeActive);
      productRows.push({
        id: app.slug,
        slug: app.slug,
        name: appDisplayName,
        isCore: false,
        currentVersion: upd.currentVersion || app.version,
        newVersion: upd.candidateVersion,
        view: 'idle',
        badgeLabel: lang === 'vi' ? 'Có bản mới' : 'Update available',
        badgeVariant: 'info',
        opId: null,
        bucket: 'new',
        buttonKind: 'review_update',
        buttonDisabled: blocked || !canManageApps,
        disabledReason: blocked ? blockedReasonText : null,
        onButtonClick: () => navigate(`/apps/store?app=${encodeURIComponent(app.slug)}&sub=review&opType=update`),
      });
    } else if (appCheck.status !== 'checked' || appUpdatesError) {
      // D1: Only a successful App update check in this session may read as "Up to date"!
      const isChecking = appCheck.status === 'checking';
      const isFailed = appCheck.status === 'failed' || Boolean(appUpdatesError);
      productRows.push({
        id: app.slug,
        slug: app.slug,
        name: appDisplayName,
        isCore: false,
        currentVersion: app.observedVersion || app.version,
        newVersion: null,
        view: 'idle',
        badgeLabel: isChecking
          ? lang === 'vi'
            ? 'Đang kiểm tra...'
            : 'Checking...'
          : isFailed
            ? lang === 'vi'
              ? 'Không kiểm tra được'
              : 'Could not check'
            : lang === 'vi'
              ? 'Chưa kiểm tra'
              : 'Not checked yet',
        badgeVariant: isFailed ? 'warning' : 'outline',
        opId: null,
        bucket: 'check_status',
        buttonKind: 'check_now',
        buttonDisabled: checkingUpdates || isChecking,
        disabledReason: null,
        onButtonClick: () => void checkForUpdates(),
      });
    } else {
      productRows.push({
        id: app.slug,
        slug: app.slug,
        name: appDisplayName,
        isCore: false,
        currentVersion: app.observedVersion || app.version,
        newVersion: null,
        extraHint: appCheck.checkedAt
          ? lang === 'vi'
            ? `Đã kiểm tra lúc ${formatTimeHHMM(appCheck.checkedAt)}`
            : `Checked at ${formatTimeHHMM(appCheck.checkedAt)}`
          : null,
        view: 'idle',
        badgeLabel: lang === 'vi' ? 'Đang mới nhất' : 'Up to date',
        badgeVariant: 'success',
        opId: null,
        bucket: 'up_to_date',
        buttonKind: 'none',
        buttonDisabled: false,
        disabledReason: null,
        onButtonClick: () => undefined,
      });
    }
  }

  // F2: Failed first-installation App rows (not yet in installedApps) must appear in the Updates list with a way to try again.
  const listedSlugs = new Set(productRows.map((r) => r.slug));
  for (const [slug, snap] of Object.entries(appRecoveries)) {
    if (!snap || listedSlugs.has(slug)) continue;
    const isFailedFirstInstall =
      snap.subject?.operationType === 'install' &&
      (snap.view === 'failed_unchanged' ||
        isProblemLifecycleView(snap.view) ||
        snap.view === 'waiting' ||
        snap.view === 'running' ||
        snap.view === 'finishing');
    if (!isFailedFirstInstall) continue;
    const snapOpId = snap.subject?.opId ?? null;
    const appCopy = getLifecycleViewCopy(snap, { subjectDisplayName: slug });
    const canRetryInstall = snap.view === 'failed_unchanged';
    productRows.push({
      id: slug,
      slug,
      name: slug,
      isCore: false,
      currentVersion: null,
      newVersion: snap.subject?.toVersion ?? null,
      extraHint: appCopy.title[lang],
      view: snap.view,
      badgeLabel: appCopy.badge[lang],
      badgeVariant: appCopy.variant,
      opId: snapOpId,
      bucket: 'active',
      buttonKind: canRetryInstall ? 'review_update' : 'view_problem',
      buttonDisabled: false,
      disabledReason: null,
      onButtonClick: () =>
        canRetryInstall
          ? navigate(`/apps/store?app=${encodeURIComponent(slug)}&sub=review&opType=install`)
          : snapOpId
            ? openOperation(snapOpId)
            : navigate(`/apps/store?app=${encodeURIComponent(slug)}`),
    });
  }

  const activeRows = productRows.filter((r) => r.bucket === 'active');
  const newRows = productRows.filter((r) => r.bucket === 'new');
  const offRows = productRows.filter((r) => r.bucket === 'off');
  const checkStatusRows = productRows.filter((r) => r.bucket === 'check_status');
  const upToDateRows = productRows.filter((r) => r.bucket === 'up_to_date');

  const anyCheckFailed =
    coreReleaseCheckStatus === 'failed' ||
    Boolean(coreCheckError) ||
    Boolean(appUpdatesError) ||
    Object.values(appCheckBySlug).some((st) => st.status === 'failed');
  const anyCheckPending =
    coreReleaseCheckStatus === 'not_checked' ||
    checkStatusRows.length > 0;

  const headerSubtitle = (() => {
    if (executorUpgradeActive) {
      return lang === 'vi' ? 'Đang chuẩn bị hệ thống cập nhật.' : 'Preparing the update system.';
    }
    if (availableUpdateCount > 0) {
      return lang === 'vi'
        ? `${availableUpdateCount} bản mới. Bạn duyệt từng bản, hệ thống không tự cập nhật.`
        : `${availableUpdateCount} new version(s). You approve each update individually.`;
    }
    if (activeRows.length > 0) {
      return lang === 'vi'
        ? 'Theo dõi tiến trình và xử lý sự cố từ trạng thái thực tế của máy chủ.'
        : 'Track progress and recovery from authoritative server status.';
    }
    if (coreReadFailed && !coreRecovery) {
      return lang === 'vi'
        ? 'Không thể đọc trạng thái cập nhật của WebbiOS Core.'
        : 'Could not read WebbiOS Core update status.';
    }
    if (anyCheckFailed) {
      return lang === 'vi' ? 'Không thể kiểm tra bản cập nhật.' : 'Could not check for updates.';
    }
    if (anyCheckPending) {
      return lang === 'vi' ? 'Chưa kiểm tra hết bản cập nhật.' : 'Updates have not been checked yet.';
    }
    if (offRows.length > 0) {
      return lang === 'vi'
        ? `${offRows.length} ứng dụng đang tắt.`
        : `${offRows.length} App(s) turned off.`;
    }
    // D1 & D3: Only say "Everything is up to date" when Core and every App are active and checked successfully
    return lang === 'vi' ? 'Mọi thứ đều ở phiên bản mới nhất.' : 'Everything is up to date.';
  })();

  const renderProductRow = (row: UnifiedProductRow) => {
    const buttonText =
      row.buttonKind === 'review_update'
        ? lang === 'vi'
          ? 'Xem và cập nhật'
          : 'Review and update'
        : row.buttonKind === 'view_progress'
          ? lang === 'vi'
            ? 'Xem tiến trình'
            : 'View progress'
          : row.buttonKind === 'view_problem'
            ? lang === 'vi'
              ? 'Xem vấn đề'
              : 'View problem'
            : row.buttonKind === 'check_now'
              ? row.badgeLabel === 'Checking...' || row.badgeLabel === 'Đang kiểm tra...'
                ? lang === 'vi'
                  ? 'Đang kiểm tra...'
                  : 'Checking...'
                : lang === 'vi'
                  ? 'Kiểm tra ngay'
                  : 'Check now'
              : row.buttonKind === 'open_store'
                ? lang === 'vi'
                  ? 'Mở Kho ứng dụng'
                  : 'Open App Store'
                : row.buttonKind === 'retry_read'
                  ? lang === 'vi'
                    ? 'Thử lại'
                    : 'Retry'
                  : null;

    return (
      <div
        key={row.id}
        data-testid={`updates-row-${row.slug}`}
        data-lifecycle-view={row.view ?? 'idle'}
        className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] px-4 py-3 flex flex-wrap items-center justify-between gap-3"
      >
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <div className="w-[36px] h-[36px] rounded-[10px] bg-[var(--ws-fill)] text-[var(--ws-ink)] flex items-center justify-center flex-none">
            {row.isCore ? (
              <Layers {...uiIconProps('tile')} />
            ) : (
              <Box {...uiIconProps('tile')} />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-[14px] font-medium text-[var(--ws-ink)] truncate">{row.name}</h4>
              {row.badgeLabel && (
                <Badge variant={row.badgeVariant} data-testid={`updates-row-badge-${row.slug}`}>
                  {row.badgeLabel}
                </Badge>
              )}
            </div>
            <p className="text-[13px] text-[var(--ws-muted)] mt-0.5">
              {row.newVersion && row.bucket === 'new'
                ? `${row.currentVersion ? `${row.currentVersion} → ` : ''}${row.newVersion}`
                : row.newVersion && row.bucket === 'active'
                  ? `${row.currentVersion ? `${row.currentVersion} → ` : ''}${row.newVersion}`
                  : row.currentVersion
                    ? `${lang === 'vi' ? 'Phiên bản' : 'Version'} ${row.currentVersion}`
                    : lang === 'vi'
                      ? 'Phiên bản chưa xác minh'
                      : 'Version unverified'}
            </p>
            {row.extraHint && (
              <p className="text-[12px] text-[var(--ws-muted)] mt-0.5">{row.extraHint}</p>
            )}
            {row.disabledReason && (
              <p className="text-[12px] text-[var(--ws-muted)] mt-0.5" data-testid={`updates-row-blocked-${row.slug}`}>
                {row.disabledReason}
              </p>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 flex-none">
          {buttonText ? (
            <Button
              type="button"
              size="md"
              variant={
                row.buttonKind === 'review_update' && !row.buttonDisabled
                  ? 'primary'
                  : row.buttonKind === 'view_problem' && row.badgeVariant === 'error'
                    ? 'danger'
                    : 'secondary'
              }
              disabled={row.buttonDisabled}
              onClick={row.onButtonClick}
              data-testid={`updates-row-action-${row.slug}`}
              data-row-action={row.buttonKind}
            >
              {row.buttonKind === 'view_progress' && (
                <Loader2 className="w-[14px] h-[14px] animate-spin" />
              )}
              <span>{buttonText}</span>
            </Button>
          ) : (
            <span className="text-[13px] text-[var(--ws-muted)]" data-testid={`updates-row-uptodate-${row.slug}`}>
              {lang === 'vi' ? 'Đang mới nhất' : 'Up to date'}
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-5" data-testid="updates-section-list">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-[18px] font-semibold tracking-[-0.01em] text-[var(--ws-ink)]">
            {t('settingsModal.sections.updates', 'Updates')}
          </h2>
          <p className="text-[14px] text-[var(--ws-muted)] mt-0.5" data-testid="updates-header-subtitle">
            {headerSubtitle}
          </p>
        </div>

        <Button
          type="button"
          variant="secondary"
          disabled={!initialized || checkingUpdates || loading}
          onClick={() => void checkForUpdates()}
          data-testid="updates-check-now-btn"
        >
          <RefreshCw className={`w-[15px] h-[15px] ${checkingUpdates ? 'animate-spin' : ''}`} />
          <span>
            {checkingUpdates
              ? lang === 'vi'
                ? 'Đang kiểm tra...'
                : 'Checking...'
              : lang === 'vi'
                ? 'Kiểm tra bản mới'
                : 'Check now'}
          </span>
        </Button>
      </div>

      {/* Read-only indicator for users with settings:view but without settings:edit (Section 4.1) */}
      {!canEditUpdates && (
        <div
          data-testid="updates-readonly-notice"
          className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-fill)] px-3.5 py-2.5 text-[13px] text-[var(--ws-muted)]"
        >
          {lang === 'vi'
            ? 'Bạn đang ở chế độ chỉ xem. Quản trị viên có quyền chỉnh sửa cài đặt mới có thể duyệt hoặc khôi phục bản cập nhật.'
            : 'Read-only view. An administrator with edit permissions must approve or recover updates.'}
        </div>
      )}

      {renderConnectionBanner()}

      {/* C-10: While an App public address operation holds the site lock, explain clearly and link to the App */}
      {blockedBy?.subject.operationType === 'attach_address' && (
        <div
          role="status"
          data-testid="updates-attach-address-blocked-banner"
          className="rounded-[10px] border border-[var(--ws-brand-border)] bg-[var(--ws-tint)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-ink)] flex flex-wrap items-center justify-between gap-2.5"
        >
          <span>
            {lang === 'vi'
              ? `Đang thiết lập địa chỉ công khai cho ${getProductDisplayName(blockedBy.subject.targetSlug, 'app')}. Các thao tác cập nhật tạm chờ bước này hoàn tất.`
              : `Setting up the public address for ${getProductDisplayName(blockedBy.subject.targetSlug, 'app')}. Updates will resume once this finishes.`}
          </span>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-testid="updates-attach-address-open-app-btn"
            onClick={() => navigate(`/apps/${encodeURIComponent(blockedBy.subject.targetSlug)}`)}
          >
            {lang === 'vi' ? 'Mở ứng dụng' : 'Open App'}
          </Button>
        </div>
      )}

      {/* Section 3.1 + R4: Executor upgrade shown honestly as preparing update system, with remaining time if interrupted */}
      {executorUpgradeActive && (
        <div
          role="status"
          data-testid="updates-executor-preparing-banner"
          className="rounded-[10px] border border-[var(--ws-brand-border)] bg-[var(--ws-tint)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-ink)] flex flex-wrap items-center justify-between gap-2.5"
        >
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <Loader2 className="w-[16px] h-[16px] mt-0.5 animate-spin text-[var(--ws-brand)] flex-none" />
            <div className="space-y-0.5">
              <div className="font-medium">
                {lang === 'vi' ? 'Đang chuẩn bị hệ thống cập nhật' : 'Preparing the update system'}
              </div>
              {coreRecovery?.executorCheckInProgress?.retryAfterSeconds && (
                <div className="text-[13px] text-[var(--ws-muted)]" data-testid="updates-executor-retry-hint">
                  {lang === 'vi'
                    ? `Nếu quá trình này bị gián đoạn, bạn có thể cập nhật lại sau khoảng ${coreRecovery.executorCheckInProgress.retryAfterSeconds} giây.`
                    : `If this was interrupted, you can update again in about ${coreRecovery.executorCheckInProgress.retryAfterSeconds} seconds.`}
                </div>
              )}
            </div>
          </div>
          {coreRecovery?.executorCheckInProgress && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void refreshNow()}
              data-testid="executor-check-retry-btn"
            >
              {lang === 'vi' ? 'Kiểm tra lại' : 'Check again'}
            </Button>
          )}
        </div>
      )}

      {/* Q3: Active updater lock still within grace window — explain clearly and offer retry */}
      {!executorUpgradeActive && coreRecovery?.executorCheckInProgress && (
        <div
          role="status"
          data-testid="executor-check-in-progress-banner"
          className="rounded-[10px] border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-[13.5px] text-[var(--ws-ink)] flex flex-wrap items-center justify-between gap-3"
        >
          <div className="space-y-0.5 min-w-0 flex-1">
            <div className="font-medium">
              {lang === 'vi'
                ? 'Hệ thống cập nhật vẫn đang được kiểm tra'
                : 'The update system is still being checked'}
            </div>
            <div className="text-[13px] text-[var(--ws-muted)]">
              {lang === 'vi'
                ? `Một lần chuẩn bị hệ thống cập nhật trước đó đang hoàn tất. Hãy thử lại sau khoảng ${coreRecovery.executorCheckInProgress.retryAfterSeconds} giây.`
                : `A previous update system check is still finishing. Try again in about ${coreRecovery.executorCheckInProgress.retryAfterSeconds} seconds.`}
            </div>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void refreshNow()}
            data-testid="executor-check-retry-btn"
          >
            {lang === 'vi' ? 'Kiểm tra lại' : 'Check again'}
          </Button>
        </div>
      )}

      {renderDashboardReloadBanner()}

      {!initialized ? (
        <div className="flex items-center gap-2 py-4 text-[14px] text-[var(--ws-muted)]">
          <Loader2 className="w-[16px] h-[16px] animate-spin" />
          <span>{lang === 'vi' ? 'Đang tải trạng thái cập nhật...' : 'Loading update status...'}</span>
        </div>
      ) : (
        <>
          {/* Active / Needs attention */}
          {activeRows.length > 0 && (
            <div className="space-y-2.5" data-testid="updates-group-active">
              <h3 className="text-[13px] font-medium text-[var(--ws-muted)]">
                {lang === 'vi' ? 'Đang xử lý' : 'In progress & attention'}
              </h3>
              <div className="space-y-2">{activeRows.map(renderProductRow)}</div>
            </div>
          )}

          {/* New versions */}
          {newRows.length > 0 && (
            <div className="space-y-2.5" data-testid="updates-group-new">
              <h3 className="text-[13px] font-medium text-[var(--ws-muted)]">
                {lang === 'vi' ? 'Có bản mới' : 'New versions'}
              </h3>
              <div className="space-y-2">{newRows.map(renderProductRow)}</div>
            </div>
          )}

          {/* Turned off Apps (D3: never under "Up to date") */}
          {offRows.length > 0 && (
            <div className="space-y-2.5" data-testid="updates-group-off">
              <h3 className="text-[13px] font-medium text-[var(--ws-muted)]">
                {lang === 'vi' ? 'Đã tắt' : 'Turned off'}
              </h3>
              <div className="space-y-2">{offRows.map(renderProductRow)}</div>
            </div>
          )}

          {/* Check status (`not_checked`, `checking`, or `failed` — NEVER placed under "Up to date"!) */}
          {checkStatusRows.length > 0 && (
            <div className="space-y-2.5" data-testid="updates-group-check-status">
              <h3 className="text-[13px] font-medium text-[var(--ws-muted)]">
                {anyCheckFailed
                  ? lang === 'vi'
                    ? 'Không kiểm tra được'
                    : 'Could not check'
                  : lang === 'vi'
                    ? 'Chưa kiểm tra'
                    : 'Not checked yet'}
              </h3>
              <div className="space-y-2">{checkStatusRows.map(renderProductRow)}</div>
              {(coreCheckError?.code === 'R2_BUCKET_MISSING' ||
                coreCheckError?.code === 'R2_STORAGE_TEMPORARILY_UNAVAILABLE') && (
                <div
                  data-testid="updates-r2-bucket-guidance"
                  className="rounded-[10px] border border-amber-300 bg-amber-50 dark:bg-amber-950/40 dark:border-amber-800 px-3.5 py-2.5 text-[13px] text-amber-900 dark:text-amber-200"
                >
                  {coreCheckError.code === 'R2_BUCKET_MISSING'
                    ? lang === 'vi'
                      ? 'Một kho ảnh R2 trên Cloudflare đã bị xóa hoặc không còn truy cập được. Hệ thống đã dừng cập nhật trước khi thay đổi gì — hãy tạo lại đúng kho ảnh trên Cloudflare rồi kiểm tra lại.'
                      : 'An R2 image storage bucket in Cloudflare is missing or inaccessible. Updates were stopped before making any changes — recreate the bucket in Cloudflare, then check again.'
                    : lang === 'vi'
                      ? 'Kho ảnh trên Cloudflare tạm thời không phản hồi. Hãy đợi một lát rồi bấm kiểm tra lại.'
                      : 'Cloudflare image storage is temporarily unavailable. Wait a moment and try checking again.'}
                </div>
              )}
              {(coreCheckError || appUpdatesError) && (
                <details
                  className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-surface)] px-3.5 py-2.5 text-[13px] text-[var(--ws-muted)]"
                  open={checkErrOpen}
                  onToggle={(e) => setCheckErrOpen((e.currentTarget as HTMLDetailsElement).open)}
                  data-testid="updates-check-error-details"
                >
                  <summary className="cursor-pointer select-none font-medium text-[var(--ws-muted)] hover:text-[var(--ws-ink)]">
                    {lang === 'vi' ? 'Chi tiết lỗi kiểm tra' : 'Check error details'}
                  </summary>
                  {checkErrOpen && (
                    <div className="mt-2 font-mono text-[12px] text-[var(--ws-ink)] break-all space-y-1">
                      {coreCheckError && (
                        <div>
                          core: {coreCheckError.code}: {coreCheckError.message}
                        </div>
                      )}
                      {appUpdatesError && (
                        <div>
                          apps: {appUpdatesError.code}: {appUpdatesError.message}
                        </div>
                      )}
                    </div>
                  )}
                </details>
              )}
            </div>
          )}

          {/* Up to date */}
          {upToDateRows.length > 0 && (
            <div className="space-y-2.5" data-testid="updates-group-uptodate">
              <h3 className="text-[13px] font-medium text-[var(--ws-muted)]">
                {lang === 'vi' ? 'Đang mới nhất' : 'Up to date'}
              </h3>
              <div className="space-y-2">{upToDateRows.map(renderProductRow)}</div>
            </div>
          )}

          {/* History (Section 4.9: joins `/updates/operations` + `/apps/operations`, newest first) */}
          <div
            className={`space-y-2.5 ${highlightedRow === 'history' ? 'ring-2 ring-[var(--ws-brand)] rounded-[10px] p-2' : ''}`}
            data-testid="updates-group-history"
          >
            <h3 className="text-[13px] font-medium text-[var(--ws-muted)]">
              {lang === 'vi' ? 'Lịch sử' : 'History'}
            </h3>
            {allOperations.length === 0 ? (
              <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] px-4 py-4 text-[13.5px] text-[var(--ws-muted)]">
                {lang === 'vi' ? 'Chưa có lịch sử cập nhật.' : 'No update history yet.'}
              </div>
            ) : (
              <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] overflow-x-auto">
                <table className="w-full text-left border-collapse text-[13.5px]">
                  <thead>
                    <tr className="border-b border-[var(--ws-line)] text-[12px] font-medium text-[var(--ws-muted)]">
                      <th className="py-2.5 px-3.5">{lang === 'vi' ? 'Sản phẩm' : 'Product'}</th>
                      <th className="py-2.5 px-3.5">{lang === 'vi' ? 'Phiên bản' : 'Version'}</th>
                      <th className="py-2.5 px-3.5">{lang === 'vi' ? 'Kết quả' : 'Result'}</th>
                      <th className="py-2.5 px-3.5 text-right">{lang === 'vi' ? 'Thời gian' : 'Time'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--ws-line-soft)]">
                    {allOperations.slice(0, 20).map((op) => {
                      const snap = snapshotsByOpId[op.opId];
                      const resInfo = plainHistoryResultLabel(op, snap, lang);
                      const isExecutorRow = op.targetSlug === 'webbios-executor';
                      const name = productNameBySlug[op.targetSlug] || op.targetSlug;
                      return (
                        <tr
                          key={op.opId}
                          data-testid={`updates-history-row-${op.opId}`}
                          className={!isExecutorRow ? 'hover:bg-[var(--ws-hover)] cursor-pointer transition-colors' : ''}
                          onClick={!isExecutorRow ? () => openOperation(op.opId) : undefined}
                        >
                          <td className="py-2.5 px-3.5 font-medium text-[var(--ws-ink)]">{name}</td>
                          <td className="py-2.5 px-3.5 text-[var(--ws-muted)]">
                            {op.targetVersion || '—'}
                          </td>
                          <td className="py-2.5 px-3.5">
                            <Badge variant={resInfo.variant}>{resInfo.label}</Badge>
                          </td>
                          <td className="py-2.5 px-3.5 text-right text-[var(--ws-muted)] whitespace-nowrap">
                            {formatLifecycleDate(op.updatedAt || op.createdAt, locale)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Collapsed technical diagnostics (Section 3.1: versionState appears ONLY inside collapsed technical details) */}
          <details
            className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-surface)] px-4 py-3 text-[13px] text-[var(--ws-muted)]"
            open={diagOpen}
            onToggle={(e) => setDiagOpen((e.currentTarget as HTMLDetailsElement).open)}
            data-testid="updates-diagnostics"
          >
            <summary className="cursor-pointer select-none font-medium text-[var(--ws-muted)] hover:text-[var(--ws-ink)]">
              {lang === 'vi' ? 'Chi tiết kỹ thuật' : 'Technical details'}
            </summary>
            {diagOpen && (
              <dl className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-[12px] break-all">
                <div>
                  <dt className="text-[var(--ws-muted)]">apiVersion</dt>
                  <dd className="text-[var(--ws-ink)]">{coreStatus?.apiVersion ?? 'unverified'}</dd>
                </div>
                <div>
                  <dt className="text-[var(--ws-muted)]">dashboardVersion</dt>
                  <dd className="text-[var(--ws-ink)]">{coreStatus?.dashboardVersion ?? 'unverified'}</dd>
                </div>
                <div>
                  <dt className="text-[var(--ws-muted)]">versionState</dt>
                  <dd className="text-[var(--ws-ink)]">{coreStatus?.versionState ?? 'unverified'}</dd>
                </div>
                <div>
                  <dt className="text-[var(--ws-muted)]">schemaVersion</dt>
                  <dd className="text-[var(--ws-ink)]">
                    {coreStatus?.schemaObserved ? coreStatus.schemaVersion ?? 'empty' : 'unverified'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--ws-muted)]">releaseCheck</dt>
                  <dd className="text-[var(--ws-ink)]">{coreReleaseCheckStatus}</dd>
                </div>
                <div>
                  <dt className="text-[var(--ws-muted)]">channel</dt>
                  <dd className="text-[var(--ws-ink)]">{coreCheck?.channel ?? channel}</dd>
                </div>
              </dl>
            )}
          </details>
        </>
      )}
    </div>
  );
}
