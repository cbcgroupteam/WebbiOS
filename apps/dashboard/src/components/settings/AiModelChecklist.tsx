import { useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, Loader2 } from 'lucide-react';
import { Checkbox, SearchInput, UI_ICON_STROKE } from '@webbios/ui';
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
  pricingCheckedDate?: string;
}

interface AiModelChecklistProps {
  models: AiDiscoveredModelView[];
  hiddenUnpricedCount?: number;
  selectedMap: Map<string, SelectedModelDraft>;
  onChangeSelected: (next: Map<string, SelectedModelDraft>) => void;
  checkingModelId?: string | null;
  modelErrors?: Record<string, string>;
  disabled?: boolean;
  isVi: boolean;
}

export function AiModelChecklist({
  models,
  hiddenUnpricedCount = 0,
  selectedMap,
  onChangeSelected,
  checkingModelId,
  modelErrors = {},
  disabled = false,
  isVi,
}: AiModelChecklistProps) {
  const [showAll, setShowAll] = useState(false);
  const [search, setSearch] = useState('');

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

  const showSearch = (effectiveShowAll ? models.length : visiblePool.length) > 12;

  const toggleModel = (m: AiDiscoveredModelView) => {
    if (disabled) return;
    const next = new Map(selectedMap);
    if (next.has(m.modelId)) {
      next.delete(m.modelId);
      onChangeSelected(next);
      return;
    }

    if (!m.priceKnown) {
      return;
    }

    next.set(m.modelId, {
      modelId: m.modelId,
      displayName: m.displayName || m.modelId,
      capabilities: [...m.capabilities],
      source: m.source === 'manual' ? 'manual' : 'discovered',
      priceKnown: true,
      pricingModel: m.pricingModel,
      inputUsdPer1M: m.inputUsdPer1M,
      outputUsdPer1M: m.outputUsdPer1M,
      imageUsdPerImage: m.imageUsdPerImage,
      pricingCheckedDate: m.priceCheckedDate,
    });
    onChangeSelected(next);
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

      <div className="rounded-[12px] border border-[var(--ws-line-soft)] divide-y divide-[var(--ws-line-soft)] max-h-[300px] overflow-y-auto">
        {visiblePool.map((m) => {
          const draft = selectedMap.get(m.modelId);
          const checked = Boolean(draft);
          const isChecking = checkingModelId === m.modelId;
          const errText = modelErrors[m.modelId];
          const desc = isVi ? m.descriptionVi : m.descriptionEn;
          const title = m.displayName || m.modelId;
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
                    disabled={disabled || !m.priceKnown}
                    onChange={() => toggleModel(m)}
                    aria-label={title}
                  />
                </div>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="text-[14px] font-medium text-[var(--ws-ink)] break-words leading-snug">
                    {title}
                  </div>
                  <div className="text-[12.5px] text-[var(--ws-muted)] leading-snug whitespace-normal break-words">
                    {formatModelPrice(effectiveForPrice, isVi)}
                  </div>
                  {desc && (
                    <p className="text-[12.5px] text-[var(--ws-muted)] leading-snug break-words">{desc}</p>
                  )}
                  {isChecking && (
                    <p className="text-[12.5px] text-[var(--ws-brand)] flex items-center gap-1.5 pt-0.5">
                      <Loader2 className="w-3.5 h-3.5 animate-spin flex-none" strokeWidth={UI_ICON_STROKE} />
                      <span>
                        {isVi ? `Đang thử ${title}…` : `Testing ${title}…`}
                      </span>
                    </p>
                  )}
                  {errText && (
                    <p className="text-[12.5px] text-[var(--ws-danger)] pt-0.5 break-words">{errText}</p>
                  )}
                </div>
              </div>
            </div>
          );
        })}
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

      {hiddenUnpricedCount > 0 && (
        <p className="text-[12.5px] text-[var(--ws-muted)]">
          {isVi
            ? 'Một số mô hình chưa có giá nên chưa hiện. Cập nhật AI Services để có thêm.'
            : 'Some models have no price yet and are hidden. Update AI Services to get more.'}
        </p>
      )}

      <p className="text-[12.5px] text-[var(--ws-muted)]">
        {isVi
          ? 'Mô hình mới được gọi thử một lần, phí rất nhỏ.'
          : 'New models are tested once at very small cost.'}
      </p>
    </div>
  );
}
