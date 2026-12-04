/**
 * Type definitions for the WebbiOS AI Engine.
 * Defines the standard interfaces that all AI provider adapters must implement.
 */

// ============================================================
// Chat Types
// ============================================================

/** Tool call requested by the assistant */
export interface ToolCall {
  id: string;
  name: string;
  arguments: any; // JSON object parsed
}

/** Standard chat message format used across all providers */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string; // Used when role is 'tool' to indicate which tool this is a result for
  tool_call_id?: string; // Used when role is 'tool'
  tool_calls?: ToolCall[]; // Used when role is 'assistant' and it requested a tool
}

/** Tool definition that can be passed to the LLM */
export interface Tool {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: any; // JSON Schema object
  };
}

/** Options for controlling chat generation behavior */
export interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  tools?: Tool[];
}

/** Standardized chat response from any provider */
export interface ChatResponse {
  content: string;
  tool_calls?: ToolCall[];
  tokensUsed: {
    input: number;
    output: number;
  };
  model: string;
  provider: string;
  latencyMs: number;
}

// ============================================================
// Embedding Types
// ============================================================

/** Standardized embedding response */
export interface EmbeddingResponse {
  embeddings: number[][];
  model: string;
  provider: string;
  dimensions: number;
}

// ============================================================
// Provider Adapter Interfaces
// ============================================================

/** Interface that all LLM provider adapters must implement */
export interface ILLMAdapter {
  readonly providerId: string;

  /** Generate a complete chat response */
  chat(
    modelId: string,
    messages: ChatMessage[],
    options?: ChatOptions
  ): Promise<ChatResponse>;

  /** Generate a streaming chat response (Server-Sent Events) */
  chatStream(
    modelId: string,
    messages: ChatMessage[],
    options?: ChatOptions
  ): Promise<ReadableStream>;

  /** Test connectivity to the provider (health check) */
  testConnection(): Promise<{ isHealthy: boolean; latencyMs: number; error?: string }>;
}

/** Interface that all embedding provider adapters must implement */
export interface IEmbeddingAdapter {
  readonly providerId: string;

  /** Generate embeddings for multiple texts */
  embed(
    modelId: string,
    texts: string[]
  ): Promise<EmbeddingResponse>;

  /** Test connectivity to the provider (health check) */
  testConnection(): Promise<{ isHealthy: boolean; latencyMs: number; error?: string }>;
}

// ============================================================
// Provider Credential Types (pre-encryption)
// ============================================================

/** Credentials for Cloudflare Workers AI */
export interface CloudflareCredentials {
  accountId: string;
  apiToken: string;
}

/** Credentials for Google Gemini API */
export interface GeminiCredentials {
  apiKey: string;
}

/** Union of all supported provider credentials */
export type ProviderCredentials = CloudflareCredentials | GeminiCredentials;

// ============================================================
// Model Catalog Types
// ============================================================

/** Metadata about an AI model in the catalog */
export interface ModelCatalogEntry {
  modelId: string;
  displayName: string;
  provider: string;
  modelType: 'chat' | 'embedding';
  description: string;
  contextWindow?: number;
  dimensions?: number;
  isFree: boolean;
}

/** The full catalog of available models grouped by provider */
export interface ModelCatalog {
  providers: Array<{
    provider: string;
    displayName: string;
    chatModels: ModelCatalogEntry[];
    embeddingModels: ModelCatalogEntry[];
  }>;
}
