import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink, RefreshCw, X } from 'lucide-react';
import RemoteAppLoader from '../../components/RemoteAppLoader';
import { webbios } from '../../api';
import type { MfeRuntimeDescriptor } from '../../utils/security';

export interface WorkspaceAppHandoffSession {
  readonly sessionId: string;
  readonly slug: string;
  readonly appName: string;
  readonly entryRoute: string;
  readonly subPath: string;
  readonly text: string;
  readonly maxChars: number;
}

interface WorkspaceAppPaneProps {
  session: WorkspaceAppHandoffSession;
  onRequestClose: () => void;
  onRequestOpenFullPage: (entryRoute: string) => void;
  onUnsavedChangesChange: (dirty: boolean) => void;
}

export function WorkspaceAppPane({
  session,
  onRequestClose,
  onRequestOpenFullPage,
  onUnsavedChangesChange,
}: WorkspaceAppPaneProps) {
  const { t } = useTranslation();
  const [descriptor, setDescriptor] = useState<MfeRuntimeDescriptor | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const fetchRuntimeDescriptor = useCallback(
    async (signal?: AbortSignal): Promise<MfeRuntimeDescriptor | null> => {
      try {
        const res = await webbios.client.get(`/apps/${encodeURIComponent(session.slug)}/runtime`, {
          signal,
        });
        const data = (res?.data ?? null) as MfeRuntimeDescriptor | null;
        return data;
      } catch {
        return null;
      }
    },
    [session.slug]
  );

  useEffect(() => {
    let cancelled = false;
    const ac = new AbortController();
    setLoading(true);
    setLoadError(null);
    setDescriptor(null);
    onUnsavedChangesChange(false);

    void fetchRuntimeDescriptor(ac.signal).then((desc) => {
      if (cancelled) return;
      if (!desc) {
        setLoadError(
          t(
            'workspace.handoff.runtimeUnavailable',
            'Unable to load the verified application runtime. Check that the application is active and try again.'
          )
        );
      } else {
        setDescriptor(desc);
      }
      setLoading(false);
    });

    return () => {
      cancelled = true;
      ac.abort();
      onUnsavedChangesChange(false);
    };
  }, [session.sessionId, fetchRuntimeDescriptor, onUnsavedChangesChange, t]);

  return (
    <aside
      aria-label={session.appName}
      data-testid="workspace-app-pane"
      className="fixed inset-0 z-40 lg:static lg:inset-auto lg:z-auto lg:w-1/2 lg:max-w-[720px] lg:min-w-[420px] flex flex-col min-h-0 bg-white dark:bg-slate-950 lg:border-l border-cf-border dark:border-slate-800 shadow-xl lg:shadow-none"
    >
      <div className="flex-none flex items-center justify-between gap-2 px-4 py-2.5 border-b border-cf-border dark:border-slate-800 bg-gray-50 dark:bg-slate-900">
        <div className="min-w-0 flex items-center gap-2">
          <span className="font-semibold text-sm text-cf-text dark:text-slate-100 truncate">
            {session.appName}
          </span>
        </div>
        <div className="flex items-center gap-1.5 flex-none">
          <button
            type="button"
            data-testid="workspace-pane-open-full"
            onClick={() => onRequestOpenFullPage(session.entryRoute)}
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-cf-border bg-white text-cf-text hover:bg-cf-hover dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 text-xs font-medium transition-colors"
          >
            <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.5} />
            <span>{t('workspace.handoff.openFullPage', 'Open full page')}</span>
          </button>
          <button
            type="button"
            data-testid="workspace-pane-close"
            onClick={onRequestClose}
            aria-label={t('common.close', 'Close')}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-cf-border bg-white text-cf-text hover:bg-cf-hover dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 text-xs font-medium transition-colors"
          >
            <X className="w-3.5 h-3.5" strokeWidth={1.5} />
            <span>{t('common.close', 'Close')}</span>
          </button>
        </div>
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto bg-white dark:bg-slate-950">
        {loading ? (
          <div className="p-6 flex items-center justify-center gap-2 text-xs text-cf-gray-text dark:text-slate-400">
            <RefreshCw className="w-4 h-4 animate-spin" strokeWidth={1.5} />
            <span>{t('workspace.handoff.loadingApp', 'Loading application…')}</span>
          </div>
        ) : loadError || !descriptor ? (
          <div className="p-6 space-y-3 text-xs text-red-700 dark:text-red-300">
            <p>{loadError || t('workspace.handoff.runtimeUnavailable', 'Application runtime unavailable.')}</p>
            <button
              type="button"
              onClick={() => {
                setLoading(true);
                setLoadError(null);
                void fetchRuntimeDescriptor().then((d) => {
                  if (d) setDescriptor(d);
                  else setLoadError(t('workspace.handoff.runtimeUnavailable', 'Application runtime unavailable.'));
                  setLoading(false);
                });
              }}
              className="px-3 py-1.5 rounded-md bg-red-600 text-white hover:bg-red-700 text-xs font-medium"
            >
              {t('common.retry', 'Retry')}
            </button>
          </div>
        ) : (
          <RemoteAppLoader
            key={session.sessionId}
            appSlug={session.slug}
            runtimeDescriptor={descriptor}
            subPath={session.subPath}
            initialTextHandoff={{ text: session.text, maxChars: session.maxChars }}
            onUnsavedChangesChange={onUnsavedChangesChange}
            onRefreshRuntime={(sig) => fetchRuntimeDescriptor(sig)}
          />
        )}
      </div>
    </aside>
  );
}
