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
    `  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' ${parsed.origin}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`,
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

function writeFileChecked(filePath: string, content: string, mode: number, overwrite: boolean): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlink: ${filePath}`);
    }
    if (!overwrite) {
      throw new Error(`Refusing to overwrite existing file without --overwrite: ${filePath}`);
    }
  }
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode });
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // Best-effort POSIX permission bit enforcement on platforms with limited chmod support
  }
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

  const resolvedOutDir = path.resolve(baseCwd, options.outDir);
  if (fs.existsSync(resolvedOutDir) && fs.lstatSync(resolvedOutDir).isSymbolicLink()) {
    throw new Error('Refusing to write bootstrap output into a symlink directory');
  }
  const overwrite = options.overwrite === true;

  const issuerKeys = generateEs256KeyPair('issuer');
  const receiptKeys = generateEs256KeyPair('receipt');

  const files: Array<{ rel: string; content: string; mode: number }> = [
    {
      rel: path.join('overlay', 'webbios-config.json'),
      content: `${JSON.stringify(overlayConfig, null, 2)}\n`,
      mode: 0o644,
    },
    {
      rel: path.join('overlay', '_headers'),
      content: pagesHeaders,
      mode: 0o644,
    },
    {
      rel: path.join('public', 'delegation-issuer.jwks.json'),
      content: `${JSON.stringify({ keys: [issuerKeys.publicJwk] }, null, 2)}\n`,
      mode: 0o644,
    },
    {
      rel: path.join('public', 'receipt-signer.jwks.json'),
      content: `${JSON.stringify({ keys: [receiptKeys.publicJwk] }, null, 2)}\n`,
      mode: 0o644,
    },
    {
      rel: path.join('secrets', 'delegation-issuer.private.jwk.json'),
      content: `${JSON.stringify(issuerKeys.privateJwk, null, 2)}\n`,
      mode: 0o600,
    },
    {
      rel: path.join('secrets', 'receipt-signer.private.jwk.json'),
      content: `${JSON.stringify(receiptKeys.privateJwk, null, 2)}\n`,
      mode: 0o600,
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
    },
  ];

  // Validate non-overwrite preconditions upfront before creating any file
  if (!overwrite) {
    for (const file of files) {
      const target = path.join(resolvedOutDir, file.rel);
      if (fs.existsSync(target)) {
        throw new Error(`Refusing to overwrite existing file without --overwrite: ${target}`);
      }
    }
  }

  const filesWritten: string[] = [];
  for (const file of files) {
    const target = path.join(resolvedOutDir, file.rel);
    writeFileChecked(target, file.content, file.mode, overwrite);
    filesWritten.push(file.rel.replace(/\\/g, '/'));
  }

  console.log(chalk.cyan('=== WebbiOS Offline Bootstrap Artifacts Generated ==='));
  console.log(chalk.green(`Instance: ${instanceId} | domainMode=${domainMode} | files=${filesWritten.length}`));
  console.log(chalk.gray(`Overlay SHA-256: ${overlayDigest}`));
  console.log(chalk.gray(`Public key IDs: issuer=${issuerKeys.kid}, receipt=${receiptKeys.kid}`));
  console.log(chalk.yellow('Private JWKs were saved with mode 0600 under secrets/ and were NOT printed to stdout.'));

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
