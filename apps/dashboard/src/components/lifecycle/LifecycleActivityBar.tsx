import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Loader2, ArrowRight } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { webbios } from '../../api';
import { useAuth, hasRouteAccess } from '../../App';
import { isOperationActivelyPolling, mapOperationToProgress, type LifecycleOperationRecord } from '../../utils/lifecycle-policy';

/**
 * Compact persistent cross-route lifecycle activity bar (`F-10`).
 * Survives route navigation and browser reloads by polling authoritative Core operation journals.
 */
export function LifecycleActivityBar() {
  const { t } = useTranslation();
  const { user, permissions } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [trackedOp, setTrackedOp] = useState<LifecycleOperationRecord | null>(null);

  const canViewApps = hasRouteAccess(user, permissions, 'apps:view');
  const canViewUpdates = hasRouteAccess(user, permissions, 'settings:view');

  const pollActiveOperations = useCallback(async () => {
    if (!canViewApps && !canViewUpdates) return;
    const [appOpsRes, coreOpsRes] = await Promise.all([
      canViewApps ? webbios.client.get('/apps/operations').catch(() => null) : Promise.resolve(null),
      canViewUpdates ? webbios.client.get('/updates/operations').catch(() => null) : Promise.resolve(null),
    ]);
    const allOps: LifecycleOperationRecord[] = [
      ...(appOpsRes?.success && Array.isArray(appOpsRes.data) ? (appOpsRes.data as LifecycleOperationRecord[]) : []),
      ...(coreOpsRes?.success && Array.isArray(coreOpsRes.data) ? (coreOpsRes.data as LifecycleOperationRecord[]) : []),
    ];
    const active =
      allOps.find((op) => isOperationActivelyPolling(op)) ??
      allOps.find((op) => op.state === 'recovery_required') ??
      null;
    setTrackedOp(active);
  }, [canViewApps, canViewUpdates]);

  useEffect(() => {
    void pollActiveOperations();
  }, [pollActiveOperations, location.pathname]);

  useEffect(() => {
    if (!trackedOp || !isOperationActivelyPolling(trackedOp)) return;
    const timer = window.setInterval(() => {
      void pollActiveOperations();
    }, 5_000);
    return () => window.clearInterval(timer);
  }, [trackedOp, pollActiveOperations]);

  if (!trackedOp) return null;

  const isCore = trackedOp.operationType === 'core_update';
  const targetRoute = isCore ? '/webbios/updates' : '/apps/store';
  // Avoid duplicating the full banner when already on the target lifecycle page
  if (location.pathname === targetRoute || (!isCore && location.pathname === '/apps')) {
    return null;
  }

  const progress = mapOperationToProgress(trackedOp, 'idle');
  const isRecovery = trackedOp.state === 'recovery_required';

  return (
    <div
      role="status"
      aria-live="polite"
      className={`mb-4 rounded-lg border px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs ${
        isRecovery
          ? 'border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200'
          : 'border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-200'
      }`}
    >
      <div className="flex items-center gap-2 font-medium min-w-0">
        {isRecovery ? (
          <AlertTriangle size={14} className="flex-shrink-0" />
        ) : (
          <Loader2 size={14} className="animate-spin flex-shrink-0" />
        )}
        <span className="truncate">
          {isCore ? 'WebbiOS Core' : trackedOp.targetSlug}
          {trackedOp.targetVersion ? ` v${trackedOp.targetVersion}` : ''} — {t(progress.phaseKey)}
        </span>
      </div>
      <button
        type="button"
        onClick={() => navigate(targetRoute)}
        className="inline-flex items-center gap-1 font-semibold underline hover:opacity-80 flex-shrink-0"
      >
        <span>{t('lifecycle.activity.viewProgress', 'View details')}</span>
        <ArrowRight size={12} />
      </button>
    </div>
  );
}
