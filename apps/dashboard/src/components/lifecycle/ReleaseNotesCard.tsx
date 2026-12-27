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
      <div className="rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-fill)] px-3.5 py-2.5 text-[13px] text-[var(--ws-muted)]">
        {t('lifecycle.releaseNotes.unavailable')}
      </div>
    );
  }

  return (
    <div
      className={`rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-fill)] ${
        compact ? 'p-3 space-y-1.5' : 'p-4 space-y-2'
      }`}
    >
      <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--ws-ink)]">
        <FileText size={14} className="text-[var(--ws-brand)] flex-shrink-0" />
        <span>{t('lifecycle.releaseNotes.heading', { version: notes.version })}</span>
      </div>
      <p className="text-[13px] text-[var(--ws-ink)]">{notes.summary}</p>
      <ul className="list-disc pl-4 space-y-1 text-[13px] text-[var(--ws-muted)]">
        {notes.highlights.map((item, idx) => (
          <li key={idx}>{item}</li>
        ))}
      </ul>
    </div>
  );
};
