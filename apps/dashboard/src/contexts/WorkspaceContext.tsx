import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import {
  aiWorkspaceService,
  type AiAvailabilityState,
  type AiConversation,
  type AiMessage,
  type AiModelItem,
  type AiProviderHealth,
  type AiSettingsData,
  type AiUsageSummary,
  type WorkspaceCapabilitiesPayload,
} from '../services/aiWorkspaceService';
import { WorkspaceStore } from './workspaceStore';

export interface WorkspaceContextValue {
  capabilities: WorkspaceCapabilitiesPayload | null;
  availability: AiAvailabilityState;
  availabilityError: string | null;
  providerHealth: AiProviderHealth | null;
  models: AiModelItem[];
  selectedModel: string;
  settingsDefaultChatModel: string;
  isFollowingSettings: boolean;
  hasExternalProvider: boolean;
  setSelectedModel: (modelId: string) => void;
  resetModelToSettings: () => void;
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
  refreshCapabilitiesOnly: () => Promise<void>;
  startNewChat: () => void;
  detachConversationKeepModel: () => void;
  selectConversation: (conversationId: string) => Promise<void>;
  sendMessage: (contentOverride?: string) => Promise<void>;
  stopGeneration: () => void;
  regenerateResponse: (userMessageId: string) => Promise<void>;
  renameConversation: (conversationId: string, title: string) => Promise<void>;
  deleteConversation: (conversationId: string) => Promise<void>;
  saveSettings: (patch: Partial<AiSettingsData>) => Promise<AiSettingsData>;
  registerNavigationGuard: (
    guard: ((reason: string, proceed: () => void) => boolean) | null
  ) => void;
  guardNavigationAction: (reason: string, proceed: () => void) => void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function WorkspaceProvider({
  enabled,
  sessionKey,
  children,
}: {
  enabled: boolean;
  sessionKey: string | null;
  children: ReactNode;
}) {
  const storeRef = useRef<WorkspaceStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = new WorkspaceStore(aiWorkspaceService);
  }
  const store = storeRef.current;
  const navigationGuardRef = useRef<((reason: string, proceed: () => void) => boolean) | null>(null);

  const registerNavigationGuard = useCallback(
    (guard: ((reason: string, proceed: () => void) => boolean) | null) => {
      navigationGuardRef.current = guard;
    },
    []
  );

  const guardNavigationAction = useCallback((reason: string, proceed: () => void) => {
    const guard = navigationGuardRef.current;
    if (guard && guard(reason, proceed)) {
      return;
    }
    proceed();
  }, []);

  const state = useSyncExternalStore(
    useCallback((cb) => store.subscribe(cb), [store]),
    useCallback(() => store.getState(), [store])
  );

  // Synchronize identity/session boundary on every auth, user, or instance change (F-06).
  useEffect(() => {
    store.setSession(enabled, sessionKey);
    if (enabled && sessionKey) {
      void store.refreshWorkspace();
    }
  }, [store, enabled, sessionKey]);

  // Abort any active stream on provider unmount.
  useEffect(() => {
    return () => {
      store.dispose();
    };
  }, [store]);

  const refreshCapabilitiesOnly = useCallback(() => store.refreshCapabilitiesOnly(), [store]);
  const refreshWorkspace = useCallback(() => store.refreshWorkspace(), [store]);

  const value = useMemo<WorkspaceContextValue>(
    () => ({
      ...state,
      setSelectedModel: (modelId) => store.setSelectedModel(modelId),
      resetModelToSettings: () => store.resetModelToSettings(),
      setDraft: (val) => store.setDraft(val),
      refreshWorkspace,
      refreshCapabilitiesOnly,
      startNewChat: () => store.startNewChat(),
      detachConversationKeepModel: () => store.detachConversationKeepModel(),
      selectConversation: (id) => store.selectConversation(id),
      sendMessage: (override) => store.sendMessage(override),
      stopGeneration: () => store.stopGeneration(),
      regenerateResponse: (userMessageId) => store.regenerateResponse(userMessageId),
      renameConversation: (id, title) => store.renameConversation(id, title),
      deleteConversation: (id) => store.deleteConversation(id),
      saveSettings: (patch) => store.saveSettings(patch),
      registerNavigationGuard,
      guardNavigationAction,
    }),
    [state, store, refreshWorkspace, refreshCapabilitiesOnly, registerNavigationGuard, guardNavigationAction]
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) {
    throw new Error('useWorkspace must be used inside WorkspaceProvider');
  }
  return ctx;
}
