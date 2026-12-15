import { AlertTriangle, Info, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button, Modal } from '@webbios/ui';
import {
  buildMaterialPlanSummary,
  type LifecycleOperationRecord,
} from '../../utils/lifecycle-policy';
import { MaterialEffectsSummary } from './MaterialEffectsSummary';

interface PlanReviewModalProps {
  plan: LifecycleOperationRecord | null;
  displayName: string;
  scopeKind: 'core' | 'app';
  loading?: boolean;
  onClose: () => void;
  onConfirm: (plan: LifecycleOperationRecord) => void;
}

export const PlanReviewModal = ({
  plan,
  displayName,
  loading = false,
  onClose,
  onConfirm,
}: PlanReviewModalProps) => {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage || i18n.language || 'vi';

  if (!plan) return null;

  const summary = buildMaterialPlanSummary(plan, locale);
  const typeKey = `lifecycle.operationTypes.${summary.operationType}`;
  const translatedType = t(typeKey) === typeKey ? summary.operationType : t(typeKey);
  const canConfirm =
    summary.materialComplete && Boolean(plan.materialSummary?.compatibilityReport?.allCompatible);

  return (
    <Modal
      isOpen
      onClose={onClose}
      maxWidth="md"
      title={
        <div
          className={`flex items-center space-x-2 font-medium ${
            canConfirm ? 'text-blue-600 dark:text-blue-400' : 'text-amber-600 dark:text-amber-400'
          }`}
        >
          {canConfirm ? (
            <Info className="h-5 w-5 text-blue-600 dark:text-blue-400 shrink-0" />
          ) : (
            <AlertTriangle className="h-5 w-5 text-amber-500 dark:text-amber-400 shrink-0" />
          )}
          <span>
            {t('lifecycle.planReview.title', {
              action: translatedType,
              name: displayName,
            })}
          </span>
        </div>
      }
      footer={
        <>
          <Button type="button" variant="outline" onClick={onClose} disabled={loading}>
            {t('lifecycle.apps.confirm.cancel')}
          </Button>
          <Button
            type="button"
            variant="primary"
            disabled={loading || !canConfirm}
            onClick={() => {
              if (!canConfirm) return;
              onConfirm(plan);
            }}
          >
            {loading && <Loader2 className="h-4 w-4 animate-spin mr-1.5" />}
            {t('lifecycle.actions.approvePending')}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-left text-xs text-cf-gray-text dark:text-slate-300 leading-relaxed">
        <p>{t('lifecycle.planReview.intro')}</p>
        <dl className="rounded-md border border-cf-border dark:border-slate-700 bg-gray-50 dark:bg-slate-900/70 p-3 space-y-1.5">
          <div className="flex justify-between gap-2">
            <dt className="text-cf-gray-text dark:text-slate-400">{t('lifecycle.planReview.actionLabel')}</dt>
            <dd className="font-medium text-cf-text dark:text-slate-100">{translatedType}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-cf-gray-text dark:text-slate-400">{t('lifecycle.planReview.targetLabel')}</dt>
            <dd className="font-medium text-cf-text dark:text-slate-100">
              {displayName} (v{summary.targetVersion})
            </dd>
          </div>
          {summary.targetOriginHost !== '—' && (
            <div className="flex justify-between gap-2">
              <dt className="text-cf-gray-text dark:text-slate-400">{t('lifecycle.planReview.hostLabel')}</dt>
              <dd className="font-mono text-cf-text dark:text-slate-100">{summary.targetOriginHost}</dd>
            </div>
          )}
          <div className="flex justify-between gap-2">
            <dt className="text-cf-gray-text dark:text-slate-400">{t('lifecycle.planReview.planHashLabel')}</dt>
            <dd className="font-mono text-cf-text dark:text-slate-100">{summary.planHash}</dd>
          </div>
          <div className="flex justify-between gap-2">
            <dt className="text-cf-gray-text dark:text-slate-400">{t('lifecycle.planReview.operationIdLabel')}</dt>
            <dd className="font-mono text-cf-text dark:text-slate-100">{summary.opId}</dd>
          </div>
          {summary.expiresAt !== '—' && (
            <div className="flex justify-between gap-2">
              <dt className="text-cf-gray-text dark:text-slate-400">{t('lifecycle.planReview.expiresLabel')}</dt>
              <dd className="text-cf-text dark:text-slate-100">{summary.expiresAt}</dd>
            </div>
          )}
        </dl>

        <MaterialEffectsSummary material={plan.materialSummary} />
      </div>
    </Modal>
  );
};
