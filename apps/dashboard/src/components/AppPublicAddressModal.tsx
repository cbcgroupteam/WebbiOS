import { useCallback, useEffect, useState } from 'react';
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
}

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

export default function AppPublicAddressModal({
  open,
  appSlug,
  appName,
  onClose,
  onNavigateUpdates,
}: AppPublicAddressModalProps) {
  const { i18n } = useTranslation();
  const isVi = !(i18n.language || 'vi').toLowerCase().startsWith('en');

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [payload, setPayload] = useState<PublicAddressApiPayload | null>(null);
  const [labelInput, setLabelInput] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [localConflictKind, setLocalConflictKind] = useState<'another_app' | 'another_worker' | 'dns_record' | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    setLocalError(null);
    try {
      const res = (await webbios.client.get(`/apps/${encodeURIComponent(appSlug)}/public-address`)) as {
        success?: boolean;
        supported?: boolean;
        data?: PublicAddressApiPayload | null;
      };
      if (res?.supported && res.data) {
        setPayload(res.data);
        setLabelInput((prev) => prev || res.data!.label || res.data!.suggestedLabel || '');
        setLocalConflictKind(res.data.conflictKind ?? null);
      } else {
        setPayload(null);
      }
    } catch (err: unknown) {
      setLocalError(
        err instanceof Error
          ? err.message
          : isVi
            ? 'Không thể tải trạng thái địa chỉ công khai.'
            : 'Unable to load public address status.'
      );
    } finally {
      setLoading(false);
    }
  }, [appSlug, isVi]);

  useEffect(() => {
    if (!open) return;
    setConfirmed(false);
    void loadStatus();
  }, [open, loadStatus]);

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
      const planRes = (await webbios.client.post(`/apps/${encodeURIComponent(appSlug)}/public-address/plan`, {
        label: cleanLabel,
      })) as {
        success?: boolean;
        data?: { opId: string; planHash: string };
        error_code?: string;
        error?: string;
        conflictKind?: 'another_app' | 'another_worker' | 'dns_record';
      };
      if (!planRes?.success || !planRes.data?.opId || !planRes.data?.planHash) {
        if (planRes?.conflictKind) setLocalConflictKind(planRes.conflictKind);
        setLocalError(
          planRes?.error ||
            (isVi ? 'Không thể lập kế hoạch gắn địa chỉ.' : 'Could not create public address plan.')
        );
        return;
      }

      await webbios.client.post(`/apps/${encodeURIComponent(appSlug)}/public-address/approve`, {
        opId: planRes.data.opId,
        expectedPlanHash: planRes.data.planHash,
      });
      setConfirmed(false);
      await loadStatus();
    } catch (err: unknown) {
      const body =
        err && typeof err === 'object' && 'body' in err && (err as { body?: unknown }).body
          ? ((err as { body: Record<string, unknown> }).body)
          : null;
      const ck = body?.conflictKind;
      if (ck === 'another_app' || ck === 'another_worker' || ck === 'dns_record') {
        setLocalConflictKind(ck);
      }
      setLocalError(
        typeof body?.error === 'string'
          ? body.error
          : err instanceof Error
            ? err.message
            : isVi
              ? 'Không thể thực hiện gắn địa chỉ.'
              : 'Unable to attach public address.'
      );
      await loadStatus();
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
      await loadStatus();
    } catch (err: unknown) {
      setLocalError(
        err instanceof Error
          ? err.message
          : isVi
            ? 'Không thể kiểm tra địa chỉ lúc này.'
            : 'Unable to check reachability right now.'
      );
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
      await loadStatus();
    } catch (err: unknown) {
      setLocalError(
        err instanceof Error
          ? err.message
          : isVi
            ? 'Thao tác khôi phục chưa thành công.'
            : 'Recovery action failed.'
      );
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
      <div className="w-full max-w-lg rounded-2xl border border-gray-200 bg-white p-5 shadow-xl dark:border-neutral-700 dark:bg-neutral-900 sm:p-6">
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

        {loading && !payload ? (
          <div className="py-8 text-center text-sm text-gray-500">
            {isVi ? 'Đang kiểm tra trạng thái...' : 'Checking status...'}
          </div>
        ) : !payload ? (
          <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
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
                {payload.hostname && (
                  <p className="mt-1 font-mono text-xs">{payload.hostname}</p>
                )}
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
                    className="rounded-lg border border-blue-300 bg-white px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-50 dark:border-blue-800 dark:bg-neutral-900 dark:text-blue-300"
                  >
                    {isVi ? 'Kiểm tra lại' : 'Check again'}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void handleRecoverAction('close')}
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
                {payload.hostname && (
                  <p className="mt-1 font-mono text-xs">{payload.hostname}</p>
                )}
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

            {/* State: needs_attention */}
            {!needsExecutorUpdate && state === 'needs_attention' && (
              <div
                className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
                data-testid="public-address-state-needs-attention"
              >
                <div className="flex items-center gap-2 font-medium">
                  <AlertTriangle className="h-4 w-4" />
                  <span>{isVi ? 'Cần chú ý' : 'Needs attention'}</span>
                </div>
                {payload.hostname && (
                  <p className="mt-1 font-mono text-xs">{payload.hostname}</p>
                )}
                <p className="mt-1.5 text-xs leading-relaxed">
                  {payload.attachedAt
                    ? isVi
                      ? 'Địa chỉ vẫn chưa truy cập được qua HTTPS sau 30 phút. Hãy bấm Kiểm tra lại hoặc kiểm tra trạng thái tên miền của bạn.'
                      : 'The address is still not reachable over HTTPS after 30 minutes. Press Check again or verify your domain status.'
                    : payload.errorDetail ||
                      (isVi
                        ? 'Thao tác gắn địa chỉ chưa hoàn tất. Hãy bấm Kiểm tra lại hoặc Đóng để bắt đầu lại.'
                        : 'The address setup did not complete. Press Check again or Close to start again.')}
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
                    className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-50"
                  >
                    {isVi ? 'Kiểm tra lại' : 'Check again'}
                  </button>
                  {!payload.attachedAt && payload.latestOperation && payload.latestOperation.state !== 'compensated' && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleRecoverAction('close')}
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

            {/* Setup / Start again form (for not_set_up, already_in_use, or closed/failed needs_attention without attached address) */}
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

                  {localError && (
                    <p className="text-xs text-red-600 dark:text-red-400" role="alert">
                      {localError}
                    </p>
                  )}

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
