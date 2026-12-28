import { UI_ICON_STROKE } from '../lib/icons';
import * as React from "react"
import { cn } from "../lib/utils"
import { HelpCircle } from "lucide-react"
import { useTranslation } from "react-i18next"

export interface PageHeaderProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
  guideUrl?: string;
  guideDocId?: string;
}

export function PageHeader({ 
  title, 
  description, 
  actions,
  guideUrl,
  guideDocId,
  className, 
  ...props 
}: PageHeaderProps) {
  const { t } = useTranslation()
  const handleOpenGuide = () => {
    if (guideUrl || guideDocId) {
      window.dispatchEvent(new CustomEvent('webbios:open-support', { detail: { url: guideUrl, docId: guideDocId } }));
    }
  };

  return (
    <div className={cn("flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6", className)} {...props}>
      <div>
        <div className="flex items-center gap-2">
          <h1 className="text-2xl font-semibold text-cf-text dark:text-slate-100">{title}</h1>
          {(guideUrl || guideDocId) && (
            <button
              onClick={handleOpenGuide}
              className="text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 transition-colors focus:outline-none"
              title={t('common.viewGuide', 'View user guide')}
            >
              <HelpCircle size={18} strokeWidth={UI_ICON_STROKE} />
            </button>
          )}
        </div>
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

