import chalk from 'chalk';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import {
  PACK_LIMITS,
  ValidatedManifestSummary,
  isForbiddenArtifactPath,
  scanTextForSecrets,
  validateAppManifest,
  validateArchiveEntryPath,
} from './pack';

export interface InstallOptions {
  planOnly?: boolean;
  allowDraftV2?: boolean;
  cwd?: string;
}

export interface InstallPlanResult {
  ok: true;
  exitCode: 0;
  executionStatus: 'PLAN_ONLY_NO_DEPLOYMENT';
  archivePath: string;
  archiveSha256: string;
  archiveBytes: number;
  entryCount: number;
  totalUncompressedBytes: number;
  manifest: ValidatedManifestSummary;
  safetyInvariants: {
    filesExtracted: false;
    npmInstallExecuted: false;
    wranglerExecuted: false;
    sharedCoreDbBinding: false;
    liveProvisioning: false;
  };
}

const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;

export function inspectAndValidateArchive(
  zipPath: string,
  options: { allowDraftV2?: boolean } = {}
): {
  archiveSha256: string;
  archiveBytes: number;
  entryCount: number;
  totalUncompressedBytes: number;
  manifest: ValidatedManifestSummary;
} {
  if (!fs.existsSync(zipPath)) {
    throw new Error(`Archive not found: ${zipPath}`);
  }
  const stat = fs.lstatSync(zipPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Archive path must be a regular local file (symlinks are forbidden)');
  }
  if (stat.size === 0) {
    throw new Error('Archive file is empty');
  }
  if (stat.size > PACK_LIMITS.MAX_OUTPUT_ARCHIVE_BYTES) {
    throw new Error(
      `Archive file (${stat.size} bytes) exceeds maximum allowed size (${PACK_LIMITS.MAX_OUTPUT_ARCHIVE_BYTES} bytes)`
    );
  }

  const zipBuffer = fs.readFileSync(zipPath);
  const archiveSha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');

  let zip: AdmZip;
  try {
    zip = new AdmZip(zipBuffer);
  } catch {
    throw new Error('Invalid or corrupted ZIP archive');
  }

  const entries = zip.getEntries();
  if (entries.length === 0) {
    throw new Error('ZIP archive contains no entries');
  }
  if (entries.length > PACK_LIMITS.MAX_FILES) {
    throw new Error(`ZIP archive exceeds maximum entry count (${PACK_LIMITS.MAX_FILES})`);
  }

  const seenLower = new Set<string>();
  const validFiles = new Set<string>();
  let totalUncompressedBytes = 0;
  let manifestBuffer: Buffer | null = null;
  let hasLegacyManifestJson = false;

  for (const entry of entries) {
    let rawHeaderName: string;
    try {
      rawHeaderName = new TextDecoder('utf-8', { fatal: true }).decode(entry.rawEntryName);
    } catch {
      throw new Error('ZIP archive contains entry with invalid UTF-8 filename bytes');
    }
    const rawName = entry.entryName;
    if (rawHeaderName !== rawName) {
      throw new Error(`ZIP archive entry name mismatch between raw header and parsed entry: ${rawHeaderName}`);
    }

    // Reject symlink (0120000) or special Unix entries (FIFO/socket/device) via external attributes
    const unixMode = (entry.header.attr >>> 16) & UNIX_FILE_TYPE_MASK;
    if (unixMode === UNIX_SYMLINK_MODE) {
      throw new Error(`ZIP archive contains forbidden symbolic link entry: ${rawHeaderName}`);
    }
    if (unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) {
      throw new Error(`ZIP archive contains forbidden non-regular Unix entry type: ${rawHeaderName}`);
    }

    const normalized = validateArchiveEntryPath(rawHeaderName);
    const forbiddenReason = isForbiddenArtifactPath(normalized);
    if (forbiddenReason) {
      throw new Error(`ZIP archive contains forbidden entry "${normalized}": ${forbiddenReason}`);
    }

    const lowerKey = normalized.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new Error(`ZIP archive contains duplicate or case-colliding entry: ${normalized}`);
    }
    seenLower.add(lowerKey);

    if (entry.isDirectory) {
      continue;
    }

    const declaredSize = entry.header.size;
    const compressedSize = entry.header.compressedSize;
    if (declaredSize > PACK_LIMITS.MAX_SINGLE_FILE_BYTES) {
      throw new Error(
        `ZIP entry "${normalized}" declared size exceeds single-file cap (${PACK_LIMITS.MAX_SINGLE_FILE_BYTES} bytes)`
      );
    }
    if (
      declaredSize >= PACK_LIMITS.MIN_RATIO_CHECK_BYTES &&
      compressedSize > 0 &&
      declaredSize / compressedSize > PACK_LIMITS.MAX_COMPRESSION_RATIO
    ) {
      throw new Error(`ZIP entry "${normalized}" rejected due to suspicious compression ratio (zip-bomb guard)`);
    }

    const data = entry.getData();
    if (data.byteLength > PACK_LIMITS.MAX_SINGLE_FILE_BYTES) {
      throw new Error(
        `ZIP entry "${normalized}" actual decompressed size exceeds cap (${PACK_LIMITS.MAX_SINGLE_FILE_BYTES} bytes)`
      );
    }
    if (
      data.byteLength >= PACK_LIMITS.MIN_RATIO_CHECK_BYTES &&
      compressedSize > 0 &&
      data.byteLength / compressedSize > PACK_LIMITS.MAX_COMPRESSION_RATIO
    ) {
      throw new Error(`ZIP entry "${normalized}" rejected due to suspicious decompressed ratio (zip-bomb guard)`);
    }

    totalUncompressedBytes += data.byteLength;
    if (totalUncompressedBytes > PACK_LIMITS.MAX_TOTAL_INPUT_BYTES) {
      throw new Error(
        `ZIP archive total uncompressed bytes exceed cap (${PACK_LIMITS.MAX_TOTAL_INPUT_BYTES} bytes)`
      );
    }

    if (!data.includes(0)) {
      const secretHit = scanTextForSecrets(data.toString('utf8'));
      if (secretHit) {
        throw new Error(`ZIP entry "${normalized}" rejected: detected potential secret (${secretHit})`);
      }
    }

    validFiles.add(normalized);
    if (normalized === 'app.manifest.json') {
      manifestBuffer = data;
    } else if (normalized === 'manifest.json') {
      hasLegacyManifestJson = true;
    }
  }

  if (!manifestBuffer) {
    if (hasLegacyManifestJson) {
      throw new Error(
        'Legacy 4-field manifest.json archives are rejected. Package must contain a valid app.manifest.json.'
      );
    }
    throw new Error('Missing required app.manifest.json inside archive');
  }
  if (manifestBuffer.byteLength > PACK_LIMITS.MAX_MANIFEST_BYTES) {
    throw new Error(`app.manifest.json exceeds maximum size (${PACK_LIMITS.MAX_MANIFEST_BYTES} bytes)`);
  }

  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(manifestBuffer.toString('utf8'));
  } catch {
    throw new Error('Archive app.manifest.json is not valid JSON');
  }

  const validatedManifest = validateAppManifest(parsedManifest, {
    allowDraftV2: options.allowDraftV2 === true,
  });

  for (const mig of validatedManifest.declaredMigrations) {
    if (!validFiles.has(mig.path)) {
      throw new Error(`Archive is missing declared migration file: ${mig.path}`);
    }
  }

  return {
    archiveSha256,
    archiveBytes: zipBuffer.byteLength,
    entryCount: validFiles.size,
    totalUncompressedBytes,
    manifest: validatedManifest,
  };
}

/**
 * Local-only safe archive validator & installation planner.
 *
 * Security invariants (WP-P2-03):
 * - Zero disk extraction, zero `npm install`, zero `wrangler` execution, zero `.webbi/config.json`
 *   shared Core D1 binding, zero remote provisioning or live deployment.
 * - With `--plan-only`: validates archive strictly in memory and prints read-only plan (exit 0).
 * - Default (without `--plan-only`): validates archive, then fails closed with non-zero exit
 *   because live installation requires signed Layer 2A Release Descriptor and operator approval.
 */
export const installCommand = async (
  zipFile: string,
  options: InstallOptions = {}
): Promise<InstallPlanResult> => {
  const baseCwd = path.resolve(options.cwd || process.cwd());
  if (!zipFile || !zipFile.trim()) {
    throw new Error('Missing archive path argument (<zip-file>)');
  }
  const zipPath = path.resolve(baseCwd, zipFile);

  const inspection = inspectAndValidateArchive(zipPath, {
    allowDraftV2: options.allowDraftV2 === true,
  });

  if (options.planOnly === true) {
    const plan: InstallPlanResult = {
      ok: true,
      exitCode: 0,
      executionStatus: 'PLAN_ONLY_NO_DEPLOYMENT',
      archivePath: zipPath,
      archiveSha256: inspection.archiveSha256,
      archiveBytes: inspection.archiveBytes,
      entryCount: inspection.entryCount,
      totalUncompressedBytes: inspection.totalUncompressedBytes,
      manifest: inspection.manifest,
      safetyInvariants: {
        filesExtracted: false,
        npmInstallExecuted: false,
        wranglerExecuted: false,
        sharedCoreDbBinding: false,
        liveProvisioning: false,
      },
    };

    console.log(chalk.cyan('=== WebbiOS Local Install Plan (Read-Only / No Deployment) ==='));
    console.log(
      chalk.green(
        `Validated: ${plan.manifest.slug}@${plan.manifest.version} | schemaVersion=${plan.manifest.schemaVersion} (${plan.manifest.contractStatus})`
      )
    );
    console.log(
      chalk.gray(
        `Archive SHA-256: ${plan.archiveSha256} | Entries: ${plan.entryCount} | Uncompressed: ${plan.totalUncompressedBytes}B`
      )
    );
    console.log(
      chalk.gray(
        `Dependencies: required=${plan.manifest.requiredDependencies.length}, optional=${plan.manifest.optionalDependencies.length} | Migrations: ${plan.manifest.declaredMigrations.length} | Permissions: ${plan.manifest.permissionsCount}`
      )
    );
    console.log(
      chalk.yellow(
        'Execution status: PLAN_ONLY_NO_DEPLOYMENT (0 files extracted, 0 shared Core D1 bindings, 0 npm/wrangler calls).'
      )
    );
    return plan;
  }

  throw new Error(
    `DEFERRED_INSTALL_DISABLED: Local archive "${inspection.manifest.slug}@${inspection.manifest.version}" passed structural validation, ` +
      'but live installation, extraction, npm install, shared Core D1 binding, and Cloudflare deployment are disabled in @webbios/cli. ' +
      'Re-run with --plan-only for safe read-only validation, or await signed Layer 2A Release Descriptor and operator-approved rollout tooling.'
  );
};
