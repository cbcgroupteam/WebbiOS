import { useState } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { Button } from './Button';
import { MediaManager } from './MediaManager';
import { resolveMediaUrl } from './Image';

export interface ImagePickerProps {
  value?: string;
  onChange: (url: string) => void;
  clientApi: any;
  aspectRatio?: 'video' | 'square' | 'auto';
  placeholderTitle?: string;
  placeholderHint?: string;
  className?: string;
  disabled?: boolean;
}

export function ImagePicker({
  value,
  onChange,
  clientApi,
  aspectRatio = 'video',
  placeholderTitle = 'Chọn ảnh từ Thư viện Media',
  placeholderHint = 'Bấm để mở Media Manager',
  className = '',
  disabled = false,
}: ImagePickerProps) {
  const [isOpen, setIsOpen] = useState(false);

  const aspectClass =
    aspectRatio === 'square'
      ? 'aspect-square'
      : aspectRatio === 'auto'
      ? 'min-h-[160px]'
      : 'aspect-video';

  return (
    <div className={`w-full ${className}`}>
      {value ? (
        <div
          className={`relative group w-full ${aspectClass} rounded-lg border border-cf-border dark:border-slate-700 overflow-hidden bg-gray-50 dark:bg-slate-800 flex items-center justify-center`}
        >
          <img
            src={resolveMediaUrl(value)}
            alt="Preview"
            className="w-full h-full object-contain"
          />
          {!disabled && (
            <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center space-x-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="bg-white text-gray-800 hover:bg-gray-100 shadow-sm"
                onClick={() => setIsOpen(true)}
              >
                Thay đổi ảnh
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="bg-red-600 text-white border-red-600 hover:bg-red-700 shadow-sm"
                onClick={() => onChange('')}
              >
                Xóa ảnh
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div
          onClick={() => (!disabled ? setIsOpen(true) : undefined)}
          className={`w-full ${aspectClass} rounded-lg border-2 border-dashed border-cf-border dark:border-slate-700 ${
            !disabled ? 'hover:border-primary dark:hover:border-primary cursor-pointer hover:bg-blue-50/30 dark:hover:bg-slate-800' : 'opacity-50 cursor-not-allowed'
          } flex flex-col items-center justify-center p-4 text-center transition-colors bg-gray-50/50 dark:bg-slate-800/50`}
        >
          <ImageIcon className="h-8 w-8 mb-2 text-cf-gray-text dark:text-slate-400 opacity-60" />
          <span className="text-xs font-medium text-cf-text dark:text-white">
            {placeholderTitle}
          </span>
          <span className="text-[11px] text-cf-gray-text dark:text-slate-400 mt-0.5">
            {placeholderHint}
          </span>
        </div>
      )}

      {clientApi && (
        <MediaManager
          client={clientApi}
          isOpen={isOpen}
          onClose={() => setIsOpen(false)}
          onSelect={(url) => {
            onChange(url);
            setIsOpen(false);
          }}
        />
      )}
    </div>
  );
}
