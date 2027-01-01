/**
 * Shared formatting, key pre-validation, and polling utilities for Settings > AI and AI usage.
 */

import { ApiHttpError } from '@webbios/sdk';
import type { AiProviderCatalogEntry, AiProviderView } from '../../services/aiWorkspaceService';

export function formatNumberLocale(value: number, locale: string, maxFractionDigits = 2): string {
  if (!Number.isFinite(value)) return '0';
  const loc = locale.toLowerCase().startsWith('vi') ? 'vi-VN' : 'en-US';
  return new Intl.NumberFormat(loc, {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxFractionDigits,
  }).format(value);
}

export function formatUsdAmount(value: number, locale: string): string {
  if (!Number.isFinite(value) || value === 0) return '0 USD';
  const maxDigits = value < 0.01 ? 4 : value < 1 ? 3 : 2;
  return `${formatNumberLocale(value, locale, maxDigits)} USD`;
}

export function formatModelPrice(
  model: {
    priceKnown: boolean;
    pricingModel?: 'per_token' | 'per_image' | 'image_tokens';
    capabilities: Array<'text' | 'image'>;
    inputUsdPer1M?: number;
    outputUsdPer1M?: number;
    imageUsdPerImage?: number;
  },
  isVi: boolean
): string {
  const locale = isVi ? 'vi-VN' : 'en-US';
  if (!model.priceKnown) {
    return isVi ? 'Chưa có giá' : 'No price yet';
  }
  if (model.pricingModel === 'image_tokens') {
    const amt = formatNumberLocale(0.032, locale, 3);
    return isVi ? `Khoảng ${amt} USD mỗi ảnh (1:1)` : `About ${amt} USD per image (1:1)`;
  }
  if (model.capabilities.includes('image') && (model.imageUsdPerImage ?? 0) > 0) {
    const amt = formatNumberLocale(model.imageUsdPerImage!, locale, 4);
    return isVi ? `${amt} USD mỗi ảnh` : `${amt} USD per image`;
  }
  const inStr = formatNumberLocale(model.inputUsdPer1M ?? 0, locale, 3);
  const outStr = formatNumberLocale(model.outputUsdPer1M ?? 0, locale, 3);
  return isVi
    ? `Vào ${inStr} USD · Ra ${outStr} USD / 1 triệu token`
    : `In ${inStr} USD · Out ${outStr} USD / 1M tokens`;
}

export function formatDateLocale(isoDate: string | null | undefined, locale: string): string {
  if (!isoDate) return '';
  const d = new Date(isoDate.length === 10 ? `${isoDate}T00:00:00Z` : isoDate);
  if (Number.isNaN(d.getTime())) return isoDate;
  const loc = locale.toLowerCase().startsWith('vi') ? 'vi-VN' : 'en-US';
  return new Intl.DateTimeFormat(loc, { day: '2-digit', month: '2-digit', year: 'numeric' }).format(d);
}

/**
 * Formats 00:00 UTC in the user's local time zone (e.g., "7 giờ sáng" in `vi` for UTC+7, "7:00 AM" in `en`).
 */
export function formatUtcMidnightInLocalTime(isVi: boolean): string {
  const d = new Date(Date.UTC(2027, 0, 1, 0, 0, 0));
  const hours = d.getHours();
  const minutes = d.getMinutes();
  if (isVi) {
    const minPart = minutes > 0 ? `:${String(minutes).padStart(2, '0')}` : '';
    if (hours === 0) return `0${minPart} giờ đêm`;
    if (hours < 12) return `${hours}${minPart} giờ sáng`;
    if (hours === 12) return `12${minPart} giờ trưa`;
    if (hours < 18) return `${hours - 12}${minPart} giờ chiều`;
    return `${hours - 12}${minPart} giờ tối`;
  }
  return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(d);
}

export function extractAiErrorCode(err: unknown): string | null {
  if (typeof err === 'string' && err.trim()) return err.trim();
  if (err instanceof ApiHttpError && err.errorCode) return err.errorCode;
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.normalizedErrorCode === 'string' && rec.normalizedErrorCode) return rec.normalizedErrorCode;
    if (typeof rec.normalized_error_code === 'string' && rec.normalized_error_code) return rec.normalized_error_code;
    if (typeof rec.errorCode === 'string' && rec.errorCode) return rec.errorCode;
    if (typeof rec.error_code === 'string' && rec.error_code) return rec.error_code;
  }
  return null;
}

export function getProviderKeyErrorText(
  code: string | null,
  providerName: string,
  isVi: boolean
): string {
  switch (code) {
    case 'WRONG_KEY':
      return isVi
        ? `${providerName} không nhận khóa này. Kiểm tra lại hoặc tạo khóa mới.`
        : `${providerName} did not accept this key. Check it or create a new one.`;
    case 'NO_CREDIT':
      return isVi
        ? `Tài khoản ${providerName} đã hết tiền. Nạp thêm rồi thử lại.`
        : `Your ${providerName} account has no credit left. Top up and try again.`;
    case 'REGION_NOT_SERVED':
      return isVi
        ? `${providerName} không phục vụ khu vực mà máy chủ vừa gọi từ đó. Khóa có thể vẫn đúng, thử lại sau ít phút.`
        : `${providerName} does not serve the region the server called from. Your key may still be valid; try again in a few minutes.`;
    case 'NO_PERMISSION':
      return isVi
        ? `Khóa này thiếu quyền hoặc máy chủ đang ở khu vực ${providerName} chưa phục vụ. Kiểm tra quyền khóa hoặc thử lại sau ít phút.`
        : `This key lacks permission, or the server is in a region ${providerName} does not serve. Check key permissions or try again in a few minutes.`;
    case 'PROVIDER_ALREADY_ADDED':
      return isVi
        ? `${providerName} đã được thêm rồi.`
        : `${providerName} has already been added.`;
    case 'TIMEOUT':
    case 'PROVIDER_DOWN':
    default:
      return isVi
        ? `Chưa kiểm tra được vì ${providerName} không trả lời. Khóa chưa được lưu, thử lại sau.`
        : `Could not check because ${providerName} did not reply. The key was not saved; try again later.`;
  }
}

export interface KeyPrecheckResult {
  status: 'empty' | 'ok' | 'blocked' | 'unknown_prefix' | 'other_provider';
  otherProviderName?: string;
  warningText?: string;
}

/**
 * Client-side API key pre-check BEFORE any network request is sent.
 * Compares the longest prefix first across all providers in `providerCatalog`.
 */
export function precheckApiKey(
  rawKey: string,
  targetProvider: AiProviderCatalogEntry,
  catalog: readonly AiProviderCatalogEntry[],
  isVi: boolean
): KeyPrecheckResult {
  const key = rawKey.trim();
  if (!key) return { status: 'empty' };

  const prefixLabel =
    targetProvider.knownKeyPrefixes.length > 0 ? targetProvider.knownKeyPrefixes[0] : '';

  const baseWarning = prefixLabel
    ? isVi
      ? `Đây có vẻ không phải khóa ${targetProvider.name} (thường bắt đầu bằng ${prefixLabel}). Có thể trình duyệt đã tự điền mật khẩu. Nội dung này chưa được gửi đi đâu.`
      : `This does not look like a ${targetProvider.name} key (usually starts with ${prefixLabel}). Your browser may have autofilled a password. Nothing has been sent.`
    : isVi
      ? `Đây có vẻ không phải khóa ${targetProvider.name}. Có thể trình duyệt đã tự điền mật khẩu. Nội dung này chưa được gửi đi đâu.`
      : `This does not look like a ${targetProvider.name} key. Your browser may have autofilled a password. Nothing has been sent.`;

  // Hard blocks: contains `@`, whitespace, or shorter than 20 characters -> button stays disabled
  if (key.includes('@') || /\s/.test(key) || key.length < 20) {
    return { status: 'blocked', warningText: baseWarning };
  }

  // Compare longest prefix first across ALL providers in the catalogue
  const allPrefixes: Array<{ prefix: string; provider: AiProviderCatalogEntry }> = [];
  for (const p of catalog) {
    for (const pref of p.knownKeyPrefixes) {
      if (pref) allPrefixes.push({ prefix: pref, provider: p });
    }
  }
  allPrefixes.sort((a, b) => b.prefix.length - a.prefix.length);

  const matched = allPrefixes.find((entry) => key.startsWith(entry.prefix));
  if (matched) {
    if (matched.provider.type === targetProvider.type) {
      return { status: 'ok' };
    }
    const otherMsg = isVi
      ? `Đây là khóa ${matched.provider.name}. ${baseWarning}`
      : `This is a ${matched.provider.name} key. ${baseWarning}`;
    return {
      status: 'other_provider',
      otherProviderName: matched.provider.name,
      warningText: otherMsg,
    };
  }

  // If the target provider declares known prefixes and none matched -> allow override button
  if (targetProvider.knownKeyPrefixes.length > 0) {
    return { status: 'unknown_prefix', warningText: baseWarning };
  }

  return { status: 'ok' };
}

export type ProviderDisplayStatus = 'active' | 'paused' | 'rejected' | 'reenter_key' | 'no_models';

export function getProviderDisplayStatus(
  provider: AiProviderView,
  verifiedModelCount: number
): ProviderDisplayStatus {
  if (!provider.enabled) return 'paused';
  if (provider.lastTestStatus === 'key_unreadable') return 'reenter_key';
  if (provider.lastTestStatus === 'error' || provider.lastTestStatus === 'failed') return 'rejected';
  if (verifiedModelCount === 0) return 'no_models';
  return 'active';
}

export function getBrokenReasonSuffix(
  status: 'ok' | 'missing' | 'key_unreadable' | 'disabled' | 'rejected',
  isVi: boolean
): string {
  switch (status) {
    case 'rejected':
      return isVi ? 'khóa bị từ chối' : 'key rejected';
    case 'key_unreadable':
      return isVi ? 'cần nhập lại khóa' : 're-enter key';
    case 'disabled':
      return isVi ? 'đang tắt' : 'paused';
    case 'missing':
    default:
      return isVi ? 'không khả dụng' : 'unavailable';
  }
}

export async function pollAsyncJobUntilDone<T extends { status: string }>(
  fetcher: () => Promise<T>,
  maxAttempts = 45,
  intervalMs = 700
): Promise<T> {
  for (let i = 0; i < maxAttempts; i++) {
    const res = await fetcher();
    if (res.status !== 'queued' && res.status !== 'running') {
      return res;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const err = new Error('TIMEOUT');
  (err as Error & { errorCode?: string }).errorCode = 'TIMEOUT';
  throw err;
}
