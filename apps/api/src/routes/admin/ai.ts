/**
 * WebbiOS Core AI Route (Controller Layer)
 *
 * Provides the API Kernel endpoints for AI operations.
 * All POST/PUT endpoints validate input via Zod (Coding Guidelines §4, §11).
 *
 * Endpoints:
 * - GET    /providers          — List providers
 * - POST   /providers          — Add provider
 * - PUT    /providers/:id      — Update provider
 * - DELETE /providers/:id      — Delete provider
 * - POST   /providers/:id/test — Test provider connection
 * - GET    /models             — List model configs
 * - POST   /models             — Add model config
 * - PUT    /models/:id         — Update model config
 * - DELETE /models/:id         — Delete model config
 * - PUT    /models/:id/default — Set default model
 * - POST   /chat               — AI chat (sync)
 * - POST   /chat/stream        — AI chat (SSE streaming)
 * - POST   /embed              — Generate embeddings
 * - GET    /catalog            — Get available models catalog
 */

import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { ulid } from 'ulid';
import { Env } from '../../bindings';
import { getDb } from '../../db';
import { authMiddleware } from '../../middlewares/auth';
import { checkPermission } from '../../middlewares/rbac';
import { logAuditAction } from '../../utils/auditLogger';
import { AiService } from '../../services/ai/ai.service';
import { MODEL_CATALOG } from '../../services/ai/model-catalog';

const aiApp = new Hono<{ Bindings: Env }>();

aiApp.use('*', authMiddleware);

/** Helper to instantiate the AI service with correct bindings */
function getAiService(env: Env) {
  const db = getDb(env.DB);
  return new AiService(db, env.JWT_SECRET, env.AI);
}

// ============================================================
// Zod Schemas (Coding Guidelines §4, §11)
// ============================================================

const CreateProviderSchema = z.object({
  provider: z.enum(['cloudflare', 'gemini']),
  displayName: z.string().min(1).max(100),
  credentials: z.union([
    z.object({
      accountId: z.string().min(1),
      apiToken: z.string().min(1),
    }),
    z.object({
      apiKey: z.string().min(1),
    }),
  ]),
});

const UpdateProviderSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
  isActive: z.boolean().optional(),
  credentials: z.union([
    z.object({
      accountId: z.string().min(1),
      apiToken: z.string().min(1),
    }),
    z.object({
      apiKey: z.string().min(1),
    }),
  ]).optional(),
});

const CreateModelConfigSchema = z.object({
  providerId: z.string().min(1),
  modelType: z.enum(['chat', 'embedding']),
  modelId: z.string().min(1),
  displayName: z.string().min(1).max(100),
  maxTokens: z.number().int().min(1).max(1000000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  dimensions: z.number().int().min(1).optional(),
});

const UpdateModelConfigSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
  maxTokens: z.number().int().min(1).max(1000000).optional(),
  temperature: z.number().min(0).max(2).optional(),
});

const ChatSchema = z.object({
  modelConfigId: z.string().min(1),
  messages: z.array(z.object({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.string().min(1),
  })).min(1),
  options: z.object({
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().min(1).max(1000000).optional(),
  }).optional(),
});

const EmbedSchema = z.object({
  texts: z.array(z.string().min(1)).min(1).max(100),
});

const SetDefaultSchema = z.object({
  modelType: z.enum(['chat', 'embedding']),
});

// ============================================================
// Provider Endpoints
// ============================================================

aiApp.get('/providers', checkPermission('settings:view'), async (c) => {
  try {
    const aiService = getAiService(c.env);
    const providers = await aiService.listProviders();
    return c.json({ success: true, data: providers });
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ success: false, error_code: 'AI_PROVIDERS_LIST_FAILED', message: errorMessage }, 500);
  }
});

aiApp.post('/providers', checkPermission('settings:edit'), zValidator('json', CreateProviderSchema), async (c) => {
  try {
    const aiService = getAiService(c.env);
    const body = c.req.valid('json');
    const id = ulid();

    const provider = await aiService.createProvider(id, body as any);

    const user = c.get('user') as { id?: string } | undefined;
    await logAuditAction(c, {
      userId: user?.id,
      action: 'create',
      resourceType: 'ai_provider',
      resourceId: id,
      resourceTitle: body.displayName,
    });

    return c.json({ success: true, data: provider }, 201);
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ success: false, error_code: 'AI_PROVIDER_CREATE_FAILED', message: errorMessage }, 500);
  }
});

aiApp.put('/providers/:id', checkPermission('settings:edit'), zValidator('json', UpdateProviderSchema), async (c) => {
  try {
    const aiService = getAiService(c.env);
    const providerId = c.req.param('id');
    const body = c.req.valid('json');

    const provider = await aiService.updateProvider(providerId, body as any);
    if (!provider) {
      return c.json({ success: false, error_code: 'PROVIDER_NOT_FOUND', message: 'Provider not found.' }, 404);
    }

    const user = c.get('user') as { id?: string } | undefined;
    await logAuditAction(c, {
      userId: user?.id,
      action: 'update',
      resourceType: 'ai_provider',
      resourceId: providerId,
    });

    return c.json({ success: true, data: provider });
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ success: false, error_code: 'AI_PROVIDER_UPDATE_FAILED', message: errorMessage }, 500);
  }
});

aiApp.delete('/providers/:id', checkPermission('settings:edit'), async (c) => {
  try {
    const aiService = getAiService(c.env);
    const providerId = c.req.param('id');

    await aiService.deleteProvider(providerId);

    const user = c.get('user') as { id?: string } | undefined;
    await logAuditAction(c, {
      userId: user?.id,
      action: 'delete',
      resourceType: 'ai_provider',
      resourceId: providerId,
    });

    return c.json({ success: true });
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ success: false, error_code: 'AI_PROVIDER_DELETE_FAILED', message: errorMessage }, 500);
  }
});

aiApp.post('/providers/:id/test', checkPermission('settings:edit'), async (c) => {
  try {
    const aiService = getAiService(c.env);
    const providerId = c.req.param('id');
    const result = await aiService.testProviderConnection(providerId);
    return c.json({ success: true, data: result });
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ success: false, error_code: 'AI_PROVIDER_TEST_FAILED', message: errorMessage }, 500);
  }
});

// ============================================================
// Model Config Endpoints
// ============================================================

aiApp.get('/models', checkPermission('settings:view'), async (c) => {
  try {
    const aiService = getAiService(c.env);
    const modelType = c.req.query('type');
    const models = await aiService.listModelConfigs(modelType);
    return c.json({ success: true, data: models });
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ success: false, error_code: 'AI_MODELS_LIST_FAILED', message: errorMessage }, 500);
  }
});

aiApp.post('/models', checkPermission('settings:edit'), zValidator('json', CreateModelConfigSchema), async (c) => {
  try {
    const aiService = getAiService(c.env);
    const body = c.req.valid('json');
    const id = ulid();

    const modelConfig = await aiService.createModelConfig(id, body as any);

    const user = c.get('user') as { id?: string } | undefined;
    await logAuditAction(c, {
      userId: user?.id,
      action: 'create',
      resourceType: 'ai_model_config',
      resourceId: id,
      resourceTitle: body.displayName,
    });

    return c.json({ success: true, data: modelConfig }, 201);
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ success: false, error_code: 'AI_MODEL_CREATE_FAILED', message: errorMessage }, 500);
  }
});

aiApp.put('/models/:id', checkPermission('settings:edit'), zValidator('json', UpdateModelConfigSchema), async (c) => {
  try {
    const aiService = getAiService(c.env);
    const configId = c.req.param('id');
    const body = c.req.valid('json');

    const modelConfig = await aiService.updateModelConfig(configId, body);
    if (!modelConfig) {
      return c.json({ success: false, error_code: 'MODEL_CONFIG_NOT_FOUND', message: 'Model config not found.' }, 404);
    }

    return c.json({ success: true, data: modelConfig });
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ success: false, error_code: 'AI_MODEL_UPDATE_FAILED', message: errorMessage }, 500);
  }
});

aiApp.delete('/models/:id', checkPermission('settings:edit'), async (c) => {
  try {
    const aiService = getAiService(c.env);
    const configId = c.req.param('id');

    await aiService.deleteModelConfig(configId);

    const user = c.get('user') as { id?: string } | undefined;
    await logAuditAction(c, {
      userId: user?.id,
      action: 'delete',
      resourceType: 'ai_model_config',
      resourceId: configId,
    });

    return c.json({ success: true });
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ success: false, error_code: 'AI_MODEL_DELETE_FAILED', message: errorMessage }, 500);
  }
});

aiApp.put('/models/:id/default', checkPermission('settings:edit'), zValidator('json', SetDefaultSchema), async (c) => {
  try {
    const aiService = getAiService(c.env);
    const configId = c.req.param('id');
    const { modelType } = c.req.valid('json');

    const modelConfig = await aiService.setDefaultModel(configId, modelType);

    const user = c.get('user') as { id?: string } | undefined;
    await logAuditAction(c, {
      userId: user?.id,
      action: 'update',
      resourceType: 'ai_model_config',
      resourceId: configId,
      resourceTitle: `Set default ${modelType}`,
    });

    return c.json({ success: true, data: modelConfig });
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ success: false, error_code: 'AI_SET_DEFAULT_FAILED', message: errorMessage }, 500);
  }
});

// ============================================================
// AI Kernel Operations
// ============================================================

aiApp.post('/chat', checkPermission('dashboard:view'), zValidator('json', ChatSchema), async (c) => {
  try {
    const aiService = getAiService(c.env);
    const { modelConfigId, messages, options } = c.req.valid('json');

    const response = await aiService.chat(modelConfigId, messages as any, options);
    return c.json({ success: true, data: response });
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ success: false, error_code: 'AI_CHAT_FAILED', message: errorMessage }, 500);
  }
});

aiApp.post('/chat/stream', checkPermission('dashboard:view'), zValidator('json', ChatSchema), async (c) => {
  try {
    const aiService = getAiService(c.env);
    const { modelConfigId, messages, options } = c.req.valid('json');

    const stream = await aiService.chatStream(modelConfigId, messages as any, options);

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      },
    });
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ success: false, error_code: 'AI_CHAT_STREAM_FAILED', message: errorMessage }, 500);
  }
});

aiApp.post('/embed', checkPermission('dashboard:view'), zValidator('json', EmbedSchema), async (c) => {
  try {
    const aiService = getAiService(c.env);
    const { texts } = c.req.valid('json');

    const response = await aiService.embed(texts);
    return c.json({ success: true, data: response });
  } catch (err: unknown) {
    const errorMessage = err instanceof Error ? err.message : 'Unknown error';
    return c.json({ success: false, error_code: 'AI_EMBED_FAILED', message: errorMessage }, 500);
  }
});

// ============================================================
// Catalog (no auth needed for this — informational only)
// ============================================================

aiApp.get('/catalog', checkPermission('settings:view'), async (c) => {
  return c.json({ success: true, data: MODEL_CATALOG });
});

export default aiApp;
