import { useEffect, useState } from 'react';
import { Clock, ExternalLink, Info, ShieldCheck, Terminal, X } from 'lucide-react';
import { Badge, Button } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import {
  buildOwnerRecoveryReconcilePayload,
  extractVerifiedStoppedExecutorProof,
  type LifecycleOperationRecord,
  type SanitizedMaterialSummary,
} from '../../utils/lifecycle-policy';
import type { InstalledAppRecord } from '../../utils/app-store-view-model';
import { sanitizeSafeExternalUrl } from '../../utils/security';
import { AppIconBadge } from './AppIconBadge';
import { ReleaseNotesCard } from './ReleaseNotesCard';
import { MaterialEffectsSummary, type ExecutorPrerequisiteSummary } from './MaterialEffectsSummary';
import { OperationHistoryList } from './OperationHistoryList';

export type AppDetailTab = 'overview' | 'history' | 'technical';

export interface AppDetailModalProps {
  open: boolean;
  onClose: () => void;
  slug: string;
  name: string;
  publisher?: string;
  developerName?: string;
  icon?: string | null;
  iconBgColor?: string | null;
  description?: string;
  version: string;
  updateVersion?: string | null;
  installedVersion?: string | null;
  installedStatus?: string | null;
  installedRecord?: InstalledAppRecord | null;
  materialPreview?: SanitizedMaterialSummary | null;
  executorPrerequisite?: ExecutorPrerequisiteSummary | null;
  latestOp?: LifecycleOperationRecord | null;
  appOperations?: readonly LifecycleOperationRecord[];
  primaryActionLabel?: string | null;
  primaryActionDisabled?: boolean;
  onPrimaryAction?: () => void;
  onEnable?: () => void;
  onDisable?: () => void;
  onUninstall?: () => void;
  onReinstall?: () => void;
  lifecycleActionBusy?: boolean;
  onReconcileReadiness?: (op: LifecycleOperationRecord) => void;
  onCloseFailedRecovery?: (op: LifecycleOperationRecord, resolutionNote: string) => void;
  onCancelUnclaimed?: (op: LifecycleOperationRecord) => void;
  onApprovePending?: (op: LifecycleOperationRecord) => void;
  onRetryDispatch?: (op: LifecycleOperationRecord) => void;
  busyOpId?: string | null;
}

export function AppDetailModal({
  open,
  onClose,
  slug,
  name,
  publisher,
  developerName,
  icon,
  iconBgColor,
  description,
  version,
  updateVersion,
  installedVersion,
  installedStatus,
  installedRecord,
  materialPreview,
  executorPrerequisite,
  latestOp,
  appOperations = [],
  primaryActionLabel,
  primaryActionDisabled,
  onPrimaryAction,
  onEnable,
  onDisable,
  onUninstall,
  onReinstall,
  lifecycleActionBusy,
  onReconcileReadiness,
  onCloseFailedRecovery,
  onCancelUnclaimed,
  onApprovePending,
  onRetryDispatch,
  busyOpId = null,
}: AppDetailModalProps) {
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<AppDetailTab>('overview');
  const [recoveryNote, setRecoveryNote] = useState('');
  const [recoveryConfirmed, setRecoveryConfirmed] = useState(false);

  useEffect(() => {
    if (!open) return;
    setActiveTab('overview');
    setRecoveryNote('');
    setRecoveryConfirmed(false);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose, slug]);

  if (!open) return null;

  const safeWorkerUrl = installedRecord?.workerUrl
    ? sanitizeSafeExternalUrl(installedRecord.workerUrl, { allowHttpLocalhost: false })
    : null;

  const statusBadgeVariant =
    installedStatus === 'active'
      ? ('success' as const)
      : installedStatus === 'recovery_required'
        ? ('error' as const)
        : ('default' as const);

  const tabs: Array<{ id: AppDetailTab; label: string; icon: typeof Info }> = [
    { id: 'overview', label: t('lifecycle.apps.tabs.overview', 'Overview'), icon: Info },
    {
      id: 'history',
      label: t('lifecycle.apps.tabs.history', {
        count: appOperations.length,
        defaultValue: `History (${appOperations.length})`,
      }),
      icon: Clock,
    },
    { id: 'technical', label: t('lifecycle.apps.tabs.technical', 'Technical Details'), icon: Terminal },
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={name}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-700 rounded-xl shadow-xl w-full max-w-2xl max-h-[88vh] flex flex-col overflow-hidden">
        <div className="flex items-start justify-between gap-3 px-5 pt-5 pb-4 border-b border-cf-border dark:border-slate-800">
          <div className="flex items-center gap-3.5 min-w-0">
            <AppIconBadge icon={icon} iconBgColor={iconBgColor} size="lg" />
            <div className="min-w-0">
              <h2 className="text-lg font-semibold text-cf-text dark:text-slate-100 break-words">{name}</h2>
              <div className="flex flex-wrap items-center gap-2 mt-0.5 text-xs text-cf-gray-text dark:text-slate-400">
                {(developerName || publisher) && <span>{developerName || publisher}</span>}
                {(developerName || publisher) && <span>•</span>}
                <span>
                  v{version}
                  {updateVersion && updateVersion !== version ? ` → v${updateVersion}` : ''}
                </span>
                {installedVersion && (
                  <Badge variant={statusBadgeVariant}>
                    {t('lifecycle.apps.installedBadge', { version: installedVersion })}
                  </Badge>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-cf-gray-text hover:bg-gray-100 dark:hover:bg-slate-800"
            aria-label={t('common.close', 'Close')}
          >
            <X size={18} />
          </button>
        </div>

        <div
          role="tablist"
          aria-label={t('lifecycle.apps.tabs.ariaLabel', 'Application details sections')}
          className="flex items-center gap-1 px-5 pt-2 border-b border-cf-border dark:border-slate-800 bg-gray-50/40 dark:bg-slate-900/40"
        >
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isSelected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`app-detail-tab-${tab.id}`}
                aria-selected={isSelected}
                aria-controls={`app-detail-panel-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-2.5 text-xs font-medium border-b-2 transition-colors -mb-px ${
                  isSelected
                    ? 'border-blue-600 text-blue-600 dark:border-blue-400 dark:text-blue-400'
                    : 'border-transparent text-cf-gray-text dark:text-slate-400 hover:text-cf-text dark:hover:text-slate-200'
                }`}
              >
                <Icon size={14} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <div className="p-5 overflow-y-auto space-y-4 flex-1">
          {activeTab === 'overview' && (
            <div role="tabpanel" id="app-detail-panel-overview" aria-labelledby="app-detail-tab-overview" className="space-y-4">
              {description && (
                <p className="text-sm text-cf-text dark:text-slate-200 leading-relaxed">{description}</p>
              )}

              {executorPrerequisite?.required && materialPreview && (
                <MaterialEffectsSummary
                  material={materialPreview}
                  executorPrerequisite={executorPrerequisite}
                  compact
                />
              )}

              {version !== 'unknown' && <ReleaseNotesCard productSlug={slug} version={version} compact />}

              {latestOp?.state === 'recovery_required' && (() => {
                const stoppedProof = extractVerifiedStoppedExecutorProof(latestOp);
                const payloadCheck = buildOwnerRecoveryReconcilePayload({
                  op: latestOp,
                  resolutionNote: recoveryNote,
                  confirmStopped: recoveryConfirmed,
                });
                const failureText =
                  latestOp.receipt?.failureMessage ||
                  latestOp.receipt?.errorDetail ||
                  latestOp.receipt?.errorCode ||
                  latestOp.interruptionFence?.reason ||
                  null;
                return (
                  <div className="space-y-3">
                    {failureText && (
                      <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50/70 dark:bg-red-950/30 p-3 text-xs space-y-1">
                        <div className="font-semibold text-red-800 dark:text-red-200">
                          {t('lifecycle.recovery.failureCauseLabel', 'Recorded failure reason')}
                        </div>
                        <div className="font-mono text-red-700 dark:text-red-300 break-words">{failureText}</div>
                      </div>
                    )}

                    {onReconcileReadiness && (
                      <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 p-3.5 space-y-2">
                        <p className="text-xs font-medium text-amber-800 dark:text-amber-200">
                          {t(
                            'lifecycle.recovery.verifyPrompt',
                            'The application service was deployed but readiness verification was interrupted. Run a read-only verification to complete activation safely.'
                          )}
                        </p>
                        <Button type="button" size="sm" disabled={lifecycleActionBusy} onClick={() => onReconcileReadiness(latestOp)}>
                          <ShieldCheck size={14} className="mr-1.5" />
                          {t('lifecycle.recovery.verifyAndActivate', 'Verify & Activate')}
                        </Button>
                      </div>
                    )}

                    {onCloseFailedRecovery && (
                      <div className="rounded-lg border border-cf-border dark:border-slate-700 bg-gray-50/60 dark:bg-slate-950/50 p-3.5 space-y-2.5">
                        <div className="text-xs font-semibold text-cf-text dark:text-slate-100">
                          {t('lifecycle.recovery.closeSectionTitle', 'Close Failed Operation to Allow Replacement Release')}
                        </div>
                        <p className="text-xs text-cf-gray-text dark:text-slate-400 leading-relaxed">
                          {t(
                            'lifecycle.recovery.closeSectionHint',
                            'Use this option only when readiness verification fails due to an artifact defect that requires installing a newer release. Existing database, Worker, custom domain, and migrations are preserved.'
                          )}
                        </p>
                        {stoppedProof.available ? (
                          <div className="rounded border border-emerald-200 dark:border-emerald-900 bg-emerald-50/70 dark:bg-emerald-950/30 px-2.5 py-2 text-xs text-emerald-800 dark:text-emerald-200">
                            {stoppedProof.source === 'signed_executor_receipt'
                              ? t('lifecycle.recovery.proofVerifiedReceipt', {
                                  claimId: stoppedProof.evidence.claimId,
                                  defaultValue: `Verified technical proof: Executor signed recovery receipt (claim ${stoppedProof.evidence.claimId}).`,
                                })
                              : t('lifecycle.recovery.proofVerifiedFence', {
                                  claimId: stoppedProof.evidence.claimId,
                                  defaultValue: `Verified technical proof: Core interruption fence recorded (claim ${stoppedProof.evidence.claimId}).`,
                                })}
                          </div>
                        ) : (
                          <div className="rounded border border-red-200 dark:border-red-900 bg-red-50/70 dark:bg-red-950/30 px-2.5 py-2 text-xs text-red-700 dark:text-red-300">
                            {t(
                              'lifecycle.recovery.proofMissing',
                              'Closing this operation is blocked because no signed Executor termination receipt or interruption fence proof is recorded yet.'
                            )}
                          </div>
                        )}
                        <div className="space-y-1">
                          <label htmlFor="owner-recovery-note" className="block text-xs font-medium text-cf-text dark:text-slate-200">
                            {t('lifecycle.recovery.resolutionNoteLabel', 'Recovery audit note (8-500 characters)')}
                          </label>
                          <textarea
                            id="owner-recovery-note"
                            rows={2}
                            maxLength={500}
                            disabled={!stoppedProof.available || lifecycleActionBusy}
                            value={recoveryNote}
                            onChange={(e) => setRecoveryNote(e.target.value)}
                            placeholder={t(
                              'lifecycle.recovery.resolutionNotePlaceholder',
                              'Example: Verified T2 probe defect on rc.1; closing operation to install replacement rc.2.'
                            )}
                            className="w-full rounded-md border border-cf-border dark:border-slate-700 bg-surface dark:bg-slate-900 px-2.5 py-1.5 text-xs text-cf-text dark:text-slate-100"
                          />
                        </div>
                        <label className="flex items-start gap-2 text-xs text-cf-text dark:text-slate-200 cursor-pointer">
                          <input
                            type="checkbox"
                            disabled={!stoppedProof.available || lifecycleActionBusy}
                            checked={recoveryConfirmed}
                            onChange={(e) => setRecoveryConfirmed(e.target.checked)}
                            className="mt-0.5"
                          />
                          <span>
                            {t(
                              'lifecycle.recovery.confirmStoppedLabel',
                              'I have reviewed the technical proof above and confirm no external deployment is active.'
                            )}
                          </span>
                        </label>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={lifecycleActionBusy || !payloadCheck.ok}
                          onClick={() => onCloseFailedRecovery(latestOp, recoveryNote.trim())}
                        >
                          {t('lifecycle.recovery.closeOperationAction', 'Close Failed Operation')}
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })()}

              {latestOp &&
                (latestOp.state === 'planned' || (latestOp.state === 'approved' && latestOp.dispatch?.accepted === false)) &&
                onCancelUnclaimed && (
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-cf-border dark:border-slate-800 p-3 text-xs">
                    <span className="text-cf-gray-text dark:text-slate-400">
                      {t('lifecycle.recovery.cancelPendingHint', 'Pending operation was not claimed by the executor.')}
                    </span>
                    <Button type="button" size="sm" variant="outline" disabled={lifecycleActionBusy} onClick={() => onCancelUnclaimed(latestOp)}>
                      {t('lifecycle.actions.cancelPending', 'Cancel Pending')}
                    </Button>
                  </div>
                )}
            </div>
          )}

          {activeTab === 'history' && (
            <div role="tabpanel" id="app-detail-panel-history" aria-labelledby="app-detail-tab-history">
              <OperationHistoryList
                title={t('lifecycle.apps.appHistoryTitle', { name, defaultValue: `${name} Operation History` })}
                operations={appOperations}
                productNames={{ [slug]: name }}
                emptyText={t('lifecycle.apps.appHistoryEmpty', 'No lifecycle operations recorded for this application yet.')}
                busyOpId={busyOpId}
                onApprove={onApprovePending}
                onRetryDispatch={onRetryDispatch}
              />
            </div>
          )}

          {activeTab === 'technical' && (
            <div role="tabpanel" id="app-detail-panel-technical" aria-labelledby="app-detail-tab-technical" className="space-y-4">
              {materialPreview && (
                <MaterialEffectsSummary
                  material={materialPreview}
                  executorPrerequisite={executorPrerequisite}
                  compact
                />
              )}

              <div className="rounded-lg bg-gray-50 dark:bg-slate-950 border border-cf-border dark:border-slate-800 p-3.5 text-xs font-mono space-y-1.5 text-cf-gray-text dark:text-slate-400">
                <div>slug: {slug}</div>
                <div>targetVersion: {version}</div>
                {installedRecord && (
                  <>
                    <div>status: {installedRecord.status}</div>
                    <div>desiredVersion: {installedRecord.desiredVersion}</div>
                    <div>observedVersion: {installedRecord.observedVersion || 'none'}</div>
                    {installedRecord.originHost && <div>originHost: {installedRecord.originHost}</div>}
                    {typeof installedRecord.activeResourcesCount === 'number' && (
                      <div>
                        resources: active={installedRecord.activeResourcesCount}, retained={installedRecord.retainedResourcesCount ?? 0}
                      </div>
                    )}
                  </>
                )}
                {safeWorkerUrl && (
                  <div className="pt-1">
                    <a
                      href={safeWorkerUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400 hover:underline"
                    >
                      <span>{safeWorkerUrl}</span>
                      <ExternalLink size={12} />
                    </a>
                  </div>
                )}
                {latestOp && (
                  <div className="pt-2 mt-2 border-t border-cf-border/60 dark:border-slate-800 space-y-1">
                    <div>latestOpId: {latestOp.opId}</div>
                    <div>latestOpState: {latestOp.state}</div>
                    {latestOp.dispatch?.note && <div>dispatch: {latestOp.dispatch.note}</div>}
                    {latestOp.receipt?.failureMessage && <div>receipt: {latestOp.receipt.failureMessage}</div>}
                  </div>
                )}
              </div>

              {installedRecord?.permissions && installedRecord.permissions.length > 0 && (
                <div className="space-y-1.5">
                  <h4 className="text-xs font-semibold text-cf-text dark:text-slate-200">
                    {t('lifecycle.apps.technical.permissions', 'Registered Permissions')}
                  </h4>
                  <div className="flex flex-wrap gap-1.5">
                    {installedRecord.permissions.map((perm) => (
                      <span
                        key={perm}
                        className="px-2 py-0.5 rounded bg-gray-100 dark:bg-slate-800 text-[11px] font-mono text-cf-text dark:text-slate-300"
                      >
                        {perm}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 p-4 border-t border-cf-border dark:border-slate-800 bg-gray-50/50 dark:bg-slate-900/50">
          <div className="flex flex-wrap items-center gap-2">
            {installedStatus === 'active' && onDisable && (
              <Button type="button" size="sm" variant="outline" disabled={lifecycleActionBusy} onClick={onDisable}>
                {t('lifecycle.apps.actions.disable')}
              </Button>
            )}
            {installedStatus === 'disabled' && onEnable && (
              <Button type="button" size="sm" variant="outline" disabled={lifecycleActionBusy} onClick={onEnable}>
                {t('lifecycle.apps.actions.enable')}
              </Button>
            )}
            {installedStatus === 'uninstalled' && onReinstall && (
              <Button type="button" size="sm" variant="outline" disabled={lifecycleActionBusy} onClick={onReinstall}>
                {t('lifecycle.apps.actions.reinstall')}
              </Button>
            )}
            {installedStatus && installedStatus !== 'uninstalled' && onUninstall && (
              <Button type="button" size="sm" variant="outline" disabled={lifecycleActionBusy} onClick={onUninstall}>
                {t('lifecycle.apps.actions.uninstall')}
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={onClose}>
              {t('common.close', 'Close')}
            </Button>
            {primaryActionLabel && onPrimaryAction && (
              <Button type="button" size="sm" disabled={primaryActionDisabled || lifecycleActionBusy} onClick={onPrimaryAction}>
                {primaryActionLabel}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
