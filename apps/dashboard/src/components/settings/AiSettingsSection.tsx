import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Image as ImageIcon,
  KeyRound,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Wallet,
} from 'lucide-react';
import { Button, Input, Select, UI_ICON_STROKE, useToast } from '@webbios/ui';
import { useWorkspace } from '../../contexts/WorkspaceContext';
import {
  aiWorkspaceService,
  type AiPricingRateView,
  type AiProviderView,
  type AiPurposeAssignmentView,
  type AiRegisteredModelView,
  type AiSpendLimitView,
} from '../../services/aiWorkspaceService';
import {
  SettingsEmptyState,
  SettingsErrorState,
  SettingsHeader,
  SettingsLoadingState,
  SettingsNoPermissionState,
  SettingsRow,
  SettingsUnsavedBar,
} from './SettingsRow';

interface AiSettingsSectionProps {
  onDirtyChange: (dirty: boolean) => void;
  highlightedRow?: string | null;
}

const PROVIDER_TYPE_OPTIONS = [
  { value: 'google-gemini', label: 'Google Gemini' },
  { value: 'anthropic-claude', label: 'Anthropic Claude' },
];

const ASPECT_RATIO_OPTIONS = [
  { value: '9:16', label: '9:16 (Vertical)' },
  { value: '1:1', label: '1:1 (Square)' },
  { value: '16:9', label: '16:9 (Landscape)' },
  { value: '4:5', label: '4:5 (Portrait)' },
];

async function pollUntilTerminal<T extends { status: string }>(
  fetcher: () => Promise<T>,
  maxAttempts = 45,
  intervalMs = 800
): Promise<T> {
  for (let i = 0; i < maxAttempts; i++) {
    const res = await fetcher();
    if (res.status !== 'queued' && res.status !== 'running') {
      return res;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error('Request timed out while waiting for provider.');
}

function formatUsd(val: number): string {
  if (!Number.isFinite(val) || val === 0) return '0.00';
  if (val < 0.01) return val.toFixed(4);
  return val.toFixed(2);
}

export function AiSettingsSection({ onDirtyChange, highlightedRow }: AiSettingsSectionProps) {
  const { t, i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'en').toLowerCase().startsWith('vi');
  const navigate = useNavigate();
  const { showToast } = useToast();
  const {
    availability,
    availabilityError,
    models,
    settings,
    usage,
    saveSettings,
    refreshWorkspace,
  } = useWorkspace();

  // Base Workers AI free-first controls
  const [defaultModel, setDefaultModel] = useState(settings?.defaultModel ?? models[0]?.id ?? '');
  const [dailyCap, setDailyCap] = useState(String(settings?.dailyLocalNeuronCap ?? 8500));
  const [maxOut, setMaxOut] = useState(String(settings?.maxOutputTokens ?? 1024));
  const [saving, setSaving] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [errors, setErrors] = useState<{ dailyCap?: string; maxOut?: string }>({});

  // Stage 1: Providers, Models, Purposes, Pricing, Limits
  const [providers, setProviders] = useState<AiProviderView[]>([]);
  const [registeredModels, setRegisteredModels] = useState<AiRegisteredModelView[]>([]);
  const [purposes, setPurposes] = useState<AiPurposeAssignmentView[]>([]);
  const [pricingRates, setPricingRates] = useState<AiPricingRateView[]>([]);
  const [limits, setLimits] = useState<AiSpendLimitView[]>([]);
  const [instanceLimitMode, setInstanceLimitMode] = useState<'capped' | 'no_limit' | 'unconfigured'>('unconfigured');
  const [loadingStage1, setLoadingStage1] = useState(false);

  // Add provider form (key kept in component state only; never written to browser storage)
  const [newProviderType, setNewProviderType] = useState('google-gemini');
  const [newProviderName, setNewProviderName] = useState('');
  const [newApiKey, setNewApiKey] = useState('');
  const [newIsFreeTier, setNewIsFreeTier] = useState(false);
  const [addingProvider, setAddingProvider] = useState(false);
  const [busyProviderId, setBusyProviderId] = useState<string | null>(null);
  const [replacingKeyId, setReplacingKeyId] = useState<string | null>(null);
  const [replacementKey, setReplacementKey] = useState('');

  // Manual model add & verify
  const [manualProviderId, setManualProviderId] = useState('');
  const [manualModelId, setManualModelId] = useState('');
  const [manualCap, setManualCap] = useState<'text' | 'image'>('text');
  const [verifyingModelId, setVerifyingModelId] = useState<string | null>(null);

  // Try it (text & image)
  const [tryTextPrompt, setTryTextPrompt] = useState('');
  const [tryTextBusy, setTryTextBusy] = useState(false);
  const [tryTextResult, setTryTextResult] = useState<{
    text: string;
    estimatedCostUsd: number;
    durationMs: number;
    truncated?: boolean;
  } | null>(null);
  const [tryTextError, setTryTextError] = useState<string | null>(null);

  const [tryImagePrompt, setTryImagePrompt] = useState('');
  const [tryImageRatio, setTryImageRatio] = useState('9:16');
  const [tryImageBusy, setTryImageBusy] = useState(false);
  const [tryImageResult, setTryImageResult] = useState<{
    dataUrl: string;
    estimatedCostUsd: number;
    durationMs: number;
  } | null>(null);
  const [tryImageError, setTryImageError] = useState<string | null>(null);

  // Spending limits form
  const [instDailyUsd, setInstDailyUsd] = useState('');
  const [instMonthlyUsd, setInstMonthlyUsd] = useState('');
  const [instNoLimit, setInstNoLimit] = useState(false);
  const [appLimitSlug, setAppLimitSlug] = useState('ai-video');
  const [appDailyUsd, setAppDailyUsd] = useState('');
  const [appMonthlyUsd, setAppMonthlyUsd] = useState('');
  const [savingLimits, setSavingLimits] = useState(false);

  // Pricing editor
  const [editingPriceKey, setEditingPriceKey] = useState<string | null>(null);
  const [editInPrice, setEditInPrice] = useState('');
  const [editOutPrice, setEditOutPrice] = useState('');
  const [editImgPrice, setEditImgPrice] = useState('');

  const loadStage1Data = useCallback(async () => {
    if (!settings) return;
    setLoadingStage1(true);
    try {
      const [provRes, mdlRes, purpRes, priceRes, limRes] = await Promise.all([
        aiWorkspaceService.listProviders(),
        aiWorkspaceService.getModels(),
        aiWorkspaceService.listPurposes(),
        aiWorkspaceService.listPricing(),
        aiWorkspaceService.listLimits(),
      ]);
      setProviders(provRes.providers);
      const firstExt = provRes.providers.find((p) => !p.builtIn);
      if (firstExt && !manualProviderId) {
        setManualProviderId(firstExt.id);
      }
      setRegisteredModels(mdlRes.registeredModels ?? []);
      setPurposes(purpRes);
      setPricingRates(priceRes.rates);
      setLimits(limRes.limits);
      setInstanceLimitMode(limRes.instanceLimitMode);
      const instLim = limRes.limits.find((l) => l.scopeType === 'instance' && l.scopeId === '*');
      if (instLim) {
        setInstDailyUsd(instLim.dailyLimitUsd === null ? '' : String(instLim.dailyLimitUsd));
        setInstMonthlyUsd(instLim.monthlyLimitUsd === null ? '' : String(instLim.monthlyLimitUsd));
        setInstNoLimit(instLim.effectiveMode === 'no_limit');
      }
    } catch {
      // Compatible with older ai-services versions that do not expose Stage 1 routes yet
    } finally {
      setLoadingStage1(false);
    }
  }, [settings, manualProviderId]);

  useEffect(() => {
    void loadStage1Data();
  }, [loadStage1Data]);

  useEffect(() => {
    if (settings) {
      setDefaultModel(settings.defaultModel);
      setDailyCap(String(settings.dailyLocalNeuronCap));
      setMaxOut(String(settings.maxOutputTokens));
      setErrors({});
    }
  }, [settings?.defaultModel, settings?.dailyLocalNeuronCap, settings?.maxOutputTokens]);

  const isDirty = Boolean(
    settings &&
      (dailyCap !== String(settings.dailyLocalNeuronCap) ||
        maxOut !== String(settings.maxOutputTokens))
  );

  useEffect(() => {
    onDirtyChange(isDirty);
    return () => onDirtyChange(false);
  }, [isDirty, onDirtyChange]);

  const handleSaveNumbers = async () => {
    if (!settings) return;
    const capNum = Number(dailyCap);
    const outNum = Number(maxOut);
    const nextErrs: { dailyCap?: string; maxOut?: string } = {};
    if (!Number.isFinite(capNum) || capNum < 100 || capNum > 10000) {
      nextErrs.dailyCap = t('settingsModal.ai.dailyCapError', 'Enter a value between 100 and 10,000.');
    }
    if (!Number.isFinite(outNum) || outNum < 64 || outNum > 4096) {
      nextErrs.maxOut = t('settingsModal.ai.maxOutError', 'Enter a value between 64 and 4,096.');
    }
    if (Object.keys(nextErrs).length > 0) {
      setErrors(nextErrs);
      return;
    }

    setSaving(true);
    try {
      await saveSettings({
        defaultModel: defaultModel || settings.defaultModel,
        dailyLocalNeuronCap: Math.round(capNum),
        maxOutputTokens: Math.round(outNum),
        providerPolicy: settings.providerPolicy,
      });
      showToast('success', t('workspace.settings.saved', 'AI settings saved'));
    } catch (err: unknown) {
      showToast(
        'error',
        err instanceof Error ? err.message : t('workspace.settings.saveFailed', 'Could not save AI settings')
      );
    } finally {
      setSaving(false);
    }
  };

  const handlePolicyChange = async (nextPolicy: 'free_only' | 'owner_keys') => {
    if (!settings) return;
    setSavingPolicy(true);
    try {
      await saveSettings({ providerPolicy: nextPolicy });
      showToast('success', t('workspace.settings.saved', 'AI settings saved'));
      await refreshWorkspace();
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : t('workspace.settings.saveFailed', 'Could not update policy'));
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleAddProvider = async () => {
    if (!newApiKey.trim()) return;
    setAddingProvider(true);
    try {
      const created = await aiWorkspaceService.createProvider({
        providerType: newProviderType,
        displayName: newProviderName.trim() || undefined,
        apiKey: newApiKey.trim(),
        isFreeTierKey: newIsFreeTier,
      });
      setNewApiKey('');
      setNewProviderName('');
      setNewIsFreeTier(false);
      setManualProviderId(created.id);
      showToast('success', t('settingsModal.ai.providers.saved', 'Provider key saved securely.'));
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : t('settingsModal.ai.providers.testFailed', 'Failed to save key'));
    } finally {
      setAddingProvider(false);
    }
  };

  const handleTestProvider = async (providerId: string) => {
    setBusyProviderId(providerId);
    try {
      const res = await aiWorkspaceService.testProvider(providerId);
      if (res.ok) {
        showToast(
          'success',
          t('settingsModal.ai.providers.testOk', 'Connection verified ({{count}} models available).', {
            count: res.modelCount ?? 0,
          })
        );
      } else {
        showToast('error', res.message || t('settingsModal.ai.providers.testFailed', 'Connection test failed.'));
      }
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : t('settingsModal.ai.providers.testFailed', 'Connection test failed.'));
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleReplaceKey = async (providerId: string) => {
    if (!replacementKey.trim()) return;
    setBusyProviderId(providerId);
    try {
      await aiWorkspaceService.updateProvider(providerId, { apiKey: replacementKey.trim() });
      setReplacementKey('');
      setReplacingKeyId(null);
      showToast('success', t('settingsModal.ai.providers.saved', 'Provider key saved securely.'));
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : 'Failed to replace key');
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleDeleteProvider = async (providerId: string) => {
    setBusyProviderId(providerId);
    try {
      await aiWorkspaceService.deleteProvider(providerId);
      showToast('success', t('settingsModal.ai.providers.deleted', 'Provider and encrypted key removed.'));
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : 'Failed to delete provider');
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleDiscoverModels = async (providerId: string) => {
    setBusyProviderId(providerId);
    try {
      await aiWorkspaceService.discoverProviderModels(providerId);
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : 'Could not load models');
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleAddManualModel = async () => {
    if (!manualProviderId || !manualModelId.trim()) return;
    try {
      await aiWorkspaceService.addManualModel(manualProviderId, {
        modelId: manualModelId.trim(),
        capabilities: [manualCap],
      });
      setManualModelId('');
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : 'Could not add model');
    }
  };

  const handleVerifyModel = async (model: AiRegisteredModelView) => {
    setVerifyingModelId(model.id);
    try {
      const started = await aiWorkspaceService.startModelCheck(model.providerId, model.id);
      const done = await pollUntilTerminal(() => aiWorkspaceService.getAsyncJob(started.jobId));
      if (done.status === 'completed') {
        showToast('success', t('settingsModal.ai.models.verified', 'Verified'));
      } else {
        showToast('error', String(done.errorMessage || 'Model check failed'));
      }
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : 'Model check failed');
    } finally {
      setVerifyingModelId(null);
    }
  };

  const handlePurposeUpdate = async (
    purpose: string,
    patch: {
      mode: 'suggested' | 'explicit';
      primaryProviderId?: string | null;
      primaryModelId?: string | null;
      backupProviderId?: string | null;
      backupModelId?: string | null;
    }
  ) => {
    try {
      await aiWorkspaceService.updatePurpose(purpose, patch);
      showToast('success', t('workspace.settings.saved', 'AI settings saved'));
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : 'Could not update purpose model');
    }
  };

  const handleTryText = async () => {
    if (!tryTextPrompt.trim()) return;
    setTryTextBusy(true);
    setTryTextError(null);
    setTryTextResult(null);
    try {
      const started = await aiWorkspaceService.startTextTrial({ prompt: tryTextPrompt.trim() });
      const done = await pollUntilTerminal(() => aiWorkspaceService.getTextTrial(started.jobId));
      if (done.status === 'completed' && done.result) {
        setTryTextResult(done.result);
      } else {
        setTryTextError(String(done.errorMessage || 'Text trial failed.'));
      }
      await refreshWorkspace();
    } catch (err: unknown) {
      setTryTextError(err instanceof Error ? err.message : 'Text trial failed.');
    } finally {
      setTryTextBusy(false);
    }
  };

  const handleTryImage = async () => {
    if (!tryImagePrompt.trim()) return;
    setTryImageBusy(true);
    setTryImageError(null);
    setTryImageResult(null);
    try {
      const started = await aiWorkspaceService.startImageTrial({
        prompt: tryImagePrompt.trim(),
        aspectRatio: tryImageRatio,
      });
      const done = await pollUntilTerminal(() => aiWorkspaceService.getImageTrial(started.jobId));
      if (done.status === 'completed') {
        const dataUrl = await aiWorkspaceService.fetchTrialImageDataUrl(started.jobId, 0);
        setTryImageResult({
          dataUrl,
          estimatedCostUsd: Number(done.estimatedCostUsd ?? 0),
          durationMs: Number(done.durationMs ?? 0),
        });
      } else {
        setTryImageError(String(done.errorMessage || 'Image trial failed.'));
      }
      await refreshWorkspace();
    } catch (err: unknown) {
      setTryImageError(err instanceof Error ? err.message : 'Image trial failed.');
    } finally {
      setTryImageBusy(false);
    }
  };

  const handleSaveInstanceLimits = async (noLimitOverride?: boolean) => {
    const useNoLimit = noLimitOverride ?? instNoLimit;
    setSavingLimits(true);
    try {
      await aiWorkspaceService.updateLimit({
        scopeType: 'instance',
        scopeId: '*',
        dailyLimitUsd: useNoLimit || !instDailyUsd.trim() ? null : Number(instDailyUsd),
        monthlyLimitUsd: useNoLimit || !instMonthlyUsd.trim() ? null : Number(instMonthlyUsd),
      });
      setInstNoLimit(useNoLimit);
      showToast('success', t('workspace.settings.saved', 'AI settings saved'));
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : 'Could not save spending limit');
    } finally {
      setSavingLimits(false);
    }
  };

  const handleSaveAppLimit = async () => {
    if (!appLimitSlug.trim()) return;
    setSavingLimits(true);
    try {
      await aiWorkspaceService.updateLimit({
        scopeType: 'app',
        scopeId: appLimitSlug.trim(),
        dailyLimitUsd: appDailyUsd.trim() ? Number(appDailyUsd) : null,
        monthlyLimitUsd: appMonthlyUsd.trim() ? Number(appMonthlyUsd) : null,
      });
      showToast('success', t('workspace.settings.saved', 'AI settings saved'));
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : 'Could not save App limit');
    } finally {
      setSavingLimits(false);
    }
  };

  const handleSavePrice = async (rate: AiPricingRateView) => {
    try {
      await aiWorkspaceService.updatePricing({
        providerType: rate.providerType,
        modelId: rate.modelId,
        inputUsdPer1M: Number(editInPrice || 0),
        outputUsdPer1M: Number(editOutPrice || 0),
        imageUsdPerImage: Number(editImgPrice || 0),
        sourceUrl: rate.sourceUrl,
      });
      setEditingPriceKey(null);
      showToast('success', t('workspace.settings.saved', 'AI settings saved'));
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', err instanceof Error ? err.message : 'Could not save price');
    }
  };

  if (availability === 'loading') {
    return <SettingsLoadingState />;
  }

  if (availability === 'owner_only_denied') {
    return (
      <SettingsNoPermissionState
        title={t('workspace.states.ownerOnlyTitle', 'Owner-only AI access')}
        message={t('workspace.states.ownerOnlyBody', 'AI configuration is restricted to instance Owners.')}
      />
    );
  }

  if (availability === 'provider_outage') {
    return (
      <SettingsErrorState
        title={t('workspace.states.outageTitle', 'AI Services temporarily unreachable')}
        message={
          availabilityError ||
          t('workspace.states.outageBody', 'Unable to reach AI Services. Direct operations remain unaffected.')
        }
        onRetry={() => void refreshWorkspace()}
      />
    );
  }

  if (
    availability === 'not_installed' ||
    availability === 'disabled_or_unavailable' ||
    availability === 'binding_unavailable' ||
    !settings
  ) {
    return (
      <div>
        <SettingsHeader
          title={t('settingsModal.sections.ai', 'AI settings')}
          description={t(
            'settingsModal.ai.description',
            'Core workflows continue working even when AI Services is unavailable.'
          )}
        />
        <SettingsEmptyState
          title={
            availability === 'not_installed'
              ? t('workspace.states.notInstalledTitle', 'AI Services is not installed')
              : availability === 'binding_unavailable'
                ? t('workspace.states.bindingMissingTitle', 'Native Cloudflare Workers AI binding unavailable')
                : t('workspace.states.disabledTitle', 'AI Services is disabled or unavailable')
          }
          message={
            availabilityError ||
            t(
              'workspace.states.notInstalledBody',
              'Install or enable AI Services from App Store to configure AI models and limits.'
            )
          }
          action={
            <Button variant="secondary" onClick={() => navigate('/apps/store')}>
              {t('workspace.states.openAppStore', 'Open App Store')}
            </Button>
          }
        />
      </div>
    );
  }

  const externalProviders = providers.filter((p) => !p.builtIn);
  const freeModelOptions = models.map((m) => ({ value: m.id, label: m.displayName, description: m.id }));
  const spending = usage?.spending;

  return (
    <div className="space-y-6 min-w-0">
      <SettingsHeader
        title={t('settingsModal.sections.ai', 'AI settings')}
        description={t(
          'settingsModal.ai.description',
          'Connect your own AI providers, choose models for each task, try text and images, and set spending limits.'
        )}
        action={
          <Button
            variant="secondary"
            onClick={() => {
              void refreshWorkspace();
              void loadStage1Data();
            }}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingStage1 ? 'animate-spin' : ''}`} strokeWidth={UI_ICON_STROKE} />
            <span>{t('workspace.refresh', 'Refresh')}</span>
          </Button>
        }
      />

      {/* =================================================================== */}
      {/* BLOCK 1: Providers and keys                                         */}
      {/* =================================================================== */}
      <section className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-bg)] p-4 max-[420px]:p-3 space-y-4">
        <div className="flex items-center gap-2">
          <KeyRound className="w-4 h-4 text-[var(--ws-muted)] flex-none" strokeWidth={UI_ICON_STROKE} />
          <h3 className="text-[14px] font-semibold text-[var(--ws-ink)]">
            {t('settingsModal.ai.blocks.providers', 'Providers and keys')}
          </h3>
        </div>

        {/* Configured providers list */}
        <div className="space-y-2.5">
          {providers.map((p) => (
            <div
              key={p.id}
              className="rounded-[8px] border border-[var(--ws-line-soft)] p-3 space-y-2 bg-[var(--ws-surface,transparent)]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[13.5px] font-medium text-[var(--ws-ink)]">{p.displayName}</span>
                    {p.lastTestStatus === 'ok' && (
                      <span className="inline-flex items-center gap-1 text-[11.5px] text-emerald-700 dark:text-emerald-400">
                        <CheckCircle2 className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                        {t('settingsModal.ai.models.verified', 'Verified')}
                      </span>
                    )}
                    {p.lastTestStatus === 'key_unreadable' && (
                      <span className="inline-flex items-center gap-1 text-[11.5px] text-[var(--ws-danger)]">
                        <ShieldAlert className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                        {t('settingsModal.ai.providers.keyUnreadable', 'Please enter the key again.')}
                      </span>
                    )}
                  </div>
                  <div className="text-[12px] text-[var(--ws-muted)] mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5">
                    {p.keyLast4 && (
                      <span>
                        {t('settingsModal.ai.providers.keyEndsWith', 'Key ending in ••••{{last4}}', {
                          last4: p.keyLast4,
                        })}
                      </span>
                    )}
                    {p.keySetAt && <span>{p.keySetAt.slice(0, 10)}</span>}
                    <span>{p.capabilities.join(' · ')}</span>
                  </div>
                </div>

                {!p.builtIn && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      variant="secondary"
                      disabled={busyProviderId === p.id}
                      onClick={() => void handleTestProvider(p.id)}
                    >
                      {t('settingsModal.ai.providers.testButton', 'Test')}
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={busyProviderId === p.id}
                      onClick={() => void handleDiscoverModels(p.id)}
                    >
                      {t('settingsModal.ai.providers.discoverButton', 'Load models')}
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={busyProviderId === p.id}
                      onClick={() => {
                        setReplacingKeyId(replacingKeyId === p.id ? null : p.id);
                        setReplacementKey('');
                      }}
                    >
                      {t('settingsModal.ai.providers.replaceKeyButton', 'Replace key')}
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={busyProviderId === p.id}
                      onClick={() => void handleDeleteProvider(p.id)}
                      aria-label={t('settingsModal.ai.providers.deleteButton', 'Delete')}
                    >
                      <Trash2 className="w-3.5 h-3.5 text-[var(--ws-danger)]" strokeWidth={UI_ICON_STROKE} />
                    </Button>
                  </div>
                )}
              </div>

              {/* One-sentence data notice + terms link + free-tier disclosure */}
              <p className="text-[12px] text-[var(--ws-muted)] leading-snug">
                {isVi ? p.dataNotice.summaryVi : p.dataNotice.summaryEn}{' '}
                <a
                  href={p.dataNotice.termsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-0.5 underline text-[var(--ws-ink)]"
                >
                  {t('settingsModal.ai.providers.termsLink', 'Provider terms')}
                  <ExternalLink className="w-3 h-3" strokeWidth={UI_ICON_STROKE} />
                </a>
              </p>
              {p.isFreeTierKey && (p.dataNotice.freeTierNoticeEn || p.dataNotice.freeTierNoticeVi) && (
                <p className="text-[12px] text-amber-700 dark:text-amber-400 leading-snug">
                  {isVi ? p.dataNotice.freeTierNoticeVi : p.dataNotice.freeTierNoticeEn}
                </p>
              )}

              {replacingKeyId === p.id && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <div className="flex-1 min-w-[180px]">
                    <Input
                      type="password"
                      autoComplete="off"
                      placeholder={t('settingsModal.ai.providers.apiKeyPlaceholder', 'Paste your provider API key')}
                      value={replacementKey}
                      onChange={(e) => setReplacementKey(e.target.value)}
                    />
                  </div>
                  <Button
                    variant="primary"
                    disabled={!replacementKey.trim() || busyProviderId === p.id}
                    onClick={() => void handleReplaceKey(p.id)}
                  >
                    {t('settingsModal.ai.providers.addButton', 'Save key')}
                  </Button>
                </div>
              )}
            </div>
          ))}

          {externalProviders.length === 0 && (
            <p className="text-[12.5px] text-[var(--ws-muted)]">
              {t(
                'settingsModal.ai.providers.noExternal',
                'No external provider added yet. Cloudflare Workers AI is active by default with no key required.'
              )}
            </p>
          )}
        </div>

        {/* Add provider form */}
        <div className="pt-2 border-t border-[var(--ws-line-soft)] space-y-2.5">
          <div className="text-[13px] font-medium text-[var(--ws-ink)]">
            {t('settingsModal.ai.providers.addTitle', 'Add provider key')}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <Select
              aria-label={t('settingsModal.ai.providers.providerType', 'Provider')}
              value={newProviderType}
              options={PROVIDER_TYPE_OPTIONS}
              onValueChange={setNewProviderType}
            />
            <Input
              placeholder={t('settingsModal.ai.providers.displayName', 'Label (optional)')}
              value={newProviderName}
              onChange={(e) => setNewProviderName(e.target.value)}
            />
            <Input
              type="password"
              autoComplete="off"
              placeholder={t('settingsModal.ai.providers.apiKeyPlaceholder', 'Paste your provider API key')}
              value={newApiKey}
              onChange={(e) => setNewApiKey(e.target.value)}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex items-center gap-2 text-[12.5px] text-[var(--ws-muted)] cursor-pointer">
              <input
                type="checkbox"
                checked={newIsFreeTier}
                onChange={(e) => setNewIsFreeTier(e.target.checked)}
                className="rounded border-[var(--ws-line)]"
              />
              <span>
                {t(
                  'settingsModal.ai.providers.freeTierKey',
                  'This is a free-tier key (provider may use submitted content to improve its service)'
                )}
              </span>
            </label>
            <Button
              variant="primary"
              disabled={!newApiKey.trim() || addingProvider}
              onClick={() => void handleAddProvider()}
            >
              <Plus className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
              <span>{t('settingsModal.ai.providers.addButton', 'Save key')}</span>
            </Button>
          </div>
        </div>
      </section>

      {/* =================================================================== */}
      {/* BLOCK 2: Models per purpose + Try it                                */}
      {/* =================================================================== */}
      <section className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-bg)] p-4 max-[420px]:p-3 space-y-4">
        <div className="flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-[var(--ws-muted)] flex-none" strokeWidth={UI_ICON_STROKE} />
          <h3 className="text-[14px] font-semibold text-[var(--ws-ink)]">
            {t('settingsModal.ai.blocks.models', 'Models per purpose')}
          </h3>
        </div>

        {/* Purpose assignments */}
        <div className="space-y-3">
          {purposes.map((purp) => {
            const reqCap: 'text' | 'image' = purp.purpose === 'video_image' ? 'image' : 'text';
            const eligibleModels = registeredModels.filter(
              (m) => m.verifiedForSelection && m.verifiedCapabilities.includes(reqCap) && m.priceKnown
            );
            const primaryValue =
              purp.mode === 'explicit' && purp.primaryProviderId && purp.primaryModelId
                ? `${purp.primaryProviderId}::${purp.primaryModelId}`
                : '__suggested__';
            const backupValue =
              purp.backupProviderId && purp.backupModelId
                ? `${purp.backupProviderId}::${purp.backupModelId}`
                : '__none__';

            const purposeLabel = t(`settingsModal.ai.models.purposes.${purp.purpose}`, purp.purpose);

            return (
              <div
                key={purp.purpose}
                className="rounded-[8px] border border-[var(--ws-line-soft)] p-3 space-y-2"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[13.5px] font-medium text-[var(--ws-ink)]">{purposeLabel}</span>
                  {purp.primaryStatus !== 'ok' && purp.primaryStatusMessage && (
                    <span className="inline-flex items-center gap-1 text-[12px] text-[var(--ws-danger)]">
                      <AlertTriangle className="w-3.5 h-3.5 flex-none" strokeWidth={UI_ICON_STROKE} />
                      {purp.primaryStatusMessage}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <div className="text-[11.5px] text-[var(--ws-muted)] mb-1">
                      {t('settingsModal.ai.models.primaryModel', 'Primary model')}
                    </div>
                    <Select
                      aria-label={`${purposeLabel} primary`}
                      value={primaryValue}
                      options={[
                        {
                          value: '__suggested__',
                          label: t('settingsModal.ai.models.useSuggested', 'Use the suggested model (Free-first)'),
                        },
                        ...eligibleModels.map((m) => ({
                          value: `${m.providerId}::${m.modelId}`,
                          label: m.displayName,
                          description: m.modelId,
                        })),
                      ]}
                      onValueChange={(val) => {
                        if (val === '__suggested__') {
                          void handlePurposeUpdate(purp.purpose, { mode: 'suggested' });
                        } else {
                          const [provId, mdlId] = val.split('::');
                          void handlePurposeUpdate(purp.purpose, {
                            mode: 'explicit',
                            primaryProviderId: provId,
                            primaryModelId: mdlId,
                            backupProviderId: purp.backupProviderId,
                            backupModelId: purp.backupModelId,
                          });
                        }
                      }}
                    />
                  </div>
                  {purp.mode === 'explicit' && (
                    <div>
                      <div className="text-[11.5px] text-[var(--ws-muted)] mb-1">
                        {t('settingsModal.ai.models.backupModel', 'Backup model (optional)')}
                      </div>
                      <Select
                        aria-label={`${purposeLabel} backup`}
                        value={backupValue}
                        options={[
                          { value: '__none__', label: t('settingsModal.ai.models.noBackup', 'No backup') },
                          ...eligibleModels.map((m) => ({
                            value: `${m.providerId}::${m.modelId}`,
                            label: m.displayName,
                            description: m.modelId,
                          })),
                        ]}
                        onValueChange={(val) => {
                          if (val === '__none__') {
                            void handlePurposeUpdate(purp.purpose, {
                              mode: 'explicit',
                              primaryProviderId: purp.primaryProviderId,
                              primaryModelId: purp.primaryModelId,
                              backupProviderId: null,
                              backupModelId: null,
                            });
                          } else {
                            const [provId, mdlId] = val.split('::');
                            void handlePurposeUpdate(purp.purpose, {
                              mode: 'explicit',
                              primaryProviderId: purp.primaryProviderId,
                              primaryModelId: purp.primaryModelId,
                              backupProviderId: provId,
                              backupModelId: mdlId,
                            });
                          }
                        }}
                      />
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        {/* Registered external models list + manual add */}
        {externalProviders.length > 0 && (
          <div className="pt-2 border-t border-[var(--ws-line-soft)] space-y-2.5">
            <div className="text-[13px] font-medium text-[var(--ws-ink)]">
              {t('settingsModal.ai.models.manualTitle', 'Add model by ID')}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
              <Select
                aria-label="Provider for manual model"
                value={manualProviderId || externalProviders[0]?.id || ''}
                options={externalProviders.map((p) => ({ value: p.id, label: p.displayName }))}
                onValueChange={setManualProviderId}
              />
              <div className="sm:col-span-2">
                <Input
                  placeholder={t('settingsModal.ai.models.modelIdPlaceholder', 'e.g. gemini-2.5-flash')}
                  value={manualModelId}
                  onChange={(e) => setManualModelId(e.target.value)}
                />
              </div>
              <div className="flex gap-1.5">
                <Select
                  aria-label="Capability"
                  value={manualCap}
                  options={[
                    { value: 'text', label: 'Text' },
                    { value: 'image', label: 'Image' },
                  ]}
                  onValueChange={(v) => setManualCap(v as 'text' | 'image')}
                />
                <Button variant="secondary" disabled={!manualModelId.trim()} onClick={() => void handleAddManualModel()}>
                  <Plus className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                </Button>
              </div>
            </div>

            <div className="space-y-1.5 max-h-[200px] overflow-y-auto">
              {registeredModels
                .filter((m) => m.providerId !== 'cloudflare-workers-ai')
                .map((m) => (
                  <div
                    key={m.id}
                    className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] py-1.5 px-2.5 rounded-[6px] bg-[var(--ws-fill)]"
                  >
                    <div className="min-w-0">
                      <span className="font-medium text-[var(--ws-ink)]">{m.displayName}</span>{' '}
                      <span className="text-[var(--ws-muted)]">({m.capabilities.join(', ')})</span>
                      {!m.priceKnown && (
                        <div className="text-[11.5px] text-amber-700 dark:text-amber-400">
                          {t(
                            'settingsModal.ai.models.priceUnknown',
                            'Price unknown — enter price in Spending before selecting'
                          )}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-[11.5px] text-[var(--ws-muted)]">
                        {m.verifiedForSelection
                          ? `${t('settingsModal.ai.models.verified', 'Verified')} (${m.verifiedCapabilities.join(', ')})`
                          : t('settingsModal.ai.models.unverified', 'Needs test')}
                      </span>
                      <Button
                        variant="secondary"
                        disabled={verifyingModelId === m.id || !m.priceKnown}
                        onClick={() => void handleVerifyModel(m)}
                      >
                        {verifyingModelId === m.id ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={UI_ICON_STROKE} />
                        ) : (
                          t('settingsModal.ai.models.verifyButton', 'Test model')
                        )}
                      </Button>
                    </div>
                  </div>
                ))}
            </div>
          </div>
        )}

        {/* Try it: Text & Image */}
        <div className="pt-3 border-t border-[var(--ws-line-soft)] space-y-3">
          <div className="text-[13px] font-semibold text-[var(--ws-ink)]">
            {t('settingsModal.ai.models.tryTitle', 'Try it')}
          </div>

          {/* Try text */}
          <div className="space-y-2">
            <div className="text-[12.5px] text-[var(--ws-muted)]">
              {t('settingsModal.ai.models.tryTextLabel', 'Try text')}
            </div>
            <div className="flex flex-wrap gap-2">
              <div className="flex-1 min-w-[200px]">
                <Input
                  placeholder={t(
                    'settingsModal.ai.models.tryTextPlaceholder',
                    'Type a short question to test the selected text model...'
                  )}
                  value={tryTextPrompt}
                  onChange={(e) => setTryTextPrompt(e.target.value)}
                />
              </div>
              <Button variant="secondary" disabled={!tryTextPrompt.trim() || tryTextBusy} onClick={() => void handleTryText()}>
                {tryTextBusy ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={UI_ICON_STROKE} />
                ) : (
                  <Play className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                )}
                <span>{t('settingsModal.ai.models.tryTextButton', 'Run text test')}</span>
              </Button>
            </div>
            {tryTextError && <p className="text-[12.5px] text-[var(--ws-danger)]">{tryTextError}</p>}
            {tryTextResult && (
              <div className="rounded-[8px] border border-[var(--ws-line-soft)] p-3 text-[13px] space-y-1.5">
                <p className="text-[var(--ws-ink)] whitespace-pre-wrap break-words">{tryTextResult.text}</p>
                {tryTextResult.truncated && (
                  <p className="text-[12px] text-amber-700 dark:text-amber-400">
                    {t(
                      'settingsModal.ai.models.truncatedNotice',
                      'Reply reached the maximum output length and may be cut short.'
                    )}
                  </p>
                )}
                <p className="text-[12px] text-[var(--ws-muted)]">
                  {t('settingsModal.ai.models.costAndTime', 'Estimated cost: ${{cost}} · Time: {{seconds}}s', {
                    cost: formatUsd(tryTextResult.estimatedCostUsd),
                    seconds: (tryTextResult.durationMs / 1000).toFixed(1),
                  })}
                </p>
              </div>
            )}
          </div>

          {/* Try image */}
          <div className="space-y-2">
            <div className="text-[12.5px] text-[var(--ws-muted)]">
              {t('settingsModal.ai.models.tryImageLabel', 'Try picture')}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
              <div className="sm:col-span-2">
                <Input
                  placeholder={t(
                    'settingsModal.ai.models.tryImagePlaceholder',
                    'Describe a picture to test quality and estimated cost...'
                  )}
                  value={tryImagePrompt}
                  onChange={(e) => setTryImagePrompt(e.target.value)}
                />
              </div>
              <Select
                aria-label={t('settingsModal.ai.models.aspectRatio', 'Frame ratio')}
                value={tryImageRatio}
                options={ASPECT_RATIO_OPTIONS}
                onValueChange={setTryImageRatio}
              />
              <Button
                variant="secondary"
                disabled={!tryImagePrompt.trim() || tryImageBusy}
                onClick={() => void handleTryImage()}
              >
                {tryImageBusy ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={UI_ICON_STROKE} />
                ) : (
                  <ImageIcon className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                )}
                <span>{t('settingsModal.ai.models.tryImageButton', 'Generate test picture')}</span>
              </Button>
            </div>
            {tryImageError && <p className="text-[12.5px] text-[var(--ws-danger)]">{tryImageError}</p>}
            {tryImageResult && (
              <div className="rounded-[8px] border border-[var(--ws-line-soft)] p-3 space-y-2">
                <img
                  src={tryImageResult.dataUrl}
                  alt="AI trial result"
                  className="max-w-full max-h-[300px] rounded-[6px] border border-[var(--ws-line-soft)] object-contain"
                />
                <p className="text-[12px] text-[var(--ws-muted)]">
                  {t('settingsModal.ai.models.costAndTime', 'Estimated cost: ${{cost}} · Time: {{seconds}}s', {
                    cost: formatUsd(tryImageResult.estimatedCostUsd),
                    seconds: (tryImageResult.durationMs / 1000).toFixed(1),
                  })}
                </p>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* =================================================================== */}
      {/* BLOCK 3: Spending and usage                                         */}
      {/* =================================================================== */}
      <section className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-bg)] p-4 max-[420px]:p-3 space-y-4">
        <div className="flex items-center gap-2">
          <Wallet className="w-4 h-4 text-[var(--ws-muted)] flex-none" strokeWidth={UI_ICON_STROKE} />
          <h3 className="text-[14px] font-semibold text-[var(--ws-ink)]">
            {t('settingsModal.ai.blocks.spending', 'Spending and usage')}
          </h3>
        </div>

        <p className="text-[12.5px] text-[var(--ws-muted)]">
          {t('settingsModal.ai.spending.disclaimer', "Estimate only; the provider's bill is what counts.")}
        </p>

        {/* Policy mode */}
        <SettingsRow
          title={t('settingsModal.ai.spending.policyTitle', 'Spending mode')}
          description={t(
            'settingsModal.ai.spending.policyDesc',
            'Existing setups stay on Free-first until you add a key, choose a limit (or No limit), and switch to your keys.'
          )}
          highlighted={highlightedRow === 'providerPolicy'}
          wide
          control={
            <Select
              aria-label={t('settingsModal.ai.spending.policyTitle', 'Spending mode')}
              disabled={savingPolicy}
              value={settings.providerPolicy}
              options={[
                { value: 'free_only', label: t('settingsModal.ai.policyFreeOnlyShort', 'Free-first') },
                { value: 'owner_keys', label: t('settingsModal.ai.policyOwnerKeys', 'Use my provider keys') },
              ]}
              onValueChange={(v) => void handlePolicyChange(v as 'free_only' | 'owner_keys')}
            />
          }
        />

        {/* Instance USD limits */}
        <div className="space-y-2 pt-1">
          <div className="text-[13px] font-medium text-[var(--ws-ink)]">
            {t('settingsModal.ai.spending.limitTitle', 'Instance spending limits (USD)')}
          </div>
          {instanceLimitMode === 'unconfigured' && (
            <p className="text-[12px] text-amber-700 dark:text-amber-400">
              {t(
                'settingsModal.ai.spending.limitChoiceHint',
                'Choose a daily or monthly cap, or explicitly select No limit before using your own keys.'
              )}
            </p>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <Input
              type="number"
              min={0}
              step="0.5"
              disabled={instNoLimit}
              placeholder={t('settingsModal.ai.spending.dailyLimit', 'Daily limit (USD)')}
              value={instNoLimit ? '' : instDailyUsd}
              onChange={(e) => setInstDailyUsd(e.target.value)}
            />
            <Input
              type="number"
              min={0}
              step="1"
              disabled={instNoLimit}
              placeholder={t('settingsModal.ai.spending.monthlyLimit', 'Monthly limit (USD)')}
              value={instNoLimit ? '' : instMonthlyUsd}
              onChange={(e) => setInstMonthlyUsd(e.target.value)}
            />
            <div className="flex items-center gap-2 flex-wrap">
              <label className="inline-flex items-center gap-1.5 text-[12.5px] text-[var(--ws-ink)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={instNoLimit}
                  onChange={(e) => setInstNoLimit(e.target.checked)}
                />
                <span>{t('settingsModal.ai.spending.noLimit', 'No limit')}</span>
              </label>
              <Button variant="primary" disabled={savingLimits} onClick={() => void handleSaveInstanceLimits()}>
                {t('settingsModal.ai.spending.saveLimit', 'Save limit')}
              </Button>
            </div>
          </div>
        </div>

        {/* Per-App USD limit */}
        <div className="space-y-2 pt-2 border-t border-[var(--ws-line-soft)]">
          <div className="text-[13px] font-medium text-[var(--ws-ink)]">
            {t('settingsModal.ai.spending.appLimitTitle', 'Per-App limit (USD)')}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
            <Input
              placeholder={t('settingsModal.ai.spending.appSlugPlaceholder', 'e.g. ai-video')}
              value={appLimitSlug}
              onChange={(e) => setAppLimitSlug(e.target.value)}
            />
            <Input
              type="number"
              min={0}
              step="0.5"
              placeholder={t('settingsModal.ai.spending.dailyLimit', 'Daily limit (USD)')}
              value={appDailyUsd}
              onChange={(e) => setAppDailyUsd(e.target.value)}
            />
            <Input
              type="number"
              min={0}
              step="1"
              placeholder={t('settingsModal.ai.spending.monthlyLimit', 'Monthly limit (USD)')}
              value={appMonthlyUsd}
              onChange={(e) => setAppMonthlyUsd(e.target.value)}
            />
            <Button variant="secondary" disabled={savingLimits || !appLimitSlug.trim()} onClick={() => void handleSaveAppLimit()}>
              {t('settingsModal.ai.spending.saveLimit', 'Save limit')}
            </Button>
          </div>
          {limits.filter((l) => l.scopeType === 'app').length > 0 && (
            <div className="flex flex-wrap gap-2">
              {limits
                .filter((l) => l.scopeType === 'app')
                .map((l) => (
                  <span
                    key={l.scopeId}
                    className="text-[12px] px-2 py-0.5 rounded-[6px] bg-[var(--ws-fill)] text-[var(--ws-ink)]"
                  >
                    {l.scopeId}: {l.dailyLimitUsd !== null ? `$${formatUsd(l.dailyLimitUsd)}/d` : t('settingsModal.ai.spending.noLimit', 'No limit')} ·{' '}
                    {l.monthlyLimitUsd !== null ? `$${formatUsd(l.monthlyLimitUsd)}/mo` : t('settingsModal.ai.spending.noLimit', 'No limit')}
                  </span>
                ))}
            </div>
          )}
        </div>

        {/* Usage summary */}
        {spending && (
          <div className="pt-2 border-t border-[var(--ws-line-soft)] space-y-2.5">
            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-[8px] bg-[var(--ws-fill)] p-2.5">
                <div className="text-[11.5px] text-[var(--ws-muted)]">
                  {t('settingsModal.ai.spending.todaySpend', 'Today (estimated)')}
                </div>
                <div className="text-[15px] font-semibold text-[var(--ws-ink)]">
                  ${formatUsd(spending.todayEstimatedUsd)}
                </div>
              </div>
              <div className="rounded-[8px] bg-[var(--ws-fill)] p-2.5">
                <div className="text-[11.5px] text-[var(--ws-muted)]">
                  {t('settingsModal.ai.spending.monthSpend', 'This month (estimated)')}
                </div>
                <div className="text-[15px] font-semibold text-[var(--ws-ink)]">
                  ${formatUsd(spending.monthEstimatedUsd)}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[12px]">
              <div className="rounded-[8px] border border-[var(--ws-line-soft)] p-2.5">
                <div className="font-medium text-[var(--ws-ink)] mb-1">
                  {t('settingsModal.ai.spending.byPurpose', 'By purpose')}
                </div>
                {spending.byPurpose.length === 0 ? (
                  <span className="text-[var(--ws-muted)]">—</span>
                ) : (
                  spending.byPurpose.map((r) => (
                    <div key={r.purpose} className="flex justify-between gap-2 text-[var(--ws-muted)]">
                      <span className="truncate">{r.purpose}</span>
                      <span>${formatUsd(r.estimatedUsd)} ({r.requests})</span>
                    </div>
                  ))
                )}
              </div>
              <div className="rounded-[8px] border border-[var(--ws-line-soft)] p-2.5">
                <div className="font-medium text-[var(--ws-ink)] mb-1">
                  {t('settingsModal.ai.spending.byApp', 'By App')}
                </div>
                {spending.byApp.length === 0 ? (
                  <span className="text-[var(--ws-muted)]">—</span>
                ) : (
                  spending.byApp.map((r) => (
                    <div key={r.appSlug} className="flex justify-between gap-2 text-[var(--ws-muted)]">
                      <span className="truncate">{r.appSlug}</span>
                      <span>${formatUsd(r.estimatedUsd)} ({r.requests})</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        {/* Editable model pricing */}
        {pricingRates.length > 0 && (
          <div className="pt-2 border-t border-[var(--ws-line-soft)] space-y-2">
            <div className="text-[13px] font-medium text-[var(--ws-ink)]">
              {t('settingsModal.ai.spending.pricingTitle', 'Model prices (editable estimates)')}
            </div>
            <div className="space-y-1.5 max-h-[180px] overflow-y-auto">
              {pricingRates
                .filter((r) => r.providerType !== 'cloudflare-workers-ai')
                .map((r) => {
                  const key = `${r.providerType}:${r.modelId}`;
                  const editing = editingPriceKey === key;
                  return (
                    <div
                      key={key}
                      className="rounded-[6px] border border-[var(--ws-line-soft)] p-2 text-[12px] space-y-1.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="font-medium text-[var(--ws-ink)]">{r.modelId}</span>
                          <span className="text-[var(--ws-muted)] ml-2">
                            In ${r.inputUsdPer1M}/1M · Out ${r.outputUsdPer1M}/1M
                            {r.imageUsdPerImage > 0 ? ` · Img $${r.imageUsdPerImage}` : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="text-[11px] text-[var(--ws-muted)]">{r.checkedDate}</span>
                          {r.sourceUrl.startsWith('https://') && (
                            <a
                              href={r.sourceUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="underline text-[var(--ws-muted)]"
                            >
                              {t('settingsModal.ai.spending.pricingSource', 'Source')}
                            </a>
                          )}
                          <Button
                            variant="secondary"
                            onClick={() => {
                              if (editing) {
                                setEditingPriceKey(null);
                              } else {
                                setEditingPriceKey(key);
                                setEditInPrice(String(r.inputUsdPer1M));
                                setEditOutPrice(String(r.outputUsdPer1M));
                                setEditImgPrice(String(r.imageUsdPerImage));
                              }
                            }}
                          >
                            {editing ? t('common.cancel', 'Cancel') : t('settingsModal.ai.spending.editPrice', 'Edit')}
                          </Button>
                        </div>
                      </div>
                      {editing && (
                        <div className="grid grid-cols-1 sm:grid-cols-4 gap-1.5 pt-1">
                          <Input
                            type="number"
                            step="0.01"
                            placeholder="Input $/1M"
                            value={editInPrice}
                            onChange={(e) => setEditInPrice(e.target.value)}
                          />
                          <Input
                            type="number"
                            step="0.01"
                            placeholder="Output $/1M"
                            value={editOutPrice}
                            onChange={(e) => setEditOutPrice(e.target.value)}
                          />
                          <Input
                            type="number"
                            step="0.001"
                            placeholder="Image $/img"
                            value={editImgPrice}
                            onChange={(e) => setEditImgPrice(e.target.value)}
                          />
                          <Button variant="primary" onClick={() => void handleSavePrice(r)}>
                            {t('settingsModal.ai.spending.savePrice', 'Save price')}
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })}
            </div>
          </div>
        )}

        {/* Free-first Cloudflare Workers AI fallback settings */}
        <div className="pt-2 border-t border-[var(--ws-line-soft)]">
          <SettingsRow
            title={t('workspace.settings.defaultModel', 'Default free model')}
            description={t('settingsModal.ai.defaultModelDesc', 'Applied to new conversations when using free-first Workers AI.')}
            highlighted={highlightedRow === 'defaultModel'}
            wide
            control={
              <Select
                aria-label={t('workspace.settings.defaultModel', 'Default model')}
                disabled={freeModelOptions.length === 0}
                value={defaultModel}
                options={freeModelOptions}
                onValueChange={(val) => {
                  setDefaultModel(val);
                  void saveSettings({
                    defaultModel: val,
                    dailyLocalNeuronCap: settings.dailyLocalNeuronCap,
                    maxOutputTokens: settings.maxOutputTokens,
                    providerPolicy: settings.providerPolicy,
                  });
                }}
              />
            }
          />
          <SettingsRow
            title={t('workspace.settings.dailyCap', 'Local daily Neuron cap')}
            description={t('settingsModal.ai.dailyCapDesc', 'Between 100 and 10,000 Neurons per UTC day.')}
            highlighted={highlightedRow === 'dailyCap'}
            wide
            control={
              <Input
                type="number"
                min={100}
                max={10000}
                aria-label={t('workspace.settings.dailyCap', 'Local daily Neuron cap')}
                value={dailyCap}
                error={errors.dailyCap}
                onChange={(e) => {
                  setDailyCap(e.target.value);
                  if (errors.dailyCap) setErrors((p) => ({ ...p, dailyCap: undefined }));
                }}
              />
            }
          />
          <SettingsRow
            title={t('workspace.settings.maxOutput', 'Max output tokens')}
            description={t('settingsModal.ai.maxOutDesc', 'Between 64 and 4,096 tokens per reply.')}
            highlighted={highlightedRow === 'maxOut'}
            wide
            control={
              <Input
                type="number"
                min={64}
                max={4096}
                aria-label={t('workspace.settings.maxOutput', 'Max output tokens')}
                value={maxOut}
                error={errors.maxOut}
                onChange={(e) => {
                  setMaxOut(e.target.value);
                  if (errors.maxOut) setErrors((p) => ({ ...p, maxOut: undefined }));
                }}
              />
            }
          />
        </div>
      </section>

      <SettingsUnsavedBar
        dirty={isDirty}
        saving={saving}
        onDiscard={() => {
          setDailyCap(String(settings.dailyLocalNeuronCap));
          setMaxOut(String(settings.maxOutputTokens));
          setErrors({});
        }}
        onSave={() => void handleSaveNumbers()}
      />
    </div>
  );
}
