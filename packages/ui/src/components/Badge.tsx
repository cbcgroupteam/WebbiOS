import * as React from "react"
import { cn } from "../lib/utils"

export interface BadgeProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: 'default' | 'info' | 'success' | 'warning' | 'error' | 'outline';
  children?: React.ReactNode;
}

function Badge({ className, variant = 'default', ...props }: BadgeProps) {
  return (
    <div
      className={cn(
        "inline-flex items-center rounded-full border px-2.5 py-0.5 text-[12px] font-medium leading-[1.3] transition-colors focus:outline-none focus:ring-2 focus:ring-[var(--ws-brand)] focus:ring-offset-2",
        {
          'border-transparent bg-[var(--ws-fill)] text-[var(--ws-ink)]': variant === 'default',
          'border-transparent bg-[var(--ws-tint)] text-[var(--ws-brand)]': variant === 'info',
          'border-transparent bg-[var(--ws-ok-bg)] text-[var(--ws-ok)]': variant === 'success',
          'border-transparent bg-[var(--ws-warn-bg)] text-[var(--ws-warn)]': variant === 'warning',
          'border-transparent bg-[var(--ws-danger-bg)] text-[var(--ws-danger)]': variant === 'error',
          'border-[var(--ws-edge)] bg-transparent text-[var(--ws-ink)]': variant === 'outline',
        },
        className
      )}
      {...props}
    />
  )
}

export { Badge }
