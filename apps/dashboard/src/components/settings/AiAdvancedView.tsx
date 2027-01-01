import { useMemo, useState } from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button, Input, Select, UI_ICON_STROKE, useToast } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import {
  aiWorkspaceService,
  type AiAppUseCatalogEntry,
  type AiPricingRateView,
  type AiProviderView,
  type AiPurposeAssignmentView,
  type AiRegisteredModelView,
  type AiSettingsData,
  type AiSpendLimitView,
} from '../../services/aiWorkspaceService';
import { translateAiError } from '../../utils/aiErrorMessages';
import { SettingsHeader, SettingsRow } from './SettingsRow';
import {
  extractAiErrorCode,
  formatDateLocale,
  formatModelPrice,
  getBrokenReasonSuffix,
} from './aiSettingsUtils';

interface AiAdvancedViewProps {
  onBack: () => void;
  settings: AiSettingsData;
  providers: AiProviderView[];
  registeredModels: AiRegisteredModelView[];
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

function inferProviderBrokenStatus(
  provider: AiProviderView | undefined
): 'missing' | 'key_unreadable' | 'disabled' | 'rejected' {
  if (!provider) return 'missing';
  if (!provider.enabled) return 'disabled';
  if (provider.lastTestStatus === 'key_unreadable') return 'key_unreadable';
  if (provider.lastTestStatus === 'error' || provider.lastTestStatus === 'failed') return 'rejected';
  return 'missing';
}

export function AiAdvancedView({
  onBack,
  settings,
  providers,
  registeredModels,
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

  // R1-7: Keep broken backup model visible with reason suffix instead of showing empty select
  const backupOptions = useMemo(() => {
    const opts: Array<{ value: string; label: string }> = [
      { value: '__none__', label: isVi ? 'Dừng và báo lỗi' : 'Stop and show error' },
      ...workingTextModels.map((m) => ({
        value: `${m.providerId}::${m.modelId}`,
        label:
          m.providerId === 'cloudflare-workers-ai'
            ? isVi
              ? 'Cloudflare miễn phí'
              : 'Cloudflare free'
            : m.displayName || m.modelId,
      })),
    ];
    if (
      backupValue !== '__none__' &&
      !opts.some((o) => o.value === backupValue) &&
      workspaceChatPurpose?.backupProviderId &&
      workspaceChatPurpose?.backupModelId
    ) {
      const reg = registeredModels.find(
        (m) =>
          m.providerId === workspaceChatPurpose.backupProviderId &&
          m.modelId === workspaceChatPurpose.backupModelId
      );
      const prov = providers.find((p) => p.id === workspaceChatPurpose.backupProviderId);
      const status = inferProviderBrokenStatus(prov);
      const name = reg?.displayName || workspaceChatPurpose.backupModelId;
      opts.push({
        value: backupValue,
        label: `${name} (${getBrokenReasonSuffix(status, isVi)})`,
      });
    }
    return opts;
  }, [backupValue, workingTextModels, workspaceChatPurpose, registeredModels, providers, isVi]);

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
                      : m.displayName || m.modelId,
                })),
              ];
              // R1-7: Keep broken app-specific model visible with reason suffix
              if (val !== '__general__' && !options.some((o) => o.value === val) && current) {
                const reg = registeredModels.find(
                  (m) => m.providerId === current.primaryProviderId && m.modelId === current.primaryModelId
                );
                const name = reg?.displayName || current.primaryModelId || '';
                options.push({
                  value: val,
                  label: `${name} (${getBrokenReasonSuffix(current.primaryStatus, isVi)})`,
                });
              }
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
              options={backupOptions}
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

      {/* 4. Read-only prices used to estimate spend (Amendment 1 #2) */}
      {allTickedModels.length > 0 && (
        <section>
          <SettingsHeader
            title={isVi ? 'Giá dùng để ước tính chi tiêu' : 'Prices used to estimate spend'}
          />
          <div className="divide-y divide-[var(--ws-line-soft)] border-t border-b border-[var(--ws-line-soft)]">
            {allTickedModels.map((m) => {
              const rate = rateByKey.get(`${m.providerType}:${m.modelId}`);
              return (
                <div key={m.id} className="py-2.5 space-y-0.5">
                  <div className="text-[14px] font-medium text-[var(--ws-ink)] break-words">
                    {m.displayName || m.modelId}
                  </div>
                  <div className="text-[12.5px] text-[var(--ws-muted)] whitespace-normal break-words">
                    {formatModelPrice(m, isVi)}
                  </div>
                  {rate?.checkedDate && (
                    <div className="text-[12px] text-[var(--ws-muted)]">
                      {isVi ? 'Kiểm tra ngày ' : 'Checked '}
                      {formatDateLocale(rate.checkedDate, locale)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
