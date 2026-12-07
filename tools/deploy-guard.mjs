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

function getPathModule(platform = process.platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function normalizeForPlatformCompare(p, platform) {
  const pathMod = getPathModule(platform);
  const resolved = pathMod.resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathContained(rootRealPath, targetRealPath, platform = process.platform, allowEqual = false) {
  const pathMod = getPathModule(platform);
  const normRoot = normalizeForPlatformCompare(rootRealPath, platform);
  const normTarget = normalizeForPlatformCompare(targetRealPath, platform);
  const rel = pathMod.relative(normRoot, normTarget);
  if (rel === '') return allowEqual;
  return !rel.startsWith('..') && !pathMod.isAbsolute(rel);
}

function safeRealpath(targetPath, realpathSync) {
  try {
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

function safeIsRegularFile(targetPath, statSync) {
  try {
    return statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function pathEntryExists(targetPath, existsSync, lstatSync) {
  if (existsSync(targetPath)) return true;
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Verify a Node package JS CLI entrypoint with full realpath containment:
 * - Real package directory must reside inside at least one trusted root directory
 *   (supports valid pnpm virtual-store symlinks inside repo/toolchain node_modules
 *   while rejecting symlink escapes outside trusted roots).
 * - `package.json` must declare exact `expectedPkgName` and JS `bin[binName]`.
 * - Resolved `realpath(bin)` must remain contained inside `realpath(pkgDir)` and be a regular file.
 */
function verifyTrustedPackageBin({
  pkgDir,
  expectedPkgName,
  binName,
  allowedRootDirs,
  platform = process.platform,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
  realpathSync = fs.realpathSync,
  statSync = fs.statSync,
}) {
  const pathMod = getPathModule(platform);
  const pkgJsonCandidate = pathMod.join(pkgDir, 'package.json');
  if (!existsSync(pkgJsonCandidate)) {
    return { ok: false, error: `Package manifest not found at ${pkgJsonCandidate}` };
  }

  const realPkgDir = safeRealpath(pkgDir, realpathSync);
  if (!realPkgDir) {
    return { ok: false, error: `Unable to resolve realpath for package directory ${pkgDir}` };
  }

  const realRoots = allowedRootDirs
    .map((dir) => safeRealpath(dir, realpathSync))
    .filter(Boolean);
  const inAllowedRoot = realRoots.some((rootDir) =>
    isPathContained(rootDir, realPkgDir, platform, true)
  );
  if (!inAllowedRoot) {
    return {
      ok: false,
      error: `Package "${expectedPkgName}" realpath escapes trusted root directories`,
    };
  }

  const realPkgJson = safeRealpath(pathMod.join(realPkgDir, 'package.json'), realpathSync);
  if (!realPkgJson || !isPathContained(realPkgDir, realPkgJson, platform) || !safeIsRegularFile(realPkgJson, statSync)) {
    return { ok: false, error: `Invalid or escaped package.json for "${expectedPkgName}"` };
  }

  let pkg;
  try {
    pkg = JSON.parse(readFileSync(realPkgJson, 'utf8'));
  } catch {
    return { ok: false, error: `Malformed package.json for "${expectedPkgName}"` };
  }

  if (pkg?.name !== expectedPkgName) {
    return {
      ok: false,
      error: `Package identity mismatch: expected "${expectedPkgName}", got "${String(pkg?.name ?? '')}"`,
    };
  }

  const binRel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[binName];
  if (typeof binRel !== 'string' || !binRel.trim()) {
    return { ok: false, error: `Missing "${binName}" bin entry in ${expectedPkgName} package.json` };
  }

  const binLexical = pathMod.resolve(realPkgDir, binRel);
  if (!isPathContained(realPkgDir, binLexical, platform)) {
    return { ok: false, error: `Package "${expectedPkgName}" bin path escapes package directory: ${binRel}` };
  }

  const realBin = safeRealpath(binLexical, realpathSync);
  if (!realBin || !isPathContained(realPkgDir, realBin, platform)) {
    return { ok: false, error: `Package "${expectedPkgName}" bin realpath escapes package directory` };
  }

  if (!/\.(c?js|mjs)$/i.test(realBin) || !safeIsRegularFile(realBin, statSync)) {
    return { ok: false, error: `Resolved "${expectedPkgName}" JS entrypoint is missing or not a regular JS file` };
  }

  return { ok: true, realPkgDir, realBin };
}

/**
 * Defensive fail-closed check ensuring subprocess execution never enables shell interpolation
 * and never directly spawns Windows batch scripts (.cmd/.bat) that fail with EINVAL on Node 24+.
 */
export function assertSafeNonShellInvocation(command, options, platform = process.platform) {
  const pathMod = getPathModule(platform);
  if (typeof command !== 'string' || !command.trim()) {
    return { ok: false, error: 'Subprocess command must be a non-empty string' };
  }
  if (!options || options.shell !== false) {
    return { ok: false, error: 'Subprocess invocation must explicitly set shell: false' };
  }
  const base = pathMod.basename(command.trim()).toLowerCase();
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
 * Resolve workspace-installed Wrangler JS CLI entrypoint with full realpath containment inside
 * repository `node_modules` (compatible with pnpm virtual-store symlinks), executing via
 * `process.execPath` (`node`) with `shell: false` across Windows (Node 24+), Linux, and macOS.
 * Fails closed immediately if an existing candidate directory/symlink fails trust verification.
 */
export function resolveWranglerInvocation({
  repoRoot = process.cwd(),
  args = [],
  platform = process.platform,
  execPath = process.execPath,
  existsSync = fs.existsSync,
  lstatSync = fs.lstatSync,
  readFileSync = fs.readFileSync,
  realpathSync = fs.realpathSync,
  statSync = fs.statSync,
} = {}) {
  const pathMod = getPathModule(platform);
  const allowedRootDirs = [
    pathMod.resolve(repoRoot, 'apps/api/node_modules'),
    pathMod.resolve(repoRoot, 'node_modules'),
  ];
  const candidatePkgDirs = [
    pathMod.resolve(repoRoot, 'apps/api/node_modules/wrangler'),
    pathMod.resolve(repoRoot, 'node_modules/wrangler'),
  ];

  for (const pkgDir of candidatePkgDirs) {
    if (!pathEntryExists(pkgDir, existsSync, lstatSync)) continue;
    const verified = verifyTrustedPackageBin({
      pkgDir,
      expectedPkgName: 'wrangler',
      binName: 'wrangler',
      allowedRootDirs,
      platform,
      existsSync,
      readFileSync,
      realpathSync,
      statSync,
    });
    if (!verified.ok) {
      return {
        ok: false,
        error: `Wrangler verification failed closed at ${pkgDir}: ${verified.error}`,
      };
    }

    const options = { shell: false };
    const safeCheck = assertSafeNonShellInvocation(execPath, options, platform);
    if (!safeCheck.ok) return safeCheck;

    return {
      ok: true,
      command: execPath,
      args: [verified.realBin, ...args],
      options,
    };
  }

  return {
    ok: false,
    error:
      'Local workspace wrangler JS entrypoint not found inside trusted node_modules (run pnpm install --frozen-lockfile)',
  };
}

/**
 * Resolve pnpm from verified trusted toolchain locations ONLY (never trusting arbitrary
 * `npm_execpath` scripts by basename/existence alone, never spawning Windows `.cmd` batch wrappers,
 * and never enabling shell execution).
 *
 * Trust boundary:
 * - `env.npm_execpath` is untrusted input and NEVER authorizes arbitrary script execution.
 * - If `env.npm_execpath` purports to be a pnpm script (`pnpm.{js,cjs,mjs,cmd,bat}`), it MUST
 *   resolve via `realpathSync` to the exact declared `bin.pnpm` of a verified `pnpm` package inside
 *   canonical trusted `node_modules` roots (repo `node_modules`, Node installation `node_modules`,
 *   or `<pathDir>/node_modules` / `<dirname(pathDir)>/lib/node_modules`); otherwise FAIL CLOSED.
 * - Otherwise resolves strictly from trusted `PATH` toolchain directories (Windows: native
 *   `pnpm.exe` or verified `<pathDir>/node_modules/pnpm` / `<repoRoot>/node_modules/pnpm` package;
 *   POSIX: verified `pnpm` executable on `PATH`), always with `shell: false`.
 */
export function resolvePnpmInvocation({
  env = process.env,
  repoRoot = process.cwd(),
  args = [],
  platform = process.platform,
  execPath = process.execPath,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
  realpathSync = fs.realpathSync,
  statSync = fs.statSync,
} = {}) {
  const pathMod = getPathModule(platform);
  const pathSep = platform === 'win32' ? ';' : ':';
  const rawPath = String(env.PATH || env.Path || '');
  const pathDirs = rawPath.split(pathSep).map((d) => d.trim()).filter(Boolean);

  const realExecPath = safeRealpath(execPath, realpathSync);
  const trustedPkgRoots = [
    pathMod.resolve(repoRoot, 'node_modules'),
    ...(realExecPath ? [pathMod.join(pathMod.dirname(realExecPath), 'node_modules')] : []),
    ...pathDirs.map((d) => pathMod.join(d, 'node_modules')),
    ...pathDirs.map((d) => pathMod.join(pathMod.dirname(d), 'lib', 'node_modules')),
  ];

  // 1. Inspect npm_execpath strictly as an untrusted hint: if it purports to be pnpm, verify package
  //    identity + realpath containment inside trustedPkgRoots, and FAIL CLOSED if untrusted/spoofed.
  const npmExecPath = String(env.npm_execpath || '').trim();
  if (npmExecPath) {
    const base = pathMod.basename(npmExecPath).toLowerCase();
    const looksLikePnpmScript = /^pnpm\.(c?js|mjs|cmd|bat)$/.test(base);
    if (looksLikePnpmScript) {
      if (base.endsWith('.cmd') || base.endsWith('.bat')) {
        return {
          ok: false,
          error: `Untrusted Windows batch npm_execpath "${base}" is rejected (shell-free resolution required)`,
        };
      }
      const realHint = safeRealpath(npmExecPath, realpathSync);
      if (!realHint || !safeIsRegularFile(realHint, statSync)) {
        return {
          ok: false,
          error: 'Untrusted npm_execpath: target pnpm script does not exist or is not a regular file',
        };
      }
      const candidatePkgDir = pathMod.dirname(pathMod.dirname(realHint));
      const verified = verifyTrustedPackageBin({
        pkgDir: candidatePkgDir,
        expectedPkgName: 'pnpm',
        binName: 'pnpm',
        allowedRootDirs: trustedPkgRoots,
        platform,
        existsSync,
        readFileSync,
        realpathSync,
        statSync,
      });
      if (
        !verified.ok ||
        normalizeForPlatformCompare(verified.realBin, platform) !==
          normalizeForPlatformCompare(realHint, platform)
      ) {
        return {
          ok: false,
          error: `Untrusted npm_execpath rejected: ${verified.ok ? 'bin realpath mismatch' : verified.error}`,
        };
      }
      const options = { shell: false };
      const safeCheck = assertSafeNonShellInvocation(execPath, options, platform);
      if (!safeCheck.ok) return safeCheck;
      return {
        ok: true,
        command: execPath,
        args: [verified.realBin, ...args],
        options,
      };
    }
  }

  // 2. Resolve from trusted PATH directories (or repo node_modules/pnpm)
  if (platform !== 'win32') {
    for (const dir of pathDirs) {
      const candidate = pathMod.join(dir, 'pnpm');
      if (!existsSync(candidate)) continue;
      const realCandidate = safeRealpath(candidate, realpathSync);
      if (!realCandidate || !safeIsRegularFile(realCandidate, statSync)) continue;
      const options = { shell: false };
      const safeCheck = assertSafeNonShellInvocation(realCandidate, options, platform);
      if (!safeCheck.ok) return safeCheck;
      return {
        ok: true,
        command: realCandidate,
        args: [...args],
        options,
      };
    }
    return {
      ok: false,
      error: 'Unable to locate a verified pnpm executable on PATH',
    };
  }

  for (const dir of pathDirs) {
    const nativeExe = pathMod.join(dir, 'pnpm.exe');
    if (existsSync(nativeExe)) {
      const realExe = safeRealpath(nativeExe, realpathSync);
      if (realExe && safeIsRegularFile(realExe, statSync)) {
        const options = { shell: false };
        const safeCheck = assertSafeNonShellInvocation(realExe, options, platform);
        if (!safeCheck.ok) return safeCheck;
        return {
          ok: true,
          command: realExe,
          args: [...args],
          options,
        };
      }
    }

    const pnpmPkgDir = pathMod.join(dir, 'node_modules', 'pnpm');
    if (existsSync(pathMod.join(pnpmPkgDir, 'package.json'))) {
      const verified = verifyTrustedPackageBin({
        pkgDir: pnpmPkgDir,
        expectedPkgName: 'pnpm',
        binName: 'pnpm',
        allowedRootDirs: trustedPkgRoots,
        platform,
        existsSync,
        readFileSync,
        realpathSync,
        statSync,
      });
      if (verified.ok) {
        const options = { shell: false };
        const safeCheck = assertSafeNonShellInvocation(execPath, options, platform);
        if (!safeCheck.ok) return safeCheck;
        return {
          ok: true,
          command: execPath,
          args: [verified.realBin, ...args],
          options,
        };
      }
    }
  }

  const repoPnpmPkgDir = pathMod.resolve(repoRoot, 'node_modules', 'pnpm');
  if (existsSync(pathMod.join(repoPnpmPkgDir, 'package.json'))) {
    const verified = verifyTrustedPackageBin({
      pkgDir: repoPnpmPkgDir,
      expectedPkgName: 'pnpm',
      binName: 'pnpm',
      allowedRootDirs: trustedPkgRoots,
      platform,
      existsSync,
      readFileSync,
      realpathSync,
      statSync,
    });
    if (verified.ok) {
      const options = { shell: false };
      const safeCheck = assertSafeNonShellInvocation(execPath, options, platform);
      if (!safeCheck.ok) return safeCheck;
      return {
        ok: true,
        command: execPath,
        args: [verified.realBin, ...args],
        options,
      };
    }
  }

  return {
    ok: false,
    error: 'Unable to resolve a verified non-shell pnpm executable or trusted pnpm package on Windows',
  };
}

/**
 * Build the fail-closed Dashboard build + Pages deploy invocation plan without executing it.
 * Enables deterministic offline testing of both guard validation and subprocess resolution.
 */
export function buildDashboardInvocationPlan({
  env = process.env,
  extraArgs = [],
  repoRoot = process.cwd(),
  platform = process.platform,
  execPath = process.execPath,
} = {}) {
  const check = validateDashboardDeployGuard({ env, extraArgs });
  if (!check.ok) return check;

  const buildInvocation = resolvePnpmInvocation({
    env,
    repoRoot,
    args: ['--filter', '@webbios/dashboard', 'build'],
    platform,
    execPath,
  });
  if (!buildInvocation.ok) return buildInvocation;

  const deployInvocation = resolveWranglerInvocation({
    repoRoot,
    args: [
      'pages',
      'deploy',
      'apps/dashboard/dist',
      '--project-name',
      check.projectName,
      '--branch',
      'main',
      ...extraArgs,
    ],
    platform,
    execPath,
  });
  if (!deployInvocation.ok) return deployInvocation;

  return {
    ok: true,
    projectName: check.projectName,
    buildInvocation,
    deployInvocation,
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
    const plan = buildDashboardInvocationPlan({
      env: process.env,
      extraArgs,
      repoRoot,
    });
    if (!plan.ok) {
      console.error(`[deploy-guard] BLOCKED: ${plan.error}`);
      process.exit(1);
    }
    const buildStatus = runSafeSpawn(plan.buildInvocation, repoRoot);
    if (buildStatus !== 0) {
      process.exit(buildStatus);
    }
    process.exit(runSafeSpawn(plan.deployInvocation, repoRoot));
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
