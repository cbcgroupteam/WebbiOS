/**
 * Chatbot Knowledge Base Routes
 */

import { Context, Hono, MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { Env } from '../../../bindings';
import { getDb } from '../../../db';
import { authMiddleware } from '../../../middlewares/auth';
import { checkPermission } from '../../../middlewares/rbac';
import { createBodyLimitMiddleware } from '../../../middlewares/body-limit';
import { resolveAuditActorMetadata } from '../../../middlewares/rate-limiter';
import { logAuditAction } from '../../../utils/auditLogger';
import { KnowledgeService } from '../../../services/chatbot/knowledge.service';

export const MAX_KNOWLEDGE_BODY_BYTES = 32 * 1024; // 32 KiB
export const MAX_KNOWLEDGE_JSON_DEPTH = 10;

const JSON_CONTENT_TYPE_RE = /^application\/([a-z0-9.-]+\+)?json(;\s*[a-zA-Z0-9-]+=[^;]+)*$/;

type KnowledgeAuthUser = {
  id?: string;
  sub?: string;
  role?: string;
};

const knowledgeApp = new Hono<{ Bindings: Env; Variables: { user?: KnowledgeAuthUser } }>();
knowledgeApp.use('*', authMiddleware);

const knowledgeBodyLimit = createBodyLimitMiddleware({
  maxBytes: MAX_KNOWLEDGE_BODY_BYTES,
  mode: 'json',
  maxJsonDepth: MAX_KNOWLEDGE_JSON_DEPTH,
});

const knowledgePreZodGuard: MiddlewareHandler = async (c, next) => {
  const contentType = (c.req.header('content-type') || '').trim();
  if (!contentType || !JSON_CONTENT_TYPE_RE.test(contentType)) {
    return c.json(
      {
        success: false,
        error_code: 'UNSUPPORTED_MEDIA_TYPE',
        error: 'Content-Type must be application/json',
        message: 'Content-Type must be application/json',
      },
      415
    );
  }

  let parsed: unknown;
  try {
    parsed = await c.req.json();
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'INVALID_JSON_BODY',
        error: 'Malformed JSON request body',
        message: 'Malformed JSON request body',
      },
      400
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return c.json(
      {
        success: false,
        error_code: 'INVALID_REQUEST_BODY',
        error: 'JSON request body must be an object',
        message: 'JSON request body must be an object',
      },
      400
    );
  }

  await next();
};

function sanitizedZodHook(result: { success: boolean; error?: z.ZodError }, c: Context) {
  if (!result.success) {
    const issues = (result.error?.issues ?? []).slice(0, 10).map((issue) => ({
      path: issue.path.map(String).join('.') || 'body',
      code: issue.code,
      message: issue.code === 'invalid_enum_value' ? 'Invalid enum value' : issue.message,
    }));
    const firstMsg = issues[0]?.message || 'Invalid request payload';
    return c.json(
      {
        success: false,
        error_code: 'VALIDATION_ERROR',
        error: firstMsg,
        message: firstMsg,
        issues,
      },
      400
    );
  }
  return undefined;
}

function getService(env: Env) {
  return new KnowledgeService(getDb(env.DB));
}

const CreateKnowledgeSchema = z.object({
  botId: z.string().min(1).max(128),
  sourceType: z.enum(['wiki', 'crm', 'upload', 'url']),
  // F-R13-05: Preserve pre-R13 optional empty string compatibility (nullable non-auth metadata column only)
  sourceId: z.string().max(128).optional(),
  name: z.string().min(1).max(100),
});

const UpdateSyncSchema = z.object({
  syncStatus: z.enum(['pending', 'synced', 'error']),
});

knowledgeApp.get('/:botId', checkPermission('settings:view'), async (c) => {
  const botId = c.req.param('botId') ?? '';
  if (!botId || botId.length > 128) {
    return c.json(
      { success: false, error_code: 'INVALID_ID', error: 'Invalid bot ID', message: 'Invalid bot ID' },
      400
    );
  }
  try {
    const service = getService(c.env);
    const knowledge = await service.listKnowledgeForBot(botId);
    return c.json({ success: true, data: knowledge });
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'KNOWLEDGE_LIST_FAILED',
        error: 'Failed to list knowledge sources',
        message: 'Failed to list knowledge sources',
      },
      500
    );
  }
});

knowledgeApp.post(
  '/',
  checkPermission('settings:edit'),
  knowledgeBodyLimit,
  knowledgePreZodGuard,
  zValidator('json', CreateKnowledgeSchema, sanitizedZodHook),
  async (c) => {
    try {
      const service = getService(c.env);
      const body = c.req.valid('json');

      const source = await service.addKnowledge(body as any);

      const actorAudit = resolveAuditActorMetadata(c);
      await logAuditAction(c, {
        ...actorAudit,
        action: 'create',
        resourceType: 'chatbot_knowledge',
        resourceId: source?.id,
        resourceTitle: body.name,
      });

      return c.json({ success: true, data: source }, 201);
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'KNOWLEDGE_ADD_FAILED',
          error: 'Failed to add knowledge source',
          message: 'Failed to add knowledge source',
        },
        500
      );
    }
  }
);

knowledgeApp.put(
  '/:id/sync',
  checkPermission('settings:edit'),
  knowledgeBodyLimit,
  knowledgePreZodGuard,
  zValidator('json', UpdateSyncSchema, sanitizedZodHook),
  async (c) => {
    const id = c.req.param('id') ?? '';
    if (!id || id.length > 128) {
      return c.json(
        { success: false, error_code: 'INVALID_ID', error: 'Invalid knowledge source ID', message: 'Invalid knowledge source ID' },
        400
      );
    }
    try {
      const service = getService(c.env);
      const { syncStatus } = c.req.valid('json');

      const source = await service.updateSyncStatus(id, syncStatus);

      return c.json({ success: true, data: source });
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'KNOWLEDGE_SYNC_FAILED',
          error: 'Failed to update knowledge sync status',
          message: 'Failed to update knowledge sync status',
        },
        500
      );
    }
  }
);

knowledgeApp.delete('/:id', checkPermission('settings:edit'), async (c) => {
  const id = c.req.param('id') ?? '';
  if (!id || id.length > 128) {
    return c.json(
      { success: false, error_code: 'INVALID_ID', error: 'Invalid knowledge source ID', message: 'Invalid knowledge source ID' },
      400
    );
  }
  try {
    const service = getService(c.env);

    await service.removeKnowledge(id);

    const actorAudit = resolveAuditActorMetadata(c);
    await logAuditAction(c, {
      ...actorAudit,
      action: 'delete',
      resourceType: 'chatbot_knowledge',
      resourceId: id,
    });

    return c.json({ success: true });
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'KNOWLEDGE_DELETE_FAILED',
        error: 'Failed to delete knowledge source',
        message: 'Failed to delete knowledge source',
      },
      500
    );
  }
});

export default knowledgeApp;
