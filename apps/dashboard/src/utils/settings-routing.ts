import type { TFunction } from 'i18next';

export const SETTINGS_DIALOG_SECTIONS = [
  'account',
  'appearance',
  'general',
  'updates',
  'cloudflare',
  'ai',
  'ai-usage',
] as const;

export type SettingsSectionId = (typeof SETTINGS_DIALOG_SECTIONS)[number];

const NON_DIALOG_SETTINGS_PATHS = new Set([
  '/settings/domains',
  '/settings/security',
  '/settings/webhooks',
]);

export function isValidSettingsSection(section?: string | null): section is SettingsSectionId {
  return Boolean(section && (SETTINGS_DIALOG_SECTIONS as readonly string[]).includes(section));
}

/**
 * Returns true for `/settings` or `/settings/:section` routes handled by the Settings dialog
 * (including unknown `/settings/<slug>` so SettingsDialog can redirect to `/settings/account`),
 * and strictly false for standalone routes like `/settings/domains`.
 */
export function isSettingsDialogPath(pathname: string): boolean {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (NON_DIALOG_SETTINGS_PATHS.has(normalized)) return false;
  return normalized === '/settings' || normalized.startsWith('/settings/');
}

export function extractSettingsSection(pathname: string): string | undefined {
  const normalized = pathname.replace(/\/+$/, '') || '/';
  if (normalized === '/settings') return undefined;
  if (!normalized.startsWith('/settings/')) return undefined;
  return normalized.slice('/settings/'.length).split('/')[0] || undefined;
}

/**
 * Translates known Core API server error strings into localized UI messages.
 */
export function translateServerError(
  rawError: string | undefined | null,
  t: TFunction,
  fallbackKey: string,
  fallbackDefault: string
): string {
  const msg = (rawError || '').trim();
  if (!msg) return t(fallbackKey, fallbackDefault);

  const lower = msg.toLowerCase();
  if (lower.includes('incorrect current password')) {
    return t('settingsModal.errors.incorrectCurrentPassword', 'Incorrect current password.');
  }
  if (lower.includes('new password must differ')) {
    return t(
      'settingsModal.errors.newPasswordMustDiffer',
      'New password must be different from your current password.'
    );
  }
  if (lower.includes('at least 8 characters')) {
    return t('account.messages.passwordTooShort', 'New password must be at least 8 characters.');
  }
  if (lower.includes('insufficient permissions') || lower.includes('forbidden')) {
    return t(
      'settingsModal.errors.forbidden',
      'You do not have permission to perform this action.'
    );
  }
  if (lower.includes('unauthorized')) {
    return t('settingsModal.errors.unauthorized', 'Your session has expired. Please sign in again.');
  }
  if (lower.includes('reserved internal namespace')) {
    return t(
      'settingsModal.errors.reservedSetting',
      'This setting is managed by the system and cannot be modified here.'
    );
  }
  return msg;
}
