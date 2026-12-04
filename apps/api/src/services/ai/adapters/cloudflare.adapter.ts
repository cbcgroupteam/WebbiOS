/**
 * Cloudflare Workers AI Adapter
 *
 * Supports two modes:
 * 1. Binding mode (preferred): Uses the Workers AI binding for zero-latency, free-tier access.
 * 2. REST API mode (fallback): Uses the OpenAI-compatible REST endpoint with API Token.
 */

import type {
  ILLMAdapter,
  IEmbeddingAdapter,
  ChatMessage,
  ChatOptions,
  ChatResponse,
  EmbeddingResponse,
  CloudflareCredentials,
} from '../types';

/** Workers AI binding type (from wrangler [ai] config) */
interface WorkersAiBinding {
  run(model: string, inputs: Record<string, unknown>, options?: Record<string, unknown>): Promise<unknown>;
}

/**
 * Cloudflare Workers AI adapter for chat completions.
 * Prioritizes the Workers AI binding (free, zero-latency) and falls back to REST API.
 */
export class CloudflareLLMAdapter implements ILLMAdapter {
  readonly providerId = 'cloudflare';

  constructor(
    private readonly credentials: CloudflareCredentials,
    private readonly aiBinding?: WorkersAiBinding
  ) {}

  async chat(
    modelId: string,
    messages: ChatMessage[],
    options?: ChatOptions
  ): Promise<ChatResponse> {
    const startTime = Date.now();

    // Override deprecated models
    if (modelId === '@cf/meta/llama-3.1-8b-instruct') {
      modelId = '@cf/meta/llama-3.1-8b-instruct-fp8';
    }
    if (modelId === '@cf/meta/llama-3.3-70b-instruct-fp8-fast' || modelId === '@cf/meta/llama-3.2-3b-instruct') {
       // Just in case we need other overrides in future
    }

    if (this.aiBinding) {
      return this.chatViaBinding(modelId, messages, options, startTime);
    }
    return this.chatViaRestApi(modelId, messages, options, startTime);
  }

  async chatStream(
    modelId: string,
    messages: ChatMessage[],
    options?: ChatOptions
  ): Promise<ReadableStream> {
    // Override deprecated models
    if (modelId === '@cf/meta/llama-3.1-8b-instruct') {
      modelId = '@cf/meta/llama-3.1-8b-instruct-fp8';
    }

    if (this.aiBinding) {
      return this.streamViaBinding(modelId, messages, options);
    }
    return this.streamViaRestApi(modelId, messages, options);
  }

  async testConnection(): Promise<{ isHealthy: boolean; latencyMs: number; error?: string }> {
    const startTime = Date.now();
    try {
      if (this.aiBinding) {
        const result = await this.aiBinding.run('@cf/zhipuai/glm-4.7-flash', {
          messages: [{ role: 'user', content: 'Hi' }],
          max_tokens: 5,
        }) as Record<string, unknown>;
        return { isHealthy: true, latencyMs: Date.now() - startTime };
      }

      // REST API health check
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${this.credentials.accountId}/ai/v1/chat/completions`,
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${this.credentials.apiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: '@cf/zhipuai/glm-4.7-flash',
            messages: [{ role: 'user', content: 'Hi' }],
            max_tokens: 5,
          }),
        }
      );

      if (!response.ok) {
        const errorData = await response.json() as Record<string, unknown>;
        return {
          isHealthy: false,
          latencyMs: Date.now() - startTime,
          error: `HTTP ${response.status}: ${JSON.stringify(errorData)}`,
        };
      }

      return { isHealthy: true, latencyMs: Date.now() - startTime };
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown error';
      return { isHealthy: false, latencyMs: Date.now() - startTime, error: errorMessage };
    }
  }

  // ---- Private: Binding mode ----

  private async chatViaBinding(
    modelId: string,
    messages: ChatMessage[],
    options: ChatOptions | undefined,
    startTime: number
  ): Promise<ChatResponse> {
    const result = await this.aiBinding!.run(modelId, {
      messages,
      tools: options?.tools,
      max_tokens: options?.maxTokens ?? 4096,
      temperature: options?.temperature ?? 0.7,
    }) as { response?: string; tool_calls?: any[] };

    let parsedToolCalls;
    if (result.tool_calls && result.tool_calls.length > 0) {
      parsedToolCalls = result.tool_calls.map((tc: any) => ({
        id: tc.id || `call_${Date.now()}`,
        name: tc.name || tc.function?.name,
        arguments: typeof tc.arguments === 'string' ? JSON.parse(tc.arguments) : tc.arguments
      }));
    }

    return {
      content: result.response ?? '',
      tool_calls: parsedToolCalls,
      tokensUsed: { input: 0, output: 0 }, // Binding mode doesn't report token counts
      model: modelId,
      provider: 'cloudflare',
      latencyMs: Date.now() - startTime,
    };
  }

  private async streamViaBinding(
    modelId: string,
    messages: ChatMessage[],
    options?: ChatOptions
  ): Promise<ReadableStream> {
    const eventStream = await this.aiBinding!.run(modelId, {
      messages,
      max_tokens: options?.maxTokens ?? 4096,
      temperature: options?.temperature ?? 0.7,
      stream: true,
    }) as ReadableStream;

    return eventStream;
  }

  // ---- Private: REST API mode (OpenAI-compatible) ----

  private async chatViaRestApi(
    modelId: string,
    messages: ChatMessage[],
    options: ChatOptions | undefined,
    startTime: number
  ): Promise<ChatResponse> {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.credentials.accountId}/ai/v1/chat/completions`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.credentials.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: modelId,
          messages,
          tools: options?.tools,
          max_tokens: options?.maxTokens ?? 4096,
          temperature: options?.temperature ?? 0.7,
          stream: false,
        }),
      }
    );

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Cloudflare AI API error (${response.status}): ${errorBody}`);
    }

    const data = await response.json() as {
      choices?: Array<{ 
        message?: { 
          content?: string;
          tool_calls?: Array<{
            id: string;
            function?: { name: string; arguments: string };
          }>;
        } 
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    const choice = data.choices?.[0]?.message;
    let parsedToolCalls;
    if (choice?.tool_calls && choice.tool_calls.length > 0) {
      parsedToolCalls = choice.tool_calls.map(tc => ({
        id: tc.id,
        name: tc.function?.name ?? '',
        arguments: tc.function?.arguments ? JSON.parse(tc.function.arguments) : {}
      }));
    }

    return {
      content: choice?.content ?? '',
      tool_calls: parsedToolCalls,
      tokensUsed: {
        input: data.usage?.prompt_tokens ?? 0,
        output: data.usage?.completion_tokens ?? 0,
      },
      model: modelId,
      provider: 'cloudflare',
      latencyMs: Date.now() - startTime,
    };
  }

  private async streamViaRestApi(
    modelId: string,
    messages: ChatMessage[],
    options?: ChatOptions
  ): Promise<ReadableStream> {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.credentials.accountId}/ai/v1/chat/completions`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.credentials.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: modelId,
          messages,
          max_tokens: options?.maxTokens ?? 4096,
          temperature: options?.temperature ?? 0.7,
          stream: true,
        }),
      }
    );

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Cloudflare AI stream error (${response.status}): ${errorBody}`);
    }

    if (!response.body) {
      throw new Error('Cloudflare AI returned no stream body');
    }

    return response.body;
  }
}

/**
 * Cloudflare Workers AI adapter for text embeddings.
 */
export class CloudflareEmbeddingAdapter implements IEmbeddingAdapter {
  readonly providerId = 'cloudflare';

  constructor(
    private readonly credentials: CloudflareCredentials,
    private readonly aiBinding?: WorkersAiBinding
  ) {}

  async embed(modelId: string, texts: string[]): Promise<EmbeddingResponse> {
    if (this.aiBinding) {
      return this.embedViaBinding(modelId, texts);
    }
    return this.embedViaRestApi(modelId, texts);
  }

  async testConnection(): Promise<{ isHealthy: boolean; latencyMs: number; error?: string }> {
    const startTime = Date.now();
    try {
      await this.embed('@cf/baai/bge-m3', ['test']);
      return { isHealthy: true, latencyMs: Date.now() - startTime };
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown error';
      return { isHealthy: false, latencyMs: Date.now() - startTime, error: errorMessage };
    }
  }

  private async embedViaBinding(modelId: string, texts: string[]): Promise<EmbeddingResponse> {
    const result = await this.aiBinding!.run(modelId, {
      text: texts,
    }) as { data?: Array<number[]> };

    const embeddings = result.data ?? [];
    const dimensions = embeddings[0]?.length ?? 0;

    return {
      embeddings,
      model: modelId,
      provider: 'cloudflare',
      dimensions,
    };
  }

  private async embedViaRestApi(modelId: string, texts: string[]): Promise<EmbeddingResponse> {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${this.credentials.accountId}/ai/v1/embeddings`,
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.credentials.apiToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: modelId,
          input: texts,
        }),
      }
    );

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Cloudflare embedding API error (${response.status}): ${errorBody}`);
    }

    const data = await response.json() as {
      data?: Array<{ embedding?: number[] }>;
    };

    const embeddings = data.data?.map((d) => d.embedding ?? []) ?? [];
    const dimensions = embeddings[0]?.length ?? 0;

    return {
      embeddings,
      model: modelId,
      provider: 'cloudflare',
      dimensions,
    };
  }
}
