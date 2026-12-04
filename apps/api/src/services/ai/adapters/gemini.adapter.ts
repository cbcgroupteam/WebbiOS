/**
 * Google Gemini API Adapter
 *
 * Uses the Gemini REST API (generativelanguage.googleapis.com) for both
 * chat completions and text embeddings.
 */

import type {
  ILLMAdapter,
  IEmbeddingAdapter,
  ChatMessage,
  ChatOptions,
  ChatResponse,
  EmbeddingResponse,
  GeminiCredentials,
} from '../types';

const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';

/** Gemini API content part structure */
interface GeminiPart {
  text?: string;
  functionCall?: {
    name: string;
    args: any;
  };
  functionResponse?: {
    name: string;
    response: any;
  };
}

/** Gemini API content structure */
interface GeminiContent {
  role: 'user' | 'model' | 'function';
  parts: GeminiPart[];
}

/** Gemini API response types */
interface GeminiChatResponse {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
  };
}

interface GeminiEmbedResponse {
  embedding?: { values?: number[] };
}

interface GeminiBatchEmbedResponse {
  embeddings?: Array<{ values?: number[] }>;
}

/**
 * Google Gemini adapter for chat completions.
 */
export class GeminiLLMAdapter implements ILLMAdapter {
  readonly providerId = 'gemini';

  constructor(private readonly credentials: GeminiCredentials) {}

  async chat(
    modelId: string,
    messages: ChatMessage[],
    options?: ChatOptions
  ): Promise<ChatResponse> {
    const startTime = Date.now();
    const { contents, systemInstruction } = this.convertMessages(messages);
    
    let tools;
    if (options?.tools && options.tools.length > 0) {
      tools = [{
        functionDeclarations: options.tools.map(t => t.function)
      }];
    }

    const response = await fetch(
      `${GEMINI_BASE_URL}/models/${modelId}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.credentials.apiKey,
        },
        body: JSON.stringify({
          contents,
          systemInstruction,
          tools,
          generationConfig: {
            maxOutputTokens: options?.maxTokens ?? 4096,
            temperature: options?.temperature ?? 0.7,
          },
        }),
      }
    );

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Gemini API error (${response.status}): ${errorBody}`);
    }

    const data = await response.json() as GeminiChatResponse;
    const candidateParts = data.candidates?.[0]?.content?.parts ?? [];
    
    const textParts = candidateParts.filter(p => p.text).map(p => p.text).join('');
    
    const toolCalls = candidateParts
      .filter(p => p.functionCall)
      .map((p, idx) => ({
        id: `call_${Date.now()}_${idx}`,
        name: p.functionCall!.name,
        arguments: p.functionCall!.args
      }));

    return {
      content: textParts,
      tool_calls: toolCalls.length > 0 ? toolCalls : undefined,
      tokensUsed: {
        input: data.usageMetadata?.promptTokenCount ?? 0,
        output: data.usageMetadata?.candidatesTokenCount ?? 0,
      },
      model: modelId,
      provider: 'gemini',
      latencyMs: Date.now() - startTime,
    };
  }

  async chatStream(
    modelId: string,
    messages: ChatMessage[],
    options?: ChatOptions
  ): Promise<ReadableStream> {
    const { contents, systemInstruction } = this.convertMessages(messages);

    const response = await fetch(
      `${GEMINI_BASE_URL}/models/${modelId}:streamGenerateContent?alt=sse`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.credentials.apiKey,
        },
        body: JSON.stringify({
          contents,
          systemInstruction,
          generationConfig: {
            maxOutputTokens: options?.maxTokens ?? 4096,
            temperature: options?.temperature ?? 0.7,
          },
        }),
      }
    );

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Gemini stream error (${response.status}): ${errorBody}`);
    }

    if (!response.body) {
      throw new Error('Gemini returned no stream body');
    }

    // Transform Gemini SSE format to a standard text stream
    return this.transformGeminiStream(response.body);
  }

  async testConnection(): Promise<{ isHealthy: boolean; latencyMs: number; error?: string }> {
    const startTime = Date.now();
    try {
      const response = await fetch(
        `${GEMINI_BASE_URL}/models?key=${this.credentials.apiKey}`,
        { method: 'GET' }
      );

      if (!response.ok) {
        const errorBody = await response.text();
        return {
          isHealthy: false,
          latencyMs: Date.now() - startTime,
          error: `HTTP ${response.status}: ${errorBody}`,
        };
      }

      return { isHealthy: true, latencyMs: Date.now() - startTime };
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown error';
      return { isHealthy: false, latencyMs: Date.now() - startTime, error: errorMessage };
    }
  }

  /**
   * Convert standard ChatMessage[] to Gemini API format.
   * Gemini uses 'user'/'model' roles and separates system instructions.
   */
  private convertMessages(messages: ChatMessage[]): {
    contents: GeminiContent[];
    systemInstruction?: { parts: GeminiPart[] };
  } {
    const systemMessages = messages.filter((m) => m.role === 'system');
    const chatMessages = messages.filter((m) => m.role !== 'system');

    const systemInstruction = systemMessages.length > 0
      ? { parts: [{ text: systemMessages.map((m) => m.content).join('\n\n') }] }
      : undefined;

    const contents: GeminiContent[] = chatMessages.map((m) => {
      if (m.role === 'tool') {
        let parsedResult;
        try {
          parsedResult = JSON.parse(m.content);
        } catch {
          parsedResult = { result: m.content };
        }
        return {
          role: 'function' as any, // Gemini requires 'function' role for function responses
          parts: [{
            functionResponse: {
              name: m.name ?? 'unknown_tool',
              response: parsedResult
            }
          }]
        };
      }
      
      if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        return {
          role: 'model',
          parts: m.tool_calls.map(tc => ({
            functionCall: {
              name: tc.name,
              args: tc.arguments
            }
          }))
        };
      }

      return {
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }],
      };
    });

    return { contents, systemInstruction };
  }

  /**
   * Transform Gemini SSE stream into a plain text ReadableStream.
   * Gemini SSE format: `data: {"candidates":[{"content":{"parts":[{"text":"..."}]}}]}`
   */
  private transformGeminiStream(rawStream: ReadableStream): ReadableStream {
    const reader = rawStream.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    return new ReadableStream({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const jsonStr = line.slice(6).trim();
          if (jsonStr === '[DONE]') {
            controller.close();
            return;
          }
          try {
            const parsed = JSON.parse(jsonStr) as GeminiChatResponse;
            const text = parsed.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
            if (text) {
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ content: text })}\n\n`));
            }
          } catch {
            // Skip malformed JSON lines
          }
        }
      },
    });
  }
}

/**
 * Google Gemini adapter for text embeddings.
 */
export class GeminiEmbeddingAdapter implements IEmbeddingAdapter {
  readonly providerId = 'gemini';

  constructor(private readonly credentials: GeminiCredentials) {}

  async embed(modelId: string, texts: string[]): Promise<EmbeddingResponse> {
    if (texts.length === 1) {
      return this.embedSingle(modelId, texts[0]);
    }
    return this.embedBatch(modelId, texts);
  }

  async testConnection(): Promise<{ isHealthy: boolean; latencyMs: number; error?: string }> {
    const startTime = Date.now();
    try {
      await this.embedSingle('gemini-embedding-2', 'test');
      return { isHealthy: true, latencyMs: Date.now() - startTime };
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown error';
      return { isHealthy: false, latencyMs: Date.now() - startTime, error: errorMessage };
    }
  }

  private async embedSingle(modelId: string, text: string): Promise<EmbeddingResponse> {
    const response = await fetch(
      `${GEMINI_BASE_URL}/models/${modelId}:embedContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.credentials.apiKey,
        },
        body: JSON.stringify({
          content: { parts: [{ text }] },
        }),
      }
    );

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Gemini embedding API error (${response.status}): ${errorBody}`);
    }

    const data = await response.json() as GeminiEmbedResponse;
    const embedding = data.embedding?.values ?? [];

    return {
      embeddings: [embedding],
      model: modelId,
      provider: 'gemini',
      dimensions: embedding.length,
    };
  }

  private async embedBatch(modelId: string, texts: string[]): Promise<EmbeddingResponse> {
    const requests = texts.map((text) => ({
      model: `models/${modelId}`,
      content: { parts: [{ text }] },
    }));

    const response = await fetch(
      `${GEMINI_BASE_URL}/models/${modelId}:batchEmbedContents`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.credentials.apiKey,
        },
        body: JSON.stringify({ requests }),
      }
    );

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Gemini batch embedding API error (${response.status}): ${errorBody}`);
    }

    const data = await response.json() as GeminiBatchEmbedResponse;
    const embeddings = data.embeddings?.map((e) => e.values ?? []) ?? [];
    const dimensions = embeddings[0]?.length ?? 0;

    return {
      embeddings,
      model: modelId,
      provider: 'gemini',
      dimensions,
    };
  }
}
