import * as React from "react"
import { Input, type InputProps } from "./Input"

export interface NumberInputProps extends Omit<InputProps, 'value' | 'onChange' | 'type'> {
  value?: number | string | null;
  onChange?: (value: number) => void;
  allowDecimals?: boolean;
}

export const NumberInput = React.forwardRef<HTMLInputElement, NumberInputProps>(
  ({ value, onChange, allowDecimals = false, ...props }, ref) => {
    const formatDisplayValue = (val: number | string | undefined | null) => {
      if (val === undefined || val === null || val === '') return '';
      const num = typeof val === 'number' ? val : parseFloat(String(val).replace(/,/g, ''));
      if (isNaN(num)) return '';
      return new Intl.NumberFormat('en-US', {
        maximumFractionDigits: allowDecimals ? 4 : 0
      }).format(num);
    };

    const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
      const raw = e.target.value.replace(/,/g, '');
      if (raw === '') {
        onChange?.(0);
        return;
      }
      const parsed = allowDecimals ? parseFloat(raw) : parseInt(raw, 10);
      if (!isNaN(parsed)) {
        onChange?.(parsed);
      }
    };

    return (
      <Input
        ref={ref}
        type="text"
        value={formatDisplayValue(value)}
        onChange={handleChange}
        autoSelectOnFocus={true}
        {...props}
      />
    );
  }
);
NumberInput.displayName = "NumberInput";
