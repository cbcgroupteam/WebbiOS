import * as React from "react"
import { cn } from "../lib/utils"
import { ChevronDown } from "lucide-react"

export interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {
  wrapperClassName?: string;
}

const Select = React.forwardRef<HTMLSelectElement, SelectProps>(
  ({ className, wrapperClassName, children, ...props }, ref) => {
    return (
      <div className={cn("relative inline-flex items-center", wrapperClassName)}>
        <select
          className={cn(
            "h-9 w-full appearance-none rounded-md border border-cf-border dark:border-slate-800 bg-white dark:bg-slate-900 pl-3 pr-8 text-sm text-cf-text dark:text-slate-200 shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary disabled:cursor-not-allowed disabled:opacity-50",
            className
          )}
          ref={ref}
          {...props}
        >
          {children}
        </select>
        <ChevronDown className="absolute right-2 h-4 w-4 text-cf-gray-text pointer-events-none" />
      </div>
    )
  }
)
Select.displayName = "Select"

export { Select }
