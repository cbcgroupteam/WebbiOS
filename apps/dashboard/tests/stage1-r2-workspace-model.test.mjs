import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceStore } from '../src/contexts/workspaceStore.ts';

test('[R2-1] WorkspaceStore merges verified external models, defaults to workspace_chat, omits modelId unless explicitly chosen, and is ready under owner_keys without env.AI', async () => {
  const createdPayloads = [];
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
            modelId: 'gemini-2.5-flash',
            displayName: 'Gemini 2.5 Flash',
            capabilities: ['text'],
            verifiedCapabilities: ['text'],
            verifiedForSelection: true,
            priceKnown: true,
          },
        ],
      };
    },
    async getSettings() {
      return { providerPolicy: 'owner_keys' };
    },
    async listPurposes() {
      return [
        {
          purpose: 'workspace_chat',
          mode: 'explicit',
          primaryProviderId: 'prov_gem',
          primaryModelId: 'gemini-2.5-flash',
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
      return {
        id: 'conv_1',
        instance_id: 'inst-1',
        user_id: 'u1',
        title: input.title || 'New chat',
        model_id: input.modelId || 'gemini-2.5-flash',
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
      params.onEvent({ event: 'meta', data: { userMessageId: 'u_msg', assistantMessageId: 'a_msg' } });
      params.onEvent({ event: 'delta', data: { delta: 'Hello!' } });
      params.onEvent({ event: 'done', data: { status: 'completed', content: 'Hello!' } });
      return { ok: true };
    },
  };

  const store = new WorkspaceStore(mockService);
  store.setSession(true, 'inst-1:u1:1');
  await store.refreshWorkspace();

  const state = store.getState();
  assert.equal(state.availability, 'ready', 'Must be ready when providerPolicy is owner_keys even if aiBindingAvailable is false');
  assert.equal(state.selectedModel, 'gemini-2.5-flash', 'Must display assigned workspace_chat model');
  assert.ok(state.models.some((m) => m.id === 'gemini-2.5-flash'), 'Must merge verified external text models into model menu');

  // 1. Send without picking a model -> modelId MUST be omitted
  store.setDraft('Hi without explicit model');
  await store.sendMessage();
  assert.equal(createdPayloads.length, 1);
  assert.equal(createdPayloads[0].modelId, undefined, 'createConversation must omit modelId when user did not explicitly override');
  assert.equal(streamedPayloads[0].modelId, undefined, 'streamMessage must omit modelId when user did not explicitly override');

  // 2. Explicitly pick a free model -> modelId MUST be sent
  store.setSelectedModel('@cf/google/gemma-4-26b-a4b-it');
  store.setDraft('Hi with explicit free model');
  await store.sendMessage();
  assert.equal(
    streamedPayloads[1].modelId,
    '@cf/google/gemma-4-26b-a4b-it',
    'streamMessage must send explicit modelId after user picks one in composer'
  );
});
