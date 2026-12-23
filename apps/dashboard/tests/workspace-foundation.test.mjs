import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

test('[UNIT] en.json and vi.json include complete workspace localization keys', () => {
  const en = JSON.parse(fs.readFileSync(path.join(root, 'src/locales/en.json'), 'utf8'));
  const vi = JSON.parse(fs.readFileSync(path.join(root, 'src/locales/vi.json'), 'utf8'));
  const required = [
    'title',
    'subtitle',
    'refresh',
    'loading',
    'errors.loadFailed',
    'conversation.title',
    'conversation.statusAvailable',
    'conversation.statusUnavailable',
    'conversation.unavailableHeadline',
    'conversation.unavailableBody',
    'capabilities.title',
    'capabilities.advisoryNote',
    'capabilities.empty',
    'capabilities.openDirect',
    'diff.title',
    'diff.deterministicBadge',
    'diff.noChanges',
    'diff.accept',
    'diff.reject',
    'approval.title',
    'approval.notice',
    'approval.revisionId',
    'approval.contentDigest',
    'approval.checkbox',
    'approval.openEditor',
    'approval.confirmAction',
  ];
  const getPath = (obj, dotted) => dotted.split('.').reduce((acc, k) => acc?.[k], obj);
  for (const key of required) {
    assert.equal(typeof getPath(en.workspace, key), 'string', `Missing en.workspace.${key}`);
    assert.equal(typeof getPath(vi.workspace, key), 'string', `Missing vi.workspace.${key}`);
  }
});
