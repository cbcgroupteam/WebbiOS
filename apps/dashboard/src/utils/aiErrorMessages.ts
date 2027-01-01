/**
 * Shared EN/VI user-facing AI error translator (R2-8 & R3-2).
 * Never displays raw error codes like `SPEND_LIMIT_EXCEEDED` as the user message.
 */

type TFunc = (key: string, defaultValue: string) => string;

const KNOWN_AI_ERROR_DEFAULTS: Record<string, string> = {
  WRONG_KEY: 'Your provider API key is invalid. Check the key in Settings > AI and try again.',
  NO_PERMISSION: 'This API key lacks permission, or the server is in a region the provider does not serve. Check key permissions or try again in a few minutes.',
  REGION_NOT_SERVED: 'This provider does not serve the region the server called from. Your key may still be valid; try again in a few minutes.',
  ORG_VERIFICATION_REQUIRED: 'This image model requires a verified organization in your OpenAI account settings.',
  PROVIDER_ALREADY_ADDED: 'This provider is already added.',
  NO_CREDIT: 'Your provider account has no remaining credit or billing is not enabled. Top up your provider account and retry.',
  TOO_MANY_REQUESTS: 'Too many requests were sent to the provider. Wait a moment and try again.',
  REFUSED_CONTENT: 'The provider refused this request due to safety rules. Try rephrasing your prompt.',
  MODEL_NOT_FOUND: 'This model was not found on the provider. Load models again or pick another model in Settings > AI.',
  TIMEOUT: 'The request timed out before the provider replied. Please try again.',
  LENGTH_LIMIT: 'The model reached its output length limit before finishing. Try a shorter request or a model with a larger output limit.',
  PROVIDER_DOWN: 'The AI provider is temporarily unavailable. Please try again in a few minutes.',
  PRICE_UNKNOWN: 'This model has no price yet. Update AI Services to use it.',
  OWNER_PRICING_DISABLED: 'Model prices are managed automatically by AI Services.',
  MISSING_PRICE_VALUE: 'Please enter all required prices before saving.',
  FREE_PRICE_CONFIRMATION_REQUIRED: 'To save a $0 price, check the box confirming this model is free.',
  LIMIT_CHOICE_REQUIRED: 'Choose a daily/monthly spending limit or explicitly select No limit in Settings > AI before enabling your keys.',
  SPEND_LIMIT_EXCEEDED: 'Your estimated daily or monthly spending limit has been reached. Raise the limit in Settings > AI or switch back to Free-first.',
  SPEND_LIMIT_TOO_SMALL_FOR_MODEL: 'Your remaining spending limit is too small for this model. Increase the limit or choose a lower-cost model in Settings > AI.',
  MODEL_REQUIRES_PAID_PLAN: 'This conversation is set to a paid model while Free-first mode is active. Switch to your provider keys in Settings > AI or pick a free model.',
  MODEL_UNAVAILABLE: 'The selected model is currently unavailable. Pick another model in the chat menu or check Settings > AI.',
  REFERENCE_LOAD_FAILED: 'One of the reference images could not be loaded. Re-upload the image and try again.',
  IDEMPOTENCY_KEY_CONFLICT: 'This request was already used for another operation. Please retry.',
  BINDING_UNAVAILABLE: 'Free-first Cloudflare Workers AI is not available on this server. Enable your provider keys in Settings > AI.',
  FREE_QUOTA_EXHAUSTED: 'Today’s free Cloudflare Workers AI allowance has been reached. Wait for reset or enable your provider keys in Settings > AI.',
  BUDGET_EXCEEDED: 'Today’s local Neuron limit has been reached. Adjust your limit or enable your provider keys in Settings > AI.',
  GENERATION_INTERRUPTED: 'The response was interrupted before completing. Please try again.',
  MODEL_SAVE_FAILED: 'Could not switch the conversation model. Please try choosing the model again.',
};

const SETTINGS_LINK_CODES = new Set<string>([
  'WRONG_KEY',
  'NO_PERMISSION',
  'NO_CREDIT',
  'MODEL_NOT_FOUND',
  'PRICE_UNKNOWN',
  'LIMIT_CHOICE_REQUIRED',
  'SPEND_LIMIT_EXCEEDED',
  'SPEND_LIMIT_TOO_SMALL_FOR_MODEL',
  'MODEL_REQUIRES_PAID_PLAN',
  'MODEL_UNAVAILABLE',
  'BINDING_UNAVAILABLE',
  'FREE_QUOTA_EXHAUSTED',
  'BUDGET_EXCEEDED',
]);

export function aiErrorNeedsSettingsLink(code?: string | null): boolean {
  if (!code) return false;
  return SETTINGS_LINK_CODES.has(code);
}

export function translateAiError(t: TFunc, code?: string | null, fallback?: string): string {
  const normalizedCode = code === 'TRUNCATED_EMPTY_OUTPUT' ? 'LENGTH_LIMIT' : code;
  if (normalizedCode && normalizedCode in KNOWN_AI_ERROR_DEFAULTS) {
    return t(`settingsModal.ai.errors.${normalizedCode}`, KNOWN_AI_ERROR_DEFAULTS[normalizedCode]);
  }
  if (fallback && fallback.trim().length > 0) {
    // Strip leading raw error code prefix if present (e.g. "SPEND_LIMIT_EXCEEDED: ...")
    const cleaned = fallback.replace(/^[A-Z0-9_]{3,}:\s*/, '').trim();
    if (cleaned.length > 0) return cleaned;
  }
  return t('settingsModal.ai.errors.GENERIC', 'Action could not be completed. Please try again.');
}
