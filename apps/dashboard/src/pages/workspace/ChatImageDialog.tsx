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
  onEnsureConversation: (titleHint?: string) => Promise<string | null>;
  onClose: () => void;
  onAnswerInTextOnly?: (requestText: string) => void;
  onImageStarted: (conversationId: string) => void;
  onGoToAiSettings: () => void;
  onGoToAiUsage: () => void;
}

const COVER_HINT_RE =
  /(?<!\p{L})(?:cover|thumbnail|banner|featured|hero|ảnh\s+đại\s+diện|ảnh\s+bìa|hình\s+đại\s+diện|hình\s+bìa)(?!\p{L})/iu;

function pickDefaultRatio(ratios: readonly string[], isCover: boolean): string {
  if (isCover) {
    if (ratios.includes('16:9')) return '16:9';
    if (ratios.includes('3:2')) return '3:2';
  }
  if (ratios.includes('1:1')) return '1:1';
  return ratios[0] ?? '1:1';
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

  const [prompt, setPrompt] = useState('');
  const [aspectRatio, setAspectRatio] = useState('1:1');
  const [config, setConfig] = useState<AiChatImageConfig | null>(null);
  const [useFreeFallback, setUseFreeFallback] = useState(false);
  const [loadingDraft, setLoadingDraft] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const idempotencyKeyRef = useRef<string>(createIdempotencyKey('chatimg'));
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // A17: Escape closes the dialog (when not submitting)
  // C3: Picture-specific MODEL_UNAVAILABLE copy names Settings > AI only (never "in the chat menu").
  const translatePictureDialogError = (code?: string | null, fallback?: string): string => {
    if (code === 'MODEL_UNAVAILABLE') {
      return t(
        'workspace.chatImage.modelUnavailableInSettings',
        'The chosen picture AI is currently unavailable. Check or choose another picture AI in Settings > AI.'
      );
    }
    if (code === 'NOT_FOUND' || code === 'ROUTE_NOT_FOUND' || code === 'APP_ROUTE_NOT_FOUND') {
      return t(
        'workspace.chatImage.olderAiServicesUpdateNeeded',
        'Your installed AI Services version does not support creating pictures in chat yet. Update AI Services in Updates to use this feature.'
      );
    }
    return translateAiError(t, code, fallback);
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    // A7: Always clear previous picture's description immediately on open
    setPrompt('');
    setConfig(null);
    setUseFreeFallback(false);
    setErrorCode(null);
    setErrorMsg(null);
    setSubmitting(false);
    idempotencyKeyRef.current = createIdempotencyKey('chatimg');

    const focusTimer = window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 30);

    const load = async () => {
      setLoadingDraft(true);
      try {
        const trimmedReq = initialRequestText.trim();
        const isCoverHint = COVER_HINT_RE.test(trimmedReq.normalize('NFC'));

        if (initialPrompt && initialPrompt.trim()) {
          // "Edit and make again" path: keep user's previous prompt for this remake, load config only
          setPrompt(initialPrompt);
          const cfg = conversationId
            ? await aiWorkspaceService.getChatImageConfig(conversationId)
            : await aiWorkspaceService.getGlobalChatImageConfig();
          if (cancelled) return;
          setConfig(cfg);
          const ratios = cfg.supportedAspectRatios;
          setAspectRatio(
            initialAspectRatio && ratios.includes(initialAspectRatio)
              ? initialAspectRatio
              : pickDefaultRatio(ratios, isCoverHint)
          );
        } else if (!conversationId && !trimmedReq) {
          // A16 & B6: "+" without any text in a new chat skips the draft and leaves no conversation.
          const cfg = await aiWorkspaceService.getGlobalChatImageConfig();
          if (cancelled) return;
          setConfig(cfg);
          setPrompt('');
          setAspectRatio(pickDefaultRatio(cfg.supportedAspectRatios, isCoverHint));
        } else if (!conversationId && trimmedReq) {
          // B6: In a new chat or Timeline with text, draft with AI via POST /v1/images/draft without creating a conversation.
          const res = await aiWorkspaceService.draftStandaloneChatImagePrompt({
            requestText: trimmedReq,
            modelId: selectedTextModel,
            language: isVi ? 'vi' : 'en',
          });
          if (cancelled) return;
          setPrompt(res.prompt);
          setConfig(res.imageConfig);
          setAspectRatio(
            res.suggestedAspectRatio || pickDefaultRatio(res.imageConfig.supportedAspectRatios, res.isCover)
          );
        } else if (conversationId) {
          // Existing conversation: draft description using the chat's text model (ordinary text call, zero image cost)
          const res = await aiWorkspaceService.draftChatImagePrompt(conversationId, {
            requestText: trimmedReq,
            modelId: selectedTextModel,
            language: isVi ? 'vi' : 'en',
          });
          if (cancelled) return;
          setPrompt(res.prompt);
          setConfig(res.imageConfig);
          setAspectRatio(
            res.suggestedAspectRatio || pickDefaultRatio(res.imageConfig.supportedAspectRatios, res.isCover)
          );
        }
      } catch (err) {
        if (cancelled) return;
        const code = (err as { errorCode?: string })?.errorCode ?? null;
        setErrorCode(code);
        setErrorMsg(translatePictureDialogError(code, err instanceof Error ? err.message : undefined));
        // A7: On failed draft, show the user's own request sentence (never previous picture's description)
        setPrompt(initialRequestText.trim());
        // Still attempt to load image config so picture AI / price / ratios are visible
        try {
          const fallbackCfg = conversationId
            ? await aiWorkspaceService.getChatImageConfig(conversationId)
            : await aiWorkspaceService.getGlobalChatImageConfig();
          if (!cancelled) {
            setConfig(fallbackCfg);
            setAspectRatio(
              pickDefaultRatio(
                fallbackCfg.supportedAspectRatios,
                COVER_HINT_RE.test(initialRequestText.normalize('NFC'))
              )
            );
          }
        } catch {
          // ignore
        }
      } finally {
        if (!cancelled) {
          setLoadingDraft(false);
          window.requestAnimationFrame(() => textareaRef.current?.focus());
        }
      }
    };

    void load();
    return () => {
      cancelled = true;
      window.clearTimeout(focusTimer);
    };
  }, [open, conversationId, initialRequestText, initialPrompt, initialAspectRatio, selectedTextModel, isVi]);

  if (!open) return null;

  const activeIsFree = useFreeFallback || Boolean(config?.isFree);
  const activeDisplayName = useFreeFallback
    ? config?.freeFallback?.displayName ?? 'FLUX.1 Schnell (Workers AI)'
    : config?.displayName ?? '…';
  const activeProviderId = useFreeFallback
    ? config?.freeFallback?.providerId ?? 'cloudflare-workers-ai'
    : config?.providerId;
  const activeModelId = useFreeFallback
    ? config?.freeFallback?.modelId ?? '@cf/black-forest-labs/flux-1-schnell'
    : config?.modelId;
  const activeMaxCostUsd = activeIsFree ? 0 : (config?.maxEstimatedCostUsd ?? 0);
  const ratios = useFreeFallback
    ? (config?.freeFallback?.supportedAspectRatios ?? ['1:1'])
    : (config?.supportedAspectRatios ?? ['1:1']);
  const effectiveAspectRatio = ratios.includes(aspectRatio) ? aspectRatio : (ratios[0] ?? '1:1');

  const blockedByUnavailableModel = Boolean(config?.configuredModelUnavailable) && !useFreeFallback;

  const handleGenerate = async () => {
    if (submitting || loadingDraft || !prompt.trim() || blockedByUnavailableModel) return;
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
      let convId = conversationId;
      if (!convId) {
        // A16: Create conversation only on explicit submit, named after the request (never "New chat")
        const titleHint =
          initialRequestText.trim() ||
          prompt.trim() ||
          t('workspace.chatImage.dialogTitle', 'Create image');
        convId = await onEnsureConversation(titleHint);
      }
      if (!convId) {
        setSubmitting(false);
        return;
      }
      await aiWorkspaceService.createChatImage(
        convId,
        {
          prompt: prompt.trim(),
          aspectRatio: effectiveAspectRatio,
          userMessageText: initialRequestText.trim() || undefined,
          expectedProviderId: activeProviderId,
          expectedModelId: activeModelId,
          expectedMaxCostUsd: activeMaxCostUsd,
          useFreeFallback,
        },
        idempotencyKeyRef.current
      );
      onImageStarted(convId);
      onClose();
    } catch (err) {
      const code = (err as { errorCode?: string })?.errorCode ?? null;
      setErrorCode(code);
      if (code === 'IMAGE_CONFIG_CHANGED') {
        // A12: Refresh config and show new values before paying
        setErrorMsg(
          t(
            'workspace.chatImage.configChanged',
            'Picture AI or price changed in Settings > AI. Please review the updated details and press Create image again.'
          )
        );
        try {
          const fresh = conversationId
            ? await aiWorkspaceService.getChatImageConfig(conversationId)
            : await aiWorkspaceService.getGlobalChatImageConfig();
          setConfig(fresh);
          setUseFreeFallback(false);
          idempotencyKeyRef.current = createIdempotencyKey('chatimg');
        } catch {
          // ignore
        }
      } else if (code === 'CHAT_IMAGE_STORAGE_FULL') {
        setErrorMsg(
          t(
            'workspace.chatImage.storageFull',
            'Chat picture storage is full. Delete older conversations with pictures to free space before creating a new one.'
          )
        );
      } else {
        setErrorMsg(translatePictureDialogError(code, err instanceof Error ? err.message : undefined));
      }
      setSubmitting(false);
    }
  };

  const priceText = !config
    ? '…'
    : activeIsFree
      ? t('workspace.composer.tierFree', 'Free')
      : t('workspace.chatImage.maxPrice', 'Up to {{price}}', {
          price: formatUsdAmount(activeMaxCostUsd, locale),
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
              ref={textareaRef}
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
              const selected = effectiveAspectRatio === r;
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
              {activeDisplayName}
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

          {/* A12: Explicit unavailability error + free model choice */}
          {config?.configuredModelUnavailable && (
            <div
              role="alert"
              data-testid="chat-image-unavailable-notice"
              className="pt-1.5 space-y-1.5 text-[12px] text-amber-800 dark:text-amber-300"
            >
              <div className="flex items-start gap-1.5">
                <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" strokeWidth={UI_ICON_STROKE} />
                <span>
                  {translatePictureDialogError(config.errorCode, config.errorMessage ?? undefined)}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-3">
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
                <button
                  type="button"
                  data-testid="chat-image-use-free-btn"
                  onClick={() => setUseFreeFallback((v) => !v)}
                  className="underline font-medium text-[var(--ws-ink)]"
                >
                  {useFreeFallback
                    ? t('workspace.chatImage.usingFreeFallback', 'Using free 1:1 model')
                    : t('workspace.chatImage.useFreeFallback', 'Use free 1:1 model instead')}
                </button>
              </div>
            </div>
          )}

          {!config?.configuredModelUnavailable && config?.noPaidImageAiConfigured && (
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
            disabled={
              loadingDraft ||
              submitting ||
              !prompt.trim() ||
              Boolean(config?.storageFull) ||
              blockedByUnavailableModel
            }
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
