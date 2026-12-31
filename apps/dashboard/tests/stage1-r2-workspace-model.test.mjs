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

test('[R3-2 & S4-1] translateAiError returns clean messages without raw error codes, maps TRUNCATED_EMPTY_OUTPUT -> LENGTH_LIMIT, and links to Settings > AI when needed', () => {
  const fakeT = (_key, def) => def || '';
  const msg = translateAiError(fakeT, 'SPEND_LIMIT_EXCEEDED', 'SPEND_LIMIT_EXCEEDED: raw english');
  assert.ok(!msg.includes('SPEND_LIMIT_EXCEEDED'), 'Must never show raw error code in user message');
  const truncMsg = translateAiError(fakeT, 'TRUNCATED_EMPTY_OUTPUT', 'raw');
  assert.ok(truncMsg.toLowerCase().includes('length limit'), 'TRUNCATED_EMPTY_OUTPUT must map to LENGTH_LIMIT message');
  assert.equal(aiErrorNeedsSettingsLink('SPEND_LIMIT_EXCEEDED'), true);
  assert.equal(aiErrorNeedsSettingsLink('SPEND_LIMIT_TOO_SMALL_FOR_MODEL'), true);
  assert.equal(aiErrorNeedsSettingsLink('LENGTH_LIMIT'), false);
});

test('[S4-2 & S4-3] Send and Regenerate wait for slow 800ms model PATCH, fail closed when PATCH fails, and resetModelToSettings returns to follow_settings', async () => {
  let activeModelOnServer = 'gemini-3.5-flash';
  let activeModeOnServer = 'follow_settings';
  let shouldFailSave = false;
  const streamedModelsObserved = [];
  const regenModelsObserved = [];

  const mockService = {
    async getCapabilities() {
      return { instanceId: 'inst-1', advisoryOnly: true, executionAuthRecheckRequired: true, aiServicesAvailable: true, apps: [] };
    },
    async getProviderHealth() {
      return { providerId: 'cloudflare-workers-ai', bindingAvailable: true, status: 'ready', liveVerified: true };
    },
    async getModels() {
      return {
        defaultModel: '@cf/google/gemma-4-26b-a4b-it',
        providerPolicy: 'owner_keys',
        hasExternalProvider: true,
        settingsEffectiveModelId: 'gemini-3.5-flash',
        chatEligibleModels: [
          { id: '@cf/google/gemma-4-26b-a4b-it', providerId: 'cloudflare-workers-ai', providerType: 'cloudflare-workers-ai', displayName: 'Gemma 4 26B A4B (Workers AI)', pricingTier: 'free', isDefault: true },
          { id: 'gemini-3.5-flash', providerId: 'prov_gem', providerType: 'google-gemini', displayName: 'Gemini 3.5 Flash', pricingTier: 'paid', isDefault: false },
        ],
        models: [],
      };
    },
    async getSettings() {
      return { providerPolicy: 'owner_keys', defaultModel: '@cf/google/gemma-4-26b-a4b-it' };
    },
    async listPurposes() {
      return [{ purpose: 'workspace_chat', mode: 'explicit', primaryProviderId: 'prov_gem', primaryModelId: 'gemini-3.5-flash', primaryStatus: 'ok' }];
    },
    async listConversations() {
      return [
        {
          id: 'conv_race_1',
          instance_id: 'inst-1',
          user_id: 'u1',
          title: 'Race test',
          model_id: activeModelOnServer,
          model_selection_mode: activeModeOnServer,
          effective_model_id: activeModelOnServer,
          status: 'active',
          total_input_tokens: 0,
          total_output_tokens: 0,
          total_neurons_est: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ];
    },
    async getConversation(id) {
      return {
        conversation: (await this.listConversations())[0],
        messages: [
          { id: 'u_prev', conversation_id: id, role: 'user', content: 'Hi', status: 'completed', input_tokens: 2, output_tokens: 0, neurons_est: 0, usage_source: 'estimated', created_at: new Date().toISOString() },
        ],
      };
    },
    async getUsage() {
      return { dailyLimitNeurons: 10000, usedNeuronsToday: 0, remainingNeurons: 10000, usageResetWindowNote: '' };
    },
    async updateConversation(id, patch) {
      // Simulate 800ms network latency as in S4-2
      await new Promise((r) => setTimeout(r, 800));
      if (shouldFailSave) {
        throw new Error('Network timeout saving model');
      }
      if (patch.modelSelectionMode === 'follow_settings') {
        activeModeOnServer = 'follow_settings';
        activeModelOnServer = 'gemini-3.5-flash';
      } else if (patch.modelId) {
        activeModeOnServer = 'fixed';
        activeModelOnServer = patch.modelId;
      }
      return {
        id,
        instance_id: 'inst-1',
        user_id: 'u1',
        title: 'Race test',
        model_id: activeModelOnServer,
        model_selection_mode: activeModeOnServer,
        effective_model_id: activeModelOnServer,
        status: 'active',
        total_input_tokens: 0,
        total_output_tokens: 0,
        total_neurons_est: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
    },
    async streamMessage(params) {
      streamedModelsObserved.push(activeModelOnServer);
      params.onEvent({ event: 'delta', data: JSON.stringify({ text: 'Reply' }) });
      params.onEvent({ event: 'done', data: JSON.stringify({ messageId: 'a_1', modelId: activeModelOnServer, usage: { inputTokens: 5, outputTokens: 5, neuronsEst: 1 } }) });
      return { ok: true };
    },
    async regenerateMessage(params) {
      regenModelsObserved.push(activeModelOnServer);
      params.onEvent({ event: 'delta', data: JSON.stringify({ text: 'Regen reply' }) });
      params.onEvent({ event: 'done', data: JSON.stringify({ messageId: 'a_2', modelId: activeModelOnServer, usage: { inputTokens: 5, outputTokens: 5, neuronsEst: 1 } }) });
      return { ok: true };
    },
  };

  const store = new WorkspaceStore(mockService);
  store.setSession(true, 'inst-1:u1:1');
  await store.refreshWorkspace();
  await store.selectConversation('conv_race_1');
  assert.equal(store.getState().selectedModel, 'gemini-3.5-flash');
  assert.equal(store.getState().isFollowingSettings, true);

  // S4-2: Choose Gemma (free) and send IMMEDIATELY while 800ms PATCH is in flight
  store.setSelectedModel('@cf/google/gemma-4-26b-a4b-it');
  store.setDraft('Immediate send');
  await store.sendMessage();
  assert.deepEqual(streamedModelsObserved, ['@cf/google/gemma-4-26b-a4b-it'], 'Send must wait for 800ms PATCH and call Gemma, never Gemini');

  // S4-3: Reset back to Follow Settings and regenerate IMMEDIATELY while 800ms PATCH is in flight
  store.resetModelToSettings();
  await store.regenerateResponse('u_prev');
  assert.deepEqual(regenModelsObserved, ['gemini-3.5-flash'], 'Regenerate must wait for 800ms Follow Settings PATCH');
  assert.equal(store.getState().isFollowingSettings, true);

  // S4-2 fail-closed: If PATCH fails, neither sendMessage nor regenerateResponse may call the old model
  shouldFailSave = true;
  store.setSelectedModel('@cf/google/gemma-4-26b-a4b-it');
  store.setDraft('Must not send on failed save');
  await store.sendMessage();
  assert.equal(streamedModelsObserved.length, 1, 'Failed model save must block sendMessage');
  assert.equal(store.getState().lastStreamError?.code, 'MODEL_SAVE_FAILED');
  assert.equal(store.getState().draft, 'Must not send on failed save', 'Draft must be preserved on failed model save');

  store.setSelectedModel('@cf/google/gemma-4-26b-a4b-it');
  await store.regenerateResponse('u_prev');
  assert.equal(regenModelsObserved.length, 1, 'Failed model save must block regenerateResponse');
  assert.equal(store.getState().lastStreamError?.code, 'MODEL_SAVE_FAILED');

  // S5-1: Failed save AFTER waiting (pendingModelSave already cleared) MUST have reverted shown model & mode
  // back to the server state AND shown MODEL_SAVE_FAILED immediately — never leaving Gemma shown while Gemini is called!
  store.setSelectedModel('@cf/google/gemma-4-26b-a4b-it');
  await new Promise((r) => setTimeout(r, 900)); // wait until after the 800ms HTTP 500 failure finishes
  assert.equal(
    store.getState().selectedModel,
    'gemini-3.5-flash',
    'S5-1: after failed setSelectedModel, shown model must revert to server model (gemini-3.5-flash)'
  );
  assert.equal(
    store.getState().isFollowingSettings,
    true,
    'S5-1: after failed setSelectedModel, mode must revert to server follow_settings'
  );
  assert.equal(
    store.getState().lastStreamError?.code,
    'MODEL_SAVE_FAILED',
    'S5-1: MODEL_SAVE_FAILED must be shown immediately on failure'
  );

  // If user now sends AFTER seeing the reverted model (gemini-3.5-flash), shown model matches called model!
  store.setDraft('Send after failure reverted UI');
  await store.sendMessage();
  assert.equal(
    streamedModelsObserved[streamedModelsObserved.length - 1],
    store.getState().selectedModel,
    'S5-1: model called after failed switch must match the reverted model shown in the UI'
  );

  // S5-1 same rule for "Theo Cài đặt" (resetModelToSettings): switch to Gemma (succeed), then fail resetModelToSettings
  shouldFailSave = false;
  store.setSelectedModel('@cf/google/gemma-4-26b-a4b-it');
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(store.getState().selectedModel, '@cf/google/gemma-4-26b-a4b-it');
  assert.equal(store.getState().isFollowingSettings, false);

  shouldFailSave = true;
  store.resetModelToSettings();
  await new Promise((r) => setTimeout(r, 900));
  assert.equal(
    store.getState().selectedModel,
    '@cf/google/gemma-4-26b-a4b-it',
    'S5-1: after failed resetModelToSettings, shown model must revert to fixed Gemma 4'
  );
  assert.equal(
    store.getState().isFollowingSettings,
    false,
    'S5-1: after failed resetModelToSettings, mode must remain fixed'
  );
  assert.equal(store.getState().lastStreamError?.code, 'MODEL_SAVE_FAILED');
});
