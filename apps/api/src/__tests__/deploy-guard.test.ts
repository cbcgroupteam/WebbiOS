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
