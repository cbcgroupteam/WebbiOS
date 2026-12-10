import { useState, useEffect, useCallback } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  DownloadCloud,
  HelpCircle,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { Badge, Button } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import { useUpdateChecker, type DiscoveryChannel } from '../../hooks/useUpdateChecker';
import { webbios } from '../../api';

interface JournalOperationItem {
  opId: string;
  operationType: string;
  targetSlug: string;
  targetVersion: string | null;
  planHash: string;
  state: string;
  createdAt: string;
  updatedAt: string;
  receipt?: { failureMessage?: string | null; deploymentId?: string | null } | null;
}

export const UpdatesPage = () => {
  const { t, i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const {
    channel,
    setChannel,
    status,
    checkResult,
    errorCode,
    deferredMessage,
    loadingStatus,
    loadingCheck,
    loadStatus,
    checkUpdate,
  } = useUpdateChecker(true, 'preview');

  const [operations, setOperations] = useState<JournalOperationItem[]>([]);
  const [actionNotice, setActionNotice] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [approvingId, setApprovingId] = useState<string | null>(null);

  const loadOperations = useCallback(async () => {
    try {
      const res = (await webbios.client.get('/updates/operations')) as {
        success?: boolean;
        data?: JournalOperationItem[];
      };
      if (res?.success && Array.isArray(res.data)) {
        setOperations(res.data);
      }
    } catch {
      // Leave previous table rows untouched; main status reports connectivity errors
    }
  }, []);

  useEffect(() => {
    void loadOperations();
  }, [loadOperations]);

  const handleManualCheck = async () => {
    setActionNotice(null);
    await loadStatus();
    await loadOperations();
    const res = await checkUpdate(channel);
    if (!res.ok) {
      setActionNotice({ kind: 'error', text: `${res.code}: ${res.message}` });
    }
  };

  const handleApprovePlan = async (op: JournalOperationItem) => {
    setApprovingId(op.opId);
    setActionNotice(null);
    try {
      const res = (await webbios.client.post(`/updates/plans/${encodeURIComponent(op.opId)}/approve`, {
        expectedPlanHash: op.planHash,
      })) as { success?: boolean; dispatch?: { note?: string }; error?: string };
      if (res?.success) {
        setActionNotice({
          kind: 'info',
          text:
            res.dispatch?.note ||
            (isVi
              ? `Đã phê duyệt kế hoạch ${op.opId}. Thực thi qua Executor/CLI được ủy quyền (không mô phỏng hoàn tất).`
              : `Approved plan ${op.opId}. Execute via an authorized executor/CLI (not marked succeeded until signed receipt verification).`),
        });
        await loadOperations();
      } else {
        setActionNotice({ kind: 'error', text: res?.error || 'Approval failed' });
      }
    } catch (err: unknown) {
      setActionNotice({ kind: 'error', text: err instanceof Error ? err.message : 'Approval failed' });
    } finally {
      setApprovingId(null);
    }
  };

  const observedLabel = status?.coreReleaseVersion || status?.apiVersion || (isVi ? 'Chưa xác minh' : 'Unverified');
  const stateBadge =
    status?.versionState === 'aligned'
      ? { variant: 'success' as const, text: isVi ? 'Đồng bộ' : 'Aligned' }
      : status?.versionState === 'intermediate_mismatch'
        ? { variant: 'error' as const, text: isVi ? 'Lệch phiên bản trung gian' : 'Intermediate Mismatch' }
        : { variant: 'warning' as const, text: isVi ? 'Chưa xác minh runtime' : 'Unverified Runtime' };

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold text-cf-text dark:text-slate-100">
              {t('webbios.updates.title', isVi ? 'Cập nhật hệ thống' : 'System Updates')}
            </h1>
            <button
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent('webbios:open-support', { detail: { docId: t('webbios.updatesGuideDocId') } })
                )
              }
              className="text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 transition-colors focus:outline-none mt-1"
              title={t('common.viewGuide', 'View user guide')}
            >
              <HelpCircle size={18} strokeWidth={1.5} />
            </button>
          </div>
          <p className="text-cf-gray-text dark:text-slate-400 mt-1">
            {t(
              'webbios.updates.subtitle',
              isVi
                ? 'Theo dõi phiên bản runtime quan sát thật và hàng đợi kế hoạch cập nhật có chữ ký.'
                : 'Inspect observed runtime release metadata and signed update operation plans.'
            )}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <select
            aria-label={isVi ? 'Kênh phát hành' : 'Release channel'}
            value={channel}
            onChange={(e) => setChannel(e.target.value as DiscoveryChannel)}
            className="border border-cf-border dark:border-slate-700 bg-surface dark:bg-slate-900 text-cf-text dark:text-slate-200 rounded-md px-3 py-2 text-sm"
          >
            <option value="preview">preview (RC)</option>
            <option value="dev">dev (RC)</option>
            <option value="stable" disabled>
              stable ({isVi ? 'đang khóa' : 'deferred'})
            </option>
          </select>

          <Button
            type="button"
            variant="outline"
            onClick={() => void handleManualCheck()}
            disabled={loadingCheck || loadingStatus}
            className="flex items-center gap-2"
          >
            <RefreshCw className={loadingCheck ? 'animate-spin' : ''} size={15} />
            <span>{loadingCheck ? (isVi ? 'Đang kiểm tra...' : 'Checking...') : isVi ? 'Kiểm tra bản mới' : 'Check updates'}</span>
          </Button>
        </div>
      </div>

      {status?.activeBlockingOperation && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 dark:border-red-900/50 dark:bg-red-950/30 p-4 text-sm text-red-800 dark:text-red-300 flex items-start gap-3"
        >
          <AlertTriangle size={18} className="mt-0.5 flex-shrink-0" />
          <div>
            <p className="font-semibold">
              {isVi ? 'Khóa vận hành / Yêu cầu phục hồi đang bật' : 'Blocking Operation Active'}
            </p>
            <p className="text-xs mt-0.5 font-mono">
              {status.activeBlockingOperation.opId} — state: {status.activeBlockingOperation.state}
            </p>
          </div>
        </div>
      )}

      <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-lg shadow-sm overflow-hidden">
        <div className="p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center space-x-4">
              <div className="bg-gray-100 dark:bg-slate-800 p-3 rounded-full text-cf-gray-text dark:text-slate-400">
                <DownloadCloud size={28} />
              </div>
              <div>
                <h2 className="text-lg font-medium text-cf-text dark:text-slate-100">
                  {t('webbios.updates.versionStatus', isVi ? 'Trạng thái phiên bản quan sát thực tế' : 'Observed Runtime Versions')}
                </h2>
                <p className="text-sm text-cf-gray-text dark:text-slate-400 mt-0.5">
                  slug: <span className="font-mono">{status?.releaseSlug ?? 'webbios-core'}</span> •{' '}
                  <span className="font-medium text-cf-text dark:text-slate-100">{observedLabel}</span>{' '}
                  <span className="text-xs">({status?.source ?? 'unverified'})</span>
                </p>
              </div>
            </div>

            <Badge variant={stateBadge.variant}>{stateBadge.text}</Badge>
          </div>

          <dl className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <div className="rounded-lg border border-cf-border dark:border-slate-800 p-3">
              <dt className="text-cf-gray-text dark:text-slate-400">Core API</dt>
              <dd className="mt-1 font-mono text-cf-text dark:text-slate-100">{status?.apiVersion ?? 'unverified'}</dd>
              <dd className="mt-0.5 font-mono text-[11px] text-cf-gray-text truncate" title={status?.apiReleaseDigest ?? ''}>
                {status?.apiReleaseDigest ? `sha256:${status.apiReleaseDigest.slice(0, 16)}...` : 'digest: unverified'}
              </dd>
            </div>
            <div className="rounded-lg border border-cf-border dark:border-slate-800 p-3">
              <dt className="text-cf-gray-text dark:text-slate-400">Admin Dashboard</dt>
              <dd className="mt-1 font-mono text-cf-text dark:text-slate-100">{status?.dashboardVersion ?? 'unverified'}</dd>
              <dd className="mt-0.5 font-mono text-[11px] text-cf-gray-text truncate" title={status?.dashboardReleaseDigest ?? ''}>
                {status?.dashboardReleaseDigest
                  ? `sha256:${status.dashboardReleaseDigest.slice(0, 16)}...`
                  : 'digest: unverified'}
              </dd>
            </div>
            <div className="rounded-lg border border-cf-border dark:border-slate-800 p-3">
              <dt className="text-cf-gray-text dark:text-slate-400">Core D1 Schema</dt>
              <dd className="mt-1 font-mono text-cf-text dark:text-slate-100">
                {status?.schemaObserved ? status.schemaVersion ?? 'empty' : 'unverified'}
              </dd>
              <dd className="mt-0.5 text-[11px] text-cf-gray-text">
                {status?.schemaObserved ? `${status.appliedCount} migrations applied` : 'HTTP DDL upgrade disabled (503)'}
              </dd>
            </div>
          </dl>

          {checkResult && (
            <div className="rounded-lg border border-blue-200 dark:border-blue-900/60 bg-blue-50/70 dark:bg-blue-950/20 p-4 text-sm space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-medium text-cf-text dark:text-slate-100">
                  {checkResult.hasUpdate ? <DownloadCloud size={16} /> : <CheckCircle2 size={16} className="text-green-600" />}
                  <span>
                    {checkResult.channel}: {checkResult.candidateVersion}
                    {checkResult.isDowngrade ? ' (downgrade blocked)' : ''}
                  </span>
                </div>
                <Badge variant={checkResult.signatureVerified ? 'success' : 'warning'} className="inline-flex items-center gap-1">
                  <ShieldCheck size={12} />
                  {checkResult.signatureVerified ? 'ES256 verified' : 'JWKS unconfigured'}
                </Badge>
              </div>
              {checkResult.appCompatibility.length > 0 && (
                <ul className="text-xs space-y-1">
                  {checkResult.appCompatibility.map((item) => (
                    <li key={item.slug} className="font-mono">
                      {item.slug} ({item.status}) requires {item.requiredCoreRange ?? 'none'} —{' '}
                      {item.compatible ? 'COMPATIBLE' : 'INCOMPATIBLE'}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {(actionNotice || deferredMessage) && (
            <div
              role="status"
              className={`p-3.5 rounded-lg border text-xs ${
                actionNotice?.kind === 'info'
                  ? 'bg-blue-50 border-blue-200 text-blue-900 dark:bg-blue-950/20 dark:border-blue-800/60 dark:text-blue-200'
                  : 'bg-amber-50 border-amber-200 text-amber-900 dark:bg-amber-950/20 dark:border-amber-800/50 dark:text-amber-300'
              }`}
            >
              {actionNotice ? actionNotice.text : `${errorCode ? `${errorCode}: ` : ''}${deferredMessage}`}
            </div>
          )}
        </div>
      </div>

      <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-lg shadow-sm overflow-hidden">
        <div className="px-6 py-4 border-b border-cf-border dark:border-slate-800 flex items-center justify-between">
          <h2 className="text-base font-medium text-cf-text dark:text-slate-100">
            {isVi ? 'Nhật ký Operation Journal' : 'Lifecycle Operation Journal'}
          </h2>
          <span className="text-xs text-cf-gray-text dark:text-slate-400">
            {status?.executorDispatchConfigured
              ? isVi
                ? 'Dispatch ngoài: đã cấu hình'
                : 'External dispatch: configured'
              : isVi
                ? 'Dispatch ngoài: tắt (chờ Executor/CLI)'
                : 'External dispatch: disabled (manual CLI/executor)'}
          </span>
        </div>
        <div className="overflow-x-auto">
          {operations.length === 0 ? (
            <p className="p-6 text-sm text-cf-gray-text dark:text-slate-400">
              {isVi ? 'Chưa có kế hoạch vận hành nào được ghi nhận.' : 'No lifecycle operation plans recorded yet.'}
            </p>
          ) : (
            <table className="min-w-full divide-y divide-cf-border dark:divide-slate-800 text-xs">
              <thead className="bg-gray-50 dark:bg-slate-800/50 text-left text-cf-gray-text dark:text-slate-400">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Operation ID</th>
                  <th className="px-4 py-2.5 font-medium">Type</th>
                  <th className="px-4 py-2.5 font-medium">Target</th>
                  <th className="px-4 py-2.5 font-medium">State</th>
                  <th className="px-4 py-2.5 font-medium">Updated</th>
                  <th className="px-4 py-2.5 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-cf-border dark:divide-slate-800">
                {operations.map((op) => (
                  <tr key={op.opId}>
                    <td className="px-4 py-2.5 font-mono text-cf-text dark:text-slate-200">{op.opId}</td>
                    <td className="px-4 py-2.5 font-mono">{op.operationType}</td>
                    <td className="px-4 py-2.5 font-mono">
                      {op.targetSlug}
                      {op.targetVersion ? `@${op.targetVersion}` : ''}
                    </td>
                    <td className="px-4 py-2.5">
                      <Badge
                        variant={
                          op.state === 'succeeded'
                            ? 'success'
                            : op.state === 'recovery_required' || op.state === 'failed'
                              ? 'error'
                              : 'warning'
                        }
                      >
                        {op.state}
                      </Badge>
                    </td>
                    <td className="px-4 py-2.5 text-cf-gray-text">{op.updatedAt}</td>
                    <td className="px-4 py-2.5 text-right">
                      {op.state === 'planned' ? (
                        <Button
                          type="button"
                          size="sm"
                          disabled={approvingId === op.opId}
                          onClick={() => void handleApprovePlan(op)}
                        >
                          {approvingId === op.opId
                            ? isVi
                              ? 'Đang duyệt...'
                              : 'Approving...'
                            : isVi
                              ? 'Phê duyệt Plan'
                              : 'Approve Plan'}
                        </Button>
                      ) : (
                        <span className="text-cf-gray-text">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
};
