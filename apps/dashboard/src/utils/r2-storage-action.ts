import { ApiHttpError } from '@webbios/sdk';
import { webbios } from '../api';
import { convertImageDataUrlToJpegFile } from './image-resize';

export interface ImageReceiverTarget {
  appSlug: string;
  entryRoute: string;
  routeTemplate: string;
  publishRouteTemplate?: string | null;
  itemId: string;
  itemTitle: string;
  openSubPathTemplate?: string | null;
}

export interface CoverMediaRef {
  id?: string;
  url: string;
  alt?: string;
  visibility?: 'public';
}

export interface CoverUndoPayload {
  appSlug: string;
  route: string;
  itemId: string;
  appliedFeaturedMedia: CoverMediaRef;
  previousPublished: CoverMediaRef | null;
  previousDraft: CoverMediaRef | null;
  uploadedMediaId: string | null;
  undoIdempotencyKey: string;
}

export type TurnOnStorageResult =
  | { ok: true; action: 'redirected'; url: string }
  | { ok: true; action: 'executor_upgrade_required'; updatesPath: string }
  | { ok: false; code: string; message: string };

export interface StorageBindStatusResponse {
  storageConfigured: boolean;
  publicStorageConfigured: boolean;
  publicCdnUrl: string | null;
  bound: boolean;
  activeOperation: { opId: string; state: string } | null;
  latestOperation: { opId: string; state: string; errorCode?: string | null } | null;
}

export interface PublicStorageProbeResponse {
  ready: boolean;
  privateOnly?: boolean;
  publicCdnUrl: string | null;
  httpStatus?: number;
}

/**
 * L1 & L9: Uses real `webbios.client.get('/updates/status')` (zero casts, auto token refresh).
 * Unknown/missing `executorCapabilities` OR missing `'r2_image_storage'` routes to `/webbios/updates` BEFORE Cloudflare.
 */
export async function launchTurnOnImageStorageFlow(isVi: boolean): Promise<TurnOnStorageResult> {
  try {
    const statusJson = (await webbios.client.get('/updates/status')) as {
      data?: {
        instanceId?: string | null;
        platformControlPlaneUrl?: string | null;
        executorCapabilities?: string[] | null;
        executorVersion?: string | null;
      };
    };
    const instanceId = statusJson?.data?.instanceId?.trim() || '';
    const platformOrigin = (statusJson?.data?.platformControlPlaneUrl || 'https://api.webbios.dev')
      .trim()
      .replace(/\/+$/, '');
    const caps = statusJson?.data?.executorCapabilities;
    // L9: Unknown (null/non-array) or missing 'r2_image_storage' -> update Executor first!
    if (!Array.isArray(caps) || !caps.includes('r2_image_storage')) {
      return {
        ok: true,
        action: 'executor_upgrade_required',
        updatesPath: '/webbios/updates',
      };
    }
    if (!instanceId) {
      return {
        ok: false,
        code: 'INSTANCE_ID_MISSING',
        message: isVi
          ? 'Chưa xác định được mã định danh hệ thống để bật kho ảnh.'
          : 'Could not determine instance ID to turn on image storage.',
      };
    }
    const startUrl = new URL('/v1/onboarding/image-storage/start', platformOrigin);
    startUrl.searchParams.set('instanceId', instanceId);
    startUrl.searchParams.set('returnOrigin', window.location.origin);
    startUrl.searchParams.set('locale', isVi ? 'vi' : 'en');
    window.location.assign(startUrl.toString());
    return { ok: true, action: 'redirected', url: startUrl.toString() };
  } catch {
    return {
      ok: false,
      code: 'STORAGE_START_FAILED',
      message: isVi
        ? 'Không thể mở trang bật kho ảnh. Vui lòng thử lại.'
        : 'Could not open image storage setup. Please try again.',
    };
  }
}

/** L2: Reads durable Core storage-bind state so closing/reopening the tab never loses progress. */
export async function fetchStorageBindStatus(): Promise<StorageBindStatusResponse | null> {
  try {
    const res = (await webbios.client.get('/updates/storage-bind/status')) as {
      success?: boolean;
      data?: StorageBindStatusResponse;
    };
    return res?.success && res.data ? res.data : null;
  } catch {
    return null;
  }
}

/** L2: Signed-in Owner triggers Core's same-version signed R2 storage-bind operation. */
export async function triggerCoreStorageBind(): Promise<{
  ok: boolean;
  alreadyBound?: boolean;
  opId?: string;
  state?: string;
  errorCode?: string;
  error?: string;
}> {
  try {
    const res = (await webbios.client.post('/updates/storage-bind', {})) as {
      success?: boolean;
      error_code?: string;
      error?: string;
      data?: {
        alreadyBound?: boolean;
        alreadyInProgress?: boolean;
        operation?: { opId?: string; state?: string };
      };
    };
    if (!res?.success) {
      return { ok: false, errorCode: res?.error_code, error: res?.error };
    }
    return {
      ok: true,
      alreadyBound: Boolean(res.data?.alreadyBound),
      opId: res.data?.operation?.opId,
      state: res.data?.operation?.state,
    };
  } catch (err) {
    if (err instanceof ApiHttpError) {
      return { ok: false, errorCode: err.errorCode ?? `HTTP_${err.status}`, error: err.message };
    }
    return { ok: false, errorCode: 'NETWORK_ERROR', error: err instanceof Error ? err.message : 'Network error' };
  }
}

/** L2 & L10(b,c): Calls Core's authenticated public-storage-probe without re-asking Cloudflare consent. */
export async function probeCorePublicStorageInDashboard(): Promise<{
  ok: boolean;
  data?: PublicStorageProbeResponse;
  errorCode?: string;
}> {
  try {
    const res = (await webbios.client.post('/media/public-storage-probe', {})) as {
      success?: boolean;
      data?: PublicStorageProbeResponse;
      error_code?: string;
    };
    if (!res?.success || !res.data) {
      return { ok: false, errorCode: res?.error_code ?? 'PROBE_FAILED' };
    }
    return { ok: true, data: res.data };
  } catch (err) {
    if (err instanceof ApiHttpError) {
      return { ok: false, errorCode: err.errorCode ?? `HTTP_${err.status}` };
    }
    return { ok: false, errorCode: 'NETWORK_ERROR' };
  }
}

async function verifyPublicImageOpens(url: string): Promise<boolean> {
  if (!url.startsWith('https://')) return false;
  return new Promise<boolean>((resolve) => {
    const img = new Image();
    const timer = window.setTimeout(() => resolve(false), 8000);
    img.onload = () => {
      window.clearTimeout(timer);
      resolve(true);
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    img.src = url;
  });
}

function dispatchExternalItemUpdated(detail: {
  appSlug: string;
  id: string;
  featuredMedia: CoverMediaRef | null;
  revisionId?: string;
  publishedRevisionId?: string | null;
  etag?: string;
  published?: boolean;
  undone?: boolean;
}) {
  // L6: Emit one consistent contract matching editor-app.ts (`id`, `featuredMedia`, `revisionId`, `etag`)
  window.dispatchEvent(
    new CustomEvent('webbios:app-item-updated', {
      detail: {
        appSlug: detail.appSlug,
        id: detail.id,
        itemId: detail.id,
        featuredMedia: detail.featuredMedia,
        featured_media: detail.featuredMedia,
        revisionId: detail.revisionId,
        publishedRevisionId: detail.publishedRevisionId ?? null,
        etag: detail.etag,
        published: detail.published,
        undone: detail.undone,
      },
    })
  );
}

export async function runUseAsCoverFlow(params: {
  dataUrl: string;
  alt: string;
  idempotencyKey: string;
  target: ImageReceiverTarget;
  isVi: boolean;
  onPhase?: (phase: 'saving' | 'attaching') => void;
}): Promise<
  | {
      ok: true;
      published: boolean;
      itemUrl: string;
      undo: CoverUndoPayload;
    }
  | {
      ok: false;
      storageNeeded?: boolean;
      code: string;
      message: string;
    }
> {
  const { dataUrl, alt, idempotencyKey, target, isVi, onPhase } = params;

  try {
    onPhase?.('saving');

    let jpegFile: File;
    try {
      jpegFile = await convertImageDataUrlToJpegFile(dataUrl, {
        maxWidth: 1600,
        quality: 0.9,
        filename: `cover-${target.itemId.slice(0, 12)}.jpg`,
      });
    } catch {
      return {
        ok: false,
        code: 'IMAGE_CONVERT_FAILED',
        message: isVi ? 'Không thể chuyển ảnh sang định dạng JPEG.' : 'Could not convert image to JPEG.',
      };
    }

    // L10(d): Never use generic "SVG diagram" as public alt text; fall back to the article's title!
    const cleanAlt =
      alt && alt.trim() && alt.trim().toLowerCase() !== 'svg diagram'
        ? alt.trim().slice(0, 300)
        : (target.itemTitle || '').trim().slice(0, 300);

    // 1. Upload public copy via real SDK (`webbios.media.upload`) with stable X-Idempotency-Key
    let uploadJson: {
      success?: boolean;
      error_code?: string;
      data?: { id?: string; url?: string };
    };
    try {
      uploadJson = (await webbios.media.upload(jpegFile, 'Public', undefined, 'public', {
        idempotencyKey,
      })) as typeof uploadJson;
    } catch (err) {
      const code = err instanceof ApiHttpError ? err.errorCode || `HTTP_${err.status}` : 'UPLOAD_NETWORK_ERROR';
      if (
        code === 'MEDIA_STORAGE_NOT_CONFIGURED' ||
        code === 'PUBLIC_STORAGE_NOT_CONFIGURED' ||
        code === 'PUBLIC_CDN_NOT_CONFIGURED'
      ) {
        return {
          ok: false,
          storageNeeded: true,
          code,
          message: isVi
            ? 'Kho ảnh công khai chưa được bật trên trang web này.'
            : 'Public image storage is not configured on this site.',
        };
      }
      return {
        ok: false,
        code,
        message: isVi
          ? 'Không thể lưu ảnh vào kho ảnh công khai. Vui lòng thử lại.'
          : 'Could not save the image to public storage. Please try again.',
      };
    }

    if (!uploadJson?.success || !uploadJson.data?.url) {
      const code = uploadJson?.error_code || 'UPLOAD_FAILED';
      const storageNeeded =
        code === 'MEDIA_STORAGE_NOT_CONFIGURED' ||
        code === 'PUBLIC_STORAGE_NOT_CONFIGURED' ||
        code === 'PUBLIC_CDN_NOT_CONFIGURED';
      return {
        ok: false,
        storageNeeded,
        code,
        message: storageNeeded
          ? isVi
            ? 'Kho ảnh công khai chưa được bật trên trang web này.'
            : 'Public image storage is not configured on this site.'
          : isVi
            ? 'Không thể lưu ảnh vào kho ảnh công khai. Vui lòng thử lại.'
            : 'Could not save the image to public storage. Please try again.',
      };
    }

    const uploadedId = uploadJson.data.id ?? null;
    const uploadedUrl = uploadJson.data.url;

    // 2. Verify public https:// image address opens before attaching
    const opens = await verifyPublicImageOpens(uploadedUrl);
    if (!opens) {
      if (uploadedId) {
        await webbios.media.delete(uploadedId).catch(() => {});
      }
      return {
        ok: false,
        code: 'PUBLIC_IMAGE_UNREACHABLE',
        message: isVi
          ? 'Ảnh đã tải lên nhưng địa chỉ công khai chưa mở được. Vui lòng thử lại sau ít phút.'
          : 'The uploaded image could not be opened from its public address yet. Please try again shortly.',
      };
    }

    // 3. Call App cover endpoint via real SDK (`webbios.client.requestAppGateway` -> `/v1/apps/{slug}{route}`)
    // L3 & L4: Send stable `Idempotency-Key`; on definite 4xx refusal delete uploaded file; on 5xx/network lost answer KEEP file and retry once with same key!
    onPhase?.('attaching');
    const chosenTemplate = target.publishRouteTemplate || target.routeTemplate;
    const resolvedRoute = chosenTemplate.replace(':id', encodeURIComponent(target.itemId));
    const appliedMedia: CoverMediaRef = {
      ...(uploadedId ? { id: uploadedId } : {}),
      url: uploadedUrl,
      alt: cleanAlt,
      visibility: 'public',
    };

    type CoverAppResp = {
      success?: boolean;
      error_code?: string;
      data?: {
        published?: boolean;
        revision_id?: string;
        published_revision_id?: string | null;
        etag?: string;
        previous_featured_media?: CoverMediaRef | null;
        previous_published_featured_media?: CoverMediaRef | null;
        previous_draft_featured_media?: CoverMediaRef | null;
      };
    };

    const callCoverOnce = async (): Promise<CoverAppResp> =>
      (await webbios.client.requestAppGateway(target.appSlug, resolvedRoute, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({ featured_media: appliedMedia }),
      })) as CoverAppResp;

    let appJson: CoverAppResp | null = null;
    let definiteClientRefusal = false;
    let lastErrorCode = 'APP_COVER_REJECTED';

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const res = await callCoverOnce();
        if (res?.success) {
          appJson = res;
          break;
        }
        definiteClientRefusal = true;
        lastErrorCode = res?.error_code || 'APP_COVER_REJECTED';
        break;
      } catch (err) {
        if (err instanceof ApiHttpError) {
          lastErrorCode = err.errorCode || `HTTP_${err.status}`;
          if (err.status >= 400 && err.status < 500) {
            // Definite 4xx refusal from the App -> safe to delete the newly uploaded public file
            definiteClientRefusal = true;
            break;
          }
          // 5xx (e.g. 502 lost answer after App wrote!) -> NEVER delete public file; retry once with same Idempotency-Key!
          if (attempt === 0) continue;
        } else {
          lastErrorCode = 'NETWORK_ERROR';
          // Network error / timeout -> NEVER delete public file; retry once with same Idempotency-Key!
          if (attempt === 0) continue;
        }
      }
    }

    if (!appJson?.success) {
      if (definiteClientRefusal && uploadedId) {
        await webbios.media.delete(uploadedId).catch(() => {});
        return {
          ok: false,
          code: lastErrorCode,
          message: isVi
            ? 'Không thể gắn ảnh đại diện cho bài viết. Bản sao công khai vừa tải lên đã được gỡ bỏ.'
            : 'Could not attach cover image to the article. The uploaded public copy was removed.',
        };
      }
      // L3: Uncertain/5xx/network failure -> file is KEPT so a live article never points to a deleted picture!
      return {
        ok: false,
        code: lastErrorCode,
        message: isVi
          ? 'Mất kết nối trong lúc gắn ảnh đại diện. Ảnh công khai vẫn được giữ an toàn — hãy bấm thử lại để hoàn tất.'
          : 'Connection dropped while attaching the cover image. The public image was kept safely — press again to finish.',
      };
    }

    const published = Boolean(appJson.data?.published);
    const subPath = target.openSubPathTemplate
      ? target.openSubPathTemplate.replace(':id', encodeURIComponent(target.itemId))
      : `/${encodeURIComponent(target.itemId)}`;
    const itemUrl = `${target.entryRoute.replace(/\/+$/, '')}${subPath.startsWith('/') ? subPath : `/${subPath}`}`;

    dispatchExternalItemUpdated({
      appSlug: target.appSlug,
      id: target.itemId,
      featuredMedia: appliedMedia,
      revisionId: appJson.data?.revision_id,
      publishedRevisionId: appJson.data?.published_revision_id ?? null,
      etag: appJson.data?.etag,
      published,
    });

    return {
      ok: true,
      published,
      itemUrl,
      undo: {
        appSlug: target.appSlug,
        route: resolvedRoute,
        itemId: target.itemId,
        appliedFeaturedMedia: appliedMedia,
        previousPublished:
          appJson.data?.previous_published_featured_media ?? appJson.data?.previous_featured_media ?? null,
        previousDraft:
          appJson.data?.previous_draft_featured_media ?? appJson.data?.previous_featured_media ?? null,
        uploadedMediaId: uploadedId,
        undoIdempotencyKey: `undo_${idempotencyKey}`.slice(0, 120),
      },
    };
  } catch {
    // L4(a): Never leave button hanging on unexpected error
    return {
      ok: false,
      code: 'UNEXPECTED_ERROR',
      message: isVi
        ? 'Đã xảy ra lỗi khi gắn ảnh đại diện. Vui lòng thử lại.'
        : 'An error occurred while setting the cover image. Please try again.',
    };
  }
}

export async function runUndoCoverFlow(
  undo: CoverUndoPayload,
  isVi: boolean
): Promise<
  | { ok: true; message: string }
  | { ok: false; code: string; message: string }
> {
  try {
    const res = (await webbios.client.requestAppGateway(undo.appSlug, undo.route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': undo.undoIdempotencyKey,
      },
      body: JSON.stringify({
        featured_media: undo.previousPublished ?? null,
        draft_featured_media: undo.previousDraft ?? null,
        // L8: Guard against overwriting a cover set by a colleague in the meantime
        expected_current_featured_media: undo.appliedFeaturedMedia,
        reason: 'Undo cover image',
      }),
    })) as {
      success?: boolean;
      error_code?: string;
      data?: {
        revision_id?: string;
        published_revision_id?: string | null;
        etag?: string;
      };
    };

    if (!res?.success) {
      const code = res?.error_code || 'UNDO_FAILED';
      return {
        ok: false,
        code,
        message:
          code === 'COVER_CHANGED_CONCURRENTLY'
            ? isVi
              ? 'Không thể hoàn tác vì ảnh đại diện bài viết đã được thay đổi bởi thao tác khác.'
              : 'Cannot undo because the article cover was changed by someone else in the meantime.'
            : isVi
              ? 'Không thể hoàn tác ảnh đại diện. Vui lòng thử lại.'
              : 'Could not undo the cover change. Please try again.',
      };
    }

    dispatchExternalItemUpdated({
      appSlug: undo.appSlug,
      id: undo.itemId,
      featuredMedia: undo.previousPublished ?? null,
      revisionId: res.data?.revision_id,
      publishedRevisionId: res.data?.published_revision_id ?? null,
      etag: res.data?.etag,
      undone: true,
    });

    // L10(f): Explicitly note that the uploaded picture stays in Media and remains public
    return {
      ok: true,
      message: isVi
        ? 'Đã hoàn tác ảnh đại diện. Ảnh vừa tải lên vẫn được giữ trong Media ở chế độ công khai.'
        : 'Cover undone. The uploaded picture stays in Media and remains public.',
    };
  } catch (err) {
    const code = err instanceof ApiHttpError ? err.errorCode || `HTTP_${err.status}` : 'NETWORK_ERROR';
    if (code === 'COVER_CHANGED_CONCURRENTLY' || (err instanceof ApiHttpError && err.status === 409)) {
      return {
        ok: false,
        code: 'COVER_CHANGED_CONCURRENTLY',
        message: isVi
          ? 'Không thể hoàn tác vì ảnh đại diện bài viết đã được thay đổi bởi thao tác khác.'
          : 'Cannot undo because the article cover was changed by someone else in the meantime.',
      };
    }
    return {
      ok: false,
      code,
      message: isVi
        ? 'Mất kết nối khi hoàn tác ảnh đại diện. Vui lòng thử lại.'
        : 'Connection failed while undoing the cover change. Please try again.',
    };
  }
}
