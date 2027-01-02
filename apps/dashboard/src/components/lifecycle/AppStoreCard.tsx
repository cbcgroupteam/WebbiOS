import { Loader2, MoreHorizontal } from 'lucide-react';
import { Badge, Button, Menu, MenuItem, MenuSeparator, UI_ICON_STROKE } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import { WORKSPACE_AI_PROVIDER_APP_SLUG } from '../../services/aiWorkspaceService';
import type { SecondaryActionKind, UnifiedAppItem } from '../../utils/app-store-view-model';
import {
  getLifecycleViewCopy,
  isOpenLifecycleView,
  isProblemLifecycleView,
  type LifecycleRecoverySnapshot,
} from '../../utils/recovery-actions';
import { AppIconBadge } from './AppIconBadge';

export interface AppStoreCardProps {
  readonly item: UnifiedAppItem;
  readonly snapshot: LifecycleRecoverySnapshot | null;
  readonly lang: 'en' | 'vi';
  readonly busy: boolean;
  readonly canManageApps: boolean;
  readonly recoveryForbidden?: boolean;
  readonly unapprovedPlan?: boolean;
  readonly dispatchRefused?: boolean;
  readonly blockedReason?: string | null;
  readonly openAppPath?: string | null;
  readonly menusReady?: boolean;
  readonly isOwner?: boolean;
  readonly onOpenApp?: (path: string) => void;
  readonly onOpenAiSettings?: () => void;
  readonly onOpenDetails: (slug: string) => void;
  readonly onOpenOperation: (slug: string, opId: string) => void;
  readonly onInstall: (item: UnifiedAppItem) => void;
  readonly onUpdate: (item: UnifiedAppItem) => void;
  readonly onReinstall: (item: UnifiedAppItem) => void;
  readonly onEnable: (item: UnifiedAppItem) => void;
  readonly onDisable: (item: UnifiedAppItem) => void;
  readonly onUninstall: (item: UnifiedAppItem) => void;
}

export function AppStoreCard({
  item,
  snapshot,
  lang,
  busy,
  canManageApps,
  recoveryForbidden = false,
  unapprovedPlan = false,
  dispatchRefused = false,
  blockedReason = null,
  openAppPath = null,
  menusReady = false,
  isOwner = false,
  onOpenApp,
  onOpenAiSettings,
  onOpenDetails,
  onOpenOperation,
  onInstall,
  onUpdate,
  onReinstall,
  onEnable,
  onDisable,
  onUninstall,
}: AppStoreCardProps) {
  const { t } = useTranslation();

  const snapView = snapshot?.view ?? null;
  const snapOpId = snapshot?.subject?.opId ?? item.latestOp?.opId ?? null;
  const isSnapOpen = snapView !== null && isOpenLifecycleView(snapView);
  const isSnapProblem = snapView !== null && isProblemLifecycleView(snapView);
  const snapCopy = snapshot
    ? getLifecycleViewCopy(snapshot, {
        dispatchRefused,
        unapprovedPlan,
        subjectDisplayName: item.name,
      })
    : null;

  const isBlocked = Boolean(blockedReason);

  const handleSecondary = (action: SecondaryActionKind) => {
    if (action === 'details') onOpenDetails(item.slug);
    else if (action === 'enable') onEnable(item);
    else if (action === 'disable') onDisable(item);
    else if (action === 'uninstall') onUninstall(item);
    else if (action === 'reinstall') onReinstall(item);
  };

  const secondaryLabel = (action: SecondaryActionKind): string => {
    switch (action) {
      case 'details':
        return t('common.details', 'Details');
      case 'enable':
        return lang === 'vi' ? 'Bật lại' : 'Turn on';
      case 'disable':
        return lang === 'vi' ? 'Tắt' : 'Turn off';
      case 'uninstall':
        return lang === 'vi' ? 'Gỡ bỏ' : 'Remove';
      case 'reinstall':
        return lang === 'vi' ? 'Cài lại' : 'Reinstall';
    }
  };

  const hasOpenableScreen =
    item.installedState === 'installed' &&
    item.enabledState === 'active' &&
    menusReady &&
    Boolean(openAppPath);

  const isUpdateButtonShown =
    item.updateAvailable &&
    !isSnapOpen &&
    !isSnapProblem &&
    !(recoveryForbidden && item.latestOp && !snapshot);

  const statusBadge = (() => {
    if (recoveryForbidden && item.latestOp && item.installedState !== 'installed') {
      return {
        label: lang === 'vi' ? 'Cần quản trị viên kiểm tra' : 'Admin check needed',
        variant: 'outline' as const,
      };
    }
    if ((isSnapOpen || isSnapProblem) && snapCopy) {
      return {
        label: snapCopy.badge[lang],
        variant: snapCopy.variant,
      };
    }
    if (item.installedState === 'installed' && item.enabledState === 'disabled') {
      return {
        label: lang === 'vi' ? 'Đã tắt' : 'Off',
        variant: 'warning' as const,
      };
    }
    if (isUpdateButtonShown) {
      return null;
    }
    if (item.updateAvailable) {
      return {
        label: lang === 'vi' ? 'Có bản mới' : 'Update available',
        variant: 'info' as const,
      };
    }
    if (item.installedState === 'installed' && item.enabledState === 'active') {
      return {
        label: lang === 'vi' ? 'Đang bật' : 'Active',
        variant: 'success' as const,
      };
    }
    if (item.installedState === 'uninstalled') {
      return {
        label: lang === 'vi' ? 'Đã gỡ' : 'Removed',
        variant: 'outline' as const,
      };
    }
    return {
      label: lang === 'vi' ? 'Sẵn sàng cài' : 'Available',
      variant: 'outline' as const,
    };
  })();

  const renderPrimaryAction = () => {
    if (recoveryForbidden && item.latestOp && !snapshot) {
      return (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="min-h-[42px] min-[761px]:min-h-[28px]"
          data-testid={`app-store-card-primary-${item.slug}`}
          onClick={() => onOpenDetails(item.slug)}
        >
          {t('common.details', 'Details')}
        </Button>
      );
    }

    if (isSnapOpen && snapOpId) {
      const showProblem = unapprovedPlan || dispatchRefused || snapView === 'not_responding';
      return (
        <Button
          type="button"
          size="sm"
          variant={showProblem ? 'danger' : 'secondary'}
          className="min-h-[42px] min-[761px]:min-h-[28px]"
          data-testid={`app-store-card-primary-${item.slug}`}
          onClick={() => onOpenOperation(item.slug, snapOpId)}
        >
          {!showProblem && <Loader2 className="w-[14px] h-[14px] animate-spin" />}
          <span>
            {showProblem
              ? lang === 'vi'
                ? 'Xem vấn đề'
                : 'View problem'
              : lang === 'vi'
                ? 'Xem tiến trình'
                : 'View progress'}
          </span>
        </Button>
      );
    }

    if (isSnapProblem && snapOpId) {
      return (
        <Button
          type="button"
          size="sm"
          variant={snapCopy?.variant === 'error' ? 'danger' : 'secondary'}
          className="min-h-[42px] min-[761px]:min-h-[28px]"
          data-testid={`app-store-card-primary-${item.slug}`}
          onClick={() => onOpenOperation(item.slug, snapOpId)}
        >
          {lang === 'vi' ? 'Xem vấn đề' : 'View problem'}
        </Button>
      );
    }

    const canInstallOrUpdate =
      canManageApps &&
      !busy &&
      !isBlocked &&
      !item.catalogRevoked &&
      item.displayVersion !== 'unknown' &&
      item.materialActionable;

    if (item.updateAvailable) {
      return (
        <>
          <Button
            type="button"
            size="sm"
            variant="primary"
            className="min-h-[42px] min-[761px]:min-h-[28px]"
            disabled={!canInstallOrUpdate}
            data-testid={`app-store-card-primary-${item.slug}`}
            onClick={() => onUpdate(item)}
          >
            {lang === 'vi' ? 'Cập nhật' : 'Update'}
          </Button>
          {hasOpenableScreen && openAppPath && onOpenApp && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="min-h-[42px] min-[761px]:min-h-[28px]"
              data-testid={`app-store-card-open-${item.slug}`}
              onClick={() => onOpenApp(openAppPath)}
            >
              {lang === 'vi' ? 'Vào ứng dụng' : 'Open app'}
            </Button>
          )}
        </>
      );
    }

    if (item.installedState === 'installed' && item.enabledState === 'disabled') {
      if (canManageApps) {
        return (
          <Button
            type="button"
            size="sm"
            variant="primary"
            className="min-h-[42px] min-[761px]:min-h-[28px]"
            disabled={busy || isBlocked}
            data-testid={`app-store-card-primary-${item.slug}`}
            onClick={() => onEnable(item)}
          >
            {lang === 'vi' ? 'Bật lại' : 'Turn on'}
          </Button>
        );
      }
      return (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="min-h-[42px] min-[761px]:min-h-[28px]"
          data-testid={`app-store-card-primary-${item.slug}`}
          onClick={() => onOpenDetails(item.slug)}
        >
          {t('common.details', 'Details')}
        </Button>
      );
    }

    if (item.installedState === 'installed' && item.enabledState === 'active') {
      if (hasOpenableScreen && openAppPath && onOpenApp) {
        return (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="min-h-[42px] min-[761px]:min-h-[28px]"
            data-testid={`app-store-card-open-${item.slug}`}
            onClick={() => onOpenApp(openAppPath)}
          >
            {lang === 'vi' ? 'Vào ứng dụng' : 'Open app'}
          </Button>
        );
      }
      if (
        menusReady &&
        !openAppPath &&
        item.slug === WORKSPACE_AI_PROVIDER_APP_SLUG &&
        isOwner &&
        onOpenAiSettings
      ) {
        return (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="min-h-[42px] min-[761px]:min-h-[28px]"
            data-testid={`app-store-card-ai-settings-${item.slug}`}
            onClick={onOpenAiSettings}
          >
            {lang === 'vi' ? 'Cài đặt AI' : 'AI settings'}
          </Button>
        );
      }
      return (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="min-h-[42px] min-[761px]:min-h-[28px]"
          data-testid={`app-store-card-primary-${item.slug}`}
          onClick={() => onOpenDetails(item.slug)}
        >
          {t('common.details', 'Details')}
        </Button>
      );
    }

    if (item.installedState === 'uninstalled') {
      return (
        <Button
          type="button"
          size="sm"
          variant="primary"
          className="min-h-[42px] min-[761px]:min-h-[28px]"
          disabled={!canInstallOrUpdate}
          data-testid={`app-store-card-primary-${item.slug}`}
          onClick={() => onReinstall(item)}
        >
          {lang === 'vi' ? 'Cài lại' : 'Reinstall'}
        </Button>
      );
    }

    return (
      <Button
        type="button"
        size="sm"
        variant="primary"
        className="min-h-[42px] min-[761px]:min-h-[28px]"
        disabled={!canInstallOrUpdate}
        data-testid={`app-store-card-primary-${item.slug}`}
        onClick={() => onInstall(item)}
      >
        {lang === 'vi' ? 'Xem và cài đặt' : 'Review and install'}
      </Button>
    );
  };

  const nonDangerActions = item.secondaryActions.filter((a) => a !== 'uninstall');
  const hasRemoveAction = item.secondaryActions.includes('uninstall') && !isSnapOpen && !isSnapProblem;

  return (
    <article
      data-testid={`app-store-card-${item.slug}`}
      data-lifecycle-view={snapView ?? 'idle'}
      className="rounded-[13px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 flex flex-col justify-between gap-4 h-full transition-colors"
      aria-label={item.name}
    >
      <div className="space-y-3">
        <div className="flex items-start justify-between gap-2">
          <AppIconBadge icon={item.icon} iconBgColor={item.iconBgColor} size="md" />

          <Menu
            align="right"
            ariaLabel={t('lifecycle.apps.actions.moreActions', {
              name: item.name,
              defaultValue: `More actions for ${item.name}`,
            })}
            trigger={
              <button
                type="button"
                data-testid={`app-store-card-menu-${item.slug}`}
                aria-label={t('lifecycle.apps.actions.moreActions', {
                  name: item.name,
                  defaultValue: `More actions for ${item.name}`,
                })}
                className="min-w-[42px] min-h-[42px] min-[761px]:min-w-[28px] min-[761px]:min-h-[28px] min-[761px]:w-[28px] min-[761px]:h-[28px] ws-touch-icon rounded-[8px] flex items-center justify-center text-[var(--ws-muted)] hover:bg-[var(--ws-hover)] hover:text-[var(--ws-ink)] transition-colors"
              >
                <MoreHorizontal className="w-[16px] h-[16px]" strokeWidth={UI_ICON_STROKE} />
              </button>
            }
          >
            {nonDangerActions.map((action) => (
              <MenuItem
                key={action}
                disabled={busy || ((action === 'enable' || action === 'disable' || action === 'reinstall') && (isSnapOpen || isSnapProblem || isBlocked))}
                onClick={() => handleSecondary(action)}
              >
                {secondaryLabel(action)}
              </MenuItem>
            ))}
            {hasRemoveAction && (
              <>
                {nonDangerActions.length > 0 && <MenuSeparator />}
                <MenuItem
                  variant="danger"
                  disabled={busy || isBlocked}
                  onClick={() => handleSecondary('uninstall')}
                >
                  {secondaryLabel('uninstall')}
                </MenuItem>
              </>
            )}
          </Menu>
        </div>

        <div className="min-w-0 space-y-0.5">
          <h3 className="text-[15px] font-semibold leading-snug text-[var(--ws-ink)] break-words">
            {item.name}
          </h3>
          <p className="text-[13px] text-[var(--ws-muted)] truncate">{item.developerName}</p>
        </div>

        <p className="text-[13.5px] leading-relaxed text-[var(--ws-muted)] line-clamp-2 min-h-[2.6rem]">
          {item.displayDescription || t('lifecycle.apps.noDescription', 'Official WebbiOS application.')}
        </p>

        {recoveryForbidden && item.latestOp && (
          <p className="text-[12.5px] text-[var(--ws-muted)]" data-testid={`app-store-card-forbidden-${item.slug}`}>
            {lang === 'vi'
              ? 'Quản trị viên cần kiểm tra thao tác này.'
              : 'An administrator must check this operation.'}
          </p>
        )}

        {blockedReason && !isSnapOpen && !isSnapProblem && (
          <p className="text-[12px] text-[var(--ws-muted)]" data-testid={`app-store-card-blocked-${item.slug}`}>
            {blockedReason}
          </p>
        )}
      </div>

      <div className="pt-3 border-t border-[var(--ws-line-soft)] flex flex-wrap items-center justify-between gap-2">
        {statusBadge && (
          <div className="min-w-0">
            <Badge variant={statusBadge.variant} data-testid={`app-store-card-badge-${item.slug}`}>
              {statusBadge.label}
            </Badge>
          </div>
        )}
        <div className={`flex flex-wrap items-center gap-2 ${statusBadge ? 'ml-auto justify-end' : 'w-full justify-end'}`}>
          {renderPrimaryAction()}
        </div>
      </div>
    </article>
  );
}
