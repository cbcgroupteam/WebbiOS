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
    assert.ok(!/THODIENTU|Chiêu|máy hút sữa/i.test(src), `Prototype text leaked in ${rel}`);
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
