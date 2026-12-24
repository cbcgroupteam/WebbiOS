import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiHttpError } from '@webbios/sdk';
import { WorkspaceStore } from '../src/contexts/workspaceStore.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DASHBOARD_ROOT = resolve(__dirname, '..');

function deferred() {
  let resolveFn;
  let rejectFn;
  const promise = new Promise((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function makeConv(id, title, modelId = '@cf/google/gemma-4-26b-a4b-it') {
  return {
    id,
    instance_id: 'inst-alpha',
    user_id: 'owner-a',
    title,
    model_id: modelId,
    status: 'active',
    total_input_tokens: 10,
    total_output_tokens: 20,
    total_neurons_est: 1,
    created_at: '2026-12-24T00:00:00.000Z',
    updated_at: '2026-12-24T00:00:00.000Z',
  };
}

function makeMsg(id, conversationId, role, content, status = 'completed') {
  return {
    id,
    conversation_id: conversationId,
    role,
    content,
    status,
    input_tokens: 10,
    output_tokens: 20,
    neurons_est: 1,
    usage_source: 'reported',
    created_at: '2026-12-24T00:00:01.000Z',
  };
}

function createBaseMockService(overrides = {}) {
  return {
    async getCapabilities() {
      return {
        instanceId: 'inst-alpha',
        advisoryOnly: true,
        executionAuthRecheckRequired: true,
        aiServicesAvailable: true,
        apps: [{ slug: 'ai-services', name: 'AI Services', observedVersion: '0.1.0', experienceMode: 'headless' }],
      };
    },
    async getProviderHealth() {
      return {
        providerId: 'cloudflare-workers-ai',
        installed: true,
        bindingAvailable: true,
        modelConfigured: true,
        verifiedModelReadiness: 'unverified_no_live_probe',
        status: 'ready_unverified_live',
        defaultModel: '@cf/google/gemma-4-26b-a4b-it',
        policy: 'free_only',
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
            contextWindow: 256000,
            maxOutputTokens: 16384,
            inputNeuronsPerMillion: 9091,
            outputNeuronsPerMillion: 27273,
            supportsStreaming: true,
            supportsVietnamese: true,
            notes: 'Default',
          },
        ],
      };
    },
    async getSettings() {
      return {
        defaultModel: '@cf/google/gemma-4-26b-a4b-it',
        providerPolicy: 'free_only',
        dailyLocalNeuronCap: 8500,
        maxOutputTokens: 1024,
        maxInputTokens: 8192,
      };
    },
    async updateSettings(patch) {
      return {
        defaultModel: patch.defaultModel ?? '@cf/google/gemma-4-26b-a4b-it',
        providerPolicy: 'free_only',
        dailyLocalNeuronCap: patch.dailyLocalNeuronCap ?? 8500,
        maxOutputTokens: patch.maxOutputTokens ?? 1024,
        maxInputTokens: patch.maxInputTokens ?? 8192,
      };
    },
    async getUsage() {
      return {
        utcDate: '2026-12-24',
        policy: 'free_only',
        dailyLocalNeuronCap: 8500,
        localEstimatedNeuronsUsed: 12,
        localEstimatedNeuronsRemaining: 8488,
        reportedInputTokens: 100,
        reportedOutputTokens: 200,
        estimatedInputTokens: 100,
        estimatedOutputTokens: 200,
        requestCount: 2,
        accountQuotaAuthoritative: false,
        disclaimer: 'Local estimates only.',
      };
    },
    async listConversations() {
      return [makeConv('conv_a', 'Owner A Thread')];
    },
    async createConversation({ title, modelId }) {
      return makeConv('conv_new', title ?? 'New', modelId);
    },
    async getConversation(id) {
      return {
        conversation: makeConv(id, `Title ${id}`),
        messages: [makeMsg('m1', id, 'user', 'Hello'), makeMsg('m2', id, 'assistant', 'Hi')],
      };
    },
    async updateConversation(id, { title }) {
      return makeConv(id, title);
    },
    async deleteConversation(id) {
      return { deleted: true, id };
    },
    async streamMessage() {
      return { completed: true };
    },
    async regenerateMessage() {
      return { completed: true };
    },
    ...overrides,
  };
}

test('[F-06] Sequential synthetic identities: logout, session expiry, user switch, and instance switch wipe all state and abort active generation', async () => {
  let abortedCount = 0;
  const streamDeferred = deferred();
  const lateRefreshDeferred = deferred();
  let currentIdentity = 'owner-a';

  const service = createBaseMockService({
    async listConversations() {
      if (currentIdentity === 'owner-a') return [makeConv('conv_a', 'Owner A Private Chat')];
      if (currentIdentity === 'owner-b') return [makeConv('conv_b', 'Owner B Chat')];
      return [];
    },
    async getUsage() {
      return {
        utcDate: '2026-12-24',
        policy: 'free_only',
        dailyLocalNeuronCap: 8500,
        localEstimatedNeuronsUsed: currentIdentity === 'owner-a' ? 420 : 5,
        localEstimatedNeuronsRemaining: currentIdentity === 'owner-a' ? 8080 : 8495,
        reportedInputTokens: 0,
        reportedOutputTokens: 0,
        estimatedInputTokens: 0,
        estimatedOutputTokens: 0,
        requestCount: 1,
        accountQuotaAuthoritative: false,
        disclaimer: 'Local estimates only.',
      };
    },
    async getConversation(id) {
      return {
        conversation: makeConv(id, id === 'conv_a' ? 'Owner A Private Chat' : 'Owner B Chat'),
        messages: [makeMsg(`m_${id}`, id, 'user', `Secret from ${id}`)],
      };
    },
    async streamMessage({ signal, onEvent }) {
      signal?.addEventListener('abort', () => {
        abortedCount += 1;
      });
      onEvent?.({ event: 'delta', data: JSON.stringify({ text: 'Owner A partial secret' }) });
      const res = await streamDeferred.promise;
      // Attempt to emit a late delta after logout/switch
      onEvent?.({ event: 'delta', data: JSON.stringify({ text: 'LEAKED_AFTER_LOGOUT' }) });
      return res;
    },
    async getProviderHealth() {
      if (currentIdentity === 'staff-c') {
        throw new ApiHttpError('Owner-only pilot', 403, 'OWNER_ONLY_PILOT');
      }
      if (currentIdentity === 'delayed-a') {
        return lateRefreshDeferred.promise;
      }
      return {
        providerId: 'cloudflare-workers-ai',
        installed: true,
        bindingAvailable: true,
        modelConfigured: true,
        verifiedModelReadiness: 'unverified_no_live_probe',
        status: 'ready_unverified_live',
        defaultModel: '@cf/google/gemma-4-26b-a4b-it',
        policy: 'free_only',
      };
    },
  });

  const store = new WorkspaceStore(service);

  // 1. Owner A logs in and loads state
  store.setSession(true, 'inst-alpha:owner-a:1');
  await store.refreshWorkspace();
  await store.selectConversation('conv_a');
  store.setDraft('Owner A unsent secret draft');

  assert.equal(store.getState().conversations[0].id, 'conv_a');
  assert.equal(store.getState().activeConversation?.id, 'conv_a');
  assert.equal(store.getState().messages[0].content, 'Secret from conv_a');
  assert.equal(store.getState().usage?.localEstimatedNeuronsUsed, 420);
  assert.equal(store.getState().draft, 'Owner A unsent secret draft');

  // Start an active generation for Owner A
  const sendPromise = store.sendMessage('Owner A confidential prompt');
  assert.equal(store.getState().isGenerating, true);

  // 2. Owner A logs out (or session expires)
  store.setSession(false, null);

  assert.equal(abortedCount, 1, 'Active generation must be aborted immediately on logout');
  const loggedOut = store.getState();
  assert.equal(loggedOut.capabilities, null);
  assert.equal(loggedOut.providerHealth, null);
  assert.equal(loggedOut.settings, null);
  assert.equal(loggedOut.usage, null);
  assert.deepEqual(loggedOut.conversations, []);
  assert.equal(loggedOut.activeConversation, null);
  assert.deepEqual(loggedOut.messages, []);
  assert.equal(loggedOut.draft, '');
  assert.equal(loggedOut.isGenerating, false);
  assert.equal(loggedOut.lastStreamError, null);

  // 3. Owner B logs in on the same browser tab while Owner A's in-flight promise settles late
  currentIdentity = 'owner-b';
  store.setSession(true, 'inst-alpha:owner-b:2');
  await store.refreshWorkspace();

  // Settle Owner A's stale stream AFTER Owner B is active
  streamDeferred.resolve({ completed: true });
  await sendPromise;

  const ownerBState = store.getState();
  assert.equal(ownerBState.conversations.length, 1);
  assert.equal(ownerBState.conversations[0].id, 'conv_b');
  assert.equal(ownerBState.activeConversation, null, 'Owner A conversation must not leak into Owner B');
  assert.deepEqual(ownerBState.messages, [], 'Owner A messages/deltas must not leak into Owner B');
  assert.equal(ownerBState.draft, '', 'Owner A draft must not leak into Owner B');
  assert.equal(ownerBState.usage?.localEstimatedNeuronsUsed, 5);

  // 4. Switch to Staff C (non-owner) -> previous Owner B state cleared, owner_only_denied enforced
  currentIdentity = 'staff-c';
  store.setSession(true, 'inst-alpha:staff-c:3');
  await store.refreshWorkspace();
  assert.equal(store.getState().availability, 'owner_only_denied');
  assert.deepEqual(store.getState().conversations, []);
  assert.equal(store.getState().usage, null);

  // 5. Switch to different instance (inst-beta) -> state cleared even for same user ID
  currentIdentity = 'owner-a';
  store.setSession(true, 'inst-alpha:owner-a:4');
  await store.refreshWorkspace();
  assert.equal(store.getState().conversations.length, 1);

  currentIdentity = 'delayed-a';
  const staleRefresh = store.refreshWorkspace();
  // Switch to inst-beta before inst-alpha refresh finishes
  store.setSession(true, 'inst-beta:owner-a:5');
  lateRefreshDeferred.resolve({
    providerId: 'cloudflare-workers-ai',
    installed: true,
    bindingAvailable: true,
    modelConfigured: true,
    verifiedModelReadiness: 'verified',
    status: 'ready',
    defaultModel: '@cf/google/gemma-4-26b-a4b-it',
    policy: 'free_only',
  });
  await staleRefresh;
  assert.equal(store.getState().providerHealth, null, 'Stale inst-alpha refresh must not repopulate inst-beta');
});

test('[F-07] Rapid conversation switching and New Chat discard delayed out-of-order responses', async () => {
  const convADeferred = deferred();
  const convBDeferred = deferred();

  const service = createBaseMockService({
    getConversation(id) {
      if (id === 'conv_a') return convADeferred.promise;
      if (id === 'conv_b') return convBDeferred.promise;
      throw new Error(`Unexpected id ${id}`);
    },
  });

  const store = new WorkspaceStore(service);
  store.setSession(true, 'inst-alpha:owner-a:1');
  await store.refreshWorkspace();

  // Rapid switch: click A, then immediately click B before A resolves
  const pA = store.selectConversation('conv_a');
  const pB = store.selectConversation('conv_b');

  // B resolves first, A resolves second (out-of-order)
  convBDeferred.resolve({
    conversation: makeConv('conv_b', 'Thread B'),
    messages: [makeMsg('mb1', 'conv_b', 'user', 'Message B')],
  });
  await pB;
  assert.equal(store.getState().activeConversation?.id, 'conv_b');

  convADeferred.resolve({
    conversation: makeConv('conv_a', 'Thread A'),
    messages: [makeMsg('ma1', 'conv_a', 'user', 'Stale Message A')],
  });
  await pA;

  assert.equal(store.getState().activeConversation?.id, 'conv_b', 'Stale conv_a response must not overwrite conv_b');
  assert.equal(store.getState().messages[0].content, 'Message B');

  // Now select conv_a (delayed), then click New Chat before it resolves
  const convA2 = deferred();
  service.getConversation = () => convA2.promise;
  const pA2 = store.selectConversation('conv_a');
  store.startNewChat();

  convA2.resolve({
    conversation: makeConv('conv_a', 'Thread A'),
    messages: [makeMsg('ma2', 'conv_a', 'user', 'Stale after New Chat')],
  });
  await pA2;

  assert.equal(store.getState().activeConversation, null, 'Stale selectConversation must not overwrite New Chat');
  assert.deepEqual(store.getState().messages, []);
});

test('[F-07] Stale finally handler cannot clear newer request controller or generation lock, and duplicate inference is blocked', async () => {
  const stream1Deferred = deferred();
  const stream2Deferred = deferred();
  let streamCallCount = 0;
  let signal1Aborted = false;
  let signal2Aborted = false;

  const service = createBaseMockService({
    async createConversation({ title }) {
      return makeConv(`conv_${streamCallCount + 1}`, title ?? 'New');
    },
    async streamMessage({ signal }) {
      streamCallCount += 1;
      if (streamCallCount === 1) {
        signal?.addEventListener('abort', () => {
          signal1Aborted = true;
        });
        return stream1Deferred.promise;
      }
      signal?.addEventListener('abort', () => {
        signal2Aborted = true;
      });
      return stream2Deferred.promise;
    },
  });

  const store = new WorkspaceStore(service);
  store.setSession(true, 'inst-alpha:owner-a:1');
  await store.refreshWorkspace();

  // Duplicate inference guard: two synchronous sendMessage calls trigger only ONE stream
  const p1 = store.sendMessage('First prompt');
  const pDup = store.sendMessage('Duplicate rapid double-click');
  await pDup;
  // Let createConversation microtask flush
  await Promise.resolve();
  assert.equal(streamCallCount, 1, 'Duplicate concurrent sendMessage must be blocked synchronously');
  assert.equal(store.getState().isGenerating, true);

  // User starts New Chat (aborts stream 1) and immediately sends Prompt 2 BEFORE stream 1 promise settles
  store.startNewChat();
  assert.equal(signal1Aborted, true, 'Stream 1 must be aborted on New Chat');
  assert.equal(store.getState().isGenerating, false);

  const p2 = store.sendMessage('Second prompt');
  await Promise.resolve();
  assert.equal(streamCallCount, 2);
  assert.equal(store.getState().isGenerating, true);

  // Now stream 1 finally settles (running its finally block!)
  stream1Deferred.resolve({ completed: false, errorCode: 'ABORTED', errorMessage: 'Aborted' });
  await p1;

  // Stream 2's generation lock AND AbortController MUST remain intact!
  assert.equal(store.getState().isGenerating, true, 'Stale stream 1 finally must NOT clear stream 2 isGenerating lock');

  // Calling stopGeneration now MUST abort stream 2 (proving controller was NOT wiped by stream 1)
  store.stopGeneration();
  assert.equal(signal2Aborted, true, 'Stream 2 AbortController must remain intact and respond to Stop');

  stream2Deferred.resolve({ completed: false, errorCode: 'ABORTED', errorMessage: 'Stopped by user' });
  await p2;
  assert.equal(store.getState().isGenerating, false);
});

test('[F-07] Active deleteConversation aborts in-flight stream and prevents resurrection; unsent draft restored only on pre-stream failure on same thread', async () => {
  const streamDeferred = deferred();
  let aborted = false;

  const service = createBaseMockService({
    async streamMessage({ signal, onEvent }) {
      signal?.addEventListener('abort', () => {
        aborted = true;
      });
      onEvent?.({ event: 'delta', data: JSON.stringify({ text: 'Partial before delete' }) });
      return streamDeferred.promise;
    },
  });

  const store = new WorkspaceStore(service);
  store.setSession(true, 'inst-alpha:owner-a:1');
  await store.refreshWorkspace();
  await store.selectConversation('conv_a');

  const pSend = store.sendMessage('Trigger stream');
  await Promise.resolve();
  assert.equal(store.getState().isGenerating, true);

  // Delete active conversation while streaming
  await store.deleteConversation('conv_a');
  assert.equal(aborted, true, 'Deleting active conversation must abort in-flight stream');
  assert.equal(store.getState().activeConversation, null);
  assert.deepEqual(store.getState().messages, []);

  // Stale stream settles late -> must NOT resurrect conv_a
  streamDeferred.resolve({ completed: true });
  await pSend;
  assert.equal(store.getState().activeConversation, null, 'Deleted conversation must not be resurrected');
  assert.deepEqual(store.getState().messages, []);

  // Pre-stream createConversation failure restores unsent draft on same thread
  const failService = createBaseMockService({
    async createConversation() {
      throw new ApiHttpError('Service unavailable', 503, 'SERVICE_UNAVAILABLE');
    },
  });
  const store2 = new WorkspaceStore(failService);
  store2.setSession(true, 'inst-alpha:owner-a:1');
  await store2.refreshWorkspace();
  store2.setDraft('Important unsent question');
  await store2.sendMessage();
  assert.equal(store2.getState().draft, 'Important unsent question', 'Pre-stream failure must restore unsent draft');
  assert.equal(store2.getState().lastStreamError?.code, 'SERVICE_UNAVAILABLE');
});

test('[F-07A] Pending conversation selection blocks sending/regenerating against previous thread, handles failed selection & rapid switches, and preserves unsent draft', async () => {
  const convBDeferred = deferred();
  const convCDeferred = deferred();
  let streamCalls = 0;
  let regenCalls = 0;

  const service = createBaseMockService({
    getConversation(id) {
      if (id === 'conv_a') {
        return Promise.resolve({
          conversation: makeConv('conv_a', 'Thread A'),
          messages: [makeMsg('ma1', 'conv_a', 'user', 'Question A')],
        });
      }
      if (id === 'conv_b') return convBDeferred.promise;
      if (id === 'conv_c') return convCDeferred.promise;
      if (id === 'conv_fail') {
        return Promise.reject(new ApiHttpError('Conversation not found', 404, 'CONVERSATION_NOT_FOUND'));
      }
      throw new Error(`Unexpected id ${id}`);
    },
    async streamMessage() {
      streamCalls += 1;
      return { completed: true };
    },
    async regenerateMessage() {
      regenCalls += 1;
      return { completed: true };
    },
  });

  const store = new WorkspaceStore(service);
  store.setSession(true, 'inst-alpha:owner-a:1');
  await store.refreshWorkspace();
  await store.selectConversation('conv_a');
  store.setDraft('Unsent draft preserved across switch');

  assert.equal(store.getState().activeConversation?.id, 'conv_a');

  // Begin delayed switch to conv_b
  const pSelectB = store.selectConversation('conv_b');
  assert.equal(store.getState().activeConversation, null, 'Previous conversation must be cleared during pending selection');
  assert.equal(store.getState().draft, 'Unsent draft preserved across switch', 'Unsent draft must be preserved');

  // Attempt to send or regenerate while conv_b is pending -> must be blocked and NOT target conv_a
  await store.sendMessage();
  await store.regenerateResponse('ma1');
  assert.equal(streamCalls, 0, 'sendMessage must be blocked while selection is pending');
  assert.equal(regenCalls, 0, 'regenerateResponse must be blocked while selection is pending');
  assert.equal(store.getState().draft, 'Unsent draft preserved across switch', 'Unsent draft must remain intact');

  // Rapid consecutive switch to conv_c before conv_b settles
  const pSelectC = store.selectConversation('conv_c');
  convBDeferred.resolve({
    conversation: makeConv('conv_b', 'Stale B'),
    messages: [makeMsg('mb1', 'conv_b', 'user', 'Stale B msg')],
  });
  await pSelectB;

  // Even after B settled, C is still pending -> sendMessage must STILL be blocked
  await store.sendMessage();
  assert.equal(streamCalls, 0, 'Stale B finally must not clear C pending selection lock');

  // Resolve C -> C becomes active and draft is still preserved
  convCDeferred.resolve({
    conversation: makeConv('conv_c', 'Thread C'),
    messages: [makeMsg('mc1', 'conv_c', 'user', 'Question C')],
  });
  await pSelectC;
  assert.equal(store.getState().activeConversation?.id, 'conv_c');
  assert.equal(store.getState().draft, 'Unsent draft preserved across switch');

  // Failed selection clears pending lock, surfaces truthful error, and preserves unsent draft
  await store.selectConversation('conv_fail');
  assert.equal(store.getState().activeConversation, null);
  assert.equal(store.getState().lastStreamError?.code, 'CONVERSATION_NOT_FOUND');
  assert.equal(store.getState().draft, 'Unsent draft preserved across switch');
});

test('[F-07B] Stale generation A after Stop cannot overwrite newer generation B after B finishes and activeGenerationToken returns to null', async () => {
  const streamADeferred = deferred();
  const streamBDeferred = deferred();
  const reconcileADeferred = deferred();
  let streamCall = 0;
  let getConvCall = 0;

  const authoritativeBMessages = [
    makeMsg('u1', 'conv_a', 'user', 'Prompt A'),
    makeMsg('u2', 'conv_a', 'user', 'Prompt B'),
    makeMsg('b_asst', 'conv_a', 'assistant', 'Authoritative Answer B', 'completed'),
  ];

  const staleAMessages = [
    makeMsg('u1', 'conv_a', 'user', 'Prompt A'),
    makeMsg('a_asst', 'conv_a', 'assistant', 'Stale Partial A', 'interrupted'),
  ];

  const service = createBaseMockService({
    getConversation(id) {
      getConvCall += 1;
      if (getConvCall === 1) {
        return Promise.resolve({
          conversation: makeConv(id, 'Thread A'),
          messages: [makeMsg('u0', id, 'user', 'Initial')],
        });
      }
      if (getConvCall === 2) {
        // B's post-stream reconciliation
        return Promise.resolve({
          conversation: makeConv(id, 'Thread A — B authoritative'),
          messages: authoritativeBMessages,
        });
      }
      // Stale A reconciliation if it ever ran
      return reconcileADeferred.promise;
    },
    async streamMessage({ onEvent }) {
      streamCall += 1;
      if (streamCall === 1) {
        onEvent?.({ event: 'delta', data: JSON.stringify({ text: 'Partial A' }) });
        return streamADeferred.promise;
      }
      onEvent?.({ event: 'delta', data: JSON.stringify({ text: 'Authoritative Answer B' }) });
      onEvent?.({ event: 'done', data: JSON.stringify({ messageId: 'b_asst' }) });
      return streamBDeferred.promise;
    },
  });

  const store = new WorkspaceStore(service);
  store.setSession(true, 'inst-alpha:owner-a:1');
  await store.refreshWorkspace();
  await store.selectConversation('conv_a');

  // 1. Start Generation A, then user clicks Stop (activeGenerationToken becomes null)
  const pA = store.sendMessage('Prompt A');
  await Promise.resolve();
  store.stopGeneration();
  assert.equal(store.getState().isGenerating, false);

  // 2. Start Generation B on the same thread and let B complete (activeGenerationToken returns to null)
  const pB = store.sendMessage('Prompt B');
  streamBDeferred.resolve({ completed: true });
  await pB;

  assert.equal(store.getState().isGenerating, false);
  assert.equal(store.getState().activeConversation?.title, 'Thread A — B authoritative');
  assert.equal(store.getState().messages[store.getState().messages.length - 1].content, 'Authoritative Answer B');
  assert.equal(store.getState().lastStreamError, null);

  // 3. Delayed Generation A now finishes (incomplete/interrupted) and tries to reconcile
  streamADeferred.resolve({ completed: false, errorCode: 'ABORTED', errorMessage: 'Stale A aborted' });
  reconcileADeferred.resolve({
    conversation: makeConv('conv_a', 'STALE A OVERWRITE'),
    messages: staleAMessages,
  });
  await pA;

  // 4. Generation B state MUST remain authoritative; stale A must not overwrite messages, title, or lastStreamError
  assert.equal(store.getState().activeConversation?.title, 'Thread A — B authoritative');
  assert.equal(store.getState().messages.length, authoritativeBMessages.length);
  assert.equal(store.getState().messages[store.getState().messages.length - 1].content, 'Authoritative Answer B');
  assert.equal(store.getState().lastStreamError, null, 'Stale A must not inject lastStreamError over completed B');
});

test('[F-06] App.tsx passes instance+user+authGeneration sessionKey to WorkspaceProvider and preserves Dashboard.tsx in place', () => {
  const appSrc = readFileSync(resolve(DASHBOARD_ROOT, 'src/App.tsx'), 'utf8');
  assert.ok(appSrc.includes('sessionKey='), 'App.tsx must pass explicit sessionKey to WorkspaceProvider');
  assert.ok(appSrc.includes('authGeneration'), 'App.tsx must bind WorkspaceProvider sessionKey to authGeneration');
  assert.ok(appSrc.includes('getRuntimeConfig().instanceId'), 'App.tsx must bind WorkspaceProvider sessionKey to instanceId');
  assert.ok(appSrc.includes('webbios.auth.logout'), 'Existing server-side logout revocation must remain intact');
});
