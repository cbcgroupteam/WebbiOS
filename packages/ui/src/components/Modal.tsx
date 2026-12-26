import * as React from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { cn } from '../lib/utils';
import { hasOpenPopover } from '../lib/popover-state';

export interface ModalProps {
  isOpen: boolean;
  onClose: () => void;
  title?: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
  bodyClassName?: string;
  maxWidth?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | '3xl' | '4xl' | '5xl';
  hideCloseButton?: boolean;
  closeLabel?: string;
}

export function Modal({
  isOpen,
  onClose,
  title,
  description,
  children,
  footer,
  className,
  bodyClassName,
  maxWidth = 'sm',
  hideCloseButton = false,
  closeLabel = 'Close',
}: ModalProps) {
  const titleId = React.useId();
  const dialogRef = React.useRef<HTMLDivElement>(null);
  const previousFocusRef = React.useRef<HTMLElement | null>(null);

  // Restore focus on close & focus dialog on open
  React.useEffect(() => {
    if (isOpen) {
      previousFocusRef.current = document.activeElement as HTMLElement | null;
      window.requestAnimationFrame(() => {
        if (dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
          dialogRef.current.focus();
        }
      });
    } else if (previousFocusRef.current) {
      const prev = previousFocusRef.current;
      previousFocusRef.current = null;
      if (document.contains(prev)) {
        prev.focus();
      }
    }
  }, [isOpen]);

  // Handle escape key — ignore if a nested menu/select popover is open
  React.useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !hasOpenPopover()) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // Prevent background scrolling when open
  React.useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const maxWidthClass = {
    sm: 'max-w-[420px]',
    md: 'max-w-[520px]',
    lg: 'max-w-lg',
    xl: 'max-w-xl',
    '2xl': 'max-w-2xl',
    '3xl': 'max-w-3xl',
    '4xl': 'max-w-4xl',
    '5xl': 'max-w-5xl',
  }[maxWidth];

  return createPortal(
    <div
      className="fixed inset-0 bg-black/40 z-[100] flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        tabIndex={-1}
        className={cn(
          "bg-[var(--ws-bg)] text-[var(--ws-ink)] rounded-[16px] shadow-[var(--ws-shadow-modal)] w-full relative flex flex-col max-h-[90dvh] outline-none",
          maxWidthClass,
          className
        )}
        onClick={(e) => e.stopPropagation()}
      >
        {(title || !hideCloseButton) && (
          <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-3">
            <div className="min-w-0 flex-1">
              {title && (
                <h2 id={titleId} className="text-[18px] font-semibold tracking-[-0.01em] text-[var(--ws-ink)] flex items-center gap-2">
                  {title}
                </h2>
              )}
              {description && (
                <p className="text-[14px] text-[var(--ws-muted)] mt-1">{description}</p>
              )}
            </div>
            {!hideCloseButton && (
              <button
                type="button"
                onClick={onClose}
                aria-label={closeLabel}
                className="w-[30px] h-[30px] ws-touch-icon rounded-[8px] flex items-center justify-center text-[var(--ws-ink)] hover:bg-[var(--ws-selected)] transition-colors flex-none"
              >
                <X className="h-[18px] w-[18px]" strokeWidth={1.75} />
              </button>
            )}
          </div>
        )}

        <div className={cn("px-6 py-2 overflow-y-auto flex-1 min-h-0 thin-scrollbar", bodyClassName)}>
          {children}
        </div>

        {footer && (
          <div className="px-6 pt-4 pb-5 flex justify-end gap-2 flex-wrap">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}

export const Dialog = Modal;
