/**
 * Unified App Store (`/apps/store`).
 *
 * - Reads all operation, recovery, and installed-App state strictly from `useLifecycle()`.
 * - Zero local polling loops (no 60-tick limit — F10), zero stale "Operation started" notices (F5),
 *   and zero legacy manual reconcile flow (`buildOwnerRecoveryReconcilePayload` removed — Section 6.3).
 * - Uses the same review page, 4-step progress list, and `RecoveryStatusPanel` as Settings -> Updates.
 * - Retains "Verify and activate" (`/apps/operations/:opId/reconcile-readiness`) strictly as a second
 *   button on `RecoveryStatusPanel` for App operations with `state === 'recovery_required'` and `apps:manage`.
 * - Preserves single-use, actor+origin+plan-bound Executor OAuth continuation (`WEBBIOS_EXU_RESUME_KEY`).
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  Database,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  WifiOff,
} from 'lucide-react';
import {
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  SearchInput,
  normalizeTypeahead, UI_ICON_STROKE } from '@webbios/ui';
import { webbios } from '../../api';
import { useAuth } from '../../App';
import { useLifecycle } from '../../contexts/LifecycleContext';
import {
  executeAppPlanFlow,
  formatLifecycleDate,
  isCompleteMaterialSummary,
  resolveAuthorizedDiscoveryChannel,
  type LifecycleOperationRecord,
  type SanitizedMaterialSummary,
} from '../../utils/lifecycle-policy';
import {
  computeAppStoreCounts,
  extractAccessibleAppMenuEntries,
  parseAppStoreFilterParam,
  reconcileUnifiedApps,
  type AppStoreFilter,
  type CatalogAppRecord,
  type InstalledAppRecord,
  type UnifiedAppItem,
} from '../../utils/app-store-view-model';
import {
  getLifecycleViewCopy,
  isOpenLifecycleView,
  isProblemLifecycleView,
  isRecoveryPanelView,
  type LifecycleRecoverySnapshot,
  type RecoveryAction,
} from '../../utils/recovery-actions';
import { AppIconBadge } from '../../components/lifecycle/AppIconBadge';
import { AppStoreCard } from '../../components/lifecycle/AppStoreCard';
import { AppDetailModal } from '../../components/lifecycle/AppDetailModal';
import { LifecycleStepProgress, type StepProgressPhase } from '../../components/lifecycle/LifecycleStepProgress';
import { RecoveryStatusPanel } from '../../components/lifecycle/RecoveryStatusPanel';
import { ReleaseNotesCard } from '../../components/lifecycle/ReleaseNotesCard';
import { MaterialEffectsSummary, type ExecutorPrerequisiteSummary } from '../../components/lifecycle/MaterialEffectsSummary';
import { PlanReviewModal } from '../../components/lifecycle/PlanReviewModal';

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

function formatTimeHHMM(iso: string | null): string {
  if (!iso) return '--:--';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '--:--';
  return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
}

function historyBadgeForAppOp(
  op: LifecycleOperationRecord,
  snapshot: LifecycleRecoverySnapshot | undefined,
  lang: 'en' | 'vi'
): { label: string; variant: 'default' | 'info' | 'success' | 'warning' | 'error' | 'outline' } {
  const isFinished = op.state === 'succeeded' || op.state === 'compensated' || op.state === 'failed';
  if (snapshot && snapshot.subject?.opId === op.opId && snapshot.view !== 'idle' && !isFinished) {
    const unapprovedPlan = snapshot.view === 'waiting' && op.state === 'planned';
    const dispatchRefused = !unapprovedPlan && snapshot.view === 'waiting' && op.dispatch?.accepted === false;
    const copy = getLifecycleViewCopy(snapshot, { dispatchRefused, unapprovedPlan });
    return { label: copy.badge[lang], variant: copy.variant };
  }
  switch (op.state) {
    case 'succeeded':
      return { label: lang === 'vi' ? 'Thành công' : 'Succeeded', variant: 'success' };
    case 'planned':
      return { label: lang === 'vi' ? 'Chưa duyệt' : 'Not approved', variant: 'warning' };
    case 'approved':
      return op.dispatch?.accepted === false
        ? { label: lang === 'vi' ? 'Chưa bắt đầu' : 'Not started', variant: 'warning' }
        : { label: lang === 'vi' ? 'Chờ tới lượt' : 'Waiting', variant: 'info' };
    case 'locked_executing':
      return { label: lang === 'vi' ? 'Đang xử lý' : 'Running', variant: 'info' };
    case 'verifying':
      return { label: lang === 'vi' ? 'Kiểm tra lại' : 'Checking result', variant: 'info' };
    case 'recovery_required':
      return { label: lang === 'vi' ? 'Cần khôi phục' : 'Needs recovery', variant: 'error' };
    case 'compensated':
      return { label: lang === 'vi' ? 'Đã đóng' : 'Closed', variant: 'outline' };
    case 'failed':
      return !op.claimedAt && !op.receipt && !op.reconciliation
        ? { label: lang === 'vi' ? 'Chưa chạy' : 'Did not run', variant: 'outline' }
        : { label: lang === 'vi' ? 'Không thành công' : 'Did not complete', variant: 'warning' };
    default:
      return { label: lang === 'vi' ? 'Chưa xác minh' : 'Unconfirmed', variant: 'outline' };
  }
}

export default function AppsStorePage() {
  const { t, i18n } = useTranslation();
  const lang: 'en' | 'vi' = i18n.language?.toLowerCase().startsWith('vi') ? 'vi' : 'en';
  const locale = i18n.resolvedLanguage || i18n.language || 'en';
  const { user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();

  const channelResolution = resolveAuthorizedDiscoveryChannel();
  const authorizedChannel = channelResolution.ok ? channelResolution.channel : 'preview';

  const {
    initialized,
    canManageApps,
    recoveryForbidden,
    globalRecovery,
    appRecoveries,
    snapshotsByOpId,
    executorUpgradeActive,
    appOperations,
    installedApps,
    appChangeToken,
    actionBusy,
    lastActionError,
    clearLastActionError,
    connectionLost,
    lastSyncedAt,
    pollingSlowed,
    isOperationDispatchRefused,
    isOperationDispatchAccepted,
    isOperationUnapprovedPlan,
    getOperationRecord,
    getProductDisplayName,
    watchOperation,
    loadOperationSnapshot,
    refreshNow,
    checkForUpdates,
    runRecoveryAction,
    cancelUnapprovedPlanForTarget,
    redispatchOperation,
    notifyAppLifecycleChanged,
    hasUnsavedWorkForApp,
  } = useLifecycle();

  const appParam = searchParams.get('app');
  const subParam = searchParams.get('sub');
  const opParam = searchParams.get('op');
  const opTypeParam = searchParams.get('opType');

  const [storeApps, setStoreApps] = useState<CatalogAppRecord[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [appEntryPathBySlug, setAppEntryPathBySlug] = useState<Record<string, string>>({});
  const [menusReady, setMenusReady] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<AppStoreFilter>(() =>
    parseAppStoreFilterParam(searchParams.get('filter'))
  );
  const [historyOpen, setHistoryOpen] = useState(false);

  const [preparingApp, setPreparingApp] = useState<{
    slug: string;
    name: string;
    fromVersion: string | null;
    targetVersion: string;
  } | null>(null);
  const [localActionBusy, setLocalActionBusy] = useState(false);
  const [localActionError, setLocalActionError] = useState<{
    detail: string;
    code?: string | null;
  } | null>(null);
  const [verifyFeedback, setVerifyFeedback] = useState<{
    kind: 'info' | 'error';
    text: string;
    detail?: string | null;
  } | null>(null);
  const [toggleNotice, setToggleNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);

  const [reviewTechOpen, setReviewTechOpen] = useState(false);
  const [opTechOpen, setOpTechOpen] = useState(false);
  const [driftPlan, setDriftPlan] = useState<{ name: string; plan: LifecycleOperationRecord } | null>(null);
  const [confirmToggleAction, setConfirmToggleAction] = useState<{
    slug: string;
    name: string;
    action: 'disable' | 'uninstall';
    activeResourcesCount?: number;
    retainedResourcesCount?: number;
  } | null>(null);
  const [confirmUnsavedUpdate, setConfirmUnsavedUpdate] = useState<{
    slug: string;
    name: string;
    operationType: 'install' | 'update' | 'reinstall';
    targetVersion: string;
    bundleSha256?: string | null;
    materialPreview?: SanitizedMaterialSummary | null;
  } | null>(null);

  const resumedOpIdsRef = useRef<Set<string>>(new Set());

  // Sync ?filter= URL param
  useEffect(() => {
    setActiveFilter(parseAppStoreFilterParam(searchParams.get('filter')));
  }, [searchParams]);

  // Watch open operation id so LifecycleProvider keeps its snapshot fresh
  useEffect(() => {
    watchOperation(opParam || null);
    if (opParam) {
      void loadOperationSnapshot(opParam);
    }
    return () => {
      watchOperation(null);
    };
  }, [opParam, watchOperation, loadOperationSnapshot]);

  // Clear transient action errors on route/view change, EXCEPT on the automatic
  // `preparing` -> `review` return after a failed start (E1).
  const watchedSnap = opParam ? snapshotsByOpId[opParam] ?? null : null;
  const currentOpView = watchedSnap?.view ?? null;
  const prevSubParamRef = useRef(subParam);
  const prevAppParamRef = useRef(appParam);
  useEffect(() => {
    const prevSub = prevSubParamRef.current;
    const prevApp = prevAppParamRef.current;
    prevSubParamRef.current = subParam;
    prevAppParamRef.current = appParam;
    if (prevSub === 'preparing' && subParam === 'review' && prevApp === appParam) {
      return;
    }
    clearLastActionError();
    setLocalActionError(null);
    setVerifyFeedback(null);
  }, [currentOpView, opParam, subParam, appParam, clearLastActionError]);

  const fetchCatalog = useCallback(
    async (silent = false) => {
      if (!silent) setCatalogLoading(true);
      try {
        const res = (await webbios.client.get(
          `/marketplace/apps?channel=${encodeURIComponent(authorizedChannel)}`
        )) as { success?: boolean; data?: CatalogAppRecord[]; error?: string };
        if (res?.success && Array.isArray(res.data)) {
          setStoreApps(res.data);
          setCatalogError(null);
        } else {
          setStoreApps([]);
          setCatalogError(res?.error || t('lifecycle.common.controlPlaneUnavailable'));
        }
      } catch (err: unknown) {
        setStoreApps([]);
        setCatalogError(err instanceof Error ? err.message : t('lifecycle.common.controlPlaneUnavailable'));
      } finally {
        if (!silent) setCatalogLoading(false);
      }
    },
    [authorizedChannel, t]
  );

  useEffect(() => {
    void fetchCatalog(false);
  }, [fetchCatalog]);

  const fetchAccessibleAppMenus = useCallback(async () => {
    if (!user) {
      setAppEntryPathBySlug({});
      setMenusReady(false);
      return;
    }
    try {
      const res = await webbios.menus.getMenus();
      const entries = extractAccessibleAppMenuEntries(res?.data);
      const map: Record<string, string> = {};
      for (const entry of entries) {
        map[entry.slug] = entry.path;
      }
      setAppEntryPathBySlug(map);
      setMenusReady(true);
    } catch {
      setAppEntryPathBySlug({});
      setMenusReady(false);
    }
  }, [user]);

  useEffect(() => {
    void fetchAccessibleAppMenus();
  }, [fetchAccessibleAppMenus]);

  useEffect(() => {
    if (appChangeToken <= 0) return;
    void fetchAccessibleAppMenus();
  }, [appChangeToken, fetchAccessibleAppMenus]);

  useEffect(() => {
    const onMenusUpdated = () => {
      void fetchAccessibleAppMenus();
    };
    window.addEventListener('menusUpdated', onMenusUpdated);
    return () => window.removeEventListener('menusUpdated', onMenusUpdated);
  }, [fetchAccessibleAppMenus]);

  const navigateStore = useCallback(
    (next: Record<string, string | null>) => {
      const params = new URLSearchParams(searchParams);
      for (const [k, v] of Object.entries(next)) {
        if (v === null) params.delete(k);
        else params.set(k, v);
      }
      setSearchParams(params, { replace: false });
    },
    [searchParams, setSearchParams]
  );

  const openGrid = () => navigateStore({ app: null, sub: null, op: null, opType: null });
  const openDetailModal = (slug: string) => navigateStore({ app: slug, sub: null, op: null, opType: null });
  const openReviewPage = (slug: string, opType: 'install' | 'update' | 'reinstall') =>
    navigateStore({ app: slug, sub: 'review', op: null, opType });
  const openOperationPage = (slug: string, opId: string) =>
    navigateStore({ app: slug, sub: null, op: opId, opType: null });

  const selectFilter = (next: AppStoreFilter) => {
    setActiveFilter(next);
    const nextParams = new URLSearchParams(searchParams);
    if (next === 'all') nextParams.delete('filter');
    else nextParams.set('filter', next);
    setSearchParams(nextParams, { replace: true });
  };

  // Section 6.5: Single-use, actor+origin+plan-bound Executor sign-in continuation (`WEBBIOS_EXU_RESUME_KEY`)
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

    const continuation = consumeResumeContinuation();
    if (upgradeErr) {
      setToggleNotice({
        kind: 'error',
        text: `${t('lifecycle.material.executorUnreachableTitle')} (${upgradeErr})`,
      });
      return;
    }
    if (!upgraded) return;

    const validSlug = resumeInstall && /^[a-z][a-z0-9-]{1,31}$/.test(resumeInstall) ? resumeInstall : null;
    const validOpId = resumeOpId && /^op_[A-Za-z0-9_-]{8,48}$/.test(resumeOpId) ? resumeOpId : null;
    if (!validSlug) return;
    if (!validOpId || !canManageApps) {
      openDetailModal(validSlug);
      return;
    }
    if (resumedOpIdsRef.current.has(validOpId)) return;
    resumedOpIdsRef.current.add(validOpId);

    void (async () => {
      setLocalActionBusy(true);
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
          })) as { success?: boolean; error?: string };
          await refreshNow();
          if (approveRes?.success) {
            openOperationPage(validSlug, op.opId);
          } else {
            setLocalActionError({ detail: approveRes?.error || t('lifecycle.progress.failed'), code: 'APPROVAL_FAILED' });
            openOperationPage(validSlug, op.opId);
          }
          return;
        }

        if (op && op.state === 'planned') {
          setDriftPlan({ name: freshItem?.name || validSlug, plan: op });
        } else {
          openDetailModal(validSlug);
        }
        await refreshNow();
      } finally {
        setLocalActionBusy(false);
      }
    })();
  }, [searchParams, setSearchParams, canManageApps, user?.id, authorizedChannel, refreshNow, t]);

  const installedRecords = useMemo<InstalledAppRecord[]>(
    () =>
      installedApps.map((app) => ({
        id: app.id,
        slug: app.slug,
        name: app.name,
        publisher: app.publisher,
        developerName: app.developerName,
        icon: app.icon,
        iconBgColor: app.iconBgColor,
        description: app.description,
        descriptions: app.descriptions,
        version: app.version,
        desiredVersion: app.desiredVersion,
        observedVersion: app.observedVersion,
        status: app.status,
        inSync: app.inSync,
        activeResourcesCount: app.activeResourcesCount,
        retainedResourcesCount: app.retainedResourcesCount,
      })),
    [installedApps]
  );

  const unifiedApps = useMemo(
    () =>
      reconcileUnifiedApps({
        catalogApps: storeApps,
        installedApps: installedRecords,
        operations: appOperations as LifecycleOperationRecord[],
        canManageApps,
        language: i18n.language,
      }),
    [storeApps, installedRecords, appOperations, canManageApps, i18n.language]
  );

  const counts = useMemo(() => computeAppStoreCounts(unifiedApps), [unifiedApps]);
  const visibleApps = useMemo(() => {
    const q = normalizeTypeahead(searchQuery);
    return unifiedApps.filter((item) => {
      if (activeFilter === 'installed' && item.installedState !== 'installed') return false;
      if (activeFilter === 'updates' && !item.updateAvailable) return false;
      if (!q) return true;
      const haystack = normalizeTypeahead(`${item.name} ${item.slug} ${item.developerName} ${item.displayDescription}`);
      return haystack.includes(q);
    });
  }, [unifiedApps, activeFilter, searchQuery]);

  const productNameBySlug = useMemo(() => {
    const map: Record<string, string> = {};
    for (const app of unifiedApps) map[app.slug] = app.name;
    return map;
  }, [unifiedApps]);

  const blockedBy = globalRecovery?.blockedBy ?? null;
  const blockedReasonForSlug = (slug: string): string | null => {
    if (executorUpgradeActive) {
      return lang === 'vi'
        ? 'Đang chuẩn bị hệ thống cập nhật. Hãy chờ bước này hoàn tất.'
        : 'Preparing the update system. Wait for this step to finish.';
    }
    if (!blockedBy) return null;
    if (blockedBy.subject.artifactType === 'app' && blockedBy.subject.targetSlug === slug) {
      return null;
    }
    const subjectLabel =
      blockedBy.subject.artifactType === 'core'
        ? 'WebbiOS Core'
        : productNameBySlug[blockedBy.subject.targetSlug] ||
          getProductDisplayName(blockedBy.subject.targetSlug, 'app');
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
  };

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

  const executeAppOperationFlow = async (params: {
    slug: string;
    name: string;
    operationType: 'install' | 'update' | 'reinstall';
    targetVersion: string;
    bundleSha256?: string | null;
    materialPreview?: SanitizedMaterialSummary | null;
  }) => {
    const { slug, name, operationType, targetVersion, bundleSha256, materialPreview } = params;
    const installed = installedApps.find((a) => a.slug === slug);
    setLocalActionBusy(true);
    setLocalActionError(null);
    setPreparingApp({
      slug,
      name,
      fromVersion: operationType === 'install' ? null : (installed?.observedVersion || installed?.version || null),
      targetVersion,
    });
    navigateStore({ app: slug, sub: 'preparing', op: null, opType: operationType });

    let createdPlanRecord: LifecycleOperationRecord | null = null;
    try {
      // E2: If this App already has an unapproved `planned` plan, cancel it first through the existing cancel action.
      const cancelPrev = await cancelUnapprovedPlanForTarget(slug);
      if (!cancelPrev.ok) {
        setLocalActionError({
          detail: cancelPrev.detail || cancelPrev.error || t('lifecycle.progress.failed'),
          code: cancelPrev.code ?? 'CANCEL_UNAPPROVED_PLAN_FAILED',
        });
        openReviewPage(slug, operationType);
        return;
      }

      let planExecutorPrereq: ExecutorPrerequisiteSummary | null = null;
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
          try {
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
          } catch (err: unknown) {
            const e = err as { errorCode?: string; code?: string; message?: string };
            return {
              success: false,
              error_code: e?.errorCode || e?.code || 'PLAN_CREATE_FAILED',
              error: err instanceof Error ? err.message : t('lifecycle.progress.failed'),
            };
          }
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
                    // Fail closed: require explicit confirmation on return
                  }
                }
                redirectedForBootstrap = true;
                window.location.assign(planExecutorPrereq.bootstrapUrl);
                return {
                  success: false,
                  error_code: 'LEGACY_EXECUTOR_BOOTSTRAP_REDIRECT',
                  error: 'Redirecting for one-time Executor upgrade authorization.',
                };
              }
              return {
                success: false,
                error_code: 'LEGACY_EXECUTOR_BOOTSTRAP_UNAVAILABLE',
                error: t('lifecycle.material.executorUnreachableTitle'),
              };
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
          try {
            return (await webbios.client.post(`/apps/plans/${encodeURIComponent(opId)}/approve`, {
              expectedPlanHash,
            })) as {
              success?: boolean;
              dispatch?: { accepted?: boolean };
              error?: string;
              error_code?: string;
            };
          } catch (err: unknown) {
            const e = err as { errorCode?: string; code?: string; message?: string };
            return {
              success: false,
              error_code: e?.errorCode || e?.code || 'APPROVAL_NETWORK_ERROR',
              error: err instanceof Error ? err.message : t('lifecycle.progress.failed'),
            };
          }
        },
      });

      if (redirectedForBootstrap) return;

      await refreshNow();

      if (outcome.status === 'requires_explicit_review' && outcome.plan) {
        setDriftPlan({ name, plan: outcome.plan });
        openReviewPage(slug, operationType);
        return;
      }

      if (outcome.opId) {
        if (outcome.status === 'error') {
          setLocalActionError({
            detail: outcome.message || t('lifecycle.progress.failed'),
            code: outcome.reason ?? 'APPROVAL_FAILED',
          });
        }
        openOperationPage(slug, outcome.opId);
        return;
      }

      setLocalActionError({
        detail: outcome.message || t('lifecycle.progress.failed'),
        code: outcome.reason ?? 'PLAN_CREATE_FAILED',
      });
      openReviewPage(slug, operationType);
    } catch (err: unknown) {
      await refreshNow();
      const e = err as { errorCode?: string; code?: string; message?: string };
      setLocalActionError({
        detail: err instanceof Error ? err.message : t('lifecycle.progress.failed'),
        code: e?.errorCode || e?.code || 'APP_FLOW_ERROR',
      });
      const createdId = (createdPlanRecord as LifecycleOperationRecord | null)?.opId ?? null;
      if (createdId) {
        openOperationPage(slug, createdId);
      } else {
        openReviewPage(slug, operationType);
      }
    } finally {
      setPreparingApp(null);
      setLocalActionBusy(false);
    }
  };

  const startAppFlowWithUnsavedGuard = (params: {
    slug: string;
    name: string;
    operationType: 'install' | 'update' | 'reinstall';
    targetVersion: string;
    bundleSha256?: string | null;
    materialPreview?: SanitizedMaterialSummary | null;
  }) => {
    // Section 7.6: Before an update starts, if that App has unsaved work in this tab, ask first.
    if (params.operationType === 'update' && hasUnsavedWorkForApp(params.slug)) {
      setConfirmUnsavedUpdate(params);
      return;
    }
    void executeAppOperationFlow(params);
  };

  const handleApproveDriftPlan = async (plan: LifecycleOperationRecord, slug: string) => {
    setLocalActionBusy(true);
    setLocalActionError(null);
    try {
      const res = (await webbios.client.post(`/apps/plans/${encodeURIComponent(plan.opId)}/approve`, {
        expectedPlanHash: plan.planHash,
      })) as { success?: boolean; error?: string };
      await refreshNow();
      if (!res?.success) {
        setLocalActionError({ detail: res?.error || t('lifecycle.progress.failed'), code: 'APPROVAL_FAILED' });
      }
      openOperationPage(slug, plan.opId);
    } catch (err: unknown) {
      await refreshNow();
      setLocalActionError({ detail: err instanceof Error ? err.message : t('lifecycle.progress.failed'), code: 'APPROVAL_FAILED' });
    } finally {
      setLocalActionBusy(false);
    }
  };

  const handleReconcileReadiness = async (op: LifecycleOperationRecord) => {
    setLocalActionBusy(true);
    setVerifyFeedback(null);
    try {
      const res = (await webbios.client.post(
        `/apps/operations/${encodeURIComponent(op.opId)}/reconcile-readiness`,
        {}
      )) as {
        success?: boolean;
        message?: string;
        error?: string;
        error_code?: string;
      };
      await refreshNow();
      if (res?.success) {
        notifyAppLifecycleChanged();
        window.dispatchEvent(new Event('menusUpdated'));
        setVerifyFeedback({
          kind: 'info',
          text:
            res.message ||
            (lang === 'vi'
              ? 'Ứng dụng đã được xác minh và kích hoạt thành công.'
              : 'The application was verified and activated.'),
        });
      } else {
        setVerifyFeedback({
          kind: 'error',
          text:
            lang === 'vi'
              ? 'Chưa thể xác minh và kích hoạt ứng dụng này lúc này.'
              : 'Could not verify and activate this application right now.',
          detail: [res?.error_code, res?.error].filter(Boolean).join(': ') || null,
        });
      }
    } catch (err: unknown) {
      await refreshNow();
      const e = err as { errorCode?: string; code?: string; message?: string };
      setVerifyFeedback({
        kind: 'error',
        text:
          lang === 'vi'
            ? 'Chưa thể xác minh và kích hoạt ứng dụng này lúc này.'
            : 'Could not verify and activate this application right now.',
        detail: [e?.errorCode || e?.code, err instanceof Error ? err.message : null].filter(Boolean).join(': ') || null,
      });
    } finally {
      setLocalActionBusy(false);
    }
  };

  const handleAppLifecycleToggle = async (slug: string, name: string, action: 'enable' | 'disable' | 'uninstall') => {
    setLocalActionBusy(true);
    setToggleNotice(null);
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
        notifyAppLifecycleChanged();
        window.dispatchEvent(new Event('menusUpdated'));
        await refreshNow();
        await fetchCatalog(true);
        const text =
          action === 'uninstall'
            ? res.dataRetained === true
              ? lang === 'vi'
                ? `Đã gỡ ${name}. Dữ liệu của ứng dụng vẫn được giữ lại theo phản hồi của máy chủ.`
                : `Removed ${name}. The server confirmed its data was retained.`
              : lang === 'vi'
                ? `Đã gỡ ${name}.`
                : `Removed ${name}.`
            : action === 'disable'
              ? lang === 'vi'
                ? `Đã tắt ${name}.`
                : `Turned off ${name}.`
              : lang === 'vi'
                ? `Đã bật ${name}.`
                : `Turned on ${name}.`;
        setToggleNotice({ kind: 'info', text });
      } else {
        const depNote =
          Array.isArray(res?.dependents) && res.dependents.length > 0 ? ` (${res.dependents.join(', ')})` : '';
        setToggleNotice({
          kind: 'error',
          text: `${res?.error || t('lifecycle.progress.failed')}${depNote}`,
        });
      }
    } catch (err: unknown) {
      setToggleNotice({
        kind: 'error',
        text: err instanceof Error ? err.message : t('lifecycle.progress.failed'),
      });
    } finally {
      setLocalActionBusy(false);
    }
  };

  const handlePanelAction = async (
    action: NonNullable<RecoveryAction>,
    snap: LifecycleRecoverySnapshot,
    fallbackSlug?: string
  ) => {
    const slug = snap.subject?.targetSlug || fallbackSlug || '';
    const opRec = snap.subject?.opId ? getOperationRecord(snap.subject.opId) : null;
    const result = await runRecoveryAction(action, snap, {
      onOpenReview: async () => {
        await Promise.all([checkForUpdates(), fetchCatalog(true)]);
        if (slug) {
          const opType: 'install' | 'update' | 'reinstall' =
            opRec?.operationType === 'install'
              ? 'install'
              : opRec?.operationType === 'reinstall'
                ? 'reinstall'
                : 'update';
          openReviewPage(slug, opType);
        }
      },
    });
    if (result.nextOpId && slug) {
      openOperationPage(slug, result.nextOpId);
    }
  };

  const busy = actionBusy || localActionBusy;

  // =========================================================================
  // SUB-VIEW 1: APP REVIEW PAGE (`?app=<slug>&sub=review`) — Section 6.2 & 4.4
  // =========================================================================
  if (appParam && subParam === 'review') {
    const item = unifiedApps.find((a) => a.slug === appParam) ?? null;
    const opType: 'install' | 'update' | 'reinstall' =
      opTypeParam === 'install' || opTypeParam === 'reinstall' ? opTypeParam : item?.installedState === 'not_installed' ? 'install' : 'update';
    const targetVersion =
      opType === 'update'
        ? item?.updateVersion || item?.catalogVersion || item?.displayVersion || ''
        : item?.catalogVersion || item?.displayVersion || '';
    const currentVersion = item?.installedVersion ?? null;
    const material = item?.materialPreview ?? null;
    const materialComplete = isCompleteMaterialSummary(material);
    const migrations = materialComplete ? material.migrations : [];
    const resourceDiff = materialComplete ? material.resourceDiff : [];
    const compatOk = materialComplete ? material.compatibilityReport.allCompatible : false;
    const blockedText = blockedReasonForSlug(appParam);

    const isSameUpdateVersion = Boolean(
      opType === 'update' && currentVersion && targetVersion && targetVersion === currentVersion
    );

    const canApproveNow = Boolean(
      item &&
        canManageApps &&
        targetVersion &&
        targetVersion !== 'unknown' &&
        !isSameUpdateVersion &&
        !item.catalogRevoked &&
        item.materialActionable &&
        materialComplete &&
        compatOk &&
        !blockedText &&
        !busy
    );

    const approveLabel =
      opType === 'install'
        ? lang === 'vi'
          ? `Cài đặt ${item?.name || appParam} ${targetVersion}`
          : `Install ${item?.name || appParam} ${targetVersion}`
        : opType === 'reinstall'
          ? lang === 'vi'
            ? `Cài lại ${item?.name || appParam} ${targetVersion}`
            : `Reinstall ${item?.name || appParam} ${targetVersion}`
          : lang === 'vi'
            ? `Cập nhật ${item?.name || appParam} lên ${targetVersion}`
            : `Update ${item?.name || appParam} to ${targetVersion}`;

    return (
      <div className="max-w-3xl mx-auto px-6 py-6 space-y-5" data-testid="app-store-review-page">
        <div className="flex items-center gap-1.5 text-[13px] text-[var(--ws-muted)]">
          <button
            type="button"
            onClick={openGrid}
            data-testid="app-store-breadcrumb-back"
            className="inline-flex items-center gap-1.5 px-1.5 py-1 -ml-1.5 rounded-[7px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]"
          >
            <ArrowLeft className="w-[15px] h-[15px]" strokeWidth={UI_ICON_STROKE} />
            <span>{t('lifecycle.apps.storeTitle', 'App Store')}</span>
          </button>
          <span>/</span>
          <span>{item?.name || appParam}</span>
        </div>

        {renderConnectionBanner()}

        {!item ? (
          <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 space-y-3">
            <p className="text-[14px] text-[var(--ws-muted)]">
              {catalogLoading
                ? lang === 'vi'
                  ? 'Đang tải thông tin ứng dụng...'
                  : 'Loading application details...'
                : lang === 'vi'
                  ? 'Không tìm thấy bản phát hành phù hợp cho ứng dụng này.'
                  : 'No eligible release was found for this application.'}
            </p>
            <Button type="button" variant="secondary" onClick={openGrid}>
              {lang === 'vi' ? 'Quay lại Kho ứng dụng' : 'Back to App Store'}
            </Button>
          </div>
        ) : (
          <>
            {!canManageApps && (
              <div className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-fill)] px-3.5 py-2.5 text-[13px] text-[var(--ws-muted)]">
                {lang === 'vi'
                  ? 'Bạn chỉ có quyền xem. Quản trị viên có quyền quản lý ứng dụng mới có thể duyệt thao tác này.'
                  : 'Read-only view. An administrator with app management permission must approve this.'}
              </div>
            )}

            <div className="flex items-center gap-3.5">
              <AppIconBadge icon={item.icon} iconBgColor={item.iconBgColor} size="lg" />
              <div className="min-w-0">
                <h1 className="text-[20px] font-semibold tracking-[-0.01em] text-[var(--ws-ink)]">
                  {item.name}
                </h1>
                <p className="text-[14px] text-[var(--ws-muted)]">
                  {currentVersion && opType === 'update'
                    ? `${currentVersion} → ${targetVersion}`
                    : `${lang === 'vi' ? 'Phiên bản' : 'Version'} ${targetVersion}`}
                </p>
              </div>
            </div>

            {/* 1. What is new */}
            <div className="space-y-2">
              <h2 className="text-[14px] font-semibold text-[var(--ws-ink)]">
                {lang === 'vi' ? 'Có gì mới' : 'What is new'}
              </h2>
              <ReleaseNotesCard productSlug={item.slug} version={targetVersion} />
            </div>

            {/* 2. Always visible: Signature, Compatibility, Data changes, Permission changes */}
            <div className="space-y-2.5" data-testid="app-store-review-checks">
              <h2 className="text-[14px] font-semibold text-[var(--ws-ink)]">
                {lang === 'vi' ? 'Trước khi cài đặt' : 'Before continuing'}
              </h2>
              <ul className="space-y-2.5 rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-4 text-[14px]">
                <li className="flex items-start gap-2.5" data-testid="app-review-check-signature">
                  {!item.catalogRevoked && materialComplete ? (
                    <ShieldCheck className="w-[17px] h-[17px] mt-0.5 text-[var(--ws-ok)] flex-none" />
                  ) : (
                    <ShieldAlert className="w-[17px] h-[17px] mt-0.5 text-[var(--ws-danger)] flex-none" />
                  )}
                  <span className="text-[var(--ws-ink)]">
                    {item.catalogRevoked
                      ? lang === 'vi'
                        ? 'Chữ ký: Bản phát hành này đã bị thu hồi và không thể cài đặt.'
                        : 'Signature: This release has been revoked and cannot be installed.'
                      : materialComplete
                        ? lang === 'vi'
                          ? `Chữ ký: Bản phát hành đã được ký xác thực (${item.developerName}).`
                          : `Signature: Signed release verified (${item.developerName}).`
                        : lang === 'vi'
                          ? 'Chữ ký: Chưa có đủ thông tin xác thực để duyệt.'
                          : 'Signature: Signed verification metadata is incomplete; approval is blocked.'}
                  </span>
                </li>

                <li className="flex items-start gap-2.5" data-testid="app-review-check-compatibility">
                  {compatOk ? (
                    <CheckCircle2 className="w-[17px] h-[17px] mt-0.5 text-[var(--ws-ok)] flex-none" />
                  ) : (
                    <AlertTriangle className="w-[17px] h-[17px] mt-0.5 text-[var(--ws-danger)] flex-none" />
                  )}
                  <span className="text-[var(--ws-ink)]">
                    {compatOk
                      ? lang === 'vi'
                        ? 'Độ tương thích: Tương thích với phiên bản WebbiOS Core hiện tại.'
                        : 'Compatibility: Compatible with the running WebbiOS Core version.'
                      : lang === 'vi'
                        ? 'Độ tương thích: Không tương thích với phiên bản WebbiOS Core hiện tại.'
                        : 'Compatibility: Not compatible with the running WebbiOS Core version.'}
                  </span>
                </li>

                <li className="flex items-start gap-2.5" data-testid="app-review-check-data">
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
                        ? 'Thay đổi dữ liệu: Chưa có bản xem trước tác động đầy đủ.'
                        : 'Data changes: Signed impact preview is incomplete.'
                      : migrations.length > 0
                        ? lang === 'vi'
                          ? `Thay đổi dữ liệu: Cần chạy ${migrations.length} bước cập nhật dữ liệu của ứng dụng.`
                          : `Data changes: Requires ${migrations.length} application database migration(s).`
                        : lang === 'vi'
                          ? 'Thay đổi dữ liệu: Không thay đổi cấu trúc dữ liệu.'
                          : 'Data changes: No database schema changes.'}
                    {materialComplete && resourceDiff.length > 0
                      ? lang === 'vi'
                        ? ` (${resourceDiff.length} tài nguyên được tạo hoặc cập nhật.)`
                        : ` (${resourceDiff.length} resource(s) provisioned or updated.)`
                      : ''}
                  </span>
                </li>

                <li className="flex items-start gap-2.5" data-testid="app-review-check-permissions">
                  <CheckCircle2 className="w-[17px] h-[17px] mt-0.5 text-[var(--ws-muted)] flex-none" />
                  <span className="text-[var(--ws-ink)]">
                    {lang === 'vi'
                      ? 'Thay đổi quyền: Máy chủ chưa cung cấp bảng so sánh thay đổi quyền trong bản xem trước.'
                      : 'Permission changes: The server preview does not include a manifest permission diff yet.'}
                  </span>
                </li>
              </ul>
            </div>

            {item.executorPrerequisite?.required && (
              <div
                role="status"
                className="rounded-[10px] border border-[var(--ws-brand-border)] bg-[var(--ws-tint)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-ink)]"
              >
                {item.executorPrerequisite.mode === 'self_update'
                  ? t('lifecycle.material.executorSelfUpdateTitle', {
                      version: item.executorPrerequisite.minRequiredVersion ?? '',
                    })
                  : item.executorPrerequisite.mode === 'legacy_oauth_bootstrap'
                    ? t('lifecycle.material.executorBootstrapTitle', {
                        version: item.executorPrerequisite.minRequiredVersion ?? '',
                      })
                    : t('lifecycle.material.executorUnreachableTitle')}
              </div>
            )}

            {localActionError && (
              <div
                role="alert"
                data-testid="app-store-review-error"
                className="rounded-[10px] border border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-danger)]"
              >
                {opType === 'install'
                  ? lang === 'vi'
                    ? 'Quá trình cài đặt chưa chạy. Chưa có gì thay đổi.'
                    : 'The installation did not start. Nothing changed.'
                  : lang === 'vi'
                    ? 'Bản cập nhật chưa chạy. Chưa có gì thay đổi.'
                    : 'The update did not start. Nothing changed.'}
              </div>
            )}

            <details
              className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-surface)] px-4 py-3 text-[13px] text-[var(--ws-muted)]"
              open={reviewTechOpen}
              onToggle={(e) => setReviewTechOpen((e.currentTarget as HTMLDetailsElement).open)}
              data-testid="app-store-review-technical-details"
            >
              <summary className="cursor-pointer select-none font-medium text-[var(--ws-muted)] hover:text-[var(--ws-ink)]">
                {lang === 'vi' ? 'Chi tiết kỹ thuật' : 'Technical details'}
              </summary>
              {reviewTechOpen && (
                <div className="mt-3 space-y-3">
                  <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-[12px] break-all">
                    <div>
                      <dt className="text-[var(--ws-muted)]">slug</dt>
                      <dd className="text-[var(--ws-ink)]">{item.slug}</dd>
                    </div>
                    <div>
                      <dt className="text-[var(--ws-muted)]">version</dt>
                      <dd className="text-[var(--ws-ink)]">{targetVersion}</dd>
                    </div>
                    {material?.targetDigest && (
                      <div className="sm:col-span-2">
                        <dt className="text-[var(--ws-muted)]">targetDigest</dt>
                        <dd className="text-[var(--ws-ink)]">{material.targetDigest}</dd>
                      </div>
                    )}
                    {material?.manifestSha256 && (
                      <div className="sm:col-span-2">
                        <dt className="text-[var(--ws-muted)]">manifestSha256</dt>
                        <dd className="text-[var(--ws-ink)]">{material.manifestSha256}</dd>
                      </div>
                    )}
                    {localActionError && (
                      <div className="sm:col-span-2">
                        <dt className="text-[var(--ws-muted)]">lastError</dt>
                        <dd className="text-[var(--ws-ink)]">
                          {[localActionError.code, localActionError.detail].filter(Boolean).join(': ')}
                        </dd>
                      </div>
                    )}
                  </dl>
                  <MaterialEffectsSummary
                    material={material}
                    executorPrerequisite={item.executorPrerequisite ?? null}
                    compact
                  />
                </div>
              )}
            </details>

            <div className="pt-2 flex flex-wrap items-center justify-end gap-2.5">
              <Button type="button" variant="secondary" onClick={openGrid} data-testid="app-store-review-later-btn">
                {lang === 'vi' ? 'Để sau' : 'Later'}
              </Button>
              <Button
                type="button"
                variant="primary"
                disabled={!canApproveNow}
                data-testid="app-store-review-approve-btn"
                onClick={() =>
                  startAppFlowWithUnsavedGuard({
                    slug: item.slug,
                    name: item.name,
                    operationType: opType,
                    targetVersion,
                    bundleSha256: item.bundleSha256,
                    materialPreview: item.materialPreview,
                  })
                }
              >
                {approveLabel}
              </Button>
            </div>

            {blockedText && (
              <p className="text-[13px] text-[var(--ws-muted)] text-right">{blockedText}</p>
            )}
          </>
        )}

        <ConfirmDialog
          isOpen={Boolean(confirmUnsavedUpdate)}
          onClose={() => setConfirmUnsavedUpdate(null)}
          onConfirm={() => {
            const next = confirmUnsavedUpdate;
            setConfirmUnsavedUpdate(null);
            if (next) void executeAppOperationFlow(next);
          }}
          title={lang === 'vi' ? 'Cập nhật khi đang có thay đổi chưa lưu?' : 'Update while application has unsaved work?'}
          description={
            lang === 'vi'
              ? `${confirmUnsavedUpdate?.name || ''} đang mở trong tab này với thay đổi chưa lưu. Bạn vẫn muốn bắt đầu cập nhật chứ?`
              : `${confirmUnsavedUpdate?.name || ''} is open in this tab with unsaved work. Do you still want to start the update?`
          }
          confirmText={lang === 'vi' ? 'Bắt đầu cập nhật' : 'Start update'}
          cancelText={lang === 'vi' ? 'Hủy' : 'Cancel'}
          variant="danger"
        />

        <PlanReviewModal
          plan={driftPlan?.plan ?? null}
          displayName={driftPlan?.name ?? ''}
          scopeKind="app"
          loading={busy}
          onClose={() => setDriftPlan(null)}
          onConfirm={async (op) => {
            const slug = op.targetSlug;
            setDriftPlan(null);
            await handleApproveDriftPlan(op, slug);
          }}
        />
      </div>
    );
  }

  // =========================================================================
  // SUB-VIEW 2: APP OPERATION PROGRESS / RESULT / RECOVERY (`?app=<slug>&op=<opId>`)
  // =========================================================================
  if (appParam && (subParam === 'preparing' || opParam)) {
    const appName = productNameBySlug[appParam] || getProductDisplayName(appParam, 'app');
    const opRecord = opParam ? getOperationRecord(opParam) : null;
    const opSnap = opParam
      ? snapshotsByOpId[opParam] ??
        (appRecoveries[appParam]?.subject?.opId === opParam ? appRecoveries[appParam] : null) ??
        (globalRecovery?.subject?.opId === opParam ? globalRecovery : null)
      : appRecoveries[appParam] ?? null;
    const installed = installedApps.find((a) => a.slug === appParam) ?? null;

    if (recoveryForbidden) {
      return (
        <div className="max-w-3xl mx-auto px-6 py-6 space-y-5" data-testid="app-store-operation-forbidden">
          <button
            type="button"
            onClick={openGrid}
            className="inline-flex items-center gap-1.5 text-[13px] text-[var(--ws-ink)] hover:underline"
          >
            <ArrowLeft className="w-[15px] h-[15px]" />
            <span>{t('lifecycle.apps.storeTitle', 'App Store')}</span>
          </button>
          <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 space-y-2">
            <h1 className="text-[18px] font-semibold text-[var(--ws-ink)]">{appName}</h1>
            {installed && (
              <p className="text-[13.5px] text-[var(--ws-muted)]">
                {lang === 'vi' ? 'Phiên bản hiện tại' : 'Current version'}: {installed.observedVersion || installed.version}
              </p>
            )}
            <p className="text-[14px] text-[var(--ws-ink)]">
              {lang === 'vi'
                ? 'Quản trị viên cần kiểm tra thao tác này.'
                : 'An administrator must check this operation.'}
            </p>
          </div>
        </div>
      );
    }

    if (subParam === 'preparing' && preparingApp) {
      return (
        <div
          className="max-w-3xl mx-auto px-6 py-6 space-y-5"
          data-testid="app-store-operation-page"
          data-lifecycle-view="preparing"
        >
          <div className="flex items-center gap-1.5 text-[13px] text-[var(--ws-muted)]">
            <button
              type="button"
              onClick={openGrid}
              className="inline-flex items-center gap-1.5 px-1.5 py-1 -ml-1.5 rounded-[7px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]"
            >
              <ArrowLeft className="w-[15px] h-[15px]" strokeWidth={UI_ICON_STROKE} />
              <span>{t('lifecycle.apps.storeTitle', 'App Store')}</span>
            </button>
            <span>/</span>
            <span>{appName}</span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="text-[18px] font-semibold text-[var(--ws-ink)]">
                {lang === 'vi' ? `Đang xử lý ${appName}` : `Updating ${appName}`}
              </h1>
              <p className="text-[14px] text-[var(--ws-muted)]">
                {preparingApp.fromVersion
                  ? `${preparingApp.fromVersion} → ${preparingApp.targetVersion}`
                  : preparingApp.targetVersion}
              </p>
            </div>
            <Badge variant="info" data-testid="app-op-badge">
              {lang === 'vi' ? 'Chuẩn bị' : 'Prepare'}
            </Badge>
          </div>

          <LifecycleStepProgress phase="preparing" lang={lang} />
        </div>
      );
    }

    if (!opSnap) {
      return (
        <div className="max-w-3xl mx-auto px-6 py-6 space-y-4" data-testid="app-store-operation-loading">
          <button
            type="button"
            onClick={openGrid}
            className="inline-flex items-center gap-1.5 text-[13px] text-[var(--ws-ink)] hover:underline"
          >
            <ArrowLeft className="w-[15px] h-[15px]" />
            <span>{t('lifecycle.apps.storeTitle', 'App Store')}</span>
          </button>
          <div className="flex items-center gap-2 text-[14px] text-[var(--ws-muted)]">
            <Loader2 className="w-[16px] h-[16px] animate-spin" />
            <span>{lang === 'vi' ? 'Đang đọc trạng thái thao tác...' : 'Loading operation status...'}</span>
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
      subjectDisplayName: appName,
    });
    const isFirstInstall = (opSnap.subject?.operationType ?? opRecord?.operationType) === 'install';
    const fromVer = isFirstInstall ? null : (opSnap.subject?.fromVersion ?? null);
    const toVer = opSnap.subject?.toVersion ?? opRecord?.targetVersion ?? '';
    const scopedError =
      lastActionError && (!lastActionError.opId || lastActionError.opId === opSnap.subject?.opId)
        ? lastActionError
        : null;
    const showVerifyAndActivate = Boolean(
      canManageApps && opRecord && opRecord.state === 'recovery_required'
    );

    const handleReviewAgain = async () => {
      if (unapprovedPlan) {
        const cancelRes = await cancelUnapprovedPlanForTarget(appParam);
        if (!cancelRes.ok) {
          setLocalActionError({
            detail: cancelRes.detail || cancelRes.error || t('lifecycle.progress.failed'),
            code: cancelRes.code ?? 'CANCEL_UNAPPROVED_PLAN_FAILED',
          });
          return;
        }
      }
      await Promise.all([checkForUpdates(), fetchCatalog(true)]);
      const nextOpType: 'install' | 'update' | 'reinstall' =
        opRecord?.operationType === 'install'
          ? 'install'
          : opRecord?.operationType === 'reinstall'
            ? 'reinstall'
            : 'update';
      openReviewPage(appParam, nextOpType);
    };

    return (
      <div
        className="max-w-3xl mx-auto px-6 py-6 space-y-5"
        data-testid="app-store-operation-page"
        data-lifecycle-view={view}
        data-op-id={effectiveOpId ?? ''}
      >
        <div className="flex items-center gap-1.5 text-[13px] text-[var(--ws-muted)]">
          <button
            type="button"
            onClick={openGrid}
            data-testid="app-store-breadcrumb-back"
            className="inline-flex items-center gap-1.5 px-1.5 py-1 -ml-1.5 rounded-[7px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]"
          >
            <ArrowLeft className="w-[15px] h-[15px]" strokeWidth={UI_ICON_STROKE} />
            <span>{t('lifecycle.apps.storeTitle', 'App Store')}</span>
          </button>
          <span>/</span>
          <span>{appName}</span>
        </div>

        {renderConnectionBanner()}

        {verifyFeedback && (
          <div
            role="status"
            data-testid="verify-and-activate-feedback"
            className={`rounded-[10px] border px-3.5 py-2.5 text-[13.5px] space-y-2 ${
              verifyFeedback.kind === 'error'
                ? 'border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] text-[var(--ws-danger)]'
                : 'border-[var(--ws-ok-border)] bg-[var(--ws-ok-bg)] text-[var(--ws-ok)]'
            }`}
          >
            <div>{verifyFeedback.text}</div>
            {verifyFeedback.detail && (
              <details className="text-[12.5px] text-[var(--ws-muted)]" data-testid="verify-and-activate-technical-details">
                <summary className="cursor-pointer select-none font-medium">
                  {lang === 'vi' ? 'Chi tiết kỹ thuật' : 'Technical details'}
                </summary>
                <div className="mt-1.5 font-mono text-[12px] text-[var(--ws-ink)] break-all">
                  {verifyFeedback.detail}
                </div>
              </details>
            )}
          </div>
        )}

        {unapprovedPlan && opSnap.subject ? (
          <div
            className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 space-y-4"
            data-testid="lifecycle-unapproved-plan"
            data-lifecycle-view="waiting"
          >
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={copy.variant} data-testid="app-op-badge">
                  {copy.badge[lang]}
                </Badge>
                <span className="text-[13px] text-[var(--ws-muted)]">
                  {appName} {fromVer ? `${fromVer} → ${toVer}` : toVer}
                </span>
              </div>
              <h1 className="text-[16px] font-semibold text-[var(--ws-ink)]" data-testid="unapproved-plan-title">
                {copy.title[lang]}
              </h1>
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
            {canManageApps && (
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <Button
                  type="button"
                  variant="primary"
                  disabled={busy}
                  data-testid="lifecycle-review-again-btn"
                  onClick={() => void handleReviewAgain()}
                >
                  {lang === 'vi' ? 'Xem lại' : 'Review again'}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy}
                  data-testid="lifecycle-cancel-btn"
                  onClick={() => void handlePanelAction('cancel', opSnap, appParam)}
                >
                  {lang === 'vi' ? 'Hủy' : 'Cancel'}
                </Button>
              </div>
            )}
          </div>
        ) : dispatchRefused && opSnap.subject ? (
          <div
            className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 space-y-4"
            data-testid="lifecycle-dispatch-refused"
            data-lifecycle-view="waiting"
          >
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={copy.variant} data-testid="app-op-badge">
                  {copy.badge[lang]}
                </Badge>
                <span className="text-[13px] text-[var(--ws-muted)]">
                  {appName} {fromVer ? `${fromVer} → ${toVer}` : toVer}
                </span>
              </div>
              <h1 className="text-[16px] font-semibold text-[var(--ws-ink)]" data-testid="dispatch-refused-title">
                {copy.title[lang]}
              </h1>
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
            {canManageApps && (
              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <Button
                  type="button"
                  variant="primary"
                  disabled={busy}
                  data-testid="lifecycle-redispatch-btn"
                  onClick={() => void redispatchOperation(opSnap.subject!.opId, 'app')}
                >
                  {lang === 'vi' ? 'Gửi lại' : 'Send again'}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy}
                  data-testid="lifecycle-cancel-btn"
                  onClick={() => void handlePanelAction('cancel', opSnap, appParam)}
                >
                  {lang === 'vi' ? 'Hủy' : 'Cancel'}
                </Button>
              </div>
            )}
          </div>
        ) : isRecoveryPanelView(view) || view === 'idle' ? (
          <RecoveryStatusPanel
            snapshot={opSnap}
            lang={lang}
            busy={busy}
            readOnly={!canManageApps}
            subjectDisplayName={appName}
            pollingNotice={
              pollingSlowed
                ? lang === 'vi'
                  ? 'Đang tự động kiểm tra mỗi 15 giây.'
                  : 'Checking every 15 seconds.'
                : null
            }
            statusMessage={scopedError?.message ?? null}
            technicalError={
              scopedError
                ? { code: scopedError.code, detail: scopedError.detail }
                : localActionError
                  ? { code: localActionError.code ?? null, detail: localActionError.detail }
                  : null
            }
            onAction={(action, snap) => handlePanelAction(action, snap, appParam)}
            onCheckAgain={
              canManageApps
                ? () =>
                    opSnap.subject?.opId
                      ? handlePanelAction('check_again', opSnap, appParam)
                      : void refreshNow()
                : undefined
            }
            secondaryAction={
              showVerifyAndActivate && opRecord
                ? {
                    label: lang === 'vi' ? 'Xác minh và kích hoạt' : 'Verify and activate',
                    testId: 'verify-and-activate-btn',
                    variant: 'secondary',
                    onClick: () => handleReconcileReadiness(opRecord),
                  }
                : null
            }
          />
        ) : (
          <div className="space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h1 className="text-[18px] font-semibold text-[var(--ws-ink)]" data-testid="app-op-title">
                  {view === 'succeeded'
                    ? opRecord?.operationType === 'install'
                      ? lang === 'vi'
                        ? `Đã cài đặt ${appName}`
                        : `${appName} was installed`
                      : lang === 'vi'
                        ? `Đã cập nhật ${appName}`
                        : `${appName} was updated`
                    : opRecord?.operationType === 'install'
                      ? lang === 'vi'
                        ? `Đang cài đặt ${appName}`
                        : `Installing ${appName}`
                      : lang === 'vi'
                        ? `Đang cập nhật ${appName}`
                        : `Updating ${appName}`}
                </h1>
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
              <Badge variant={copy.variant} data-testid="app-op-badge">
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

            {view === 'waiting' && canManageApps && (
              <div className="flex items-center gap-2.5">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy}
                  data-testid="lifecycle-cancel-btn"
                  onClick={() => void handlePanelAction('cancel', opSnap, appParam)}
                >
                  {lang === 'vi' ? 'Hủy' : 'Cancel'}
                </Button>
              </div>
            )}

            {view === 'succeeded' && (
              <div className="flex items-center justify-end gap-2.5">
                <Button type="button" variant="primary" onClick={openGrid} data-testid="app-op-done-btn">
                  {lang === 'vi' ? 'Xong' : 'Done'}
                </Button>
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
                </dl>
              )}
            </details>
          </div>
        )}
      </div>
    );
  }

  // =========================================================================
  // MAIN VIEW: APP STORE GRID (`/apps/store`)
  // =========================================================================
  const filterTabs: Array<{ id: AppStoreFilter; label: string; count: number }> = [
    { id: 'all', label: t('lifecycle.apps.filters.all', 'All Apps'), count: counts.all },
    { id: 'installed', label: t('lifecycle.apps.filters.installed', 'Installed'), count: counts.installed },
    { id: 'updates', label: t('lifecycle.apps.filters.updates', 'Updates Available'), count: counts.updates },
  ];

  const detailApp: UnifiedAppItem | null =
    appParam && !subParam && !opParam ? unifiedApps.find((a) => a.slug === appParam) ?? null : null;
  const detailAppOps = detailApp ? appOperations.filter((op) => op.targetSlug === detailApp.slug) : [];
  const detailSnap = detailApp ? appRecoveries[detailApp.slug] ?? null : null;
  const detailOpId = detailSnap?.subject?.opId ?? detailApp?.latestOp?.opId ?? null;
  const detailUnapproved = detailSnap?.view === 'waiting' && isOperationUnapprovedPlan(detailOpId);
  const detailDispatchRefused = !detailUnapproved && detailSnap?.view === 'waiting' && isOperationDispatchRefused(detailOpId);
  const detailDispatchAccepted = !detailUnapproved && isOperationDispatchAccepted(detailOpId);

  return (
    <div className="max-w-6xl mx-auto px-6 py-6 space-y-5" data-testid="app-store-page">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-[-0.015em] text-[var(--ws-ink)]">
            {t('lifecycle.apps.storeTitle', 'App Store')}
          </h1>
          <p className="text-[14px] text-[var(--ws-muted)] mt-0.5">
            {t('lifecycle.apps.storeSubtitle', 'Discover, install and manage applications for WebbiOS.')}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="min-h-[42px] min-[761px]:min-h-[28px]"
            data-testid="app-store-history-btn"
            onClick={() => setHistoryOpen(true)}
          >
            <Clock className="w-[14px] h-[14px]" strokeWidth={UI_ICON_STROKE} />
            <span>{t('lifecycle.apps.actions.history', 'History')}</span>
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="min-h-[42px] min-w-[42px] min-[761px]:min-h-[28px] min-[761px]:min-w-[28px]"
            disabled={catalogLoading}
            data-testid="app-store-refresh-btn"
            aria-label={t('common.refresh', 'Refresh')}
            onClick={() => {
              void fetchCatalog(false);
              void fetchAccessibleAppMenus();
              void refreshNow();
              void checkForUpdates();
            }}
          >
            <RefreshCw className={`w-[14px] h-[14px] ${catalogLoading ? 'animate-spin' : ''}`} strokeWidth={UI_ICON_STROKE} />
          </Button>
        </div>
      </div>

      {!canManageApps && (
        <div
          data-testid="app-store-readonly-notice"
          className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-fill)] px-3.5 py-2.5 text-[13px] text-[var(--ws-muted)]"
        >
          {lang === 'vi'
            ? 'Bạn đang ở chế độ chỉ xem. Quản trị viên có quyền quản lý ứng dụng mới có thể cài đặt, cập nhật hoặc thay đổi ứng dụng.'
            : 'Read-only view. An administrator with app management permission can install, update, or modify applications.'}
        </div>
      )}

      {renderConnectionBanner()}

      {executorUpgradeActive && (
        <div
          role="status"
          data-testid="app-store-executor-preparing-banner"
          className="rounded-[10px] border border-[var(--ws-brand-border)] bg-[var(--ws-tint)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-ink)] flex items-center gap-2.5"
        >
          <Loader2 className="w-[16px] h-[16px] animate-spin text-[var(--ws-brand)] flex-none" />
          <span>{lang === 'vi' ? 'Đang chuẩn bị hệ thống cập nhật' : 'Preparing the update system'}</span>
        </div>
      )}

      {toggleNotice && (
        <div
          role="status"
          data-testid="app-store-toggle-notice"
          className={`rounded-[10px] border px-3.5 py-2.5 text-[13.5px] ${
            toggleNotice.kind === 'error'
              ? 'border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] text-[var(--ws-danger)]'
              : 'border-[var(--ws-line)] bg-[var(--ws-fill)] text-[var(--ws-ink)]'
          }`}
        >
          {toggleNotice.text}
        </div>
      )}

      {catalogError && (
        <div
          role="alert"
          className="rounded-[10px] border border-[var(--ws-warn-border)] bg-[var(--ws-warn-bg)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-warn)]"
        >
          {catalogError}
        </div>
      )}

      {/* Filters & Search */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label={lang === 'vi' ? 'Bộ lọc ứng dụng' : 'App filters'}
          className="inline-flex items-center gap-1 rounded-[10px] bg-[var(--ws-fill)] p-1"
        >
          {filterTabs.map((tab) => {
            const active = activeFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`app-store-filter-${tab.id}`}
                onClick={() => selectFilter(tab.id)}
                className={`px-3 py-1.5 rounded-[7px] text-[13px] font-medium transition-colors ${
                  active
                    ? 'bg-[var(--ws-surface)] text-[var(--ws-ink)] shadow-sm'
                    : 'text-[var(--ws-muted)] hover:text-[var(--ws-ink)]'
                }`}
              >
                {tab.label} ({tab.count})
              </button>
            );
          })}
        </div>

        <div className="w-full sm:w-[260px]">
          <SearchInput
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('lifecycle.apps.searchPlaceholder', 'Search applications...')}
            aria-label={t('lifecycle.apps.searchPlaceholder', 'Search applications...')}
          />
        </div>
      </div>

      {/* App Cards Grid */}
      {catalogLoading && !initialized ? (
        <div className="flex items-center gap-2 py-8 text-[14px] text-[var(--ws-muted)]">
          <Loader2 className="w-[16px] h-[16px] animate-spin" />
          <span>{lang === 'vi' ? 'Đang tải Kho ứng dụng...' : 'Loading App Store...'}</span>
        </div>
      ) : visibleApps.length === 0 ? (
        <div className="rounded-[13px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-8 text-center text-[14px] text-[var(--ws-muted)]">
          {lang === 'vi' ? 'Không tìm thấy ứng dụng phù hợp.' : 'No matching applications found.'}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4" data-testid="app-store-grid">
          {visibleApps.map((item) => {
            const snap = appRecoveries[item.slug] ?? null;
            const opId = snap?.subject?.opId ?? item.latestOp?.opId ?? null;
            const unapproved = snap?.view === 'waiting' && isOperationUnapprovedPlan(opId);
            const refused = !unapproved && snap?.view === 'waiting' && isOperationDispatchRefused(opId);
            return (
              <AppStoreCard
                key={item.slug}
                item={item}
                snapshot={snap}
                lang={lang}
                busy={busy}
                canManageApps={canManageApps}
                recoveryForbidden={recoveryForbidden}
                unapprovedPlan={unapproved}
                dispatchRefused={refused}
                blockedReason={blockedReasonForSlug(item.slug)}
                openAppPath={menusReady ? appEntryPathBySlug[item.slug] ?? null : null}
                menusReady={menusReady}
                isOwner={user?.role === 'owner'}
                onOpenApp={(path) => navigate(path)}
                onOpenAiSettings={() => navigate('/settings/ai', { state: { backgroundLocation: location } })}
                onOpenDetails={openDetailModal}
                onOpenOperation={openOperationPage}
                onInstall={(it) => openReviewPage(it.slug, 'install')}
                onUpdate={(it) => openReviewPage(it.slug, 'update')}
                onReinstall={(it) => openReviewPage(it.slug, 'reinstall')}
                onEnable={(it) => void handleAppLifecycleToggle(it.slug, it.name, 'enable')}
                onDisable={(it) => {
                  const rec = installedApps.find((a) => a.slug === it.slug);
                  setConfirmToggleAction({
                    slug: it.slug,
                    name: it.name,
                    action: 'disable',
                    activeResourcesCount: rec?.activeResourcesCount,
                    retainedResourcesCount: rec?.retainedResourcesCount,
                  });
                }}
                onUninstall={(it) => {
                  const rec = installedApps.find((a) => a.slug === it.slug);
                  setConfirmToggleAction({
                    slug: it.slug,
                    name: it.name,
                    action: 'uninstall',
                    activeResourcesCount: rec?.activeResourcesCount,
                    retainedResourcesCount: rec?.retainedResourcesCount,
                  });
                }}
              />
            );
          })}
        </div>
      )}

      {/* App Detail Modal (`?app=<slug>`) */}
      <AppDetailModal
        open={Boolean(detailApp)}
        onClose={openGrid}
        lang={lang}
        slug={detailApp?.slug ?? ''}
        name={detailApp?.name ?? ''}
        publisher={detailApp?.publisher}
        developerName={detailApp?.developerName}
        icon={detailApp?.icon}
        iconBgColor={detailApp?.iconBgColor}
        description={detailApp?.displayDescription}
        version={detailApp?.displayVersion ?? 'unknown'}
        updateVersion={detailApp?.updateVersion}
        installedVersion={detailApp?.installedVersion}
        installedStatus={detailApp?.installedRecord?.status ?? null}
        installedRecord={detailApp?.installedRecord ?? null}
        materialPreview={detailApp?.materialPreview}
        executorPrerequisite={detailApp?.executorPrerequisite}
        snapshot={detailSnap}
        snapshotsByOpId={snapshotsByOpId}
        latestOp={detailApp?.latestOp ?? null}
        appOperations={detailAppOps}
        recoveryForbidden={recoveryForbidden}
        canManageApps={canManageApps}
        unapprovedPlan={detailUnapproved}
        dispatchRefused={detailDispatchRefused}
        dispatchAccepted={detailDispatchAccepted}
        lifecycleActionBusy={busy}
        lastActionError={lastActionError}
        primaryActionLabel={
          detailApp &&
          !(detailSnap && (isOpenLifecycleView(detailSnap.view) || isProblemLifecycleView(detailSnap.view)))
            ? detailApp.updateAvailable
              ? lang === 'vi'
                ? 'Xem và cập nhật'
                : 'Review and update'
              : detailApp.installedState === 'not_installed'
                ? lang === 'vi'
                  ? 'Xem và cài đặt'
                  : 'Review and install'
                : detailApp.installedState === 'uninstalled'
                  ? lang === 'vi'
                    ? 'Cài lại'
                    : 'Reinstall'
                  : null
            : null
        }
        primaryActionDisabled={
          !detailApp ||
          !canManageApps ||
          Boolean(blockedReasonForSlug(detailApp.slug)) ||
          !detailApp.materialActionable
        }
        onPrimaryAction={
          detailApp
            ? () =>
                openReviewPage(
                  detailApp.slug,
                  detailApp.updateAvailable
                    ? 'update'
                    : detailApp.installedState === 'uninstalled'
                      ? 'reinstall'
                      : 'install'
                )
            : undefined
        }
        onEnable={
          detailApp && canManageApps
            ? () => void handleAppLifecycleToggle(detailApp.slug, detailApp.name, 'enable')
            : undefined
        }
        onDisable={
          detailApp && canManageApps
            ? () =>
                setConfirmToggleAction({
                  slug: detailApp.slug,
                  name: detailApp.name,
                  action: 'disable',
                  activeResourcesCount: detailApp.installedRecord?.activeResourcesCount,
                  retainedResourcesCount: detailApp.installedRecord?.retainedResourcesCount,
                })
            : undefined
        }
        onUninstall={
          detailApp && canManageApps
            ? () =>
                setConfirmToggleAction({
                  slug: detailApp.slug,
                  name: detailApp.name,
                  action: 'uninstall',
                  activeResourcesCount: detailApp.installedRecord?.activeResourcesCount,
                  retainedResourcesCount: detailApp.installedRecord?.retainedResourcesCount,
                })
            : undefined
        }
        onReinstall={
          detailApp && canManageApps ? () => openReviewPage(detailApp.slug, 'reinstall') : undefined
        }
        onRecoveryAction={
          detailApp ? (action, snap) => handlePanelAction(action, snap, detailApp.slug) : undefined
        }
        onRedispatch={(opId) => void redispatchOperation(opId, 'app')}
        onReconcileReadiness={handleReconcileReadiness}
        onOpenOperation={detailApp ? (opId) => openOperationPage(detailApp.slug, opId) : undefined}
        onOpenReviewAgain={
          detailApp
            ? () => {
                void (async () => {
                  if (detailUnapproved) {
                    const cancelRes = await cancelUnapprovedPlanForTarget(detailApp.slug);
                    if (!cancelRes.ok) return;
                  }
                  openReviewPage(
                    detailApp.slug,
                    detailApp.latestOp?.operationType === 'install' ? 'install' : 'update'
                  );
                })();
              }
            : undefined
        }
      />

      {/* History Dialog */}
      <Dialog
        isOpen={historyOpen}
        onClose={() => setHistoryOpen(false)}
        maxWidth="lg"
        title={lang === 'vi' ? 'Lịch sử thao tác ứng dụng' : 'Application History'}
        closeLabel={t('common.close', 'Close')}
      >
        {appOperations.length === 0 ? (
          <p className="text-[14px] text-[var(--ws-muted)] py-4">
            {lang === 'vi' ? 'Chưa có lịch sử thao tác ứng dụng.' : 'No application history yet.'}
          </p>
        ) : (
          <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] overflow-x-auto">
            <table className="w-full text-left border-collapse text-[13.5px]">
              <thead>
                <tr className="border-b border-[var(--ws-line)] text-[12px] font-medium text-[var(--ws-muted)]">
                  <th className="py-2.5 px-3.5">{lang === 'vi' ? 'Ứng dụng' : 'Application'}</th>
                  <th className="py-2.5 px-3.5">{lang === 'vi' ? 'Phiên bản' : 'Version'}</th>
                  <th className="py-2.5 px-3.5">{lang === 'vi' ? 'Kết quả' : 'Result'}</th>
                  <th className="py-2.5 px-3.5 text-right">{lang === 'vi' ? 'Thời gian' : 'Time'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--ws-line-soft)]">
                {appOperations.slice(0, 25).map((op) => {
                  const resInfo = historyBadgeForAppOp(op, snapshotsByOpId[op.opId], lang);
                  const displayName =
                    productNameBySlug[op.targetSlug] || getProductDisplayName(op.targetSlug, 'app');
                  return (
                    <tr
                      key={op.opId}
                      className="hover:bg-[var(--ws-hover)] cursor-pointer transition-colors"
                      onClick={() => {
                        setHistoryOpen(false);
                        openOperationPage(op.targetSlug, op.opId);
                      }}
                    >
                      <td className="py-2.5 px-3.5 font-medium text-[var(--ws-ink)]">{displayName}</td>
                      <td className="py-2.5 px-3.5 text-[var(--ws-muted)]">{op.targetVersion || '—'}</td>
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
      </Dialog>

      {/* Section 6.6: Disable / Remove Confirmation Dialog (states data outcome using only server-returned info) */}
      <ConfirmDialog
        isOpen={Boolean(confirmToggleAction)}
        onClose={() => setConfirmToggleAction(null)}
        onConfirm={() => {
          const act = confirmToggleAction;
          setConfirmToggleAction(null);
          if (act) void handleAppLifecycleToggle(act.slug, act.name, act.action);
        }}
        title={
          confirmToggleAction?.action === 'uninstall'
            ? lang === 'vi'
              ? `Gỡ bỏ ${confirmToggleAction.name}?`
              : `Remove ${confirmToggleAction.name}?`
            : lang === 'vi'
              ? `Tắt ${confirmToggleAction?.name ?? ''}?`
              : `Turn off ${confirmToggleAction?.name ?? ''}?`
        }
        description={(() => {
          if (!confirmToggleAction) return '';
          const activeRes = confirmToggleAction.activeResourcesCount;
          if (confirmToggleAction.action === 'uninstall') {
            const resNote =
              typeof activeRes === 'number' && activeRes > 0
                ? lang === 'vi'
                  ? ` Máy chủ ghi nhận ứng dụng hiện có ${activeRes} tài nguyên đang hoạt động; máy chủ sẽ báo kết quả giữ dữ liệu sau khi gỡ.`
                  : ` The server currently lists ${activeRes} active resource(s) for this App; the server will confirm whether data is retained when removal completes.`
                : lang === 'vi'
                  ? ' Ứng dụng sẽ bị gỡ khỏi danh sách hoạt động và menu. Máy chủ quyết định và báo lại việc giữ dữ liệu sau khi gỡ.'
                  : ' The App will be removed from active apps and menus. The server decides and reports data retention when removal completes.';
            return `${
              lang === 'vi'
                ? `Người dùng sẽ không thể mở ${confirmToggleAction.name} sau khi gỡ.`
                : `Users will no longer be able to open ${confirmToggleAction.name} after removal.`
            }${resNote}`;
          }
          return lang === 'vi'
            ? `${confirmToggleAction.name} sẽ bị tạm tắt và ẩn khỏi menu ngay lập tức. Bạn có thể bật lại bất cứ lúc nào.`
            : `${confirmToggleAction.name} will be turned off and hidden from menus immediately. You can turn it back on at any time.`;
        })()}
        confirmText={
          confirmToggleAction?.action === 'uninstall'
            ? lang === 'vi'
              ? 'Gỡ bỏ'
              : 'Remove'
            : lang === 'vi'
              ? 'Tắt ứng dụng'
              : 'Turn off'
        }
        cancelText={lang === 'vi' ? 'Hủy' : 'Cancel'}
        variant="danger"
      />

      {/* Plan Drift Review Modal */}
      <PlanReviewModal
        plan={driftPlan?.plan ?? null}
        displayName={driftPlan?.name ?? ''}
        scopeKind="app"
        loading={busy}
        onClose={() => setDriftPlan(null)}
        onConfirm={async (op) => {
          const slug = op.targetSlug;
          setDriftPlan(null);
          await handleApproveDriftPlan(op, slug);
        }}
      />
    </div>
  );
}
