import { UI_ICON_STROKE } from '@webbios/ui';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import {
  AlertCircle,
  ArrowUp,
  Check,
  ChevronDown,
  Cloud,
  Image as ImageIcon,
  Link2,
  Paperclip,
  Plus,
  Square,
} from 'lucide-react';
import type { AiModelItem } from '../../services/aiWorkspaceService';

interface WorkspaceComposerProps {
  draft: string;
  onDraftChange: (value: string) => void;
  models: AiModelItem[];
  selectedModel: string;
  settingsDefaultChatModel?: string;
  isFollowingSettings?: boolean;
  activeModelUnavailable?: boolean;
  canManageAiSettings?: boolean;
  onSelectModel: (modelId: string) => void;
  onFollowSettings?: () => void;
  onAddAiModel?: () => void;
  isGenerating: boolean;
  disabled?: boolean;
  onSend: () => void;
  onStop: () => void;
  onPreviewNotice: (title: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  headerSlot?: ReactNode;
  submitLabel?: string;
  hideSourcesButton?: boolean;
  hideModelSelector?: boolean;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
}

const SINGLE_LINE_HEIGHT_PX = 24;
const MAX_TEXTAREA_HEIGHT_PX = 200;

/**
 * Compact adaptive Workspace composer (ChatGPT-inspired):
 * - Starts as a sleek single-row pill (`rounded-[26px]`).
 * - Expands automatically into a stacked multiline layout as text wraps or newlines are added,
 *   capped at `200px` with internal scrolling so it never grows unbounded.
 * - Uses CSS Grid placement so `<textarea>` never remounts and preserves focus/caret.
 */
export function WorkspaceComposer({
  draft,
  onDraftChange,
  models,
  selectedModel,
  settingsDefaultChatModel,
  isFollowingSettings = true,
  activeModelUnavailable = false,
  canManageAiSettings = false,
  onSelectModel,
  onFollowSettings,
  onAddAiModel,
  isGenerating,
  disabled,
  onSend,
  onStop,
  onPreviewNotice,
  placeholder,
  ariaLabel,
  headerSlot,
  submitLabel,
  hideSourcesButton = false,
  hideModelSelector = false,
  inputRef,
}: WorkspaceComposerProps) {
  const { t } = useTranslation();
  const [isSourcesOpen, setIsSourcesOpen] = useState(false);
  const [isModelOpen, setIsModelOpen] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const plusBtnRef = useRef<HTMLButtonElement | null>(null);
  const sourcesRef = useRef<HTMLDivElement | null>(null);
  const modelBtnRef = useRef<HTMLButtonElement | null>(null);
  const modelMenuRef = useRef<HTMLDivElement | null>(null);
  const internalTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = inputRef ?? internalTextareaRef;

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!draft) {
      el.style.height = `${SINGLE_LINE_HEIGHT_PX}px`;
      if (isExpanded) setIsExpanded(false);
      return;
    }
    el.style.height = 'auto';
    const nextHeight = Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT_PX);
    el.style.height = `${Math.max(SINGLE_LINE_HEIGHT_PX, nextHeight)}px`;

    const shouldExpand = draft.includes('\n') || el.scrollHeight > 38;
    if (shouldExpand && !isExpanded) {
      setIsExpanded(true);
    } else if (!shouldExpand && isExpanded && draft.length < 48) {
      setIsExpanded(false);
    }
  }, [draft, isExpanded]);

  useEffect(() => {
    if (!isSourcesOpen && !isModelOpen) return;
    const handleOutside = (e: PointerEvent) => {
      if (
        isSourcesOpen &&
        sourcesRef.current &&
        !sourcesRef.current.contains(e.target as Node) &&
        plusBtnRef.current &&
        !plusBtnRef.current.contains(e.target as Node)
      ) {
        setIsSourcesOpen(false);
      }
      if (
        isModelOpen &&
        modelMenuRef.current &&
        !modelMenuRef.current.contains(e.target as Node) &&
        modelBtnRef.current &&
        !modelBtnRef.current.contains(e.target as Node)
      ) {
        setIsModelOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (isSourcesOpen) {
          setIsSourcesOpen(false);
          plusBtnRef.current?.focus();
        }
        if (isModelOpen) {
          setIsModelOpen(false);
          modelBtnRef.current?.focus();
        }
      }
    };
    document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [isSourcesOpen, isModelOpen]);

  // Focus active/first menu item when the model menu opens (S4-6 keyboard accessibility)
  useEffect(() => {
    if (!isModelOpen) return;
    const menu = modelMenuRef.current;
    if (!menu) return;
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button[data-model-menu-item="true"]'));
    if (items.length === 0) return;
    const activeItem = items.find((b) => b.getAttribute('aria-checked') === 'true') ?? items[0];
    activeItem.focus();
  }, [isModelOpen]);

  const handleModelMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const menu = modelMenuRef.current;
    if (!menu) return;
    const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button[data-model-menu-item="true"]'));
    if (items.length === 0) return;
    const currentIdx = items.indexOf(document.activeElement as HTMLButtonElement);

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      items[(currentIdx + 1 + items.length) % items.length].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      items[(currentIdx - 1 + items.length) % items.length].focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      items[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      items[items.length - 1].focus();
    } else if (e.key === 'Tab') {
      setIsModelOpen(false);
    }
  };

  const handleModelTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setIsSourcesOpen(false);
      setIsModelOpen(true);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!isGenerating && !disabled && draft.trim()) {
        onSend();
      }
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isGenerating) {
      onStop();
      return;
    }
    if (!disabled && draft.trim()) {
      onSend();
    }
  };

  const previewItems = [
    {
      key: 'attach',
      label: t('workspace.composer.attachFiles', 'Attach images and files'),
      icon: <Paperclip className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={UI_ICON_STROKE} />,
    },
    {
      key: 'media',
      label: t('workspace.composer.mediaLibrary', 'Media Library'),
      icon: <ImageIcon className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={UI_ICON_STROKE} />,
    },
    {
      key: 'gdrive',
      label: t('workspace.composer.googleDrive', 'Connect Google Drive'),
      icon: <Cloud className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={UI_ICON_STROKE} />,
      dividerBefore: true,
    },
    {
      key: 'other',
      label: t('workspace.composer.otherServices', 'Other services'),
      icon: <Link2 className="w-[16px] h-[16px] text-[var(--ws-icon)]" strokeWidth={UI_ICON_STROKE} />,
    },
  ];

  const activeModelMatch = models.find((m) => m.id === selectedModel);
  const activeModelLabel = activeModelMatch?.displayName || selectedModel;
  const settingsModelId = settingsDefaultChatModel || models[0]?.id || selectedModel;
  const settingsModelLabel = models.find((m) => m.id === settingsModelId)?.displayName || settingsModelId;

  // S4-6 #5: Mark fixed conversation model as unavailable if it cannot answer right now
  const isFixedUnavailable = !isFollowingSettings && (activeModelUnavailable || !activeModelMatch);

  return (
    <div className="relative w-full max-w-[760px] mx-auto">
      <form
        onSubmit={handleSubmit}
        className={`bg-[var(--ws-surface)] border border-[var(--ws-line)] rounded-[26px] shadow-[0_2px_12px_rgba(0,0,0,0.06)] dark:shadow-[0_2px_12px_rgba(0,0,0,0.28)] focus-within:border-[#d0d7de] dark:focus-within:border-[#4b5563] transition-colors ${
          headerSlot ? 'px-[12px] pt-[10px] pb-[8px]' : ''
        }`}
      >
        {headerSlot && <div className="mb-1.5">{headerSlot}</div>}
        <div
          className={`grid grid-cols-[auto_1fr_auto] ${
            isExpanded
              ? `items-end gap-y-2 gap-x-1.5 ${headerSlot ? '' : 'px-[12px] pt-[12px] pb-[8px]'}`
              : `items-center gap-x-1.5 ${headerSlot ? '' : 'px-[10px] py-[8px]'}`
          }`}
        >
        {!hideSourcesButton ? (
        <button
          ref={plusBtnRef}
          type="button"
          onClick={() => setIsSourcesOpen((prev) => !prev)}
          aria-label={t('workspace.composer.addSources', 'Add files or connect services')}
          title={t('workspace.composer.addSources', 'Add files or connect services')}
          aria-expanded={isSourcesOpen}
          className={`col-start-1 ${
            isExpanded ? 'row-start-2' : 'row-start-1'
          } w-[34px] h-[34px] rounded-full flex items-center justify-center flex-none text-[var(--ws-icon)] hover:text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors ${
            isSourcesOpen ? 'bg-[var(--ws-hover)] text-[var(--ws-ink)]' : ''
          }`}
        >
          <Plus className="w-[19px] h-[19px]" strokeWidth={UI_ICON_STROKE} />
        </button>
        ) : (
          <span className="col-start-1" />
        )}

        <textarea
          ref={textareaRef}
          rows={1}
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder ?? t('workspace.composer.placeholder', 'Type a message…')}
          aria-label={ariaLabel ?? t('workspace.composer.ariaLabel', 'Message')}
          style={{ maxHeight: `${MAX_TEXTAREA_HEIGHT_PX}px` }}
          className={`${
            isExpanded ? 'col-span-3 row-start-1 px-[6px]' : 'col-start-2 row-start-1 px-[4px]'
          } block w-full min-w-0 resize-none outline-none bg-transparent text-[15px] leading-[1.5] text-[var(--ws-ink)] placeholder:text-[var(--ws-muted)]/85 overflow-y-auto`}
        />

        <div
          className={`col-start-3 ${
            isExpanded ? 'row-start-2 justify-self-end' : 'row-start-1'
          } flex items-center flex-nowrap gap-[6px]`}
        >
          {!hideModelSelector && (
          <div className="relative">
            <button
              ref={modelBtnRef}
              type="button"
              disabled={isGenerating}
              onClick={() => {
                setIsSourcesOpen(false);
                setIsModelOpen((prev) => !prev);
              }}
              onKeyDown={handleModelTriggerKeyDown}
              aria-label={t('workspace.composer.modelLabel', 'Model')}
              aria-haspopup="menu"
              aria-expanded={isModelOpen}
              className={`inline-flex items-center gap-1 px-[10px] py-[6px] rounded-full text-[13px] hover:bg-[var(--ws-hover)] disabled:opacity-50 transition-colors ${
                isFixedUnavailable
                  ? 'text-amber-700 dark:text-amber-400'
                  : 'text-[var(--ws-muted)] hover:text-[var(--ws-ink)]'
              } ${isModelOpen ? 'bg-[var(--ws-hover)] text-[var(--ws-ink)]' : ''}`}
            >
              {isFixedUnavailable && <AlertCircle className="w-3.5 h-3.5 shrink-0" strokeWidth={UI_ICON_STROKE} />}
              <span className="truncate max-w-[165px] max-[480px]:max-w-[115px]">
                {activeModelLabel}
                {isFixedUnavailable ? ` · ${t('workspace.composer.modelUnavailable', 'Not available')}` : ''}
              </span>
              <ChevronDown className="w-3.5 h-3.5 text-[var(--ws-muted)] shrink-0" strokeWidth={UI_ICON_STROKE} />
            </button>

            {isModelOpen && (
              <div
                ref={modelMenuRef}
                role="menu"
                aria-label={t('workspace.composer.modelLabel', 'Model')}
                onKeyDown={handleModelMenuKeyDown}
                className="absolute bottom-[calc(100%+10px)] right-0 z-30 w-[min(300px,calc(100vw-24px))] p-[6px] bg-[var(--ws-surface)] text-[var(--ws-ink)] border border-[var(--ws-line)] rounded-[14px] shadow-[0_8px_30px_rgba(0,0,0,0.12)]"
              >
                {/* S4-3 & S4-6 #4: First row is always "Follow Settings (model name)" */}
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={isFollowingSettings}
                  data-model-menu-item="true"
                  onClick={() => {
                    onFollowSettings?.();
                    setIsModelOpen(false);
                    modelBtnRef.current?.focus();
                  }}
                  className={`w-full flex items-center justify-between gap-2 px-[10px] py-[8px] rounded-[9px] text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ws-brand)] ${
                    isFollowingSettings ? 'bg-[var(--ws-hover)] font-medium' : 'hover:bg-[var(--ws-hover)]'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-[13.5px] truncate">
                      {t('workspace.composer.followSettings', 'Follow Settings ({{model}})', {
                        model: settingsModelLabel,
                      })}
                    </div>
                  </div>
                  {isFollowingSettings && (
                    <Check className="w-4 h-4 text-[var(--ws-brand)] shrink-0" strokeWidth={UI_ICON_STROKE} />
                  )}
                </button>

                {models.length > 0 && <hr className="my-[5px] mx-[6px] border-t border-[var(--ws-line)]" />}

                {/* S4-6 #2 & #4: Only models that can answer now; show Free / Paid instead of technical model ID */}
                {models.map((m) => {
                  const active = !isFollowingSettings && m.id === selectedModel;
                  const isPaid =
                    m.pricingTier === 'paid' ||
                    (m.pricingTier !== 'free' && m.providerId !== 'cloudflare-workers-ai');
                  return (
                    <button
                      key={m.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      data-model-menu-item="true"
                      onClick={() => {
                        onSelectModel(m.id);
                        setIsModelOpen(false);
                        modelBtnRef.current?.focus();
                      }}
                      className={`w-full flex items-center justify-between gap-2 px-[10px] py-[8px] rounded-[9px] text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ws-brand)] ${
                        active ? 'bg-[var(--ws-hover)] font-medium' : 'hover:bg-[var(--ws-hover)]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-[13.5px] truncate">{m.displayName}</div>
                        <div className="text-[11px] text-[var(--ws-muted)] truncate">
                          {isPaid
                            ? t('workspace.composer.tierPaid', 'Paid')
                            : t('workspace.composer.tierFree', 'Free')}
                        </div>
                      </div>
                      {active && (
                        <Check className="w-4 h-4 text-[var(--ws-brand)] shrink-0" strokeWidth={UI_ICON_STROKE} />
                      )}
                    </button>
                  );
                })}

                {/* S4-6 #1: Real button "Add a new AI model" linking to Settings > AI (hidden if user cannot manage AI settings) */}
                {canManageAiSettings && onAddAiModel && (
                  <>
                    <hr className="my-[5px] mx-[6px] border-t border-[var(--ws-line)]" />
                    <button
                      type="button"
                      role="menuitem"
                      data-model-menu-item="true"
                      onClick={() => {
                        setIsModelOpen(false);
                        onAddAiModel();
                      }}
                      className="w-full flex items-center gap-2 px-[10px] py-[8px] rounded-[9px] text-left text-[13px] font-medium text-[var(--ws-brand)] hover:bg-[var(--ws-hover)] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ws-brand)]"
                    >
                      <Plus className="w-4 h-4 shrink-0" strokeWidth={UI_ICON_STROKE} />
                      <span className="truncate">{t('workspace.composer.addNewModel', 'Add a new AI model')}</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
          )}

          {isGenerating ? (
            <button
              type="button"
              onClick={onStop}
              title={t('workspace.composer.stop', 'Stop generation')}
              aria-label={t('workspace.composer.stop', 'Stop generation')}
              className="w-[34px] h-[34px] rounded-full flex items-center justify-center flex-none bg-red-600 hover:bg-red-700 text-white transition-colors"
            >
              <Square className="w-3.5 h-3.5 fill-current" />
            </button>
          ) : submitLabel ? (
            <button
              type="submit"
              disabled={disabled || !draft.trim()}
              className="h-[34px] px-3.5 rounded-full inline-flex items-center justify-center flex-none bg-[var(--ws-brand)] hover:brightness-95 disabled:opacity-35 disabled:cursor-not-allowed text-[var(--ws-on-primary)] text-[13.5px] font-medium whitespace-nowrap transition-colors"
            >
              {submitLabel}
            </button>
          ) : (
            <button
              type="submit"
              disabled={disabled || !draft.trim()}
              title={t('workspace.composer.send', 'Send message')}
              aria-label={t('workspace.composer.send', 'Send')}
              className="w-[34px] h-[34px] rounded-full flex items-center justify-center flex-none bg-[#126cc4] hover:bg-[#0f5ca8] disabled:opacity-35 disabled:cursor-not-allowed text-white transition-colors"
            >
              <ArrowUp className="w-[17px] h-[17px]" strokeWidth={UI_ICON_STROKE} />
            </button>
          )}
        </div>
        </div>
      </form>

      {isSourcesOpen && (
        <div
          ref={sourcesRef}
          role="menu"
          aria-label={t('workspace.composer.sourcesMenu', 'Files and services')}
          className="absolute bottom-[calc(100%+8px)] left-0 z-30 w-[min(272px,calc(100vw-24px))] p-[6px] bg-[var(--ws-surface)] text-[var(--ws-ink)] border border-[var(--ws-line)] rounded-[14px] shadow-[0_8px_30px_rgba(0,0,0,0.12)]"
        >
          {previewItems.map((item) => (
            <div key={item.key}>
              {item.dividerBefore && <hr className="my-[6px] mx-[6px] border-t border-[var(--ws-line)]" />}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setIsSourcesOpen(false);
                  onPreviewNotice(item.label);
                }}
                className="w-full min-h-[34px] flex items-center gap-[10px] px-[10px] py-[6px] rounded-[9px] text-[13.5px] text-[var(--ws-nav-ink)] hover:text-[var(--ws-ink)] text-left hover:bg-[var(--ws-hover)] transition-colors"
              >
                {item.icon}
                <span className="truncate">{item.label}</span>
              </button>
            </div>
          ))}
          <hr className="my-[6px] mx-[6px] border-t border-[var(--ws-line)]" />
          <div className="px-[10px] pt-[2px] pb-[4px] text-[11.5px] text-[var(--ws-muted)]">
            {t('workspace.composer.previewNote', 'Preview · Attachments not yet enabled')}
          </div>
        </div>
      )}
    </div>
  );
}
