/**
 * Pure, deterministic state and concurrency controller for the Unified AI Workspace.
 *
 * Enforces:
 * - F-06 (Workspace session isolation): Every logout, session expiration, auth change,
 *   user switch, or instance change increments `sessionEpoch`, aborts any active stream,
 *   clears all state atomically, and fences every outstanding async response from
 *   repopulating state across an identity boundary.
 * - F-07 (Conversation concurrency): Every thread switch (`selectConversation`,
 *   `startNewChat`, active `deleteConversation`) increments `threadEpoch` and aborts any
 *   older generation. Every active generation owns a unique `generationToken` so stale
 *   `finally` handlers can never clear a newer request's controller or lock, duplicate
 *   inference is rejected synchronously, and unsent drafts / partial responses are
 *   handled safely.
 */

import { ApiHttpError } from '@webbios/sdk';
import type {
  AiAvailabilityState,
  AiChatEligibleModel,
  AiConversation,
  AiMessage,
  AiModelItem,
  AiProviderHealth,
  AiPurposeAssignmentView,
  AiRegisteredModelView,
  AiSettingsData,
  AiUsageSummary,
  WorkspaceCapabilitiesPayload,
} from '../services/aiWorkspaceService';
import type { AppGatewaySseEvent, AppGatewaySseResult } from '@webbios/sdk';

const DEFAULT_AI_MODEL_ID = '@cf/google/gemma-4-26b-a4b-it';

function createIdempotencyKey(prefix = 'ai'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export interface WorkspaceServiceAdapter {
  getCapabilities(): Promise<WorkspaceCapabilitiesPayload>;
  getProviderHealth(): Promise<AiProviderHealth>;
  getModels(): Promise<{
    defaultModel: string;
    providerPolicy?: 'free_only' | 'owner_keys';
    hasExternalProvider?: boolean;
    settingsEffectiveModelId?: string;
    chatEligibleModels?: AiChatEligibleModel[];
    models: AiModelItem[];
    registeredModels?: AiRegisteredModelView[];
  }>;
  listPurposes?(): Promise<AiPurposeAssignmentView[]>;
  getSettings(): Promise<AiSettingsData>;
  updateSettings(patch: Partial<AiSettingsData>): Promise<AiSettingsData>;
  getUsage(): Promise<AiUsageSummary>;
  listConversations(query?: string): Promise<AiConversation[]>;
  createConversation(input: {
    title?: string;
    modelId?: string;
    modelSelectionMode?: 'follow_settings' | 'fixed';
  }): Promise<AiConversation>;
  getConversation(conversationId: string): Promise<{ conversation: AiConversation; messages: AiMessage[] }>;
  updateConversation(
    conversationId: string,
    patch: { title?: string; modelId?: string; modelSelectionMode?: 'follow_settings' | 'fixed' }
  ): Promise<AiConversation>;
  deleteConversation(conversationId: string): Promise<void | { deleted: boolean; id: string }>;
  streamMessage(params: {
    conversationId: string;
    content: string;
    modelId?: string;
    idempotencyKey: string;
    signal?: AbortSignal;
    onEvent?: (event: AppGatewaySseEvent) => void;
  }): Promise<AppGatewaySseResult>;
  regenerateMessage(params: {
    conversationId: string;
    userMessageId: string;
    modelId?: string;
    idempotencyKey: string;
    signal?: AbortSignal;
    onEvent?: (event: AppGatewaySseEvent) => void;
  }): Promise<AppGatewaySseResult>;
}

export interface WorkspaceStateSnapshot {
  capabilities: WorkspaceCapabilitiesPayload | null;
  availability: AiAvailabilityState;
  availabilityError: string | null;
  providerHealth: AiProviderHealth | null;
  models: AiModelItem[];
  selectedModel: string;
  settingsDefaultChatModel: string;
  isFollowingSettings: boolean;
  hasExternalProvider: boolean;
  settings: AiSettingsData | null;
  usage: AiUsageSummary | null;
  conversations: AiConversation[];
  activeConversation: AiConversation | null;
  messages: AiMessage[];
  draft: string;
  isGenerating: boolean;
  lastStreamError: { code: string; message: string; interrupted?: boolean } | null;
}

export const FALLBACK_MODELS: AiModelItem[] = [
  {
    id: DEFAULT_AI_MODEL_ID,
    providerId: 'cloudflare-workers-ai',
    providerType: 'cloudflare-workers-ai',
    displayName: 'Gemma 4 26B A4B (Workers AI)',
    pricingTier: 'free',
    isDefault: true,
    contextWindow: 256_000,
    maxOutputTokens: 16_384,
    inputNeuronsPerMillion: 9_091,
    outputNeuronsPerMillion: 27_273,
    supportsStreaming: true,
    supportsVietnamese: true,
    notes: 'Default Free-first model on Cloudflare Workers AI.',
  },
];

export function createInitialWorkspaceState(): WorkspaceStateSnapshot {
  return {
    capabilities: null,
    availability: 'loading',
    availabilityError: null,
    providerHealth: null,
    models: [...FALLBACK_MODELS],
    selectedModel: DEFAULT_AI_MODEL_ID,
    settingsDefaultChatModel: DEFAULT_AI_MODEL_ID,
    isFollowingSettings: true,
    hasExternalProvider: false,
    settings: null,
    usage: null,
    conversations: [],
    activeConversation: null,
    messages: [],
    draft: '',
    isGenerating: false,
    lastStreamError: null,
  };
}

function extractApiError(err: unknown): { status?: number; errorCode?: string; message: string } {
  if (err instanceof ApiHttpError) {
    return { status: err.status, errorCode: err.errorCode, message: err.message };
  }
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    const status = typeof rec.status === 'number' ? rec.status : undefined;
    const errorCode = typeof rec.errorCode === 'string' ? rec.errorCode : undefined;
    const message = typeof rec.message === 'string' ? rec.message : 'Request failed.';
    return { status, errorCode, message };
  }
  return { message: err instanceof Error ? err.message : 'Request failed.' };
}

export class WorkspaceStore {
  private readonly service: WorkspaceServiceAdapter;
  private readonly listeners = new Set<() => void>();
  private state: WorkspaceStateSnapshot = createInitialWorkspaceState();

  private enabled = false;
  private sessionKey: string | null = null;
  private sessionEpoch = 0;
  private threadEpoch = 0;
  private refreshSeq = 0;
  private generationSeq = 0;
  private pendingSelectionEpoch: number | null = null;
  private activeGenerationToken: number | null = null;
  private activeAbortController: AbortController | null = null;
  /** R3-1: Per-new-chat explicit choice (NEVER bleeds into other conversations or reloads). */
  private pendingNewChatModel: string | null = null;
  /** S4-2 & S5-1: Track in-flight per-conversation model PATCH so Send & Regenerate await it and failures revert immediately. */
  private pendingModelSave: {
    convId: string;
    seq: number;
    promise: Promise<{ ok: boolean; errorCode?: string; errorMessage?: string }>;
  } | null = null;
  private modelSaveSeq = 0;
  /** R3-1: Server-derived Settings model used when starting a brand-new conversation. */
  private settingsEffectiveChatModel: string = DEFAULT_AI_MODEL_ID;

  constructor(service: WorkspaceServiceAdapter) {
    this.service = service;
  }

  getState(): WorkspaceStateSnapshot {
    return this.state;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(updater: (prev: WorkspaceStateSnapshot) => WorkspaceStateSnapshot): void {
    this.state = updater(this.state);
    for (const listener of this.listeners) {
      listener();
    }
  }

  private abortActiveGeneration(options: { clearState?: boolean } = {}): void {
    if (this.activeAbortController) {
      try {
        this.activeAbortController.abort();
      } catch {
        // ignore abort errors
      }
      this.activeAbortController = null;
    }
    this.activeGenerationToken = null;
    if (options.clearState && this.state.isGenerating) {
      this.setState((prev) => ({ ...prev, isGenerating: false }));
    }
  }

  /**
   * Synchronize identity/session boundary. Any change in `enabled` or `sessionKey`
   * immediately fences all in-flight work, aborts active generation, and clears state.
   */
  setSession(enabled: boolean, sessionKey: string | null): void {
    const normalizedKey = enabled ? sessionKey : null;
    if (this.enabled === enabled && this.sessionKey === normalizedKey) {
      return;
    }
    this.enabled = enabled;
    this.sessionKey = normalizedKey;
    this.sessionEpoch += 1;
    this.threadEpoch += 1;
    this.refreshSeq += 1;
    this.generationSeq += 1;
    this.pendingSelectionEpoch = null;
    this.pendingNewChatModel = null;
    this.pendingModelSave = null;
    this.abortActiveGeneration();
    this.state = createInitialWorkspaceState();
    for (const listener of this.listeners) {
      listener();
    }
  }

  dispose(): void {
    this.sessionEpoch += 1;
    this.threadEpoch += 1;
    this.generationSeq += 1;
    this.pendingSelectionEpoch = null;
    this.abortActiveGeneration();
    this.listeners.clear();
  }

  setSelectedModel(modelId: string): void {
    const activeConv = this.state.activeConversation;
    if (!activeConv) {
      // Brand-new unsaved conversation: pin only this new chat
      this.pendingNewChatModel = modelId;
      this.setState((prev) => ({ ...prev, selectedModel: modelId, isFollowingSettings: false }));
      return;
    }

    // Existing saved conversation: persist explicit fixed model to server for THIS conversation only
    this.pendingNewChatModel = null;
    const mySessionEpoch = this.sessionEpoch;
    const targetConvId = activeConv.id;
    const mySaveSeq = ++this.modelSaveSeq;
    // S5-1: Snapshot last server-confirmed state from conversations list (or current activeConv) so a failed save reverts cleanly
    const serverConvSnapshot =
      this.state.conversations.find((c) => c.id === targetConvId) ?? activeConv;
    const serverModelSnapshot =
      serverConvSnapshot.effective_model_id || serverConvSnapshot.model_id || this.settingsEffectiveChatModel;
    const serverFollowingSnapshot = serverConvSnapshot.model_selection_mode !== 'fixed';

    this.setState((prev) => ({
      ...prev,
      selectedModel: modelId,
      isFollowingSettings: false,
      lastStreamError: prev.lastStreamError?.code === 'MODEL_SAVE_FAILED' ? null : prev.lastStreamError,
      activeConversation:
        prev.activeConversation?.id === targetConvId
          ? {
              ...prev.activeConversation,
              model_id: modelId,
              model_selection_mode: 'fixed',
              effective_model_id: modelId,
            }
          : prev.activeConversation,
    }));

    if (typeof this.service.updateConversation === 'function') {
      const savePromise = this.service
        .updateConversation(targetConvId, { modelId, modelSelectionMode: 'fixed' })
        .then((updated) => {
          if (!this.enabled || mySessionEpoch !== this.sessionEpoch || mySaveSeq !== this.modelSaveSeq) {
            return { ok: false, errorCode: 'MODEL_SAVE_FAILED', errorMessage: 'Session changed.' };
          }
          const serverEffective = updated.effective_model_id || updated.model_id || modelId;
          this.setState((prev) => ({
            ...prev,
            conversations: prev.conversations.map((c) => (c.id === targetConvId ? updated : c)),
            activeConversation: prev.activeConversation?.id === targetConvId ? updated : prev.activeConversation,
            selectedModel: prev.activeConversation?.id === targetConvId ? serverEffective : prev.selectedModel,
            isFollowingSettings:
              prev.activeConversation?.id === targetConvId
                ? updated.model_selection_mode !== 'fixed'
                : prev.isFollowingSettings,
          }));
          return { ok: true };
        })
        .catch((err) => {
          const parsed = extractApiError(err);
          const errMessage = parsed.message || 'Could not switch the conversation model.';
          // S5-1: Immediately revert UI back to the server's model & mode and show MODEL_SAVE_FAILED at once
          if (this.enabled && mySessionEpoch === this.sessionEpoch && mySaveSeq === this.modelSaveSeq) {
            this.setState((prev) => {
              if (prev.activeConversation?.id !== targetConvId) return prev;
              return {
                ...prev,
                activeConversation: serverConvSnapshot,
                selectedModel: serverModelSnapshot,
                isFollowingSettings: serverFollowingSnapshot,
                lastStreamError: {
                  code: 'MODEL_SAVE_FAILED',
                  message: errMessage,
                },
              };
            });
          }
          return {
            ok: false,
            errorCode: 'MODEL_SAVE_FAILED',
            errorMessage: errMessage,
          };
        });

      const entry = { convId: targetConvId, seq: mySaveSeq, promise: savePromise };
      this.pendingModelSave = entry;
      void savePromise.finally(() => {
        if (this.pendingModelSave === entry) {
          this.pendingModelSave = null;
        }
      });
    }
  }

  /** S4-3 & S5-1: Return the active conversation (or brand-new chat) to following Settings > AI. */
  resetModelToSettings(): void {
    const activeConv = this.state.activeConversation;
    if (!activeConv) {
      this.pendingNewChatModel = null;
      this.setState((prev) => ({
        ...prev,
        selectedModel: this.settingsEffectiveChatModel,
        isFollowingSettings: true,
      }));
      return;
    }

    this.pendingNewChatModel = null;
    const mySessionEpoch = this.sessionEpoch;
    const targetConvId = activeConv.id;
    const mySaveSeq = ++this.modelSaveSeq;
    const serverConvSnapshot =
      this.state.conversations.find((c) => c.id === targetConvId) ?? activeConv;
    const serverModelSnapshot =
      serverConvSnapshot.effective_model_id || serverConvSnapshot.model_id || this.settingsEffectiveChatModel;
    const serverFollowingSnapshot = serverConvSnapshot.model_selection_mode !== 'fixed';

    this.setState((prev) => ({
      ...prev,
      selectedModel: this.settingsEffectiveChatModel,
      isFollowingSettings: true,
      lastStreamError: prev.lastStreamError?.code === 'MODEL_SAVE_FAILED' ? null : prev.lastStreamError,
      activeConversation:
        prev.activeConversation?.id === targetConvId
          ? {
              ...prev.activeConversation,
              model_selection_mode: 'follow_settings',
              effective_model_id: this.settingsEffectiveChatModel,
              effective_model_status: 'ok',
            }
          : prev.activeConversation,
    }));

    if (typeof this.service.updateConversation === 'function') {
      const savePromise = this.service
        .updateConversation(targetConvId, { modelSelectionMode: 'follow_settings' })
        .then((updated) => {
          if (!this.enabled || mySessionEpoch !== this.sessionEpoch || mySaveSeq !== this.modelSaveSeq) {
            return { ok: false, errorCode: 'MODEL_SAVE_FAILED', errorMessage: 'Session changed.' };
          }
          const serverEffective = updated.effective_model_id || this.settingsEffectiveChatModel;
          this.setState((prev) => ({
            ...prev,
            conversations: prev.conversations.map((c) => (c.id === targetConvId ? updated : c)),
            activeConversation: prev.activeConversation?.id === targetConvId ? updated : prev.activeConversation,
            selectedModel: prev.activeConversation?.id === targetConvId ? serverEffective : prev.selectedModel,
            isFollowingSettings:
              prev.activeConversation?.id === targetConvId
                ? updated.model_selection_mode !== 'fixed'
                : prev.isFollowingSettings,
          }));
          return { ok: true };
        })
        .catch((err) => {
          const parsed = extractApiError(err);
          const errMessage = parsed.message || 'Could not switch the conversation model.';
          // S5-1: Immediately revert UI back to the server's fixed model & mode and show MODEL_SAVE_FAILED at once
          if (this.enabled && mySessionEpoch === this.sessionEpoch && mySaveSeq === this.modelSaveSeq) {
            this.setState((prev) => {
              if (prev.activeConversation?.id !== targetConvId) return prev;
              return {
                ...prev,
                activeConversation: serverConvSnapshot,
                selectedModel: serverModelSnapshot,
                isFollowingSettings: serverFollowingSnapshot,
                lastStreamError: {
                  code: 'MODEL_SAVE_FAILED',
                  message: errMessage,
                },
              };
            });
          }
          return {
            ok: false,
            errorCode: 'MODEL_SAVE_FAILED',
            errorMessage: errMessage,
          };
        });

      const entry = { convId: targetConvId, seq: mySaveSeq, promise: savePromise };
      this.pendingModelSave = entry;
      void savePromise.finally(() => {
        if (this.pendingModelSave === entry) {
          this.pendingModelSave = null;
        }
      });
    }
  }

  setDraft(value: string): void {
    this.setState((prev) => ({ ...prev, draft: value }));
  }

  private async refreshUsageAndConversations(expectedSessionEpoch: number): Promise<void> {
    if (!this.enabled || expectedSessionEpoch !== this.sessionEpoch) return;
    try {
      const [convList, usageData] = await Promise.all([
        this.service.listConversations(),
        this.service.getUsage(),
      ]);
      if (!this.enabled || expectedSessionEpoch !== this.sessionEpoch) return;
      this.setState((prev) => ({
        ...prev,
        conversations: convList,
        usage: usageData,
      }));
    } catch {
      // Non-fatal background refresh error
    }
  }

  /**
   * Lightweight capabilities-only refresh triggered when an App is installed, updated,
   * enabled, disabled, or removed (Section 7.1). Updates Workspace actions/handoff targets
   * in place WITHOUT reloading or moving the chat list or open conversation.
   */
  async refreshCapabilitiesOnly(): Promise<void> {
    if (!this.enabled || !this.sessionKey) return;
    const mySessionEpoch = this.sessionEpoch;
    try {
      const caps = await this.service.getCapabilities();
      if (!this.enabled || mySessionEpoch !== this.sessionEpoch) return;
      this.setState((prev) => ({
        ...prev,
        capabilities: caps,
      }));
    } catch {
      // Non-fatal background capability refresh; preserve existing Workspace state
    }
  }

  async refreshWorkspace(): Promise<void> {
    if (!this.enabled || !this.sessionKey) return;
    const mySessionEpoch = this.sessionEpoch;
    const myRefreshSeq = ++this.refreshSeq;
    const isStale = () =>
      !this.enabled || mySessionEpoch !== this.sessionEpoch || myRefreshSeq !== this.refreshSeq;

    this.setState((prev) => ({ ...prev, availabilityError: null }));
    try {
      const caps = await this.service.getCapabilities();
      if (isStale()) return;

      if (!caps.aiServicesAvailable) {
        this.setState((prev) => ({
          ...prev,
          capabilities: caps,
          availability: 'not_installed',
          providerHealth: null,
          conversations: [],
          activeConversation: null,
          messages: [],
        }));
        return;
      }

      this.setState((prev) => ({ ...prev, capabilities: caps }));

      try {
        const [health, modelCatalog, convList, usageData] = await Promise.all([
          this.service.getProviderHealth(),
          this.service.getModels(),
          this.service.listConversations(),
          this.service.getUsage(),
        ]);
        if (isStale()) return;

        // S4-6 #2 & Chat Model Menu: Use server-authoritative `chatEligibleModels` directly,
        // falling back to `registeredModels` for price/description on older ai-services releases (e.g. 0.1.0-rc.7).
        const registeredByKey = new Map<string, NonNullable<typeof modelCatalog.registeredModels>[number]>();
        const registeredByModelId = new Map<string, NonNullable<typeof modelCatalog.registeredModels>[number]>();
        for (const rm of modelCatalog.registeredModels ?? []) {
          registeredByKey.set(`${rm.providerId}:${rm.modelId}`, rm);
          if (!registeredByModelId.has(rm.modelId)) {
            registeredByModelId.set(rm.modelId, rm);
          }
        }

        let mergedModels: AiModelItem[];
        if (Array.isArray(modelCatalog.chatEligibleModels)) {
          mergedModels = modelCatalog.chatEligibleModels.map((em) => {
            const rm = registeredByKey.get(`${em.providerId}:${em.id}`) ?? registeredByModelId.get(em.id);
            const isFree = em.pricingTier === 'free' || em.providerId === 'cloudflare-workers-ai';
            return {
              id: em.id,
              providerId: em.providerId,
              providerType: em.providerType,
              displayName: em.displayName,
              pricingTier: em.pricingTier,
              isDefault: em.isDefault,
              priceKnown: em.priceKnown ?? (isFree ? true : rm?.priceKnown),
              pricingModel: em.pricingModel ?? rm?.pricingModel,
              inputUsdPer1M: em.inputUsdPer1M ?? rm?.inputUsdPer1M,
              outputUsdPer1M: em.outputUsdPer1M ?? rm?.outputUsdPer1M,
              imageUsdPerImage: em.imageUsdPerImage ?? rm?.imageUsdPerImage,
              priceCheckedDate: em.priceCheckedDate ?? rm?.priceCheckedDate,
              priceIsCustom: em.priceIsCustom ?? rm?.priceIsCustom,
              descriptionEn: em.descriptionEn ?? (rm as { descriptionEn?: string } | undefined)?.descriptionEn,
              descriptionVi: em.descriptionVi ?? (rm as { descriptionVi?: string } | undefined)?.descriptionVi,
              contextWindow: 128_000,
              maxOutputTokens: 16_384,
              inputNeuronsPerMillion: 0,
              outputNeuronsPerMillion: 0,
              supportsStreaming: true,
              supportsVietnamese: true,
              notes: em.providerType,
            };
          });
        } else {
          // Backward compatibility with older mock/server responses without `chatEligibleModels`
          const builtInTextModels = (modelCatalog.models.length > 0 ? modelCatalog.models : FALLBACK_MODELS)
            .filter(
              (m) =>
                !(m as unknown as { capabilities?: string[] }).capabilities ||
                ((m as unknown as { capabilities?: string[] }).capabilities!.includes('text') &&
                  !(m as unknown as { capabilities?: string[] }).capabilities!.includes('image'))
            )
            .map((m) => ({
              ...m,
              providerType: m.providerType ?? 'cloudflare-workers-ai',
              pricingTier: (m.pricingTier ?? 'free') as 'free' | 'paid',
            }));
          const verifiedExternalTextModels: AiModelItem[] = (modelCatalog.registeredModels ?? [])
            .filter(
              (rm) =>
                rm.providerId !== 'cloudflare-workers-ai' &&
                rm.verifiedForSelection &&
                rm.verifiedCapabilities.includes('text') &&
                !rm.capabilities.includes('image') &&
                rm.priceKnown
            )
            .map((rm) => ({
              id: rm.modelId,
              providerId: rm.providerId,
              providerType: rm.providerType,
              displayName: rm.displayName,
              pricingTier: 'paid' as const,
              isDefault: false,
              contextWindow: 128_000,
              maxOutputTokens: 16_384,
              inputNeuronsPerMillion: 0,
              outputNeuronsPerMillion: 0,
              supportsStreaming: true,
              supportsVietnamese: true,
              notes: rm.providerType,
            }));
          mergedModels = [...builtInTextModels];
          for (const ext of verifiedExternalTextModels) {
            if (!mergedModels.some((m) => m.id === ext.id)) {
              mergedModels.push(ext);
            }
          }
        }

        const serverSettingsModel =
          modelCatalog.settingsEffectiveModelId || modelCatalog.defaultModel || DEFAULT_AI_MODEL_ID;
        this.settingsEffectiveChatModel = serverSettingsModel;
        const hasExtProvider =
          modelCatalog.hasExternalProvider ??
          (modelCatalog.registeredModels ?? []).some((rm) => rm.providerId !== 'cloudflare-workers-ai');

        const nextAvailability: AiAvailabilityState = !health.bindingAvailable
          ? 'binding_unavailable'
          : health.status === 'ready'
            ? 'ready'
            : 'ready_unverified_live';

        this.setState((prev) => {
          const activeId = prev.activeConversation?.id;
          const refreshedActive = activeId ? convList.find((c) => c.id === activeId) ?? prev.activeConversation : null;
          const activeEffective =
            refreshedActive?.effective_model_id || refreshedActive?.model_id || null;
          const following = refreshedActive
            ? refreshedActive.model_selection_mode !== 'fixed'
            : this.pendingNewChatModel === null;
          return {
            ...prev,
            providerHealth: health,
            models: mergedModels,
            hasExternalProvider: hasExtProvider,
            settingsDefaultChatModel: serverSettingsModel,
            isFollowingSettings: following,
            activeConversation: refreshedActive,
            selectedModel: activeEffective ?? this.pendingNewChatModel ?? serverSettingsModel,
            conversations: convList,
            usage: usageData,
            availability: nextAvailability,
          };
        });

        try {
          const [settingsData, purposesData] = await Promise.all([
            this.service.getSettings(),
            this.service.listPurposes ? this.service.listPurposes().catch(() => []) : Promise.resolve([]),
          ]);
          if (isStale()) return;

          // R3-1: Track server Settings model for new chats; open conversations ALWAYS show server `effective_model_id`
          const chatPurpose = purposesData.find((p) => p.purpose === 'workspace_chat');
          const effectiveChatModel =
            modelCatalog.settingsEffectiveModelId ||
            (settingsData.providerPolicy === 'owner_keys' &&
            chatPurpose?.mode === 'explicit' &&
            chatPurpose.primaryModelId &&
            chatPurpose.primaryStatus === 'ok'
              ? chatPurpose.primaryModelId
              : settingsData.defaultModel || modelCatalog.defaultModel || DEFAULT_AI_MODEL_ID);
          this.settingsEffectiveChatModel = effectiveChatModel;

          const effectiveAvailability: AiAvailabilityState =
            settingsData.providerPolicy === 'owner_keys' && nextAvailability === 'binding_unavailable'
              ? 'ready'
              : nextAvailability;

          this.setState((prev) => {
            const openConv = prev.activeConversation;
            const openEffective = openConv
              ? openConv.effective_model_id ||
                (openConv.model_selection_mode === 'follow_settings' ? effectiveChatModel : openConv.model_id)
              : null;
            const following = openConv
              ? openConv.model_selection_mode !== 'fixed'
              : this.pendingNewChatModel === null;
            return {
              ...prev,
              settings: settingsData,
              settingsDefaultChatModel: effectiveChatModel,
              isFollowingSettings: following,
              availability: effectiveAvailability,
              selectedModel: openEffective ?? this.pendingNewChatModel ?? effectiveChatModel,
            };
          });
        } catch {
          // Settings endpoint optional if caller lacks settings.manage
        }
      } catch (err) {
        if (isStale()) return;
        const parsed = extractApiError(err);
        if (
          parsed.status === 403 &&
          (parsed.errorCode === 'OWNER_ONLY_PILOT' ||
            parsed.errorCode === 'OWNER_ONLY_ROUTE' ||
            parsed.errorCode === 'OWNER_SESSION_REQUIRED' ||
            parsed.errorCode === 'INSUFFICIENT_SCOPE')
        ) {
          this.setState((prev) => ({
            ...prev,
            availability: 'owner_only_denied',
            availabilityError: parsed.message,
          }));
          return;
        }
        if (parsed.status === 404 || parsed.status === 503) {
          this.setState((prev) => ({
            ...prev,
            availability: 'disabled_or_unavailable',
            availabilityError: parsed.message,
          }));
          return;
        }
        this.setState((prev) => ({
          ...prev,
          availability: 'provider_outage',
          availabilityError: parsed.message || 'Unable to reach AI Services.',
        }));
      }
    } catch (err) {
      if (isStale()) return;
      this.setState((prev) => ({
        ...prev,
        availability: 'disabled_or_unavailable',
        availabilityError: err instanceof Error ? err.message : 'Failed to load workspace capabilities.',
      }));
    }
  }

  startNewChat(): void {
    this.threadEpoch += 1;
    this.generationSeq += 1;
    this.pendingSelectionEpoch = null;
    this.pendingNewChatModel = null;
    this.pendingModelSave = null;
    this.abortActiveGeneration();
    this.setState((prev) => ({
      ...prev,
      isGenerating: false,
      activeConversation: null,
      messages: [],
      selectedModel: this.settingsEffectiveChatModel,
      isFollowingSettings: true,
      lastStreamError: null,
    }));
  }

  /**
   * U3 + T6: Detach any previously active conversation so the next message starts a brand-new
   * conversation, while preserving the user's chosen model (`selectedModel` / `isFollowingSettings`
   * / `pendingNewChatModel`).
   */
  detachConversationKeepModel(): void {
    this.threadEpoch += 1;
    this.generationSeq += 1;
    this.pendingSelectionEpoch = null;
    this.pendingModelSave = null;
    this.abortActiveGeneration();
    const chosenModel = !this.state.isFollowingSettings ? this.state.selectedModel : null;
    this.pendingNewChatModel = chosenModel;
    this.setState((prev) => ({
      ...prev,
      isGenerating: false,
      activeConversation: null,
      messages: [],
      lastStreamError: null,
    }));
  }

  async selectConversation(conversationId: string): Promise<void> {
    if (!this.enabled || !this.sessionKey) return;
    const mySessionEpoch = this.sessionEpoch;
    this.threadEpoch += 1;
    this.generationSeq += 1;
    const myThreadEpoch = this.threadEpoch;
    this.pendingSelectionEpoch = myThreadEpoch;
    this.pendingNewChatModel = null;
    this.pendingModelSave = null;

    this.abortActiveGeneration();
    // Immediately clear previous activeConversation/messages so no send/regenerate can
    // target the previous conversation while the new selection is pending; preserve draft.
    this.setState((prev) => ({
      ...prev,
      isGenerating: false,
      activeConversation: null,
      messages: [],
      lastStreamError: null,
    }));

    try {
      const data = await this.service.getConversation(conversationId);
      if (!this.enabled || mySessionEpoch !== this.sessionEpoch || myThreadEpoch !== this.threadEpoch) {
        return;
      }

      // R3-1: Always display the server-computed effective_model_id for the opened conversation
      const displayModel =
        data.conversation.effective_model_id ||
        data.conversation.model_id ||
        this.settingsEffectiveChatModel;

      this.setState((prev) => ({
        ...prev,
        activeConversation: data.conversation,
        messages: data.messages,
        selectedModel: displayModel,
        isFollowingSettings: data.conversation.model_selection_mode !== 'fixed',
      }));
    } catch (err) {
      if (!this.enabled || mySessionEpoch !== this.sessionEpoch || myThreadEpoch !== this.threadEpoch) {
        return;
      }
      const parsed = extractApiError(err);
      this.setState((prev) => ({
        ...prev,
        activeConversation: null,
        messages: [],
        lastStreamError: {
          code: parsed.errorCode ?? 'CONVERSATION_LOAD_FAILED',
          message: parsed.message || 'Failed to load selected conversation.',
        },
      }));
    } finally {
      if (this.pendingSelectionEpoch === myThreadEpoch) {
        this.pendingSelectionEpoch = null;
      }
    }
  }

  stopGeneration(): void {
    this.abortActiveGeneration({ clearState: true });
  }

  async sendMessage(contentOverride?: string): Promise<void> {
    if (!this.enabled || !this.sessionKey) return;
    if (this.pendingSelectionEpoch !== null) return;
    const text = (contentOverride ?? this.state.draft).trim();
    if (!text || this.activeGenerationToken !== null) return;

    if (this.state.availability !== 'ready' && this.state.availability !== 'ready_unverified_live') {
      this.setState((prev) => ({
        ...prev,
        lastStreamError: {
          code: 'AI_UNAVAILABLE',
          message: prev.availabilityError ?? 'AI Services is not ready to process messages.',
        },
      }));
      return;
    }

    const mySessionEpoch = this.sessionEpoch;
    const myThreadEpoch = this.threadEpoch;
    const myGenToken = ++this.generationSeq;
    const controller = new AbortController();

    this.activeGenerationToken = myGenToken;
    this.activeAbortController = controller;

    const isSameSession = () => this.enabled && mySessionEpoch === this.sessionEpoch;
    const isSameThread = () => isSameSession() && myThreadEpoch === this.threadEpoch;
    const isCurrentGeneration = () => isSameThread() && this.activeGenerationToken === myGenToken;
    const isLatestGenerationForThread = () => isSameThread() && myGenToken === this.generationSeq;

    const previousDraft = contentOverride === undefined ? this.state.draft : null;
    const modelForTurn = this.state.selectedModel;
    // R3-1: New conversation uses `pendingNewChatModel` ONLY if picked on THIS new chat;
    // existing conversations use server-persisted `model_selection_mode` + `model_id` (zero cross-conversation bleed).
    const newChatExplicitModel = !this.state.activeConversation ? this.pendingNewChatModel ?? undefined : undefined;
    let conv = this.state.activeConversation;
    let streamStarted = false;

    this.setState((prev) => ({
      ...prev,
      isGenerating: true,
      lastStreamError: null,
      draft: contentOverride === undefined ? '' : prev.draft,
    }));

    try {
      // S4-2: Wait for any pending per-conversation model PATCH before sending; fail closed if it failed!
      if (conv && this.pendingModelSave && this.pendingModelSave.convId === conv.id) {
        const saveRes = await this.pendingModelSave.promise;
        if (!isCurrentGeneration() || controller.signal.aborted) {
          return;
        }
        if (!saveRes.ok) {
          this.setState((prev) => ({
            ...prev,
            draft: previousDraft !== null ? previousDraft : prev.draft,
            lastStreamError: {
              code: saveRes.errorCode ?? 'MODEL_SAVE_FAILED',
              message: saveRes.errorMessage ?? 'Could not switch the conversation model.',
            },
          }));
          return;
        }
        conv = this.state.activeConversation ?? conv;
      }

      if (!conv) {
        const created = await this.service.createConversation({
          title: text.slice(0, 60),
          ...(newChatExplicitModel ? { modelId: newChatExplicitModel, modelSelectionMode: 'fixed' as const } : {}),
        });
        this.pendingNewChatModel = null;
        if (!isSameSession()) return;
        this.setState((prev) => ({
          ...prev,
          conversations: [created, ...prev.conversations.filter((c) => c.id !== created.id)],
        }));
        if (!isCurrentGeneration() || controller.signal.aborted) {
          return;
        }
        conv = created;
        const createdEffective = created.effective_model_id || created.model_id || modelForTurn;
        this.setState((prev) => ({
          ...prev,
          activeConversation: created,
          selectedModel: createdEffective,
        }));
      }

      if (!isCurrentGeneration() || controller.signal.aborted) {
        return;
      }

      const tempUserId = `pending_user_${Date.now()}_${myGenToken}`;
      const tempAssistantId = `pending_asst_${Date.now()}_${myGenToken}`;
      const nowIso = new Date().toISOString();
      streamStarted = true;

      this.setState((prev) => ({
        ...prev,
        messages: [
          ...prev.messages,
          {
            id: tempUserId,
            conversation_id: conv!.id,
            role: 'user',
            content: text,
            status: 'completed',
            input_tokens: 0,
            output_tokens: 0,
            neurons_est: 0,
            usage_source: 'pending',
            created_at: nowIso,
          },
          {
            id: tempAssistantId,
            conversation_id: conv!.id,
            role: 'assistant',
            content: '',
            status: 'streaming',
            model_id: modelForTurn,
            input_tokens: 0,
            output_tokens: 0,
            neurons_est: 0,
            usage_source: 'reserved',
            created_at: nowIso,
          },
        ],
      }));

      const idempKey = createIdempotencyKey('msg');

      const result = await this.service.streamMessage({
        conversationId: conv.id,
        content: text,
        idempotencyKey: idempKey,
        signal: controller.signal,
        onEvent: (ev) => {
          if (!isCurrentGeneration()) return;
          if (ev.event === 'delta') {
            try {
              const payload = JSON.parse(ev.data) as { text?: string; messageId?: string };
              if (typeof payload.text === 'string' && payload.text.length > 0) {
                this.setState((prev) => ({
                  ...prev,
                  messages: prev.messages.map((m) =>
                    m.id === tempAssistantId || (payload.messageId && m.id === payload.messageId)
                      ? {
                          ...m,
                          id: payload.messageId ?? m.id,
                          content: m.content + payload.text,
                        }
                      : m
                  ),
                }));
              }
            } catch {
              // ignore malformed delta
            }
          } else if (ev.event === 'done') {
            try {
              const payload = JSON.parse(ev.data) as {
                messageId?: string;
                modelId?: string;
                providerId?: string;
                usage?: {
                  inputTokens?: number;
                  outputTokens?: number;
                  neuronsEst?: number;
                  estimatedCostUsdMicros?: number;
                  usageAccuracy?: string;
                };
              };
              this.setState((prev) => ({
                ...prev,
                availability: 'ready',
                messages: prev.messages.map((m) =>
                  m.id === tempAssistantId || (payload.messageId && m.id === payload.messageId)
                    ? {
                        ...m,
                        id: payload.messageId ?? m.id,
                        model_id: payload.modelId ?? m.model_id,
                        provider_id: payload.providerId ?? m.provider_id,
                        status: 'completed',
                        input_tokens: payload.usage?.inputTokens ?? m.input_tokens,
                        output_tokens: payload.usage?.outputTokens ?? m.output_tokens,
                        neurons_est: payload.usage?.neuronsEst ?? m.neurons_est,
                        estimated_cost_usd_micros:
                          payload.usage?.estimatedCostUsdMicros ?? m.estimated_cost_usd_micros,
                        usage_source: payload.usage?.usageAccuracy ?? m.usage_source,
                      }
                    : m
                ),
              }));
            } catch {
              // ignore
            }
          } else if (ev.event === 'error') {
            try {
              const payload = JSON.parse(ev.data) as {
                code?: string;
                message?: string;
                interrupted?: boolean;
                messageId?: string;
                modelId?: string;
                providerId?: string;
                usageAccuracy?: string;
                usage?: {
                  inputTokens?: number;
                  outputTokens?: number;
                  neuronsEst?: number;
                  estimatedCostUsdMicros?: number;
                  usageAccuracy?: string;
                };
              };
              this.setState((prev) => ({
                ...prev,
                lastStreamError: {
                  code: payload.code ?? 'STREAM_INTERRUPTED',
                  message: payload.message ?? 'Generation interrupted.',
                  interrupted: true,
                },
                messages: prev.messages.map((m) =>
                  m.id === tempAssistantId || (payload.messageId && m.id === payload.messageId)
                    ? {
                        ...m,
                        id: payload.messageId ?? m.id,
                        model_id: payload.modelId ?? m.model_id,
                        provider_id: payload.providerId ?? m.provider_id,
                        status: 'interrupted',
                        error_code: payload.code ?? 'STREAM_INTERRUPTED',
                        input_tokens: payload.usage?.inputTokens ?? m.input_tokens,
                        output_tokens: payload.usage?.outputTokens ?? m.output_tokens,
                        neurons_est: payload.usage?.neuronsEst ?? m.neurons_est,
                        estimated_cost_usd_micros:
                          payload.usage?.estimatedCostUsdMicros ?? m.estimated_cost_usd_micros,
                        usage_source: payload.usage?.usageAccuracy ?? payload.usageAccuracy ?? 'estimated_interrupted',
                      }
                    : m
                ),
              }));
            } catch {
              // ignore
            }
          }
        },
      });

      // Only the latest generation on this session & thread may reconcile state (including after
      // Stop). If a newer generation B started (and even if B already finished, making
      // activeGenerationToken null), `myGenToken !== this.generationSeq` fences stale A out.
      if (!isLatestGenerationForThread()) {
        return;
      }

      if (!result.completed) {
        this.setState((prev) => ({
          ...prev,
          lastStreamError: prev.lastStreamError ?? {
            code: result.errorCode ?? 'STREAM_INCOMPLETE',
            message: result.errorMessage ?? 'Stream ended before verified completion.',
            interrupted: true,
          },
          messages: prev.messages.map((m) =>
            m.id === tempAssistantId && m.status === 'streaming'
              ? {
                  ...m,
                  status: 'interrupted',
                  error_code: result.errorCode ?? 'STREAM_INCOMPLETE',
                  usage_source: 'estimated_interrupted',
                }
              : m
          ),
        }));
      }

      try {
        const fresh = await this.service.getConversation(conv.id);
        if (isLatestGenerationForThread()) {
          this.setState((prev) => ({
            ...prev,
            activeConversation: fresh.conversation,
            messages: fresh.messages,
          }));
        }
      } catch {
        // Keep local partial state truthfully visible
      }

      if (isLatestGenerationForThread()) {
        await this.refreshUsageAndConversations(mySessionEpoch);
      }
    } catch (err) {
      if (!isLatestGenerationForThread()) return;
      const parsed = extractApiError(err);
      const errCode = parsed.errorCode ?? 'REQUEST_FAILED';
      const errMsg = parsed.message || 'Failed to send message.';
      this.setState((prev) => ({
        ...prev,
        // Restore unsent draft only if failure occurred before streaming started and user hasn't typed a new draft
        draft: !streamStarted && previousDraft !== null && prev.draft === '' ? previousDraft : prev.draft,
        lastStreamError: { code: errCode, message: errMsg, interrupted: true },
        messages: prev.messages.map((m) =>
          m.status === 'streaming' ? { ...m, status: 'failed', error_code: errCode } : m
        ),
      }));
    } finally {
      // Strictly fenced: a stale request can NEVER clear a newer generation's controller or lock
      if (this.activeGenerationToken === myGenToken) {
        this.activeAbortController = null;
        this.activeGenerationToken = null;
        if (isSameSession()) {
          this.setState((prev) => ({ ...prev, isGenerating: false }));
        }
      }
    }
  }

  async regenerateResponse(userMessageId: string): Promise<void> {
    if (!this.enabled || !this.sessionKey) return;
    if (this.pendingSelectionEpoch !== null) return;
    const conv = this.state.activeConversation;
    if (!conv || this.activeGenerationToken !== null) return;

    const mySessionEpoch = this.sessionEpoch;
    const myThreadEpoch = this.threadEpoch;
    const myGenToken = ++this.generationSeq;
    const controller = new AbortController();

    this.activeGenerationToken = myGenToken;
    this.activeAbortController = controller;

    const isSameSession = () => this.enabled && mySessionEpoch === this.sessionEpoch;
    const isSameThread = () => isSameSession() && myThreadEpoch === this.threadEpoch;
    const isCurrentGeneration = () => isSameThread() && this.activeGenerationToken === myGenToken;
    const isLatestGenerationForThread = () => isSameThread() && myGenToken === this.generationSeq;

    const modelForTurn = this.state.selectedModel;
    const tempAssistantId = `regen_asst_${Date.now()}_${myGenToken}`;

    this.setState((prev) => ({
      ...prev,
      isGenerating: true,
      lastStreamError: null,
      messages: [
        ...prev.messages,
        {
          id: tempAssistantId,
          conversation_id: conv.id,
          role: 'assistant',
          content: '',
          status: 'streaming',
          model_id: modelForTurn,
          input_tokens: 0,
          output_tokens: 0,
          neurons_est: 0,
          usage_source: 'reserved',
          parent_message_id: userMessageId,
          created_at: new Date().toISOString(),
        },
      ],
    }));

    try {
      // S4-2: Wait for any pending per-conversation model PATCH before regenerating; fail closed if it failed!
      if (this.pendingModelSave && this.pendingModelSave.convId === conv.id) {
        const saveRes = await this.pendingModelSave.promise;
        if (!isCurrentGeneration() || controller.signal.aborted) {
          return;
        }
        if (!saveRes.ok) {
          this.setState((prev) => ({
            ...prev,
            messages: prev.messages.filter((m) => m.id !== tempAssistantId),
            lastStreamError: {
              code: saveRes.errorCode ?? 'MODEL_SAVE_FAILED',
              message: saveRes.errorMessage ?? 'Could not switch the conversation model.',
            },
          }));
          return;
        }
      }

      const result = await this.service.regenerateMessage({
        conversationId: conv.id,
        userMessageId,
        idempotencyKey: createIdempotencyKey('regen'),
        signal: controller.signal,
        onEvent: (ev) => {
          if (!isCurrentGeneration()) return;
          if (ev.event === 'delta') {
            try {
              const payload = JSON.parse(ev.data) as { text?: string; messageId?: string };
              if (payload.text) {
                this.setState((prev) => ({
                  ...prev,
                  messages: prev.messages.map((m) =>
                    m.id === tempAssistantId || (payload.messageId && m.id === payload.messageId)
                      ? { ...m, id: payload.messageId ?? m.id, content: m.content + payload.text }
                      : m
                  ),
                }));
              }
            } catch {
              // ignore
            }
          } else if (ev.event === 'done') {
            try {
              const payload = JSON.parse(ev.data) as {
                messageId?: string;
                modelId?: string;
                providerId?: string;
                usage?: {
                  inputTokens?: number;
                  outputTokens?: number;
                  neuronsEst?: number;
                  estimatedCostUsdMicros?: number;
                  usageAccuracy?: string;
                };
              };
              this.setState((prev) => ({
                ...prev,
                availability: 'ready',
                messages: prev.messages.map((m) =>
                  m.id === tempAssistantId || (payload.messageId && m.id === payload.messageId)
                    ? {
                        ...m,
                        id: payload.messageId ?? m.id,
                        model_id: payload.modelId ?? m.model_id,
                        provider_id: payload.providerId ?? m.provider_id,
                        status: 'completed',
                        input_tokens: payload.usage?.inputTokens ?? m.input_tokens,
                        output_tokens: payload.usage?.outputTokens ?? m.output_tokens,
                        neurons_est: payload.usage?.neuronsEst ?? m.neurons_est,
                        estimated_cost_usd_micros:
                          payload.usage?.estimatedCostUsdMicros ?? m.estimated_cost_usd_micros,
                        usage_source: payload.usage?.usageAccuracy ?? m.usage_source,
                      }
                    : m
                ),
              }));
            } catch {
              // ignore
            }
          } else if (ev.event === 'error') {
            try {
              const payload = JSON.parse(ev.data) as {
                code?: string;
                message?: string;
                interrupted?: boolean;
                messageId?: string;
                modelId?: string;
                providerId?: string;
                usageAccuracy?: string;
                usage?: {
                  inputTokens?: number;
                  outputTokens?: number;
                  neuronsEst?: number;
                  estimatedCostUsdMicros?: number;
                  usageAccuracy?: string;
                };
              };
              this.setState((prev) => ({
                ...prev,
                lastStreamError: {
                  code: payload.code ?? 'STREAM_INTERRUPTED',
                  message: payload.message ?? 'Generation interrupted.',
                  interrupted: true,
                },
                messages: prev.messages.map((m) =>
                  m.id === tempAssistantId || (payload.messageId && m.id === payload.messageId)
                    ? {
                        ...m,
                        id: payload.messageId ?? m.id,
                        model_id: payload.modelId ?? m.model_id,
                        provider_id: payload.providerId ?? m.provider_id,
                        status: 'interrupted',
                        error_code: payload.code ?? 'STREAM_INTERRUPTED',
                        input_tokens: payload.usage?.inputTokens ?? m.input_tokens,
                        output_tokens: payload.usage?.outputTokens ?? m.output_tokens,
                        neurons_est: payload.usage?.neuronsEst ?? m.neurons_est,
                        estimated_cost_usd_micros:
                          payload.usage?.estimatedCostUsdMicros ?? m.estimated_cost_usd_micros,
                        usage_source: payload.usage?.usageAccuracy ?? payload.usageAccuracy ?? 'estimated_interrupted',
                      }
                    : m
                ),
              }));
            } catch {
              // ignore
            }
          }
        },
      });

      if (!isLatestGenerationForThread()) return;

      if (!result.completed) {
        this.setState((prev) => ({
          ...prev,
          lastStreamError: {
            code: result.errorCode ?? 'STREAM_INCOMPLETE',
            message: result.errorMessage ?? 'Regeneration interrupted.',
            interrupted: true,
          },
          messages: prev.messages.map((m) =>
            m.id === tempAssistantId && m.status === 'streaming'
              ? {
                  ...m,
                  status: 'interrupted',
                  error_code: result.errorCode ?? 'STREAM_INCOMPLETE',
                  usage_source: 'estimated_interrupted',
                }
              : m
          ),
        }));
      }

      try {
        const fresh = await this.service.getConversation(conv.id);
        if (isLatestGenerationForThread()) {
          this.setState((prev) => ({
            ...prev,
            activeConversation: fresh.conversation,
            messages: fresh.messages,
          }));
        }
      } catch {
        // Keep partial state truthfully visible
      }

      if (isLatestGenerationForThread()) {
        await this.refreshUsageAndConversations(mySessionEpoch);
      }
    } catch (err) {
      if (!isLatestGenerationForThread()) return;
      const parsed = extractApiError(err);
      const errCode = parsed.errorCode ?? 'REGENERATE_FAILED';
      this.setState((prev) => ({
        ...prev,
        lastStreamError: {
          code: errCode,
          message: parsed.message || 'Failed to regenerate response.',
          interrupted: true,
        },
        messages: prev.messages.map((m) =>
          m.id === tempAssistantId && m.status === 'streaming'
            ? { ...m, status: 'failed', error_code: errCode }
            : m
        ),
      }));
    } finally {
      if (this.activeGenerationToken === myGenToken) {
        this.activeAbortController = null;
        this.activeGenerationToken = null;
        if (isSameSession()) {
          this.setState((prev) => ({ ...prev, isGenerating: false }));
        }
      }
    }
  }

  async renameConversation(conversationId: string, title: string): Promise<void> {
    if (!this.enabled || !this.sessionKey) return;
    const mySessionEpoch = this.sessionEpoch;
    const updated = await this.service.updateConversation(conversationId, { title });
    if (!this.enabled || mySessionEpoch !== this.sessionEpoch) return;
    this.setState((prev) => ({
      ...prev,
      conversations: prev.conversations.map((c) => (c.id === conversationId ? updated : c)),
      activeConversation: prev.activeConversation?.id === conversationId ? updated : prev.activeConversation,
    }));
  }

  async deleteConversation(conversationId: string): Promise<void> {
    if (!this.enabled || !this.sessionKey) return;
    const mySessionEpoch = this.sessionEpoch;
    const wasActive = this.state.activeConversation?.id === conversationId;
    if (wasActive) {
      this.threadEpoch += 1;
      this.generationSeq += 1;
      this.pendingSelectionEpoch = null;
      this.abortActiveGeneration();
      this.setState((prev) => ({
        ...prev,
        isGenerating: false,
        activeConversation: null,
        messages: [],
        lastStreamError: null,
      }));
    }
    await this.service.deleteConversation(conversationId);
    if (!this.enabled || mySessionEpoch !== this.sessionEpoch) return;
    this.setState((prev) => ({
      ...prev,
      conversations: prev.conversations.filter((c) => c.id !== conversationId),
      activeConversation: prev.activeConversation?.id === conversationId ? null : prev.activeConversation,
      messages: prev.activeConversation?.id === conversationId ? [] : prev.messages,
    }));
  }

  async saveSettings(patch: Partial<AiSettingsData>): Promise<AiSettingsData> {
    if (!this.enabled || !this.sessionKey) {
      throw new Error('Workspace session is not active.');
    }
    const mySessionEpoch = this.sessionEpoch;
    const updated = await this.service.updateSettings(patch);
    if (this.enabled && mySessionEpoch === this.sessionEpoch) {
      this.setState((prev) => ({
        ...prev,
        settings: updated,
      }));
      // R3-1 #5 & #6: Refresh so open follow_settings conversation immediately reflects the new effective_model_id
      await this.refreshWorkspace();
    }
    return updated;
  }
}
