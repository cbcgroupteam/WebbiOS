/**
 * WebbiOS Core AI Service
 *
 * Central business logic layer for all AI operations.
 * Follows the Route -> Service -> Database pattern (Coding Guidelines §2).
 *
 * Responsibilities:
 * - Provider CRUD with encrypted credentials
 * - Model config CRUD with default management
 * - Chat/Embed proxy to appropriate provider adapters
 * - Health check orchestration
 */

import { eq, and } from 'drizzle-orm';
import { wbAiProviders, wbAiModelConfigs } from '@webbios/db/src/schema';
import { encryptSecret, decryptSecret } from '../../utils/encryption';
import { CloudflareLLMAdapter, CloudflareEmbeddingAdapter } from './adapters/cloudflare.adapter';
import { GeminiLLMAdapter, GeminiEmbeddingAdapter } from './adapters/gemini.adapter';
import type { KVNamespace } from '@cloudflare/workers-types';
import type {
  ILLMAdapter,
  IEmbeddingAdapter,
  ChatMessage,
  ChatOptions,
  ChatResponse,
  EmbeddingResponse,
  CloudflareCredentials,
  GeminiCredentials,
  ProviderCredentials,
} from './types';

/** Database instance type (Drizzle D1) */
type DrizzleD1 = ReturnType<typeof import('../../db').getDb>;

/** Workers AI binding type */
interface WorkersAiBinding {
  run(model: string, inputs: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

// ============================================================
// Provider CRUD
// ============================================================

interface CreateProviderInput {
  provider: string;
  displayName: string;
  credentials: ProviderCredentials;
}

interface UpdateProviderInput {
  displayName?: string;
  credentials?: ProviderCredentials;
  isActive?: boolean;
}

const CACHE_TTL = 3600; // 1 hour

export class AiService {
  constructor(
    private readonly db: DrizzleD1,
    private readonly jwtSecret: string,
    private readonly aiBinding?: WorkersAiBinding,
    private readonly kv?: KVNamespace
  ) {}

  // ---- Provider Management ----

  async listProviders() {
    let providers;
    const cacheKey = 'ai:providers';
    
    if (this.kv) {
      const cached = await this.kv.get(cacheKey, 'json');
      if (cached) providers = cached as typeof wbAiProviders.$inferSelect[];
    }

    if (!providers) {
      providers = await this.db.select().from(wbAiProviders).all();
      if (this.kv) {
        await this.kv.put(cacheKey, JSON.stringify(providers), { expirationTtl: CACHE_TTL });
      }
    }

    // Strip encrypted credentials before returning
    return providers.map((p) => ({
      ...p,
      credentialsEnc: undefined,
      hasCredentials: !!p.credentialsEnc,
    }));
  }

  async getProviderById(providerId: string) {
    let provider;
    const cacheKey = `ai:provider:${providerId}`;

    if (this.kv) {
      const cached = await this.kv.get(cacheKey, 'json');
      if (cached) provider = cached as typeof wbAiProviders.$inferSelect;
    }

    if (!provider) {
      const results = await this.db
        .select()
        .from(wbAiProviders)
        .where(eq(wbAiProviders.id, providerId))
        .limit(1);
      provider = results[0] ?? null;

      if (provider && this.kv) {
        await this.kv.put(cacheKey, JSON.stringify(provider), { expirationTtl: CACHE_TTL });
      }
    }

    return provider;
  }

  private async invalidateProviderCache(providerId?: string) {
    if (!this.kv) return;
    await this.kv.delete('ai:providers');
    if (providerId) {
      await this.kv.delete(`ai:provider:${providerId}`);
    }
  }

  async createProvider(id: string, input: CreateProviderInput) {
    const credentialsJson = JSON.stringify(input.credentials);
    const credentialsEnc = await encryptSecret(credentialsJson, this.jwtSecret);
    const now = new Date().toISOString();

    await this.db.insert(wbAiProviders).values({
      id,
      provider: input.provider,
      displayName: input.displayName,
      credentialsEnc,
      isActive: true,
      healthStatus: 'unknown',
      createdAt: now,
      updatedAt: now,
    });

    await this.invalidateProviderCache();
    return this.getProviderById(id);
  }

  async updateProvider(providerId: string, input: UpdateProviderInput) {
    const updateData: Record<string, unknown> = {
      updatedAt: new Date().toISOString(),
    };

    if (input.displayName !== undefined) {
      updateData.displayName = input.displayName;
    }
    if (input.isActive !== undefined) {
      updateData.isActive = input.isActive;
    }
    if (input.credentials) {
      const credentialsJson = JSON.stringify(input.credentials);
      updateData.credentialsEnc = await encryptSecret(credentialsJson, this.jwtSecret);
    }

    await this.db
      .update(wbAiProviders)
      .set(updateData)
      .where(eq(wbAiProviders.id, providerId));

    await this.invalidateProviderCache(providerId);
    return this.getProviderById(providerId);
  }

  async deleteProvider(providerId: string) {
    await this.db.delete(wbAiProviders).where(eq(wbAiProviders.id, providerId));
    await this.invalidateProviderCache(providerId);
  }

  async testProviderConnection(providerId: string) {
    const provider = await this.getProviderById(providerId);
    if (!provider) {
      throw new Error('PROVIDER_NOT_FOUND');
    }

    const credentials = await this.decryptProviderCredentials(provider.credentialsEnc);
    const adapter = this.createLLMAdapter(provider.provider, credentials);
    const result = await adapter.testConnection();

    // Update health status in DB
    await this.db
      .update(wbAiProviders)
      .set({
        healthStatus: result.isHealthy ? 'healthy' : 'error',
        lastHealthCheck: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      .where(eq(wbAiProviders.id, providerId));
      
    await this.invalidateProviderCache(providerId);

    return result;
  }

  // ---- Model Config Management ----

  private async invalidateModelCache(configId?: string) {
    if (!this.kv) return;
    await this.kv.delete('ai:models');
    await this.kv.delete('ai:models:chat');
    await this.kv.delete('ai:models:embedding');
    if (configId) {
      await this.kv.delete(`ai:model:${configId}`);
    }
  }

  async listModelConfigs(modelType?: string) {
    let models;
    const cacheKey = modelType ? `ai:models:${modelType}` : 'ai:models';

    if (this.kv) {
      const cached = await this.kv.get(cacheKey, 'json');
      if (cached) models = cached as typeof wbAiModelConfigs.$inferSelect[];
    }

    if (!models) {
      if (modelType) {
        models = await this.db
          .select()
          .from(wbAiModelConfigs)
          .where(eq(wbAiModelConfigs.modelType, modelType))
          .all();
      } else {
        models = await this.db.select().from(wbAiModelConfigs).all();
      }

      if (this.kv) {
        await this.kv.put(cacheKey, JSON.stringify(models), { expirationTtl: CACHE_TTL });
      }
    }

    return models;
  }

  async getModelConfigById(configId: string) {
    let config;
    const cacheKey = `ai:model:${configId}`;

    if (this.kv) {
      const cached = await this.kv.get(cacheKey, 'json');
      if (cached) config = cached as typeof wbAiModelConfigs.$inferSelect;
    }

    if (!config) {
      const results = await this.db
        .select()
        .from(wbAiModelConfigs)
        .where(eq(wbAiModelConfigs.id, configId))
        .limit(1);
      config = results[0] ?? null;

      if (config && this.kv) {
        await this.kv.put(cacheKey, JSON.stringify(config), { expirationTtl: CACHE_TTL });
      }
    }
    
    return config;
  }

  async createModelConfig(
    id: string,
    data: {
      providerId: string;
      modelType: string;
      modelId: string;
      displayName: string;
      maxTokens?: number;
      temperature?: number;
      dimensions?: number;
    }
  ) {
    const now = new Date().toISOString();

    await this.db.insert(wbAiModelConfigs).values({
      id,
      providerId: data.providerId,
      modelType: data.modelType,
      modelId: data.modelId,
      displayName: data.displayName,
      maxTokens: data.maxTokens ?? 4096,
      temperature: data.temperature ?? 0.7,
      dimensions: data.dimensions,
      isDefaultChat: false,
      isDefaultEmbedding: false,
      createdAt: now,
      updatedAt: now,
    });

    await this.invalidateModelCache();
    return this.getModelConfigById(id);
  }

  async updateModelConfig(
    configId: string,
    data: {
      displayName?: string;
      maxTokens?: number;
      temperature?: number;
    }
  ) {
    const updateData: Record<string, unknown> = {
      updatedAt: new Date().toISOString(),
    };
    if (data.displayName !== undefined) updateData.displayName = data.displayName;
    if (data.maxTokens !== undefined) updateData.maxTokens = data.maxTokens;
    if (data.temperature !== undefined) updateData.temperature = data.temperature;

    await this.db
      .update(wbAiModelConfigs)
      .set(updateData)
      .where(eq(wbAiModelConfigs.id, configId));

    await this.invalidateModelCache(configId);
    return this.getModelConfigById(configId);
  }

  async deleteModelConfig(configId: string) {
    await this.db.delete(wbAiModelConfigs).where(eq(wbAiModelConfigs.id, configId));
    await this.invalidateModelCache(configId);
  }

  async setDefaultModel(configId: string, modelType: 'chat' | 'embedding') {
    const field = modelType === 'chat' ? 'isDefaultChat' : 'isDefaultEmbedding';

    // Clear existing defaults for this type
    await this.db
      .update(wbAiModelConfigs)
      .set({ [field]: false, updatedAt: new Date().toISOString() })
      .where(eq(wbAiModelConfigs.modelType, modelType));

    // Set the new default
    await this.db
      .update(wbAiModelConfigs)
      .set({ [field]: true, updatedAt: new Date().toISOString() })
      .where(eq(wbAiModelConfigs.id, configId));

    await this.invalidateModelCache();
    return this.getModelConfigById(configId);
  }

  // ---- AI Operations (Kernel API) ----

  async chat(
    modelConfigId: string,
    messages: ChatMessage[],
    options?: ChatOptions
  ): Promise<ChatResponse> {
    const { adapter, config } = await this.resolveAdapterForChat(modelConfigId);
    return adapter.chat(config.modelId, messages, {
      ...options,
      maxTokens: options?.maxTokens ?? config.maxTokens,
      temperature: options?.temperature ?? config.temperature,
    });
  }

  async chatStream(
    modelConfigId: string,
    messages: ChatMessage[],
    options?: ChatOptions
  ): Promise<ReadableStream> {
    const { adapter, config } = await this.resolveAdapterForChat(modelConfigId);
    return adapter.chatStream(config.modelId, messages, {
      ...options,
      maxTokens: options?.maxTokens ?? config.maxTokens,
      temperature: options?.temperature ?? config.temperature,
    });
  }

  async embed(texts: string[]): Promise<EmbeddingResponse> {
    // Use the tenant's default embedding model
    const defaultEmbedding = await this.db
      .select()
      .from(wbAiModelConfigs)
      .where(eq(wbAiModelConfigs.isDefaultEmbedding, true))
      .limit(1);

    if (defaultEmbedding.length === 0) {
      throw new Error('NO_DEFAULT_EMBEDDING_MODEL');
    }

    const config = defaultEmbedding[0];
    const provider = await this.getProviderById(config.providerId);
    if (!provider) {
      throw new Error('EMBEDDING_PROVIDER_NOT_FOUND');
    }

    const credentials = await this.decryptProviderCredentials(provider.credentialsEnc);
    const adapter = this.createEmbeddingAdapter(provider.provider, credentials);
    return adapter.embed(config.modelId, texts);
  }

  async embedViaCloudflareBinding(modelId: string, texts: string[]): Promise<EmbeddingResponse> {
    if (!this.aiBinding) {
      throw new Error('Workers AI binding not available');
    }
    const result = await this.aiBinding.run(modelId, { text: texts }) as { data?: Array<number[]> };
    return {
      embeddings: result.data ?? [],
      model: modelId,
      provider: 'cloudflare',
      dimensions: result.data?.[0]?.length ?? 0,
    };
  }


  // ---- Private Helpers ----

  private async resolveAdapterForChat(modelConfigId: string): Promise<{
    adapter: ILLMAdapter;
    config: typeof wbAiModelConfigs.$inferSelect;
  }> {
    const config = await this.getModelConfigById(modelConfigId);
    if (!config) {
      throw new Error('MODEL_CONFIG_NOT_FOUND');
    }

    const provider = await this.getProviderById(config.providerId);
    if (!provider) {
      throw new Error('PROVIDER_NOT_FOUND');
    }
    if (!provider.isActive) {
      throw new Error('PROVIDER_INACTIVE');
    }

    const credentials = await this.decryptProviderCredentials(provider.credentialsEnc);
    const adapter = this.createLLMAdapter(provider.provider, credentials);
    return { adapter, config };
  }

  private async decryptProviderCredentials(credentialsEnc: string | null): Promise<ProviderCredentials> {
    if (!credentialsEnc) {
      return {} as ProviderCredentials; // Cloudflare Binding mode doesn't need credentials
    }
    const decrypted = await decryptSecret(credentialsEnc, this.jwtSecret);
    return JSON.parse(decrypted) as ProviderCredentials;
  }

  private createLLMAdapter(provider: string, credentials: ProviderCredentials): ILLMAdapter {
    switch (provider) {
      case 'cloudflare':
        return new CloudflareLLMAdapter(
          credentials as CloudflareCredentials,
          this.aiBinding
        );
      case 'gemini':
        return new GeminiLLMAdapter(credentials as GeminiCredentials);
      default:
        throw new Error(`UNSUPPORTED_PROVIDER: ${provider}`);
    }
  }

  private createEmbeddingAdapter(provider: string, credentials: ProviderCredentials): IEmbeddingAdapter {
    switch (provider) {
      case 'cloudflare':
        return new CloudflareEmbeddingAdapter(
          credentials as CloudflareCredentials,
          this.aiBinding
        );
      case 'gemini':
        return new GeminiEmbeddingAdapter(credentials as GeminiCredentials);
      default:
        throw new Error(`UNSUPPORTED_PROVIDER: ${provider}`);
    }
  }
}
