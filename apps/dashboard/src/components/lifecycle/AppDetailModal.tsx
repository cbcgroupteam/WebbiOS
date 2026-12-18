import { useState } from 'react';
import { Box, ChevronDown, ChevronUp, ShieldCheck, X } from 'lucide-react';
import { Badge, Button } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import type { LifecycleOperationRecord, SanitizedMaterialSummary } from '../../utils/lifecycle-policy';
import { ReleaseNotesCard } from './ReleaseNotesCard';
import { MaterialEffectsSummary } from './MaterialEffectsSummary';

export interface AppDetailModalProps {
  open: boolean;
  onClose: () => void;
  slug: string;
  name: string;
  description?: string;
  version: string;
  installedVersion?: string | null;
  installedStatus?: string | null;
  materialPreview?: SanitizedMaterialSummary | null;
  latestOp?: LifecycleOperationRecord | null;
  primaryActionLabel?: string | null;
  primaryActionDisabled?: boolean;
  onPrimaryAction?: () => void;
  onEnable?: () => void;
  onDisable?: () => void;
  onUninstall?: () => void;
  onReinstall?: () => void;
  lifecycleActionBusy?: boolean;
  onReconcileReadiness?: (op: LifecycleOperationRecord) => void;
  onCancelUnclaimed?: (op: LifecycleOperationRecord) => void;
}

export function AppDetailModal({
  open,
  onClose,
  slug,
  name,
  description,
  version,
  installedVersion,
  installedStatus,
  materialPreview,
  latestOp,
  primaryActionLabel,
  primaryActionDisabled,
  onPrimaryAction,
  onEnable,
  onDisable,
  onUninstall,
  onReinstall,
  lifecycleActionBusy,
  onReconcileReadiness,
  onCancelUnclaimed,
}: AppDetailModalProps) {
  const { t } = useTranslation();
  const [showDiagnostics, setShowDiagnostics] = useState(false);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={name}
    >
      <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-700 rounded-xl shadow-xl w-full max-w-2xl max-h-[88vh] flex flex-col overflow-hidden">
        <div className="flex items-start justify-between gap-3 p-5 border-b border-cf-border dark:border-slate-800">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-11 h-11 rounded-lg bg-blue-50 dark:bg-slate-800 border border-blue-100 dark:border-slate-700 flex items-center justify-center text-blue-600 dark:text-blue-400 flex-shrink-0">
              <Box size={22} />
            </div>
            <div className="min-w-0">
              <h2 className="text-lg font-semibold text-cf-text dark:text-slate-100 truncate">{name}</h2>
              <div className="flex items-center gap-2 mt-0.5 text-xs text-cf-gray-text dark:text-slate-400">
                <span>v{version}</span>
                {installedVersion && (
                  <Badge variant={installedStatus === 'active' ? 'success' : 'default'}>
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

        <div className="p-5 overflow-y-auto space-y-4">
          {description && <p className="text-sm text-cf-text dark:text-slate-200 leading-relaxed">{description}</p>}

          {version !== 'unknown' && <ReleaseNotesCard productSlug={slug} version={version} compact />}

          {materialPreview && <MaterialEffectsSummary material={materialPreview} compact />}

          {latestOp?.state === 'recovery_required' && onReconcileReadiness && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/30 p-3.5 space-y-2">
              <p className="text-xs font-medium text-amber-800 dark:text-amber-200">
                {t(
                  'lifecycle.recovery.verifyPrompt',
                  'The application service was deployed but readiness verification was interrupted. Run a read-only verification to complete activation safely.'
                )}
              </p>
              <Button type="button" size="sm" onClick={() => onReconcileReadiness(latestOp)}>
                <ShieldCheck size={14} className="mr-1.5" />
                {t('lifecycle.recovery.verifyAndActivate', 'Verify & Activate')}
              </Button>
            </div>
          )}

          {latestOp && (latestOp.state === 'planned' || (latestOp.state === 'approved' && latestOp.dispatch?.accepted === false)) && onCancelUnclaimed && (
            <div className="flex items-center justify-between rounded-lg border border-cf-border dark:border-slate-800 p-3 text-xs">
              <span className="text-cf-gray-text dark:text-slate-400">
                {t('lifecycle.recovery.cancelPendingHint', 'Pending operation was not claimed by the executor.')}
              </span>
              <Button type="button" size="sm" variant="outline" onClick={() => onCancelUnclaimed(latestOp)}>
                {t('lifecycle.actions.cancelPending', 'Cancel Pending')}
              </Button>
            </div>
          )}

          <div className="border-t border-cf-border dark:border-slate-800 pt-3">
            <button
              type="button"
              onClick={() => setShowDiagnostics((v) => !v)}
              className="flex items-center gap-1.5 text-xs font-medium text-cf-gray-text hover:text-cf-text dark:text-slate-400 dark:hover:text-slate-200"
            >
              {showDiagnostics ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              {t('lifecycle.common.technicalDiagnostics', 'Technical Diagnostics (Operators)')}
            </button>
            {showDiagnostics && (
              <div className="mt-2 rounded-lg bg-gray-50 dark:bg-slate-950 border border-cf-border dark:border-slate-800 p-3 text-xs font-mono space-y-1 text-cf-gray-text dark:text-slate-400">
                <div>slug: {slug}</div>
                <div>targetVersion: {version}</div>
                {latestOp && (
                  <>
                    <div>opId: {latestOp.opId}</div>
                    <div>state: {latestOp.state}</div>
                    {latestOp.dispatch?.note && <div>dispatch: {latestOp.dispatch.note}</div>}
                    {latestOp.receipt?.failureMessage && <div>receipt: {latestOp.receipt.failureMessage}</div>}
                  </>
                )}
              </div>
            )}
          </div>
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
