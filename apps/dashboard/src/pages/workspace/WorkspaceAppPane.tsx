import { UI_ICON_STROKE } from '@webbios/ui';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ExternalLink, RefreshCw, X } from 'lucide-react';
import RemoteAppLoader from '../../components/RemoteAppLoader';
import { RemoteErrorBoundary } from '../../components/RemoteErrorBoundary';
import type { MfeRuntimeDescriptor } from '../../utils/security';
import {
  fetchValidatedAppRuntime,
  getRuntimeApiOrigin,
  getRuntimeExpectedInstanceId,
  refreshValidatedAppRuntime,
} from '../../utils/mfe-runtime';

export interface WorkspaceAppHandoffSession {
  readonly sessionId: string;
  readonly slug: string;
  readonly appName: string;
  readonly entryRoute: string;
  readonly subPath: string;
  readonly text: string;
  readonly maxChars: number;
  readonly origin?: { readonly conversationId: string; readonly messageId: string };
}

interface WorkspaceAppPaneProps {
  session: WorkspaceAppHandoffSession;
  onRequestClose: () => void;
  onRequestOpenFullPage: (entryRoute: string) => void;
  onRequestAppNavigate: (safePath: string) => void;
  onUnsavedChangesChange: (dirty: boolean) => void;
  onContentSaved?: () => void;
}

export function WorkspaceAppPane({
  session,
  onRequestClose,
  onRequestOpenFullPage,
  onRequestAppNavigate,
  onUnsavedChangesChange,
  onContentSaved,
}: WorkspaceAppPaneProps) {
  const { t } = useTranslation();
  const [descriptor, setDescriptor] = useState<MfeRuntimeDescriptor | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadErrorCode, setLoadErrorCode] = useState<string | null>(null);
  const [reloadedAfterHandoff, setReloadedAfterHandoff] = useState(false);
  const generationRef = useRef(0);
  const tRef = useRef(t);
  tRef.current = t;
  const onUnsavedChangesRef = useRef(onUnsavedChangesChange);
  onUnsavedChangesRef.current = onUnsavedChangesChange;

  const apiOrigin = getRuntimeApiOrigin();
  const expectedInstanceId = getRuntimeExpectedInstanceId();

  const fetchRuntimeDescriptor = useCallback(
    (signal: AbortSignal): Promise<MfeRuntimeDescriptor | null> =>
      refreshValidatedAppRuntime({
        appSlug: session.slug,
        apiOrigin,
        expectedInstanceId,
        signal,
      }),
    [session.slug, apiOrigin, expectedInstanceId]
  );

  const loadValidatedRuntime = useCallback(
    async (signal: AbortSignal) => {
      const generation = ++generationRef.current;
      setLoading(true);
      setLoadError(null);
      setLoadErrorCode(null);
      setDescriptor(null);
      onUnsavedChangesRef.current(false);

      const result = await fetchValidatedAppRuntime({
        appSlug: session.slug,
        apiOrigin,
        expectedInstanceId,
        signal,
        t: tRef.current,
      });

      if (generation !== generationRef.current || signal.aborted) return;

      if (!result.ok) {
        setLoadErrorCode(result.code);
        setLoadError(result.error);
      } else {
        setDescriptor(result.descriptor);
      }
      setLoading(false);
    },
    [session.slug, apiOrigin, expectedInstanceId]
  );

  useEffect(() => {
    const controller = new AbortController();
    setReloadedAfterHandoff(false);
    void loadValidatedRuntime(controller.signal);

    return () => {
      generationRef.current += 1;
      controller.abort();
      onUnsavedChangesRef.current(false);
    };
  }, [session.sessionId, loadValidatedRuntime]);

  const initialTextHandoff = useMemo(
    () =>
      session.text
        ? {
            handoffId: session.sessionId,
            text: session.text,
            maxChars: session.maxChars,
            ...(session.origin ? { origin: session.origin } : {}),
          }
        : null,
    [session.sessionId, session.text, session.maxChars, session.origin]
  );

  const handleReloadAfterHandoffConsumed = useCallback(() => {
    setReloadedAfterHandoff(true);
  }, []);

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
            <ExternalLink className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
            <span>{t('workspace.handoff.openFullPage', 'Open full page')}</span>
          </button>
          <button
            type="button"
            data-testid="workspace-pane-close"
            onClick={onRequestClose}
            aria-label={t('common.close', 'Close')}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-cf-border bg-white text-cf-text hover:bg-cf-hover dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700 text-xs font-medium transition-colors"
          >
            <X className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
            <span>{t('common.close', 'Close')}</span>
          </button>
        </div>
      </div>

      {reloadedAfterHandoff && (
        <div
          role="status"
          data-testid="workspace-pane-reload-notice"
          className="flex-none flex items-start justify-between gap-2 px-4 py-2 text-xs border-b border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 flex-none mt-0.5 text-amber-600 dark:text-amber-400" strokeWidth={UI_ICON_STROKE} />
            <span>
              {t(
                'workspace.handoff.reloadedNotice',
                'The application reloaded. Your original chat text was not re-inserted to avoid creating a duplicate draft.'
              )}
            </span>
          </div>
          <button
            type="button"
            onClick={() => setReloadedAfterHandoff(false)}
            className="px-1.5 py-0.5 rounded hover:bg-amber-200/50 dark:hover:bg-amber-900/50 text-amber-800 dark:text-amber-200"
            aria-label={t('common.close', 'Close')}
          >
            <X className="w-3.5 h-3.5" strokeWidth={UI_ICON_STROKE} />
          </button>
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto bg-white dark:bg-slate-950">
        {loading ? (
          <div className="p-6 flex items-center justify-center gap-2 text-xs text-cf-gray-text dark:text-slate-400">
            <RefreshCw className="w-4 h-4 animate-spin" strokeWidth={UI_ICON_STROKE} />
            <span>{t('workspace.handoff.loadingApp', 'Loading application…')}</span>
          </div>
        ) : loadError || !descriptor ? (
          <div className="p-6 space-y-3 text-xs text-red-700 dark:text-red-300" role="alert" data-testid="workspace-pane-error">
            <p className="font-medium">
              {loadError || t('workspace.handoff.runtimeUnavailable', 'Application runtime unavailable.')}
            </p>
            {loadErrorCode && <p className="font-mono opacity-80">Code: {loadErrorCode}</p>}
            <button
              type="button"
              data-testid="workspace-pane-retry"
              onClick={() => {
                const retryAc = new AbortController();
                void loadValidatedRuntime(retryAc.signal);
              }}
              className="px-3 py-1.5 rounded-md bg-red-600 text-white hover:bg-red-700 text-xs font-medium"
            >
              {t('common.retry', 'Retry')}
            </button>
          </div>
        ) : (
          <RemoteErrorBoundary
            appSlug={descriptor.slug}
            resetKey={`${session.sessionId}-${descriptor.observedDigest}`}
          >
            <RemoteAppLoader
              key={session.sessionId}
              appSlug={descriptor.slug}
              runtimeDescriptor={descriptor}
              apiOrigin={apiOrigin}
              instanceId={expectedInstanceId}
              subPath={session.subPath}
              initialTextHandoff={initialTextHandoff}
              onUnsavedChangesChange={onUnsavedChangesChange}
              onContentSaved={onContentSaved}
              onNavigateRequest={onRequestAppNavigate}
              onReloadAfterHandoffConsumed={handleReloadAfterHandoffConsumed}
              onRefreshRuntime={fetchRuntimeDescriptor}
            />
          </RemoteErrorBoundary>
        )}
      </div>
    </aside>
  );
}
