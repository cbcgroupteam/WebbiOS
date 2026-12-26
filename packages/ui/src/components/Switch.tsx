import * as React from "react"
import { cn } from "../lib/utils"

export interface SwitchProps extends React.InputHTMLAttributes<HTMLInputElement> {}

const Switch = React.forwardRef<HTMLInputElement, SwitchProps>(
  ({ className, disabled, ...props }, ref) => {
    return (
      <label
        className={cn(
          "relative inline-flex items-center justify-center flex-none ws-touch-icon",
          disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
          className
        )}
      >
        <span className="relative block w-[36px] h-[20px]">
          <input
            type="checkbox"
            role="switch"
            disabled={disabled}
            className="peer absolute inset-0 w-full h-full m-0 opacity-0 cursor-pointer disabled:cursor-not-allowed z-10"
            ref={ref}
            {...props}
          />
          <span
            aria-hidden="true"
            className="absolute inset-0 rounded-full bg-[var(--ws-switch-off)] transition-colors duration-150 peer-checked:bg-[#176ac4] dark:peer-checked:bg-[#277ce4] peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-[var(--ws-brand)] peer-focus-visible:outline-offset-2 after:content-[''] after:absolute after:w-[16px] after:h-[16px] after:rounded-full after:bg-white after:top-[2px] after:left-[2px] after:transition-transform after:duration-150 after:shadow-[0_1px_2px_rgba(0,0,0,0.22)] peer-checked:after:translate-x-[16px]"
          />
        </span>
      </label>
    )
  }
)
Switch.displayName = "Switch"

export { Switch }
