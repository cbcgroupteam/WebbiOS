import * as React from 'react';
import { ImageIcon } from 'lucide-react';
import { cn } from '../lib/utils';

export function resolveMediaUrl(url?: string): string {
  if (!url) return '';
  if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('data:')) {
    return url;
  }
  const cdnUrl = 'https://cdn.webbios.dev';
  return `${cdnUrl.replace(/\/$/, '')}${url.startsWith('/') ? '' : '/'}${url}`;
}

export interface ImageProps extends React.ImgHTMLAttributes<HTMLImageElement> {
  src?: string;
  alt?: string;
  fallbackIcon?: React.ReactNode;
  fallbackSrc?: string;
}

export function Image({
  src,
  alt = 'Image',
  fallbackIcon,
  fallbackSrc,
  className,
  onError,
  ...props
}: ImageProps) {
  const [hasError, setHasError] = React.useState(false);

  React.useEffect(() => {
    setHasError(false);
  }, [src]);

  const resolvedUrl = resolveMediaUrl(src);

  if (!resolvedUrl || hasError) {
    if (fallbackSrc && !hasError) {
      return (
        <img
          src={resolveMediaUrl(fallbackSrc)}
          alt={alt}
          className={className}
          onError={() => setHasError(true)}
          {...props}
        />
      );
    }
    return (
      <div
        className={cn(
          'w-10 h-10 rounded-lg bg-gray-100 dark:bg-slate-800 flex items-center justify-center shrink-0 text-cf-gray-text dark:text-slate-400 border border-gray-200 dark:border-slate-700',
          className
        )}
      >
        {fallbackIcon || <ImageIcon className="h-5 w-5 opacity-60" />}
      </div>
    );
  }

  return (
    <img
      src={resolvedUrl}
      alt={alt}
      className={className}
      onError={(e) => {
        setHasError(true);
        onError?.(e);
      }}
      {...props}
    />
  );
}
