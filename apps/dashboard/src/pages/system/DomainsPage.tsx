import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, Globe, Lock, RefreshCw } from 'lucide-react';
import { Badge, Button, PageHeader } from '@webbios/ui';
import { getRuntimeConfig, webbios } from '../../api';
import type { DomainStatusSnapshot } from '../../utils/security';

const DomainsPage = () => {
  const { t, i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');

  const runtime = getRuntimeConfig();
  const [status, setStatus] = useState<DomainStatusSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadStatus = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = (await webbios.client.get('/settings/domain-status')) as {
        success?: boolean;
        data?: DomainStatusSnapshot;
        error?: string;
      };
      if (res?.success && res.data) {
        setStatus(res.data);
      } else {
        setError(res?.error || (isVi ? 'Không thể tải trạng thái tên miền.' : 'Failed to load domain status.'));
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : isVi ? 'Lỗi kết nối Core API.' : 'Core API connection error.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  const mode = status?.domainMode ?? runtime.domainMode;
  const readiness = status?.readinessStatus ?? 'pending';
  const transport = status?.transportProfile ?? 'basic_t2';

  const statusBadgeVariant =
    mode === 'custom_domain'
      ? readiness === 'verified'
        ? 'success'
        : readiness === 'failed'
          ? 'error'
          : 'warning'
      : 'default';

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('sidebar.domains', isVi ? 'Tên miền' : 'Domains')}
        guideDocId={t('domains.guideDocId')}
        description={t(
          'domains.description',
          isVi
            ? 'Trạng thái chế độ tên miền, cấu hình runtime và năng lực transport hiện tại của instance.'
            : 'Read-only status of this instance domain mode, runtime configuration endpoints, and transport capabilities.'
        )}
        actions={
          <div className="flex items-center gap-2">
            <Button type="button" variant="outline" onClick={() => void loadStatus()} disabled={loading}>
              <RefreshCw size={15} className={`mr-2 ${loading ? 'animate-spin' : ''}`} />
              {isVi ? 'Làm mới' : 'Refresh'}
            </Button>
            <Button
              type="button"
              disabled
              title={
                isVi
                  ? 'Luồng kết nối tên miền riêng tự động chưa mở trong bản hiện hành.'
                  : 'Automated custom domain connection is unavailable in the current release.'
              }
            >
              <Lock size={15} className="mr-2" />
              {isVi ? 'Kết nối tên miền riêng (chưa mở)' : 'Connect Custom Domain (Unavailable)'}
            </Button>
          </div>
        }
      />

      <div
        role="status"
        className="rounded-lg border border-amber-200 bg-amber-50 dark:border-amber-800/50 dark:bg-amber-950/20 px-4 py-3 text-sm text-amber-900 dark:text-amber-200 flex items-start gap-2.5"
      >
        <AlertTriangle size={16} className="mt-0.5 flex-shrink-0 text-amber-600 dark:text-amber-400" />
        <div className="space-y-1 text-xs leading-relaxed">
          <p className="font-medium text-sm">
            {isVi
              ? 'Chế độ chỉ đọc — Kết nối / mua tên miền chưa được kích hoạt trong bản hiện hành'
              : 'Read-Only View — Live Custom Domain Connect & Registration Unavailable'}
          </p>
          <p>
            {isVi
              ? 'Trang này hiển thị cấu hình runtime và trạng thái sẵn sàng thực tế từ Core API (không mô phỏng kết nối hay mua tên miền). Lưu ý: gói Cloudflare Free ($0) độc lập với chế độ tên miền miễn phí (*.pages.dev / *.workers.dev).'
              : 'This view reports verified runtime bindings and readiness from Core API without simulating domain connections or purchases. Note: the Cloudflare Free plan ($0) is distinct from default free hostnames.'}
          </p>
          {status && !status.canManageDomains && (
            <p className="font-medium">
              {isVi
                ? 'Tài khoản hiện tại không có quyền settings:edit (phiên human JWT) để thay đổi cấu hình tên miền.'
                : 'Your current account lacks settings:edit (human JWT session) required to change domain configuration.'}
            </p>
          )}
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-red-200 bg-red-50 dark:border-red-900/50 dark:bg-red-950/30 px-4 py-3 text-sm text-red-700 dark:text-red-300"
        >
          {error}
        </div>
      )}

      <div className="bg-surface border border-cf-border dark:bg-slate-900 dark:border-slate-800 rounded-xl shadow-sm p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-cf-border dark:border-slate-800 pb-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-blue-50 dark:bg-blue-900/30 rounded-lg flex items-center justify-center">
              <Globe className="w-5 h-5 text-primary dark:text-blue-400" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-cf-text dark:text-slate-100">
                {isVi ? 'Định danh & Điểm cuối Runtime' : 'Instance Identity & Runtime Endpoints'}
              </h2>
              <p className="text-xs text-cf-gray-text dark:text-slate-400 font-mono">
                instanceId: {status?.instanceId ?? runtime.instanceId} • configVersion: v{runtime.configVersion}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant={statusBadgeVariant}>
              {mode === 'free_domain' ? 'Free Domain Mode' : `Custom Domain (${readiness})`}
            </Badge>
            <Badge variant="default">
              {transport === 'custom_domain' ? 'Transport: Custom Domain' : 'Transport: T2 Basic Mode'}
            </Badge>
          </div>
        </div>

        <dl className="grid grid-cols-1 md:grid-cols-2 gap-4 text-sm">
          <div className="rounded-lg border border-cf-border dark:border-slate-800 p-3.5">
            <dt className="text-xs text-cf-gray-text dark:text-slate-400">Admin Origin</dt>
            <dd className="mt-1 font-mono text-xs text-cf-text dark:text-slate-200 break-all">
              {status?.adminOrigin ?? runtime.adminOrigin}
            </dd>
          </div>
          <div className="rounded-lg border border-cf-border dark:border-slate-800 p-3.5">
            <dt className="text-xs text-cf-gray-text dark:text-slate-400">Core API Origin</dt>
            <dd className="mt-1 font-mono text-xs text-cf-text dark:text-slate-200 break-all">
              {status?.apiOrigin ?? runtime.apiOrigin}
            </dd>
          </div>
        </dl>

        <div>
          <h3 className="text-sm font-medium text-cf-text dark:text-slate-100 mb-3">
            {isVi ? 'Năng lực đã xác minh theo chế độ hiện tại' : 'Verified Capabilities for Current Mode'}
          </h3>
          {loading ? (
            <p className="text-xs text-cf-gray-text dark:text-slate-400">
              {t('common.loading', isVi ? 'Đang tải...' : 'Loading...')}
            </p>
          ) : (
            <div className="divide-y divide-cf-border dark:divide-slate-800 rounded-lg border border-cf-border dark:border-slate-800">
              {(status?.capabilities ?? []).map((cap) => (
                <div key={cap.id} className="px-4 py-3 flex items-center justify-between gap-4 text-sm">
                  <span className="text-cf-text dark:text-slate-200">{cap.label}</span>
                  <Badge
                    variant={
                      cap.status === 'available'
                        ? 'success'
                        : cap.status === 'requires_custom_domain'
                          ? 'warning'
                          : 'default'
                    }
                    className="inline-flex items-center gap-1 whitespace-nowrap"
                  >
                    {cap.status === 'available' ? <CheckCircle2 size={12} /> : <Lock size={12} />}
                    {cap.status}
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default DomainsPage;
