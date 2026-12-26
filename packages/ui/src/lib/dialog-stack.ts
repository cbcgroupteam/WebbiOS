import * as React from 'react';
import { hasOpenPopover } from './popover-state';

const dialogStack: string[] = [];

export function pushDialog(id: string): void {
  const existingIdx = dialogStack.indexOf(id);
  if (existingIdx !== -1) {
    dialogStack.splice(existingIdx, 1);
  }
  dialogStack.push(id);
}

export function removeDialog(id: string): void {
  const idx = dialogStack.indexOf(id);
  if (idx !== -1) {
    dialogStack.splice(idx, 1);
  }
}

export function isTopDialog(id: string): boolean {
  return dialogStack.length > 0 && dialogStack[dialogStack.length - 1] === id;
}

export function getDialogStackDepth(): number {
  return dialogStack.length;
}

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'textarea:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return nodes.filter((el) => {
    if (el.hasAttribute('disabled') || el.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return el.getClientRects().length > 0;
  });
}

export interface UseDialogBehaviorOptions {
  isOpen: boolean;
  containerRef: React.RefObject<HTMLElement | null>;
  onEscape: () => void;
  restoreFocus?: boolean;
}

/**
 * Shared dialog stack, top-most Escape handling, Tab/Shift+Tab focus trap,
 * initial focus placement, and focus restoration on close.
 */
export function useDialogBehavior({
  isOpen,
  containerRef,
  onEscape,
  restoreFocus = true,
}: UseDialogBehaviorOptions): void {
  const dialogId = React.useId();
  const onEscapeRef = React.useRef(onEscape);
  onEscapeRef.current = onEscape;

  const previousFocusRef = React.useRef<HTMLElement | null>(null);

  React.useEffect(() => {
    if (!isOpen) return;

    previousFocusRef.current = document.activeElement as HTMLElement | null;
    pushDialog(dialogId);

    const rafId = window.requestAnimationFrame(() => {
      const container = containerRef.current;
      if (!container || !isTopDialog(dialogId)) return;
      if (container.contains(document.activeElement)) return;
      const focusables = getFocusableElements(container);
      const preferred =
        container.querySelector<HTMLElement>('[data-autofocus="true"]') ||
        focusables[0] ||
        container;
      preferred.focus();
    });

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!isTopDialog(dialogId)) return;

      if (e.key === 'Escape') {
        if (e.defaultPrevented || hasOpenPopover()) return;
        e.preventDefault();
        e.stopPropagation();
        onEscapeRef.current();
        return;
      }

      if (e.key === 'Tab') {
        if (hasOpenPopover()) return;
        const container = containerRef.current;
        if (!container) return;
        const focusables = getFocusableElements(container);
        if (focusables.length === 0) {
          e.preventDefault();
          container.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;

        if (e.shiftKey) {
          if (!active || active === first || !container.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (!active || active === last || !container.contains(active)) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener('keydown', handleKeyDown, true);
      removeDialog(dialogId);

      if (restoreFocus && previousFocusRef.current) {
        const prev = previousFocusRef.current;
        previousFocusRef.current = null;
        window.requestAnimationFrame(() => {
          if (document.contains(prev) && typeof prev.focus === 'function') {
            prev.focus();
          }
        });
      }
    };
  }, [isOpen, dialogId, containerRef, restoreFocus]);
}
