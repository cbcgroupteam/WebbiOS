/**
 * Production AI Workspace & AI Services Client (`WP-P2-04`).
 *
 * Communicates strictly through the authenticated WebbiOS Core SDK & Gateway:
 * - Core capability discovery: `GET /v1/admin/workspace/capabilities`
 * - Independent `ai-services` App CRUD/status: `webbios.client.requestAppGateway('ai-services', ...)`
 * - Bounded SSE streaming: `webbios.client.streamAppGatewaySse('ai-services', ...)`
 *
 * Zero LLM SDKs, zero provider credentials, zero direct browser-to-provider calls.
 */

import { webbios } from '../api';
import type { AppGatewaySseEvent, AppGatewaySseResult } from '@webbios/sdk';

export const DEFAULT_AI_MODEL_ID = '@cf/google/gemma-4-26b-a4b-it';
export const ALT_AI_MODEL_ID = '@cf/aisingapore/gemma-sea-lion-v4-27b-it';

export type AiAvailabilityState =
  | 'loading'
  | 'not_installed'
  | 'disabled_or_unavailable'
  | 'owner_only_denied'
  | 'binding_unavailable'
  | 'ready_unverified_live'
  | 'ready'
  | 'provider_outage';

export interface WorkspaceTextHandoffCapability {
  enabled: true;
  subPath: string;
  requiredPermission: string;
  maxChars: number;
}

export interface WorkspaceSourceLinksCapability {
  enabled: true;
  listRoute: string;
  openSubPathTemplate: string;
  requiredPermission: string;
}

export interface WorkspaceCapabilitiesPayload {
  instanceId: string;
  advisoryOnly: boolean;
  executionAuthRecheckRequired: boolean;
  aiServicesAvailable: boolean;
  apps: Array<{
    slug: string;
    name: string;
    observedVersion: string;
    experienceMode: string;
    entryRoute?: string | null;
    textHandoff?: WorkspaceTextHandoffCapability | null;
    sourceLinks?: WorkspaceSourceLinksCapability | null;
  }>;
}

export interface AiModelItem {
  id: string;
  providerId: string;
  displayName: string;
  isDefault: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  inputNeuronsPerMillion: number;
  outputNeuronsPerMillion: number;
  supportsStreaming: boolean;
  supportsVietnamese: boolean;
  notes: string;
}

export interface AiProviderHealth {
  providerId: string;
  installed: boolean;
  bindingAvailable: boolean;
  modelConfigured: boolean;
  verifiedModelReadiness: 'unverified_no_live_probe' | 'verified';
  status: 'binding_unavailable' | 'ready_unverified_live' | 'ready';
  defaultModel: string;
  policy: string;
}

export interface AiSettingsData {
  defaultModel: string;
  providerPolicy: 'free_only';
  dailyLocalNeuronCap: number;
  maxOutputTokens: number;
  maxInputTokens: number;
}

export interface AiUsageSummary {
  utcDate: string;
  policy: string;
  dailyLocalNeuronCap: number;
  localEstimatedNeuronsUsed: number;
  localEstimatedNeuronsRemaining: number;
  reportedInputTokens: number;
  reportedOutputTokens: number;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  requestCount: number;
  accountQuotaAuthoritative: false;
  disclaimer: string;
}

export interface AiConversation {
  id: string;
  instance_id: string;
  user_id: string;
  title: string;
  model_id: string;
  status: string;
  total_input_tokens: number;
  total_output_tokens: number;
  total_neurons_est: number;
  created_at: string;
  updated_at: string;
}

export interface AiMessage {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  status: 'streaming' | 'completed' | 'interrupted' | 'failed';
  model_id?: string | null;
  provider_id?: string | null;
  input_tokens: number;
  output_tokens: number;
  neurons_est: number;
  usage_source: string;
  error_code?: string | null;
  parent_message_id?: string | null;
  created_at: string;
  completed_at?: string | null;
}

export function createIdempotencyKey(prefix = 'wbchat'): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '')
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}_${rand}`.slice(0, 64);
}

export const aiWorkspaceService = {
  async getCapabilities(): Promise<WorkspaceCapabilitiesPayload> {
    const res = await webbios.client.get('/workspace/capabilities');
    return res.data as WorkspaceCapabilitiesPayload;
  },

  async getProviderHealth(): Promise<AiProviderHealth> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/health/providers', {
      method: 'GET',
    });
    return res.data as AiProviderHealth;
  },

  async getModels(): Promise<{ defaultModel: string; models: AiModelItem[] }> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/models', {
      method: 'GET',
    });
    return res.data as { defaultModel: string; models: AiModelItem[] };
  },

  async getUsage(): Promise<AiUsageSummary> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/usage', {
      method: 'GET',
    });
    return res.data as AiUsageSummary;
  },

  async getSettings(): Promise<AiSettingsData> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/settings', {
      method: 'GET',
    });
    return res.data as AiSettingsData;
  },

  async updateSettings(patch: Partial<AiSettingsData>): Promise<AiSettingsData> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    return res.data as AiSettingsData;
  },

  async listConversations(): Promise<AiConversation[]> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/conversations', {
      method: 'GET',
    });
    return (res.data ?? []) as AiConversation[];
  },

  async createConversation(params: { title?: string; modelId?: string }): Promise<AiConversation> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/conversations', {
      method: 'POST',
      body: JSON.stringify(params),
    });
    return res.data as AiConversation;
  },

  async getConversation(id: string): Promise<{ conversation: AiConversation; messages: AiMessage[] }> {
    const res = await webbios.client.requestAppGateway('ai-services', `/v1/conversations/${encodeURIComponent(id)}`, {
      method: 'GET',
    });
    return res.data as { conversation: AiConversation; messages: AiMessage[] };
  },

  async updateConversation(id: string, patch: { title?: string; modelId?: string }): Promise<AiConversation> {
    const res = await webbios.client.requestAppGateway('ai-services', `/v1/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
    return res.data as AiConversation;
  },

  async deleteConversation(id: string): Promise<void> {
    await webbios.client.requestAppGateway('ai-services', `/v1/conversations/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async streamMessage(params: {
    conversationId: string;
    content: string;
    modelId?: string;
    idempotencyKey: string;
    signal?: AbortSignal;
    onEvent: (ev: AppGatewaySseEvent) => void;
  }): Promise<AppGatewaySseResult> {
    return webbios.client.streamAppGatewaySse(
      'ai-services',
      `/v1/conversations/${encodeURIComponent(params.conversationId)}/messages/stream`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': params.idempotencyKey },
        body: JSON.stringify({
          content: params.content,
          ...(params.modelId ? { modelId: params.modelId } : {}),
        }),
        signal: params.signal,
        onEvent: params.onEvent,
      }
    );
  },

  async regenerateMessage(params: {
    conversationId: string;
    userMessageId: string;
    modelId?: string;
    idempotencyKey: string;
    signal?: AbortSignal;
    onEvent: (ev: AppGatewaySseEvent) => void;
  }): Promise<AppGatewaySseResult> {
    return webbios.client.streamAppGatewaySse(
      'ai-services',
      `/v1/conversations/${encodeURIComponent(params.conversationId)}/messages/${encodeURIComponent(params.userMessageId)}/regenerate`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': params.idempotencyKey },
        body: JSON.stringify(params.modelId ? { modelId: params.modelId } : {}),
        signal: params.signal,
        onEvent: params.onEvent,
      }
    );
  },
};
