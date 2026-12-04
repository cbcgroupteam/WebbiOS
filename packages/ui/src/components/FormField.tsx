import * as React from "react"
import { cn } from "../lib/utils"
import { HelpCircle } from "lucide-react"
import { Input, type InputProps } from "./Input"

export interface FormFieldProps extends React.HTMLAttributes<HTMLDivElement> {
  label?: React.ReactNode;
  error?: string;
  required?: boolean;
  description?: string;
  hint?: React.ReactNode;
  // Direct Input props convenience
  value?: any;
  onChange?: (e: any) => void;
  placeholder?: string;
  type?: string;
  inputProps?: InputProps;
}

export function FormField({ 
  label, 
  error, 
  required, 
  description,
  hint,
  value,
  onChange,
  placeholder,
  type,
  inputProps,
  className, 
  children, 
  ...props 
}: FormFieldProps) {
  const hasDirectInputProps = value !== undefined || onChange !== undefined || placeholder !== undefined || inputProps !== undefined;

  return (
    <div className={cn("space-y-1.5 w-full", className)} {...props}>
      {label && (
        <div className="flex items-center space-x-2">
          <label className="block text-sm font-medium text-cf-text dark:text-slate-100">
            {label} {required && <span className="text-red-500">*</span>}
          </label>
          {description && (
            <div className="group relative flex items-center">
              <HelpCircle className="w-4 h-4 text-cf-gray-text dark:text-slate-400 hover:text-cf-text dark:hover:text-slate-100 cursor-help transition-colors" />
              <div className="absolute left-1/2 -translate-x-1/2 top-full mt-2 hidden group-hover:block w-max max-w-xs bg-gray-900 text-white text-xs rounded py-1 px-2 z-50">
                {description}
                <div className="absolute left-1/2 -translate-x-1/2 bottom-full border-4 border-transparent border-b-gray-900"></div>
              </div>
            </div>
          )}
        </div>
      )}
      {!label && description && (
        <p className="text-xs text-cf-gray-text dark:text-slate-400">{description}</p>
      )}

      {children ? children : hasDirectInputProps ? (
        <Input
          type={type}
          value={value}
          onChange={onChange}
          placeholder={placeholder}
          {...inputProps}
        />
      ) : null}

      {hint && (
        <p className="text-xs text-cf-gray-text dark:text-slate-400 mt-1 font-normal">{hint}</p>
      )}

      {error && (
        <p className="text-sm text-red-500 font-medium">{error}</p>
      )}
    </div>
  )
}
