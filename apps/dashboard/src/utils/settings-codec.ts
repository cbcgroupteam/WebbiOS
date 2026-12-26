/**
 * Pure helpers for reading/writing WebbiOS settings and resolving UI language.
 *
 * - Reads both single-encoded and legacy double-encoded JSON string values safely.
 * - Builds dirty-only PUT payloads without double-encoding and never includes reserved prefixes.
 * - Resolves effective language strictly in order: user > instance > en.
 */

export const USER_LANGUAGE_STORAGE_KEY = 'webbios_user_language';

const RESERVED_PREFIXES = ['cloudflare.', 'system.internal.', 'executor.', 'ui.domain_guidance_seen.'];

export function isClientReservedSettingKey(key: string): boolean {
  return RESERVED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Unwraps JSON-encoded setting values, including legacy double-encoded strings
 * (e.g. `"\"My Site\""` -> `"My Site"`, `"\"true\""` -> `true`, `"false"` -> `false`).
 */
export function decodeSettingValue(raw: unknown): unknown {
  let current: unknown = raw;
  for (let depth = 0; depth < 3; depth += 1) {
    if (typeof current !== 'string') {
      return current;
    }
    const trimmed = current.trim();
    if (!trimmed) {
      return current;
    }
    const looksJson =
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      trimmed === 'true' ||
      trimmed === 'false' ||
      trimmed === 'null' ||
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'));
    if (!looksJson) {
      return current;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed === current) {
        return current;
      }
      current = parsed;
    } catch {
      return current;
    }
  }
  return current;
}

export function decodeSettingsMap(rawMap: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawMap || {})) {
    out[key] = decodeSettingValue(value);
  }
  return out;
}

export function toBooleanSetting(value: unknown): boolean {
  const decoded = decodeSettingValue(value);
  if (typeof decoded === 'boolean') return decoded;
  if (typeof decoded === 'string') return decoded.toLowerCase() === 'true';
  return Boolean(decoded);
}

/**
 * Builds a minimal PUT /v1/admin/settings payload containing ONLY changed, allowed, non-reserved keys.
 * Values are left as raw JS values (never pre-stringified) because the server JSON-encodes each value once.
 */
export function buildDirtySettingsPayload(
  initial: Record<string, unknown>,
  current: Record<string, unknown>,
  allowedKeys: readonly string[]
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const key of allowedKeys) {
    if (isClientReservedSettingKey(key)) continue;
    const prevVal = initial[key];
    const nextVal = current[key];
    if (JSON.stringify(prevVal) !== JSON.stringify(nextVal)) {
      payload[key] = nextVal;
    }
  }
  return payload;
}

export function normalizeLangCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.toLowerCase().startsWith('vi')) return 'vi';
  if (trimmed.toLowerCase().startsWith('en')) return 'en';
  return trimmed;
}

/**
 * Resolves effective UI language strictly in order: user > instance > en.
 */
export function resolveEffectiveLanguage(
  userLanguage: string | null | undefined,
  instanceLanguage: string | null | undefined
): string {
  return normalizeLangCode(userLanguage) || normalizeLangCode(instanceLanguage) || 'en';
}
