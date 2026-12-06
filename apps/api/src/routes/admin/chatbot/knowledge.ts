/**
 * Chatbot Knowledge Base Routes
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { Env } from '../../../bindings';
import { getDb } from '../../../db';
import { authMiddleware } from '../../../middlewares/auth';
import { checkPermission } from '../../../middlewares/rbac';
import { logAuditAction } from '../../../utils/auditLogger';
import { KnowledgeService } from '../../../services/chatbot/knowledge.service';

const knowledgeApp = new Hono<{ Bindings: Env }>();
knowledgeApp.use('*', authMiddleware);

function getService(env: Env) {
  return new KnowledgeService(getDb(env.DB));
}

const CreateKnowledgeSchema = z.object({
  botId: z.string().min(1),
  sourceType: z.enum(['wiki', 'crm', 'upload', 'url']),
  sourceId: z.string().optional(),
  name: z.string().min(1).max(100),
});

const UpdateSyncSchema = z.object({
  syncStatus: z.enum(['pending', 'synced', 'error']),
});

knowledgeApp.get('/:botId', checkPermission('settings:view'), async (c) => {
  try {
    const service = getService(c.env);
    const botId = c.req.param('botId');
    const knowledge = await service.listKnowledgeForBot(botId);
    return c.json({ success: true, data: knowledge });
  } catch (err: any) {
    return c.json({ success: false, error_code: 'KNOWLEDGE_LIST_FAILED', message: err.message }, 500);
  }
});

knowledgeApp.post('/', checkPermission('settings:edit'), zValidator('json', CreateKnowledgeSchema), async (c) => {
  try {
    const service = getService(c.env);
    const body = c.req.valid('json');

    const source = await service.addKnowledge(body as any);

    const user = c.get('user') as { id?: string } | undefined;
    await logAuditAction(c, {
      userId: user?.id,
      action: 'create',
      resourceType: 'chatbot_knowledge',
      resourceId: source?.id,
      resourceTitle: body.name,
    });

    return c.json({ success: true, data: source }, 201);
  } catch (err: any) {
    return c.json({ success: false, error_code: 'KNOWLEDGE_ADD_FAILED', message: err.message }, 500);
  }
});

knowledgeApp.put('/:id/sync', checkPermission('settings:edit'), zValidator('json', UpdateSyncSchema), async (c) => {
  try {
    const service = getService(c.env);
    const id = c.req.param('id');
    const { syncStatus } = c.req.valid('json');

    const source = await service.updateSyncStatus(id, syncStatus);

    return c.json({ success: true, data: source });
  } catch (err: any) {
    return c.json({ success: false, error_code: 'KNOWLEDGE_SYNC_FAILED', message: err.message }, 500);
  }
});

knowledgeApp.delete('/:id', checkPermission('settings:edit'), async (c) => {
  try {
    const service = getService(c.env);
    const id = c.req.param('id');

    await service.removeKnowledge(id);

    const user = c.get('user') as { id?: string } | undefined;
    await logAuditAction(c, {
      userId: user?.id,
      action: 'delete',
      resourceType: 'chatbot_knowledge',
      resourceId: id,
    });

    return c.json({ success: true });
  } catch (err: any) {
    return c.json({ success: false, error_code: 'KNOWLEDGE_DELETE_FAILED', message: err.message }, 500);
  }
});

export default knowledgeApp;
