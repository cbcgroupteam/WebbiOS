import { WebbiSDK } from '@webbios/sdk';

export const resolveApiUrl = () => {
  // 1. Prioritize explicit environment configuration
  if (import.meta.env.VITE_API_URL) {
    return import.meta.env.VITE_API_URL;
  }

  const hostname = window.location.hostname;

  // 2. Local development environment
  if (hostname === 'localhost' || hostname === '127.0.0.1') {
    return 'http://127.0.0.1:8787/v1/admin';
  }

  // 3. Domain convention (admin.<domain> -> api.<domain>)
  if (hostname.startsWith('admin.')) {
    return `https://${hostname.replace('admin.', 'api.')}/v1/admin`;
  }

  // 4. Safe same-origin fallback (no hardcoded internal or developer workers.dev subdomains)
  return `${window.location.origin}/v1/admin`;
};

/**
 * Additive helper resolving the Core API `/v1` Gateway base URL (`/v1/apps/:slug/*`)
 * derived from `resolveApiUrl()`. Does not modify `/v1/admin/*` behavior and does not
 * promote any DRAFT contract.
 */
export const resolveGatewayBaseUrl = (): string => {
  const adminUrl = String(resolveApiUrl() || '').replace(/\/+$/, '');
  if (adminUrl.endsWith('/v1/admin')) {
    return adminUrl.slice(0, -'/admin'.length);
  }
  return adminUrl;
};

export const webbios = new WebbiSDK({
  endpoint: resolveApiUrl(),
});
