import { useEffect, useRef, useState } from 'react';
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

/**
 * Approved prototype composer (`max-width: 740px`, `23px` border-radius, multiline textarea,
 * `+` attachment preview popover on left, model selector immediately left of circular `#126cc4` Send/Stop button).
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
  const plusBtnRef = useRef<HTMLButtonElement | null>(null);
  const sourcesRef = useRef<HTMLDivElement | null>(null);
  const modelBtnRef = useRef<HTMLButtonElement | null>(null);
  const modelMenuRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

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
      icon: <Paperclip className="w-[18px] h-[18px]" strokeWidth={1.75} />,
    },
    {
      key: 'media',
      label: t('workspace.composer.mediaLibrary', 'Media Library'),
      icon: <ImageIcon className="w-[18px] h-[18px]" strokeWidth={1.75} />,
    },
    {
      key: 'gdrive',
      label: t('workspace.composer.googleDrive', 'Connect Google Drive'),
      icon: <Cloud className="w-[18px] h-[18px]" strokeWidth={1.75} />,
      dividerBefore: true,
    },
    {
      key: 'other',
      label: t('workspace.composer.otherServices', 'Other services'),
      icon: <Link2 className="w-[18px] h-[18px]" strokeWidth={1.75} />,
    },
  ];

  return (
    <div className="relative w-full max-w-[740px] mx-auto">
      <form
        onSubmit={handleSubmit}
        className="bg-[var(--ws-surface)] border border-[var(--ws-line)] rounded-[23px] p-[12px] max-[480px]:p-[9px] shadow-[0_3px_13px_rgba(20,46,73,0.04)] focus-within:border-[var(--ws-brand)] transition-colors"
      >
        <textarea
          ref={textareaRef}
          value={draft}
          onChange={(e) => onDraftChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('workspace.composer.placeholder', 'Type a message…')}
          aria-label={t('workspace.composer.ariaLabel', 'Message')}
          className="block w-full resize-none outline-none bg-transparent text-[15px] leading-[1.5] text-[var(--ws-ink)] placeholder:text-[var(--ws-muted)] h-[66px] max-h-[25dvh] px-[9px] py-[6px]"
        />

        <div className="flex items-center flex-nowrap gap-[7px] mt-[4px]">
          <button
            ref={plusBtnRef}
            type="button"
            onClick={() => setIsSourcesOpen((prev) => !prev)}
            aria-label={t('workspace.composer.addSources', 'Add files or connect services')}
            title={t('workspace.composer.addSources', 'Add files or connect services')}
            aria-expanded={isSourcesOpen}
            className={`w-[38px] h-[38px] max-[480px]:w-[40px] max-[480px]:h-[40px] rounded-full flex items-center justify-center flex-none text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] transition-colors ${
              isSourcesOpen ? 'bg-[var(--ws-hover)]' : ''
            }`}
          >
            <Plus className="w-[22px] h-[22px]" strokeWidth={1.9} />
          </button>

          <div className="relative ml-auto">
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
              className={`inline-flex items-center gap-1.5 px-[10px] py-[7px] rounded-[9px] text-[14px] text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] disabled:opacity-50 transition-colors ${
                isModelOpen ? 'bg-[var(--ws-hover)]' : ''
              }`}
            >
              <span className="truncate max-w-[200px]">
                {models.find((m) => m.id === selectedModel)?.displayName || selectedModel}
              </span>
              <ChevronDown className="w-4 h-4 text-[var(--ws-muted)] shrink-0" />
            </button>

            {isModelOpen && (
              <div
                ref={modelMenuRef}
                role="listbox"
                aria-label={t('workspace.composer.modelLabel', 'Model')}
                className="absolute bottom-[calc(100%+10px)] right-0 z-30 w-[min(300px,calc(100vw-24px))] p-[6px] bg-[var(--ws-surface)] text-[var(--ws-ink)] border border-[var(--ws-line)] rounded-[16px] shadow-[0_6px_32px_rgba(10,28,52,0.14)]"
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
                      className={`w-full flex items-center justify-between gap-2 px-[11px] py-[9px] rounded-[10px] text-left transition-colors ${
                        active ? 'bg-[var(--ws-hover)] font-medium' : 'hover:bg-[var(--ws-hover)]'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-[14px] truncate">{m.displayName}</div>
                        <div className="text-[11px] font-mono text-[var(--ws-muted)] truncate">{m.id}</div>
                      </div>
                      {active && <Check className="w-4 h-4 text-[var(--ws-brand)] shrink-0" />}
                    </button>
                  );
                })}
                <div className="px-[11px] pt-[6px] pb-[4px] text-[11px] text-[var(--ws-muted)] border-t border-[var(--ws-line)] mt-1">
                  Cloudflare Workers AI · Free-first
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
              className="w-[38px] h-[38px] max-[480px]:w-[40px] max-[480px]:h-[40px] rounded-full flex items-center justify-center flex-none bg-red-600 hover:bg-red-700 text-white transition-colors"
            >
              <Square className="w-4 h-4 fill-current" />
            </button>
          ) : (
            <button
              type="submit"
              disabled={disabled || !draft.trim()}
              title={t('workspace.composer.send', 'Send message')}
              aria-label={t('workspace.composer.send', 'Send')}
              className="w-[38px] h-[38px] max-[480px]:w-[40px] max-[480px]:h-[40px] rounded-full flex items-center justify-center flex-none bg-[#126cc4] hover:bg-[#0f5ca8] disabled:opacity-45 disabled:cursor-not-allowed text-white transition-colors"
            >
              <ArrowUp className="w-[19px] h-[19px]" strokeWidth={2} />
            </button>
          )}
        </div>
      </form>

      {isSourcesOpen && (
        <div
          ref={sourcesRef}
          role="menu"
          aria-label={t('workspace.composer.sourcesMenu', 'Files and services')}
          className="absolute bottom-[calc(100%+7px)] left-0 z-30 w-[min(284px,calc(100vw-24px))] p-[6px] bg-[var(--ws-surface)] text-[var(--ws-ink)] border border-[var(--ws-line)] rounded-[16px] shadow-[0_6px_32px_rgba(10,28,52,0.14)]"
        >
          {previewItems.map((item) => (
            <div key={item.key}>
              {item.dividerBefore && <hr className="my-1 mx-1.5 border-t border-[var(--ws-line)]" />}
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setIsSourcesOpen(false);
                  onPreviewNotice(item.label);
                }}
                className="w-full flex items-center gap-[10px] px-[11px] py-[10px] rounded-[10px] text-[14px] text-left hover:bg-[var(--ws-hover)] transition-colors"
              >
                {item.icon}
                <span className="truncate">{item.label}</span>
              </button>
            </div>
          ))}
          <div className="px-[11px] pt-[6px] pb-[4px] text-[12px] text-[var(--ws-muted)]">
            {t('workspace.composer.previewNote', 'Preview · Attachments not yet enabled')}
          </div>
        </div>
      )}
    </div>
  );
}
