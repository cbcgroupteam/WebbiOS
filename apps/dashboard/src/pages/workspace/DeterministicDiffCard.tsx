import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

export interface DiffLine {
  kind: 'unchanged' | 'removed' | 'added';
  text: string;
}

/**
 * Pure deterministic line-by-line comparison (zero AI inference).
 * Preserves exact text order so editors can review every changed line before accepting.
 */
export function computeDeterministicLineDiff(originalText: string, proposedText: string): DiffLine[] {
  const origLines = originalText.replace(/\r\n/g, '\n').split('\n');
  const propLines = proposedText.replace(/\r\n/g, '\n').split('\n');
  const maxLen = Math.max(origLines.length, propLines.length);
  const diff: DiffLine[] = [];

  for (let i = 0; i < maxLen; i += 1) {
    const a = i < origLines.length ? origLines[i] : undefined;
    const b = i < propLines.length ? propLines[i] : undefined;
    if (a === b && a !== undefined) {
      diff.push({ kind: 'unchanged', text: a });
    } else {
      if (a !== undefined) diff.push({ kind: 'removed', text: a });
      if (b !== undefined) diff.push({ kind: 'added', text: b });
    }
  }
  return diff;
}

export interface DeterministicDiffCardProps {
  title?: string;
  originalText: string;
  proposedText: string;
  onAccept?: () => void;
  onReject?: () => void;
}

export function DeterministicDiffCard({
  title,
  originalText,
  proposedText,
  onAccept,
  onReject,
}: DeterministicDiffCardProps) {
  const { t } = useTranslation();
  const lines = useMemo(
    () => computeDeterministicLineDiff(originalText, proposedText),
    [originalText, proposedText]
  );
  const hasChanges = lines.some((l) => l.kind !== 'unchanged');

  return (
    <section
      aria-label={title || t('workspace.diff.title', 'Revision comparison')}
      className="rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-gray-900 dark:text-slate-100">
          {title || t('workspace.diff.title', 'Revision comparison')}
        </h3>
        <span className="text-xs px-2 py-0.5 rounded bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-300">
          {t('workspace.diff.deterministicBadge', 'Deterministic · No AI')}
        </span>
      </div>

      {!hasChanges ? (
        <p className="text-xs text-gray-500 dark:text-slate-400">
          {t('workspace.diff.noChanges', 'No differences between current and proposed text.')}
        </p>
      ) : (
        <div className="font-mono text-xs rounded-lg border border-gray-200 dark:border-slate-800 overflow-x-auto divide-y divide-gray-100 dark:divide-slate-800">
          {lines.map((line, idx) => (
            <div
              key={idx}
              className={
                line.kind === 'added'
                  ? 'px-3 py-1 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-900 dark:text-emerald-200'
                  : line.kind === 'removed'
                    ? 'px-3 py-1 bg-rose-50 dark:bg-rose-950/40 text-rose-900 dark:text-rose-200 line-through'
                    : 'px-3 py-1 text-gray-700 dark:text-slate-300'
              }
            >
              <span className="select-none mr-2 opacity-60">
                {line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '}
              </span>
              <span>{line.text || '\u00A0'}</span>
            </div>
          ))}
        </div>
      )}

      {(onAccept || onReject) && hasChanges && (
        <div className="flex items-center justify-end gap-2 pt-1">
          {onReject && (
            <button
              type="button"
              onClick={onReject}
              className="px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-800"
            >
              {t('workspace.diff.reject', 'Reject')}
            </button>
          )}
          {onAccept && (
            <button
              type="button"
              onClick={onAccept}
              className="px-3 py-1.5 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700"
            >
              {t('workspace.diff.accept', 'Accept proposed wording')}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
