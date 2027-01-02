import { ApiClient, DEFAULT_RAW_MAX_BYTES } from '../client';

export type MediaVisibility = 'private' | 'public';

export const SAFE_INLINE_MEDIA_TYPES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'video/mp4',
  'video/webm',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
]);

export const ALLOWED_IMAGE_UPLOAD_MIME_TYPES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
]);

export const ALLOWED_MEDIA_UPLOAD_MIME_TYPES = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'application/pdf',
  'text/plain',
  'text/csv',
  'video/mp4',
  'video/webm',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
]);

const MEDIA_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface MediaRecord {
  id: string;
  filename: string;
  r2Key: string;
  url: string;
  mimeType: string;
  size: number;
  width?: number;
  height?: number;
  alt?: string;
  visibility?: MediaVisibility;
  uploadedBy: string;
  createdAt: string;
}

export interface MediaPagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export interface MediaListResponse {
  success: boolean;
  data: MediaRecord[];
  pagination: MediaPagination;
}

export interface MediaListParams {
  page?: number;
  limit?: number;
  search?: string;
  type?: 'all' | 'file' | 'folder';
  sort?: 'newest' | 'oldest' | 'name_asc' | 'name_desc' | 'size_asc' | 'size_desc';
  time?: 'all' | 'today' | '7days' | '30days' | 'this_year' | 'custom';
  startDate?: string;
  endDate?: string;
  folderId?: string;
}

export interface BulkDeleteFailureItem {
  id: string;
  code: string;
}

export interface BulkDeleteResponse {
  success: boolean;
  partial?: boolean;
  error_code?: string;
  error?: string;
  message?: string;
  deletedCount?: number;
  deletedIds?: string[];
  notFoundIds?: string[];
  failed?: BulkDeleteFailureItem[];
  retryableIds?: string[];
}

export interface SafeMediaContentResult {
  /** Safe Blob with MIME clamped to SAFE_INLINE_MEDIA_TYPES or 'application/octet-stream' (never HTML/SVG). */
  blob: Blob;
  mimeType: string;
  rawContentType: string;
  isSafeInline: boolean;
  byteLength: number;
}

export function normalizeSafeMediaMime(rawContentType: string): {
  mimeType: string;
  isSafeInline: boolean;
} {
  const base = String(rawContentType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (SAFE_INLINE_MEDIA_TYPES.has(base)) {
    return { mimeType: base, isSafeInline: true };
  }
  return { mimeType: 'application/octet-stream', isSafeInline: false };
}

export class MediaModule {
  constructor(private client: ApiClient) {}

  /**
   * Retrieves a paginated list of media files with filters and sorting.
   */
  async list(params?: MediaListParams): Promise<MediaListResponse> {
    const query = new URLSearchParams();
    if (params?.page) query.append('page', params.page.toString());
    if (params?.limit) query.append('limit', params.limit.toString());
    if (params?.search) query.append('search', params.search);
    if (params?.type && params.type !== 'all') query.append('type', params.type);
    if (params?.sort) query.append('sort', params.sort);
    if (params?.time && params.time !== 'all') query.append('time', params.time);
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.folderId) query.append('folderId', params.folderId);

    return this.client.get(`/media?${query.toString()}`);
  }

  /**
   * Uploads a new media file. Defaults to Core's `'private'` visibility unless explicitly requested.
   */
  async upload(
    file: File,
    folder?: string,
    parentId?: string,
    visibility?: MediaVisibility,
    options?: { idempotencyKey?: string }
  ) {
    if (visibility !== undefined && visibility !== 'private' && visibility !== 'public') {
      throw new Error('Invalid media visibility (expected "private" or "public")');
    }
    const formData = new FormData();
    formData.append('file', file);
    if (folder) formData.append('folder', folder);
    if (parentId) formData.append('parentId', parentId);
    if (visibility) formData.append('visibility', visibility);

    const headers: Record<string, string> = {};
    if (options?.idempotencyKey) {
      headers['X-Idempotency-Key'] = options.idempotencyKey;
    }
    return this.client.post('/media/upload', formData, Object.keys(headers).length > 0 ? { headers } : undefined);
  }

  /**
   * Creates a new folder.
   */
  async createFolder(name: string, parentId?: string) {
    return this.client.post('/media/folders', { name, parentId });
  }

  /**
   * Updates metadata and/or audited CAS visibility of a media file.
   */
  async update(id: string, data: { filename?: string; alt?: string; visibility?: MediaVisibility }) {
    if (!MEDIA_ID_RE.test(id || '')) {
      throw new Error('Invalid media ID');
    }
    if (data.visibility !== undefined && data.visibility !== 'private' && data.visibility !== 'public') {
      throw new Error('Invalid media visibility (expected "private" or "public")');
    }
    return this.client.put(`/media/${encodeURIComponent(id)}`, data);
  }

  /**
   * Deletes a media file.
   */
  async delete(id: string) {
    if (!MEDIA_ID_RE.test(id || '')) {
      throw new Error('Invalid media ID');
    }
    return this.client.delete(`/media/${encodeURIComponent(id)}`);
  }

  /**
   * Deletes multiple media items at once (supports HTTP 207 partial failure reconciliation).
   */
  async bulkDelete(ids: string[]): Promise<BulkDeleteResponse> {
    return this.client.post('/media/bulk-delete', { ids });
  }

  /**
   * Fetches authenticated media bytes from Core `GET /v1/admin/media/:id/content` with
   * strict Bearer auth (never query token), redirect blocking, bounded actual byte cap,
   * and safe MIME clamping (blocks active HTML/SVG execution).
   */
  async fetchContentBlob(
    id: string,
    options?: { maxBytes?: number; timeoutMs?: number; signal?: AbortSignal }
  ): Promise<SafeMediaContentResult> {
    if (!MEDIA_ID_RE.test(id || '')) {
      throw new Error('Invalid media ID');
    }
    const result = await this.client.getBlob(`/media/${encodeURIComponent(id)}/content`, {
      maxBytes: options?.maxBytes ?? DEFAULT_RAW_MAX_BYTES,
      timeoutMs: options?.timeoutMs,
      signal: options?.signal,
    });

    const { mimeType, isSafeInline } = normalizeSafeMediaMime(result.contentType);
    const safeBytes = new Uint8Array(result.bytes.byteLength);
    safeBytes.set(result.bytes);
    const safeBlob = new Blob([safeBytes], { type: mimeType });

    return {
      blob: safeBlob,
      mimeType,
      rawContentType: result.contentType,
      isSafeInline,
      byteLength: result.byteLength,
    };
  }
}
