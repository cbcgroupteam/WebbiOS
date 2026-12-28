import * as React from "react"
import { cn } from "../lib/utils"

export interface InputProps
  extends React.InputHTMLAttributes<HTMLInputElement> {
  icon?: React.ReactNode;
  suffix?: React.ReactNode;
  hint?: React.ReactNode;
  error?: React.ReactNode;
  autoSelectOnFocus?: boolean;
  inputSize?: 'md' | 'lg';
}

const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type, icon, suffix, hint, error, autoSelectOnFocus = false, inputSize = 'md', onFocus, ...props }, ref) => {
    const handleFocus = (e: React.FocusEvent<HTMLInputElement>) => {
      if (autoSelectOnFocus) {
        const target = e.target;
        setTimeout(() => {
          try {
            target.select();
          } catch {
            // ignore
          }
        }, 0);
      }
      onFocus?.(e);
    };

    const isInvalid = Boolean(error) || props['aria-invalid'] === true || props['aria-invalid'] === 'true';

    return (
      <div className="w-full">
        <div className="relative flex items-center w-full">
          {icon && (
            <div className="absolute left-3 flex items-center justify-center text-[var(--ws-muted)] pointer-events-none">
              {icon}
            </div>
          )}
          <input
            type={type}
            onFocus={handleFocus}
            aria-invalid={isInvalid || undefined}
            className={cn(
              "flex w-full rounded-[8px] border border-transparent bg-[var(--ws-fill)] px-[10px] py-0 text-[14px] leading-[1.35] text-[var(--ws-ink)] transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-[var(--ws-muted)] hover:border-[var(--ws-edge)] focus:outline-none focus:border-[var(--ws-brand)] focus:shadow-[0_0_0_3px_var(--ws-focus-ring)] disabled:cursor-not-allowed disabled:opacity-50 ws-touch-target",
              inputSize === 'lg' ? "min-h-[40px] rounded-[10px] px-[13px] py-2" : "h-[28px] min-h-[28px]",
              isInvalid && "border-[var(--ws-danger)] focus:border-[var(--ws-danger)]",
              icon && "pl-8",
              suffix && "pr-8",
              className
            )}
            ref={ref}
            {...props}
          />
          {suffix && (
            <div className="absolute right-2.5 flex items-center justify-center text-[var(--ws-muted)]">
              {suffix}
            </div>
          )}
        </div>
        {error ? (
          <p className="text-[13px] text-[var(--ws-danger)] mt-1.5 font-normal" role="alert">{error}</p>
        ) : hint ? (
          <p className="text-[13px] text-[var(--ws-muted)] mt-1.5 font-normal">{hint}</p>
        ) : null}
      </div>
    )
  }
)
Input.displayName = "Input"

export { Input }
