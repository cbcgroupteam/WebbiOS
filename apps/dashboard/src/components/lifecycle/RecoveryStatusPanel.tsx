import { useState } from 'react';
import { Badge, Button, Card } from '@webbios/ui';
import {
  getLifecycleActionLabel,
  getLifecycleViewCopy,
  getReturnUnavailableReasonText,
  normalizeLifecycleSnapshot,
  type LifecycleRecoverySnapshot,
  type LifecycleView,
  type RecoveryAction,
} from '../../utils/recovery-actions';

export type { LifecycleRecoverySnapshot, LifecycleView, RecoveryAction };

export interface RecoverySecondaryAction {
  readonly label: string;
  readonly onClick: () => Promise<void> | void;
  readonly testId?: string;
  readonly variant?: 'secondary' | 'outline' | 'danger';
  readonly disabled?: boolean;
}

export interface RecoveryStatusPanelProps {
  readonly snapshot: LifecycleRecoverySnapshot;
  readonly lang?: 'en' | 'vi';
  readonly busy?: boolean;
  readonly readOnly?: boolean;
  readonly dispatchRefused?: boolean;
  readonly subjectDisplayName?: string | null;
  readonly pollingNotice?: string | null;
  readonly statusMessage?: string | null;
  readonly technicalError?: { readonly code?: string | null; readonly detail?: string | null } | null;
  readonly extraTechnicalDetails?: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly hideActions?: ReadonlyArray<NonNullable<RecoveryAction>>;
  readonly secondaryAction?: RecoverySecondaryAction | null;
  readonly onAction?: (action: NonNullable<RecoveryAction>, snapshot: LifecycleRecoverySnapshot) => Promise<void> | void;
  readonly onCheckAgain?: () => Promise<void> | void;
}

export function RecoveryStatusPanel({
  snapshot,
  lang = 'en',
  busy = false,
  readOnly = false,
  dispatchRefused = false,
  subjectDisplayName = null,
  pollingNotice = null,
  statusMessage = null,
  technicalError = null,
  extraTechnicalDetails,
  hideActions,
  secondaryAction = null,
  onAction,
  onCheckAgain,
}: RecoveryStatusPanelProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [confirmReturnOpen, setConfirmReturnOpen] = useState(false);
  const safeSnapshot = normalizeLifecycleSnapshot(snapshot);
  const copy = getLifecycleViewCopy(safeSnapshot, { dispatchRefused, subjectDisplayName });
  const rawAction = safeSnapshot.action;
  const primaryAction =
    readOnly || !rawAction || hideActions?.includes(rawAction) ? null : rawAction;
  const canReturnPrevious =
    !readOnly &&
    Boolean(onAction) &&
    !hideActions?.includes('return_previous') &&
    Boolean(safeSnapshot.furtherActions?.includes('return_previous'));
  const returnReasonText =
    !canReturnPrevious &&
    (safeSnapshot.view === 'recovery_mixed' ||
      safeSnapshot.view === 'recovery_new' ||
      safeSnapshot.view === 'recovery_app') &&
    safeSnapshot.returnUnavailableReason
      ? getReturnUnavailableReasonText(safeSnapshot.returnUnavailableReason, lang)
      : null;

  const handlePrimaryClick = () => {
    if (!primaryAction || busy || readOnly) return;
    if (primaryAction === 'check_again' && onCheckAgain) {
      void onCheckAgain();
      return;
    }
    if (onAction) {
      void onAction(primaryAction, safeSnapshot);
    }
  };

  // Section 5.1: Show "Step x of y" ONLY during active progress when the server returns both stepNumber and totalSteps.
  const hasServerStepCounter =
    (safeSnapshot.view === 'running' || safeSnapshot.view === 'finishing') &&
    safeSnapshot.progress !== null &&
    safeSnapshot.progress.stepNumber !== null &&
    safeSnapshot.progress.totalSteps !== null;
  const progressText = hasServerStepCounter
    ? lang === 'vi'
      ? `Bước ${safeSnapshot.progress!.stepNumber} / ${safeSnapshot.progress!.totalSteps}`
      : `Step ${safeSnapshot.progress!.stepNumber} of ${safeSnapshot.progress!.totalSteps}`
    : null;

  const toneBoxClass =
    copy.variant === 'error'
      ? 'border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] text-[var(--ws-ink)]'
      : copy.variant === 'warning'
        ? 'border-[var(--ws-warn-border)] bg-[var(--ws-warn-bg)] text-[var(--ws-ink)]'
        : copy.variant === 'success'
          ? 'border-[var(--ws-ok-border)] bg-[var(--ws-ok-bg)] text-[var(--ws-ink)]'
          : 'border-[var(--ws-line)] bg-[var(--ws-fill)] text-[var(--ws-ink)]';

  return (
    <Card
      collapsible={false}
      className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] text-[var(--ws-ink)] shadow-none"
      data-testid="recovery-status-panel"
      data-lifecycle-view={safeSnapshot.view}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1.5 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={copy.variant} data-testid="recovery-view-badge">
              {copy.badge[lang]}
            </Badge>
            {safeSnapshot.subject && (() => {
              const isFirstInstall =
                safeSnapshot.subject.artifactType === 'app' &&
                safeSnapshot.subject.operationType === 'install';
              const displayFrom = isFirstInstall ? null : safeSnapshot.subject.fromVersion;
              return (
                <span className="text-[13px] text-[var(--ws-muted)]">
                  {subjectDisplayName ||
                    (safeSnapshot.subject.artifactType === 'core' ? 'WebbiOS Core' : safeSnapshot.subject.targetSlug)}
                  {displayFrom
                    ? ` ${displayFrom} → ${safeSnapshot.subject.toVersion}`
                    : safeSnapshot.subject.toVersion
                      ? ` ${safeSnapshot.subject.toVersion}`
                      : ''}
                </span>
              );
            })()}
          </div>
          <h2
            className="text-[16px] font-semibold leading-[1.35] text-[var(--ws-ink)]"
            data-testid="recovery-view-title"
          >
            {copy.title[lang]}
          </h2>
          <p className="text-[14px] text-[var(--ws-muted)]">{copy.description[lang]}</p>
        </div>
      </div>

      {copy.threeAnswers && (
        <dl
          className={`rounded-[10px] border p-3.5 space-y-2.5 text-[13.5px] ${toneBoxClass}`}
          data-testid="recovery-three-answers"
        >
          <div className="space-y-0.5">
            <dt className="text-[12px] font-medium text-[var(--ws-muted)]">
              {lang === 'vi' ? 'Chuyện gì xảy ra' : 'What happened'}
            </dt>
            <dd className="text-[var(--ws-ink)]">{copy.threeAnswers.whatHappened[lang]}</dd>
          </div>
          <div className="space-y-0.5">
            <dt className="text-[12px] font-medium text-[var(--ws-muted)]">
              {lang === 'vi' ? 'Hệ thống còn dùng được không' : 'Does the system still work'}
            </dt>
            <dd className="text-[var(--ws-ink)]">{copy.threeAnswers.stillWorks[lang]}</dd>
          </div>
          <div className="space-y-0.5">
            <dt className="text-[12px] font-medium text-[var(--ws-muted)]">
              {lang === 'vi' ? 'Bước tiếp theo' : 'What to do next'}
            </dt>
            <dd className="text-[var(--ws-ink)]">{copy.threeAnswers.nextStep[lang]}</dd>
          </div>
        </dl>
      )}

      {progressText && (
        <div
          className="text-[13px] font-medium text-[var(--ws-muted)]"
          data-testid="recovery-progress-text"
        >
          {progressText}
        </div>
      )}

      {pollingNotice && (
        <div
          className="rounded-[10px] border border-[var(--ws-warn-border)] bg-[var(--ws-warn-bg)] px-3 py-2 text-[13px] text-[var(--ws-warn)] flex items-center justify-between gap-2"
          data-testid="recovery-polling-notice"
        >
          <span>{pollingNotice}</span>
          {onCheckAgain && !readOnly && (
            <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void onCheckAgain()}>
              {lang === 'vi' ? 'Kiểm tra lại' : 'Check again'}
            </Button>
          )}
        </div>
      )}

      {statusMessage && (
        <div
          role="status"
          className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-fill)] px-3 py-2 text-[13px] text-[var(--ws-ink)]"
          data-testid="recovery-status-message"
        >
          {statusMessage}
        </div>
      )}

      {((primaryAction && (onAction || (primaryAction === 'check_again' && onCheckAgain))) ||
        canReturnPrevious ||
        (secondaryAction && !readOnly)) && (
        <div className="pt-1 flex flex-wrap items-center gap-2.5">
          {primaryAction && (onAction || (primaryAction === 'check_again' && onCheckAgain)) && (
            <Button
              type="button"
              variant={copy.variant === 'error' ? 'danger' : 'primary'}
              disabled={busy}
              onClick={handlePrimaryClick}
              data-testid="recovery-primary-action"
              data-recovery-action={primaryAction}
            >
              {busy
                ? lang === 'vi'
                  ? 'Đang xử lý...'
                  : 'Working...'
                : getLifecycleActionLabel(primaryAction, lang)}
            </Button>
          )}
          {canReturnPrevious && !confirmReturnOpen && (
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={() => setConfirmReturnOpen(true)}
              data-testid="recovery-return-previous-action"
              data-recovery-action="return_previous"
            >
              {getLifecycleActionLabel('return_previous', lang)}
            </Button>
          )}
          {secondaryAction && !readOnly && (
            <Button
              type="button"
              variant={secondaryAction.variant ?? 'secondary'}
              disabled={busy || secondaryAction.disabled}
              onClick={() => void secondaryAction.onClick()}
              data-testid={secondaryAction.testId ?? 'recovery-secondary-action'}
            >
              {secondaryAction.label}
            </Button>
          )}
        </div>
      )}

      {canReturnPrevious && confirmReturnOpen && (
        <div
          className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-fill)] p-3 space-y-2.5 text-[13px]"
          data-testid="recovery-return-confirm"
        >
          <p className="text-[var(--ws-ink)]">
            {lang === 'vi'
              ? 'Dữ liệu được giữ nguyên. Trang sẽ chạy lại phiên bản trước.'
              : 'Data stays safe. The site will run the previous version again.'}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="primary"
              disabled={busy}
              onClick={() => {
                setConfirmReturnOpen(false);
                void onAction?.('return_previous', safeSnapshot);
              }}
              data-testid="recovery-return-confirm-btn"
            >
              {lang === 'vi' ? 'Xác nhận quay về' : 'Confirm return'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => setConfirmReturnOpen(false)}
              data-testid="recovery-return-cancel-btn"
            >
              {lang === 'vi' ? 'Hủy' : 'Cancel'}
            </Button>
          </div>
        </div>
      )}

      {returnReasonText && (
        <p
          className="text-[13px] text-[var(--ws-muted)]"
          data-testid="recovery-return-unavailable-reason"
        >
          {returnReasonText}
        </p>
      )}

      <details
        className="pt-2.5 border-t border-[var(--ws-line)] text-[13px] text-[var(--ws-muted)]"
        open={detailsOpen}
        onToggle={(e) => setDetailsOpen((e.currentTarget as HTMLDetailsElement).open)}
        data-testid="recovery-technical-details"
      >
        <summary className="cursor-pointer select-none font-medium text-[var(--ws-muted)] hover:text-[var(--ws-ink)] transition-colors">
          {lang === 'vi' ? 'Chi tiết kỹ thuật' : 'Technical details'}
        </summary>
        {detailsOpen && (
          <dl className="mt-2.5 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 font-mono text-[12px] break-all">
            <div>
              <dt className="text-[var(--ws-muted)]">view</dt>
              <dd className="text-[var(--ws-ink)]">{safeSnapshot.view}</dd>
            </div>
            {safeSnapshot.subject && (
              <>
                <div>
                  <dt className="text-[var(--ws-muted)]">opId</dt>
                  <dd className="text-[var(--ws-ink)]">{safeSnapshot.subject.opId}</dd>
                </div>
                <div>
                  <dt className="text-[var(--ws-muted)]">planHash</dt>
                  <dd className="text-[var(--ws-ink)]">{safeSnapshot.subject.planHash}</dd>
                </div>
              </>
            )}
            {safeSnapshot.observation && (
              <>
                <div>
                  <dt className="text-[var(--ws-muted)]">execution</dt>
                  <dd className="text-[var(--ws-ink)]">
                    {safeSnapshot.observation.execution} ({safeSnapshot.observation.chainStatus})
                  </dd>
                </div>
                <div>
                  <dt className="text-[var(--ws-muted)]">checkedAt</dt>
                  <dd className="text-[var(--ws-ink)]">{safeSnapshot.observation.checkedAt}</dd>
                </div>
              </>
            )}
            {safeSnapshot.liveDashboard && (
              <div>
                <dt className="text-[var(--ws-muted)]">liveDashboard</dt>
                <dd className="text-[var(--ws-ink)]">
                  {safeSnapshot.liveDashboard.version ?? 'unknown'} / {safeSnapshot.liveDashboard.digest ?? 'unknown'}
                </dd>
              </div>
            )}
            {extraTechnicalDetails?.map((item) => (
              <div key={item.label}>
                <dt className="text-[var(--ws-muted)]">{item.label}</dt>
                <dd className="text-[var(--ws-ink)]">{item.value}</dd>
              </div>
            ))}
            {technicalError && (technicalError.code || technicalError.detail) && (
              <div className="sm:col-span-2">
                <dt className="text-[var(--ws-muted)]">lastError</dt>
                <dd className="text-[var(--ws-ink)]">
                  {[technicalError.code, technicalError.detail].filter(Boolean).join(': ')}
                </dd>
              </div>
            )}
          </dl>
        )}
      </details>
    </Card>
  );
}
