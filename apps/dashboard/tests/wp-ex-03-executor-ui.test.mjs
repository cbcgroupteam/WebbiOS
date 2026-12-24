import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DASHBOARD_ROOT = resolve(__dirname, '..');

test('[WP-EX-03] MaterialEffectsSummary embeds Executor prerequisite seamlessly inside existing confirmation flow without creating a separate technical Executor page', () => {
  const src = readFileSync(resolve(DASHBOARD_ROOT, 'src/components/lifecycle/MaterialEffectsSummary.tsx'), 'utf8');
  assert.ok(src.includes('executorPrerequisite'), 'MaterialEffectsSummary must support executorPrerequisite');
  assert.ok(src.includes('isSafeHttpsUrl'), 'Bootstrap URL must be strictly HTTPS validated');
  assert.ok(!src.includes('vault-access-token'), 'Browser UI must never reference operator vault-access-token');

  const en = JSON.parse(readFileSync(resolve(DASHBOARD_ROOT, 'src/locales/en.json'), 'utf8'));
  const vi = JSON.parse(readFileSync(resolve(DASHBOARD_ROOT, 'src/locales/vi.json'), 'utf8'));
  for (const key of [
    'executorSelfUpdateTitle',
    'executorBootstrapTitle',
    'executorBootstrapAction',
    'executorUnreachableTitle',
  ]) {
    assert.ok(typeof en.lifecycle?.material?.[key] === 'string' && en.lifecycle.material[key].length > 0, `Missing en key ${key}`);
    assert.ok(typeof vi.lifecycle?.material?.[key] === 'string' && vi.lifecycle.material[key].length > 0, `Missing vi key ${key}`);
  }
});
