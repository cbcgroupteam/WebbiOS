import { useEffect, useState } from 'react';
import { Clock, ExternalLink, Info, Terminal, X } from 'lucide-react';
import { Badge, Button, UI_ICON_STROKE } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import {
  formatLifecycleDate,
  type LifecycleOperationRecord,
  type SanitizedMaterialSummary,
} from '../../utils/lifecycle-policy';
import type { InstalledAppRecord } from '../../utils/app-store-view-model';
import { sanitizeSafeExternalUrl } from '../../utils/security';
import {
  getLifecycleViewCopy,
  isOpenLifecycleView,
  isRecoveryPanelView,
  type LifecycleRecoverySnapshot,
  type RecoveryAction,
} from '../../utils/recovery-actions';
import { AppIconBadge } from './AppIconBadge';
import { ReleaseNotesCard } from './ReleaseNotesCard';
import { MaterialEffectsSummary, type ExecutorPrerequisiteSummary } from './MaterialEffectsSummary';
import { LifecycleStepProgress, type StepProgressPhase } from './LifecycleStepProgress';
import { RecoveryStatusPanel } from './RecoveryStatusPanel';

export type AppDetailTab = 'overview' | 'history' | 'technical';

export interface AppDetailModalProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly lang: 'en' | 'vi';
  readonly slug: string;
  readonly name: string;
  readonly publisher?: string;
  readonly developerName?: string;
  readonly icon?: string | null;
  readonly iconBgColor?: string | null;
  readonly description?: string;
  readonly version: string;
  readonly updateVersion?: string | null;
  readonly installedVersion?: string | null;
  readonly installedStatus?: string | null;
  readonly installedRecord?: InstalledAppRecord | null;
  readonly materialPreview?: SanitizedMaterialSummary | null;
  readonly executorPrerequisite?: ExecutorPrerequisiteSummary | null;
  readonly snapshot?: LifecycleRecoverySnapshot | null;
  readonly snapshotsByOpId?: Readonly<Record<string, LifecycleRecoverySnapshot>>;
  readonly latestOp?: LifecycleOperationRecord | null;
  readonly appOperations?: readonly LifecycleOperationRecord[];
  readonly recoveryForbidden?: boolean;
  readonly canManageApps?: boolean;
  readonly unapprovedPlan?: boolean;
  readonly dispatchRefused?: boolean;
  readonly dispatchAccepted?: boolean;
  readonly primaryActionLabel?: string | null;
  readonly primaryActionDisabled?: boolean;
  readonly onPrimaryAction?: () => void;
  readonly onEnable?: () => void;
  readonly onDisable?: () => void;
  readonly onUninstall?: () => void;
  readonly onReinstall?: () => void;
  readonly lifecycleActionBusy?: boolean;
  readonly lastActionError?: {
    readonly message: string | null;
    readonly code: string | null;
    readonly detail: string | null;
  } | null;
  readonly onRecoveryAction?: (action: NonNullable<RecoveryAction>, snap: LifecycleRecoverySnapshot) => Promise<void> | void;
  readonly onRedispatch?: (opId: string) => Promise<void> | void;
  readonly onReconcileReadiness?: (op: LifecycleOperationRecord) => Promise<void> | void;
  readonly onOpenOperation?: (opId: string) => void;
  readonly onOpenReviewAgain?: () => void;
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

export function AppDetailModal({
  open,
  onClose,
  lang,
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
  snapshot = null,
  snapshotsByOpId = {},
  latestOp = null,
  appOperations = [],
  recoveryForbidden = false,
  canManageApps = false,
  unapprovedPlan = false,
  dispatchRefused = false,
  dispatchAccepted = false,
  primaryActionLabel,
  primaryActionDisabled,
  onPrimaryAction,
  onEnable,
  onDisable,
  onUninstall,
  onReinstall,
  lifecycleActionBusy = false,
  lastActionError = null,
  onRecoveryAction,
  onRedispatch,
  onReconcileReadiness,
  onOpenOperation,
  onOpenReviewAgain,
}: AppDetailModalProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage || i18n.language || 'en';
  const [activeTab, setActiveTab] = useState<AppDetailTab>('overview');

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const safeWorkerUrl = installedRecord?.workerUrl
    ? sanitizeSafeExternalUrl(installedRecord.workerUrl, { allowHttpLocalhost: false })
    : null;

  const statusBadgeVariant =
    installedStatus === 'active'
      ? ('success' as const)
      : installedStatus === 'disabled'
        ? ('warning' as const)
        : installedStatus === 'recovery_required'
          ? ('error' as const)
          : ('outline' as const);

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

  const snapView = snapshot?.view ?? null;
  const showActiveOrRecovery =
    !recoveryForbidden &&
    snapshot &&
    snapView &&
    (isOpenLifecycleView(snapView) || isRecoveryPanelView(snapView));
  const showVerifyAndActivate = Boolean(
    canManageApps &&
      latestOp &&
      latestOp.state === 'recovery_required' &&
      onReconcileReadiness
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={name}
      data-testid="app-detail-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-[var(--ws-bg)] text-[var(--ws-ink)] border border-[var(--ws-line)] rounded-[16px] shadow-[var(--ws-shadow-modal)] w-full max-w-2xl max-h-[88vh] flex flex-col overflow-hidden">
        <div className="flex items-start justify-between gap-3 px-5 pt-5 pb-4 border-b border-[var(--ws-line)]">
          <div className="flex items-center gap-3.5 min-w-0">
            <AppIconBadge icon={icon} iconBgColor={iconBgColor} size="lg" />
            <div className="min-w-0">
              <h2 className="text-[18px] font-semibold text-[var(--ws-ink)] break-words">{name}</h2>
              <div className="flex flex-wrap items-center gap-2 mt-0.5 text-[13px] text-[var(--ws-muted)]">
                {(developerName || publisher) && <span>{developerName || publisher}</span>}
                {(developerName || publisher) && <span>•</span>}
                <span>
                  v{version}
                  {updateVersion && updateVersion !== version ? ` → v${updateVersion}` : ''}
                </span>
                {installedVersion && (
                  <Badge variant={statusBadgeVariant}>
                    {installedStatus === 'disabled'
                      ? `${lang === 'vi' ? 'Đã tắt' : 'Off'} · ${installedVersion}`
                      : t('lifecycle.apps.installedBadge', { version: installedVersion })}
                  </Badge>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-[30px] h-[30px] ws-touch-icon rounded-[8px] flex items-center justify-center text-[var(--ws-muted)] hover:bg-[var(--ws-hover)] hover:text-[var(--ws-ink)]"
            aria-label={t('common.close', 'Close')}
          >
            <X className="w-[18px] h-[18px]" strokeWidth={UI_ICON_STROKE} />
          </button>
        </div>

        <div
          role="tablist"
          aria-label={t('lifecycle.apps.tabs.ariaLabel', 'Application details sections')}
          className="flex items-center gap-1 px-5 pt-2 border-b border-[var(--ws-line)] bg-[var(--ws-sidebar-bg)]"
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
                className={`inline-flex items-center gap-1.5 px-3 py-2.5 text-[13px] font-medium border-b-2 transition-colors -mb-px ${
                  isSelected
                    ? 'border-[var(--ws-brand)] text-[var(--ws-brand)]'
                    : 'border-transparent text-[var(--ws-muted)] hover:text-[var(--ws-ink)]'
                }`}
              >
                <Icon className="w-[14px] h-[14px]" strokeWidth={UI_ICON_STROKE} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <div className="p-5 overflow-y-auto space-y-4 flex-1">
          {activeTab === 'overview' && (
            <div role="tabpanel" id="app-detail-panel-overview" aria-labelledby="app-detail-tab-overview" className="space-y-4">
              {description && (
                <p className="text-[14px] text-[var(--ws-ink)] leading-relaxed">{description}</p>
              )}

              {recoveryForbidden && latestOp && (
                <div
                  role="status"
                  data-testid="app-detail-recovery-forbidden"
                  className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-fill)] px-3.5 py-3 text-[13.5px] text-[var(--ws-ink)]"
                >
                  {lang === 'vi'
                    ? 'Quản trị viên cần kiểm tra thao tác này.'
                    : 'An administrator must check this operation.'}
                </div>
              )}

              {showActiveOrRecovery && snapshot && snapView && (
                unapprovedPlan && snapshot.subject ? (
                  <div className="rounded-[12px] border border-[var(--ws-warn-border)] bg-[var(--ws-warn-bg)] p-4 space-y-3">
                    <div className="text-[14px] font-semibold text-[var(--ws-ink)]">
                      {lang === 'vi' ? 'Bản cập nhật chưa được duyệt' : 'The update has not been approved yet'}
                    </div>
                    {canManageApps && (
                      <div className="flex flex-wrap items-center gap-2">
                        {onOpenReviewAgain && (
                          <Button type="button" size="sm" variant="primary" disabled={lifecycleActionBusy} onClick={onOpenReviewAgain}>
                            {lang === 'vi' ? 'Xem lại' : 'Review again'}
                          </Button>
                        )}
                        {onRecoveryAction && (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={lifecycleActionBusy}
                            onClick={() => void onRecoveryAction('cancel', snapshot)}
                          >
                            {lang === 'vi' ? 'Hủy' : 'Cancel'}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                ) : dispatchRefused && snapshot.subject ? (
                  <div className="rounded-[12px] border border-[var(--ws-warn-border)] bg-[var(--ws-warn-bg)] p-4 space-y-3">
                    <div className="text-[14px] font-semibold text-[var(--ws-ink)]">
                      {lang === 'vi' ? 'Bản cập nhật chưa bắt đầu.' : 'The update has not started.'}
                    </div>
                    {canManageApps && (
                      <div className="flex flex-wrap items-center gap-2">
                        {onRedispatch && (
                          <Button
                            type="button"
                            size="sm"
                            variant="primary"
                            disabled={lifecycleActionBusy}
                            onClick={() => void onRedispatch(snapshot.subject!.opId)}
                          >
                            {lang === 'vi' ? 'Gửi lại' : 'Send again'}
                          </Button>
                        )}
                        {onRecoveryAction && (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={lifecycleActionBusy}
                            onClick={() => void onRecoveryAction('cancel', snapshot)}
                          >
                            {lang === 'vi' ? 'Hủy' : 'Cancel'}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                ) : isRecoveryPanelView(snapView) ? (
                  <RecoveryStatusPanel
                    snapshot={snapshot}
                    lang={lang}
                    busy={lifecycleActionBusy}
                    readOnly={!canManageApps}
                    subjectDisplayName={name}
                    statusMessage={lastActionError?.message ?? null}
                    technicalError={lastActionError ? { code: lastActionError.code, detail: lastActionError.detail } : null}
                    onAction={onRecoveryAction}
                    onCheckAgain={
                      canManageApps && onRecoveryAction
                        ? () => onRecoveryAction('check_again', snapshot)
                        : undefined
                    }
                    secondaryAction={
                      showVerifyAndActivate && latestOp && onReconcileReadiness
                        ? {
                            label: lang === 'vi' ? 'Xác minh và kích hoạt' : 'Verify and activate',
                            testId: 'verify-and-activate-btn',
                            variant: 'secondary',
                            onClick: () => onReconcileReadiness(latestOp),
                          }
                        : null
                    }
                  />
                ) : (
                  <LifecycleStepProgress
                    phase={snapView as StepProgressPhase}
                    lang={lang}
                    serverProgress={snapshot.progress}
                    dispatchAccepted={dispatchAccepted}
                  />
                )
              )}

              {executorPrerequisite?.required && materialPreview && (
                <MaterialEffectsSummary
                  material={materialPreview}
                  executorPrerequisite={executorPrerequisite}
                  compact
                />
              )}

              {version !== 'unknown' && <ReleaseNotesCard productSlug={slug} version={version} compact />}
            </div>
          )}

          {activeTab === 'history' && (
            <div role="tabpanel" id="app-detail-panel-history" aria-labelledby="app-detail-tab-history">
              {appOperations.length === 0 ? (
                <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] px-4 py-4 text-[13.5px] text-[var(--ws-muted)]">
                  {t('lifecycle.apps.appHistoryEmpty', 'No lifecycle operations recorded for this application yet.')}
                </div>
              ) : (
                <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] overflow-x-auto">
                  <table className="w-full text-left border-collapse text-[13.5px]">
                    <thead>
                      <tr className="border-b border-[var(--ws-line)] text-[12px] font-medium text-[var(--ws-muted)]">
                        <th className="py-2.5 px-3.5">{lang === 'vi' ? 'Phiên bản' : 'Version'}</th>
                        <th className="py-2.5 px-3.5">{lang === 'vi' ? 'Kết quả' : 'Result'}</th>
                        <th className="py-2.5 px-3.5 text-right">{lang === 'vi' ? 'Thời gian' : 'Time'}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--ws-line-soft)]">
                      {appOperations.slice(0, 20).map((op) => {
                        const resInfo = historyBadgeForAppOp(op, snapshotsByOpId[op.opId], lang);
                        return (
                          <tr
                            key={op.opId}
                            className={onOpenOperation ? 'hover:bg-[var(--ws-hover)] cursor-pointer' : ''}
                            onClick={onOpenOperation ? () => onOpenOperation(op.opId) : undefined}
                          >
                            <td className="py-2.5 px-3.5 text-[var(--ws-ink)]">{op.targetVersion || '—'}</td>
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

              <div className="rounded-[10px] bg-[var(--ws-fill)] border border-[var(--ws-line)] p-3.5 text-[12px] font-mono space-y-1.5 text-[var(--ws-muted)] break-all">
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
                      className="inline-flex items-center gap-1 text-[var(--ws-brand)] hover:underline"
                    >
                      <span>{safeWorkerUrl}</span>
                      <ExternalLink className="w-[12px] h-[12px]" />
                    </a>
                  </div>
                )}
                {latestOp && (
                  <div className="pt-2 mt-2 border-t border-[var(--ws-line)] space-y-1">
                    <div>latestOpId: {latestOp.opId}</div>
                    <div>latestOpState: {latestOp.state}</div>
                    {latestOp.dispatch?.note && <div>dispatch: {latestOp.dispatch.note}</div>}
                    {latestOp.receipt?.failureMessage && <div>receipt: {latestOp.receipt.failureMessage}</div>}
                  </div>
                )}
              </div>

              {installedRecord?.permissions && installedRecord.permissions.length > 0 && (
                <div className="space-y-1.5">
                  <h4 className="text-[12.5px] font-semibold text-[var(--ws-ink)]">
                    {t('lifecycle.apps.technical.permissions', 'Registered Permissions')}
                  </h4>
                  <div className="flex flex-wrap gap-1.5">
                    {installedRecord.permissions.map((perm) => (
                      <span
                        key={perm}
                        className="px-2 py-0.5 rounded-[6px] bg-[var(--ws-fill)] border border-[var(--ws-line)] text-[11.5px] font-mono text-[var(--ws-ink)]"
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

        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3.5 border-t border-[var(--ws-line)] bg-[var(--ws-sidebar-bg)]">
          <div className="flex flex-wrap items-center gap-2">
            {installedStatus === 'active' && onDisable && (
              <Button type="button" size="sm" variant="secondary" disabled={lifecycleActionBusy} onClick={onDisable}>
                {lang === 'vi' ? 'Tắt' : 'Turn off'}
              </Button>
            )}
            {installedStatus === 'disabled' && onEnable && (
              <Button type="button" size="sm" variant="secondary" disabled={lifecycleActionBusy} onClick={onEnable}>
                {lang === 'vi' ? 'Bật lại' : 'Turn on'}
              </Button>
            )}
            {installedStatus === 'uninstalled' && onReinstall && (
              <Button type="button" size="sm" variant="secondary" disabled={lifecycleActionBusy} onClick={onReinstall}>
                {lang === 'vi' ? 'Cài lại' : 'Reinstall'}
              </Button>
            )}
            {installedStatus && installedStatus !== 'uninstalled' && onUninstall && (
              <Button type="button" size="sm" variant="danger" disabled={lifecycleActionBusy} onClick={onUninstall}>
                {lang === 'vi' ? 'Gỡ bỏ' : 'Remove'}
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="secondary" onClick={onClose}>
              {t('common.close', 'Close')}
            </Button>
            {primaryActionLabel && onPrimaryAction && (
              <Button
                type="button"
                size="sm"
                variant="primary"
                disabled={primaryActionDisabled || lifecycleActionBusy}
                onClick={onPrimaryAction}
              >
                {primaryActionLabel}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
