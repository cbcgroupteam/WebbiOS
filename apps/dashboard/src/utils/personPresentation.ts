/**
 * Shared person presentation helpers for Sidebar account button and Timeline items:
 * - Unicode-safe initials (first + last word initials, e.g. "Nguyễn Minh Đức" -> "NĐ")
 * - Localized greeting name (Vietnamese given name = last word; English = first name)
 * - Draft saved timestamp (time alone for today; time + date for earlier days)
 */

export function getPersonInitials(name: string | null | undefined): string {
  const clean = (name || '').trim();
  if (!clean) return '?';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    const firstChar = Array.from(parts[0]!)[0] ?? '';
    const lastChar = Array.from(parts[parts.length - 1]!)[0] ?? '';
    return `${firstChar}${lastChar}`.toLocaleUpperCase();
  }
  return Array.from(clean).slice(0, 2).join('').toLocaleUpperCase();
}

export function getPersonFullName(
  user: { firstName?: string | null; lastName?: string | null; fullName?: string | null } | null | undefined
): string {
  if (!user) return '';
  const combined = [user.firstName, user.lastName]
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter(Boolean)
    .join(' ');
  if (combined) return combined;
  return typeof user.fullName === 'string' ? user.fullName.trim() : '';
}

export function getGreetingDisplayName(
  user: { firstName?: string | null; lastName?: string | null; fullName?: string | null } | null | undefined,
  lang: 'vi' | 'en',
  fallback: string
): string {
  const full = getPersonFullName(user);
  if (lang === 'vi') {
    if (full) {
      const parts = full.split(/\s+/).filter(Boolean);
      return parts[parts.length - 1] || full;
    }
    return fallback;
  }
  const first = typeof user?.firstName === 'string' ? user.firstName.trim() : '';
  if (first) return first;
  if (full) {
    const parts = full.split(/\s+/).filter(Boolean);
    return parts[0] || full;
  }
  return fallback;
}

export function formatDraftSavedTime(iso: string, lang: 'vi' | 'en', now: Date = new Date()): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  const clock = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const isSameLocalDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (isSameLocalDay) return clock;

  if (lang === 'vi') {
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    return `${clock}, ${dd}/${mm}`;
  }
  const datePart = new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
  }).format(d);
  return `${clock}, ${datePart}`;
}
