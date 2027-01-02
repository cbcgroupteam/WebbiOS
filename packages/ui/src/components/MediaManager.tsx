import React, { useState, useEffect, useRef } from 'react';
import { X, Upload, Search, Image as ImageIcon, Check, AlertCircle, Link2, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from './Button';
import type { WebbiSDK } from '@webbios/sdk';

export interface MediaManagerFileItem {
  id?: string;
  name?: string;
  filename?: string;
  url: string;
  size: number;
  mimeType?: string;
  visibility?: 'public' | 'private';
  storageBucket?: 'STORAGE' | 'PUBLIC_STORAGE';
  lastModified?: string;
  createdAt?: string;
}

export interface MediaManagerProps {
  client: WebbiSDK;
  isOpen: boolean;
  onClose: () => void;
  onSelect: (urls: any, items?: MediaManagerFileItem[]) => void;
  title?: string;
  multiple?: boolean;
  allowPrivate?: boolean;
  canManageStorage?: boolean;
  onTurnOnStorage?: () => void;
}

export function MediaManager({
  client,
  isOpen,
  onClose,
  onSelect,
  multiple = false,
  allowPrivate = true,
  canManageStorage = false,
  onTurnOnStorage,
}: MediaManagerProps) {
  const { t, i18n } = useTranslation();
  const isVi = (i18n.language || 'vi').toLowerCase().startsWith('vi');
  const [files, setFiles] = useState<MediaManagerFileItem[]>([]);
  const [blobPreviews, setBlobPreviews] = useState<Record<string, string>>({});
  const [isLoading, setIsLoading] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [storageConfigured, setStorageConfigured] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [pasteUrl, setPasteUrl] = useState('');
  const [selectedUrls, setSelectedUrls] = useState<string[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const blobUrlsRef = useRef<string[]>([]);

  const translateMediaError = (code: string | undefined): string => {
    switch (code) {
      case 'MEDIA_STORAGE_NOT_CONFIGURED':
      case 'PUBLIC_STORAGE_NOT_CONFIGURED':
        return isVi
          ? 'Kho ảnh chưa được bật trên trang web này.'
          : 'Image storage is not configured on this instance.';
      case 'PUBLIC_CDN_NOT_CONFIGURED':
        return isVi
          ? 'Địa chỉ ảnh công khai chưa được cấu hình.'
          : 'Public image address is not configured.';
      case 'PUBLIC_STORAGE_DISALLOWED_TYPE':
        return isVi
          ? 'Định dạng tệp này (như SVG hoặc HTML) không được phép lưu trong kho ảnh công khai.'
          : 'This file type (such as SVG or HTML) cannot be uploaded to public image storage.';
      case 'INVALID_FILE_SIGNATURE':
      case 'INVALID_UPLOAD':
        return isVi
          ? 'Định dạng hoặc nội dung tệp không hợp lệ.'
          : 'The file format or contents are not valid.';
      case 'PAYLOAD_TOO_LARGE':
        return isVi
          ? 'Tệp quá lớn so với giới hạn cho phép (tối đa 10 MB).'
          : 'The file exceeds the maximum allowed size (10 MB).';
      case 'IDEMPOTENCY_CONFLICT':
      case 'STORAGE_KEY_COLLISION':
        return isVi
          ? 'Tệp bị trùng khóa tải lên. Vui lòng thử lại.'
          : 'Upload key conflict detected. Please try again.';
      case 'MEDIA_STORAGE_WRITE_FAILED':
      case 'MEDIA_METADATA_WRITE_FAILED':
        return isVi
          ? 'Không thể lưu tệp vào kho ảnh. Vui lòng thử lại.'
          : 'Could not save the file to image storage. Please try again.';
      default:
        return isVi
          ? 'Tải ảnh lên thất bại. Vui lòng thử lại.'
          : 'Image upload failed. Please try again.';
    }
  };

  useEffect(() => {
    if (isOpen) {
      document.body.style.overflow = 'hidden';
      setSelectedUrls([]);
      setActionMessage(null);
      setLoadError(null);
      setPasteUrl('');
      fetchMedia();
    } else {
      document.body.style.overflow = 'unset';
    }
    return () => {
      document.body.style.overflow = 'unset';
    };
  }, [isOpen]);

  // K16(b): Revoke blob preview URLs ONLY on unmount so new previews never break earlier loading images
  useEffect(() => {
    return () => {
      blobUrlsRef.current.forEach((u) => {
        try {
          URL.revokeObjectURL(u);
        } catch {
          // ignore
        }
      });
      blobUrlsRef.current = [];
    };
  }, []);

  const fetchMedia = async (searchQuery: string = '') => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const res = (await client.media.list({ limit: 100, search: searchQuery })) as any;
      if (res?.success) {
        if (typeof res.storageConfigured === 'boolean') {
          setStorageConfigured(res.storageConfigured);
        }
        const items: MediaManagerFileItem[] = Array.isArray(res.data) ? res.data : [];
        setFiles(items);
        // Load signed-in previews for relative URLs via /media/:id/content (zero requests to cdn.webbios.dev)
        for (const item of items.slice(0, 24)) {
          if (item.id && item.url && item.url.startsWith('/') && typeof client.media.fetchContentBlob === 'function') {
            client.media
              .fetchContentBlob(item.id)
              .then((res) => {
                const objUrl = URL.createObjectURL(res.blob);
                blobUrlsRef.current.push(objUrl);
                setBlobPreviews((prev) => ({ ...prev, [item.id!]: objUrl }));
              })
              .catch(() => undefined);
          }
        }
      } else {
        setLoadError(
          isVi
            ? 'Không tải được thư viện ảnh. Vui lòng thử lại.'
            : 'Failed to load media library. Please try again.'
        );
      }
    } catch {
      setLoadError(
        isVi
          ? 'Không thể kết nối tới thư viện ảnh. Vui lòng thử lại.'
          : 'Could not connect to the media library. Please try again.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  const isEligibleForSelection = (file: MediaManagerFileItem): boolean => {
    if (allowPrivate) return true;
    if (file.visibility !== 'public') return false;
    if (file.storageBucket === 'PUBLIC_STORAGE' && file.url.startsWith('https://')) return true;
    const normalized = file.url.toLowerCase();
    return normalized.startsWith('/public/') || normalized.includes('/public/');
  };

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    setActionMessage(null);

    try {
      setIsUploading(true);
      const uploadedUrls: string[] = [];
      for (let i = 0; i < fileList.length; i++) {
        const file = fileList[i];
        const res = await client.media.upload(
          file,
          allowPrivate ? undefined : 'Public',
          undefined,
          allowPrivate ? 'private' : 'public'
        );
        if (res.success && res.data) {
          setFiles((prev) => [res.data as MediaManagerFileItem, ...prev]);
          if (res.data.url) uploadedUrls.push(res.data.url);
        } else {
          const code = (res as any)?.error_code as string | undefined;
          if (code === 'MEDIA_STORAGE_NOT_CONFIGURED' || code === 'PUBLIC_STORAGE_NOT_CONFIGURED') {
            setStorageConfigured(false);
          }
          // K16(c): Always show localized VI/EN error text instead of raw English server errors
          setActionMessage(translateMediaError(code));
        }
      }
      if (uploadedUrls.length > 0) {
        if (multiple) {
          setSelectedUrls((prev) => [...prev, ...uploadedUrls]);
        } else {
          setSelectedUrls([uploadedUrls[0]]);
        }
      }
      if (fileInputRef.current) fileInputRef.current.value = '';
    } catch {
      setActionMessage(
        isVi
          ? 'Lỗi kết nối khi tải ảnh lên. Vui lòng thử lại.'
          : 'Connection error while uploading image. Please try again.'
      );
    } finally {
      setIsUploading(false);
    }
  };

  const handleToggleFile = (file: MediaManagerFileItem) => {
    setActionMessage(null);
    if (!isEligibleForSelection(file)) {
      setActionMessage(
        isVi
          ? 'Ảnh riêng tư hoặc nằm ngoài thư mục Công khai không thể dùng cho bài viết. Hãy tải lên một bản sao công khai.'
          : 'Private images or images outside Public cannot be used in an article. Please upload a public copy instead.'
      );
      return;
    }
    const url = file.url;
    if (multiple) {
      if (selectedUrls.includes(url)) {
        setSelectedUrls((prev) => prev.filter((u) => u !== url));
      } else {
        setSelectedUrls((prev) => [...prev, url]);
      }
    } else {
      setSelectedUrls([url]);
    }
  };

  const handleUsePastedUrl = () => {
    setActionMessage(null);
    const trimmed = pasteUrl.trim();
    if (!trimmed.startsWith('https://')) {
      setActionMessage(
        isVi
          ? 'Vui lòng dán địa chỉ ảnh hợp lệ bắt đầu bằng https://'
          : 'Please paste a valid image address starting with https://'
      );
      return;
    }
    onSelect(multiple ? [trimmed] : trimmed, [{ url: trimmed, size: 0, visibility: 'public' }]);
    onClose();
  };

  const handleConfirm = () => {
    if (selectedUrls.length > 0) {
      const selectedItems = files.filter((f) => selectedUrls.includes(f.url));
      if (multiple) {
        onSelect(selectedUrls, selectedItems);
      } else {
        onSelect(selectedUrls[0], selectedItems);
      }
      onClose();
    }
  };

  const filteredFiles = files.filter((f) =>
    (f.name || f.filename || '').toLowerCase().includes(search.toLowerCase())
  );

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black bg-opacity-50" onClick={onClose}>
      <div
        className="bg-white dark:bg-slate-900 rounded-xl shadow-xl w-full max-w-4xl h-[85vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="p-4 border-b border-cf-border flex justify-between items-center">
          <h2 className="text-lg font-semibold text-cf-text dark:text-slate-100">
            {t('media.title', isVi ? 'Thư viện Media' : 'Media Library')}
          </h2>
          <Button variant="ghost" size="sm" onClick={onClose}>
            <X className="w-5 h-5" />
          </Button>
        </div>

        {/* Public notice when opened from an article */}
        {!allowPrivate && (
          <div className="px-4 py-2.5 bg-blue-50 dark:bg-blue-950/40 border-b border-blue-200 dark:border-blue-800 text-xs text-blue-800 dark:text-blue-200">
            {isVi ? 'Ảnh dùng trong bài viết sẽ được công khai.' : 'Images used in an article are public.'}
          </div>
        )}

        {/* Storage not configured banner (C3) */}
        {!storageConfigured && (
          <div
            data-testid="media-picker-storage-unconfigured"
            className="px-4 py-3 bg-amber-50 dark:bg-amber-950/40 border-b border-amber-200 dark:border-amber-800 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-900 dark:text-amber-200"
          >
            <span>
              {canManageStorage
                ? isVi
                  ? 'Kho ảnh chưa được bật trên trang web này. Bạn có thể bật kho ảnh hoặc dán địa chỉ ảnh https:// bên dưới.'
                  : 'Image storage is not configured on this instance. Turn on image storage or paste an https:// image address below.'
                : isVi
                  ? 'Kho ảnh chưa được bật. Hãy liên hệ quản trị viên để bật kho ảnh, hoặc dán địa chỉ ảnh https:// bên dưới.'
                  : 'Image storage is not configured. Ask the site owner to turn on image storage, or paste an https:// image address below.'}
            </span>
            {canManageStorage && onTurnOnStorage && (
              <Button type="button" size="sm" onClick={onTurnOnStorage}>
                {isVi ? 'Bật kho ảnh' : 'Turn on image storage'}
              </Button>
            )}
          </div>
        )}

        {/* Inline localized feedback (replaces English window.alert) */}
        {actionMessage && (
          <div
            role="alert"
            className="px-4 py-2.5 bg-red-50 dark:bg-red-950/40 border-b border-red-200 dark:border-red-800 flex items-center gap-2 text-xs text-red-700 dark:text-red-300"
          >
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{actionMessage}</span>
          </div>
        )}

        {/* Toolbar + Paste https:// address */}
        <div className="p-4 border-b border-cf-border flex flex-wrap gap-3 justify-between items-center bg-gray-50/50 dark:bg-slate-800/50">
          <div className="relative w-56">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
              <Search className="h-4 w-4 text-gray-400" />
            </div>
            <input
              type="text"
              placeholder={t('media.search', isVi ? 'Tìm kiếm ảnh...' : 'Search images...')}
              className="block w-full pl-10 pr-3 py-2 border border-cf-border rounded-md leading-5 bg-white dark:bg-slate-900 dark:text-slate-100 placeholder-gray-500 focus:outline-none focus:border-blue-500 sm:text-sm"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>

          <div className="flex items-center gap-2 flex-1 min-w-[220px] max-w-md">
            <div className="relative flex-1">
              <Link2 className="w-4 h-4 text-gray-400 absolute left-2.5 top-2.5 pointer-events-none" />
              <input
                type="url"
                value={pasteUrl}
                onChange={(e) => setPasteUrl(e.target.value)}
                placeholder={isVi ? 'Hoặc dán địa chỉ ảnh https://...' : 'Or paste https:// image URL...'}
                className="w-full pl-8 pr-2 py-1.5 text-sm border border-cf-border rounded-md bg-white dark:bg-slate-900 dark:text-slate-100"
              />
            </div>
            <Button type="button" variant="outline" size="sm" onClick={handleUsePastedUrl} disabled={!pasteUrl.trim()}>
              {isVi ? 'Dùng URL' : 'Use URL'}
            </Button>
          </div>

          {storageConfigured && (
            <div className="flex-shrink-0">
              <input
                type="file"
                ref={fileInputRef}
                onChange={handleUpload}
                accept="image/*"
                className="hidden"
                multiple={multiple}
              />
              <Button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={isUploading}
              >
                {isUploading ? (
                  <div className="w-4 h-4 mr-2 border-2 border-white border-t-transparent rounded-full animate-spin" />
                ) : (
                  <Upload className="w-4 h-4 mr-2" />
                )}
                {isUploading
                  ? t('common.loading', isVi ? 'Đang tải lên...' : 'Uploading...')
                  : !allowPrivate
                    ? isVi
                      ? 'Tải bản sao công khai'
                      : 'Upload public copy'
                    : t('media.uploadImage', isVi ? 'Tải ảnh lên' : 'Upload image')}
              </Button>
            </div>
          )}
        </div>

        {/* Content */}
        <div className="flex-1 overflow-y-auto p-4 bg-gray-50/30 dark:bg-slate-900/30">
          {isLoading ? (
            <div className="flex justify-center items-center h-full">
              <div className="w-8 h-8 border-4 border-blue-600 border-t-transparent rounded-full animate-spin" />
            </div>
          ) : loadError ? (
            <div className="flex flex-col items-center justify-center h-full gap-3 text-center">
              <AlertCircle className="w-10 h-10 text-red-400" />
              <p className="text-sm text-red-600 dark:text-red-400">{loadError}</p>
              <Button type="button" variant="outline" size="sm" onClick={() => fetchMedia(search)}>
                <RefreshCw className="w-4 h-4 mr-2" />
                {isVi ? 'Thử lại' : 'Retry'}
              </Button>
            </div>
          ) : filteredFiles.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-4">
              {filteredFiles.map((file) => {
                const displayName = file.name || file.filename || 'Image';
                const isSelected = selectedUrls.includes(file.url);
                const selectedIndex = selectedUrls.indexOf(file.url);
                const eligible = isEligibleForSelection(file);
                const previewSrc =
                  file.url.startsWith('https://') || file.url.startsWith('http://') || file.url.startsWith('data:')
                    ? file.url
                    : file.id && blobPreviews[file.id]
                      ? blobPreviews[file.id]
                      : '';

                return (
                  <div
                    key={file.id || file.url}
                    onClick={() => handleToggleFile(file)}
                    className={`relative group cursor-pointer rounded-lg overflow-hidden border-2 transition-all ${
                      !eligible
                        ? 'opacity-55 border-gray-200 dark:border-slate-700'
                        : isSelected
                          ? 'border-blue-500 shadow-md ring-2 ring-blue-400/50'
                          : 'border-transparent hover:border-gray-300'
                    }`}
                  >
                    <div className="aspect-square bg-gray-100 dark:bg-slate-800 flex items-center justify-center overflow-hidden">
                      {previewSrc ? (
                        <img
                          src={previewSrc}
                          alt={displayName}
                          className="w-full h-full object-cover"
                          loading="lazy"
                        />
                      ) : (
                        <ImageIcon className="w-8 h-8 text-gray-300" />
                      )}
                    </div>
                    <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/70 to-transparent p-2 pt-6">
                      <p className="text-xs text-white truncate" title={displayName}>
                        {displayName}
                      </p>
                      <p className="text-[10px] text-gray-300">
                        {(file.size / 1024).toFixed(1)} KB
                        {!eligible ? (isVi ? ' · Riêng tư' : ' · Private') : ''}
                      </p>
                    </div>

                    {isSelected && (
                      <div className="absolute top-2 right-2 w-6 h-6 bg-blue-600 text-white rounded-full flex items-center justify-center text-xs font-bold shadow-md">
                        {multiple ? selectedIndex + 1 : <Check size={14} />}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center h-full">
              <div className="text-center p-8 bg-gray-50 dark:bg-slate-800/50 rounded-lg border-2 border-dashed border-gray-200 dark:border-slate-700">
                <ImageIcon className="w-12 h-12 text-gray-300 mx-auto mb-3" />
                <h3 className="text-sm font-medium text-gray-900 dark:text-slate-100 mb-1">
                  {t('media.noMedia', isVi ? 'Chưa có tệp media nào' : 'No media files yet')}
                </h3>
                <p className="text-xs text-gray-500 mb-4">
                  {t('media.noMediaDesc', isVi ? 'Tải tệp lên hoặc dán địa chỉ ảnh https:// ở trên.' : 'Upload a file or paste an https:// image address above.')}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-cf-border bg-white dark:bg-slate-900 flex justify-between items-center rounded-b-xl">
          <span className="text-xs text-cf-gray-text">
            {selectedUrls.length > 0
              ? isVi
                ? `Đã chọn ${selectedUrls.length} ảnh`
                : `Selected ${selectedUrls.length} image(s)`
              : isVi
                ? 'Chưa chọn ảnh nào'
                : 'No image selected'}
          </span>
          <div className="flex space-x-3">
            <Button variant="outline" onClick={onClose}>
              {t('media.cancel', isVi ? 'Hủy' : 'Cancel')}
            </Button>
            <Button disabled={selectedUrls.length === 0} onClick={handleConfirm}>
              {multiple
                ? isVi
                  ? `Chèn (${selectedUrls.length} ảnh)`
                  : `Insert (${selectedUrls.length})`
                : t('media.select', isVi ? 'Chọn ảnh' : 'Select image')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
