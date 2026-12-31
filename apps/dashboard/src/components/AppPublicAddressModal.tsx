import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Globe, CheckCircle2, Clock, AlertTriangle, RefreshCw, X, ShieldAlert } from 'lucide-react';
import { webbios } from '../api';
import type { MfeAppPublicAddressState, MfeAppPublicAddressStatus } from '../utils/mfe-host-bridge';

interface ExecutorPrereqInfo {
  required: boolean;
  mode: 'compatible' | 'self_update' | 'legacy_oauth_bootstrap' | 'unreachable';
  currentVersion: string | null;
  minRequiredVersion: string | null;
  bootstrapUrl?: string;
}

interface PublicAddressApiPayload {
  slug: string;
  siteDomain: string | null;
  domainMode: string;
  suggestedLabel: string;
  suggestedHostname: string | null;
  purpose: { vi: string; en: string };
  state: MfeAppPublicAddressState;
  hostname: string | null;
  label: string | null;
  attachedAt: string | null;
  lastCheckedAt: string | null;
  reachableAt: string | null;
  conflictKind: 'another_app' | 'another_worker' | 'dns_record' | null;
  errorCode: string | null;
  errorDetail: string | null;
  latestOperation: {
    opId: string;
    planHash: string;
    state: string;
    publicAddressHostname?: string | null;
    publicAddressLabel?: string | null;
  } | null;
  executorPrerequisite: ExecutorPrereqInfo | null;
}

export interface AppPublicAddressModalProps {
  open: boolean;
  appSlug: string;
  appName?: string;
  onClose: (latest: MfeAppPublicAddressStatus | null) => void;
  onNavigateUpdates?: () => void;
  /** Optional override for growing auto-poll delays (defaults to [2s, 4s, 8s, 15s, 30s]). */
  pollDelaysMs?: readonly number[];
}

/** C-5: Growing auto-check intervals (ms) while state is `being_created` or `being_prepared`. */
const AUTO_POLL_DELAYS_MS = [2_000, 4_000, 8_000, 15_000, 30_000] as const;

function toBridgeStatus(payload: PublicAddressApiPayload | null): MfeAppPublicAddressStatus | null {
  if (!payload) return null;
  return {
    supported: true,
    state: payload.state,
    siteDomain: payload.siteDomain,
    suggestedLabel: payload.suggestedLabel,
    suggestedHostname: payload.suggestedHostname,
    hostname: payload.hostname,
    label: payload.label,
    purpose: payload.purpose,
    conflictKind: payload.conflictKind,
    errorCode: payload.errorCode,
    attachedAt: payload.attachedAt,
    reachableAt: payload.reachableAt,
  };
}

/** C-6: Translate every Core/Executor error code into plain Vietnamese or English — never show raw English errorDetail on vi! */
export function translatePublicAddressErrorCode(code: string | null | undefined, isVi: boolean): string {
  switch (code) {
    case 'OPERATION_STILL_RUNNING':
      return isVi
        ? 'Thao tác vẫn đang chạy trên bộ triển khai. Vui lòng chờ hoàn tất trước khi đóng.'
        : 'The operation is still running in the Executor. Please wait for it to finish before closing.';
    case 'EXECUTOR_STATUS_UNCONFIRMED':
      return isVi
        ? 'Chưa thể xác nhận bộ triển khai đã dừng. Vui lòng bấm Kiểm tra lại sau giây lát.'
        : 'Could not confirm whether the Executor has stopped yet. Please press Check again in a moment.';
    case 'DISPATCH_REFUSED':
    case 'DISPATCH_NOT_SENT':
      return isVi
        ? 'Bộ triển khai tạm thời chưa nhận được yêu cầu. Bạn có thể bấm Bắt đầu lại.'
        : 'The Executor could not accept the request right now. You can press Start again.';
    case 'PLAN_EXPIRED':
    case 'APPROVAL_EXPIRED':
      return isVi
        ? 'Yêu cầu gắn địa chỉ đã hết hạn trước khi chạy. Hãy bấm Bắt đầu lại.'
        : 'The address setup request expired before running. Press Start again.';
    case 'PLAN_NOT_APPROVED':
      return isVi
        ? 'Yêu cầu gắn địa chỉ chưa được xác nhận. Hãy bấm Bắt đầu lại.'
        : 'The address setup request was not confirmed. Press Start again.';
    case 'OPERATION_LOCK_ACTIVE':
      return isVi
        ? 'Hệ thống đang thực hiện một thao tác cập nhật khác. Hãy đợi xong rồi thử lại.'
        : 'Another update operation is currently running on this site. Wait for it to finish and try again.';
    case 'APP_PUBLIC_ADDRESS_ALREADY_CONFIGURED':
      return isVi
        ? 'Ứng dụng này đã có địa chỉ công khai được gắn. Phiên bản này hỗ trợ một địa chỉ cho mỗi ứng dụng.'
        : 'This App already has a public address attached. Only one address per App is supported in this version.';
    case 'PUBLIC_ADDRESS_RESERVED_LABEL':
    case 'PUBLIC_ADDRESS_HOST_RESERVED':
      return isVi
        ? 'Nhãn này đã được hệ thống hoặc ứng dụng khác giữ chỗ. Hãy chọn một nhãn khác.'
        : 'This label is reserved by WebbiOS or another App. Please choose another label.';
    case 'PUBLIC_ADDRESS_INVALID_LABEL':
    case 'PUBLIC_ADDRESS_LABEL_REQUIRED':
    case 'PUBLIC_ADDRESS_NESTED_SUBDOMAIN_FORBIDDEN':
    case 'PUBLIC_ADDRESS_WILDCARD_FORBIDDEN':
    case 'PUBLIC_ADDRESS_APEX_FORBIDDEN':
      return isVi
        ? 'Nhãn chỉ gồm một phần tên miền phụ dùng chữ thường (a-z), số (0-9) và gạch ngang (-).'
        : 'Enter a single subdomain label using lowercase letters (a-z), digits (0-9), and hyphens (-).';
    case 'CUSTOM_DOMAIN_REQUIRED':
      return isVi
        ? 'Cần kết nối tên miền riêng đã xác minh trước khi gắn địa chỉ công khai.'
        : 'A verified custom domain is required before setting up a public address.';
    case 'ADDRESS_IN_USE':
      return isVi
        ? 'Tên địa chỉ này đang được sử dụng. Hãy chọn một nhãn khác.'
        : 'This address name is already in use. Please choose another label.';
    case 'PUBLIC_ADDRESS_UNREACHABLE_TIMEOUT':
      return isVi
        ? 'Địa chỉ vẫn chưa truy cập được qua HTTPS sau 30 phút. Hãy bấm Kiểm tra lại hoặc kiểm tra tên miền của bạn.'
        : 'The address is still not reachable over HTTPS after 30 minutes. Press Check again or check your domain.';
    case 'PUBLIC_ADDRESS_TEMPORARILY_UNREACHABLE':
      return isVi
        ? 'Địa chỉ tạm thời không truy cập được qua các lần kiểm tra gần đây. Địa chỉ vẫn được giữ nguyên; hãy bấm Kiểm tra lại.'
        : 'This address is not reachable at the moment after repeated checks. Your address remains attached; press Check again.';
    case 'CF_DNS_READ_FORBIDDEN':
      return isVi
        ? 'Không có quyền đọc bản ghi DNS trên Cloudflare nên WebbiOS đã dừng an toàn trước khi thay đổi.'
        : 'Cloudflare refused reading DNS records, so WebbiOS stopped safely without making any changes.';
    case 'ATTACH_ADDRESS_OUTCOME_UNCERTAIN':
    case 'ATTACH_ADDRESS_RECOVERY_REQUIRED':
      return isVi
        ? 'Cloudflare chưa xác nhận xong việc gắn địa chỉ. Hãy bấm Kiểm tra lại sau giây lát.'
        : 'Cloudflare has not confirmed the attachment yet. Press Check again in a moment.';
    case 'APPROVAL_CONFLICT':
      return isVi
        ? 'Một thao tác trước đó vẫn chưa kết thúc nên chưa thể bắt đầu yêu cầu mới. Hãy bấm Kiểm tra lại hoặc Đóng rồi thử lại.'
        : 'A previous operation has not finished yet, so a new request cannot be approved. Press Check again or Close, then try again.';
    case 'APP_NOT_ACTIVE':
      return isVi
        ? 'Ứng dụng hiện chưa ở trạng thái hoạt động nên chưa thể gắn địa chỉ công khai. Hãy mở lại hoặc hoàn tất cài đặt ứng dụng trước.'
        : 'This App is not active yet, so a public address cannot be attached. Activate or finish installing the App first.';
    case 'APP_WORKER_NOT_FOUND':
      return isVi
        ? 'Không tìm thấy dịch vụ Worker của ứng dụng trên Cloudflare. Hãy kiểm tra lại ứng dụng trong mục Ứng dụng hoặc cài lại.'
        : 'The App Worker could not be found in Cloudflare. Check the App status in Apps or reinstall it before setting up a public address.';
    case 'APP_WORKER_OWNERSHIP_UNVERIFIED':
      return isVi
        ? 'WebbiOS chưa xác minh được quyền sở hữu Worker của ứng dụng trên Cloudflare nên đã dừng an toàn. Hãy cập nhật hoặc cài lại ứng dụng rồi thử lại.'
        : 'WebbiOS could not verify ownership of the App Worker in Cloudflare and stopped safely. Update or reinstall the App, then try again.';
    case 'CF_PAGINATION_LIMIT_EXCEEDED':
      return isVi
        ? 'Tên miền trên Cloudflare có quá nhiều bản ghi nên WebbiOS chưa đọc hết danh sách để kiểm tra an toàn. Hãy kiểm tra bớt bản ghi DNS trên Cloudflare rồi thử lại.'
        : 'Your Cloudflare zone has too many records to inspect completely, so WebbiOS stopped safely. Review or reduce DNS records in Cloudflare, then try again.';
    default:
      return isVi
        ? 'Thao tác gắn địa chỉ chưa hoàn tất. Hãy bấm Kiểm tra lại hoặc đóng để bắt đầu lại.'
        : 'The address setup did not complete. Press Check again or Close to start again.';
  }
}

function extractErrorCodeFromThrown(err: unknown): string | null {
  if (err && typeof err === 'object') {
    const e = err as Record<string, unknown>;
    if (typeof e.errorCode === 'string' && e.errorCode) return e.errorCode;
    if (typeof e.error_code === 'string' && e.error_code) return e.error_code;
    if (typeof e.code === 'string' && e.code) return e.code;
    const nested = (
      e.data && typeof e.data === 'object'
        ? e.data
        : e.body && typeof e.body === 'object'
          ? e.body
          : null
    ) as Record<string, unknown> | null;
    if (nested) {
      if (typeof nested.error_code === 'string' && nested.error_code) return nested.error_code;
      if (typeof nested.errorCode === 'string' && nested.errorCode) return nested.errorCode;
      if (typeof nested.code === 'string' && nested.code) return nested.code;
    }
  }
  return null;
}

export default function AppPublicAddressModal({
  open,
  appSlug,
  appName,
  onClose,
  onNavigateUpdates,
  pollDelaysMs,
}: AppPublicAddressModalProps) {
  const { i18n } = useTranslation();
  const isVi = !(i18n.language || 'vi').toLowerCase().startsWith('en');

  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [notSupported, setNotSupported] = useState(false);
  const [busy, setBusy] = useState(false);
  const [payload, setPayload] = useState<PublicAddressApiPayload | null>(null);
  const [labelInput, setLabelInput] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [localConflictKind, setLocalConflictKind] = useState<'another_app' | 'another_worker' | 'dns_record' | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const pollAttemptRef = useRef(0);
  const initialAutoCheckedRef = useRef(false);
  const payloadRef = useRef<PublicAddressApiPayload | null>(null);
  payloadRef.current = payload;
  const effectivePollDelays = pollDelaysMs && pollDelaysMs.length > 0 ? pollDelaysMs : AUTO_POLL_DELAYS_MS;

  const loadStatus = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!opts?.silent) {
        setLoading(true);
        setLoadFailed(false);
        setNotSupported(false);
        setLocalError(null);
      }
      try {
        const res = (await webbios.client.get(`/apps/${encodeURIComponent(appSlug)}/public-address`)) as {
          success?: boolean;
          supported?: boolean;
          data?: PublicAddressApiPayload | null;
        };
        if (res?.supported === false) {
          setPayload(null);
          setNotSupported(true);
          setLoadFailed(false);
        } else if (res?.supported && res.data) {
          setPayload(res.data);
          setNotSupported(false);
          setLoadFailed(false);
          setLabelInput((prev) => prev || res.data!.label || res.data!.suggestedLabel || '');
          setLocalConflictKind(res.data.conflictKind ?? null);
        } else {
          setLoadFailed(true);
          setLocalError(
            isVi ? 'Không thể tải trạng thái địa chỉ công khai lúc này.' : 'Unable to load public address status right now.'
          );
        }
      } catch (err: unknown) {
        const code = extractErrorCodeFromThrown(err);
        setLoadFailed(true);
        setNotSupported(false);
        setLocalError(
          code
            ? translatePublicAddressErrorCode(code, isVi)
            : isVi
              ? 'Không thể tải trạng thái địa chỉ công khai. Vui lòng thử lại.'
              : 'Could not load public address status. Please try again.'
        );
      } finally {
        if (!opts?.silent) setLoading(false);
      }
    },
    [appSlug, isVi]
  );

  // C-5: Load status on open
  useEffect(() => {
    if (!open) {
      pollAttemptRef.current = 0;
      initialAutoCheckedRef.current = false;
      return;
    }
    setConfirmed(false);
    pollAttemptRef.current = 0;
    initialAutoCheckedRef.current = false;
    void loadStatus();
  }, [open, loadStatus]);

  // C-5: Auto-check once on open + continuously at growing intervals while `being_created` or `being_prepared`.
  // Always schedules the next timer after EVERY response — including same state and transient errors!
  const shouldAutoPoll = Boolean(
    open && !busy && payload && (payload.state === 'being_created' || payload.state === 'being_prepared')
  );
  useEffect(() => {
    if (!shouldAutoPoll) {
      if (!open || (payload && payload.state !== 'being_created' && payload.state !== 'being_prepared')) {
        pollAttemptRef.current = 0;
      }
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const scheduleNext = () => {
      if (cancelled) return;
      const cur = payloadRef.current;
      if (!cur || (cur.state !== 'being_created' && cur.state !== 'being_prepared')) {
        pollAttemptRef.current = 0;
        return;
      }
      const delayMs = !initialAutoCheckedRef.current
        ? Math.min(150, effectivePollDelays[0] ?? 150)
        : effectivePollDelays[Math.min(pollAttemptRef.current, effectivePollDelays.length - 1)];
      timer = setTimeout(() => {
        if (cancelled) return;
        initialAutoCheckedRef.current = true;
        pollAttemptRef.current += 1;
        void runOneCheck();
      }, delayMs);
    };

    const runOneCheck = async () => {
      try {
        const cur = payloadRef.current;
        if (cur?.state === 'being_prepared') {
          await webbios.client.post(`/apps/${encodeURIComponent(appSlug)}/public-address/check`, {});
        } else if (cur?.state === 'being_created' && cur.latestOperation?.opId) {
          await webbios.client.post(`/apps/${encodeURIComponent(appSlug)}/public-address/recover`, {
            opId: cur.latestOperation.opId,
            action: 'check',
          });
        }
      } catch {
        // Ignore transient poll errors; loadStatus refreshes state and scheduleNext keeps polling
      }
      if (!cancelled) {
        try {
          await loadStatus({ silent: true });
        } catch {
          // Keep polling even after a transient status fetch error
        }
      }
      if (!cancelled) {
        scheduleNext();
      }
    };

    scheduleNext();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [shouldAutoPoll, open, appSlug, loadStatus, effectivePollDelays]);

  if (!open) return null;

  const siteDomain = payload?.siteDomain ?? null;
  const cleanLabel = labelInput.trim().toLowerCase();
  const previewHost = siteDomain && cleanLabel ? `${cleanLabel}.${siteDomain}` : '';
  const state = payload?.state ?? 'not_set_up';
  const conflictKind = localConflictKind ?? payload?.conflictKind ?? null;
  const prereq = payload?.executorPrerequisite ?? null;
  const needsExecutorUpdate = Boolean(prereq?.required);

  const conflictReasonText = (kind: string | null): string => {
    if (kind === 'another_app') {
      return isVi
        ? 'Tên này đang được một ứng dụng khác trên website sử dụng. Hãy chọn nhãn khác.'
        : 'This address is already used by another App on this website. Please choose another label.';
    }
    if (kind === 'another_worker') {
      return isVi
        ? 'Tên này đang được một dịch vụ khác trong Cloudflare sử dụng. Hãy chọn nhãn khác hoặc kiểm tra trên Cloudflare.'
        : 'This address is already attached to another Worker in Cloudflare. Choose another label or inspect it in Cloudflare.';
    }
    if (kind === 'dns_record') {
      return isVi
        ? 'Tên này đã có bản ghi DNS sẵn trong tên miền của bạn. WebbiOS không ghi đè; hãy chọn nhãn khác hoặc kiểm tra bản ghi DNS trên Cloudflare.'
        : 'This name already has an existing DNS record on your domain. WebbiOS will not overwrite it; choose another label or inspect DNS records in Cloudflare.';
    }
    return isVi
      ? 'Tên này đang được sử dụng. Hãy chọn một nhãn khác.'
      : 'This address is already in use. Please choose another label.';
  };

  const handleStartAttach = async () => {
    if (!payload || !cleanLabel || busy) return;
    setBusy(true);
    setLocalError(null);
    setLocalConflictKind(null);
    try {
      // C-7: If there is an unfinished/stopped previous operation, close it first using the exact same rules as "Close"
      // before creating a new plan (refuses cleanly if Executor is still running).
      const prevOp = payload.latestOperation;
      if (prevOp?.opId && prevOp.state !== 'succeeded' && prevOp.state !== 'compensated') {
        try {
          await webbios.client.post(`/apps/${encodeURIComponent(appSlug)}/public-address/recover`, {
            opId: prevOp.opId,
            action: 'close',
          });
        } catch (closeErr: unknown) {
          const closeCode = extractErrorCodeFromThrown(closeErr);
          if (closeCode !== 'OPERATION_ALREADY_FINALIZED') {
            setLocalError(translatePublicAddressErrorCode(closeCode, isVi));
            await loadStatus({ silent: true });
            return;
          }
        }
      }

      const planRes = (await webbios.client.post(`/apps/${encodeURIComponent(appSlug)}/public-address/plan`, {
        label: cleanLabel,
      })) as {
        success?: boolean;
        data?: { opId: string; planHash: string };
        error_code?: string;
        conflictKind?: 'another_app' | 'another_worker' | 'dns_record';
      };
      if (!planRes?.success || !planRes.data?.opId || !planRes.data?.planHash) {
        if (planRes?.conflictKind) setLocalConflictKind(planRes.conflictKind);
        setLocalError(translatePublicAddressErrorCode(planRes?.error_code, isVi));
        return;
      }

      await webbios.client.post(`/apps/${encodeURIComponent(appSlug)}/public-address/approve`, {
        opId: planRes.data.opId,
        expectedPlanHash: planRes.data.planHash,
      });
      setConfirmed(false);
      pollAttemptRef.current = 0;
      await loadStatus({ silent: true });
    } catch (err: unknown) {
      const errObj = err && typeof err === 'object' ? (err as Record<string, unknown>) : null;
      const nested =
        errObj?.data && typeof errObj.data === 'object'
          ? (errObj.data as Record<string, unknown>)
          : errObj?.body && typeof errObj.body === 'object'
            ? (errObj.body as Record<string, unknown>)
            : null;
      const ck = nested?.conflictKind;
      if (ck === 'another_app' || ck === 'another_worker' || ck === 'dns_record') {
        setLocalConflictKind(ck);
      }
      setLocalError(translatePublicAddressErrorCode(extractErrorCodeFromThrown(err), isVi));
      await loadStatus({ silent: true });
    } finally {
      setBusy(false);
    }
  };

  const handleCheckReachability = async () => {
    if (busy) return;
    setBusy(true);
    setLocalError(null);
    try {
      await webbios.client.post(`/apps/${encodeURIComponent(appSlug)}/public-address/check`, {});
      await loadStatus({ silent: true });
    } catch (err: unknown) {
      setLocalError(translatePublicAddressErrorCode(extractErrorCodeFromThrown(err), isVi));
    } finally {
      setBusy(false);
    }
  };

  const handleRecoverAction = async (action: 'check' | 'close') => {
    const opId = payload?.latestOperation?.opId;
    if (!opId || busy) return;
    setBusy(true);
    setLocalError(null);
    try {
      await webbios.client.post(`/apps/${encodeURIComponent(appSlug)}/public-address/recover`, {
        opId,
        action,
      });
      await loadStatus({ silent: true });
    } catch (err: unknown) {
      setLocalError(translatePublicAddressErrorCode(extractErrorCodeFromThrown(err), isVi));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wb-public-address-modal-title"
      data-testid="core-public-address-modal"
    >
      {/* C-6: Constrain height and allow vertical scroll on 360x640 phone viewports so nothing is clipped */}
      <div className="max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-2xl border border-gray-200 bg-white p-5 shadow-xl dark:border-neutral-700 dark:bg-neutral-900 sm:p-6">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-blue-50 text-blue-600 dark:bg-blue-950/60 dark:text-blue-400">
              <Globe className="h-5 w-5" />
            </div>
            <div>
              <h2
                id="wb-public-address-modal-title"
                className="text-base font-semibold text-gray-900 dark:text-gray-100"
              >
                {isVi ? 'Địa chỉ công khai cho ứng dụng' : 'Public address for App'}
              </h2>
              <p className="text-xs text-gray-500 dark:text-gray-400">{appName || appSlug}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => onClose(toBridgeStatus(payload))}
            aria-label={isVi ? 'Đóng' : 'Close'}
            className="rounded-lg p-1.5 text-gray-400 hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-neutral-800"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* C-5: Always show errors in EVERY state (not hidden inside setup form) */}
        {localError && !loadFailed && (
          <div
            className="mt-4 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
            role="alert"
            data-testid="public-address-error-banner"
          >
            {localError}
          </div>
        )}

        {loading && !payload && !loadFailed ? (
          <div className="py-8 text-center text-sm text-gray-500">
            {isVi ? 'Đang kiểm tra trạng thái...' : 'Checking status...'}
          </div>
        ) : loadFailed && !payload ? (
          /* C-5: Distinct failed-load state with Try again button (never misreports "not supported") */
          <div
            className="mt-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200"
            role="alert"
            data-testid="public-address-state-load-failed"
          >
            <p className="font-medium">
              {isVi ? 'Không thể tải trạng thái địa chỉ' : 'Unable to load address status'}
            </p>
            <p className="mt-1 text-xs leading-relaxed">
              {localError ||
                (isVi
                  ? 'Hệ thống tạm thời chưa phản hồi. Vui lòng thử lại.'
                  : 'The server did not respond in time. Please try again.')}
            </p>
            <div className="mt-3">
              <button
                type="button"
                onClick={() => void loadStatus()}
                data-testid="public-address-retry-load-btn"
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-700"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {isVi ? 'Thử lại' : 'Try again'}
              </button>
            </div>
          </div>
        ) : notSupported || !payload ? (
          <div
            className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
            data-testid="public-address-state-not-supported"
          >
            {isVi
              ? 'Ứng dụng này chưa khai báo hỗ trợ gắn địa chỉ công khai.'
              : 'This App does not declare public address support.'}
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            {/* Manifest plain purpose */}
            <p className="text-sm text-gray-600 dark:text-gray-300">
              {isVi ? payload.purpose.vi : payload.purpose.en}
            </p>

            {/* Executor too old */}
            {needsExecutorUpdate && (
              <div
                className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
                data-testid="public-address-state-executor-update"
              >
                <p className="font-medium">
                  {isVi ? 'Cần cập nhật bộ triển khai trước' : 'Executor update required first'}
                </p>
                <p className="mt-1 text-xs leading-relaxed">
                  {isVi
                    ? `Bộ triển khai hiện tại (${prereq?.currentVersion || 'cũ'}) chưa hỗ trợ gắn địa chỉ công khai tự động. Hãy cập nhật lên bản ${prereq?.minRequiredVersion || 'mới hơn'} trước.`
                    : `Your current Executor (${prereq?.currentVersion || 'older'}) does not support automatic public address setup yet. Update to ${prereq?.minRequiredVersion || 'a newer version'} first.`}
                </p>
                {onNavigateUpdates && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose(toBridgeStatus(payload));
                      onNavigateUpdates();
                    }}
                    className="mt-3 inline-flex items-center rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700"
                  >
                    {isVi ? 'Mở trang Cập nhật hệ thống' : 'Open System Updates'}
                  </button>
                )}
              </div>
            )}

            {/* State: workers.dev unavailable */}
            {!needsExecutorUpdate && state === 'workers_dev_unavailable' && (
              <div
                className="rounded-xl border border-gray-200 bg-gray-50 p-4 text-sm text-gray-700 dark:border-neutral-700 dark:bg-neutral-800/60 dark:text-gray-200"
                data-testid="public-address-state-workers-dev"
              >
                <p className="font-medium">
                  {isVi ? 'Cần tên miền riêng đã xác minh' : 'Verified custom domain required'}
                </p>
                <p className="mt-1 text-xs leading-relaxed text-gray-600 dark:text-gray-300">
                  {isVi
                    ? 'Website này đang chạy trên địa chỉ tạm workers.dev nên chưa thể gắn địa chỉ công khai riêng cho ứng dụng. Hãy kết nối tên miền riêng trước.'
                    : 'This website is currently running on a workers.dev address and cannot attach a custom public address for Apps. Connect your own custom domain first.'}
                </p>
              </div>
            )}

            {/* State: being_created */}
            {!needsExecutorUpdate && state === 'being_created' && (
              <div
                className="rounded-xl border border-blue-200 bg-blue-50 p-4 text-sm text-blue-900 dark:border-blue-900/60 dark:bg-blue-950/40 dark:text-blue-200"
                data-testid="public-address-state-creating"
              >
                <div className="flex items-center gap-2 font-medium">
                  <RefreshCw className="h-4 w-4 animate-spin" />
                  <span>{isVi ? 'Đang tạo địa chỉ...' : 'Creating address...'}</span>
                </div>
                {payload.hostname && <p className="mt-1 font-mono text-xs">{payload.hostname}</p>}
                <p className="mt-1.5 text-xs leading-relaxed">
                  {isVi
                    ? 'WebbiOS đang gắn địa chỉ vào ứng dụng. Bạn có thể rời khỏi trang này và quay lại sau.'
                    : 'WebbiOS is attaching this address to the App. You may leave this page and come back later.'}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleRecoverAction('check')}
                    data-testid="public-address-check-btn"
                    className="rounded-lg border border-blue-300 bg-white px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50 dark:border-blue-800 dark:bg-neutral-900 dark:text-blue-300"
                  >
                    {isVi ? 'Kiểm tra lại' : 'Check again'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleRecoverAction('close')}
                    data-testid="public-address-close-op-btn"
                    className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-gray-300"
                  >
                    {isVi ? 'Đóng thao tác' : 'Close'}
                  </button>
                </div>
              </div>
            )}

            {/* State: being_prepared (NEVER shown as a failure!) */}
            {!needsExecutorUpdate && state === 'being_prepared' && (
              <div
                className="rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-900 dark:border-sky-900/60 dark:bg-sky-950/40 dark:text-sky-200"
                data-testid="public-address-state-preparing"
              >
                <div className="flex items-center gap-2 font-medium">
                  <Clock className="h-4 w-4" />
                  <span>{isVi ? 'Đang chuẩn bị địa chỉ' : 'Being prepared'}</span>
                </div>
                {payload.hostname && <p className="mt-1 font-mono text-xs">{payload.hostname}</p>}
                <p className="mt-1.5 text-xs leading-relaxed">
                  {isVi
                    ? 'Địa chỉ đã được gắn xong. DNS và chứng chỉ bảo mật HTTPS có thể mất vài phút để sẵn sàng. Bạn có thể rời khỏi trang này và quay lại kiểm tra sau.'
                    : 'The address is attached. DNS and the HTTPS certificate can take several minutes to become ready. You may leave this page and come back later.'}
                </p>
                <div className="mt-3">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleCheckReachability()}
                    data-testid="public-address-check-btn"
                    className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                    {isVi ? 'Kiểm tra lại' : 'Check again'}
                  </button>
                </div>
              </div>
            )}

            {/* State: working */}
            {!needsExecutorUpdate && state === 'working' && (
              <div
                className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm text-emerald-900 dark:border-emerald-900/60 dark:bg-emerald-950/40 dark:text-emerald-200"
                data-testid="public-address-state-working"
              >
                <div className="flex items-center gap-2 font-medium">
                  <CheckCircle2 className="h-4 w-4" />
                  <span>{isVi ? 'Đang hoạt động' : 'Working'}</span>
                </div>
                {payload.hostname && (
                  <p className="mt-1 font-mono text-sm font-semibold">https://{payload.hostname}</p>
                )}
                <p className="mt-2 text-xs leading-relaxed text-emerald-800 dark:text-emerald-300">
                  {isVi
                    ? 'Mỗi ứng dụng hỗ trợ một địa chỉ công khai trong phiên bản này. Địa chỉ này sẽ vẫn nằm trên Cloudflare ngay cả sau khi bạn gỡ ứng dụng.'
                    : 'One public address per App is supported in this version. This address stays in Cloudflare even after the App is uninstalled.'}
                </p>
              </div>
            )}

            {/* State: needs_attention (C-6: localized by errorCode, never raw English errorDetail on vi!) */}
            {!needsExecutorUpdate && state === 'needs_attention' && (
              <div
                className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
                data-testid="public-address-state-needs-attention"
              >
                <div className="flex items-center gap-2 font-medium">
                  <AlertTriangle className="h-4 w-4" />
                  <span>{isVi ? 'Cần chú ý' : 'Needs attention'}</span>
                </div>
                {payload.hostname && <p className="mt-1 font-mono text-xs">{payload.hostname}</p>}
                <p className="mt-1.5 text-xs leading-relaxed">
                  {translatePublicAddressErrorCode(
                    payload.errorCode ||
                      (payload.attachedAt ? 'PUBLIC_ADDRESS_UNREACHABLE_TIMEOUT' : 'ATTACH_ADDRESS_RECOVERY_REQUIRED'),
                    isVi
                  )}
                </p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      payload.attachedAt
                        ? void handleCheckReachability()
                        : void handleRecoverAction('check')
                    }
                    data-testid="public-address-check-btn"
                    className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-50"
                  >
                    {isVi ? 'Kiểm tra lại' : 'Check again'}
                  </button>
                  {!payload.attachedAt &&
                    payload.latestOperation &&
                    payload.latestOperation.state !== 'compensated' &&
                    payload.latestOperation.state !== 'failed' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleRecoverAction('close')}
                        data-testid="public-address-close-op-btn"
                        className="rounded-lg border border-amber-400 bg-white px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-700 dark:bg-neutral-900 dark:text-amber-200"
                      >
                        {isVi ? 'Đóng' : 'Close'}
                      </button>
                    )}
                </div>
              </div>
            )}

            {/* State: already_in_use */}
            {!needsExecutorUpdate && (state === 'already_in_use' || conflictKind) && state !== 'working' && (
              <div
                className="rounded-xl border border-orange-200 bg-orange-50 p-4 text-sm text-orange-950 dark:border-orange-900/60 dark:bg-orange-950/40 dark:text-orange-200"
                data-testid="public-address-state-already-in-use"
              >
                <div className="flex items-center gap-2 font-medium">
                  <ShieldAlert className="h-4 w-4" />
                  <span>{isVi ? 'Tên địa chỉ đang được sử dụng' : 'Address already in use'}</span>
                </div>
                <p className="mt-1 text-xs leading-relaxed">{conflictReasonText(conflictKind)}</p>
              </div>
            )}

            {/* Setup / Start again form */}
            {!needsExecutorUpdate &&
              siteDomain &&
              !payload.attachedAt &&
              (state === 'not_set_up' || state === 'already_in_use' || state === 'needs_attention') && (
                <div className="space-y-3 rounded-xl border border-gray-200 p-4 dark:border-neutral-700">
                  <div>
                    <label
                      htmlFor="wb-public-address-label-input"
                      className="block text-xs font-medium text-gray-700 dark:text-gray-300"
                    >
                      {isVi ? 'Tên địa chỉ' : 'Address label'}
                    </label>
                    <div className="mt-1.5 flex items-center rounded-lg border border-gray-300 bg-white focus-within:border-blue-500 focus-within:ring-1 focus-within:ring-blue-500 dark:border-neutral-600 dark:bg-neutral-800">
                      <input
                        id="wb-public-address-label-input"
                        type="text"
                        value={labelInput}
                        onChange={(e) => {
                          setLabelInput(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''));
                          setLocalError(null);
                          setLocalConflictKind(null);
                        }}
                        placeholder={payload.suggestedLabel}
                        className="w-full bg-transparent px-3 py-2 text-sm text-gray-900 outline-none dark:text-gray-100"
                        disabled={busy}
                      />
                      <span className="shrink-0 border-l border-gray-200 bg-gray-50 px-3 py-2 font-mono text-xs text-gray-600 dark:border-neutral-700 dark:bg-neutral-900 dark:text-gray-300">
                        .{siteDomain}
                      </span>
                    </div>
                  </div>

                  {previewHost && (
                    <div className="rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-700 dark:bg-neutral-800/70 dark:text-gray-300">
                      <p>
                        {isVi ? 'Địa chỉ sẽ được tạo: ' : 'Address to be created: '}
                        <strong className="font-mono">https://{previewHost}</strong>
                      </p>
                      <p className="mt-1 text-gray-500 dark:text-gray-400">
                        {isVi
                          ? 'Địa chỉ này mở công khai cho mọi người truy cập. Mỗi ứng dụng dùng một địa chỉ và địa chỉ vẫn nằm trên Cloudflare sau khi gỡ ứng dụng.'
                          : 'This address is open to the public. One address per App is supported, and it stays in Cloudflare even after uninstalling the App.'}
                      </p>
                    </div>
                  )}

                  <label className="flex items-start gap-2 text-xs text-gray-700 dark:text-gray-300">
                    <input
                      type="checkbox"
                      checked={confirmed}
                      onChange={(e) => setConfirmed(e.target.checked)}
                      className="mt-0.5 rounded border-gray-300"
                      disabled={busy}
                    />
                    <span>
                      {isVi
                        ? 'Tôi hiểu địa chỉ này sẽ công khai và đồng ý để WebbiOS tạo trên tên miền của tôi.'
                        : 'I understand this address is open to the public and approve creating it on my domain.'}
                    </span>
                  </label>

                  <div className="flex flex-wrap justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => onClose(toBridgeStatus(payload))}
                      className="rounded-lg border border-gray-300 px-3.5 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50 dark:border-neutral-600 dark:text-gray-300 dark:hover:bg-neutral-800"
                    >
                      {isVi ? 'Hủy' : 'Cancel'}
                    </button>
                    <button
                      type="button"
                      disabled={busy || !cleanLabel || !confirmed}
                      onClick={() => void handleStartAttach()}
                      data-testid="public-address-confirm-btn"
                      className="rounded-lg bg-blue-600 px-4 py-2 text-xs font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {busy
                        ? isVi
                          ? 'Đang gửi...'
                          : 'Submitting...'
                        : state === 'not_set_up'
                          ? isVi
                            ? 'Gắn địa chỉ'
                            : 'Attach address'
                          : isVi
                            ? 'Bắt đầu lại'
                            : 'Start again'}
                    </button>
                  </div>
                </div>
              )}
          </div>
        )}
      </div>
    </div>
  );
}
