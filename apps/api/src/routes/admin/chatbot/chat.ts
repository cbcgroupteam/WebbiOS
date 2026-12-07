/**
 * Chatbot Interaction Routes
 */

import { Context, Hono, MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { Env } from '../../../bindings';
import { getDb } from '../../../db';
import { authMiddleware } from '../../../middlewares/auth';
import { checkPermission } from '../../../middlewares/rbac';
import { createBodyLimitMiddleware } from '../../../middlewares/body-limit';
import { ChatService } from '../../../services/chatbot/chat.service';
import { AiService } from '../../../services/ai/ai.service';
import { RagService } from '../../../services/chatbot/rag.service';
import {
  AuthenticatedActorContext,
  rateLimiter,
  getClientIdentifier,
  resolveAuthenticatedUserId,
} from '../../../middlewares/rate-limiter';

export const MAX_CHAT_BODY_BYTES = 32 * 1024; // 32 KiB
export const MAX_CHAT_JSON_DEPTH = 10;

const JSON_CONTENT_TYPE_RE = /^application\/([a-z0-9.-]+\+)?json(;\s*[a-zA-Z0-9-]+=[^;]+)*$/;

type ChatAuthUser = AuthenticatedActorContext;

const chatApp = new Hono<{ Bindings: Env; Variables: { user?: ChatAuthUser } }>();

// Depending on the bot visibility, chat might be public, but for admin preview we require auth
// We can apply conditional middleware if needed, but for MVP let's secure it.
chatApp.use('*', authMiddleware, checkPermission('dashboard:view'));

const chatBodyLimit = createBodyLimitMiddleware({
  maxBytes: MAX_CHAT_BODY_BYTES,
  mode: 'json',
  maxJsonDepth: MAX_CHAT_JSON_DEPTH,
});

const chatPreZodGuard: MiddlewareHandler = async (c, next) => {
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
  const db = getDb(env.DB);
  const aiService = new AiService(db, env.JWT_SECRET, env.AI);
  // Note: Cast env.VECTOR_INDEX since it's added to Env type
  const ragService = new RagService(db, aiService, env.VECTOR_INDEX);
  return new ChatService(db, aiService, ragService);
}

const InitSessionSchema = z.object({
  botId: z.string().min(1).max(128),
  // F-R13-05: Preserve pre-R13 optional empty string compatibility (nullable non-auth metadata column only)
  visitorId: z.string().max(128).optional(), // For public widget
});

const SendMessageSchema = z.object({
  sessionId: z.string().min(1).max(128),
  message: z.string()
    .min(2, 'Tin nhắn quá ngắn. Vui lòng nhập ít nhất 2 ký tự.')
    .max(2000, 'Tin nhắn quá dài. Vui lòng nhập tối đa 2000 ký tự.'),
});

// Rate limiters (ordering preserved: auth -> RBAC -> rateLimiter -> body-limit -> pre-Zod -> zValidator)
const createSessionLimiter = rateLimiter({ maxRequests: 5, windowSeconds: 60 }, getClientIdentifier);
const sendMessageLimiter = rateLimiter({ maxRequests: 30, windowSeconds: 60 }, getClientIdentifier);

chatApp.post(
  '/session',
  createSessionLimiter,
  chatBodyLimit,
  chatPreZodGuard,
  zValidator('json', InitSessionSchema, sanitizedZodHook),
  async (c) => {
    try {
      const service = getService(c.env);
      const { botId, visitorId } = c.req.valid('json');
      const actorUserId = resolveAuthenticatedUserId(c);

      const sessionId = await service.createSession(botId, actorUserId, visitorId);
      return c.json({ success: true, data: { sessionId } });
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'SESSION_CREATE_FAILED',
          error: 'Failed to create chat session',
          message: 'Failed to create chat session',
        },
        500
      );
    }
  }
);

chatApp.get('/session/:sessionId/history', async (c) => {
  const sessionId = c.req.param('sessionId') ?? '';
  if (!sessionId || sessionId.length > 128) {
    return c.json(
      { success: false, error_code: 'INVALID_ID', error: 'Invalid session ID', message: 'Invalid session ID' },
      400
    );
  }
  try {
    const service = getService(c.env);
    const history = await service.getSessionHistory(sessionId);
    return c.json({ success: true, data: history });
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'HISTORY_FETCH_FAILED',
        error: 'Failed to load chat session history',
        message: 'Failed to load chat session history',
      },
      500
    );
  }
});

chatApp.post(
  '/message',
  sendMessageLimiter,
  chatBodyLimit,
  chatPreZodGuard,
  zValidator('json', SendMessageSchema, sanitizedZodHook),
  async (c) => {
    try {
      const service = getService(c.env);
      const { sessionId, message } = c.req.valid('json');

      const response = await service.processChat(sessionId, message);
      return c.json({ success: true, data: response });
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'CHAT_PROCESS_FAILED',
          error: 'Failed to process chat message',
          message: 'Failed to process chat message',
        },
        500
      );
    }
  }
);

export default chatApp;
