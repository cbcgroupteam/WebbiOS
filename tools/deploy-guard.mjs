import fs from 'node:fs';
import os from 'node:os';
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
    return Boolean(lstatSync(targetPath)?.isSymbolicLink?.());
  } catch {
    return false;
  }
}

/**
 * Verify that `rootDir` resolves via `realpathSync` strictly inside `anchorDir`
 * (or equal when `allowEqual` is true), rejecting symlink/junction root redirection
 * that would otherwise escape the intended trust anchor.
 */
function resolveAnchoredRoot({
  rootDir,
  anchorDir,
  platform = process.platform,
  realpathSync = fs.realpathSync,
  allowEqual = false,
}) {
  const realAnchor = safeRealpath(anchorDir, realpathSync);
  if (!realAnchor) {
    return { ok: false, error: `Unable to resolve realpath for trust anchor ${anchorDir}` };
  }
  const realRoot = safeRealpath(rootDir, realpathSync);
  if (!realRoot) {
    return { ok: false, error: `Unable to resolve realpath for root directory ${rootDir}` };
  }
  if (!isPathContained(realAnchor, realRoot, platform, allowEqual)) {
    return {
      ok: false,
      error: `Root directory realpath escapes trust anchor`,
    };
  }
  return { ok: true, realAnchor, realRoot };
}

/**
 * Verify a Node package JS CLI entrypoint with full realpath containment against
 * pre-verified anchored real root directories:
 * - Real package directory must reside inside at least one pre-verified anchored root
 *   (supports valid pnpm virtual-store symlinks inside anchored repo `node_modules`
 *   while rejecting symlink escapes outside anchored roots).
 * - `package.json` must reside inside `realPkgDir`, declare exact `expectedPkgName`,
 *   and declare JS `bin[binName]`.
 * - Resolved `realpath(bin)` must remain contained inside `realpath(pkgDir)` and be a regular file.
 */
function verifyTrustedPackageBin({
  pkgDir,
  expectedPkgName,
  binName,
  verifiedRealRoots,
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

  const inAllowedRoot = verifiedRealRoots.some((rootDir) =>
    isPathContained(rootDir, realPkgDir, platform, true)
  );
  if (!inAllowedRoot) {
    return {
      ok: false,
      error: `Package "${expectedPkgName}" realpath escapes anchored trusted root directories`,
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
 * Resolve workspace-installed Wrangler JS CLI entrypoint with anchored root containment inside
 * `repoRoot` (`apps/api/node_modules` and `node_modules` must themselves resolve inside
 * `realpath(repoRoot)`, supporting valid pnpm virtual-store symlinks while rejecting both
 * root-directory symlink escapes and package/bin symlink escapes).
 * Executes via `process.execPath` (`node`) with `shell: false`.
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
  const realRepoRoot = safeRealpath(repoRoot, realpathSync);
  if (!realRepoRoot) {
    return { ok: false, error: 'Unable to resolve repository root anchor for Wrangler verification' };
  }

  const candidateRootDirs = [
    pathMod.resolve(repoRoot, 'apps/api/node_modules'),
    pathMod.resolve(repoRoot, 'node_modules'),
  ];
  const verifiedRealRoots = [];
  for (const rootDir of candidateRootDirs) {
    if (!pathEntryExists(rootDir, existsSync, lstatSync)) continue;
    const anchored = resolveAnchoredRoot({
      rootDir,
      anchorDir: realRepoRoot,
      platform,
      realpathSync,
      allowEqual: false,
    });
    if (!anchored.ok) {
      return {
        ok: false,
        error: `Wrangler root directory verification failed closed: ${anchored.error}`,
      };
    }
    verifiedRealRoots.push(anchored.realRoot);
  }

  if (verifiedRealRoots.length === 0) {
    return {
      ok: false,
      error:
        'Local workspace node_modules not found inside repository anchor (run pnpm install --frozen-lockfile)',
    };
  }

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
      verifiedRealRoots,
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
      'Local workspace wrangler JS entrypoint not found inside anchored node_modules (run pnpm install --frozen-lockfile)',
  };
}

/**
 * Resolve pnpm strictly from fixed, installed toolchain anchors — completely independent of
 * untrusted `env.PATH` and `env.npm_execpath` — with anchored root containment and `shell: false`.
 *
 * Trust boundary:
 * - Trusted anchors are ONLY fixed installation locations:
 *   1. Workspace `<repoRoot>/node_modules/pnpm` anchored to `realpath(repoRoot)`.
 *   2. Node runtime installation (`dirname(realpath(execPath))` / POSIX prefix `lib/node_modules/pnpm`).
 *   3. OS default user/system pnpm toolchain locations anchored to `realpath(homeDir)` or system prefix.
 * - `env.PATH` is NEVER used to discover roots or executables (injected PATH packages or binaries
 *   cannot be resolved or executed).
 * - `env.npm_execpath` is UNTRUSTED input: it NEVER selects an executable or expands trusted roots;
 *   if it purports to be a pnpm script (`pnpm.{js,cjs,mjs,cmd,bat}`), it must exactly match the
 *   already-verified anchored pnpm JS bin or FAIL CLOSED immediately.
 * - Explicit non-goal: this guard protects against untrusted environment injection (`PATH`/`npm_execpath`),
 *   shell interpolation, Windows `.cmd`/`.bat` EINVAL, and symlink/root redirection escapes; it does not
 *   claim protection if the trusted Node runtime, OS user profile, or installed toolchain itself is compromised.
 */
export function resolvePnpmInvocation({
  env = process.env,
  repoRoot = process.cwd(),
  args = [],
  platform = process.platform,
  execPath = process.execPath,
  homeDir = os.homedir(),
  existsSync = fs.existsSync,
  lstatSync = fs.lstatSync,
  readFileSync = fs.readFileSync,
  realpathSync = fs.realpathSync,
  statSync = fs.statSync,
} = {}) {
  const pathMod = getPathModule(platform);
  const realExecPath = safeRealpath(execPath, realpathSync);
  const realNodeDir = realExecPath ? pathMod.dirname(realExecPath) : null;

  // 1. Fixed anchored JS package candidates (never derived from env.PATH or env.npm_execpath)
  const packageCandidates = [
    {
      anchorDir: repoRoot,
      rootDir: pathMod.resolve(repoRoot, 'node_modules'),
      pkgDir: pathMod.resolve(repoRoot, 'node_modules', 'pnpm'),
    },
  ];

  if (realNodeDir) {
    packageCandidates.push({
      anchorDir: realNodeDir,
      rootDir: pathMod.join(realNodeDir, 'node_modules'),
      pkgDir: pathMod.join(realNodeDir, 'node_modules', 'pnpm'),
    });
    if (platform !== 'win32') {
      const nodePrefix = pathMod.dirname(realNodeDir);
      packageCandidates.push({
        anchorDir: nodePrefix,
        rootDir: pathMod.join(nodePrefix, 'lib', 'node_modules'),
        pkgDir: pathMod.join(nodePrefix, 'lib', 'node_modules', 'pnpm'),
      });
    }
  }

  if (platform === 'win32' && homeDir) {
    const winNpmPrefix = pathMod.join(homeDir, 'AppData', 'Roaming', 'npm');
    packageCandidates.push({
      anchorDir: homeDir,
      intermediateDir: winNpmPrefix,
      rootDir: pathMod.join(winNpmPrefix, 'node_modules'),
      pkgDir: pathMod.join(winNpmPrefix, 'node_modules', 'pnpm'),
    });
  }

  let resolved = null;

  for (const cand of packageCandidates) {
    let effectiveAnchor = cand.anchorDir;
    if (cand.intermediateDir && pathEntryExists(cand.intermediateDir, existsSync, lstatSync)) {
      const anchoredPrefix = resolveAnchoredRoot({
        rootDir: cand.intermediateDir,
        anchorDir: cand.anchorDir,
        platform,
        realpathSync,
        allowEqual: false,
      });
      if (!anchoredPrefix.ok) {
        return {
          ok: false,
          error: `pnpm toolchain prefix verification failed closed: ${anchoredPrefix.error}`,
        };
      }
      effectiveAnchor = anchoredPrefix.realRoot;
    }

    if (!pathEntryExists(cand.rootDir, existsSync, lstatSync)) continue;
    const anchoredRoot = resolveAnchoredRoot({
      rootDir: cand.rootDir,
      anchorDir: effectiveAnchor,
      platform,
      realpathSync,
      allowEqual: false,
    });
    if (!anchoredRoot.ok) {
      return {
        ok: false,
        error: `pnpm node_modules root verification failed closed: ${anchoredRoot.error}`,
      };
    }

    if (!pathEntryExists(cand.pkgDir, existsSync, lstatSync)) continue;
    const verified = verifyTrustedPackageBin({
      pkgDir: cand.pkgDir,
      expectedPkgName: 'pnpm',
      binName: 'pnpm',
      verifiedRealRoots: [anchoredRoot.realRoot],
      platform,
      existsSync,
      readFileSync,
      realpathSync,
      statSync,
    });
    if (!verified.ok) {
      return {
        ok: false,
        error: `pnpm package verification failed closed: ${verified.error}`,
      };
    }

    const options = { shell: false };
    const safeCheck = assertSafeNonShellInvocation(execPath, options, platform);
    if (!safeCheck.ok) return safeCheck;

    resolved = {
      kind: 'package',
      realBin: verified.realBin,
      command: execPath,
      args: [verified.realBin, ...args],
      options,
    };
    break;
  }

  // 2. Fixed anchored standalone native fallback (ONLY if no anchored pnpm JS package was found;
  //    never derived from arbitrary env.PATH, and strictly anchored against symlink/root escape)
  if (!resolved) {
    const nativeCandidates = [];
    if (platform === 'win32') {
      if (homeDir) {
        nativeCandidates.push({
          exePath: pathMod.join(homeDir, 'AppData', 'Local', 'pnpm', 'pnpm.exe'),
          anchorDir: pathMod.join(homeDir, 'AppData', 'Local', 'pnpm'),
          outerAnchorDir: homeDir,
        });
      }
    } else {
      if (realNodeDir) {
        nativeCandidates.push({
          exePath: pathMod.join(realNodeDir, 'pnpm'),
          anchorDir: pathMod.dirname(realNodeDir),
        });
      }
      if (homeDir) {
        nativeCandidates.push(
          {
            exePath: pathMod.join(homeDir, '.local', 'share', 'pnpm', 'pnpm'),
            anchorDir: pathMod.join(homeDir, '.local', 'share', 'pnpm'),
            outerAnchorDir: homeDir,
          },
          {
            exePath: pathMod.join(homeDir, 'Library', 'pnpm', 'pnpm'),
            anchorDir: pathMod.join(homeDir, 'Library', 'pnpm'),
            outerAnchorDir: homeDir,
          }
        );
      }
      nativeCandidates.push(
        { exePath: '/usr/local/bin/pnpm', anchorDir: '/usr/local' },
        { exePath: '/usr/bin/pnpm', anchorDir: '/usr' }
      );
    }

    for (const cand of nativeCandidates) {
      let realAnchor = null;
      if (cand.outerAnchorDir && pathEntryExists(cand.anchorDir, existsSync, lstatSync)) {
        const anchoredDir = resolveAnchoredRoot({
          rootDir: cand.anchorDir,
          anchorDir: cand.outerAnchorDir,
          platform,
          realpathSync,
          allowEqual: false,
        });
        if (!anchoredDir.ok) {
          return {
            ok: false,
            error: `pnpm native anchor verification failed closed: ${anchoredDir.error}`,
          };
        }
        realAnchor = anchoredDir.realRoot;
      }

      if (!pathEntryExists(cand.exePath, existsSync, lstatSync)) continue;
      if (!realAnchor) {
        realAnchor = safeRealpath(cand.anchorDir, realpathSync);
      }
      const realExe = safeRealpath(cand.exePath, realpathSync);
      if (!realAnchor || !realExe || !isPathContained(realAnchor, realExe, platform, false)) {
        return {
          ok: false,
          error: 'Anchored native pnpm executable realpath escapes trusted toolchain anchor',
        };
      }

      let st = null;
      try {
        st = statSync(realExe);
      } catch {
        st = null;
      }
      if (!st || !st.isFile()) {
        return { ok: false, error: 'Anchored native pnpm target is not a regular file' };
      }
      if (platform === 'win32') {
        if (pathMod.basename(realExe).toLowerCase() !== 'pnpm.exe') {
          return { ok: false, error: 'Windows native pnpm fallback must resolve strictly to pnpm.exe' };
        }
      } else if (typeof st.mode === 'number' && (st.mode & 0o111) === 0) {
        return { ok: false, error: 'POSIX native pnpm fallback is not executable (missing execute bit)' };
      }

      const options = { shell: false };
      const safeCheck = assertSafeNonShellInvocation(realExe, options, platform);
      if (!safeCheck.ok) return safeCheck;

      resolved = {
        kind: 'native',
        realExe,
        command: realExe,
        args: [...args],
        options,
      };
      break;
    }
  }

  // 3. Defense-in-depth check on untrusted env.npm_execpath: reject spoofed pnpm hints
  const npmExecPath = String(env.npm_execpath || '').trim();
  if (npmExecPath) {
    const base = pathMod.basename(npmExecPath).toLowerCase();
    if (/^pnpm\.(c?js|mjs|cmd|bat)$/.test(base)) {
      if (base.endsWith('.cmd') || base.endsWith('.bat')) {
        return {
          ok: false,
          error: `Untrusted Windows batch npm_execpath "${base}" is rejected (shell-free resolution required)`,
        };
      }
      const realHint = safeRealpath(npmExecPath, realpathSync);
      if (
        !realHint ||
        !resolved ||
        resolved.kind !== 'package' ||
        normalizeForPlatformCompare(resolved.realBin, platform) !==
          normalizeForPlatformCompare(realHint, platform)
      ) {
        return {
          ok: false,
          error: 'Untrusted or spoofed npm_execpath rejected (does not match verified anchored pnpm installation)',
        };
      }
    }
  }

  if (!resolved) {
    return {
      ok: false,
      error: 'Unable to resolve a verified pnpm installation from anchored toolchain locations',
    };
  }

  return {
    ok: true,
    command: resolved.command,
    args: resolved.args,
    options: resolved.options,
  };
}

const ALLOWED_BASE_ENV_KEYS = new Set([
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'PATHEXT',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'LANG',
  'LC_ALL',
  'CI',
  'NODE_ENV',
  'FORCE_COLOR',
  'NO_COLOR',
  'TERM',
  'WEBBIOS_API_WORKER_NAME',
  'WEBBIOS_API_WRANGLER_CONFIG',
  'WEBBIOS_DASHBOARD_PAGES_PROJECT',
]);

/**
 * Construct a sanitized, pinned-toolchain child environment for deploy-guard subprocesses:
 * - Pins `PATH` strictly to the verified Node toolchain directory + minimal OS system dirs
 *   (never inheriting arbitrary caller `PATH`, `npm_execpath`, or `NODE_OPTIONS`).
 * - For `dashboard-build`: strips all Cloudflare credentials so build scripts never see deploy tokens.
 * - For `wrangler-deploy`: isolates `XDG_CONFIG_HOME` to a dedicated empty directory (blocking OAuth
 *   fallback); on `--dry-run`, strips all cloud credentials; on live deploy, maps scoped token strictly
 *   to `CLOUDFLARE_API_TOKEN` inside child env only, requires explicit 32-hex `CLOUDFLARE_ACCOUNT_ID`,
 *   fails closed when missing, and never prints secrets.
 */
export function buildSanitizedChildEnv({
  env = process.env,
  mode,
  isDryRun = false,
  execPath = process.execPath,
  platform = process.platform,
  realpathSync = fs.realpathSync,
  isolatedConfigDir = '',
} = {}) {
  const pathMod = getPathModule(platform);
  const pathSep = platform === 'win32' ? ';' : ':';
  const sanitized = {};

  for (const [k, v] of Object.entries(env || {})) {
    if (typeof v !== 'string') continue;
    const upper = k.toUpperCase();
    if (ALLOWED_BASE_ENV_KEYS.has(upper)) {
      sanitized[platform === 'win32' ? upper : k] = v;
      continue;
    }
    if (
      mode === 'dashboard-build' &&
      upper.startsWith('VITE_') &&
      !/(TOKEN|SECRET|KEY|PASSWORD)/i.test(upper)
    ) {
      sanitized[k] = v;
    }
  }

  const realExecPath = safeRealpath(execPath, realpathSync);
  if (!realExecPath) {
    return { ok: false, error: 'Unable to resolve Node runtime anchor for pinned child PATH' };
  }
  const pinnedDirs = [pathMod.dirname(realExecPath)];
  if (platform === 'win32') {
    const sysRoot = sanitized.SYSTEMROOT || sanitized.WINDIR || '';
    if (sysRoot) {
      pinnedDirs.push(pathMod.join(sysRoot, 'System32'), sysRoot);
    }
  } else {
    pinnedDirs.push('/usr/bin', '/bin');
  }
  sanitized.PATH = pinnedDirs.join(pathSep);
  sanitized.WRANGLER_SEND_METRICS = 'false';

  if (mode === 'dashboard-build') {
    delete sanitized.CLOUDFLARE_API_TOKEN;
    delete sanitized.CLOUDFLARE_ACCOUNT_ID;
    delete sanitized.WEBBIOS_CLOUDFLARE_API_TOKEN;
    return { ok: true, env: sanitized };
  }

  if (mode === 'wrangler-deploy') {
    if (!isolatedConfigDir || !String(isolatedConfigDir).trim()) {
      return {
        ok: false,
        error: 'Isolated XDG_CONFIG_HOME directory is required for Wrangler execution (OAuth fallback blocked)',
      };
    }
    sanitized.XDG_CONFIG_HOME = String(isolatedConfigDir).trim();
    sanitized.WRANGLER_HOME = String(isolatedConfigDir).trim();

    if (isDryRun) {
      sanitized.CLOUDFLARE_API_TOKEN = '';
      sanitized.CLOUDFLARE_ACCOUNT_ID = '';
      return { ok: true, env: sanitized };
    }

    const token = String(env?.WEBBIOS_CLOUDFLARE_API_TOKEN || env?.CLOUDFLARE_API_TOKEN || '').trim();
    if (!token) {
      return {
        ok: false,
        error: 'Missing required scoped Cloudflare API token (OAuth fallback is disabled)',
      };
    }
    const accountId = String(env?.CLOUDFLARE_ACCOUNT_ID || '').trim();
    if (!/^[a-f0-9]{32}$/i.test(accountId)) {
      return {
        ok: false,
        error: 'Missing or invalid explicit CLOUDFLARE_ACCOUNT_ID (32-hex ID required; OAuth fallback is disabled)',
      };
    }
    sanitized.CLOUDFLARE_API_TOKEN = token;
    sanitized.CLOUDFLARE_ACCOUNT_ID = accountId;
    return { ok: true, env: sanitized };
  }

  return { ok: false, error: `Unknown sanitized child env mode: "${String(mode)}"` };
}

/**
 * Build the fail-closed Dashboard build + Pages deploy invocation plan without executing it.
 * Enables deterministic offline testing of guard validation, anchored subprocess resolution,
 * and sanitized build environment construction.
 */
export function buildDashboardInvocationPlan({
  env = process.env,
  extraArgs = [],
  repoRoot = process.cwd(),
  platform = process.platform,
  execPath = process.execPath,
  homeDir = os.homedir(),
} = {}) {
  const check = validateDashboardDeployGuard({ env, extraArgs });
  if (!check.ok) return check;

  const buildInvocation = resolvePnpmInvocation({
    env,
    repoRoot,
    args: ['--filter', '@webbios/dashboard', 'build'],
    platform,
    execPath,
    homeDir,
  });
  if (!buildInvocation.ok) return buildInvocation;

  const buildEnvRes = buildSanitizedChildEnv({
    env,
    mode: 'dashboard-build',
    execPath,
    platform,
  });
  if (!buildEnvRes.ok) return buildEnvRes;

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
    buildEnv: buildEnvRes.env,
    deployInvocation,
  };
}

function runSafeSpawn(invocation, cwd, childEnv) {
  const safeCheck = assertSafeNonShellInvocation(invocation.command, invocation.options);
  if (!safeCheck.ok) {
    console.error(`[deploy-guard] BLOCKED: ${safeCheck.error}`);
    return 1;
  }
  const res = spawnSync(invocation.command, invocation.args, {
    stdio: 'inherit',
    cwd,
    env: childEnv,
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
    const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-wrangler-iso-'));
    try {
      const envRes = buildSanitizedChildEnv({
        env: process.env,
        mode: 'wrangler-deploy',
        isDryRun: extraArgs.includes('--dry-run'),
        isolatedConfigDir: isolatedDir,
      });
      if (!envRes.ok) {
        console.error(`[deploy-guard] BLOCKED: ${envRes.error}`);
        process.exit(1);
      }
      process.exit(runSafeSpawn(wranglerInv, path.join(repoRoot, 'apps/api'), envRes.env));
    } finally {
      fs.rmSync(isolatedDir, { recursive: true, force: true });
    }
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
    const isolatedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-wrangler-iso-'));
    try {
      const deployEnvRes = buildSanitizedChildEnv({
        env: process.env,
        mode: 'wrangler-deploy',
        isDryRun: false,
        isolatedConfigDir: isolatedDir,
      });
      if (!deployEnvRes.ok) {
        console.error(`[deploy-guard] BLOCKED: ${deployEnvRes.error}`);
        process.exit(1);
      }
      const buildStatus = runSafeSpawn(plan.buildInvocation, repoRoot, plan.buildEnv);
      if (buildStatus !== 0) {
        process.exit(buildStatus);
      }
      process.exit(runSafeSpawn(plan.deployInvocation, repoRoot, deployEnvRes.env));
    } finally {
      fs.rmSync(isolatedDir, { recursive: true, force: true });
    }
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
