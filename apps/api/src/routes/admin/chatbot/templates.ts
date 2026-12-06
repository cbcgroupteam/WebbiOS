import { Hono } from 'hono';
import { Env } from '../../../../bindings';
import { drizzle } from 'drizzle-orm/d1';
import { wbChatbotTemplates } from '@webbios/db';
import { eq } from 'drizzle-orm';
import { authMiddleware } from '../../../middlewares/auth';
import { checkPermission } from '../../../middlewares/rbac';

const templatesApp = new Hono<{ Bindings: Env }>();

templatesApp.use('*', authMiddleware, checkPermission('settings:view'));

/**
 * GET /api/admin/chatbot/templates
 * Lấy danh sách chatbot templates
 */
templatesApp.get('/', async (c) => {
  const db = drizzle(c.env.DB);
  const templates = await db.select().from(wbChatbotTemplates).all();

  // Parse JSON translations safely and return
  const data = templates.map((t) => {
    let parsedTranslations = null;
    if (t.translations) {
      try {
        parsedTranslations = typeof t.translations === 'string' ? JSON.parse(t.translations) : t.translations;
      } catch (e) {
        console.error('Failed to parse translations for template', t.id);
      }
    }
    return {
      ...t,
      translations: parsedTranslations,
    };
  });

  return c.json({
    success: true,
    data: data,
  });
});

export default templatesApp;
