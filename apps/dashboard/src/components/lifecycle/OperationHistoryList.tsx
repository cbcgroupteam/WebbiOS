import { useState } from 'react';
import { ChevronDown, ChevronUp, Clock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Badge, Button } from '@webbios/ui';
import { formatLifecycleDate, type LifecycleOperationRecord } from '../../utils/lifecycle-policy';

interface OperationHistoryListProps {
  title: string;
  operations: readonly LifecycleOperationRecord[];
  productNames?: Readonly<Record<string, string>>;
  emptyText?: string;
  busyOpId?: string | null;
  onApprove?: (op: LifecycleOperationRecord) => void;
  onRetryDispatch?: (op: LifecycleOperationRecord) => void;
}

export const OperationHistoryList = ({
  title,
  operations,
  productNames = {},
  emptyText,
  busyOpId = null,
  onApprove,
  onRetryDispatch,
}: OperationHistoryListProps) => {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage || i18n.language || 'vi';
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const statusBadgeVariant = (state: string) => {
    if (state === 'succeeded') return 'success' as const;
    if (state === 'failed' || state === 'recovery_required') return 'error' as const;
    if (state === 'approved' || state === 'locked_executing' || state === 'verifying' || state === 'planned') {
      return 'warning' as const;
    }
    return 'default' as const;
  };

  const humanizeState = (state: string) => {
    const key = `lifecycle.states.${state}`;
    const translated = t(key);
    return translated === key ? state : translated;
  };

  const humanizeType = (opType: string) => {
    const key = `lifecycle.operationTypes.${opType}`;
    const translated = t(key);
    return translated === key ? opType : translated;
  };

  const displayNameFor = (slug: string) => {
    if (productNames[slug]) return productNames[slug];
    if (slug === 'webbios-core') return 'WebbiOS Core';
    return slug;
  };

  return (
    <div className="bg-surface dark:bg-slate-900 border border-cf-border dark:border-slate-800 rounded-lg shadow-sm overflow-hidden">
      <div className="px-5 py-3.5 border-b border-cf-border dark:border-slate-800 flex items-center justify-between">
        <h2 className="text-base font-medium text-cf-text dark:text-slate-100 flex items-center gap-2">
          <Clock size={16} className="text-cf-gray-text dark:text-slate-400" />
          <span>{title}</span>
        </h2>
        <span className="text-xs text-cf-gray-text dark:text-slate-400">
          {t('lifecycle.journal.count', { count: operations.length })}
        </span>
      </div>

      {operations.length === 0 ? (
        <p className="p-6 text-sm text-cf-gray-text dark:text-slate-400">
          {emptyText || t('lifecycle.journal.empty')}
        </p>
      ) : (
        <ul className="divide-y divide-cf-border dark:divide-slate-800">
          {operations.map((op) => {
            const isExpanded = expandedId === op.opId;
            const isBusy = busyOpId === op.opId;
            return (
              <li key={op.opId} className="px-5 py-3.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-medium text-cf-text dark:text-slate-100">
                        {displayNameFor(op.targetSlug)}
                      </span>
                      <span className="text-cf-gray-text dark:text-slate-400">•</span>
                      <span className="text-cf-gray-text dark:text-slate-300">{humanizeType(op.operationType)}</span>
                      {op.targetVersion && (
                        <span className="text-xs px-2 py-0.5 rounded bg-gray-100 dark:bg-slate-800 text-cf-text dark:text-slate-200 font-medium">
                          v{op.targetVersion}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-cf-gray-text dark:text-slate-400">
                      {formatLifecycleDate(op.updatedAt || op.createdAt, locale)}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={statusBadgeVariant(op.state)}>{humanizeState(op.state)}</Badge>

                    {op.state === 'planned' && onApprove && (
                      <Button type="button" size="sm" variant="outline" disabled={isBusy} onClick={() => onApprove(op)}>
                        {t('lifecycle.actions.approvePending')}
                      </Button>
                    )}
                    {op.state === 'approved' && op.dispatch?.accepted === false && onRetryDispatch && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={isBusy}
                        onClick={() => onRetryDispatch(op)}
                      >
                        {t('lifecycle.actions.retryDispatch')}
                      </Button>
                    )}

                    <button
                      type="button"
                      onClick={() => setExpandedId(isExpanded ? null : op.opId)}
                      className="inline-flex items-center gap-1 text-xs text-cf-gray-text hover:text-cf-text dark:text-slate-400 dark:hover:text-slate-200 px-2 py-1 rounded hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors"
                    >
                      <span>{t('lifecycle.diagnostics.detailsToggle')}</span>
                      {isExpanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                    </button>
                  </div>
                </div>

                {isExpanded && (
                  <div className="rounded-md border border-cf-border dark:border-slate-800 bg-gray-50 dark:bg-slate-950/60 p-3 text-xs font-mono text-cf-gray-text dark:text-slate-400 space-y-1">
                    <div>opId: {op.opId}</div>
                    <div>state: {op.state}</div>
                    <div>slug: {op.targetSlug}</div>
                    <div className="truncate" title={op.planHash}>
                      planHash: {op.planHash}
                    </div>
                    {op.receipt?.deploymentId && <div>deploymentId: {op.receipt.deploymentId}</div>}
                    {op.receipt?.failureMessage && (
                      <div className="text-red-600 dark:text-red-400">failure: {op.receipt.failureMessage}</div>
                    )}
                    {op.dispatch?.note && <div>dispatch: {op.dispatch.note}</div>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};
