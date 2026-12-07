import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  inspectWranglerConfigContent,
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
