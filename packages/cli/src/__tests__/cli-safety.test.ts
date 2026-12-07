import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import AdmZip from 'adm-zip';

import {
  CLI_SUBPROCESS_DISABLED_CODE,
  CliSubprocessDisabledError,
  createD1Database,
  runWrangler,
} from '../utils/cloudflare';
import { runDrizzlePush } from '../utils/d1';
import { initCommand } from '../commands/init';
import { inspectAndValidateArchiveBuffer } from '../commands/install';
import { validateArchiveEntryPath } from '../commands/pack';
import { upgradeCommand } from '../commands/upgrade';

function resolveCliSrcRoot(): string {
  const fromCompiledOrSrc = path.resolve(__dirname, '..');
  if (fs.existsSync(path.join(fromCompiledOrSrc, 'index.ts'))) {
    return fromCompiledOrSrc;
  }
  const siblingSrc = path.resolve(__dirname, '..', '..', 'src');
  if (fs.existsSync(path.join(siblingSrc, 'index.ts'))) {
    return siblingSrc;
  }
  throw new Error(`Unable to locate packages/cli/src from ${__dirname}`);
}

function listNonTestTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') continue;
      results.push(...listNonTestTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results;
}

test('CLI subprocess utilities fail closed with CLI_SUBPROCESS_DISABLED and zero child execution', () => {
  assert.throws(
    () => runWrangler('d1 create evil; rm -rf /', process.cwd()),
    (err: unknown) =>
      err instanceof CliSubprocessDisabledError &&
      err.code === CLI_SUBPROCESS_DISABLED_CODE &&
      err.message.includes('runWrangler')
  );

  assert.throws(
    () => createD1Database('db$(whoami)', process.cwd()),
    (err: unknown) =>
      err instanceof CliSubprocessDisabledError &&
      err.code === CLI_SUBPROCESS_DISABLED_CODE &&
      err.message.includes('createD1Database')
  );

  assert.throws(
    () => runDrizzlePush(process.cwd()),
    (err: unknown) =>
      err instanceof CliSubprocessDisabledError &&
      err.code === CLI_SUBPROCESS_DISABLED_CODE &&
      err.message.includes('runDrizzlePush')
  );
});

test('Static audit: zero child_process imports or shell/disk-extraction primitives remain in packages/cli/src', () => {
  const cliSrcRoot = resolveCliSrcRoot();
  const sourceFiles = listNonTestTsFiles(cliSrcRoot);
  assert.ok(sourceFiles.length >= 6, `Expected >= 6 CLI source files, got ${sourceFiles.length}`);

  const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
    { label: 'child_process import', regex: /from\s+['"](?:node:)?child_process['"]/ },
    { label: 'child_process require', regex: /require\(\s*['"](?:node:)?child_process['"]\s*\)/ },
    { label: 'execSync call', regex: /\bexecSync\s*\(/ },
    { label: 'execFileSync call', regex: /\bexecFileSync\s*\(/ },
    { label: 'spawnSync call', regex: /\bspawnSync\s*\(/ },
    { label: 'extractAllTo disk extraction', regex: /\.extractAllTo\s*\(/ },
    { label: 'extractEntryTo disk extraction', regex: /\.extractEntryTo\s*\(/ },
  ];

  for (const filePath of sourceFiles) {
    const content = fs.readFileSync(filePath, 'utf-8');
    for (const rule of forbiddenPatterns) {
      assert.equal(
        rule.regex.test(content),
        false,
        `Forbidden ${rule.label} detected in ${path.relative(cliSrcRoot, filePath)}`
      );
    }
  }
});

test('CLI init/upgrade remain fail-closed without --plan-only and execute read-only with --plan-only', async () => {
  await assert.rejects(() => initCommand({}), /DEFERRED_INIT_DISABLED/);
  await assert.rejects(() => upgradeCommand({}), /DEFERRED_UPGRADE_DISABLED/);

  const initPlan = await initCommand({ planOnly: true });
  assert.equal(initPlan.executionStatus, 'PLAN_ONLY_NO_PROVISIONING');
  assert.equal(initPlan.safetyInvariants.filesModified, 0);
  assert.equal(initPlan.safetyInvariants.cloudflareExecuted, false);
  assert.equal(initPlan.safetyInvariants.remoteMigrationsExecuted, false);
  assert.equal(initPlan.safetyInvariants.configOverwritten, false);
  assert.equal(initPlan.safetyInvariants.sharedDbBound, false);

  const upgradePlan = await upgradeCommand({ planOnly: true });
  assert.equal(upgradePlan.executionStatus, 'PLAN_ONLY_NO_UPGRADE');
  assert.equal(upgradePlan.safetyInvariants.filesModified, 0);
  assert.equal(upgradePlan.safetyInvariants.remoteOperationsExecuted, false);
  assert.equal(upgradePlan.safetyInvariants.fakeSuccessEmitted, false);
});

test('CLI archive inspection rejects path traversal and legacy manifests in memory without disk extraction', () => {
  // 1. Direct path-traversal rejection in pack/install validator
  assert.throws(() => validateArchiveEntryPath('../escape.txt'), /traversal|\.\.|unsafe|invalid/i);
  assert.throws(() => validateArchiveEntryPath('/etc/passwd'), /absolute|leading|unsafe|invalid/i);
  assert.throws(() => validateArchiveEntryPath('a\\..\\b.txt'), /traversal|backslash|\.\.|invalid/i);

  // 2. Legacy 4-field manifest archive rejected fail-closed
  const legacyZip = new AdmZip();
  legacyZip.addFile(
    'app.manifest.json',
    Buffer.from(JSON.stringify({ appName: 'legacy', version: '1.0.0' }), 'utf-8')
  );
  assert.throws(
    () => inspectAndValidateArchiveBuffer(legacyZip.toBuffer()),
    /Unsupported or missing schemaVersion/i
  );

  // 3. Archive containing a path-traversal entry (patched directly into ZIP central directory) rejected fail-closed
  const traversalZip = new AdmZip();
  traversalZip.addFile('placeholder.txt', Buffer.from('x', 'utf-8'));
  const rawBuf = Buffer.from(traversalZip.toBuffer());
  const needle = Buffer.from('placeholder.txt', 'utf-8');
  const replacement = Buffer.from('../../escape.tx', 'utf-8');
  let idx = rawBuf.indexOf(needle);
  assert.ok(idx > 0, 'Expected placeholder entry name in ZIP buffer');
  while (idx !== -1) {
    replacement.copy(rawBuf, idx);
    idx = rawBuf.indexOf(needle, idx + replacement.length);
  }
  assert.throws(
    () => inspectAndValidateArchiveBuffer(rawBuf),
    /traversal|\.\.|invalid|unsafe/i
  );
});
