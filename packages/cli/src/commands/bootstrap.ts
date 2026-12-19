import chalk from 'chalk';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { canonicalJsonSerialize } from './apply-plan';

const INSTANCE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,63}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const DNS_HOSTNAME_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const FREE_WORKER_SUFFIX = `.${['workers', 'dev'].join('.')}`;
const FREE_PAGES_SUFFIX = `.${['pages', 'dev'].join('.')}`;
const PRIVATE_JWK_FIELDS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'k', 'oth'] as const;

export type BootstrapDomainMode = 'free_domain' | 'custom_domain';

export interface BootstrapOptions {
  instanceId?: string;
  domainMode?: BootstrapDomainMode;
  adminOrigin?: string;
  apiBaseUrl?: string;
  dashboardReleaseDigest?: string;
  coreReleaseDigest?: string;
  configVersion?: number;
  outDir?: string;
  overwrite?: boolean;
  planOnly?: boolean;
  cwd?: string;
}

export interface MigrationDigestEntry {
  filename: string;
  sha256: string;
  bytes: number;
}

export interface BootstrapOverlayPayload {
  schemaVersion: '1.0.0';
  instanceId: string;
  domainMode: BootstrapDomainMode;
  adminOrigin: string;
  apiBaseUrl: string;
  configVersion: number;
  issuedAt: string;
  dashboardReleaseDigest: string;
  coreReleaseDigest?: string;
  overlayDigest: string;
}

export interface BootstrapResult {
  ok: true;
  exitCode: 0;
  executionStatus: 'PLAN_ONLY_NO_FILES_WRITTEN' | 'LOCAL_OVERLAY_GENERATED';
  instanceId: string;
  domainMode: BootstrapDomainMode;
  adminOrigin: string;
  apiOrigin: string;
  apiBaseUrl: string;
  overlayDigest: string;
  overlayConfig: BootstrapOverlayPayload;
  pagesHeaders: string;
  migrationsDir: string | null;
  migrations: MigrationDigestEntry[];
  outputDir: string | null;
  filesWritten: string[];
  generatedKeyKids: {
    delegationIssuer: string | null;
    receiptSigner: string | null;
  };
  safetyInvariants: {
    httpSeedEndpointDisabled: true;
    httpSetupOwnerDisabled: true;
    privateKeysPrintedToStdout: false;
    cloudflareExecuted: false;
    remoteMigrationsExecuted: false;
  };
}

function sha256Hex(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function normalizePathForCompare(p: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = path.resolve(p);
  const parsed = path.parse(resolved);
  const trimmed =
    resolved.length > parsed.root.length ? resolved.replace(/[\\/]+$/, '') : resolved;
  return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === code);
}

/**
 * Walk every existing path component from filesystem root to `targetPath` using `lstatSync`
 * (never `existsSync`, so dangling symlinks and Windows junctions/reparse points are caught).
 */
export function assertNoSymlinkOrReparseInChain(
  rawPath: string,
  options: { mustBeDirIfExists?: boolean; platform?: NodeJS.Platform } = {}
): string {
  const platform = options.platform ?? process.platform;
  if (!rawPath || rawPath.includes('\0')) {
    throw new Error('BOOTSTRAP_UNSAFE_PATH: Path is empty or contains NUL byte');
  }
  if (/^\\\\[?.]\\|^\\\\[^\\]/.test(rawPath)) {
    throw new Error('BOOTSTRAP_UNSAFE_PATH: Device, extended-length, and UNC paths are forbidden');
  }
  const resolved = path.resolve(rawPath);
  const parsed = path.parse(resolved);
  if (!parsed.root || resolved === parsed.root) {
    throw new Error('BOOTSTRAP_UNSAFE_PATH: Refusing to target filesystem root directory');
  }

  const relFromRoot = resolved.slice(parsed.root.length);
  const segments = relFromRoot.split(/[\\/]+/).filter(Boolean);
  let current = parsed.root;

  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]);
    const isFinal = i === segments.length - 1;
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) {
        break;
      }
      throw new Error(`BOOTSTRAP_PATH_STAT_FAILED: Unable to inspect path component "${current}"`);
    }

    if (st.isSymbolicLink()) {
      throw new Error(`BOOTSTRAP_SYMLINK_FORBIDDEN: Refusing symlink or reparse point in path "${current}"`);
    }

    let realCurrent: string;
    try {
      realCurrent = fs.realpathSync.native(current);
    } catch {
      throw new Error(`BOOTSTRAP_UNSAFE_PATH: Unable to resolve canonical realpath for "${current}"`);
    }
    if (normalizePathForCompare(realCurrent, platform) !== normalizePathForCompare(current, platform)) {
      throw new Error(`BOOTSTRAP_REPARSE_FORBIDDEN: Canonical path mismatch detected at "${current}"`);
    }

    if ((!isFinal || options.mustBeDirIfExists) && !st.isDirectory()) {
      throw new Error(`BOOTSTRAP_UNSAFE_PATH_TYPE: Expected regular directory at "${current}"`);
    }
  }

  return resolved;
}

function assertContainedInsideRoot(
  canonicalRootDir: string,
  candidatePath: string,
  platform: NodeJS.Platform = process.platform
): void {
  const normRoot = normalizePathForCompare(canonicalRootDir, platform);
  const normCandidate = normalizePathForCompare(candidatePath, platform);
  const sep = platform === 'win32' ? '\\' : path.sep;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  if (normCandidate !== normRoot && !normCandidate.startsWith(prefix)) {
    throw new Error(`BOOTSTRAP_CONTAINMENT_VIOLATION: Target path escapes canonical output directory`);
  }
}

/**
 * Enforce and verify restrictive permissions on an open private-key file descriptor.
 * - On POSIX: executes `fchmodSync(fd, expectedMode)` (never ignoring errors) and verifies via
 *   `fstatSync(fd)` that the handle is a regular file with `nlink === 1` and exact mode bits (`0o600`).
 * - On Windows (`win32`): fails closed (`BOOTSTRAP_WINDOWS_ACL_UNVERIFIABLE`) because Node.js `fs`
 *   cannot enforce or verify NTFS ACLs without spawning OS subprocesses.
 */
export function verifyRestrictiveFilePermissions(params: {
  fd: number;
  filePath: string;
  expectedMode: number;
  platform?: NodeJS.Platform;
  fchmodSyncImpl?: (fd: number, mode: number) => void;
  fstatSyncImpl?: (fd: number) => Pick<fs.Stats, 'isFile' | 'mode' | 'nlink'>;
}): void {
  const platform = params.platform ?? process.platform;
  if (platform === 'win32') {
    throw new Error(
      'BOOTSTRAP_WINDOWS_ACL_UNVERIFIABLE: Pure Node.js fs cannot enforce or verify restrictive NTFS ACLs for private keys on Windows; use --plan-only on Windows or generate private key files on a POSIX host with verified 0600 permissions.'
    );
  }
  const fchmod = params.fchmodSyncImpl ?? fs.fchmodSync;
  const fstat = params.fstatSyncImpl ?? fs.fstatSync;
  try {
    fchmod(params.fd, params.expectedMode);
  } catch (err) {
    throw new Error(
      `BOOTSTRAP_KEY_PERMISSION_UNVERIFIED: Failed to apply restrictive mode 0${params.expectedMode.toString(8)} on "${path.basename(params.filePath)}": ${err instanceof Error ? err.message : 'chmod error'}`
    );
  }
  const st = fstat(params.fd);
  if (!st.isFile()) {
    throw new Error(`BOOTSTRAP_UNSAFE_PATH_TYPE: Target "${path.basename(params.filePath)}" is not a regular file`);
  }
  if (st.nlink !== 1) {
    throw new Error(`BOOTSTRAP_HARDLINK_FORBIDDEN: Private key file "${path.basename(params.filePath)}" must not have multiple hardlinks`);
  }
  const actualMode = st.mode & 0o777;
  if (actualMode !== params.expectedMode || (actualMode & 0o077) !== 0) {
    throw new Error(
      `BOOTSTRAP_KEY_PERMISSION_UNVERIFIED: Verified mode 0${actualMode.toString(8)} does not match required 0${params.expectedMode.toString(8)} on "${path.basename(params.filePath)}"`
    );
  }
}

function preflightBootstrapOutputTree(
  resolvedOutDir: string,
  relPaths: readonly string[],
  overwrite: boolean,
  platform: NodeJS.Platform = process.platform
): void {
  assertNoSymlinkOrReparseInChain(resolvedOutDir, { mustBeDirIfExists: true, platform });

  for (const rel of relPaths) {
    if (path.isAbsolute(rel) || rel.split(/[\\/]+/).some((seg) => seg === '..' || seg === '.' || seg === '')) {
      throw new Error(`BOOTSTRAP_UNSAFE_PATH: Invalid relative output path "${rel}"`);
    }
    const targetPath = path.resolve(resolvedOutDir, rel);
    assertContainedInsideRoot(resolvedOutDir, targetPath, platform);

    const relSegments = rel.split(/[\\/]+/);
    let cur = resolvedOutDir;
    for (let i = 0; i < relSegments.length; i++) {
      cur = path.join(cur, relSegments[i]);
      const isFileLeaf = i === relSegments.length - 1;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cur);
      } catch (err) {
        if (isErrnoCode(err, 'ENOENT')) {
          break;
        }
        throw new Error(`BOOTSTRAP_PATH_STAT_FAILED: Unable to inspect "${cur}"`);
      }
      if (st.isSymbolicLink()) {
        throw new Error(`BOOTSTRAP_SYMLINK_FORBIDDEN: Refusing to traverse or write through symlink "${cur}"`);
      }
      if (!isFileLeaf) {
        if (!st.isDirectory()) {
          throw new Error(`BOOTSTRAP_UNSAFE_PATH_TYPE: Expected directory at "${cur}"`);
        }
        const realCur = fs.realpathSync.native(cur);
        assertContainedInsideRoot(resolvedOutDir, realCur, platform);
      } else {
        if (!st.isFile()) {
          throw new Error(`BOOTSTRAP_UNSAFE_PATH_TYPE: Target "${cur}" exists and is not a regular file`);
        }
        if (st.nlink > 1) {
          throw new Error(`BOOTSTRAP_HARDLINK_FORBIDDEN: Refusing to write to hardlinked file "${cur}"`);
        }
        if (!overwrite) {
          throw new Error(`BOOTSTRAP_FILE_EXISTS: Refusing to overwrite existing file without --overwrite: ${cur}`);
        }
      }
    }
  }
}

function ensureSafeDirectoryChain(
  resolvedOutDir: string,
  canonicalOutDir: string,
  relDir: string,
  isSecretDir: boolean,
  platform: NodeJS.Platform = process.platform
): string {
  const segments = relDir ? relDir.split(/[\\/]+/).filter(Boolean) : [];
  let cur = resolvedOutDir;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    const dirMode = isSecretDir ? 0o700 : 0o755;
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (!isErrnoCode(err, 'ENOENT')) {
        throw new Error(`BOOTSTRAP_PATH_STAT_FAILED: Unable to inspect directory "${cur}"`);
      }
    }
    if (!st) {
      fs.mkdirSync(cur, { mode: dirMode });
      st = fs.lstatSync(cur);
    }
    if (st.isSymbolicLink()) {
      throw new Error(`BOOTSTRAP_SYMLINK_FORBIDDEN: Refusing symlink directory "${cur}"`);
    }
    if (!st.isDirectory()) {
      throw new Error(`BOOTSTRAP_UNSAFE_PATH_TYPE: Expected regular directory at "${cur}"`);
    }
    const realCur = fs.realpathSync.native(cur);
    assertContainedInsideRoot(canonicalOutDir, realCur, platform);
    if (isSecretDir && platform !== 'win32') {
      try {
        fs.chmodSync(cur, 0o700);
      } catch (err) {
        throw new Error(
          `BOOTSTRAP_KEY_PERMISSION_UNVERIFIED: Failed to lock down secrets directory mode 0700: ${err instanceof Error ? err.message : 'chmod error'}`
        );
      }
      const checked = fs.lstatSync(cur);
      if ((checked.mode & 0o777) !== 0o700) {
        throw new Error(
          `BOOTSTRAP_KEY_PERMISSION_UNVERIFIED: Secrets directory mode 0${(checked.mode & 0o777).toString(8)} is not 0700`
        );
      }
    }
  }
  return cur;
}

/**
 * Race-safe exclusive file write with realpath containment, symlink/dangling/hardlink rejection,
 * and fail-closed verified restrictive permissions on private key files.
 */
export function writeFileExclusivelyVerified(params: {
  rootDir: string;
  canonicalRootDir: string;
  relPath: string;
  content: string;
  mode: number;
  isPrivateKey: boolean;
  overwrite: boolean;
  platform?: NodeJS.Platform;
}): string {
  const platform = params.platform ?? process.platform;
  if (params.isPrivateKey && platform === 'win32') {
    throw new Error(
      'BOOTSTRAP_WINDOWS_ACL_UNVERIFIABLE: Pure Node.js fs cannot enforce or verify restrictive NTFS ACLs for private keys on Windows; use --plan-only on Windows or generate private key files on a POSIX host with verified 0600 permissions.'
    );
  }

  const relDir = path.dirname(params.relPath);
  const parentDir = ensureSafeDirectoryChain(
    params.rootDir,
    params.canonicalRootDir,
    relDir === '.' ? '' : relDir,
    params.isPrivateKey,
    platform
  );
  const fileName = path.basename(params.relPath);
  const targetPath = path.join(parentDir, fileName);
  assertContainedInsideRoot(params.canonicalRootDir, fs.realpathSync.native(parentDir), platform);

  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const exclusiveFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollowFlag;

  const inspectExistingTarget = (): fs.Stats | null => {
    try {
      return fs.lstatSync(targetPath);
    } catch (err) {
      if (isErrnoCode(err, 'ENOENT')) return null;
      throw new Error(`BOOTSTRAP_PATH_STAT_FAILED: Unable to inspect target "${fileName}"`);
    }
  };

  const existing = inspectExistingTarget();
  if (existing) {
    if (existing.isSymbolicLink()) {
      throw new Error(`BOOTSTRAP_SYMLINK_FORBIDDEN: Refusing to write through symlink "${targetPath}"`);
    }
    if (!existing.isFile()) {
      throw new Error(`BOOTSTRAP_UNSAFE_PATH_TYPE: Existing target "${targetPath}" is not a regular file`);
    }
    if (existing.nlink > 1) {
      throw new Error(`BOOTSTRAP_HARDLINK_FORBIDDEN: Refusing to write to hardlinked file "${targetPath}"`);
    }
    if (!params.overwrite) {
      throw new Error(`BOOTSTRAP_FILE_EXISTS: Refusing to overwrite existing file without --overwrite: ${targetPath}`);
    }
  }

  const writePath = params.overwrite
    ? path.join(parentDir, `.${fileName}.tmp-${crypto.randomBytes(8).toString('hex')}`)
    : targetPath;

  let fd: number | null = null;
  let createdWritePath = false;
  try {
    try {
      fd = fs.openSync(writePath, exclusiveFlags, params.mode);
      createdWritePath = true;
    } catch (err) {
      if (isErrnoCode(err, 'EEXIST')) {
        throw new Error(`BOOTSTRAP_FILE_EXISTS: Atomic exclusive create refused existing path "${targetPath}"`);
      }
      if (isErrnoCode(err, 'ELOOP')) {
        throw new Error(`BOOTSTRAP_SYMLINK_FORBIDDEN: OS refused symlink traversal at "${targetPath}"`);
      }
      throw err;
    }

    fs.writeSync(fd, params.content, undefined, 'utf8');
    if (params.isPrivateKey) {
      verifyRestrictiveFilePermissions({
        fd,
        filePath: targetPath,
        expectedMode: params.mode,
        platform,
      });
    } else if (platform !== 'win32') {
      fs.fchmodSync(fd, params.mode);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    if (params.overwrite) {
      const recheck = inspectExistingTarget();
      if (recheck) {
        if (recheck.isSymbolicLink()) {
          throw new Error(`BOOTSTRAP_SYMLINK_FORBIDDEN: Symlink appeared before replace at "${targetPath}"`);
        }
        if (!recheck.isFile()) {
          throw new Error(`BOOTSTRAP_UNSAFE_PATH_TYPE: Non-file appeared before replace at "${targetPath}"`);
        }
        if (recheck.nlink > 1) {
          throw new Error(`BOOTSTRAP_HARDLINK_FORBIDDEN: Hardlinked file appeared before replace at "${targetPath}"`);
        }
      }
      fs.renameSync(writePath, targetPath);
      createdWritePath = false;
    }

    const finalStat = fs.lstatSync(targetPath);
    if (finalStat.isSymbolicLink() || !finalStat.isFile()) {
      throw new Error(`BOOTSTRAP_UNSAFE_PATH_TYPE: Final written path is not a regular non-symlink file`);
    }
    assertContainedInsideRoot(params.canonicalRootDir, fs.realpathSync.native(targetPath), platform);
    return targetPath;
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error during cleanup
      }
    }
    if (createdWritePath) {
      try {
        fs.unlinkSync(writePath);
      } catch {
        // best-effort cleanup of incomplete/unverified created file
      }
    }
    throw err;
  }
}

function parseHttpsOrigin(raw: string, label: string): URL {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\\]/.test(trimmed)) {
    throw new Error(`${label} contains illegal characters`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label} must be a valid HTTPS origin`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.origin !== trimmed) {
    throw new Error(`${label} must be an exact HTTPS origin without credentials, path, query, or hash`);
  }
  if (!DNS_HOSTNAME_RE.test(parsed.hostname.toLowerCase())) {
    throw new Error(`${label} host must be a valid public DNS hostname`);
  }
  return parsed;
}

function parseCanonicalApiBaseUrl(raw: string): { apiBaseUrl: string; apiOrigin: string; hostname: string } {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\\]/.test(trimmed) || trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error('apiBaseUrl must be a canonical HTTPS URL without query, fragment, or control characters');
  }
  if (/%(?:2f|5c|2e|00)/i.test(trimmed)) {
    throw new Error('apiBaseUrl must not contain encoded path separators');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('apiBaseUrl is not a valid URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('apiBaseUrl must use HTTPS with zero embedded credentials');
  }
  if (parsed.pathname !== '/v1/admin') {
    throw new Error('apiBaseUrl pathname must be strictly "/v1/admin"');
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!DNS_HOSTNAME_RE.test(hostname)) {
    throw new Error('apiBaseUrl host must be a valid public DNS hostname');
  }
  return {
    apiBaseUrl: `${parsed.origin}/v1/admin`,
    apiOrigin: parsed.origin,
    hostname,
  };
}

function validateDomainModeHosts(domainMode: BootstrapDomainMode, adminHost: string, apiHost: string): void {
  const adminIsFreePages =
    adminHost.endsWith(FREE_PAGES_SUFFIX) && adminHost.length > FREE_PAGES_SUFFIX.length;
  const adminIsFreeWorker =
    adminHost.endsWith(FREE_WORKER_SUFFIX) && adminHost.length > FREE_WORKER_SUFFIX.length;
  const apiIsFreeWorker =
    apiHost.endsWith(FREE_WORKER_SUFFIX) && apiHost.length > FREE_WORKER_SUFFIX.length;
  const apiIsFreePages =
    apiHost.endsWith(FREE_PAGES_SUFFIX) && apiHost.length > FREE_PAGES_SUFFIX.length;

  if (domainMode === 'free_domain') {
    if (!adminIsFreePages || !apiIsFreeWorker) {
      throw new Error(
        'DOMAIN_MODE_HOST_MISMATCH: free_domain mode requires default Pages adminOrigin and default Workers apiBaseUrl'
      );
    }
    return;
  }

  if (adminIsFreePages || adminIsFreeWorker || apiIsFreeWorker || apiIsFreePages) {
    throw new Error(
      'DOMAIN_MODE_HOST_MISMATCH: custom_domain mode forbids default free provider hostnames'
    );
  }
}

export function buildBootstrapPagesHeaders(apiOrigin: string): string {
  const parsed = parseHttpsOrigin(apiOrigin, 'apiOrigin');
  return [
    '/webbios-config.json',
    '  Cache-Control: no-store, must-revalidate',
    '  Pragma: no-cache',
    '  X-Content-Type-Options: nosniff',
    '',
    '/*',
    `  Content-Security-Policy: default-src 'self'; script-src 'self' ${parsed.origin}; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' ${parsed.origin}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`,
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    '',
  ].join('\n');
}

export function inventoryCoreMigrations(workspaceDir: string): {
  migrationsDir: string | null;
  migrations: MigrationDigestEntry[];
} {
  const candidate = path.join(workspaceDir, 'apps', 'api', 'migrations');
  if (!fs.existsSync(candidate)) {
    return { migrationsDir: null, migrations: [] };
  }
  const stat = fs.lstatSync(candidate);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error('apps/api/migrations must be a regular directory');
  }
  const files = fs
    .readdirSync(candidate)
    .filter((name) => name.endsWith('.sql'))
    .sort((a, b) => a.localeCompare(b));

  const migrations: MigrationDigestEntry[] = files.map((filename) => {
    const full = path.join(candidate, filename);
    const fstat = fs.lstatSync(full);
    if (fstat.isSymbolicLink() || !fstat.isFile()) {
      throw new Error(`Migration entry must be a regular file: ${filename}`);
    }
    const content = fs.readFileSync(full);
    return {
      filename,
      sha256: sha256Hex(content),
      bytes: content.byteLength,
    };
  });

  return { migrationsDir: candidate, migrations };
}

function generateEs256KeyPair(prefix: string): {
  kid: string;
  publicJwk: Record<string, unknown>;
  privateJwk: Record<string, unknown>;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rawPublic = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const rawPrivate = privateKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const thumbSeed = canonicalJsonSerialize({
    crv: rawPublic.crv,
    kty: rawPublic.kty,
    x: rawPublic.x,
    y: rawPublic.y,
  });
  const kid = `${prefix}-${sha256Hex(thumbSeed).slice(0, 12)}`;

  const publicJwk: Record<string, unknown> = {
    ...rawPublic,
    kid,
    alg: 'ES256',
    use: 'sig',
  };
  for (const field of PRIVATE_JWK_FIELDS) {
    delete publicJwk[field];
  }

  const privateJwk: Record<string, unknown> = {
    ...rawPrivate,
    kid,
    alg: 'ES256',
    use: 'sig',
  };

  return { kid, publicJwk, privateJwk };
}

/**
 * Offline operator bootstrap generator for a single WebbiOS Core instance.
 *
 * - Strictly offline: zero Cloudflare API calls, zero wrangler execution, zero remote migrations.
 * - Keeps HTTP `/seed` and `/setup-owner` permanently closed (`403`).
 * - `--plan-only`: computes ordered migration inventory, `/webbios-config.json`, and `_headers`
 *   in memory without writing any files or emitting keypairs.
 * - `--out-dir <dir>` (without `--plan-only`): writes local overlay artifacts plus `0o600` ES256
 *   delegation-issuer and receipt-signer JWK keypairs without printing private key material to stdout.
 */
export const bootstrapCommand = async (options: BootstrapOptions = {}): Promise<BootstrapResult> => {
  const baseCwd = path.resolve(options.cwd || process.cwd());
  const instanceId = (options.instanceId || '').trim();
  if (!INSTANCE_ID_RE.test(instanceId)) {
    throw new Error('Missing or invalid --instance-id (2-64 chars, alphanumeric start, [a-zA-Z0-9._:-])');
  }

  const domainMode: BootstrapDomainMode = options.domainMode ?? 'free_domain';
  if (domainMode !== 'free_domain' && domainMode !== 'custom_domain') {
    throw new Error('--domain-mode must be "free_domain" or "custom_domain"');
  }

  if (!options.adminOrigin || !options.apiBaseUrl) {
    throw new Error('Both --admin-origin and --api-base-url are required');
  }
  const parsedAdmin = parseHttpsOrigin(options.adminOrigin, '--admin-origin');
  const parsedApi = parseCanonicalApiBaseUrl(options.apiBaseUrl);
  validateDomainModeHosts(domainMode, parsedAdmin.hostname.toLowerCase(), parsedApi.hostname);

  const dashboardReleaseDigest = (options.dashboardReleaseDigest || '').trim().toLowerCase();
  if (!SHA256_HEX_RE.test(dashboardReleaseDigest)) {
    throw new Error('--dashboard-release-digest must be a 64-character lowercase SHA-256 hex string');
  }

  const coreReleaseDigest = options.coreReleaseDigest?.trim().toLowerCase();
  if (coreReleaseDigest !== undefined && coreReleaseDigest !== '' && !SHA256_HEX_RE.test(coreReleaseDigest)) {
    throw new Error('--core-release-digest must be a 64-character lowercase SHA-256 hex string');
  }

  const configVersion = options.configVersion ?? 1;
  if (!Number.isInteger(configVersion) || configVersion < 1 || configVersion > 1_000_000) {
    throw new Error('--config-version must be a positive integer');
  }

  const issuedAt = new Date().toISOString();
  const baseOverlay: Record<string, unknown> = {
    schemaVersion: '1.0.0',
    instanceId,
    domainMode,
    adminOrigin: parsedAdmin.origin,
    apiBaseUrl: parsedApi.apiBaseUrl,
    configVersion,
    issuedAt,
    dashboardReleaseDigest,
  };
  if (coreReleaseDigest) {
    baseOverlay.coreReleaseDigest = coreReleaseDigest;
  }
  const pagesHeaders = buildBootstrapPagesHeaders(parsedApi.apiOrigin);
  const overlayDigest = sha256Hex(
    canonicalJsonSerialize({
      config: baseOverlay,
      headersSha256: sha256Hex(pagesHeaders),
    })
  );

  const overlayConfig: BootstrapOverlayPayload = {
    schemaVersion: '1.0.0',
    instanceId,
    domainMode,
    adminOrigin: parsedAdmin.origin,
    apiBaseUrl: parsedApi.apiBaseUrl,
    configVersion,
    issuedAt,
    dashboardReleaseDigest,
    ...(coreReleaseDigest ? { coreReleaseDigest } : {}),
    overlayDigest,
  };

  const { migrationsDir, migrations } = inventoryCoreMigrations(baseCwd);

  if (options.planOnly === true) {
    const plan: BootstrapResult = {
      ok: true,
      exitCode: 0,
      executionStatus: 'PLAN_ONLY_NO_FILES_WRITTEN',
      instanceId,
      domainMode,
      adminOrigin: parsedAdmin.origin,
      apiOrigin: parsedApi.apiOrigin,
      apiBaseUrl: parsedApi.apiBaseUrl,
      overlayDigest,
      overlayConfig,
      pagesHeaders,
      migrationsDir,
      migrations,
      outputDir: null,
      filesWritten: [],
      generatedKeyKids: {
        delegationIssuer: null,
        receiptSigner: null,
      },
      safetyInvariants: {
        httpSeedEndpointDisabled: true,
        httpSetupOwnerDisabled: true,
        privateKeysPrintedToStdout: false,
        cloudflareExecuted: false,
        remoteMigrationsExecuted: false,
      },
    };

    console.log(chalk.cyan('=== WebbiOS Offline Bootstrap Plan (Read-Only / No Files Written) ==='));
    console.log(chalk.green(`Instance: ${instanceId} | domainMode=${domainMode} | configVersion=${configVersion}`));
    console.log(chalk.gray(`Admin origin: ${parsedAdmin.origin} | API base: ${parsedApi.apiBaseUrl}`));
    console.log(chalk.gray(`Overlay SHA-256: ${overlayDigest} | Core migrations inventoried: ${migrations.length}`));
    console.log(
      chalk.yellow(
        'Execution status: PLAN_ONLY_NO_FILES_WRITTEN (0 files written, 0 remote calls; /seed & /setup-owner remain disabled).'
      )
    );
    return plan;
  }

  if (!options.outDir || !options.outDir.trim()) {
    throw new Error(
      'DEFERRED_BOOTSTRAP_NO_TARGET: Live remote bootstrapping is disabled in @webbios/cli. ' +
        'Pass --plan-only for an in-memory dry run, or pass --out-dir <dir> to generate offline local overlay files and 0600 ES256 keypairs.'
    );
  }

  const resolvedOutDir = assertNoSymlinkOrReparseInChain(path.resolve(baseCwd, options.outDir), {
    mustBeDirIfExists: true,
  });
  const overwrite = options.overwrite === true;

  const issuerKeys = generateEs256KeyPair('issuer');
  const receiptKeys = generateEs256KeyPair('receipt');

  const files: Array<{ rel: string; content: string; mode: number; isPrivateKey: boolean }> = [
    {
      rel: path.join('overlay', 'webbios-config.json'),
      content: `${JSON.stringify(overlayConfig, null, 2)}\n`,
      mode: 0o644,
      isPrivateKey: false,
    },
    {
      rel: path.join('overlay', '_headers'),
      content: pagesHeaders,
      mode: 0o644,
      isPrivateKey: false,
    },
    {
      rel: path.join('public', 'delegation-issuer.jwks.json'),
      content: `${JSON.stringify({ keys: [issuerKeys.publicJwk] }, null, 2)}\n`,
      mode: 0o644,
      isPrivateKey: false,
    },
    {
      rel: path.join('public', 'receipt-signer.jwks.json'),
      content: `${JSON.stringify({ keys: [receiptKeys.publicJwk] }, null, 2)}\n`,
      mode: 0o644,
      isPrivateKey: false,
    },
    {
      rel: path.join('secrets', 'delegation-issuer.private.jwk.json'),
      content: `${JSON.stringify(issuerKeys.privateJwk, null, 2)}\n`,
      mode: 0o600,
      isPrivateKey: true,
    },
    {
      rel: path.join('secrets', 'receipt-signer.private.jwk.json'),
      content: `${JSON.stringify(receiptKeys.privateJwk, null, 2)}\n`,
      mode: 0o600,
      isPrivateKey: true,
    },
    {
      rel: 'bootstrap-manifest.json',
      content: `${JSON.stringify(
        {
          schemaVersion: '1.0.0',
          instanceId,
          domainMode,
          adminOrigin: parsedAdmin.origin,
          apiOrigin: parsedApi.apiOrigin,
          apiBaseUrl: parsedApi.apiBaseUrl,
          configVersion,
          issuedAt,
          overlayDigest,
          dashboardReleaseDigest,
          ...(coreReleaseDigest ? { coreReleaseDigest } : {}),
          publicKeyIds: {
            delegationIssuer: issuerKeys.kid,
            receiptSigner: receiptKeys.kid,
          },
          httpBootstrapEndpoints: {
            seed: 'DISABLED_403',
            setupOwner: 'DISABLED_403',
          },
          migrations,
        },
        null,
        2
      )}\n`,
      mode: 0o644,
      isPrivateKey: false,
    },
  ];

  // Validate full ancestor/child/dangling symlink containment, hardlink, and non-overwrite preconditions upfront
  preflightBootstrapOutputTree(
    resolvedOutDir,
    files.map((f) => f.rel),
    overwrite
  );

  // Fail closed BEFORE writing any file if private key permissions/ACLs cannot be verified on this platform
  if (process.platform === 'win32') {
    throw new Error(
      'BOOTSTRAP_WINDOWS_ACL_UNVERIFIABLE: Pure Node.js fs cannot enforce or verify restrictive NTFS ACLs for private keys on Windows; use --plan-only on Windows or generate private key files on a POSIX host with verified 0600 permissions.'
    );
  }

  // Safely create output directory component-by-component and pin canonical root realpath
  const parsedOut = path.parse(resolvedOutDir);
  let curOut = parsedOut.root;
  for (const seg of resolvedOutDir.slice(parsedOut.root.length).split(/[\\/]+/).filter(Boolean)) {
    curOut = path.join(curOut, seg);
    let st: fs.Stats | null = null;
    try {
      st = fs.lstatSync(curOut);
    } catch (err) {
      if (!isErrnoCode(err, 'ENOENT')) {
        throw new Error(`BOOTSTRAP_PATH_STAT_FAILED: Unable to inspect "${curOut}"`);
      }
    }
    if (!st) {
      fs.mkdirSync(curOut, { mode: 0o755 });
      st = fs.lstatSync(curOut);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`BOOTSTRAP_SYMLINK_FORBIDDEN: Unsafe output directory component "${curOut}"`);
    }
  }
  const canonicalOutDir = fs.realpathSync.native(resolvedOutDir);
  if (normalizePathForCompare(canonicalOutDir) !== normalizePathForCompare(resolvedOutDir)) {
    throw new Error('BOOTSTRAP_REPARSE_FORBIDDEN: Output directory canonical realpath mismatch');
  }

  const filesWritten: string[] = [];
  const createdFullPaths: string[] = [];
  try {
    for (const file of files) {
      const writtenFull = writeFileExclusivelyVerified({
        rootDir: resolvedOutDir,
        canonicalRootDir: canonicalOutDir,
        relPath: file.rel,
        content: file.content,
        mode: file.mode,
        isPrivateKey: file.isPrivateKey,
        overwrite,
      });
      createdFullPaths.push(writtenFull);
      filesWritten.push(file.rel.replace(/\\/g, '/'));
    }
  } catch (err) {
    if (!overwrite) {
      for (const createdPath of createdFullPaths) {
        try {
          fs.unlinkSync(createdPath);
        } catch {
          // best-effort rollback of newly created files on partial write error
        }
      }
    }
    throw err;
  }

  console.log(chalk.cyan('=== WebbiOS Offline Bootstrap Artifacts Generated ==='));
  console.log(chalk.green(`Instance: ${instanceId} | domainMode=${domainMode} | files=${filesWritten.length}`));
  console.log(chalk.gray(`Overlay SHA-256: ${overlayDigest}`));
  console.log(chalk.gray(`Public key IDs: issuer=${issuerKeys.kid}, receipt=${receiptKeys.kid}`));
  console.log(chalk.yellow('Private JWKs were saved with verified mode 0600 under secrets/ (mode 0700) and were NOT printed to stdout.'));

  return {
    ok: true,
    exitCode: 0,
    executionStatus: 'LOCAL_OVERLAY_GENERATED',
    instanceId,
    domainMode,
    adminOrigin: parsedAdmin.origin,
    apiOrigin: parsedApi.apiOrigin,
    apiBaseUrl: parsedApi.apiBaseUrl,
    overlayDigest,
    overlayConfig,
    pagesHeaders,
    migrationsDir,
    migrations,
    outputDir: resolvedOutDir,
    filesWritten,
    generatedKeyKids: {
      delegationIssuer: issuerKeys.kid,
      receiptSigner: receiptKeys.kid,
    },
    safetyInvariants: {
      httpSeedEndpointDisabled: true,
      httpSetupOwnerDisabled: true,
      privateKeysPrintedToStdout: false,
      cloudflareExecuted: false,
      remoteMigrationsExecuted: false,
    },
  };
};
