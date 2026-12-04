/**
 * WebbiOS AI Module for the SDK.
 *
 * Provides a typed client interface for interacting with the WebbiOS Core AI Kernel API.
 * Used by all WebbiOS apps (Chatbot, Wiki, CRM, PM) to access AI capabilities
 * such as chat completions, text embeddings, and provider management.
 *
 * @example
 * ```typescript
 * import { WebbiSDK } from '@webbios/sdk';
 *
 * const sdk = new WebbiSDK({ endpoint: 'https://api.example.com/v1/admin' });
 * sdk.setToken('your-jwt-token');
 *
 * // List available AI providers
 * const providers = await sdk.ai.getProviders();
 *
 * // Chat with a specific model
 * const response = await sdk.ai.chat('model-config-id', [
 *   { role: 'user', content: 'Hello!' }
 * ]);
 * ```
 */

import { ApiClient } from '../client';

// ============================================================
// Type Definitions
// ============================================================

/** Represents a configured AI provider (e.g., Cloudflare AI, Google Gemini). */
export interface AiProvider {
  /** Unique identifier (ULID) */
  id: string;
  /** Provider type identifier */
  provider: 'cloudflare' | 'gemini';
  /** Human-readable name for display */
  displayName: string;
  /** Whether this provider is currently active */
  isActive: boolean;
  /** Whether credentials have been configured */
  hasCredentials: boolean;
  /** ISO timestamp of last health check */
  lastHealthCheck: string | null;
  /** Current health status */
  healthStatus: 'healthy' | 'error' | 'unknown';
  /** ISO timestamp of creation */
  createdAt: string;
  /** ISO timestamp of last update */
  updatedAt: string;
}

/** Input for creating a new AI provider. */
export interface CreateProviderInput {
  /** Provider type */
  provider: 'cloudflare' | 'gemini';
  /** Display name for the provider */
  displayName: string;
  /** Provider-specific credentials (will be encrypted on the server) */
  credentials: CloudflareCredentialsInput | GeminiCredentialsInput;
}

/** Cloudflare-specific credential fields. */
export interface CloudflareCredentialsInput {
  /** Cloudflare Account ID */
  accountId: string;
  /** Cloudflare API Token with Workers AI permissions */
  apiToken: string;
}

/** Gemini-specific credential fields. */
export interface GeminiCredentialsInput {
  /** Google Gemini API Key */
  apiKey: string;
}

/** Input for updating an existing AI provider. */
export interface UpdateProviderInput {
  /** Updated display name */
  displayName?: string;
  /** Updated active status */
  isActive?: boolean;
  /** Updated credentials */
  credentials?: CloudflareCredentialsInput | GeminiCredentialsInput;
}

/** Represents a configured AI model within a provider. */
export interface AiModelConfig {
  /** Unique identifier (ULID) */
  id: string;
  /** Reference to the parent provider */
  providerId: string;
  /** Model type: 'chat' for LLMs, 'embedding' for vector models */
  modelType: 'chat' | 'embedding';
  /** Provider-specific model identifier (e.g., '@cf/zhipuai/glm-4.7-flash') */
  modelId: string;
  /** Human-readable model name */
  displayName: string;
  /** Maximum output tokens */
  maxTokens: number;
  /** Generation temperature (0-2) */
  temperature: number;
  /** Embedding dimensions (only for embedding models) */
  dimensions: number | null;
  /** Whether this is the default chat model */
  isDefaultChat: boolean;
  /** Whether this is the default embedding model */
  isDefaultEmbedding: boolean;
  /** ISO timestamp of creation */
  createdAt: string;
  /** ISO timestamp of last update */
  updatedAt: string;
}

/** Input for creating a new model configuration. */
export interface CreateModelConfigInput {
  /** Parent provider ID */
  providerId: string;
  /** Model type */
  modelType: 'chat' | 'embedding';
  /** Provider-specific model ID */
  modelId: string;
  /** Display name */
  displayName: string;
  /** Maximum output tokens (default: 4096) */
  maxTokens?: number;
  /** Generation temperature (default: 0.7) */
  temperature?: number;
  /** Embedding dimensions (for embedding models only) */
  dimensions?: number;
}

/** Input for updating a model configuration. */
export interface UpdateModelConfigInput {
  /** Updated display name */
  displayName?: string;
  /** Updated max tokens */
  maxTokens?: number;
  /** Updated temperature */
  temperature?: number;
}

/** Standard chat message format. */
export interface ChatMessage {
  /** Message role */
  role: 'system' | 'user' | 'assistant';
  /** Message content */
  content: string;
}

/** Options for chat generation. */
export interface ChatRequestOptions {
  /** Override temperature for this request */
  temperature?: number;
  /** Override max tokens for this request */
  maxTokens?: number;
}

/** Response from an AI chat request. */
export interface ChatResponse {
  /** Generated text content */
  content: string;
  /** Token usage statistics */
  tokensUsed: { input: number; output: number };
  /** Model used for generation */
  model: string;
  /** Provider that served the request */
  provider: string;
  /** Request latency in milliseconds */
  latencyMs: number;
}

/** Response from an embedding request. */
export interface EmbeddingResponse {
  /** Generated embedding vectors */
  embeddings: number[][];
  /** Model used for embedding */
  model: string;
  /** Provider that served the request */
  provider: string;
  /** Vector dimensions */
  dimensions: number;
}

/** Result of a provider health check. */
export interface HealthCheckResult {
  /** Whether the provider is reachable and operational */
  isHealthy: boolean;
  /** Connection latency in milliseconds */
  latencyMs: number;
  /** Error message if unhealthy */
  error?: string;
}

/** Entry in the model catalog. */
export interface ModelCatalogEntry {
  /** Provider-specific model identifier */
  modelId: string;
  /** Human-readable name */
  displayName: string;
  /** Provider type */
  provider: string;
  /** Model type */
  modelType: 'chat' | 'embedding';
  /** Model description */
  description: string;
  /** Context window size in tokens (chat models only) */
  contextWindow?: number;
  /** Embedding dimensions (embedding models only) */
  dimensions?: number;
  /** Whether the model is free to use */
  isFree: boolean;
}

/** The full model catalog grouped by provider. */
export interface ModelCatalog {
  /** List of providers with their available models */
  providers: Array<{
    /** Provider identifier */
    provider: string;
    /** Provider display name */
    displayName: string;
    /** Available chat models */
    chatModels: ModelCatalogEntry[];
    /** Available embedding models */
    embeddingModels: ModelCatalogEntry[];
  }>;
}

// ============================================================
// AI Module Class
// ============================================================

/**
 * Provides access to the WebbiOS AI Kernel API.
 *
 * This module is the primary interface for all AI operations within WebbiOS.
 * It supports provider management (CRUD), model configuration, chat completions,
 * text embeddings, and health checks.
 *
 * @example
 * ```typescript
 * // Provider management
 * const providers = await sdk.ai.getProviders();
 * await sdk.ai.addProvider({
 *   provider: 'gemini',
 *   displayName: 'Google Gemini',
 *   credentials: { apiKey: 'AIza...' }
 * });
 *
 * // Chat with AI
 * const response = await sdk.ai.chat('model-config-id', [
 *   { role: 'system', content: 'You are a helpful assistant.' },
 *   { role: 'user', content: 'What is WebbiOS?' }
 * ]);
 * console.log(response.content);
 * ```
 */
export class AiModule {
  constructor(private client: ApiClient) {}

  // ---- Provider Management ----

  /**
   * Retrieve all configured AI providers for this tenant.
   *
   * @returns A list of AI providers (credentials are NOT included for security).
   */
  async getProviders(): Promise<AiProvider[]> {
    const data = await this.client.get('/ai/providers');
    return data.data;
  }

  /**
   * Add a new AI provider with credentials.
   * Credentials are encrypted server-side before storage.
   *
   * @param input - Provider type, display name, and credentials.
   * @returns The created provider record.
   */
  async addProvider(input: CreateProviderInput): Promise<AiProvider> {
    const data = await this.client.post('/ai/providers', input);
    return data.data;
  }

  /**
   * Update an existing AI provider.
   *
   * @param id - The provider ULID.
   * @param input - Fields to update (display name, credentials, active status).
   * @returns The updated provider record.
   */
  async updateProvider(id: string, input: UpdateProviderInput): Promise<AiProvider> {
    const data = await this.client.put(`/ai/providers/${id}`, input);
    return data.data;
  }

  /**
   * Delete an AI provider and all its associated model configurations.
   * This action is irreversible.
   *
   * @param id - The provider ULID to delete.
   */
  async deleteProvider(id: string): Promise<void> {
    await this.client.delete(`/ai/providers/${id}`);
  }

  /**
   * Test connectivity to an AI provider.
   * Sends a small test request to verify credentials are valid.
   *
   * @param id - The provider ULID to test.
   * @returns Health check result with latency and any error details.
   */
  async testProvider(id: string): Promise<HealthCheckResult> {
    const data = await this.client.post(`/ai/providers/${id}/test`, {});
    return data.data;
  }

  // ---- Model Configuration ----

  /**
   * List all model configurations, optionally filtered by type.
   *
   * @param type - Optional filter: 'chat' for LLMs, 'embedding' for vector models.
   * @returns A list of model configurations.
   */
  async getModels(type?: 'chat' | 'embedding'): Promise<AiModelConfig[]> {
    const url = type ? `/ai/models?type=${type}` : '/ai/models';
    const data = await this.client.get(url);
    return data.data;
  }

  /**
   * Add a new model configuration to a provider.
   *
   * @param input - Model type, ID, display name, and generation settings.
   * @returns The created model configuration.
   */
  async addModel(input: CreateModelConfigInput): Promise<AiModelConfig> {
    const data = await this.client.post('/ai/models', input);
    return data.data;
  }

  /**
   * Update an existing model configuration.
   *
   * @param id - The model config ULID.
   * @param input - Fields to update (display name, max tokens, temperature).
   * @returns The updated model configuration.
   */
  async updateModel(id: string, input: UpdateModelConfigInput): Promise<AiModelConfig> {
    const data = await this.client.put(`/ai/models/${id}`, input);
    return data.data;
  }

  /**
   * Delete a model configuration.
   *
   * @param id - The model config ULID to delete.
   */
  async deleteModel(id: string): Promise<void> {
    await this.client.delete(`/ai/models/${id}`);
  }

  /**
   * Set a model as the tenant-wide default for its type.
   * Only one default is allowed per type (chat or embedding).
   *
   * @param id - The model config ULID to set as default.
   * @param modelType - Which type to set as default ('chat' or 'embedding').
   * @returns The updated model configuration.
   *
   * @example
   * ```typescript
   * await sdk.ai.setDefaultModel('01H...', 'embedding');
   * ```
   */
  async setDefaultModel(id: string, modelType: 'chat' | 'embedding'): Promise<AiModelConfig> {
    const data = await this.client.put(`/ai/models/${id}/default`, { modelType });
    return data.data;
  }

  // ---- AI Operations ----

  /**
   * Send a chat request to the AI Kernel.
   * Uses the specified model configuration to route to the appropriate provider.
   *
   * @param modelConfigId - The model config ULID to use for generation.
   * @param messages - Chat conversation history.
   * @param options - Optional generation parameters (temperature, maxTokens).
   * @returns The AI-generated response with token usage and latency metrics.
   *
   * @example
   * ```typescript
   * const response = await sdk.ai.chat('01H...', [
   *   { role: 'system', content: 'You are a helpful assistant.' },
   *   { role: 'user', content: 'Explain quantum computing.' }
   * ], { temperature: 0.5 });
   *
   * console.log(response.content);
   * console.log(`Tokens: ${response.tokensUsed.input + response.tokensUsed.output}`);
   * ```
   */
  async chat(
    modelConfigId: string,
    messages: ChatMessage[],
    options?: ChatRequestOptions
  ): Promise<ChatResponse> {
    const data = await this.client.post('/ai/chat', {
      modelConfigId,
      messages,
      options,
    });
    return data.data;
  }

  /**
   * Generate text embeddings using the tenant's default embedding model.
   * Embeddings are per-tenant (single model) to ensure vector consistency.
   *
   * @param texts - Array of text strings to embed (max 100 per request).
   * @returns Embedding vectors, model info, and dimensions.
   *
   * @example
   * ```typescript
   * const result = await sdk.ai.embed(['Hello world', 'How are you?']);
   * console.log(`Dimensions: ${result.dimensions}`);
   * console.log(`Vectors: ${result.embeddings.length}`);
   * ```
   */
  async embed(texts: string[]): Promise<EmbeddingResponse> {
    const data = await this.client.post('/ai/embed', { texts });
    return data.data;
  }

  // ---- Model Catalog ----

  /**
   * Retrieve the full catalog of available AI models across all providers.
   * This is informational only and does not require any provider credentials.
   *
   * @returns The complete model catalog grouped by provider.
   */
  async getCatalog(): Promise<ModelCatalog> {
    const data = await this.client.get('/ai/catalog');
    return data.data;
  }
}
