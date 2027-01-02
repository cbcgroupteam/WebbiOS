import { useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import { Check, Code2, Copy, Download, Image as ImageIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ChatImageCoverStatus } from './ChatImageCard';

const MAX_SVG_RENDER_BYTES = 200 * 1024; // 200 KB hard cap

export function buildSafeSvgDataUrl(rawSvg: string): string | null {
  const trimmed = rawSvg.trim();
  if (!trimmed || !/<svg[\s>]/i.test(trimmed)) return null;
  const byteLen = new TextEncoder().encode(trimmed).byteLength;
  if (byteLen > MAX_SVG_RENDER_BYTES) return null;
  const normalized = /xmlns\s*=/i.test(trimmed)
    ? trimmed
    : trimmed.replace(/<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(normalized)}`;
}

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

export function computeSvgPngDimensions(
  rawSvg: string,
  naturalWidth: number,
  naturalHeight: number
): { width: number; height: number } {
  let srcW = 0;
  let srcH = 0;
  const vbMatch = rawSvg.match(/viewBox\s*=\s*["']\s*([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)\s*["']/i);
  if (vbMatch) {
    const vbW = Number(vbMatch[3]);
    const vbH = Number(vbMatch[4]);
    if (Number.isFinite(vbW) && vbW > 0 && Number.isFinite(vbH) && vbH > 0) {
      srcW = vbW;
      srcH = vbH;
    }
  }
  if (!srcW || !srcH) {
    const openTag = rawSvg.match(/<svg\b[^>]*>/i)?.[0] ?? '';
    const wAttr = openTag.match(/\bwidth\s*=\s*["']\s*(\d+(?:\.\d+)?)(?:px)?\s*["']/i);
    const hAttr = openTag.match(/\bheight\s*=\s*["']\s*(\d+(?:\.\d+)?)(?:px)?\s*["']/i);
    if (wAttr && hAttr) {
      const wVal = Number(wAttr[1]);
      const hVal = Number(hAttr[1]);
      if (Number.isFinite(wVal) && wVal > 0 && Number.isFinite(hVal) && hVal > 0) {
        srcW = wVal;
        srcH = hVal;
      }
    }
  }
  if (!srcW || !srcH) {
    srcW = naturalWidth > 0 ? naturalWidth : 800;
    srcH = naturalHeight > 0 ? naturalHeight : 600;
  }

  const longest = Math.max(srcW, srcH);
  // A15: Preserve aspect ratio, targeting longest side between 1600 and 2048 px
  const targetLongest = longest < 1600 ? 1600 : longest > 2048 ? 2048 : longest;
  const scale = targetLongest / longest;
  return {
    width: Math.max(1, Math.round(srcW * scale)),
    height: Math.max(1, Math.round(srcH * scale)),
  };
}

function SvgPreviewBlock({
  rawCode,
  svgIndex,
  hasLinkedImageTarget,
  coverButtonLabel,
  coverStatus,
  onUseSvgAsCover,
  onUndoCover,
  onOpenLinkedItem,
  onTurnOnStorage,
}: {
  rawCode: string;
  svgIndex: number;
  hasLinkedImageTarget?: boolean;
  coverButtonLabel?: string;
  coverStatus?: ChatImageCoverStatus;
  onUseSvgAsCover?: (params: { dataUrl: string; alt: string; svgIndex: number }) => void;
  onUndoCover?: (svgIndex: number) => void;
  onOpenLinkedItem?: (url: string) => void;
  onTurnOnStorage?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const [showCode, setShowCode] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const dataUrl = buildSafeSvgDataUrl(rawCode);

  if (!dataUrl || loadFailed) {
    return <CodeBlock className="language-svg">{rawCode}</CodeBlock>;
  }

  const handleDownloadPng = () => {
    const img = imgRef.current;
    if (!img || !img.complete || img.naturalWidth === 0) return;
    const { width, height } = computeSvgPngDimensions(rawCode, img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(img, 0, 0, width, height);
    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'webbios-diagram.png';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    }, 'image/png');
  };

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
    <div
      data-testid="chat-svg-preview"
      className="my-3 rounded-xl border border-[var(--ws-line)] bg-[var(--ws-surface)] overflow-hidden"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-xs border-b border-[var(--ws-line)] bg-[var(--ws-hover)]/60">
        <span className="inline-flex items-center gap-1.5 font-medium text-[var(--ws-muted)]">
          <ImageIcon className="w-3.5 h-3.5" />
          <span>SVG</span>
        </span>
        <div className="flex flex-wrap items-center gap-1.5">
          {!showCode && hasLinkedImageTarget && onUseSvgAsCover && (
            <button
              type="button"
              disabled={coverStatus?.phase === 'saving' || coverStatus?.phase === 'attaching'}
              onClick={() => onUseSvgAsCover({ dataUrl, alt: '', svgIndex })}
              data-testid={`chat-svg-use-as-cover-${svgIndex}`}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-[7px] bg-[var(--ws-brand)] text-white hover:opacity-90 disabled:opacity-50 transition-colors"
            >
              <ImageIcon className="w-3.5 h-3.5" />
              <span>
                {coverStatus?.phase === 'saving'
                  ? isVi ? 'Đang lưu ảnh...' : 'Saving image...'
                  : coverStatus?.phase === 'attaching'
                    ? isVi ? 'Đang gắn ảnh đại diện...' : 'Attaching cover...'
                    : coverButtonLabel || (isVi ? 'Dùng làm ảnh đại diện' : 'Use as cover')}
              </span>
            </button>
          )}
          {!showCode && (
            <button
              type="button"
              onClick={handleDownloadPng}
              data-testid="chat-svg-download-png"
              className="inline-flex items-center gap-1 px-2 py-1 rounded-[7px] hover:bg-[var(--ws-hover)] text-[var(--ws-ink)] transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{t('workspace.chatImage.downloadPng', 'Download PNG')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowCode((v) => !v)}
            data-testid="chat-svg-toggle-code"
            className="inline-flex items-center gap-1 px-2 py-1 rounded-[7px] hover:bg-[var(--ws-hover)] text-[var(--ws-ink)] transition-colors"
          >
            <Code2 className="w-3.5 h-3.5" />
            <span>
              {showCode
                ? t('workspace.chatImage.viewPicture', 'View picture')
                : t('workspace.chatImage.viewCode', 'View code')}
            </span>
          </button>
          {showCode && (
            <button
              type="button"
              onClick={handleCopy}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-[7px] hover:bg-[var(--ws-hover)] text-[var(--ws-ink)] transition-colors"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-500" /> : <Copy className="w-3.5 h-3.5" />}
              <span>{copied ? t('workspace.chat.copied', 'Copied') : t('workspace.chat.copy', 'Copy')}</span>
            </button>
          )}
        </div>
      </div>
      {showCode ? (
        <pre className="p-3 overflow-x-auto text-[13px] leading-relaxed font-mono bg-slate-900 text-slate-100">
          <code>{rawCode}</code>
        </pre>
      ) : (
        <div className="p-3 bg-white dark:bg-slate-950 flex flex-col items-center justify-center gap-2">
          <img
            ref={imgRef}
            src={dataUrl}
            alt="SVG diagram"
            onError={() => setLoadFailed(true)}
            className="max-w-full max-h-[420px] h-auto object-contain block"
          />
          {coverStatus && coverStatus.phase !== 'idle' && (
            <div
              data-testid={`chat-svg-cover-status-${svgIndex}`}
              className="w-full rounded-lg border border-[var(--ws-line)] bg-[var(--ws-surface)] px-3 py-2 text-xs text-[var(--ws-ink)] flex flex-wrap items-center justify-between gap-2"
            >
              <span>
                {coverStatus.phase === 'done_published'
                  ? isVi ? 'Đã cập nhật ảnh đại diện bài viết.' : 'Article cover updated.'
                  : coverStatus.phase === 'done_draft'
                    ? isVi ? 'Đã lưu ảnh đại diện vào bản nháp.' : 'Cover saved to draft.'
                    : coverStatus.message || ''}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                {coverStatus.itemUrl && onOpenLinkedItem && (
                  <button
                    type="button"
                    onClick={() => onOpenLinkedItem(coverStatus.itemUrl!)}
                    className="underline font-medium text-[var(--ws-brand)]"
                  >
                    {isVi ? 'Xem bài viết' : 'Open article'}
                  </button>
                )}
                {coverStatus.canUndo && onUndoCover && (
                  <button
                    type="button"
                    onClick={() => onUndoCover(svgIndex)}
                    data-testid={`chat-svg-cover-undo-${svgIndex}`}
                    className="underline font-medium text-[var(--ws-muted)] hover:text-[var(--ws-ink)]"
                  >
                    {isVi ? 'Hoàn tác' : 'Undo'}
                  </button>
                )}
                {coverStatus.phase === 'storage_needed' && coverStatus.canManageStorage && onTurnOnStorage && (
                  <button
                    type="button"
                    onClick={onTurnOnStorage}
                    className="px-2 py-1 rounded bg-[var(--ws-brand)] text-white font-medium"
                  >
                    {isVi ? 'Bật kho ảnh' : 'Turn on image storage'}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * XSS-safe Markdown renderer (`skipHtml={true}`, no raw HTML plugins, zero executable HTML/JS,
 * strict URL protocol allowlist for links, isolated `<img src="data:image/svg+xml,...">` for finished
 * SVG blocks <= 200 KB, and scrollable GFM table support).
 */
export function SafeMarkdown({
  content,
  isStreaming = false,
  hasLinkedImageTarget,
  coverButtonLabel,
  getCoverStatus,
  onUseSvgAsCover,
  onUndoCover,
  onOpenLinkedItem,
  onTurnOnStorage,
}: {
  content: string;
  isStreaming?: boolean;
  hasLinkedImageTarget?: boolean;
  coverButtonLabel?: string;
  getCoverStatus?: (svgIndex: number) => ChatImageCoverStatus | undefined;
  onUseSvgAsCover?: (params: { dataUrl: string; alt: string; svgIndex: number }) => void;
  onUndoCover?: (svgIndex: number) => void;
  onOpenLinkedItem?: (url: string) => void;
  onTurnOnStorage?: () => void;
}) {
  const segments = splitMarkdownWithTables(content);
  let svgCounter = 0;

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
                const rawCode = String(children ?? '').replace(/\n$/, '');
                const lang = (className?.replace(/^language-/, '') || '').toLowerCase();
                const isBlock = Boolean(className) || String(children).includes('\n');
                if (isBlock) {
                  if (!isStreaming && lang === 'svg') {
                    const currentSvgIndex = svgCounter;
                    svgCounter += 1;
                    return (
                      <SvgPreviewBlock
                        rawCode={rawCode}
                        svgIndex={currentSvgIndex}
                        hasLinkedImageTarget={hasLinkedImageTarget}
                        coverButtonLabel={coverButtonLabel}
                        coverStatus={getCoverStatus?.(currentSvgIndex)}
                        onUseSvgAsCover={onUseSvgAsCover}
                        onUndoCover={onUndoCover}
                        onOpenLinkedItem={onOpenLinkedItem}
                        onTurnOnStorage={onTurnOnStorage}
                      />
                    );
                  }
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
