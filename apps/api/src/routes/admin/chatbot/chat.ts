/**
 * Chatbot Interaction Routes
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { Env } from '../../../bindings';
import { getDb } from '../../../db';
import { authMiddleware } from '../../../middlewares/auth';
import { checkPermission } from '../../../middlewares/rbac';
import { ChatService } from '../../../services/chatbot/chat.service';
import { AiService } from '../../../services/ai/ai.service';
import { RagService } from '../../../services/chatbot/rag.service';
import { rateLimiter, getClientIdentifier } from '../../../middlewares/rate-limiter';

const chatApp = new Hono<{ Bindings: Env }>();

// Depending on the bot visibility, chat might be public, but for admin preview we require auth
// We can apply conditional middleware if needed, but for MVP let's secure it.
chatApp.use('*', authMiddleware, checkPermission('dashboard:view'));

function getService(env: Env) {
  const db = getDb(env.DB);
  const aiService = new AiService(db, env.JWT_SECRET, env.AI);
  // Note: Cast env.VECTOR_INDEX since it's added to Env type
  const ragService = new RagService(db, aiService, env.VECTOR_INDEX);
  return new ChatService(db, aiService, ragService);
}

const InitSessionSchema = z.object({
  botId: z.string().min(1),
  visitorId: z.string().optional(), // For public widget
});

const SendMessageSchema = z.object({
  sessionId: z.string().min(1),
  message: z.string()
    .min(2, 'Tin nhắn quá ngắn. Vui lòng nhập ít nhất 2 ký tự.')
    .max(2000, 'Tin nhắn quá dài. Vui lòng nhập tối đa 2000 ký tự.'),
});

// Rate limiters
const createSessionLimiter = rateLimiter({ maxRequests: 5, windowSeconds: 60 }, getClientIdentifier);
const sendMessageLimiter = rateLimiter({ maxRequests: 30, windowSeconds: 60 }, getClientIdentifier);

chatApp.post('/session', createSessionLimiter, zValidator('json', InitSessionSchema), async (c) => {
  try {
    const service = getService(c.env);
    const { botId, visitorId } = c.req.valid('json');
    const user = c.get('user') as { id?: string } | undefined;

    const sessionId = await service.createSession(botId, user?.id, visitorId);
    return c.json({ success: true, data: { sessionId } });
  } catch (err: any) {
    return c.json({ success: false, error_code: 'SESSION_CREATE_FAILED', message: err.message }, 500);
  }
});

chatApp.get('/session/:sessionId/history', async (c) => {
  try {
    const service = getService(c.env);
    const sessionId = c.req.param('sessionId');
    const history = await service.getSessionHistory(sessionId);
    return c.json({ success: true, data: history });
  } catch (err: any) {
    return c.json({ success: false, error_code: 'HISTORY_FETCH_FAILED', message: err.message }, 500);
  }
});

chatApp.post('/message', sendMessageLimiter, zValidator('json', SendMessageSchema), async (c) => {
  try {
    const service = getService(c.env);
    const { sessionId, message } = c.req.valid('json');

    const response = await service.processChat(sessionId, message);
    return c.json({ success: true, data: response });
  } catch (err: any) {
    return c.json({ success: false, error_code: 'CHAT_PROCESS_FAILED', message: err.message }, 500);
  }
});

export default chatApp;
