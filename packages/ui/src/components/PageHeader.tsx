import * as React from "react"
import { cn } from "../lib/utils"

export interface PageHeaderProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
}

export function PageHeader({ 
  title, 
  description, 
  actions,
  className, 
  ...props 
}: PageHeaderProps) {
  return (
    <div className={cn("flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6", className)} {...props}>
      <div>
        <h1 className="text-2xl font-semibold text-cf-text dark:text-slate-100">{title}</h1>
        {description && (
          <div className="text-sm text-cf-gray-text dark:text-slate-400 mt-1">{description}</div>
        )}
      </div>
      {actions && (
        <div className="flex items-center space-x-3">
          {actions}
        </div>
      )}
    </div>
  )
}
