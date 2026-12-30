import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { hasBlockingOperation } from '../foundation/registry-repo.ts';
import { getTemporaryReleaseNotes } from '../../../dashboard/src/content/release-notes.ts';
import { getLifecycleActionLabel } from '../../../dashboard/src/utils/recovery-actions.ts';

function createSqliteD1(db: DatabaseSync) {
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql);
      let args: unknown[] = [];
      const bound = {
        bind(...v: unknown[]) {
          args = v;
          return bound;
        },
        async first<T = Record<string, unknown>>() {
          const row = stmt.get(...(args as any[]));
          return (row ?? null) as T | null;
        },
        async all<T = Record<string, unknown>>() {
          const rows = stmt.all(...(args as any[]));
          return { results: rows as T[], success: true, meta: { changes: 0 } };
        },
        async run() {
          const r = stmt.run(...(args as any[]));
          return { success: true, meta: { changes: Number(r.changes ?? 0) } };
        },
      };
      return bound;
    },
  } as any;
}

test('Per-target recovery isolation: failed App A blocks only App A, never Core or App B; Core recovery blocks all targets', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE wb_operation_journal (
      op_id TEXT PRIMARY KEY,
      instance_lock_key TEXT NOT NULL,
      operation_type TEXT NOT NULL,
      target_slug TEXT NOT NULL,
      plan_hash TEXT NOT NULL,
      state TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  const d1 = createSqliteD1(db);

  // App A is in recovery_required
  db.prepare(
    `INSERT INTO wb_operation_journal VALUES ('op_a', 'inst_1', 'update', 'app-a', 'h1', 'recovery_required', '{}', '2026-12-30T00:00:00Z', '2026-12-30T00:00:00Z')`
  ).run();

  const blockAppA = await hasBlockingOperation(d1, 'inst_1', 'app-a');
  const blockAppB = await hasBlockingOperation(d1, 'inst_1', 'app-b');
  const blockCore = await hasBlockingOperation(d1, 'inst_1', 'webbios-core');

  assert.equal(blockAppA.blocked, true, 'Failed App A must remain blocked until recovered');
  assert.equal(blockAppA.state, 'recovery_required');
  assert.equal(blockAppB.blocked, false, 'Failed App A must NOT block App B');
  assert.equal(blockCore.blocked, false, 'Failed App A must NOT block Core');

  // Core in recovery_required blocks both Core and Apps
  db.prepare(
    `INSERT INTO wb_operation_journal VALUES ('op_core', 'inst_1', 'core_update', 'webbios-core', 'h2', 'recovery_required', '{}', '2026-12-30T00:01:00Z', '2026-12-30T00:01:00Z')`
  ).run();
  assert.equal((await hasBlockingOperation(d1, 'inst_1', 'webbios-core')).blocked, true);
  assert.equal((await hasBlockingOperation(d1, 'inst_1', 'app-b')).blocked, true);
});

test('Release notes include localized VI/EN entries for ai-content@1.0.0-rc.7 and recovery action labels include return_previous', () => {
  const vi = getTemporaryReleaseNotes('ai-content', '1.0.0-rc.7', 'vi');
  const en = getTemporaryReleaseNotes('ai-content', '1.0.0-rc.7', 'en');
  assert.ok(vi && vi.summary.length > 20 && vi.highlights.length >= 3);
  assert.ok(en && en.summary.length > 20 && en.highlights.length >= 3);

  assert.equal(getLifecycleActionLabel('return_previous', 'en'), 'Return to the previous version');
  assert.equal(getLifecycleActionLabel('return_previous', 'vi'), 'Quay về phiên bản trước');
});

test('Workspace toolbar single-slot handoff/view-article controls and localized keys are present without separate card', () => {
  const repoRoot = path.resolve(process.cwd());
  const wsPath = path.join(repoRoot, 'apps/dashboard/src/pages/workspace/WorkspacePage.tsx');
  const src = fs.readFileSync(wsPath, 'utf8');
  assert.equal(src.includes('workspace-linked-article-card'), false, 'Separate article card must be removed');
  assert.ok(src.includes('btn-view-linked-article'));
  assert.ok(src.includes('btn-linked-actions-menu'));
  assert.ok(src.includes('btn-create-new-from-answer'));
  assert.ok(src.includes('workspace-handoff-loading-slot'));

  const en = JSON.parse(fs.readFileSync(path.join(repoRoot, 'apps/dashboard/src/locales/en.json'), 'utf8'));
  const vi = JSON.parse(fs.readFileSync(path.join(repoRoot, 'apps/dashboard/src/locales/vi.json'), 'utf8'));
  assert.equal(en.workspace.handoff.createNewFromAnswer, 'Create a new article from this answer');
  assert.equal(vi.workspace.handoff.createNewFromAnswer, 'Tạo bài mới từ câu trả lời này');
});
