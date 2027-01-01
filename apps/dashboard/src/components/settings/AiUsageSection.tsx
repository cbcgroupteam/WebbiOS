import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { Button, UI_ICON_STROKE } from '@webbios/ui';
import { useWorkspace } from '../../contexts/WorkspaceContext';
import {
  WORKSPACE_AI_PROVIDER_APP_SLUG,
  aiWorkspaceService,
  type AiAppUseCatalogEntry,
} from '../../services/aiWorkspaceService';
import {
  SettingsErrorState,
  SettingsHeader,
  SettingsLoadingState,
  SettingsNoPermissionState,
  SettingsRow,
} from './SettingsRow';
import { formatUsdAmount, formatUtcMidnightInLocalTime } from './aiSettingsUtils';

interface AiUsageSectionProps {
  highlightedRow?: string | null;
}

export function AiUsageSection(_props: AiUsageSectionProps) {
  const { i18n } = useTranslation();
  const locale = i18n.resolvedLanguage || i18n.language || 'vi';
  const isVi = locale.toLowerCase().startsWith('vi');
  const navigate = useNavigate();
  const { availability, availabilityError, usage, refreshWorkspace } = useWorkspace();

  const [appNamesBySlug, setAppNamesBySlug] = useState<Record<string, { en: string; vi: string }>>({});

  useEffect(() => {
    if (availability === 'ready' || availability === 'ready_unverified_live' || availability === 'binding_unavailable') {
      void aiWorkspaceService
        .listPurposesWithCatalog()
        .then(({ appUsesCatalog }) => {
          const map: Record<string, { en: string; vi: string }> = {};
          for (const e of appUsesCatalog as AiAppUseCatalogEntry[]) {
            map[e.appSlug] = { en: e.appNameEn, vi: e.appNameVi };
          }
          setAppNamesBySlug(map);
        })
        .catch(() => undefined);
    }
  }, [availability]);

  if (availability === 'loading') {
    return <SettingsLoadingState />;
  }

  if (availability === 'owner_only_denied') {
    return (
      <SettingsNoPermissionState
        title={isVi ? 'Chỉ chủ cửa hàng được xem mục này' : 'Owner-only AI access'}
        message={
          isVi
            ? 'Mức sử dụng AI chỉ dành cho chủ cửa hàng.'
            : 'AI usage details are restricted to instance Owners.'
        }
      />
    );
  }

  if (availability === 'not_installed') {
    return (
      <div className="rounded-[12px] border border-[var(--ws-line-soft)] p-5 space-y-3">
        <div className="flex items-center gap-2 text-[14px] font-medium text-[var(--ws-ink)]">
          <AlertTriangle className="w-[18px] h-[18px] text-amber-600 flex-none" strokeWidth={UI_ICON_STROKE} />
          <span>{isVi ? 'AI Services chưa được cài đặt.' : 'AI Services is not installed.'}</span>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="primary" onClick={() => navigate('/apps/store')}>
            {isVi ? 'Mở kho ứng dụng' : 'Open App Store'}
          </Button>
          <Button variant="secondary" onClick={() => void refreshWorkspace()}>
            <RefreshCw className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
            <span>{isVi ? 'Thử lại' : 'Retry'}</span>
          </Button>
        </div>
      </div>
    );
  }

  if (availability === 'provider_outage' || availability === 'disabled_or_unavailable' || !usage) {
    return (
      <SettingsErrorState
        title={isVi ? 'AI Services không trả lời' : 'AI Services is not answering'}
        message={
          availabilityError ||
          (isVi
            ? 'Không thể kết nối tới AI Services. Kiểm tra ứng dụng rồi thử lại.'
            : 'Unable to reach AI Services. Check the app and try again.')
        }
        onRetry={() => void refreshWorkspace()}
      />
    );
  }

  const todayUsd = usage.spending?.todayEstimatedUsd ?? 0;
  const monthUsd = usage.spending?.monthEstimatedUsd ?? 0;
  const byApp = usage.spending?.byApp ?? [];
  const freePct =
    usage.dailyLocalNeuronCap > 0
      ? Math.min(100, Math.max(0, Math.round((usage.localEstimatedNeuronsUsed / usage.dailyLocalNeuronCap) * 100)))
      : 0;
  const resetLocal = formatUtcMidnightInLocalTime(isVi);

  const isEmptyMonth =
    monthUsd === 0 && byApp.length === 0 && usage.requestCount === 0 && usage.localEstimatedNeuronsUsed === 0;

  const resolveAppLabel = (slug: string): string => {
    if (slug === WORKSPACE_AI_PROVIDER_APP_SLUG) return isVi ? 'Trò chuyện và viết bài' : 'Chat and writing';
    const known = appNamesBySlug[slug];
    if (known) return isVi ? known.vi : known.en;
    return slug;
  };

  return (
    <div className="space-y-6">
      <SettingsHeader title={isVi ? 'Mức sử dụng AI' : 'AI usage'} />

      {isEmptyMonth ? (
        <p className="text-[14px] text-[var(--ws-muted)] py-4">
          {isVi ? 'Chưa dùng AI trong tháng này.' : 'No AI used this month.'}
        </p>
      ) : (
        <>
          <section className="grid grid-cols-2 gap-3">
            <div className="rounded-[12px] border border-[var(--ws-line-soft)] px-4 py-3">
              <div className="text-[12.5px] text-[var(--ws-muted)]">
                {isVi ? 'Hôm nay' : 'Today'}
              </div>
              <div className="text-[18px] font-semibold text-[var(--ws-ink)] mt-0.5">
                {formatUsdAmount(todayUsd, locale)}
              </div>
            </div>
            <div className="rounded-[12px] border border-[var(--ws-line-soft)] px-4 py-3">
              <div className="text-[12.5px] text-[var(--ws-muted)]">
                {isVi ? 'Tháng này' : 'This month'}
              </div>
              <div className="text-[18px] font-semibold text-[var(--ws-ink)] mt-0.5">
                {formatUsdAmount(monthUsd, locale)}
              </div>
            </div>
          </section>

          {byApp.length > 0 && (
            <section>
              <SettingsHeader title={isVi ? 'Theo ứng dụng' : 'By app'} />
              <div className="divide-y divide-[var(--ws-line-soft)] border-t border-b border-[var(--ws-line-soft)]">
                {byApp.map((item) => (
                  <div key={item.appSlug} className="flex items-center justify-between gap-3 py-2.5">
                    <span className="text-[14px] text-[var(--ws-ink)]">
                      {resolveAppLabel(item.appSlug)}
                    </span>
                    <span className="text-[14px] font-medium text-[var(--ws-ink)]">
                      {formatUsdAmount(item.estimatedUsd, locale)}
                    </span>
                  </div>
                ))}
              </div>
            </section>
          )}
        </>
      )}

      <section>
        <SettingsHeader title={isVi ? 'AI miễn phí hôm nay' : 'Free AI today'} />
        <SettingsRow
          title={isVi ? `Đã dùng ${freePct}%` : `${freePct}% used`}
          description={
            isVi ? `Làm mới lúc ${resetLocal}` : `Resets at ${resetLocal}`
          }
          wide
          control={
            <div
              className="w-full h-[6px] rounded-full bg-[var(--ws-fill)] overflow-hidden"
              role="progressbar"
              aria-valuenow={freePct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={isVi ? 'AI miễn phí hôm nay' : 'Free AI today'}
            >
              <div
                className="h-full rounded-full bg-[var(--ws-brand)] transition-all"
                style={{ width: `${freePct}%` }}
              />
            </div>
          }
        />
      </section>

      <p className="text-[12.5px] text-[var(--ws-muted)]">
        {isVi
          ? 'Số ước tính. Hóa đơn của nhà cung cấp mới là số chính thức.'
          : "Estimated amount. The provider's invoice is the official figure."}
      </p>
    </div>
  );
}
