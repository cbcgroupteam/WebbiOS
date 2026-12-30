import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, Globe, RefreshCw } from 'lucide-react';
import { Badge, Button, PageHeader, uiIconProps } from '@webbios/ui';
import { getRuntimeConfig, webbios } from '../../api';
import { sanitizeAdminError } from '../../utils/admin-i18n';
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
        setError(sanitizeAdminError(res, 'Không thể tải trạng thái tên miền.', 'Failed to load domain status.', isVi));
      }
    } catch (err: unknown) {
      setError(sanitizeAdminError(err, 'Không thể tải trạng thái tên miền.', 'Failed to load domain status.', isVi));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  const mode = status?.domainMode ?? runtime.domainMode;
  const readiness = status?.readinessStatus ?? 'pending';

  const statusBadgeVariant =
    mode === 'custom_domain'
      ? readiness === 'verified'
        ? 'success'
        : readiness === 'failed'
          ? 'error'
          : 'warning'
      : 'default';

  const modeLabel =
    mode === 'custom_domain'
      ? isVi
        ? 'Tên miền riêng'
        : 'Custom domain'
      : isVi
        ? 'Địa chỉ mặc định (workers.dev)'
        : 'Default address (workers.dev)';

  const readinessLabel =
    mode !== 'custom_domain'
      ? isVi
        ? 'Đang hoạt động'
        : 'Active'
      : readiness === 'verified'
        ? isVi
          ? 'Đã xác minh và hoạt động'
          : 'Verified and active'
        : readiness === 'failed'
          ? isVi
            ? 'Cần kiểm tra cấu hình DNS'
            : 'DNS check needed'
          : isVi
            ? 'Đang chờ xác minh'
            : 'Pending verification';

  const adminAddress = status?.adminOrigin || runtime.adminOrigin || window.location.origin;
  const apiAddress = status?.apiOrigin || runtime.apiOrigin || '—';

  return (
    <div className="space-y-5 max-w-4xl" data-testid="domains-page">
      <PageHeader
        title={t('sidebar.domains', isVi ? 'Tên miền' : 'Domains')}
        description={
          isVi
            ? 'Các địa chỉ đang được sử dụng và trạng thái hoạt động hiện tại của hệ thống.'
            : 'Addresses currently in use and their live status.'
        }
        actions={
          <Button type="button" variant="secondary" onClick={() => void loadStatus()} disabled={loading}>
            <RefreshCw {...uiIconProps('small')} className={loading ? 'animate-spin' : ''} />
            <span>{isVi ? 'Làm mới' : 'Refresh'}</span>
          </Button>
        }
      />

      {error ? (
        <div
          role="alert"
          className="rounded-[12px] border border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] p-4 flex items-start justify-between gap-3"
        >
          <div className="flex items-start gap-2.5 text-[14px] text-[var(--ws-danger)]">
            <AlertTriangle {...uiIconProps('small')} className="mt-0.5 flex-none" />
            <span>{error}</span>
          </div>
          <Button variant="secondary" onClick={() => void loadStatus()}>
            {isVi ? 'Thử lại' : 'Retry'}
          </Button>
        </div>
      ) : loading ? (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-5 space-y-3" aria-busy="true">
          <div className="h-4 w-44 rounded bg-[var(--ws-fill)] animate-pulse" />
          <div className="h-4 w-72 rounded bg-[var(--ws-fill)] animate-pulse" />
        </div>
      ) : (
        <div className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] divide-y divide-[var(--ws-line-soft)]">
          <div className="p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <Globe {...uiIconProps('menu')} className="text-[var(--ws-muted)] flex-none" />
              <div>
                <div className="text-[14px] font-medium text-[var(--ws-ink)]">
                  {isVi ? 'Chế độ địa chỉ' : 'Address mode'}
                </div>
                <div className="text-[13px] text-[var(--ws-muted)]">{modeLabel}</div>
              </div>
            </div>
            <Badge variant={statusBadgeVariant}>
              {readiness === 'verified' || mode !== 'custom_domain' ? (
                <CheckCircle2 {...uiIconProps('small')} className="mr-1 inline" />
              ) : null}
              {readinessLabel}
            </Badge>
          </div>

          <div className="p-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-[14px] font-medium text-[var(--ws-ink)]">
                {isVi ? 'Trang quản trị' : 'Admin dashboard'}
              </div>
              <div className="text-[13px] text-[var(--ws-muted)]">
                {isVi ? 'Địa chỉ đăng nhập và quản lý hệ thống' : 'Address used to sign in and manage this instance'}
              </div>
            </div>
            <span className="text-[14px] text-[var(--ws-ink)] break-all">{adminAddress}</span>
          </div>

          <div className="p-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-[14px] font-medium text-[var(--ws-ink)]">
                {isVi ? 'Máy chủ API' : 'API address'}
              </div>
              <div className="text-[13px] text-[var(--ws-muted)]">
                {isVi ? 'Địa chỉ kết nối dữ liệu của WebbiOS Core' : 'Endpoint serving WebbiOS Core data'}
              </div>
            </div>
            <span className="text-[14px] text-[var(--ws-ink)] break-all">{apiAddress}</span>
          </div>
        </div>
      )}
    </div>
  );
};

export default DomainsPage;
