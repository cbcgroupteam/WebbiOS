import { Hono } from 'hono'
import { getDb } from '../db'
import { wbSettings } from '@webbios/db/src/schema'
import { inArray } from 'drizzle-orm'

type Bindings = {
  DB: D1Database
  STORAGE: R2Bucket
}

const publicApp = new Hono<{ Bindings: Bindings }>()

// Get public settings list (used for Login page, global Storefront)
publicApp.get('/settings', async (c) => {
  const db = getDb(c.env.DB)
  
  try {
    // Only expose safe keys
    const publicKeys = ['site.language', 'site.name', 'site.logo', 'site.favicon', 'site.maintenance', 'system.cdn_url']
    
    const settings = await db.select()
      .from(wbSettings)
      .where(inArray(wbSettings.key, publicKeys))
    
    // Format as object { "key": "value" }
    const result: Record<string, any> = {}
    for (const s of settings) {
      result[s.key] = s.value
    }
    
    return c.json({ success: true, data: result })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

// Resolve Wiki URL by Document ID
publicApp.get('/wiki-resolve', async (c) => {
  const docId = c.req.query('id') || '';
  const langCode = c.req.query('lang') || 'vi';

  if (!docId) {
    return c.json({ success: false, error: 'Missing document ID' }, 400);
  }

  try {
    const result = await c.env.DB.prepare(`
      SELECT 
        target.slug as documentSlug, 
        f.slug as folderSlug
      FROM wiki_documents target
      JOIN wiki_documents origin ON origin.translation_group_id = target.translation_group_id
      JOIN wiki_folders f ON target.folder_id = f.id
      WHERE origin.id = ? AND target.language_code = ? AND target.visibility = 'public' AND target.status = 'published'
    `).bind(docId, langCode).first();

    if (!result) {
      return c.json({ success: false, error: 'Document not found' }, 404);
    }

    return c.json({ success: true, data: result });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

// Get Wiki Public Data
publicApp.get('/wiki-data', async (c) => {
  const currentSlug = c.req.query('slug') || '';
  const requestedLang = c.req.query('lang') || '';
  
  try {
    let langCode = requestedLang;
    
    let defaultLang = 'vi';
    const settingsResult = await c.env.DB.prepare(
      `SELECT value FROM wb_settings WHERE key = 'site.language'`
    ).first();
    if (settingsResult && settingsResult.value) {
      try {
        defaultLang = JSON.parse(settingsResult.value as string);
      } catch (e) {
        defaultLang = String(settingsResult.value);
      }
    }

    // 1. Determine active language
    if (!langCode) {
      langCode = defaultLang;
    }

    // 2. Fetch available languages
    const { results: activeLanguages } = await c.env.DB.prepare(
      `SELECT code, name, native_name as nativeName FROM wb_languages WHERE is_active = 1`
    ).all();

    // 3. Fetch folders and process JSON translations
    const { results: folders } = await c.env.DB.prepare(
      `SELECT id, name, slug, position as 'order', translations FROM wiki_folders WHERE visibility = 'public' ORDER BY position ASC`
    ).all();

    const processedFolders = (folders || []).map(f => {
      let localizedName = f.name;
      if (f.translations) {
        try {
          const trans = JSON.parse(f.translations as string);
          if (trans[langCode]) {
            localizedName = trans[langCode];
          }
        } catch (e) {}
      }
      return {
        id: f.id,
        name: localizedName,
        slug: f.slug,
        order: f.order
      };
    });

    // 4. Fetch documents for the specific language
    const { results: documents } = await c.env.DB.prepare(
      `SELECT id, folder_id as folderId, title, slug, translation_group_id as translationGroupId, language_code as languageCode FROM wiki_documents WHERE visibility = 'public' AND status = 'published' AND language_code = ?`
    ).bind(langCode).all();

    // 5. Fetch current document and its translations
    let currentDocument = null;
    let documentTranslations = [];
    
    if (currentSlug) {
      currentDocument = await c.env.DB.prepare(
        `SELECT id, title, slug, content_html as contentHtml, updated_at as updatedAt, translation_group_id as translationGroupId, language_code as languageCode FROM wiki_documents WHERE visibility = 'public' AND status = 'published' AND slug = ? AND language_code = ?`
      ).bind(currentSlug, langCode).first();
      
      if (currentDocument && currentDocument.translationGroupId) {
        const { results: transList } = await c.env.DB.prepare(
          `SELECT language_code as languageCode, slug FROM wiki_documents WHERE translation_group_id = ? AND visibility = 'public' AND status = 'published'`
        ).bind(currentDocument.translationGroupId).all();
        documentTranslations = transList || [];
      }
    }

    return c.json({
      success: true,
      data: {
        folders: processedFolders,
        documents: documents || [],
        currentDocument: currentDocument || null,
        currentLanguage: langCode,
        defaultLanguage: defaultLang,
        availableLanguages: activeLanguages || [],
        documentTranslations: documentTranslations
      }
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

// Serve media files from R2
publicApp.get('/:folder/:file', async (c) => {
  const folder = c.req.param('folder')
  const file = c.req.param('file')
  const objectKey = `${folder}/${file}`

  try {
    const object = await c.env.STORAGE.get(objectKey)

    if (object === null) {
      return c.text('Not Found', 404)
    }

    const headers = new Headers()
    object.writeHttpMetadata(headers)
    headers.set('etag', object.httpEtag)
    
    // Default Cache-Control for media
    headers.set('Cache-Control', 'public, max-age=31536000, immutable')

    return new Response(object.body, { headers })
  } catch (error: any) {
    return c.text('Error retrieving file', 500)
  }
})

export default publicApp
