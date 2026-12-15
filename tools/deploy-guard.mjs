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
  let topLevelAccountId = '';
  const allAccountIds = [];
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

    // Capture top-level name, env.<envName>.name, top-level account_id, and env.<envName>.account_id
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
    } else if (fullPath.length === 1 && fullPath[0] === 'account_id') {
      const val = extractTomlStringValue(rawValue);
      if (val === null) {
        return { ok: false, error: 'Top-level Wrangler account_id must be a valid TOML string' };
      }
      topLevelAccountId = val.trim();
      allAccountIds.push(topLevelAccountId);
    } else if (fullPath.length === 3 && fullPath[0] === 'env' && fullPath[2] === 'account_id') {
      const val = extractTomlStringValue(rawValue);
      if (val === null) {
        return { ok: false, error: 'Wrangler env account_id override must be a valid TOML string' };
      }
      allAccountIds.push(val.trim());
    }
  }

  if (hasForbiddenTrigger) {
    return {
      ok: false,
      error: 'Wrangler config contains forbidden triggers/crons configuration (blocked by anti-recreation guard)',
    };
  }

  return { ok: true, topLevelName, allWorkerNames, topLevelAccountId, allAccountIds };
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

  const allAccountIds = [];
  let topLevelAccountId = '';
  let invalidAccountField = false;
  if ('account_id' in parsed) {
    if (typeof parsed.account_id !== 'string') {
      invalidAccountField = true;
    } else {
      topLevelAccountId = parsed.account_id.trim();
    }
  }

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
      if (kl === 'account_id') {
        if (typeof v !== 'string') {
          invalidAccountField = true;
        } else {
          allAccountIds.push(v.trim());
        }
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

  if (invalidAccountField) {
    return { ok: false, error: 'Wrangler JSON/JSONC account_id must be a string' };
  }

  if (hasForbiddenTrigger) {
    return {
      ok: false,
      error: 'Wrangler config contains forbidden triggers/crons configuration (blocked by anti-recreation guard)',
    };
  }

  return { ok: true, topLevelName, allWorkerNames, topLevelAccountId, allAccountIds };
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

  const acctCheck = validateAccountConsistency({
    env,
    configAccountIds: inspected.allAccountIds || [],
    requireLiveAccount: false,
  });
  if (!acctCheck.ok) {
    return acctCheck;
  }

  return {
    ok: true,
    workerName,
    configPath: resolvedConfig,
    configAccountIds: inspected.allAccountIds || [],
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

// ============================================================================
// Layer 2: Workspace Tooling & Isolated Environment Boundary (Simple by Design)
//
// Trust assumptions (explicit boundary):
// - Trusts ONLY the installed Node.js runtime (`process.execPath`) and workspace
//   packages installed inside `repoRoot` (`node_modules` via frozen lockfile).
// - NEVER derives executable paths or trusted roots from `PATH`, `HOME`,
//   `USERPROFILE`, `SYSTEMROOT`, `WINDIR`, `APPDATA`, `LOCALAPPDATA`, or
//   `npm_execpath`, and NEVER performs arbitrary executable discovery or native
//   binary fallback.
// - Explicit non-goal: does not claim defense against an already compromised
//   host OS, Node.js runtime, or installed repository workspace.
// ============================================================================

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

const ALLOWED_DISPLAY_ENV_KEYS = new Set([
  'CI',
  'FORCE_COLOR',
  'NO_COLOR',
  'TERM',
  'LANG',
  'LC_ALL',
]);

function getPathModule(platform = process.platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function normalizePath(p, platform) {
  const resolved = getPathModule(platform).resolve(p);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathContained(rootPath, targetPath, platform = process.platform, allowEqual = false) {
  const pathMod = getPathModule(platform);
  const rel = pathMod.relative(normalizePath(rootPath, platform), normalizePath(targetPath, platform));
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
 * Defensive fail-closed check ensuring subprocess execution never enables shell
 * interpolation and never directly spawns Windows batch scripts (.cmd/.bat).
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
      error: `Direct Windows batch invocation "${base}" is forbidden (causes EINVAL on Node 24+)`,
    };
  }
  return { ok: true };
}

/**
 * Resolve a workspace-installed Node.js CLI package anchored strictly inside `repoRoot`:
 * - Every candidate `node_modules` root must itself resolve via `realpathSync` inside `realpath(repoRoot)`
 *   (rejecting root-directory symlink/junction redirection escapes).
 * - Compatible with valid pnpm virtual-store symlinks inside `repoRoot/node_modules/.pnpm/...`.
 * - Rejects package/manifest/bin symlink escapes, package identity mismatches, and non-Node binaries.
 * - Fails closed immediately on any tampered candidate without silent fallthrough.
 * - Executes strictly via `execPath` (`process.execPath`) with `shell: false`.
 */
export function resolveWorkspacePackageBin({
  repoRoot = process.cwd(),
  candidateSubdirs = ['node_modules'],
  expectedPkgName,
  binName,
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
    return { ok: false, error: 'Unable to resolve repository root anchor' };
  }

  const candidateRootDirs = candidateSubdirs.map((sub) => pathMod.resolve(repoRoot, sub));
  const verifiedRealRoots = [];

  for (const rootDir of candidateRootDirs) {
    if (!pathEntryExists(rootDir, existsSync, lstatSync)) continue;
    const realRoot = safeRealpath(rootDir, realpathSync);
    if (!realRoot || !isPathContained(realRepoRoot, realRoot, platform, false)) {
      return {
        ok: false,
        error: `Workspace node_modules root escapes repository anchor: ${rootDir}`,
      };
    }
    verifiedRealRoots.push(realRoot);
  }

  if (verifiedRealRoots.length === 0) {
    return {
      ok: false,
      error: `Workspace node_modules not found inside repository anchor for "${expectedPkgName}"`,
    };
  }

  for (const rootDir of candidateRootDirs) {
    const pkgDir = pathMod.join(rootDir, expectedPkgName);
    if (!pathEntryExists(pkgDir, existsSync, lstatSync)) continue;

    const pkgJsonPath = pathMod.join(pkgDir, 'package.json');
    if (!existsSync(pkgJsonPath)) {
      return { ok: false, error: `Package manifest not found for "${expectedPkgName}"` };
    }

    const realPkgDir = safeRealpath(pkgDir, realpathSync);
    if (!realPkgDir || !verifiedRealRoots.some((r) => isPathContained(r, realPkgDir, platform, true))) {
      return {
        ok: false,
        error: `Workspace package "${expectedPkgName}" realpath escapes anchored node_modules`,
      };
    }

    const realPkgJson = safeRealpath(pathMod.join(realPkgDir, 'package.json'), realpathSync);
    if (
      !realPkgJson ||
      !isPathContained(realPkgDir, realPkgJson, platform, false) ||
      !safeIsRegularFile(realPkgJson, statSync)
    ) {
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
      return { ok: false, error: `Missing "${binName}" bin entry in "${expectedPkgName}" package.json` };
    }

    const binLexical = pathMod.resolve(realPkgDir, binRel);
    if (!isPathContained(realPkgDir, binLexical, platform, false)) {
      return { ok: false, error: `Package "${expectedPkgName}" bin path escapes package directory` };
    }

    const realBin = safeRealpath(binLexical, realpathSync);
    if (!realBin || !isPathContained(realPkgDir, realBin, platform, false) || !safeIsRegularFile(realBin, statSync)) {
      return { ok: false, error: `Package "${expectedPkgName}" bin realpath escapes package directory or is not a file` };
    }

    if (/\.(cmd|bat|ps1|exe|sh)$/i.test(realBin)) {
      return { ok: false, error: `Forbidden non-Node executable extension for "${expectedPkgName}" bin` };
    }

    const isJsExt = /\.(c?js|mjs)$/i.test(realBin);
    if (!isJsExt) {
      let firstLine = '';
      try {
        firstLine = String(readFileSync(realBin, 'utf8')).split(/\r?\n/, 1)[0].trim();
      } catch {
        firstLine = '';
      }
      if (firstLine !== '#!/usr/bin/env node') {
        return { ok: false, error: `Extensionless "${expectedPkgName}" bin must declare #!/usr/bin/env node` };
      }
    }

    const options = { shell: false };
    const safeCheck = assertSafeNonShellInvocation(execPath, options, platform);
    if (!safeCheck.ok) return safeCheck;

    return {
      ok: true,
      command: execPath,
      args: [realBin, ...args],
      options,
    };
  }

  return {
    ok: false,
    error: `Workspace package "${expectedPkgName}" not found inside anchored node_modules (run pnpm install --frozen-lockfile)`,
  };
}

export function resolveWranglerInvocation(opts = {}) {
  return resolveWorkspacePackageBin({
    ...opts,
    candidateSubdirs: ['apps/api/node_modules', 'node_modules'],
    expectedPkgName: 'wrangler',
    binName: 'wrangler',
  });
}

export function resolveDashboardBuildInvocations({
  repoRoot = process.cwd(),
  platform = process.platform,
  execPath = process.execPath,
  existsSync = fs.existsSync,
  lstatSync = fs.lstatSync,
  readFileSync = fs.readFileSync,
  realpathSync = fs.realpathSync,
  statSync = fs.statSync,
} = {}) {
  const shared = {
    repoRoot,
    candidateSubdirs: ['apps/dashboard/node_modules', 'node_modules'],
    platform,
    execPath,
    existsSync,
    lstatSync,
    readFileSync,
    realpathSync,
    statSync,
  };
  const tsc = resolveWorkspacePackageBin({
    ...shared,
    expectedPkgName: 'typescript',
    binName: 'tsc',
    args: ['-b'],
  });
  if (!tsc.ok) return tsc;

  const vite = resolveWorkspacePackageBin({
    ...shared,
    expectedPkgName: 'vite',
    binName: 'vite',
    args: ['build'],
  });
  if (!vite.ok) return vite;

  return { ok: true, steps: [tsc, vite] };
}

// Minimal explicit public build inputs actually consumed by apps/dashboard/src (DG-06).
// VITE_API_URL is intentionally excluded and rejected in production builds to enforce
// build-once deploy-anywhere instance runtime configuration (`/webbios-config.json`).
const ALLOWED_PUBLIC_BUILD_ENV_KEYS = new Set([
  'VITE_ALLOWED_MFE_ORIGINS',
  'VITE_SUPPORT_ALLOWED_ORIGINS',
  'VITE_APP_VERSION',
]);

const DASHBOARD_DOTENV_FILENAMES = [
  '.env',
  '.env.local',
  '.env.production',
  '.env.production.local',
];

function isValidCloudflareAccountId(value) {
  return /^[a-f0-9]{32}$/i.test(String(value || '').trim());
}

/**
 * Minimal explicit Cloudflare account consistency contract (generic public-safe guard;
 * zero hardcoded private account IDs — operator/governance authorization supplies
 * `WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_ACCOUNT_ID` at runtime):
 * - Validates 32-hex format for every supplied account ID (`WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID`,
 *   `CLOUDFLARE_ACCOUNT_ID`, and any Wrangler config `account_id` / `[env.*].account_id`).
 * - Rejects conflicting `account_id` overrides inside Wrangler config and rejects any mismatch
 *   between approved account, runtime target account, and config account_id (never prints raw IDs).
 * - On live deploys (`requireLiveAccount: true`), requires BOTH approved and target account IDs
 *   to be present, valid 32-hex, and identical (OAuth fallback disabled).
 */
export function validateAccountConsistency({
  env = process.env,
  configAccountIds = [],
  requireLiveAccount = false,
} = {}) {
  const approvedId = String(env?.WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID || '').trim();
  const targetId = String(env?.CLOUDFLARE_ACCOUNT_ID || '').trim();

  if (approvedId && !isValidCloudflareAccountId(approvedId)) {
    return {
      ok: false,
      error: 'Invalid WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID format (32-hex account ID required)',
    };
  }
  if (targetId && !isValidCloudflareAccountId(targetId)) {
    return {
      ok: false,
      error: 'Invalid CLOUDFLARE_ACCOUNT_ID format (32-hex account ID required; OAuth fallback is disabled)',
    };
  }

  const normalizedConfigIds = [];
  for (const rawId of configAccountIds || []) {
    const id = String(rawId || '').trim();
    if (!isValidCloudflareAccountId(id)) {
      return {
        ok: false,
        error: 'Wrangler config declares an invalid account_id (must be a 32-hex Cloudflare account ID)',
      };
    }
    normalizedConfigIds.push(id.toLowerCase());
  }

  if (new Set(normalizedConfigIds).size > 1) {
    return {
      ok: false,
      error: 'Wrangler config declares conflicting account_id overrides across sections/environments',
    };
  }

  if (requireLiveAccount) {
    if (!approvedId) {
      return {
        ok: false,
        error: 'Missing required WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID for live deploy (OAuth fallback is disabled)',
      };
    }
    if (!targetId) {
      return {
        ok: false,
        error: 'Missing required CLOUDFLARE_ACCOUNT_ID for live deploy (OAuth fallback is disabled)',
      };
    }
  }

  if (approvedId && targetId && approvedId.toLowerCase() !== targetId.toLowerCase()) {
    return {
      ok: false,
      error: 'Account mismatch: CLOUDFLARE_ACCOUNT_ID does not match WEBBIOS_APPROVED_CLOUDFLARE_ACCOUNT_ID',
    };
  }

  const expectedId = (approvedId || targetId).toLowerCase();
  if (expectedId && normalizedConfigIds.length > 0 && normalizedConfigIds[0] !== expectedId) {
    return {
      ok: false,
      error: 'Account override blocked: Wrangler config account_id does not match approved/target Cloudflare account',
    };
  }

  return {
    ok: true,
    accountId: expectedId || normalizedConfigIds[0] || '',
  };
}

function collectDeploymentTokenValues(env) {
  const tokens = [];
  for (const [k, v] of Object.entries(env || {})) {
    if (typeof v !== 'string') continue;
    const upper = k.toUpperCase();
    if (/(?:CLOUDFLARE|CF).*TOKEN|WEBBIOS_CLOUDFLARE_API_TOKEN/.test(upper)) {
      const trimmed = v.trim();
      if (trimmed.length >= 8) tokens.push(trimmed);
    }
  }
  return tokens;
}

function containsSecretMaterial(value, deployTokens) {
  const s = String(value || '');
  if (!s) return false;
  for (const tok of deployTokens) {
    if (s.includes(tok)) return true;
  }
  return /(?:^|\s)(?:Bearer\s+\S{8,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/i.test(s);
}

/**
 * Fail-closed public dotenv input contract for Vite build inputs inside `dashboardDir` (DG-06):
 * - Deny-by-default: ONLY keys in `ALLOWED_PUBLIC_BUILD_ENV_KEYS` are permitted.
 * - Rejects `export` prefixes, variable expansion (`$VAR` / `${VAR}`), backticks, backslash
 *   escapes, unclosed/multiline quotes, inline unquoted comments, and malformed lines.
 * - Rejects any allowlisted public key whose value carries deployment token/secret material.
 * - Never prints file contents, token values, or raw dotenv values in error messages.
 */
export function inspectDashboardBuildDotenvFiles({
  dashboardDir,
  env = process.env,
  existsSync = fs.existsSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const deployTokens = collectDeploymentTokenValues(env);
  const checkedFiles = [];

  for (const fileName of DASHBOARD_DOTENV_FILENAMES) {
    const filePath = path.join(dashboardDir, fileName);
    if (!existsSync(filePath)) continue;
    checkedFiles.push(fileName);

    let content = '';
    try {
      content = String(readFileSync(filePath, 'utf8'));
    } catch {
      return {
        ok: false,
        error: `Unable to read dashboard dotenv file "${fileName}" for build-input verification`,
      };
    }

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const rawLine = i === 0 ? lines[i].replace(/^\uFEFF/, '') : lines[i];
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;

      if (/^export(?:\s|$)/i.test(line)) {
        return {
          ok: false,
          error: `Dashboard dotenv file "${fileName}" line ${lineNo}: unsupported "export" syntax is forbidden`,
        };
      }

      const eq = line.indexOf('=');
      if (eq === -1) {
        return {
          ok: false,
          error: `Dashboard dotenv file "${fileName}" line ${lineNo}: malformed dotenv entry`,
        };
      }

      const rawKey = line.slice(0, eq);
      if (/\s/.test(rawKey) || !/^[A-Z][A-Z0-9_]*$/.test(rawKey)) {
        return {
          ok: false,
          error: `Dashboard dotenv file "${fileName}" line ${lineNo}: unsupported dotenv key syntax`,
        };
      }

      if (!ALLOWED_PUBLIC_BUILD_ENV_KEYS.has(rawKey)) {
        return {
          ok: false,
          error: `Dashboard dotenv file "${fileName}" line ${lineNo}: unallowlisted key "${rawKey}" (only explicit public dashboard keys are allowed)`,
        };
      }

      const rawVal = line.slice(eq + 1).trim();
      if (rawVal.includes('$')) {
        return {
          ok: false,
          error: `Dashboard dotenv file "${fileName}" line ${lineNo}: variable expansion syntax ("$") is forbidden`,
        };
      }
      if (rawVal.includes('`') || rawVal.includes('\\')) {
        return {
          ok: false,
          error: `Dashboard dotenv file "${fileName}" line ${lineNo}: unsupported backtick or escape syntax is forbidden`,
        };
      }

      let val = rawVal;
      if (rawVal.startsWith('"')) {
        if (rawVal.length < 2 || !rawVal.endsWith('"') || rawVal.slice(1, -1).includes('"')) {
          return {
            ok: false,
            error: `Dashboard dotenv file "${fileName}" line ${lineNo}: unterminated or malformed double-quoted value`,
          };
        }
        val = rawVal.slice(1, -1);
      } else if (rawVal.startsWith("'")) {
        if (rawVal.length < 2 || !rawVal.endsWith("'") || rawVal.slice(1, -1).includes("'")) {
          return {
            ok: false,
            error: `Dashboard dotenv file "${fileName}" line ${lineNo}: unterminated or malformed single-quoted value`,
          };
        }
        val = rawVal.slice(1, -1);
      } else if (rawVal.includes('"') || rawVal.includes("'") || rawVal.includes('#')) {
        return {
          ok: false,
          error: `Dashboard dotenv file "${fileName}" line ${lineNo}: unsupported quote or inline comment syntax in unquoted value`,
        };
      }

      if (containsSecretMaterial(val, deployTokens)) {
        return {
          ok: false,
          error: `Dashboard dotenv file "${fileName}" line ${lineNo}: key "${rawKey}" carries deployment token or secret material`,
        };
      }
    }
  }

  return { ok: true, checkedFiles };
}

/**
 * Construct a minimal, isolated child process environment from scratch:
 * - Zero inheritance of caller `PATH`, `HOME`, `USERPROFILE`, `SYSTEMROOT`, `WINDIR`,
 *   `APPDATA`, `LOCALAPPDATA`, `npm_execpath`, `NODE_OPTIONS`, or ambient secrets.
 * - Pins all temp/home/config directories (`TEMP`, `TMP`, `TMPDIR`, `HOME`, `USERPROFILE`,
 *   `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`, `WRANGLER_HOME`) to `isolatedDir` so
 *   Wrangler cannot fall back to cached host OAuth sessions.
 * - `dashboard-build`: strips all Cloudflare credentials; allows ONLY the minimal explicit
 *   public `ALLOWED_PUBLIC_BUILD_ENV_KEYS` and fails closed if any value carries a deploy token.
 * - `wrangler-deploy`: clears credentials on `--dry-run`; fails closed on live deploy unless
 *   explicit API token, approved account, target account, and config account_id all agree.
 */
export function buildIsolatedChildEnv({
  env = process.env,
  mode,
  isDryRun = false,
  isolatedDir = '',
  configAccountIds = [],
} = {}) {
  const iso = String(isolatedDir || '').trim();
  if (!iso) {
    return { ok: false, error: 'Isolated temporary directory is required for child process execution' };
  }

  const sanitized = {
    TEMP: iso,
    TMP: iso,
    TMPDIR: iso,
    HOME: iso,
    USERPROFILE: iso,
    APPDATA: iso,
    LOCALAPPDATA: iso,
    XDG_CONFIG_HOME: iso,
    WRANGLER_HOME: iso,
    WRANGLER_SEND_METRICS: 'false',
  };

  const deployTokens = mode === 'dashboard-build' ? collectDeploymentTokenValues(env) : [];

  for (const [k, v] of Object.entries(env || {})) {
    if (typeof v !== 'string') continue;
    const upper = k.toUpperCase();
    if (ALLOWED_DISPLAY_ENV_KEYS.has(upper)) {
      sanitized[upper] = v;
      continue;
    }
    if (mode === 'dashboard-build' && ALLOWED_PUBLIC_BUILD_ENV_KEYS.has(k)) {
      if (containsSecretMaterial(v, deployTokens)) {
        return {
          ok: false,
          error: `Public build variable "${k}" must not contain deployment token or secret material`,
        };
      }
      sanitized[k] = v;
    }
  }

  if (mode === 'dashboard-build') {
    sanitized.NODE_ENV = 'production';
    return { ok: true, env: sanitized };
  }

  if (mode === 'wrangler-deploy') {
    if (isDryRun) {
      sanitized.CLOUDFLARE_API_TOKEN = '';
      sanitized.CLOUDFLARE_ACCOUNT_ID = '';
      return { ok: true, env: sanitized };
    }

    const token = String(env?.WEBBIOS_CLOUDFLARE_API_TOKEN || env?.CLOUDFLARE_API_TOKEN || '').trim();
    if (!token) {
      return {
        ok: false,
        error: 'Missing required Cloudflare API token (OAuth fallback is disabled)',
      };
    }

    const acctRes = validateAccountConsistency({
      env,
      configAccountIds,
      requireLiveAccount: true,
    });
    if (!acctRes.ok) {
      return acctRes;
    }

    sanitized.CLOUDFLARE_API_TOKEN = token;
    sanitized.CLOUDFLARE_ACCOUNT_ID = acctRes.accountId;
    return { ok: true, env: sanitized };
  }

  return { ok: false, error: `Unsupported isolated child env mode: "${String(mode)}"` };
}

export function buildApiDeployPlan({
  env = process.env,
  extraArgs = [],
  repoRoot = process.cwd(),
  platform = process.platform,
  execPath = process.execPath,
} = {}) {
  const check = validateApiDeployGuard({ env, extraArgs, repoRoot });
  if (!check.ok) return check;

  const deployInvocation = resolveWranglerInvocation({
    repoRoot,
    args: ['deploy', '--minify', '--config', check.configPath, '--name', check.workerName, ...extraArgs],
    platform,
    execPath,
  });
  if (!deployInvocation.ok) return deployInvocation;

  return {
    ok: true,
    workerName: check.workerName,
    configPath: check.configPath,
    configAccountIds: check.configAccountIds || [],
    isDryRun: extraArgs.includes('--dry-run'),
    deployCwd: path.join(repoRoot, 'apps/api'),
    deployInvocation,
  };
}

export function buildDashboardDeployPlan({
  env = process.env,
  extraArgs = [],
  repoRoot = process.cwd(),
  platform = process.platform,
  execPath = process.execPath,
} = {}) {
  const check = validateDashboardDeployGuard({ env, extraArgs });
  if (!check.ok) return check;

  const buildCwd = path.join(repoRoot, 'apps/dashboard');
  const dotenvCheck = inspectDashboardBuildDotenvFiles({ dashboardDir: buildCwd, env });
  if (!dotenvCheck.ok) return dotenvCheck;

  const buildRes = resolveDashboardBuildInvocations({ repoRoot, platform, execPath });
  if (!buildRes.ok) return buildRes;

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
    buildCwd,
    buildSteps: buildRes.steps,
    deployCwd: repoRoot,
    deployInvocation,
  };
}

// ============================================================================
// Layer 3: Controlled Execution & Guaranteed Cleanup (No process.exit in try)
// ============================================================================

export function withIsolatedTempDir(fn, { baseDir = os.tmpdir(), prefix = 'wb-deploy-iso-' } = {}) {
  const dir = fs.mkdtempSync(path.join(baseDir, prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

export function runCli({
  argv = process.argv,
  env = process.env,
  repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  tempBaseDir = os.tmpdir(),
} = {}) {
  const [, , mode, ...extraArgs] = argv;

  if (mode === 'api') {
    const plan = buildApiDeployPlan({ env, extraArgs, repoRoot });
    if (!plan.ok) {
      console.error(`[deploy-guard] BLOCKED: ${plan.error}`);
      return 1;
    }
    return withIsolatedTempDir(
      (isolatedDir) => {
        const envRes = buildIsolatedChildEnv({
          env,
          mode: 'wrangler-deploy',
          isDryRun: plan.isDryRun,
          isolatedDir,
          configAccountIds: plan.configAccountIds,
        });
        if (!envRes.ok) {
          console.error(`[deploy-guard] BLOCKED: ${envRes.error}`);
          return 1;
        }
        return runSafeSpawn(plan.deployInvocation, plan.deployCwd, envRes.env);
      },
      { baseDir: tempBaseDir }
    );
  }

  if (mode === 'dashboard') {
    const dashGuard = validateDashboardDeployGuard({ env, extraArgs });
    if (!dashGuard.ok) {
      console.error(`[deploy-guard] BLOCKED: ${dashGuard.error}`);
      return 1;
    }
    return withIsolatedTempDir(
      (isolatedDir) => {
        const deployEnvRes = buildIsolatedChildEnv({
          env,
          mode: 'wrangler-deploy',
          isDryRun: false,
          isolatedDir,
        });
        if (!deployEnvRes.ok) {
          console.error(`[deploy-guard] BLOCKED: ${deployEnvRes.error}`);
          return 1;
        }
        const plan = buildDashboardDeployPlan({ env, extraArgs, repoRoot });
        if (!plan.ok) {
          console.error(`[deploy-guard] BLOCKED: ${plan.error}`);
          return 1;
        }
        const buildEnvRes = buildIsolatedChildEnv({
          env,
          mode: 'dashboard-build',
          isolatedDir,
        });
        if (!buildEnvRes.ok) {
          console.error(`[deploy-guard] BLOCKED: ${buildEnvRes.error}`);
          return 1;
        }
        for (const step of plan.buildSteps) {
          const status = runSafeSpawn(step, plan.buildCwd, buildEnvRes.env);
          if (status !== 0) return status;
        }
        return runSafeSpawn(plan.deployInvocation, plan.deployCwd, deployEnvRes.env);
      },
      { baseDir: tempBaseDir }
    );
  }

  console.error('[deploy-guard] BLOCKED: usage: node tools/deploy-guard.mjs <api|dashboard>');
  return 1;
}

const isDirectExecution =
  !process.env.NODE_TEST_CONTEXT &&
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectExecution) {
  process.exitCode = runCli();
}
