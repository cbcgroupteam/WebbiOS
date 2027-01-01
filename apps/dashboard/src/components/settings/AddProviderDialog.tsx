import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { Button, Checkbox, Input, Modal, UI_ICON_STROKE } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import {
  aiWorkspaceService,
  type AiDiscoveredModelView,
  type AiProviderCatalogEntry,
  type AiProviderView,
} from '../../services/aiWorkspaceService';
import { translateAiError } from '../../utils/aiErrorMessages';
import { AiModelChecklist, type SelectedModelDraft } from './AiModelChecklist';
import {
  extractAiErrorCode,
  getProviderKeyErrorText,
  pollAsyncJobUntilDone,
  precheckApiKey,
} from './aiSettingsUtils';

interface AddProviderDialogProps {
  isOpen: boolean;
  onClose: () => void;
  catalog: AiProviderCatalogEntry[];
  existingProviders: AiProviderView[];
  onOpenExistingProvider: (provider: AiProviderView) => void;
  instanceLimitMode: 'capped' | 'no_limit' | 'unconfigured';
  generalTextIsFree: boolean;
  onCompleted: () => Promise<void> | void;
  isVi: boolean;
}

const MASKED_INPUT_STYLE: CSSProperties = {
  WebkitTextSecurity: 'disc',
} as CSSProperties;

export function AddProviderDialog({
  isOpen,
  onClose,
  catalog,
  existingProviders,
  onOpenExistingProvider,
  instanceLimitMode,
  generalTextIsFree,
  onCompleted,
  isVi,
}: AddProviderDialogProps) {
  const { t } = useTranslation();

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [chosen, setChosen] = useState<AiProviderCatalogEntry | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [checkingKey, setCheckingKey] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);

  // Step 3 state
  const [createdProvider, setCreatedProvider] = useState<AiProviderView | null>(null);
  const [discovered, setDiscovered] = useState<AiDiscoveredModelView[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [selectedMap, setSelectedMap] = useState<Map<string, SelectedModelDraft>>(new Map());
  const [dailyLimit, setDailyLimit] = useState('2');
  const [monthlyLimit, setMonthlyLimit] = useState('10');
  const [setAsGeneralText, setSetAsGeneralText] = useState(true);
  const [finishing, setFinishing] = useState(false);
  const [checkingModelId, setCheckingModelId] = useState<string | null>(null);
  const [modelErrors, setModelErrors] = useState<Record<string, string>>({});
  const [step3Notice, setStep3Notice] = useState<string | null>(null);

  const resetAll = () => {
    setStep(1);
    setChosen(null);
    setApiKey('');
    setCheckingKey(false);
    setKeyError(null);
    setCreatedProvider(null);
    setDiscovered([]);
    setLoadingModels(false);
    setSelectedMap(new Map());
    setDailyLimit('2');
    setMonthlyLimit('10');
    setSetAsGeneralText(true);
    setFinishing(false);
    setCheckingModelId(null);
    setModelErrors({});
    setStep3Notice(null);
  };

  useEffect(() => {
    if (!isOpen) {
      // Clear API key from memory immediately on close
      resetAll();
    }
  }, [isOpen]);

  const handleClose = () => {
    if (finishing || checkingKey) return;
    const hadCreatedProvider = Boolean(createdProvider);
    setApiKey('');
    onClose();
    if (hadCreatedProvider) {
      void onCompleted();
    }
  };

  const precheck = useMemo(() => {
    if (!chosen) return { status: 'empty' as const };
    return precheckApiKey(apiKey, chosen, catalog, isVi);
  }, [apiKey, chosen, catalog, isVi]);

  const firstSelectedTextModel = useMemo(() => {
    for (const draft of selectedMap.values()) {
      if (draft.capabilities.includes('text') && !draft.capabilities.includes('image')) {
        return draft;
      }
    }
    return null;
  }, [selectedMap]);

  const handleVerifyAndContinue = async () => {
    if (!chosen || checkingKey) return;
    const cleanKey = apiKey.trim();
    if (!cleanKey) return;

    setCheckingKey(true);
    setKeyError(null);
    try {
      const created = await aiWorkspaceService.createProvider({
        providerType: chosen.type,
        displayName: chosen.name,
        apiKey: cleanKey,
      });
      // Clear key from memory immediately once accepted
      setApiKey('');
      setCreatedProvider(created);
      setStep(3);

      // Load models for Step 3
      setLoadingModels(true);
      try {
        const list = await aiWorkspaceService.discoverProviderModels(created.id);
        setDiscovered(list);
        const initial = new Map<string, SelectedModelDraft>();
        for (const m of list) {
          if (m.defaultSelected && m.priceKnown) {
            initial.set(m.modelId, {
              modelId: m.modelId,
              displayName: m.displayName,
              capabilities: [...m.capabilities],
              source: 'discovered',
              priceKnown: true,
              pricingModel: m.pricingModel,
              inputUsdPer1M: m.inputUsdPer1M,
              outputUsdPer1M: m.outputUsdPer1M,
              imageUsdPerImage: m.imageUsdPerImage,
              isCustomPrice: m.priceIsCustom,
              pricingCheckedDate: m.priceCheckedDate,
            });
          }
        }
        // Fallback: if no defaultSelected model matched in live list, pre-tick first 1 priced model
        if (initial.size === 0) {
          const firstPriced = list.find((m) => m.priceKnown);
          if (firstPriced) {
            initial.set(firstPriced.modelId, {
              modelId: firstPriced.modelId,
              displayName: firstPriced.displayName,
              capabilities: [...firstPriced.capabilities],
              source: 'discovered',
              priceKnown: true,
              pricingModel: firstPriced.pricingModel,
              inputUsdPer1M: firstPriced.inputUsdPer1M,
              outputUsdPer1M: firstPriced.outputUsdPer1M,
              imageUsdPerImage: firstPriced.imageUsdPerImage,
              isCustomPrice: firstPriced.priceIsCustom,
              pricingCheckedDate: firstPriced.priceCheckedDate,
            });
          }
        }
        setSelectedMap(initial);
      } catch (err) {
        setStep3Notice(translateAiError(t, extractAiErrorCode(err)));
      } finally {
        setLoadingModels(false);
      }
    } catch (err) {
      setKeyError(getProviderKeyErrorText(extractAiErrorCode(err), chosen.name, isVi));
    } finally {
      setCheckingKey(false);
    }
  };

  const handleFinish = async () => {
    if (!createdProvider || finishing) return;
    if (selectedMap.size === 0) {
      setStep3Notice(isVi ? 'Chọn ít nhất một mô hình.' : 'Select at least one model.');
      return;
    }

    setFinishing(true);
    setStep3Notice(null);
    const nextErrors: Record<string, string> = {};
    let limitSaved = false;

    try {
      // 1. Save spending limit first (if unconfigured)
      if (instanceLimitMode === 'unconfigured') {
        const dNum = dailyLimit.trim() ? Number(dailyLimit.replace(',', '.')) : null;
        const mNum = monthlyLimit.trim() ? Number(monthlyLimit.replace(',', '.')) : null;
        if (
          (dNum !== null && (!Number.isFinite(dNum) || dNum < 0)) ||
          (mNum !== null && (!Number.isFinite(mNum) || mNum < 0)) ||
          (dNum === null && mNum === null)
        ) {
          setStep3Notice(isVi ? 'Nhập hạn mức chi tiêu hợp lệ.' : 'Enter a valid spending limit.');
          setFinishing(false);
          return;
        }
        await aiWorkspaceService.updateLimit({
          scopeType: 'instance',
          scopeId: '*',
          dailyLimitUsd: dNum,
          monthlyLimitUsd: mNum,
        });
        limitSaved = true;
      }

      // 2. Save ticked models in one batch
      const payload = Array.from(selectedMap.values()).map((d) => ({
        modelId: d.modelId,
        displayName: d.displayName,
        capabilities: d.capabilities,
        source: d.source,
        ...(d.inputUsdPer1M !== undefined ? { inputUsdPer1M: d.inputUsdPer1M } : {}),
        ...(d.outputUsdPer1M !== undefined ? { outputUsdPer1M: d.outputUsdPer1M } : {}),
        ...(d.imageUsdPerImage !== undefined ? { imageUsdPerImage: d.imageUsdPerImage } : {}),
        ...(d.isCustomPrice ? { isCustomPrice: true } : {}),
        ...(d.pricingCheckedDate ? { pricingCheckedDate: d.pricingCheckedDate } : {}),
      }));
      const savedRes = await aiWorkspaceService.saveSelectedModels(createdProvider.id, payload);

      // 3. Call each new/unverified model once; failing model does NOT block others
      const verifiedModelIds = new Set<string>();
      for (const m of savedRes.models) {
        if (m.verifiedForSelection) {
          verifiedModelIds.add(m.modelId);
          continue;
        }
        setCheckingModelId(m.modelId);
        try {
          const started = await aiWorkspaceService.startModelCheck(createdProvider.id, m.id);
          const done = await pollAsyncJobUntilDone(() => aiWorkspaceService.getAsyncJob(started.jobId));
          if (done.status === 'completed') {
            verifiedModelIds.add(m.modelId);
          } else {
            nextErrors[m.modelId] = translateAiError(t, done.normalizedErrorCode || done.errorCode, done.errorMessage ?? undefined);
          }
        } catch (err) {
          nextErrors[m.modelId] = translateAiError(t, extractAiErrorCode(err));
        }
      }
      setCheckingModelId(null);
      setModelErrors(nextErrors);

      // 4. Set general text choice if checked and verified
      let generalChoiceFailed = false;
      if (generalTextIsFree && setAsGeneralText && firstSelectedTextModel) {
        if (verifiedModelIds.has(firstSelectedTextModel.modelId)) {
          try {
            await aiWorkspaceService.updatePurpose('workspace_chat', {
              mode: 'explicit',
              primaryProviderId: createdProvider.id,
              primaryModelId: firstSelectedTextModel.modelId,
              capability: 'text',
            });
          } catch (err) {
            generalChoiceFailed = true;
            setStep3Notice(translateAiError(t, extractAiErrorCode(err)));
          }
        } else {
          generalChoiceFailed = true;
        }
      }

      const failedCount = Object.keys(nextErrors).length;
      if (failedCount === 0 && !generalChoiceFailed) {
        await onCompleted();
        onClose();
        return;
      }

      // Stay open and clearly report what was saved vs what failed
      const savedParts: string[] = [];
      if (limitSaved) savedParts.push(isVi ? 'hạn mức chi tiêu' : 'spending limit');
      if (verifiedModelIds.size > 0) {
        savedParts.push(
          isVi ? `${verifiedModelIds.size} mô hình dùng được` : `${verifiedModelIds.size} working model(s)`
        );
      }
      setStep3Notice(
        isVi
          ? `Đã lưu khóa${savedParts.length ? ` và ${savedParts.join(', ')}` : ''}. ${failedCount} mô hình chưa chạy được — bỏ chọn hoặc thử lại.`
          : `Saved key${savedParts.length ? ` and ${savedParts.join(', ')}` : ''}. ${failedCount} model(s) failed — untick or try again.`
      );
      await onCompleted();
    } catch (err) {
      setStep3Notice(translateAiError(t, extractAiErrorCode(err)));
    } finally {
      setCheckingModelId(null);
      setFinishing(false);
    }
  };

  const title =
    step === 1
      ? isVi
        ? 'Thêm nhà cung cấp'
        : 'Add provider'
      : step === 2 && chosen
        ? chosen.name
        : isVi
          ? 'Chọn mô hình'
          : 'Choose models';

  return (
    <Modal
      isOpen={isOpen}
      onClose={handleClose}
      title={title}
      maxWidth={step === 1 || step === 3 ? 'lg' : 'md'}
      footer={
        step === 2 && chosen ? (
          <div className="flex items-center justify-between gap-2 w-full">
            <Button variant="secondary" disabled={checkingKey} onClick={() => { setStep(1); setApiKey(''); setKeyError(null); }}>
              {isVi ? 'Quay lại' : 'Back'}
            </Button>
            <div className="flex items-center gap-2">
              {(precheck.status === 'unknown_prefix' || precheck.status === 'other_provider') && (
                <Button variant="secondary" disabled={checkingKey} onClick={handleVerifyAndContinue}>
                  {isVi ? 'Vẫn kiểm tra khóa này' : 'Check this key anyway'}
                </Button>
              )}
              <Button
                variant="primary"
                disabled={checkingKey || precheck.status !== 'ok'}
                onClick={handleVerifyAndContinue}
              >
                {checkingKey ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={UI_ICON_STROKE} />
                    <span>{isVi ? 'Đang kiểm tra…' : 'Checking…'}</span>
                  </>
                ) : (
                  <span>{isVi ? 'Kiểm tra và tiếp tục' : 'Check and continue'}</span>
                )}
              </Button>
            </div>
          </div>
        ) : step === 3 ? (
          <div className="flex items-center justify-end gap-2">
            <Button variant="secondary" disabled={finishing} onClick={handleClose}>
              {isVi ? 'Đóng' : 'Close'}
            </Button>
            <Button variant="primary" disabled={finishing || loadingModels || selectedMap.size === 0} onClick={handleFinish}>
              {finishing ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={UI_ICON_STROKE} />
                  <span>{isVi ? 'Đang lưu…' : 'Saving…'}</span>
                </>
              ) : (
                <span>{isVi ? 'Xong' : 'Done'}</span>
              )}
            </Button>
          </div>
        ) : undefined
      }
    >
      {step === 1 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {catalog.map((entry) => {
            const existing = existingProviders.find((p) => !p.builtIn && p.providerType === entry.type);
            return (
              <button
                key={entry.type}
                type="button"
                onClick={() => {
                  if (existing) {
                    onClose();
                    onOpenExistingProvider(existing);
                  } else {
                    setChosen(entry);
                    setApiKey('');
                    setKeyError(null);
                    setStep(2);
                  }
                }}
                className="text-left rounded-[12px] border border-[var(--ws-line-soft)] hover:border-[var(--ws-brand)] hover:bg-[var(--ws-fill)] transition-colors p-3.5 flex flex-col gap-1"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[14px] font-semibold text-[var(--ws-ink)]">{entry.name}</span>
                  {existing && (
                    <span className="text-[12px] font-medium px-2 py-0.5 rounded-full bg-[var(--ws-fill)] text-[var(--ws-muted)]">
                      {isVi ? 'Đã thêm' : 'Added'}
                    </span>
                  )}
                </div>
                <span className="text-[12.5px] font-medium text-[var(--ws-brand)]">
                  {isVi ? entry.cardLine1Vi : entry.cardLine1En}
                </span>
                <span className="text-[12.5px] text-[var(--ws-muted)] leading-snug">
                  {isVi ? entry.cardLine2Vi : entry.cardLine2En}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {step === 2 && chosen && (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="wb-ai-provider-key-input" className="text-[13px] font-medium text-[var(--ws-ink)]">
                {isVi ? 'Khóa API' : 'API key'}
              </label>
              <a
                href={chosen.keyPageUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[12.5px] text-[var(--ws-brand)] hover:underline"
              >
                <span>
                  {isVi ? `Lấy khóa ở trang ${chosen.name}` : `Get a key on ${chosen.name}`}
                </span>
                <ExternalLink className="w-3 h-3" strokeWidth={UI_ICON_STROKE} />
              </a>
            </div>
            {/* Anti-autofill: type="text" with CSS masking and non-login name so browsers never autofill login credentials */}
            <Input
              id="wb-ai-provider-key-input"
              name="wb_provider_token_input"
              type="text"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-lpignore="true"
              data-1p-ignore="true"
              style={MASKED_INPUT_STYLE}
              value={apiKey}
              disabled={checkingKey}
              onChange={(e) => {
                setApiKey(e.target.value);
                if (keyError) setKeyError(null);
              }}
              placeholder={chosen.knownKeyPrefixes[0] ? `${chosen.knownKeyPrefixes[0]}…` : ''}
            />
          </div>

          <p className="text-[12.5px] text-[var(--ws-muted)] leading-snug">
            {isVi ? chosen.dataNoticeVi : chosen.dataNoticeEn}
          </p>

          {precheck.warningText && (
            <div className="rounded-[10px] bg-amber-50 border border-amber-200 px-3 py-2 text-[12.5px] text-amber-900" role="alert">
              {precheck.warningText}
            </div>
          )}

          {keyError && (
            <div className="rounded-[10px] bg-[var(--ws-danger-bg)] px-3 py-2 text-[13px] text-[var(--ws-danger)]" role="alert">
              {keyError}
            </div>
          )}
        </div>
      )}

      {step === 3 && createdProvider && chosen && (
        <div className="space-y-3.5">
          <p className="text-[13.5px] font-medium text-emerald-700">
            {isVi
              ? 'Khóa dùng được. Chọn mô hình muốn dùng.'
              : 'Key accepted. Choose the models you want to use.'}
          </p>

          {loadingModels ? (
            <div className="py-8 flex items-center justify-center gap-2 text-[13.5px] text-[var(--ws-muted)]">
              <Loader2 className="w-4 h-4 animate-spin" strokeWidth={UI_ICON_STROKE} />
              <span>{isVi ? 'Đang tải danh sách mô hình…' : 'Loading models…'}</span>
            </div>
          ) : (
            <AiModelChecklist
              models={discovered}
              providerCapabilities={chosen.capabilities}
              selectedMap={selectedMap}
              onChangeSelected={setSelectedMap}
              checkingModelId={checkingModelId}
              modelErrors={modelErrors}
              disabled={finishing}
              isVi={isVi}
            />
          )}

          {instanceLimitMode === 'unconfigured' && (
            <div className="rounded-[12px] bg-[var(--ws-fill)] p-3 space-y-2">
              <p className="text-[13px] font-medium text-[var(--ws-ink)]">
                {isVi
                  ? 'Hạn mức chi tiêu (mức gợi ý, sửa được)'
                  : 'Spending limit (suggested, editable)'}
              </p>
              <div className="grid grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label className="block text-[12.5px] text-[var(--ws-muted)]">
                    {isVi ? 'Mỗi ngày (USD)' : 'Daily (USD)'}
                  </label>
                  <Input
                    type="text"
                    inputMode="decimal"
                    value={dailyLimit}
                    disabled={finishing}
                    onChange={(e) => setDailyLimit(e.target.value)}
                  />
                </div>
                <div className="space-y-1">
                  <label className="block text-[12.5px] text-[var(--ws-muted)]">
                    {isVi ? 'Mỗi tháng (USD)' : 'Monthly (USD)'}
                  </label>
                  <Input
                    type="text"
                    inputMode="decimal"
                    value={monthlyLimit}
                    disabled={finishing}
                    onChange={(e) => setMonthlyLimit(e.target.value)}
                  />
                </div>
              </div>
            </div>
          )}

          {generalTextIsFree && firstSelectedTextModel && (
            <label className="flex items-center gap-2 text-[13.5px] text-[var(--ws-ink)] cursor-pointer">
              <Checkbox
                checked={setAsGeneralText}
                disabled={finishing}
                onChange={(e) => setSetAsGeneralText(e.target.checked)}
              />
              <span>
                {isVi
                  ? `Dùng luôn ${firstSelectedTextModel.displayName} cho trò chuyện và viết bài`
                  : `Use ${firstSelectedTextModel.displayName} for chat and writing right away`}
              </span>
            </label>
          )}

          {step3Notice && (
            <div className="rounded-[10px] bg-[var(--ws-danger-bg)] px-3 py-2 text-[13px] text-[var(--ws-danger)]" role="alert">
              {step3Notice}
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
