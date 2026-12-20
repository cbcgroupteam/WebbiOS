import { useEffect, useState } from 'react';
import { Clock, X } from 'lucide-react';
import { Button } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import type { LifecycleOperationRecord } from '../../utils/lifecycle-policy';
import { OperationHistoryList } from './OperationHistoryList';

export interface OperationHistoryModalProps {
  open: boolean;
  onClose: () => void;
  operations: readonly LifecycleOperationRecord[];
  productNames: Readonly<Record<string, string>>;
  busyOpId?: string | null;
  onApprove?: (op: LifecycleOperationRecord) => void;
  onRetryDispatch?: (op: LifecycleOperationRecord) => void;
}

const PAGE_SIZE = 15;

export function OperationHistoryModal({
  open,
  onClose,
  operations,
  productNames,
  busyOpId = null,
  onApprove,
  onRetryDispatch,
}: OperationHistoryModalProps) {
  const { t } = useTranslation();
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  useEffect(() => {
    if (!open) return;
    setVisibleCount(PAGE_SIZE);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const visibleOps = operations.slice(0, visibleCount);
  const hasMore = operations.length > visibleCount;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t('lifecycle.apps.historyTitle', 'Application Operation History')}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-700 rounded-xl shadow-xl w-full max-w-3xl max-h-[88vh] flex flex-col overflow-hidden">
        <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-cf-border dark:border-slate-800">
          <div className="flex items-center gap-2.5 min-w-0">
            <Clock size={18} className="text-cf-gray-text dark:text-slate-400 flex-shrink-0" />
            <h2 className="text-base font-semibold text-cf-text dark:text-slate-100 truncate">
              {t('lifecycle.apps.historyTitle', 'Application Operation History')}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-cf-gray-text hover:bg-gray-100 dark:hover:bg-slate-800"
            aria-label={t('common.close', 'Close')}
          >
            <X size={18} />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4">
          <OperationHistoryList
            title={t('lifecycle.apps.historySubtitle', 'Recent application installations, updates and lifecycle actions')}
            operations={visibleOps}
            productNames={productNames}
            busyOpId={busyOpId}
            onApprove={onApprove}
            onRetryDispatch={onRetryDispatch}
          />
          {hasMore && (
            <div className="flex justify-center">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
              >
                {t('lifecycle.journal.loadMore', {
                  remaining: operations.length - visibleCount,
                  defaultValue: `Load more (${operations.length - visibleCount} remaining)`,
                })}
              </Button>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end px-5 py-3.5 border-t border-cf-border dark:border-slate-800 bg-gray-50/50 dark:bg-slate-900/50">
          <Button type="button" size="sm" variant="outline" onClick={onClose}>
            {t('common.close', 'Close')}
          </Button>
        </div>
      </div>
    </div>
  );
}
