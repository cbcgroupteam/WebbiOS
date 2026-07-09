import * as React from "react"
import { cn } from "../lib/utils"

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'outline' | 'ghost' | 'danger'
  size?: 'sm' | 'md' | 'lg'
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = 'primary', size = 'md', ...props }, ref) => {
    return (
      <button
        ref={ref}
        className={cn(
          "inline-flex items-center justify-center rounded-md font-medium transition-colors focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50",
          {
            'bg-primary text-white hover:bg-blue-800 dark:bg-blue-600 dark:hover:bg-blue-500': variant === 'primary',
            'border border-cf-border bg-white hover:bg-cf-hover text-cf-text dark:border-slate-700 dark:bg-slate-900 dark:hover:bg-slate-800 dark:text-slate-200': variant === 'outline',
            'hover:bg-cf-hover text-cf-gray-text hover:text-cf-text dark:hover:bg-slate-800 dark:text-slate-400 dark:hover:text-slate-200': variant === 'ghost',
            'bg-red-600 text-white hover:bg-red-700 dark:bg-red-500 dark:hover:bg-red-600': variant === 'danger',
            'h-8 px-3 text-xs': size === 'sm',
            'h-9 px-4 text-sm': size === 'md',
            'h-10 px-6 text-base': size === 'lg',
          },
          className
        )}
        {...props}
      />
    )
  }
)
Button.displayName = "Button"

export { Button }
