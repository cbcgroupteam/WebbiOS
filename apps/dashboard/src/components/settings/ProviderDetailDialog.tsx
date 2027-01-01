import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { ExternalLink, Loader2 } from 'lucide-react';
import { Button, Input, Modal, UI_ICON_STROKE } from '@webbios/ui';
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

interface ProviderDetailDialogProps {
  provider: AiProviderView | null;
  catalogEntry?: AiProviderCatalogEntry;
  catalog: AiProviderCatalogEntry[];
  onClose: () => void;
  onUpdated: () => Promise<void> | void;
  isVi: boolean;
}

const MASKED_INPUT_STYLE: CSSProperties = {
  WebkitTextSecurity: 'disc',
} as CSSProperties;

export function ProviderDetailDialog({
  provider,
  catalogEntry,
  catalog,
  onClose,
  onUpdated,
  isVi,
}: ProviderDetailDialogProps) {
  const { t } = useTranslation();

  const [mode, setMode] = useState<'main' | 'replace_key' | 'confirm_pause' | 'confirm_delete'>('main');
  const [discovered, setDiscovered] = useState<AiDiscoveredModelView[]>([]);
  const [initialSelectedIds, setInitialSelectedIds] = useState<Set<string>>(new Set());
  const [selectedMap, setSelectedMap] = useState<Map<string, SelectedModelDraft>>(new Map());
  const [loadingModels, setLoadingModels] = useState(false);
  const [saving, setSaving] = useState(false);
  const [checkingModelId, setCheckingModelId] = useState<string | null>(null);
  const [modelErrors, setModelErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<string | null>(null);

  // Replace key state (never persisted outside memory)
  const [newKey, setNewKey] = useState('');
  const [checkingKey, setCheckingKey] = useState(false);
  const [keyError, setKeyError] = useState<string | null>(null);

  const loadModels = async (provId: string) => {
    setLoadingModels(true);
    setNotice(null);
    try {
      const list = await aiWorkspaceService.discoverProviderModels(provId);
      setDiscovered(list);
      const next = new Map<string, SelectedModelDraft>();
      const initIds = new Set<string>();
      for (const m of list) {
        if (m.selected) {
          initIds.add(m.modelId);
          next.set(m.modelId, {
            modelId: m.modelId,
            displayName: m.displayName,
            capabilities: [...m.capabilities],
            source: m.source === 'manual' ? 'manual' : 'discovered',
            priceKnown: m.priceKnown,
            pricingModel: m.pricingModel,
            inputUsdPer1M: m.inputUsdPer1M,
            outputUsdPer1M: m.outputUsdPer1M,
            imageUsdPerImage: m.imageUsdPerImage,
            isCustomPrice: m.priceIsCustom,
            pricingCheckedDate: m.priceCheckedDate,
          });
        }
      }
      setInitialSelectedIds(initIds);
      setSelectedMap(next);
    } catch (err) {
      setNotice(translateAiError(t, extractAiErrorCode(err)));
    } finally {
      setLoadingModels(false);
    }
  };

  useEffect(() => {
    if (provider) {
      setMode('main');
      setNewKey('');
      setKeyError(null);
      setModelErrors({});
      setNotice(null);
      if (provider.lastTestStatus !== 'error' && provider.lastTestStatus !== 'key_unreadable') {
        void loadModels(provider.id);
      } else {
        setDiscovered([]);
        setSelectedMap(new Map());
        setInitialSelectedIds(new Set());
      }
    } else {
      setNewKey('');
    }
  }, [provider?.id]);

  const untickedInUseDeps = useMemo(() => {
    if (!provider?.dependencies) return [];
    const unticked = new Set<string>();
    for (const id of initialSelectedIds) {
      if (!selectedMap.has(id)) unticked.add(id);
    }
    if (unticked.size === 0) return [];
    return provider.dependencies.filter((d) => !d.modelId || unticked.has(d.modelId));
  }, [provider, initialSelectedIds, selectedMap]);

  const precheck = useMemo(() => {
    if (!catalogEntry) return { status: 'ok' as const };
    return precheckApiKey(newKey, catalogEntry, catalog, isVi);
  }, [newKey, catalogEntry, catalog, isVi]);

  if (!provider) return null;

  const handleClose = () => {
    if (saving || checkingKey) return;
    setNewKey('');
    onClose();
  };

  const handleReplaceKey = async () => {
    const clean = newKey.trim();
    if (!clean || checkingKey) return;
    setCheckingKey(true);
    setKeyError(null);
    try {
      await aiWorkspaceService.updateProvider(provider.id, { apiKey: clean });
      setNewKey('');
      setMode('main');
      await onUpdated();
      await loadModels(provider.id);
    } catch (err) {
      setKeyError(getProviderKeyErrorText(extractAiErrorCode(err), provider.displayName, isVi));
    } finally {
      setCheckingKey(false);
    }
  };

  const handleToggleEnabled = async (enable: boolean) => {
    setSaving(true);
    setNotice(null);
    try {
      await aiWorkspaceService.updateProvider(provider.id, { enabled: enable });
      await onUpdated();
      onClose();
    } catch (err) {
      setNotice(translateAiError(t, extractAiErrorCode(err)));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    setSaving(true);
    setNotice(null);
    try {
      await aiWorkspaceService.deleteProvider(provider.id);
      await onUpdated();
      onClose();
    } catch (err) {
      setNotice(translateAiError(t, extractAiErrorCode(err)));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveModels = async () => {
    setSaving(true);
    setNotice(null);
    const nextErrors: Record<string, string> = {};
    try {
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
      const savedRes = await aiWorkspaceService.saveSelectedModels(provider.id, payload);

      for (const m of savedRes.models) {
        if (m.verifiedForSelection) continue;
        setCheckingModelId(m.modelId);
        try {
          const started = await aiWorkspaceService.startModelCheck(provider.id, m.id);
          const done = await pollAsyncJobUntilDone(() => aiWorkspaceService.getAsyncJob(started.jobId));
          if (done.status !== 'completed') {
            nextErrors[m.modelId] = translateAiError(
              t,
              done.normalizedErrorCode || done.errorCode,
              done.errorMessage ?? undefined
            );
          }
        } catch (err) {
          nextErrors[m.modelId] = translateAiError(t, extractAiErrorCode(err));
        }
      }
      setCheckingModelId(null);
      setModelErrors(nextErrors);
      await onUpdated();

      if (Object.keys(nextErrors).length === 0) {
        onClose();
      } else {
        setNotice(
          isVi
            ? 'Một số mô hình mới chưa chạy được. Kiểm tra lý do bên trên.'
            : 'Some new models could not be verified. Check the reasons above.'
        );
      }
    } catch (err) {
      setNotice(translateAiError(t, extractAiErrorCode(err)));
    } finally {
      setCheckingModelId(null);
      setSaving(false);
    }
  };

  const deps = provider.dependencies ?? [];

  return (
    <Modal
      isOpen={Boolean(provider)}
      onClose={handleClose}
      title={provider.displayName}
      maxWidth="lg"
      footer={
        mode === 'main' ? (
          <div className="flex items-center justify-end gap-2">
            <Button variant="secondary" disabled={saving} onClick={handleClose}>
              {isVi ? 'Đóng' : 'Close'}
            </Button>
            {discovered.length > 0 && (
              <Button variant="primary" disabled={saving || loadingModels} onClick={handleSaveModels}>
                {saving ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={UI_ICON_STROKE} />
                    <span>{isVi ? 'Đang lưu…' : 'Saving…'}</span>
                  </>
                ) : (
                  <span>{isVi ? 'Lưu' : 'Save'}</span>
                )}
              </Button>
            )}
          </div>
        ) : mode === 'replace_key' ? (
          <div className="flex items-center justify-between gap-2 w-full">
            <Button variant="secondary" disabled={checkingKey} onClick={() => { setMode('main'); setNewKey(''); setKeyError(null); }}>
              {isVi ? 'Quay lại' : 'Back'}
            </Button>
            <div className="flex items-center gap-2">
              {(precheck.status === 'unknown_prefix' || precheck.status === 'other_provider') && (
                <Button variant="secondary" disabled={checkingKey} onClick={handleReplaceKey}>
                  {isVi ? 'Vẫn kiểm tra khóa này' : 'Check this key anyway'}
                </Button>
              )}
              <Button variant="primary" disabled={checkingKey || precheck.status !== 'ok'} onClick={handleReplaceKey}>
                {checkingKey ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={UI_ICON_STROKE} />
                    <span>{isVi ? 'Đang kiểm tra…' : 'Checking…'}</span>
                  </>
                ) : (
                  <span>{isVi ? 'Kiểm tra và lưu khóa mới' : 'Check and save new key'}</span>
                )}
              </Button>
            </div>
          </div>
        ) : mode === 'confirm_pause' ? (
          <div className="flex items-center justify-end gap-2">
            <Button variant="secondary" disabled={saving} onClick={() => setMode('main')}>
              {isVi ? 'Hủy' : 'Cancel'}
            </Button>
            <Button variant="primary" disabled={saving} onClick={() => void handleToggleEnabled(false)}>
              {isVi ? 'Tạm tắt' : 'Pause'}
            </Button>
          </div>
        ) : (
          <div className="flex items-center justify-end gap-2">
            <Button variant="secondary" disabled={saving} onClick={() => setMode('main')}>
              {isVi ? 'Hủy' : 'Cancel'}
            </Button>
            <Button variant="danger" disabled={saving} onClick={() => void handleDelete()}>
              {isVi ? 'Xóa thật' : 'Delete permanently'}
            </Button>
          </div>
        )
      }
    >
      {mode === 'main' && (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[var(--ws-line-soft)]">
            <span className="text-[13.5px] font-mono text-[var(--ws-ink)]">
              {isVi ? 'Khóa' : 'Key'} ••••{provider.keyLast4 || '****'}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button variant="secondary" disabled={saving} onClick={() => setMode('replace_key')}>
                {isVi ? 'Đổi khóa' : 'Replace key'}
              </Button>
              {provider.enabled ? (
                <Button variant="secondary" disabled={saving} onClick={() => setMode('confirm_pause')}>
                  {isVi ? 'Tạm tắt' : 'Pause'}
                </Button>
              ) : (
                <Button variant="secondary" disabled={saving} onClick={() => void handleToggleEnabled(true)}>
                  {isVi ? 'Bật lại' : 'Resume'}
                </Button>
              )}
              <Button variant="danger" disabled={saving} onClick={() => setMode('confirm_delete')}>
                {isVi ? 'Xóa' : 'Delete'}
              </Button>
            </div>
          </div>

          {loadingModels ? (
            <div className="py-6 flex items-center justify-center gap-2 text-[13.5px] text-[var(--ws-muted)]">
              <Loader2 className="w-4 h-4 animate-spin" strokeWidth={UI_ICON_STROKE} />
              <span>{isVi ? 'Đang tải danh sách mô hình…' : 'Loading models…'}</span>
            </div>
          ) : discovered.length > 0 ? (
            <AiModelChecklist
              models={discovered}
              providerCapabilities={provider.capabilities}
              selectedMap={selectedMap}
              onChangeSelected={setSelectedMap}
              checkingModelId={checkingModelId}
              modelErrors={modelErrors}
              disabled={saving}
              isVi={isVi}
            />
          ) : (
            <p className="text-[13px] text-[var(--ws-muted)]">
              {provider.lastTestStatus === 'key_unreadable'
                ? isVi
                  ? 'Cần nhập lại khóa để tải danh sách mô hình.'
                  : 'Re-enter the key to load models.'
                : isVi
                  ? 'Khóa hiện chưa dùng được. Nhấn Đổi khóa để nhập khóa mới.'
                  : 'This key is not working. Click Replace key to enter a new key.'}
            </p>
          )}

          {untickedInUseDeps.length > 0 && (
            <div className="rounded-[10px] bg-amber-50 border border-amber-200 px-3 py-2 text-[12.5px] text-amber-900 space-y-1">
              {untickedInUseDeps.map((d, i) => (
                <p key={i}>{isVi ? d.labelVi : d.labelEn}</p>
              ))}
            </div>
          )}

          {notice && (
            <div className="rounded-[10px] bg-[var(--ws-danger-bg)] px-3 py-2 text-[13px] text-[var(--ws-danger)]" role="alert">
              {notice}
            </div>
          )}
        </div>
      )}

      {mode === 'replace_key' && (
        <div className="space-y-3">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="wb-ai-replace-key-input" className="text-[13px] font-medium text-[var(--ws-ink)]">
                {isVi ? 'Khóa API mới' : 'New API key'}
              </label>
              {catalogEntry?.keyPageUrl && (
                <a
                  href={catalogEntry.keyPageUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[12.5px] text-[var(--ws-brand)] hover:underline"
                >
                  <span>
                    {isVi ? `Lấy khóa ở trang ${provider.displayName}` : `Get a key on ${provider.displayName}`}
                  </span>
                  <ExternalLink className="w-3 h-3" strokeWidth={UI_ICON_STROKE} />
                </a>
              )}
            </div>
            <Input
              id="wb-ai-replace-key-input"
              name="wb_provider_replace_token_input"
              type="text"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              data-lpignore="true"
              data-1p-ignore="true"
              style={MASKED_INPUT_STYLE}
              value={newKey}
              disabled={checkingKey}
              onChange={(e) => {
                setNewKey(e.target.value);
                if (keyError) setKeyError(null);
              }}
              placeholder={catalogEntry?.knownKeyPrefixes[0] ? `${catalogEntry.knownKeyPrefixes[0]}…` : ''}
            />
          </div>

          <p className="text-[12.5px] text-[var(--ws-muted)]">
            {isVi
              ? 'Khóa cũ vẫn tiếp tục hoạt động cho đến khi khóa mới được chấp nhận.'
              : 'The old key stays in use until the new key is accepted.'}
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

      {mode === 'confirm_pause' && (
        <div className="space-y-2.5 text-[13.5px] text-[var(--ws-ink)]">
          <p className="font-medium">
            {isVi ? `Tạm tắt ${provider.displayName}?` : `Pause ${provider.displayName}?`}
          </p>
          {deps.length > 0 ? (
            <ul className="list-disc pl-5 space-y-1 text-[13px] text-[var(--ws-muted)]">
              {deps.map((d, i) => (
                <li key={i}>{isVi ? d.labelVi : d.labelEn}</li>
              ))}
            </ul>
          ) : (
            <p className="text-[13px] text-[var(--ws-muted)]">
              {isVi
                ? 'Nhà cung cấp này sẽ không được dùng cho đến khi bạn bật lại.'
                : 'This provider will not be used until you turn it back on.'}
            </p>
          )}
        </div>
      )}

      {mode === 'confirm_delete' && (
        <div className="space-y-2.5 text-[13.5px] text-[var(--ws-ink)]">
          <p className="font-medium text-[var(--ws-danger)]">
            {isVi ? 'Khóa sẽ bị xóa hẳn.' : 'The key will be permanently deleted.'}
          </p>
          {deps.length > 0 && (
            <ul className="list-disc pl-5 space-y-1 text-[13px] text-[var(--ws-muted)]">
              {deps.map((d, i) => (
                <li key={i}>{isVi ? d.labelVi : d.labelEn}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Modal>
  );
}
