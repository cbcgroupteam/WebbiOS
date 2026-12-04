import * as React from "react"
import { cn } from "../lib/utils"

export interface InputProps
  extends React.InputHTMLAttributes<HTMLInputElement> {
  icon?: React.ReactNode;
  suffix?: React.ReactNode;
  hint?: React.ReactNode;
  autoSelectOnFocus?: boolean;
}

const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type, icon, suffix, hint, autoSelectOnFocus = true, onFocus, ...props }, ref) => {
    const handleFocus = (e: React.FocusEvent<HTMLInputElement>) => {
      if (autoSelectOnFocus) {
        const target = e.target;
        setTimeout(() => {
          try {
            target.select();
          } catch (err) { }
        }, 0);
      }
      onFocus?.(e);
    };

    return (
      <div className="w-full">
        <div className="relative flex items-center w-full">
          {icon && (
            <div className="absolute left-3 flex items-center justify-center text-cf-gray-text dark:text-slate-400 pointer-events-none">
              {icon}
            </div>
          )}
          <input
            type={type}
            onFocus={handleFocus}
            className={cn(
              "flex h-9 w-full rounded-md border border-cf-border bg-white px-3 py-1 text-sm shadow-sm transition-colors file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-gray-400 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:placeholder-slate-500 dark:[color-scheme:dark]",
              icon && "pl-9",
              suffix && "pr-9",
              className
            )}
            ref={ref}
            {...props}
          />
          {suffix && (
            <div className="absolute right-3 flex items-center justify-center text-cf-gray-text dark:text-slate-400">
              {suffix}
            </div>
          )}
        </div>
        {hint && (
          <p className="text-xs text-cf-gray-text dark:text-slate-400 mt-1 font-normal">{hint}</p>
        )}
      </div>
    )
  }
)
Input.displayName = "Input"

export { Input }
