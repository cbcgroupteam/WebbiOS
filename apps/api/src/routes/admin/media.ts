import { Hono } from 'hono'
import { getDb } from '../../db'
import { wbMedia, wbStats } from '@webbios/db/src/schema'
import { eq, desc, like, and, asc, sql, inArray, ne, isNull, gte, lte } from 'drizzle-orm'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'
import { ulid } from 'ulid'

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024 // 10 MB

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

type Bindings = {
  DB: D1Database
  JWT_SECRET: string
  STORAGE: R2Bucket
}

const mediaApp = new Hono<{ Bindings: Bindings }>()

mediaApp.use('*', authMiddleware)

// ──────────────────────────────────────────────
// GET /media — List media with pagination, filters, sorting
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
      folderId            // optional: filter by parent folder
    } = c.req.query()
    
    const pageNum = parseInt(page, 10)
    const limitNum = parseInt(limit, 10)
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
      } else if (time === 'custom' && startDate && endDate) {
        conditions.push(gte(wbMedia.createdAt, toSqliteDate(new Date(startDate))))
        const endD = new Date(endDate)
        endD.setHours(23, 59, 59, 999)
        conditions.push(lte(wbMedia.createdAt, toSqliteDate(endD)))
      }
    }

    // Build the query
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined

    // Determine sort order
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

    // Get total count for pagination
    let total = 0
    
    // Tối ưu hóa đếm file:
    // Nếu ĐANG CÓ tìm kiếm hoặc LỌC type hoặc LỌC time -> dùng COUNT(*)
    if (search || type !== 'all' || time !== 'all') {
      const countResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(wbMedia)
        .where(whereClause)
      total = countResult[0]?.count || 0
    } 
    // Nếu KHÔNG tìm kiếm, KHÔNG lọc type -> dùng counter
    else {
      if (!folderId) {
        // Thư mục gốc: lấy tổng từ wb_stats
        const stats = await db.select().from(wbStats).where(
          and(
            eq(wbStats.appSlug, 'media'),
            eq(wbStats.entity, 'root')
          )
        )
        let totalFiles = 0
        let totalFolders = 0
        stats.forEach(s => {
          if (s.metric === 'total_files') totalFiles = s.value || 0
          if (s.metric === 'total_folders') totalFolders = s.value || 0
        })
        total = totalFiles + totalFolders
      } else {
        // Thư mục con: lấy từ thư mục cha
        const folder = await db.select({ fileCount: wbMedia.fileCount, folderCount: wbMedia.folderCount }).from(wbMedia).where(eq(wbMedia.id, folderId)).limit(1)
        if (folder.length > 0) {
          total = (folder[0].fileCount || 0) + (folder[0].folderCount || 0)
        }
      }
    }

    // Get paginated items
    let query = db.select().from(wbMedia)
    if (whereClause) {
      query = query.where(whereClause) as any
    }
    const items = await query.orderBy(orderBy).limit(limitNum).offset(offset)
    
    return c.json({ 
      success: true, 
      data: items,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum)
      }
    })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

// ──────────────────────────────────────────────
// POST /media/upload — Upload a file
// ──────────────────────────────────────────────
mediaApp.post('/upload', checkPermission('media:upload'), async (c) => {
  try {
    const userPayload = c.get('user')
    const formData = await c.req.parseBody()
    const file = formData['file'] as File

    if (!file || typeof (file as any).name !== 'string') {
      return c.json({ error: 'No file provided' }, 400)
    }

    const validation = validateMediaUpload(file)
    if (validation.ok === false) {
      return c.json({ error: (validation as { error: string }).error }, (validation as { status: 400 | 413 | 415 }).status)
    }

    // Strict folder sanitization (blocks path traversal & reserved platform prefixes)
    const folder = sanitizeMediaFolder(formData['folder'])
    if (!folder) {
      return c.json({ error: 'Invalid or reserved upload folder' }, 400)
    }

    const parentId = formData['parentId'] as string | undefined
    const originalFilename = file.name
    const safeSub = String(userPayload.sub).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'user'
    const r2Key = `${folder}/${safeSub}-${Date.now()}-${ulid().slice(-6)}.${validation.extension}`

    // Upload to R2 using stream when available (avoids buffering large files in RAM)
    const body = typeof file.stream === 'function' ? file.stream() : await file.arrayBuffer()
    await c.env.STORAGE.put(r2Key, body, {
      httpMetadata: {
        contentType: validation.mimeType,
      },
    })

    const db = getDb(c.env.DB)
    const url = `/${r2Key}`
    const mediaId = ulid()

    await db.insert(wbMedia).values({
      id: mediaId,
      parentId: parentId || null,
      filename: originalFilename,
      r2Key: r2Key,
      url: url,
      mimeType: validation.mimeType,
      size: file.size,
      uploadedBy: userPayload.sub,
    })
    
    const newMedia = await db.select().from(wbMedia).where(eq(wbMedia.id, mediaId)).limit(1)

    return c.json({ success: true, data: newMedia[0] })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

// ──────────────────────────────────────────────
// POST /media/folders — Create a folder
// ──────────────────────────────────────────────
mediaApp.post('/folders', checkPermission('media:upload'), async (c) => {
  try {
    const userPayload = c.get('user')
    const body = await c.req.json()
    const { name, parentId } = body

    if (!name || !name.trim()) {
      return c.json({ error: 'Folder name is required' }, 400)
    }

    const db = getDb(c.env.DB)
    const folderId = ulid()

    await db.insert(wbMedia).values({
      id: folderId,
      parentId: parentId || null,
      filename: name.trim(),
      r2Key: `folders/${folderId}`,  // Virtual key, no actual R2 object
      url: '',
      mimeType: 'folder',
      size: 0,
      uploadedBy: userPayload.sub,
    })

    const newFolder = await db.select().from(wbMedia).where(eq(wbMedia.id, folderId)).limit(1)

    return c.json({ success: true, data: newFolder[0] })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

// ──────────────────────────────────────────────
// DELETE /media/:id — Delete a single media item
// ──────────────────────────────────────────────
mediaApp.delete('/:id', checkPermission('media:delete'), async (c) => {
  try {
    const id = c.req.param('id')
    const db = getDb(c.env.DB)
    
    const mediaRecord = await db.select().from(wbMedia).where(eq(wbMedia.id, id)).limit(1)
    
    if (mediaRecord.length === 0) {
      return c.json({ error: 'Media not found' }, 404)
    }
    
    const media = mediaRecord[0]
    
    // Only delete from R2 if it's a real file (not a folder)
    if (media.mimeType !== 'folder') {
      await c.env.STORAGE.delete(media.r2Key)
    }
    
    // Delete from DB
    await db.delete(wbMedia).where(eq(wbMedia.id, id))
    
    return c.json({ success: true, message: 'Media deleted successfully' })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

// ──────────────────────────────────────────────
// POST /media/bulk-delete — Delete multiple media items
// ──────────────────────────────────────────────
mediaApp.post('/bulk-delete', checkPermission('media:delete'), async (c) => {
  try {
    const body = await c.req.json()
    const { ids } = body

    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return c.json({ error: 'No IDs provided' }, 400)
    }

    const db = getDb(c.env.DB)

    // Fetch all records to get R2 keys
    const records = await db.select().from(wbMedia).where(inArray(wbMedia.id, ids))

    // Delete from R2 (only real files, not folders)
    const r2Deletions = records
      .filter(r => r.mimeType !== 'folder')
      .map(r => c.env.STORAGE.delete(r.r2Key))
    
    await Promise.allSettled(r2Deletions)

    // Delete from DB
    await db.delete(wbMedia).where(inArray(wbMedia.id, ids))

    return c.json({ success: true, message: `Deleted ${ids.length} items` })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

// ──────────────────────────────────────────────
// PUT /media/:id — Update metadata
// ──────────────────────────────────────────────
mediaApp.put('/:id', checkPermission('media:upload'), async (c) => {
  try {
    const id = c.req.param('id')
    const body = await c.req.json()
    const { filename, alt } = body
    
    const db = getDb(c.env.DB)
    
    const updateData: any = {}
    if (filename !== undefined) updateData.filename = filename
    if (alt !== undefined) updateData.alt = alt
    
    if (Object.keys(updateData).length > 0) {
      await db.update(wbMedia).set(updateData).where(eq(wbMedia.id, id))
    }
    
    const updatedMedia = await db.select().from(wbMedia).where(eq(wbMedia.id, id)).limit(1)
    
    return c.json({ success: true, data: updatedMedia[0] })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

export default mediaApp
