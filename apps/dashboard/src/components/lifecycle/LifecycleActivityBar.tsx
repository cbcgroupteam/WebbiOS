import { useContext, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, X } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button, UI_ICON_STROKE } from '@webbios/ui';
import { SettingsOverlayOpenContext } from '../../App';
import { useLifecycle } from '../../contexts/LifecycleContext';
import {
  getLifecycleViewCopy,
  isOpenLifecycleView,
  isProblemLifecycleView,
} from '../../utils/recovery-actions';
import { getStepLabelForView } from './LifecycleStepProgress';
import { isSettingsDialogPath } from '../../utils/settings-routing';

/**
 * Compact floating lifecycle activity bar shown outside Settings.
 *
 * Reads strictly from `useLifecycle()`. Never fetches status endpoints itself and never maps
 * raw `op.state` to UI labels, so it can never contradict the Updates section or App Store.
 */
export function LifecycleActivityBar() {
  const { i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const isSettingsOpen = useContext(SettingsOverlayOpenContext);
  const lang: 'en' | 'vi' = i18n.language?.toLowerCase().startsWith('vi') ? 'vi' : 'en';

  const {
    canViewUpdates,
    canViewApps,
    recoveryForbidden,
    globalRecovery,
    executorUpgradeActive,
    clientPrep,
    connectionLost,
    lastSyncedAt,
    dismissedTerminalOpIds,
    dismissTerminalOp,
    isOperationDispatchRefused,
    isOperationUnapprovedPlan,
    getProductDisplayName,
  } = useLifecycle();

  // Track operations that were observed open during this browser session so we show
  // a dismissible completion/failure bar outside Settings when they finish, without
  // showing old historical terminal operations on fresh sign-in.
  const [seenOpenOpIds, setSeenOpenOpIds] = useState<string[]>([]);

  const opId = globalRecovery?.subject?.opId ?? null;
  const globalView = globalRecovery?.view ?? null;
  useEffect(() => {
    if (opId && globalView && isOpenLifecycleView(globalView)) {
      setSeenOpenOpIds((prev) => (prev.includes(opId) ? prev : [...prev, opId]));
    }
  }, [opId, globalView]);

  if (!canViewUpdates && !canViewApps) return null;
  if (recoveryForbidden) return null;

  // Hide the floating bar while the Settings dialog is open (Section 5.1: floating bar outside Settings)
  if (isSettingsOpen) {
    return null;
  }

  const openOperationInSettings = (targetOpId?: string | null) => {
    const query = targetOpId ? `?op=${encodeURIComponent(targetOpId)}` : '';
    const bg = isSettingsDialogPath(location.pathname)
      ? (location.state as { backgroundLocation?: typeof location } | null)?.backgroundLocation || {
          pathname: '/',
          search: '',
          hash: '',
          state: null,
          key: 'default',
        }
      : location;
    navigate(`/settings/updates${query}`, { state: { backgroundLocation: bg } });
  };

  // 1. Active Executor prerequisite upgrade (never shown as WebbiOS Core update — Section 3.1)
  if (executorUpgradeActive) {
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="lifecycle-activity-bar"
        data-lifecycle-view="executor_upgrade"
        className="fixed bottom-4 right-4 z-[60] max-w-[380px] rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] text-[var(--ws-ink)] shadow-[var(--ws-shadow-menu)] px-3.5 py-2.5 flex items-center gap-3"
      >
        <Loader2 className="w-[16px] h-[16px] animate-spin text-[var(--ws-brand)] flex-none" />
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-medium truncate">
            {lang === 'vi' ? 'Đang chuẩn bị hệ thống cập nhật' : 'Preparing the update system'}
          </div>
          <div className="text-[12px] text-[var(--ws-muted)] truncate">
            {lang === 'vi' ? 'Bạn có thể tiếp tục làm việc.' : 'You can keep working.'}
          </div>
        </div>
        {canViewUpdates && (
          <Button type="button" size="sm" variant="secondary" onClick={() => openOperationInSettings(null)}>
            {lang === 'vi' ? 'Xem' : 'View'}
          </Button>
        )}
      </div>
    );
  }

  // 2. Local step-1 preparation ("Prepare / Chuẩn bị")
  if (clientPrep.stage !== 'idle') {
    const targetName = getProductDisplayName(clientPrep.targetSlug, clientPrep.artifactType ?? undefined);
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="lifecycle-activity-bar"
        data-lifecycle-view="preparing"
        className="fixed bottom-4 right-4 z-[60] max-w-[380px] rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] text-[var(--ws-ink)] shadow-[var(--ws-shadow-menu)] px-3.5 py-2.5 flex items-center gap-3"
      >
        <Loader2 className="w-[16px] h-[16px] animate-spin text-[var(--ws-brand)] flex-none" />
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-medium truncate">
            {lang === 'vi' ? `Đang cập nhật ${targetName}` : `Updating ${targetName}`}
          </div>
          <div className="text-[12px] text-[var(--ws-muted)] truncate">
            {lang === 'vi' ? 'Chuẩn bị' : 'Prepare'}
          </div>
        </div>
        <Button type="button" size="sm" variant="secondary" onClick={() => openOperationInSettings(null)}>
          {lang === 'vi' ? 'Xem' : 'View'}
        </Button>
      </div>
    );
  }

  if (!globalRecovery || !globalRecovery.subject) return null;

  const view = globalRecovery.view;
  const isOpen = isOpenLifecycleView(view);
  const isProblem = isProblemLifecycleView(view);
  const wasSeenOpen = Boolean(opId && seenOpenOpIds.includes(opId));
  const isDismissed = Boolean(opId && dismissedTerminalOpIds.has(opId));

  // Show when open, or when blocking/needing recovery (and not dismissed), or when a session-observed op just ended (and not dismissed)
  const shouldShow =
    isOpen ||
    (Boolean(globalRecovery.blockedBy) && !isDismissed) ||
    (isProblem && wasSeenOpen && !isDismissed) ||
    (wasSeenOpen && !isDismissed && (view === 'succeeded' || view === 'closed' || view === 'cancelled'));

  if (!shouldShow) return null;

  const unapprovedPlan = view === 'waiting' && isOperationUnapprovedPlan(opId);
  const dispatchRefused = !unapprovedPlan && view === 'waiting' && isOperationDispatchRefused(opId);
  const targetName = getProductDisplayName(
    globalRecovery.subject.targetSlug,
    globalRecovery.subject.artifactType
  );
  const copy = getLifecycleViewCopy(globalRecovery, {
    dispatchRefused,
    unapprovedPlan,
    subjectDisplayName: targetName,
  });
  const stepLabel = !dispatchRefused && !unapprovedPlan ? getStepLabelForView(view, lang) : null;
  const isRunningActive =
    (view === 'waiting' && !dispatchRefused && !unapprovedPlan) || view === 'running' || view === 'finishing';

  const syncedTime =
    connectionLost && lastSyncedAt
      ? new Date(lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
      : null;

  const subtitle = syncedTime
    ? lang === 'vi'
      ? `Mất kết nối. Trạng thái lúc ${syncedTime}`
      : `Connection lost. State from ${syncedTime}`
    : stepLabel
      ? stepLabel
      : view === 'succeeded'
        ? lang === 'vi'
          ? `Phiên bản ${globalRecovery.subject.toVersion}`
          : `Version ${globalRecovery.subject.toVersion}`
        : copy.badge[lang];

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="lifecycle-activity-bar"
      data-lifecycle-view={view}
      data-op-id={opId ?? ''}
      className="fixed bottom-4 right-4 z-[60] max-w-[400px] rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] text-[var(--ws-ink)] shadow-[var(--ws-shadow-menu)] px-3.5 py-2.5 flex items-center gap-3"
    >
      {isRunningActive ? (
        <Loader2 className="w-[16px] h-[16px] animate-spin text-[var(--ws-brand)] flex-none" />
      ) : view === 'succeeded' ? (
        <CheckCircle2 className="w-[16px] h-[16px] text-[var(--ws-ok)] flex-none" />
      ) : (
        <AlertTriangle
          className={`w-[16px] h-[16px] flex-none ${
            copy.variant === 'error' ? 'text-[var(--ws-danger)]' : 'text-[var(--ws-warn)]'
          }`}
        />
      )}

      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] font-medium truncate text-[var(--ws-ink)]" data-testid="lifecycle-activity-title">
          {targetName} · {copy.title[lang]}
        </div>
        <div className="text-[12px] text-[var(--ws-muted)] truncate" data-testid="lifecycle-activity-subtitle">
          {subtitle}
        </div>
      </div>

      {canViewUpdates && (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="lifecycle-activity-view-btn"
          onClick={() => openOperationInSettings(opId)}
        >
          {lang === 'vi' ? 'Xem' : 'View'}
        </Button>
      )}

      {!isRunningActive && opId && (
        <button
          type="button"
          onClick={() => dismissTerminalOp(opId)}
          aria-label={lang === 'vi' ? 'Ẩn thông báo' : 'Dismiss'}
          data-testid="lifecycle-activity-dismiss-btn"
          className="w-[26px] h-[26px] ws-touch-icon rounded-[7px] flex items-center justify-center text-[var(--ws-muted)] hover:text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] flex-none"
        >
          <X className="w-[15px] h-[15px]" strokeWidth={UI_ICON_STROKE} />
        </button>
      )}
    </div>
  );
}
