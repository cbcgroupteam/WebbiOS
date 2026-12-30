/**
 * Shared authoritative lifecycle view normalization, EN/VI copy table, and
 * recovery/dispatch action execution shared between the signed-in Dashboard
 * (`LifecycleProvider`) and the standalone `RecoveryApp` entry.
 *
 * Isolation invariant:
 * - MUST NOT import `App.tsx`, `react-router-dom`, `i18next`, `RemoteAppLoader`,
 *   or any remote MFE modules so `RecoveryApp` remains strictly isolated.
 */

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
  | 'return_previous'
  | 'close_failed_app'
  | null;

export interface LifecycleSubject {
  readonly opId: string;
  readonly operationType: string;
  readonly artifactType: 'core' | 'app';
  readonly targetSlug: string;
  readonly fromVersion: string | null;
  readonly toVersion: string;
  readonly planHash: string;
}

export type ReturnUnavailableReason =
  | 'no_declaration'
  | 'image_storage'
  | 'changed_outside'
  | 'record_missing'
  | 'limit_used_up'
  | 'running';

export interface LifecycleRecoverySnapshot {
  readonly schemaVersion: '1.0.0';
  readonly view: LifecycleView;
  readonly subject: LifecycleSubject | null;
  readonly progress: {
    readonly currentStep: string | null;
    readonly stepNumber: number | null;
    readonly totalSteps: number | null;
    readonly startedAt: string | null;
    readonly lastHeartbeatAt: string | null;
  } | null;
  readonly budgetExhausted?: {
    readonly errorCode: 'DAILY_BUDGET_EXHAUSTED';
    readonly resetAtUtc: string | null;
    readonly instanceTimezone: string | null;
  } | null;
  readonly executorCheckInProgress?: {
    readonly opId: string;
    readonly targetVersion: string | null;
    readonly startedAt: string;
    readonly retryAfterSeconds: number;
    readonly retryAtUtc: string;
  } | null;
  readonly releaseCheck: {
    readonly status: 'up_to_date' | 'available' | 'failed' | 'not_checked';
    readonly checkedAt: string | null;
  };
  readonly blockedBy: {
    readonly subject: LifecycleSubject;
    readonly view: LifecycleView;
  } | null;
  readonly liveDashboard: {
    readonly version: string | null;
    readonly digest: string | null;
  } | null;
  readonly action: RecoveryAction;
  readonly furtherActions?: readonly NonNullable<RecoveryAction>[];
  readonly returnUnavailableReason?: ReturnUnavailableReason | null;
  readonly returnedToPrevious?: boolean;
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

export const VALID_LIFECYCLE_VIEWS: ReadonlySet<LifecycleView> = new Set<LifecycleView>([
  'idle',
  'waiting',
  'not_started',
  'running',
  'finishing',
  'not_responding',
  'recovery_old',
  'recovery_new',
  'recovery_mixed',
  'recovery_app',
  'recovery_unknown',
  'succeeded',
  'failed_unchanged',
  'closed',
  'cancelled',
]);

const VALID_RECOVERY_ACTIONS: ReadonlySet<NonNullable<RecoveryAction>> = new Set<NonNullable<RecoveryAction>>([
  'update',
  'check_again',
  'cancel',
  'try_again',
  'close_old',
  'confirm_new',
  'finish_update',
  'return_previous',
  'close_failed_app',
]);

const VALID_RETURN_UNAVAILABLE_REASONS: ReadonlySet<ReturnUnavailableReason> = new Set<ReturnUnavailableReason>([
  'no_declaration',
  'image_storage',
  'changed_outside',
  'record_missing',
  'limit_used_up',
  'running',
]);

export function normalizeLifecycleView(raw: unknown): LifecycleView {
  if (typeof raw === 'string' && VALID_LIFECYCLE_VIEWS.has(raw as LifecycleView)) {
    return raw as LifecycleView;
  }
  return 'recovery_unknown';
}

export function isOpenLifecycleView(view: LifecycleView): boolean {
  return view === 'waiting' || view === 'running' || view === 'finishing' || view === 'not_responding';
}

export function isProblemLifecycleView(view: LifecycleView): boolean {
  return (
    view === 'not_started' ||
    view === 'failed_unchanged' ||
    view === 'not_responding' ||
    view === 'recovery_old' ||
    view === 'recovery_new' ||
    view === 'recovery_mixed' ||
    view === 'recovery_app' ||
    view === 'recovery_unknown'
  );
}

export function isRecoveryPanelView(view: LifecycleView): boolean {
  return isProblemLifecycleView(view) || view === 'closed' || view === 'cancelled';
}

/**
 * Fail-closed normalization of a server `/updates/recovery` payload.
 * Any unknown `view` or malformed schema displays as `recovery_unknown` — never `idle` or `succeeded`.
 */
export function normalizeLifecycleSnapshot(raw: unknown): LifecycleRecoverySnapshot {
  const fallback: LifecycleRecoverySnapshot = {
    schemaVersion: '1.0.0',
    view: 'recovery_unknown',
    subject: null,
    progress: null,
    releaseCheck: { status: 'not_checked', checkedAt: null },
    blockedBy: null,
    liveDashboard: null,
    action: 'check_again',
    observation: null,
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return fallback;
  }
  const obj = raw as Record<string, unknown>;
  const schemaOk = typeof obj.schemaVersion === 'string' && obj.schemaVersion.startsWith('1.');
  const view = schemaOk ? normalizeLifecycleView(obj.view) : 'recovery_unknown';

  const parseSubject = (s: unknown): LifecycleSubject | null => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return null;
    const rec = s as Record<string, unknown>;
    if (
      typeof rec.opId !== 'string' ||
      !rec.opId ||
      typeof rec.targetSlug !== 'string' ||
      !rec.targetSlug ||
      typeof rec.planHash !== 'string'
    ) {
      return null;
    }
    const artifactType = rec.artifactType === 'app' ? 'app' : 'core';
    return {
      opId: rec.opId,
      operationType: typeof rec.operationType === 'string' ? rec.operationType : artifactType === 'core' ? 'core_update' : 'update',
      artifactType,
      targetSlug: rec.targetSlug,
      fromVersion: typeof rec.fromVersion === 'string' ? rec.fromVersion : null,
      toVersion: typeof rec.toVersion === 'string' ? rec.toVersion : '',
      planHash: rec.planHash,
    };
  };

  const subject = parseSubject(obj.subject);

  const rawRc = obj.releaseCheck as Record<string, unknown> | undefined;
  const rcStatus: LifecycleRecoverySnapshot['releaseCheck']['status'] =
    rawRc &&
    (rawRc.status === 'up_to_date' ||
      rawRc.status === 'available' ||
      rawRc.status === 'failed' ||
      rawRc.status === 'not_checked')
      ? rawRc.status
      : 'not_checked';
  const releaseCheck = {
    status: rcStatus,
    checkedAt: typeof rawRc?.checkedAt === 'string' ? rawRc.checkedAt : null,
  };

  const rawProg = obj.progress as Record<string, unknown> | null | undefined;
  const progress =
    rawProg && typeof rawProg === 'object'
      ? {
          currentStep: typeof rawProg.currentStep === 'string' ? rawProg.currentStep : null,
          stepNumber: typeof rawProg.stepNumber === 'number' && Number.isFinite(rawProg.stepNumber) ? rawProg.stepNumber : null,
          totalSteps: typeof rawProg.totalSteps === 'number' && Number.isFinite(rawProg.totalSteps) ? rawProg.totalSteps : null,
          startedAt: typeof rawProg.startedAt === 'string' ? rawProg.startedAt : null,
          lastHeartbeatAt: typeof rawProg.lastHeartbeatAt === 'string' ? rawProg.lastHeartbeatAt : null,
        }
      : null;

  const rawBlocked = obj.blockedBy as Record<string, unknown> | null | undefined;
  const blockedSubject = rawBlocked ? parseSubject(rawBlocked.subject) : null;
  const blockedBy =
    rawBlocked && blockedSubject
      ? {
          subject: blockedSubject,
          view: normalizeLifecycleView(rawBlocked.view),
        }
      : null;

  const rawLiveDash = obj.liveDashboard as Record<string, unknown> | null | undefined;
  const liveDashboard =
    rawLiveDash && typeof rawLiveDash === 'object'
      ? {
          version: typeof rawLiveDash.version === 'string' ? rawLiveDash.version : null,
          digest: typeof rawLiveDash.digest === 'string' ? rawLiveDash.digest : null,
        }
      : null;

  let action: RecoveryAction = null;
  if (view === 'recovery_unknown' && obj.view !== 'recovery_unknown') {
    action = 'check_again';
  } else if (typeof obj.action === 'string' && VALID_RECOVERY_ACTIONS.has(obj.action as NonNullable<RecoveryAction>)) {
    action = obj.action as NonNullable<RecoveryAction>;
  }

  const observation =
    obj.observation && typeof obj.observation === 'object' && !Array.isArray(obj.observation)
      ? (obj.observation as LifecycleRecoverySnapshot['observation'])
      : null;

  const rawBudget = obj.budgetExhausted as Record<string, unknown> | null | undefined;
  const budgetExhausted =
    rawBudget && typeof rawBudget === 'object' && rawBudget.errorCode === 'DAILY_BUDGET_EXHAUSTED'
      ? {
          errorCode: 'DAILY_BUDGET_EXHAUSTED' as const,
          resetAtUtc: typeof rawBudget.resetAtUtc === 'string' ? rawBudget.resetAtUtc : null,
          instanceTimezone: typeof rawBudget.instanceTimezone === 'string' ? rawBudget.instanceTimezone : null,
        }
      : null;

  const rawExecCheck = obj.executorCheckInProgress as Record<string, unknown> | null | undefined;
  const executorCheckInProgress =
    rawExecCheck && typeof rawExecCheck === 'object' && typeof rawExecCheck.opId === 'string'
      ? {
          opId: rawExecCheck.opId,
          targetVersion: typeof rawExecCheck.targetVersion === 'string' ? rawExecCheck.targetVersion : null,
          startedAt: typeof rawExecCheck.startedAt === 'string' ? rawExecCheck.startedAt : '',
          retryAfterSeconds:
            typeof rawExecCheck.retryAfterSeconds === 'number' && Number.isFinite(rawExecCheck.retryAfterSeconds)
              ? Math.max(1, Math.ceil(rawExecCheck.retryAfterSeconds))
              : 30,
          retryAtUtc: typeof rawExecCheck.retryAtUtc === 'string' ? rawExecCheck.retryAtUtc : '',
        }
      : null;

  const furtherActions: NonNullable<RecoveryAction>[] = Array.isArray(obj.furtherActions)
    ? obj.furtherActions.filter(
        (a): a is NonNullable<RecoveryAction> =>
          typeof a === 'string' && VALID_RECOVERY_ACTIONS.has(a as NonNullable<RecoveryAction>)
      )
    : [];
  const returnUnavailableReason: ReturnUnavailableReason | null =
    typeof obj.returnUnavailableReason === 'string' &&
    VALID_RETURN_UNAVAILABLE_REASONS.has(obj.returnUnavailableReason as ReturnUnavailableReason)
      ? (obj.returnUnavailableReason as ReturnUnavailableReason)
      : null;
  const returnedToPrevious = obj.returnedToPrevious === true;

  return {
    schemaVersion: '1.0.0',
    view,
    subject,
    progress,
    budgetExhausted,
    executorCheckInProgress,
    releaseCheck,
    blockedBy,
    liveDashboard,
    action,
    ...(furtherActions.length > 0 ? { furtherActions } : {}),
    ...(returnUnavailableReason ? { returnUnavailableReason } : {}),
    ...(returnedToPrevious ? { returnedToPrevious: true } : {}),
    observation,
  };
}

export function getReturnUnavailableReasonText(reason: ReturnUnavailableReason, lang: 'en' | 'vi'): string {
  switch (reason) {
    case 'no_declaration':
      return lang === 'vi'
        ? 'Bản cập nhật này không hỗ trợ quay về phiên bản trước; hãy hoàn tất bản cập nhật.'
        : 'This update does not support returning to the previous version; finish the update instead.';
    case 'image_storage':
      return lang === 'vi'
        ? 'Không thể quay về vì phiên bản trước không hỗ trợ bộ lưu trữ hình ảnh hiện tại.'
        : 'Cannot return because the previous version does not support the current image storage.';
    case 'changed_outside':
      return lang === 'vi'
        ? 'Không thể quay về vì trang đã được thay đổi bên ngoài WebbiOS.'
        : 'Cannot return because the site was changed outside WebbiOS.';
    case 'record_missing':
      return lang === 'vi'
        ? 'Không thể quay về vì không có bản ghi của phiên bản trước.'
        : 'Cannot return because the record of the previous version is missing.';
    case 'limit_used_up':
      return lang === 'vi'
        ? 'Hiện không thể quay về vì đã hết hạn mức an toàn hôm nay.'
        : "Cannot return right now because today's safety limit has been used up.";
    case 'running':
      return lang === 'vi'
        ? 'Hãy chờ bước cập nhật hiện tại dừng hẳn trước khi quay về.'
        : 'Wait for the current update step to finish before returning.';
  }
}

export interface LocalizedText {
  readonly en: string;
  readonly vi: string;
}

export interface LifecycleThreeAnswers {
  readonly whatHappened: LocalizedText;
  readonly stillWorks: LocalizedText;
  readonly nextStep: LocalizedText;
}

export interface LifecycleViewCopy {
  readonly badge: LocalizedText;
  readonly variant: 'default' | 'info' | 'success' | 'warning' | 'error' | 'outline';
  readonly title: LocalizedText;
  readonly description: LocalizedText;
  readonly threeAnswers?: LifecycleThreeAnswers;
}

export function formatDailyBudgetExhaustedCopy(
  resetAtUtc: string | null | undefined,
  instanceTimezone: string | null | undefined,
  stillWorks: LocalizedText = {
    en: 'Everything keeps working as before. Nothing changed on your system.',
    vi: 'Mọi thứ vẫn hoạt động như cũ. Hệ thống không có thay đổi nào.',
  },
  nowMs: number = Date.now()
): LifecycleViewCopy {
  const tz =
    instanceTimezone ||
    (typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC');

  const resetMs = resetAtUtc ? Date.parse(resetAtUtc) : NaN;

  // After the reset time has passed, tell the user updates are possible again
  if (Number.isFinite(resetMs) && nowMs >= resetMs) {
    return {
      badge: { en: 'Ready again', vi: 'Đã sẵn sàng lại' },
      variant: 'info',
      title: {
        en: 'The daily update limit has reset. Updates are available again.',
        vi: 'Hạn mức cập nhật trong ngày đã được làm mới. Bạn có thể cập nhật lại ngay bây giờ.',
      },
      description: {
        en: 'Nothing changed on your system. You can start the update again now.',
        vi: 'Hệ thống chưa thay đổi gì. Bạn có thể bắt đầu cập nhật lại ngay bây giờ.',
      },
      threeAnswers: {
        whatHappened: {
          en: 'The previous attempt stopped because the daily update limit had been reached at that time.',
          vi: 'Lần thử trước đã dừng do chạm hạn mức cập nhật trong ngày tại thời điểm đó.',
        },
        stillWorks,
        nextStep: {
          en: 'The limit has reset. Try starting the update again now.',
          vi: 'Hạn mức đã được làm mới. Hãy thử cập nhật lại ngay bây giờ.',
        },
      },
    };
  }

  let timeLabel = '00:00';
  let dayWordEn = 'tomorrow';
  let dayWordVi = 'ngày mai';
  if (Number.isFinite(resetMs)) {
    try {
      const dt = new Date(resetMs);
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: tz,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).formatToParts(dt);
      const hh = parts.find((p) => p.type === 'hour')?.value ?? '00';
      const mm = parts.find((p) => p.type === 'minute')?.value ?? '00';
      timeLabel = `${hh === '24' ? '00' : hh}:${mm}`;

      const dateFmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      const resetDay = dateFmt.format(dt);
      const todayDay = dateFmt.format(new Date(nowMs));
      if (resetDay === todayDay) {
        dayWordEn = 'today';
        dayWordVi = 'hôm nay';
      }
    } catch {
      timeLabel = '00:00';
    }
  }

  return {
    badge: { en: 'Daily limit reached', vi: 'Hết lượt hôm nay' },
    variant: 'warning',
    title: {
      en: `Today's update limit has been reached. Try again after ${timeLabel} ${dayWordEn}.`,
      vi: `Hôm nay đã dùng hết lượt cập nhật. Hãy thử lại sau ${timeLabel} ${dayWordVi}.`,
    },
    description: {
      en: 'Nothing changed on your system. Recovery actions remain available if needed.',
      vi: 'Hệ thống chưa thay đổi gì. Các thao tác khôi phục vẫn sẵn sàng nếu cần.',
    },
    threeAnswers: {
      whatHappened: {
        en: 'The daily update allowance was used up before starting this operation.',
        vi: 'Hạn mức lượt cập nhật trong ngày đã được dùng hết trước khi bắt đầu thao tác này.',
      },
      stillWorks,
      nextStep: {
        en: `Wait until ${timeLabel} ${dayWordEn}, then try again.`,
        vi: `Hãy thử lại sau ${timeLabel} ${dayWordVi}.`,
      },
    },
  };
}

export function getLifecycleViewCopy(
  snapshot: LifecycleRecoverySnapshot,
  options?: { dispatchRefused?: boolean; unapprovedPlan?: boolean; subjectDisplayName?: string | null }
): LifecycleViewCopy {
  const safe = normalizeLifecycleSnapshot(snapshot);
  const toVer = safe.subject?.toVersion ?? '';
  const isApp = safe.subject?.artifactType === 'app';
  const isFirstInstall = isApp && safe.subject?.operationType === 'install';
  const fromVer = isFirstInstall ? '' : (safe.subject?.fromVersion ?? '');
  const subjectName =
    options?.subjectDisplayName?.trim() ||
    (isApp ? safe.subject?.targetSlug || 'App' : 'WebbiOS Core');
  const unchangedStillWorks = isFirstInstall
    ? {
        en: 'Yes. Your system is still running normally and nothing changed.',
        vi: 'Có. Hệ thống vẫn đang hoạt động bình thường và chưa có gì thay đổi.',
      }
    : {
        en: fromVer
          ? `Yes. ${subjectName} ${fromVer} is still running normally and nothing changed.`
          : `Yes. ${subjectName} is still running normally and nothing changed.`,
        vi: fromVer
          ? `Có. ${subjectName} ${fromVer} vẫn chạy bình thường và chưa có gì thay đổi.`
          : `Có. ${subjectName} vẫn chạy bình thường và chưa có gì thay đổi.`,
      };

  if (safe.view === 'waiting' && options?.unapprovedPlan) {
    return {
      badge: { en: 'Not approved', vi: 'Chưa duyệt' },
      variant: 'warning',
      title: { en: 'The update has not been approved yet', vi: 'Bản cập nhật chưa được duyệt' },
      description: {
        en: 'An update plan was created, but approval did not complete. Nothing has changed.',
        vi: 'Kế hoạch cập nhật đã được tạo nhưng chưa hoàn tất bước duyệt. Hệ thống chưa thay đổi gì.',
      },
      threeAnswers: {
        whatHappened: {
          en: 'The update plan is still waiting for approval (for example, the approval request was lost or a prerequisite step stopped before approval).',
          vi: 'Kế hoạch cập nhật vẫn đang chờ được duyệt (ví dụ yêu cầu duyệt bị gián đoạn hoặc bước chuẩn bị trước đó đã dừng).',
        },
        stillWorks: unchangedStillWorks,
        nextStep: {
          en: 'Click "Review again" to review the release before approving, or "Cancel" to discard this pending plan.',
          vi: 'Bấm "Xem lại" để kiểm tra lại bản phát hành trước khi duyệt, hoặc "Hủy" để bỏ kế hoạch đang chờ này.',
        },
      },
    };
  }

  if (safe.view === 'waiting' && options?.dispatchRefused) {
    return {
      badge: { en: 'Not started', vi: 'Chưa bắt đầu' },
      variant: 'warning',
      title: { en: 'The update has not started.', vi: 'Bản cập nhật chưa bắt đầu.' },
      description: {
        en: 'The deployment service did not accept the start request yet.',
        vi: 'Hệ thống triển khai chưa nhận được yêu cầu bắt đầu.',
      },
      threeAnswers: {
        whatHappened: {
          en: 'The update plan was approved, but the deployment service refused or did not receive the start request.',
          vi: 'Kế hoạch cập nhật đã được duyệt, nhưng hệ thống triển khai từ chối hoặc chưa nhận được yêu cầu chạy.',
        },
        stillWorks: unchangedStillWorks,
        nextStep: {
          en: 'Click "Send again" to start the update, or "Cancel" to stop waiting.',
          vi: 'Bấm "Gửi lại" để bắt đầu cập nhật, hoặc "Hủy" để dừng chờ.',
        },
      },
    };
  }

  switch (safe.view) {
    case 'idle': {
      if (safe.releaseCheck.status === 'available') {
        return {
          badge: { en: 'Update available', vi: 'Có bản mới' },
          variant: 'info',
          title: { en: 'A new update is available', vi: 'Đã có bản cập nhật mới' },
          description: {
            en: 'Your system is aligned and ready to update when you are.',
            vi: 'Hệ thống đang đồng bộ và sẵn sàng cập nhật bất cứ lúc nào.',
          },
        };
      }
      if (safe.releaseCheck.status === 'failed') {
        return {
          badge: { en: 'Could not check', vi: 'Không kiểm tra được' },
          variant: 'warning',
          title: { en: 'Could not check for updates', vi: 'Không thể kiểm tra bản cập nhật' },
          description: {
            en: 'Your system is running normally, but the latest release check could not be reached.',
            vi: 'Hệ thống vẫn đang hoạt động bình thường nhưng chưa thể kiểm tra bản phát hành mới.',
          },
        };
      }
      if (safe.releaseCheck.status === 'not_checked') {
        return {
          badge: { en: 'Not checked yet', vi: 'Chưa kiểm tra' },
          variant: 'outline',
          title: { en: 'Updates have not been checked yet', vi: 'Chưa kiểm tra bản cập nhật' },
          description: {
            en: 'Your system is aligned. Check for updates when you are ready.',
            vi: 'Hệ thống đang đồng bộ. Bạn có thể kiểm tra bản cập nhật bất cứ lúc nào.',
          },
        };
      }
      return {
        badge: { en: 'Up to date', vi: 'Đang mới nhất' },
        variant: 'success',
        title: { en: 'System is up to date', vi: 'Hệ thống đang ở phiên bản mới nhất' },
        description: {
          en: 'No update or recovery action is needed.',
          vi: 'Không có thao tác cập nhật hoặc khôi phục nào đang chờ.',
        },
      };
    }
    case 'waiting':
      return {
        badge: { en: 'Waiting', vi: 'Chờ tới lượt' },
        variant: 'info',
        title: { en: 'Waiting to start', vi: 'Đang chờ bắt đầu' },
        description: {
          en: 'The update plan is queued and has not started applying changes yet.',
          vi: 'Kế hoạch cập nhật đang chờ xử lý và chưa thực hiện thay đổi nào.',
        },
      };
    case 'not_started':
      return {
        badge: { en: 'Did not start', vi: 'Chưa bắt đầu' },
        variant: 'warning',
        title: { en: 'The update did not start', vi: 'Bản cập nhật chưa bắt đầu' },
        description: {
          en: 'The plan expired before anything ran. Nothing changed on your system.',
          vi: 'Kế hoạch đã hết hạn trước khi chạy. Hệ thống chưa có thay đổi nào.',
        },
        threeAnswers: {
          whatHappened: {
            en: 'The approved plan expired before the deployment service started it.',
            vi: 'Kế hoạch đã hết hạn trước khi hệ thống triển khai bắt đầu chạy.',
          },
          stillWorks: unchangedStillWorks,
          nextStep: {
            en: 'Click "Try again" to check the latest version and review a fresh update plan.',
            vi: 'Bấm "Thử lại" để kiểm tra phiên bản mới nhất và xem lại kế hoạch cập nhật mới.',
          },
        },
      };
    case 'running': {
      const isAppUpdate = isApp && safe.subject?.operationType === 'update';
      return {
        badge: {
          en: isApp ? (isAppUpdate ? 'Updating' : 'Installing') : 'Updating',
          vi: isApp ? (isAppUpdate ? 'Đang cập nhật' : 'Đang cài đặt') : 'Đang cập nhật',
        },
        variant: 'info',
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
          en: 'Changes are being applied safely. You can close this window and keep working.',
          vi: 'Hệ thống đang áp dụng thay đổi an toàn. Bạn có thể đóng cửa sổ này và làm việc khác.',
        },
      };
    }
    case 'finishing':
      return {
        badge: { en: 'Checking result', vi: 'Kiểm tra lại' },
        variant: 'info',
        title: { en: 'Checking the result', vi: 'Đang kiểm tra kết quả' },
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
        threeAnswers: {
          whatHappened: {
            en: 'The deployment service stopped sending progress updates before finishing.',
            vi: 'Hệ thống triển khai đã ngừng gửi tín hiệu tiến trình trước khi hoàn tất.',
          },
          stillWorks: {
            en: 'Not confirmed yet. Your data has not been deleted.',
            vi: 'Chưa xác nhận chắc chắn. Dữ liệu của bạn không bị xóa.',
          },
          nextStep: {
            en: 'Click "Check again". This only reads the live state and does not reinstall.',
            vi: 'Bấm "Kiểm tra lại". Thao tác này chỉ đọc trạng thái thực tế, không cài đặt lại.',
          },
        },
      };
    case 'recovery_old':
      return {
        badge: { en: 'Recovery needed', vi: 'Cần khôi phục' },
        variant: 'warning',
        title: { en: 'The update did not happen', vi: 'Bản cập nhật chưa được áp dụng' },
        description: {
          en: 'The previous version is still running normally. Close this stopped update to continue.',
          vi: 'Phiên bản cũ vẫn đang hoạt động bình thường. Đóng bản cập nhật đã dừng này để tiếp tục.',
        },
        threeAnswers: {
          whatHappened: {
            en: 'The update stopped before switching either the API or the Dashboard.',
            vi: 'Quá trình cập nhật đã dừng trước khi chuyển đổi API hoặc giao diện quản trị.',
          },
          stillWorks: isFirstInstall
            ? {
                en: 'Yes. Your system is still running normally.',
                vi: 'Có. Hệ thống vẫn đang chạy bình thường.',
              }
            : {
                en: fromVer
                  ? `Yes. The previous version (${fromVer}) is still running normally.`
                  : 'Yes. The previous version is still running normally.',
                vi: fromVer
                  ? `Có. Phiên bản cũ (${fromVer}) vẫn đang chạy bình thường.`
                  : 'Có. Phiên bản cũ vẫn đang chạy bình thường.',
              },
          nextStep: {
            en: 'Click "Close the update" to clear the stopped update and unlock future updates.',
            vi: 'Bấm "Đóng bản cập nhật" để đóng tác vụ đã dừng và mở khóa cập nhật tiếp theo.',
          },
        },
      };
    case 'recovery_new':
      return {
        badge: { en: 'Needs confirmation', vi: 'Cần xác nhận' },
        variant: 'info',
        title: { en: 'The new version is already running', vi: 'Phiên bản mới đã hoạt động' },
        description: {
          en: 'Both API and Dashboard are on the new version, but confirmation was interrupted.',
          vi: 'Cả API và giao diện quản trị đều đã lên phiên bản mới nhưng bước xác nhận bị gián đoạn.',
        },
        threeAnswers: {
          whatHappened: {
            en: 'Both the API and Dashboard switched to the new version, but the final confirmation receipt was interrupted.',
            vi: 'Cả API và giao diện quản trị đều đã chuyển sang phiên bản mới, nhưng biên nhận xác nhận cuối cùng bị gián đoạn.',
          },
          stillWorks: {
            en: toVer
              ? `Yes. Version ${toVer} is running, and your data is intact.`
              : 'Yes. The new version is running, and your data is intact.',
            vi: toVer
              ? `Có. Phiên bản ${toVer} đang chạy và dữ liệu của bạn vẫn nguyên vẹn.`
              : 'Có. Phiên bản mới đang chạy và dữ liệu của bạn vẫn nguyên vẹn.',
          },
          nextStep: {
            en: 'Click "Confirm the update" to verify the running version and finish recording it.',
            vi: 'Bấm "Xác nhận bản cập nhật" để kiểm tra phiên bản đang chạy và hoàn tất ghi nhận.',
          },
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
        threeAnswers: {
          whatHappened: {
            en: 'The update stopped after updating one part of WebbiOS Core, leaving the API and Dashboard on different versions.',
            vi: 'Quá trình cập nhật dừng giữa chừng sau khi đổi một phần của WebbiOS Core, khiến API và giao diện khác phiên bản.',
          },
          stillWorks: {
            en: 'Partly. Your data is intact, but normal updates are paused until both parts match.',
            vi: 'Một phần. Dữ liệu vẫn nguyên vẹn, nhưng các bản cập nhật khác bị tạm khóa cho đến khi hai phần đồng bộ.',
          },
          nextStep: {
            en: 'Click "Finish the update" to complete the same release and align both parts.',
            vi: 'Bấm "Hoàn tất cập nhật" để hoàn thành cùng bản phát hành đó và đồng bộ hai phần.',
          },
        },
      };
    case 'recovery_app':
      return {
        badge: { en: 'App stopped', vi: 'Ứng dụng tạm tắt' },
        variant: 'error',
        title: { en: 'The App is off. Its data is kept.', vi: 'Ứng dụng đã tạm tắt. Dữ liệu vẫn được giữ nguyên.' },
        description: {
          en: 'The App operation stopped after making changes. Close the failed operation before trying again.',
          vi: 'Thao tác ứng dụng đã dừng sau khi thay đổi một phần. Đóng thao tác lỗi trước khi thử lại.',
        },
        threeAnswers: {
          whatHappened: {
            en: `The operation for ${subjectName} stopped after partially applying changes.`,
            vi: `Thao tác cho ${subjectName} đã dừng sau khi áp dụng một phần thay đổi.`,
          },
          stillWorks: {
            en: `${subjectName} is temporarily turned off, and its data is kept. WebbiOS Core and other Apps still work.`,
            vi: `${subjectName} đang tạm tắt và dữ liệu được giữ nguyên. WebbiOS Core và các ứng dụng khác vẫn hoạt động.`,
          },
          nextStep: {
            en: 'Click "Close the failed operation" to release the lock before installing or updating again.',
            vi: 'Bấm "Đóng thao tác lỗi" để giải phóng khóa trước khi cài đặt hoặc cập nhật lại.',
          },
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
        threeAnswers: {
          whatHappened: {
            en: 'WebbiOS could not verify the deployment service or live version state yet.',
            vi: 'WebbiOS chưa thể xác minh trạng thái từ hệ thống triển khai hoặc phiên bản đang chạy.',
          },
          stillWorks: {
            en: 'Cannot be confirmed yet. Your data has not been deleted.',
            vi: 'Chưa thể xác nhận chắc chắn. Dữ liệu của bạn không bị xóa.',
          },
          nextStep: {
            en: 'Click "Check again" to re-read the live state safely.',
            vi: 'Bấm "Kiểm tra lại" để đọc lại trạng thái thực tế một cách an toàn.',
          },
        },
      };
    case 'succeeded':
      return {
        badge: { en: 'Updated', vi: 'Đã cập nhật' },
        variant: 'success',
        title: {
          en: toVer ? `Updated to version ${toVer}` : 'Update completed',
          vi: toVer ? `Đã cập nhật lên phiên bản ${toVer}` : 'Đã cập nhật thành công',
        },
        description: {
          en: 'All components are aligned and running normally.',
          vi: 'Tất cả thành phần đã đồng bộ và hoạt động bình thường.',
        },
      };
    case 'failed_unchanged': {
      if (snapshot.budgetExhausted?.errorCode === 'DAILY_BUDGET_EXHAUSTED') {
        return formatDailyBudgetExhaustedCopy(
          snapshot.budgetExhausted.resetAtUtc,
          snapshot.budgetExhausted.instanceTimezone,
          unchangedStillWorks
        );
      }
      return {
        badge: { en: 'No changes made', vi: 'Chưa thay đổi gì' },
        variant: 'warning',
        title: {
          en: 'The update did not start. Nothing changed.',
          vi: 'Bản cập nhật chưa chạy. Hệ thống không thay đổi.',
        },
        description: {
          en: 'The operation stopped before changing anything. You can safely try again.',
          vi: 'Thao tác đã dừng trước khi thực hiện bất kỳ thay đổi nào. Bạn có thể thử lại an toàn.',
        },
        threeAnswers: {
          whatHappened: {
            en: 'The update stopped during verification before applying any change.',
            vi: 'Bản cập nhật đã dừng ở bước kiểm tra trước khi áp dụng bất kỳ thay đổi nào.',
          },
          stillWorks: unchangedStillWorks,
          nextStep: {
            en: 'Click "Try again" to check the latest version and open its review page.',
            vi: 'Bấm "Thử lại" để kiểm tra phiên bản mới nhất và mở trang xem lại.',
          },
        },
      };
    }
    case 'closed':
      if (snapshot.returnedToPrevious) {
        return {
          badge: { en: 'Previous version active', vi: 'Đang chạy phiên bản trước' },
          variant: 'info',
          title: {
            en: 'The update did not finish. The previous version is running again.',
            vi: 'Bản cập nhật chưa hoàn tất. Phiên bản trước đang chạy lại.',
          },
          description: {
            en: 'Your data stayed safe and the site is running on the previous version again.',
            vi: 'Dữ liệu của bạn được giữ nguyên và trang đang chạy lại phiên bản trước.',
          },
        };
      }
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
        threeAnswers: {
          whatHappened: {
            en: 'The interrupted operation was closed through verified recovery.',
            vi: 'Thao tác bị gián đoạn đã được đóng qua bước khôi phục có xác minh.',
          },
          stillWorks: {
            en: isApp
              ? `${subjectName} is turned off with its data kept. WebbiOS Core works normally.`
              : 'Yes. The previous version of WebbiOS Core is running normally.',
            vi: isApp
              ? `${subjectName} đang tắt và dữ liệu được giữ nguyên. WebbiOS Core hoạt động bình thường.`
              : 'Có. Phiên bản trước của WebbiOS Core đang chạy bình thường.',
          },
          nextStep: {
            en: 'You can start a new update whenever you are ready.',
            vi: 'Bạn có thể bắt đầu bản cập nhật mới bất cứ khi nào sẵn sàng.',
          },
        },
      };
    case 'cancelled':
      // Section 3.1 trap: An expired approved plan can be returned as `cancelled` after `/operations` is read.
      // Never claim that a person cancelled it.
      return {
        badge: { en: 'Did not run', vi: 'Chưa chạy' },
        variant: 'outline',
        title: {
          en: 'The update did not run. Nothing changed.',
          vi: 'Bản cập nhật chưa chạy. Chưa có gì thay đổi.',
        },
        description: {
          en: 'No changes were applied to your system.',
          vi: 'Không có thay đổi nào được áp dụng cho hệ thống của bạn.',
        },
        threeAnswers: {
          whatHappened: {
            en: 'The update did not run before its plan ended or was stopped.',
            vi: 'Bản cập nhật chưa chạy trước khi kế hoạch kết thúc hoặc được dừng lại.',
          },
          stillWorks: unchangedStillWorks,
          nextStep: {
            en: 'Return to Updates if you want to review and start a new update.',
            vi: 'Quay lại mục Cập nhật nếu bạn muốn xem và bắt đầu bản cập nhật mới.',
          },
        },
      };
  }
}

export function getLifecycleActionLabel(action: NonNullable<RecoveryAction>, lang: 'en' | 'vi'): string {
  const labels: Record<NonNullable<RecoveryAction>, LocalizedText> = {
    update: { en: 'Review and update', vi: 'Xem và cập nhật' },
    check_again: { en: 'Check again', vi: 'Kiểm tra lại' },
    cancel: { en: 'Cancel', vi: 'Hủy' },
    try_again: { en: 'Try again', vi: 'Thử lại' },
    close_old: { en: 'Close the update', vi: 'Đóng bản cập nhật' },
    confirm_new: { en: 'Confirm the update', vi: 'Xác nhận bản cập nhật' },
    finish_update: { en: 'Finish the update', vi: 'Hoàn tất cập nhật' },
    return_previous: { en: 'Return to the previous version', vi: 'Quay về phiên bản trước' },
    close_failed_app: { en: 'Close the failed operation', vi: 'Đóng thao tác lỗi' },
  };
  return labels[action][lang];
}

export interface RecoveryActionExecutionResult {
  readonly ok: boolean;
  readonly kind: 'ok' | 'conflict' | 'second_step_failed' | 'http_error' | 'network_error' | 'opened_review' | 'unauthorized';
  readonly snapshot?: LifecycleRecoverySnapshot | null;
  readonly nextOpId?: string | null;
  readonly newView?: LifecycleView;
  readonly statusMessage?: string | null;
  readonly technicalError?: { readonly code: string | null; readonly detail: string | null } | null;
}

export interface RecoveryActionExecutorParams {
  readonly action: NonNullable<RecoveryAction>;
  readonly snapshot: LifecycleRecoverySnapshot;
  readonly apiBaseUrl: string;
  readonly getAuthHeaders: () => Record<string, string>;
  readonly lang: 'en' | 'vi';
  readonly refreshSnapshot: () => Promise<LifecycleRecoverySnapshot | null>;
  readonly onOpenReview?: (snapshot: LifecycleRecoverySnapshot) => Promise<void> | void;
  readonly onUnauthorized?: () => void;
}

function planEndpointPrefix(artifactType: 'core' | 'app'): string {
  return artifactType === 'app' ? '/apps/plans' : '/updates/plans';
}

/**
 * Shared action execution function used by BOTH the signed-in Dashboard (`LifecycleProvider`)
 * and the standalone `RecoveryApp`.
 *
 * Enforces authoritative recovery action invariants:
 * - `try_again` and `update` NEVER call `/resolve`; they check & open the review page.
 * - `cancel` routes to `/updates/plans/:opId/cancel` (Core) or `/apps/plans/:opId/cancel` (App) with `expectedPlanHash`.
 * - `finish_update` calls `/resolve`, then strictly verifies both HTTP status AND `dispatch.accepted === true`
 *   on `/approve` or `/redispatch`.
 * - HTTP 409 shows the server's new view and asks the person to review again (no automatic retry).
 * - Unclear network errors re-read server state before returning.
 */
export async function executeLifecycleRecoveryAction(
  params: RecoveryActionExecutorParams
): Promise<RecoveryActionExecutionResult> {
  const { action, snapshot, apiBaseUrl, getAuthHeaders, lang, refreshSnapshot, onOpenReview, onUnauthorized } = params;

  // Section 5.3: `try_again` and `update` NEVER go to `/resolve`.
  if (action === 'try_again' || action === 'update') {
    if (onOpenReview) {
      await onOpenReview(snapshot);
    }
    return { ok: true, kind: 'opened_review', snapshot };
  }

  const headers = {
    ...getAuthHeaders(),
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  try {
    if (action === 'check_again') {
      const opId = snapshot.subject?.opId;
      if (!opId) {
        const refreshed = await refreshSnapshot();
        return { ok: true, kind: 'ok', snapshot: refreshed };
      }
      const res = await fetch(`${apiBaseUrl}/updates/recovery/${encodeURIComponent(opId)}/check`, {
        method: 'POST',
        headers,
      });
      if (res.status === 401) {
        onUnauthorized?.();
        return { ok: false, kind: 'unauthorized' };
      }
      const json = (await res.json().catch(() => null)) as {
        data?: unknown;
        error_code?: string;
        error?: string;
      } | null;
      if (res.ok && json?.data) {
        const normalized = normalizeLifecycleSnapshot(json.data);
        await refreshSnapshot().catch(() => normalized);
        return { ok: true, kind: 'ok', snapshot: normalized };
      }
      const refreshed = await refreshSnapshot().catch(() => null);
      return {
        ok: false,
        kind: res.status === 409 ? 'conflict' : 'http_error',
        snapshot: refreshed,
        technicalError: { code: json?.error_code ?? `HTTP_${res.status}`, detail: json?.error ?? null },
        statusMessage:
          lang === 'vi'
            ? 'Chưa thể kiểm tra trạng thái từ máy chủ triển khai. Vui lòng thử lại sau.'
            : 'Could not verify live status right now. Please try again shortly.',
      };
    }

    const opId = snapshot.subject?.opId;
    const planHash = snapshot.subject?.planHash;
    if (!opId || !planHash) {
      const refreshed = await refreshSnapshot().catch(() => null);
      return {
        ok: false,
        kind: 'http_error',
        snapshot: refreshed,
        technicalError: { code: 'MISSING_OPERATION_SUBJECT', detail: null },
        statusMessage:
          lang === 'vi'
            ? 'Không tìm thấy thông tin tác vụ. Trạng thái mới nhất đã được đọc lại.'
            : 'Operation details were missing. The latest status has been refreshed.',
      };
    }

    if (action === 'cancel') {
      const prefix = planEndpointPrefix(snapshot.subject?.artifactType === 'app' ? 'app' : 'core');
      const cancelRes = await fetch(`${apiBaseUrl}${prefix}/${encodeURIComponent(opId)}/cancel`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expectedPlanHash: planHash }),
      });
      if (cancelRes.status === 401) {
        onUnauthorized?.();
        return { ok: false, kind: 'unauthorized' };
      }
      const cancelJson = (await cancelRes.json().catch(() => null)) as {
        error_code?: string;
        error?: string;
      } | null;
      const refreshed = await refreshSnapshot().catch(() => null);
      if (!cancelRes.ok) {
        return {
          ok: false,
          kind: cancelRes.status === 409 ? 'conflict' : 'http_error',
          snapshot: refreshed,
          newView: refreshed?.view,
          technicalError: { code: cancelJson?.error_code ?? `HTTP_${cancelRes.status}`, detail: cancelJson?.error ?? null },
          statusMessage:
            cancelRes.status === 409
              ? lang === 'vi'
                ? 'Trạng thái đã thay đổi trước khi hủy. Vui lòng kiểm tra trạng thái mới nhất rồi quyết định.'
                : 'The status changed before cancelling. Please review the latest status before continuing.'
              : lang === 'vi'
                ? 'Không thể hủy kế hoạch lúc này. Trạng thái mới nhất đã được cập nhật.'
                : 'Could not cancel the plan right now. The latest status has been refreshed.',
        };
      }
      return { ok: true, kind: 'ok', snapshot: refreshed };
    }

    // Resolve actions: `close_old`, `confirm_new`, `close_failed_app`, `finish_update`
    const res = await fetch(`${apiBaseUrl}/updates/recovery/${encodeURIComponent(opId)}/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        expectedPlanHash: planHash,
        expectedView: snapshot.view,
        action,
      }),
    });
    if (res.status === 401) {
      onUnauthorized?.();
      return { ok: false, kind: 'unauthorized' };
    }
    const json = (await res.json().catch(() => null)) as {
      data?: {
        repairPlan?: { opId: string; planHash: string; alreadyApproved?: boolean };
        returnPlan?: { opId: string; planHash: string; targetSlug?: string };
      };
      view?: unknown;
      error_code?: string;
      error?: string;
    } | null;

    if (!res.ok) {
      const refreshed = await refreshSnapshot().catch(() => null);
      const newView = typeof json?.view === 'string' ? normalizeLifecycleView(json.view) : refreshed?.view;
      if (res.status === 409) {
        return {
          ok: false,
          kind: 'conflict',
          snapshot: refreshed,
          newView,
          technicalError: { code: json?.error_code ?? 'HTTP_409', detail: json?.error ?? null },
          statusMessage:
            lang === 'vi'
              ? 'Trạng thái thực tế đã thay đổi. Vui lòng xem lại trạng thái mới trước khi tiếp tục.'
              : 'The live status changed. Please review the updated status before continuing.',
        };
      }
      return {
        ok: false,
        kind: 'http_error',
        snapshot: refreshed,
        technicalError: { code: json?.error_code ?? `HTTP_${res.status}`, detail: json?.error ?? null },
        statusMessage:
          lang === 'vi'
            ? 'Không thể thực hiện bước này lúc này. Trạng thái mới nhất đã được cập nhật.'
            : 'This action could not be completed right now. The latest status has been refreshed.',
      };
    }

    if (action === 'finish_update' && json?.data?.repairPlan) {
      const { opId: repOpId, planHash: repPlanHash, alreadyApproved } = json.data.repairPlan;
      const startUrl = alreadyApproved
        ? `${apiBaseUrl}/updates/plans/${encodeURIComponent(repOpId)}/redispatch`
        : `${apiBaseUrl}/updates/plans/${encodeURIComponent(repOpId)}/approve`;
      const startRes = await fetch(startUrl, {
        method: 'POST',
        headers,
        body: alreadyApproved ? JSON.stringify({}) : JSON.stringify({ expectedPlanHash: repPlanHash }),
      });
      if (startRes.status === 401) {
        onUnauthorized?.();
        return { ok: false, kind: 'unauthorized' };
      }
      const startJson = (await startRes.json().catch(() => null)) as {
        dispatch?: { accepted?: boolean; note?: string | null };
        error_code?: string;
        error?: string;
      } | null;
      const refreshed = await refreshSnapshot().catch(() => null);
      if (!startRes.ok || startJson?.dispatch?.accepted !== true) {
        return {
          ok: false,
          kind: 'second_step_failed',
          snapshot: refreshed,
          nextOpId: repOpId,
          technicalError: {
            code: startJson?.error_code ?? (startRes.ok ? 'DISPATCH_NOT_ACCEPTED' : `HTTP_${startRes.status}`),
            detail: startJson?.error ?? startJson?.dispatch?.note ?? null,
          },
          statusMessage:
            lang === 'vi'
              ? 'Kế hoạch hoàn tất đã được tạo nhưng chưa thể bắt đầu. Hãy bấm "Hoàn tất cập nhật" để thử tiếp tục.'
              : 'The repair plan could not be started yet. Click "Finish the update" to retry starting it.',
        };
      }
      return { ok: true, kind: 'ok', snapshot: refreshed, nextOpId: repOpId };
    }

    if (action === 'return_previous' && json?.data?.returnPlan) {
      const { opId: retOpId, planHash: retPlanHash } = json.data.returnPlan;
      const prefix = planEndpointPrefix(snapshot.subject?.artifactType === 'app' ? 'app' : 'core');
      const startRes = await fetch(`${apiBaseUrl}${prefix}/${encodeURIComponent(retOpId)}/approve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ expectedPlanHash: retPlanHash }),
      });
      if (startRes.status === 401) {
        onUnauthorized?.();
        return { ok: false, kind: 'unauthorized' };
      }
      const startJson = (await startRes.json().catch(() => null)) as {
        dispatch?: { accepted?: boolean; note?: string | null };
        error_code?: string;
        error?: string;
      } | null;
      const refreshed = await refreshSnapshot().catch(() => null);
      if (!startRes.ok || startJson?.dispatch?.accepted !== true) {
        return {
          ok: false,
          kind: 'second_step_failed',
          snapshot: refreshed,
          nextOpId: retOpId,
          technicalError: {
            code: startJson?.error_code ?? (startRes.ok ? 'DISPATCH_NOT_ACCEPTED' : `HTTP_${startRes.status}`),
            detail: startJson?.error ?? startJson?.dispatch?.note ?? null,
          },
          statusMessage:
            lang === 'vi'
              ? 'Không thể bắt đầu quay về phiên bản trước lúc này. Trạng thái mới nhất đã được cập nhật.'
              : 'Could not start returning to the previous version right now. The latest status has been refreshed.',
        };
      }
      return { ok: true, kind: 'ok', snapshot: refreshed, nextOpId: retOpId };
    }

    const refreshed = await refreshSnapshot().catch(() => null);
    return { ok: true, kind: 'ok', snapshot: refreshed };
  } catch (err) {
    // Section 5.3 / 7.8: Re-read server state after an unclear network error before enabling retry
    const refreshed = await refreshSnapshot().catch(() => null);
    return {
      ok: false,
      kind: 'network_error',
      snapshot: refreshed,
      technicalError: { code: 'NETWORK_ERROR', detail: err instanceof Error ? err.message : null },
      statusMessage:
        lang === 'vi'
          ? 'Lỗi kết nối trong khi thực hiện. Hệ thống đã đọc lại trạng thái mới nhất.'
          : 'Network error while running the action. State was refreshed before retrying.',
    };
  }
}

/**
 * Shared redispatch helper for Section 5.2 ("Send again" when `waiting` + `dispatch.accepted === false`).
 */
export async function executeLifecycleRedispatch(params: {
  readonly opId: string;
  readonly artifactType: 'core' | 'app';
  readonly apiBaseUrl: string;
  readonly getAuthHeaders: () => Record<string, string>;
  readonly lang: 'en' | 'vi';
  readonly refreshSnapshot: () => Promise<LifecycleRecoverySnapshot | null>;
  readonly onUnauthorized?: () => void;
}): Promise<RecoveryActionExecutionResult> {
  const { opId, artifactType, apiBaseUrl, getAuthHeaders, lang, refreshSnapshot, onUnauthorized } = params;
  const prefix = planEndpointPrefix(artifactType);
  try {
    const res = await fetch(`${apiBaseUrl}${prefix}/${encodeURIComponent(opId)}/redispatch`, {
      method: 'POST',
      headers: {
        ...getAuthHeaders(),
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({}),
    });
    if (res.status === 401) {
      onUnauthorized?.();
      return { ok: false, kind: 'unauthorized' };
    }
    const json = (await res.json().catch(() => null)) as {
      dispatch?: { accepted?: boolean; note?: string | null };
      error_code?: string;
      error?: string;
    } | null;
    const refreshed = await refreshSnapshot().catch(() => null);
    if (!res.ok || json?.dispatch?.accepted !== true) {
      return {
        ok: false,
        kind: res.status === 409 ? 'conflict' : 'second_step_failed',
        snapshot: refreshed,
        technicalError: {
          code: json?.error_code ?? (res.ok ? 'DISPATCH_NOT_ACCEPTED' : `HTTP_${res.status}`),
          detail: json?.error ?? json?.dispatch?.note ?? null,
        },
        statusMessage:
          res.status === 409
            ? lang === 'vi'
              ? 'Trạng thái đã thay đổi. Vui lòng xem lại trạng thái mới nhất.'
              : 'The status changed. Please review the latest status.'
            : lang === 'vi'
              ? 'Hệ thống triển khai vẫn chưa nhận được yêu cầu. Bạn có thể bấm "Gửi lại" hoặc "Hủy".'
              : 'The deployment service still did not accept the request. You can click "Send again" or "Cancel".',
      };
    }
    return { ok: true, kind: 'ok', snapshot: refreshed };
  } catch (err) {
    const refreshed = await refreshSnapshot().catch(() => null);
    return {
      ok: false,
      kind: 'network_error',
      snapshot: refreshed,
      technicalError: { code: 'NETWORK_ERROR', detail: err instanceof Error ? err.message : null },
      statusMessage:
        lang === 'vi'
          ? 'Lỗi kết nối khi gửi lại yêu cầu. Hệ thống đã đọc lại trạng thái mới nhất.'
          : 'Network error while sending again. State was refreshed before retrying.',
    };
  }
}
