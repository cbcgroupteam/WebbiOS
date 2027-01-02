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

export interface CoverUndoPayload {
  appSlug: string;
  route: string;
  itemId: string;
  previousPublished: { url: string; alt?: string } | null;
  previousDraft: { url: string; alt?: string } | null;
  uploadedMediaId: string | null;
}

export type TurnOnStorageResult =
  | { ok: true; action: 'redirected'; url: string }
  | { ok: true; action: 'executor_upgrade_required'; updatesPath: string }
  | { ok: false; code: string; message: string };

/**
 * Part 1.1: Launches the guided "Turn on image storage" flow on WebbiPlatform,
 * or leads an older Executor to its update first.
 */
function getAuthHeaders(): Record<string, string> {
  const token = (webbios.client as { getToken?: () => string | null }).getToken?.() ?? null;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function resolveApiUrl(path: string): string {
  const base = ((webbios.client as { getBaseUrl?: () => string }).getBaseUrl?.() ?? '').replace(/\/+$/, '');
  return `${base}${path}`;
}

export async function launchTurnOnImageStorageFlow(
  isVi: boolean
): Promise<TurnOnStorageResult> {
  try {
    const statusRes = await fetch(resolveApiUrl('/v1/admin/updates/status'), {
      headers: getAuthHeaders(),
    });
    const statusJson = (await statusRes.json().catch(() => ({}))) as {
      data?: {
        instanceId?: string | null;
        platformControlPlaneUrl?: string | null;
        executorCapabilities?: string[];
        executorVersion?: string | null;
      };
    };
    const instanceId = statusJson.data?.instanceId?.trim() || '';
    const platformOrigin = (statusJson.data?.platformControlPlaneUrl || 'https://api.webbios.dev')
      .trim()
      .replace(/\/+$/, '');
    const caps = statusJson.data?.executorCapabilities;
    if (Array.isArray(caps) && !caps.includes('r2_image_storage')) {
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

export async function runUseAsCoverFlow(params: {
  dataUrl: string;
  alt: string;
  idempotencySeed: string;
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
  const { dataUrl, alt, idempotencySeed, target, isVi, onPhase } = params;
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

  // 1. Upload public copy with X-Idempotency-Key
  const fd = new FormData();
  fd.append('file', jpegFile);
  fd.append('folder', 'Public');
  fd.append('visibility', 'public');
  const idemKey = `cover_${idempotencySeed.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 48)}_${target.itemId.slice(0, 32)}`;

  const uploadRes = await fetch(resolveApiUrl('/v1/admin/media/upload'), {
    method: 'POST',
    headers: {
      ...getAuthHeaders(),
      'X-Idempotency-Key': idemKey,
    },
    body: fd,
  });
  const uploadJson = (await uploadRes.json().catch(() => ({}))) as {
    success?: boolean;
    error_code?: string;
    data?: { id?: string; url?: string };
  };
  if (!uploadRes.ok || !uploadJson.success || !uploadJson.data?.url) {
    const code = uploadJson.error_code || 'UPLOAD_FAILED';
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

  const uploadedId = uploadJson.data.id ?? null;
  const uploadedUrl = uploadJson.data.url;

  // 2. Verify public https:// image address opens before attaching
  const opens = await verifyPublicImageOpens(uploadedUrl);
  if (!opens) {
    if (uploadedId) {
      await fetch(resolveApiUrl(`/v1/admin/media/${encodeURIComponent(uploadedId)}`), {
        method: 'DELETE',
        headers: getAuthHeaders(),
      }).catch(() => {});
    }
    return {
      ok: false,
      code: 'PUBLIC_IMAGE_UNREACHABLE',
      message: isVi
        ? 'Ảnh đã tải lên nhưng địa chỉ công khai chưa mở được. Vui lòng thử lại sau ít phút.'
        : 'The uploaded image could not be opened from its public address yet. Please try again shortly.',
    };
  }

  // 3. Call App cover endpoint (K1: use publishRouteTemplate when available, else draft routeTemplate)
  onPhase?.('attaching');
  const chosenTemplate = target.publishRouteTemplate || target.routeTemplate;
  const resolvedRoute = chosenTemplate.replace(':id', encodeURIComponent(target.itemId));
  const gwUrl = `/v1/gateway/${encodeURIComponent(target.appSlug)}${resolvedRoute.startsWith('/') ? resolvedRoute : `/${resolvedRoute}`}`;

  const appRes = await fetch(resolveApiUrl(gwUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...getAuthHeaders(),
    },
    body: JSON.stringify({
      featured_media: { url: uploadedUrl, alt: alt.slice(0, 300) },
    }),
  });
  const appJson = (await appRes.json().catch(() => ({}))) as {
    success?: boolean;
    error_code?: string;
    data?: {
      published?: boolean;
      previous_featured_media?: { url: string; alt?: string } | null;
      previous_published_featured_media?: { url: string; alt?: string } | null;
      previous_draft_featured_media?: { url: string; alt?: string } | null;
    };
  };

  if (!appRes.ok || !appJson.success) {
    // Part 1.2: Remove newly uploaded public file when App refuses!
    if (uploadedId) {
      await fetch(resolveApiUrl(`/v1/admin/media/${encodeURIComponent(uploadedId)}`), {
        method: 'DELETE',
        headers: getAuthHeaders(),
      }).catch(() => {});
    }
    return {
      ok: false,
      code: appJson.error_code || 'APP_COVER_REJECTED',
      message: isVi
        ? 'Không thể gắn ảnh bìa cho bài viết. Bản sao công khai đã được gỡ bỏ.'
        : 'Could not attach cover image to the article. The uploaded public copy was removed.',
    };
  }

  const published = Boolean(appJson.data?.published);
  const subPath = target.openSubPathTemplate
    ? target.openSubPathTemplate.replace(':id', encodeURIComponent(target.itemId))
    : `/${encodeURIComponent(target.itemId)}`;
  const itemUrl = `${target.entryRoute.replace(/\/+$/, '')}${subPath.startsWith('/') ? subPath : `/${subPath}`}`;

  // Notify any open editor in the same tab to refresh
  window.dispatchEvent(
    new CustomEvent('webbios:app-item-updated', {
      detail: {
        appSlug: target.appSlug,
        itemId: target.itemId,
        featured_media: { url: uploadedUrl, alt: alt.slice(0, 300) },
        published,
      },
    })
  );

  return {
    ok: true,
    published,
    itemUrl,
    undo: {
      appSlug: target.appSlug,
      route: resolvedRoute,
      itemId: target.itemId,
      previousPublished:
        appJson.data?.previous_published_featured_media ?? appJson.data?.previous_featured_media ?? null,
      previousDraft:
        appJson.data?.previous_draft_featured_media ?? appJson.data?.previous_featured_media ?? null,
      uploadedMediaId: uploadedId,
    },
  };
}

export async function runUndoCoverFlow(undo: CoverUndoPayload): Promise<boolean> {
  const gwUrl = `/v1/gateway/${encodeURIComponent(undo.appSlug)}${undo.route.startsWith('/') ? undo.route : `/${undo.route}`}`;
  const res = await fetch(resolveApiUrl(gwUrl), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...getAuthHeaders(),
    },
    body: JSON.stringify({
      featured_media: undo.previousPublished ?? null,
      draft_featured_media: undo.previousDraft ?? null,
    }),
  });
  if (!res.ok) return false;
  window.dispatchEvent(
    new CustomEvent('webbios:app-item-updated', {
      detail: {
        appSlug: undo.appSlug,
        itemId: undo.itemId,
        featured_media: undo.previousPublished ?? null,
        undone: true,
      },
    })
  );
  return true;
}
