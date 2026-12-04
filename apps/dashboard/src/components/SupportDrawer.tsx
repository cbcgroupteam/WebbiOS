import React from 'react';
import { X, ExternalLink, LifeBuoy } from 'lucide-react';
import { useTranslation } from 'react-i18next';

interface SupportDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  url?: string;
  docId?: string;
}

export const SupportDrawer: React.FC<SupportDrawerProps> = ({ isOpen, onClose, url, docId }) => {
  const { i18n } = useTranslation();
  if (!isOpen) return null;

  const currentLang = i18n.language || 'vi';

  let resolvedUrl = url || 'https://wiki.webbios.dev';
  if (docId) {
    resolvedUrl = `https://wiki.webbios.dev/document/${docId}?lang=${currentLang}`;
  }

  const getEmbedUrl = (rawUrl: string) => {
    try {
      const urlObj = new URL(rawUrl);
      urlObj.searchParams.set('embed', 'true');
      return urlObj.toString();
    } catch {
      return rawUrl.includes('?') ? `${rawUrl}&embed=true` : `${rawUrl}?embed=true`;
    }
  };

  const embedUrl = getEmbedUrl(resolvedUrl);

  return (
    <div className="h-full flex flex-col bg-white dark:bg-slate-900 border-l border-cf-border dark:border-slate-800 shrink-0 w-[420px] transition-all duration-300">
      {/* Header */}
      <div className="flex items-center justify-between px-5 py-4 border-b border-cf-border dark:border-slate-800 shrink-0">
        <div className="flex items-center gap-2">
          <div className="p-1.5 bg-blue-50 dark:bg-blue-900/30 text-blue-600 dark:text-blue-400 rounded-md">
            <LifeBuoy size={18} />
          </div>
          <div>
            <h3 className="font-semibold text-cf-text dark:text-slate-100 leading-tight">Trung tâm Hỗ trợ</h3>
            <p className="text-[11px] text-cf-gray-text mt-0.5">Tài liệu hướng dẫn & Bot WebbiOS</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <a
            href={resolvedUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="p-1.5 text-cf-gray-text hover:text-blue-600 dark:hover:text-blue-400 hover:bg-blue-50 dark:hover:bg-slate-800 rounded-md transition-colors"
            title="Mở trong tab mới"
          >
            <ExternalLink size={16} />
          </a>
          <button
            onClick={onClose}
            className="p-1.5 text-cf-gray-text hover:text-red-600 dark:hover:text-red-400 hover:bg-red-50 dark:hover:bg-slate-800 rounded-md transition-colors"
            title="Đóng"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* Content Area */}
      <div className="flex-1 overflow-hidden relative bg-white dark:bg-slate-900">
        <div className="absolute inset-0 flex flex-col items-center justify-center p-6 text-center z-0">
          <Loader size={24} className="text-gray-300 dark:text-slate-700 animate-spin mb-4" />
          <p className="text-sm text-gray-400 dark:text-slate-500">Đang tải trung tâm hỗ trợ...</p>
        </div>
        <iframe
          src={embedUrl}
          className="w-full h-full border-0 relative z-10 bg-transparent"
          title="WebbiOS Support"
          sandbox="allow-scripts allow-same-origin allow-popups allow-forms"
        />
      </div>
    </div>
  );
};

// Simple loader icon since we didn't import it from lucide
function Loader(props: any) {
  return (
    <svg
      {...props}
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </svg>
  );
}
