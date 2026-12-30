import { UI_ICON_STROKE } from "../lib/icons";
import * as React from "react"
import { createPortal } from "react-dom"
import { Check, ChevronDown } from "lucide-react"
import { uiIconProps } from "../lib/icons"
import { cn } from "../lib/utils"
import { normalizeTypeahead, registerOpenPopover } from "../lib/popover-state"

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

export interface SelectProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'value' | 'defaultValue'> {
  options?: SelectOption[];
  value?: string;
  defaultValue?: string;
  name?: string;
  required?: boolean;
  placeholder?: string;
  onValueChange?: (value: string) => void;
  onChange?: (e: React.ChangeEvent<HTMLSelectElement>) => void;
  wrapperClassName?: string;
  fullWidth?: boolean;
  selectSize?: 'md' | 'lg';
  children?: React.ReactNode;
}

function extractOptionsFromChildren(children: React.ReactNode): SelectOption[] {
  const result: SelectOption[] = [];
  React.Children.forEach(children, (child) => {
    if (!React.isValidElement(child)) return;
    const props = child.props as Record<string, unknown>;
    if (child.type === 'option') {
      const label =
        typeof props.children === 'string' || typeof props.children === 'number'
          ? String(props.children)
          : Array.isArray(props.children)
            ? props.children.map((c) => (typeof c === 'string' || typeof c === 'number' ? String(c) : '')).join('')
            : String(props.value ?? '');
      result.push({
        value: String(props.value ?? label),
        label,
        disabled: Boolean(props.disabled),
      });
    } else if (child.type === 'optgroup' && props.children) {
      result.push(...extractOptionsFromChildren(props.children as React.ReactNode));
    }
  });
  return result;
}

const Select = React.forwardRef<HTMLButtonElement, SelectProps>(
  (
    {
      className,
      wrapperClassName,
      options: optionsProp,
      value: valueProp,
      defaultValue,
      name,
      required,
      placeholder = 'Select...',
      onValueChange,
      onChange,
      disabled,
      fullWidth = true,
      selectSize = 'md',
      children,
      'aria-label': ariaLabel,
      ...props
    },
    ref
  ) => {
    const options = React.useMemo(
      () => (optionsProp ? optionsProp : extractOptionsFromChildren(children)),
      [optionsProp, children]
    );

    const isControlled = valueProp !== undefined;
    const [uncontrolledValue, setUncontrolledValue] = React.useState<string>(
      defaultValue ?? options[0]?.value ?? ''
    );
    const currentValue = isControlled ? valueProp : uncontrolledValue;

    const [isOpen, setIsOpen] = React.useState(false);
    const [activeIndex, setActiveIndex] = React.useState<number>(-1);
    const [pos, setPos] = React.useState<{ top: number; left: number; minWidth: number; maxHeight: number }>({
      top: 0,
      left: 0,
      minWidth: 150,
      maxHeight: 320,
    });

    const triggerRef = React.useRef<HTMLButtonElement | null>(null);
    const listRef = React.useRef<HTMLDivElement | null>(null);
    const optionRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
    const typeaheadRef = React.useRef('');
    const typeaheadTimerRef = React.useRef<number | null>(null);

    React.useImperativeHandle(ref, () => triggerRef.current as HTMLButtonElement);

    const hasPlaceholder = typeof placeholder === 'string' && placeholder.trim().length > 0;
    const matchedOption = options.find((o) => o.value === currentValue);
    const selectedOption = matchedOption ?? (hasPlaceholder ? undefined : options[0]);

    const closeMenu = React.useCallback((restoreFocus = true) => {
      setIsOpen(false);
      if (restoreFocus) {
        window.requestAnimationFrame(() => {
          triggerRef.current?.focus();
        });
      }
    }, []);

    const selectOption = React.useCallback(
      (opt: SelectOption) => {
        if (opt.disabled) return;
        if (!isControlled) setUncontrolledValue(opt.value);
        onValueChange?.(opt.value);
        if (onChange) {
          const synthetic = {
            target: { name: name ?? '', value: opt.value, type: 'select-one' },
            currentTarget: { name: name ?? '', value: opt.value, type: 'select-one' },
          } as unknown as React.ChangeEvent<HTMLSelectElement>;
          onChange(synthetic);
        }
        closeMenu(true);
      },
      [isControlled, onValueChange, onChange, name, closeMenu]
    );

    // Register open popover so enclosing dialogs ignore Esc while open
    React.useEffect(() => {
      if (!isOpen) return;
      return registerOpenPopover();
    }, [isOpen]);

    // Position and flip upward if needed
    React.useLayoutEffect(() => {
      if (!isOpen || !triggerRef.current || !listRef.current) return;
      const r = triggerRef.current.getBoundingClientRect();
      const gap = 5;
      const below = window.innerHeight - r.bottom - gap - 8;
      const above = r.top - gap - 8;
      const measuredH = listRef.current.offsetHeight || 220;
      const openUp = measuredH > below && above > below;
      const maxHeight = Math.max(120, Math.min(320, openUp ? above : below));
      const renderedH = Math.min(measuredH, maxHeight);
      const minWidth = Math.max(150, r.width);
      const measuredW = Math.max(minWidth, listRef.current.offsetWidth || minWidth);
      const left = Math.max(8, Math.min(window.innerWidth - measuredW - 8, r.left));
      const top = openUp ? Math.max(8, r.top - gap - renderedH) : r.bottom + gap;
      setPos({ top, left, minWidth, maxHeight });
    }, [isOpen, options.length]);

    // Focus selected or first enabled item on open
    React.useEffect(() => {
      if (!isOpen) return;
      const selectedIdx = options.findIndex((o) => o.value === currentValue && !o.disabled);
      const firstEnabledIdx = options.findIndex((o) => !o.disabled);
      const idx = selectedIdx >= 0 ? selectedIdx : firstEnabledIdx;
      setActiveIndex(idx);
      window.requestAnimationFrame(() => {
        if (idx >= 0) optionRefs.current[idx]?.focus();
      });
    }, [isOpen, options, currentValue]);

    // Outside click & resize
    React.useEffect(() => {
      if (!isOpen) return;
      const onPointerDown = (e: PointerEvent) => {
        const target = e.target as Node;
        if (listRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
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

    const moveFocus = (nextIdx: number) => {
      if (options.length === 0) return;
      const total = options.length;
      let idx = ((nextIdx % total) + total) % total;
      for (let i = 0; i < total; i++) {
        if (!options[idx].disabled) break;
        idx = (idx + 1) % total;
      }
      setActiveIndex(idx);
      optionRefs.current[idx]?.focus();
    };

    const handleListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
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
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        moveFocus(activeIndex + 1);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        moveFocus(activeIndex - 1);
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        moveFocus(0);
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        moveFocus(options.length - 1);
        return;
      }
      if (e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (typeaheadTimerRef.current) window.clearTimeout(typeaheadTimerRef.current);
        typeaheadRef.current += normalizeTypeahead(e.key);
        typeaheadTimerRef.current = window.setTimeout(() => {
          typeaheadRef.current = '';
        }, 600);
        const found = options.findIndex(
          (o) => !o.disabled && normalizeTypeahead(o.label).startsWith(typeaheadRef.current)
        );
        if (found >= 0) {
          setActiveIndex(found);
          optionRefs.current[found]?.focus();
        }
      }
    };

    const handleTriggerKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (disabled) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        setIsOpen(true);
      }
    };

    return (
      <div className={cn("relative inline-flex items-center", fullWidth && "w-full", wrapperClassName)}>
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          aria-haspopup="listbox"
          aria-expanded={isOpen}
          aria-required={required || undefined}
          aria-label={ariaLabel ? `${ariaLabel}: ${selectedOption?.label ?? placeholder}` : undefined}
          onClick={() => !disabled && setIsOpen((prev) => !prev)}
          onKeyDown={handleTriggerKeyDown}
          className={cn(
            "inline-flex items-center justify-between gap-2 rounded-[8px] bg-[var(--ws-fill)] px-[10px] pr-[8px] py-0 text-[14px] leading-[1.3] text-[var(--ws-ink)] transition-colors hover:bg-[var(--ws-selected)] focus-visible:outline-2 focus-visible:outline-[var(--ws-brand)] focus-visible:outline-offset-2 disabled:opacity-45 disabled:cursor-not-allowed ws-touch-target",
            selectSize === 'lg' ? "min-h-[40px] rounded-[10px] px-[13px] py-2" : "h-[28px] min-h-[28px]",
            fullWidth && "w-full",
            isOpen && "bg-[var(--ws-selected)]",
            className
          )}
          {...props}
        >
          <span className={cn("truncate text-left", !selectedOption && "text-[var(--ws-muted)]")}>
            {selectedOption?.label ?? placeholder}
          </span>
          <ChevronDown className="flex-none text-[var(--ws-muted)]" {...uiIconProps('small')} />
        </button>

        {isOpen &&
          createPortal(
            <div
              ref={listRef}
              role="listbox"
              aria-label={ariaLabel || 'Select option'}
              onKeyDown={handleListKeyDown}
              style={{
                position: 'fixed',
                top: pos.top,
                left: pos.left,
                minWidth: pos.minWidth,
                maxHeight: pos.maxHeight,
              }}
              className="z-[150] max-w-[min(320px,calc(100vw-16px))] overflow-y-auto overscroll-contain rounded-[13px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-[5px] text-[var(--ws-ink)] shadow-[var(--ws-shadow-menu)]"
            >
              {options.map((opt, idx) => {
                const isSelected = opt.value === currentValue;
                return (
                  <button
                    key={opt.value}
                    ref={(el) => {
                      optionRefs.current[idx] = el;
                    }}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    disabled={opt.disabled}
                    aria-selected={isSelected}
                    onMouseEnter={() => {
                      if (!opt.disabled) {
                        setActiveIndex(idx);
                        optionRefs.current[idx]?.focus({ preventScroll: true });
                      }
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      selectOption(opt);
                    }}
                    className="flex w-full min-h-[30px] ws-touch-target items-center gap-2.5 rounded-[8px] px-[10px] py-1 text-left text-[14px] text-[var(--ws-ink)] outline-none focus:bg-[var(--ws-selected)] disabled:opacity-45"
                  >
                    <span className="flex-1 truncate">
                      {opt.label}
                      {opt.description && (
                        <small className="block text-[12px] text-[var(--ws-muted)]">{opt.description}</small>
                      )}
                    </span>
                    {isSelected && (
                      <Check className="h-[17px] w-[17px] flex-none text-[var(--ws-brand)]" strokeWidth={UI_ICON_STROKE} />
                    )}
                  </button>
                );
              })}
            </div>,
            document.body
          )}
      </div>
    );
  }
);
Select.displayName = "Select";

export { Select };
