import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ChevronRight, Plus, RefreshCw } from 'lucide-react';
import { Button, Select, UI_ICON_STROKE, useToast } from '@webbios/ui';
import { useWorkspace } from '../../contexts/WorkspaceContext';
import {
  aiWorkspaceService,
  type AiAppUseCatalogEntry,
  type AiPricingRateView,
  type AiProviderCatalogEntry,
  type AiProviderView,
  type AiPurposeAssignmentView,
  type AiRegisteredModelView,
  type AiSpendLimitView,
} from '../../services/aiWorkspaceService';
import { translateAiError } from '../../utils/aiErrorMessages';
import {
  SettingsErrorState,
  SettingsHeader,
  SettingsLoadingState,
  SettingsNoPermissionState,
  SettingsRow,
} from './SettingsRow';
import { AddProviderDialog } from './AddProviderDialog';
import { ProviderDetailDialog } from './ProviderDetailDialog';
import { TryImageDialog } from './TryImageDialog';
import { SpendLimitDialog } from './SpendLimitDialog';
import { AiAdvancedView } from './AiAdvancedView';
import {
  extractAiErrorCode,
  formatUsdAmount,
  getProviderDisplayStatus,
  type ProviderDisplayStatus,
} from './aiSettingsUtils';

interface AiSettingsSectionProps {
  onDirtyChange: (dirty: boolean) => void;
  highlightedRow?: string | null;
}

const FREE_VALUE = '__free__';

function statusBadgeMeta(status: ProviderDisplayStatus, isVi: boolean): { text: string; className: string } {
  switch (status) {
    case 'active':
      return {
        text: isVi ? 'Đang hoạt động' : 'Active',
        className: 'text-emerald-700',
      };
    case 'paused':
      return {
        text: isVi ? 'Đang tắt' : 'Paused',
        className: 'text-amber-700',
      };
    case 'rejected':
      return {
        text: isVi ? 'Khóa bị từ chối' : 'Key rejected',
        className: 'text-[var(--ws-danger)]',
      };
    case 'reenter_key':
      return {
        text: isVi ? 'Cần nhập lại khóa' : 'Re-enter key',
        className: 'text-[var(--ws-danger)]',
      };
    case 'no_models':
    default:
      return {
        text: isVi ? 'Chưa chọn mô hình' : 'No models chosen',
        className: 'text-amber-700',
      };
  }
}

function brokenReasonSuffix(
  status: AiPurposeAssignmentView['primaryStatus'],
  isVi: boolean
): string {
  switch (status) {
    case 'rejected':
      return isVi ? 'khóa bị từ chối' : 'key rejected';
    case 'key_unreadable':
      return isVi ? 'cần nhập lại khóa' : 're-enter key';
    case 'disabled':
      return isVi ? 'đang tắt' : 'paused';
    case 'missing':
    default:
      return isVi ? 'không khả dụng' : 'unavailable';
  }
}

export function AiSettingsSection({ onDirtyChange }: AiSettingsSectionProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage || i18n.language || 'vi';
  const isVi = locale.toLowerCase().startsWith('vi');
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { showToast } = useToast();
  const { availability, availabilityError, settings, usage, refreshWorkspace } = useWorkspace();

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [needsUpdate, setNeedsUpdate] = useState(false);

  const [providerCatalog, setProviderCatalog] = useState<AiProviderCatalogEntry[]>([]);
  const [providers, setProviders] = useState<AiProviderView[]>([]);
  const [registeredModels, setRegisteredModels] = useState<AiRegisteredModelView[]>([]);
  const [purposes, setPurposes] = useState<AiPurposeAssignmentView[]>([]);
  const [appUsesCatalog, setAppUsesCatalog] = useState<AiAppUseCatalogEntry[]>([]);
  const [pricingRates, setPricingRates] = useState<AiPricingRateView[]>([]);
  const [limits, setLimits] = useState<AiSpendLimitView[]>([]);
  const [instanceLimitMode, setInstanceLimitMode] = useState<'capped' | 'no_limit' | 'unconfigured'>('unconfigured');

  // Navigation & dialogs
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showAddProvider, setShowAddProvider] = useState(false);
  const [editingProviderId, setEditingProviderId] = useState<string | null>(null);
  const [showTryImage, setShowTryImage] = useState(false);
  const [showLimitDialog, setShowLimitDialog] = useState(false);

  // Active AI saving state
  const [savingTextChoice, setSavingTextChoice] = useState(false);
  const [savingImageChoice, setSavingImageChoice] = useState(false);
  const [choiceError, setChoiceError] = useState<string | null>(null);

  useEffect(() => {
    onDirtyChange(false);
  }, [onDirtyChange]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setNeedsUpdate(false);
    try {
      const [provRes, mdlRes, purpRes, priceRes, limRes] = await Promise.all([
        aiWorkspaceService.listProviders(),
        aiWorkspaceService.getModels(),
        aiWorkspaceService.listPurposesWithCatalog(),
        aiWorkspaceService.listPricing(),
        aiWorkspaceService.listLimits(),
      ]);

      // 4.9: Older AI Services without `providerCatalog`
      if (!Array.isArray(provRes.providerCatalog)) {
        setNeedsUpdate(true);
        setLoading(false);
        return;
      }

      setProviderCatalog(provRes.providerCatalog);
      setProviders(provRes.providers ?? []);
      setRegisteredModels(mdlRes.registeredModels ?? []);
      setPurposes(purpRes.purposes ?? []);
      setAppUsesCatalog(purpRes.appUsesCatalog ?? []);
      setPricingRates(priceRes.rates ?? []);
      setLimits(limRes.limits ?? []);
      setInstanceLimitMode(limRes.instanceLimitMode ?? 'unconfigured');
    } catch (err) {
      setLoadError(translateAiError(t, extractAiErrorCode(err)));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    if (availability === 'ready' || availability === 'ready_unverified_live' || availability === 'binding_unavailable') {
      void loadAll();
    }
  }, [availability, loadAll]);

  // Open Add Provider dialog automatically if navigated from chat menu ("Thêm mô hình AI mới")
  useEffect(() => {
    if (!loading && !needsUpdate && searchParams.get('action') === 'add') {
      setShowAddProvider(true);
      const next = new URLSearchParams(searchParams);
      next.delete('action');
      setSearchParams(next, { replace: true });
    }
  }, [loading, needsUpdate, searchParams, setSearchParams]);

  const refreshAll = useCallback(async () => {
    await Promise.all([loadAll(), refreshWorkspace()]);
  }, [loadAll, refreshWorkspace]);

  const externalProviders = useMemo(
    () => providers.filter((p) => !p.builtIn),
    [providers]
  );

  const activeProviderIds = useMemo(
    () =>
      new Set(
        providers
          .filter(
            (p) =>
              p.builtIn ||
              (p.enabled &&
                p.lastTestStatus !== 'error' &&
                p.lastTestStatus !== 'key_unreadable' &&
                p.lastTestStatus !== 'failed')
          )
          .map((p) => p.id)
      ),
    [providers]
  );

  const workingTextModels = useMemo(
    () =>
      registeredModels.filter(
        (m) =>
          activeProviderIds.has(m.providerId) &&
          m.verifiedForSelection &&
          m.priceKnown &&
          m.verifiedCapabilities.includes('text') &&
          !m.capabilities.includes('image')
      ),
    [registeredModels, activeProviderIds]
  );

  const workingImageModels = useMemo(
    () =>
      registeredModels.filter(
        (m) =>
          activeProviderIds.has(m.providerId) &&
          m.verifiedForSelection &&
          m.priceKnown &&
          m.verifiedCapabilities.includes('image')
      ),
    [registeredModels, activeProviderIds]
  );

  const allTickedExternalModels = useMemo(
    () => registeredModels.filter((m) => m.providerId !== 'cloudflare-workers-ai'),
    [registeredModels]
  );

  const verifiedCountByProvider = useMemo(() => {
    const map = new Map<string, number>();
    for (const m of registeredModels) {
      if (m.verifiedForSelection && m.priceKnown) {
        map.set(m.providerId, (map.get(m.providerId) ?? 0) + 1);
      }
    }
    return map;
  }, [registeredModels]);

  // 5.4.4: Under `free_only`, show free AI as in use even if old rows exist in D1
  const isFreeOnly = settings?.providerPolicy !== 'owner_keys';

  const chatPurpose = purposes.find((p) => p.purpose === 'workspace_chat');
  const imagePurpose = purposes.find((p) => p.purpose === 'general_image');

  const currentTextValue = useMemo(() => {
    if (isFreeOnly || !chatPurpose || chatPurpose.mode !== 'explicit' || !chatPurpose.primaryProviderId || !chatPurpose.primaryModelId) {
      return FREE_VALUE;
    }
    if (chatPurpose.primaryProviderId === 'cloudflare-workers-ai') return FREE_VALUE;
    return `${chatPurpose.primaryProviderId}::${chatPurpose.primaryModelId}`;
  }, [isFreeOnly, chatPurpose]);

  const currentImageValue = useMemo(() => {
    if (isFreeOnly || !imagePurpose || imagePurpose.mode !== 'explicit' || !imagePurpose.primaryProviderId || !imagePurpose.primaryModelId) {
      return FREE_VALUE;
    }
    if (imagePurpose.primaryProviderId === 'cloudflare-workers-ai') return FREE_VALUE;
    return `${imagePurpose.primaryProviderId}::${imagePurpose.primaryModelId}`;
  }, [isFreeOnly, imagePurpose]);

  const textSelectOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: FREE_VALUE, label: isVi ? 'Cloudflare miễn phí' : 'Cloudflare free' },
    ];
    for (const m of workingTextModels) {
      if (m.providerId === 'cloudflare-workers-ai') continue;
      opts.push({ value: `${m.providerId}::${m.modelId}`, label: m.displayName });
    }
    // 4.1: If chosen model no longer works, keep it visible with the reason
    if (currentTextValue !== FREE_VALUE && !opts.some((o) => o.value === currentTextValue) && chatPurpose) {
      const reg = registeredModels.find(
        (m) => m.providerId === chatPurpose.primaryProviderId && m.modelId === chatPurpose.primaryModelId
      );
      const name = reg?.displayName ?? chatPurpose.primaryModelId ?? '';
      opts.push({
        value: currentTextValue,
        label: `${name} (${brokenReasonSuffix(chatPurpose.primaryStatus, isVi)})`,
      });
    }
    return opts;
  }, [workingTextModels, currentTextValue, chatPurpose, registeredModels, isVi]);

  const imageSelectOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: FREE_VALUE, label: isVi ? 'Cloudflare miễn phí' : 'Cloudflare free' },
    ];
    for (const m of workingImageModels) {
      if (m.providerId === 'cloudflare-workers-ai') continue;
      opts.push({ value: `${m.providerId}::${m.modelId}`, label: m.displayName });
    }
    if (currentImageValue !== FREE_VALUE && !opts.some((o) => o.value === currentImageValue) && imagePurpose) {
      const reg = registeredModels.find(
        (m) => m.providerId === imagePurpose.primaryProviderId && m.modelId === imagePurpose.primaryModelId
      );
      const name = reg?.displayName ?? imagePurpose.primaryModelId ?? '';
      opts.push({
        value: currentImageValue,
        label: `${name} (${brokenReasonSuffix(imagePurpose.primaryStatus, isVi)})`,
      });
    }
    return opts;
  }, [workingImageModels, currentImageValue, imagePurpose, registeredModels, isVi]);

  const activeImageModelInfo = useMemo(() => {
    if (currentImageValue === FREE_VALUE) {
      return {
        label: isVi ? 'Cloudflare miễn phí' : 'Cloudflare free',
        ratios: ['1:1'],
      };
    }
    const [pid, mid] = currentImageValue.split('::');
    const found = registeredModels.find((m) => m.providerId === pid && m.modelId === mid);
    return {
      label: found?.displayName ?? mid,
      ratios: found?.supportedAspectRatios ?? ['1:1'],
    };
  }, [currentImageValue, registeredModels, isVi]);

  const handleSelectGeneralAi = async (kind: 'text' | 'image', nextVal: string) => {
    const purpose = kind === 'text' ? 'workspace_chat' : 'general_image';
    setChoiceError(null);
    if (kind === 'text') setSavingTextChoice(true);
    else setSavingImageChoice(true);

    try {
      if (nextVal === FREE_VALUE) {
        await aiWorkspaceService.updatePurpose(purpose, { mode: 'suggested', capability: kind });
      } else {
        const [providerId, modelId] = nextVal.split('::');
        await aiWorkspaceService.updatePurpose(purpose, {
          mode: 'explicit',
          primaryProviderId: providerId,
          primaryModelId: modelId,
          capability: kind,
        });
      }
      await refreshAll();
      showToast('success', isVi ? 'Đã lưu' : 'Saved');
    } catch (err) {
      const code = extractAiErrorCode(err);
      setChoiceError(translateAiError(t, code));
      if (code === 'LIMIT_CHOICE_REQUIRED') {
        setShowLimitDialog(true);
      }
    } finally {
      if (kind === 'text') setSavingTextChoice(false);
      else setSavingImageChoice(false);
    }
  };

  // --- 4.9 Availability & Compatibility States ---
  if (availability === 'loading' || (loading && !needsUpdate && !loadError)) {
    return <SettingsLoadingState />;
  }

  if (availability === 'owner_only_denied') {
    return (
      <SettingsNoPermissionState
        title={isVi ? 'Chỉ chủ cửa hàng được xem mục này' : 'Owner-only AI settings'}
        message={
          isVi
            ? 'Cài đặt AI chỉ dành cho chủ cửa hàng.'
            : 'AI settings are restricted to instance Owners.'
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

  if (availability === 'provider_outage' || availability === 'disabled_or_unavailable') {
    return (
      <SettingsErrorState
        title={isVi ? 'AI Services không trả lời' : 'AI Services is not answering'}
        message={
          availabilityError ||
          (isVi
            ? 'Không thể kết nối tới AI Services. Kiểm tra ứng dụng rồi thử lại.'
            : 'Could not reach AI Services. Check the app and try again.')
        }
        onRetry={() => void refreshWorkspace()}
      />
    );
  }

  if (needsUpdate) {
    return (
      <div className="rounded-[12px] border border-[var(--ws-line-soft)] p-5 space-y-3">
        <div className="flex items-center gap-2 text-[14px] font-medium text-[var(--ws-ink)]">
          <AlertTriangle className="w-[18px] h-[18px] text-amber-600 flex-none" strokeWidth={UI_ICON_STROKE} />
          <span>
            {isVi
              ? 'Cần cập nhật AI Services để dùng màn hình này.'
              : 'Update AI Services to use this screen.'}
          </span>
        </div>
        <div>
          <Button variant="primary" onClick={() => navigate('/settings/updates')}>
            {isVi ? 'Đi tới Cập nhật' : 'Go to Updates'}
          </Button>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <SettingsErrorState
        title={isVi ? 'AI Services không trả lời' : 'AI Services is not answering'}
        message={loadError}
        onRetry={() => void loadAll()}
      />
    );
  }

  // --- 4.7 Advanced sub-page ---
  if (showAdvanced && settings) {
    return (
      <AiAdvancedView
        onBack={() => setShowAdvanced(false)}
        settings={settings}
        appUsesCatalog={appUsesCatalog}
        purposes={purposes}
        limits={limits}
        workingTextModels={workingTextModels}
        workingImageModels={workingImageModels}
        allTickedModels={allTickedExternalModels}
        pricingRates={pricingRates}
        onRefresh={refreshAll}
        isVi={isVi}
      />
    );
  }

  // --- 4.1 Main Screen ---
  const instLimit = limits.find((l) => l.scopeType === 'instance' && l.scopeId === '*');
  const monthSpentUsd = usage?.spending?.monthEstimatedUsd ?? 0;
  const todaySpentUsd = usage?.spending?.todayEstimatedUsd ?? 0;
  const monthlyLimitUsd = instLimit?.monthlyLimitUsd ?? null;
  const dailyLimitUsd = instLimit?.dailyLimitUsd ?? null;
  const limitReached =
    (monthlyLimitUsd !== null && monthlyLimitUsd > 0 && monthSpentUsd >= monthlyLimitUsd) ||
    (dailyLimitUsd !== null && dailyLimitUsd > 0 && todaySpentUsd >= dailyLimitUsd);
  const spendRatio =
    monthlyLimitUsd !== null && monthlyLimitUsd > 0
      ? Math.min(100, Math.max(0, (monthSpentUsd / monthlyLimitUsd) * 100))
      : 0;

  const editingProvider = editingProviderId
    ? externalProviders.find((p) => p.id === editingProviderId) ?? null
    : null;
  const editingCatalogEntry = editingProvider
    ? providerCatalog.find((c) => c.type === editingProvider.providerType)
    : undefined;

  return (
    <div className="space-y-6">
      {/* 1. Nhà cung cấp */}
      <section>
        <SettingsHeader
          title={isVi ? 'Nhà cung cấp' : 'Providers'}
          action={
            <Button variant="primary" onClick={() => setShowAddProvider(true)}>
              <Plus className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
              <span>{isVi ? 'Thêm nhà cung cấp' : 'Add provider'}</span>
            </Button>
          }
        />

        <div className="divide-y divide-[var(--ws-line-soft)] border-t border-b border-[var(--ws-line-soft)]">
          {/* Built-in Cloudflare row (not clickable) */}
          <div className="flex items-center justify-between gap-3 py-3">
            <span className="text-[14px] font-medium text-[var(--ws-ink)]">Cloudflare</span>
            <span className="text-[13.5px] text-[var(--ws-muted)]">
              {isVi ? 'Miễn phí, có sẵn' : 'Free, built-in'}
            </span>
          </div>

          {externalProviders.map((prov) => {
            const st = getProviderDisplayStatus(prov, verifiedCountByProvider.get(prov.id) ?? 0);
            const badge = statusBadgeMeta(st, isVi);
            return (
              <button
                key={prov.id}
                type="button"
                onClick={() => setEditingProviderId(prov.id)}
                className="w-full flex items-center justify-between gap-3 py-3 px-2 -mx-2 rounded-[8px] hover:bg-[var(--ws-fill)] transition-colors text-left"
              >
                <span className="text-[14px] font-medium text-[var(--ws-ink)] truncate">
                  {prov.displayName}
                </span>
                <span className="flex items-center gap-1.5 flex-none">
                  <span className={`text-[13px] font-medium ${badge.className}`}>{badge.text}</span>
                  <ChevronRight className="w-4 h-4 text-[var(--ws-muted)]" strokeWidth={UI_ICON_STROKE} />
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* 2. AI đang dùng */}
      <section>
        <SettingsHeader title={isVi ? 'AI đang dùng' : 'Active AI'} />
        <div>
          <SettingsRow
            title={isVi ? 'Trò chuyện và viết bài' : 'Chat and writing'}
            wide
            control={
              <Select
                value={currentTextValue}
                disabled={savingTextChoice}
                onChange={(e) => void handleSelectGeneralAi('text', e.target.value)}
                options={textSelectOptions}
              />
            }
          />
          <SettingsRow
            title={isVi ? 'Tạo ảnh' : 'Image generation'}
            wide
            control={
              <div className="flex items-center gap-1.5 w-full">
                <div className="flex-1 min-w-0">
                  <Select
                    value={currentImageValue}
                    disabled={savingImageChoice}
                    onChange={(e) => void handleSelectGeneralAi('image', e.target.value)}
                    options={imageSelectOptions}
                  />
                </div>
                <Button variant="secondary" onClick={() => setShowTryImage(true)}>
                  {isVi ? 'Thử' : 'Try'}
                </Button>
              </div>
            }
          />
        </div>
        {choiceError && (
          <p className="text-[12.5px] text-[var(--ws-danger)] mt-2" role="alert">
            {choiceError}
          </p>
        )}
      </section>

      {/* 3. Chi tiêu tháng này */}
      <section>
        <SettingsHeader title={isVi ? 'Chi tiêu tháng này' : "This month's spend"} />
        {externalProviders.length === 0 ? (
          <div className="py-2 flex items-baseline justify-between gap-3">
            <span className="text-[15px] font-semibold text-[var(--ws-ink)]">0 USD</span>
            <span className="text-[13.5px] text-[var(--ws-muted)]">
              {isVi ? 'Đang dùng AI miễn phí' : 'Using free AI'}
            </span>
          </div>
        ) : (
          <div className="py-2 space-y-2.5">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <span className="text-[14.5px] font-medium text-[var(--ws-ink)]">
                {monthlyLimitUsd !== null
                  ? isVi
                    ? `${formatUsdAmount(monthSpentUsd, locale)} trên ${formatUsdAmount(monthlyLimitUsd, locale)}`
                    : `${formatUsdAmount(monthSpentUsd, locale)} of ${formatUsdAmount(monthlyLimitUsd, locale)}`
                  : formatUsdAmount(monthSpentUsd, locale)}
              </span>
              <Button variant="secondary" onClick={() => setShowLimitDialog(true)}>
                {isVi ? 'Sửa hạn mức' : 'Edit limit'}
              </Button>
            </div>

            {monthlyLimitUsd !== null && monthlyLimitUsd > 0 && (
              <div
                className="w-full h-[6px] rounded-full bg-[var(--ws-fill)] overflow-hidden"
                role="progressbar"
                aria-valuenow={Math.round(spendRatio)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div
                  className={`h-full rounded-full transition-all ${limitReached ? 'bg-[var(--ws-danger)]' : 'bg-[var(--ws-brand)]'}`}
                  style={{ width: `${spendRatio}%` }}
                />
              </div>
            )}

            {limitReached && (
              <p className="text-[13px] text-[var(--ws-danger)] font-medium" role="alert">
                {isVi
                  ? 'Đã chạm hạn mức. AI trả phí đang dừng.'
                  : 'Limit reached. Paid AI is paused.'}
              </p>
            )}
          </div>
        )}
      </section>

      {/* 4. Nâng cao */}
      <section className="border-t border-[var(--ws-line-soft)] pt-2">
        <button
          type="button"
          onClick={() => setShowAdvanced(true)}
          className="w-full flex items-center justify-between gap-3 py-3 px-2 -mx-2 rounded-[8px] hover:bg-[var(--ws-fill)] transition-colors text-left"
        >
          <span className="text-[14px] font-medium text-[var(--ws-ink)]">
            {isVi ? 'Nâng cao' : 'Advanced'}
          </span>
          <ChevronRight className="w-4 h-4 text-[var(--ws-muted)]" strokeWidth={UI_ICON_STROKE} />
        </button>
      </section>

      {/* Dialogs */}
      <AddProviderDialog
        isOpen={showAddProvider}
        onClose={() => setShowAddProvider(false)}
        catalog={providerCatalog}
        existingProviders={externalProviders}
        onOpenExistingProvider={(prov) => setEditingProviderId(prov.id)}
        instanceLimitMode={instanceLimitMode}
        generalTextIsFree={currentTextValue === FREE_VALUE}
        onCompleted={refreshAll}
        isVi={isVi}
      />

      <ProviderDetailDialog
        provider={editingProvider}
        catalogEntry={editingCatalogEntry}
        catalog={providerCatalog}
        onClose={() => setEditingProviderId(null)}
        onUpdated={refreshAll}
        isVi={isVi}
      />

      <TryImageDialog
        isOpen={showTryImage}
        onClose={() => setShowTryImage(false)}
        supportedAspectRatios={activeImageModelInfo.ratios}
        activeImageModelLabel={activeImageModelInfo.label}
        isVi={isVi}
      />

      <SpendLimitDialog
        isOpen={showLimitDialog}
        onClose={() => setShowLimitDialog(false)}
        currentLimit={instLimit}
        onSaved={refreshAll}
        isVi={isVi}
      />
    </div>
  );
}
