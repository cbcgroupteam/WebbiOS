import { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import { Check, Copy } from 'lucide-react';
import { useTranslation } from 'react-i18next';

function isSafeHref(href?: string): boolean {
  if (!href) return false;
  const trimmed = href.trim().toLowerCase();
  return trimmed.startsWith('https://') || trimmed.startsWith('http://') || trimmed.startsWith('mailto:');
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

/**
 * XSS-safe Markdown renderer (`skipHtml={true}`, no raw HTML plugins, zero executable HTML/JS,
 * strict URL protocol allowlist for links).
 */
export function SafeMarkdown({ content }: { content: string }) {
  return (
    <div className="prose prose-sm dark:prose-invert max-w-none break-words leading-[1.68] text-[15px] text-[var(--ws-ink)]">
      <ReactMarkdown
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
        {content}
      </ReactMarkdown>
    </div>
  );
}
