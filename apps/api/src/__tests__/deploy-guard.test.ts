import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { spawnSync } from 'node:child_process';

import {
  assertSafeNonShellInvocation,
  buildDashboardInvocationPlan,
  buildSanitizedChildEnv,
  inspectWranglerConfigContent,
  resolvePnpmInvocation,
  resolveWranglerInvocation,
  validateApiDeployGuard,
  validateDashboardDeployGuard,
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

test('deploy-guard Node 24 Windows safety: enforces trusted package boundaries, realpath containment, and rejects spoofed basename/symlink escapes', () => {
  const guardSource = fs.readFileSync(path.resolve(process.cwd(), 'tools/deploy-guard.mjs'), 'utf8');
  assert.doesNotMatch(guardSource, /\bnpx\.cmd\b/);
  assert.doesNotMatch(guardSource, /\bpnpm\.cmd\b/);
  assert.doesNotMatch(guardSource, /shell:\s*true/);

  // 1. assertSafeNonShellInvocation blocks shell wrappers, shell:true, and Windows .cmd/.bat
  assert.equal(assertSafeNonShellInvocation('npx.cmd', { shell: false }, 'win32').ok, false);
  assert.equal(assertSafeNonShellInvocation('pnpm.cmd', { shell: false }, 'win32').ok, false);
  assert.equal(assertSafeNonShellInvocation('script.bat', { shell: false }, 'win32').ok, false);
  assert.equal(assertSafeNonShellInvocation('cmd.exe', { shell: false }, 'win32').ok, false);
  assert.equal(assertSafeNonShellInvocation('powershell.exe', { shell: false }, 'win32').ok, false);
  assert.equal(assertSafeNonShellInvocation(process.execPath, { shell: true }, 'win32').ok, false);
  assert.equal(assertSafeNonShellInvocation(process.execPath, { shell: false }, 'win32').ok, true);
  assert.equal(assertSafeNonShellInvocation('/usr/local/bin/pnpm', { shell: false }, 'linux').ok, true);

  // 2. Real workspace wrangler resolution (compatible with pnpm virtual-store symlinks)
  const wWin = resolveWranglerInvocation({
    repoRoot: process.cwd(),
    args: ['deploy', '--dry-run'],
    platform: 'win32',
  });
  assert.equal(wWin.ok, true, `Expected wrangler resolution to succeed: ${wWin.error ?? ''}`);
  assert.equal(wWin.command, process.execPath);
  assert.equal(wWin.options.shell, false);
  assert.match(wWin.args[0], /wrangler\.js$/i);
  assert.deepEqual(wWin.args.slice(1), ['deploy', '--dry-run']);

  // Fail closed when wrangler package is missing or attempts lexical traversal
  assert.equal(
    resolveWranglerInvocation({
      repoRoot: process.cwd(),
      args: ['deploy'],
      platform: 'win32',
      existsSync: () => false,
    }).ok,
    false
  );
  assert.equal(
    resolveWranglerInvocation({
      repoRoot: process.cwd(),
      args: ['deploy'],
      platform: 'win32',
      existsSync: () => true,
      realpathSync: (p: string) => p,
      statSync: () => ({ isFile: () => true } as any),
      readFileSync: () => JSON.stringify({ name: 'wrangler', bin: { wrangler: '../../evil.js' } }),
    }).ok,
    false
  );

  // 3. Real filesystem trust-boundary & symlink escape tests (Wrangler + pnpm)
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-trust-boundary-'));
  try {
    const fakeRepo = path.join(tmpBase, 'repo');
    const outsideDir = path.join(tmpBase, 'outside');
    fs.mkdirSync(path.join(fakeRepo, 'apps', 'api', 'node_modules'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'node_modules', '.pnpm', 'wrangler@3.0.0', 'node_modules', 'wrangler', 'bin'), {
      recursive: true,
    });
    fs.mkdirSync(path.join(outsideDir, 'fake-wrangler', 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeRepo, 'node_modules', '.pnpm', 'wrangler@3.0.0', 'node_modules', 'wrangler', 'package.json'),
      JSON.stringify({ name: 'wrangler', bin: { wrangler: './bin/wrangler.js' } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(fakeRepo, 'node_modules', '.pnpm', 'wrangler@3.0.0', 'node_modules', 'wrangler', 'bin', 'wrangler.js'),
      '// valid workspace wrangler',
      'utf8'
    );
    fs.writeFileSync(
      path.join(outsideDir, 'fake-wrangler', 'package.json'),
      JSON.stringify({ name: 'wrangler', bin: { wrangler: './bin/wrangler.js' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(outsideDir, 'fake-wrangler', 'bin', 'wrangler.js'), '// evil outside', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'evil.js'), '// escaped bin target', 'utf8');

    // 3a. Valid pnpm symlink/junction inside repo node_modules/.pnpm -> ALLOWED
    const validLink = path.join(fakeRepo, 'apps', 'api', 'node_modules', 'wrangler');
    const pnpmTarget = path.join(fakeRepo, 'node_modules', '.pnpm', 'wrangler@3.0.0', 'node_modules', 'wrangler');
    fs.symlinkSync(pnpmTarget, validLink, process.platform === 'win32' ? 'junction' : 'dir');
    const resValidLink = resolveWranglerInvocation({ repoRoot: fakeRepo, args: ['--version'] });
    assert.equal(resValidLink.ok, true, `Valid pnpm symlink must pass: ${resValidLink.error ?? ''}`);
    assert.equal(resValidLink.options.shell, false);

    // 3b. Symlink escape of wrangler bin outside realPkgDir (simulated via realpathSync) -> BLOCKED
    const resBinEscape = resolveWranglerInvocation({
      repoRoot: fakeRepo,
      args: ['--version'],
      realpathSync: (p: string) => {
        if (String(p).endsWith('wrangler.js')) return path.join(outsideDir, 'evil.js');
        return fs.realpathSync(p);
      },
    });
    assert.equal(resBinEscape.ok, false, 'Symlink escape of wrangler bin outside package dir must fail closed');

    // 3c. Symlink/junction pointing wrangler package OUTSIDE repo node_modules -> BLOCKED
    // Even if a valid root node_modules/wrangler also exists, a tampered apps/api/node_modules/wrangler MUST fail closed!
    fs.mkdirSync(path.join(fakeRepo, 'node_modules', 'wrangler', 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(fakeRepo, 'node_modules', 'wrangler', 'package.json'),
      JSON.stringify({ name: 'wrangler', bin: { wrangler: 'bin/wrangler.js' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(fakeRepo, 'node_modules', 'wrangler', 'bin', 'wrangler.js'), '// root wrangler', 'utf8');
    fs.rmSync(validLink, { recursive: true, force: true });
    fs.symlinkSync(
      path.join(outsideDir, 'fake-wrangler'),
      validLink,
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const resPkgEscape = resolveWranglerInvocation({ repoRoot: fakeRepo, args: ['--version'] });
    assert.equal(resPkgEscape.ok, false, 'Wrangler package symlink escaping repo node_modules must fail closed without falling through');

    // 3d. Root symlink escape: apps/api/node_modules ITSELF redirected outside repoRoot anchor -> BLOCKED
    const rootEscapeRepo = path.join(tmpBase, 'root-escape-repo');
    const evilNm = path.join(outsideDir, 'evil-node-modules');
    fs.mkdirSync(path.join(rootEscapeRepo, 'apps', 'api'), { recursive: true });
    fs.mkdirSync(path.join(evilNm, 'wrangler', 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(evilNm, 'wrangler', 'package.json'),
      JSON.stringify({ name: 'wrangler', bin: { wrangler: 'bin/wrangler.js' } }),
      'utf8'
    );
    fs.writeFileSync(path.join(evilNm, 'wrangler', 'bin', 'wrangler.js'), '// evil root escape wrangler', 'utf8');
    fs.symlinkSync(
      evilNm,
      path.join(rootEscapeRepo, 'apps', 'api', 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const resRootEscape = resolveWranglerInvocation({ repoRoot: rootEscapeRepo, args: ['--version'] });
    assert.equal(resRootEscape.ok, false, 'Wrangler root node_modules symlink escaping repoRoot anchor must fail closed');

    // 4. pnpm anchored trust-boundary negative tests (independent of arbitrary PATH & npm_execpath)
    const fakeNodeDir = path.join(tmpBase, 'fake-node');
    fs.mkdirSync(fakeNodeDir, { recursive: true });
    const fakeNodeExe = path.join(fakeNodeDir, 'node.exe');
    fs.writeFileSync(fakeNodeExe, '// stub node exe', 'utf8');

    const emptyHome = path.join(tmpBase, 'empty-home');
    fs.mkdirSync(emptyHome, { recursive: true });

    // Attacker-injected PATH containing BOTH canonical node_modules/pnpm AND native pnpm.exe
    const attackerPathDir = path.join(tmpBase, 'attacker-path');
    const attackerPnpmPkg = path.join(attackerPathDir, 'node_modules', 'pnpm');
    fs.mkdirSync(path.join(attackerPnpmPkg, 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(attackerPnpmPkg, 'package.json'),
      JSON.stringify({ name: 'pnpm', bin: { pnpm: 'bin/pnpm.cjs' } }),
      'utf8'
    );
    const attackerPnpmCjs = path.join(attackerPnpmPkg, 'bin', 'pnpm.cjs');
    fs.writeFileSync(attackerPnpmCjs, '// forged pnpm package inside injected PATH', 'utf8');
    const attackerNativeExe = path.join(attackerPathDir, 'pnpm.exe');
    fs.writeFileSync(attackerNativeExe, 'MZ-forged', 'utf8');

    // 4a. Forged pnpm package + native pnpm.exe in injected PATH canonical node_modules -> IGNORED / FAIL CLOSED
    const pInjectedPathOnly = resolvePnpmInvocation({
      env: { PATH: attackerPathDir },
      repoRoot: fakeRepo,
      execPath: fakeNodeExe,
      homeDir: emptyHome,
      args: ['--version'],
      platform: 'win32',
    });
    assert.equal(
      pInjectedPathOnly.ok,
      false,
      'Forged pnpm package or pnpm.exe in injected PATH must never be trusted or executed'
    );

    // 4b. Spoofed npm_execpath pointing to forged package in injected PATH canonical node_modules -> FAIL CLOSED
    const pInjectedPathWithHint = resolvePnpmInvocation({
      env: { PATH: attackerPathDir, npm_execpath: attackerPnpmCjs },
      repoRoot: fakeRepo,
      execPath: fakeNodeExe,
      homeDir: emptyHome,
      args: ['--version'],
      platform: 'win32',
    });
    assert.equal(pInjectedPathWithHint.ok, false, 'Spoofed npm_execpath inside injected PATH must fail closed');

    // 4c. Legitimate anchored Windows user global npm prefix under homeDir -> ALLOWED, while ignoring injected PATH
    const validHome = path.join(tmpBase, 'valid-home');
    const anchoredPnpmPkg = path.join(validHome, 'AppData', 'Roaming', 'npm', 'node_modules', 'pnpm');
    fs.mkdirSync(path.join(anchoredPnpmPkg, 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(anchoredPnpmPkg, 'package.json'),
      JSON.stringify({ name: 'pnpm', bin: { pnpm: 'bin/pnpm.mjs' } }),
      'utf8'
    );
    const anchoredPnpmMjs = path.join(anchoredPnpmPkg, 'bin', 'pnpm.mjs');
    fs.writeFileSync(anchoredPnpmMjs, '// legitimate anchored pnpm', 'utf8');

    // Even with attackerPathDir prepended to PATH, resolution picks ONLY the anchored installation
    const pAnchoredIgnoresPath = resolvePnpmInvocation({
      env: { PATH: attackerPathDir },
      repoRoot: fakeRepo,
      execPath: fakeNodeExe,
      homeDir: validHome,
      args: ['--filter', '@webbios/dashboard', 'build'],
      platform: 'win32',
    });
    assert.equal(pAnchoredIgnoresPath.ok, true);
    assert.equal(pAnchoredIgnoresPath.command, fakeNodeExe);
    assert.equal(pAnchoredIgnoresPath.options.shell, false);
    assert.equal(pAnchoredIgnoresPath.args[0], fs.realpathSync(anchoredPnpmMjs));

    // Legitimate matching npm_execpath passes; spoofed/mismatched npm_execpath (even with valid anchor) FAILS CLOSED
    const pValidHint = resolvePnpmInvocation({
      env: { npm_execpath: anchoredPnpmMjs, PATH: attackerPathDir },
      repoRoot: fakeRepo,
      execPath: fakeNodeExe,
      homeDir: validHome,
      args: ['--version'],
      platform: 'win32',
    });
    assert.equal(pValidHint.ok, true);
    assert.equal(pValidHint.args[0], fs.realpathSync(anchoredPnpmMjs));

    const pSpoofHintWithValidAnchor = resolvePnpmInvocation({
      env: { npm_execpath: attackerPnpmCjs, PATH: attackerPathDir },
      repoRoot: fakeRepo,
      execPath: fakeNodeExe,
      homeDir: validHome,
      args: ['--version'],
      platform: 'win32',
    });
    assert.equal(
      pSpoofHintWithValidAnchor.ok,
      false,
      'Spoofed npm_execpath must fail closed even when a valid anchored pnpm exists'
    );

    const fakeCmd = path.join(validHome, 'AppData', 'Roaming', 'npm', 'pnpm.cmd');
    fs.writeFileSync(fakeCmd, '@echo off', 'utf8');
    const pCmdRejected = resolvePnpmInvocation({
      env: { npm_execpath: fakeCmd },
      repoRoot: fakeRepo,
      execPath: fakeNodeExe,
      homeDir: validHome,
      args: ['--version'],
      platform: 'win32',
    });
    assert.equal(pCmdRejected.ok, false, 'Windows .cmd in npm_execpath must fail closed');

    // 4d. pnpm root symlink escape: anchored npm/node_modules ITSELF redirected outside homeDir -> FAIL CLOSED
    const escapedPnpmHome = path.join(tmpBase, 'escaped-pnpm-home');
    fs.mkdirSync(path.join(escapedPnpmHome, 'AppData', 'Roaming', 'npm'), { recursive: true });
    fs.symlinkSync(
      path.join(attackerPathDir, 'node_modules'),
      path.join(escapedPnpmHome, 'AppData', 'Roaming', 'npm', 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const pRootEscape = resolvePnpmInvocation({
      env: {},
      repoRoot: fakeRepo,
      execPath: fakeNodeExe,
      homeDir: escapedPnpmHome,
      args: ['--version'],
      platform: 'win32',
    });
    assert.equal(pRootEscape.ok, false, 'pnpm node_modules root symlink escaping homeDir anchor must fail closed');

    // 4e. Symlink escape of anchored pnpm bin outside package dir -> FAIL CLOSED
    const pBinEscape = resolvePnpmInvocation({
      env: {},
      repoRoot: fakeRepo,
      execPath: fakeNodeExe,
      homeDir: validHome,
      args: ['--version'],
      platform: 'win32',
      realpathSync: (p: string) => {
        if (String(p).endsWith('pnpm.mjs')) return path.join(outsideDir, 'evil.js');
        return fs.realpathSync(p);
      },
    });
    assert.equal(pBinEscape.ok, false, 'pnpm bin realpath escape outside package dir must fail closed');

    // 4f. Windows native standalone fallback under anchored homeDir/AppData/Local/pnpm:
    //     valid anchored pnpm.exe allowed; symlink escape & root escape FAIL CLOSED
    const nativeHome = path.join(tmpBase, 'native-home');
    const nativePnpmDir = path.join(nativeHome, 'AppData', 'Local', 'pnpm');
    fs.mkdirSync(nativePnpmDir, { recursive: true });
    const nativePnpmExe = path.join(nativePnpmDir, 'pnpm.exe');
    fs.writeFileSync(nativePnpmExe, 'MZ-valid-anchored', 'utf8');

    const pNativeValid = resolvePnpmInvocation({
      env: { PATH: attackerPathDir },
      repoRoot: fakeRepo,
      execPath: fakeNodeExe,
      homeDir: nativeHome,
      args: ['--version'],
      platform: 'win32',
    });
    assert.equal(pNativeValid.ok, true);
    assert.equal(pNativeValid.command, fs.realpathSync(nativePnpmExe));
    assert.equal(pNativeValid.options.shell, false);

    const pNativeExeEscape = resolvePnpmInvocation({
      env: {},
      repoRoot: fakeRepo,
      execPath: fakeNodeExe,
      homeDir: nativeHome,
      args: ['--version'],
      platform: 'win32',
      realpathSync: (p: string) => {
        if (String(p).endsWith('pnpm.exe')) return attackerNativeExe;
        return fs.realpathSync(p);
      },
    });
    assert.equal(pNativeExeEscape.ok, false, 'Native pnpm.exe symlink escaping anchor must fail closed');

    const escapedNativeHome = path.join(tmpBase, 'escaped-native-home');
    fs.mkdirSync(path.join(escapedNativeHome, 'AppData', 'Local'), { recursive: true });
    fs.symlinkSync(
      attackerPathDir,
      path.join(escapedNativeHome, 'AppData', 'Local', 'pnpm'),
      process.platform === 'win32' ? 'junction' : 'dir'
    );
    const pNativeRootEscape = resolvePnpmInvocation({
      env: {},
      repoRoot: fakeRepo,
      execPath: fakeNodeExe,
      homeDir: escapedNativeHome,
      args: ['--version'],
      platform: 'win32',
    });
    assert.equal(pNativeRootEscape.ok, false, 'Native pnpm anchor directory symlink escape must fail closed');

    // 4g. POSIX anchored native lookup: ignores injected PATH, blocks symlink escape & non-executable file, allows valid anchored executable
    const pLinuxInjectedPath = resolvePnpmInvocation({
      env: { PATH: '/tmp/evil-bin' },
      repoRoot: '/workspace/webbios',
      homeDir: '/home/dev',
      args: ['--version'],
      platform: 'linux',
      execPath: '/usr/bin/node',
      existsSync: (p: string) => p === '/tmp/evil-bin/pnpm',
      lstatSync: () => ({ isSymbolicLink: () => false }),
      realpathSync: (p: string) => p,
      statSync: () => ({ isFile: () => true, mode: 0o755 }),
    });
    assert.equal(pLinuxInjectedPath.ok, false, 'POSIX injected PATH native pnpm must be ignored and fail closed');

    const pLinuxEscape = resolvePnpmInvocation({
      env: {},
      repoRoot: '/workspace/webbios',
      homeDir: '/home/dev',
      args: ['--version'],
      platform: 'linux',
      execPath: '/usr/bin/node',
      existsSync: (p: string) => p === '/usr/local/bin/pnpm',
      lstatSync: () => ({ isSymbolicLink: () => false }),
      realpathSync: (p: string) => (p === '/usr/local/bin/pnpm' ? '/tmp/evil/pnpm' : p),
      statSync: () => ({ isFile: () => true, mode: 0o755 }),
    });
    assert.equal(pLinuxEscape.ok, false, 'POSIX anchored pnpm escaping /usr/local anchor must fail closed');

    const pLinuxNonExec = resolvePnpmInvocation({
      env: {},
      repoRoot: '/workspace/webbios',
      homeDir: '/home/dev',
      args: ['--version'],
      platform: 'linux',
      execPath: '/usr/bin/node',
      existsSync: (p: string) => p === '/usr/local/bin/pnpm',
      lstatSync: () => ({ isSymbolicLink: () => false }),
      realpathSync: (p: string) => (p === '/usr/local/bin/pnpm' ? '/usr/local/lib/node_modules/pnpm/bin/pnpm.cjs' : p),
      statSync: () => ({ isFile: () => true, mode: 0o644 }),
    });
    assert.equal(pLinuxNonExec.ok, false, 'POSIX non-executable plain file at native fallback must fail closed');

    const pLinuxValid = resolvePnpmInvocation({
      env: { PATH: '/tmp/evil-bin' },
      repoRoot: '/workspace/webbios',
      homeDir: '/home/dev',
      args: ['--version'],
      platform: 'linux',
      execPath: '/usr/bin/node',
      existsSync: (p: string) => p === '/usr/local/bin/pnpm',
      lstatSync: () => ({ isSymbolicLink: () => false }),
      realpathSync: (p: string) => (p === '/usr/local/bin/pnpm' ? '/usr/local/lib/node_modules/pnpm/bin/pnpm.cjs' : p),
      statSync: (p: string) => ({ isFile: () => p === '/usr/local/lib/node_modules/pnpm/bin/pnpm.cjs', mode: 0o755 }),
    });
    assert.equal(pLinuxValid.ok, true, `POSIX anchored lookup should succeed: ${(pLinuxValid as { error?: string }).error ?? ''}`);
    assert.equal(pLinuxValid.command, '/usr/local/lib/node_modules/pnpm/bin/pnpm.cjs');
    assert.equal(pLinuxValid.options.shell, false);

    // 4h. Sanitized & pinned child env tests: strips injected PATH/npm_execpath/secrets & blocks OAuth fallback
    const dummyToken = 'dummy-scoped-token-value-for-test';
    const dummyAccId = '0'.repeat(32);
    const isoDir = path.join(tmpBase, 'iso-xdg');
    fs.mkdirSync(isoDir, { recursive: true });

    const buildEnvCheck = buildSanitizedChildEnv({
      env: {
        PATH: attackerPathDir,
        npm_execpath: attackerPnpmCjs,
        NODE_OPTIONS: '--require /tmp/evil.js',
        CLOUDFLARE_API_TOKEN: dummyToken,
        WEBBIOS_CLOUDFLARE_API_TOKEN: dummyToken,
        CLOUDFLARE_ACCOUNT_ID: dummyAccId,
        VITE_API_URL: 'https://api.dev.webbios.dev',
        VITE_SECRET_KEY: 'must-strip',
        SYSTEMROOT: process.env.SystemRoot || '',
      },
      mode: 'dashboard-build',
      execPath: fakeNodeExe,
      platform: 'win32',
    });
    assert.equal(buildEnvCheck.ok, true);
    assert.equal(buildEnvCheck.env.PATH.includes(attackerPathDir), false, 'Pinned PATH must exclude untrusted caller PATH');
    assert.equal(buildEnvCheck.env.PATH.includes(fs.realpathSync(fakeNodeDir)), true);
    assert.equal(buildEnvCheck.env.npm_execpath, undefined);
    assert.equal(buildEnvCheck.env.NODE_OPTIONS, undefined);
    assert.equal(buildEnvCheck.env.CLOUDFLARE_API_TOKEN, undefined);
    assert.equal(buildEnvCheck.env.WEBBIOS_CLOUDFLARE_API_TOKEN, undefined);
    assert.equal(buildEnvCheck.env.CLOUDFLARE_ACCOUNT_ID, undefined);
    assert.equal(buildEnvCheck.env.VITE_SECRET_KEY, undefined);
    assert.equal(buildEnvCheck.env.VITE_API_URL, 'https://api.dev.webbios.dev');

    // Live wrangler-deploy fails closed when scoped token or explicit 32-hex account ID or isolated XDG is missing (no OAuth fallback)
    const missingToken = buildSanitizedChildEnv({
      env: { CLOUDFLARE_ACCOUNT_ID: dummyAccId },
      mode: 'wrangler-deploy',
      isDryRun: false,
      execPath: fakeNodeExe,
      platform: 'win32',
      isolatedConfigDir: isoDir,
    });
    assert.equal(missingToken.ok, false);
    assert.match(missingToken.error, /OAuth fallback is disabled/i);

    const missingAcc = buildSanitizedChildEnv({
      env: { WEBBIOS_CLOUDFLARE_API_TOKEN: dummyToken },
      mode: 'wrangler-deploy',
      isDryRun: false,
      execPath: fakeNodeExe,
      platform: 'win32',
      isolatedConfigDir: isoDir,
    });
    assert.equal(missingAcc.ok, false);
    assert.equal(missingAcc.error.includes(dummyToken), false, 'Error message must never output token');

    const validDeployEnv = buildSanitizedChildEnv({
      env: {
        PATH: attackerPathDir,
        WEBBIOS_CLOUDFLARE_API_TOKEN: dummyToken,
        CLOUDFLARE_ACCOUNT_ID: dummyAccId,
      },
      mode: 'wrangler-deploy',
      isDryRun: false,
      execPath: fakeNodeExe,
      platform: 'win32',
      isolatedConfigDir: isoDir,
    });
    assert.equal(validDeployEnv.ok, true);
    assert.equal(validDeployEnv.env.CLOUDFLARE_API_TOKEN, dummyToken);
    assert.equal(validDeployEnv.env.WEBBIOS_CLOUDFLARE_API_TOKEN, undefined);
    assert.equal(validDeployEnv.env.CLOUDFLARE_ACCOUNT_ID, dummyAccId);
    assert.equal(validDeployEnv.env.XDG_CONFIG_HOME, isoDir);
    assert.equal(validDeployEnv.env.WRANGLER_HOME, isoDir);
    assert.equal(validDeployEnv.env.PATH.includes(attackerPathDir), false);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('deploy-guard dashboard offline build invocation & CLI negative tests: safe non-shell pnpm build without Pages deploy', () => {
  const guardScript = path.resolve(process.cwd(), 'tools/deploy-guard.mjs');
  const makeChildEnv = (overrides: Record<string, string>) => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      CLOUDFLARE_API_TOKEN: '',
      WEBBIOS_CLOUDFLARE_API_TOKEN: '',
      CLOUDFLARE_ACCOUNT_ID: '',
      WRANGLER_SEND_METRICS: 'false',
      ...overrides,
    };
    delete env.NODE_TEST_CONTEXT;
    return env;
  };

  // 1. Forbidden legacy dashboard target fails closed before build/deploy
  const blockedDash = spawnSync(process.execPath, [guardScript, 'dashboard'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    shell: false,
    env: makeChildEnv({ WEBBIOS_DASHBOARD_PAGES_PROJECT: 'webbios-dashboard-webbios-platform' }),
  });
  assert.equal(blockedDash.error, undefined);
  assert.equal(blockedDash.status, 1);
  assert.match(blockedDash.stderr, /\[deploy-guard\] BLOCKED:/);

  // 2. Unallowlisted dashboard CLI flag fails closed before build/deploy
  const badDashFlag = spawnSync(process.execPath, [guardScript, 'dashboard', '--branch=production'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    shell: false,
    env: makeChildEnv({ WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-dev-core-dashboard' }),
  });
  assert.equal(badDashFlag.error, undefined);
  assert.equal(badDashFlag.status, 1);
  assert.match(badDashFlag.stderr, /\[deploy-guard\] BLOCKED:/);

  // 3. Valid dashboard target without scoped Cloudflare credentials fails closed (no OAuth fallback, no build/deploy)
  const noCredDash = spawnSync(process.execPath, [guardScript, 'dashboard'], {
    cwd: process.cwd(),
    encoding: 'utf8',
    shell: false,
    env: makeChildEnv({ WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-dev-core-dashboard' }),
  });
  assert.equal(noCredDash.error, undefined);
  assert.equal(noCredDash.status, 1);
  assert.match(noCredDash.stderr, /\[deploy-guard\] BLOCKED:.*OAuth fallback is disabled/i);

  // 4. Valid dashboard invocation plan resolves anchored pnpm build, sanitized buildEnv, and wrangler pages deploy safely
  const plan = buildDashboardInvocationPlan({
    env: makeChildEnv({ WEBBIOS_DASHBOARD_PAGES_PROJECT: 'wb-dev-core-dashboard' }) as NodeJS.ProcessEnv,
    extraArgs: ['--commit-dirty=false'],
    repoRoot: process.cwd(),
  });
  assert.equal(plan.ok, true, `Expected dashboard plan to succeed: ${(plan as { error?: string }).error ?? ''}`);
  assert.equal(plan.buildInvocation.options.shell, false);
  assert.equal(plan.buildEnv.CLOUDFLARE_API_TOKEN, undefined);
  assert.equal(plan.buildEnv.npm_execpath, undefined);
  assert.equal(plan.deployInvocation.options.shell, false);
  assert.equal(plan.deployInvocation.command, process.execPath);
  assert.match(plan.deployInvocation.args[0], /wrangler\.js$/i);
  assert.deepEqual(plan.deployInvocation.args.slice(1), [
    'pages',
    'deploy',
    'apps/dashboard/dist',
    '--project-name',
    'wb-dev-core-dashboard',
    '--branch',
    'main',
    '--commit-dirty=false',
  ]);

  // 5. Execute the resolved dashboard build invocation OFFLINE with the sanitized pinned buildEnv (zero Pages deploy!)
  const offlineBuildRes = spawnSync(plan.buildInvocation.command, plan.buildInvocation.args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    shell: false,
    env: plan.buildEnv,
  });
  assert.equal(offlineBuildRes.error, undefined);
  assert.doesNotMatch(`${offlineBuildRes.stdout}\n${offlineBuildRes.stderr}`, /EINVAL/i);
  assert.equal(
    offlineBuildRes.status,
    0,
    `Expected offline dashboard build via resolved pnpm to exit 0, got ${offlineBuildRes.status}:\nSTDERR:\n${offlineBuildRes.stderr}`
  );
});

test('deploy-guard CLI subprocess execution: blocks forbidden targets, disables OAuth fallback, and runs offline --dry-run without EINVAL on Node 24', () => {
  const guardScript = path.resolve(process.cwd(), 'tools/deploy-guard.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-deploy-cli-'));
  const makeChildEnv = (overrides: Record<string, string>) => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      CLOUDFLARE_API_TOKEN: '',
      WEBBIOS_CLOUDFLARE_API_TOKEN: '',
      CLOUDFLARE_ACCOUNT_ID: '',
      WRANGLER_SEND_METRICS: 'false',
      ...overrides,
    };
    delete env.NODE_TEST_CONTEXT;
    return env;
  };
  try {
    // 1. Blocked legacy target fails closed before spawning wrangler
    const blockedRes = spawnSync(process.execPath, [guardScript, 'api', '--dry-run'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      shell: false,
      env: makeChildEnv({
        WEBBIOS_API_WORKER_NAME: 'webbios-api',
        WEBBIOS_API_WRANGLER_CONFIG: 'apps/api/wrangler.toml',
      }),
    });
    assert.equal(blockedRes.error, undefined);
    assert.equal(blockedRes.status, 1);
    assert.match(blockedRes.stderr, /\[deploy-guard\] BLOCKED:/);

    // 2. Blocked unallowlisted CLI override fails closed before spawning wrangler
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

    const badFlagRes = spawnSync(process.execPath, [guardScript, 'api', '--env=prod'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      shell: false,
      env: makeChildEnv({
        WEBBIOS_API_WORKER_NAME: 'wb-dev-dryrun-check',
        WEBBIOS_API_WRANGLER_CONFIG: validCfgPath,
      }),
    });
    assert.equal(badFlagRes.error, undefined);
    assert.equal(badFlagRes.status, 1);
    assert.match(badFlagRes.stderr, /\[deploy-guard\] BLOCKED:/);

    // 3. Non-dry-run API deploy without scoped token / account ID fails closed before spawning wrangler (zero OAuth fallback)
    const noCredApiRes = spawnSync(process.execPath, [guardScript, 'api'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      shell: false,
      env: makeChildEnv({
        WEBBIOS_API_WORKER_NAME: 'wb-dev-dryrun-check',
        WEBBIOS_API_WRANGLER_CONFIG: validCfgPath,
      }),
    });
    assert.equal(noCredApiRes.error, undefined);
    assert.equal(noCredApiRes.status, 1);
    assert.match(noCredApiRes.stderr, /\[deploy-guard\] BLOCKED:.*OAuth fallback is disabled/i);

    // 4. Valid isolated config with --dry-run executes Wrangler via node (shell:false) with sanitized pinned env, zero EINVAL & zero live calls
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
      `Expected offline --dry-run to exit 0, got ${dryRunRes.status}:\nSTDOUT:\n${dryRunRes.stdout}\nSTDERR:\n${dryRunRes.stderr}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
