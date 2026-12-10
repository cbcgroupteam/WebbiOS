import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { spawnSync } from 'node:child_process';

import {
  assertSafeNonShellInvocation,
  buildApiDeployPlan,
  buildDashboardDeployPlan,
  buildIsolatedChildEnv,
  inspectDashboardBuildDotenvFiles,
  inspectWranglerConfigContent,
  resolveDashboardBuildInvocations,
  resolveWorkspacePackageBin,
  resolveWranglerInvocation,
  validateAccountConsistency,
  validateApiDeployGuard,
  validateDashboardDeployGuard,
  withIsolatedTempDir,
} from '../../../../tools/deploy-guard.mjs';

test('deploy-guard: blocks advanced TOML/JSONC bypasses for legacy webbios-api, env overrides, and triggers/crons', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-deploy-guard-'));
  try {
    const writeCfg = (filename: string, content: string) => {
      const p = path.join(tmpDir, filename);
      fs.writeFileSync(p, content, 'utf8');
      return p;
    };

    // 1. Multiline triple-quoted legacy worker name
    const triLegacy = writeCfg('tri.toml', 'name = """\nwebbios-api\n"""\n');
    assert.equal(
      validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-custom-api', WEBBIOS_API_WRANGLER_CONFIG: triLegacy },
        repoRoot: process.cwd(),
      }).ok,
      false
    );

    // 2. Sneaky [env.prod] overriding name to webbios-api
    const envLegacy = writeCfg(
      'env-legacy.toml',
      'name = "wb-custom-api"\n[env.prod]\nname = "webbios-api"\n'
    );
    assert.equal(
      validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-custom-api', WEBBIOS_API_WRANGLER_CONFIG: envLegacy },
        repoRoot: process.cwd(),
      }).ok,
      false
    );

    // 3. Nested [[d1_databases]] name must NOT satisfy missing top-level name
    const missingTopName = writeCfg(
      'nested-only.toml',
      '[[d1_databases]]\nname = "wb-custom-api"\nbinding = "DB"\n'
    );
    assert.equal(
      validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-custom-api', WEBBIOS_API_WRANGLER_CONFIG: missingTopName },
        repoRoot: process.cwd(),
      }).ok,
      false
    );

    // 4. All trigger/cron TOML bypass variants blocked
    const triggerVariants = [
      'name = "wb-custom-api"\n[ triggers ]\ncrons = ["0 * * * *"]\n',
      'name = "wb-custom-api"\n["triggers"]\ncrons = ["0 * * * *"]\n',
      'name = "wb-custom-api"\n[env.prod.triggers]\ncrons = ["*/5 * * * *"]\n',
      'name = "wb-custom-api"\ntriggers = { crons = ["0 0 * * *"] }\n',
      'name = "wb-custom-api"\ntriggers.crons = [\n  "* * * * *"\n]\n',
    ];
    for (const [idx, variant] of triggerVariants.entries()) {
      const cfgPath = writeCfg(`trigger-${idx}.toml`, variant);
      const res = validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-custom-api', WEBBIOS_API_WRANGLER_CONFIG: cfgPath },
        repoRoot: process.cwd(),
      });
      assert.equal(res.ok, false, `Trigger variant ${idx} should be blocked`);
    }

    // 5. JSONC config with triggers or env legacy name blocked
    const jsonCron = writeCfg(
      'wrangler.jsonc',
      '{\n  // comment\n  "name": "wb-custom-api",\n  "triggers": { "crons": ["* * * * *"] }\n}\n'
    );
    assert.equal(
      validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-custom-api', WEBBIOS_API_WRANGLER_CONFIG: jsonCron },
        repoRoot: process.cwd(),
      }).ok,
      false
    );

    // 6. Valid config with comments mentioning triggers/crons AND nested d1_databases -> ALLOWED
    const validToml = writeCfg(
      'valid.toml',
      [
        'name = "wb-custom-api"',
        'workers_dev = false',
        '# [triggers]',
        '# crons = ["* * * * *"]',
        '[[d1_databases]]',
        'binding = "DB"',
        'database_name = "wb-custom-core-db"',
        'database_id = "local-dev-db-ref"',
      ].join('\n')
    );
    const okRes = validateApiDeployGuard({
      env: { WEBBIOS_API_WORKER_NAME: 'wb-custom-api', WEBBIOS_API_WRANGLER_CONFIG: validToml },
      repoRoot: process.cwd(),
    });
    assert.equal(okRes.ok, true);

    // 7. Strict CLI argument allowlist (API & Dashboard)
    const blockedApiArgs = [
      ['--name', 'webbios-api'],
      ['--name=wb-other'],
      ['-n', 'wb-other'],
      ['-cother.toml'],
      ['--config=apps/api/wrangler.toml'],
      ['--env=prod'],
      ['--triggers=* * * * *'],
      ['--var=FOO:BAR'],
      ['--route=example.com/*'],
      ['--dispatch-namespace=ns'],
      ['src/other.ts'],
    ];
    for (const extraArgs of blockedApiArgs) {
      const res = validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-custom-api', WEBBIOS_API_WRANGLER_CONFIG: validToml },
        extraArgs,
        repoRoot: process.cwd(),
      });
      assert.equal(res.ok, false, `CLI args ${JSON.stringify(extraArgs)} must be blocked`);
    }

    // Explicitly allowlisted --dry-run is permitted
    assert.equal(
      validateApiDeployGuard({
        env: { WEBBIOS_API_WORKER_NAME: 'wb-custom-api', WEBBIOS_API_WRANGLER_CONFIG: validToml },
        extraArgs: ['--dry-run'],
        repoRoot: process.cwd(),
      }).ok,
      true
    );

    // Dashboard strict arg allowlist
    assert.equal(
      validateDashboardDeployGuard({
        env: { WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-custom-dashboard' },
        extraArgs: ['--branch', 'production'],
      }).ok,
      false
    );
    assert.equal(
      validateDashboardDeployGuard({
        env: { WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-custom-dashboard' },
        extraArgs: ['--commit-dirty=false'],
      }).ok,
      true
    );

    // Direct parser sanity check on malformed TOML
    assert.equal(inspectWranglerConfigContent('[unclosed_table').ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('release-core.yml workflow safety: strict SemVer/RC tags, least privilege, SHA-pinned actions, zero legacy Platform POST or auto-publish/deploy', () => {
  const workflowPath = path.resolve(process.cwd(), '.github/workflows/release-core.yml');
  const workflow = fs.readFileSync(workflowPath, 'utf8');

  // 1. Strict tag-only trigger supporting SemVer & SemVer-RC (no branch push or pull_request triggers)
  assert.match(workflow, /^\s*tags:\s*$/m);
  assert.match(workflow, /'v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+'/);
  assert.match(workflow, /'v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+-rc\.\[0-9\]\+'/);
  assert.doesNotMatch(workflow, /^\s*branches:/m);
  assert.doesNotMatch(workflow, /^\s*pull_request:/m);
  assert.match(workflow, /if:\s*startsWith\(github\.ref,\s*'refs\/tags\/v'\)/);

  // 2. Least privilege permissions (contents: read only; zero write scopes)
  assert.match(workflow, /permissions:\s*\r?\n\s+contents:\s*read/);
  assert.doesNotMatch(workflow, /\b(write-all|contents:\s*write|packages:\s*write|id-token:\s*write)\b/);

  // 3. Every GitHub Action must be pinned to a full 40-char commit SHA & checkout disables credential persistence
  const usesMatches = [...workflow.matchAll(/^\s*uses:\s*([^\s#]+)/gm)].map((m) => m[1]);
  assert.ok(usesMatches.length >= 3, 'Expected at least 3 GitHub Actions steps');
  for (const actionRef of usesMatches) {
    assert.match(
      actionRef,
      /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/,
      `Action must be pinned to a 40-char commit SHA: ${actionRef}`
    );
  }
  assert.match(workflow, /persist-credentials:\s*false/);

  // 4. Zero legacy Platform POST, zero secret/URL dependencies, zero auto-deploy/publish/tag-push
  const forbiddenPatterns = [
    /PLATFORM_ADMIN_SECRET/,
    /PLATFORM_REGISTER_URL/,
    /\bcurl\b/,
    /\bwrangler\s+deploy\b/,
    /\b(npm|pnpm)\s+publish\b/,
    /\bgit\s+push\b/,
    /--filter\s+@webbios\/api\s+build/,
  ];
  for (const pattern of forbiddenPatterns) {
    assert.doesNotMatch(workflow, pattern, `Workflow must not contain forbidden pattern: ${pattern}`);
  }

  // 5. Required local validation & build gates present
  assert.match(workflow, /pnpm install --frozen-lockfile/);
  assert.match(workflow, /pnpm run typecheck/);
  assert.match(workflow, /pnpm --filter @webbios\/sdk build/);
  assert.match(workflow, /pnpm --filter @webbios\/dashboard build/);
  assert.match(workflow, /pnpm --filter @webbios\/cli build/);
  assert.match(workflow, /apps\/api\/src\/index\.ts/);
});

test('release SemVer/RC validation regex and workspace package manifest alignment', () => {
  const workflowPath = path.resolve(process.cwd(), '.github/workflows/release-core.yml');
  const workflow = fs.readFileSync(workflowPath, 'utf8');

  const regexMatch = workflow.match(/SEMVER_RC_REGEX='([^']+)'/);
  assert.ok(regexMatch, 'Expected SEMVER_RC_REGEX definition in release-core.yml');
  const tagRegex = new RegExp(regexMatch[1]);

  // Valid SemVer & RC tags
  for (const validTag of ['v1.0.0', 'v2.1.0', 'v2.1.0-rc.1', 'v2.0.0-rc.12', 'v0.1.0-rc.1']) {
    assert.equal(tagRegex.test(validTag), true, `Expected valid release tag: ${validTag}`);
  }

  // Invalid / malformed / injection tags must fail closed
  for (const invalidTag of [
    '2.1.0-rc.1',
    'v2.1',
    'v02.1.0',
    'v2.01.0',
    'v2.1.0-rc.0',
    'v2.1.0-rc.01',
    'v2.1.0-alpha.1',
    'v2.1.0-rc.1+meta',
    'v2.1.0;rm -rf /',
    '',
  ]) {
    assert.equal(tagRegex.test(invalidTag), false, `Expected rejected release tag: ${invalidTag}`);
  }

  // Workspace manifests must match locked SemVer/RC format and root/dashboard alignment
  const readPkg = (relPath: string) =>
    JSON.parse(fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8')) as {
      name: string;
      version: string;
    };

  const rootPkg = readPkg('package.json');
  const dashboardPkg = readPkg('apps/dashboard/package.json');
  assert.equal(tagRegex.test(`v${rootPkg.version}`), true, `Invalid root version: ${rootPkg.version}`);
  assert.equal(dashboardPkg.version, rootPkg.version, 'Dashboard version must match root version');

  for (const manifestPath of [
    'apps/api/package.json',
    'packages/db/package.json',
    'packages/sdk/package.json',
    'packages/ui/package.json',
    'packages/cli/package.json',
    'packages/config/package.json',
  ]) {
    const pkg = readPkg(manifestPath);
    assert.equal(tagRegex.test(`v${pkg.version}`), true, `Invalid SemVer/RC in ${manifestPath}: ${pkg.version}`);
  }
});

test('deploy-guard simplified trust boundary: workspace-anchored resolution, shell:false, and environment redirection immunity', () => {
  const guardSource = fs.readFileSync(path.resolve(process.cwd(), 'tools/deploy-guard.mjs'), 'utf8');
  assert.doesNotMatch(guardSource, /\bnpx\.cmd\b/);
  assert.doesNotMatch(guardSource, /\bpnpm\.cmd\b/);
  assert.doesNotMatch(guardSource, /shell:\s*true/);
  assert.doesNotMatch(guardSource, /\bos\.homedir\s*\(/);

  // 1. assertSafeNonShellInvocation blocks shells, Windows .cmd/.bat, and missing shell:false
  assert.equal(assertSafeNonShellInvocation('npx.cmd', { shell: false }, 'win32').ok, false);
  assert.equal(assertSafeNonShellInvocation('pnpm.cmd', { shell: false }, 'win32').ok, false);
  assert.equal(assertSafeNonShellInvocation('run.bat', { shell: false }, 'win32').ok, false);
  assert.equal(assertSafeNonShellInvocation('cmd.exe', { shell: false }, 'win32').ok, false);
  assert.equal(assertSafeNonShellInvocation('powershell.exe', { shell: false }, 'win32').ok, false);
  assert.equal(assertSafeNonShellInvocation('sh', { shell: false }, 'linux').ok, false);
  assert.equal(assertSafeNonShellInvocation(process.execPath, { shell: true }, 'win32').ok, false);
  assert.equal(assertSafeNonShellInvocation(process.execPath, { shell: false }, 'win32').ok, true);

  // 2. Real workspace resolution (wrangler + dashboard tsc/vite) uses process.execPath & shell:false
  const wranglerRes = resolveWranglerInvocation({
    repoRoot: process.cwd(),
    args: ['deploy', '--dry-run'],
  });
  assert.equal(wranglerRes.ok, true, `Wrangler resolution failed: ${wranglerRes.error ?? ''}`);
  assert.equal(wranglerRes.command, process.execPath);
  assert.equal(wranglerRes.options.shell, false);
  assert.match(wranglerRes.args[0], /wrangler\.js$/i);

  const dashBuildRes = resolveDashboardBuildInvocations({ repoRoot: process.cwd() });
  assert.equal(dashBuildRes.ok, true, `Dashboard build tool resolution failed: ${dashBuildRes.error ?? ''}`);
  assert.equal(dashBuildRes.steps.length, 2);
  assert.equal(dashBuildRes.steps[0].command, process.execPath);
  assert.equal(dashBuildRes.steps[0].options.shell, false);
  assert.deepEqual(dashBuildRes.steps[0].args.slice(1), ['-b']);
  assert.equal(dashBuildRes.steps[1].command, process.execPath);
  assert.equal(dashBuildRes.steps[1].options.shell, false);
  assert.deepEqual(dashBuildRes.steps[1].args.slice(1), ['build']);

  // 3. Real filesystem symlink/root containment & non-Node bin rejection tests
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dg-simple-'));
  try {
    const fakeRepo = path.join(tmpBase, 'repo');
    const outsideDir = path.join(tmpBase, 'outside');
    const pnpmTarget = path.join(fakeRepo, 'node_modules', '.pnpm', 'wrangler@3.0.0', 'node_modules', 'wrangler');
    fs.mkdirSync(path.join(fakeRepo, 'apps', 'api', 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(pnpmTarget, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(outsideDir, 'evil-wrangler', 'bin'), { recursive: true });

    fs.writeFileSync(
      path.join(pnpmTarget, 'package.json'),
      JSON.stringify({ name: 'wrangler', bin: { wrangler: './bin/wrangler.js' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(pnpmTarget, 'bin', 'wrangler.js'), '#!/usr/bin/env node\n', 'utf8');
    fs.writeFileSync(
      path.join(outsideDir, 'evil-wrangler', 'package.json'),
      JSON.stringify({ name: 'wrangler', bin: { wrangler: './bin/wrangler.js' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(outsideDir, 'evil-wrangler', 'bin', 'wrangler.js'), '// outside evil', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'evil.js'), '// escaped bin', 'utf8');

    // 3a. Valid pnpm virtual-store symlink inside repo node_modules/.pnpm -> ALLOWED
    const wranglerLink = path.join(fakeRepo, 'apps', 'api', 'node_modules', 'wrangler');
    fs.symlinkSync(pnpmTarget, wranglerLink, process.platform === 'win32' ? 'junction' : 'dir');
    const validRes = resolveWranglerInvocation({ repoRoot: fakeRepo, args: ['--version'] });
    assert.equal(validRes.ok, true, `Valid pnpm symlink must pass: ${validRes.error ?? ''}`);
    assert.equal(validRes.options.shell, false);

    // 3b. Bin symlink escape outside realPkgDir -> FAIL CLOSED
    const binEscapeRes = resolveWranglerInvocation({
      repoRoot: fakeRepo,
      args: ['--version'],
      realpathSync: (p: string) => (String(p).endsWith('wrangler.js') ? path.join(outsideDir, 'evil.js') : fs.realpathSync(p)),
    });
    assert.equal(binEscapeRes.ok, false);

    // 3c. Package symlink escape outside repo node_modules (even when root node_modules/wrangler exists) -> FAIL CLOSED without fallthrough
    fs.mkdirSync(path.join(fakeRepo, 'node_modules', 'wrangler', 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeRepo, 'node_modules', 'wrangler', 'package.json'),
      JSON.stringify({ name: 'wrangler', bin: { wrangler: './bin/wrangler.js' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(fakeRepo, 'node_modules', 'wrangler', 'bin', 'wrangler.js'), '// root wrangler', 'utf8');
    fs.rmSync(wranglerLink, { recursive: true, force: true });
    fs.symlinkSync(path.join(outsideDir, 'evil-wrangler'), wranglerLink, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(resolveWranglerInvocation({ repoRoot: fakeRepo, args: ['--version'] }).ok, false);

    // 3d. Root node_modules symlink escape outside repoRoot anchor -> FAIL CLOSED
    const rootEscapeRepo = path.join(tmpBase, 'root-escape');
    const evilNm = path.join(outsideDir, 'evil-nm');
    fs.mkdirSync(path.join(rootEscapeRepo, 'apps', 'api'), { recursive: true });
    fs.mkdirSync(path.join(evilNm, 'wrangler', 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(evilNm, 'wrangler', 'package.json'),
      JSON.stringify({ name: 'wrangler', bin: { wrangler: './bin/wrangler.js' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(evilNm, 'wrangler', 'bin', 'wrangler.js'), '// evil nm', 'utf8');
    fs.symlinkSync(evilNm, path.join(rootEscapeRepo, 'apps', 'api', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(resolveWranglerInvocation({ repoRoot: rootEscapeRepo, args: ['--version'] }).ok, false);

    // 3e. Non-Node bin extension (.cmd/.exe) & extensionless non-Node script -> FAIL CLOSED; valid #!/usr/bin/env node -> ALLOWED
    const binCheckRepo = path.join(tmpBase, 'bin-check-repo');
    const badPkg = path.join(binCheckRepo, 'node_modules', 'badtool');
    fs.mkdirSync(path.join(badPkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(badPkg, 'package.json'), JSON.stringify({ name: 'badtool', bin: { badtool: './bin/run.cmd' } }), 'utf8');
    fs.writeFileSync(path.join(badPkg, 'bin', 'run.cmd'), '@echo off', 'utf8');
    assert.equal(
      resolveWorkspacePackageBin({ repoRoot: binCheckRepo, expectedPkgName: 'badtool', binName: 'badtool' }).ok,
      false
    );

    const noShebangPkg = path.join(binCheckRepo, 'node_modules', 'noshebang');
    fs.mkdirSync(path.join(noShebangPkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(noShebangPkg, 'package.json'), JSON.stringify({ name: 'noshebang', bin: { noshebang: './bin/cli' } }), 'utf8');
    fs.writeFileSync(path.join(noShebangPkg, 'bin', 'cli'), '#!/bin/sh\necho bad\n', 'utf8');
    assert.equal(
      resolveWorkspacePackageBin({ repoRoot: binCheckRepo, expectedPkgName: 'noshebang', binName: 'noshebang' }).ok,
      false
    );

    const nodeShebangPkg = path.join(binCheckRepo, 'node_modules', 'goodtool');
    fs.mkdirSync(path.join(nodeShebangPkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(nodeShebangPkg, 'package.json'), JSON.stringify({ name: 'goodtool', bin: { goodtool: './bin/cli' } }), 'utf8');
    fs.writeFileSync(path.join(nodeShebangPkg, 'bin', 'cli'), '#!/usr/bin/env node\nconsole.log("ok");\n', 'utf8');
    const goodRes = resolveWorkspacePackageBin({ repoRoot: binCheckRepo, expectedPkgName: 'goodtool', binName: 'goodtool' });
    assert.equal(goodRes.ok, true);
    assert.equal(goodRes.options.shell, false);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('deploy-guard credential isolation, OAuth fallback blocking, and guaranteed temp directory cleanup', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dg-env-'));
  try {
    const isoDir = path.join(tmpBase, 'iso');
    fs.mkdirSync(isoDir, { recursive: true });
    const dummyToken = 'dummy-scoped-token-for-unit-test';
    const dummyAccountId = '0'.repeat(32);

    const hostileCallerEnv = {
      PATH: path.join(tmpBase, 'attacker-path'),
      HOME: path.join(tmpBase, 'attacker-home'),
      USERPROFILE: path.join(tmpBase, 'attacker-profile'),
      SYSTEMROOT: path.join(tmpBase, 'attacker-sysroot'),
      WINDIR: path.join(tmpBase, 'attacker-windir'),
      APPDATA: path.join(tmpBase, 'attacker-appdata'),
      LOCALAPPDATA: path.join(tmpBase, 'attacker-localappdata'),
      npm_execpath: path.join(tmpBase, 'attacker-pnpm.cjs'),
      NODE_OPTIONS: '--require ./evil.js',
      CLOUDFLARE_API_TOKEN: dummyToken,
      WEBBIOS_CLOUDFLARE_API_TOKEN: dummyToken,
      CLOUDFLARE_ACCOUNT_ID: dummyAccountId,
      WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID: dummyAccountId,
      VITE_API_URL: 'https://api.dev.webbios.dev',
      VITE_APP_VERSION: '2.1.0-rc.1',
      VITE_UNALLOWLISTED_EXTRA: 'must-not-pass',
      VITE_SECRET_KEY: 'must-be-stripped',
      CI: 'true',
    };

    // 1. dashboard-build: explicit 3-key public allowlist only (VITE_API_URL intentionally excluded for runtime config), zero Cloudflare credentials, zero caller PATH/HOME/SYSTEMROOT/WINDIR/npm_execpath
    const buildEnvRes = buildIsolatedChildEnv({
      env: hostileCallerEnv,
      mode: 'dashboard-build',
      isolatedDir: isoDir,
    });
    assert.equal(buildEnvRes.ok, true);
    assert.equal(buildEnvRes.env.PATH, undefined);
    assert.equal(buildEnvRes.env.SYSTEMROOT, undefined);
    assert.equal(buildEnvRes.env.WINDIR, undefined);
    assert.equal(buildEnvRes.env.npm_execpath, undefined);
    assert.equal(buildEnvRes.env.NODE_OPTIONS, undefined);
    assert.equal(buildEnvRes.env.CLOUDFLARE_API_TOKEN, undefined);
    assert.equal(buildEnvRes.env.WEBBIOS_CLOUDFLARE_API_TOKEN, undefined);
    assert.equal(buildEnvRes.env.CLOUDFLARE_ACCOUNT_ID, undefined);
    assert.equal(buildEnvRes.env.VITE_SECRET_KEY, undefined);
    assert.equal(buildEnvRes.env.VITE_UNALLOWLISTED_EXTRA, undefined);
    assert.equal(buildEnvRes.env.VITE_API_URL, undefined, 'VITE_API_URL must be stripped from production dashboard builds');
    assert.equal(buildEnvRes.env.VITE_APP_VERSION, '2.1.0-rc.1');
    assert.equal(buildEnvRes.env.HOME, isoDir);
    assert.equal(buildEnvRes.env.USERPROFILE, isoDir);
    assert.equal(buildEnvRes.env.XDG_CONFIG_HOME, isoDir);
    assert.equal(buildEnvRes.env.WRANGLER_HOME, isoDir);

    // DG-06 value-level token leakage check: allowed public build var carrying deployment token value MUST FAIL CLOSED (without echoing token)
    const leakedPublicVar = buildIsolatedChildEnv({
      env: {
        ...hostileCallerEnv,
        VITE_APP_VERSION: `2.1.0-${dummyToken}`,
      },
      mode: 'dashboard-build',
      isolatedDir: isoDir,
    });
    assert.equal(leakedPublicVar.ok, false, 'Public build var containing deploy token value must fail closed');
    assert.equal(leakedPublicVar.error.includes(dummyToken), false, 'Error must never print leaked token');

    // DG-06 fail-closed public dotenv input contract: deny-by-default keys (including VITE_API_URL), blocks export/expansion/quotes/leaks without printing secrets
    const checkDotenvCase = (name: string, fileName: string, content: string, expectedOk: boolean) => {
      const dir = path.join(tmpBase, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, fileName), content, 'utf8');
      const res = inspectDashboardBuildDotenvFiles({ dashboardDir: dir, env: hostileCallerEnv });
      assert.equal(res.ok, expectedOk, `Case "${name}" expected ok=${expectedOk}, got ${res.ok} (${res.error ?? ''})`);
      if (!res.ok) {
        assert.equal(res.error.includes(dummyToken), false, `Case "${name}" must never echo secret token`);
      }
    };

    checkDotenvCase('dotenv-cred-key', '.env', `CLOUDFLARE_API_TOKEN=${dummyToken}\n`, false);
    checkDotenvCase('dotenv-forbidden-vite-api-url', '.env.production', 'VITE_API_URL=https://api.example.org\n', false);
    checkDotenvCase('dotenv-vite-leak', '.env.production', `VITE_APP_VERSION=${dummyToken}\n`, false);
    checkDotenvCase('dotenv-extra-vite', '.env.production', 'VITE_UNKNOWN_KEY=abc\n', false);
    checkDotenvCase('dotenv-unallowlisted-nonvite', '.env', 'HELPER_SECRET=abc\n', false);
    checkDotenvCase('dotenv-export-vite', '.env.production', 'export VITE_APP_VERSION=2.1.0-rc.1\n', false);
    checkDotenvCase('dotenv-export-cred', '.env', `export CLOUDFLARE_API_TOKEN=${dummyToken}\n`, false);
    checkDotenvCase('dotenv-expand-dollar', '.env.production', 'VITE_APP_VERSION=$CLOUDFLARE_API_TOKEN\n', false);
    checkDotenvCase('dotenv-expand-brace', '.env.production', 'VITE_APP_VERSION=2.1.0-${CLOUDFLARE_API_TOKEN}\n', false);
    checkDotenvCase('dotenv-expand-crosskey', '.env', `SRC_TOK=${dummyToken}\nVITE_APP_VERSION=$SRC_TOK\n`, false);
    checkDotenvCase('dotenv-backtick', '.env.production', 'VITE_APP_VERSION=`2.1.0-rc.1`\n', false);
    checkDotenvCase('dotenv-multiline-quote', '.env.production', 'VITE_APP_VERSION="2.1.0-rc.1\nsecond-line"\n', false);
    checkDotenvCase('dotenv-unquoted-comment', '.env.production', 'VITE_APP_VERSION=2.1.0-rc.1 # trailing\n', false);
    checkDotenvCase(
      'dotenv-clean-valid',
      '.env.production',
      '# public config\nVITE_APP_VERSION="2.1.0-rc.1"\n',
      true
    );

    // 2. Account consistency contract & wrangler-deploy (live):
    //    blocks missing token, missing approved account, malformed ID, valid-format mismatched 32-hex account, and conflicting config account_id
    const otherValidAccountId = 'a'.repeat(32);

    const noToken = buildIsolatedChildEnv({
      env: { CLOUDFLARE_ACCOUNT_ID: dummyAccountId, WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID: dummyAccountId },
      mode: 'wrangler-deploy',
      isDryRun: false,
      isolatedDir: isoDir,
    });
    assert.equal(noToken.ok, false);
    assert.match(noToken.error, /OAuth fallback is disabled/i);

    const missingApproved = buildIsolatedChildEnv({
      env: { WEBBIOS_CLOUDFLARE_API_TOKEN: dummyToken, CLOUDFLARE_ACCOUNT_ID: dummyAccountId },
      mode: 'wrangler-deploy',
      isDryRun: false,
      isolatedDir: isoDir,
    });
    assert.equal(missingApproved.ok, false);
    assert.match(missingApproved.error, /WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID/);

    const badAccount = buildIsolatedChildEnv({
      env: {
        WEBBIOS_CLOUDFLARE_API_TOKEN: dummyToken,
        CLOUDFLARE_ACCOUNT_ID: 'invalid-account-id',
        WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID: dummyAccountId,
      },
      mode: 'wrangler-deploy',
      isDryRun: false,
      isolatedDir: isoDir,
    });
    assert.equal(badAccount.ok, false);
    assert.equal(badAccount.error.includes(dummyToken), false, 'Error must never expose token');
    assert.equal(badAccount.error.includes('invalid-account-id'), false, 'Error must never echo account ID');

    // Valid-format (32-hex) MISMATCHED CLOUDFLARE_ACCOUNT_ID vs WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID -> FAIL CLOSED
    const mismatchedAccount = buildIsolatedChildEnv({
      env: {
        WEBBIOS_CLOUDFLARE_API_TOKEN: dummyToken,
        CLOUDFLARE_ACCOUNT_ID: otherValidAccountId,
        WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID: dummyAccountId,
      },
      mode: 'wrangler-deploy',
      isDryRun: false,
      isolatedDir: isoDir,
    });
    assert.equal(mismatchedAccount.ok, false, 'Valid-format mismatched 32-hex account ID must fail closed');
    assert.match(mismatchedAccount.error, /Account mismatch/i);
    assert.equal(mismatchedAccount.error.includes(otherValidAccountId), false);
    assert.equal(mismatchedAccount.error.includes(dummyAccountId), false);

    // Valid-format MISMATCHED Wrangler config account_id (top-level or env override) -> FAIL CLOSED
    const cfgMismatch = validateAccountConsistency({
      env: {
        CLOUDFLARE_ACCOUNT_ID: dummyAccountId,
        WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID: dummyAccountId,
      },
      configAccountIds: [otherValidAccountId],
      requireLiveAccount: true,
    });
    assert.equal(cfgMismatch.ok, false);
    assert.match(cfgMismatch.error, /Account override blocked/i);

    const cfgInternalConflict = inspectWranglerConfigContent(
      `name = "wb-dev-api"\naccount_id = "${dummyAccountId}"\n[env.staging]\naccount_id = "${otherValidAccountId}"\n`,
      'wrangler.dev.toml'
    );
    assert.equal(cfgInternalConflict.ok, true);
    assert.equal(
      validateAccountConsistency({
        env: { WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID: dummyAccountId, CLOUDFLARE_ACCOUNT_ID: dummyAccountId },
        configAccountIds: cfgInternalConflict.allAccountIds,
        requireLiveAccount: true,
      }).ok,
      false,
      'Conflicting env.staging.account_id override in TOML must fail closed'
    );

    const jsonCfgConflict = inspectWranglerConfigContent(
      JSON.stringify({ name: 'wb-dev-api', account_id: dummyAccountId, env: { prod: { account_id: otherValidAccountId } } }),
      'wrangler.dev.jsonc'
    );
    assert.equal(jsonCfgConflict.ok, true);
    assert.equal(
      validateAccountConsistency({
        env: { WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID: dummyAccountId, CLOUDFLARE_ACCOUNT_ID: dummyAccountId },
        configAccountIds: jsonCfgConflict.allAccountIds,
        requireLiveAccount: true,
      }).ok,
      false,
      'Conflicting env.prod.account_id override in JSONC must fail closed'
    );

    const noIso = buildIsolatedChildEnv({
      env: hostileCallerEnv,
      mode: 'wrangler-deploy',
      isDryRun: false,
      isolatedDir: '',
    });
    assert.equal(noIso.ok, false);

    // Valid scoped live deploy env with matching approved/target/config account IDs succeeds
    const liveEnvRes = buildIsolatedChildEnv({
      env: hostileCallerEnv,
      mode: 'wrangler-deploy',
      isDryRun: false,
      isolatedDir: isoDir,
      configAccountIds: [dummyAccountId],
    });
    assert.equal(liveEnvRes.ok, true);
    assert.equal(liveEnvRes.env.CLOUDFLARE_API_TOKEN, dummyToken);
    assert.equal(liveEnvRes.env.WEBBIOS_CLOUDFLARE_API_TOKEN, undefined);
    assert.equal(liveEnvRes.env.CLOUDFLARE_ACCOUNT_ID, dummyAccountId);
    assert.equal(liveEnvRes.env.PATH, undefined);
    assert.equal(liveEnvRes.env.SYSTEMROOT, undefined);
    assert.equal(liveEnvRes.env.WINDIR, undefined);
    assert.equal(liveEnvRes.env.HOME, isoDir);
    assert.equal(liveEnvRes.env.USERPROFILE, isoDir);
    assert.equal(liveEnvRes.env.APPDATA, isoDir);
    assert.equal(liveEnvRes.env.LOCALAPPDATA, isoDir);
    assert.equal(liveEnvRes.env.XDG_CONFIG_HOME, isoDir);
    assert.equal(liveEnvRes.env.WRANGLER_HOME, isoDir);

    // 3. withIsolatedTempDir guarantees cleanup on normal success, failure return, AND thrown exception
    let dirOnSuccess = '';
    const retOk = withIsolatedTempDir(
      (dir: string) => {
        dirOnSuccess = dir;
        assert.equal(fs.existsSync(dir), true);
        return 0;
      },
      { baseDir: tmpBase }
    );
    assert.equal(retOk, 0);
    assert.equal(fs.existsSync(dirOnSuccess), false, 'Isolated dir must be cleaned up on success');

    let dirOnFail = '';
    const retFail = withIsolatedTempDir(
      (dir: string) => {
        dirOnFail = dir;
        assert.equal(fs.existsSync(dir), true);
        return 1;
      },
      { baseDir: tmpBase }
    );
    assert.equal(retFail, 1);
    assert.equal(fs.existsSync(dirOnFail), false, 'Isolated dir must be cleaned up on failure');

    let dirOnThrow = '';
    assert.throws(() => {
      withIsolatedTempDir(
        (dir: string) => {
          dirOnThrow = dir;
          assert.equal(fs.existsSync(dir), true);
          throw new Error('simulated failure');
        },
        { baseDir: tmpBase }
      );
    }, /simulated failure/);
    assert.equal(fs.existsSync(dirOnThrow), false, 'Isolated dir must be cleaned up on thrown exception');
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('deploy-guard offline API & Dashboard execution: blocks wrong target/account, disables OAuth, cleans temp dirs, zero EINVAL', () => {
  const guardScript = path.resolve(process.cwd(), 'tools/deploy-guard.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-dg-e2e-'));
  const childTmpRoot = path.join(tmpDir, 'child-tmp');
  const hostileDir = path.join(tmpDir, 'hostile-env');
  fs.mkdirSync(childTmpRoot, { recursive: true });
  fs.mkdirSync(hostileDir, { recursive: true });

  const makeChildEnv = (overrides: Record<string, string>) => {
    const env: Record<string, string | undefined> = {
      PATH: hostileDir,
      HOME: hostileDir,
      USERPROFILE: hostileDir,
      WINDIR: hostileDir,
      APPDATA: hostileDir,
      LOCALAPPDATA: hostileDir,
      npm_execpath: path.join(hostileDir, 'pnpm.cjs'),
      TEMP: childTmpRoot,
      TMP: childTmpRoot,
      TMPDIR: childTmpRoot,
      CLOUDFLARE_API_TOKEN: '',
      WEBBIOS_CLOUDFLARE_API_TOKEN: '',
      CLOUDFLARE_ACCOUNT_ID: '',
      WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID: '',
      ...overrides,
    };
    return env;
  };

  const countLeftoverIsoDirs = () =>
    fs.readdirSync(childTmpRoot).filter((name) => name.startsWith('wb-deploy-iso-')).length;

  try {
    const validCfgPath = path.join(tmpDir, 'wrangler.dev.dryrun.toml');
    const apiEntry = path.resolve(process.cwd(), 'apps/api/src/index.ts').replace(/\\/g, '/');
    fs.writeFileSync(
      validCfgPath,
      [
        'name = "wb-dev-dryrun-check"',
        `main = "${apiEntry}"`,
        'compatibility_date = "2024-03-20"',
        'workers_dev = false',
      ].join('\n') + '\n',
      'utf8'
    );

    // 1. API negative: forbidden target, unallowlisted flag, missing scoped credentials (no OAuth fallback)
    const blockedApiTarget = spawnSync(process.execPath, [guardScript, 'api', '--dry-run'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      shell: false,
      env: makeChildEnv({
        WEBBIOS_API_WORKER_NAME: 'webbios-api',
        WEBBIOS_API_WRANGLER_CONFIG: 'apps/api/wrangler.toml',
      }),
    });
    assert.equal(blockedApiTarget.status, 1);
    assert.match(blockedApiTarget.stderr, /\[deploy-guard\] BLOCKED:/);
    assert.equal(countLeftoverIsoDirs(), 0);

    const badApiFlag = spawnSync(process.execPath, [guardScript, 'api', '--env=prod'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      shell: false,
      env: makeChildEnv({
        WEBBIOS_API_WORKER_NAME: 'wb-dev-dryrun-check',
        WEBBIOS_API_WRANGLER_CONFIG: validCfgPath,
      }),
    });
    assert.equal(badApiFlag.status, 1);
    assert.match(badApiFlag.stderr, /\[deploy-guard\] BLOCKED:/);
    assert.equal(countLeftoverIsoDirs(), 0);

    const noCredApi = spawnSync(process.execPath, [guardScript, 'api'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      shell: false,
      env: makeChildEnv({
        WEBBIOS_API_WORKER_NAME: 'wb-dev-dryrun-check',
        WEBBIOS_API_WRANGLER_CONFIG: validCfgPath,
      }),
    });
    assert.equal(noCredApi.status, 1);
    assert.match(noCredApi.stderr, /\[deploy-guard\] BLOCKED:.*OAuth fallback is disabled/i);
    assert.equal(countLeftoverIsoDirs(), 0, 'Isolated dir must be cleaned up after failed CLI credential check');

    // Valid-format mismatched 32-hex account ID & config account_id override blocked in CLI before spawning Wrangler
    const accA = 'a'.repeat(32);
    const accB = 'b'.repeat(32);
    const mismatchCliApi = spawnSync(process.execPath, [guardScript, 'api'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      shell: false,
      env: makeChildEnv({
        WEBBIOS_API_WORKER_NAME: 'wb-dev-dryrun-check',
        WEBBIOS_API_WRANGLER_CONFIG: validCfgPath,
        WEBBIOS_CLOUDFLARE_API_TOKEN: 'dummy-scoped-token-offline-cli-check',
        CLOUDFLARE_ACCOUNT_ID: accB,
        WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID: accA,
      }),
    });
    assert.equal(mismatchCliApi.status, 1);
    assert.match(mismatchCliApi.stderr, /\[deploy-guard\] BLOCKED:.*Account mismatch/i);
    assert.equal(mismatchCliApi.stderr.includes(accA), false);
    assert.equal(mismatchCliApi.stderr.includes(accB), false);
    assert.equal(countLeftoverIsoDirs(), 0);

    const cfgOverridePath = path.join(tmpDir, 'wrangler.dev.override.toml');
    fs.writeFileSync(
      cfgOverridePath,
      [
        'name = "wb-dev-dryrun-check"',
        `account_id = "${accB}"`,
        `main = "${apiEntry}"`,
        'compatibility_date = "2024-03-20"',
        'workers_dev = false',
      ].join('\n') + '\n',
      'utf8'
    );
    const cfgOverrideCli = spawnSync(process.execPath, [guardScript, 'api', '--dry-run'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      shell: false,
      env: makeChildEnv({
        WEBBIOS_API_WORKER_NAME: 'wb-dev-dryrun-check',
        WEBBIOS_API_WRANGLER_CONFIG: cfgOverridePath,
        WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID: accA,
      }),
    });
    assert.equal(cfgOverrideCli.status, 1);
    assert.match(cfgOverrideCli.stderr, /\[deploy-guard\] BLOCKED:.*Account override blocked/i);
    assert.equal(countLeftoverIsoDirs(), 0);

    // 2. API real offline --dry-run under hostile caller PATH/HOME/USERPROFILE/SYSTEMROOT/WINDIR/npm_execpath
    const apiPlan = buildApiDeployPlan({
      env: makeChildEnv({
        WEBBIOS_API_WORKER_NAME: 'wb-dev-dryrun-check',
        WEBBIOS_API_WRANGLER_CONFIG: validCfgPath,
      }) as NodeJS.ProcessEnv,
      extraArgs: ['--dry-run'],
      repoRoot: process.cwd(),
    });
    assert.equal(apiPlan.ok, true);
    assert.equal(apiPlan.deployInvocation.options.shell, false);

    const dryRunRes = spawnSync(process.execPath, [guardScript, 'api', '--dry-run'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      shell: false,
      env: makeChildEnv({
        WEBBIOS_API_WORKER_NAME: 'wb-dev-dryrun-check',
        WEBBIOS_API_WRANGLER_CONFIG: validCfgPath,
      }),
    });
    assert.equal(dryRunRes.error, undefined);
    assert.doesNotMatch(`${dryRunRes.stdout}\n${dryRunRes.stderr}`, /EINVAL/i);
    assert.equal(
      dryRunRes.status,
      0,
      `Expected offline API --dry-run to exit 0, got ${dryRunRes.status}:\nSTDOUT:\n${dryRunRes.stdout}\nSTDERR:\n${dryRunRes.stderr}`
    );
    assert.equal(countLeftoverIsoDirs(), 0, 'Isolated dir must be cleaned up after successful API --dry-run');

    // 3. Dashboard negative: forbidden target, unallowlisted flag, missing scoped credentials (no OAuth fallback)
    const blockedDash = spawnSync(process.execPath, [guardScript, 'dashboard'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      shell: false,
      env: makeChildEnv({ WEBBIOS_DASHBOARD_PAGES_PROJECT: 'webbios-dashboard-webbios-platform' }),
    });
    assert.equal(blockedDash.status, 1);
    assert.match(blockedDash.stderr, /\[deploy-guard\] BLOCKED:/);

    const badDashFlag = spawnSync(process.execPath, [guardScript, 'dashboard', '--branch=production'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      shell: false,
      env: makeChildEnv({ WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-dev-core-dashboard' }),
    });
    assert.equal(badDashFlag.status, 1);
    assert.match(badDashFlag.stderr, /\[deploy-guard\] BLOCKED:/);

    const noCredDash = spawnSync(process.execPath, [guardScript, 'dashboard'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      shell: false,
      env: makeChildEnv({ WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-dev-core-dashboard' }),
    });
    assert.equal(noCredDash.status, 1);
    assert.match(noCredDash.stderr, /\[deploy-guard\] BLOCKED:.*OAuth fallback is disabled/i);
    assert.equal(countLeftoverIsoDirs(), 0, 'Isolated dir must be cleaned up after failed dashboard credential check');

    // 4. Dashboard build plan parity (inspected dotenv dir === actual buildCwd, zero dotenvDir override)
    // 4a. Clean synthetic workspace: plan inspects syntheticRepo/apps/dashboard === plan.buildCwd, executes build steps, and blocks export/expansion
    const syntheticRepo = path.join(tmpDir, 'synthetic-dash-repo');
    const syntheticDashDir = path.join(syntheticRepo, 'apps', 'dashboard');
    fs.mkdirSync(syntheticDashDir, { recursive: true });
    for (const [pkgName, binKey, binRel, binSrc] of [
      ['wrangler', 'wrangler', './bin/wrangler.js', '#!/usr/bin/env node\nconsole.log("wrangler-stub");\n'],
      ['typescript', 'tsc', './bin/tsc', '#!/usr/bin/env node\nconsole.log("tsc-stub", process.argv.slice(2).join(" "));\n'],
      ['vite', 'vite', './bin/vite.js', '#!/usr/bin/env node\nconsole.log("vite-stub", process.argv.slice(2).join(" "));\n'],
    ] as const) {
      const pDir = path.join(syntheticRepo, 'node_modules', pkgName);
      fs.mkdirSync(path.join(pDir, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(pDir, 'package.json'), JSON.stringify({ name: pkgName, bin: { [binKey]: binRel } }), 'utf8');
      fs.writeFileSync(path.join(pDir, binRel), binSrc, 'utf8');
    }
    fs.writeFileSync(path.join(syntheticDashDir, '.env.production'), 'VITE_APP_VERSION=2.1.0-rc.1\n', 'utf8');

    const synPlan = buildDashboardDeployPlan({
      env: makeChildEnv({ WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-dev-core-dashboard' }) as NodeJS.ProcessEnv,
      extraArgs: ['--commit-dirty=false'],
      repoRoot: syntheticRepo,
    });
    assert.equal(synPlan.ok, true, `Expected clean synthetic dashboard plan to succeed: ${(synPlan as { error?: string }).error ?? ''}`);
    assert.equal(synPlan.buildCwd, syntheticDashDir, 'Inspected dotenv directory must match actual buildCwd');
    assert.equal(synPlan.deployInvocation.command, process.execPath);
    assert.equal(synPlan.deployInvocation.options.shell, false);
    assert.deepEqual(synPlan.deployInvocation.args.slice(1), [
      'pages',
      'deploy',
      'apps/dashboard/dist',
      '--project-name',
      'wb-dev-core-dashboard',
      '--branch',
      'main',
      '--commit-dirty=false',
    ]);

    withIsolatedTempDir(
      (isolatedDir: string) => {
        const buildEnvRes = buildIsolatedChildEnv({
          env: makeChildEnv({ CLOUDFLARE_API_TOKEN: 'must-never-reach-build' }) as NodeJS.ProcessEnv,
          mode: 'dashboard-build',
          isolatedDir,
        });
        assert.equal(buildEnvRes.ok, true);
        assert.equal(buildEnvRes.env.CLOUDFLARE_API_TOKEN, undefined);

        for (const step of synPlan.buildSteps) {
          const stepRes = spawnSync(step.command, step.args, {
            cwd: synPlan.buildCwd,
            encoding: 'utf8',
            shell: false,
            env: buildEnvRes.env,
          });
          assert.equal(stepRes.error, undefined);
          assert.equal(stepRes.status, 0);
        }
      },
      { baseDir: childTmpRoot }
    );
    assert.equal(countLeftoverIsoDirs(), 0);

    // Inject export / expansion / forbidden VITE_API_URL into synthetic buildCwd -> actual buildDashboardDeployPlan MUST fail closed
    fs.writeFileSync(path.join(syntheticDashDir, '.env.production'), 'VITE_API_URL=https://api.example.org\n', 'utf8');
    assert.equal(
      buildDashboardDeployPlan({
        env: makeChildEnv({ WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-dev-core-dashboard' }) as NodeJS.ProcessEnv,
        repoRoot: syntheticRepo,
      }).ok,
      false,
      'buildDashboardDeployPlan must reject VITE_API_URL inside actual buildCwd'
    );
    fs.writeFileSync(path.join(syntheticDashDir, '.env.production'), 'export VITE_APP_VERSION=2.1.0-rc.1\n', 'utf8');
    assert.equal(
      buildDashboardDeployPlan({
        env: makeChildEnv({ WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-dev-core-dashboard' }) as NodeJS.ProcessEnv,
        repoRoot: syntheticRepo,
      }).ok,
      false,
      'buildDashboardDeployPlan must reject export syntax inside actual buildCwd'
    );
    fs.writeFileSync(path.join(syntheticDashDir, '.env.production'), 'VITE_APP_VERSION=${CLOUDFLARE_API_TOKEN}\n', 'utf8');
    assert.equal(
      buildDashboardDeployPlan({
        env: makeChildEnv({ WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-dev-core-dashboard' }) as NodeJS.ProcessEnv,
        repoRoot: syntheticRepo,
      }).ok,
      false,
      'buildDashboardDeployPlan must reject expansion syntax inside actual buildCwd'
    );

    // 4b. Real workspace repoRoot plan check (inspected dir === real apps/dashboard):
    //     - Clean workspace (CI): plan succeeds AND runs real tsc -b + vite build in plan.buildCwd
    //     - Workstation with untracked credential .env in apps/dashboard: plan fails closed AND real workspace tsc -b still verified
    const realDashDir = path.join(process.cwd(), 'apps/dashboard');
    const realDotenvCheck = inspectDashboardBuildDotenvFiles({ dashboardDir: realDashDir });
    const realDashPlan = buildDashboardDeployPlan({
      env: makeChildEnv({ WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-dev-core-dashboard' }) as NodeJS.ProcessEnv,
      extraArgs: ['--commit-dirty=false'],
      repoRoot: process.cwd(),
    });
    if (realDotenvCheck.ok) {
      assert.equal(realDashPlan.ok, true, `Expected real dashboard plan to succeed: ${(realDashPlan as { error?: string }).error ?? ''}`);
      assert.equal(realDashPlan.buildCwd, realDashDir);
      withIsolatedTempDir(
        (isolatedDir: string) => {
          const buildEnvRes = buildIsolatedChildEnv({
            env: makeChildEnv({ CLOUDFLARE_API_TOKEN: 'must-never-reach-build' }) as NodeJS.ProcessEnv,
            mode: 'dashboard-build',
            isolatedDir,
          });
          assert.equal(buildEnvRes.ok, true);
          for (const step of realDashPlan.buildSteps) {
            const stepRes = spawnSync(step.command, step.args, {
              cwd: realDashPlan.buildCwd,
              encoding: 'utf8',
              shell: false,
              env: buildEnvRes.env,
            });
            assert.equal(stepRes.error, undefined);
            assert.doesNotMatch(`${stepRes.stdout}\n${stepRes.stderr}`, /EINVAL/i);
            assert.equal(stepRes.status, 0);
          }
        },
        { baseDir: childTmpRoot }
      );
    } else {
      assert.equal(
        realDashPlan.ok,
        false,
        'Real buildDashboardDeployPlan must fail closed when untracked local apps/dashboard dotenv violates DG-06'
      );
      const realTools = resolveDashboardBuildInvocations({ repoRoot: process.cwd() });
      assert.equal(realTools.ok, true);
      withIsolatedTempDir(
        (isolatedDir: string) => {
          const buildEnvRes = buildIsolatedChildEnv({
            env: makeChildEnv({ CLOUDFLARE_API_TOKEN: 'must-never-reach-build' }) as NodeJS.ProcessEnv,
            mode: 'dashboard-build',
            isolatedDir,
          });
          assert.equal(buildEnvRes.ok, true);
          const tscRes = spawnSync(realTools.steps[0].command, realTools.steps[0].args, {
            cwd: realDashDir,
            encoding: 'utf8',
            shell: false,
            env: buildEnvRes.env,
          });
          assert.equal(tscRes.error, undefined);
          assert.doesNotMatch(`${tscRes.stdout}\n${tscRes.stderr}`, /EINVAL/i);
          assert.equal(tscRes.status, 0);
        },
        { baseDir: childTmpRoot }
      );
    }
    assert.equal(countLeftoverIsoDirs(), 0, 'Isolated dir must be cleaned up after offline dashboard checks');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
