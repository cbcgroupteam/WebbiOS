import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Box,
  CheckCircle2,
  Loader2,
  MoreHorizontal,
  PauseCircle,
  RefreshCw,
} from 'lucide-react';
import { Button } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import type { SecondaryActionKind, UnifiedAppItem } from '../../utils/app-store-view-model';
import { OperationProgressBanner } from './OperationProgressBanner';
import type { ClientLifecycleStage, LifecycleOperationRecord } from '../../utils/lifecycle-policy';

export interface AppStoreCardProps {
  item: UnifiedAppItem;
  busy: boolean;
  canManageApps: boolean;
  clientStage: ClientLifecycleStage;
  pollingExhausted: boolean;
  onRefreshStatus: () => void;
  onOpenDetails: (slug: string) => void;
  onInstall: (item: UnifiedAppItem) => void;
  onUpdate: (item: UnifiedAppItem) => void;
  onReinstall: (item: UnifiedAppItem) => void;
  onEnable: (item: UnifiedAppItem) => void;
  onDisable: (item: UnifiedAppItem) => void;
  onUninstall: (item: UnifiedAppItem) => void;
  onReconcileReadiness: (op: LifecycleOperationRecord) => void;
  onCancelPending: (op: LifecycleOperationRecord) => void;
}

export function AppStoreCard({
  item,
  busy,
  canManageApps,
  clientStage,
  pollingExhausted,
  onRefreshStatus,
  onOpenDetails,
  onInstall,
  onUpdate,
  onReinstall,
  onEnable,
  onDisable,
  onUninstall,
  onReconcileReadiness,
  onCancelPending,
}: AppStoreCardProps) {
  const { t } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  const handleSecondary = (action: SecondaryActionKind) => {
    setMenuOpen(false);
    if (action === 'details') onOpenDetails(item.slug);
    else if (action === 'enable') onEnable(item);
    else if (action === 'disable') onDisable(item);
    else if (action === 'uninstall') onUninstall(item);
    else if (action === 'reinstall') onReinstall(item);
  };

  const renderStatus = () => {
    if (item.operationState === 'in_progress') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 dark:text-blue-400">
          <Loader2 size={13} className="animate-spin flex-shrink-0" />
          <span>{t('lifecycle.apps.status.inProgress', 'In progress')}</span>
        </span>
      );
    }
    if (item.operationState === 'recovery_required' || item.enabledState === 'recovery_required') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-600 dark:text-amber-400">
          <AlertTriangle size={13} className="flex-shrink-0" />
          <span>{t('lifecycle.apps.status.recoveryRequired', 'Recovery required')}</span>
        </span>
      );
    }
    if (item.updateAvailable) {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-600 dark:text-blue-400">
          <RefreshCw size={12} className="flex-shrink-0" />
          <span>{t('lifecycle.apps.status.updateAvailable', 'Update available')}</span>
        </span>
      );
    }
    if (item.installedState === 'installed' && item.enabledState === 'active') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-600 dark:text-emerald-400">
          <CheckCircle2 size={13} className="flex-shrink-0" />
          <span>{t('lifecycle.apps.status.active', 'Active')}</span>
        </span>
      );
    }
    if (item.installedState === 'installed' && item.enabledState === 'disabled') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-cf-gray-text dark:text-slate-400">
          <PauseCircle size={13} className="flex-shrink-0" />
          <span>{t('lifecycle.apps.status.disabled', 'Disabled')}</span>
        </span>
      );
    }
    if (item.installedState === 'uninstalled') {
      return (
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-cf-gray-text dark:text-slate-400">
          <span>{t('lifecycle.apps.status.uninstalled', 'Uninstalled')}</span>
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-cf-gray-text dark:text-slate-400">
        <span>{t('lifecycle.apps.status.available', 'Available')}</span>
      </span>
    );
  };

  const renderPrimaryAction = () => {
    const canInstallOrUpdate =
      canManageApps && !busy && !item.catalogRevoked && item.displayVersion !== 'unknown' && item.materialActionable;

    if (item.primaryAction === 'in_progress') {
      return (
        <Button type="button" size="sm" variant="outline" onClick={() => onOpenDetails(item.slug)}>
          {t('common.details', 'Details')}
        </Button>
      );
    }
    if (item.primaryAction === 'view_details_recovery') {
      return (
        <Button type="button" size="sm" variant="outline" onClick={() => onOpenDetails(item.slug)}>
          {t('lifecycle.apps.actions.viewDetails', 'View Details')}
        </Button>
      );
    }
    if (item.primaryAction === 'update') {
      return (
        <Button
          type="button"
          size="sm"
          disabled={!canInstallOrUpdate}
          onClick={() => onUpdate(item)}
        >
          {busy ? t('lifecycle.apps.actions.updating', 'Updating...') : t('lifecycle.apps.actions.updateShort', 'Update')}
        </Button>
      );
    }
    if (item.primaryAction === 'enable') {
      return (
        <Button
          type="button"
          size="sm"
          disabled={!canManageApps || busy}
          onClick={() => onEnable(item)}
        >
          {t('lifecycle.apps.actions.enable', 'Enable')}
        </Button>
      );
    }
    if (item.primaryAction === 'details') {
      return (
        <Button type="button" size="sm" variant="outline" onClick={() => onOpenDetails(item.slug)}>
          {t('common.details', 'Details')}
        </Button>
      );
    }
    if (item.primaryAction === 'reinstall') {
      return (
        <Button
          type="button"
          size="sm"
          disabled={!canInstallOrUpdate}
          onClick={() => onReinstall(item)}
        >
          {busy
            ? t('lifecycle.apps.actions.reinstalling', 'Reinstalling...')
            : t('lifecycle.apps.actions.reinstall', 'Reinstall')}
        </Button>
      );
    }
    return (
      <Button
        type="button"
        size="sm"
        disabled={!canInstallOrUpdate}
        onClick={() => onInstall(item)}
      >
        {busy
          ? t('lifecycle.apps.actions.installing', 'Installing...')
          : t('lifecycle.apps.actions.installShort', 'Install')}
      </Button>
    );
  };

  const secondaryLabel = (action: SecondaryActionKind): string => {
    switch (action) {
      case 'details':
        return t('common.details', 'Details');
      case 'enable':
        return t('lifecycle.apps.actions.enable', 'Enable');
      case 'disable':
        return t('lifecycle.apps.actions.disable', 'Disable');
      case 'uninstall':
        return t('lifecycle.apps.actions.uninstall', 'Uninstall');
      case 'reinstall':
        return t('lifecycle.apps.actions.reinstall', 'Reinstall');
    }
  };

  const showInlineOpBanner =
    item.operationState === 'in_progress' ||
    item.operationState === 'recovery_required' ||
    item.operationState === 'planned';

  return (
    <article
      className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-xl shadow-sm hover:shadow-md transition-shadow p-5 flex flex-col justify-between gap-4"
      aria-label={item.name}
    >
      <div className="space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-11 h-11 rounded-xl bg-blue-50 dark:bg-blue-950/50 border border-blue-100/80 dark:border-blue-900/60 flex items-center justify-center text-blue-600 dark:text-blue-400 flex-shrink-0">
              <Box size={22} strokeWidth={1.75} />
            </div>
            <div className="min-w-0 pt-0.5">
              <h3 className="text-[15px] font-semibold leading-snug text-cf-text dark:text-slate-100 break-words">
                {item.name}
              </h3>
              <p className="text-xs text-cf-gray-text dark:text-slate-400 mt-0.5">
                v{item.displayVersion}
                {item.updateAvailable && item.updateVersion ? ` → v${item.updateVersion}` : ''}
              </p>
            </div>
          </div>

          <div className="relative flex-shrink-0" ref={menuRef}>
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label={t('lifecycle.apps.actions.moreActions', { name: item.name, defaultValue: `More actions for ${item.name}` })}
              className="p-1.5 rounded-lg text-cf-gray-text dark:text-slate-400 hover:bg-gray-100 dark:hover:bg-slate-800 hover:text-cf-text dark:hover:text-slate-200 transition-colors"
            >
              <MoreHorizontal size={16} />
            </button>

            {menuOpen && (
              <div
                role="menu"
                className="absolute right-0 mt-1.5 w-44 rounded-lg bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-700 shadow-lg py-1 z-30"
              >
                {item.secondaryActions.map((action) => (
                  <button
                    key={action}
                    type="button"
                    role="menuitem"
                    disabled={busy}
                    onClick={() => handleSecondary(action)}
                    className={`w-full text-left px-3 py-2 text-xs font-medium transition-colors disabled:opacity-50 ${
                      action === 'uninstall'
                        ? 'text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30'
                        : 'text-cf-text dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-800'
                    }`}
                  >
                    {secondaryLabel(action)}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        <p className="text-[13px] leading-relaxed text-cf-gray-text dark:text-slate-400 line-clamp-2 min-h-[2.6rem]">
          {item.displayDescription || t('lifecycle.apps.noDescription', 'Official WebbiOS application.')}
        </p>

        {showInlineOpBanner && item.latestOp && (
          <OperationProgressBanner
            targetLabel={item.name}
            operation={item.latestOp}
            clientStage={busy ? clientStage : 'idle'}
            pollingExhausted={pollingExhausted}
            onRefresh={onRefreshStatus}
            onCancelPending={onCancelPending}
            onReconcileReadiness={onReconcileReadiness}
            actionBusy={busy}
          />
        )}
      </div>

      <div className="pt-3 border-t border-cf-border/60 dark:border-slate-800 flex items-center justify-between gap-2">
        <div className="min-w-0">{renderStatus()}</div>
        <div className="flex-shrink-0">{renderPrimaryAction()}</div>
      </div>
    </article>
  );
}
