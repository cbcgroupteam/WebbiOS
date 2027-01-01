import { useMemo, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button, Input, Select, UI_ICON_STROKE, useToast } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import {
  aiWorkspaceService,
  type AiAppUseCatalogEntry,
  type AiPricingRateView,
  type AiPurposeAssignmentView,
  type AiRegisteredModelView,
  type AiSettingsData,
  type AiSpendLimitView,
} from '../../services/aiWorkspaceService';
import { translateAiError } from '../../utils/aiErrorMessages';
import { SettingsHeader, SettingsRow } from './SettingsRow';
import { extractAiErrorCode, formatDateLocale, formatModelPrice } from './aiSettingsUtils';

interface AiAdvancedViewProps {
  onBack: () => void;
  settings: AiSettingsData;
  appUsesCatalog: AiAppUseCatalogEntry[];
  purposes: AiPurposeAssignmentView[];
  limits: AiSpendLimitView[];
  workingTextModels: AiRegisteredModelView[];
  workingImageModels: AiRegisteredModelView[];
  allTickedModels: AiRegisteredModelView[];
  pricingRates: AiPricingRateView[];
  onRefresh: () => Promise<void>;
  isVi: boolean;
}

const NEURON_PRESETS = [
  { value: '5000', label: '50%' },
  { value: '8500', label: '85%' },
  { value: '10000', label: '100%' },
];

export function AiAdvancedView({
  onBack,
  settings,
  appUsesCatalog,
  purposes,
  limits,
  workingTextModels,
  workingImageModels,
  allTickedModels,
  pricingRates,
  onRefresh,
  isVi,
}: AiAdvancedViewProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage || i18n.language || 'vi';
  const { showToast } = useToast();

  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [appLimitDrafts, setAppLimitDrafts] = useState<Record<string, string>>(() => {
    const map: Record<string, string> = {};
    for (const l of limits) {
      if (l.scopeType === 'app') {
        map[l.scopeId] = l.monthlyLimitUsd !== null ? String(l.monthlyLimitUsd) : '';
      }
    }
    return map;
  });

  // Price editor row
  const [editingPriceModel, setEditingPriceModel] = useState<AiRegisteredModelView | null>(null);
  const [priceIn, setPriceIn] = useState('');
  const [priceOut, setPriceOut] = useState('');
  const [priceImg, setPriceImg] = useState('');
  const [priceErr, setPriceErr] = useState<string | null>(null);

  const uniqueApps = useMemo(() => {
    const map = new Map<string, { slug: string; name: string }>();
    for (const entry of appUsesCatalog) {
      if (!map.has(entry.appSlug)) {
        map.set(entry.appSlug, {
          slug: entry.appSlug,
          name: isVi ? entry.appNameVi : entry.appNameEn,
        });
      }
    }
    return Array.from(map.values());
  }, [appUsesCatalog, isVi]);

  const workspaceChatPurpose = purposes.find((p) => p.purpose === 'workspace_chat');
  const backupValue =
    workspaceChatPurpose?.backupProviderId && workspaceChatPurpose?.backupModelId
      ? `${workspaceChatPurpose.backupProviderId}::${workspaceChatPurpose.backupModelId}`
      : '__none__';

  const neuronCapStr = String(settings.dailyLocalNeuronCap);
  const neuronOptions = useMemo(() => {
    const isPreset = NEURON_PRESETS.some((p) => p.value === neuronCapStr);
    return isPreset
      ? NEURON_PRESETS
      : [...NEURON_PRESETS, { value: neuronCapStr, label: isVi ? 'Tùy chỉnh' : 'Custom' }];
  }, [neuronCapStr, isVi]);

  const maxOutStr = String(settings.maxOutputTokens);
  const lengthOptions = useMemo(() => {
    const base = [
      { value: '1024', label: isVi ? 'Ngắn' : 'Short' },
      { value: '2048', label: isVi ? 'Vừa' : 'Medium' },
      { value: '4096', label: isVi ? 'Dài' : 'Long' },
    ];
    const isPreset = base.some((p) => p.value === maxOutStr);
    return isPreset ? base : [...base, { value: maxOutStr, label: isVi ? 'Tùy chỉnh' : 'Custom' }];
  }, [maxOutStr, isVi]);

  const rateByKey = useMemo(() => {
    const map = new Map<string, AiPricingRateView>();
    for (const r of pricingRates) {
      map.set(`${r.providerType}:${r.modelId}`, r);
    }
    return map;
  }, [pricingRates]);

  const saveAppPurpose = async (entry: AiAppUseCatalogEntry, val: string) => {
    setBusyKey(`purpose:${entry.purpose}`);
    try {
      if (val === '__general__') {
        await aiWorkspaceService.updatePurpose(entry.purpose, { mode: 'suggested', capability: entry.kind });
      } else {
        const [providerId, modelId] = val.split('::');
        await aiWorkspaceService.updatePurpose(entry.purpose, {
          mode: 'explicit',
          primaryProviderId: providerId,
          primaryModelId: modelId,
          capability: entry.kind,
        });
      }
      await onRefresh();
      showToast('success', isVi ? 'Đã lưu' : 'Saved');
    } catch (err) {
      showToast('error', translateAiError(t, extractAiErrorCode(err)));
    } finally {
      setBusyKey(null);
    }
  };

  const saveAppLimit = async (appSlug: string) => {
    const raw = (appLimitDrafts[appSlug] ?? '').trim();
    const num = raw ? Number(raw.replace(',', '.')) : null;
    if (num !== null && (!Number.isFinite(num) || num < 0 || num > 100_000)) {
      showToast('error', isVi ? 'Hạn mức không hợp lệ.' : 'Invalid limit.');
      return;
    }
    setBusyKey(`limit:${appSlug}`);
    try {
      await aiWorkspaceService.updateLimit({
        scopeType: 'app',
        scopeId: appSlug,
        dailyLimitUsd: null,
        monthlyLimitUsd: num,
      });
      await onRefresh();
      showToast('success', isVi ? 'Đã lưu' : 'Saved');
    } catch (err) {
      showToast('error', translateAiError(t, extractAiErrorCode(err)));
    } finally {
      setBusyKey(null);
    }
  };

  const saveBackup = async (val: string) => {
    setBusyKey('backup');
    try {
      const mode = workspaceChatPurpose?.mode === 'explicit' ? 'explicit' : 'suggested';
      if (val === '__none__') {
        await aiWorkspaceService.updatePurpose('workspace_chat', {
          mode,
          primaryProviderId: mode === 'explicit' ? workspaceChatPurpose?.primaryProviderId : null,
          primaryModelId: mode === 'explicit' ? workspaceChatPurpose?.primaryModelId : null,
          backupProviderId: null,
          backupModelId: null,
        });
      } else {
        const [providerId, modelId] = val.split('::');
        await aiWorkspaceService.updatePurpose('workspace_chat', {
          mode,
          primaryProviderId: mode === 'explicit' ? workspaceChatPurpose?.primaryProviderId : null,
          primaryModelId: mode === 'explicit' ? workspaceChatPurpose?.primaryModelId : null,
          backupProviderId: providerId,
          backupModelId: modelId,
        });
      }
      await onRefresh();
      showToast('success', isVi ? 'Đã lưu' : 'Saved');
    } catch (err) {
      showToast('error', translateAiError(t, extractAiErrorCode(err)));
    } finally {
      setBusyKey(null);
    }
  };

  const saveFreeSetting = async (patch: Partial<AiSettingsData>) => {
    setBusyKey('free');
    try {
      await aiWorkspaceService.updateSettings(patch);
      await onRefresh();
      showToast('success', isVi ? 'Đã lưu' : 'Saved');
    } catch (err) {
      showToast('error', translateAiError(t, extractAiErrorCode(err)));
    } finally {
      setBusyKey(null);
    }
  };

  const openPriceEditor = (m: AiRegisteredModelView) => {
    const rate = rateByKey.get(`${m.providerType}:${m.modelId}`);
    setEditingPriceModel(m);
    setPriceIn(rate ? String(rate.inputUsdPer1M) : '');
    setPriceOut(rate ? String(rate.outputUsdPer1M) : '');
    setPriceImg(rate ? String(rate.imageUsdPerImage) : '');
    setPriceErr(null);
  };

  const saveEditedPrice = async () => {
    if (!editingPriceModel) return;
    setPriceErr(null);
    const isImageOnly =
      editingPriceModel.capabilities.includes('image') && !editingPriceModel.capabilities.includes('text');
    try {
      if (isImageOnly) {
        const img = Number(priceImg.replace(',', '.'));
        if (!priceImg.trim() || !Number.isFinite(img) || img < 0) {
          setPriceErr(isVi ? 'Nhập giá hợp lệ.' : 'Enter a valid price.');
          return;
        }
        await aiWorkspaceService.updatePricing({
          providerType: editingPriceModel.providerType,
          modelId: editingPriceModel.modelId,
          imageUsdPerImage: img,
          confirmFree: img === 0,
        });
      } else {
        const inN = Number(priceIn.replace(',', '.'));
        const outN = Number(priceOut.replace(',', '.'));
        if (!priceIn.trim() || !priceOut.trim() || !Number.isFinite(inN) || !Number.isFinite(outN) || inN < 0 || outN < 0) {
          setPriceErr(isVi ? 'Nhập đủ giá vào và ra hợp lệ.' : 'Enter valid input and output prices.');
          return;
        }
        await aiWorkspaceService.updatePricing({
          providerType: editingPriceModel.providerType,
          modelId: editingPriceModel.modelId,
          inputUsdPer1M: inN,
          outputUsdPer1M: outN,
          confirmFree: inN === 0 || outN === 0,
        });
      }
      setEditingPriceModel(null);
      await onRefresh();
      showToast('success', isVi ? 'Đã lưu' : 'Saved');
    } catch (err) {
      setPriceErr(translateAiError(t, extractAiErrorCode(err)));
    }
  };

  const resetPriceToCatalog = async (m: AiRegisteredModelView) => {
    try {
      await aiWorkspaceService.updatePricing({
        providerType: m.providerType,
        modelId: m.modelId,
        resetToCatalog: true,
      });
      setEditingPriceModel(null);
      await onRefresh();
      showToast('success', isVi ? 'Đã lưu' : 'Saved');
    } catch (err) {
      setPriceErr(translateAiError(t, extractAiErrorCode(err)));
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-2">
        <Button variant="secondary" onClick={onBack}>
          <ArrowLeft className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
          <span>{isVi ? 'Quay lại' : 'Back'}</span>
        </Button>
      </div>

      {/* 1. App-specific AI (hidden when empty; zero hardcoded app names) */}
      {appUsesCatalog.length > 0 && (
        <section>
          <SettingsHeader title={isVi ? 'AI riêng cho ứng dụng' : 'App-specific AI'} />
          <div>
            {appUsesCatalog.map((entry) => {
              const current = purposes.find((p) => p.purpose === entry.purpose);
              const val =
                current?.mode === 'explicit' && current.primaryProviderId && current.primaryModelId
                  ? `${current.primaryProviderId}::${current.primaryModelId}`
                  : '__general__';
              const pool = entry.kind === 'image' ? workingImageModels : workingTextModels;
              const options = [
                { value: '__general__', label: isVi ? 'Theo cài đặt chung' : 'Follow general settings' },
                ...pool.map((m) => ({
                  value: `${m.providerId}::${m.modelId}`,
                  label:
                    m.providerId === 'cloudflare-workers-ai'
                      ? isVi
                        ? 'Cloudflare miễn phí'
                        : 'Cloudflare free'
                      : m.displayName,
                })),
              ];
              return (
                <SettingsRow
                  key={entry.purpose}
                  title={isVi ? entry.labelVi : entry.labelEn}
                  wide
                  control={
                    <Select
                      value={val}
                      disabled={busyKey === `purpose:${entry.purpose}`}
                      onChange={(e) => void saveAppPurpose(entry, e.target.value)}
                      options={options}
                    />
                  }
                />
              );
            })}

            {uniqueApps.map((app) => (
              <SettingsRow
                key={`lim-${app.slug}`}
                title={
                  isVi
                    ? `${app.name}: hạn mức mỗi tháng (USD)`
                    : `${app.name}: monthly limit (USD)`
                }
                wide
                control={
                  <div className="flex items-center gap-1.5 w-full">
                    <Input
                      type="text"
                      inputMode="decimal"
                      value={appLimitDrafts[app.slug] ?? ''}
                      disabled={busyKey === `limit:${app.slug}`}
                      onChange={(e) =>
                        setAppLimitDrafts((prev) => ({ ...prev, [app.slug]: e.target.value }))
                      }
                      placeholder={isVi ? 'Theo hạn mức chung' : 'Follow general limit'}
                    />
                    <Button
                      variant="secondary"
                      disabled={busyKey === `limit:${app.slug}`}
                      onClick={() => void saveAppLimit(app.slug)}
                    >
                      {isVi ? 'Lưu' : 'Save'}
                    </Button>
                  </div>
                }
              />
            ))}
          </div>
        </section>
      )}

      {/* 2. Second AI (backup) */}
      <section>
        <SettingsHeader title={isVi ? 'Khi AI chính gặp lỗi' : 'When main AI fails'} />
        <SettingsRow
          title={isVi ? 'Chuyển sang' : 'Switch to'}
          wide
          control={
            <Select
              value={backupValue}
              disabled={busyKey === 'backup'}
              onChange={(e) => void saveBackup(e.target.value)}
              options={[
                { value: '__none__', label: isVi ? 'Dừng và báo lỗi' : 'Stop and show error' },
                ...workingTextModels.map((m) => ({
                  value: `${m.providerId}::${m.modelId}`,
                  label:
                    m.providerId === 'cloudflare-workers-ai'
                      ? isVi
                        ? 'Cloudflare miễn phí'
                        : 'Cloudflare free'
                      : m.displayName,
                })),
              ]}
            />
          }
        />
      </section>

      {/* 3. Free AI */}
      <section>
        <SettingsHeader title={isVi ? 'AI miễn phí' : 'Free AI'} />
        <SettingsRow
          title={isVi ? 'Dùng tối đa mỗi ngày' : 'Daily maximum'}
          wide
          control={
            <Select
              value={neuronCapStr}
              disabled={busyKey === 'free'}
              onChange={(e) => void saveFreeSetting({ dailyLocalNeuronCap: Number(e.target.value) })}
              options={neuronOptions}
            />
          }
        />
        <SettingsRow
          title={isVi ? 'Độ dài câu trả lời' : 'Reply length'}
          wide
          control={
            <Select
              value={maxOutStr}
              disabled={busyKey === 'free'}
              onChange={(e) => void saveFreeSetting({ maxOutputTokens: Number(e.target.value) })}
              options={lengthOptions}
            />
          }
        />
      </section>

      {/* 4. Prices used to estimate spend */}
      {allTickedModels.length > 0 && (
        <section>
          <SettingsHeader
            title={isVi ? 'Giá dùng để ước tính chi tiêu' : 'Prices used to estimate spend'}
          />
          <div className="divide-y divide-[var(--ws-line-soft)] border-t border-b border-[var(--ws-line-soft)]">
            {allTickedModels.map((m) => {
              const rate = rateByKey.get(`${m.providerType}:${m.modelId}`);
              const isEditing = editingPriceModel?.id === m.id;
              return (
                <div key={m.id} className="py-2.5">
                  <button
                    type="button"
                    className="w-full flex items-center justify-between gap-3 text-left hover:bg-[var(--ws-fill)] rounded-[8px] px-2 py-1 -mx-2"
                    onClick={() => (isEditing ? setEditingPriceModel(null) : openPriceEditor(m))}
                  >
                    <div className="min-w-0">
                      <div className="text-[14px] text-[var(--ws-ink)] truncate">{m.displayName}</div>
                      {rate?.checkedDate && (
                        <div className="text-[12px] text-[var(--ws-muted)]">
                          {formatDateLocale(rate.checkedDate, locale)}
                        </div>
                      )}
                    </div>
                    <span className="text-[13px] text-[var(--ws-muted)] whitespace-nowrap">
                      {formatModelPrice(m, isVi)}
                    </span>
                  </button>

                  {isEditing && (
                    <div className="mt-2 p-2.5 rounded-[10px] bg-[var(--ws-fill)] space-y-2">
                      {m.capabilities.includes('image') && !m.capabilities.includes('text') ? (
                        <Input
                          type="text"
                          inputMode="decimal"
                          value={priceImg}
                          onChange={(e) => setPriceImg(e.target.value)}
                          placeholder={isVi ? 'USD mỗi ảnh' : 'USD per image'}
                        />
                      ) : (
                        <div className="grid grid-cols-2 gap-2">
                          <Input
                            type="text"
                            inputMode="decimal"
                            value={priceIn}
                            onChange={(e) => setPriceIn(e.target.value)}
                            placeholder={isVi ? 'Vào (USD/1M)' : 'Input (USD/1M)'}
                          />
                          <Input
                            type="text"
                            inputMode="decimal"
                            value={priceOut}
                            onChange={(e) => setPriceOut(e.target.value)}
                            placeholder={isVi ? 'Ra (USD/1M)' : 'Output (USD/1M)'}
                          />
                        </div>
                      )}
                      {priceErr && <p className="text-[12px] text-[var(--ws-danger)]">{priceErr}</p>}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        {rate?.isCustom ? (
                          <Button variant="secondary" onClick={() => void resetPriceToCatalog(m)}>
                            {isVi ? 'Dùng lại giá danh mục' : 'Reset to catalogue price'}
                          </Button>
                        ) : (
                          <span />
                        )}
                        <div className="flex items-center gap-2">
                          <Button variant="secondary" onClick={() => setEditingPriceModel(null)}>
                            {isVi ? 'Hủy' : 'Cancel'}
                          </Button>
                          <Button variant="primary" onClick={() => void saveEditedPrice()}>
                            {isVi ? 'Lưu' : 'Save'}
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <p className="text-[12.5px] text-[var(--ws-muted)] mt-2">
            {isVi
              ? 'Giá chữ tính cho 1 triệu token gửi vào / trả ra.'
              : 'Text prices are per 1 million input / output tokens.'}
          </p>
        </section>
      )}
    </div>
  );
}
