import React, { useState, useEffect, useRef, useCallback } from 'react';

import {
  AlertTriangle, Upload, Folder, MoreVertical, Trash2, X,
  ChevronDown, FolderPlus, File, FileText, FileSpreadsheet,
  Presentation, Film, Music, Archive, Image as ImageIcon,
  Copy, Check, ExternalLink, Download, FolderUp, Settings as SettingsIcon
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { webbios } from '../../api';
import {
  ALLOWED_IMAGE_UPLOAD_MIME_TYPES,
  ApiHttpError,
  type MediaVisibility,
  normalizeSafeMediaMime,
} from '@webbios/sdk';
import { resolveSafeMediaUrl, sanitizeSafeExternalUrl } from '../../utils/security';
import { sanitizeAdminError } from '../../utils/admin-i18n';
import {
  fetchStorageBindStatus,
  launchTurnOnImageStorageFlow,
  probeCorePublicStorageInDashboard,
  triggerCoreStorageBind,
} from '../../utils/r2-storage-action';
import { Button, ConfirmDialog, DropdownMenu, DropdownMenuItem, Select, SearchInput, SegmentedControl, Drawer, FormField, Input, uiIconProps, useToast, PageHeader, Modal } from '@webbios/ui';

const isPublicMedia = (media: any): boolean => media?.visibility === 'public';
const isSafePreviewImage = (media: any): boolean =>
  typeof media?.mimeType === 'string' && ALLOWED_IMAGE_UPLOAD_MIME_TYPES.has(media.mimeType.toLowerCase());

// ─── Helpers ───────────────────────────────────────────────
const getFileTypeIcon = (mimeType: string | null, size?: number) => {
  if (!mimeType) return <File size={size || 48} className="text-gray-400 dark:text-slate-500" />;
  if (mimeType === 'folder') return <Folder size={size || 48} className="text-amber-500" />;
  if (mimeType.startsWith('image/')) return <ImageIcon size={size || 48} className="text-blue-500" />;
  if (mimeType.startsWith('video/')) return <Film size={size || 48} className="text-purple-500" />;
  if (mimeType.startsWith('audio/')) return <Music size={size || 48} className="text-pink-500" />;
  if (mimeType === 'application/pdf') return <FileText size={size || 48} className="text-red-500" />;
  if (mimeType.includes('word') || mimeType.includes('document')) return <FileText size={size || 48} className="text-blue-600 dark:text-blue-400" />;
  if (mimeType.includes('sheet') || mimeType.includes('excel')) return <FileSpreadsheet size={size || 48} className="text-green-600" />;
  if (mimeType.includes('presentation') || mimeType.includes('powerpoint')) return <Presentation size={size || 48} className="text-orange-500" />;
  if (mimeType.includes('zip') || mimeType.includes('rar') || mimeType.includes('tar') || mimeType.includes('gz')) return <Archive size={size || 48} className="text-yellow-600" />;
  return <File size={size || 48} className="text-gray-400 dark:text-slate-500" />;
};

const formatFileSize = (bytes: number) => {
  if (bytes === 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const formatDate = (dateStr: string) => {
  try {
    return new Date(dateStr).toLocaleDateString(undefined, {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit'
    });
  } catch { return dateStr; }
};

// ─── Component ─────────────────────────────────────────────
const MediaPage = () => {
  const { t, i18n } = useTranslation();
  const isVi = (i18n.resolvedLanguage || i18n.language || 'vi').toLowerCase().startsWith('vi');
  const [mediaList, setMediaList] = useState<any[]>([]);
  const [cdnUrl, setCdnUrl] = useState('');
  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [isUploading, setIsUploading] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [storageConfigured, setStorageConfigured] = useState<boolean | null>(null);
  const [storageSetupPhase, setStorageSetupPhase] = useState<
    'idle' | 'binding' | 'probing' | 'ready' | 'private_only' | 'timeout' | 'error' | 'recovery_required'
  >('idle');
  const [storageSetupMessage, setStorageSetupMessage] = useState<string | null>(null);
  const [storagePublicCdnUrl, setStoragePublicCdnUrl] = useState<string | null>(null);
  const storageBindStartRef = useRef<number>(0);
  const storageProbeStartRef = useRef<number>(0);
  const storagePollTimerRef = useRef<number | null>(null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);
  const [confirmBulkDeleteOpen, setConfirmBulkDeleteOpen] = useState(false);

  const { showToast } = useToast();
  const [showSettingsDrawer, setShowSettingsDrawer] = useState(false);
  const [isSavingSettings, setIsSavingSettings] = useState(false);
  const [mediaSettings, setMediaSettings] = useState<Record<string, any>>({
    'system.cdn_url': '',
    'system.auto_webp': true
  });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [selectedMedia, setSelectedMedia] = useState<any | null>(null);
  const [editFilename, setEditFilename] = useState('');
  const [editAlt, setEditAlt] = useState('');
  const [editVisibility, setEditVisibility] = useState<MediaVisibility>('private');
  const [isSavingMetadata, setIsSavingMetadata] = useState(false);

  // Authenticated object URL previews for private safe images (strictly revoked on change/unmount)
  const [privatePreviewUrls, setPrivatePreviewUrls] = useState<Record<string, string>>({});
  const privatePreviewUrlsRef = useRef<Record<string, string>>({});
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewGenRef = useRef(0);

  // View & Filter
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [typeFilter, setTypeFilter] = useState<'all' | 'file' | 'folder'>('all');
  const [timeFilter, setTimeFilter] = useState<'all' | 'today' | '7days' | '30days' | 'this_year' | 'custom'>('all');
  const [customDateRange, setCustomDateRange] = useState({ start: '', end: '' });
  const [appliedCustomDate, setAppliedCustomDate] = useState({ start: '', end: '' });
  const [showCustomDateModal, setShowCustomDateModal] = useState(false);
  const [sortBy, setSortBy] = useState('newest');

  // Navigation
  const [currentFolderId, setCurrentFolderId] = useState<string | null>(null);
  const [breadcrumbs, setBreadcrumbs] = useState<{ id: string | null, name: string }[]>([{ id: null, name: 'Home' }]);

  // Pagination
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState({ total: 0, totalPages: 0 });
  const ITEMS_PER_PAGE = 24;

  // Bulk selection
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Drag & Drop
  const [isDragOver, setIsDragOver] = useState(false);

  // Create folder modal
  const [showFolderModal, setShowFolderModal] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');

  // Inline rename
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');

  // Copy URL feedback
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSelectedMedia(null);
        setShowFolderModal(false);
        setShowCustomDateModal(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // L2 & L10(b,c): Automatic continuation after returning from Cloudflare (`/media?storage=continue`)
  // OR resuming an in-progress storage-bind when the tab is closed and reopened!
  const runStorageProbeLoop = useCallback(async () => {
    if (!storageProbeStartRef.current) storageProbeStartRef.current = Date.now();
    setStorageSetupPhase('probing');
    const probe = await probeCorePublicStorageInDashboard();
    if (probe.ok && probe.data?.ready) {
      setStorageConfigured(true);
      if (probe.data.privateOnly) {
        setStorageSetupPhase('private_only');
        setStoragePublicCdnUrl(null);
        setStorageSetupMessage(
          isVi
            ? 'Kho ảnh riêng tư đã sẵn sàng. Ảnh công khai đang tắt vì trang web chưa có tên miền riêng trên Cloudflare.'
            : 'Private image storage is ready. Public images are off because this site has no custom domain on Cloudflare.'
        );
      } else {
        setStorageSetupPhase('ready');
        setStoragePublicCdnUrl(probe.data.publicCdnUrl);
        setStorageSetupMessage(
          isVi
            ? `Kho ảnh đã sẵn sàng${probe.data.publicCdnUrl ? ` tại ${probe.data.publicCdnUrl}` : ''}.`
            : `Image storage is ready${probe.data.publicCdnUrl ? ` at ${probe.data.publicCdnUrl}` : ''}.`
        );
      }
      return;
    }
    const probeElapsed = Date.now() - storageProbeStartRef.current;
    if (probeElapsed >= 10 * 60 * 1000) {
      setStorageSetupPhase('timeout');
      setStorageSetupMessage(
        isVi
          ? 'Địa chỉ ảnh công khai chưa sẵn sàng sau 10 phút. Hãy kiểm tra DNS/SSL trên Cloudflare rồi bấm "Thử lại".'
          : 'The public image address was not ready after 10 minutes. Check DNS/SSL in Cloudflare and press "Try again".'
      );
      return;
    }
    // M6: Slow polling down after the first minute (3s -> 10s)
    const nextProbeDelayMs = probeElapsed < 60_000 ? 3000 : 10_000;
    storagePollTimerRef.current = window.setTimeout(() => {
      void runStorageProbeLoop();
    }, nextProbeDelayMs);
  }, [isVi]);

  const pollStorageBindUntilBound = useCallback(
    async (opts?: { forceStartNew?: boolean }) => {
      if (storagePollTimerRef.current !== null) {
        window.clearTimeout(storagePollTimerRef.current);
        storagePollTimerRef.current = null;
      }
      if (!storageBindStartRef.current || opts?.forceStartNew) {
        storageBindStartRef.current = Date.now();
      }

      const scheduleNextPoll = () => {
        const elapsed = Date.now() - storageBindStartRef.current;
        if (elapsed >= 5 * 60 * 1000) {
          setStorageSetupPhase('error');
          setStorageSetupMessage(
            isVi
              ? 'Quá trình gắn kho ảnh mất quá lâu (hơn 5 phút). Vui lòng kiểm tra trạng thái hoặc bấm "Thử lại".'
              : 'Binding image storage took longer than 5 minutes. Check status or press "Try again".'
          );
          return;
        }
        // M6: Poll every 2.5s for the first minute, then slow down to 10s
        const nextDelayMs = elapsed < 60_000 ? 2500 : 10_000;
        storagePollTimerRef.current = window.setTimeout(() => {
          void pollStorageBindUntilBound();
        }, nextDelayMs);
      };

      // M4(a): "Thử lại" after `failed` must send a new POST /storage-bind instead of stopping on the old failed op!
      if (opts?.forceStartNew) {
        setStorageSetupPhase('binding');
        setStorageSetupMessage(null);
        const bindRes = await triggerCoreStorageBind();
        if (!bindRes.ok) {
          setStorageSetupPhase('error');
          setStorageSetupMessage(
            isVi
              ? 'Không thể khởi chạy tác vụ gắn kho ảnh vào hệ thống. Hãy bấm "Thử lại".'
              : 'Could not start binding image storage to Core. Please press "Try again".'
          );
          return;
        }
        if (bindRes.alreadyBound) {
          setStorageConfigured(true);
          storageProbeStartRef.current = Date.now();
          await runStorageProbeLoop();
          return;
        }
        scheduleNextPoll();
        return;
      }

      const st = await fetchStorageBindStatus();
      if (!st) {
        setStorageSetupPhase('error');
        setStorageSetupMessage(
          isVi
            ? 'Không thể kiểm tra trạng thái gắn kho ảnh. Hãy bấm "Thử lại".'
            : 'Could not check image storage bind status. Please press "Try again".'
        );
        return;
      }
      if (st.bound) {
        setStorageConfigured(true);
        storageProbeStartRef.current = Date.now();
        await runStorageProbeLoop();
        return;
      }
      if (st.activeOperation) {
        setStorageSetupPhase('binding');
        scheduleNextPoll();
        return;
      }
      if (st.latestOperation?.state === 'recovery_required') {
        // M4(a): After recovery_required, lead directly to the normal repair screen on /webbios/updates
        setStorageSetupPhase('recovery_required');
        setStorageSetupMessage(
          isVi
            ? 'Quá trình gắn kho ảnh bị gián đoạn và cần khôi phục. Hãy mở trang Cập nhật để hoàn tất khôi phục.'
            : 'Binding image storage was interrupted and needs recovery. Open Updates to complete the repair.'
        );
        return;
      }
      if (
        st.latestOperation &&
        (st.latestOperation.state === 'failed' ||
          (st.latestOperation.state === 'approved' && st.latestOperation.dispatchAccepted === false))
      ) {
        setStorageSetupPhase('error');
        setStorageSetupMessage(
          isVi
            ? 'Quá trình gắn kho ảnh vào hệ thống bị gián đoạn. Không có dữ liệu nào bị mất — hãy bấm "Thử lại".'
            : 'Binding image storage to Core was interrupted. No data was lost — please press "Try again".'
        );
        return;
      }
      // Not bound and no active op yet -> start bind
      setStorageSetupPhase('binding');
      const bindRes = await triggerCoreStorageBind();
      if (!bindRes.ok) {
        setStorageSetupPhase('error');
        setStorageSetupMessage(
          isVi
            ? 'Không thể khởi chạy tác vụ gắn kho ảnh vào hệ thống. Hãy bấm "Thử lại".'
            : 'Could not start binding image storage to Core. Please press "Try again".'
        );
        return;
      }
      if (bindRes.alreadyBound) {
        setStorageConfigured(true);
        storageProbeStartRef.current = Date.now();
        await runStorageProbeLoop();
        return;
      }
      scheduleNextPoll();
    },
    [isVi, runStorageProbeLoop]
  );

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams(window.location.search);
    const shouldContinue = params.get('storage') === 'continue';
    const init = async () => {
      if (shouldContinue) {
        if (!cancelled) await pollStorageBindUntilBound();
        return;
      }
      const st = await fetchStorageBindStatus();
      if (!cancelled && st?.activeOperation) {
        setStorageSetupPhase('binding');
        await pollStorageBindUntilBound();
      }
    };
    void init();
    return () => {
      cancelled = true;
      if (storagePollTimerRef.current !== null) {
        window.clearTimeout(storagePollTimerRef.current);
      }
    };
  }, [pollStorageBindUntilBound]);

  useEffect(() => {
    webbios.settings.getSettings().then(settingsData => {
      const parsed: Record<string, any> = {};
      for (const k in settingsData) {
        try { parsed[k] = JSON.parse(settingsData[k]); }
        catch { parsed[k] = settingsData[k]; }
      }
      setMediaSettings(prev => ({ ...prev, ...parsed }));
      if (parsed['system.cdn_url']) {
        setCdnUrl(parsed['system.cdn_url'].replace(/\/$/, ''));
      }
    }).catch(console.error);
  }, []);

  const revokeAllPrivatePreviews = useCallback(() => {
    const current = privatePreviewUrlsRef.current;
    for (const objUrl of Object.values(current)) {
      try {
        window.URL.revokeObjectURL(objUrl);
      } catch {
        // ignore
      }
    }
    privatePreviewUrlsRef.current = {};
    setPrivatePreviewUrls({});
  }, []);

  useEffect(() => {
    if (selectedMedia) {
      setEditFilename(selectedMedia.filename || '');
      setEditAlt(selectedMedia.alt || '');
      setEditVisibility(isPublicMedia(selectedMedia) ? 'public' : 'private');
    }
  }, [selectedMedia]);

  useEffect(() => {
    previewAbortRef.current?.abort();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    const gen = ++previewGenRef.current;

    revokeAllPrivatePreviews();

    const privateImages = mediaList.filter(
      (m) => m && m.mimeType !== 'folder' && !isPublicMedia(m) && isSafePreviewImage(m)
    );
    if (privateImages.length === 0) {
      return () => {
        controller.abort();
        revokeAllPrivatePreviews();
      };
    }

    let nextIdx = 0;
    const concurrency = Math.min(4, privateImages.length);
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        if (controller.signal.aborted || gen !== previewGenRef.current) return;
        const idx = nextIdx++;
        if (idx >= privateImages.length) return;
        const item = privateImages[idx];
        try {
          const content = await webbios.media.fetchContentBlob(item.id, { signal: controller.signal });
          if (!content.isSafeInline || !content.mimeType.startsWith('image/')) {
            continue;
          }
          const objUrl = window.URL.createObjectURL(content.blob);
          if (controller.signal.aborted || gen !== previewGenRef.current) {
            window.URL.revokeObjectURL(objUrl);
            return;
          }
          const prevUrl = privatePreviewUrlsRef.current[item.id];
          if (prevUrl) {
            window.URL.revokeObjectURL(prevUrl);
          }
          privatePreviewUrlsRef.current = { ...privatePreviewUrlsRef.current, [item.id]: objUrl };
          setPrivatePreviewUrls((prev) => ({ ...prev, [item.id]: objUrl }));
        } catch {
          // Leave icon fallback when private preview cannot be fetched or is canceled
        }
      }
    });
    void Promise.all(workers);

    return () => {
      previewGenRef.current += 1;
      controller.abort();
      revokeAllPrivatePreviews();
    };
  }, [mediaList, revokeAllPrivatePreviews]);

  const handleSaveSettings = async () => {
    const rawCdn = typeof mediaSettings['system.cdn_url'] === 'string' ? mediaSettings['system.cdn_url'].trim() : '';
    const safeCdn = rawCdn ? sanitizeSafeExternalUrl(rawCdn, { allowHttpLocalhost: Boolean(import.meta.env.DEV), forbidTokenQuery: true }) : null;
    if (rawCdn && !safeCdn) {
      showToast('error', t('settings.messages.invalidCdnUrl', 'Invalid CDN URL (HTTPS required, no credentials or query tokens)'));
      return;
    }
    const normalizedCdn = (safeCdn || '').replace(/\/+$/, '');
    setIsSavingSettings(true);
    try {
      await webbios.settings.updateSettings({
        'system.cdn_url': JSON.stringify(normalizedCdn),
        'system.auto_webp': JSON.stringify(mediaSettings['system.auto_webp'])
      });
      setCdnUrl(normalizedCdn);
      showToast('success', t('settings.messages.saveSuccess', 'Settings saved'));
      setShowSettingsDrawer(false);
    } catch (err) {
      showToast('error', t('settings.messages.saveFailed', 'Save failed'));
    } finally {
      setIsSavingSettings(false);
    }
  };

  useEffect(() => {
    if (timeFilter === 'custom' && (!appliedCustomDate.start || !appliedCustomDate.end)) return;
    fetchMedia();
  }, [page, typeFilter, timeFilter, appliedCustomDate.start, appliedCustomDate.end, sortBy, currentFolderId]);

  const fetchMedia = async (q?: string) => {
    setIsLoading(true);
    setLoadError(null);
    try {
      const res = await webbios.media.list({
        search: q !== undefined ? q : appliedSearch,
        limit: ITEMS_PER_PAGE,
        page,
        type: typeFilter,
        time: timeFilter,
        startDate: timeFilter === 'custom' ? appliedCustomDate.start : undefined,
        endDate: timeFilter === 'custom' ? appliedCustomDate.end : undefined,
        sort: sortBy as any,
        folderId: currentFolderId || undefined
      });
      if (res.success) {
        setMediaList(res.data);
        if (typeof (res as any).storageConfigured === 'boolean') {
          setStorageConfigured((res as any).storageConfigured);
        }
        if (res.pagination) {
          setPagination({ total: res.pagination.total, totalPages: res.pagination.totalPages });
        }
      } else {
        setLoadError((res as any)?.error || t('media.loadFailed', 'Could not load media library.'));
      }
    } catch (error: any) {
      console.error(error);
      setLoadError(error?.message || t('media.loadFailed', 'Could not load media library.'));
    } finally {
      setIsLoading(false);
    }
  };

  const handleSearch = (e: React.ChangeEvent<HTMLInputElement>) => {
    setSearch(e.target.value);
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      setAppliedSearch(search);
      setPage(1);
      fetchMedia(search);
    }
  };

  const getPublicMediaUrl = (media: any): string | null => {
    if (!media?.url || !isPublicMedia(media)) return null;
    return resolveSafeMediaUrl(cdnUrl, media.url);
  };

  const getPreviewSrc = (media: any): string | null => {
    if (!isSafePreviewImage(media)) return null;
    if (isPublicMedia(media)) {
      return getPublicMediaUrl(media);
    }
    return privatePreviewUrls[media.id] || null;
  };

  // ─── Upload handlers ─────────────────────────────────────
  const uploadFile = async (file: File, parentId: string | null = currentFolderId) => {
    const res = await webbios.media.upload(file, 'Uploads', parentId || undefined);
    if (!res?.success) {
      const errCode = (res as any)?.error_code;
      const errMsg = sanitizeAdminError(
        res,
        'Tải tệp lên thất bại.',
        'Upload failed.',
        isVi
      );
      const err: any = new Error(errMsg);
      if (errCode) err.error_code = errCode;
      throw err;
    }
    return res;
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    setIsUploading(true);
    let successCount = 0;
    let failedCount = 0;
    let firstError = '';
    for (let i = 0; i < files.length; i++) {
      try {
        const res = await uploadFile(files[i]);
        if (res.success) successCount++;
      } catch (err: unknown) {
        failedCount++;
        if (!firstError) {
          if (err instanceof ApiHttpError && (err.status === 503 || err.errorCode === 'MEDIA_STORAGE_NOT_CONFIGURED')) {
            firstError = isVi
              ? 'Kho lưu trữ hình ảnh chưa được cấu hình trên hệ thống này.'
              : 'Image storage is not configured on this instance.';
          } else {
            firstError = sanitizeAdminError(err, 'Tải tệp lên thất bại.', 'Upload failed.', isVi);
          }
        }
      }
    }
    setIsUploading(false);
    if (successCount > 0) {
      fetchMedia();
      if (failedCount === 0) {
        showToast('success', t('media.uploadSuccess', `Uploaded ${successCount} file(s)`));
      }
    }
    if (failedCount > 0) {
      showToast('error', firstError || t('media.uploadFailed', 'Upload failed'));
    }
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleFolderChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    setIsUploading(true);
    let successCount = 0;
    let failedCount = 0;
    let firstError = '';

    // We need to keep track of created folder IDs based on their path
    // root -> folderName -> subfolder
    const folderIdCache = new Map<string, string>();
    folderIdCache.set('', currentFolderId || '');

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const pathParts = file.webkitRelativePath ? file.webkitRelativePath.split('/') : [file.name];

      // Remove the filename from the path
      pathParts.pop();

      let currentPath = '';
      let parentId = currentFolderId;

      // Ensure all directories in the path exist
      for (const part of pathParts) {
        currentPath = currentPath ? `${currentPath}/${part}` : part;

        if (folderIdCache.has(currentPath)) {
          parentId = folderIdCache.get(currentPath) || null;
        } else {
          try {
            const res = await webbios.media.createFolder(part, parentId || undefined);
            if (res.success && res.data) {
              const newFolderId = res.data.id;
              folderIdCache.set(currentPath, newFolderId);
              parentId = newFolderId;
            }
          } catch (err: unknown) {
            if (!firstError) {
              firstError = err instanceof Error ? err.message : `Failed to create folder "${part}"`;
            }
          }
        }
      }

      try {
        const res = await uploadFile(file, parentId);
        if (res.success) successCount++;
      } catch (err: unknown) {
        failedCount++;
        if (!firstError) {
          firstError = err instanceof Error ? err.message : t('media.uploadFailed', 'Upload failed');
        }
      }
    }

    setIsUploading(false);
    fetchMedia();
    if (failedCount > 0) {
      showToast('error', `${t('media.uploadFailed', 'Upload failed')} (${failedCount}/${files.length}): ${firstError}`);
    } else if (successCount > 0) {
      showToast('success', t('media.uploadSuccess', `Uploaded ${successCount} file(s)`));
    }
    if (folderInputRef.current) folderInputRef.current.value = '';
  };

  // ─── Drag & Drop ──────────────────────────────────────────
  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (storageConfigured === false) return;
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(true);
  }, [storageConfigured]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
  }, []);

  const handleDrop = useCallback(async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(false);
    if (storageConfigured === false) return;

    const files = Array.from(e.dataTransfer.files);
    if (files.length === 0) return;

    setIsUploading(true);
    let successCount = 0;
    let failedCount = 0;
    let firstError = '';
    for (const file of files) {
      try {
        const res = await uploadFile(file as File);
        if (res.success) successCount++;
      } catch (err: unknown) {
        failedCount++;
        if (!firstError) {
          firstError = err instanceof Error ? err.message : t('media.uploadFailed', 'Upload failed');
        }
      }
    }
    setIsUploading(false);
    if (successCount > 0) {
      fetchMedia();
      if (failedCount === 0) {
        showToast('success', t('media.uploadSuccess', `Uploaded ${successCount} file(s)`));
      }
    }
    if (failedCount > 0) {
      showToast('error', `${t('media.uploadFailed', 'Upload failed')} (${failedCount}/${files.length}): ${firstError}`);
    }
  }, [currentFolderId]);

  // ─── Delete ───────────────────────────────────────────────
  const handleDelete = (id: string) => {
    setPendingDeleteId(id);
  };

  const executeDelete = async (id: string) => {
    setPendingDeleteId(null);
    try {
      const res = await webbios.media.delete(id);
      if (res.success) {
        setMediaList(prev => prev.filter(m => m.id !== id));
        setSelectedMedia(null);
        setSelectedIds(prev => { const next = new Set(prev); next.delete(id); return next; });
        showToast('success', t('common.messages.deleteSuccess', 'Deleted successfully'));
      } else {
        showToast('error', res.error || t('common.messages.deleteFailed', 'Delete failed'));
      }
    } catch (error: any) {
      showToast('error', error.message || t('common.messages.connectionError', 'Connection error'));
    }
  };

  const handleBulkDelete = () => {
    if (selectedIds.size === 0) return;
    setConfirmBulkDeleteOpen(true);
  };

  const executeBulkDelete = async () => {
    setConfirmBulkDeleteOpen(false);
    if (selectedIds.size === 0) return;
    try {
      const res = await webbios.media.bulkDelete(Array.from(selectedIds));
      if (res.success) {
        setSelectedIds(new Set());
        fetchMedia();
        showToast('success', t('common.messages.deleteSuccess', 'Deleted successfully'));
      } else if (res.partial) {
        const retryableIds = Array.isArray(res.retryableIds) ? res.retryableIds : [];
        const deletedCount = res.deletedCount ?? (Array.isArray(res.deletedIds) ? res.deletedIds.length : 0);
        setSelectedIds(new Set(retryableIds));
        fetchMedia();
        showToast(
          'error',
          `${t('media.partialDeleteWarning', 'Partial delete completed')}: ${deletedCount} deleted, ${retryableIds.length} failed and retained for retry.`
        );
      } else {
        if (Array.isArray(res.retryableIds) && res.retryableIds.length > 0) {
          setSelectedIds(new Set(res.retryableIds));
        }
        showToast('error', res.error || t('common.messages.deleteFailed', 'Delete failed'));
      }
    } catch (error: unknown) {
      if (error instanceof ApiHttpError && error.data && typeof error.data === 'object') {
        const payload = error.data as { retryableIds?: string[]; error?: string };
        if (Array.isArray(payload.retryableIds) && payload.retryableIds.length > 0) {
          setSelectedIds(new Set(payload.retryableIds));
        }
      }
      const message = error instanceof Error ? error.message : t('common.messages.connectionError', 'Connection error');
      showToast('error', message);
    }
  };

  // ─── Update metadata & audited visibility ────────────────
  const handleUpdateMetadata = async (
    id: string,
    filename: string,
    alt: string,
    visibility?: MediaVisibility
  ) => {
    setIsSavingMetadata(true);
    try {
      const payload: { filename?: string; alt?: string; visibility?: MediaVisibility } = {
        filename,
        alt,
      };
      if (selectedMedia?.mimeType !== 'folder' && visibility) {
        payload.visibility = visibility;
      }
      const res = await webbios.media.update(id, payload);
      if (res.success) {
        const updatedRecord = res.data || { filename, alt, ...(payload.visibility ? { visibility: payload.visibility } : {}) };
        setMediaList(prev => prev.map(m => m.id === id ? { ...m, ...updatedRecord } : m));
        setSelectedMedia(null);
        showToast('success', t('common.messages.saveSuccess', 'Changes saved successfully'));
      } else {
        showToast('error', res.error || t('common.messages.saveFailed', 'Failed to save changes'));
      }
    } catch (error: unknown) {
      if (
        error instanceof ApiHttpError &&
        (error.status === 409 || error.errorCode === 'VISIBILITY_CONFLICT')
      ) {
        showToast(
          'error',
          t('media.visibilityConflict', 'Visibility conflict (409): media was modified concurrently. Reloading latest state.')
        );
        setSelectedMedia(null);
        void fetchMedia();
      } else {
        const message = error instanceof Error ? error.message : t('common.messages.connectionError', 'Connection error');
        showToast('error', message);
      }
    } finally {
      setIsSavingMetadata(false);
    }
  };

  // ─── Create folder ───────────────────────────────────────
  const handleCreateFolder = async () => {
    if (!newFolderName.trim()) return;
    try {
      const res = await webbios.media.createFolder(newFolderName.trim(), currentFolderId || undefined);
      if (res.success) {
        setShowFolderModal(false);
        setNewFolderName('');
        fetchMedia();
        showToast('success', t('common.messages.createSuccess', 'Created successfully'));
      } else {
        showToast('error', res.error || t('common.messages.createFailed', 'Failed to create'));
      }
    } catch (error: any) {
      showToast('error', error.message || t('common.messages.connectionError', 'Connection error'));
    }
  };

  // ─── Inline rename ───────────────────────────────────────
  const handleInlineRename = async (id: string) => {
    if (!editingName.trim()) {
      setEditingId(null);
      return;
    }
    try {
      const res = await webbios.media.update(id, { filename: editingName.trim() });
      if (res.success) {
        setMediaList(prev => prev.map(m => m.id === id ? { ...m, filename: editingName.trim() } : m));
        setEditingId(null);
        showToast('success', t('common.messages.saveSuccess', 'Renamed successfully'));
      } else {
        showToast('error', res.error || t('common.messages.saveFailed', 'Failed to rename'));
      }
    } catch (error: any) {
      showToast('error', error.message || t('common.messages.connectionError', 'Connection error'));
      setEditingId(null);
    }
  };

  // ─── Copy URL ────────────────────────────────────────────
  const handleCopyUrl = async (media: any, e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (!isPublicMedia(media)) {
      showToast(
        'error',
        t(
          'media.privateUrlNotice',
          'Private media does not have a public CDN link. Switch visibility to public or use authenticated download.'
        )
      );
      return;
    }
    const url = getPublicMediaUrl(media);
    if (!url) {
      showToast('error', t('media.invalidUrl', 'Invalid public media URL'));
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(media.id);
      setTimeout(() => setCopiedId(null), 2000);
    } catch { /* fallback */ }
  };

  // ─── Selection ───────────────────────────────────────────
  const toggleSelect = (id: string, e?: React.MouseEvent) => {
    e?.stopPropagation();
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === mediaList.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(mediaList.map(m => m.id)));
    }
  };

  // ─── Pagination helpers ──────────────────────────────────
  const getPageNumbers = () => {
    const { totalPages } = pagination;
    if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => i + 1);

    const pages: (number | string)[] = [1];
    if (page > 3) pages.push('...');
    for (let i = Math.max(2, page - 1); i <= Math.min(totalPages - 1, page + 1); i++) {
      pages.push(i);
    }
    if (page < totalPages - 2) pages.push('...');
    if (totalPages > 1) pages.push(totalPages);
    return pages;
  };

  const startItem = (page - 1) * ITEMS_PER_PAGE + 1;
  const endItem = Math.min(page * ITEMS_PER_PAGE, pagination.total);

  // ─── Force Download (Authenticated for private; safe MIME clamped; never executes HTML/SVG) ─
  const handleForceDownload = async (media: any) => {
    let objectUrl: string | null = null;
    try {
      let safeBlob: Blob;
      if (!isPublicMedia(media)) {
        const content = await webbios.media.fetchContentBlob(media.id);
        safeBlob = content.blob;
      } else {
        const publicUrl = getPublicMediaUrl(media);
        if (!publicUrl) {
          throw new Error(t('media.invalidUrl', 'Invalid public media URL'));
        }
        const fetchUrl = publicUrl + (publicUrl.includes('?') ? '&' : '?') + 'download=' + Date.now();
        const response = await fetch(fetchUrl, { redirect: 'manual' });
        if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
          throw new Error('Unexpected redirect blocked during download');
        }
        if (!response.ok) throw new Error('Network response was not ok');
        const rawBytes = new Uint8Array(await response.arrayBuffer());
        const safeMime = normalizeSafeMediaMime(response.headers.get('content-type') || media.mimeType || '');
        safeBlob = new Blob([rawBytes], { type: safeMime.mimeType });
      }
      objectUrl = window.URL.createObjectURL(safeBlob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = media.filename || 'download';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : t('media.downloadFailed', 'Download failed');
      showToast('error', msg);
    } finally {
      if (objectUrl) {
        window.URL.revokeObjectURL(objectUrl);
      }
    }
  };

  // ─── Render ──────────────────────────────────────────────
  return (
    <div
      className="space-y-5 max-w-6xl"
      data-testid="media-page"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* Drag overlay */}
      {isDragOver && (
        <div className="fixed inset-0 bg-[var(--ws-tint)] z-40 flex items-center justify-center pointer-events-none">
          <div className="bg-[var(--ws-surface)] rounded-[14px] shadow-xl p-10 text-center border-2 border-dashed border-[var(--ws-brand)]">
            <FolderUp size={48} className="mx-auto text-[var(--ws-brand)] mb-3" />
            <p className="text-[16px] font-semibold text-[var(--ws-ink)]">{t('media.dragDropTitle')}</p>
            <p className="text-[13px] text-[var(--ws-muted)] mt-1">{t('media.dragDropSubtitle')}</p>
          </div>
        </div>
      )}

      {/* Header */}
      <PageHeader
        title={t('media.title')}
        guideDocId={t('media.guideDocId')}
        description={
          <div className="flex flex-wrap items-center gap-1.5">
            {breadcrumbs.map((crumb, idx) => (
              <React.Fragment key={crumb.id || 'root'}>
                {idx > 0 && <span className="text-[var(--ws-muted)]">/</span>}
                <button
                  type="button"
                  onClick={() => {
                    setCurrentFolderId(crumb.id);
                    setBreadcrumbs(prev => prev.slice(0, idx + 1));
                    setPage(1);
                  }}
                  className={`ws-touch-target inline-flex items-center hover:text-[var(--ws-brand)] transition-colors ${idx === breadcrumbs.length - 1 ? 'text-[var(--ws-ink)] font-medium' : 'text-[var(--ws-muted)]'}`}
                >
                  {crumb.id === null ? (
                    <span className="flex items-center gap-1">
                      <Folder {...uiIconProps('small')} />
                      {t('media.all')}
                    </span>
                  ) : (
                    crumb.name
                  )}
                </button>
              </React.Fragment>
            ))}
          </div>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {storageConfigured !== false && (
              <>
                <Button variant="secondary" onClick={() => setShowFolderModal(true)}>
                  <FolderPlus {...uiIconProps('small')} />
                  <span>{t('media.newFolder')}</span>
                </Button>

                <DropdownMenu
                  align="right"
                  trigger={
                    <Button variant="primary" disabled={isUploading}>
                      {isUploading ? (
                        <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      ) : (
                        <Upload {...uiIconProps('small')} />
                      )}
                      <span>{isUploading ? t('media.uploading') : t('media.upload')}</span>
                      <ChevronDown {...uiIconProps('small')} />
                    </Button>
                  }
                >
                  <DropdownMenuItem
                    onClick={() => fileInputRef.current?.click()}
                    icon={<File {...uiIconProps('small')} />}
                  >
                    {t('media.uploadFile')}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => folderInputRef.current?.click()}
                    icon={<FolderUp {...uiIconProps('small')} />}
                  >
                    {t('media.uploadFolder')}
                  </DropdownMenuItem>
                </DropdownMenu>
              </>
            )}

            <Button
              variant="secondary"
              size="icon"
              onClick={() => setShowSettingsDrawer(true)}
              title={t('media.settings', 'Media Settings')}
              aria-label={t('media.settings', 'Media Settings')}
            >
              <SettingsIcon {...uiIconProps('small')} />
            </Button>

            <input type="file" ref={fileInputRef} onChange={handleFileChange} className="hidden" multiple />
            <input
              type="file"
              ref={folderInputRef}
              onChange={handleFolderChange}
              className="hidden"
              {...({ webkitdirectory: '', directory: '', mozdirectory: '' } as any)}
              multiple
            />
          </div>
        }
      />

      {/* L2 & L10(b,c): Dashboard-driven storage bind & readiness progress banner */}
      {storageSetupPhase !== 'idle' && (
        <div
          role="status"
          data-testid="media-storage-setup-progress"
          className="rounded-[12px] border border-[var(--ws-line)] bg-[var(--ws-surface)] px-4 py-3 text-[14px] text-[var(--ws-ink)] flex flex-wrap items-center justify-between gap-3"
        >
          <span>
            {storageSetupPhase === 'binding'
              ? isVi
                ? 'Đang gắn kho ảnh vào hệ thống (có thể đóng trang và mở lại sau)...'
                : 'Binding image storage to Core (safe to close and reopen this tab)...'
              : storageSetupPhase === 'probing'
                ? isVi
                  ? 'Đang kiểm tra địa chỉ ảnh công khai trên Cloudflare...'
                  : 'Checking public image address on Cloudflare...'
                : storageSetupMessage ||
                  (storagePublicCdnUrl
                    ? isVi
                      ? `Kho ảnh đã sẵn sàng tại ${storagePublicCdnUrl}.`
                      : `Image storage is ready at ${storagePublicCdnUrl}.`
                    : '')}
          </span>
          {(storageSetupPhase === 'timeout' || storageSetupPhase === 'error') && (
            <Button
              type="button"
              size="sm"
              data-testid="media-storage-retry-btn"
              onClick={() => {
                // L10(b) & M4(a): Retry ONLY the check/bind — NEVER re-ask Cloudflare consent!
                // After `error` (`failed` / dispatch failure), forceStartNew sends a new POST /storage-bind.
                if (storageSetupPhase === 'timeout') {
                  storageProbeStartRef.current = Date.now();
                  void runStorageProbeLoop();
                } else {
                  void pollStorageBindUntilBound({ forceStartNew: true });
                }
              }}
            >
              {isVi ? 'Thử lại' : 'Try again'}
            </Button>
          )}
          {storageSetupPhase === 'recovery_required' && (
            <Button
              type="button"
              size="sm"
              data-testid="media-storage-recovery-btn"
              onClick={() => {
                window.location.assign('/webbios/updates');
              }}
            >
              {isVi ? 'Mở trang Cập nhật để khôi phục' : 'Open Updates to recover'}
            </Button>
          )}
        </div>
      )}

      {/* Storage not configured notice (N-4 & Part 1.1: Turn on image storage button) */}
      {storageConfigured === false && (
        <div
          role="status"
          data-testid="media-storage-not-configured-banner"
          className="rounded-[12px] border border-[var(--ws-warn-border)] bg-[var(--ws-warn-bg)] px-4 py-3 text-[14px] text-[var(--ws-ink)] flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle {...uiIconProps('small')} className="mt-0.5 flex-none text-[var(--ws-warn)]" />
            <span>
              {isVi
                ? 'Kho lưu trữ hình ảnh chưa được thiết lập. Bạn chưa thể tải tệp lên cho đến khi kho lưu trữ được bật.'
                : 'Image storage is not set up yet. Files cannot be uploaded until image storage is enabled.'}
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            data-testid="media-turn-on-storage-btn"
            onClick={async () => {
              const res = await launchTurnOnImageStorageFlow(isVi);
              if (res.ok && res.action === 'executor_upgrade_required') {
                showToast(
                  'info',
                  isVi
                    ? 'Cần cập nhật Executor trước khi bật kho ảnh. Đang chuyển sang trang Cập nhật.'
                    : 'Update the Executor before turning on image storage. Opening Updates.'
                );
                window.location.assign(res.updatesPath);
              } else if (!res.ok) {
                showToast('error', res.message);
              }
            }}
          >
            {isVi ? 'Bật kho ảnh' : 'Turn on image storage'}
          </Button>
        </div>
      )}

      {/* Bulk actions bar */}
      {selectedIds.size > 0 && (
        <div className="bg-[var(--ws-tint)] border border-[var(--ws-brand-border)] rounded-[12px] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-3">
            <span className="text-[13.5px] font-medium text-[var(--ws-ink)]">
              {t('media.selected', { count: selectedIds.size })}
            </span>
            <Button variant="ghost" size="sm" onClick={toggleSelectAll}>
              {selectedIds.size === mediaList.length ? t('media.deselectAll') : t('media.selectAll')}
            </Button>
          </div>
          <Button variant="danger" size="sm" onClick={handleBulkDelete}>
            <Trash2 {...uiIconProps('small')} />
            <span>{t('media.bulkDelete')}</span>
          </Button>
        </div>
      )}

      {/* Content card — neutral B3 surface in both light & dark */}
      <div className="bg-[var(--ws-surface)] border border-[var(--ws-line)] rounded-[12px] overflow-hidden">
        {/* Toolbar — wraps cleanly on 390px without overflowing */}
        <div className="p-3.5 border-b border-[var(--ws-line)] flex flex-col gap-2.5">
          <div className="w-full">
            <SearchInput
              ref={searchInputRef}
              value={search}
              onChange={handleSearch}
              onKeyDown={handleSearchKeyDown}
              placeholder={t('media.search')}
              onClear={() => {
                setSearch('');
                searchInputRef.current?.focus();
                if (appliedSearch !== '') {
                  setAppliedSearch('');
                  setPage(1);
                  fetchMedia('');
                }
              }}
              className="w-full"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="min-w-[120px] flex-1 sm:flex-none">
              <Select
                value={typeFilter}
                onChange={e => { setTypeFilter(e.target.value as any); setPage(1); }}
              >
                <option value="all">{t('media.filterAll')}</option>
                <option value="folder">{t('media.filterFolders')}</option>
                <option value="file">{t('media.filterFiles')}</option>
              </Select>
            </div>

            <div className="min-w-[130px] flex-1 sm:flex-none">
              <Select
                value={timeFilter}
                onChange={e => {
                  const val = e.target.value as any;
                  if (val === 'custom') {
                    setShowCustomDateModal(true);
                  } else {
                    setTimeFilter(val);
                    setPage(1);
                  }
                }}
              >
                <option value="all">{t('media.timeFilter.all')}</option>
                <option value="today">{t('media.timeFilter.today')}</option>
                <option value="7days">{t('media.timeFilter.last7days')}</option>
                <option value="30days">{t('media.timeFilter.last30days')}</option>
                <option value="this_year">{t('media.timeFilter.thisYear')}</option>
                <option value="custom">{t('media.timeFilter.custom')}</option>
              </Select>
            </div>

            {timeFilter === 'custom' && appliedCustomDate.start && appliedCustomDate.end && (
              <div className="flex items-center gap-1">
                <Button variant="secondary" size="sm" onClick={() => setShowCustomDateModal(true)} title={t('media.timeFilter.edit')}>
                  {formatDate(appliedCustomDate.start).split(' ')[0]} - {formatDate(appliedCustomDate.end).split(' ')[0]}
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => {
                    setTimeFilter('all');
                    setPage(1);
                  }}
                  title={t('media.timeFilter.clear')}
                  aria-label={t('media.timeFilter.clear')}
                >
                  <X {...uiIconProps('small')} />
                </Button>
              </div>
            )}

            <div className="min-w-[130px] flex-1 sm:flex-none">
              <Select
                value={sortBy}
                onChange={e => { setSortBy(e.target.value); setPage(1); }}
              >
                <option value="newest">{t('media.sort.newest')}</option>
                <option value="oldest">{t('media.sort.oldest')}</option>
                <option value="name_asc">{t('media.sort.nameAsc')}</option>
                <option value="name_desc">{t('media.sort.nameDesc')}</option>
                <option value="size_asc">{t('media.sort.sizeAsc')}</option>
                <option value="size_desc">{t('media.sort.sizeDesc')}</option>
              </Select>
            </div>

            <div className="ml-auto flex-none">
              <SegmentedControl
                value={viewMode}
                onChange={(v: 'grid' | 'list') => setViewMode(v)}
                options={[
                  { value: 'grid', label: t('media.grid') },
                  { value: 'list', label: t('media.list') },
                ]}
              />
            </div>
          </div>
        </div>

        {/* Content area */}
        <div className="p-4 sm:p-5">
          {loadError ? (
            <div
              role="alert"
              data-testid="media-load-error"
              className="rounded-[12px] border border-[var(--ws-danger-border)] bg-[var(--ws-danger-bg)] p-4 flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex items-start gap-2.5 text-[14px] text-[var(--ws-danger)]">
                <AlertTriangle {...uiIconProps('small')} className="mt-0.5 flex-none" />
                <span>{sanitizeAdminError(loadError, 'Không thể tải thư viện tệp.', 'Could not load media library.', isVi)}</span>
              </div>
              <Button variant="secondary" onClick={() => void fetchMedia()}>
                {isVi ? 'Thử lại' : 'Retry'}
              </Button>
            </div>
          ) : isLoading ? (
            <div className="space-y-3 py-8" aria-busy="true">
              <div className="h-4 w-48 rounded bg-[var(--ws-fill)] animate-pulse" />
              <div className="h-4 w-64 rounded bg-[var(--ws-fill)] animate-pulse" />
            </div>
          ) : mediaList.length === 0 ? (
            <div className="text-center py-16 text-[var(--ws-muted)]">
              <Folder size={40} className="mx-auto opacity-50 mb-3" />
              {storageConfigured === false ? (
                <p className="text-[14px] max-w-md mx-auto text-[var(--ws-ink)]" data-testid="media-storage-not-configured">
                  {isVi
                    ? 'Kho lưu trữ hình ảnh chưa được thiết lập. Bạn chưa thể tải tệp lên cho đến khi kho lưu trữ được bật.'
                    : 'Image storage is not set up yet. Files cannot be uploaded until image storage is enabled.'}
                </p>
              ) : (
                <>
                  <p className="text-[14px] mb-5">{t('media.emptyUploadFirst')}</p>
                  {currentFolderId && (
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button variant="secondary" onClick={() => setShowFolderModal(true)}>
                        <FolderPlus {...uiIconProps('small')} />
                        <span>{t('media.newFolder')}</span>
                      </Button>
                      <DropdownMenu
                        align="left"
                        trigger={
                          <Button variant="primary" disabled={isUploading}>
                            <Upload {...uiIconProps('small')} />
                            <span>{isUploading ? t('media.uploading') : t('media.upload')}</span>
                            <ChevronDown {...uiIconProps('small')} />
                          </Button>
                        }
                      >
                        <DropdownMenuItem onClick={() => fileInputRef.current?.click()} icon={<File {...uiIconProps('small')} />}>{t('media.uploadFile')}</DropdownMenuItem>
                        <DropdownMenuItem onClick={() => folderInputRef.current?.click()} icon={<FolderUp {...uiIconProps('small')} />}>{t('media.uploadFolder')}</DropdownMenuItem>
                      </DropdownMenu>
                    </div>
                  )}
                </>
              )}
            </div>
          ) : viewMode === 'grid' ? (
            /* ─── Grid View ──────────────────────────────────── */
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3.5">
              {mediaList.map(media => {
                const isFolder = media.mimeType === 'folder';
                const previewSrc = getPreviewSrc(media);
                const isPublic = isPublicMedia(media);
                const isSelected = selectedIds.has(media.id);

                return (
                  <div
                    key={media.id}
                    className={`group relative bg-[var(--ws-surface)] border rounded-[10px] overflow-hidden transition-all flex flex-col aspect-square ${isSelected ? 'border-[var(--ws-brand)] ring-2 ring-[var(--ws-brand-border)]' : 'border-[var(--ws-line)] hover:border-[var(--ws-brand)]'
                      }`}
                  >
                    {/* Checkbox */}
                    <div className={`absolute top-1.5 left-1.5 z-10 ${isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'} transition-opacity`}>
                      <button
                        type="button"
                        onClick={(e) => toggleSelect(media.id, e)}
                        className="ws-touch-icon inline-flex items-center justify-center"
                        aria-label={isVi ? 'Chọn tệp' : 'Select file'}
                      >
                        <span
                          className={`w-5 h-5 rounded border-2 flex items-center justify-center transition-colors ${isSelected
                            ? 'bg-[var(--ws-brand)] border-[var(--ws-brand)] text-white'
                            : 'bg-[var(--ws-surface)]/90 border-[var(--ws-line)] hover:border-[var(--ws-brand)]'
                            }`}
                        >
                          {isSelected && <Check size={12} />}
                        </span>
                      </button>
                    </div>

                    {/* Copy URL button (public files only) */}
                    {!isFolder && isPublic && (
                      <div className="absolute top-1.5 right-1.5 z-10 opacity-0 group-hover:opacity-100 transition-opacity">
                        <Button
                          variant="secondary"
                          size="icon"
                          onClick={(e) => handleCopyUrl(media, e)}
                          title={t('media.copyUrl')}
                          aria-label={t('media.copyUrl')}
                        >
                          {copiedId === media.id ? <Check size={14} className="text-[var(--ws-ok)]" /> : <Copy size={14} />}
                        </Button>
                      </div>
                    )}

                    {/* Preview area */}
                    <div
                      className="flex-1 bg-[var(--ws-fill)] flex items-center justify-center relative overflow-hidden cursor-pointer"
                      onClick={() => {
                        if (isFolder) {
                          setCurrentFolderId(media.id);
                          setBreadcrumbs(prev => [...prev, { id: media.id, name: media.filename }]);
                          setPage(1);
                        } else {
                          setSelectedMedia(media);
                        }
                      }}
                    >
                      {previewSrc ? (
                        <img src={previewSrc} alt={media.alt || media.filename} className="object-contain w-full h-full p-2 group-hover:scale-105 transition-transform duration-300" />
                      ) : (
                        getFileTypeIcon(media.mimeType)
                      )}
                    </div>

                    {/* Info bar */}
                    <div className="p-2 border-t border-[var(--ws-line)] bg-[var(--ws-surface)] flex items-center justify-between gap-1">
                      <div className="truncate flex-1 min-w-0">
                        {editingId === media.id ? (
                          <input
                            type="text"
                            value={editingName}
                            onChange={e => setEditingName(e.target.value)}
                            onBlur={() => handleInlineRename(media.id)}
                            onKeyDown={e => { if (e.key === 'Enter') handleInlineRename(media.id); if (e.key === 'Escape') setEditingId(null); }}
                            className="text-xs w-full px-1 py-0.5 border border-[var(--ws-brand)] rounded bg-[var(--ws-surface)] text-[var(--ws-ink)] focus:outline-none"
                            autoFocus
                          />
                        ) : (
                          <p
                            className="text-xs font-medium text-[var(--ws-ink)] truncate cursor-pointer"
                            title={media.filename}
                            onDoubleClick={() => { setEditingId(media.id); setEditingName(media.filename); }}
                          >
                            {media.filename}
                          </p>
                        )}
                        {!isFolder && <p className="text-[11px] text-[var(--ws-muted)]">{formatFileSize(media.size)}</p>}
                      </div>
                      <button
                        type="button"
                        onClick={() => setSelectedMedia(media)}
                        className="ws-touch-icon inline-flex items-center justify-center text-[var(--ws-muted)] hover:text-[var(--ws-ink)] shrink-0"
                        aria-label={isVi ? 'Chi tiết tệp' : 'File details'}
                      >
                        <MoreVertical size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            /* ─── List View ──────────────────────────────────── */
            <div className="overflow-x-auto">
              <table className="w-full">
                <thead>
                  <tr className="border-b border-cf-border dark:border-slate-800 text-left">
                    <th className="pb-3 pl-2 pr-4 w-8">
                      <button
                        onClick={toggleSelectAll}
                        className={`w-4 h-4 rounded border-2 flex items-center justify-center transition-colors ${selectedIds.size === mediaList.length && mediaList.length > 0
                          ? 'bg-blue-600 border-blue-600 text-white'
                          : 'border-gray-300 dark:border-slate-700 hover:border-blue-500'
                          }`}
                      >
                        {selectedIds.size === mediaList.length && mediaList.length > 0 && <Check size={10} />}
                      </button>
                    </th>
                    <th className="pb-3 text-xs font-semibold text-cf-gray-text dark:text-slate-400 uppercase tracking-wider">{t('media.columns.name')}</th>
                    <th className="pb-3 text-xs font-semibold text-cf-gray-text dark:text-slate-400 uppercase tracking-wider w-24">{t('media.columns.size')}</th>
                    <th className="pb-3 text-xs font-semibold text-cf-gray-text dark:text-slate-400 uppercase tracking-wider w-32">{t('media.columns.type')}</th>
                    <th className="pb-3 text-xs font-semibold text-cf-gray-text dark:text-slate-400 uppercase tracking-wider w-40">{t('media.columns.uploadedAt')}</th>
                    <th className="pb-3 w-20"></th>
                  </tr>
                </thead>
                <tbody>
                  {mediaList.map(media => {
                    const isFolder = media.mimeType === 'folder';
                    const previewSrc = getPreviewSrc(media);
                    const isPublic = isPublicMedia(media);
                    const isSelected = selectedIds.has(media.id);

                    return (
                      <tr
                        key={media.id}
                        className={`border-b border-cf-border dark:border-slate-800/50 hover:bg-gray-50 dark:bg-slate-800 transition-colors cursor-pointer ${isSelected ? 'bg-blue-50' : ''}`}
                        onClick={() => {
                          if (isFolder) {
                            setCurrentFolderId(media.id);
                            setBreadcrumbs(prev => [...prev, { id: media.id, name: media.filename }]);
                            setPage(1);
                          } else {
                            setSelectedMedia(media);
                          }
                        }}
                      >
                        <td className="py-2.5 pl-2 pr-4">
                          <button
                            onClick={(e) => toggleSelect(media.id, e)}
                            className={`w-4 h-4 rounded border-2 flex items-center justify-center transition-colors ${isSelected
                              ? 'bg-blue-600 border-blue-600 text-white'
                              : 'border-gray-300 dark:border-slate-700 hover:border-blue-500'
                              }`}
                          >
                            {isSelected && <Check size={10} />}
                          </button>
                        </td>
                        <td className="py-2.5">
                          <div className="flex items-center gap-3">
                            <div className="w-10 h-10 bg-gray-100 dark:bg-slate-800 rounded-md flex items-center justify-center overflow-hidden shrink-0">
                              {previewSrc ? (
                                <img src={previewSrc} alt={media.filename} className="w-full h-full object-cover" />
                              ) : (
                                getFileTypeIcon(media.mimeType, 20)
                              )}
                            </div>
                            <div className="min-w-0">
                              {editingId === media.id ? (
                                <input
                                  type="text"
                                  value={editingName}
                                  onChange={e => setEditingName(e.target.value)}
                                  onBlur={() => handleInlineRename(media.id)}
                                  onKeyDown={e => {
                                    e.stopPropagation();
                                    if (e.key === 'Enter') handleInlineRename(media.id);
                                    if (e.key === 'Escape') setEditingId(null);
                                  }}
                                  onClick={e => e.stopPropagation()}
                                  className="text-sm w-full px-1 py-0.5 border border-blue-400 rounded focus:outline-none focus:ring-1 focus:ring-blue-500"
                                  autoFocus
                                />
                              ) : (
                                <p
                                  className="text-sm font-medium text-cf-text dark:text-slate-100 truncate"
                                  title={media.filename}
                                  onDoubleClick={(e) => { e.stopPropagation(); setEditingId(media.id); setEditingName(media.filename); }}
                                >
                                  {media.filename}
                                </p>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="py-2.5 text-sm text-cf-gray-text dark:text-slate-400">{isFolder ? '—' : formatFileSize(media.size)}</td>
                        <td className="py-2.5 text-sm text-cf-gray-text dark:text-slate-400">
                          {isFolder ? t('media.folder') : (media.mimeType || '—')}
                        </td>
                        <td className="py-2.5 text-sm text-cf-gray-text dark:text-slate-400">{formatDate(media.createdAt)}</td>
                        <td className="py-2.5">
                          <div className="flex items-center gap-1">
                            {!isFolder && isPublic && (
                              <button
                                onClick={(e) => { e.stopPropagation(); handleCopyUrl(media, e); }}
                                className="p-1.5 text-gray-400 dark:text-slate-500 hover:text-cf-text dark:text-slate-100 rounded-md hover:bg-gray-100 dark:hover:bg-slate-800 transition-colors"
                                title={t('media.copyUrl')}
                              >
                                {copiedId === media.id ? <Check size={14} className="text-green-600" /> : <Copy size={14} />}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Pagination */}
        {!isLoading && pagination.total > 0 && (
          <div className="px-4 py-3 border-t border-cf-border dark:border-slate-800 flex items-center justify-between">
            <span className="text-sm text-cf-gray-text dark:text-slate-400">
              {t('media.showingResults', { start: startItem, end: endItem, total: pagination.total })}
            </span>
            <div className="flex items-center space-x-1">
              <button
                onClick={() => setPage(p => Math.max(1, p - 1))}
                disabled={page === 1}
                className="px-3 py-1.5 text-sm border border-cf-border dark:border-slate-800 rounded-md hover:bg-gray-50 dark:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                {t('media.prev')}
              </button>
              {getPageNumbers().map((p, i) => (
                typeof p === 'number' ? (
                  <button
                    key={i}
                    onClick={() => setPage(p)}
                    className={`w-8 h-8 text-sm rounded-md transition-colors ${page === p
                      ? 'bg-blue-600 text-white font-medium'
                      : 'hover:bg-gray-50 dark:bg-slate-800 text-cf-text dark:text-slate-100 border border-cf-border dark:border-slate-800'
                      }`}
                  >
                    {p}
                  </button>
                ) : (
                  <span key={i} className="px-1 text-cf-gray-text dark:text-slate-400">…</span>
                )
              ))}
              <button
                onClick={() => setPage(p => Math.min(pagination.totalPages, p + 1))}
                disabled={page === pagination.totalPages}
                className="px-3 py-1.5 text-sm border border-cf-border dark:border-slate-800 rounded-md hover:bg-gray-50 dark:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
              >
                {t('media.next')}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ─── File Details Modal ──────────────────────────── */}
      <Modal
        isOpen={!!selectedMedia}
        onClose={() => setSelectedMedia(null)}
        title={t('media.details')}
        maxWidth="4xl"
        footer={
          <div className="flex w-full flex-col sm:flex-row items-center justify-between gap-4 sm:gap-0">
            <button onClick={() => selectedMedia && handleDelete(selectedMedia.id)} className="text-red-600 hover:text-red-700 text-sm font-medium flex items-center w-full sm:w-auto justify-center sm:justify-start">
              <Trash2 size={16} className="mr-1.5" />
              {t('common.actions.delete', 'Delete')}
            </button>
            <div className="flex items-center space-x-3 w-full sm:w-auto justify-end">
              {/* View file (public safe inline media only — never opens private files or active HTML/SVG) */}
              {selectedMedia && selectedMedia.mimeType !== 'folder' && isPublicMedia(selectedMedia) && isSafePreviewImage(selectedMedia) && getPublicMediaUrl(selectedMedia) && (
                <a
                  href={getPublicMediaUrl(selectedMedia) || undefined}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center space-x-1.5 px-3 py-2 border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-gray-50 dark:hover:bg-slate-800 text-gray-700 dark:text-slate-300 rounded-md transition-colors text-sm font-medium"
                >
                  <ExternalLink size={14} />
                  <span className="hidden sm:inline">{t('media.viewFile', 'View')}</span>
                </a>
              )}
              {/* Download (authenticated for private files; safe MIME clamped) */}
              {selectedMedia && selectedMedia.mimeType !== 'folder' && (
                <button
                  onClick={() => handleForceDownload(selectedMedia)}
                  className="flex items-center space-x-1.5 px-3 py-2 border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-gray-50 dark:hover:bg-slate-800 text-gray-700 dark:text-slate-300 rounded-md transition-colors text-sm font-medium"
                >
                  <Download size={14} />
                  <span className="hidden sm:inline">{t('media.download', 'Download')}</span>
                </button>
              )}
              {/* Save changes */}
              <button
                onClick={() => {
                  if (!selectedMedia) return;
                  handleUpdateMetadata(
                    selectedMedia.id,
                    editFilename,
                    editAlt,
                    selectedMedia.mimeType !== 'folder' ? editVisibility : undefined
                  );
                }}
                disabled={isSavingMetadata}
                className="bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white px-4 py-2 rounded-md text-sm font-medium transition-colors whitespace-nowrap"
              >
                {t('common.actions.save', 'Save changes')}
              </button>
            </div>
          </div>
        }
      >
        {selectedMedia && (
          <div className="flex flex-col md:flex-row gap-8 overflow-y-auto pr-2 custom-scrollbar">
            {/* Left Column: Preview & Info */}
            <div className="w-full md:w-5/12 space-y-4 shrink-0">
              {/* Preview */}
              <div className="bg-gray-100 dark:bg-slate-800 rounded-lg overflow-hidden flex items-center justify-center p-4 aspect-square">
                {getPreviewSrc(selectedMedia) ? (
                  <img src={getPreviewSrc(selectedMedia) || undefined} alt={selectedMedia.alt || selectedMedia.filename} className="max-w-full max-h-full object-contain mx-auto drop-shadow-sm" />
                ) : (
                  getFileTypeIcon(selectedMedia.mimeType, 80)
                )}
              </div>

              {/* File Info */}
              <div className="bg-gray-50 dark:bg-slate-800/50 rounded-lg p-4 space-y-3 border border-gray-100 dark:border-slate-800">
                {selectedMedia.mimeType !== 'folder' && (
                  <div className="flex justify-between text-sm">
                    <span className="text-gray-500 dark:text-slate-400">{t('media.visibility', 'Visibility')}</span>
                    <span className="font-medium text-gray-900 dark:text-slate-200 uppercase">
                      {isPublicMedia(selectedMedia) ? 'public' : 'private'}
                    </span>
                  </div>
                )}
                {selectedMedia.mimeType?.startsWith('image/') && (selectedMedia.width || selectedMedia.height) && (
                  <div className="flex justify-between text-sm">
                    <span className="text-gray-500 dark:text-slate-400">{t('media.dimensions')}</span>
                    <span className="font-medium text-gray-900 dark:text-slate-200">{selectedMedia.width}×{selectedMedia.height}px</span>
                  </div>
                )}
                <div className="flex justify-between text-sm">
                  <span className="text-gray-500 dark:text-slate-400">{t('media.fileSize')}</span>
                  <span className="font-medium text-gray-900 dark:text-slate-200">{formatFileSize(selectedMedia.size)}</span>
                </div>
                <div className="flex justify-between text-sm">
                  <span className="text-gray-500 dark:text-slate-400">{t('media.createdAt')}</span>
                  <span className="font-medium text-gray-900 dark:text-slate-200">{formatDate(selectedMedia.createdAt)}</span>
                </div>
              </div>
            </div>

            {/* Right Column: Form & Actions */}
            <div className="w-full md:w-7/12 flex flex-col justify-between">
              <div className="space-y-5">
                {/* Filename */}
                <div>
                  <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1.5">{t('media.filename')}</label>
                  <input
                    type="text"
                    value={editFilename}
                    onChange={(e) => setEditFilename(e.target.value)}
                    id="media-filename"
                    className="w-full px-3 py-2 bg-white dark:bg-slate-900 text-cf-text dark:text-slate-100 border border-gray-300 dark:border-slate-700 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                </div>

                {/* Alt tag */}
                {selectedMedia.mimeType !== 'folder' && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1.5">{t('media.altTag')}</label>
                    <input
                      type="text"
                      value={editAlt}
                      onChange={(e) => setEditAlt(e.target.value)}
                      id="media-alt"
                      className="w-full px-3 py-2 bg-white dark:bg-slate-900 text-cf-text dark:text-slate-100 border border-gray-300 dark:border-slate-700 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                      placeholder={t('media.altTagPlaceholder', 'Enter text to describe this image...')}
                    />
                  </div>
                )}

                {/* Visibility selector (files only; CAS-guarded & audited by Core) */}
                {selectedMedia.mimeType !== 'folder' && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1.5">
                      {t('media.visibility', 'Visibility')}
                    </label>
                    <Select
                      value={editVisibility}
                      onChange={(e) => setEditVisibility(e.target.value === 'public' ? 'public' : 'private')}
                      className="w-full"
                    >
                      <option value="private">{t('media.visibilityPrivate', 'Private (Authenticated Admin only)')}</option>
                      <option value="public">{t('media.visibilityPublic', 'Public (Public CDN link enabled)')}</option>
                    </Select>
                  </div>
                )}

                {/* CDN URL */}
                {selectedMedia.mimeType !== 'folder' && (
                  <div>
                    <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1.5">{t('media.cdnLink')}</label>
                    {isPublicMedia(selectedMedia) && getPublicMediaUrl(selectedMedia) ? (
                      <div className="flex items-center gap-2">
                        <div className="flex-1 px-3 py-2 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-md text-sm text-gray-600 dark:text-slate-300 break-all">
                          {getPublicMediaUrl(selectedMedia)}
                        </div>
                        <button
                          onClick={() => handleCopyUrl(selectedMedia)}
                          className="shrink-0 p-2.5 text-gray-500 dark:text-slate-400 hover:text-cf-text dark:text-slate-100 border border-gray-200 dark:border-slate-700 rounded-md hover:bg-gray-50 dark:hover:bg-slate-800 transition-colors"
                          title={t('media.copyUrl')}
                        >
                          {copiedId === selectedMedia?.id ? <Check size={16} className="text-green-600" /> : <Copy size={16} />}
                        </button>
                      </div>
                    ) : (
                      <div className="px-3 py-2 bg-gray-50 dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-md text-sm text-gray-500 dark:text-slate-400">
                        {t(
                          'media.privateAccessNote',
                          'Private file: accessible only via authenticated Core admin content endpoint. Switch visibility to Public to expose a public URL.'
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* ─── Create Folder Modal ────────────────────────── */}
      <Modal
        isOpen={showFolderModal}
        onClose={() => setShowFolderModal(false)}
        title={<><FolderPlus size={20} className="text-amber-500" />{t('media.createFolderTitle')}</>}
        maxWidth="sm"
        footer={
          <>
            <button
              onClick={() => setShowFolderModal(false)}
              className="px-4 py-2 text-sm text-gray-700 dark:text-slate-300 border border-gray-300 dark:border-slate-700 rounded-md hover:bg-gray-50 dark:hover:bg-slate-800 transition-colors bg-white dark:bg-slate-900"
            >
              {t('common.actions.cancel', 'Cancel')}
            </button>
            <button
              onClick={handleCreateFolder}
              disabled={!newFolderName.trim()}
              className="px-4 py-2 text-sm bg-blue-600 hover:bg-blue-700 text-white rounded-md disabled:opacity-50 transition-colors"
            >
              {t('common.actions.create', 'Create')}
            </button>
          </>
        }
      >
        <div className="pt-2">
          <FormField label={t('media.folderName')}>
            <Input
              value={newFolderName}
              onChange={e => setNewFolderName(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') handleCreateFolder(); }}
              placeholder={t('media.folderNamePlaceholder')}
              autoFocus
            />
          </FormField>
        </div>
      </Modal>

      {/* ─── Custom Date Modal ────────────────────────── */}
      <Modal
        isOpen={showCustomDateModal}
        onClose={() => setShowCustomDateModal(false)}
        title={t('media.timeFilter.customTitle')}
        maxWidth="sm"
        footer={
          <>
            <button
              onClick={() => {
                setShowCustomDateModal(false);
                if (timeFilter === 'custom' && (!customDateRange.start || !customDateRange.end)) {
                  setTimeFilter('all');
                }
              }}
              className="px-4 py-2 text-gray-700 dark:text-slate-300 bg-gray-100 dark:bg-slate-800 hover:bg-gray-200 rounded-md transition-colors font-medium text-sm border border-transparent dark:border-slate-700"
            >
              {t('media.timeFilter.cancel')}
            </button>
            <button
              onClick={() => {
                setAppliedCustomDate(customDateRange);
                setTimeFilter('custom');
                setShowCustomDateModal(false);
                setPage(1);
              }}
              disabled={!customDateRange.start || !customDateRange.end}
              className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-md transition-colors disabled:opacity-50 font-medium text-sm"
            >
              {t('media.timeFilter.apply')}
            </button>
          </>
        }
      >
        <div className="space-y-4 pt-2">
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">{t('media.timeFilter.startDate')}</label>
            <input
              type="date"
              value={customDateRange.start}
              onChange={e => setCustomDateRange(p => ({ ...p, start: e.target.value }))}
              className="w-full px-3 py-2 bg-white dark:bg-slate-900 text-cf-text dark:text-slate-100 border border-gray-300 dark:border-slate-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 dark:[color-scheme:dark]"
            />
          </div>
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-slate-300 mb-1">{t('media.timeFilter.endDate')}</label>
            <input
              type="date"
              value={customDateRange.end}
              onChange={e => setCustomDateRange(p => ({ ...p, end: e.target.value }))}
              className="w-full px-3 py-2 bg-white dark:bg-slate-900 text-cf-text dark:text-slate-100 border border-gray-300 dark:border-slate-700 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 dark:[color-scheme:dark]"
            />
          </div>
        </div>
      </Modal>

      {/* ─── Settings Drawer ─────────────────────────────── */}
      <Drawer
        isOpen={showSettingsDrawer}
        onClose={() => setShowSettingsDrawer(false)}
        title={t('media.settings', 'Media Settings')}
        size="md"
      >
        <div className="space-y-6">
          <FormField
            label={t('settings.general.cdnUrl', 'CDN Domain')}
            description={
              storageConfigured
                ? isVi
                  ? 'Địa chỉ kho ảnh công khai đang hoạt động (chỉ đọc).'
                  : 'Active public image storage address (read-only).'
                : t('settings.general.cdnUrlDesc', 'This domain must have a CNAME pointing to your Cloudflare R2 bucket.')
            }
          >
            <Input
              value={mediaSettings['system.cdn_url'] || ''}
              readOnly={Boolean(storageConfigured)}
              disabled={Boolean(storageConfigured)}
              onChange={e => setMediaSettings(p => ({ ...p, 'system.cdn_url': e.target.value }))}
              placeholder="https://cdn.yourdomain.com"
            />
          </FormField>

          <div className="flex items-start justify-between p-4 border border-cf-border dark:border-slate-800 rounded-lg bg-gray-50/50 dark:bg-slate-800/50">
            <div>
              <h3 className="text-sm font-medium text-gray-900 dark:text-slate-100">{t('settings.general.autoWebp', 'Auto Convert to WebP')}</h3>
              <p className="text-sm text-gray-500 dark:text-slate-400 mt-1">{t('settings.general.autoWebpDesc', 'Automatically convert uploaded images (jpg, png) to .webp.')}</p>
            </div>
            <div className="ml-4 flex-shrink-0">
              <label className="relative inline-flex items-center cursor-pointer mt-1">
                <input
                  type="checkbox"
                  checked={mediaSettings['system.auto_webp'] === true || mediaSettings['system.auto_webp'] === 'true'}
                  onChange={e => setMediaSettings(p => ({ ...p, 'system.auto_webp': e.target.checked }))}
                  className="sr-only peer"
                />
                <div className="w-11 h-6 bg-gray-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white dark:bg-slate-900 after:border-gray-300 dark:border-slate-700 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-blue-600"></div>
              </label>
            </div>
          </div>

          <div className="pt-6 border-t border-cf-border dark:border-slate-800 flex justify-end gap-3">
            <Button variant="secondary" onClick={() => setShowSettingsDrawer(false)}>
              {t('common.actions.cancel', 'Cancel')}
            </Button>
            <Button variant="primary" onClick={handleSaveSettings} disabled={isSavingSettings}>
              {isSavingSettings ? t('settings.saving', 'Saving...') : t('settings.save', 'Save Changes')}
            </Button>
          </div>
        </div>
      </Drawer>

      <ConfirmDialog
        isOpen={Boolean(pendingDeleteId)}
        onClose={() => setPendingDeleteId(null)}
        onConfirm={() => { if (pendingDeleteId) void executeDelete(pendingDeleteId); }}
        title={t('media.confirmDeleteTitle', 'Delete file?')}
        description={t('media.confirmDelete', 'Are you sure you want to delete this item?')}
        confirmText={t('common.actions.delete', 'Delete')}
        cancelText={t('common.actions.cancel', 'Cancel')}
        variant="danger"
      />

      <ConfirmDialog
        isOpen={confirmBulkDeleteOpen}
        onClose={() => setConfirmBulkDeleteOpen(false)}
        onConfirm={() => { void executeBulkDelete(); }}
        title={t('media.confirmBulkDeleteTitle', 'Delete selected items?')}
        description={t('media.confirmBulkDelete', { count: selectedIds.size })}
        confirmText={t('common.actions.delete', 'Delete')}
        cancelText={t('common.actions.cancel', 'Cancel')}
        variant="danger"
      />
    </div>
  );
};

export default MediaPage;
