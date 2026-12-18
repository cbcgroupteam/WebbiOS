import {
  AlertTriangle,
  Box,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Database,
  Play,
  RefreshCw,
  Search,
  Square,
  Store,
  Trash2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useState, useEffect, useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { webbios } from '../../api';
import { sanitizeSafeExternalUrl } from '../../utils/security';
import { PageHeader, Badge, Button, ModalConfirm } from '@webbios/ui';
import {
  executeAppPlanFlow,
  isMaterialPreviewActionable,
  isOperationActivelyPolling,
  resolveAuthorizedDiscoveryChannel,
  type ClientLifecycleStage,
  type LifecycleOperationRecord,
  type SanitizedMaterialSummary,
} from '../../utils/lifecycle-policy';
import { ReleaseNotesCard } from '../../components/lifecycle/ReleaseNotesCard';
import { OperationProgressBanner } from '../../components/lifecycle/OperationProgressBanner';
import { OperationHistoryList } from '../../components/lifecycle/OperationHistoryList';
import { PlanReviewModal } from '../../components/lifecycle/PlanReviewModal';
import { MaterialEffectsSummary } from '../../components/lifecycle/MaterialEffectsSummary';
import { AppDetailModal } from '../../components/lifecycle/AppDetailModal';

interface InstalledRegistryApp {
  id: string;
  slug: string;
  name: string;
  publisher: string;
  desiredVersion: string;
  observedVersion: string | null;
  inSync: boolean;
  status: 'installed_inactive' | 'active' | 'disabled' | 'uninstalled' | 'recovery_required';
  revocationEpoch: number;
  originHost: string | null;
  hostStatus: string | null;
  activeResourcesCount: number;
  retainedResourcesCount: number;
  lastReadinessAt: string | null;
}

interface AppCandidateInfo {
  slug: string;
  candidateVersion: string;
  channel: 'dev' | 'preview';
  bundleSha256?: string | null;
  materialPreview?: SanitizedMaterialSummary | null;
}

type PendingConfirmation =
  | { kind: 'disable'; app: InstalledRegistryApp }
  | { kind: 'uninstall'; app: InstalledRegistryApp }
  | { kind: 'reinstall'; app: InstalledRegistryApp; info: AppCandidateInfo };

const MAX_POLL_TICKS = 60;
const POLL_INTERVAL_MS = 3500;

const AppsPage = () => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const channelResolution = resolveAuthorizedDiscoveryChannel();
  const authorizedChannel = channelResolution.ok ? channelResolution.channel : 'preview';

  const [installedApps, setInstalledApps] = useState<InstalledRegistryApp[]>([]);
  const [updateMap, setUpdateMap] = useState<Record<string, AppCandidateInfo>>({});
  const [reinstallMap, setReinstallMap] = useState<Record<string, AppCandidateInfo>>({});
  const [operations, setOperations] = useState<LifecycleOperationRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [clientStage, setClientStage] = useState<ClientLifecycleStage>('idle');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusNotice, setStatusNotice] = useState<{ type: 'info' | 'error'; text: string } | null>(null);
  const [expandedDiagnostics, setExpandedDiagnostics] = useState<Record<string, boolean>>({});
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirmation | null>(null);
  const [reviewingAppPlan, setReviewingAppPlan] = useState<{
    displayName: string;
    plan: LifecycleOperationRecord;
  } | null>(null);
  const [detailAppSlug, setDetailAppSlug] = useState<string | null>(null);
  const [pollingExhausted, setPollingExhausted] = useState(false);

  const loadAuxiliaryLifecycle = useCallback(async () => {
    const [opsRes, checkRes] = await Promise.all([
      webbios.client.get('/apps/operations').catch(() => null),
      webbios.client
        .get(`/apps/check-updates?channel=${encodeURIComponent(authorizedChannel)}&includeUninstalled=true`)
        .catch(() => null),
    ]);
    if (opsRes?.success && Array.isArray(opsRes.data)) {
      setOperations(opsRes.data as LifecycleOperationRecord[]);
    }
    if (checkRes?.success) {
      const nextUpdates: Record<string, AppCandidateInfo> = {};
      if (Array.isArray(checkRes.data)) {
        for (const item of checkRes.data as AppCandidateInfo[]) {
          if (item?.slug && item?.candidateVersion) nextUpdates[item.slug] = item;
        }
      }
      const nextReinstalls: Record<string, AppCandidateInfo> = {};
      if (Array.isArray(checkRes.reinstallCandidates)) {
        for (const item of checkRes.reinstallCandidates as AppCandidateInfo[]) {
          if (item?.slug && item?.candidateVersion) nextReinstalls[item.slug] = item;
        }
      }
      setUpdateMap(nextUpdates);
      setReinstallMap(nextReinstalls);
    }
  }, [authorizedChannel]);

  const fetchApps = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const json = (await webbios.client.get('/apps')) as {
        success?: boolean;
        data?: InstalledRegistryApp[];
        error?: string;
      };
      if (json?.success && Array.isArray(json.data)) {
        setInstalledApps(json.data);
      } else if (!silent) {
        setStatusNotice({
          type: 'error',
          text: json?.error || t('apps.installed.loadFailed', 'Failed to load installed applications.'),
        });
      }
      await loadAuxiliaryLifecycle();
    } catch (err: unknown) {
      if (!silent) {
        setStatusNotice({
          type: 'error',
          text: err instanceof Error ? err.message : t('apps.installed.loadFailed', 'Failed to load installed applications.'),
        });
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [t, loadAuxiliaryLifecycle]);

  useEffect(() => {
    void fetchApps(false);
  }, [fetchApps]);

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
      void fetchApps(true);
      if (ticks >= MAX_POLL_TICKS) {
        window.clearInterval(timer);
        setPollingExhausted(true);
      }
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hasActiveOp, fetchApps]);

  const productNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const app of installedApps) map[app.slug] = app.name;
    return map;
  }, [installedApps]);

  const approveAppOperation = async (opId: string, expectedPlanHash: string, appName: string, targetVersion: string | null) => {
    setClientStage('approving');
    const res = (await webbios.client.post(`/apps/plans/${encodeURIComponent(opId)}/approve`, {
      expectedPlanHash,
    })) as { success?: boolean; dispatch?: { accepted?: boolean; note?: string | null }; error?: string; error_code?: string };
    if (res?.success) {
      setStatusNotice({
        type: res.dispatch?.accepted === false ? 'error' : 'info',
        text:
          res.dispatch?.accepted === false
            ? t('lifecycle.updates.redispatchPending')
            : t('lifecycle.apps.notices.operationQueued', { name: appName, version: targetVersion ?? '' }),
      });
      await loadAuxiliaryLifecycle();
    } else {
      setStatusNotice({
        type: 'error',
        text: `${res?.error_code ? `${res.error_code}: ` : ''}${res?.error || t('lifecycle.progress.failed')}`,
      });
    }
  };

  const handleOneClickAppPlan = async (
    app: InstalledRegistryApp,
    operationType: 'update' | 'reinstall',
    info: AppCandidateInfo
  ) => {
    setBusySlug(app.slug);
    setClientStage('creating_plan');
    setStatusNotice(null);
    try {
      const flow = await executeAppPlanFlow({
        reviewed: {
          slug: app.slug,
          operationType,
          targetVersion: info.candidateVersion,
          bundleSha256: info.materialPreview?.targetDigest ?? info.bundleSha256 ?? null,
          materialPreview: info.materialPreview ?? null,
        },
        channel: info.channel,
        createPlan: async () =>
          (await webbios.client.post('/apps/plans/from-catalog', {
            operationType,
            slug: app.slug,
            channel: info.channel,
            targetVersion: info.candidateVersion,
          })) as { success?: boolean; data?: LifecycleOperationRecord; error?: string; error_code?: string },
        approvePlan: async (opId, expectedPlanHash) => {
          setClientStage('approving');
          return (await webbios.client.post(`/apps/plans/${encodeURIComponent(opId)}/approve`, {
            expectedPlanHash,
          })) as { success?: boolean; dispatch?: { accepted?: boolean; note?: string | null }; error?: string; error_code?: string };
        },
      });

      if (flow.status === 'queued') {
        setStatusNotice({
          type: 'info',
          text: t('lifecycle.apps.notices.operationQueued', { name: app.name, version: info.candidateVersion }),
        });
        await loadAuxiliaryLifecycle();
      } else if (flow.status === 'dispatch_pending') {
        setStatusNotice({ type: 'error', text: t('lifecycle.updates.redispatchPending') });
        await loadAuxiliaryLifecycle();
      } else if (flow.status === 'requires_explicit_review' && flow.plan) {
        setReviewingAppPlan({ displayName: app.name, plan: flow.plan });
        await loadAuxiliaryLifecycle();
      } else {
        setStatusNotice({
          type: 'error',
          text: `${flow.reason ? `${flow.reason}: ` : ''}${flow.message || t('lifecycle.progress.failed')}`,
        });
      }
    } catch (err: unknown) {
      setStatusNotice({ type: 'error', text: err instanceof Error ? err.message : t('lifecycle.progress.failed') });
    } finally {
      setBusySlug(null);
      setClientStage('idle');
    }
  };

  const handleRequestApprovePendingOp = (op: LifecycleOperationRecord) => {
    setReviewingAppPlan({
      displayName: productNames[op.targetSlug] || op.targetSlug,
      plan: op,
    });
  };

  const handleConfirmApprovePendingOp = async (op: LifecycleOperationRecord) => {
    setReviewingAppPlan(null);
    setBusySlug(op.targetSlug);
    setStatusNotice(null);
    try {
      await approveAppOperation(op.opId, op.planHash, productNames[op.targetSlug] || op.targetSlug, op.targetVersion);
    } catch (err: unknown) {
      setStatusNotice({ type: 'error', text: err instanceof Error ? err.message : t('lifecycle.progress.failed') });
    } finally {
      setBusySlug(null);
      setClientStage('idle');
    }
  };

  const handleRedispatchOp = async (op: LifecycleOperationRecord) => {
    setBusySlug(op.targetSlug);
    setStatusNotice(null);
    try {
      const res = (await webbios.client.post(`/apps/plans/${encodeURIComponent(op.opId)}/redispatch`, {})) as {
        success?: boolean;
        dispatch?: { accepted?: boolean; note?: string | null };
        error?: string;
        error_code?: string;
      };
      if (res?.success) {
        setStatusNotice({
          type: res.dispatch?.accepted ? 'info' : 'error',
          text: res.dispatch?.accepted
            ? t('lifecycle.updates.redispatchSent')
            : t('lifecycle.updates.redispatchPending'),
        });
        await loadAuxiliaryLifecycle();
      } else {
        setStatusNotice({
          type: 'error',
          text: `${res?.error_code ? `${res.error_code}: ` : ''}${res?.error || t('lifecycle.progress.failed')}`,
        });
      }
    } catch (err: unknown) {
      setStatusNotice({ type: 'error', text: err instanceof Error ? err.message : t('lifecycle.progress.failed') });
    } finally {
      setBusySlug(null);
    }
  };

  const handleCancelUnclaimedOp = async (op: LifecycleOperationRecord) => {
    setBusySlug(op.targetSlug);
    setStatusNotice(null);
    try {
      const res = (await webbios.client.post(`/apps/plans/${encodeURIComponent(op.opId)}/cancel`, {})) as {
        success?: boolean;
        error?: string;
      };
      if (!res?.success && res?.error) {
        setStatusNotice({ type: 'error', text: res.error });
      }
      await fetchApps(true);
    } catch (err: unknown) {
      setStatusNotice({ type: 'error', text: err instanceof Error ? err.message : t('lifecycle.progress.failed') });
    } finally {
      setBusySlug(null);
    }
  };

  const handleReconcileReadinessOp = async (op: LifecycleOperationRecord) => {
    setBusySlug(op.targetSlug);
    setStatusNotice(null);
    try {
      const res = (await webbios.client.post(`/apps/operations/${encodeURIComponent(op.opId)}/reconcile-readiness`, {})) as {
        success?: boolean;
        message?: string;
        error?: string;
      };
      setStatusNotice({
        type: res?.success ? 'info' : 'error',
        text: res?.message || res?.error || t('lifecycle.recovery.verifyDispatched', 'Readiness verification completed.'),
      });
      await fetchApps(true);
    } catch (err: unknown) {
      setStatusNotice({ type: 'error', text: err instanceof Error ? err.message : t('lifecycle.progress.failed') });
    } finally {
      setBusySlug(null);
    }
  };

  const executeLifecycleToggle = async (app: InstalledRegistryApp, action: 'disable' | 'enable' | 'uninstall') => {
    setBusySlug(app.slug);
    setStatusNotice(null);
    try {
      const res = (
        action === 'uninstall'
          ? await webbios.client.delete(`/apps/${encodeURIComponent(app.slug)}`)
          : await webbios.client.post(`/apps/${encodeURIComponent(app.slug)}/${action}`, {})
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
        setStatusNotice({ type: 'info', text: t(noticeKey, { name: app.name }) });
        await fetchApps();
      } else {
        const depNote =
          Array.isArray(res?.dependents) && res.dependents.length > 0
            ? ` [${res.dependents.join(', ')}]`
            : '';
        setStatusNotice({
          type: 'error',
          text: `${res?.error_code ? `${res.error_code}: ` : ''}${res?.error || t('lifecycle.progress.failed')}${depNote}`,
        });
      }
    } catch (err: unknown) {
      setStatusNotice({ type: 'error', text: err instanceof Error ? err.message : t('lifecycle.progress.failed') });
    } finally {
      setBusySlug(null);
    }
  };

  const handleConfirmAction = async () => {
    if (!pendingConfirm) return;
    const current = pendingConfirm;
    setPendingConfirm(null);
    if (current.kind === 'reinstall') {
      if (!isMaterialPreviewActionable(current.info.materialPreview)) return;
      await handleOneClickAppPlan(current.app, 'reinstall', current.info);
    } else {
      await executeLifecycleToggle(current.app, current.kind);
    }
  };

  const filteredApps = installedApps.filter(
    (app) =>
      app.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      app.slug.toLowerCase().includes(searchQuery.toLowerCase())
  );

  const badgeForStatus = (status: InstalledRegistryApp['status']) => {
    if (status === 'active') return 'success' as const;
    if (status === 'recovery_required') return 'error' as const;
    if (status === 'disabled' || status === 'installed_inactive') return 'warning' as const;
    return 'default' as const;
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('lifecycle.apps.installedTitle')}
        guideDocId={t('apps.guideDocId')}
        description={t('lifecycle.apps.installedSubtitle')}
        actions={
          <div className="flex items-center gap-3">
            <div className="relative">
              <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
                <Search size={18} className="text-gray-400 dark:text-gray-500" />
              </div>
              <input
                type="text"
                className="block w-full pl-10 pr-3 py-2 border border-gray-300 dark:border-slate-700 rounded-lg focus:ring-blue-500 focus:border-blue-500 sm:text-sm bg-white dark:bg-slate-800 dark:text-slate-200 transition-colors"
                placeholder={t('lifecycle.apps.searchPlaceholder')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
            <Button type="button" variant="outline" onClick={() => void fetchApps()} disabled={loading}>
              <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
            </Button>
            <Button onClick={() => navigate('/apps/store')} className="flex items-center gap-2 whitespace-nowrap">
              <Store size={18} />
              {t('lifecycle.apps.storeTitle')}
            </Button>
          </div>
        }
      />

      {statusNotice && (
        <div
          role="alert"
          className={`rounded-lg border px-4 py-3 text-sm ${
            statusNotice.type === 'error'
              ? 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300'
              : 'border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-800 dark:bg-blue-950/30 dark:text-blue-300'
          }`}
        >
          {statusNotice.text}
        </div>
      )}

      {!loading && filteredApps.length === 0 ? (
        <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl p-10 text-center text-sm text-cf-gray-text dark:text-slate-400">
          {t('lifecycle.apps.emptyInstalled')}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {filteredApps.map((app) => {
            const isBusy = busySlug === app.slug;
            const latestOp = operations.find((op) => op.targetSlug === app.slug) ?? null;
            const updateInfo = updateMap[app.slug];
            const reinstallInfo = reinstallMap[app.slug];
            const currentVersion = app.observedVersion ?? app.desiredVersion;
            const diagOpen = Boolean(expandedDiagnostics[app.slug]);
            const showBanner =
              (isBusy && clientStage !== 'idle') ||
              (latestOp &&
                (isOperationActivelyPolling(latestOp) ||
                  latestOp.state === 'planned' ||
                  latestOp.state === 'approved' ||
                  latestOp.state === 'failed' ||
                  latestOp.state === 'recovery_required'));

            return (
              <div
                key={app.slug}
                className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl shadow-sm flex flex-col"
              >
                <div className="p-5 flex-1 space-y-3.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center space-x-3 min-w-0">
                      <div className="w-10 h-10 flex-shrink-0 bg-blue-50 dark:bg-slate-800 flex items-center justify-center rounded-lg border border-blue-100 dark:border-slate-700 text-blue-600 dark:text-blue-400">
                        <Box size={20} />
                      </div>
                      <div className="min-w-0">
                        <h3 className="text-base font-medium text-cf-text dark:text-slate-100 truncate">{app.name}</h3>
                        <p className="text-xs text-cf-gray-text dark:text-slate-400">
                          v{currentVersion}
                          {updateInfo && app.status !== 'uninstalled' ? (
                            <span className="ml-2 text-blue-600 dark:text-blue-400 font-medium">
                              • {t('lifecycle.apps.updateAvailableBadge', { version: updateInfo.candidateVersion })}
                            </span>
                          ) : null}
                        </p>
                      </div>
                    </div>

                    <Badge variant={badgeForStatus(app.status)} className="flex items-center gap-1 whitespace-nowrap">
                      {app.status === 'active' ? (
                        <CheckCircle2 size={12} />
                      ) : app.status === 'recovery_required' ? (
                        <AlertTriangle size={12} />
                      ) : (
                        <Square size={12} />
                      )}
                      {t(`lifecycle.apps.status.${app.status}`)}
                    </Badge>
                  </div>

                  {showBanner && (
                    <OperationProgressBanner
                      operation={latestOp}
                      clientStage={isBusy ? clientStage : 'idle'}
                      pollingExhausted={pollingExhausted}
                      onRefresh={() => void fetchApps(true)}
                      onApprovePending={(op) => handleRequestApprovePendingOp(op)}
                      onRetryDispatch={(op) => void handleRedispatchOp(op)}
                      onCancelPending={(op) => void handleCancelUnclaimedOp(op)}
                      onReconcileReadiness={(op) => void handleReconcileReadinessOp(op)}
                      actionBusy={isBusy}
                    />
                  )}

                  {updateInfo && app.status !== 'uninstalled' && (
                    <>
                      <MaterialEffectsSummary material={updateInfo.materialPreview} compact />
                      <ReleaseNotesCard productSlug={app.slug} version={updateInfo.candidateVersion} compact />
                    </>
                  )}

                  {reinstallInfo && app.status === 'uninstalled' && (
                    <>
                      <MaterialEffectsSummary material={reinstallInfo.materialPreview} compact />
                      <ReleaseNotesCard productSlug={app.slug} version={reinstallInfo.candidateVersion} compact />
                    </>
                  )}

                  <div>
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedDiagnostics((prev) => ({ ...prev, [app.slug]: !prev[app.slug] }))
                      }
                      className="inline-flex items-center gap-1 text-xs text-cf-gray-text hover:text-cf-text dark:text-slate-400 dark:hover:text-slate-200"
                    >
                      <span>{t('lifecycle.diagnostics.detailsToggle')}</span>
                      {diagOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                    </button>

                    {diagOpen && (
                      <dl className="mt-2 rounded-md border border-cf-border dark:border-slate-800 bg-gray-50 dark:bg-slate-950/50 p-2.5 text-xs space-y-1 font-mono text-cf-gray-text dark:text-slate-400">
                        <div>
                          slug: {app.slug} • publisher: {app.publisher}
                        </div>
                        <div>
                          desired: <span className="text-cf-text dark:text-slate-200">{app.desiredVersion}</span> | observed:{' '}
                          <span className="text-cf-text dark:text-slate-200">{app.observedVersion ?? 'none'}</span>
                        </div>
                        <div>
                          epoch: {app.revocationEpoch} • {app.inSync ? 'in-sync' : 'drift/pending'}
                        </div>
                        {app.originHost && (() => {
                          const safeHostUrl = sanitizeSafeExternalUrl(`https://${app.originHost}`);
                          return (
                            <div className="truncate" title={app.originHost}>
                              host:{' '}
                              {safeHostUrl ? (
                                <a
                                  href={safeHostUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="underline hover:text-cf-orange"
                                >
                                  {app.originHost}
                                </a>
                              ) : (
                                app.originHost
                              )}{' '}
                              ({app.hostStatus ?? 'unknown'})
                            </div>
                          );
                        })()}
                        <div className="flex items-center gap-1 pt-0.5">
                          <Database size={12} />
                          <span>
                            resources: {app.activeResourcesCount} active / {app.retainedResourcesCount} retained
                          </span>
                        </div>
                      </dl>
                    )}
                  </div>
                </div>

                <div className="border-t border-cf-border dark:border-slate-800 px-5 py-3 bg-background/50 dark:bg-slate-900/50 flex flex-wrap items-center justify-between gap-2 rounded-b-xl">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setDetailAppSlug(app.slug)}
                      className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline mr-1"
                    >
                      {t('common.details', 'Details')}
                    </button>
                    {app.status !== 'uninstalled' && updateInfo && (!latestOp || !isOperationActivelyPolling(latestOp)) && latestOp?.state !== 'planned' && (
                      <Button
                        type="button"
                        size="sm"
                        disabled={isBusy || !isMaterialPreviewActionable(updateInfo.materialPreview)}
                        onClick={() => void handleOneClickAppPlan(app, 'update', updateInfo)}
                      >
                        {isBusy
                          ? t('lifecycle.apps.actions.updating')
                          : t('lifecycle.apps.actions.updateShort', 'Update')}
                      </Button>
                    )}
                    {app.status === 'uninstalled' && reinstallInfo && (!latestOp || !isOperationActivelyPolling(latestOp)) && latestOp?.state !== 'planned' && (
                      <Button
                        type="button"
                        size="sm"
                        disabled={isBusy || !isMaterialPreviewActionable(reinstallInfo.materialPreview)}
                        onClick={() => setPendingConfirm({ kind: 'reinstall', app, info: reinstallInfo })}
                      >
                        {isBusy ? t('lifecycle.apps.actions.reinstalling') : t('lifecycle.apps.actions.reinstall')}
                      </Button>
                    )}
                    {app.status === 'active' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() => setPendingConfirm({ kind: 'disable', app })}
                      >
                        <Square size={13} className="mr-1.5" />
                        {t('lifecycle.apps.actions.disable')}
                      </Button>
                    )}
                    {app.status === 'disabled' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() => void executeLifecycleToggle(app, 'enable')}
                      >
                        <Play size={13} className="mr-1.5" />
                        {t('lifecycle.apps.actions.enable')}
                      </Button>
                    )}
                    {app.status !== 'uninstalled' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() => setPendingConfirm({ kind: 'uninstall', app })}
                      >
                        <Trash2 size={13} className="mr-1.5" />
                        {t('lifecycle.apps.actions.uninstall')}
                      </Button>
                    )}
                  </div>

                  {app.status === 'uninstalled' && (
                    <span className="text-[11px] text-cf-gray-text">{t('lifecycle.apps.dataRetained')}</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      <OperationHistoryList
        title={t('lifecycle.apps.journalTitle')}
        operations={operations}
        productNames={productNames}
        busyOpId={busySlug ? operations.find((op) => op.targetSlug === busySlug)?.opId ?? null : null}
        onApprove={(op) => handleRequestApprovePendingOp(op)}
        onRetryDispatch={(op) => void handleRedispatchOp(op)}
      />

      <ModalConfirm
        isOpen={Boolean(pendingConfirm)}
        onClose={() => setPendingConfirm(null)}
        onConfirm={() => void handleConfirmAction()}
        maxWidth={pendingConfirm?.kind === 'reinstall' ? 'md' : 'sm'}
        variant={
          pendingConfirm?.kind === 'uninstall'
            ? 'danger'
            : pendingConfirm?.kind === 'disable'
              ? 'warning'
              : 'info'
        }
        title={
          pendingConfirm?.kind === 'uninstall'
            ? t('lifecycle.apps.confirm.uninstallTitle', { name: pendingConfirm.app.name })
            : pendingConfirm?.kind === 'disable'
              ? t('lifecycle.apps.confirm.disableTitle', { name: pendingConfirm.app.name })
              : pendingConfirm?.kind === 'reinstall'
                ? t('lifecycle.apps.confirm.reinstallTitle', {
                    name: pendingConfirm.app.name,
                    version: pendingConfirm.info.candidateVersion,
                  })
                : ''
        }
        description={
          pendingConfirm?.kind === 'uninstall'
            ? t('lifecycle.apps.confirm.uninstallDesc')
            : pendingConfirm?.kind === 'disable'
              ? t('lifecycle.apps.confirm.disableDesc')
              : pendingConfirm?.kind === 'reinstall' ? (
                  <div className="space-y-3 text-left">
                    <p>{t('lifecycle.apps.confirm.reinstallDesc')}</p>
                    <MaterialEffectsSummary material={pendingConfirm.info.materialPreview} compact />
                  </div>
                ) : (
                  ''
                )
        }
        confirmText={
          pendingConfirm?.kind === 'uninstall'
            ? t('lifecycle.apps.confirm.uninstallConfirm')
            : pendingConfirm?.kind === 'disable'
              ? t('lifecycle.apps.confirm.disableConfirm')
              : t('lifecycle.apps.confirm.reinstallConfirm')
        }
        cancelText={t('lifecycle.apps.confirm.cancel')}
      />

      <PlanReviewModal
        plan={reviewingAppPlan?.plan ?? null}
        displayName={reviewingAppPlan?.displayName ?? ''}
        scopeKind="app"
        loading={Boolean(busySlug) || clientStage !== 'idle'}
        onClose={() => setReviewingAppPlan(null)}
        onConfirm={(op) => void handleConfirmApprovePendingOp(op)}
      />

      {(() => {
        const detailApp = detailAppSlug ? installedApps.find((a) => a.slug === detailAppSlug) : null;
        if (!detailApp) return null;
        const upd = updateMap[detailApp.slug];
        const reinst = reinstallMap[detailApp.slug];
        const op = operations.find((o) => o.targetSlug === detailApp.slug) ?? null;
        const isBusy = busySlug === detailApp.slug;
        const primaryActionLabel =
          detailApp.status !== 'uninstalled' && upd && (!op || !isOperationActivelyPolling(op))
            ? t('lifecycle.apps.actions.update', { version: upd.candidateVersion })
            : null;
        return (
          <AppDetailModal
            open
            onClose={() => setDetailAppSlug(null)}
            slug={detailApp.slug}
            name={detailApp.name}
            version={upd?.candidateVersion ?? detailApp.observedVersion ?? detailApp.desiredVersion}
            installedVersion={detailApp.observedVersion ?? detailApp.desiredVersion}
            installedStatus={detailApp.status}
            materialPreview={upd?.materialPreview ?? reinst?.materialPreview ?? null}
            latestOp={op}
            lifecycleActionBusy={isBusy}
            primaryActionLabel={primaryActionLabel}
            primaryActionDisabled={!upd || !isMaterialPreviewActionable(upd.materialPreview)}
            onPrimaryAction={
              upd
                ? () => {
                    setDetailAppSlug(null);
                    void handleOneClickAppPlan(detailApp, 'update', upd);
                  }
                : undefined
            }
            onEnable={() => {
              setDetailAppSlug(null);
              void executeLifecycleToggle(detailApp, 'enable');
            }}
            onDisable={() => {
              setDetailAppSlug(null);
              setPendingConfirm({ kind: 'disable', app: detailApp });
            }}
            onUninstall={() => {
              setDetailAppSlug(null);
              setPendingConfirm({ kind: 'uninstall', app: detailApp });
            }}
            onReinstall={
              reinst
                ? () => {
                    setDetailAppSlug(null);
                    setPendingConfirm({ kind: 'reinstall', app: detailApp, info: reinst });
                  }
                : undefined
            }
            onReconcileReadiness={(o) => {
              setDetailAppSlug(null);
              void handleReconcileReadinessOp(o);
            }}
            onCancelUnclaimed={(o) => {
              setDetailAppSlug(null);
              void handleCancelUnclaimedOp(o);
            }}
          />
        );
      })()}
    </div>
  );
};

export default AppsPage;
