import React, { useEffect, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { UI_ICON_STROKE } from '@webbios/ui';

export interface WorkspaceAppBoxMenuItem {
  readonly id: string;
  readonly label: string;
  readonly meta?: string;
  readonly testId?: string;
  readonly separatorBefore?: boolean;
  readonly handoffTrigger?: boolean;
  readonly onSelect: () => void;
}

export interface WorkspaceAppBoxMainAction {
  readonly label: string;
  readonly variant: 'primary' | 'light';
  readonly icon?: React.ReactNode;
  readonly trailingIcon?: React.ReactNode;
  readonly testId?: string;
  readonly handoffTrigger?: boolean;
  readonly ariaLabel?: string;
  readonly onMouseDown?: () => void;
  readonly onFocus?: () => void;
  readonly onBlur?: () => void;
  readonly onClick: () => void;
  readonly dropdownItems?: readonly WorkspaceAppBoxMenuItem[];
  readonly dropdownOpen?: boolean;
}

export interface WorkspaceAppBoxProps {
  readonly icon: React.ReactNode;
  readonly title: string;
  readonly statusLine: string;
  readonly mainAction?: WorkspaceAppBoxMainAction | null;
  readonly menuItems?: readonly WorkspaceAppBoxMenuItem[];
  readonly moreActionsLabel?: string;
  readonly loading?: boolean;
  readonly testId?: string;
  readonly onMenuTriggerMouseDown?: () => void;
  readonly onMenuTriggerFocus?: () => void;
}

/**
 * Generic Workspace information box rendered directly beneath a completed chat answer.
 * Knows nothing about specific Apps or articles — receives icon, title, status line,
 * main button, and overflow menu items as properties.
 */
export const WorkspaceAppBox: React.FC<WorkspaceAppBoxProps> = ({
  icon,
  title,
  statusLine,
  mainAction = null,
  menuItems = [],
  moreActionsLabel = 'More actions',
  loading = false,
  testId = 'workspace-app-box',
  onMenuTriggerMouseDown,
  onMenuTriggerFocus,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuPanelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const panel = menuPanelRef.current;
    if (panel) {
      panel.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setMenuOpen(false);
        triggerRef.current?.focus();
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        const items = Array.from(menuPanelRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
        if (items.length === 0) return;
        e.preventDefault();
        const curIdx = items.indexOf(document.activeElement as HTMLElement);
        let nextIdx = 0;
        if (e.key === 'ArrowDown') nextIdx = curIdx >= 0 ? (curIdx + 1) % items.length : 0;
        else if (e.key === 'ArrowUp') nextIdx = curIdx > 0 ? curIdx - 1 : items.length - 1;
        else if (e.key === 'End') nextIdx = items.length - 1;
        items[nextIdx]?.focus();
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (menuPanelRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [menuOpen]);

  if (loading) {
    return (
      <div
        data-testid="workspace-app-box-loading"
        aria-hidden="true"
        className="w-full min-h-[64px] rounded-[16px] border border-[var(--ws-edge)] bg-[var(--ws-surface)]/60 px-3.5 py-3"
      />
    );
  }

  const hasOverflow = menuItems.length > 0;

  return (
    <div
      data-testid={testId}
      className="w-full max-w-full rounded-[16px] border border-[var(--ws-edge)] bg-[var(--ws-surface)] px-3.5 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5 sm:gap-3"
    >
      <div className="min-w-0 flex items-start gap-2.5 flex-1">
        <span className="mt-0.5 shrink-0 text-[var(--ws-brand)]" aria-hidden="true">
          {icon}
        </span>
        <div className="min-w-0 flex-1">
          <div
            data-testid="workspace-app-box-title"
            title={title}
            className="text-[13.5px] font-medium leading-[1.35] text-[var(--ws-ink)] line-clamp-2 break-words"
          >
            {title}
          </div>
          <div
            data-testid="workspace-app-box-status"
            className="mt-0.5 text-[12px] leading-[1.35] text-[var(--ws-muted)] truncate"
          >
            {statusLine}
          </div>
        </div>
      </div>

      {(mainAction || hasOverflow) && (
        <div className="flex items-center gap-1.5 w-full sm:w-auto shrink-0">
          {mainAction && (
            <div className="relative flex-1 sm:flex-initial inline-flex">
              <button
                type="button"
                data-wb-handoff-trigger={mainAction.handoffTrigger ? '1' : undefined}
                data-testid={mainAction.testId}
                aria-label={mainAction.ariaLabel}
                onMouseDown={mainAction.onMouseDown}
                onFocus={mainAction.onFocus}
                onBlur={mainAction.onBlur}
                onClick={mainAction.onClick}
                className={
                  mainAction.variant === 'primary'
                    ? 'w-full sm:w-auto min-h-[42px] sm:min-h-0 sm:h-[28px] inline-flex items-center justify-center gap-1.5 px-3 rounded-[8px] bg-[var(--ws-brand)] text-white hover:opacity-95 text-xs font-medium transition-opacity whitespace-nowrap'
                    : 'w-full sm:w-auto min-h-[42px] sm:min-h-0 sm:h-[28px] inline-flex items-center justify-center gap-1.5 px-3 rounded-[8px] border border-[var(--ws-brand-border)] bg-[var(--ws-tint)] text-[var(--ws-brand)] hover:opacity-90 text-xs font-medium transition-opacity whitespace-nowrap'
                }
              >
                {mainAction.icon}
                <span>{mainAction.label}</span>
                {mainAction.trailingIcon}
              </button>

              {mainAction.dropdownOpen && mainAction.dropdownItems && mainAction.dropdownItems.length > 0 && (
                <div
                  role="menu"
                  className="absolute left-0 sm:right-0 sm:left-auto bottom-[calc(100%+4px)] z-30 min-w-[200px] rounded-lg border border-[var(--ws-edge)] bg-[var(--ws-surface)] shadow-lg py-1"
                >
                  {mainAction.dropdownItems.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role="menuitem"
                      data-wb-handoff-trigger={item.handoffTrigger ? '1' : undefined}
                      data-testid={item.testId}
                      onClick={item.onSelect}
                      className="w-full text-left px-3 py-1.5 text-xs text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] focus:bg-[var(--ws-hover)] focus:outline-none"
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {hasOverflow && (
            <div className="relative inline-flex shrink-0">
              <button
                ref={triggerRef}
                type="button"
                data-wb-handoff-trigger="1"
                data-testid="btn-workspace-box-menu"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label={moreActionsLabel}
                onMouseDown={onMenuTriggerMouseDown}
                onFocus={onMenuTriggerFocus}
                onClick={() => setMenuOpen((cur) => !cur)}
                className="min-h-[42px] min-w-[42px] sm:min-h-0 sm:min-w-0 sm:h-[28px] sm:w-[28px] inline-flex items-center justify-center rounded-[8px] border border-[var(--ws-edge)] bg-[var(--ws-surface)] hover:bg-[var(--ws-hover)] text-[var(--ws-icon)] hover:text-[var(--ws-ink)] transition-colors"
              >
                <MoreHorizontal className="w-4 h-4 sm:w-3.5 sm:h-3.5" strokeWidth={UI_ICON_STROKE} />
              </button>

              {menuOpen && (
                <div
                  ref={menuPanelRef}
                  role="menu"
                  data-testid="workspace-box-menu-panel"
                  className="absolute right-0 bottom-[calc(100%+4px)] z-30 min-w-[220px] max-w-[300px] rounded-lg border border-[var(--ws-edge)] bg-[var(--ws-surface)] shadow-lg py-1"
                >
                  {menuItems.map((item) => (
                    <React.Fragment key={item.id}>
                      {item.separatorBefore && (
                        <div className="my-1 border-t border-[var(--ws-line)]" role="separator" />
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        data-wb-handoff-trigger={item.handoffTrigger ? '1' : undefined}
                        data-testid={item.testId}
                        onClick={() => {
                          setMenuOpen(false);
                          item.onSelect();
                        }}
                        className="w-full text-left px-3 py-1.5 text-xs text-[var(--ws-ink)] hover:bg-[var(--ws-hover)] focus:bg-[var(--ws-hover)] focus:outline-none flex items-center justify-between gap-2"
                      >
                        <span className="truncate">{item.label}</span>
                        {item.meta && (
                          <span className="text-[11px] text-[var(--ws-muted)] shrink-0">{item.meta}</span>
                        )}
                      </button>
                    </React.Fragment>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
