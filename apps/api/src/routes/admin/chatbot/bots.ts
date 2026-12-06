/**
 * Chatbot Profile Routes
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { Env } from '../../../bindings';
import { getDb } from '../../../db';
import { authMiddleware } from '../../../middlewares/auth';
import { checkPermission } from '../../../middlewares/rbac';
import { logAuditAction } from '../../../utils/auditLogger';
import { BotProfileService } from '../../../services/chatbot/bot.service';

const botsApp = new Hono<{ Bindings: Env }>();
botsApp.use('*', authMiddleware);

function getService(env: Env) {
  return new BotProfileService(getDb(env.DB));
}

const CreateBotSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().optional(),
  type: z.enum(['public', 'internal']).optional(),
  chatModelConfigId: z.string().optional(),
  systemPrompt: z.string().optional(),
  welcomeMessage: z.string().optional(),
  tone: z.string().optional(),
  themeColor: z.string().optional(),
  avatarUrl: z.string().optional(),
  position: z.string().optional(),
  visibility: z.string().optional(),
  allowedRoles: z.array(z.string()).optional(),
});

const UpdateBotSchema = CreateBotSchema.partial().extend({
  isActive: z.boolean().optional(),
});

botsApp.get('/', checkPermission('dashboard:view'), async (c) => {
  try {
    const service = getService(c.env);
    const profiles = await service.listProfiles();
    return c.json({ success: true, data: profiles });
  } catch (err: any) {
    return c.json({ success: false, error_code: 'BOT_LIST_FAILED', message: err.message }, 500);
  }
});

botsApp.post('/', checkPermission('settings:edit'), zValidator('json', CreateBotSchema), async (c) => {
  try {
    const service = getService(c.env);
    const body = c.req.valid('json');
    const user = c.get('user') as { id?: string } | undefined;

    const profile = await service.createProfile({
      ...(body as any),
      createdBy: user?.id,
    });

    await logAuditAction(c, {
      userId: user?.id,
      action: 'create',
      resourceType: 'chatbot_profile',
      resourceId: profile?.id,
      resourceTitle: body.name,
    });

    return c.json({ success: true, data: profile }, 201);
  } catch (err: any) {
    return c.json({ success: false, error_code: 'BOT_CREATE_FAILED', message: err.message }, 500);
  }
});

botsApp.put('/:id', checkPermission('settings:edit'), zValidator('json', UpdateBotSchema), async (c) => {
  try {
    const service = getService(c.env);
    const id = c.req.param('id');
    const body = c.req.valid('json');

    const profile = await service.updateProfile(id, body);
    if (!profile) {
      return c.json({ success: false, error_code: 'BOT_NOT_FOUND', message: 'Bot not found.' }, 404);
    }

    const user = c.get('user') as { id?: string } | undefined;
    await logAuditAction(c, {
      userId: user?.id,
      action: 'update',
      resourceType: 'chatbot_profile',
      resourceId: id,
    });

    return c.json({ success: true, data: profile });
  } catch (err: any) {
    return c.json({ success: false, error_code: 'BOT_UPDATE_FAILED', message: err.message }, 500);
  }
});

botsApp.delete('/:id', checkPermission('settings:edit'), async (c) => {
  try {
    const service = getService(c.env);
    const id = c.req.param('id');

    await service.deleteProfile(id);

    const user = c.get('user') as { id?: string } | undefined;
    await logAuditAction(c, {
      userId: user?.id,
      action: 'delete',
      resourceType: 'chatbot_profile',
      resourceId: id,
    });

    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ success: false, error_code: 'BOT_DELETE_FAILED', message: err.message }, 500);
  }
});

export default botsApp;
