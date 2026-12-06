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

import { Context, Hono, MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { ulid } from 'ulid';
import { Env } from '../../bindings';
import { getDb } from '../../db';
import { authMiddleware } from '../../middlewares/auth';
import { checkPermission } from '../../middlewares/rbac';
import { createBodyLimitMiddleware } from '../../middlewares/body-limit';
import { logAuditAction } from '../../utils/auditLogger';
import { AiService } from '../../services/ai/ai.service';
import { MODEL_CATALOG } from '../../services/ai/model-catalog';

export const MAX_AI_CRUD_BODY_BYTES = 32 * 1024; // 32 KiB
export const MAX_AI_OPERATION_BODY_BYTES = 256 * 1024; // 256 KiB
export const MAX_AI_JSON_DEPTH = 10;
export const MAX_AI_CHAT_MESSAGES = 50;
export const MAX_AI_EMBED_TEXTS = 100;

const JSON_CONTENT_TYPE_RE = /^application\/([a-z0-9.-]+\+)?json(;\s*[a-zA-Z0-9-]+=[^;]+)*$/;
const REDACTED_FIELD_RE = /credential|secret|token|apikey|api_key|password|authorization/i;

type AiAuthUser = {
  id?: string;
  sub?: string;
  role?: string;
  authType?: 'jwt' | 'api_key';
  scopes?: string[];
};

const aiApp = new Hono<{ Bindings: Env; Variables: { user?: AiAuthUser } }>();

aiApp.use('*', authMiddleware);

const aiCrudBodyLimit = createBodyLimitMiddleware({
  maxBytes: MAX_AI_CRUD_BODY_BYTES,
  mode: 'json',
  maxJsonDepth: MAX_AI_JSON_DEPTH,
});

const aiOperationBodyLimit = createBodyLimitMiddleware({
  maxBytes: MAX_AI_OPERATION_BODY_BYTES,
  mode: 'json',
  maxJsonDepth: MAX_AI_JSON_DEPTH,
});

function createAiPreZodGuard(arrayLimits?: Record<string, number>): MiddlewareHandler {
  return async (c, next) => {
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

    if (arrayLimits) {
      const record = parsed as Record<string, unknown>;
      for (const [field, maxLen] of Object.entries(arrayLimits)) {
        const val = record[field];
        if (Array.isArray(val) && val.length > maxLen) {
          const msg = `Field "${field}" exceeds maximum allowed length of ${maxLen}`;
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
      }
    }

    await next();
  };
}

const aiCrudPreZodGuard = createAiPreZodGuard();
const aiChatPreZodGuard = createAiPreZodGuard({ messages: MAX_AI_CHAT_MESSAGES });
const aiEmbedPreZodGuard = createAiPreZodGuard({ texts: MAX_AI_EMBED_TEXTS });

function sanitizedZodHook(result: { success: boolean; error?: z.ZodError }, c: Context) {
  if (!result.success) {
    const issues = (result.error?.issues ?? []).slice(0, 10).map((issue) => {
      const pathParts = issue.path.map(String);
      const pathStr = pathParts.join('.');
      const isSensitive = pathParts.some((seg) => REDACTED_FIELD_RE.test(seg));
      return {
        path: pathStr || 'body',
        code: issue.code,
        message: isSensitive
          ? 'Invalid credential field'
          : issue.code === 'invalid_enum_value'
            ? 'Invalid enum value'
            : issue.message,
      };
    });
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

function isValidResourceId(id: string): boolean {
  return id.length >= 1 && id.length <= 128;
}

/**
 * F-R13-02: Strip encrypted credentials blob at controller layer while preserving
 * all public provider fields and setting `hasCredentials` to match `listProviders()` & SDK `AiProvider`.
 */
function sanitizeProviderResponse<T extends Record<string, unknown>>(provider: T) {
  const { credentialsEnc, ...rest } = provider;
  return {
    ...rest,
    hasCredentials: Boolean(credentialsEnc),
  };
}

function clientAbortedResponse(): Response {
  return new Response(
    JSON.stringify({
      success: false,
      error_code: 'CLIENT_ABORTED',
      error: 'Client aborted request',
      message: 'Client aborted request',
    }),
    {
      status: 499,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      },
    }
  );
}

/** Helper to instantiate the AI service with correct bindings */
function getAiService(env: Env) {
  const db = getDb(env.DB);
  return new AiService(db, env.JWT_SECRET, env.AI);
}

// ============================================================
// Zod Schemas (Coding Guidelines §4, §11 + Batch B Hardening)
// ============================================================

const CredentialsSchema = z.union([
  z.object({
    accountId: z.string().min(1).max(128),
    apiToken: z.string().min(1).max(512),
  }),
  z.object({
    apiKey: z.string().min(1).max(512),
  }),
]);

const CreateProviderSchema = z.object({
  provider: z.enum(['cloudflare', 'gemini']),
  displayName: z.string().min(1).max(100),
  credentials: CredentialsSchema,
});

const UpdateProviderSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
  isActive: z.boolean().optional(),
  credentials: CredentialsSchema.optional(),
});

const CreateModelConfigSchema = z.object({
  providerId: z.string().min(1).max(128),
  modelType: z.enum(['chat', 'embedding']),
  modelId: z.string().min(1).max(128),
  displayName: z.string().min(1).max(100),
  maxTokens: z.number().int().min(1).max(1000000).optional(),
  temperature: z.number().min(0).max(2).optional(),
  dimensions: z.number().int().min(1).max(16384).optional(),
});

const UpdateModelConfigSchema = z.object({
  displayName: z.string().min(1).max(100).optional(),
  maxTokens: z.number().int().min(1).max(1000000).optional(),
  temperature: z.number().min(0).max(2).optional(),
});

const ChatSchema = z.object({
  modelConfigId: z.string().min(1).max(128),
  messages: z.array(z.object({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.string().min(1).max(32768),
  })).min(1).max(MAX_AI_CHAT_MESSAGES),
  options: z.object({
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().min(1).max(1000000).optional(),
  }).optional(),
});

const EmbedSchema = z.object({
  texts: z.array(z.string().min(1).max(16384)).min(1).max(MAX_AI_EMBED_TEXTS),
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
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'AI_PROVIDERS_LIST_FAILED',
        error: 'Failed to list AI providers',
        message: 'Failed to list AI providers',
      },
      500
    );
  }
});

aiApp.post(
  '/providers',
  checkPermission('settings:edit'),
  aiCrudBodyLimit,
  aiCrudPreZodGuard,
  zValidator('json', CreateProviderSchema, sanitizedZodHook),
  async (c) => {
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

      const safeProvider = provider ? sanitizeProviderResponse(provider as Record<string, unknown>) : null;
      return c.json({ success: true, data: safeProvider }, 201);
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'AI_PROVIDER_CREATE_FAILED',
          error: 'Failed to create AI provider',
          message: 'Failed to create AI provider',
        },
        500
      );
    }
  }
);

aiApp.put(
  '/providers/:id',
  checkPermission('settings:edit'),
  aiCrudBodyLimit,
  aiCrudPreZodGuard,
  zValidator('json', UpdateProviderSchema, sanitizedZodHook),
  async (c) => {
    const providerId = c.req.param('id') ?? '';
    if (!isValidResourceId(providerId)) {
      return c.json(
        { success: false, error_code: 'INVALID_ID', error: 'Invalid provider ID', message: 'Invalid provider ID' },
        400
      );
    }
    try {
      const aiService = getAiService(c.env);
      const body = c.req.valid('json');

      const provider = await aiService.updateProvider(providerId, body as any);
      if (!provider) {
        return c.json(
          {
            success: false,
            error_code: 'PROVIDER_NOT_FOUND',
            error: 'Provider not found.',
            message: 'Provider not found.',
          },
          404
        );
      }

      const user = c.get('user') as { id?: string } | undefined;
      await logAuditAction(c, {
        userId: user?.id,
        action: 'update',
        resourceType: 'ai_provider',
        resourceId: providerId,
      });

      const safeProvider = sanitizeProviderResponse(provider as Record<string, unknown>);
      return c.json({ success: true, data: safeProvider });
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'AI_PROVIDER_UPDATE_FAILED',
          error: 'Failed to update AI provider',
          message: 'Failed to update AI provider',
        },
        500
      );
    }
  }
);

aiApp.delete('/providers/:id', checkPermission('settings:edit'), async (c) => {
  const providerId = c.req.param('id') ?? '';
  if (!isValidResourceId(providerId)) {
    return c.json(
      { success: false, error_code: 'INVALID_ID', error: 'Invalid provider ID', message: 'Invalid provider ID' },
      400
    );
  }
  try {
    const aiService = getAiService(c.env);

    await aiService.deleteProvider(providerId);

    const user = c.get('user') as { id?: string } | undefined;
    await logAuditAction(c, {
      userId: user?.id,
      action: 'delete',
      resourceType: 'ai_provider',
      resourceId: providerId,
    });

    return c.json({ success: true });
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'AI_PROVIDER_DELETE_FAILED',
        error: 'Failed to delete AI provider',
        message: 'Failed to delete AI provider',
      },
      500
    );
  }
});

aiApp.post('/providers/:id/test', checkPermission('settings:edit'), async (c) => {
  const providerId = c.req.param('id') ?? '';
  if (!isValidResourceId(providerId)) {
    return c.json(
      { success: false, error_code: 'INVALID_ID', error: 'Invalid provider ID', message: 'Invalid provider ID' },
      400
    );
  }
  try {
    const aiService = getAiService(c.env);
    const result = await aiService.testProviderConnection(providerId);
    return c.json({ success: true, data: result });
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'AI_PROVIDER_TEST_FAILED',
        error: 'Failed to test AI provider connection',
        message: 'Failed to test AI provider connection',
      },
      500
    );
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
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'AI_MODELS_LIST_FAILED',
        error: 'Failed to list AI model configs',
        message: 'Failed to list AI model configs',
      },
      500
    );
  }
});

aiApp.post(
  '/models',
  checkPermission('settings:edit'),
  aiCrudBodyLimit,
  aiCrudPreZodGuard,
  zValidator('json', CreateModelConfigSchema, sanitizedZodHook),
  async (c) => {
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
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'AI_MODEL_CREATE_FAILED',
          error: 'Failed to create AI model config',
          message: 'Failed to create AI model config',
        },
        500
      );
    }
  }
);

aiApp.put(
  '/models/:id',
  checkPermission('settings:edit'),
  aiCrudBodyLimit,
  aiCrudPreZodGuard,
  zValidator('json', UpdateModelConfigSchema, sanitizedZodHook),
  async (c) => {
    const configId = c.req.param('id') ?? '';
    if (!isValidResourceId(configId)) {
      return c.json(
        { success: false, error_code: 'INVALID_ID', error: 'Invalid model config ID', message: 'Invalid model config ID' },
        400
      );
    }
    try {
      const aiService = getAiService(c.env);
      const body = c.req.valid('json');

      const modelConfig = await aiService.updateModelConfig(configId, body);
      if (!modelConfig) {
        return c.json(
          {
            success: false,
            error_code: 'MODEL_CONFIG_NOT_FOUND',
            error: 'Model config not found.',
            message: 'Model config not found.',
          },
          404
        );
      }

      return c.json({ success: true, data: modelConfig });
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'AI_MODEL_UPDATE_FAILED',
          error: 'Failed to update AI model config',
          message: 'Failed to update AI model config',
        },
        500
      );
    }
  }
);

aiApp.delete('/models/:id', checkPermission('settings:edit'), async (c) => {
  const configId = c.req.param('id') ?? '';
  if (!isValidResourceId(configId)) {
    return c.json(
      { success: false, error_code: 'INVALID_ID', error: 'Invalid model config ID', message: 'Invalid model config ID' },
      400
    );
  }
  try {
    const aiService = getAiService(c.env);

    await aiService.deleteModelConfig(configId);

    const user = c.get('user') as { id?: string } | undefined;
    await logAuditAction(c, {
      userId: user?.id,
      action: 'delete',
      resourceType: 'ai_model_config',
      resourceId: configId,
    });

    return c.json({ success: true });
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'AI_MODEL_DELETE_FAILED',
        error: 'Failed to delete AI model config',
        message: 'Failed to delete AI model config',
      },
      500
    );
  }
});

aiApp.put(
  '/models/:id/default',
  checkPermission('settings:edit'),
  aiCrudBodyLimit,
  aiCrudPreZodGuard,
  zValidator('json', SetDefaultSchema, sanitizedZodHook),
  async (c) => {
    const configId = c.req.param('id') ?? '';
    if (!isValidResourceId(configId)) {
      return c.json(
        { success: false, error_code: 'INVALID_ID', error: 'Invalid model config ID', message: 'Invalid model config ID' },
        400
      );
    }
    try {
      const aiService = getAiService(c.env);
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
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'AI_SET_DEFAULT_FAILED',
          error: 'Failed to set default AI model',
          message: 'Failed to set default AI model',
        },
        500
      );
    }
  }
);

// ============================================================
// AI Kernel Operations
// ============================================================

aiApp.post(
  '/chat',
  checkPermission('dashboard:view'),
  aiOperationBodyLimit,
  aiChatPreZodGuard,
  zValidator('json', ChatSchema, sanitizedZodHook),
  async (c) => {
    if (c.req.raw.signal?.aborted) {
      return clientAbortedResponse();
    }
    try {
      const aiService = getAiService(c.env);
      const { modelConfigId, messages, options } = c.req.valid('json');

      const response = await aiService.chat(modelConfigId, messages as any, options);
      return c.json({ success: true, data: response });
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'AI_CHAT_FAILED',
          error: 'Failed to process AI chat request',
          message: 'Failed to process AI chat request',
        },
        500
      );
    }
  }
);

aiApp.post(
  '/chat/stream',
  checkPermission('dashboard:view'),
  aiOperationBodyLimit,
  aiChatPreZodGuard,
  zValidator('json', ChatSchema, sanitizedZodHook),
  async (c) => {
    if (c.req.raw.signal?.aborted) {
      return clientAbortedResponse();
    }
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
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'AI_CHAT_STREAM_FAILED',
          error: 'Failed to start AI chat stream',
          message: 'Failed to start AI chat stream',
        },
        500
      );
    }
  }
);

aiApp.post(
  '/embed',
  checkPermission('dashboard:view'),
  aiOperationBodyLimit,
  aiEmbedPreZodGuard,
  zValidator('json', EmbedSchema, sanitizedZodHook),
  async (c) => {
    if (c.req.raw.signal?.aborted) {
      return clientAbortedResponse();
    }
    try {
      const aiService = getAiService(c.env);
      const { texts } = c.req.valid('json');

      const response = await aiService.embed(texts);
      return c.json({ success: true, data: response });
    } catch {
      return c.json(
        {
          success: false,
          error_code: 'AI_EMBED_FAILED',
          error: 'Failed to generate embeddings',
          message: 'Failed to generate embeddings',
        },
        500
      );
    }
  }
);

// ============================================================
// Catalog (no auth needed for this — informational only)
// ============================================================

aiApp.get('/catalog', checkPermission('settings:view'), async (c) => {
  return c.json({ success: true, data: MODEL_CATALOG });
});

export default aiApp;
