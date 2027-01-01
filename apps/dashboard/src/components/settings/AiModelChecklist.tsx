import { useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, Loader2, Plus } from 'lucide-react';
import { Button, Checkbox, Input, SearchInput, Select, UI_ICON_STROKE } from '@webbios/ui';
import type { AiDiscoveredModelView } from '../../services/aiWorkspaceService';
import { formatModelPrice } from './aiSettingsUtils';

export interface SelectedModelDraft {
  modelId: string;
  displayName: string;
  capabilities: Array<'text' | 'image'>;
  source: 'discovered' | 'manual';
  priceKnown: boolean;
  pricingModel?: 'per_token' | 'per_image' | 'image_tokens';
  inputUsdPer1M?: number;
  outputUsdPer1M?: number;
  imageUsdPerImage?: number;
  isCustomPrice?: boolean;
  pricingSourceUrl?: string;
  pricingCheckedDate?: string;
}

interface AiModelChecklistProps {
  models: AiDiscoveredModelView[];
  providerCapabilities: Array<'text' | 'image'>;
  selectedMap: Map<string, SelectedModelDraft>;
  onChangeSelected: (next: Map<string, SelectedModelDraft>) => void;
  checkingModelId?: string | null;
  modelErrors?: Record<string, string>;
  disabled?: boolean;
  isVi: boolean;
}

export function AiModelChecklist({
  models,
  providerCapabilities,
  selectedMap,
  onChangeSelected,
  checkingModelId,
  modelErrors = {},
  disabled = false,
  isVi,
}: AiModelChecklistProps) {
  const [showAll, setShowAll] = useState(false);
  const [search, setSearch] = useState('');
  const [priceDraftFor, setPriceDraftFor] = useState<string | null>(null);
  const [priceIn, setPriceIn] = useState('');
  const [priceOut, setPriceOut] = useState('');
  const [priceImg, setPriceImg] = useState('');
  const [priceErr, setPriceErr] = useState<string | null>(null);

  // Manual model entry
  const [showManual, setShowManual] = useState(false);
  const [manualId, setManualId] = useState('');
  const [manualKind, setManualKind] = useState<'text' | 'image'>('text');
  const [manualIn, setManualIn] = useState('');
  const [manualOut, setManualOut] = useState('');
  const [manualImg, setManualImg] = useState('');
  const [manualErr, setManualErr] = useState<string | null>(null);

  const recommended = useMemo(() => models.filter((m) => m.recommended), [models]);
  const others = useMemo(() => models.filter((m) => !m.recommended), [models]);

  const effectiveShowAll = showAll || recommended.length === 0;
  const visiblePool = useMemo(() => {
    const base = effectiveShowAll ? models : [...recommended, ...others.filter((m) => selectedMap.has(m.modelId))];
    const q = search.trim().toLowerCase();
    if (!q) return base;
    return base.filter(
      (m) =>
        m.displayName.toLowerCase().includes(q) ||
        m.modelId.toLowerCase().includes(q)
    );
  }, [effectiveShowAll, models, recommended, others, selectedMap, search]);

  const customSelectedOnly = useMemo(() => {
    const knownIds = new Set(models.map((m) => m.modelId));
    return Array.from(selectedMap.values()).filter((d) => !knownIds.has(d.modelId));
  }, [models, selectedMap]);

  const showSearch = (effectiveShowAll ? models.length : visiblePool.length) > 12;

  const toggleModel = (m: AiDiscoveredModelView) => {
    if (disabled) return;
    const next = new Map(selectedMap);
    if (next.has(m.modelId)) {
      next.delete(m.modelId);
      if (priceDraftFor === m.modelId) setPriceDraftFor(null);
      onChangeSelected(next);
      return;
    }

    if (!m.priceKnown) {
      setPriceDraftFor(m.modelId);
      setPriceIn('');
      setPriceOut('');
      setPriceImg('');
      setPriceErr(null);
      return;
    }

    next.set(m.modelId, {
      modelId: m.modelId,
      displayName: m.displayName,
      capabilities: [...m.capabilities],
      source: m.source === 'manual' ? 'manual' : 'discovered',
      priceKnown: true,
      pricingModel: m.pricingModel,
      inputUsdPer1M: m.inputUsdPer1M,
      outputUsdPer1M: m.outputUsdPer1M,
      imageUsdPerImage: m.imageUsdPerImage,
      isCustomPrice: m.priceIsCustom,
      pricingCheckedDate: m.priceCheckedDate,
    });
    onChangeSelected(next);
  };

  const confirmInlinePrice = (m: AiDiscoveredModelView) => {
    const isImage = m.capabilities.includes('image') && !m.capabilities.includes('text');
    if (isImage) {
      const imgNum = Number(priceImg.replace(',', '.'));
      if (!priceImg.trim() || !Number.isFinite(imgNum) || imgNum < 0) {
        setPriceErr(isVi ? 'Nhập giá hợp lệ.' : 'Enter a valid price.');
        return;
      }
      const next = new Map(selectedMap);
      next.set(m.modelId, {
        modelId: m.modelId,
        displayName: m.displayName,
        capabilities: [...m.capabilities],
        source: m.source === 'manual' ? 'manual' : 'discovered',
        priceKnown: true,
        pricingModel: 'per_image',
        imageUsdPerImage: imgNum,
        isCustomPrice: true,
      });
      onChangeSelected(next);
      setPriceDraftFor(null);
      setPriceErr(null);
      return;
    }

    const inNum = Number(priceIn.replace(',', '.'));
    const outNum = Number(priceOut.replace(',', '.'));
    if (!priceIn.trim() || !priceOut.trim() || !Number.isFinite(inNum) || !Number.isFinite(outNum) || inNum < 0 || outNum < 0) {
      setPriceErr(isVi ? 'Nhập đủ giá vào và ra hợp lệ.' : 'Enter valid input and output prices.');
      return;
    }
    const next = new Map(selectedMap);
    next.set(m.modelId, {
      modelId: m.modelId,
      displayName: m.displayName,
      capabilities: [...m.capabilities],
      source: m.source === 'manual' ? 'manual' : 'discovered',
      priceKnown: true,
      pricingModel: 'per_token',
      inputUsdPer1M: inNum,
      outputUsdPer1M: outNum,
      isCustomPrice: true,
    });
    onChangeSelected(next);
    setPriceDraftFor(null);
    setPriceErr(null);
  };

  const addManual = () => {
    const id = manualId.trim();
    if (!id) {
      setManualErr(isVi ? 'Nhập mã mô hình.' : 'Enter a model ID.');
      return;
    }
    if (manualKind === 'image') {
      const imgNum = Number(manualImg.replace(',', '.'));
      if (!manualImg.trim() || !Number.isFinite(imgNum) || imgNum < 0) {
        setManualErr(isVi ? 'Nhập giá mỗi ảnh hợp lệ.' : 'Enter a valid price per image.');
        return;
      }
      const next = new Map(selectedMap);
      next.set(id, {
        modelId: id,
        displayName: id,
        capabilities: ['image'],
        source: 'manual',
        priceKnown: true,
        pricingModel: 'per_image',
        imageUsdPerImage: imgNum,
        isCustomPrice: true,
      });
      onChangeSelected(next);
    } else {
      const inNum = Number(manualIn.replace(',', '.'));
      const outNum = Number(manualOut.replace(',', '.'));
      if (!manualIn.trim() || !manualOut.trim() || !Number.isFinite(inNum) || !Number.isFinite(outNum) || inNum < 0 || outNum < 0) {
        setManualErr(isVi ? 'Nhập đủ giá vào và ra hợp lệ.' : 'Enter valid input and output prices.');
        return;
      }
      const next = new Map(selectedMap);
      next.set(id, {
        modelId: id,
        displayName: id,
        capabilities: ['text'],
        source: 'manual',
        priceKnown: true,
        pricingModel: 'per_token',
        inputUsdPer1M: inNum,
        outputUsdPer1M: outNum,
        isCustomPrice: true,
      });
      onChangeSelected(next);
    }
    setManualId('');
    setManualIn('');
    setManualOut('');
    setManualImg('');
    setManualErr(null);
    setShowManual(false);
  };

  return (
    <div className="space-y-2.5">
      {showSearch && (
        <SearchInput
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onClear={() => setSearch('')}
          placeholder={isVi ? 'Tìm mô hình…' : 'Search models…'}
          aria-label={isVi ? 'Tìm mô hình' : 'Search models'}
        />
      )}

      <div className="rounded-[12px] border border-[var(--ws-line-soft)] divide-y divide-[var(--ws-line-soft)] max-h-[290px] overflow-y-auto">
        {visiblePool.map((m) => {
          const draft = selectedMap.get(m.modelId);
          const checked = Boolean(draft);
          const isChecking = checkingModelId === m.modelId;
          const errText = modelErrors[m.modelId];
          const desc = isVi ? m.descriptionVi : m.descriptionEn;
          const effectiveForPrice = draft
            ? {
                priceKnown: draft.priceKnown,
                pricingModel: draft.pricingModel,
                capabilities: draft.capabilities,
                inputUsdPer1M: draft.inputUsdPer1M,
                outputUsdPer1M: draft.outputUsdPer1M,
                imageUsdPerImage: draft.imageUsdPerImage,
              }
            : m;

          return (
            <div key={m.modelId} className="px-3 py-2.5">
              <div className="flex items-start gap-2.5">
                <div className="pt-0.5">
                  <Checkbox
                    checked={checked}
                    disabled={disabled}
                    onChange={() => toggleModel(m)}
                    aria-label={m.displayName}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-[14px] font-medium text-[var(--ws-ink)] truncate">
                      {m.displayName}
                    </span>
                    <span className="text-[12.5px] text-[var(--ws-muted)] whitespace-nowrap flex-none">
                      {formatModelPrice(effectiveForPrice, isVi)}
                    </span>
                  </div>
                  {desc && (
                    <p className="text-[12.5px] text-[var(--ws-muted)] truncate mt-0.5">{desc}</p>
                  )}
                  {isChecking && (
                    <p className="text-[12.5px] text-[var(--ws-brand)] flex items-center gap-1.5 mt-1">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={UI_ICON_STROKE} />
                      <span>
                        {isVi ? `Đang thử ${m.displayName}…` : `Testing ${m.displayName}…`}
                      </span>
                    </p>
                  )}
                  {errText && (
                    <p className="text-[12.5px] text-[var(--ws-danger)] mt-1">{errText}</p>
                  )}
                </div>
              </div>

              {priceDraftFor === m.modelId && (
                <div className="mt-2 ml-6 p-2.5 rounded-[10px] bg-[var(--ws-fill)] space-y-2">
                  {m.capabilities.includes('image') && !m.capabilities.includes('text') ? (
                    <Input
                      type="text"
                      inputMode="decimal"
                      value={priceImg}
                      onChange={(e) => setPriceImg(e.target.value)}
                      placeholder={isVi ? 'USD mỗi ảnh (vd: 0.067)' : 'USD per image (e.g. 0.067)'}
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
                  <div className="flex items-center justify-end gap-2">
                    <Button variant="secondary" onClick={() => setPriceDraftFor(null)}>
                      {isVi ? 'Hủy' : 'Cancel'}
                    </Button>
                    <Button variant="primary" onClick={() => confirmInlinePrice(m)}>
                      {isVi ? 'Chọn mô hình này' : 'Select model'}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          );
        })}

        {customSelectedOnly.map((draft) => (
          <div key={draft.modelId} className="px-3 py-2.5">
            <div className="flex items-start gap-2.5">
              <div className="pt-0.5">
                <Checkbox
                  checked
                  disabled={disabled}
                  onChange={() => {
                    const next = new Map(selectedMap);
                    next.delete(draft.modelId);
                    onChangeSelected(next);
                  }}
                  aria-label={draft.displayName}
                />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-[14px] font-medium text-[var(--ws-ink)] truncate">
                    {draft.displayName}
                  </span>
                  <span className="text-[12.5px] text-[var(--ws-muted)] whitespace-nowrap flex-none">
                    {formatModelPrice(draft, isVi)}
                  </span>
                </div>
                {checkingModelId === draft.modelId && (
                  <p className="text-[12.5px] text-[var(--ws-brand)] flex items-center gap-1.5 mt-1">
                    <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={UI_ICON_STROKE} />
                    <span>{isVi ? `Đang thử ${draft.displayName}…` : `Testing ${draft.displayName}…`}</span>
                  </p>
                )}
                {modelErrors[draft.modelId] && (
                  <p className="text-[12.5px] text-[var(--ws-danger)] mt-1">{modelErrors[draft.modelId]}</p>
                )}
              </div>
            </div>
          </div>
        ))}
      </div>

      {others.length > 0 && recommended.length > 0 && (
        <button
          type="button"
          className="inline-flex items-center gap-1 text-[13px] text-[var(--ws-brand)] hover:underline"
          onClick={() => setShowAll((v) => !v)}
        >
          {showAll ? (
            <>
              <ChevronUp className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
              <span>{isVi ? 'Thu gọn' : 'Show fewer'}</span>
            </>
          ) : (
            <>
              <ChevronDown className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
              <span>
                {isVi
                  ? `Xem tất cả mô hình (${models.length})`
                  : `Show all models (${models.length})`}
              </span>
            </>
          )}
        </button>
      )}

      <p className="text-[12.5px] text-[var(--ws-muted)]">
        {isVi
          ? 'Giá cho 1 triệu token vào / ra. Mô hình mới được gọi thử một lần, phí rất nhỏ.'
          : 'Prices per 1 million input / output tokens. New models are tested once at very small cost.'}
      </p>

      {!showManual ? (
        <button
          type="button"
          disabled={disabled}
          className="inline-flex items-center gap-1 text-[13px] text-[var(--ws-ink)] hover:text-[var(--ws-brand)]"
          onClick={() => setShowManual(true)}
        >
          <Plus className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
          <span>{isVi ? 'Nhập mã mô hình khác' : 'Enter another model ID'}</span>
        </button>
      ) : (
        <div className="p-3 rounded-[12px] bg-[var(--ws-fill)] space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <Input
              type="text"
              value={manualId}
              onChange={(e) => setManualId(e.target.value)}
              placeholder={isVi ? 'Mã mô hình' : 'Model ID'}
            />
            {providerCapabilities.includes('image') ? (
              <Select
                value={manualKind}
                onChange={(e) => setManualKind(e.target.value === 'image' ? 'image' : 'text')}
                options={[
                  { value: 'text', label: isVi ? 'Văn bản' : 'Text' },
                  { value: 'image', label: isVi ? 'Hình ảnh' : 'Image' },
                ]}
              />
            ) : (
              <div className="h-[28px] px-2.5 flex items-center text-[13px] text-[var(--ws-muted)]">
                {isVi ? 'Văn bản' : 'Text'}
              </div>
            )}
          </div>
          {manualKind === 'image' ? (
            <Input
              type="text"
              inputMode="decimal"
              value={manualImg}
              onChange={(e) => setManualImg(e.target.value)}
              placeholder={isVi ? 'Giá USD mỗi ảnh' : 'Price USD per image'}
            />
          ) : (
            <div className="grid grid-cols-2 gap-2">
              <Input
                type="text"
                inputMode="decimal"
                value={manualIn}
                onChange={(e) => setManualIn(e.target.value)}
                placeholder={isVi ? 'Vào (USD/1M)' : 'Input (USD/1M)'}
              />
              <Input
                type="text"
                inputMode="decimal"
                value={manualOut}
                onChange={(e) => setManualOut(e.target.value)}
                placeholder={isVi ? 'Ra (USD/1M)' : 'Output (USD/1M)'}
              />
            </div>
          )}
          {manualErr && <p className="text-[12px] text-[var(--ws-danger)]">{manualErr}</p>}
          <div className="flex items-center justify-end gap-2">
            <Button variant="secondary" onClick={() => setShowManual(false)}>
              {isVi ? 'Hủy' : 'Cancel'}
            </Button>
            <Button variant="primary" onClick={addManual}>
              {isVi ? 'Thêm' : 'Add'}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
