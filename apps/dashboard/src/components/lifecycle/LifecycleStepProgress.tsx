/**
 * Truthful 4-step lifecycle progress list.
 *
 * - Never invents a percentage, ETA, or fake "Step x of y" bar.
 * - Shows "Step x of y" ONLY when the server supplies both `stepNumber` and `totalSteps`.
 * - Step mapping:
 *   0: Prepare / Chuẩn bị — plan is being created and approved
 *   1: Wait for its turn / Chờ tới lượt — server view `waiting`
 *   2: Install the new version / Cài phiên bản mới — server view `running`
 *   3: Check the result / Kiểm tra lại — server view `finishing`
 *   all done — server view `succeeded`
 */

import { Check, Loader2 } from 'lucide-react';
import type { LifecycleRecoverySnapshot, LifecycleView } from '../../utils/recovery-actions';

export type StepProgressPhase = 'preparing' | 'waiting' | 'running' | 'finishing' | 'succeeded';

export interface LifecycleStepProgressProps {
  readonly phase: StepProgressPhase;
  readonly lang: 'en' | 'vi';
  readonly serverProgress?: LifecycleRecoverySnapshot['progress'];
  readonly dispatchAccepted?: boolean;
}

interface StepDef {
  readonly key: string;
  readonly title: { readonly en: string; readonly vi: string };
  readonly subtitle: { readonly en: string; readonly vi: string };
}

const STEPS: readonly StepDef[] = [
  {
    key: 'prepare',
    title: { en: 'Prepare', vi: 'Chuẩn bị' },
    subtitle: {
      en: 'Creating and approving the signed update plan',
      vi: 'Kiểm tra chữ ký và duyệt kế hoạch cập nhật',
    },
  },
  {
    key: 'wait',
    title: { en: 'Wait for its turn', vi: 'Chờ tới lượt' },
    subtitle: {
      en: 'The deployment service has accepted the request',
      vi: 'Hệ thống triển khai đã nhận yêu cầu',
    },
  },
  {
    key: 'install',
    title: { en: 'Install the new version', vi: 'Cài phiên bản mới' },
    subtitle: {
      en: 'You can keep using the Dashboard while this runs',
      vi: 'Trang quản trị vẫn dùng được trong lúc cài đặt',
    },
  },
  {
    key: 'check',
    title: { en: 'Check the result', vi: 'Kiểm tra lại' },
    subtitle: {
      en: 'Verifying that the new version is running properly',
      vi: 'Kiểm tra chắc chắn phiên bản mới chạy đúng',
    },
  },
];

export function resolveStepIndex(phase: StepProgressPhase): number {
  switch (phase) {
    case 'preparing':
      return 0;
    case 'waiting':
      return 1;
    case 'running':
      return 2;
    case 'finishing':
      return 3;
    case 'succeeded':
      return 4;
  }
}

export function getStepLabelForView(view: LifecycleView, lang: 'en' | 'vi'): string | null {
  if (view === 'waiting') return STEPS[1].title[lang];
  if (view === 'running') return STEPS[2].title[lang];
  if (view === 'finishing') return STEPS[3].title[lang];
  return null;
}

export function LifecycleStepProgress({
  phase,
  lang,
  serverProgress = null,
  dispatchAccepted = false,
}: LifecycleStepProgressProps) {
  const currentIdx = resolveStepIndex(phase);
  const allDone = phase === 'succeeded';
  const showAcceptedSubtitle =
    dispatchAccepted || phase === 'running' || phase === 'finishing' || phase === 'succeeded';

  // Section 5.1: Show "Step x of y" and filled bar ONLY when server returns both stepNumber and totalSteps.
  const hasRealServerSteps =
    !allDone &&
    serverProgress !== null &&
    typeof serverProgress.stepNumber === 'number' &&
    typeof serverProgress.totalSteps === 'number' &&
    serverProgress.totalSteps > 0;

  return (
    <div className="space-y-4" data-testid="lifecycle-step-progress" data-progress-phase={phase}>
      {hasRealServerSteps && (
        <div className="space-y-1.5" data-testid="lifecycle-server-step-counter">
          <div className="text-[13px] font-medium text-[var(--ws-muted)]">
            {lang === 'vi'
              ? `Bước ${serverProgress!.stepNumber} / ${serverProgress!.totalSteps}`
              : `Step ${serverProgress!.stepNumber} of ${serverProgress!.totalSteps}`}
          </div>
          <div className="h-[6px] w-full rounded-full bg-[var(--ws-fill)] overflow-hidden">
            <div
              className="h-full rounded-full bg-[var(--ws-brand)] transition-all duration-300"
              style={{
                width: `${Math.min(
                  100,
                  Math.max(0, (serverProgress!.stepNumber! / serverProgress!.totalSteps!) * 100)
                )}%`,
              }}
            />
          </div>
        </div>
      )}

      <ol className="space-y-3" aria-label={lang === 'vi' ? 'Tiến trình cập nhật' : 'Update progress'}>
        {STEPS.map((step, idx) => {
          const state: 'done' | 'now' | 'pending' =
            allDone || idx < currentIdx ? 'done' : idx === currentIdx ? 'now' : 'pending';

          return (
            <li
              key={step.key}
              className="flex items-start gap-3"
              data-step-key={step.key}
              data-step-state={state}
              aria-current={state === 'now' ? 'step' : undefined}
            >
              <span
                className={`mt-0.5 w-[22px] h-[22px] rounded-full flex items-center justify-center flex-none transition-colors ${
                  state === 'done'
                    ? 'bg-[var(--ws-ok-bg)] text-[var(--ws-ok)]'
                    : state === 'now'
                      ? 'bg-[var(--ws-tint)] text-[var(--ws-brand)]'
                      : 'border border-[var(--ws-edge)] bg-transparent text-[var(--ws-muted)]'
                }`}
              >
                {state === 'done' ? (
                  <Check className="w-[13px] h-[13px]" strokeWidth={2.2} />
                ) : state === 'now' ? (
                  <Loader2 className="w-[13px] h-[13px] animate-spin" strokeWidth={2.2} />
                ) : (
                  <span className="w-[5px] h-[5px] rounded-full bg-[var(--ws-edge)]" />
                )}
              </span>

              <div className="min-w-0 flex-1">
                <div
                  className={`text-[14px] leading-[1.35] ${
                    state === 'pending' ? 'text-[var(--ws-muted)] font-normal' : 'text-[var(--ws-ink)] font-medium'
                  }`}
                >
                  {step.title[lang]}
                </div>
                <div className="text-[13px] text-[var(--ws-muted)] mt-0.5">
                  {step.key === 'wait' && !showAcceptedSubtitle
                    ? lang === 'vi'
                      ? 'Đang chờ hệ thống triển khai tiếp nhận yêu cầu'
                      : 'Waiting for the deployment service to start'
                    : step.subtitle[lang]}
                </div>
              </div>
            </li>
          );
        })}
      </ol>

      {!allDone && (
        <div
          className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-fill)] px-3.5 py-2.5 text-[13.5px] text-[var(--ws-ink)]"
          data-testid="lifecycle-can-close-notice"
        >
          {lang === 'vi'
            ? 'Bạn có thể đóng cửa sổ này và làm việc khác.'
            : 'You can close this window and keep working.'}
        </div>
      )}
    </div>
  );
}
