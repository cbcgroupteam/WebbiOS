import * as React from 'react';
import PhoneInputLib from 'react-phone-number-input';
import 'react-phone-number-input/style.css';
import { cn } from '../lib/utils';
import { Input } from './Input';

export interface PhoneInputProps {
  value?: string;
  onChange: any;
  defaultCountry?: any;
  placeholder?: string;
  className?: string;
  required?: boolean;
  disabled?: boolean;
}

// Custom input wrapper to strip out className injection that conflicts with the wrapper
const CustomInput = React.forwardRef<HTMLInputElement, any>((props, ref) => {
  return <Input {...props} ref={ref} className="border-0 focus:shadow-none focus:border-transparent bg-transparent h-[26px] min-h-[26px] p-0" />;
});
CustomInput.displayName = 'CustomInput';

export const PhoneInput = React.forwardRef<HTMLInputElement, PhoneInputProps>(
  ({ className, defaultCountry = 'VN', ...props }, ref) => {
    return (
      <div className={cn(
        "flex h-[28px] min-h-[28px] ws-touch-target w-full items-center rounded-[8px] border border-transparent bg-[var(--ws-fill)] px-[10px] py-0 text-[14px] text-[var(--ws-ink)] transition-colors hover:border-[var(--ws-edge)] focus-within:border-[var(--ws-brand)] focus-within:shadow-[0_0_0_3px_var(--ws-focus-ring)]",
        props.disabled ? "cursor-not-allowed opacity-50" : "",
        className
      )}>
        <PhoneInputLib
          {...props}
          ref={ref as any}
          defaultCountry={defaultCountry}
          international
          withCountryCallingCode
          inputComponent={CustomInput}
          className="flex-1 PhoneInput--custom"
        />
      </div>
    );
  }
);
PhoneInput.displayName = 'PhoneInput';
