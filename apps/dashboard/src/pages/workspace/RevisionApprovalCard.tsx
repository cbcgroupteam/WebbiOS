import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

export interface RevisionApprovalCardProps {
  actionLabel: string;
  revisionId: string;
  contentSha256: string;
  specialistEditorRoute?: string | null;
  disabled?: boolean;
  onConfirm?: (payload: { expectedRevisionId: string; expectedContentSha256: string }) => void;
}

export function RevisionApprovalCard({
  actionLabel,
  revisionId,
  contentSha256,
  specialistEditorRoute,
  disabled = false,
  onConfirm,
}: RevisionApprovalCardProps) {
  const { t } = useTranslation();
  const [acknowledged, setAcknowledged] = useState(false);
  const digestPreview = contentSha256 ? contentSha256.slice(0, 12) : '—';

  return (
    <section
      aria-label={t('workspace.approval.title', 'Explicit human confirmation')}
      className="rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/50 dark:bg-amber-950/20 p-4 space-y-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-gray-900 dark:text-slate-100">
            {t('workspace.approval.title', 'Explicit human confirmation')}
          </h3>
          <p className="text-xs text-gray-600 dark:text-slate-300 mt-0.5">
            {t(
              'workspace.approval.notice',
              'Approval applies strictly to the exact revision below. If the record changes before submission, the owning App rejects stale approvals.'
            )}
          </p>
        </div>
      </div>

      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs bg-white dark:bg-slate-900 rounded-lg border border-gray-200 dark:border-slate-800 p-3">
        <div>
          <dt className="text-gray-500 dark:text-slate-400">
            {t('workspace.approval.revisionId', 'Revision ID')}
          </dt>
          <dd className="font-mono font-medium text-gray-900 dark:text-slate-100">{revisionId}</dd>
        </div>
        <div>
          <dt className="text-gray-500 dark:text-slate-400">
            {t('workspace.approval.contentDigest', 'Content SHA-256')}
          </dt>
          <dd className="font-mono font-medium text-gray-900 dark:text-slate-100" title={contentSha256}>
            {digestPreview}
          </dd>
        </div>
      </dl>

      <label className="flex items-center gap-2 text-xs text-gray-700 dark:text-slate-300 cursor-pointer">
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(e) => setAcknowledged(e.target.checked)}
          className="rounded border-gray-300 dark:border-slate-600"
        />
        <span>
          {t(
            'workspace.approval.checkbox',
            'I have reviewed this exact revision and confirm this action.'
          )}
        </span>
      </label>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        {specialistEditorRoute ? (
          <Link
            to={specialistEditorRoute}
            className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline"
          >
            {t('workspace.approval.openEditor', 'Open in specialist editor')} &rarr;
          </Link>
        ) : (
          <span />
        )}

        <button
          type="button"
          disabled={disabled || !acknowledged || !onConfirm}
          onClick={() =>
            onConfirm?.({
              expectedRevisionId: revisionId,
              expectedContentSha256: contentSha256,
            })
          }
          className="px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50 disabled:cursor-not-allowed"
        >
          {actionLabel}
        </button>
      </div>
    </section>
  );
}
