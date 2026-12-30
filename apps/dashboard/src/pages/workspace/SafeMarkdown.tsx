import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import { Check, Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export function isSafeHref(href?: string): boolean {
  if (!href) return false;
  const trimmed = href.trim().toLowerCase();
  return trimmed.startsWith('https://') || trimmed.startsWith('http://') || trimmed.startsWith('mailto:');
}

type MarkdownSegment =
  | { kind: 'markdown'; text: string }
  | { kind: 'table'; headers: string[]; alignments: Array<'left' | 'center' | 'right'>; rows: string[][] };

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseSeparatorRow(line: string, expectedCols: number): Array<'left' | 'center' | 'right'> | null {
  if (!line.includes('|') && !line.includes('-')) return null;
  const cells = splitTableRow(line);
  if (cells.length !== expectedCols || cells.length === 0) return null;
  const aligns: Array<'left' | 'center' | 'right'> = [];
  for (const c of cells) {
    const clean = c.trim();
    // S11: GFM allows 1+ dashes per column (e.g. `|-|-|` or `|:---|:---:|`)
    if (!/^:?-{1,}:?$/.test(clean)) return null;
    if (clean.startsWith(':') && clean.endsWith(':')) aligns.push('center');
    else if (clean.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

export function splitMarkdownWithTables(content: string): MarkdownSegment[] {
  const lines = content.split(/\r?\n/);
  const segments: MarkdownSegment[] = [];
  let mdBuf: string[] = [];
  let inCodeFence = false;

  const flushMd = () => {
    if (mdBuf.length > 0) {
      segments.push({ kind: 'markdown', text: mdBuf.join('\n') });
      mdBuf = [];
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
      mdBuf.push(line);
      continue;
    }
    if (!inCodeFence && line.includes('|') && i + 1 < lines.length) {
      const headerCells = splitTableRow(line);
      const alignments = parseSeparatorRow(lines[i + 1]!, headerCells.length);
      if (headerCells.length >= 2 && alignments) {
        flushMd();
        const rows: string[][] = [];
        let j = i + 2;
        while (j < lines.length) {
          const rLine = lines[j]!;
          if (!rLine.trim() || !rLine.includes('|') || /^\s*```/.test(rLine)) break;
          const cells = splitTableRow(rLine);
          while (cells.length < headerCells.length) cells.push('');
          rows.push(cells.slice(0, headerCells.length));
          j += 1;
        }
        segments.push({ kind: 'table', headers: headerCells, alignments, rows });
        i = j - 1;
        continue;
      }
    }
    mdBuf.push(line);
  }
  flushMd();
  return segments;
}

function CodeBlock({ children, className }: { children: React.ReactNode; className?: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const rawCode = String(children ?? '').replace(/\n$/, '');
  const lang = className?.replace(/^language-/, '') || '';

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(rawCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  return (
    <div className="my-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-900 text-slate-100 overflow-hidden">
      <div className="flex items-center justify-between px-3 py-1.5 text-xs text-slate-400 border-b border-slate-800 bg-slate-950/60">
        <span className="font-mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded hover:bg-slate-800 text-slate-300 transition-colors"
          aria-label={t('workspace.chat.copyCode', 'Copy code')}
        >
          {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
          <span>{copied ? t('workspace.chat.copied', 'Copied') : t('workspace.chat.copy', 'Copy')}</span>
        </button>
      </div>
      <pre className="p-3 overflow-x-auto text-[13px] leading-relaxed font-mono">
        <code>{rawCode}</code>
      </pre>
    </div>
  );
}

function InlineCellMarkdown({ text }: { text: string }) {
  // S11: Preserve `<br>`, `<br/>`, `<br />` inside table cells as real line breaks
  const parts = text.split(/<br\s*\/?>/i);
  return (
    <>
      {parts.map((part, idx) => (
        <span key={idx}>
          {idx > 0 && <br />}
          <ReactMarkdown
            skipHtml
            components={{
              p: ({ children }) => <>{children}</>,
              a: ({ href, children }) =>
                isSafeHref(href) ? (
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[var(--ws-brand)] underline hover:opacity-80"
                  >
                    {children}
                  </a>
                ) : (
                  <span>{children}</span>
                ),
              code: ({ children }) => (
                <code className="px-1 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[12.5px] font-mono">
                  {children}
                </code>
              ),
            }}
          >
            {part}
          </ReactMarkdown>
        </span>
      ))}
    </>
  );
}

/**
 * XSS-safe Markdown renderer (`skipHtml={true}`, no raw HTML plugins, zero executable HTML/JS,
 * strict URL protocol allowlist for links, and scrollable GFM table support).
 */
export function SafeMarkdown({ content }: { content: string }) {
  const segments = splitMarkdownWithTables(content);

  return (
    <div className="prose prose-sm dark:prose-invert max-w-none break-words leading-[1.68] text-[15px] text-[var(--ws-ink)]">
      {segments.map((seg, idx) => {
        if (seg.kind === 'table') {
          return (
            <div
              key={`tbl-${idx}`}
              data-testid="chat-markdown-table-wrap"
              className="my-3 w-full max-w-full overflow-x-auto rounded-[10px] border border-[var(--ws-line)] bg-[var(--ws-surface)]"
            >
              <table className="w-full border-collapse text-[13.5px] leading-[1.55] text-[var(--ws-ink)]">
                <thead>
                  <tr className="border-b border-[var(--ws-line)] bg-[var(--ws-hover)]">
                    {seg.headers.map((h, ci) => (
                      <th
                        key={ci}
                        style={{ textAlign: seg.alignments[ci] ?? 'left' }}
                        className="px-3 py-2 font-semibold text-[var(--ws-ink)] whitespace-nowrap"
                      >
                        <InlineCellMarkdown text={h} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {seg.rows.map((row, ri) => (
                    <tr
                      key={ri}
                      className="border-b last:border-b-0 border-[var(--ws-line)] hover:bg-[var(--ws-hover)]/50 transition-colors"
                    >
                      {row.map((cell, ci) => (
                        <td
                          key={ci}
                          style={{ textAlign: seg.alignments[ci] ?? 'left' }}
                          className="px-3 py-2 text-[var(--ws-ink)] align-top"
                        >
                          <InlineCellMarkdown text={cell} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }

        return (
          <ReactMarkdown
            key={`md-${idx}`}
            skipHtml
            components={{
              h1: ({ children }) => <h1 className="text-[19px] font-semibold mt-5 mb-2 text-[var(--ws-ink)]">{children}</h1>,
              h2: ({ children }) => <h2 className="text-[17px] font-semibold mt-4 mb-2 text-[var(--ws-ink)]">{children}</h2>,
              h3: ({ children }) => <h3 className="text-[15.5px] font-semibold mt-3.5 mb-1.5 text-[var(--ws-ink)]">{children}</h3>,
              p: ({ children }) => <p className="my-2.5 leading-[1.68]">{children}</p>,
              ul: ({ children }) => <ul className="my-2.5 pl-5 list-disc space-y-1.5">{children}</ul>,
              ol: ({ children }) => <ol className="my-2.5 pl-5 list-decimal space-y-1.5">{children}</ol>,
              li: ({ children }) => <li className="leading-[1.62]">{children}</li>,
              a: ({ href, children }) =>
                isSafeHref(href) ? (
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[var(--ws-brand)] underline hover:opacity-80"
                  >
                    {children}
                  </a>
                ) : (
                  <span>{children}</span>
                ),
              code: ({ className, children, ...props }) => {
                const isBlock = Boolean(className) || String(children).includes('\n');
                if (isBlock) {
                  return <CodeBlock className={className}>{children}</CodeBlock>;
                }
                return (
                  <code
                    {...props}
                    className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-[13px] font-mono"
                  >
                    {children}
                  </code>
                );
              },
              pre: ({ children }) => <>{children}</>,
            }}
          >
            {seg.text}
          </ReactMarkdown>
        );
      })}
    </div>
  );
}
