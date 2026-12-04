/**
 * Formats a numeric value into a localized currency string.
 * e.g., 250000 -> "250.000 ₫"
 */
export function formatCurrency(value: number = 0, currency = 'VND', locale = 'vi-VN'): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency }).format(value || 0);
}

/**
 * Formats a Date object, ISO date string, or timestamp into localized date string.
 * e.g., "2026-07-22T10:00:00Z" -> "22/07/2026"
 */
export function formatDate(date?: string | Date | number | null, locale = 'vi-VN', options?: Intl.DateTimeFormatOptions): string {
  if (!date) return '';
  const d = new Date(date);
  if (isNaN(d.getTime())) return '';
  const defaultOptions: Intl.DateTimeFormatOptions = options || { day: '2-digit', month: '2-digit', year: 'numeric' };
  return new Intl.DateTimeFormat(locale, defaultOptions).format(d);
}

/**
 * Formats a Date object or ISO date string into localized date and time string.
 * e.g., "2026-07-22T10:00:00Z" -> "22/07/2026 10:00"
 */
export function formatDateTime(date?: string | Date | number | null, locale = 'vi-VN'): string {
  return formatDate(date, locale, { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}
