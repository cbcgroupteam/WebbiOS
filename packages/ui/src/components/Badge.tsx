import * as React from "react"
import { cn } from "../lib/utils"

export interface BadgeProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: 'default' | 'success' | 'warning' | 'error' | 'outline';
  children?: React.ReactNode;
}

function Badge({ className, variant = 'default', ...props }: BadgeProps) {
  return (
    <div
      className={cn(
        "inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-semibold transition-colors focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2",
        {
          'border-transparent bg-gray-100 text-gray-900 dark:bg-slate-800 dark:text-slate-100': variant === 'default',
          'border-transparent bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-400': variant === 'success',
          'border-transparent bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-400': variant === 'warning',
          'border-transparent bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-400': variant === 'error',
          'text-foreground dark:border-slate-700 dark:text-slate-300': variant === 'outline',
        },
        className
      )}
      {...props}
    />
  )
}

export { Badge }
