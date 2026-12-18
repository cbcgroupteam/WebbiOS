import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, Globe, Info, Lock, X } from 'lucide-react';
import { Badge, Button } from '@webbios/ui';
import { useAuth } from '../App';
import { webbios } from '../api';
import type { DomainStatusSnapshot } from '../utils/security';
import { shouldDisplayDomainModeBanner } from '../utils/security';

export function DomainModeBanner() {
  const { isAuthenticated, user } = useAuth();
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'en').toLowerCase().startsWith('vi');

  const [status, setStatus] = useState<DomainStatusSnapshot | null>(null);
  const [dismissing, setDismissing] = useState(false);
  const [dismissError, setDismissError] = useState<string | null>(null);

  useEffect(() => {
    if (!isAuthenticated || !user) {
      setStatus(null);
      return;
    }
    let cancelled = false;
    void webbios.client
      .get('/settings/domain-status')
      .then((res: { success?: boolean; data?: DomainStatusSnapshot }) => {
        if (!cancelled && res?.success && res.data) {
          setStatus(res.data);
        }
      })
      .catch(() => {
        // Keep silent non-blocking banner failure without claiming custom domain verified
      });
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, user?.id]);

  if (!status || !shouldDisplayDomainModeBanner(status)) {
    return null;
  }

  const handleDismiss = async () => {
    if (!status.dismissible || dismissing) return;
    setDismissing(true);
    setDismissError(null);
    try {
      const res = (await webbios.client.post('/settings/domain-guidance/dismiss', {
        capabilitiesFingerprint: status.capabilitiesFingerprint,
      })) as { success?: boolean; error?: string };
      if (res?.success) {
        setStatus((prev) => (prev ? { ...prev, dismissed: true, shouldShowBanner: false } : null));
      } else {
        setDismissError(
          res?.error ||
            (isVi ? 'Không thể lưu trạng thái ẩn thông báo.' : 'Could not save dismissal state.')
        );
      }
    } catch (err: unknown) {
      setDismissError(
        err instanceof Error
          ? err.message
          : isVi
            ? 'Không thể lưu trạng thái ẩn thông báo.'
            : 'Could not save dismissal state.'
      );
    } finally {
      setDismissing(false);
    }
  };

  const isFreeDomain = status.domainMode === 'free_domain';
  const hasDomainlessApps =
    isFreeDomain &&
    Array.isArray(status.capabilities) &&
    status.capabilities.some((cap) => cap.id === 'domainless_app_transport' && cap.status === 'available');
  const isFailed = !isFreeDomain && status.readinessStatus === 'failed';

  const capabilityBadge = (capStatus: string) => {
    if (capStatus === 'available') {
      return {
        variant: 'success' as const,
        icon: <CheckCircle2 size={12} />,
        text: isVi ? 'Khả dụng' : 'Available',
      };
    }
    if (capStatus === 'requires_custom_domain') {
      return {
        variant: 'warning' as const,
        icon: <Globe size={12} />,
        text: isVi ? 'Cần tên miền riêng' : 'Requires custom domain',
      };
    }
    return {
      variant: 'default' as const,
      icon: <Lock size={12} />,
      text: isVi ? 'Chưa khả dụng ở bản này' : 'Not available yet',
    };
  };

  return (
    <section
      role="region"
      aria-label={t(
        'domains.guidance.ariaLabel',
        isVi ? 'Thông tin chế độ tên miền' : 'Domain mode guidance'
      )}
      className={`mb-6 rounded-xl border p-4 shadow-sm ${
        isFailed
          ? 'border-red-200 bg-red-50/90 text-red-900 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200'
          : isFreeDomain
            ? 'border-blue-200 bg-blue-50/80 text-slate-900 dark:border-blue-900/60 dark:bg-slate-900 dark:text-slate-100'
            : 'border-amber-200 bg-amber-50/90 text-amber-950 dark:border-amber-800/60 dark:bg-amber-950/20 dark:text-amber-200'
      }`}
    >
      <div className="flex items-start justify-between gap-4">
        <div className="flex items-start gap-3 min-w-0">
          <div className="mt-0.5 flex-shrink-0">
            {isFreeDomain ? (
              <Info size={18} className="text-primary dark:text-blue-400" />
            ) : (
              <AlertTriangle
                size={18}
                className={isFailed ? 'text-red-600 dark:text-red-400' : 'text-amber-600 dark:text-amber-400'}
              />
            )}
          </div>
          <div className="space-y-2 min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">
                {isFreeDomain
                  ? t(
                      'domains.guidance.freeTitle',
                      isVi
                        ? 'Đang chạy ở Chế độ Tên miền Miễn phí (Free Domain Mode)'
                        : 'Running in Free Domain Mode'
                    )
                  : isFailed
                    ? t(
                        'domains.guidance.failedTitle',
                        isVi
                          ? 'Xác minh tên miền riêng thất bại'
                          : 'Custom Domain readiness check failed'
                      )
                    : t(
                        'domains.guidance.pendingTitle',
                        isVi
                          ? 'Tên miền riêng đang chờ xác minh sẵn sàng'
                          : 'Custom Domain readiness pending'
                      )}
              </h2>
              <Badge variant={isFailed ? 'error' : isFreeDomain ? 'default' : 'warning'}>
                {isFreeDomain
                  ? hasDomainlessApps
                    ? isVi
                      ? 'Chế độ Tên miền Miễn phí'
                      : 'Free Domain Mode'
                    : `T2 Basic • ${status.domainMode}`
                  : `${status.domainMode} • ${status.readinessStatus}`}
              </Badge>
            </div>

            <p className="text-xs leading-relaxed text-slate-700 dark:text-slate-300">
              {isFreeDomain
                ? hasDomainlessApps
                  ? isVi
                    ? 'Không gian làm việc WebbiOS, cập nhật Core và các Ứng dụng tương thích đã sẵn sàng ở Chế độ Tên miền Miễn phí mà không bắt buộc mua tên miền. Bạn có thể kết nối tên miền riêng bất cứ lúc nào để dùng địa chỉ thương hiệu — gói Cloudflare Free ($0) hỗ trợ tên miền riêng mà không cần nâng cấp gói trả phí.'
                    : 'Your WebbiOS workspace, Core updates, and compatible Apps are ready in Free Domain Mode without purchasing a domain. Connect a custom domain whenever you want branded URLs — the Cloudflare Free plan ($0) supports custom domains without upgrading to a paid Cloudflare plan.'
                  : isVi
                    ? 'Bạn vẫn có thể tiếp tục sử dụng các tính năng Core được hỗ trợ mà không bắt buộc mua tên miền. Lưu ý: gói Cloudflare Free ($0) khác với tên miền mặc định miễn phí — kết nối tên miền riêng không đòi hỏi nâng cấp gói Cloudflare trả phí.'
                    : 'You can continue using supported Core features without purchasing a domain. Note: the Cloudflare Free plan ($0) is distinct from default free hostnames — connecting your own domain does not require upgrading to a paid Cloudflare plan.'
                : isVi
                  ? 'Trạng thái tên miền riêng chưa được xác minh sẵn sàng. Hệ thống giữ chế độ vận hành hạn chế cho đến khi cấu hình DNS/TLS và runtime config khớp hoàn toàn.'
                  : 'Custom domain readiness is not yet verified. Restricted mode remains active until DNS/TLS and runtime configuration alignment are verified.'}
            </p>

            {Array.isArray(status.capabilities) && status.capabilities.length > 0 && (
              <ul className="flex flex-wrap gap-2 pt-1">
                {status.capabilities.map((cap) => {
                  const meta = capabilityBadge(cap.status);
                  return (
                    <li
                      key={cap.id}
                      className="inline-flex items-center gap-1.5 rounded-md border border-cf-border dark:border-slate-700 bg-surface/90 dark:bg-slate-800/80 px-2 py-1 text-xs"
                    >
                      <span className="text-cf-text dark:text-slate-200">{cap.label}:</span>
                      <Badge variant={meta.variant} className="inline-flex items-center gap-1 text-[11px]">
                        {meta.icon}
                        {meta.text}
                      </Badge>
                    </li>
                  );
                })}
              </ul>
            )}

            <div className="flex flex-wrap items-center gap-3 pt-1">
              {status.canManageDomains ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => navigate('/settings/domains')}
                  className="inline-flex items-center gap-1.5"
                >
                  <Globe size={14} />
                  {t(
                    'domains.guidance.connectCta',
                    isVi ? 'Kết nối tên miền riêng' : 'Connect Custom Domain'
                  )}
                </Button>
              ) : status.canViewDomains ? (
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-400">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => navigate('/settings/domains')}
                  >
                    {isVi ? 'Xem trạng thái tên miền' : 'View domain status'}
                  </Button>
                  <span>
                    {isVi
                      ? 'Liên hệ quản trị viên có quyền settings:edit để kết nối tên miền.'
                      : 'Contact an administrator with settings:edit permission to connect a custom domain.'}
                  </span>
                </div>
              ) : (
                <p className="text-xs text-slate-600 dark:text-slate-400">
                  {isVi
                    ? 'Bạn không có quyền quản lý tên miền. Vui lòng liên hệ chủ sở hữu hoặc quản trị viên hệ thống nếu cần kết nối tên miền riêng.'
                    : 'You do not have permission to manage domains. Contact your instance owner or administrator to connect a custom domain.'}
                </p>
              )}

              {status.dismissible && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={dismissing}
                  onClick={() => void handleDismiss()}
                >
                  {dismissing
                    ? isVi
                      ? 'Đang lưu...'
                      : 'Saving...'
                    : isVi
                      ? 'Đã hiểu, ẩn thông báo'
                      : 'Dismiss'}
                </Button>
              )}
            </div>

            {dismissError && (
              <p className="text-xs text-red-600 dark:text-red-400" role="status">
                {dismissError}
              </p>
            )}
          </div>
        </div>

        {status.dismissible && (
          <button
            type="button"
            onClick={() => void handleDismiss()}
            disabled={dismissing}
            aria-label={isVi ? 'Ẩn thông báo chế độ tên miền' : 'Dismiss domain mode guidance'}
            className="p-1 rounded-md text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            <X size={16} />
          </button>
        )}
      </div>
    </section>
  );
}
