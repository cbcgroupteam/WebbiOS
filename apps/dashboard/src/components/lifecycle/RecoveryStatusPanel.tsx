import { useState } from 'react';
import { Badge, Button, Card } from '@webbios/ui';

export type LifecycleView =
  | 'idle'
  | 'waiting'
  | 'not_started'
  | 'running'
  | 'finishing'
  | 'not_responding'
  | 'recovery_old'
  | 'recovery_new'
  | 'recovery_mixed'
  | 'recovery_app'
  | 'recovery_unknown'
  | 'succeeded'
  | 'failed_unchanged'
  | 'closed'
  | 'cancelled';

export type RecoveryAction =
  | 'update'
  | 'check_again'
  | 'cancel'
  | 'try_again'
  | 'close_old'
  | 'confirm_new'
  | 'finish_update'
  | 'close_failed_app'
  | null;

export interface LifecycleRecoverySnapshot {
  readonly schemaVersion: '1.0.0';
  readonly view: LifecycleView;
  readonly subject: {
    readonly opId: string;
    readonly operationType: string;
    readonly artifactType: 'core' | 'app';
    readonly targetSlug: string;
    readonly fromVersion: string | null;
    readonly toVersion: string;
    readonly planHash: string;
  } | null;
  readonly progress: {
    readonly currentStep: string | null;
    readonly stepNumber: number | null;
    readonly totalSteps: number | null;
    readonly startedAt: string | null;
    readonly lastHeartbeatAt: string | null;
  } | null;
  readonly releaseCheck: {
    readonly status: 'up_to_date' | 'available' | 'failed' | 'not_checked';
    readonly checkedAt: string | null;
  };
  readonly blockedBy: { readonly subject: NonNullable<LifecycleRecoverySnapshot['subject']>; readonly view: LifecycleView } | null;
  readonly liveDashboard: { readonly version: string | null; readonly digest: string | null } | null;
  readonly action: RecoveryAction;
  readonly observation: {
    readonly execution: 'running' | 'stopped' | 'unknown';
    readonly chainStatus: string;
    readonly checkedAt: string;
    readonly lastCompletedStep: string | null;
    readonly uncertainStep: string | null;
    readonly live?: {
      readonly dashboard?: {
        readonly status: 'verified' | 'unknown';
        readonly dashboardReleaseDigest?: string;
        readonly configVersion?: number;
        readonly reason?: string;
      };
    };
  } | null;
}

export interface RecoveryStatusPanelProps {
  readonly snapshot: LifecycleRecoverySnapshot;
  readonly lang?: 'en' | 'vi';
  readonly busy?: boolean;
  readonly pollingNotice?: string | null;
  readonly statusMessage?: string | null;
  readonly technicalError?: { readonly code?: string | null; readonly detail?: string | null } | null;
  readonly hideActions?: ReadonlyArray<NonNullable<RecoveryAction>>;
  readonly onAction?: (action: NonNullable<RecoveryAction>, snapshot: LifecycleRecoverySnapshot) => Promise<void> | void;
  readonly onCheckAgain?: () => Promise<void> | void;
}

interface ViewCopy {
  readonly badge: { readonly en: string; readonly vi: string };
  readonly variant: 'default' | 'success' | 'warning' | 'error' | 'outline';
  readonly title: { readonly en: string; readonly vi: string };
  readonly description: { readonly en: string; readonly vi: string };
}

function getCopyForSnapshot(snapshot: LifecycleRecoverySnapshot): ViewCopy {
  const toVer = snapshot.subject?.toVersion ?? '';
  const isApp = snapshot.subject?.artifactType === 'app';

  switch (snapshot.view) {
    case 'idle': {
      if (snapshot.releaseCheck.status === 'available') {
        return {
          badge: { en: 'Update available', vi: 'Có bản cập nhật mới' },
          variant: 'default',
          title: { en: 'A new update is available', vi: 'Đã có bản cập nhật mới' },
          description: {
            en: 'Your system is aligned and ready to update when you are.',
            vi: 'Hệ thống đang đồng bộ và sẵn sàng cập nhật bất cứ lúc nào.',
          },
        };
      }
      if (snapshot.releaseCheck.status === 'failed') {
        return {
          badge: { en: 'Check failed', vi: 'Không kiểm tra được' },
          variant: 'outline',
          title: { en: 'Could not check for updates', vi: 'Không thể kiểm tra bản cập nhật' },
          description: {
            en: 'Your system is running normally, but the latest release check could not be reached.',
            vi: 'Hệ thống vẫn đang hoạt động bình thường nhưng chưa thể kiểm tra bản phát hành mới.',
          },
        };
      }
      if (snapshot.releaseCheck.status === 'not_checked') {
        return {
          badge: { en: 'Not checked', vi: 'Chưa kiểm tra' },
          variant: 'outline',
          title: { en: 'Updates have not been checked yet', vi: 'Chưa kiểm tra bản cập nhật' },
          description: {
            en: 'Your system is aligned. Check for updates when you are ready.',
            vi: 'Hệ thống đang đồng bộ. Bạn có thể kiểm tra bản cập nhật bất cứ lúc nào.',
          },
        };
      }
      return {
        badge: { en: 'Up to date', vi: 'Đã mới nhất' },
        variant: 'outline',
        title: { en: 'System is up to date', vi: 'Hệ thống đang ở phiên bản mới nhất' },
        description: {
          en: 'No update or recovery action is needed.',
          vi: 'Không có thao tác cập nhật hoặc khôi phục nào đang chờ.',
        },
      };
    }
    case 'waiting':
      return {
        badge: { en: 'Waiting', vi: 'Đang chờ bắt đầu' },
        variant: 'outline',
        title: { en: 'Waiting to start', vi: 'Đang chờ bắt đầu' },
        description: {
          en: 'The update plan is queued and has not started applying changes yet.',
          vi: 'Kế hoạch cập nhật đang chờ xử lý và chưa thực hiện thay đổi nào.',
        },
      };
    case 'not_started':
      return {
        badge: { en: 'Did not start', vi: 'Chưa bắt đầu' },
        variant: 'outline',
        title: { en: 'The update did not start', vi: 'Bản cập nhật chưa bắt đầu' },
        description: {
          en: 'The plan expired before anything ran. Nothing changed on your system.',
          vi: 'Kế hoạch đã hết hạn trước khi chạy. Hệ thống chưa có thay đổi nào.',
        },
      };
    case 'running': {
      const isAppUpdate = isApp && snapshot.subject?.operationType === 'update';
      return {
        badge: {
          en: isApp ? (isAppUpdate ? 'Updating' : 'Installing') : 'Updating',
          vi: isApp ? (isAppUpdate ? 'Đang cập nhật' : 'Đang cài đặt') : 'Đang cập nhật',
        },
        variant: 'default',
        title: {
          en: isApp
            ? isAppUpdate
              ? 'Updating application'
              : 'Installing application'
            : 'Update in progress',
          vi: isApp
            ? isAppUpdate
              ? 'Đang cập nhật ứng dụng'
              : 'Đang cài đặt ứng dụng'
            : 'Đang cập nhật hệ thống',
        },
        description: {
          en: 'Changes are being applied safely. Keep this page open or check back shortly.',
          vi: 'Hệ thống đang áp dụng thay đổi an toàn. Vui lòng giữ trang mở hoặc kiểm tra lại sau giây lát.',
        },
      };
    }
    case 'finishing':
      return {
        badge: { en: 'Finishing', vi: 'Đang hoàn tất' },
        variant: 'default',
        title: { en: 'Checking the result', vi: 'Đang xác minh kết quả' },
        description: {
          en: 'The update is verifying the new version before completing.',
          vi: 'Hệ thống đang kiểm tra phiên bản mới trước khi hoàn tất.',
        },
      };
    case 'not_responding':
      return {
        badge: { en: 'Not responding', vi: 'Không phản hồi' },
        variant: 'error',
        title: { en: 'The update stopped responding', vi: 'Quá trình cập nhật đã ngừng phản hồi' },
        description: {
          en: 'Check the live status before taking any recovery action.',
          vi: 'Hãy kiểm tra trạng thái thực tế trước khi thực hiện bước khôi phục.',
        },
      };
    case 'recovery_old':
      return {
        badge: { en: 'Recovery needed', vi: 'Cần khôi phục' },
        variant: 'outline',
        title: { en: 'The update did not happen', vi: 'Bản cập nhật chưa được áp dụng' },
        description: {
          en: 'The previous version is still running normally. Close this stopped update to continue.',
          vi: 'Phiên bản cũ vẫn đang hoạt động bình thường. Đóng bản cập nhật đã dừng này để tiếp tục.',
        },
      };
    case 'recovery_new':
      return {
        badge: { en: 'Needs confirmation', vi: 'Cần xác nhận' },
        variant: 'default',
        title: { en: 'The new version is already running', vi: 'Phiên bản mới đã hoạt động' },
        description: {
          en: 'Both API and Dashboard are on the new version, but confirmation was interrupted.',
          vi: 'Cả API và giao diện quản trị đều đã lên phiên bản mới nhưng bước xác nhận bị gián đoạn.',
        },
      };
    case 'recovery_mixed':
      return {
        badge: { en: 'Half finished', vi: 'Cập nhật dang dở' },
        variant: 'error',
        title: { en: 'The update is half finished', vi: 'Quá trình cập nhật mới hoàn thành một nửa' },
        description: {
          en: 'The API and Dashboard are on different versions. Finish the update to align them.',
          vi: 'API và giao diện quản trị đang ở hai phiên bản khác nhau. Hoàn tất cập nhật để đồng bộ lại.',
        },
      };
    case 'recovery_app':
      return {
        badge: { en: 'App stopped', vi: 'Ứng dụng đã tạm tắt' },
        variant: 'error',
        title: { en: 'The App is off. Its data is kept.', vi: 'Ứng dụng đã tạm tắt. Dữ liệu vẫn được giữ nguyên.' },
        description: {
          en: 'The App operation stopped after making changes. Close the failed operation before trying again.',
          vi: 'Thao tác ứng dụng đã dừng sau khi thay đổi một phần. Đóng thao tác lỗi trước khi thử lại.',
        },
      };
    case 'recovery_unknown':
      return {
        badge: { en: 'Status unconfirmed', vi: 'Chưa xác minh được' },
        variant: 'error',
        title: { en: 'WebbiOS cannot confirm the state yet', vi: 'WebbiOS chưa thể xác nhận trạng thái hiện tại' },
        description: {
          en: 'No changes will be made until the live status can be verified safely.',
          vi: 'Hệ thống sẽ không thay đổi gì cho đến khi xác minh an toàn được trạng thái thực tế.',
        },
      };
    case 'succeeded':
      return {
        badge: { en: 'Updated', vi: 'Đã cập nhật' },
        variant: 'outline',
        title: {
          en: toVer ? `Updated to version ${toVer}` : 'Update completed',
          vi: toVer ? `Đã cập nhật lên phiên bản ${toVer}` : 'Đã cập nhật thành công',
        },
        description: {
          en: 'All components are aligned and running normally.',
          vi: 'Tất cả thành phần đã đồng bộ và hoạt động bình thường.',
        },
      };
    case 'failed_unchanged':
      return {
        badge: { en: 'No changes made', vi: 'Chưa thay đổi gì' },
        variant: 'outline',
        title: { en: 'The update did not start. Nothing changed.', vi: 'Bản cập nhật chưa chạy. Hệ thống không thay đổi.' },
        description: {
          en: 'The operation stopped before changing anything. You can safely try again.',
          vi: 'Thao tác đã dừng trước khi thực hiện bất kỳ thay đổi nào. Bạn có thể thử lại an toàn.',
        },
      };
    case 'closed':
      return {
        badge: { en: 'Closed', vi: 'Đã đóng' },
        variant: 'outline',
        title: {
          en: 'Closed. The old version is in use, or the App is off.',
          vi: 'Đã đóng. Hệ thống đang dùng phiên bản cũ hoặc ứng dụng đã tắt.',
        },
        description: {
          en: 'Recovery is complete and the system lock has been released.',
          vi: 'Khôi phục đã hoàn tất và khóa hệ thống đã được giải phóng.',
        },
      };
    case 'cancelled':
      return {
        badge: { en: 'Cancelled', vi: 'Đã hủy' },
        variant: 'outline',
        title: { en: 'Cancelled', vi: 'Đã hủy' },
        description: {
          en: 'The update was cancelled before it started. Nothing changed.',
          vi: 'Bản cập nhật đã bị hủy trước khi bắt đầu. Không có thay đổi nào.',
        },
      };
  }
}

function getActionLabel(action: NonNullable<RecoveryAction>, lang: 'en' | 'vi'): string {
  const labels: Record<NonNullable<RecoveryAction>, { en: string; vi: string }> = {
    update: { en: 'Update', vi: 'Cập nhật' },
    check_again: { en: 'Check again', vi: 'Kiểm tra lại' },
    cancel: { en: 'Cancel', vi: 'Hủy' },
    try_again: { en: 'Try again', vi: 'Thử lại' },
    close_old: { en: 'Close the update', vi: 'Đóng bản cập nhật' },
    confirm_new: { en: 'Confirm the update', vi: 'Xác nhận bản cập nhật' },
    finish_update: { en: 'Finish the update', vi: 'Hoàn tất cập nhật' },
    close_failed_app: { en: 'Close the failed operation', vi: 'Đóng thao tác lỗi' },
  };
  return labels[action][lang];
}

export function RecoveryStatusPanel({
  snapshot,
  lang = 'en',
  busy = false,
  pollingNotice = null,
  statusMessage = null,
  technicalError = null,
  hideActions,
  onAction,
  onCheckAgain,
}: RecoveryStatusPanelProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const copy = getCopyForSnapshot(snapshot);
  const rawAction = snapshot.action;
  const primaryAction = rawAction && hideActions?.includes(rawAction) ? null : rawAction;

  const handlePrimaryClick = () => {
    if (!primaryAction || busy) return;
    if (primaryAction === 'check_again' && onCheckAgain) {
      void onCheckAgain();
      return;
    }
    if (onAction) {
      void onAction(primaryAction, snapshot);
    }
  };

  const progressText =
    snapshot.progress && (snapshot.progress.stepNumber !== null || snapshot.progress.currentStep)
      ? snapshot.progress.stepNumber !== null && snapshot.progress.totalSteps !== null
        ? lang === 'vi'
          ? `Bước ${snapshot.progress.stepNumber} / ${snapshot.progress.totalSteps}`
          : `Step ${snapshot.progress.stepNumber} of ${snapshot.progress.totalSteps}`
        : null
      : null;

  return (
    <Card
      collapsible={false}
      className="p-6 space-y-4 border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
      data-testid="recovery-status-panel"
      data-lifecycle-view={snapshot.view}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Badge variant={copy.variant}>{copy.badge[lang]}</Badge>
            {snapshot.subject && (
              <span className="text-xs text-slate-500 dark:text-slate-400">
                {snapshot.subject.artifactType === 'core' ? 'WebbiOS Core' : snapshot.subject.targetSlug}
                {snapshot.subject.fromVersion ? ` ${snapshot.subject.fromVersion} → ${snapshot.subject.toVersion}` : ` ${snapshot.subject.toVersion}`}
              </span>
            )}
          </div>
          <h2 className="text-lg font-semibold text-slate-900 dark:text-slate-100" data-testid="recovery-view-title">
            {copy.title[lang]}
          </h2>
          <p className="text-sm text-slate-600 dark:text-slate-300">{copy.description[lang]}</p>
        </div>
      </div>

      {progressText && (
        <div className="text-xs font-medium text-slate-600 dark:text-slate-300" data-testid="recovery-progress-text">
          {progressText}
        </div>
      )}

      {pollingNotice && (
        <div
          className="rounded-lg border border-amber-200 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-950/30 px-3 py-2 text-xs text-amber-800 dark:text-amber-200 flex items-center justify-between gap-2"
          data-testid="recovery-polling-notice"
        >
          <span>{pollingNotice}</span>
          {onCheckAgain && (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void onCheckAgain()}>
              {lang === 'vi' ? 'Kiểm tra lại' : 'Check again'}
            </Button>
          )}
        </div>
      )}

      {statusMessage && (
        <div
          role="status"
          className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/50 px-3 py-2 text-xs text-slate-700 dark:text-slate-200"
          data-testid="recovery-status-message"
        >
          {statusMessage}
        </div>
      )}

      {primaryAction && (onAction || (primaryAction === 'check_again' && onCheckAgain)) && (
        <div className="pt-1 flex items-center gap-3">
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
              : getActionLabel(primaryAction, lang)}
          </Button>
        </div>
      )}

      <details
        className="pt-2 border-t border-slate-100 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400"
        open={detailsOpen}
        onToggle={(e) => setDetailsOpen((e.currentTarget as HTMLDetailsElement).open)}
        data-testid="recovery-technical-details"
      >
        <summary className="cursor-pointer select-none font-medium text-slate-600 dark:text-slate-300">
          {lang === 'vi' ? 'Chi tiết kỹ thuật' : 'Technical details'}
        </summary>
        <dl className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 font-mono text-[11px] break-all">
          <div>
            <dt className="text-slate-400">view</dt>
            <dd>{snapshot.view}</dd>
          </div>
          {snapshot.subject && (
            <>
              <div>
                <dt className="text-slate-400">opId</dt>
                <dd>{snapshot.subject.opId}</dd>
              </div>
              <div>
                <dt className="text-slate-400">planHash</dt>
                <dd>{snapshot.subject.planHash}</dd>
              </div>
            </>
          )}
          {snapshot.observation && (
            <>
              <div>
                <dt className="text-slate-400">execution</dt>
                <dd>
                  {snapshot.observation.execution} ({snapshot.observation.chainStatus})
                </dd>
              </div>
              <div>
                <dt className="text-slate-400">checkedAt</dt>
                <dd>{snapshot.observation.checkedAt}</dd>
              </div>
            </>
          )}
          {snapshot.liveDashboard && (
            <div>
              <dt className="text-slate-400">liveDashboard</dt>
              <dd>
                {snapshot.liveDashboard.version ?? 'unknown'} / {snapshot.liveDashboard.digest ?? 'unknown'}
              </dd>
            </div>
          )}
          {technicalError && (technicalError.code || technicalError.detail) && (
            <div className="sm:col-span-2">
              <dt className="text-slate-400">lastError</dt>
              <dd>
                {[technicalError.code, technicalError.detail].filter(Boolean).join(': ')}
              </dd>
            </div>
          )}
        </dl>
      </details>
    </Card>
  );
}
