import * as React from "react"
import { cn } from "../lib/utils"

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger'
  size?: 'sm' | 'md' | 'lg' | 'icon'
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant = 'primary', size = 'md', type = 'button', ...props }, ref) => {
    return (
      <button
        ref={ref}
        type={type}
        className={cn(
          "inline-flex items-center justify-center gap-1.5 rounded-[8px] font-normal whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-[var(--ws-brand)] focus-visible:outline-offset-2 disabled:pointer-events-none disabled:opacity-45 ws-touch-target",
          {
            'bg-[var(--ws-brand)] text-[var(--ws-on-primary)] hover:brightness-95 font-medium': variant === 'primary',
            'bg-[var(--ws-fill)] text-[var(--ws-ink)] hover:bg-[var(--ws-selected)]': variant === 'secondary' || variant === 'outline',
            'bg-transparent text-[var(--ws-ink)] hover:bg-[var(--ws-hover)]': variant === 'ghost',
            'bg-[var(--ws-danger)] text-[var(--ws-on-danger)] hover:brightness-95 font-medium': variant === 'danger',
            'min-h-[28px] px-2.5 py-0 text-[13px] leading-[1.2]': size === 'sm',
            'min-h-[28px] px-[10px] py-0 text-[14px] leading-[1.2]': size === 'md',
            'min-h-[38px] px-4 py-2 text-[14px]': size === 'lg',
            'w-[28px] h-[28px] p-0 ws-touch-icon text-[var(--ws-muted)] hover:text-[var(--ws-ink)]': size === 'icon',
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
