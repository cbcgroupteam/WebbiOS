import * as React from "react"
import { Search, X } from "lucide-react"
import { uiIconProps } from "../lib/icons"
import { Input } from "./Input"
import type { InputProps } from "./Input"

export interface SearchInputProps extends Omit<InputProps, 'icon' | 'suffix'> {
  onClear?: () => void;
  clearLabel?: string;
}

const SearchInput = React.forwardRef<HTMLInputElement, SearchInputProps>(
  ({ className, value, onChange, onClear, clearLabel = 'Clear search', ...props }, ref) => {
    const handleClear = () => {
      if (onClear) {
        onClear();
      } else if (onChange) {
        const e = {
          target: { value: '' },
          currentTarget: { value: '' },
          preventDefault: () => {},
          stopPropagation: () => {},
        } as unknown as React.ChangeEvent<HTMLInputElement>;
        onChange(e);
      }
    };

    return (
      <Input
        type="search"
        autoComplete="off"
        icon={<Search {...uiIconProps('small')} />}
        className={className}
        value={value}
        onChange={onChange}
        ref={ref}
        suffix={
          value && String(value).length > 0 ? (
            <button
              type="button"
              onClick={handleClear}
              aria-label={clearLabel}
              className="flex items-center justify-center rounded-full p-1 text-[var(--ws-muted)] hover:bg-[var(--ws-selected)] hover:text-[var(--ws-ink)] transition-colors"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null
        }
        {...props}
      />
    )
  }
)
SearchInput.displayName = "SearchInput"

export { SearchInput }
