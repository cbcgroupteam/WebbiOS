/**
 * Hardcoded catalog of available AI models per provider.
 * This catalog provides metadata about models that users can activate.
 * It does NOT require API Keys — it's purely informational.
 */

import type { ModelCatalog, ModelCatalogEntry } from './types';

// ============================================================
// Cloudflare Workers AI Models (Free Tier)
// ============================================================

const CF_CHAT_MODELS: ModelCatalogEntry[] = [
  {
    modelId: '@cf/zhipuai/glm-4.7-flash',
    displayName: 'GLM 4.7 Flash',
    provider: 'cloudflare',
    modelType: 'chat',
    description: 'Fast multilingual model with 131K context window. Great for general-purpose chat.',
    contextWindow: 131072,
    isFree: true,
  },
  {
    modelId: '@cf/meta/llama-4-scout-17b-16e-instruct',
    displayName: 'Llama 4 Scout 17B',
    provider: 'cloudflare',
    modelType: 'chat',
    description: 'Meta multimodal MoE model. Supports function calling and vision.',
    contextWindow: 131072,
    isFree: true,
  },
  {
    modelId: '@cf/openai/gpt-oss-120b',
    displayName: 'GPT-OSS 120B',
    provider: 'cloudflare',
    modelType: 'chat',
    description: 'Large-scale reasoning model. Best for complex analytical tasks.',
    contextWindow: 32768,
    isFree: true,
  },
  {
    modelId: '@cf/google/gemma-4-26b-a4b-it',
    displayName: 'Gemma 4 26B',
    provider: 'cloudflare',
    modelType: 'chat',
    description: 'Google Gemma MoE model with vision capabilities.',
    contextWindow: 32768,
    isFree: true,
  },
  {
    modelId: '@cf/moonshot/kimi-k2.7-code',
    displayName: 'Kimi K2.7 Code',
    provider: 'cloudflare',
    modelType: 'chat',
    description: 'Specialized for code generation with 262K context. Supports tool calling.',
    contextWindow: 262144,
    isFree: true,
  },
];

const CF_EMBEDDING_MODELS: ModelCatalogEntry[] = [
  {
    modelId: '@cf/baai/bge-m3',
    displayName: 'BGE-M3',
    provider: 'cloudflare',
    modelType: 'embedding',
    description: 'Best multilingual embedding model. Supports 100+ languages with 1024 dimensions.',
    dimensions: 1024,
    isFree: true,
  },
  {
    modelId: '@cf/google/embeddinggemma-300m',
    displayName: 'EmbeddingGemma 300M',
    provider: 'cloudflare',
    modelType: 'embedding',
    description: 'Lightweight Google embedding model with 768 dimensions.',
    dimensions: 768,
    isFree: true,
  },
  {
    modelId: '@cf/qwen/qwen3-embedding-0.6b',
    displayName: 'Qwen3 Embedding 0.6B',
    provider: 'cloudflare',
    modelType: 'embedding',
    description: 'Qwen3 embedding model with 1024 dimensions and 4096 input token limit.',
    dimensions: 1024,
    isFree: true,
  },
];

// ============================================================
// Google Gemini Models (Free Tier available)
// ============================================================

const GEMINI_CHAT_MODELS: ModelCatalogEntry[] = [
  {
    modelId: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    provider: 'gemini',
    modelType: 'chat',
    description: 'Fast and affordable. Best balance of speed and quality. Free tier available.',
    contextWindow: 1048576,
    isFree: true,
  },
  {
    modelId: 'gemini-2.5-pro',
    displayName: 'Gemini 2.5 Pro',
    provider: 'gemini',
    modelType: 'chat',
    description: 'Most capable Gemini model. Best for complex reasoning tasks.',
    contextWindow: 1048576,
    isFree: false,
  },
];

const GEMINI_EMBEDDING_MODELS: ModelCatalogEntry[] = [
  {
    modelId: 'gemini-embedding-2',
    displayName: 'Gemini Embedding 2',
    provider: 'gemini',
    modelType: 'embedding',
    description: 'Google embedding model with 768 dimensions. Free tier available.',
    dimensions: 768,
    isFree: true,
  },
];

// ============================================================
// Exported Catalog
// ============================================================

/** Complete catalog of all available AI models across all providers */
export const MODEL_CATALOG: ModelCatalog = {
  providers: [
    {
      provider: 'cloudflare',
      displayName: 'Cloudflare AI',
      chatModels: CF_CHAT_MODELS,
      embeddingModels: CF_EMBEDDING_MODELS,
    },
    {
      provider: 'gemini',
      displayName: 'Google Gemini',
      chatModels: GEMINI_CHAT_MODELS,
      embeddingModels: GEMINI_EMBEDDING_MODELS,
    },
  ],
};

/**
 * Find a model entry in the catalog by its ID.
 * @param modelId - The model identifier (e.g., '@cf/zhipuai/glm-4.7-flash')
 * @returns The model catalog entry, or undefined if not found
 */
export function findModelInCatalog(modelId: string): ModelCatalogEntry | undefined {
  for (const provider of MODEL_CATALOG.providers) {
    const chatModel = provider.chatModels.find((m) => m.modelId === modelId);
    if (chatModel) return chatModel;
    const embeddingModel = provider.embeddingModels.find((m) => m.modelId === modelId);
    if (embeddingModel) return embeddingModel;
  }
  return undefined;
}

/**
 * Get all models for a specific provider.
 * @param provider - Provider identifier ('cloudflare' | 'gemini')
 * @param modelType - Optional filter by model type ('chat' | 'embedding')
 */
export function getModelsForProvider(
  provider: string,
  modelType?: 'chat' | 'embedding'
): ModelCatalogEntry[] {
  const providerEntry = MODEL_CATALOG.providers.find((p) => p.provider === provider);
  if (!providerEntry) return [];

  if (modelType === 'chat') return providerEntry.chatModels;
  if (modelType === 'embedding') return providerEntry.embeddingModels;
  return [...providerEntry.chatModels, ...providerEntry.embeddingModels];
}
