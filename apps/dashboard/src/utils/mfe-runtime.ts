import type { TFunction } from 'i18next';
import { getRuntimeConfig, webbios } from '../api';
import {
  type MfeRuntimeDescriptor,
  isActiveAppStatus,
  validateMfeRuntimeDescriptor,
} from './security';
import {
  MFE_DEFAULT_CHECK_TIMEOUT_MS,
  runWithBoundedAbortTimeout,
} from './mfe-host-bridge';

export const APP_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;

export function getRuntimeApiOrigin(): string {
  try {
    return getRuntimeConfig().apiOrigin;
  } catch {
    return '';
  }
}

export function getRuntimeExpectedInstanceId(): string | undefined {
  try {
    return getRuntimeConfig().instanceId;
  } catch {
    return undefined;
  }
}

export type ValidatedRuntimeFetchResult =
  | { readonly ok: true; readonly descriptor: MfeRuntimeDescriptor }
  | { readonly ok: false; readonly code: string; readonly error: string };

/**
 * Shared fail-closed runtime descriptor fetcher used by both the full App page
 * (`AppContainer`) and the Workspace side-by-side App pane (`WorkspaceAppPane`).
 *
 * Enforces:
 * - Strict slug format validation
 * - Bounded fetch timeout (`MFE_DEFAULT_CHECK_TIMEOUT_MS`)
 * - Authoritative `validateMfeRuntimeDescriptor` binding (`appSlug`, `apiOrigin`, `expectedInstanceId`)
 * - Active app status check (`isActiveAppStatus`)
 */
export async function fetchValidatedAppRuntime(options: {
  appSlug: string;
  apiOrigin: string;
  expectedInstanceId?: string;
  signal?: AbortSignal;
  t: TFunction;
}): Promise<ValidatedRuntimeFetchResult> {
  const { appSlug, apiOrigin, expectedInstanceId, signal, t } = options;

  if (!appSlug || !APP_SLUG_RE.test(appSlug)) {
    return {
      ok: false,
      code: 'INVALID_APP_SLUG',
      error: t('apps.container.notFound', 'App not found or not installed.'),
    };
  }

  try {
    const res = await runWithBoundedAbortTimeout(
      (boundedSignal) => webbios.client.get(`/apps/${appSlug}/runtime`, { signal: boundedSignal }),
      MFE_DEFAULT_CHECK_TIMEOUT_MS,
      signal
    );

    const validated = validateMfeRuntimeDescriptor(res?.data, {
      appSlug,
      apiOrigin,
      expectedInstanceId,
    });
    if (!validated.ok) {
      const fail = validated as { ok: false; code: string; error: string };
      return { ok: false, code: fail.code, error: fail.error };
    }
    if (!isActiveAppStatus(validated.descriptor.status)) {
      return {
        ok: false,
        code: 'MFE_APP_NOT_ACTIVE',
        error: t(
          'apps.container.inactive',
          'Application is currently stopped or inactive and cannot be loaded.'
        ),
      };
    }

    return { ok: true, descriptor: validated.descriptor };
  } catch (err: any) {
    const status = Number(err?.status ?? 0);
    const code =
      typeof err?.errorCode === 'string'
        ? err.errorCode
        : typeof err?.code === 'string'
          ? err.code
          : undefined;
    const resolvedCode = code ?? (status ? `HTTP_${status}` : 'RUNTIME_FETCH_ERROR');

    if (status === 403) {
      return {
        ok: false,
        code: resolvedCode,
        error: t('apps.container.accessDenied', 'You do not have permission to access this application.'),
      };
    }
    if (status === 404) {
      return {
        ok: false,
        code: resolvedCode,
        error: t('apps.container.notFound', 'App not found or not installed.'),
      };
    }
    if (status === 409) {
      return {
        ok: false,
        code: resolvedCode,
        error: t(
          'apps.container.inactive',
          'Application is currently stopped, out of sync, or inactive and cannot be loaded.'
        ),
      };
    }
    return {
      ok: false,
      code: resolvedCode,
      error: err?.message || t('apps.container.errorFetching', 'Error fetching app info'),
    };
  }
}

/**
 * Lightweight validated runtime refresher compatible with `RemoteAppLoader.onRefreshRuntime`.
 * Returns `null` fail-closed on any invalid, inactive, unauthorized, or failed response.
 */
export async function refreshValidatedAppRuntime(options: {
  appSlug: string;
  apiOrigin: string;
  expectedInstanceId?: string;
  signal: AbortSignal;
}): Promise<MfeRuntimeDescriptor | null> {
  const { appSlug, apiOrigin, expectedInstanceId, signal } = options;
  if (!appSlug || !APP_SLUG_RE.test(appSlug)) {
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
}
