import { useTranslation } from 'react-i18next';

export interface ConversationPaneProps {
  aiServicesAvailable: boolean;
}

/**
 * Thin conversational entry pane.
 * Contains zero LLM SDKs, zero model routing, and zero provider credentials in Core.
 * Displays truthful availability when Independent AI Services are not installed.
 */
export function ConversationPane({ aiServicesAvailable }: ConversationPaneProps) {
  const { t } = useTranslation();

  return (
    <section
      aria-label={t('workspace.conversation.title', 'AI Workspace conversation')}
      className="rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 space-y-3"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-gray-900 dark:text-slate-100">
          {t('workspace.conversation.title', 'AI Workspace conversation')}
        </h2>
        <span
          className={
            aiServicesAvailable
              ? 'text-xs font-medium px-2.5 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-200'
              : 'text-xs font-medium px-2.5 py-0.5 rounded-full bg-gray-100 dark:bg-slate-800 text-gray-700 dark:text-slate-300'
          }
        >
          {aiServicesAvailable
            ? t('workspace.conversation.statusAvailable', 'AI Services active')
            : t('workspace.conversation.statusUnavailable', 'AI Services not installed')}
        </span>
      </div>

      {!aiServicesAvailable ? (
        <div className="rounded-lg border border-dashed border-gray-300 dark:border-slate-700 bg-gray-50 dark:bg-slate-800/50 p-4 space-y-1.5">
          <p className="text-sm font-medium text-gray-800 dark:text-slate-200">
            {t(
              'workspace.conversation.unavailableHeadline',
              'Direct operation mode — no AI Services installed'
            )}
          </p>
          <p className="text-xs text-gray-600 dark:text-slate-400 leading-relaxed">
            {t(
              'workspace.conversation.unavailableBody',
              'WebbiOS Core operates without mandatory AI dependencies. You can open installed Apps, edit records directly, compare revisions, and perform all authorized actions without AI inference.'
            )}
          </p>
        </div>
      ) : (
        <p className="text-xs text-gray-600 dark:text-slate-400">
          {t(
            'workspace.conversation.readyBody',
            'Independent AI Services are available. Proposals remain advisory until you review and explicitly confirm.'
          )}
        </p>
      )}
    </section>
  );
}
