import * as React from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "../lib/utils";

export interface CardProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  title?: React.ReactNode;
  description?: React.ReactNode;
  headerActions?: React.ReactNode;
  collapsible?: boolean;
  defaultCollapsed?: boolean;
  collapsed?: boolean;
  onCollapseChange?: (collapsed: boolean) => void;
  children?: React.ReactNode;
}

export function Card({
  title,
  description,
  headerActions,
  collapsible = true,
  defaultCollapsed = false,
  collapsed: controlledCollapsed,
  onCollapseChange,
  children,
  className,
  ...props
}: CardProps) {
  const [internalCollapsed, setInternalCollapsed] = React.useState(defaultCollapsed);
  const isCollapsed = controlledCollapsed !== undefined ? controlledCollapsed : internalCollapsed;

  const toggleCollapse = () => {
    const nextState = !isCollapsed;
    if (controlledCollapsed === undefined) {
      setInternalCollapsed(nextState);
    }
    onCollapseChange?.(nextState);
  };

  const hasHeader = Boolean(title || description || headerActions || collapsible);

  return (
    <div
      className={cn(
        "bg-white dark:bg-slate-900 rounded-xl border border-cf-border dark:border-slate-800 shadow-xs transition-all duration-200 overflow-hidden",
        className
      )}
      {...props}
    >
      {hasHeader && (
        <div
          onClick={collapsible ? toggleCollapse : undefined}
          className={cn(
            "px-6 py-4 flex items-center justify-between rounded-t-xl",
            !isCollapsed && "border-b border-cf-border dark:border-slate-800",
            collapsible && "cursor-pointer select-none hover:bg-gray-50/70 dark:hover:bg-slate-800/50 transition-colors"
          )}
        >
          <div>
            {title && (
              <h3 className="font-semibold text-base text-cf-text dark:text-white">
                {title}
              </h3>
            )}
            {description && (
              <p className="text-xs text-cf-gray-text dark:text-slate-400 mt-1">
                {description}
              </p>
            )}
          </div>

          <div className="flex items-center space-x-2">
            {headerActions && (
              <div onClick={(e) => e.stopPropagation()} className="flex items-center space-x-2">
                {headerActions}
              </div>
            )}
            {collapsible && (
              <button
                type="button"
                aria-label={isCollapsed ? "Mở rộng" : "Thu gọn"}
                className="p-1 rounded-md text-cf-gray-text hover:text-cf-text dark:text-slate-400 dark:hover:text-white hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors"
              >
                <ChevronDown
                  className={cn(
                    "h-5 w-5 transition-transform duration-200",
                    isCollapsed ? "transform -rotate-90" : "transform rotate-0"
                  )}
                />
              </button>
            )}
          </div>
        </div>
      )}

      {!isCollapsed && (
        <div className="p-6 space-y-4 animate-in fade-in duration-150">
          {children}
        </div>
      )}
    </div>
  );
}

export function CardHeader({ className, children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn("px-6 py-4 border-b border-cf-border dark:border-slate-800 flex items-center justify-between rounded-t-xl", className)} {...props}>
      {children}
    </div>
  );
}

export function CardTitle({ className, children, ...props }: React.HTMLAttributes<HTMLHeadingElement>) {
  return (
    <h3 className={cn("font-semibold text-base text-cf-text dark:text-white", className)} {...props}>
      {children}
    </h3>
  );
}

export function CardDescription({ className, children, ...props }: React.HTMLAttributes<HTMLParagraphElement>) {
  return (
    <p className={cn("text-xs text-cf-gray-text dark:text-slate-400 mt-1", className)} {...props}>
      {children}
    </p>
  );
}

export function CardContent({ className, children, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={cn("p-6 space-y-4", className)} {...props}>
      {children}
    </div>
  );
}
