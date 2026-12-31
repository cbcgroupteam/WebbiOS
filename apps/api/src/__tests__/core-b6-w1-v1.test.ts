import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { hasBlockingOperation } from '../foundation/registry-repo.ts';
import { getTemporaryReleaseNotes } from '../../../dashboard/src/content/release-notes.ts';
import { getLifecycleActionLabel } from '../../../dashboard/src/utils/recovery-actions.ts';
import {
  extractAnswerBoxTitle,
  formatSourceLinkSentTime,
} from '../../../dashboard/src/pages/workspace/workspace-app-box-helpers.ts';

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

test('WorkspaceAppBox helpers, generic component, and localized W1 keys follow revised W1 rules', () => {
  const longBody = 'Nội dung kỹ thuật chi tiết về cách vệ sinh và bảo dưỡng thiết bị đúng cách. '.repeat(12);
  // Short answer (< 500 chars) returns null even with H1
  assert.equal(extractAnswerBoxTitle('# Short heading\n\nShort body.'), null);
  // Long answer (>= 500 chars) with H1 returns H1
  assert.equal(extractAnswerBoxTitle(`Intro paragraph.\n\n# Hướng dẫn bảo dưỡng\n\n${longBody}`), 'Hướng dẫn bảo dưỡng');
  // Long answer with standalone bold line among first 3 blocks returns bold title
  assert.equal(extractAnswerBoxTitle(`**Tiêu đề in đậm**\n\n${longBody}`), 'Tiêu đề in đậm');
  // Long answer with no heading or bold line returns null
  assert.equal(extractAnswerBoxTitle(longBody), null);

  // Sent time formatting: today shows HH:mm, yesterday includes date, invalid returns null
  const now = new Date(2026, 11, 30, 20, 0, 0);
  const todayIso = new Date(2026, 11, 30, 19, 32, 0).toISOString();
  const yesterdayIso = new Date(2026, 11, 29, 19, 32, 0).toISOString();
  assert.equal(formatSourceLinkSentTime(todayIso, 'vi', now), '19:32');
  const yestFormatted = formatSourceLinkSentTime(yesterdayIso, 'vi', now);
  assert.ok(yestFormatted && yestFormatted.includes('29') && yestFormatted.includes('19:32'), `Expected date+time, got ${yestFormatted}`);
  assert.equal(formatSourceLinkSentTime('not-a-date', 'vi', now), null);
  assert.equal(formatSourceLinkSentTime(null, 'vi', now), null);

  const repoRoot = path.resolve(process.cwd());
  const boxSrc = fs.readFileSync(path.join(repoRoot, 'apps/dashboard/src/pages/workspace/WorkspaceAppBox.tsx'), 'utf8');
  assert.ok(boxSrc.includes('border-[var(--ws-edge)]'));
  assert.ok(boxSrc.includes('rounded-[16px]'));
  assert.ok(boxSrc.includes('min-h-[42px]'));
  assert.ok(boxSrc.includes('sm:h-[28px]'));
  assert.equal(boxSrc.toLowerCase().includes('ai-content'), false, 'WorkspaceAppBox must stay generic');

  const wsSrc = fs.readFileSync(path.join(repoRoot, 'apps/dashboard/src/pages/workspace/WorkspacePage.tsx'), 'utf8');
  assert.ok(wsSrc.includes('<WorkspaceAppBox'));
  assert.ok(wsSrc.includes('btn-toolbar-more-handoff'));

  const en = JSON.parse(fs.readFileSync(path.join(repoRoot, 'apps/dashboard/src/locales/en.json'), 'utf8'));
  const vi = JSON.parse(fs.readFileSync(path.join(repoRoot, 'apps/dashboard/src/locales/vi.json'), 'utf8'));
  assert.equal(en.workspace.handoff.createNewFromAnswer, 'Create a new article from this answer');
  assert.equal(vi.workspace.handoff.createNewFromAnswer, 'Tạo bài mới từ câu trả lời này');
  assert.equal(en.workspace.handoff.articleKind, 'Article');
  assert.equal(vi.workspace.handoff.articleKind, 'Bài viết');
  assert.equal(en.workspace.handoff.editingNotSaved, 'Editing, not saved');
  assert.equal(vi.workspace.handoff.editingNotSaved, 'Đang soạn, chưa lưu');
  assert.equal(en.workspace.handoff.statusUnpublished, 'Withdrawn');
  assert.equal(vi.workspace.handoff.statusUnpublished, 'Đã gỡ');
});
