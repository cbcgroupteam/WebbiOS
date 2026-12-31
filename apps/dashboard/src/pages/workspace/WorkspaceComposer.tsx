import { UI_ICON_STROKE } from '@webbios/ui';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, Check, ChevronDown, Cloud, Image as ImageIcon, Link2, Paperclip, Plus, Square } from 'lucide-react';
import type { AiModelItem } from '../../services/aiWorkspaceService';

interface WorkspaceComposerProps {
  draft: string;
  onDraftChange: (value: string) => void;
  models: AiModelItem[];
  selectedModel: string;
  onSelectModel: (modelId: string) => void;
  isGenerating: boolean;
  disabled?: boolean;
  onSend: () => void;
  onStop: () => void;
  onPreviewNotice: (title: string) => void;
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
  onSelectModel,
  isGenerating,
  disabled,
  onSend,
  onStop,
  onPreviewNotice,
}: WorkspaceComposerProps) {
  const { t } = useTranslation();
  const [isSourcesOpen, setIsSourcesOpen] = useState(false);
  const [isModelOpen, setIsModelOpen] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const plusBtnRef = useRef<HTMLButtonElement | null>(null);
  const sourcesRef = useRef<HTMLDivElement | null>(null);
  const modelBtnRef = useRef<HTMLButtonElement | null>(null);
  const modelMenuRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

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

  const activeModelLabel =
    models.find((m) => m.id === selectedModel)?.displayName || selectedModel;

  return (
    <div className="relative w-full max-w-[760px] mx-auto">
      <form
        onSubmit={handleSubmit}
        className={`grid grid-cols-[auto_1fr_auto] bg-[var(--ws-surface)] border border-[var(--ws-line)] rounded-[26px] shadow-[0_2px_12px_rgba(0,0,0,0.06)] dark:shadow-[0_2px_12px_rgba(0,0,0,0.28)] focus-within:border-[#d0d7de] dark:focus-within:border-[#4b5563] transition-colors ${
          isExpanded
            ? 'items-end gap-y-2 gap-x-1.5 px-[12px] pt-[12px] pb-[8px]'
            : 'items-center gap-x-1.5 px-[10px] py-[8px]'
        }`}
      >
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

        <textarea
          ref={textareaRef}
          rows={1}
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('workspace.composer.placeholder', 'Type a message…')}
          aria-label={t('workspace.composer.ariaLabel', 'Message')}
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
          <div className="relative">
            <button
              ref={modelBtnRef}
              type="button"
              disabled={isGenerating}
              onClick={() => {
                setIsSourcesOpen(false);
                setIsModelOpen((prev) => !prev);
              }}
              aria-label={t('workspace.composer.modelLabel', 'Model')}
              aria-haspopup="listbox"
              aria-expanded={isModelOpen}
              className={`inline-flex items-center gap-1 px-[10px] py-[6px] rounded-full text-[13px] text-[var(--ws-muted)] hover:text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] disabled:opacity-50 transition-colors ${
                isModelOpen ? 'bg-[var(--ws-hover)] text-[var(--ws-ink)]' : ''
              }`}
            >
              <span className="truncate max-w-[165px] max-[480px]:max-w-[110px]">{activeModelLabel}</span>
              <ChevronDown className="w-3.5 h-3.5 text-[var(--ws-muted)] shrink-0" strokeWidth={UI_ICON_STROKE} />
            </button>

            {isModelOpen && (
              <div
                ref={modelMenuRef}
                role="listbox"
                aria-label={t('workspace.composer.modelLabel', 'Model')}
                className="absolute bottom-[calc(100%+10px)] right-0 z-30 w-[min(300px,calc(100vw-24px))] p-[6px] bg-[var(--ws-surface)] text-[var(--ws-ink)] border border-[var(--ws-line)] rounded-[14px] shadow-[0_8px_30px_rgba(0,0,0,0.12)]"
              >
                {models.map((m) => {
                  const active = m.id === selectedModel;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      onClick={() => {
                        onSelectModel(m.id);
                        setIsModelOpen(false);
                      }}
                      className={`w-full flex items-center justify-between gap-2 px-[10px] py-[8px] rounded-[9px] text-left transition-colors ${
                        active ? 'bg-[var(--ws-hover)] font-medium' : 'hover:bg-[var(--ws-hover)]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-[13.5px] truncate">{m.displayName}</div>
                        <div className="text-[11px] font-mono text-[var(--ws-muted)] truncate">{m.id}</div>
                      </div>
                      {active && <Check className="w-4 h-4 text-[var(--ws-brand)] shrink-0" strokeWidth={UI_ICON_STROKE} />}
                    </button>
                  );
                })}
                <div className="px-[10px] pt-[6px] pb-[4px] text-[11px] text-[var(--ws-muted)] border-t border-[var(--ws-line)] mt-1">
                  {t('workspace.composer.modelFooter', 'Configured in Settings > AI')}
                </div>
              </div>
            )}
          </div>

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
