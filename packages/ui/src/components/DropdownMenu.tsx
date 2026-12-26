import * as React from "react"
import { createPortal } from "react-dom"
import { cn } from "../lib/utils"
import { normalizeTypeahead, registerOpenPopover } from "../lib/popover-state"

export interface DropdownMenuProps {
  trigger: React.ReactNode;
  children: React.ReactNode;
  align?: 'left' | 'right';
  preferUp?: boolean;
  matchTriggerWidth?: boolean;
  className?: string;
  enableSearch?: boolean;
  searchPlaceholder?: string;
  ariaLabel?: string;
}

export function DropdownMenu({
  trigger,
  children,
  align = 'right',
  preferUp = false,
  matchTriggerWidth = false,
  className,
  enableSearch,
  searchPlaceholder,
  ariaLabel = 'Menu',
}: DropdownMenuProps) {
  const [isOpen, setIsOpen] = React.useState(false);
  const triggerWrapRef = React.useRef<HTMLDivElement>(null);
  const menuRef = React.useRef<HTMLDivElement>(null);
  const [pos, setPos] = React.useState<{ top: number; left: number; minWidth: number; maxHeight: number }>({
    top: 0,
    left: 0,
    minWidth: 160,
    maxHeight: 320,
  });
  const [searchTerm, setSearchTerm] = React.useState('');
  const typeaheadRef = React.useRef('');
  const typeaheadTimerRef = React.useRef<number | null>(null);

  const getTriggerFocusable = React.useCallback((): HTMLElement | null => {
    const wrap = triggerWrapRef.current;
    if (!wrap) return null;
    return (wrap.querySelector('button, [tabindex], a') as HTMLElement | null) || wrap;
  }, []);

  const closeMenu = React.useCallback(
    (restoreFocus = true) => {
      setIsOpen(false);
      setSearchTerm('');
      if (restoreFocus) {
        window.requestAnimationFrame(() => {
          getTriggerFocusable()?.focus();
        });
      }
    },
    [getTriggerFocusable]
  );

  React.useEffect(() => {
    if (!isOpen) return;
    return registerOpenPopover();
  }, [isOpen]);

  React.useLayoutEffect(() => {
    if (!isOpen || !triggerWrapRef.current || !menuRef.current) return;
    const r = triggerWrapRef.current.getBoundingClientRect();
    const gap = 5;
    const below = window.innerHeight - r.bottom - gap - 8;
    const above = r.top - gap - 8;
    const measuredH = menuRef.current.offsetHeight || 180;
    const openUp = (preferUp && measuredH <= above) || (measuredH > below && above > below);
    const maxHeight = Math.max(120, Math.min(340, openUp ? above : below));
    const renderedH = Math.min(measuredH, maxHeight);
    const minWidth = matchTriggerWidth ? Math.max(160, r.width) : 160;
    const measuredW = Math.max(minWidth, menuRef.current.offsetWidth || minWidth);
    const rawLeft = align === 'right' ? r.right - measuredW : r.left;
    const left = Math.max(8, Math.min(window.innerWidth - measuredW - 8, rawLeft));
    const top = openUp ? Math.max(8, r.top - gap - renderedH) : r.bottom + gap;
    setPos({ top, left, minWidth, maxHeight });
  }, [isOpen, align, preferUp, matchTriggerWidth, searchTerm]);

  React.useEffect(() => {
    if (!isOpen) return;
    window.requestAnimationFrame(() => {
      if (enableSearch) {
        menuRef.current?.querySelector<HTMLInputElement>('input')?.focus();
      } else {
        menuRef.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')?.focus();
      }
    });
  }, [isOpen, enableSearch]);

  React.useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (menuRef.current?.contains(target) || triggerWrapRef.current?.contains(target)) return;
      closeMenu(false);
    };
    const onResize = () => closeMenu(false);
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [isOpen, closeMenu]);

  const handleMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
      return;
    }
    if (e.key === 'Tab') {
      closeMenu(false);
      return;
    }
    if ((e.target as HTMLElement)?.tagName === 'INPUT') return;

    const buttons = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') ?? []
    );
    if (buttons.length === 0) return;
    const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      buttons[(idx + 1 + buttons.length) % buttons.length]?.focus();
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      buttons[(idx - 1 + buttons.length) % buttons.length]?.focus();
      return;
    }
    if (e.key === 'Home') {
      e.preventDefault();
      buttons[0]?.focus();
      return;
    }
    if (e.key === 'End') {
      e.preventDefault();
      buttons[buttons.length - 1]?.focus();
      return;
    }
    if (e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (typeaheadTimerRef.current) window.clearTimeout(typeaheadTimerRef.current);
      typeaheadRef.current += normalizeTypeahead(e.key);
      typeaheadTimerRef.current = window.setTimeout(() => {
        typeaheadRef.current = '';
      }, 600);
      const found = buttons.find((b) =>
        normalizeTypeahead(b.textContent || '').startsWith(typeaheadRef.current)
      );
      found?.focus();
    }
  };

  const renderItems = (nodes: React.ReactNode): React.ReactNode =>
    React.Children.map(nodes, (child) => {
      if (!React.isValidElement(child)) return child;
      const props = child.props as Record<string, unknown>;
      if (enableSearch && searchTerm) {
        let childText = '';
        if (typeof props.children === 'string') childText = props.children;
        else if (Array.isArray(props.children)) {
          childText = props.children.filter((c) => typeof c === 'string').join('');
        } else if (typeof props.label === 'string') {
          childText = props.label;
        }
        if (childText && !childText.toLowerCase().includes(searchTerm.toLowerCase())) {
          return null;
        }
      }

      if (child.type === DropdownMenuSeparator || child.type === 'hr') {
        return child;
      }

      if (typeof props.onClick === 'function' || child.type === DropdownMenuItem) {
        const origOnClick = props.onClick as ((e: React.MouseEvent) => void) | undefined;
        return React.cloneElement(child as React.ReactElement<Record<string, unknown>>, {
          onClick: (e: React.MouseEvent) => {
            e.stopPropagation();
            const triggerEl = getTriggerFocusable();
            closeMenu(false);
            triggerEl?.focus();
            origOnClick?.(e);
          },
        });
      }
      return child;
    });

  return (
    <>
      <div
        ref={triggerWrapRef}
        className={cn("inline-flex", matchTriggerWidth && "w-full")}
        onClick={(e) => {
          e.stopPropagation();
          setIsOpen((prev) => !prev);
        }}
      >
        {trigger}
      </div>
      {isOpen &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={ariaLabel}
            onKeyDown={handleMenuKeyDown}
            onPointerMove={(e) => {
              const btn = (e.target as HTMLElement)?.closest<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)');
              if (btn && menuRef.current?.contains(btn)) {
                btn.focus({ preventScroll: true });
              }
            }}
            style={{
              position: 'fixed',
              top: pos.top,
              left: pos.left,
              minWidth: pos.minWidth,
              maxHeight: pos.maxHeight,
            }}
            className={cn(
              "z-[150] max-w-[min(320px,calc(100vw-16px))] overflow-y-auto overscroll-contain rounded-[13px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-[5px] text-[var(--ws-ink)] shadow-[var(--ws-shadow-menu)] focus:outline-none",
              className
            )}
          >
            {enableSearch && (
              <div className="px-1.5 pb-1.5 mb-1 border-b border-[var(--ws-line)]">
                <input
                  type="search"
                  className="w-full min-h-[30px] rounded-[8px] bg-[var(--ws-fill)] px-2.5 py-1 text-[13.5px] text-[var(--ws-ink)] placeholder:text-[var(--ws-muted)] outline-none focus:ring-1 focus:ring-[var(--ws-brand)]"
                  placeholder={searchPlaceholder || "Search..."}
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  onClick={(e) => e.stopPropagation()}
                />
              </div>
            )}
            {renderItems(children)}
          </div>,
          document.body
        )}
    </>
  );
}

export interface DropdownMenuItemProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  variant?: 'default' | 'danger';
}

export function DropdownMenuItem({
  className,
  children,
  icon,
  badge,
  variant = 'default',
  ...props
}: DropdownMenuItemProps) {
  return (
    <button
      type="button"
      role="menuitem"
      tabIndex={-1}
      className={cn(
        "flex w-full min-h-[30px] ws-touch-target items-center gap-[11px] rounded-[8px] px-[10px] py-1 text-left text-[14px] outline-none transition-colors focus:bg-[var(--ws-selected)] disabled:opacity-45",
        variant === 'danger'
          ? "text-[var(--ws-danger)]"
          : "text-[var(--ws-ink)]",
        className
      )}
      {...props}
    >
      {icon && (
        <span className="flex flex-none items-center justify-center [&>svg]:h-[18px] [&>svg]:w-[18px]">
          {icon}
        </span>
      )}
      <span className="flex-1 truncate">{children}</span>
      {badge && <span className="flex-none">{badge}</span>}
    </button>
  );
}

export function DropdownMenuSeparator({ className }: { className?: string }) {
  return <hr className={cn("my-[5px] mx-[10px] border-0 border-t border-[var(--ws-line)]", className)} />;
}

export const Menu = DropdownMenu;
export const MenuItem = DropdownMenuItem;
export const MenuSeparator = DropdownMenuSeparator;
