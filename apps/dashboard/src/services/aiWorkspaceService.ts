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

export const WORKSPACE_AI_PROVIDER_APP_SLUG = 'ai-services';
export const DEFAULT_AI_MODEL_ID = '@cf/google/gemma-4-26b-a4b-it';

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

export interface WorkspaceActivityFeedLocalizedText {
  vi: string;
  en: string;
}

export interface WorkspaceActivityFeedAction {
  id: string;
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  pathTemplate: string;
  requiredPermission: string;
  input: 'none' | 'message';
  label: WorkspaceActivityFeedLocalizedText;
  done: WorkspaceActivityFeedLocalizedText;
  reverseActionId?: string;
}

export interface WorkspaceActivityFeedCapability {
  enabled: true;
  listRoute: string;
  openSubPathTemplate: string | null;
  requiredPermission: string;
  actions: WorkspaceActivityFeedAction[];
}

export interface WorkspaceImageReceiverCapability {
  enabled: true;
  routeTemplate: string;
  requiredPermission: string;
  publishRouteTemplate?: string | null;
  publishPermission?: string | null;
  label: { vi: string; en: string };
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
    activityFeed?: WorkspaceActivityFeedCapability | null;
    imageReceiver?: WorkspaceImageReceiverCapability | null;
  }>;
}

export interface AiModelItem {
  id: string;
  providerId: string;
  providerType?: string;
  displayName: string;
  pricingTier?: 'free' | 'paid';
  isDefault: boolean;
  priceKnown?: boolean;
  pricingModel?: 'per_token' | 'per_image' | 'image_tokens';
  inputUsdPer1M?: number;
  outputUsdPer1M?: number;
  imageUsdPerImage?: number;
  priceCheckedDate?: string;
  priceIsCustom?: boolean;
  descriptionEn?: string;
  descriptionVi?: string;
  contextWindow: number;
  maxOutputTokens: number;
  inputNeuronsPerMillion: number;
  outputNeuronsPerMillion: number;
  supportsStreaming: boolean;
  supportsVietnamese: boolean;
  notes: string;
}

export interface AiChatEligibleModel {
  id: string;
  providerId: string;
  providerType: string;
  displayName: string;
  pricingTier: 'free' | 'paid';
  isDefault: boolean;
  priceKnown?: boolean;
  pricingModel?: 'per_token' | 'per_image' | 'image_tokens';
  inputUsdPer1M?: number;
  outputUsdPer1M?: number;
  imageUsdPerImage?: number;
  priceCheckedDate?: string;
  priceIsCustom?: boolean;
  descriptionEn?: string;
  descriptionVi?: string;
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
  providerPolicy: 'free_only' | 'owner_keys';
  dailyLocalNeuronCap: number;
  maxOutputTokens: number;
  maxInputTokens: number;
  spendLimitMode?: 'capped' | 'no_limit' | 'unconfigured';
}

export interface AiProviderDataNotice {
  termsUrl: string;
  summaryEn: string;
  summaryVi: string;
  shortNoticeEn?: string;
  shortNoticeVi?: string;
  freeTierNoticeEn?: string;
  freeTierNoticeVi?: string;
}

export interface AiRecommendedModelEntry {
  modelId: string;
  displayName: string;
  capabilities: Array<'text' | 'image'>;
  defaultSelected: boolean;
  descriptionEn: string;
  descriptionVi: string;
  pricingModel?: 'per_token' | 'per_image' | 'image_tokens';
  supportedAspectRatios?: string[];
}

export interface AiProviderCatalogEntry {
  type: string;
  name: string;
  order: number;
  capabilities: Array<'text' | 'image'>;
  cardLine1En: string;
  cardLine1Vi: string;
  cardLine2En: string;
  cardLine2Vi: string;
  keyPageUrl: string;
  knownKeyPrefixes: string[];
  dataNoticeEn: string;
  dataNoticeVi: string;
  termsUrl: string;
  recommendedModels: AiRecommendedModelEntry[];
}

export interface AiAppUseCatalogEntry {
  appSlug: string;
  appNameEn: string;
  appNameVi: string;
  purpose: string;
  kind: 'text' | 'image';
  labelEn: string;
  labelVi: string;
}

export interface AiProviderDependencyItem {
  type: 'general_text' | 'general_image' | 'app_purpose' | 'backup' | 'conversations';
  purpose?: string;
  modelId?: string;
  labelEn: string;
  labelVi: string;
  count?: number;
}

export interface AiProviderView {
  id: string;
  providerType: string;
  displayName: string;
  builtIn: boolean;
  requiresApiKey: boolean;
  enabled: boolean;
  capabilities: Array<'text' | 'image'>;
  officialHost: string | null;
  keyLast4: string | null;
  keySetAt: string | null;
  lastTestedAt: string | null;
  lastTestStatus: string;
  lastTestErrorCode: string | null;
  isFreeTierKey: boolean;
  dataNotice: AiProviderDataNotice;
  selectedModelCount?: number;
  dependencies?: AiProviderDependencyItem[];
}

export interface AiRegisteredModelView {
  id: string;
  providerId: string;
  providerType: string;
  modelId: string;
  displayName: string;
  capabilities: Array<'text' | 'image'>;
  verifiedCapabilities: Array<'text' | 'image'>;
  source: string;
  lastTestedAt: string | null;
  lastTestStatus: string;
  lastTestErrorCode: string | null;
  verifiedForSelection: boolean;
  priceKnown: boolean;
  supportsAspectRatio?: boolean;
  supportsReferenceImages?: boolean;
  supportedAspectRatios?: string[];
  pricingModel?: 'per_token' | 'per_image' | 'image_tokens';
  inputUsdPer1M?: number;
  outputUsdPer1M?: number;
  imageUsdPerImage?: number;
  priceCheckedDate?: string;
  priceIsCustom?: boolean;
}

export interface AiDiscoveredModelView extends AiRegisteredModelView {
  selected: boolean;
  recommended: boolean;
  defaultSelected: boolean;
  descriptionEn?: string;
  descriptionVi?: string;
  priceSource?: 'owner' | 'provider' | 'catalog' | 'unknown';
}

export interface AiPurposeAssignmentView {
  purpose: string;
  mode: 'suggested' | 'explicit';
  primaryProviderId: string | null;
  primaryModelId: string | null;
  backupProviderId: string | null;
  backupModelId: string | null;
  primaryStatus: 'ok' | 'missing' | 'key_unreadable' | 'disabled' | 'rejected';
  primaryStatusMessage?: string;
}

export interface AiAuditRelayStatus {
  journal_id?: string;
  local_committed?: boolean;
  core_sync_status?: 'pending' | 'delivered' | 'uncertain' | 'failed_terminal';
  core_event_id?: string | null;
  core_error_code?: string | null;
}

export interface AiPricingRateView {
  providerType: string;
  modelId: string;
  inputUsdPer1M: number;
  outputUsdPer1M: number;
  imageUsdPerImage: number;
  longPromptThresholdTokens?: number;
  longPromptInputUsdPer1M?: number;
  longPromptOutputUsdPer1M?: number;
  sourceUrl: string;
  checkedDate: string;
  isCustom: boolean;
}

export interface AiSpendLimitView {
  scopeType: 'instance' | 'app';
  scopeId: string;
  dailyLimitUsd: number | null;
  monthlyLimitUsd: number | null;
  explicitlySet: boolean;
  effectiveMode: 'capped' | 'no_limit' | 'unconfigured';
}

export interface AiAsyncJobView<T = unknown> {
  jobId: string;
  jobType: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  result: T | null;
  errorCode: string | null;
  normalizedErrorCode: string | null;
  errorMessage: string | null;
  durationMs: number | null;
}

export interface AiImageJobView {
  jobId: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  providerId: string;
  modelId: string;
  aspectRatio: string;
  imageCount: number;
  resultCount: number;
  estimatedCostUsd: number;
  durationMs: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  images: Array<{
    imageIndex: number;
    mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
    totalBytes: number;
    totalChunks: number;
    sha256: string;
  }>;
}

export interface AiUsageSummary {
  utcDate: string;
  utcMonth?: string;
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
  spending?: {
    todayEstimatedUsd: number;
    monthEstimatedUsd: number;
    disclaimerEn: string;
    disclaimerVi: string;
    limits: AiSpendLimitView[];
    byDay: Array<{ utcDate: string; estimatedUsd: number; requests: number }>;
    byPurpose: Array<{ purpose: string; estimatedUsd: number; requests: number }>;
    byApp: Array<{ appSlug: string; estimatedUsd: number; requests: number }>;
    byModel: Array<{ providerType: string; modelId: string; estimatedUsd: number; requests: number }>;
  };
}

export interface AiConversation {
  id: string;
  instance_id: string;
  user_id: string;
  title: string;
  model_id: string;
  model_selection_mode?: 'follow_settings' | 'fixed';
  effective_model_id?: string;
  effective_model_status?: 'ok' | 'requires_paid_plan' | 'unavailable';
  status: string;
  total_input_tokens: number;
  total_output_tokens: number;
  total_neurons_est: number;
  created_at: string;
  updated_at: string;
}

export interface AiChatImageAttachment {
  jobId: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'expired';
  prompt: string;
  aspectRatio: string;
  providerId: string;
  providerType: string;
  modelId: string;
  estimatedCostUsd: number;
  billingOutcome?: 'free' | 'settled' | 'released' | 'unknown_spent' | 'reserved';
  retentionDays: number;
  expiresAt: string;
  expired?: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  mimeType: string | null;
  totalBytes: number;
  totalChunks: number;
}

export interface AiChatImageConfig {
  providerId: string;
  providerType: string;
  modelId: string;
  displayName: string;
  isFree: boolean;
  noPaidImageAiConfigured: boolean;
  configuredModelUnavailable?: boolean;
  supportedAspectRatios: string[];
  maxEstimatedCostUsd: number;
  pricingModel?: 'per_token' | 'per_image' | 'image_tokens';
  priceKnown: boolean;
  retentionDays: number;
  storageUsedBytes: number;
  storageLimitBytes: number;
  storageFull: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  freeFallback?: {
    providerId: string;
    providerType: string;
    modelId: string;
    displayName: string;
    supportedAspectRatios: string[];
    maxEstimatedCostUsd: number;
  };
}

export interface AiChatImageDraftResult {
  prompt: string;
  noTextDefault: boolean;
  isCover: boolean;
  suggestedAspectRatio: string;
  modelId: string;
  providerId: string;
  estimatedCostUsd: number;
  imageConfig: AiChatImageConfig;
}

export interface AiChatImageChunk {
  jobId: string;
  imageIndex: number;
  chunkIndex: number;
  totalChunks: number;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  totalBytes: number;
  sha256: string;
  dataB64: string;
  hasMoreChunks: boolean;
  nextChunkIndex: number | null;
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
  estimated_cost_usd_micros?: number;
  usage_source: string;
  error_code?: string | null;
  parent_message_id?: string | null;
  created_at: string;
  completed_at?: string | null;
  image_attachment?: AiChatImageAttachment;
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

  async getModels(): Promise<{
    defaultModel: string;
    providerPolicy?: 'free_only' | 'owner_keys';
    hasExternalProvider?: boolean;
    settingsEffectiveModelId?: string;
    chatEligibleModels?: AiChatEligibleModel[];
    models: AiModelItem[];
    registeredModels?: AiRegisteredModelView[];
  }> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/models', {
      method: 'GET',
    });
    return res.data as {
      defaultModel: string;
      providerPolicy?: 'free_only' | 'owner_keys';
      hasExternalProvider?: boolean;
      settingsEffectiveModelId?: string;
      chatEligibleModels?: AiChatEligibleModel[];
      models: AiModelItem[];
      registeredModels?: AiRegisteredModelView[];
    };
  },

  async listProviders(): Promise<{
    providers: AiProviderView[];
    supportedProviderTypes: string[];
    providerCatalog?: AiProviderCatalogEntry[];
  }> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/providers', { method: 'GET' });
    return res.data as {
      providers: AiProviderView[];
      supportedProviderTypes: string[];
      providerCatalog?: AiProviderCatalogEntry[];
    };
  },

  lastAuditResult: null as AiAuditRelayStatus | null,

  _captureAudit(res: unknown): AiAuditRelayStatus | null {
    const audit = (res as { audit?: AiAuditRelayStatus } | null)?.audit ?? null;
    aiWorkspaceService.lastAuditResult = audit;
    return audit;
  },

  async createProvider(params: {
    providerType: string;
    displayName?: string;
    apiKey: string;
    isFreeTierKey?: boolean;
  }): Promise<AiProviderView> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/providers', {
      method: 'POST',
      body: JSON.stringify(params),
    });
    aiWorkspaceService._captureAudit(res);
    return res.data as AiProviderView;
  },

  async updateProvider(
    providerId: string,
    patch: { displayName?: string; enabled?: boolean; apiKey?: string; isFreeTierKey?: boolean }
  ): Promise<AiProviderView> {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      `/v1/providers/${encodeURIComponent(providerId)}`,
      { method: 'PATCH', body: JSON.stringify(patch) }
    );
    aiWorkspaceService._captureAudit(res);
    return res.data as AiProviderView;
  },

  async deleteProvider(providerId: string): Promise<void> {
    const res = await webbios.client.requestAppGateway('ai-services', `/v1/providers/${encodeURIComponent(providerId)}`, {
      method: 'DELETE',
    });
    aiWorkspaceService._captureAudit(res);
  },

  async testProvider(providerId: string): Promise<{
    ok: boolean;
    providerId: string;
    modelCount?: number;
    errorCode?: string;
    normalizedErrorCode?: string;
    message: string;
  }> {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      `/v1/providers/${encodeURIComponent(providerId)}/test`,
      { method: 'POST' }
    );
    aiWorkspaceService._captureAudit(res);
    return res.data as {
      ok: boolean;
      providerId: string;
      modelCount?: number;
      errorCode?: string;
      normalizedErrorCode?: string;
      message: string;
    };
  },

  async discoverProviderModels(providerId: string): Promise<AiDiscoveredModelView[]> {
    const res = await this.discoverProviderModelsWithMeta(providerId);
    return res.models;
  },

  async discoverProviderModelsWithMeta(
    providerId: string
  ): Promise<{ models: AiDiscoveredModelView[]; hiddenUnpricedCount: number }> {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      `/v1/providers/${encodeURIComponent(providerId)}/models/discover`,
      { method: 'GET' }
    );
    const data = (res.data ?? {}) as { models?: AiDiscoveredModelView[]; hiddenUnpricedCount?: number };
    return {
      models: data.models ?? [],
      hiddenUnpricedCount: typeof data.hiddenUnpricedCount === 'number' ? data.hiddenUnpricedCount : 0,
    };
  },

  async saveSelectedModels(
    providerId: string,
    models: Array<{
      modelId: string;
      displayName?: string;
      capabilities: Array<'text' | 'image'>;
      source?: 'discovered' | 'manual';
    }>
  ): Promise<{ models: AiRegisteredModelView[]; addedModelIds: string[]; removedModelIds: string[] }> {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      `/v1/providers/${encodeURIComponent(providerId)}/models`,
      { method: 'PUT', body: JSON.stringify({ models }) }
    );
    aiWorkspaceService._captureAudit(res);
    return res.data as { models: AiRegisteredModelView[]; addedModelIds: string[]; removedModelIds: string[] };
  },

  async addManualModel(
    providerId: string,
    params: { modelId: string; displayName?: string; capabilities: Array<'text' | 'image'> }
  ): Promise<AiRegisteredModelView> {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      `/v1/providers/${encodeURIComponent(providerId)}/models`,
      { method: 'POST', body: JSON.stringify(params) }
    );
    aiWorkspaceService._captureAudit(res);
    return res.data as AiRegisteredModelView;
  },

  async startModelCheck(providerId: string, modelRecordId: string): Promise<AiAsyncJobView<AiRegisteredModelView>> {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      `/v1/providers/${encodeURIComponent(providerId)}/models/${encodeURIComponent(modelRecordId)}/test`,
      { method: 'POST' }
    );
    return res.data as AiAsyncJobView<AiRegisteredModelView>;
  },

  async getAsyncJob<T = unknown>(jobId: string): Promise<AiAsyncJobView<T>> {
    const res = await webbios.client.requestAppGateway('ai-services', `/v1/jobs/${encodeURIComponent(jobId)}`, {
      method: 'GET',
    });
    return res.data as AiAsyncJobView<T>;
  },

  async listPurposes(): Promise<AiPurposeAssignmentView[]> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/purposes', { method: 'GET' });
    return ((res.data as { purposes?: AiPurposeAssignmentView[] })?.purposes ?? []) as AiPurposeAssignmentView[];
  },

  async listPurposesWithCatalog(): Promise<{
    purposes: AiPurposeAssignmentView[];
    appUsesCatalog: AiAppUseCatalogEntry[];
  }> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/purposes', { method: 'GET' });
    const data = (res.data ?? {}) as {
      purposes?: AiPurposeAssignmentView[];
      appUsesCatalog?: AiAppUseCatalogEntry[];
    };
    return {
      purposes: data.purposes ?? [],
      appUsesCatalog: data.appUsesCatalog ?? [],
    };
  },

  async updatePurpose(
    purpose: string,
    body: {
      mode: 'suggested' | 'explicit';
      primaryProviderId?: string | null;
      primaryModelId?: string | null;
      backupProviderId?: string | null;
      backupModelId?: string | null;
      capability?: 'text' | 'image';
    }
  ): Promise<AiPurposeAssignmentView> {
    const res = await webbios.client.requestAppGateway('ai-services', `/v1/purposes/${encodeURIComponent(purpose)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    });
    aiWorkspaceService._captureAudit(res);
    return res.data as AiPurposeAssignmentView;
  },

  async listPricing(): Promise<{ disclaimerEn: string; disclaimerVi: string; rates: AiPricingRateView[] }> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/pricing', { method: 'GET' });
    return res.data as { disclaimerEn: string; disclaimerVi: string; rates: AiPricingRateView[] };
  },

  async updatePricing(params: {
    providerType: string;
    modelId: string;
    inputUsdPer1M?: number | null;
    outputUsdPer1M?: number | null;
    imageUsdPerImage?: number | null;
    confirmFree?: boolean;
    resetToCatalog?: boolean;
    capabilities?: Array<'text' | 'image'>;
    sourceUrl?: string;
  }): Promise<AiPricingRateView | null> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/pricing', {
      method: 'PUT',
      body: JSON.stringify(params),
    });
    aiWorkspaceService._captureAudit(res);
    return (res.data ?? null) as AiPricingRateView | null;
  },

  async listLimits(): Promise<{
    disclaimerEn: string;
    disclaimerVi: string;
    instanceLimitMode: 'capped' | 'no_limit' | 'unconfigured';
    limits: AiSpendLimitView[];
  }> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/limits', { method: 'GET' });
    return res.data as {
      disclaimerEn: string;
      disclaimerVi: string;
      instanceLimitMode: 'capped' | 'no_limit' | 'unconfigured';
      limits: AiSpendLimitView[];
    };
  },

  async updateLimit(params: {
    scopeType: 'instance' | 'app';
    scopeId: string;
    dailyLimitUsd: number | null;
    monthlyLimitUsd: number | null;
  }): Promise<AiSpendLimitView> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/limits', {
      method: 'PUT',
      body: JSON.stringify(params),
    });
    aiWorkspaceService._captureAudit(res);
    return res.data as AiSpendLimitView;
  },

  async startTextTrial(params: {
    prompt: string;
    purpose?: string;
    providerId?: string;
    modelId?: string;
  }): Promise<
    AiAsyncJobView<{
      text: string;
      modelId?: string;
      providerId?: string;
      estimatedCostUsd: number;
      durationMs: number;
      truncated?: boolean;
    }>
  > {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/trial/text', {
      method: 'POST',
      headers: { 'Idempotency-Key': createIdempotencyKey('trtxt') },
      body: JSON.stringify(params),
    });
    return res.data as AiAsyncJobView<{
      text: string;
      modelId?: string;
      providerId?: string;
      estimatedCostUsd: number;
      durationMs: number;
      truncated?: boolean;
    }>;
  },

  async getTextTrial(
    jobId: string
  ): Promise<
    AiAsyncJobView<{
      text: string;
      modelId?: string;
      providerId?: string;
      estimatedCostUsd: number;
      durationMs: number;
      truncated?: boolean;
    }>
  > {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      `/v1/trial/text/${encodeURIComponent(jobId)}`,
      { method: 'GET' }
    );
    return res.data as AiAsyncJobView<{
      text: string;
      modelId?: string;
      providerId?: string;
      estimatedCostUsd: number;
      durationMs: number;
      truncated?: boolean;
    }>;
  },

  async startImageTrial(params: {
    prompt: string;
    aspectRatio: string;
    purpose?: string;
    providerId?: string;
    modelId?: string;
  }): Promise<AiImageJobView> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/trial/image', {
      method: 'POST',
      headers: { 'Idempotency-Key': createIdempotencyKey('trimg') },
      body: JSON.stringify(params),
    });
    return res.data as AiImageJobView;
  },

  async getImageTrial(jobId: string): Promise<AiImageJobView> {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      `/v1/trial/image/${encodeURIComponent(jobId)}`,
      { method: 'GET' }
    );
    return res.data as AiImageJobView;
  },

  async fetchTrialImageDataUrl(jobId: string, imageIndex = 0): Promise<string> {
    const chunks: Uint8Array[] = [];
    let mimeType = 'image/png';
    let chunkIndex: number | null = 0;
    while (chunkIndex !== null) {
      const res = await webbios.client.requestAppGateway(
        'ai-services',
        `/v1/trial/image/${encodeURIComponent(jobId)}/result?imageIndex=${imageIndex}&chunkIndex=${chunkIndex}`,
        { method: 'GET' }
      );
      const data = res.data as { dataB64: string; mimeType: string; nextChunkIndex: number | null };
      mimeType = data.mimeType || mimeType;
      const bin = atob(data.dataB64);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      chunks.push(arr);
      chunkIndex = data.nextChunkIndex;
    }
    const totalLen = chunks.reduce((s, c) => s + c.byteLength, 0);
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    let binOut = '';
    const step = 0x8000;
    for (let i = 0; i < merged.length; i += step) {
      binOut += String.fromCharCode(...merged.subarray(i, i + step));
    }
    return `data:${mimeType};base64,${btoa(binOut)}`;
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
    aiWorkspaceService._captureAudit(res);
    return res.data as AiSettingsData;
  },

  async listConversations(): Promise<AiConversation[]> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/conversations', {
      method: 'GET',
    });
    return (res.data ?? []) as AiConversation[];
  },

  async createConversation(params: {
    title?: string;
    modelId?: string;
    modelSelectionMode?: 'follow_settings' | 'fixed';
  }): Promise<AiConversation> {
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

  async updateConversation(
    id: string,
    patch: { title?: string; modelId?: string; modelSelectionMode?: 'follow_settings' | 'fixed' }
  ): Promise<AiConversation> {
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

  async getGlobalChatImageConfig(): Promise<AiChatImageConfig> {
    const res = await webbios.client.requestAppGateway('ai-services', '/v1/image-config', {
      method: 'GET',
    });
    return res.data as AiChatImageConfig;
  },

  async getChatImageConfig(conversationId: string): Promise<AiChatImageConfig> {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      `/v1/conversations/${encodeURIComponent(conversationId)}/image-config`,
      { method: 'GET' }
    );
    return res.data as AiChatImageConfig;
  },

  async draftStandaloneChatImagePrompt(
    body: { requestText?: string; modelId?: string; language?: 'vi' | 'en' }
  ): Promise<AiChatImageDraftResult> {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      '/v1/images/draft',
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
    return res.data as AiChatImageDraftResult;
  },

  async draftChatImagePrompt(
    conversationId: string,
    body: { requestText?: string; modelId?: string; language?: 'vi' | 'en' }
  ): Promise<AiChatImageDraftResult> {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      `/v1/conversations/${encodeURIComponent(conversationId)}/images/draft`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    );
    return res.data as AiChatImageDraftResult;
  },

  async createChatImage(
    conversationId: string,
    body: {
      prompt: string;
      aspectRatio?: string;
      userMessageText?: string;
      expectedProviderId?: string;
      expectedModelId?: string;
      expectedMaxCostUsd?: number;
      useFreeFallback?: boolean;
    },
    idempotencyKey: string
  ): Promise<{ job: AiImageJobView; messageId: string; userMessageId: string | null; retentionDays: number }> {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      `/v1/conversations/${encodeURIComponent(conversationId)}/images`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify(body),
      }
    );
    return res.data as {
      job: AiImageJobView;
      messageId: string;
      userMessageId: string | null;
      retentionDays: number;
    };
  },

  async getChatImageJob(
    conversationId: string,
    jobId: string
  ): Promise<
    AiImageJobView & {
      messageId: string;
      retentionDays: number;
      billingOutcome?: 'free' | 'settled' | 'released' | 'unknown_spent' | 'reserved';
    }
  > {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      `/v1/conversations/${encodeURIComponent(conversationId)}/images/${encodeURIComponent(jobId)}`,
      { method: 'GET' }
    );
    return res.data as AiImageJobView & {
      messageId: string;
      retentionDays: number;
      billingOutcome?: 'free' | 'settled' | 'released' | 'unknown_spent' | 'reserved';
    };
  },

  async getChatImageChunk(
    conversationId: string,
    jobId: string,
    imageIndex = 0,
    chunkIndex = 0
  ): Promise<AiChatImageChunk> {
    const res = await webbios.client.requestAppGateway(
      'ai-services',
      `/v1/conversations/${encodeURIComponent(conversationId)}/images/${encodeURIComponent(jobId)}/chunks?imageIndex=${imageIndex}&chunkIndex=${chunkIndex}`,
      { method: 'GET' }
    );
    return res.data as AiChatImageChunk;
  },
};
