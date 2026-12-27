import { WebbiSDK } from '@webbios/sdk';
import {
  type InstanceRuntimeConfig,
  type RuntimeConfigLoadResult,
  type RuntimeConfigMetadataSnapshot,
  loadAndVerifyRuntimeConfig,
} from '../config/runtime-config';

let activeConfig: InstanceRuntimeConfig | null = null;
let activeMetadata: RuntimeConfigMetadataSnapshot | null = null;
let activeSdk: WebbiSDK | null = null;
let initPromise: Promise<RuntimeConfigLoadResult> | null = null;

function requireInitializedConfig(): InstanceRuntimeConfig {
  if (!activeConfig) {
    throw new Error('RUNTIME_CONFIG_NOT_INITIALIZED: Instance runtime configuration has not been verified yet.');
  }
  return activeConfig;
}

/**
 * Initialize and verify same-origin instance runtime configuration (`/webbios-config.json`)
 * BEFORE mounting React or instantiating `WebbiSDK`.
 * Eliminates production build-time endpoint injection, hostname inference, and silent fallbacks.
 */
export async function initializeRuntimeConfig(options?: {
  currentOrigin?: string;
  fetchImpl?: typeof fetch;
  verifyInstanceMetadata?: boolean;
  forceReload?: boolean;
}): Promise<RuntimeConfigLoadResult> {
  if (activeConfig && activeSdk && !options?.forceReload) {
    return { ok: true, config: activeConfig, metadata: activeMetadata };
  }
  if (initPromise && !options?.forceReload) {
    return initPromise;
  }

  const viteEnv = import.meta.env as Record<string, string | boolean | undefined>;
  const isDev = Boolean(viteEnv?.DEV === true);
  const explicitDevApiUrl =
    isDev && typeof viteEnv?.VITE_DEV_API_URL === 'string' ? viteEnv.VITE_DEV_API_URL : undefined;

  const currentOrigin =
    options?.currentOrigin ?? (typeof window !== 'undefined' ? window.location.origin : '');

  initPromise = loadAndVerifyRuntimeConfig({
    currentOrigin,
    fetchImpl: options?.fetchImpl,
    verifyInstanceMetadata: isDev ? options?.verifyInstanceMetadata : true,
    isDev,
    explicitDevApiUrl,
  }).then((result) => {
    if (result.ok) {
      activeConfig = result.config;
      activeMetadata = result.metadata;
      activeSdk = new WebbiSDK({
        endpoint: result.config.apiBaseUrl,
        requireExplicitEndpoint: true,
      });
    } else if (result.status === 'recovery') {
      activeConfig = result.config;
      activeMetadata = null;
      activeSdk = new WebbiSDK({
        endpoint: result.config.apiBaseUrl,
        requireExplicitEndpoint: true,
      });
    } else {
      activeConfig = null;
      activeMetadata = null;
      activeSdk = null;
    }
    initPromise = null;
    return result;
  });

  return initPromise;
}

/** Reset initialized runtime state (strictly intended for isolated tests). */
export function resetRuntimeConfigForTests(): void {
  activeConfig = null;
  activeMetadata = null;
  activeSdk = null;
  initPromise = null;
}

export function isRuntimeConfigInitialized(): boolean {
  return activeConfig !== null && activeSdk !== null;
}

export function getRuntimeConfig(): InstanceRuntimeConfig {
  return requireInitializedConfig();
}

export function getRuntimeMetadata(): RuntimeConfigMetadataSnapshot | null {
  requireInitializedConfig();
  return activeMetadata;
}

export function resolveApiUrl(): string {
  return requireInitializedConfig().apiBaseUrl;
}

/**
 * Resolve the Core API `/v1` Gateway base URL (`/v1/apps/:slug/*`) from the verified runtime config.
 */
export function resolveGatewayBaseUrl(): string {
  return `${requireInitializedConfig().apiOrigin}/v1`;
}

export function getWebbiSdk(): WebbiSDK {
  if (!activeSdk) {
    throw new Error('RUNTIME_CONFIG_NOT_INITIALIZED: WebbiSDK cannot be accessed before verified runtime config bootstrap.');
  }
  return activeSdk;
}

/**
 * Safely delegates property access and preserves exact `this` binding on methods of the initialized
 * `WebbiSDK` instance (avoids Proxy receiver binding mismatch bugs per R2-IR-02).
 * Throws `RUNTIME_CONFIG_NOT_INITIALIZED` fail-closed if accessed before bootstrap completes.
 */
export const webbios: WebbiSDK = new Proxy({} as WebbiSDK, {
  get(_target, prop) {
    const instance = getWebbiSdk() as unknown as Record<PropertyKey, unknown>;
    const value = Reflect.get(instance, prop, instance);
    if (typeof value === 'function') {
      return value.bind(instance);
    }
    return value;
  },
  set(_target, prop, value) {
    const instance = getWebbiSdk() as unknown as Record<PropertyKey, unknown>;
    return Reflect.set(instance, prop, value, instance);
  },
  has(_target, prop) {
    const instance = getWebbiSdk() as unknown as Record<PropertyKey, unknown>;
    return Reflect.has(instance, prop);
  },
});
