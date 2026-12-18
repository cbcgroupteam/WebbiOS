import { Box, CheckCircle, RefreshCw, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useState, useEffect, useCallback } from 'react';
import { webbios } from '../../api';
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
import { OperationProgressBanner } from '../../components/lifecycle/OperationProgressBanner';
import { PlanReviewModal } from '../../components/lifecycle/PlanReviewModal';
import { MaterialEffectsSummary } from '../../components/lifecycle/MaterialEffectsSummary';
import { AppDetailModal } from '../../components/lifecycle/AppDetailModal';

interface CatalogAppItem {
  slug: string;
  name?: string;
  version?: string;
  latestVersion?: string;
  publisher?: string;
  description?: string;
  status?: string;
  availableVersions?: string[];
  planReady?: boolean;
  bundleSha256?: string | null;
  materialPreview?: SanitizedMaterialSummary | null;
}

interface InstalledLite {
  slug: string;
  desiredVersion: string;
  observedVersion: string | null;
  status: string;
}

const MAX_APP_POLL_TICKS = 60;
const POLL_INTERVAL_MS = 3500;

function compareSemVerLite(a: string, b: string): number {
  const parse = (raw: string) => {
    const clean = raw.trim().replace(/^v/, '').split('+')[0];
    const [core, pre] = clean.split('-', 2);
    const nums = core.split('.').map((n) => Number.parseInt(n, 10) || 0);
    return { major: nums[0] ?? 0, minor: nums[1] ?? 0, patch: nums[2] ?? 0, pre: pre ? pre.split('.') : [] };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null && na !== nb) return na > nb ? 1 : -1;
    if (ia !== ib) return ia > ib ? 1 : -1;
  }
  return 0;
}

const AppsStorePage = () => {
  const { t } = useTranslation();
  const channelResolution = resolveAuthorizedDiscoveryChannel();
  const authorizedChannel = channelResolution.ok ? channelResolution.channel : 'preview';

  const [storeApps, setStoreApps] = useState<CatalogAppItem[]>([]);
  const [installedApps, setInstalledApps] = useState<InstalledLite[]>([]);
  const [operations, setOperations] = useState<LifecycleOperationRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [clientStage, setClientStage] = useState<ClientLifecycleStage>('idle');
  const [searchQuery, setSearchQuery] = useState('');
  const [statusNotice, setStatusNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [pollingExhausted, setPollingExhausted] = useState(false);
  const [confirmReinstall, setConfirmReinstall] = useState<{
    slug: string;
    name: string;
    version: string;
    bundleSha256?: string | null;
    materialPreview?: SanitizedMaterialSummary | null;
  } | null>(null);
  const [confirmApprovePlan, setConfirmApprovePlan] = useState<{
    name: string;
    plan: LifecycleOperationRecord;
  } | null>(null);
  const [confirmToggleAction, setConfirmToggleAction] = useState<{
    slug: string;
    name: string;
    action: 'disable' | 'uninstall';
  } | null>(null);
  const [detailAppSlug, setDetailAppSlug] = useState<string | null>(null);

  const fetchData = useCallback(async (silent = false) => {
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
        setStoreApps(storeRes.data);
      } else if (!silent) {
        setStoreApps([]);
        setStatusNotice({
          kind: 'error',
          text: storeRes?.error || t('lifecycle.common.controlPlaneUnavailable'),
        });
      }

      if (installedRes?.success && Array.isArray(installedRes.data)) {
        setInstalledApps(installedRes.data);
      }
      if (opsRes?.success && Array.isArray(opsRes.data)) {
        setOperations(opsRes.data as LifecycleOperationRecord[]);
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [authorizedChannel, t]);

  useEffect(() => {
    void fetchData(false);
  }, [fetchData]);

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

  const handleReconcileReadiness = async (op: LifecycleOperationRecord) => {
    setBusySlug(op.targetSlug);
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
    }
  };

  const handleCancelUnclaimed = async (op: LifecycleOperationRecord) => {
    setBusySlug(op.targetSlug);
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
      ) as { success?: boolean; error?: string };
      if (res?.success) {
        window.dispatchEvent(new Event('menusUpdated'));
        setStatusNotice({
          kind: 'info',
          text: t(
            action === 'enable'
              ? 'lifecycle.apps.notices.enabled'
              : action === 'disable'
                ? 'lifecycle.apps.notices.disabled'
                : 'lifecycle.apps.notices.uninstalled',
            { name }
          ),
        });
        await fetchData(true);
      } else {
        setStatusNotice({ kind: 'error', text: res?.error || t('lifecycle.progress.failed') });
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
    setClientStage('approving');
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
      const flow = await executeAppPlanFlow({
        reviewed: {
          slug,
          operationType,
          targetVersion,
          bundleSha256: materialPreview?.targetDigest ?? bundleSha256 ?? null,
          materialPreview: materialPreview ?? null,
        },
        channel: authorizedChannel,
        createPlan: async () =>
          (await webbios.client.post('/apps/plans/from-catalog', {
            operationType,
            slug,
            channel: authorizedChannel,
            targetVersion,
          })) as { success?: boolean; data?: LifecycleOperationRecord; error?: string; error_code?: string },
        approvePlan: async (opId, expectedPlanHash) => {
          setClientStage('approving');
          return (await webbios.client.post(`/apps/plans/${encodeURIComponent(opId)}/approve`, {
            expectedPlanHash,
          })) as { success?: boolean; dispatch?: { accepted?: boolean }; error?: string; error_code?: string };
        },
      });

      if (flow.status === 'queued') {
        setStatusNotice({
          kind: 'info',
          text: t('lifecycle.apps.notices.operationQueued', { name, version: targetVersion }),
        });
        await fetchData();
      } else if (flow.status === 'dispatch_pending') {
        setStatusNotice({ kind: 'error', text: t('lifecycle.updates.redispatchPending') });
        await fetchData();
      } else if (flow.status === 'requires_explicit_review' && flow.plan) {
        setConfirmApprovePlan({ name, plan: flow.plan });
        await fetchData();
      } else {
        setStatusNotice({
          kind: 'error',
          text: `${flow.reason ? `${flow.reason}: ` : ''}${flow.message || t('lifecycle.progress.failed')}`,
        });
      }
    } catch (err: unknown) {
      setStatusNotice({ kind: 'error', text: err instanceof Error ? err.message : t('lifecycle.progress.failed') });
    } finally {
      setBusySlug(null);
      setClientStage('idle');
    }
  };

  const handleApprovePendingOp = async (op: LifecycleOperationRecord, displayName: string) => {
    setBusySlug(op.targetSlug);
    setStatusNotice(null);
    try {
      await approveAppOperation(op.opId, op.planHash, displayName, op.targetVersion);
    } catch (err: unknown) {
      setStatusNotice({ kind: 'error', text: err instanceof Error ? err.message : t('lifecycle.progress.failed') });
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
        dispatch?: { accepted?: boolean };
        error?: string;
        error_code?: string;
      };
      if (res?.success) {
        setStatusNotice({
          kind: res.dispatch?.accepted ? 'info' : 'error',
          text: res.dispatch?.accepted
            ? t('lifecycle.updates.redispatchSent')
            : t('lifecycle.updates.redispatchPending'),
        });
        await fetchData();
      } else {
        setStatusNotice({
          kind: 'error',
          text: `${res?.error_code ? `${res.error_code}: ` : ''}${res?.error || t('lifecycle.progress.failed')}`,
        });
      }
    } catch (err: unknown) {
      setStatusNotice({ kind: 'error', text: err instanceof Error ? err.message : t('lifecycle.progress.failed') });
    } finally {
      setBusySlug(null);
    }
  };

  const filteredStoreApps = storeApps.filter((app) => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    return (
      String(app.slug || '').toLowerCase().includes(q) ||
      String(app.name || '').toLowerCase().includes(q) ||
      String(app.description || '').toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('lifecycle.apps.storeTitle')}
        guideDocId={t('apps.storeGuideDocId')}
        description={t('lifecycle.apps.storeSubtitle')}
        actions={
          <Button type="button" variant="outline" onClick={() => void fetchData()} disabled={loading}>
            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
          </Button>
        }
      />

      {statusNotice && (
        <div
          role="status"
          className={`rounded-lg border px-4 py-3 text-sm ${
            statusNotice.kind === 'info'
              ? 'border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-800 dark:bg-blue-950/30 dark:text-blue-200'
              : 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300'
          }`}
        >
          {statusNotice.text}
        </div>
      )}

      <div className="flex relative">
        <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-gray-400 dark:text-gray-500" size={18} />
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={t('lifecycle.apps.searchPlaceholder')}
          className="w-full pl-11 pr-4 py-2.5 bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-700 rounded-lg shadow-sm focus:outline-none focus:ring-2 focus:ring-blue-500 dark:text-slate-200 text-sm"
        />
      </div>

      {loading ? (
        <div className="p-6 text-center text-sm text-cf-gray-text dark:text-slate-400">
          {t('common.loading', 'Loading...')}
        </div>
      ) : filteredStoreApps.length === 0 ? (
        <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl p-10 text-center text-sm text-cf-gray-text dark:text-slate-400">
          {t('lifecycle.apps.emptyStore')}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {filteredStoreApps.map((app) => {
            const displayName = app.name || app.slug;
            const installed = installedApps.find((a) => a.slug === app.slug);
            const candidateVer = app.latestVersion || app.version || 'unknown';
            const currentVer = installed ? installed.observedVersion ?? installed.desiredVersion : null;
            const isRevoked = app.status === 'revoked';
            const canReinstall = Boolean(installed && installed.status === 'uninstalled' && candidateVer !== 'unknown');
            const hasNewerVersion = Boolean(
              installed &&
                installed.status !== 'uninstalled' &&
                currentVer &&
                candidateVer !== 'unknown' &&
                compareSemVerLite(candidateVer, currentVer) > 0
            );
            const latestOp = operations.find((op) => op.targetSlug === app.slug) ?? null;
            const isBusy = busySlug === app.slug;
            const materialActionable = isMaterialPreviewActionable(app.materialPreview);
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
                className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl p-4 flex flex-col justify-between gap-3 hover:border-blue-300 dark:hover:border-slate-600 transition-colors"
              >
                <div className="space-y-2.5">
                  <div className="flex items-start gap-3">
                    <div className="w-10 h-10 bg-blue-50 dark:bg-slate-800 flex items-center justify-center rounded-lg border border-blue-100 dark:border-slate-700 text-blue-600 dark:text-blue-400 flex-shrink-0">
                      <Box size={20} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <h3 className="text-sm font-semibold text-cf-text dark:text-slate-100 truncate">
                        {displayName}
                      </h3>
                      <div className="flex items-center gap-1.5 mt-0.5">
                        <span className="text-xs text-cf-gray-text dark:text-slate-400">v{candidateVer}</span>
                        {isRevoked && <Badge variant="error">{t('lifecycle.apps.actions.revoked')}</Badge>}
                        {installed && currentVer && installed.status !== 'uninstalled' && !hasNewerVersion && (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-green-700 dark:text-green-400">
                            <CheckCircle size={12} />
                            {t('lifecycle.apps.statusActive', 'Active')}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {app.description && (
                    <p className="text-xs text-gray-600 dark:text-slate-400 line-clamp-2 min-h-[2rem]">
                      {app.description}
                    </p>
                  )}

                  {showBanner && (
                    <OperationProgressBanner
                      operation={latestOp}
                      clientStage={isBusy ? clientStage : 'idle'}
                      pollingExhausted={pollingExhausted}
                      onRefresh={() => void fetchData(true)}
                      onApprovePending={(op) => setConfirmApprovePlan({ name: displayName, plan: op })}
                      onRetryDispatch={(op) => void handleRedispatchOp(op)}
                      onCancelPending={(op) => void handleCancelUnclaimed(op)}
                      onReconcileReadiness={(op) => void handleReconcileReadiness(op)}
                      actionBusy={isBusy}
                    />
                  )}
                </div>

                <div className="pt-2 border-t border-cf-border/60 dark:border-slate-800 flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setDetailAppSlug(app.slug)}
                    className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
                  >
                    {t('common.details', 'Details')}
                  </button>

                  <div className="flex items-center gap-1.5">
                    {latestOp?.state === 'recovery_required' ? (
                      <Button
                        type="button"
                        size="sm"
                        disabled={isBusy}
                        onClick={() => void handleReconcileReadiness(latestOp)}
                      >
                        {t('lifecycle.recovery.verifyAndActivate', 'Verify & Activate')}
                      </Button>
                    ) : (!latestOp || (!isOperationActivelyPolling(latestOp) && latestOp.state !== 'planned')) ? (
                      <>
                        {!installed ? (
                          <Button
                            type="button"
                            size="sm"
                            disabled={isBusy || isRevoked || candidateVer === 'unknown' || !materialActionable}
                            onClick={() =>
                              void handleOneClickStoreAction(
                                app.slug,
                                displayName,
                                'install',
                                candidateVer,
                                app.bundleSha256,
                                app.materialPreview
                              )
                            }
                          >
                            {isBusy
                              ? t('lifecycle.apps.actions.installing')
                              : t('lifecycle.apps.actions.installShort', 'Install')}
                          </Button>
                        ) : canReinstall ? (
                          <Button
                            type="button"
                            size="sm"
                            disabled={isBusy || isRevoked || !materialActionable}
                            onClick={() =>
                              setConfirmReinstall({
                                slug: app.slug,
                                name: displayName,
                                version: candidateVer,
                                bundleSha256: app.bundleSha256,
                                materialPreview: app.materialPreview,
                              })
                            }
                          >
                            {isBusy ? t('lifecycle.apps.actions.reinstalling') : t('lifecycle.apps.actions.reinstall')}
                          </Button>
                        ) : hasNewerVersion ? (
                          <Button
                            type="button"
                            size="sm"
                            disabled={isBusy || isRevoked || !materialActionable}
                            onClick={() =>
                              void handleOneClickStoreAction(
                                app.slug,
                                displayName,
                                'update',
                                candidateVer,
                                app.bundleSha256,
                                app.materialPreview
                              )
                            }
                          >
                            {isBusy
                              ? t('lifecycle.apps.actions.updating')
                              : t('lifecycle.apps.actions.updateShort', 'Update')}
                          </Button>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <ModalConfirm
        isOpen={Boolean(confirmReinstall)}
        onClose={() => setConfirmReinstall(null)}
        maxWidth="md"
        onConfirm={() => {
          if (!confirmReinstall) return;
          const target = confirmReinstall;
          setConfirmReinstall(null);
          if (!isMaterialPreviewActionable(target.materialPreview)) return;
          void handleOneClickStoreAction(
            target.slug,
            target.name,
            'reinstall',
            target.version,
            target.bundleSha256,
            target.materialPreview
          );
        }}
        variant="info"
        title={
          confirmReinstall
            ? t('lifecycle.apps.confirm.reinstallTitle', {
                name: confirmReinstall.name,
                version: confirmReinstall.version,
              })
            : ''
        }
        description={
          confirmReinstall ? (
            <div className="space-y-3 text-left">
              <p>{t('lifecycle.apps.confirm.reinstallDesc')}</p>
              <MaterialEffectsSummary material={confirmReinstall.materialPreview} compact />
            </div>
          ) : (
            ''
          )
        }
        confirmText={t('lifecycle.apps.confirm.reinstallConfirm')}
        cancelText={t('lifecycle.apps.confirm.cancel')}
      />

      <PlanReviewModal
        plan={confirmApprovePlan?.plan ?? null}
        displayName={confirmApprovePlan?.name ?? ''}
        scopeKind="app"
        loading={Boolean(busySlug) || clientStage !== 'idle'}
        onClose={() => setConfirmApprovePlan(null)}
        onConfirm={(op) => {
          const targetName = confirmApprovePlan?.name ?? op.targetSlug;
          setConfirmApprovePlan(null);
          void handleApprovePendingOp(op, targetName);
        }}
      />

      {(() => {
        const detailApp = detailAppSlug ? storeApps.find((a) => a.slug === detailAppSlug) : null;
        if (!detailApp) return null;
        const inst = installedApps.find((a) => a.slug === detailApp.slug);
        const ver = detailApp.latestVersion || detailApp.version || 'unknown';
        const curVer = inst ? inst.observedVersion ?? inst.desiredVersion : null;
        const op = operations.find((o) => o.targetSlug === detailApp.slug) ?? null;
        const isRevoked = detailApp.status === 'revoked';
        const canReinstall = Boolean(inst && inst.status === 'uninstalled' && ver !== 'unknown');
        const hasNewer = Boolean(inst && inst.status !== 'uninstalled' && curVer && ver !== 'unknown' && compareSemVerLite(ver, curVer) > 0);
        const materialOk = isMaterialPreviewActionable(detailApp.materialPreview);
        const displayName = detailApp.name || detailApp.slug;
        const canRunPlan = !op || (!isOperationActivelyPolling(op) && op.state !== 'planned' && op.state !== 'recovery_required');

        let primaryActionLabel: string | null = null;
        let onPrimaryAction: (() => void) | undefined = undefined;
        if (canRunPlan && !isRevoked && ver !== 'unknown') {
          if (!inst) {
            primaryActionLabel = t('lifecycle.apps.actions.installShort', 'Install');
            onPrimaryAction = () => {
              setDetailAppSlug(null);
              void handleOneClickStoreAction(detailApp.slug, displayName, 'install', ver, detailApp.bundleSha256, detailApp.materialPreview);
            };
          } else if (hasNewer) {
            primaryActionLabel = t('lifecycle.apps.actions.updateShort', 'Update');
            onPrimaryAction = () => {
              setDetailAppSlug(null);
              void handleOneClickStoreAction(detailApp.slug, displayName, 'update', ver, detailApp.bundleSha256, detailApp.materialPreview);
            };
          }
        }

        return (
          <AppDetailModal
            open
            onClose={() => setDetailAppSlug(null)}
            slug={detailApp.slug}
            name={displayName}
            description={detailApp.description}
            version={ver}
            installedVersion={curVer}
            installedStatus={inst?.status ?? null}
            materialPreview={detailApp.materialPreview}
            latestOp={op}
            lifecycleActionBusy={busySlug === detailApp.slug}
            primaryActionLabel={primaryActionLabel}
            primaryActionDisabled={!materialOk}
            onPrimaryAction={onPrimaryAction}
            onEnable={
              inst?.status === 'disabled'
                ? () => {
                    setDetailAppSlug(null);
                    void handleAppLifecycleToggle(detailApp.slug, displayName, 'enable');
                  }
                : undefined
            }
            onDisable={
              inst?.status === 'active'
                ? () => {
                    setDetailAppSlug(null);
                    setConfirmToggleAction({ slug: detailApp.slug, name: displayName, action: 'disable' });
                  }
                : undefined
            }
            onUninstall={
              inst && inst.status !== 'uninstalled'
                ? () => {
                    setDetailAppSlug(null);
                    setConfirmToggleAction({ slug: detailApp.slug, name: displayName, action: 'uninstall' });
                  }
                : undefined
            }
            onReinstall={
              canReinstall && materialOk
                ? () => {
                    setDetailAppSlug(null);
                    setConfirmReinstall({
                      slug: detailApp.slug,
                      name: displayName,
                      version: ver,
                      bundleSha256: detailApp.bundleSha256,
                      materialPreview: detailApp.materialPreview,
                    });
                  }
                : undefined
            }
            onReconcileReadiness={(o) => {
              setDetailAppSlug(null);
              void handleReconcileReadiness(o);
            }}
            onCancelUnclaimed={(o) => {
              setDetailAppSlug(null);
              void handleCancelUnclaimed(o);
            }}
          />
        );
      })()}

      <ModalConfirm
        isOpen={Boolean(confirmToggleAction)}
        onClose={() => setConfirmToggleAction(null)}
        title={
          confirmToggleAction?.action === 'uninstall'
            ? t('lifecycle.apps.confirm.uninstallTitle', { name: confirmToggleAction?.name ?? '' })
            : t('lifecycle.apps.confirm.disableTitle', { name: confirmToggleAction?.name ?? '' })
        }
        description={
          confirmToggleAction?.action === 'uninstall'
            ? t('lifecycle.apps.confirm.uninstallDesc')
            : t('lifecycle.apps.confirm.disableDesc')
        }
        variant={confirmToggleAction?.action === 'uninstall' ? 'danger' : 'warning'}
        confirmText={
          confirmToggleAction?.action === 'uninstall'
            ? t('lifecycle.apps.confirm.uninstallConfirm')
            : t('lifecycle.apps.confirm.disableConfirm')
        }
        cancelText={t('lifecycle.apps.confirm.cancel')}
        onConfirm={() => {
          if (!confirmToggleAction) return;
          const { slug, name, action } = confirmToggleAction;
          setConfirmToggleAction(null);
          void handleAppLifecycleToggle(slug, name, action);
        }}
      />
    </div>
  );
};

export default AppsStorePage;
