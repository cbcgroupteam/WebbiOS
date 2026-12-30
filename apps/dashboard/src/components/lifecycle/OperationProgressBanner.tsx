import { AlertTriangle, CheckCircle2, Loader2, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@webbios/ui';
import { useUpdateReloadReadiness, refreshInterfaceAssetsBeforeReload } from '../../utils/update-reload-guard';
import {
  mapOperationToProgress,
  type ClientLifecycleStage,
  type LifecycleOperationRecord,
} from '../../utils/lifecycle-policy';

interface OperationProgressBannerProps {
  operation: LifecycleOperationRecord | null;
  clientStage?: ClientLifecycleStage;
  targetLabel?: string;
  showReloadAction?: boolean;
  pollingExhausted?: boolean;
  onRefresh?: () => void;
  onRetryDispatch?: (op: LifecycleOperationRecord) => void;
  onApprovePending?: (op: LifecycleOperationRecord) => void;
  onCancelPending?: (op: LifecycleOperationRecord) => void;
  onReconcileReadiness?: (op: LifecycleOperationRecord) => void;
  actionBusy?: boolean;
}

export const OperationProgressBanner = ({
  operation,
  clientStage = 'idle',
  targetLabel,
  showReloadAction = false,
  pollingExhausted = false,
  onRefresh,
  onRetryDispatch,
  onApprovePending,
  onCancelPending,
  onReconcileReadiness,
  actionBusy = false,
}: OperationProgressBannerProps) => {
  const { t, i18n } = useTranslation();
  const lang = (i18n.language || 'en').toLowerCase().startsWith('vi') ? 'vi' : 'en';
  const progress = mapOperationToProgress(operation, clientStage);
  const reloadCheckActive = Boolean(showReloadAction && progress.variant === 'success');
  const reloadReadiness = useUpdateReloadReadiness(reloadCheckActive, {
    expectedBuildLabel: operation?.targetVersion ?? null,
  });

  if (!progress.visible) return null;

  const containerStyle =
    progress.variant === 'success'
      ? 'border-green-200 bg-green-50/80 text-green-900 dark:border-green-900/60 dark:bg-green-950/30 dark:text-green-200'
      : progress.variant === 'error'
        ? 'border-red-200 bg-red-50/80 text-red-900 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200'
        : progress.variant === 'warning'
          ? 'border-amber-200 bg-amber-50/80 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200'
          : 'border-blue-200 bg-blue-50/80 text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/30 dark:text-blue-200';

  const barStyle =
    progress.variant === 'success'
      ? 'bg-green-600 dark:bg-green-500'
      : progress.variant === 'error'
        ? 'bg-red-600 dark:bg-red-500'
        : progress.variant === 'warning'
          ? 'bg-amber-500'
          : 'bg-blue-600 dark:bg-blue-500';

  return (
    <div role="status" aria-live="polite" className={`rounded-lg border p-4 space-y-2.5 text-sm ${containerStyle}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium">
          {progress.active ? (
            <Loader2 size={16} className="animate-spin flex-shrink-0" />
          ) : progress.variant === 'success' ? (
            <CheckCircle2 size={16} className="flex-shrink-0" />
          ) : (
            <AlertTriangle size={16} className="flex-shrink-0" />
          )}
          <span>
            {targetLabel ? `${targetLabel} — ` : ''}
            {t(progress.phaseKey)}
          </span>
        </div>

        <div className="flex items-center gap-2">
          {progress.stepIndex > 0 && progress.active && (
            <span className="text-xs opacity-80">
              {t('lifecycle.progress.stepCounter', {
                current: progress.stepIndex,
                total: progress.totalSteps,
              })}
            </span>
          )}
          {progress.percent === 100 && <span className="text-xs font-semibold">100%</span>}
          {showReloadAction && progress.variant === 'success' && reloadReadiness.canReload && (
            <div className="inline-flex items-center gap-2">
              {reloadReadiness.warningMessage && (
                <span className="text-xs text-amber-700 dark:text-amber-300" data-testid="banner-reload-timeout-warning">
                  {lang === 'vi' ? reloadReadiness.warningMessage.vi : reloadReadiness.warningMessage.en}
                </span>
              )}
              <Button
                type="button"
                size="sm"
                data-testid="banner-reload-page-btn"
                onClick={() => {
                  void refreshInterfaceAssetsBeforeReload().finally(() => {
                    window.location.reload();
                  });
                }}
              >
                <RefreshCw size={13} className="mr-1.5" />
                {t('lifecycle.actions.reloadPage')}
              </Button>
            </div>
          )}
          {operation?.state === 'planned' && onApprovePending && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={actionBusy}
              onClick={() => onApprovePending(operation)}
            >
              {t('lifecycle.actions.approvePending')}
            </Button>
          )}
          {operation?.state === 'approved' && operation.dispatch?.accepted === false && onRetryDispatch && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={actionBusy}
              onClick={() => onRetryDispatch(operation)}
            >
              {t('lifecycle.actions.retryDispatch')}
            </Button>
          )}
          {operation &&
            (operation.state === 'planned' || (operation.state === 'approved' && operation.dispatch?.accepted === false)) &&
            onCancelPending && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={actionBusy}
                onClick={() => onCancelPending(operation)}
              >
                {t('lifecycle.actions.cancelPending', 'Cancel Pending')}
              </Button>
            )}
          {operation?.state === 'recovery_required' && onReconcileReadiness && (
            <Button
              type="button"
              size="sm"
              disabled={actionBusy}
              onClick={() => onReconcileReadiness(operation)}
            >
              {t('lifecycle.recovery.verifyAndActivate', 'Verify & Activate')}
            </Button>
          )}
          {pollingExhausted && progress.active && onRefresh && (
            <Button type="button" size="sm" variant="outline" onClick={onRefresh}>
              <RefreshCw size={13} className="mr-1.5" />
              {t('lifecycle.actions.refreshStatus')}
            </Button>
          )}
        </div>
      </div>

      {(progress.active || progress.percent === 100) && (
        <div className="w-full h-2 rounded-full bg-black/10 dark:bg-white/10 overflow-hidden">
          {progress.indeterminate ? (
            <div className={`h-full w-2/5 rounded-full animate-pulse ${barStyle}`} />
          ) : (
            <div className={`h-full rounded-full transition-all duration-300 ${barStyle}`} style={{ width: `${progress.percent ?? 0}%` }} />
          )}
        </div>
      )}

      {progress.variant === 'error' && (
        <p className="text-xs opacity-90">
          {t('lifecycle.progress.safeFailureGuidance')}
        </p>
      )}
    </div>
  );
};
