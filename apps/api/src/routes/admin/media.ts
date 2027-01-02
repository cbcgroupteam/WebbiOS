import { Hono } from 'hono'
import { getDb } from '../../db'
import { wbMedia, wbSettings, wbStats } from '@webbios/db/src/schema'
import { eq, desc, like, and, asc, sql, inArray, ne, isNull, gte, lte } from 'drizzle-orm'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'
import { createBodyLimitMiddleware } from '../../middlewares/body-limit'
import { logAuditAction } from '../../utils/auditLogger'
import { ulid } from 'ulid'

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024 // 10 MB
export const MAX_UPLOAD_MULTIPART_BYTES = MAX_UPLOAD_BYTES + 128 * 1024 // 10 MB + 128 KiB multipart overhead
export const MAX_BULK_DELETE_IDS = 100
export const MAX_BULK_DELETE_BODY_BYTES = 16 * 1024 // 16 KiB
export const MAX_MEDIA_JSON_BODY_BYTES = 16 * 1024 // 16 KiB
export const MAX_MEDIA_PAGE_LIMIT = 100
export const MAX_MEDIA_SEARCH_LENGTH = 200
export const MAX_MEDIA_FILENAME_LENGTH = 255
export const MAX_MEDIA_ALT_LENGTH = 500
export const MAX_MEDIA_FOLDER_NAME_LENGTH = 100
export const MEDIA_DELETE_CONCURRENCY = 5

export type MediaVisibility = 'private' | 'public'

const VALID_VISIBILITIES = new Set<string>(['private', 'public'])
const MEDIA_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/
const HTML_OR_SVG_PREFIX_RE = /^\s*(?:<!doctype\s+html|<html\b|<svg\b|<script\b|<\?xml\b)/i

export const ALLOWED_UPLOAD_MIME_TYPES = new Set([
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
])

const SAFE_INLINE_MEDIA_TYPES = new Set([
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
])

const MIME_TO_EXTENSIONS: Record<string, string[]> = {
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/webp': ['webp'],
  'image/gif': ['gif'],
  'image/avif': ['avif'],
  'application/pdf': ['pdf'],
  'text/plain': ['txt'],
  'text/csv': ['csv'],
  'video/mp4': ['mp4'],
  'video/webm': ['webm'],
  'audio/mpeg': ['mp3'],
  'audio/ogg': ['ogg'],
  'audio/wav': ['wav'],
}

export const RESERVED_R2_FOLDERS = new Set([
  'webbios-apps',
  'webbios-themes',
  'private',
  'backups',
  'system',
  'folders',
  'internal',
])

export function sanitizeMediaFolder(rawFolder: unknown): string | null {
  const folder = typeof rawFolder === 'string' && rawFolder.trim() ? rawFolder.trim() : 'Uploads'
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(folder)) {
    return null
  }
  if (RESERVED_R2_FOLDERS.has(folder.toLowerCase())) {
    return null
  }
  return folder
}

export function validateMediaUpload(file: { name?: string; type?: string; size?: number }): {
  ok: true
  extension: string
  mimeType: string
} | {
  ok: false
  status: 400 | 413 | 415
  error: string
} {
  if (!file || typeof file.name !== 'string' || !file.name.trim()) {
    return { ok: false, status: 400, error: 'Invalid file' }
  }

  const size = typeof file.size === 'number' ? file.size : 0
  if (size <= 0) {
    return { ok: false, status: 400, error: 'Empty file is not allowed' }
  }
  if (size > MAX_UPLOAD_BYTES) {
    return { ok: false, status: 413, error: `File size exceeds maximum limit of ${MAX_UPLOAD_BYTES} bytes` }
  }

  const mimeType = (file.type || '').toLowerCase().trim()
  if (!ALLOWED_UPLOAD_MIME_TYPES.has(mimeType)) {
    return { ok: false, status: 415, error: 'Unsupported or disallowed media type' }
  }

  const nameParts = file.name.trim().split('.')
  const ext = nameParts.length > 1 ? nameParts[nameParts.length - 1].toLowerCase() : ''
  const allowedExts = MIME_TO_EXTENSIONS[mimeType] || []
  if (!ext || !/^[a-z0-9]{1,10}$/.test(ext) || !allowedExts.includes(ext)) {
    return { ok: false, status: 415, error: 'File extension does not match allowed media type' }
  }

  return { ok: true, extension: ext, mimeType }
}

/**
 * Magic-byte signature verification for PNG, JPEG, WEBP, GIF, and PDF, plus active-document
 * spoof protection (HTML/SVG/XML/script prefixes) on all binary media types while preserving
 * compatibility for existing allowlisted text/csv/avif/mp4/webm/audio formats.
 */
export function verifyFileMagicBytes(
  mimeType: string,
  bytes: Uint8Array
): { ok: true } | { ok: false; error: string } {
  const normalized = mimeType.toLowerCase().trim()
  if (!bytes || bytes.byteLength === 0) {
    return { ok: false, error: 'Empty file payload is not allowed' }
  }

  // Always block HTML/SVG/XML/script spoofing on non-plain-text formats (including UTF-8 BOM-prefixed payloads)
  if (normalized !== 'text/plain' && normalized !== 'text/csv') {
    const startOffset =
      bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0
    const slice = bytes.subarray(startOffset, Math.min(bytes.byteLength, startOffset + 128))
    let headText = ''
    for (let i = 0; i < slice.length; i++) {
      headText += String.fromCharCode(slice[i])
    }
    if (HTML_OR_SVG_PREFIX_RE.test(headText)) {
      return { ok: false, error: 'Active HTML/SVG/XML content disguised as media is forbidden' }
    }
  }

  switch (normalized) {
    case 'image/png': {
      // 89 50 4E 47 0D 0A 1A 0A
      if (
        bytes.byteLength < 8 ||
        bytes[0] !== 0x89 ||
        bytes[1] !== 0x50 ||
        bytes[2] !== 0x4e ||
        bytes[3] !== 0x47 ||
        bytes[4] !== 0x0d ||
        bytes[5] !== 0x0a ||
        bytes[6] !== 0x1a ||
        bytes[7] !== 0x0a
      ) {
        return { ok: false, error: 'File content does not match PNG magic bytes' }
      }
      return { ok: true }
    }
    case 'image/jpeg': {
      // FF D8 FF
      if (bytes.byteLength < 3 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) {
        return { ok: false, error: 'File content does not match JPEG magic bytes' }
      }
      return { ok: true }
    }
    case 'image/webp': {
      // RIFF....WEBP
      if (
        bytes.byteLength < 12 ||
        bytes[0] !== 0x52 ||
        bytes[1] !== 0x49 ||
        bytes[2] !== 0x46 ||
        bytes[3] !== 0x46 ||
        bytes[8] !== 0x57 ||
        bytes[9] !== 0x45 ||
        bytes[10] !== 0x42 ||
        bytes[11] !== 0x50
      ) {
        return { ok: false, error: 'File content does not match WEBP magic bytes' }
      }
      return { ok: true }
    }
    case 'image/gif': {
      // GIF87a or GIF89a
      if (
        bytes.byteLength < 6 ||
        bytes[0] !== 0x47 ||
        bytes[1] !== 0x49 ||
        bytes[2] !== 0x46 ||
        bytes[3] !== 0x38 ||
        (bytes[4] !== 0x37 && bytes[4] !== 0x39) ||
        bytes[5] !== 0x61
      ) {
        return { ok: false, error: 'File content does not match GIF magic bytes' }
      }
      return { ok: true }
    }
    case 'application/pdf': {
      // %PDF-
      if (
        bytes.byteLength < 5 ||
        bytes[0] !== 0x25 ||
        bytes[1] !== 0x50 ||
        bytes[2] !== 0x44 ||
        bytes[3] !== 0x46 ||
        bytes[4] !== 0x2d
      ) {
        return { ok: false, error: 'File content does not match PDF magic bytes' }
      }
      return { ok: true }
    }
    default: {
      // Preserve compatibility for remaining allowlisted formats (avif, mp4, webm, mp3, ogg, wav, txt, csv)
      if (!ALLOWED_UPLOAD_MIME_TYPES.has(normalized)) {
        return { ok: false, error: 'Unsupported media type' }
      }
      return { ok: true }
    }
  }
}

export function parseStrictMediaVisibility(
  raw: unknown,
  defaultValue?: MediaVisibility
): { ok: true; visibility: MediaVisibility } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    if (defaultValue) {
      return { ok: true, visibility: defaultValue }
    }
    return { ok: false, error: 'Visibility must be explicitly "private" or "public"' }
  }
  if (typeof raw !== 'string' || !VALID_VISIBILITIES.has(raw)) {
    return { ok: false, error: 'Visibility must be strictly "private" or "public"' }
  }
  return { ok: true, visibility: raw as MediaVisibility }
}

function validateBoundedText(
  raw: unknown,
  label: string,
  minLen: number,
  maxLen: number
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: `${label} must be a string` }
  }
  const trimmed = raw.trim()
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    return { ok: false, error: `${label} length must be between ${minLen} and ${maxLen} characters` }
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    return { ok: false, error: `${label} contains forbidden control characters` }
  }
  return { ok: true, value: trimmed }
}

async function runWithBoundedConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  const safeLimit = Math.max(1, Math.min(limit, items.length || 1))
  let nextIdx = 0

  const runners = Array.from({ length: safeLimit }, async () => {
    while (true) {
      const current = nextIdx
      nextIdx += 1
      if (current >= items.length) {
        return
      }
      results[current] = await worker(items[current])
    }
  })

  await Promise.all(runners)
  return results
}

export type UploadCleanupOutcome = 'retained_for_reconciliation'

export interface UploadReconciliationMetadata {
  cleanup_outcome: UploadCleanupOutcome
  reconciliation_required: true
  reconciliation: {
    mediaId: string
    objectEtag: string | null
  }
}

/**
 * Pure metadata helper to inspect whether an R2 head object matches the ownership tags
 * written by a specific upload attempt.
 * NOTE (F-R12-02A): This helper is for inspection/reconciliation only and does NOT authorize
 * unconditional `R2Bucket.delete(key)` during upload failure handling, because Cloudflare
 * Workers `R2Bucket.delete` does not support CAS (`onlyIf`) and HEAD+DELETE has a TOCTOU window.
 */
export function doesR2ObjectMatchUploadOwnership(
  currentHead: Pick<R2Object, 'etag' | 'version' | 'customMetadata'> | null | undefined,
  createdObject: Pick<R2Object, 'etag' | 'version'>,
  expectedUploadId: string,
  expectedUploadToken: string
): boolean {
  if (!currentHead) return false
  if (typeof createdObject.etag !== 'string' || !createdObject.etag) return false
  if (typeof currentHead.etag !== 'string' || currentHead.etag !== createdObject.etag) return false
  if (createdObject.version && currentHead.version !== createdObject.version) return false
  if (currentHead.customMetadata?.uploadId !== expectedUploadId) return false
  if (currentHead.customMetadata?.uploadToken !== expectedUploadToken) return false
  return true
}

/**
 * F-R12-02A Safe Cleanup Policy (data-preservation first):
 * Cloudflare Workers `R2Bucket.delete(keys: string | string[])` does not expose CAS/conditional
 * delete, and neither a D1 probe nor an R2 HEAD check eliminates the TOCTOU window before an
 * unconditional delete. When R2 conditional create succeeds but D1 metadata persistence fails
 * (or commit outcome is uncertain), NEVER call unconditional `STORAGE.delete(r2Key)` on upload
 * failure paths — retain the R2 object and return minimal, sanitized, non-secret/non-PII
 * reconciliation metadata for offline reconciliation.
 */
function buildRetainedUploadReconciliation(params: {
  mediaId: string
  createdObject?: Pick<R2Object, 'etag'> | null
}): UploadReconciliationMetadata {
  const rawEtag = params.createdObject?.etag
  const objectEtag = typeof rawEtag === 'string' && rawEtag.trim().length > 0 ? rawEtag : null
  return {
    cleanup_outcome: 'retained_for_reconciliation',
    reconciliation_required: true,
    reconciliation: {
      mediaId: params.mediaId,
      objectEtag,
    },
  }
}

type Bindings = {
  DB: D1Database
  JWT_SECRET: string
  STORAGE?: R2Bucket
  PUBLIC_STORAGE?: R2Bucket
  CORE_PUBLIC_CDN_URL?: string
}

function normalizeHttpsOrigin(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '')
  if (!trimmed || !trimmed.startsWith('https://')) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.hostname === 'cdn.webbios.dev') return null
    return parsed.origin
  } catch {
    return null
  }
}

async function readConfiguredPublicCdnUrl(env: Bindings, db: ReturnType<typeof getDb>): Promise<string | null> {
  // K16(a): Prefer signed CORE_PUBLIC_CDN_URL env binding as single source of truth
  const fromEnv = normalizeHttpsOrigin(env.CORE_PUBLIC_CDN_URL)
  if (fromEnv) return fromEnv
  try {
    const rows = await db
      .select({ value: wbSettings.value })
      .from(wbSettings)
      .where(eq(wbSettings.key, 'system.cdn_url'))
      .limit(1)
    const rawVal = rows[0]?.value
    const unwrapped =
      typeof rawVal === 'string' && rawVal.startsWith('"') && rawVal.endsWith('"')
        ? (JSON.parse(rawVal) as string)
        : rawVal
    return normalizeHttpsOrigin(typeof unwrapped === 'string' ? unwrapped : null)
  } catch {
    return null
  }
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  const buf = await crypto.subtle.digest('SHA-256', copy.buffer)
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

const PUBLIC_STORAGE_DISALLOWED_MIME_TYPES = new Set(['image/svg+xml', 'text/html', 'application/xhtml+xml'])
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_.:-]{8,128}$/

type MediaAuthUser = {
  sub: string
  role?: string
  authType?: 'jwt' | 'api_key'
  scopes?: string[]
}

type MediaVariables = {
  user?: MediaAuthUser
}

const mediaApp = new Hono<{ Bindings: Bindings; Variables: MediaVariables }>()

mediaApp.use('*', authMiddleware)

const uploadBodyLimit = createBodyLimitMiddleware({
  maxBytes: MAX_UPLOAD_MULTIPART_BYTES,
  mode: 'multipart',
})

const mediaJsonBodyLimit = createBodyLimitMiddleware({
  maxBytes: MAX_MEDIA_JSON_BODY_BYTES,
  mode: 'json',
  maxJsonDepth: 10,
})

const bulkDeleteBodyLimit = createBodyLimitMiddleware({
  maxBytes: MAX_BULK_DELETE_BODY_BYTES,
  mode: 'json',
  maxJsonDepth: 10,
})

// ──────────────────────────────────────────────
// GET /media — List media with clamped pagination, filters, sorting
// ──────────────────────────────────────────────
mediaApp.get('/', checkPermission('media:view'), async (c) => {
  try {
    const db = getDb(c.env.DB)
    const {
      search = '',
      page = '1',
      limit = '20',
      type = 'all',        // 'all' | 'file' | 'folder'
      sort = 'newest',     // 'newest' | 'oldest' | 'name_asc' | 'name_desc' | 'size_asc' | 'size_desc'
      time = 'all',        // 'all' | 'today' | '7days' | '30days' | 'this_year' | 'custom'
      startDate,
      endDate,
      folderId,            // optional: filter by parent folder
    } = c.req.query()

    if (search.length > MAX_MEDIA_SEARCH_LENGTH) {
      return c.json(
        {
          success: false,
          error_code: 'SEARCH_TOO_LONG',
          error: `Search query exceeds maximum length of ${MAX_MEDIA_SEARCH_LENGTH} characters`,
        },
        400
      )
    }

    if (folderId !== undefined && folderId !== '' && !MEDIA_ID_RE.test(folderId)) {
      return c.json({ success: false, error_code: 'INVALID_FOLDER_ID', error: 'Invalid folderId parameter' }, 400)
    }

    const parsedPage = Number.parseInt(page, 10)
    const parsedLimit = Number.parseInt(limit, 10)
    const pageNum = Number.isFinite(parsedPage) && parsedPage >= 1 ? Math.min(parsedPage, 10_000) : 1
    const limitNum =
      Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(parsedLimit, MAX_MEDIA_PAGE_LIMIT) : 20
    const offset = (pageNum - 1) * limitNum

    // Build WHERE conditions
    const conditions: any[] = []

    if (search) {
      conditions.push(like(wbMedia.filename, `%${search}%`))
    } else {
      if (folderId) {
        conditions.push(eq(wbMedia.parentId, folderId))
      } else {
        conditions.push(isNull(wbMedia.parentId))
      }
    }

    if (type === 'folder') {
      conditions.push(eq(wbMedia.mimeType, 'folder'))
    } else if (type === 'file') {
      conditions.push(ne(wbMedia.mimeType, 'folder'))
    }

    if (time !== 'all') {
      const now = new Date()
      const toSqliteDate = (d: Date) => d.toISOString().replace('T', ' ').substring(0, 19)

      if (time === 'today') {
        now.setHours(0, 0, 0, 0)
        conditions.push(gte(wbMedia.createdAt, toSqliteDate(now)))
      } else if (time === '7days') {
        now.setDate(now.getDate() - 7)
        conditions.push(gte(wbMedia.createdAt, toSqliteDate(now)))
      } else if (time === '30days') {
        now.setDate(now.getDate() - 30)
        conditions.push(gte(wbMedia.createdAt, toSqliteDate(now)))
      } else if (time === 'this_year') {
        now.setMonth(0, 1)
        now.setHours(0, 0, 0, 0)
        conditions.push(gte(wbMedia.createdAt, toSqliteDate(now)))
      } else if (time === 'custom') {
        if (!startDate || !endDate) {
          return c.json({ success: false, error_code: 'INVALID_DATE_RANGE', error: 'startDate and endDate are required for custom range' }, 400)
        }
        const startMs = Date.parse(startDate)
        const endMs = Date.parse(endDate)
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
          return c.json({ success: false, error_code: 'INVALID_DATE_RANGE', error: 'Invalid startDate or endDate value' }, 400)
        }
        conditions.push(gte(wbMedia.createdAt, toSqliteDate(new Date(startMs))))
        const endD = new Date(endMs)
        endD.setHours(23, 59, 59, 999)
        conditions.push(lte(wbMedia.createdAt, toSqliteDate(endD)))
      }
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined

    let orderBy: any
    switch (sort) {
      case 'oldest':
        orderBy = asc(wbMedia.createdAt)
        break
      case 'name_asc':
        orderBy = asc(wbMedia.filename)
        break
      case 'name_desc':
        orderBy = desc(wbMedia.filename)
        break
      case 'size_asc':
        orderBy = asc(wbMedia.size)
        break
      case 'size_desc':
        orderBy = desc(wbMedia.size)
        break
      case 'newest':
      default:
        orderBy = desc(wbMedia.createdAt)
        break
    }

    let total = 0
    if (search || type !== 'all' || time !== 'all') {
      const countResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(wbMedia)
        .where(whereClause)
      total = countResult[0]?.count || 0
    } else {
      if (!folderId) {
        const stats = await db
          .select()
          .from(wbStats)
          .where(and(eq(wbStats.appSlug, 'media'), eq(wbStats.entity, 'root')))
        let totalFiles = 0
        let totalFolders = 0
        stats.forEach((s) => {
          if (s.metric === 'total_files') totalFiles = s.value || 0
          if (s.metric === 'total_folders') totalFolders = s.value || 0
        })
        total = totalFiles + totalFolders
      } else {
        const folder = await db
          .select({ fileCount: wbMedia.fileCount, folderCount: wbMedia.folderCount })
          .from(wbMedia)
          .where(eq(wbMedia.id, folderId))
          .limit(1)
        if (folder.length > 0) {
          total = (folder[0].fileCount || 0) + (folder[0].folderCount || 0)
        }
      }
    }

    let query = db.select().from(wbMedia)
    if (whereClause) {
      query = query.where(whereClause) as any
    }
    const items = await query.orderBy(orderBy).limit(limitNum).offset(offset)
    const publicCdnUrl = await readConfiguredPublicCdnUrl(c.env, db)

    return c.json({
      success: true,
      storageConfigured: Boolean(c.env.STORAGE),
      publicStorageConfigured: Boolean(c.env.PUBLIC_STORAGE),
      publicCdnUrl,
      data: items,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    })
  } catch {
    return c.json({ success: false, error_code: 'MEDIA_LIST_FAILED', error: 'Failed to list media items' }, 500)
  }
})

// ──────────────────────────────────────────────
// POST /media/public-storage-probe — K8: Core writes, fetches via https://{cdn}/..., and deletes a probe file
// ──────────────────────────────────────────────
mediaApp.post('/public-storage-probe', checkPermission('settings:edit'), async (c) => {
  const db = getDb(c.env.DB)
  const publicCdnUrl = await readConfiguredPublicCdnUrl(c.env, db)
  // L10(c): If private STORAGE is bound but PUBLIC_STORAGE / CDN URL is off (e.g. free_domain), report privateOnly cleanly
  if (c.env.STORAGE && (!c.env.PUBLIC_STORAGE || !publicCdnUrl)) {
    return c.json({
      success: true,
      data: {
        ready: true,
        privateOnly: true,
        publicCdnUrl: null,
        httpStatus: 200,
      },
    })
  }
  if (!c.env.PUBLIC_STORAGE || typeof c.env.PUBLIC_STORAGE.put !== 'function') {
    return c.json(
      {
        success: false,
        error_code: 'PUBLIC_STORAGE_NOT_CONFIGURED',
        error: 'Public image storage binding is not configured on Core.',
      },
      503
    )
  }
  if (!publicCdnUrl) {
    return c.json(
      {
        success: false,
        error_code: 'PUBLIC_CDN_NOT_CONFIGURED',
        error: 'Public image CDN address is not configured on Core.',
      },
      503
    )
  }

  const probeKey = `pub/__wb_probe_${ulid().toLowerCase()}.txt`
  const probeBody = `webbios-public-probe-${ulid()}`
  try {
    await c.env.PUBLIC_STORAGE.put(probeKey, probeBody, {
      httpMetadata: { contentType: 'text/plain; charset=utf-8', cacheControl: 'no-store' },
    })
    let httpStatus = 0
    let ready = false
    try {
      const probeRes = await fetch(`${publicCdnUrl}/${probeKey}`, {
        method: 'GET',
        headers: { 'Cache-Control': 'no-cache' },
      })
      httpStatus = probeRes.status
      if (probeRes.ok) {
        const text = (await probeRes.text()).trim()
        ready = text === probeBody
      }
    } catch {
      ready = false
    }
    return c.json({
      success: true,
      data: {
        ready,
        publicCdnUrl,
        httpStatus,
      },
    })
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'PUBLIC_STORAGE_PROBE_FAILED',
        error: 'Failed to write probe object to PUBLIC_STORAGE.',
      },
      502
    )
  } finally {
    try {
      await c.env.PUBLIC_STORAGE.delete(probeKey)
    } catch {
      // Best-effort cleanup of probe object
    }
  }
})

// ──────────────────────────────────────────────
// GET /media/:id/content — Authenticated private/public media read by metadata ID
// ──────────────────────────────────────────────
mediaApp.get('/:id/content', checkPermission('media:view'), async (c) => {
  const id = c.req.param('id') ?? ''
  if (!MEDIA_ID_RE.test(id)) {
    return c.json({ success: false, error_code: 'INVALID_MEDIA_ID', error: 'Invalid media ID' }, 400)
  }

  try {
    const db = getDb(c.env.DB)
    const rows = await db
      .select({
        id: wbMedia.id,
        filename: wbMedia.filename,
        r2Key: wbMedia.r2Key,
        mimeType: wbMedia.mimeType,
        visibility: wbMedia.visibility,
        storageBucket: wbMedia.storageBucket,
      })
      .from(wbMedia)
      .where(and(eq(wbMedia.id, id), ne(wbMedia.mimeType, 'folder')))
      .limit(1)

    if (rows.length === 0) {
      return c.json({ success: false, error_code: 'MEDIA_NOT_FOUND', error: 'Media not found' }, 404)
    }

    const media = rows[0]
    const targetBucket =
      media.storageBucket === 'PUBLIC_STORAGE' && c.env.PUBLIC_STORAGE ? c.env.PUBLIC_STORAGE : c.env.STORAGE
    if (!targetBucket) {
      return c.json(
        { success: false, error_code: 'MEDIA_STORAGE_NOT_CONFIGURED', error: 'Image storage is not configured on this instance.' },
        503
      )
    }
    const object = await targetBucket.get(media.r2Key)
    if (object === null) {
      return c.json({ success: false, error_code: 'MEDIA_OBJECT_NOT_FOUND', error: 'Media object not found in storage' }, 404)
    }

    const headers = new Headers()
    object.writeHttpMetadata(headers)
    headers.set('etag', object.httpEtag)
    headers.set('X-Content-Type-Options', 'nosniff')
    headers.set('Content-Security-Policy', "default-src 'none'; sandbox")
    headers.set('Cache-Control', 'private, no-store')
    headers.set('Pragma', 'no-cache')
    headers.set('Vary', 'Authorization')

    const effectiveMime = (media.mimeType || headers.get('content-type') || 'application/octet-stream').toLowerCase()
    if (!SAFE_INLINE_MEDIA_TYPES.has(effectiveMime)) {
      const safeName = (media.filename || media.id).replace(/["\r\n\\]/g, '_')
      headers.set('Content-Type', 'application/octet-stream')
      headers.set('Content-Disposition', `attachment; filename="${safeName}"`)
    } else {
      headers.set('Content-Type', effectiveMime)
    }

    return new Response(object.body, { headers })
  } catch {
    return c.json({ success: false, error_code: 'MEDIA_CONTENT_FAILED', error: 'Failed to retrieve media content' }, 500)
  }
})

// ──────────────────────────────────────────────
// POST /media/upload — Bounded multipart upload, magic bytes, default private, F-R11-01 cleanup
// ──────────────────────────────────────────────
mediaApp.post('/upload', checkPermission('media:upload'), uploadBodyLimit, async (c) => {
  try {
    const userPayload = c.get('user')
    if (!userPayload || typeof userPayload.sub !== 'string' || !userPayload.sub) {
      return c.json({ success: false, error_code: 'UNAUTHORIZED', error: 'Unauthorized' }, 401)
    }

    const contentType = (c.req.header('content-type') || '').toLowerCase()
    if (!contentType.includes('multipart/form-data')) {
      return c.json(
        { success: false, error_code: 'INVALID_CONTENT_TYPE', error: 'Content-Type must be multipart/form-data' },
        400
      )
    }

    let formData: Record<string, string | File | (string | File)[]>
    try {
      formData = await c.req.parseBody()
    } catch {
      return c.json(
        { success: false, error_code: 'INVALID_MULTIPART_BODY', error: 'Malformed multipart/form-data request body' },
        400
      )
    }
    const file = formData['file'] as File

    if (!file || typeof (file as any).name !== 'string') {
      return c.json({ success: false, error_code: 'NO_FILE', error: 'No file provided' }, 400)
    }

    const filenameCheck = validateBoundedText(file.name, 'filename', 1, MAX_MEDIA_FILENAME_LENGTH)
    if (!filenameCheck.ok) {
      return c.json({ success: false, error_code: 'INVALID_FILENAME', error: (filenameCheck as { error: string }).error }, 400)
    }

    const validation = validateMediaUpload({
      name: filenameCheck.value,
      type: file.type,
      size: file.size,
    })
    if (validation.ok === false) {
      return c.json(
        { success: false, error_code: 'INVALID_UPLOAD', error: (validation as { error: string }).error },
        (validation as { status: 400 | 413 | 415 }).status
      )
    }

    // Strict folder sanitization (blocks path traversal & reserved platform prefixes)
    const folder = sanitizeMediaFolder(formData['folder'])
    if (!folder) {
      return c.json({ success: false, error_code: 'INVALID_FOLDER', error: 'Invalid or reserved upload folder' }, 400)
    }

    // F-R5-04 PA-B: Default strictly 'private'; reject invalid/unknown visibility values
    const visCheck = parseStrictMediaVisibility(formData['visibility'], 'private')
    if (!visCheck.ok) {
      return c.json({ success: false, error_code: 'INVALID_VISIBILITY', error: (visCheck as { error: string }).error }, 400)
    }
    const visibility = visCheck.visibility

    const rawParentId = formData['parentId']
    let parentId: string | null = null
    if (rawParentId !== undefined && rawParentId !== null && rawParentId !== '') {
      if (typeof rawParentId !== 'string' || !MEDIA_ID_RE.test(rawParentId)) {
        return c.json({ success: false, error_code: 'INVALID_PARENT_ID', error: 'Invalid parentId' }, 400)
      }
      parentId = rawParentId
    }

    // Read actual bytes once (already bounded by uploadBodyLimit), re-verify size & magic bytes
    const fileBytes = new Uint8Array(await file.arrayBuffer())
    if (fileBytes.byteLength === 0) {
      return c.json({ success: false, error_code: 'EMPTY_FILE', error: 'Empty file is not allowed' }, 400)
    }
    if (fileBytes.byteLength > MAX_UPLOAD_BYTES) {
      return c.json(
        {
          success: false,
          error_code: 'PAYLOAD_TOO_LARGE',
          error: `File size exceeds maximum limit of ${MAX_UPLOAD_BYTES} bytes`,
        },
        413
      )
    }

    const magicCheck = verifyFileMagicBytes(validation.mimeType, fileBytes)
    if (!magicCheck.ok) {
      return c.json(
        {
          success: false,
          error_code: 'INVALID_FILE_SIGNATURE',
          error: (magicCheck as { error: string }).error,
        },
        415
      )
    }

    if (c.req.raw.signal?.aborted) {
      return new Response(
        JSON.stringify({ success: false, error_code: 'CLIENT_ABORTED', error: 'Client aborted request' }),
        {
          status: 499,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'private, no-store',
          },
        }
      )
    }

    const safeSub = String(userPayload.sub).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'user'
    const db = getDb(c.env.DB)
    const isPublicRequest = visibility === 'public'
    const usePublicBucket = isPublicRequest && Boolean(c.env.PUBLIC_STORAGE && typeof c.env.PUBLIC_STORAGE.put === 'function')
    const rawIdemKey = (c.req.header('x-idempotency-key') ?? '').trim()
    const idemKey = IDEMPOTENCY_KEY_RE.test(rawIdemKey) ? rawIdemKey : null
    const fileSha256 = await sha256BytesHex(fileBytes)

    // K16(a): Public uploads require PUBLIC_STORAGE + configured public CDN URL (never fall back to broken /pub/... URL)
    const publicCdnUrl = isPublicRequest ? await readConfiguredPublicCdnUrl(c.env, db) : null
    if (isPublicRequest && usePublicBucket && !publicCdnUrl) {
      return c.json(
        {
          success: false,
          error_code: 'PUBLIC_CDN_NOT_CONFIGURED',
          error: 'Public image address is not configured; cannot upload public image.',
        },
        503
      )
    }

    if (usePublicBucket && PUBLIC_STORAGE_DISALLOWED_MIME_TYPES.has(validation.mimeType.toLowerCase())) {
      return c.json(
        {
          success: false,
          error_code: 'PUBLIC_STORAGE_DISALLOWED_TYPE',
          error: 'SVG and HTML files are not allowed in public image storage.',
        },
        400
      )
    }

    let r2Key: string
    if (usePublicBucket) {
      // Public files use random unguessable names (or deterministic hash when X-Idempotency-Key is supplied for repeatable retries)
      const tokenPart = idemKey
        ? (await sha256Hex(`${safeSub}:${idemKey}`)).slice(0, 32)
        : crypto.randomUUID().replace(/-/g, '')
      r2Key = `pub/${tokenPart}.${validation.extension}`
    } else {
      r2Key = `${folder}/${safeSub}-${Date.now()}-${ulid().slice(-6)}.${validation.extension}`
    }

    const mediaId = ulid()
    const uploadToken = ulid()
    const targetBucket = usePublicBucket ? c.env.PUBLIC_STORAGE : c.env.STORAGE
    const storageBucketName: 'STORAGE' | 'PUBLIC_STORAGE' = usePublicBucket ? 'PUBLIC_STORAGE' : 'STORAGE'

    if (!targetBucket || typeof targetBucket.put !== 'function') {
      return c.json(
        {
          success: false,
          error_code: 'MEDIA_STORAGE_NOT_CONFIGURED',
          error: 'Image storage is not configured on this instance.',
        },
        503
      )
    }

    // K11: On idempotent repeat, verify content hash matches — refuse 409 if same key is reused with different bytes!
    if (idemKey && usePublicBucket) {
      const existing = await db.select().from(wbMedia).where(eq(wbMedia.r2Key, r2Key)).limit(1)
      if (existing.length > 0) {
        const head = typeof targetBucket.head === 'function' ? await targetBucket.head(r2Key) : null
        const storedSha = head?.customMetadata?.sha256
        if ((storedSha && storedSha !== fileSha256) || (!storedSha && existing[0].size !== fileBytes.byteLength)) {
          return c.json(
            {
              success: false,
              error_code: 'IDEMPOTENCY_CONFLICT',
              error: 'Idempotency key was already used with a different file.',
            },
            409
          )
        }
        return c.json({ success: true, idempotent: true, data: existing[0] }, 200)
      }
    }

    // Atomic conditional create (no HEAD-then-unconditional PUT; never overwrite existing public file)
    let createdObject: R2Object | null
    try {
      createdObject = await targetBucket.put(r2Key, fileBytes, {
        onlyIf: { etagDoesNotMatch: '*' },
        httpMetadata: {
          contentType: validation.mimeType,
          ...(usePublicBucket ? { cacheControl: 'public, max-age=86400' } : {}),
        },
        customMetadata: {
          uploadId: mediaId,
          uploadToken,
          sha256: fileSha256,
        },
      })
    } catch {
      // Do NOT insert metadata and do NOT delete any R2 object when create fails or outcome is uncertain
      return c.json(
        {
          success: false,
          error_code: 'MEDIA_STORAGE_WRITE_FAILED',
          error: 'Failed to store media object',
          ...buildRetainedUploadReconciliation({ mediaId, createdObject: null }),
        },
        500
      )
    }

    const url = usePublicBucket && publicCdnUrl ? `${publicCdnUrl}/${r2Key}` : `/${r2Key}`
    const uploadedByUserId = userPayload?.authType === 'jwt' ? userPayload.sub : null

    if (createdObject === null) {
      if (idemKey && usePublicBucket) {
        const existing = await db.select().from(wbMedia).where(eq(wbMedia.r2Key, r2Key)).limit(1)
        const head = typeof targetBucket.head === 'function' ? await targetBucket.head(r2Key) : null
        const storedSha = head?.customMetadata?.sha256
        if (storedSha && storedSha !== fileSha256) {
          return c.json(
            {
              success: false,
              error_code: 'IDEMPOTENCY_CONFLICT',
              error: 'Idempotency key was already used with a different file.',
            },
            409
          )
        }
        if (existing.length > 0) {
          if (!storedSha && existing[0].size !== fileBytes.byteLength) {
            return c.json(
              {
                success: false,
                error_code: 'IDEMPOTENCY_CONFLICT',
                error: 'Idempotency key was already used with a different file.',
              },
              409
            )
          }
          return c.json({ success: true, idempotent: true, data: existing[0] }, 200)
        }
        // K11: R2 object exists with matching sha256 but D1 metadata row was lost — REPAIR the missing D1 row!
        if (head && storedSha === fileSha256) {
          const repairId = head.customMetadata?.uploadId && MEDIA_ID_RE.test(head.customMetadata.uploadId)
            ? head.customMetadata.uploadId
            : mediaId
          try {
            await db.insert(wbMedia).values({
              id: repairId,
              parentId,
              filename: filenameCheck.value,
              r2Key,
              url,
              mimeType: validation.mimeType,
              size: fileBytes.byteLength,
              visibility,
              storageBucket: storageBucketName,
              uploadedBy: uploadedByUserId,
            })
            const repaired = await db.select().from(wbMedia).where(eq(wbMedia.id, repairId)).limit(1)
            return c.json({ success: true, idempotent: true, repaired: true, data: repaired[0] }, 200)
          } catch {
            const raceRow = await db.select().from(wbMedia).where(eq(wbMedia.r2Key, r2Key)).limit(1)
            if (raceRow.length > 0) {
              return c.json({ success: true, idempotent: true, data: raceRow[0] }, 200)
            }
          }
        }
      }
      // Precondition failed (existing object at r2Key): never overwrite, insert metadata, or delete
      return c.json(
        {
          success: false,
          error_code: 'STORAGE_KEY_COLLISION',
          error: 'Storage key collision detected; please retry upload',
          retryable: true,
        },
        409
      )
    }

    try {
      await db.insert(wbMedia).values({
        id: mediaId,
        parentId,
        filename: filenameCheck.value,
        r2Key,
        url,
        mimeType: validation.mimeType,
        size: fileBytes.byteLength,
        visibility,
        storageBucket: storageBucketName,
        uploadedBy: uploadedByUserId,
      })
    } catch {
      // F-R12-02A Safe Cleanup Policy: NEVER call unconditional STORAGE.delete on upload D1 failure.
      // Retain R2 object (tagged with uploadId/uploadToken customMetadata) and report reconciliation_required.
      return c.json(
        {
          success: false,
          error_code: 'MEDIA_METADATA_WRITE_FAILED',
          error: 'Failed to persist media metadata; storage object retained for reconciliation',
          ...buildRetainedUploadReconciliation({ mediaId, createdObject }),
        },
        500
      )
    }

    const newMedia = await db.select().from(wbMedia).where(eq(wbMedia.id, mediaId)).limit(1)
    // Best-effort audit record (name and ID only); upload still succeeds if audit write fails
    await logAuditAction(c, {
      action: 'upload',
      resourceType: 'media',
      resourceId: mediaId,
      resourceTitle: filenameCheck.value,
    })
    return c.json({ success: true, data: newMedia[0] })
  } catch {
    return c.json({ success: false, error_code: 'MEDIA_UPLOAD_FAILED', error: 'Failed to upload media' }, 500)
  }
})

// ──────────────────────────────────────────────
// POST /media/folders — Create a virtual folder (bounded JSON)
// ──────────────────────────────────────────────
mediaApp.post('/folders', checkPermission('media:upload'), mediaJsonBodyLimit, async (c) => {
  try {
    const userPayload = c.get('user')
    if (!userPayload || typeof userPayload.sub !== 'string' || !userPayload.sub) {
      return c.json({ success: false, error_code: 'UNAUTHORIZED', error: 'Unauthorized' }, 401)
    }
    const body = (await c.req.json()) as Record<string, unknown>
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ success: false, error_code: 'INVALID_BODY', error: 'Invalid JSON payload' }, 400)
    }

    const nameCheck = validateBoundedText(body.name, 'Folder name', 1, MAX_MEDIA_FOLDER_NAME_LENGTH)
    if (!nameCheck.ok) {
      return c.json({ success: false, error_code: 'INVALID_FOLDER_NAME', error: (nameCheck as { error: string }).error }, 400)
    }
    if (nameCheck.value.includes('/') || nameCheck.value.includes('\\') || nameCheck.value.includes('..')) {
      return c.json({ success: false, error_code: 'INVALID_FOLDER_NAME', error: 'Folder name must not contain path separators or traversal' }, 400)
    }

    let parentId: string | null = null
    if (body.parentId !== undefined && body.parentId !== null && body.parentId !== '') {
      if (typeof body.parentId !== 'string' || !MEDIA_ID_RE.test(body.parentId)) {
        return c.json({ success: false, error_code: 'INVALID_PARENT_ID', error: 'Invalid parentId' }, 400)
      }
      parentId = body.parentId
    }

    const db = getDb(c.env.DB)
    const folderId = ulid()

    await db.insert(wbMedia).values({
      id: folderId,
      parentId,
      filename: nameCheck.value,
      r2Key: `folders/${folderId}`, // Virtual key, no actual R2 object
      url: '',
      mimeType: 'folder',
      size: 0,
      visibility: 'private',
      uploadedBy: userPayload?.authType === 'jwt' ? userPayload.sub : null,
    })

    const newFolder = await db.select().from(wbMedia).where(eq(wbMedia.id, folderId)).limit(1)
    return c.json({ success: true, data: newFolder[0] })
  } catch {
    return c.json({ success: false, error_code: 'FOLDER_CREATE_FAILED', error: 'Failed to create folder' }, 500)
  }
})

// ──────────────────────────────────────────────
// DELETE /media/:id — Delete single media item (F-R11-01: preserve D1 metadata on R2 delete failure)
// ──────────────────────────────────────────────
mediaApp.delete('/:id', checkPermission('media:delete'), async (c) => {
  const id = c.req.param('id') ?? ''
  if (!MEDIA_ID_RE.test(id)) {
    return c.json({ success: false, error_code: 'INVALID_MEDIA_ID', error: 'Invalid media ID' }, 400)
  }

  try {
    const db = getDb(c.env.DB)
    const mediaRecord = await db.select().from(wbMedia).where(eq(wbMedia.id, id)).limit(1)

    if (mediaRecord.length === 0) {
      return c.json({ success: false, error_code: 'MEDIA_NOT_FOUND', error: 'Media not found' }, 404)
    }

    const media = mediaRecord[0]

    // F-R11-01: Delete R2 object FIRST; if R2 delete fails, preserve D1 metadata so caller can retry
    let removedFromPublicStorage = false
    if (media.mimeType !== 'folder') {
      if (!media.r2Key || media.r2Key.startsWith('folders/')) {
        return c.json({ success: false, error_code: 'INVALID_STORAGE_KEY', error: 'Invalid media storage key' }, 500)
      }
      // K2: Never fall back to STORAGE when deleting a PUBLIC_STORAGE item; refuse 503 if PUBLIC_STORAGE is missing
      const isPublicItem = media.storageBucket === 'PUBLIC_STORAGE'
      const deleteBucket = isPublicItem ? c.env.PUBLIC_STORAGE : c.env.STORAGE
      if (!deleteBucket) {
        return c.json(
          {
            success: false,
            error_code: isPublicItem ? 'PUBLIC_STORAGE_NOT_CONFIGURED' : 'MEDIA_STORAGE_NOT_CONFIGURED',
            error: isPublicItem
              ? 'Public image storage binding is unavailable; cannot delete public image.'
              : 'Image storage is not configured',
          },
          503
        )
      }
      try {
        await deleteBucket.delete(media.r2Key)
        removedFromPublicStorage = media.storageBucket === 'PUBLIC_STORAGE'
      } catch {
        return c.json(
          {
            success: false,
            error_code: 'STORAGE_DELETE_FAILED',
            error: 'Failed to delete media object from storage; metadata preserved for retry',
            retryable: true,
          },
          502
        )
      }
    }

    await db.delete(wbMedia).where(eq(wbMedia.id, id))
    // Best-effort audit record (name and ID only)
    await logAuditAction(c, {
      action: 'delete',
      resourceType: 'media',
      resourceId: media.id,
      resourceTitle: media.filename,
    })
    return c.json({
      success: true,
      message: 'Media deleted successfully',
      ...(removedFromPublicStorage ? { cacheNotice: 'public_cache_24h' } : {}),
    })
  } catch {
    return c.json({ success: false, error_code: 'MEDIA_DELETE_FAILED', error: 'Failed to delete media' }, 500)
  }
})

// ──────────────────────────────────────────────
// POST /media/bulk-delete — Bounded bulk delete (<= 100 IDs, <= 16 KiB, F-R11-01 partial failure truth)
// ──────────────────────────────────────────────
mediaApp.post('/bulk-delete', checkPermission('media:delete'), bulkDeleteBodyLimit, async (c) => {
  try {
    const body = (await c.req.json()) as Record<string, unknown>
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ success: false, error_code: 'INVALID_BODY', error: 'Invalid JSON payload' }, 400)
    }

    const rawIds = body.ids
    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      return c.json({ success: false, error_code: 'NO_IDS', error: 'No IDs provided' }, 400)
    }
    if (rawIds.length > MAX_BULK_DELETE_IDS) {
      return c.json(
        {
          success: false,
          error_code: 'BULK_DELETE_LIMIT_EXCEEDED',
          error: `Bulk delete supports at most ${MAX_BULK_DELETE_IDS} IDs per request`,
        },
        400
      )
    }

    const dedupedSet = new Set<string>()
    for (const rawId of rawIds) {
      if (typeof rawId !== 'string' || !MEDIA_ID_RE.test(rawId)) {
        return c.json({ success: false, error_code: 'INVALID_MEDIA_ID', error: 'Every ID must be a valid 1-64 char media identifier' }, 400)
      }
      dedupedSet.add(rawId)
    }
    const uniqueIds = Array.from(dedupedSet)

    const db = getDb(c.env.DB)
    const records = await db.select().from(wbMedia).where(inArray(wbMedia.id, uniqueIds))
    const foundIdSet = new Set(records.map((r) => r.id))
    const notFoundIds = uniqueIds.filter((id) => !foundIdSet.has(id))

    // F-R11-01: Bounded concurrency R2 deletion; never delete D1 metadata for items whose R2 delete failed
    const deleteOutcomes = await runWithBoundedConcurrency(
      records,
      MEDIA_DELETE_CONCURRENCY,
      async (record): Promise<{ id: string; ok: true } | { id: string; ok: false; code: string }> => {
        if (record.mimeType === 'folder') {
          return { id: record.id, ok: true }
        }
        if (!record.r2Key || record.r2Key.startsWith('folders/')) {
          return { id: record.id, ok: false, code: 'INVALID_STORAGE_KEY' }
        }
        // K2: Delete from PUBLIC_STORAGE for public-bucket items; NEVER fall back to STORAGE!
        const isPublicItem = record.storageBucket === 'PUBLIC_STORAGE'
        const deleteBucket = isPublicItem ? c.env.PUBLIC_STORAGE : c.env.STORAGE
        if (!deleteBucket || typeof deleteBucket.delete !== 'function') {
          return {
            id: record.id,
            ok: false,
            code: isPublicItem ? 'PUBLIC_STORAGE_NOT_CONFIGURED' : 'MEDIA_STORAGE_NOT_CONFIGURED',
          }
        }
        try {
          await deleteBucket.delete(record.r2Key)
          return { id: record.id, ok: true }
        } catch {
          return { id: record.id, ok: false, code: 'STORAGE_DELETE_FAILED' }
        }
      }
    )

    const succeededIds = deleteOutcomes.filter((o) => o.ok).map((o) => o.id)
    const failed = deleteOutcomes
      .filter((o): o is { id: string; ok: false; code: string } => !o.ok)
      .map((o) => ({ id: o.id, code: o.code }))

    if (succeededIds.length > 0) {
      await db.delete(wbMedia).where(inArray(wbMedia.id, succeededIds))
      const deletedById = new Map(records.map((r) => [r.id, r.filename]))
      for (const deletedId of succeededIds) {
        await logAuditAction(c, {
          action: 'delete',
          resourceType: 'media',
          resourceId: deletedId,
          resourceTitle: deletedById.get(deletedId) || deletedId,
        })
      }
    }

    if (failed.length > 0) {
      const retryableIds = failed.map((f) => f.id)
      if (succeededIds.length > 0) {
        return c.json(
          {
            success: false,
            partial: true,
            error_code: 'PARTIAL_DELETE_FAILURE',
            error: 'Some media objects failed storage deletion; their metadata was preserved for retry',
            deletedCount: succeededIds.length,
            deletedIds: succeededIds,
            notFoundIds,
            failed,
            retryableIds,
          },
          207
        )
      }
      return c.json(
        {
          success: false,
          partial: false,
          error_code: 'STORAGE_DELETE_FAILED',
          error: 'Failed to delete media objects from storage; metadata preserved for retry',
          deletedCount: 0,
          deletedIds: [],
          notFoundIds,
          failed,
          retryableIds,
        },
        502
      )
    }

    return c.json({
      success: true,
      message: `Deleted ${succeededIds.length} items`,
      deletedCount: succeededIds.length,
      deletedIds: succeededIds,
      notFoundIds,
      failed: [],
    })
  } catch {
    return c.json({ success: false, error_code: 'BULK_DELETE_FAILED', error: 'Failed to bulk-delete media items' }, 500)
  }
})

// ──────────────────────────────────────────────
// PUT /media/:id — Update metadata & audited CAS visibility transition (media:upload)
// ──────────────────────────────────────────────
mediaApp.put('/:id', checkPermission('media:upload'), mediaJsonBodyLimit, async (c) => {
  const id = c.req.param('id') ?? ''
  if (!MEDIA_ID_RE.test(id)) {
    return c.json({ success: false, error_code: 'INVALID_MEDIA_ID', error: 'Invalid media ID' }, 400)
  }

  try {
    const body = (await c.req.json()) as Record<string, unknown>
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ success: false, error_code: 'INVALID_BODY', error: 'Invalid JSON payload' }, 400)
    }

    const ALLOWED_UPDATE_KEYS = new Set(['filename', 'alt', 'visibility'])
    for (const k of Object.keys(body)) {
      if (!ALLOWED_UPDATE_KEYS.has(k)) {
        return c.json({ success: false, error_code: 'INVALID_FIELD', error: `Unexpected field "${k}"` }, 400)
      }
    }

    let nextFilename: string | undefined
    if (body.filename !== undefined) {
      const check = validateBoundedText(body.filename, 'filename', 1, MAX_MEDIA_FILENAME_LENGTH)
      if (!check.ok) {
        return c.json({ success: false, error_code: 'INVALID_FILENAME', error: (check as { error: string }).error }, 400)
      }
      nextFilename = check.value
    }

    let nextAlt: string | null | undefined
    if (body.alt !== undefined) {
      if (body.alt === null) {
        nextAlt = null
      } else {
        const check = validateBoundedText(body.alt, 'alt', 0, MAX_MEDIA_ALT_LENGTH)
        if (!check.ok) {
          return c.json({ success: false, error_code: 'INVALID_ALT', error: (check as { error: string }).error }, 400)
        }
        nextAlt = check.value
      }
    }

    let requestedVisibility: MediaVisibility | undefined
    if (body.visibility !== undefined) {
      const visCheck = parseStrictMediaVisibility(body.visibility)
      if (!visCheck.ok) {
        return c.json({ success: false, error_code: 'INVALID_VISIBILITY', error: (visCheck as { error: string }).error }, 400)
      }
      requestedVisibility = visCheck.visibility
    }

    const db = getDb(c.env.DB)
    const existingRows = await db.select().from(wbMedia).where(eq(wbMedia.id, id)).limit(1)
    if (existingRows.length === 0) {
      return c.json({ success: false, error_code: 'MEDIA_NOT_FOUND', error: 'Media not found' }, 404)
    }

    const existing = existingRows[0]
    if (requestedVisibility !== undefined && existing.mimeType === 'folder') {
      return c.json(
        {
          success: false,
          error_code: 'INVALID_VISIBILITY_TARGET',
          error: 'Visibility cannot be changed on virtual folders',
        },
        400
      )
    }

    const finalFilename = nextFilename ?? existing.filename
    const finalAlt = nextAlt !== undefined ? nextAlt : existing.alt

    if (requestedVisibility !== undefined) {
      if (existing.visibility !== 'public' && existing.visibility !== 'private') {
        return c.json(
          {
            success: false,
            error_code: 'INVALID_EXISTING_VISIBILITY',
            error: 'Stored media visibility is missing or invalid; fail-closed',
          },
          409
        )
      }
      const existingVis: MediaVisibility = existing.visibility
      const needsPublicToPrivateMove =
        requestedVisibility === 'private' && existing.storageBucket === 'PUBLIC_STORAGE'
      const needsPrivateToPublicMove =
        requestedVisibility === 'public' && existing.storageBucket !== 'PUBLIC_STORAGE'

      if (requestedVisibility !== existingVis || needsPublicToPrivateMove || needsPrivateToPublicMove) {
        const userPayload = c.get('user')
        if (!userPayload || typeof userPayload.sub !== 'string' || !userPayload.sub) {
          return c.json({ success: false, error_code: 'UNAUTHORIZED', error: 'Unauthorized' }, 401)
        }
        const auditUserId = userPayload.authType === 'jwt' ? userPayload.sub : null
        const routePath = new URL(c.req.url).pathname
        const ipAddress = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown'
        const userAgent = (c.req.header('user-agent') || 'unknown').slice(0, 256)
        const auditId = ulid()

        // K3: Safe Public -> Private transition:
        // Strict order: require BOTH buckets -> read -> copy to STORAGE -> prove copy (head) -> update D1 -> delete from PUBLIC_STORAGE.
        // On any failure, return non-200 error and keep state retryable so a second press finishes cleanly!
        if (needsPublicToPrivateMove) {
          if (!c.env.STORAGE || !c.env.PUBLIC_STORAGE) {
            return c.json(
              {
                success: false,
                error_code: 'MEDIA_STORAGE_NOT_CONFIGURED',
                error: 'Both STORAGE and PUBLIC_STORAGE bindings are required to move a public image back to private.',
              },
              503
            )
          }
          // 1. Ensure copy exists in STORAGE (copy + prove)
          let copiedInPrivate = typeof c.env.STORAGE.head === 'function' ? await c.env.STORAGE.head(existing.r2Key) : null
          if (!copiedInPrivate) {
            const pubObj = await c.env.PUBLIC_STORAGE.get(existing.r2Key)
            if (!pubObj) {
              return c.json(
                {
                  success: false,
                  error_code: 'MEDIA_OBJECT_NOT_FOUND',
                  error: 'Public media object not found in PUBLIC_STORAGE.',
                },
                404
              )
            }
            const bytes =
              typeof pubObj.arrayBuffer === 'function'
                ? await pubObj.arrayBuffer()
                : await new Response(pubObj.body).arrayBuffer()
            try {
              await c.env.STORAGE.put(existing.r2Key, bytes, {
                httpMetadata: { contentType: existing.mimeType || 'application/octet-stream' },
              })
              copiedInPrivate = typeof c.env.STORAGE.head === 'function'
                ? await c.env.STORAGE.head(existing.r2Key)
                : ({ key: existing.r2Key } as R2Object)
            } catch {
              return c.json(
                {
                  success: false,
                  error_code: 'STORAGE_COPY_FAILED',
                  error: 'Failed to copy image into private storage; public image left unchanged for retry.',
                  retryable: true,
                },
                502
              )
            }
            if (!copiedInPrivate) {
              return c.json(
                {
                  success: false,
                  error_code: 'STORAGE_COPY_UNVERIFIED',
                  error: 'Could not verify copied image in private storage; public image left unchanged for retry.',
                  retryable: true,
                },
                502
              )
            }
          }

          // 2. Delete from PUBLIC_STORAGE ONLY AFTER private copy is proven!
          // First update D1 visibility to private while keeping storage_bucket='PUBLIC_STORAGE' until delete succeeds,
          // OR delete from PUBLIC_STORAGE after private copy is proven and then commit D1 atomically.
          // Order required by K3: copy -> prove copy -> change record -> remove public file.
          const nextPrivateUrl = `/${existing.r2Key}`
          const auditChanges = JSON.stringify({
            previousVisibility: existingVis,
            nextVisibility: 'private',
            r2Key: existing.r2Key,
            actorSub: userPayload?.sub ?? null,
            authType: userPayload?.authType ?? null,
          })

          if (existingVis !== 'private') {
            const batchResults = await c.env.DB.batch([
              c.env.DB
                .prepare(
                  `INSERT INTO wb_audit_logs
                    (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent)
                   SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
                   WHERE EXISTS (SELECT 1 FROM wb_media WHERE id = ?5 AND visibility = ?12)`
                )
                .bind(
                  auditId,
                  auditUserId,
                  'media.visibility_updated',
                  'media',
                  id,
                  finalFilename,
                  auditChanges,
                  routePath,
                  'PUT',
                  ipAddress,
                  userAgent,
                  existingVis
                ),
              c.env.DB
                .prepare(
                  `UPDATE wb_media
                   SET filename = ?1, alt = ?2, visibility = 'private', url = ?3
                   WHERE id = ?4 AND visibility = ?5`
                )
                .bind(finalFilename, finalAlt, nextPrivateUrl, id, existingVis),
            ])
            const auditChangesCount = Number(batchResults[0]?.meta?.changes ?? 0)
            const updatedChanges = Number(batchResults[1]?.meta?.changes ?? 0)
            if (auditChangesCount !== 1 || updatedChanges !== 1) {
              return c.json(
                {
                  success: false,
                  error_code: 'VISIBILITY_CONFLICT',
                  error: 'Media visibility was modified concurrently; please retry',
                },
                409
              )
            }
          }

          // 3. Remove public file; only mark storageBucket='STORAGE' once public object is deleted
          try {
            await c.env.PUBLIC_STORAGE.delete(existing.r2Key)
          } catch {
            return c.json(
              {
                success: false,
                error_code: 'PUBLIC_STORAGE_DELETE_FAILED',
                error: 'Image was copied to private storage, but removing the public copy failed. Press again to finish.',
                retryable: true,
              },
              502
            )
          }

          await db
            .update(wbMedia)
            .set({ filename: finalFilename, alt: finalAlt, visibility: 'private', storageBucket: 'STORAGE', url: nextPrivateUrl })
            .where(eq(wbMedia.id, id))
          const updatedMediaAfterMove = await db.select().from(wbMedia).where(eq(wbMedia.id, id)).limit(1)
          return c.json({
            success: true,
            cacheNotice: 'public_cache_24h',
            data: updatedMediaAfterMove[0],
          })
        }

        // K10: Safe Private -> Public transition: copy verified bytes into PUBLIC_STORAGE with random key + CDN URL
        if (needsPrivateToPublicMove) {
          if (!c.env.STORAGE || !c.env.PUBLIC_STORAGE) {
            return c.json(
              {
                success: false,
                error_code: 'PUBLIC_STORAGE_NOT_CONFIGURED',
                error: 'Public image storage is not configured on this instance.',
              },
              503
            )
          }
          const publicCdnUrl = await readConfiguredPublicCdnUrl(c.env, db)
          if (!publicCdnUrl) {
            return c.json(
              {
                success: false,
                error_code: 'PUBLIC_CDN_NOT_CONFIGURED',
                error: 'Public image address is not configured.',
              },
              503
            )
          }
          const normalizedMime = (existing.mimeType || '').toLowerCase().trim()
          if (
            PUBLIC_STORAGE_DISALLOWED_MIME_TYPES.has(normalizedMime) ||
            !SAFE_INLINE_MEDIA_TYPES.has(normalizedMime)
          ) {
            return c.json(
              {
                success: false,
                error_code: 'PUBLIC_STORAGE_DISALLOWED_TYPE',
                error: 'This file type (such as SVG, HTML, or non-media files) cannot be published to public image storage.',
              },
              400
            )
          }
          const privObj = await c.env.STORAGE.get(existing.r2Key)
          if (!privObj) {
            return c.json(
              {
                success: false,
                error_code: 'MEDIA_OBJECT_NOT_FOUND',
                error: 'Source private media object not found in STORAGE.',
              },
              404
            )
          }
          const rawBytes = new Uint8Array(
            typeof privObj.arrayBuffer === 'function'
              ? await privObj.arrayBuffer()
              : await new Response(privObj.body).arrayBuffer()
          )
          const magicCheck = verifyFileMagicBytes(normalizedMime, rawBytes)
          if (!magicCheck.ok) {
            return c.json(
              {
                success: false,
                error_code: 'INVALID_FILE_SIGNATURE',
                error: (magicCheck as { error: string }).error,
              },
              400
            )
          }
          const allowedExts = MIME_TO_EXTENSIONS[normalizedMime] ?? ['bin']
          const ext = allowedExts[0]
          const newPublicKey = `pub/${crypto.randomUUID().replace(/-/g, '')}.${ext}`
          const fileSha = await sha256BytesHex(rawBytes)
          try {
            const putObj = await c.env.PUBLIC_STORAGE.put(newPublicKey, rawBytes, {
              onlyIf: { etagDoesNotMatch: '*' },
              httpMetadata: { contentType: normalizedMime, cacheControl: 'public, max-age=86400' },
              customMetadata: { uploadId: id, sha256: fileSha },
            })
            if (!putObj) {
              return c.json(
                { success: false, error_code: 'STORAGE_KEY_COLLISION', error: 'Key collision; please retry' },
                409
              )
            }
            if (typeof c.env.PUBLIC_STORAGE.head === 'function') {
              const verified = await c.env.PUBLIC_STORAGE.head(newPublicKey)
              if (!verified) {
                return c.json(
                  { success: false, error_code: 'STORAGE_COPY_UNVERIFIED', error: 'Could not verify public copy' },
                  502
                )
              }
            }
          } catch {
            return c.json(
              {
                success: false,
                error_code: 'STORAGE_COPY_FAILED',
                error: 'Failed to copy image to public storage; private image left unchanged.',
                retryable: true,
              },
              502
            )
          }

          const newPublicUrl = `${publicCdnUrl}/${newPublicKey}`
          const auditChanges = JSON.stringify({
            previousVisibility: existingVis,
            nextVisibility: 'public',
            previousR2Key: existing.r2Key,
            r2Key: newPublicKey,
            actorSub: userPayload?.sub ?? null,
            authType: userPayload?.authType ?? null,
          })

          const batchResults = await c.env.DB.batch([
            c.env.DB
              .prepare(
                `INSERT INTO wb_audit_logs
                  (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent)
                 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
                 WHERE EXISTS (SELECT 1 FROM wb_media WHERE id = ?5 AND visibility = ?12)`
              )
              .bind(
                auditId,
                auditUserId,
                'media.visibility_updated',
                'media',
                id,
                finalFilename,
                auditChanges,
                routePath,
                'PUT',
                ipAddress,
                userAgent,
                existingVis
              ),
            c.env.DB
              .prepare(
                `UPDATE wb_media
                 SET filename = ?1, alt = ?2, visibility = 'public', storage_bucket = 'PUBLIC_STORAGE', r2_key = ?3, url = ?4
                 WHERE id = ?5 AND visibility = ?6`
              )
              .bind(finalFilename, finalAlt, newPublicKey, newPublicUrl, id, existingVis),
          ])
          const auditChangesCount = Number(batchResults[0]?.meta?.changes ?? 0)
          const updatedChanges = Number(batchResults[1]?.meta?.changes ?? 0)
          if (auditChangesCount !== 1 || updatedChanges !== 1) {
            try {
              await c.env.PUBLIC_STORAGE.delete(newPublicKey)
            } catch {
              // best-effort cleanup of unused public copy on CAS conflict
            }
            return c.json(
              {
                success: false,
                error_code: 'VISIBILITY_CONFLICT',
                error: 'Media visibility was modified concurrently; please retry',
              },
              409
            )
          }

          try {
            await c.env.STORAGE.delete(existing.r2Key)
          } catch {
            // Best-effort cleanup of old private object after public copy + D1 commit succeeded
          }
          const updatedMediaAfterPub = await db.select().from(wbMedia).where(eq(wbMedia.id, id)).limit(1)
          return c.json({ success: true, data: updatedMediaAfterPub[0] })
        }

        // Standard metadata-only visibility toggle when storageBucket does not change
        const auditChanges = JSON.stringify({
          previousVisibility: existingVis,
          nextVisibility: requestedVisibility,
          r2Key: existing.r2Key,
          actorSub: userPayload?.sub ?? null,
          authType: userPayload?.authType ?? null,
        })

        const batchResults = await c.env.DB.batch([
          c.env.DB
            .prepare(
              `INSERT INTO wb_audit_logs
                (id, user_id, action, resource_type, resource_id, resource_title, changes, route, method, ip_address, user_agent)
               SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11
               WHERE EXISTS (SELECT 1 FROM wb_media WHERE id = ?5 AND visibility = ?12)`
            )
            .bind(
              auditId,
              auditUserId,
              'media.visibility_updated',
              'media',
              id,
              finalFilename,
              auditChanges,
              routePath,
              'PUT',
              ipAddress,
              userAgent,
              existingVis
            ),
          c.env.DB
            .prepare(
              `UPDATE wb_media
               SET filename = ?1, alt = ?2, visibility = ?3
               WHERE id = ?4 AND visibility = ?5`
            )
            .bind(finalFilename, finalAlt, requestedVisibility, id, existingVis),
        ])

        const auditChangesCount = Number(batchResults[0]?.meta?.changes ?? 0)
        const updatedChanges = Number(batchResults[1]?.meta?.changes ?? 0)
        if (auditChangesCount !== 1 || updatedChanges !== 1) {
          return c.json(
            {
              success: false,
              error_code: 'VISIBILITY_CONFLICT',
              error: 'Media visibility was modified concurrently; please retry',
            },
            409
          )
        }
      } else if (nextFilename !== undefined || nextAlt !== undefined) {
        await db
          .update(wbMedia)
          .set({
            filename: finalFilename,
            alt: finalAlt,
          })
          .where(eq(wbMedia.id, id))
      }
    } else if (nextFilename !== undefined || nextAlt !== undefined) {
      await db
        .update(wbMedia)
        .set({
          filename: finalFilename,
          alt: finalAlt,
        })
        .where(eq(wbMedia.id, id))
    }

    const updatedMedia = await db.select().from(wbMedia).where(eq(wbMedia.id, id)).limit(1)
    return c.json({ success: true, data: updatedMedia[0] })
  } catch {
    return c.json({ success: false, error_code: 'MEDIA_UPDATE_FAILED', error: 'Failed to update media metadata' }, 500)
  }
})

export default mediaApp
