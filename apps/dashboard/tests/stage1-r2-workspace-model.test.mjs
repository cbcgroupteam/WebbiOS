import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from '../src/contexts/workspaceStore.ts';
import { aiErrorNeedsSettingsLink, translateAiError } from '../src/utils/aiErrorMessages.ts';

test('[R2-1 & R3-1] WorkspaceStore reflects server effective_model_id, isolates per-conversation choices, resets on startNewChat, and omits modelId on follow_settings turns', async () => {
  const createdPayloads = [];
  const updatedPayloads = [];
  const streamedPayloads = [];

  const mockService = {
    async getCapabilities() {
      return {
        instanceId: 'inst-1',
        advisoryOnly: true,
        executionAuthRecheckRequired: true,
        aiServicesAvailable: true,
        apps: [],
      };
    },
    async getProviderHealth() {
      return {
        providerId: 'cloudflare-workers-ai',
        bindingAvailable: false,
        status: 'binding_unavailable',
        liveVerified: false,
      };
    },
    async getModels() {
      return {
        defaultModel: '@cf/google/gemma-4-26b-a4b-it',
        models: [
          {
            id: '@cf/google/gemma-4-26b-a4b-it',
            providerId: 'cloudflare-workers-ai',
            displayName: 'Gemma 4 26B',
            isDefault: true,
            contextWindow: 128000,
            maxOutputTokens: 4096,
            inputNeuronsPerMillion: 0,
            outputNeuronsPerMillion: 0,
            supportsStreaming: true,
            supportsVietnamese: true,
            notes: '',
          },
        ],
        registeredModels: [
          {
            id: 'rm_1',
            providerId: 'prov_gem',
            providerType: 'google-gemini',
            modelId: 'gemini-3.5-flash',
            displayName: 'Gemini 3.5 Flash',
            capabilities: ['text'],
            verifiedCapabilities: ['text'],
            verifiedForSelection: true,
            priceKnown: true,
          },
        ],
      };
    },
    async getSettings() {
      return { providerPolicy: 'owner_keys', defaultModel: '@cf/google/gemma-4-26b-a4b-it' };
    },
    async listPurposes() {
      return [
        {
          purpose: 'workspace_chat',
          mode: 'explicit',
          primaryProviderId: 'prov_gem',
          primaryModelId: 'gemini-3.5-flash',
          primaryStatus: 'ok',
        },
      ];
    },
    async listConversations() {
      return [];
    },
    async getUsage() {
      return {
        dailyLimitNeurons: 10000,
        usedNeuronsToday: 0,
        remainingNeurons: 10000,
        usageResetWindowNote: '',
      };
    },
    async createConversation(input) {
      createdPayloads.push(input);
      const isFixed = Boolean(input.modelId && input.modelSelectionMode === 'fixed');
      return {
        id: `conv_${createdPayloads.length}`,
        instance_id: 'inst-1',
        user_id: 'u1',
        title: input.title || 'New chat',
        model_id: input.modelId || 'gemini-3.5-flash',
        model_selection_mode: isFixed ? 'fixed' : 'follow_settings',
        effective_model_id: input.modelId || 'gemini-3.5-flash',
        status: 'active',
        total_input_tokens: 0,
        total_output_tokens: 0,
        total_neurons_est: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
    },
    async updateConversation(id, patch) {
      updatedPayloads.push({ id, patch });
      return {
        id,
        instance_id: 'inst-1',
        user_id: 'u1',
        title: patch.title || 'Chat',
        model_id: patch.modelId || 'gemini-3.5-flash',
        model_selection_mode: patch.modelSelectionMode || 'fixed',
        effective_model_id: patch.modelId || 'gemini-3.5-flash',
        status: 'active',
        total_input_tokens: 0,
        total_output_tokens: 0,
        total_neurons_est: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
    },
    async streamMessage(params) {
      streamedPayloads.push(params);
      params.onEvent({ event: 'delta', data: JSON.stringify({ text: 'Hello!' }) });
      params.onEvent({
        event: 'done',
        data: JSON.stringify({
          messageId: 'a_msg',
          modelId: 'gemini-3.5-flash',
          providerId: 'prov_gem',
          usage: { inputTokens: 10, outputTokens: 20, neuronsEst: 0, estimatedCostUsdMicros: 200 },
        }),
      });
      return { ok: true };
    },
  };

  const store = new WorkspaceStore(mockService);
  store.setSession(true, 'inst-1:u1:1');
  await store.refreshWorkspace();

  const state = store.getState();
  assert.equal(state.availability, 'ready');
  assert.equal(state.selectedModel, 'gemini-3.5-flash');

  // 1. Send without picking a model -> follow_settings (no modelId sent)
  store.setDraft('Hi without explicit model');
  await store.sendMessage();
  assert.equal(createdPayloads[0].modelId, undefined);
  assert.equal(streamedPayloads[0].modelId, undefined);

  // 2. Pick a free model on this open conversation -> persisted via updateConversation(fixed)
  store.setSelectedModel('@cf/google/gemma-4-26b-a4b-it');
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(updatedPayloads.length, 1);
  assert.equal(updatedPayloads[0].patch.modelId, '@cf/google/gemma-4-26b-a4b-it');
  assert.equal(updatedPayloads[0].patch.modelSelectionMode, 'fixed');

  // 3. Start a new chat -> resets to Settings model (gemini-3.5-flash), zero cross-conversation bleed
  store.startNewChat();
  assert.equal(store.getState().selectedModel, 'gemini-3.5-flash');
});

test('[R3-2] translateAiError returns clean messages without raw error codes and links to Settings > AI when needed', () => {
  const fakeT = (_key, def) => def || '';
  const msg = translateAiError(fakeT, 'SPEND_LIMIT_EXCEEDED', 'SPEND_LIMIT_EXCEEDED: raw english');
  assert.ok(!msg.includes('SPEND_LIMIT_EXCEEDED'), 'Must never show raw error code in user message');
  assert.equal(aiErrorNeedsSettingsLink('SPEND_LIMIT_EXCEEDED'), true);
  assert.equal(aiErrorNeedsSettingsLink('SPEND_LIMIT_TOO_SMALL_FOR_MODEL'), true);
  assert.equal(aiErrorNeedsSettingsLink('LENGTH_LIMIT'), false);
});
