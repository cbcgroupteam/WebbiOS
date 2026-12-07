/**
 * Chatbot Profile Routes
 */

import { Context, Hono, MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { Env } from '../../../bindings';
import { getDb } from '../../../db';
import { authMiddleware } from '../../../middlewares/auth';
import { checkPermission } from '../../../middlewares/rbac';
import { createBodyLimitMiddleware } from '../../../middlewares/body-limit';
import { resolveAuditActorMetadata, resolveAuthenticatedUserId } from '../../../middlewares/rate-limiter';
import { logAuditAction } from '../../../utils/auditLogger';
import { BotProfileService } from '../../../services/chatbot/bot.service';

export const MAX_BOT_BODY_BYTES = 32 * 1024; // 32 KiB
export const MAX_BOT_JSON_DEPTH = 10;
export const MAX_BOT_ALLOWED_ROLES = 50;

const JSON_CONTENT_TYPE_RE = /^application\/([a-z0-9.-]+\+)?json(;\s*[a-zA-Z0-9-]+=[^;]+)*$/;

type BotAuthUser = {
  id?: string;
  sub?: string;
  role?: string;
};

const botsApp = new Hono<{ Bindings: Env; Variables: { user?: BotAuthUser } }>();
botsApp.use('*', authMiddleware);

const botBodyLimit = createBodyLimitMiddleware({
  maxBytes: MAX_BOT_BODY_BYTES,
  mode: 'json',
  maxJsonDepth: MAX_BOT_JSON_DEPTH,
});

const botPreZodGuard: MiddlewareHandler = async (c, next) => {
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

  const allowedRoles = (parsed as Record<string, unknown>).allowedRoles;
  if (Array.isArray(allowedRoles) && allowedRoles.length > MAX_BOT_ALLOWED_ROLES) {
    const msg = `Field "allowedRoles" exceeds maximum allowed length of ${MAX_BOT_ALLOWED_ROLES}`;
    return c.json(
      {
        success: false,
        error_code: 'ARRAY_LIMIT_EXCEEDED',
        error: msg,
        message: msg,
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
  return new BotProfileService(getDb(env.DB));
}

// Keep optional empty strings (`min(0)`) for BotBuilderPage.tsx compatibility while bounding max lengths
const CreateBotSchema = z.object({
  name: z.string().min(1).max(100),
  description: z.string().max(1000).optional(),
  type: z.enum(['public', 'internal']).optional(),
  chatModelConfigId: z.string().max(128).optional(),
  systemPrompt: z.string().max(8000).optional(),
  welcomeMessage: z.string().max(1000).optional(),
  tone: z.string().max(64).optional(),
  themeColor: z.string().max(32).optional(),
  avatarUrl: z.string().max(2048).optional(),
  position: z.string().max(32).optional(),
  visibility: z.string().max(32).optional(),
  allowedRoles: z.array(z.string().min(1).max(64)).max(MAX_BOT_ALLOWED_ROLES).optional(),
});

const UpdateBotSchema = CreateBotSchema.partial().extend({
  isActive: z.boolean().optional(),
});

botsApp.get('/', checkPermission('dashboard:view'), async (c) => {
  try {
    const service = getService(c.env);
    const profiles = await service.listProfiles();
    return c.json({ success: true, data: profiles });
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'BOT_LIST_FAILED',
        error: 'Failed to list bot profiles',
        message: 'Failed to list bot profiles',
      },
      500
    );
  }
});

botsApp.post(
  '/',
  checkPermission('settings:edit'),
  botBodyLimit,
  botPreZodGuard,
  zValidator('json', CreateBotSchema, sanitizedZodHook),
  async (c) => {
    try {
      const service = getService(c.env);
      const body = c.req.valid('json');
      const actorUserId = resolveAuthenticatedUserId(c);
      const actorAudit = resolveAuditActorMetadata(c);

      const profile = await service.createProfile({
        ...(body as any),
        createdBy: actorUserId,
      });

      await logAuditAction(c, {
        ...actorAudit,
        action: 'create',
        resourceType: 'chatbot_profile',
        resourceId: profile?.id,
        resourceTitle: body.name,
      });

      return c.json({ success: true, data: profile }, 201);
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'BOT_CREATE_FAILED',
          error: 'Failed to create bot profile',
          message: 'Failed to create bot profile',
        },
        500
      );
    }
  }
);

botsApp.put(
  '/:id',
  checkPermission('settings:edit'),
  botBodyLimit,
  botPreZodGuard,
  zValidator('json', UpdateBotSchema, sanitizedZodHook),
  async (c) => {
    const id = c.req.param('id') ?? '';
    if (!id || id.length > 128) {
      return c.json(
        { success: false, error_code: 'INVALID_ID', error: 'Invalid bot ID', message: 'Invalid bot ID' },
        400
      );
    }
    try {
      const service = getService(c.env);
      const body = c.req.valid('json');

      const profile = await service.updateProfile(id, body);
      if (!profile) {
        return c.json(
          { success: false, error_code: 'BOT_NOT_FOUND', error: 'Bot not found.', message: 'Bot not found.' },
          404
        );
      }

      const actorAudit = resolveAuditActorMetadata(c);
      await logAuditAction(c, {
        ...actorAudit,
        action: 'update',
        resourceType: 'chatbot_profile',
        resourceId: id,
      });

      return c.json({ success: true, data: profile });
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'BOT_UPDATE_FAILED',
          error: 'Failed to update bot profile',
          message: 'Failed to update bot profile',
        },
        500
      );
    }
  }
);

botsApp.delete('/:id', checkPermission('settings:edit'), async (c) => {
  const id = c.req.param('id') ?? '';
  if (!id || id.length > 128) {
    return c.json(
      { success: false, error_code: 'INVALID_ID', error: 'Invalid bot ID', message: 'Invalid bot ID' },
      400
    );
  }
  try {
    const service = getService(c.env);

    await service.deleteProfile(id);

    const actorAudit = resolveAuditActorMetadata(c);
    await logAuditAction(c, {
      ...actorAudit,
      action: 'delete',
      resourceType: 'chatbot_profile',
      resourceId: id,
    });

    return c.json({ success: true });
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'BOT_DELETE_FAILED',
        error: 'Failed to delete bot profile',
        message: 'Failed to delete bot profile',
      },
      500
    );
  }
});

export default botsApp;
