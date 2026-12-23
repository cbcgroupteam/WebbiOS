import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { webbios } from '../../api';
import { ConversationPane } from './ConversationPane';
import { DeterministicDiffCard } from './DeterministicDiffCard';
import { RevisionApprovalCard } from './RevisionApprovalCard';

interface DiscoveredAction {
  method: string;
  path: string;
  requiredScopes: string[];
  risk: 'read_only' | 'write_low' | 'write_consequential' | 'unspecified';
  aiExecutionAllowed: boolean;
  requiresHumanApproval: boolean;
}

interface DiscoveredApp {
  slug: string;
  name: string;
  observedVersion: string;
  experienceMode: 'headless' | 'shared-component' | 'specialist-editor';
  entryRoute: string | null;
  actions: DiscoveredAction[];
}

interface WorkspaceCapabilitiesPayload {
  instanceId: string;
  advisoryOnly: boolean;
  executionAuthRecheckRequired: boolean;
  aiServicesAvailable: boolean;
  apps: DiscoveredApp[];
}

export default function WorkspacePage() {
  const { t } = useTranslation();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<WorkspaceCapabilitiesPayload | null>(null);

  const loadCapabilities = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = (await webbios.client.get('/workspace/capabilities')) as {
        success?: boolean;
        data?: WorkspaceCapabilitiesPayload;
      };
      if (res?.data && Array.isArray(res.data.apps)) {
        setCapabilities(res.data);
      } else {
        setCapabilities({
          instanceId: '',
          advisoryOnly: true,
          executionAuthRecheckRequired: true,
          aiServicesAvailable: false,
          apps: [],
        });
      }
    } catch {
      setError(t('workspace.errors.loadFailed', 'Unable to load workspace capabilities.'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadCapabilities();
  }, [loadCapabilities]);

  return (
    <div className="max-w-5xl mx-auto p-6 space-y-6">
      <header className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-slate-100">
            {t('workspace.title', 'Workspace')}
          </h1>
          <p className="text-sm text-gray-600 dark:text-slate-400">
            {t(
              'workspace.subtitle',
              'Unified entry point for authorized App capabilities, direct editing, revision review, and explicit approvals.'
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadCapabilities()}
          disabled={loading}
          className="self-start sm:self-auto px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-800 disabled:opacity-50"
        >
          {t('workspace.refresh', 'Refresh')}
        </button>
      </header>

      <ConversationPane aiServicesAvailable={Boolean(capabilities?.aiServicesAvailable)} />

      <section
        aria-label={t('workspace.capabilities.title', 'Authorized App capabilities')}
        className="rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 space-y-4"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-gray-900 dark:text-slate-100">
            {t('workspace.capabilities.title', 'Authorized App capabilities')}
          </h2>
          <span className="text-xs text-gray-500 dark:text-slate-400">
            {t('workspace.capabilities.advisoryNote', 'Advisory discovery · Rechecked on execution')}
          </span>
        </div>

        {loading && (
          <p className="text-sm text-gray-500 dark:text-slate-400">
            {t('workspace.loading', 'Loading authorized capabilities...')}
          </p>
        )}

        {!loading && error && (
          <p className="text-sm text-rose-600 dark:text-rose-400">{error}</p>
        )}

        {!loading && !error && capabilities && capabilities.apps.length === 0 && (
          <p className="text-sm text-gray-500 dark:text-slate-400">
            {t(
              'workspace.capabilities.empty',
              'No active installed Apps expose capabilities permitted for your account.'
            )}
          </p>
        )}

        {!loading && !error && capabilities && capabilities.apps.length > 0 && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {capabilities.apps.map((app) => (
              <div
                key={app.slug}
                className="rounded-lg border border-gray-200 dark:border-slate-800 p-4 space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-gray-900 dark:text-slate-100">
                      {app.name}
                    </h3>
                    <p className="text-xs text-gray-500 dark:text-slate-400 font-mono">
                      {app.slug} · v{app.observedVersion} · {app.experienceMode}
                    </p>
                  </div>
                  {app.entryRoute && (
                    <Link
                      to={app.entryRoute}
                      className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline shrink-0"
                    >
                      {t('workspace.capabilities.openDirect', 'Open App')} &rarr;
                    </Link>
                  )}
                </div>

                <ul className="space-y-1 text-xs">
                  {app.actions.map((act, idx) => (
                    <li
                      key={`${act.method}-${act.path}-${idx}`}
                      className="flex items-center justify-between gap-2 py-1 border-t border-gray-100 dark:border-slate-800/80"
                    >
                      <span className="font-mono text-gray-700 dark:text-slate-300 truncate">
                        {act.method} {act.path}
                      </span>
                      <span className="shrink-0 text-[11px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-slate-800 text-gray-600 dark:text-slate-300">
                        {act.risk}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <DeterministicDiffCard
          originalText={t('workspace.preview.sampleOriginal', 'Select a record to compare revisions.')}
          proposedText={t('workspace.preview.sampleOriginal', 'Select a record to compare revisions.')}
        />
        <RevisionApprovalCard
          actionLabel={t('workspace.approval.confirmAction', 'Confirm action')}
          revisionId="—"
          contentSha256=""
          disabled={true}
        />
      </div>
    </div>
  );
}
