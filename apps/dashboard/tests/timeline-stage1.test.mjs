import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

test('[TIMELINE-S1] Untrusted App feed parser drops malformed items, enforces manifest actions, and caps body keys', async () => {
  const { parseUntrustedAppFeedItems } = await import('../src/services/timelineService.ts');

  const app = {
    slug: 'sample-app',
    name: 'Sample App',
    entryRoute: '/apps/sample-app',
    activityFeed: {
      enabled: true,
      listRoute: '/v1/activity-feed',
      openSubPathTemplate: '/items/:id',
      requiredPermission: 'sample-app.items.read',
      actions: [
        {
          id: 'approve',
          method: 'POST',
          pathTemplate: '/v1/items/:id/publish',
          requiredPermission: 'sample-app.items.publish',
          input: 'none',
          label: { vi: 'Duyệt', en: 'Approve' },
          done: { vi: 'Đã duyệt', en: 'Approved' },
        },
      ],
    },
  };

  const validIso = '2027-01-01T10:00:00.000Z';
  const rawItems = [
    // Valid item with 1 valid action + 1 spoofed action not in manifest + 1 action with 11 body keys
    {
      id: 'item_1',
      state: 'needs_you',
      title: 'Valid Item <script>alert(1)</script>',
      kind: { vi: 'mục', en: 'item' },
      verb: { vi: 'gửi duyệt', en: 'submitted' },
      detail: { vi: '100 chữ', en: '100 words' },
      reason: null,
      actorUserId: 'usr_1',
      onBehalfOfUserId: null,
      aiAssisted: false,
      at: validIso,
      progress: null,
      actions: [
        { id: 'approve', body: { expected_revision_id: 'rev_1' } },
        { id: 'evil_undeclared', body: {} },
        {
          id: 'approve',
          body: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 'v'])),
        },
      ],
      preview: { text: 'x'.repeat(800) },
      steps: Array.from({ length: 25 }, (_, i) => ({
        at: validIso,
        actorUserId: 'usr_1',
        text: { vi: `Bước ${i}`, en: `Step ${i}` },
      })),
    },
    // Malformed items that MUST be dropped without throwing
    null,
    'not-an-object',
    { id: '', state: 'needs_you', title: 'Missing ID', kind: { vi: 'a', en: 'a' }, verb: { vi: 'b', en: 'b' }, at: validIso },
    { id: 'bad_state', state: 'archived', title: 'Bad State', kind: { vi: 'a', en: 'a' }, verb: { vi: 'b', en: 'b' }, at: validIso },
    { id: 'bad_time', state: 'done', title: 'Bad Time', kind: { vi: 'a', en: 'a' }, verb: { vi: 'b', en: 'b' }, at: 'not-a-date' },
    { id: 'missing_verb', state: 'done', title: 'No Verb', kind: { vi: 'a', en: 'a' }, at: validIso },
  ];

  const parsed = parseUntrustedAppFeedItems(rawItems, app);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, 'item_1');
  // Only the 1 valid manifest-bound action survives (spoofed & 11-key actions dropped)
  assert.equal(parsed[0].actions.length, 1);
  assert.equal(parsed[0].actions[0].manifestAction.pathTemplate, '/v1/items/:id/publish');
  // Preview capped to 600 chars, steps capped to 20
  assert.equal(parsed[0].previewText.length, 600);
  assert.equal(parsed[0].steps.length, 20);
});

test('[TIMELINE-S1] Public Timeline sources contain zero hardcoded app slugs, zero prototype names, zero raw <select>, and full VI/EN key parity', () => {
  const files = [
    'src/pages/timeline/TimelinePage.tsx',
    'src/services/timelineService.ts',
    'src/contexts/TimelineContext.tsx',
    'src/pages/workspace/WorkspaceChatParts.tsx',
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(!/ai-content/i.test(src), `Hardcoded app slug found in ${rel}`);
    assert.ok(!/example-tenant|sample-customer/i.test(src), `Prototype text leaked in ${rel}`);
    assert.ok(!/<select\b/.test(src), `Raw <select> found in ${rel}`);
    assert.ok(!/dangerouslySetInnerHTML/i.test(src), `Unsafe HTML rendering in ${rel}`);
  }

  const en = JSON.parse(fs.readFileSync(path.join(root, 'src/locales/en.json'), 'utf8'));
  const vi = JSON.parse(fs.readFileSync(path.join(root, 'src/locales/vi.json'), 'utf8'));
  const collectKeys = (obj, prefix = '') =>
    Object.entries(obj).flatMap(([k, v]) =>
      v && typeof v === 'object' ? collectKeys(v, `${prefix}${k}.`) : [`${prefix}${k}`]
    );
  const enKeys = collectKeys(en.timeline).sort();
  const viKeys = collectKeys(vi.timeline).sort();
  assert.deepEqual(enKeys, viKeys);
});

test('[TIMELINE-T6] Picking a model on Timeline before first message preserves modelSelectionMode=fixed and modelId', async () => {
  const { WorkspaceStore } = await import('../src/contexts/workspaceStore.ts');
  let createdPayload = null;
  const adapter = {
    getCapabilities: async () => ({
      instanceId: 'inst_t6',
      advisoryOnly: true,
      executionAuthRecheckRequired: true,
      aiServicesAvailable: true,
      apps: [],
    }),
    getProviderHealth: async () => ({
      providerId: 'cloudflare-workers-ai',
      installed: true,
      bindingAvailable: true,
      modelConfigured: true,
      verifiedModelReadiness: 'verified',
      status: 'ready',
      defaultModel: 'model_default',
      policy: 'owner_keys',
    }),
    getModels: async () => ({
      defaultModel: 'model_default',
      settingsEffectiveModelId: 'model_default',
      models: [
        { id: 'model_default', providerId: 'p1', displayName: 'Default Model', isDefault: true, contextWindow: 8000, maxOutputTokens: 1000, inputNeuronsPerMillion: 0, outputNeuronsPerMillion: 0, supportsStreaming: true, supportsVietnamese: true, notes: '' },
        { id: 'model_chosen', providerId: 'p2', displayName: 'Chosen Model', isDefault: false, contextWindow: 8000, maxOutputTokens: 1000, inputNeuronsPerMillion: 0, outputNeuronsPerMillion: 0, supportsStreaming: true, supportsVietnamese: true, notes: '' },
      ],
    }),
    getSettings: async () => ({ defaultModel: 'model_default', providerPolicy: 'owner_keys', dailyLocalNeuronCap: 8000, maxOutputTokens: 1000, maxInputTokens: 8000 }),
    updateSettings: async (p) => p,
    getUsage: async () => ({}),
    listConversations: async () => [],
    createConversation: async (input) => {
      createdPayload = input;
      return {
        id: 'conv_t6_1',
        instance_id: 'inst_t6',
        user_id: 'u1',
        title: input.title || 'Chat',
        model_id: input.modelId || 'model_default',
        model_selection_mode: input.modelSelectionMode || 'follow_settings',
        effective_model_id: input.modelId || 'model_default',
        effective_model_status: 'ok',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
    },
    getConversation: async () => ({ conversation: null, messages: [] }),
    updateConversation: async () => ({}),
    deleteConversation: async () => undefined,
    streamMessage: async ({ onEvent }) => {
      onEvent?.({ event: 'meta', data: { userMessageId: 'u1', assistantMessageId: 'a1' } });
      onEvent?.({ event: 'delta', data: { text: 'Hi' } });
      onEvent?.({ event: 'done', data: { messageId: 'a1', status: 'completed' } });
      return { ok: true };
    },
    regenerateMessage: async () => ({ ok: true }),
  };

  const store = new WorkspaceStore(adapter);
  store.setSession(true, 'inst_t6:u1:1');
  await store.refreshWorkspace();

  // User picks `model_chosen` on Timeline before sending (and onBeforeSend must NOT call startNewChat())
  store.setSelectedModel('model_chosen');
  assert.equal(store.getState().isFollowingSettings, false);
  assert.equal(store.getState().selectedModel, 'model_chosen');

  store.setDraft('Hello from Timeline with chosen model');
  await store.sendMessage();

  assert.ok(createdPayload, 'createConversation must be called');
  assert.equal(createdPayload.modelSelectionMode, 'fixed');
  assert.equal(createdPayload.modelId, 'model_chosen');

  // Verify TimelinePage.tsx does NOT call startNewChat inside onBeforeSend
  const tlSrc = fs.readFileSync(path.join(root, 'src/pages/timeline/TimelinePage.tsx'), 'utf8');
  const onBeforeSendBlock = tlSrc.slice(tlSrc.indexOf('onBeforeSend:'), tlSrc.indexOf('onBeforeSend:') + 260);
  assert.ok(!onBeforeSendBlock.includes('startNewChat'), 'TimelinePage onBeforeSend must not call startNewChat()');
  assert.ok(onBeforeSendBlock.includes('detachConversationKeepModel'), 'U3: TimelinePage onBeforeSend must detach old conversation while keeping model');

  // U3: After an existing conversation finishes streaming in background, detachConversationKeepModel()
  // starts a brand-new conversation while preserving the model chosen on Timeline!
  store.setSelectedModel('model_chosen');
  store.detachConversationKeepModel();
  assert.equal(store.getState().activeConversation, null);
  assert.equal(store.getState().isFollowingSettings, false);
  assert.equal(store.getState().selectedModel, 'model_chosen');

  createdPayload = null;
  store.setDraft('Brand new chat on Timeline after previous finished');
  await store.sendMessage();
  assert.ok(createdPayload, 'U3: must create a NEW conversation rather than appending to old one');
  assert.equal(createdPayload.modelSelectionMode, 'fixed');
  assert.equal(createdPayload.modelId, 'model_chosen');
});

test('[TIMELINE-V1] mergeRefreshPreservingOlderPages retains truncated older done items on reload without duplicates for Core and App feeds', async () => {
  const { mergeRefreshPreservingOlderPages } = await import('../src/services/timelineService.ts');
  const nowMs = Date.parse('2027-01-10T12:00:00.000Z');
  const freshSinceIso = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();
  const makeItem = (sourceSlug, id, atIso, state = 'done') => ({
    uid: `${sourceSlug}:${state}:${id}:${atIso}`,
    id,
    sourceSlug,
    sourceName: sourceSlug === 'core' ? 'System' : 'App',
    category: sourceSlug === 'core' ? 'system' : sourceSlug,
    entryRoute: null,
    openSubPathTemplate: null,
    state,
    title: `Item ${id}`,
    titleLocalized: null,
    kind: { vi: 'mục', en: 'item' },
    verb: { vi: 'hoàn thành', en: 'completed' },
    detail: null,
    reason: null,
    actorUserId: 'u1',
    onBehalfOfUserId: null,
    aiAssisted: false,
    at: atIso,
    progress: null,
    actions: [],
    previewText: null,
    steps: [],
  });

  // 130 events in 6 days: both Core and an App feed
  for (const sourceSlug of ['core', 'demo-app']) {
    const all130 = Array.from({ length: 130 }, (_, i) =>
      makeItem(sourceSlug, `ev_${i}`, new Date(nowMs - (i + 1) * 30 * 60_000).toISOString())
    );
    // Truncated reload returns newest 100 items -> all 130 must remain with 0 duplicates
    const fresh100 = all130.slice(0, 100);
    const merged = mergeRefreshPreservingOlderPages(all130, fresh100, freshSinceIso, true);
    assert.equal(merged.length, 130, `${sourceSlug}: all 130 items must remain after truncated reload`);
    assert.equal(new Set(merged.map((i) => i.uid)).size, 130, `${sourceSlug}: zero duplicates`);

    // Same-day changed/withdrawn item in fresh page must not appear twice
    const changedAt = new Date(Date.parse(all130[105].at) + 5 * 60_000).toISOString();
    const freshWithChanged = [makeItem(sourceSlug, 'ev_105', changedAt), ...fresh100.slice(0, 99)];
    const mergedChanged = mergeRefreshPreservingOlderPages(all130, freshWithChanged, freshSinceIso, true);
    const ev105Matches = mergedChanged.filter((i) => i.id === 'ev_105');
    assert.equal(ev105Matches.length, 1, `${sourceSlug}: changed/withdrawn item must not appear twice`);
    assert.equal(ev105Matches[0].at, changedAt, `${sourceSlug}: fresh version must win`);

    // Non-truncated reload: items >= freshSinceIso absent from freshItems are dropped (withdrawn/removed),
    // while items < freshSinceIso are still retained
    const olderThan7d = makeItem(sourceSlug, 'ev_old_10d', new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString());
    const recentKept = makeItem(sourceSlug, 'ev_recent_1', new Date(nowMs - 60_000).toISOString());
    const recentRemoved = makeItem(sourceSlug, 'ev_recent_removed', new Date(nowMs - 120_000).toISOString());
    const mergedNonTrunc = mergeRefreshPreservingOlderPages(
      [recentKept, recentRemoved, olderThan7d],
      [recentKept],
      freshSinceIso,
      false
    );
    assert.deepEqual(
      mergedNonTrunc.map((i) => i.id),
      ['ev_recent_1', 'ev_old_10d'],
      `${sourceSlug}: non-truncated reload drops removed recent item and keeps >7d item`
    );
  }
});
