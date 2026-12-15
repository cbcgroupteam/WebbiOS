import { useCallback, useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { getRuntimeConfig, webbios } from '../../api';
import RemoteAppLoader from '../../components/RemoteAppLoader';
import { RemoteErrorBoundary } from '../../components/RemoteErrorBoundary';
import { type MfeRuntimeDescriptor, isActiveAppStatus, validateMfeRuntimeDescriptor } from '../../utils/security';
import { MFE_DEFAULT_CHECK_TIMEOUT_MS, runWithBoundedAbortTimeout } from '../../utils/mfe-host-bridge';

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

  const apiOrigin = (() => {
    try {
      return getRuntimeConfig().apiOrigin;
    } catch {
      return '';
    }
  })();

  const expectedInstanceId = (() => {
    try {
      return getRuntimeConfig().instanceId;
    } catch {
      return undefined;
    }
  })();

  const fetchRuntimeDescriptor = useCallback(
    async (signal: AbortSignal): Promise<MfeRuntimeDescriptor | null> => {
      if (!appSlug || !/^[a-z][a-z0-9-]{1,31}$/.test(appSlug)) {
        return null;
      }
      const res = await webbios.client.get(`/apps/${appSlug}/runtime`, { signal });
      const validated = validateMfeRuntimeDescriptor(res?.data, {
        appSlug,
        apiOrigin,
        expectedInstanceId,
      });
      if (!validated.ok || !isActiveAppStatus(validated.descriptor.status)) {
        return null;
      }
      return validated.descriptor;
    },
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
      if (!appSlug || !/^[a-z][a-z0-9-]{1,31}$/.test(appSlug)) {
        if (generation === generationRef.current) {
          setErrorCode('INVALID_APP_SLUG');
          setError(t('apps.container.notFound', 'App not found or not installed.'));
          setLoading(false);
        }
        return;
      }

      try {
        const res = await runWithBoundedAbortTimeout(
          (boundedSignal) => webbios.client.get(`/apps/${appSlug}/runtime`, { signal: boundedSignal }),
          MFE_DEFAULT_CHECK_TIMEOUT_MS,
          controller.signal
        );
        if (generation !== generationRef.current || controller.signal.aborted) return;

        const validated = validateMfeRuntimeDescriptor(res?.data, {
          appSlug,
          apiOrigin,
          expectedInstanceId,
        });
        if (!validated.ok || !isActiveAppStatus(validated.descriptor.status)) {
          const fail = validated.ok
            ? { code: 'MFE_APP_NOT_ACTIVE', error: t('apps.container.inactive', 'Application is currently stopped or inactive and cannot be loaded.') }
            : (validated as { ok: false; code: string; error: string });
          setErrorCode(fail.code);
          setError(fail.error);
          return;
        }

        setDescriptor(validated.descriptor);
      } catch (err: any) {
        if (generation !== generationRef.current || controller.signal.aborted) return;
        const status = Number(err?.status ?? 0);
        const code =
          typeof err?.errorCode === 'string'
            ? err.errorCode
            : typeof err?.code === 'string'
              ? err.code
              : undefined;
        setErrorCode(code ?? (status ? `HTTP_${status}` : 'RUNTIME_FETCH_ERROR'));
        if (status === 403) {
          setError(t('apps.container.accessDenied', 'You do not have permission to access this application.'));
        } else if (status === 404) {
          setError(t('apps.container.notFound', 'App not found or not installed.'));
        } else if (status === 409) {
          setError(
            t(
              'apps.container.inactive',
              'Application is currently stopped, out of sync, or inactive and cannot be loaded.'
            )
          );
        } else {
          setError(err?.message || t('apps.container.errorFetching', 'Error fetching app info'));
        }
      } finally {
        if (generation === generationRef.current && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    }

    void loadRuntime();

    return () => {
      generationRef.current += 1;
      controller.abort();
    };
  }, [appSlug, apiOrigin, expectedInstanceId, t]);

  if (loading) {
    return <div className="p-6 text-gray-500">{t('apps.container.checking', 'Checking app...')}</div>;
  }

  if (error || !descriptor) {
    return (
      <div className="p-6 text-red-600 dark:text-red-400" role="alert">
        <p className="text-sm font-medium">{error || t('apps.container.notFound', 'App not found or not installed.')}</p>
        {errorCode && <p className="mt-1 text-xs font-mono opacity-75">Code: {errorCode}</p>}
      </div>
    );
  }

  return (
    <div className="h-full w-full">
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
  );
}
