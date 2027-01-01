import { UI_ICON_STROKE } from '@webbios/ui';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Image as ImageIcon, Loader2, Sparkles, X } from 'lucide-react';
import {
  aiWorkspaceService,
  createIdempotencyKey,
  type AiChatImageConfig,
} from '../../services/aiWorkspaceService';
import { formatUsdAmount } from '../../components/settings/aiSettingsUtils';
import { translateAiError } from '../../utils/aiErrorMessages';

export interface ChatImageDialogProps {
  open: boolean;
  conversationId: string | null;
  initialRequestText: string;
  initialPrompt?: string;
  initialAspectRatio?: string;
  selectedTextModel?: string;
  canManageAiSettings?: boolean;
  onEnsureConversation: () => Promise<string | null>;
  onClose: () => void;
  onAnswerInTextOnly?: (requestText: string) => void;
  onImageStarted: (conversationId: string) => void;
  onGoToAiSettings: () => void;
  onGoToAiUsage: () => void;
}

export function ChatImageDialog({
  open,
  conversationId,
  initialRequestText,
  initialPrompt,
  initialAspectRatio,
  selectedTextModel,
  canManageAiSettings = false,
  onEnsureConversation,
  onClose,
  onAnswerInTextOnly,
  onImageStarted,
  onGoToAiSettings,
  onGoToAiUsage,
}: ChatImageDialogProps) {
  const { t, i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const locale = isVi ? 'vi-VN' : 'en-US';

  const [prompt, setPrompt] = useState(initialPrompt ?? '');
  const [aspectRatio, setAspectRatio] = useState(initialAspectRatio ?? '1:1');
  const [config, setConfig] = useState<AiChatImageConfig | null>(null);
  const [loadingDraft, setLoadingDraft] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const activeConvIdRef = useRef<string | null>(conversationId);
  const idempotencyKeyRef = useRef<string>(createIdempotencyKey('chatimg'));

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setErrorCode(null);
    setErrorMsg(null);
    setSubmitting(false);
    idempotencyKeyRef.current = createIdempotencyKey('chatimg');

    const load = async () => {
      setLoadingDraft(true);
      try {
        let convId = conversationId;
        if (!convId) {
          convId = await onEnsureConversation();
        }
        if (cancelled || !convId) {
          setLoadingDraft(false);
          return;
        }
        activeConvIdRef.current = convId;

        if (initialPrompt && initialPrompt.trim()) {
          // "Edit and make again" path: load config only, keep user's previous prompt
          setPrompt(initialPrompt);
          const cfg = await aiWorkspaceService.getChatImageConfig(convId);
          if (cancelled) return;
          setConfig(cfg);
          const ratios = cfg.supportedAspectRatios;
          setAspectRatio(
            initialAspectRatio && ratios.includes(initialAspectRatio)
              ? initialAspectRatio
              : ratios.includes('1:1')
                ? '1:1'
                : ratios[0] ?? '1:1'
          );
        } else {
          // Draft description using the chat's text model (ordinary text call, zero image cost)
          const res = await aiWorkspaceService.draftChatImagePrompt(convId, {
            requestText: initialRequestText,
            modelId: selectedTextModel,
            language: isVi ? 'vi' : 'en',
          });
          if (cancelled) return;
          setPrompt(res.prompt);
          setConfig(res.imageConfig);
          setAspectRatio(res.suggestedAspectRatio || res.imageConfig.supportedAspectRatios[0] || '1:1');
        }
      } catch (err) {
        if (cancelled) return;
        const code = (err as { errorCode?: string })?.errorCode ?? null;
        setErrorCode(code);
        setErrorMsg(translateAiError(t, code, err instanceof Error ? err.message : undefined));
        if (!prompt && initialRequestText) {
          setPrompt(initialRequestText);
        }
      } finally {
        if (!cancelled) setLoadingDraft(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [open, conversationId, initialRequestText, initialPrompt, initialAspectRatio, selectedTextModel, isVi]);

  if (!open) return null;

  const handleGenerate = async () => {
    if (submitting || loadingDraft || !prompt.trim()) return;
    if (config?.storageFull) {
      setErrorCode('CHAT_IMAGE_STORAGE_FULL');
      setErrorMsg(
        t(
          'workspace.chatImage.storageFull',
          'Chat picture storage is full. Delete older conversations with pictures to free space before creating a new one.'
        )
      );
      return;
    }
    setSubmitting(true);
    setErrorCode(null);
    setErrorMsg(null);
    try {
      let convId = activeConvIdRef.current ?? conversationId;
      if (!convId) {
        convId = await onEnsureConversation();
      }
      if (!convId) {
        setSubmitting(false);
        return;
      }
      await aiWorkspaceService.createChatImage(
        convId,
        {
          prompt: prompt.trim(),
          aspectRatio,
          userMessageText: initialRequestText.trim() || undefined,
        },
        idempotencyKeyRef.current
      );
      onImageStarted(convId);
      onClose();
    } catch (err) {
      const code = (err as { errorCode?: string })?.errorCode ?? null;
      setErrorCode(code);
      if (code === 'CHAT_IMAGE_STORAGE_FULL') {
        setErrorMsg(
          t(
            'workspace.chatImage.storageFull',
            'Chat picture storage is full. Delete older conversations with pictures to free space before creating a new one.'
          )
        );
      } else {
        setErrorMsg(translateAiError(t, code, err instanceof Error ? err.message : undefined));
      }
      setSubmitting(false);
    }
  };

  const ratios = config?.supportedAspectRatios ?? ['1:1'];
  const priceText = !config
    ? '…'
    : config.isFree
      ? t('workspace.composer.tierFree', 'Free')
      : t('workspace.chatImage.maxPrice', 'Up to {{price}}', {
          price: formatUsdAmount(config.maxEstimatedCostUsd, locale),
        });

  return (
    <div
      className="fixed inset-0 z-50 bg-black/35 flex items-center justify-center p-3 sm:p-4"
      onClick={() => !submitting && onClose()}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('workspace.chatImage.dialogTitle', 'Create image')}
        data-testid="chat-image-dialog"
        className="w-full max-w-[520px] max-h-[calc(100vh-24px)] overflow-y-auto rounded-[16px] border border-[var(--ws-line)] bg-[var(--ws-surface)] text-[var(--ws-ink)] p-4 sm:p-5 shadow-xl space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ImageIcon className="w-5 h-5 text-[var(--ws-brand)]" strokeWidth={UI_ICON_STROKE} />
            <h3 className="text-[16px] font-semibold">
              {t('workspace.chatImage.dialogTitle', 'Create image')}
            </h3>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label={t('common.close', 'Close')}
            className="p-1.5 rounded-[8px] text-[var(--ws-muted)] hover:bg-[var(--ws-hover)] hover:text-[var(--ws-ink)]"
          >
            <X className="w-4 h-4" strokeWidth={UI_ICON_STROKE} />
          </button>
        </div>

        {/* Editable description */}
        <div className="space-y-1.5">
          <label className="block text-[13px] font-medium text-[var(--ws-ink)]">
            {t('workspace.chatImage.descriptionLabel', 'Picture description')}
          </label>
          <div className="relative">
            <textarea
              data-testid="chat-image-prompt-input"
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              disabled={loadingDraft || submitting}
              placeholder={
                loadingDraft
                  ? t('workspace.chatImage.draftingPlaceholder', 'Writing a picture description…')
                  : t('workspace.chatImage.descriptionPlaceholder', 'Describe the picture you want to create…')
              }
              className="w-full rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-bg)] px-3 py-2 text-[14px] leading-relaxed text-[var(--ws-ink)] focus:outline-none focus:border-[var(--ws-brand)] disabled:opacity-60"
            />
            {loadingDraft && (
              <div className="mt-1 flex items-center gap-1.5 text-[12px] text-[var(--ws-muted)]">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>{t('workspace.chatImage.draftingHint', 'Drafting description with your chat AI…')}</span>
              </div>
            )}
          </div>
          <p className="text-[12px] text-[var(--ws-muted)]">
            {t(
              'workspace.chatImage.noTextNote',
              'By default the description asks for no text in the picture. You can edit it to add text.'
            )}
          </p>
        </div>

        {/* Aspect ratio selector (only supported shapes) */}
        <div className="space-y-1.5">
          <div className="text-[13px] font-medium text-[var(--ws-ink)]">
            {t('workspace.chatImage.shapeLabel', 'Shape')}
          </div>
          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t('workspace.chatImage.shapeLabel', 'Shape')}>
            {ratios.map((r) => {
              const selected = aspectRatio === r;
              return (
                <button
                  key={r}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={submitting}
                  onClick={() => setAspectRatio(r)}
                  className={`px-2.5 py-1 rounded-[8px] text-[12.5px] border transition-colors ${
                    selected
                      ? 'border-[var(--ws-brand)] bg-[var(--ws-brand)]/10 text-[var(--ws-brand)] font-medium'
                      : 'border-[var(--ws-line)] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]'
                  }`}
                >
                  {r}
                </button>
              );
            })}
          </div>
        </div>

        {/* Image AI & highest price */}
        <div className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-bg)] p-3 space-y-1.5 text-[12.5px]">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[var(--ws-muted)]">
              {t('workspace.chatImage.imageAiLabel', 'Picture AI')}
            </span>
            <span className="font-medium text-[var(--ws-ink)]" data-testid="chat-image-model-name">
              {config?.displayName ?? '…'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[var(--ws-muted)]">
              {t('workspace.chatImage.priceLabel', 'Highest price')}
            </span>
            <span className="font-medium text-[var(--ws-ink)]" data-testid="chat-image-max-price">
              {priceText}
            </span>
          </div>
          <div className="text-[11.5px] text-[var(--ws-muted)]">
            {t('workspace.chatImage.retentionNote', 'Pictures in chat are kept for 30 days. Deleting a conversation deletes its pictures.')}
          </div>
          {config?.noPaidImageAiConfigured && (
            <div className="pt-1 flex items-center justify-between gap-2 flex-wrap text-[12px] text-amber-800 dark:text-amber-300">
              <span>
                {t(
                  'workspace.chatImage.freeFallbackNote',
                  'No paid picture AI chosen yet — using the free 1:1 model.'
                )}
              </span>
              {canManageAiSettings && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onGoToAiSettings();
                  }}
                  className="underline font-medium text-[var(--ws-brand)]"
                >
                  {t('workspace.chat.goToAiSettings', 'Open Settings > AI')}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Error banner */}
        {(errorMsg || config?.storageFull) && (
          <div
            role="alert"
            className="rounded-[10px] border border-red-300/70 dark:border-red-800/70 bg-red-50/80 dark:bg-red-950/30 p-3 text-[12.5px] text-red-800 dark:text-red-200 space-y-1.5"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" strokeWidth={UI_ICON_STROKE} />
              <span>
                {errorMsg ||
                  t(
                    'workspace.chatImage.storageFull',
                    'Chat picture storage is full. Delete older conversations with pictures to free space before creating a new one.'
                  )}
              </span>
            </div>
            {(errorCode === 'WRONG_KEY' || errorCode === 'NO_CREDIT' || errorCode === 'NO_PERMISSION') &&
              canManageAiSettings && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onGoToAiSettings();
                  }}
                  className="underline font-medium"
                >
                  {t('workspace.chat.goToAiSettings', 'Open Settings > AI')}
                </button>
              )}
            {(errorCode === 'SPEND_LIMIT_EXCEEDED' || errorCode === 'FREE_QUOTA_EXHAUSTED') && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onGoToAiUsage();
                }}
                className="underline font-medium"
              >
                {t('workspace.usage.viewUsage', 'View usage')}
              </button>
            )}
          </div>
        )}

        {/* Action buttons */}
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {initialRequestText.trim() && onAnswerInTextOnly && (
            <button
              type="button"
              disabled={submitting}
              data-testid="chat-image-text-only-btn"
              onClick={() => {
                onClose();
                onAnswerInTextOnly(initialRequestText.trim());
              }}
              className="px-3.5 py-2 rounded-[10px] border border-[var(--ws-line)] text-[13.5px] font-medium text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] disabled:opacity-50"
            >
              {t('workspace.chatImage.answerInTextOnly', 'Answer in text only')}
            </button>
          )}
          <button
            type="button"
            disabled={loadingDraft || submitting || !prompt.trim() || Boolean(config?.storageFull)}
            data-testid="chat-image-create-btn"
            onClick={() => void handleGenerate()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-[10px] bg-[var(--ws-brand)] hover:brightness-95 text-[var(--ws-on-primary)] text-[13.5px] font-medium disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <Sparkles className="w-4 h-4" strokeWidth={UI_ICON_STROKE} />
            )}
            <span>
              {submitting
                ? t('workspace.chatImage.creating', 'Creating image…')
                : t('workspace.chatImage.createAction', 'Create image')}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
