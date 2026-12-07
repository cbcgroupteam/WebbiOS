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

// Strict CLI extra-argument allowlists (fail-closed: reject all unknown flags and overrides)
const ALLOWED_API_EXTRA_ARGS = new Set([
  '--dry-run',
]);

const ALLOWED_DASHBOARD_EXTRA_ARGS = new Set([
  '--commit-dirty=true',
  '--commit-dirty=false',
]);

function validateStrictExtraArgs(args, allowedArgs, forbiddenValues) {
  for (const raw of args) {
    const arg = String(raw ?? '').trim();
    if (!arg) {
      return 'Empty CLI argument is forbidden by deploy guard';
    }
    const lower = arg.toLowerCase();
    for (const bad of forbiddenValues) {
      if (lower === bad || lower.endsWith(`=${bad}`) || lower.includes(bad)) {
        return `CLI argument referencing forbidden target "${bad}" is blocked`;
      }
    }
    if (!allowedArgs.has(arg)) {
      return `CLI argument "${arg}" is not in the deploy guard strict allowlist`;
    }
  }
  return null;
}

/**
 * Strip TOML comments while respecting single-quoted, double-quoted,
 * and triple-quoted multiline strings.
 */
function stripTomlCommentsPreserveStrings(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  let quoteMode = null; // '"' | "'" | '"""' | "'''"

  while (i < n) {
    const ch = source[i];
    const tri = source.slice(i, i + 3);

    if (quoteMode === null) {
      if (tri === '"""' || tri === "'''") {
        quoteMode = tri;
        out += tri;
        i += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quoteMode = ch;
        out += ch;
        i += 1;
        continue;
      }
      if (ch === '#') {
        while (i < n && source[i] !== '\n') i += 1;
        continue;
      }
      out += ch;
      i += 1;
    } else if (quoteMode === '"""' || quoteMode === "'''") {
      if (quoteMode === '"""' && ch === '\\' && i + 1 < n) {
        out += source.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (tri === quoteMode) {
        quoteMode = null;
        out += tri;
        i += 3;
        continue;
      }
      out += ch;
      i += 1;
    } else {
      if (quoteMode === '"' && ch === '\\' && i + 1 < n) {
        out += source.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === quoteMode) {
        quoteMode = null;
      }
      out += ch;
      i += 1;
    }
  }
  return out;
}

function unquoteTomlKeySegment(seg) {
  const s = seg.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function splitTomlPath(rawPath) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < rawPath.length; i++) {
    const ch = rawPath[i];
    if (quote) {
      cur += ch;
      if (ch === quote && rawPath[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '.') {
      if (cur.trim()) parts.push(unquoteTomlKeySegment(cur));
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(unquoteTomlKeySegment(cur));
  return parts;
}

function extractTomlStringValue(rawValue) {
  const v = rawValue.trim();
  if (v.startsWith('"""') && v.endsWith('"""') && v.length >= 6) {
    return v.slice(3, -3).replace(/^\r?\n/, '').trim();
  }
  if (v.startsWith("'''") && v.endsWith("'''") && v.length >= 6) {
    return v.slice(3, -3).replace(/^\r?\n/, '').trim();
  }
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) {
    return v.slice(1, -1);
  }
  return null;
}

/**
 * Split comment-stripped TOML text into logical statements (balancing [], {}, and multiline strings).
 */
function splitTomlStatements(cleanSource) {
  const stmts = [];
  let cur = '';
  let bracketDepth = 0;
  let braceDepth = 0;
  let quoteMode = null;

  for (let i = 0; i < cleanSource.length; i++) {
    const ch = cleanSource[i];
    const tri = cleanSource.slice(i, i + 3);

    if (quoteMode === null) {
      if (tri === '"""' || tri === "'''") {
        quoteMode = tri;
        cur += tri;
        i += 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quoteMode = ch;
        cur += ch;
        continue;
      }
      if (ch === '[') bracketDepth += 1;
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (ch === '{') braceDepth += 1;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);

      if ((ch === '\n' || ch === '\r') && bracketDepth === 0 && braceDepth === 0) {
        if (cur.trim()) stmts.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    } else if (quoteMode === '"""' || quoteMode === "'''") {
      if (quoteMode === '"""' && ch === '\\' && i + 1 < cleanSource.length) {
        cur += cleanSource.slice(i, i + 2);
        i += 1;
        continue;
      }
      if (tri === quoteMode) {
        quoteMode = null;
        cur += tri;
        i += 2;
        continue;
      }
      cur += ch;
    } else {
      if (quoteMode === '"' && ch === '\\' && i + 1 < cleanSource.length) {
        cur += cleanSource.slice(i, i + 2);
        i += 1;
        continue;
      }
      if (ch === quoteMode) quoteMode = null;
      cur += ch;
    }
  }
  if (cur.trim()) stmts.push(cur.trim());
  return stmts;
}

/**
 * Inspect TOML or JSON/JSONC Wrangler config fail-closed for:
 * - top-level worker name & any env.<name>.name overrides
 * - any triggers / crons blocks (tables, dotted keys, inline tables, env triggers)
 * - any REPLACE_WITH_YOUR_* placeholders
 */
export function inspectWranglerConfigContent(content, filePath = 'wrangler.toml') {
  if (typeof content !== 'string' || !content.trim()) {
    return { ok: false, error: 'Wrangler config file is empty' };
  }

  if (content.includes('REPLACE_WITH_YOUR_')) {
    return { ok: false, error: 'Wrangler config still contains REPLACE_WITH_YOUR_* placeholder values' };
  }

  const lowerPath = String(filePath).toLowerCase();
  if (lowerPath.endsWith('.json') || lowerPath.endsWith('.jsonc')) {
    return inspectJsonWranglerConfig(content);
  }

  const clean = stripTomlCommentsPreserveStrings(content);
  const statements = splitTomlStatements(clean);

  let currentSection = [];
  let topLevelName = '';
  const allWorkerNames = [];
  let hasForbiddenTrigger = false;

  for (const stmt of statements) {
    // Table header: [table] or [[array_of_tables]]
    if (stmt.startsWith('[')) {
      const isArrayTable = stmt.startsWith('[[') && stmt.endsWith(']]');
      const isSingleTable = !isArrayTable && stmt.endsWith(']');
      if (!isArrayTable && !isSingleTable) {
        return { ok: false, error: `Malformed TOML table header: ${stmt}` };
      }
      const inner = isArrayTable ? stmt.slice(2, -2) : stmt.slice(1, -1);
      currentSection = splitTomlPath(inner).map((s) => s.toLowerCase());
      if (currentSection.includes('triggers')) {
        hasForbiddenTrigger = true;
      }
      continue;
    }

    // Key = Value statement (find first '=' outside quotes)
    let eqIdx = -1;
    let q = null;
    for (let i = 0; i < stmt.length; i++) {
      const ch = stmt[i];
      if (q) {
        if (ch === q && stmt[i - 1] !== '\\') q = null;
      } else if (ch === '"' || ch === "'") {
        q = ch;
      } else if (ch === '=') {
        eqIdx = i;
        break;
      }
    }
    if (eqIdx === -1) {
      return { ok: false, error: `Malformed TOML statement: ${stmt}` };
    }

    const keyParts = splitTomlPath(stmt.slice(0, eqIdx)).map((s) => s.toLowerCase());
    const fullPath = [...currentSection, ...keyParts];
    const rawValue = stmt.slice(eqIdx + 1).trim();

    if (
      fullPath.includes('triggers') ||
      fullPath.includes('crons') ||
      /(?:^|[{,\s])(?:["']?crons["']?\s*=)/.test(rawValue.toLowerCase()) ||
      rawValue.includes('* * * * *')
    ) {
      hasForbiddenTrigger = true;
    }

    // Capture top-level name and env.<envName>.name
    if (fullPath.length === 1 && fullPath[0] === 'name') {
      const val = extractTomlStringValue(rawValue);
      if (val === null) {
        return { ok: false, error: 'Top-level Wrangler name must be a valid TOML string' };
      }
      topLevelName = val.trim();
      allWorkerNames.push(topLevelName);
    } else if (fullPath.length === 3 && fullPath[0] === 'env' && fullPath[2] === 'name') {
      const val = extractTomlStringValue(rawValue);
      if (val !== null) {
        allWorkerNames.push(val.trim());
      }
    }
  }

  if (hasForbiddenTrigger) {
    return {
      ok: false,
      error: 'Wrangler config contains forbidden triggers/crons configuration (blocked by anti-recreation guard)',
    };
  }

  return { ok: true, topLevelName, allWorkerNames };
}

function inspectJsonWranglerConfig(content) {
  // Strip JSONC comments safely while respecting double-quoted strings
  let stripped = '';
  let inStr = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    const next = content[i + 1];
    if (inStr) {
      stripped += ch;
      if (ch === '\\' && i + 1 < content.length) {
        stripped += next;
        i += 1;
      } else if (ch === '"') {
        inStr = false;
      }
    } else if (ch === '"') {
      inStr = true;
      stripped += ch;
    } else if (ch === '/' && next === '/') {
      while (i < content.length && content[i] !== '\n') i += 1;
      stripped += '\n';
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < content.length && !(content[i] === '*' && content[i + 1] === '/')) i += 1;
      i += 1;
    } else {
      stripped += ch;
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    return { ok: false, error: 'Malformed JSON/JSONC Wrangler config' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Wrangler JSON config must be an object' };
  }

  const allWorkerNames = [];
  const topLevelName = typeof parsed.name === 'string' ? parsed.name.trim() : '';
  if (topLevelName) allWorkerNames.push(topLevelName);

  let hasForbiddenTrigger = false;
  function walk(node, keyName = '') {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      const kl = k.toLowerCase();
      if (kl === 'triggers' || kl === 'crons') {
        hasForbiddenTrigger = true;
      }
      if (keyName === 'env' && v && typeof v === 'object' && typeof v.name === 'string') {
        allWorkerNames.push(v.name.trim());
      }
      if (typeof v === 'string' && v.includes('* * * * *')) {
        hasForbiddenTrigger = true;
      }
      walk(v, kl);
    }
  }
  walk(parsed);

  if (hasForbiddenTrigger) {
    return {
      ok: false,
      error: 'Wrangler config contains forbidden triggers/crons configuration (blocked by anti-recreation guard)',
    };
  }

  return { ok: true, topLevelName, allWorkerNames };
}

/**
 * Validate API deploy environment, explicit wrangler config content, and extra CLI args.
 * Fail-closed against legacy webbios-api, template config, placeholders, triggers/crons, and CLI overrides.
 */
export function validateApiDeployGuard({
  env = process.env,
  extraArgs = [],
  repoRoot = process.cwd(),
} = {}) {
  const argErr = validateStrictExtraArgs(extraArgs, ALLOWED_API_EXTRA_ARGS, FORBIDDEN_API_TARGETS);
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
  const inspected = inspectWranglerConfigContent(content, resolvedConfig);
  if (!inspected.ok) {
    return { ok: false, error: inspected.error };
  }

  if (!inspected.topLevelName) {
    return { ok: false, error: 'Wrangler config must declare an explicit non-empty top-level worker name' };
  }

  for (const declaredName of inspected.allWorkerNames) {
    if (FORBIDDEN_API_TARGETS.has(declaredName.toLowerCase())) {
      return { ok: false, error: `Wrangler config targets forbidden worker name: "${declaredName}"` };
    }
  }

  if (inspected.topLevelName !== workerName) {
    return {
      ok: false,
      error: `Target mismatch: WEBBIOS_API_WORKER_NAME ("${workerName}") !== config name ("${inspected.topLevelName}")`,
    };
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
  const argErr = validateStrictExtraArgs(
    extraArgs,
    ALLOWED_DASHBOARD_EXTRA_ARGS,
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

const FORBIDDEN_SHELL_COMMANDS = new Set([
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'sh',
  'bash',
]);

/**
 * Defensive fail-closed check ensuring subprocess execution never enables shell interpolation
 * and never directly spawns Windows batch scripts (.cmd/.bat) that fail with EINVAL on Node 24+.
 */
export function assertSafeNonShellInvocation(command, options, platform = process.platform) {
  if (typeof command !== 'string' || !command.trim()) {
    return { ok: false, error: 'Subprocess command must be a non-empty string' };
  }
  if (!options || options.shell !== false) {
    return { ok: false, error: 'Subprocess invocation must explicitly set shell: false' };
  }
  const base = path.basename(command.trim()).toLowerCase();
  if (FORBIDDEN_SHELL_COMMANDS.has(base)) {
    return { ok: false, error: `Shell wrapper command "${base}" is forbidden by deploy guard` };
  }
  if (platform === 'win32' && (base.endsWith('.cmd') || base.endsWith('.bat'))) {
    return {
      ok: false,
      error: `Direct Windows batch invocation "${base}" is forbidden (causes EINVAL on Node 24+ and avoids shell wrappers)`,
    };
  }
  return { ok: true };
}

/**
 * Resolve workspace-installed Wrangler JS CLI entrypoint so it executes via `process.execPath`
 * (`node`) with `shell: false` across Windows (Node 24+), Linux, and macOS without batch shims.
 */
export function resolveWranglerInvocation({
  repoRoot = process.cwd(),
  args = [],
  platform = process.platform,
  execPath = process.execPath,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const candidatePkgs = [
    path.resolve(repoRoot, 'apps/api/node_modules/wrangler/package.json'),
    path.resolve(repoRoot, 'node_modules/wrangler/package.json'),
  ];

  for (const pkgPath of candidatePkgs) {
    if (!existsSync(pkgPath)) continue;
    let pkg;
    try {
      pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    } catch {
      return { ok: false, error: `Malformed wrangler package.json at ${pkgPath}` };
    }
    const pkgDir = path.dirname(pkgPath);
    const binRel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.wrangler;
    if (typeof binRel !== 'string' || !binRel.trim()) {
      return { ok: false, error: `Missing wrangler bin entry in ${pkgPath}` };
    }
    const binAbs = path.resolve(pkgDir, binRel);
    const relFromPkg = path.relative(pkgDir, binAbs);
    if (relFromPkg.startsWith('..') || path.isAbsolute(relFromPkg)) {
      return { ok: false, error: `Wrangler bin path escapes package directory: ${binRel}` };
    }
    if (!/\.(c?js|mjs)$/i.test(binAbs) || !existsSync(binAbs)) {
      return { ok: false, error: `Resolved wrangler JS entrypoint not found: ${binAbs}` };
    }

    const options = { shell: false };
    const safeCheck = assertSafeNonShellInvocation(execPath, options, platform);
    if (!safeCheck.ok) return safeCheck;

    return {
      ok: true,
      command: execPath,
      args: [binAbs, ...args],
      options,
    };
  }

  return {
    ok: false,
    error: 'Local workspace wrangler JS entrypoint not found (run pnpm install --frozen-lockfile)',
  };
}

/**
 * Resolve pnpm without spawning Windows `.cmd` batch wrappers or enabling shell execution.
 * Prefers trusted `npm_execpath` JS entrypoint (`pnpm.cjs`/`pnpm.mjs`), then native `pnpm.exe`
 * or JS bin sibling on Windows PATH, or native `pnpm` binary on POSIX — always with `shell: false`.
 */
export function resolvePnpmInvocation({
  env = process.env,
  args = [],
  platform = process.platform,
  execPath = process.execPath,
  existsSync = fs.existsSync,
} = {}) {
  const npmExecPath = String(env.npm_execpath || '').trim();
  if (npmExecPath) {
    const base = path.basename(npmExecPath).toLowerCase();
    if (/^pnpm\.(c?js|mjs)$/.test(base) && existsSync(npmExecPath)) {
      const options = { shell: false };
      const safeCheck = assertSafeNonShellInvocation(execPath, options, platform);
      if (!safeCheck.ok) return safeCheck;
      return {
        ok: true,
        command: execPath,
        args: [npmExecPath, ...args],
        options,
      };
    }
  }

  if (platform !== 'win32') {
    const options = { shell: false };
    const safeCheck = assertSafeNonShellInvocation('pnpm', options, platform);
    if (!safeCheck.ok) return safeCheck;
    return {
      ok: true,
      command: 'pnpm',
      args: [...args],
      options,
    };
  }

  const rawPath = String(env.PATH || env.Path || '');
  const pathDirs = rawPath.split(';').map((d) => d.trim()).filter(Boolean);
  for (const dir of pathDirs) {
    const nativeExe = path.join(dir, 'pnpm.exe');
    if (existsSync(nativeExe)) {
      const options = { shell: false };
      const safeCheck = assertSafeNonShellInvocation(nativeExe, options, platform);
      if (!safeCheck.ok) return safeCheck;
      return {
        ok: true,
        command: nativeExe,
        args: [...args],
        options,
      };
    }
    for (const jsCandidate of [
      path.join(dir, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
      path.join(dir, 'node_modules', 'pnpm', 'bin', 'pnpm.mjs'),
    ]) {
      if (existsSync(jsCandidate)) {
        const options = { shell: false };
        const safeCheck = assertSafeNonShellInvocation(execPath, options, platform);
        if (!safeCheck.ok) return safeCheck;
        return {
          ok: true,
          command: execPath,
          args: [jsCandidate, ...args],
          options,
        };
      }
    }
  }

  return {
    ok: false,
    error: 'Unable to resolve a safe non-shell pnpm executable or JS entrypoint on Windows',
  };
}

function runSafeSpawn(invocation, cwd) {
  const safeCheck = assertSafeNonShellInvocation(invocation.command, invocation.options);
  if (!safeCheck.ok) {
    console.error(`[deploy-guard] BLOCKED: ${safeCheck.error}`);
    return 1;
  }
  const res = spawnSync(invocation.command, invocation.args, {
    stdio: 'inherit',
    cwd,
    shell: false,
  });
  if (res.error) {
    console.error(`[deploy-guard] Subprocess execution failed: ${res.error.message}`);
    return 1;
  }
  return res.status ?? 1;
}

function runCli() {
  const [, , mode, ...extraArgs] = process.argv;
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(scriptDir, '..');

  if (mode === 'api') {
    const check = validateApiDeployGuard({ env: process.env, extraArgs, repoRoot });
    if (!check.ok) {
      console.error(`[deploy-guard] BLOCKED: ${check.error}`);
      process.exit(1);
    }
    const wranglerInv = resolveWranglerInvocation({
      repoRoot,
      args: ['deploy', '--minify', '--config', check.configPath, '--name', check.workerName, ...extraArgs],
    });
    if (!wranglerInv.ok) {
      console.error(`[deploy-guard] BLOCKED: ${wranglerInv.error}`);
      process.exit(1);
    }
    process.exit(runSafeSpawn(wranglerInv, path.join(repoRoot, 'apps/api')));
  }

  if (mode === 'dashboard') {
    const check = validateDashboardDeployGuard({ env: process.env, extraArgs });
    if (!check.ok) {
      console.error(`[deploy-guard] BLOCKED: ${check.error}`);
      process.exit(1);
    }
    const pnpmInv = resolvePnpmInvocation({
      env: process.env,
      args: ['--filter', '@webbios/dashboard', 'build'],
    });
    if (!pnpmInv.ok) {
      console.error(`[deploy-guard] BLOCKED: ${pnpmInv.error}`);
      process.exit(1);
    }
    const buildStatus = runSafeSpawn(pnpmInv, repoRoot);
    if (buildStatus !== 0) {
      process.exit(buildStatus);
    }
    const wranglerInv = resolveWranglerInvocation({
      repoRoot,
      args: ['pages', 'deploy', 'apps/dashboard/dist', '--project-name', check.projectName, '--branch', 'main', ...extraArgs],
    });
    if (!wranglerInv.ok) {
      console.error(`[deploy-guard] BLOCKED: ${wranglerInv.error}`);
      process.exit(1);
    }
    process.exit(runSafeSpawn(wranglerInv, repoRoot));
  }

  console.error('[deploy-guard] BLOCKED: usage: node tools/deploy-guard.mjs <api|dashboard>');
  process.exit(1);
}

const isDirectExecution =
  !process.env.NODE_TEST_CONTEXT &&
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  runCli();
}
