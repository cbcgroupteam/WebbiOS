import { FileText } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getTemporaryReleaseNotes } from '../../content/release-notes';

interface ReleaseNotesCardProps {
  productSlug: string;
  version: string | null | undefined;
  compact?: boolean;
}

export const ReleaseNotesCard = ({ productSlug, version, compact = false }: ReleaseNotesCardProps) => {
  const { t, i18n } = useTranslation();
  const notes = getTemporaryReleaseNotes(productSlug, version, i18n.resolvedLanguage || i18n.language);

  if (!version) return null;

  if (!notes) {
    return (
      <div className="rounded-lg border border-cf-border dark:border-slate-800 bg-gray-50/70 dark:bg-slate-800/40 px-3.5 py-2.5 text-xs text-cf-gray-text dark:text-slate-400">
        {t('lifecycle.releaseNotes.unavailable')}
      </div>
    );
  }

  return (
    <div
      className={`rounded-lg border border-cf-border dark:border-slate-800 bg-gray-50/70 dark:bg-slate-800/40 ${
        compact ? 'p-3 space-y-1.5' : 'p-4 space-y-2'
      }`}
    >
      <div className="flex items-center gap-2 text-xs font-semibold text-cf-text dark:text-slate-100">
        <FileText size={14} className="text-blue-600 dark:text-blue-400 flex-shrink-0" />
        <span>{t('lifecycle.releaseNotes.heading', { version: notes.version })}</span>
      </div>
      <p className="text-xs text-cf-gray-text dark:text-slate-300">{notes.summary}</p>
      <ul className="list-disc pl-4 space-y-1 text-xs text-cf-gray-text dark:text-slate-400">
        {notes.highlights.map((item, idx) => (
          <li key={idx}>{item}</li>
        ))}
      </ul>
    </div>
  );
};
