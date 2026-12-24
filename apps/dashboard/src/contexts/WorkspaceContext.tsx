import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ApiHttpError } from '@webbios/sdk';
import {
  aiWorkspaceService,
  ALT_AI_MODEL_ID,
  createIdempotencyKey,
  DEFAULT_AI_MODEL_ID,
  type AiAvailabilityState,
  type AiConversation,
  type AiMessage,
  type AiModelItem,
  type AiProviderHealth,
  type AiSettingsData,
  type AiUsageSummary,
  type WorkspaceCapabilitiesPayload,
} from '../services/aiWorkspaceService';

export interface WorkspaceContextValue {
  capabilities: WorkspaceCapabilitiesPayload | null;
  availability: AiAvailabilityState;
  availabilityError: string | null;
  providerHealth: AiProviderHealth | null;
  models: AiModelItem[];
  selectedModel: string;
  setSelectedModel: (modelId: string) => void;
  settings: AiSettingsData | null;
  usage: AiUsageSummary | null;
  conversations: AiConversation[];
  activeConversation: AiConversation | null;
  messages: AiMessage[];
  draft: string;
  setDraft: (value: string) => void;
  isGenerating: boolean;
  lastStreamError: { code: string; message: string; interrupted?: boolean } | null;
  refreshWorkspace: () => Promise<void>;
  startNewChat: () => void;
  selectConversation: (conversationId: string) => Promise<void>;
  sendMessage: (contentOverride?: string) => Promise<void>;
  stopGeneration: () => void;
  regenerateResponse: (userMessageId: string) => Promise<void>;
  renameConversation: (conversationId: string, title: string) => Promise<void>;
  deleteConversation: (conversationId: string) => Promise<void>;
  saveSettings: (patch: Partial<AiSettingsData>) => Promise<AiSettingsData>;
}

const FALLBACK_MODELS: AiModelItem[] = [
  {
    id: DEFAULT_AI_MODEL_ID,
    providerId: 'cloudflare-workers-ai',
    displayName: 'Gemma 4 26B',
    isDefault: true,
    contextWindow: 256_000,
    maxOutputTokens: 16_384,
    inputNeuronsPerMillion: 9_091,
    outputNeuronsPerMillion: 27_273,
    supportsStreaming: true,
    supportsVietnamese: true,
    notes: 'Default Free-first model on Cloudflare Workers AI.',
  },
  {
    id: ALT_AI_MODEL_ID,
    providerId: 'cloudflare-workers-ai',
    displayName: 'SEA-LION v4 27B',
    isDefault: false,
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    inputNeuronsPerMillion: 31_876,
    outputNeuronsPerMillion: 50_488,
    supportsStreaming: true,
    supportsVietnamese: true,
    notes: 'Southeast Asian language-specialised alternative.',
  },
];

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function WorkspaceProvider({
  enabled,
  children,
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  const [capabilities, setCapabilities] = useState<WorkspaceCapabilitiesPayload | null>(null);
  const [availability, setAvailability] = useState<AiAvailabilityState>('loading');
  const [availabilityError, setAvailabilityError] = useState<string | null>(null);
  const [providerHealth, setProviderHealth] = useState<AiProviderHealth | null>(null);
  const [models, setModels] = useState<AiModelItem[]>(FALLBACK_MODELS);
  const [selectedModel, setSelectedModel] = useState<string>(DEFAULT_AI_MODEL_ID);
  const [settings, setSettings] = useState<AiSettingsData | null>(null);
  const [usage, setUsage] = useState<AiUsageSummary | null>(null);
  const [conversations, setConversations] = useState<AiConversation[]>([]);
  const [activeConversation, setActiveConversation] = useState<AiConversation | null>(null);
  const [messages, setMessages] = useState<AiMessage[]>([]);
  const [draft, setDraft] = useState<string>('');
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [lastStreamError, setLastStreamError] = useState<{
    code: string;
    message: string;
    interrupted?: boolean;
  } | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef<boolean>(false);

  const refreshUsageAndConversations = useCallback(async () => {
    try {
      const [convList, usageData] = await Promise.all([
        aiWorkspaceService.listConversations(),
        aiWorkspaceService.getUsage(),
      ]);
      setConversations(convList);
      setUsage(usageData);
    } catch {
      // Non-fatal background refresh error
    }
  }, []);

  const refreshWorkspace = useCallback(async () => {
    if (!enabled) return;
    setAvailabilityError(null);
    try {
      const caps = await aiWorkspaceService.getCapabilities();
      setCapabilities(caps);
      if (!caps.aiServicesAvailable) {
        setAvailability('not_installed');
        setProviderHealth(null);
        setConversations([]);
        return;
      }

      try {
        const [health, modelCatalog, convList, usageData] = await Promise.all([
          aiWorkspaceService.getProviderHealth(),
          aiWorkspaceService.getModels(),
          aiWorkspaceService.listConversations(),
          aiWorkspaceService.getUsage(),
        ]);
        setProviderHealth(health);
        if (modelCatalog.models.length > 0) {
          setModels(modelCatalog.models);
        }
        setSelectedModel((prev) => prev || modelCatalog.defaultModel || DEFAULT_AI_MODEL_ID);
        setConversations(convList);
        setUsage(usageData);
        setAvailability(
          !health.bindingAvailable
            ? 'binding_unavailable'
            : health.status === 'ready'
              ? 'ready'
              : 'ready_unverified_live'
        );

        try {
          const settingsData = await aiWorkspaceService.getSettings();
          setSettings(settingsData);
          if (settingsData.defaultModel) {
            setSelectedModel(settingsData.defaultModel);
          }
        } catch {
          // Settings endpoint optional if caller lacks settings.manage
        }
      } catch (err) {
        if (err instanceof ApiHttpError) {
          const errCode = err.errorCode;
          if (
            err.status === 403 &&
            (errCode === 'OWNER_ONLY_PILOT' ||
              errCode === 'OWNER_ONLY_ROUTE' ||
              errCode === 'OWNER_SESSION_REQUIRED' ||
              errCode === 'INSUFFICIENT_SCOPE')
          ) {
            setAvailability('owner_only_denied');
            setAvailabilityError(err.message);
            return;
          }
          if (err.status === 404 || err.status === 503) {
            setAvailability('disabled_or_unavailable');
            setAvailabilityError(err.message);
            return;
          }
        }
        setAvailability('provider_outage');
        setAvailabilityError(err instanceof Error ? err.message : 'Unable to reach AI Services.');
      }
    } catch (err) {
      setAvailability('disabled_or_unavailable');
      setAvailabilityError(err instanceof Error ? err.message : 'Failed to load workspace capabilities.');
    }
  }, [enabled]);

  useEffect(() => {
    void refreshWorkspace();
  }, [refreshWorkspace]);

  const startNewChat = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    inFlightRef.current = false;
    setIsGenerating(false);
    setActiveConversation(null);
    setMessages([]);
    setLastStreamError(null);
  }, []);

  const selectConversation = useCallback(async (conversationId: string) => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    inFlightRef.current = false;
    setIsGenerating(false);
    setLastStreamError(null);
    const data = await aiWorkspaceService.getConversation(conversationId);
    setActiveConversation(data.conversation);
    setMessages(data.messages);
    if (data.conversation.model_id) {
      setSelectedModel(data.conversation.model_id);
    }
  }, []);

  const stopGeneration = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, []);

  const sendMessage = useCallback(
    async (contentOverride?: string) => {
      const text = (contentOverride ?? draft).trim();
      if (!text || inFlightRef.current) return;
      if (
        availability !== 'ready' &&
        availability !== 'ready_unverified_live'
      ) {
        setLastStreamError({
          code: 'AI_UNAVAILABLE',
          message: availabilityError ?? 'AI Services is not ready to process messages.',
        });
        return;
      }

      inFlightRef.current = true;
      setIsGenerating(true);
      setLastStreamError(null);

      const previousDraft = contentOverride === undefined ? draft : null;
      if (contentOverride === undefined) {
        setDraft('');
      }

      let conv = activeConversation;
      try {
        if (!conv) {
          conv = await aiWorkspaceService.createConversation({
            title: text.slice(0, 60),
            modelId: selectedModel,
          });
          setActiveConversation(conv);
          setConversations((prev) => [conv!, ...prev.filter((c) => c.id !== conv!.id)]);
        }

        const tempUserId = `pending_user_${Date.now()}`;
        const tempAssistantId = `pending_asst_${Date.now()}`;
        const nowIso = new Date().toISOString();

        setMessages((prev) => [
          ...prev,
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
            model_id: selectedModel,
            input_tokens: 0,
            output_tokens: 0,
            neurons_est: 0,
            usage_source: 'reserved',
            created_at: nowIso,
          },
        ]);

        const controller = new AbortController();
        abortRef.current = controller;
        const idempKey = createIdempotencyKey('msg');

        const result = await aiWorkspaceService.streamMessage({
          conversationId: conv.id,
          content: text,
          modelId: selectedModel,
          idempotencyKey: idempKey,
          signal: controller.signal,
          onEvent: (ev) => {
            if (ev.event === 'delta') {
              try {
                const payload = JSON.parse(ev.data) as { text?: string; messageId?: string };
                if (typeof payload.text === 'string' && payload.text.length > 0) {
                  setMessages((prev) =>
                    prev.map((m) =>
                      m.id === tempAssistantId || (payload.messageId && m.id === payload.messageId)
                        ? {
                            ...m,
                            id: payload.messageId ?? m.id,
                            content: m.content + payload.text,
                          }
                        : m
                    )
                  );
                }
              } catch {
                // ignore malformed delta
              }
            } else if (ev.event === 'done') {
              try {
                const payload = JSON.parse(ev.data) as {
                  messageId?: string;
                  usage?: {
                    inputTokens?: number;
                    outputTokens?: number;
                    neuronsEst?: number;
                    usageAccuracy?: string;
                  };
                };
                setAvailability('ready');
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === tempAssistantId || (payload.messageId && m.id === payload.messageId)
                      ? {
                          ...m,
                          id: payload.messageId ?? m.id,
                          status: 'completed',
                          input_tokens: payload.usage?.inputTokens ?? m.input_tokens,
                          output_tokens: payload.usage?.outputTokens ?? m.output_tokens,
                          neurons_est: payload.usage?.neuronsEst ?? m.neurons_est,
                          usage_source: payload.usage?.usageAccuracy ?? m.usage_source,
                        }
                      : m
                  )
                );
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
                  usageAccuracy?: string;
                };
                setLastStreamError({
                  code: payload.code ?? 'STREAM_INTERRUPTED',
                  message: payload.message ?? 'Generation interrupted.',
                  interrupted: true,
                });
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === tempAssistantId || (payload.messageId && m.id === payload.messageId)
                      ? {
                          ...m,
                          id: payload.messageId ?? m.id,
                          status: 'interrupted',
                          error_code: payload.code ?? 'STREAM_INTERRUPTED',
                          usage_source: payload.usageAccuracy ?? 'estimated_interrupted',
                        }
                      : m
                  )
                );
              } catch {
                // ignore
              }
            }
          },
        });

        if (!result.completed) {
          setLastStreamError((prev) =>
            prev ?? {
              code: result.errorCode ?? 'STREAM_INCOMPLETE',
              message: result.errorMessage ?? 'Stream ended before verified completion.',
              interrupted: true,
            }
          );
          setMessages((prev) =>
            prev.map((m) =>
              m.status === 'streaming'
                ? {
                    ...m,
                    status: 'interrupted',
                    error_code: result.errorCode ?? 'STREAM_INCOMPLETE',
                    usage_source: 'estimated_interrupted',
                  }
                : m
            )
          );
        }

        // Reload authoritative persisted conversation + usage from isolated D1
        try {
          const fresh = await aiWorkspaceService.getConversation(conv.id);
          setActiveConversation(fresh.conversation);
          setMessages(fresh.messages);
        } catch {
          // Keep local partial state truthfully visible
        }
        await refreshUsageAndConversations();
      } catch (err) {
        // Restore unsent draft if conversation/request failed before streaming started
        if (previousDraft !== null) {
          setDraft(previousDraft);
        }
        const errCode = err instanceof ApiHttpError ? (err.errorCode ?? 'REQUEST_FAILED') : 'REQUEST_FAILED';
        const errMsg = err instanceof Error ? err.message : 'Failed to send message.';
        setLastStreamError({ code: errCode, message: errMsg, interrupted: true });
        setMessages((prev) =>
          prev.map((m) =>
            m.status === 'streaming' ? { ...m, status: 'failed', error_code: errCode } : m
          )
        );
      } finally {
        abortRef.current = null;
        inFlightRef.current = false;
        setIsGenerating(false);
      }
    },
    [activeConversation, availability, availabilityError, draft, refreshUsageAndConversations, selectedModel]
  );

  const regenerateResponse = useCallback(
    async (userMessageId: string) => {
      if (!activeConversation || inFlightRef.current) return;
      inFlightRef.current = true;
      setIsGenerating(true);
      setLastStreamError(null);

      const tempAssistantId = `regen_asst_${Date.now()}`;
      setMessages((prev) => [
        ...prev,
        {
          id: tempAssistantId,
          conversation_id: activeConversation.id,
          role: 'assistant',
          content: '',
          status: 'streaming',
          model_id: selectedModel,
          input_tokens: 0,
          output_tokens: 0,
          neurons_est: 0,
          usage_source: 'reserved',
          parent_message_id: userMessageId,
          created_at: new Date().toISOString(),
        },
      ]);

      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const result = await aiWorkspaceService.regenerateMessage({
          conversationId: activeConversation.id,
          userMessageId,
          modelId: selectedModel,
          idempotencyKey: createIdempotencyKey('regen'),
          signal: controller.signal,
          onEvent: (ev) => {
            if (ev.event === 'delta') {
              try {
                const payload = JSON.parse(ev.data) as { text?: string; messageId?: string };
                if (payload.text) {
                  setMessages((prev) =>
                    prev.map((m) =>
                      m.id === tempAssistantId || (payload.messageId && m.id === payload.messageId)
                        ? { ...m, id: payload.messageId ?? m.id, content: m.content + payload.text }
                        : m
                    )
                  );
                }
              } catch {
                // ignore
              }
            }
          },
        });
        if (!result.completed) {
          setLastStreamError({
            code: result.errorCode ?? 'STREAM_INCOMPLETE',
            message: result.errorMessage ?? 'Regeneration interrupted.',
            interrupted: true,
          });
        }
        const fresh = await aiWorkspaceService.getConversation(activeConversation.id);
        setActiveConversation(fresh.conversation);
        setMessages(fresh.messages);
        await refreshUsageAndConversations();
      } catch (err) {
        const errCode = err instanceof ApiHttpError ? (err.errorCode ?? 'REGENERATE_FAILED') : 'REGENERATE_FAILED';
        setLastStreamError({
          code: errCode,
          message: err instanceof Error ? err.message : 'Failed to regenerate response.',
          interrupted: true,
        });
      } finally {
        abortRef.current = null;
        inFlightRef.current = false;
        setIsGenerating(false);
      }
    },
    [activeConversation, refreshUsageAndConversations, selectedModel]
  );

  const renameConversation = useCallback(async (conversationId: string, title: string) => {
    const updated = await aiWorkspaceService.updateConversation(conversationId, { title });
    setConversations((prev) => prev.map((c) => (c.id === conversationId ? updated : c)));
    setActiveConversation((prev) => (prev?.id === conversationId ? updated : prev));
  }, []);

  const deleteConversation = useCallback(async (conversationId: string) => {
    await aiWorkspaceService.deleteConversation(conversationId);
    setConversations((prev) => prev.filter((c) => c.id !== conversationId));
    setActiveConversation((prev) => {
      if (prev?.id === conversationId) {
        setMessages([]);
        return null;
      }
      return prev;
    });
  }, []);

  const saveSettings = useCallback(async (patch: Partial<AiSettingsData>) => {
    const updated = await aiWorkspaceService.updateSettings(patch);
    setSettings(updated);
    if (updated.defaultModel) {
      setSelectedModel(updated.defaultModel);
    }
    return updated;
  }, []);

  return (
    <WorkspaceContext.Provider
      value={{
        capabilities,
        availability,
        availabilityError,
        providerHealth,
        models,
        selectedModel,
        setSelectedModel,
        settings,
        usage,
        conversations,
        activeConversation,
        messages,
        draft,
        setDraft,
        isGenerating,
        lastStreamError,
        refreshWorkspace,
        startNewChat,
        selectConversation,
        sendMessage,
        stopGeneration,
        regenerateResponse,
        renameConversation,
        deleteConversation,
        saveSettings,
      }}
    >
      {children}
    </WorkspaceContext.Provider>
  );
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) {
    throw new Error('useWorkspace must be used inside WorkspaceProvider');
  }
  return ctx;
}
