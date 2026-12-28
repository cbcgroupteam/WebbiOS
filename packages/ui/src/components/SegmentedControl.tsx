import { cn } from "../lib/utils"

export interface SegmentedOption<T extends string = string> {
  value: T;
  label: string;
}

export interface SegmentedControlProps<T extends string = string> {
  options: Array<SegmentedOption<T>>;
  value: T;
  onChange: (value: T) => void;
  ariaLabel?: string;
  className?: string;
  disabled?: boolean;
}

export function SegmentedControl<T extends string = string>({
  options,
  value,
  onChange,
  ariaLabel,
  className,
  disabled = false,
}: SegmentedControlProps<T>) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn(
        "inline-flex flex-wrap items-center min-h-[28px] rounded-[8px] bg-[#ebebeb] dark:bg-[#303030] p-[2px]",
        disabled && "opacity-50 pointer-events-none",
        className
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            onClick={() => onChange(opt.value)}
            className={cn(
              "min-h-[24px] h-[24px] ws-touch-target px-2.5 py-0 rounded-[6px] text-[13.5px] leading-[1.2] border border-transparent transition-colors whitespace-nowrap inline-flex items-center justify-center",
              active
                ? "bg-white dark:bg-[#4a4a4a] border-[#dcdcdc] dark:border-[#5a5a5a] text-[var(--ws-ink)] shadow-[0_1px_2px_rgba(0,0,0,0.04)]"
                : "text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]"
            )}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
