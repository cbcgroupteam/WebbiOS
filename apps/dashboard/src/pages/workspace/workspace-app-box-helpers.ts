/**
 * Pure helpers for the WorkspaceAppBox in Workspace chat (W1).
 * Generic text/date formatting only; no App-specific API knowledge.
 */

export const WORKSPACE_BOX_MIN_CHARS = 500;

function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts a display title from a completed chat answer for the pre-send WorkspaceAppBox:
 * - Requires at least 500 characters of text (`trimmed.length >= 500`).
 * - Priority 1: first level-1 heading (`# Title`).
 * - Priority 2: any heading (`##`..`######`) or a standalone line that is entirely bold
 *   (`**...**` or `__...__`) among the first 3 non-empty blocks.
 * - Returns `null` when the answer is shorter than 500 chars or has no qualifying title.
 */
export function extractAnswerBoxTitle(content: string | null | undefined): string | null {
  if (typeof content !== 'string') return null;
  const trimmed = content.trim();
  if (trimmed.length < WORKSPACE_BOX_MIN_CHARS) return null;

  const lines = trimmed.replace(/\r\n?/g, '\n').split('\n');

  // Pass 1: First level-1 heading outside fenced code blocks
  let inFence = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const h1 = line.match(/^#\s+(.+?)\s*#*$/);
    if (h1) {
      const cleaned = stripInlineMarkdown(h1[1]);
      if (cleaned) return cleaned;
    }
  }

  // Pass 2: Heading or standalone entirely-bold line among the first 3 non-empty blocks
  const blocks: string[] = [];
  let current: string[] = [];
  inFence = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      current.push(rawLine);
      continue;
    }
    if (!inFence && line === '') {
      if (current.length > 0) {
        blocks.push(current.join('\n').trim());
        current = [];
        if (blocks.length >= 3) break;
      }
      continue;
    }
    current.push(rawLine);
  }
  if (current.length > 0 && blocks.length < 3) {
    blocks.push(current.join('\n').trim());
  }

  for (const block of blocks.slice(0, 3)) {
    const firstLine = block.split('\n')[0]?.trim() ?? '';
    if (!firstLine || /^(`{3,}|~{3,})/.test(firstLine)) continue;
    const heading = firstLine.match(/^#{1,6}\s+(.+?)\s*#*$/);
    if (heading) {
      const cleaned = stripInlineMarkdown(heading[1]);
      if (cleaned) return cleaned;
    }
    if (!block.includes('\n')) {
      const boldStar = firstLine.match(/^\*\*([^*\n]+)\*\*$/);
      if (boldStar) {
        const cleaned = stripInlineMarkdown(boldStar[1]);
        if (cleaned) return cleaned;
      }
      const boldUnder = firstLine.match(/^__([^_\n]+)__$/);
      if (boldUnder) {
        const cleaned = stripInlineMarkdown(boldUnder[1]);
        if (cleaned) return cleaned;
      }
    }
  }

  return null;
}

/**
 * Formats an ISO timestamp for the WorkspaceAppBox status line in the user's local timezone and locale:
 * - Same local calendar day as `now`: hour and minute (e.g. `19:32`).
 * - Different day: date + hour and minute (e.g. `29/12/2026 19:32`).
 * - Missing or invalid ISO string: `null`.
 */
export function formatSourceLinkSentTime(
  iso: string | null | undefined,
  locale: string,
  now: Date = new Date()
): string | null {
  if (typeof iso !== 'string' || !iso.trim()) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;

  const isToday =
    parsed.getFullYear() === now.getFullYear() &&
    parsed.getMonth() === now.getMonth() &&
    parsed.getDate() === now.getDate();

  const resolvedLocale = locale?.toLowerCase().startsWith('vi') ? 'vi-VN' : 'en-GB';
  if (isToday) {
    return new Intl.DateTimeFormat(resolvedLocale, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(parsed);
  }
  return new Intl.DateTimeFormat(resolvedLocale, {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(parsed);
}
