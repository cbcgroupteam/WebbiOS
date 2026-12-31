import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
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
import { ApiHttpError } from '@webbios/sdk';
import { Button, Input, ModalConfirm, Select, UI_ICON_STROKE, useToast } from '@webbios/ui';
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

const ALL_RATIO_KEYS = ['9:16', '1:1', '16:9', '4:5'] as const;

const KNOWN_ERROR_CODES = new Set([
  'WRONG_KEY',
  'KEY_UNREADABLE',
  'NO_PERMISSION',
  'NO_CREDIT',
  'TOO_MANY_REQUESTS',
  'REFUSED_CONTENT',
  'MODEL_NOT_FOUND',
  'TIMEOUT',
  'LENGTH_LIMIT',
  'PROVIDER_DOWN',
  'SPEND_LIMIT_EXCEEDED',
  'BUDGET_EXCEEDED',
  'MODEL_REQUIRES_PAID_PLAN',
  'LIMIT_CHOICE_REQUIRED',
  'PRICE_UNKNOWN',
  'MISSING_PRICE_VALUE',
  'FREE_PRICE_CONFIRMATION_REQUIRED',
  'ASPECT_RATIO_UNSUPPORTED',
]);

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
  const err = new Error('TIMEOUT');
  (err as Error & { errorCode?: string }).errorCode = 'TIMEOUT';
  throw err;
}

function formatUsd(val: number): string {
  if (!Number.isFinite(val) || val === 0) return '0.00';
  if (val < 0.01) return val.toFixed(4);
  return val.toFixed(2);
}

function extractErrorCode(err: unknown): string | null {
  if (typeof err === 'string' && err.trim()) return err.trim();
  if (err instanceof ApiHttpError && err.errorCode) return err.errorCode;
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.normalizedErrorCode === 'string' && rec.normalizedErrorCode) return rec.normalizedErrorCode;
    if (typeof rec.errorCode === 'string' && rec.errorCode) return rec.errorCode;
    if (typeof rec.error_code === 'string' && rec.error_code) return rec.error_code;
  }
  return null;
}

export function AiSettingsSection({ onDirtyChange, highlightedRow }: AiSettingsSectionProps) {
  const { t, i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'en').toLowerCase().startsWith('vi');
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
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

  const translateAiError = useCallback(
    (errOrCode: unknown): string => {
      const code = extractErrorCode(errOrCode);
      if (code === 'TRUNCATED_EMPTY_OUTPUT') {
        return t('settingsModal.ai.errors.LENGTH_LIMIT', 'The answer reached the maximum length limit before finishing.');
      }
      if (code === 'RATE_LIMITED') {
        return t('settingsModal.ai.errors.TOO_MANY_REQUESTS', 'Too many requests were sent to the provider.');
      }
      if (code === 'FREE_QUOTA_EXHAUSTED') {
        return t('settingsModal.ai.errors.NO_CREDIT', 'Your provider account has no remaining credit or quota.');
      }
      if (code && KNOWN_ERROR_CODES.has(code)) {
        return t(`settingsModal.ai.errors.${code}`, t('settingsModal.ai.errors.GENERIC', 'Action could not be completed.'));
      }
      return t('settingsModal.ai.errors.GENERIC', 'Action could not be completed. Please try again.');
    },
    [t]
  );

  // Base Workers AI free-first controls
  const [defaultModel, setDefaultModel] = useState(settings?.defaultModel ?? models[0]?.id ?? '');
  const [dailyCap, setDailyCap] = useState(String(settings?.dailyLocalNeuronCap ?? 8500));
  const [maxOut, setMaxOut] = useState(String(settings?.maxOutputTokens ?? 1024));
  const [saving, setSaving] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [errors, setErrors] = useState<{ dailyCap?: string; maxOut?: string }>({});

  // Stage 1 state
  const [providers, setProviders] = useState<AiProviderView[]>([]);
  const [registeredModels, setRegisteredModels] = useState<AiRegisteredModelView[]>([]);
  const [purposes, setPurposes] = useState<AiPurposeAssignmentView[]>([]);
  const [pricingRates, setPricingRates] = useState<AiPricingRateView[]>([]);
  const [limits, setLimits] = useState<AiSpendLimitView[]>([]);
  const [instanceLimitMode, setInstanceLimitMode] = useState<'capped' | 'no_limit' | 'unconfigured'>('unconfigured');
  const [loadingStage1, setLoadingStage1] = useState(false);
  const [loadNotice, setLoadNotice] = useState<string | null>(null);
  const [auditNotice, setAuditNotice] = useState<string | null>(null);

  // Add/replace/delete provider state (API key kept strictly in memory, never browser storage)
  const [newProviderType, setNewProviderType] = useState('google-gemini');
  const [newProviderName, setNewProviderName] = useState('');
  const [newApiKey, setNewApiKey] = useState('');
  const [newIsFreeTier, setNewIsFreeTier] = useState(false);
  const [addingProvider, setAddingProvider] = useState(false);
  const [busyProviderId, setBusyProviderId] = useState<string | null>(null);
  const [replacingKeyId, setReplacingKeyId] = useState<string | null>(null);
  const [replacementKey, setReplacementKey] = useState('');
  const [confirmDeleteProvider, setConfirmDeleteProvider] = useState<AiProviderView | null>(null);

  // Manual model add & verify
  const [manualProviderId, setManualProviderId] = useState('');
  const [manualModelId, setManualModelId] = useState('');
  const [manualCap, setManualCap] = useState<'text' | 'image'>('text');
  const [verifyingModelId, setVerifyingModelId] = useState<string | null>(null);

  // Inline price entry (R2-3 & R2-5) — works both from model row AND pricing table
  const [editingPriceTarget, setEditingPriceTarget] = useState<{
    providerType: string;
    modelId: string;
    capabilities: Array<'text' | 'image'>;
    sourceUrl?: string;
  } | null>(null);
  const [editInPrice, setEditInPrice] = useState('');
  const [editOutPrice, setEditOutPrice] = useState('');
  const [editImgPrice, setEditImgPrice] = useState('');
  const [editConfirmFree, setEditConfirmFree] = useState(false);

  // Try it (R2-2: explicit model or purpose selection + model name in result + supported ratios only)
  const [tryTextSelection, setTryTextSelection] = useState('__purpose__:workspace_chat');
  const [tryTextPrompt, setTryTextPrompt] = useState('');
  const [tryTextBusy, setTryTextBusy] = useState(false);
  const [tryTextResult, setTryTextResult] = useState<{
    text: string;
    modelId?: string;
    estimatedCostUsd: number;
    durationMs: number;
    truncated?: boolean;
  } | null>(null);
  const [tryTextError, setTryTextError] = useState<string | null>(null);

  const [tryImageSelection, setTryImageSelection] = useState('__purpose__:video_image');
  const [tryImagePrompt, setTryImagePrompt] = useState('');
  const [tryImageRatio, setTryImageRatio] = useState('9:16');
  const [tryImageBusy, setTryImageBusy] = useState(false);
  const [tryImageResult, setTryImageResult] = useState<{
    dataUrl: string;
    modelId: string;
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

  const checkLastAudit = useCallback(() => {
    const last = aiWorkspaceService.lastAuditResult;
    if (last && last.core_sync_status && last.core_sync_status !== 'delivered') {
      setAuditNotice(
        t(
          'settingsModal.ai.notices.auditNotDelivered',
          'Change was saved, but the audit record could not be delivered to Core yet.'
        )
      );
    } else if (last && last.core_sync_status === 'delivered') {
      setAuditNotice(null);
    }
  }, [t]);

  const loadStage1Data = useCallback(async () => {
    if (!settings) return;
    setLoadingStage1(true);
    setLoadNotice(null);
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
      setLoadNotice(
        t(
          'settingsModal.ai.notices.loadPartialError',
          'Some AI settings blocks could not be loaded. Refresh to try again.'
        )
      );
    } finally {
      setLoadingStage1(false);
    }
  }, [settings, manualProviderId, t]);

  useEffect(() => {
    void loadStage1Data();
  }, [loadStage1Data]);

  // S4-6 #1: Scroll directly to the provider key block or model list when opened from the chat menu
  useEffect(() => {
    const focus = searchParams.get('focus');
    if (focus !== 'providers' && focus !== 'models') return;
    const el = document.getElementById(focus === 'providers' ? 'ai-settings-providers' : 'ai-settings-models');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [searchParams, providers.length]);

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

  // R2-2: Determine active image model capabilities so we only offer supported aspect ratios!
  const effectiveTrialImageModel = useMemo(() => {
    if (tryImageSelection.startsWith('__purpose__:')) {
      const purposeKey = tryImageSelection.slice('__purpose__:'.length);
      const assigned = purposes.find((p) => p.purpose === purposeKey);
      if (assigned?.mode === 'explicit' && assigned.primaryProviderId && assigned.primaryModelId) {
        return (
          registeredModels.find(
            (m) => m.providerId === assigned.primaryProviderId && m.modelId === assigned.primaryModelId
          ) ?? null
        );
      }
      return registeredModels.find((m) => m.providerId === 'cloudflare-workers-ai' && m.capabilities.includes('image')) ?? null;
    }
    const [provId, mdlId] = tryImageSelection.split('::');
    return registeredModels.find((m) => m.providerId === provId && m.modelId === mdlId) ?? null;
  }, [tryImageSelection, purposes, registeredModels]);

  const supportedImageRatioOptions = useMemo(() => {
    const onlySquare = effectiveTrialImageModel?.supportsAspectRatio === false;
    const keys = onlySquare ? (['1:1'] as const) : ALL_RATIO_KEYS;
    return keys.map((k) => ({
      value: k,
      label: t(`settingsModal.ai.ratios.${k}`, k),
    }));
  }, [effectiveTrialImageModel, t]);

  useEffect(() => {
    if (!supportedImageRatioOptions.some((o) => o.value === tryImageRatio)) {
      setTryImageRatio(supportedImageRatioOptions[0]?.value ?? '1:1');
    }
  }, [supportedImageRatioOptions, tryImageRatio]);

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
      showToast('error', translateAiError(err));
    } finally {
      setSaving(false);
    }
  };

  const handlePolicyChange = async (nextPolicy: 'free_only' | 'owner_keys') => {
    if (!settings) return;
    setSavingPolicy(true);
    try {
      await saveSettings({ providerPolicy: nextPolicy });
      checkLastAudit();
      showToast('success', t('workspace.settings.saved', 'AI settings saved'));
      await refreshWorkspace();
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', translateAiError(err));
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
      checkLastAudit();
      setNewApiKey('');
      setNewProviderName('');
      setNewIsFreeTier(false);
      setManualProviderId(created.id);
      showToast('success', t('settingsModal.ai.providers.saved', 'Provider key saved securely.'));
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', translateAiError(err));
    } finally {
      setAddingProvider(false);
    }
  };

  const handleTestProvider = async (providerId: string) => {
    setBusyProviderId(providerId);
    try {
      const res = await aiWorkspaceService.testProvider(providerId);
      checkLastAudit();
      if (res.ok) {
        showToast(
          'success',
          t('settingsModal.ai.providers.testOk', 'Connection verified ({{count}} models available).', {
            count: res.modelCount ?? 0,
          })
        );
      } else {
        showToast('error', translateAiError(res.normalizedErrorCode || res.errorCode));
      }
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', translateAiError(err));
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleReplaceKey = async (providerId: string) => {
    if (!replacementKey.trim()) return;
    setBusyProviderId(providerId);
    try {
      await aiWorkspaceService.updateProvider(providerId, { apiKey: replacementKey.trim() });
      checkLastAudit();
      setReplacementKey('');
      setReplacingKeyId(null);
      showToast('success', t('settingsModal.ai.providers.saved', 'Provider key saved securely.'));
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', translateAiError(err));
    } finally {
      setBusyProviderId(null);
    }
  };

  const handleConfirmDeleteProvider = async () => {
    if (!confirmDeleteProvider) return;
    const targetId = confirmDeleteProvider.id;
    setBusyProviderId(targetId);
    try {
      await aiWorkspaceService.deleteProvider(targetId);
      checkLastAudit();
      setConfirmDeleteProvider(null);
      showToast('success', t('settingsModal.ai.providers.deleted', 'Provider and encrypted key removed.'));
      await loadStage1Data();
      await refreshWorkspace();
    } catch (err: unknown) {
      showToast('error', translateAiError(err));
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
      showToast('error', translateAiError(err));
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
      checkLastAudit();
      setManualModelId('');
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', translateAiError(err));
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
        showToast('error', translateAiError(done.normalizedErrorCode || done.errorCode));
      }
      await loadStage1Data();
      await refreshWorkspace();
    } catch (err: unknown) {
      showToast('error', translateAiError(err));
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
      checkLastAudit();
      showToast('success', t('workspace.settings.saved', 'AI settings saved'));
      await loadStage1Data();
      await refreshWorkspace();
    } catch (err: unknown) {
      showToast('error', translateAiError(err));
    }
  };

  const openPriceEditor = (target: {
    providerType: string;
    modelId: string;
    capabilities: Array<'text' | 'image'>;
    existingRate?: AiPricingRateView;
  }) => {
    setEditingPriceTarget({
      providerType: target.providerType,
      modelId: target.modelId,
      capabilities: target.capabilities,
      sourceUrl: target.existingRate?.sourceUrl,
    });
    setEditInPrice(target.existingRate ? String(target.existingRate.inputUsdPer1M) : '');
    setEditOutPrice(target.existingRate ? String(target.existingRate.outputUsdPer1M) : '');
    setEditImgPrice(target.existingRate ? String(target.existingRate.imageUsdPerImage) : '');
    setEditConfirmFree(false);
  };

  const handleSavePriceTarget = async () => {
    if (!editingPriceTarget) return;
    const needsText = editingPriceTarget.capabilities.includes('text');
    const needsImage = editingPriceTarget.capabilities.includes('image');

    if (needsText && (!editInPrice.trim() || !editOutPrice.trim())) {
      showToast('error', translateAiError('MISSING_PRICE_VALUE'));
      return;
    }
    if (needsImage && !editImgPrice.trim()) {
      showToast('error', translateAiError('MISSING_PRICE_VALUE'));
      return;
    }

    const inNum = editInPrice.trim() ? Number(editInPrice) : undefined;
    const outNum = editOutPrice.trim() ? Number(editOutPrice) : undefined;
    const imgNum = editImgPrice.trim() ? Number(editImgPrice) : undefined;

    if (
      ((needsText && (inNum === 0 || outNum === 0)) || (needsImage && imgNum === 0)) &&
      !editConfirmFree
    ) {
      showToast('error', translateAiError('FREE_PRICE_CONFIRMATION_REQUIRED'));
      return;
    }

    try {
      await aiWorkspaceService.updatePricing({
        providerType: editingPriceTarget.providerType,
        modelId: editingPriceTarget.modelId,
        inputUsdPer1M: inNum,
        outputUsdPer1M: outNum,
        imageUsdPerImage: imgNum,
        confirmFree: editConfirmFree,
        capabilities: editingPriceTarget.capabilities,
        sourceUrl: editingPriceTarget.sourceUrl,
      });
      checkLastAudit();
      setEditingPriceTarget(null);
      showToast('success', t('workspace.settings.saved', 'AI settings saved'));
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', translateAiError(err));
    }
  };

  const handleTryText = async () => {
    if (!tryTextPrompt.trim()) return;
    setTryTextBusy(true);
    setTryTextError(null);
    setTryTextResult(null);
    try {
      const req: { prompt: string; purpose?: string; providerId?: string; modelId?: string } = {
        prompt: tryTextPrompt.trim(),
      };
      if (tryTextSelection.startsWith('__purpose__:')) {
        req.purpose = tryTextSelection.slice('__purpose__:'.length);
      } else {
        const [provId, mdlId] = tryTextSelection.split('::');
        req.providerId = provId;
        req.modelId = mdlId;
      }
      const started = await aiWorkspaceService.startTextTrial(req);
      const done = await pollUntilTerminal(() => aiWorkspaceService.getTextTrial(started.jobId));
      if (done.status === 'completed' && done.result) {
        setTryTextResult(done.result);
      } else {
        setTryTextError(translateAiError(done.normalizedErrorCode || done.errorCode));
      }
      await refreshWorkspace();
    } catch (err: unknown) {
      setTryTextError(translateAiError(err));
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
      const req: { prompt: string; aspectRatio: string; purpose?: string; providerId?: string; modelId?: string } = {
        prompt: tryImagePrompt.trim(),
        aspectRatio: tryImageRatio,
      };
      if (tryImageSelection.startsWith('__purpose__:')) {
        req.purpose = tryImageSelection.slice('__purpose__:'.length);
      } else {
        const [provId, mdlId] = tryImageSelection.split('::');
        req.providerId = provId;
        req.modelId = mdlId;
      }
      const started = await aiWorkspaceService.startImageTrial(req);
      const done = await pollUntilTerminal(() => aiWorkspaceService.getImageTrial(started.jobId));
      if (done.status === 'completed') {
        const dataUrl = await aiWorkspaceService.fetchTrialImageDataUrl(started.jobId, 0);
        setTryImageResult({
          dataUrl,
          modelId: done.modelId,
          estimatedCostUsd: Number(done.estimatedCostUsd ?? 0),
          durationMs: Number(done.durationMs ?? 0),
        });
      } else {
        setTryImageError(translateAiError(done.errorCode));
      }
      await refreshWorkspace();
    } catch (err: unknown) {
      setTryImageError(translateAiError(err));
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
      checkLastAudit();
      setInstNoLimit(useNoLimit);
      showToast('success', t('workspace.settings.saved', 'AI settings saved'));
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', translateAiError(err));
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
      checkLastAudit();
      showToast('success', t('workspace.settings.saved', 'AI settings saved'));
      await loadStage1Data();
    } catch (err: unknown) {
      showToast('error', translateAiError(err));
    } finally {
      setSavingLimits(false);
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

  // R2-3: List external models WITHOUT a price FIRST so the owner sees them immediately
  const sortedExternalModels = [...registeredModels]
    .filter((m) => m.providerId !== 'cloudflare-workers-ai')
    .sort((a, b) => Number(a.priceKnown) - Number(b.priceKnown));

  const verifiedTextModels = registeredModels.filter(
    (m) => m.verifiedForSelection && m.verifiedCapabilities.includes('text') && m.priceKnown
  );
  const verifiedImageModels = registeredModels.filter(
    (m) => m.verifiedForSelection && m.verifiedCapabilities.includes('image') && m.priceKnown
  );

  // Purposes using the provider currently pending deletion (R2-14)
  const affectedPurposesForDelete = confirmDeleteProvider
    ? purposes
        .filter(
          (p) =>
            p.primaryProviderId === confirmDeleteProvider.id || p.backupProviderId === confirmDeleteProvider.id
        )
        .map((p) => t(`settingsModal.ai.models.purposes.${p.purpose}`, p.purpose))
    : [];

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

      {/* R2-15: Surface load errors and undelivered Core audit warnings visibly */}
      {loadNotice && (
        <div className="rounded-[8px] border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[12.5px] text-amber-800 dark:text-amber-300 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 flex-none" strokeWidth={UI_ICON_STROKE} />
          <span>{loadNotice}</span>
        </div>
      )}
      {auditNotice && (
        <div className="rounded-[8px] border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-[12.5px] text-amber-800 dark:text-amber-300 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 flex-none" strokeWidth={UI_ICON_STROKE} />
          <span>{auditNotice}</span>
        </div>
      )}

      {/* =================================================================== */}
      {/* BLOCK 1: Providers and keys                                         */}
      {/* =================================================================== */}
      <section
        id="ai-settings-providers"
        className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-bg)] p-4 max-[420px]:p-3 space-y-4"
      >
        <div className="flex items-center gap-2">
          <KeyRound className="w-4 h-4 text-[var(--ws-muted)] flex-none" strokeWidth={UI_ICON_STROKE} />
          <h3 className="text-[14px] font-semibold text-[var(--ws-ink)]">
            {t('settingsModal.ai.blocks.providers', 'Providers and keys')}
          </h3>
        </div>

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
                    <span>
                      {p.capabilities
                        .map((cap) => t(`settingsModal.ai.capabilities.${cap}`, cap))
                        .join(' · ')}
                    </span>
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
                      onClick={() => setConfirmDeleteProvider(p)}
                      aria-label={t('settingsModal.ai.providers.deleteButton', 'Delete')}
                    >
                      <Trash2 className="w-3.5 h-3.5 text-[var(--ws-danger)]" strokeWidth={UI_ICON_STROKE} />
                    </Button>
                  </div>
                )}
              </div>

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
      <section
        id="ai-settings-models"
        className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-bg)] p-4 max-[420px]:p-3 space-y-4"
      >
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
                  {purp.primaryStatus !== 'ok' && (
                    <span className="inline-flex items-center gap-1 text-[12px] text-[var(--ws-danger)]">
                      <AlertTriangle className="w-3.5 h-3.5 flex-none" strokeWidth={UI_ICON_STROKE} />
                      {purp.primaryStatus === 'key_unreadable'
                        ? t('settingsModal.ai.errors.KEY_UNREADABLE', 'Please enter the key again.')
                        : t('settingsModal.ai.errors.MODEL_NOT_FOUND', 'This model is no longer available.')}
                    </span>
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <div className="text-[11.5px] text-[var(--ws-muted)] mb-1">
                      {t('settingsModal.ai.models.primaryModel', 'Primary model')}
                    </div>
                    <Select
                      aria-label={purposeLabel}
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
                        aria-label={t('settingsModal.ai.models.backupModel', 'Backup model (optional)')}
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

        {/* Registered external models list (unpriced FIRST with inline "Enter price", R2-3) + manual add */}
        {externalProviders.length > 0 && (
          <div className="pt-2 border-t border-[var(--ws-line-soft)] space-y-2.5">
            <div className="text-[13px] font-medium text-[var(--ws-ink)]">
              {t('settingsModal.ai.models.manualTitle', 'Add model by ID')}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
              <Select
                aria-label={t('settingsModal.ai.providers.providerType', 'Provider')}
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
                  aria-label={t('settingsModal.ai.capabilities.text', 'Text')}
                  value={manualCap}
                  options={[
                    { value: 'text', label: t('settingsModal.ai.capabilities.text', 'Text') },
                    { value: 'image', label: t('settingsModal.ai.capabilities.image', 'Picture') },
                  ]}
                  onValueChange={(v) => setManualCap(v as 'text' | 'image')}
                />
                <Button variant="secondary" disabled={!manualModelId.trim()} onClick={() => void handleAddManualModel()}>
                  <Plus className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
                </Button>
              </div>
            </div>

            <div className="space-y-1.5 max-h-[240px] overflow-y-auto">
              {sortedExternalModels.map((m) => {
                const isEditingThis =
                  editingPriceTarget?.providerType === m.providerType && editingPriceTarget?.modelId === m.modelId;
                return (
                  <div key={m.id} className="rounded-[6px] bg-[var(--ws-fill)] p-2.5 space-y-2 text-[12.5px]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <span className="font-medium text-[var(--ws-ink)]">{m.displayName}</span>{' '}
                        <span className="text-[var(--ws-muted)]">
                          ({m.capabilities.map((c) => t(`settingsModal.ai.capabilities.${c}`, c)).join(', ')})
                        </span>
                        {!m.priceKnown && (
                          <div className="text-[11.5px] text-amber-700 dark:text-amber-400">
                            {t(
                              'settingsModal.ai.models.priceUnknown',
                              'Price unknown — enter price before selecting'
                            )}
                          </div>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {!m.priceKnown && (
                          <Button
                            variant="secondary"
                            onClick={() =>
                              openPriceEditor({
                                providerType: m.providerType,
                                modelId: m.modelId,
                                capabilities: m.capabilities,
                              })
                            }
                          >
                            {t('settingsModal.ai.spending.enterPrice', 'Enter price')}
                          </Button>
                        )}
                        <span className="text-[11.5px] text-[var(--ws-muted)]">
                          {m.verifiedForSelection
                            ? `${t('settingsModal.ai.models.verified', 'Verified')} (${m.verifiedCapabilities
                                .map((c) => t(`settingsModal.ai.capabilities.${c}`, c))
                                .join(', ')})`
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

                    {isEditingThis && (
                      <div className="pt-2 border-t border-[var(--ws-line-soft)] space-y-2">
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                          {m.capabilities.includes('text') && (
                            <>
                              <label className="block space-y-1">
                                <span className="block text-[11px] font-medium text-[var(--ws-muted)]">
                                  {t('settingsModal.ai.spending.inputLabel', 'Input ($ / 1M tokens)')}
                                </span>
                                <Input
                                  type="number"
                                  step="0.01"
                                  min={0}
                                  className="bg-[var(--ws-bg)] border border-[var(--ws-line)]"
                                  placeholder={t('settingsModal.ai.spending.inputPer1M', 'Input USD / 1M tokens')}
                                  value={editInPrice}
                                  onChange={(e) => setEditInPrice(e.target.value)}
                                />
                              </label>
                              <label className="block space-y-1">
                                <span className="block text-[11px] font-medium text-[var(--ws-muted)]">
                                  {t('settingsModal.ai.spending.outputLabel', 'Output ($ / 1M tokens)')}
                                </span>
                                <Input
                                  type="number"
                                  step="0.01"
                                  min={0}
                                  className="bg-[var(--ws-bg)] border border-[var(--ws-line)]"
                                  placeholder={t('settingsModal.ai.spending.outputPer1M', 'Output USD / 1M tokens')}
                                  value={editOutPrice}
                                  onChange={(e) => setEditOutPrice(e.target.value)}
                                />
                              </label>
                            </>
                          )}
                          {m.capabilities.includes('image') && (
                            <label className="block space-y-1">
                              <span className="block text-[11px] font-medium text-[var(--ws-muted)]">
                                {t('settingsModal.ai.spending.imageLabel', 'Per picture ($)')}
                              </span>
                              <Input
                                type="number"
                                step="0.001"
                                min={0}
                                className="bg-[var(--ws-bg)] border border-[var(--ws-line)]"
                                placeholder={t('settingsModal.ai.spending.imagePerImg', 'Image USD / picture')}
                                value={editImgPrice}
                                onChange={(e) => setEditImgPrice(e.target.value)}
                              />
                            </label>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label className="inline-flex items-center gap-1.5 text-[12px] text-[var(--ws-muted)] cursor-pointer">
                            <input
                              type="checkbox"
                              checked={editConfirmFree}
                              onChange={(e) => setEditConfirmFree(e.target.checked)}
                            />
                            <span>{t('settingsModal.ai.spending.confirmFree', 'Confirm this model is free ($0)')}</span>
                          </label>
                          <div className="flex items-center gap-1.5">
                            <Button variant="secondary" onClick={() => setEditingPriceTarget(null)}>
                              {t('common.cancel', 'Cancel')}
                            </Button>
                            <Button variant="primary" onClick={() => void handleSavePriceTarget()}>
                              {t('settingsModal.ai.spending.savePrice', 'Save price')}
                            </Button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Try it: Text & Picture (R2-2) */}
        <div className="pt-3 border-t border-[var(--ws-line-soft)] space-y-3">
          <div className="text-[13px] font-semibold text-[var(--ws-ink)]">
            {t('settingsModal.ai.models.tryTitle', 'Try it')}
          </div>

          {/* Try text */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12.5px] text-[var(--ws-muted)]">
                {t('settingsModal.ai.models.tryTextLabel', 'Try text')}
              </span>
              <div className="w-[240px] max-[420px]:w-full">
                <Select
                  aria-label={t('settingsModal.ai.trial.modelLabel', 'Model to test')}
                  value={tryTextSelection}
                  options={[
                    {
                      value: '__purpose__:workspace_chat',
                      label: t('settingsModal.ai.trial.usingPurpose', 'Assigned model ({{purpose}})', {
                        purpose: t('settingsModal.ai.models.purposes.workspace_chat', 'Workspace chat'),
                      }),
                    },
                    {
                      value: '__purpose__:video_script',
                      label: t('settingsModal.ai.trial.usingPurpose', 'Assigned model ({{purpose}})', {
                        purpose: t('settingsModal.ai.models.purposes.video_script', 'AI Video script'),
                      }),
                    },
                    ...verifiedTextModels.map((m) => ({
                      value: `${m.providerId}::${m.modelId}`,
                      label: m.displayName,
                      description: m.modelId,
                    })),
                  ]}
                  onValueChange={setTryTextSelection}
                />
              </div>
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
                {tryTextResult.modelId && (
                  <div className="text-[11.5px] font-medium text-[var(--ws-muted)]">
                    {t('settingsModal.ai.trial.answeredBy', 'Model: {{model}}', { model: tryTextResult.modelId })}
                  </div>
                )}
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

          {/* Try picture */}
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12.5px] text-[var(--ws-muted)]">
                {t('settingsModal.ai.models.tryImageLabel', 'Try picture')}
              </span>
              <div className="w-[240px] max-[420px]:w-full">
                <Select
                  aria-label={t('settingsModal.ai.trial.modelLabel', 'Model to test')}
                  value={tryImageSelection}
                  options={[
                    {
                      value: '__purpose__:video_image',
                      label: t('settingsModal.ai.trial.usingPurpose', 'Assigned model ({{purpose}})', {
                        purpose: t('settingsModal.ai.models.purposes.video_image', 'AI Video pictures'),
                      }),
                    },
                    ...verifiedImageModels.map((m) => ({
                      value: `${m.providerId}::${m.modelId}`,
                      label: m.displayName,
                      description: m.modelId,
                    })),
                  ]}
                  onValueChange={setTryImageSelection}
                />
              </div>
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
                options={supportedImageRatioOptions}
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
                <div className="text-[11.5px] font-medium text-[var(--ws-muted)]">
                  {t('settingsModal.ai.trial.answeredBy', 'Model: {{model}}', { model: tryImageResult.modelId })}
                </div>
                <img
                  src={tryImageResult.dataUrl}
                  alt={t('settingsModal.ai.models.tryImageLabel', 'Try picture')}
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
                      <span className="truncate">
                        {t(`settingsModal.ai.purposeLabels.${r.purpose}`, r.purpose)}
                      </span>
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
            <div className="space-y-1.5 max-h-[200px] overflow-y-auto">
              {pricingRates
                .filter((r) => r.providerType !== 'cloudflare-workers-ai')
                .map((r) => {
                  const key = `${r.providerType}:${r.modelId}`;
                  const isEditing =
                    editingPriceTarget?.providerType === r.providerType &&
                    editingPriceTarget?.modelId === r.modelId;
                  const inferredCaps: Array<'text' | 'image'> =
                    r.imageUsdPerImage > 0 || /image|imagen/i.test(r.modelId) ? ['text', 'image'] : ['text'];
                  return (
                    <div
                      key={key}
                      className="rounded-[6px] border border-[var(--ws-line-soft)] p-2 text-[12px] space-y-1.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="font-medium text-[var(--ws-ink)]">{r.modelId}</span>
                          <span className="text-[var(--ws-muted)] ml-2">
                            {t('settingsModal.ai.spending.priceSummaryInputOutput', 'Input ${{input}} / Output ${{output}} per 1M', {
                              input: r.inputUsdPer1M,
                              output: r.outputUsdPer1M,
                            })}
                            {r.imageUsdPerImage > 0
                              ? ` · ${t('settingsModal.ai.spending.pricePerImageShort', '${{image}} / picture', {
                                  image: r.imageUsdPerImage,
                                })}`
                              : ''}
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
                              if (isEditing) {
                                setEditingPriceTarget(null);
                              } else {
                                openPriceEditor({
                                  providerType: r.providerType,
                                  modelId: r.modelId,
                                  capabilities: inferredCaps,
                                  existingRate: r,
                                });
                              }
                            }}
                          >
                            {isEditing
                              ? t('common.cancel', 'Cancel')
                              : t('settingsModal.ai.spending.editPrice', 'Edit')}
                          </Button>
                        </div>
                      </div>
                      {isEditing && (
                        <div className="space-y-2 pt-1.5">
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                            <label className="block space-y-1">
                              <span className="block text-[11px] font-medium text-[var(--ws-muted)]">
                                {t('settingsModal.ai.spending.inputLabel', 'Input ($ / 1M tokens)')}
                              </span>
                              <Input
                                type="number"
                                step="0.01"
                                min={0}
                                className="bg-[var(--ws-bg)] border border-[var(--ws-line)]"
                                placeholder={t('settingsModal.ai.spending.inputPer1M', 'Input USD / 1M tokens')}
                                value={editInPrice}
                                onChange={(e) => setEditInPrice(e.target.value)}
                              />
                            </label>
                            <label className="block space-y-1">
                              <span className="block text-[11px] font-medium text-[var(--ws-muted)]">
                                {t('settingsModal.ai.spending.outputLabel', 'Output ($ / 1M tokens)')}
                              </span>
                              <Input
                                type="number"
                                step="0.01"
                                min={0}
                                className="bg-[var(--ws-bg)] border border-[var(--ws-line)]"
                                placeholder={t('settingsModal.ai.spending.outputPer1M', 'Output USD / 1M tokens')}
                                value={editOutPrice}
                                onChange={(e) => setEditOutPrice(e.target.value)}
                              />
                            </label>
                            {inferredCaps.includes('image') && (
                              <label className="block space-y-1">
                                <span className="block text-[11px] font-medium text-[var(--ws-muted)]">
                                  {t('settingsModal.ai.spending.imageLabel', 'Per picture ($)')}
                                </span>
                                <Input
                                  type="number"
                                  step="0.001"
                                  min={0}
                                  className="bg-[var(--ws-bg)] border border-[var(--ws-line)]"
                                  placeholder={t('settingsModal.ai.spending.imagePerImg', 'Image USD / picture')}
                                  value={editImgPrice}
                                  onChange={(e) => setEditImgPrice(e.target.value)}
                                />
                              </label>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <label className="inline-flex items-center gap-1.5 text-[12px] text-[var(--ws-muted)] cursor-pointer">
                              <input
                                type="checkbox"
                                checked={editConfirmFree}
                                onChange={(e) => setEditConfirmFree(e.target.checked)}
                              />
                              <span>{t('settingsModal.ai.spending.confirmFree', 'Confirm this model is free ($0)')}</span>
                            </label>
                            <Button variant="primary" onClick={() => void handleSavePriceTarget()}>
                              {t('settingsModal.ai.spending.savePrice', 'Save price')}
                            </Button>
                          </div>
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

      {/* R2-14: Shared confirmation dialog naming affected purposes before deleting a provider */}
      <ModalConfirm
        isOpen={Boolean(confirmDeleteProvider)}
        onClose={() => setConfirmDeleteProvider(null)}
        onConfirm={() => void handleConfirmDeleteProvider()}
        variant="danger"
        loading={Boolean(confirmDeleteProvider && busyProviderId === confirmDeleteProvider.id)}
        title={t('settingsModal.ai.deleteProvider.title', 'Delete provider')}
        description={
          <div className="space-y-2">
            <p>
              {t(
                'settingsModal.ai.deleteProvider.description',
                'Delete "{{name}}" and permanently remove its encrypted API key?',
                { name: confirmDeleteProvider?.displayName ?? '' }
              )}
            </p>
            {affectedPurposesForDelete.length > 0 && (
              <p className="text-[var(--ws-danger)] font-medium">
                {t(
                  'settingsModal.ai.deleteProvider.usedBy',
                  'Currently used by: {{purposes}}. Those tasks will stop working until you choose another model.',
                  { purposes: affectedPurposesForDelete.join(', ') }
                )}
              </p>
            )}
          </div>
        }
        confirmText={t('settingsModal.ai.deleteProvider.confirm', 'Delete provider')}
        cancelText={t('common.cancel', 'Cancel')}
      />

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
