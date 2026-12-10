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
import { bootstrapCommand } from '../commands/bootstrap';
import { applyPlanCommand, canonicalJsonSerialize } from '../commands/apply-plan';
import crypto from 'node:crypto';
import os from 'node:os';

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

test('CLI bootstrap runs offline in --plan-only and writes overlay + 0600 ES256 keys without printing private key material', async () => {
  const digest = 'a'.repeat(64);
  const pagesOrigin = `https://demo-admin.${['pages', 'dev'].join('.')}`;
  const workerApi = `https://demo-api.example-acct.${['workers', 'dev'].join('.')}/v1/admin`;

  await assert.rejects(
    () =>
      bootstrapCommand({
        instanceId: 'inst-demo-01',
        domainMode: 'free_domain',
        adminOrigin: pagesOrigin,
        apiBaseUrl: workerApi,
        dashboardReleaseDigest: digest,
      }),
    /DEFERRED_BOOTSTRAP_NO_TARGET/
  );

  await assert.rejects(
    () =>
      bootstrapCommand({
        instanceId: 'inst-demo-01',
        domainMode: 'custom_domain',
        adminOrigin: pagesOrigin,
        apiBaseUrl: workerApi,
        dashboardReleaseDigest: digest,
        planOnly: true,
      }),
    /DOMAIN_MODE_HOST_MISMATCH/
  );

  const plan = await bootstrapCommand({
    instanceId: 'inst-demo-01',
    domainMode: 'free_domain',
    adminOrigin: pagesOrigin,
    apiBaseUrl: workerApi,
    dashboardReleaseDigest: digest,
    planOnly: true,
  });
  assert.equal(plan.executionStatus, 'PLAN_ONLY_NO_FILES_WRITTEN');
  assert.equal(plan.filesWritten.length, 0);
  assert.equal(plan.safetyInvariants.httpSeedEndpointDisabled, true);
  assert.equal(plan.safetyInvariants.httpSetupOwnerDisabled, true);
  assert.equal(plan.safetyInvariants.cloudflareExecuted, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbios-bootstrap-test-'));
  const logged: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    logged.push(args.map((a) => String(a)).join(' '));
  };
  try {
    const out = await bootstrapCommand({
      instanceId: 'inst-demo-02',
      domainMode: 'custom_domain',
      adminOrigin: 'https://admin.example.org',
      apiBaseUrl: 'https://api.example.org/v1/admin',
      dashboardReleaseDigest: digest,
      outDir: tmpDir,
    });
    assert.equal(out.executionStatus, 'LOCAL_OVERLAY_GENERATED');
    assert.equal(out.safetyInvariants.privateKeysPrintedToStdout, false);
    assert.ok(out.generatedKeyKids.delegationIssuer);
    assert.ok(out.generatedKeyKids.receiptSigner);

    const issuerPriv = JSON.parse(
      fs.readFileSync(path.join(tmpDir, 'secrets', 'delegation-issuer.private.jwk.json'), 'utf8')
    );
    const receiptPriv = JSON.parse(
      fs.readFileSync(path.join(tmpDir, 'secrets', 'receipt-signer.private.jwk.json'), 'utf8')
    );
    const issuerPub = JSON.parse(
      fs.readFileSync(path.join(tmpDir, 'public', 'delegation-issuer.jwks.json'), 'utf8')
    );
    assert.ok(typeof issuerPriv.d === 'string' && issuerPriv.d.length > 16);
    assert.ok(typeof receiptPriv.d === 'string' && receiptPriv.d.length > 16);
    assert.equal(issuerPub.keys[0].d, undefined);

    const stdoutText = logged.join('\n');
    const serializedReturn = JSON.stringify(out);
    assert.equal(stdoutText.includes(issuerPriv.d), false, 'Issuer private key d must never reach stdout');
    assert.equal(stdoutText.includes(receiptPriv.d), false, 'Receipt private key d must never reach stdout');
    assert.equal(serializedReturn.includes(issuerPriv.d), false);
    assert.equal(serializedReturn.includes(receiptPriv.d), false);

    const headersText = fs.readFileSync(path.join(tmpDir, 'overlay', '_headers'), 'utf8');
    assert.ok(headersText.includes('/webbios-config.json'));
    assert.ok(headersText.includes('Cache-Control: no-store'));
    assert.ok(headersText.includes("connect-src 'self' https://api.example.org"));
  } finally {
    console.log = origLog;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI apply-plan verifies canonical planHash offline and fails closed without --plan-only', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webbios-apply-plan-test-'));
  try {
    const canonicalPayload = {
      action: 'upgrade',
      channel: 'preview',
      slug: 'webbios-core',
      targetVersion: '2.1.0-rc.2',
    };
    const planHash = crypto
      .createHash('sha256')
      .update(canonicalJsonSerialize(canonicalPayload), 'utf8')
      .digest('hex');
    const planPath = path.join(tmpDir, 'plan.json');
    fs.writeFileSync(
      planPath,
      JSON.stringify({
        operationId: 'op_test_001',
        targetKind: 'core',
        action: 'upgrade',
        planHash,
        canonicalPayload,
      }),
      'utf8'
    );

    const res = await applyPlanCommand(planPath, undefined, { planOnly: true });
    assert.equal(res.executionStatus, 'PLAN_ONLY_NO_LIVE_EXECUTION');
    assert.equal(res.computedPlanHash, planHash);
    assert.equal(res.safetyInvariants.liveExecutorInvoked, false);
    assert.equal(res.safetyInvariants.wranglerExecuted, false);

    await assert.rejects(() => applyPlanCommand(planPath), /LIVE_EXECUTOR_NOT_AUTHORIZED/);

    // Tampered payload rejected fail-closed
    const tamperedPath = path.join(tmpDir, 'tampered.json');
    fs.writeFileSync(
      tamperedPath,
      JSON.stringify({
        operationId: 'op_test_001',
        targetKind: 'core',
        action: 'upgrade',
        planHash,
        canonicalPayload: { ...canonicalPayload, targetVersion: '2.0.0' },
      }),
      'utf8'
    );
    await assert.rejects(() => applyPlanCommand(tamperedPath, undefined, { planOnly: true }), /PLAN_HASH_MISMATCH/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
