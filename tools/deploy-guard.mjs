import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FORBIDDEN_API_TARGETS = new Set([
  'webbios-api',
  'webbios-core-api-template',
]);

const FORBIDDEN_DASHBOARD_TARGETS = new Set([
  'webbios-dashboard-webbios-platform',
]);

const FORBIDDEN_API_ARG_FLAGS = new Set([
  '--name',
  '-n',
  '--config',
  '-c',
  '--env',
  '-e',
]);

const FORBIDDEN_DASHBOARD_ARG_FLAGS = new Set([
  '--project-name',
]);

function hasForbiddenOverrideArg(args, forbiddenFlags, forbiddenValues) {
  for (const raw of args) {
    const arg = String(raw || '').trim();
    const flagPart = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (forbiddenFlags.has(flagPart)) {
      return `CLI override flag "${flagPart}" is forbidden by deploy guard`;
    }
    for (const bad of forbiddenValues) {
      if (arg === bad || arg.endsWith(`=${bad}`)) {
        return `CLI argument referencing legacy target "${bad}" is forbidden`;
      }
    }
  }
  return null;
}

/**
 * Validate API deploy environment, explicit wrangler config content, and extra CLI args.
 * Fail-closed against legacy webbios-api, template config, placeholders, legacy crons, and CLI overrides.
 */
export function validateApiDeployGuard({
  env = process.env,
  extraArgs = [],
  repoRoot = process.cwd(),
} = {}) {
  const argErr = hasForbiddenOverrideArg(extraArgs, FORBIDDEN_API_ARG_FLAGS, FORBIDDEN_API_TARGETS);
  if (argErr) {
    return { ok: false, error: argErr };
  }

  const workerName = String(env.WEBBIOS_API_WORKER_NAME || '').trim();
  if (!workerName) {
    return { ok: false, error: 'Missing required WEBBIOS_API_WORKER_NAME' };
  }
  if (FORBIDDEN_API_TARGETS.has(workerName.toLowerCase()) || workerName.includes('REPLACE_WITH_YOUR_')) {
    return { ok: false, error: `Forbidden API worker target: "${workerName}"` };
  }
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(workerName)) {
    return { ok: false, error: `Invalid API worker target format: "${workerName}"` };
  }

  const rawConfigPath = String(env.WEBBIOS_API_WRANGLER_CONFIG || '').trim();
  if (!rawConfigPath) {
    return {
      ok: false,
      error: 'Missing required WEBBIOS_API_WRANGLER_CONFIG (explicit instance wrangler config path is required)',
    };
  }

  const resolvedConfig = path.resolve(repoRoot, rawConfigPath);
  const templateConfig = path.resolve(repoRoot, 'apps/api/wrangler.toml');
  if (resolvedConfig.toLowerCase() === templateConfig.toLowerCase()) {
    return {
      ok: false,
      error: 'Deploying directly from template apps/api/wrangler.toml is forbidden',
    };
  }

  if (!fs.existsSync(resolvedConfig)) {
    return { ok: false, error: `Wrangler config file not found: ${rawConfigPath}` };
  }

  const content = fs.readFileSync(resolvedConfig, 'utf8');

  if (content.includes('REPLACE_WITH_YOUR_')) {
    return { ok: false, error: 'Wrangler config still contains REPLACE_WITH_YOUR_* placeholder values' };
  }

  // Extract effective top-level name = "..." from config
  const nameMatch = content.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
  const configWorkerName = nameMatch ? nameMatch[1].trim() : '';
  if (!configWorkerName) {
    return { ok: false, error: 'Wrangler config must declare an explicit non-empty worker name' };
  }
  if (FORBIDDEN_API_TARGETS.has(configWorkerName.toLowerCase())) {
    return { ok: false, error: `Wrangler config targets forbidden worker name: "${configWorkerName}"` };
  }
  if (configWorkerName !== workerName) {
    return {
      ok: false,
      error: `Target mismatch: WEBBIOS_API_WORKER_NAME ("${workerName}") !== config name ("${configWorkerName}")`,
    };
  }

  // Reject legacy cron triggers (uncommented [triggers] or crons = [...])
  const uncommentedLines = content
    .split(/\r?\n/)
    .map((l) => l.replace(/#.*$/, '').trim())
    .filter(Boolean);
  for (const line of uncommentedLines) {
    if (/^\[triggers\]$/i.test(line) || /^crons\s*=/i.test(line) || line.includes('* * * * *')) {
      return { ok: false, error: 'Wrangler config contains legacy cron trigger (blocked by anti-recreation guard)' };
    }
  }

  return {
    ok: true,
    workerName,
    configPath: resolvedConfig,
  };
}

/**
 * Validate Dashboard Pages deploy environment and extra CLI args.
 * Fail-closed against hardcoded legacy Pages project, placeholders, and CLI overrides.
 */
export function validateDashboardDeployGuard({
  env = process.env,
  extraArgs = [],
} = {}) {
  const argErr = hasForbiddenOverrideArg(
    extraArgs,
    FORBIDDEN_DASHBOARD_ARG_FLAGS,
    FORBIDDEN_DASHBOARD_TARGETS
  );
  if (argErr) {
    return { ok: false, error: argErr };
  }

  const projectName = String(env.WEBBIOS_DASHBOARD_PAGES_PROJECT || '').trim();
  if (!projectName) {
    return { ok: false, error: 'Missing required WEBBIOS_DASHBOARD_PAGES_PROJECT' };
  }
  if (
    FORBIDDEN_DASHBOARD_TARGETS.has(projectName.toLowerCase()) ||
    projectName.includes('REPLACE_WITH_YOUR_')
  ) {
    return { ok: false, error: `Forbidden Dashboard Pages target: "${projectName}"` };
  }
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(projectName)) {
    return { ok: false, error: `Invalid Dashboard Pages project name: "${projectName}"` };
  }

  return { ok: true, projectName };
}

function runCli() {
  const [, , mode, ...extraArgs] = process.argv;
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');
  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';

  if (mode === 'api') {
    const check = validateApiDeployGuard({ env: process.env, extraArgs, repoRoot });
    if (!check.ok) {
      console.error(`[deploy-guard] BLOCKED: ${check.error}`);
      process.exit(1);
    }
    const res = spawnSync(
      npxCmd,
      ['wrangler', 'deploy', '--minify', '--config', check.configPath, '--name', check.workerName, ...extraArgs],
      { stdio: 'inherit', cwd: path.join(repoRoot, 'apps/api') }
    );
    process.exit(res.status ?? 1);
  }

  if (mode === 'dashboard') {
    const check = validateDashboardDeployGuard({ env: process.env, extraArgs });
    if (!check.ok) {
      console.error(`[deploy-guard] BLOCKED: ${check.error}`);
      process.exit(1);
    }
    const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
    const buildRes = spawnSync(pnpmCmd, ['--filter', '@webbios/dashboard', 'build'], {
      stdio: 'inherit',
      cwd: repoRoot,
    });
    if (buildRes.status !== 0) {
      process.exit(buildRes.status ?? 1);
    }
    const deployRes = spawnSync(
      npxCmd,
      ['wrangler', 'pages', 'deploy', 'apps/dashboard/dist', '--project-name', check.projectName, '--branch', 'main', ...extraArgs],
      { stdio: 'inherit', cwd: repoRoot }
    );
    process.exit(deployRes.status ?? 1);
  }

  console.error('[deploy-guard] BLOCKED: usage: node tools/deploy-guard.mjs <api|dashboard>');
  process.exit(1);
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  runCli();
}
