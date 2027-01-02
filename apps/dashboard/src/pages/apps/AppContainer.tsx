import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import RemoteAppLoader from '../../components/RemoteAppLoader';
import { RemoteErrorBoundary } from '../../components/RemoteErrorBoundary';
import { type MfeRuntimeDescriptor, isActiveAppStatus } from '../../utils/security';
import {
  fetchValidatedAppRuntime,
  getRuntimeApiOrigin,
  getRuntimeExpectedInstanceId,
  refreshValidatedAppRuntime,
} from '../../utils/mfe-runtime';

export default function AppContainer() {
  const { t } = useTranslation();
  const params = useParams<{ appSlug: string; '*': string }>();
  const appSlug = (params.appSlug || '').trim();
  const subPath = params['*'] || '';
  const [descriptor, setDescriptor] = useState<MfeRuntimeDescriptor | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const generationRef = useRef(0);

  const apiOrigin = getRuntimeApiOrigin();
  const expectedInstanceId = getRuntimeExpectedInstanceId();

  const fetchRuntimeDescriptor = useCallback(
    (signal: AbortSignal): Promise<MfeRuntimeDescriptor | null> =>
      refreshValidatedAppRuntime({
        appSlug,
        apiOrigin,
        expectedInstanceId,
        signal,
      }),
    [appSlug, apiOrigin, expectedInstanceId]
  );

  useEffect(() => {
    const controller = new AbortController();
    const generation = ++generationRef.current;

    // Immediately clear previous app state on navigation to prevent cross-app stale renders
    setDescriptor(null);
    setError(null);
    setErrorCode(null);
    setLoading(true);

    async function loadRuntime() {
      const result = await fetchValidatedAppRuntime({
        appSlug,
        apiOrigin,
        expectedInstanceId,
        signal: controller.signal,
        t,
      });
      if (generation !== generationRef.current || controller.signal.aborted) return;

      if (!result.ok || !isActiveAppStatus(result.descriptor.status)) {
        setErrorCode(result.ok ? 'MFE_APP_NOT_ACTIVE' : result.code);
        setError(
          result.ok
            ? t('apps.container.inactive', 'Application is currently stopped or inactive and cannot be loaded.')
            : result.error
        );
      } else {
        setDescriptor(result.descriptor);
      }
      setLoading(false);
    }

    void loadRuntime();

    return () => {
      generationRef.current += 1;
      controller.abort();
    };
  }, [appSlug, apiOrigin, expectedInstanceId, t]);

  return (
    <div
      data-testid="app-screen-frame"
      className="ws-app-frame flex-1 flex flex-col min-h-0"
    >
      {loading ? (
        <div className="p-6 text-gray-500">{t('apps.container.checking', 'Checking app...')}</div>
      ) : error || !descriptor ? (
        <div className="p-6 text-red-600 dark:text-red-400" role="alert">
          <p className="text-sm font-medium">{error || t('apps.container.notFound', 'App not found or not installed.')}</p>
          {errorCode && <p className="mt-1 text-xs font-mono opacity-75">Code: {errorCode}</p>}
        </div>
      ) : (
        <div className="flex-1 flex flex-col min-h-0 w-full">
          <RemoteErrorBoundary appSlug={descriptor.slug} resetKey={`${descriptor.slug}-${descriptor.observedDigest}`}>
            <RemoteAppLoader
              key={`${descriptor.slug}-${descriptor.observedDigest}`}
              appSlug={descriptor.slug}
              runtimeDescriptor={descriptor}
              apiOrigin={apiOrigin}
              instanceId={expectedInstanceId}
              subPath={subPath}
              onRefreshRuntime={fetchRuntimeDescriptor}
            />
          </RemoteErrorBoundary>
        </div>
      )}
    </div>
  );
}
