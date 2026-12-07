import chalk from 'chalk';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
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

export interface ArchiveInspectionResult {
  archiveSha256: string;
  archiveBytes: number;
  entryCount: number;
  totalUncompressedBytes: number;
  manifest: ValidatedManifestSummary;
}

const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_REGULAR_FILE_MODE = 0o100000;
const UNIX_DIRECTORY_MODE = 0o040000;

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LFH_SIG = 0x04034b50;
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATED = 8;
const ZIP_ALLOWED_FLAGS_MASK = 0x0806; // UTF-8 (bit 11) + standard deflate level hints (bits 1-2) only
const ZIP64_EXTRA_HEADER_ID = 0x0001;
const MIN_EOCD_BYTES = 22;
const MAX_EOCD_COMMENT_BYTES = 65_535;

// Precomputed IEEE 802.3 CRC-32 lookup table (matches PKZIP CRC-32 bit-for-bit across all Node runtimes)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.byteLength; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function validateExtraFields(extraBuf: Uint8Array, contextLabel: string): void {
  let offset = 0;
  while (offset < extraBuf.byteLength) {
    if (offset + 4 > extraBuf.byteLength) {
      throw new Error(`Malformed ZIP extra field header in ${contextLabel}`);
    }
    const headerId = extraBuf[offset] | (extraBuf[offset + 1] << 8);
    const dataSize = extraBuf[offset + 2] | (extraBuf[offset + 3] << 8);
    offset += 4;
    if (offset + dataSize > extraBuf.byteLength) {
      throw new Error(`Malformed ZIP extra field length in ${contextLabel}`);
    }
    if (headerId === ZIP64_EXTRA_HEADER_ID) {
      throw new Error(`Unsupported ZIP64 extra field in ${contextLabel}`);
    }
    offset += dataSize;
  }
}

interface ParsedCentralDirEntry {
  rawNameBytes: Buffer;
  rawHeaderName: string;
  normalizedPath: string;
  isDirectory: boolean;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttr: number;
  localHeaderOffset: number;
}

function findAndValidateEocd(zipBuffer: Buffer): {
  eocdOffset: number;
  totalEntries: number;
  cdSize: number;
  cdOffset: number;
} {
  if (zipBuffer.byteLength < MIN_EOCD_BYTES) {
    throw new Error('Invalid or truncated ZIP archive (smaller than EOCD header)');
  }

  const minOffset = Math.max(0, zipBuffer.byteLength - MIN_EOCD_BYTES - MAX_EOCD_COMMENT_BYTES);
  let eocdOffset = -1;
  for (let i = zipBuffer.byteLength - MIN_EOCD_BYTES; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === ZIP_EOCD_SIG) {
      const commentLen = zipBuffer.readUInt16LE(i + 20);
      if (i + MIN_EOCD_BYTES + commentLen === zipBuffer.byteLength) {
        eocdOffset = i;
        break;
      }
    }
  }

  if (eocdOffset < 0) {
    throw new Error('Invalid or malformed ZIP archive: End of Central Directory (EOCD) not found');
  }

  if (eocdOffset >= 20 && zipBuffer.readUInt32LE(eocdOffset - 20) === ZIP64_EOCD_LOCATOR_SIG) {
    throw new Error('Unsupported ZIP64 archive format');
  }

  const diskNumber = zipBuffer.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = zipBuffer.readUInt16LE(eocdOffset + 6);
  const diskEntries = zipBuffer.readUInt16LE(eocdOffset + 8);
  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
    throw new Error('Multi-disk ZIP archives are unsupported');
  }
  if (
    diskEntries === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error('Unsupported ZIP64 archive markers in EOCD');
  }
  if (totalEntries === 0) {
    throw new Error('ZIP archive contains no entries');
  }
  if (totalEntries > PACK_LIMITS.MAX_FILES) {
    throw new Error(`ZIP archive exceeds maximum entry count (${PACK_LIMITS.MAX_FILES})`);
  }
  if (cdSize === 0 || cdOffset + cdSize !== eocdOffset) {
    throw new Error('Malformed ZIP archive: Central Directory bounds do not align with EOCD');
  }

  return { eocdOffset, totalEntries, cdSize, cdOffset };
}

function parseCentralDirectory(
  zipBuffer: Buffer,
  cdOffset: number,
  cdSize: number,
  totalEntries: number
): ParsedCentralDirEntry[] {
  const cdEnd = cdOffset + cdSize;
  let cursor = cdOffset;
  const entries: ParsedCentralDirEntry[] = [];
  const seenLower = new Set<string>();
  const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

  for (let idx = 0; idx < totalEntries; idx++) {
    if (cursor + 46 > cdEnd) {
      throw new Error('Malformed ZIP archive: truncated Central Directory entry');
    }
    if (zipBuffer.readUInt32LE(cursor) !== ZIP_CD_SIG) {
      throw new Error('Malformed ZIP archive: invalid Central Directory signature');
    }

    const flags = zipBuffer.readUInt16LE(cursor + 8);
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const crc32 = zipBuffer.readUInt32LE(cursor + 16);
    const compressedSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const diskStart = zipBuffer.readUInt16LE(cursor + 34);
    const externalAttr = zipBuffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBuffer.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdEnd) {
      throw new Error('Malformed ZIP archive: Central Directory variable fields exceed bounds');
    }
    if (diskStart !== 0) {
      throw new Error('Multi-disk ZIP entries are unsupported');
    }
    if ((flags & 0x0001) !== 0) {
      throw new Error('Encrypted ZIP entries are unsupported');
    }
    if ((flags & 0x0008) !== 0) {
      throw new Error('Streaming ZIP data descriptors (bit 3) are unsupported for strict header verification');
    }
    if ((flags & ~ZIP_ALLOWED_FLAGS_MASK) !== 0) {
      throw new Error(`Unsupported ZIP general purpose bit flags: 0x${flags.toString(16)}`);
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new Error('Unsupported ZIP64 entry size or offset');
    }
    if (method !== ZIP_METHOD_STORED && method !== ZIP_METHOD_DEFLATED) {
      throw new Error(`Unsupported ZIP compression method: ${method} (only STORED=0 and DEFLATED=8 are allowed)`);
    }

    const rawNameBytes = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen);
    const extraBytes = zipBuffer.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen);

    let rawHeaderName: string;
    try {
      rawHeaderName = utf8Decoder.decode(rawNameBytes);
    } catch {
      throw new Error('ZIP archive contains entry with invalid UTF-8 filename bytes');
    }

    validateExtraFields(extraBytes, `Central Directory entry "${rawHeaderName}"`);

    // Reject symlink (0120000) or special Unix entries (FIFO/socket/device) via external attributes
    const unixMode = (externalAttr >>> 16) & UNIX_FILE_TYPE_MASK;
    if (unixMode === UNIX_SYMLINK_MODE) {
      throw new Error(`ZIP archive contains forbidden symbolic link entry: ${rawHeaderName}`);
    }
    if (unixMode !== 0 && unixMode !== UNIX_REGULAR_FILE_MODE && unixMode !== UNIX_DIRECTORY_MODE) {
      throw new Error(`ZIP archive contains forbidden non-regular Unix entry type: ${rawHeaderName}`);
    }

    const isDirectory = rawHeaderName.endsWith('/') || unixMode === UNIX_DIRECTORY_MODE;
    const normalizedPath = validateArchiveEntryPath(rawHeaderName);
    const forbiddenReason = isForbiddenArtifactPath(normalizedPath);
    if (forbiddenReason) {
      throw new Error(`ZIP archive contains forbidden entry "${normalizedPath}": ${forbiddenReason}`);
    }

    const lowerKey = normalizedPath.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new Error(`ZIP archive contains duplicate or case-colliding entry: ${normalizedPath}`);
    }
    seenLower.add(lowerKey);

    entries.push({
      rawNameBytes,
      rawHeaderName,
      normalizedPath,
      isDirectory,
      flags,
      method,
      crc32,
      compressedSize,
      uncompressedSize,
      externalAttr,
      localHeaderOffset,
    });

    cursor = recordEnd;
  }

  if (cursor !== cdEnd) {
    throw new Error('Malformed ZIP archive: unparsed trailing bytes in Central Directory');
  }

  return entries;
}

function inflateEntryBounded(
  compressedSlice: Buffer,
  entry: ParsedCentralDirEntry,
  effectiveEntryLimit: number
): Buffer {
  if (entry.method === ZIP_METHOD_STORED) {
    if (entry.compressedSize !== entry.uncompressedSize) {
      throw new Error(
        `Malformed STORED ZIP entry "${entry.normalizedPath}": compressed size (${entry.compressedSize}) does not match uncompressed size (${entry.uncompressedSize})`
      );
    }
    if (compressedSlice.byteLength > effectiveEntryLimit) {
      throw new Error(
        `ZIP entry "${entry.normalizedPath}" exceeds remaining bounded output budget (${effectiveEntryLimit} bytes)`
      );
    }
    return compressedSlice;
  }

  // ZIP_METHOD_DEFLATED (8): enforce hard output byte cap DURING zlib inflation (no unbounded fallback)
  if (compressedSlice.byteLength === 0) {
    throw new Error(`Malformed DEFLATED ZIP entry "${entry.normalizedPath}": empty deflate stream`);
  }

  // Ratio-aware hard ceiling prevents small compressed inputs from expanding excessively even below single-file cap
  const ratioCap = Math.max(
    PACK_LIMITS.MIN_RATIO_CHECK_BYTES,
    compressedSlice.byteLength * PACK_LIMITS.MAX_COMPRESSION_RATIO
  );

  // Cap actual inflation output to the minimum of: remaining budget, per-entry cap, declared header size, and ratio cap.
  // Node zlib requires maxOutputLength >= 1; when cap is 0, cap at 1 byte and enforce exact length === 0 below.
  const boundedTarget = Math.min(effectiveEntryLimit, entry.uncompressedSize, ratioCap);
  const hardDecompressCap = boundedTarget === 0 ? 1 : boundedTarget;

  let inflated: Buffer;
  try {
    inflated = zlib.inflateRawSync(compressedSlice, {
      maxOutputLength: hardDecompressCap,
    });
  } catch (err: unknown) {
    const code = err && typeof err === 'object' ? (err as { code?: string }).code : undefined;
    if (code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error(
        `ZIP entry "${entry.normalizedPath}" exceeded bounded decompression cap (${hardDecompressCap} bytes; declared=${entry.uncompressedSize}, remainingBudget=${effectiveEntryLimit}) during inflation`
      );
    }
    throw new Error(`Malformed or corrupt DEFLATE stream in ZIP entry "${entry.normalizedPath}"`);
  }

  if (inflated.byteLength > effectiveEntryLimit) {
    throw new Error(
      `ZIP entry "${entry.normalizedPath}" actual decompressed size (${inflated.byteLength} bytes) exceeds remaining budget (${effectiveEntryLimit} bytes)`
    );
  }

  return inflated;
}

/**
 * Strictly parses and validates a ZIP archive buffer completely in memory without relying
 * on unbounded decompression (`entry.getData()`). Enforces:
 * - Strict EOCD / Central Directory / Local File Header consistency & non-overlapping ranges
 * - Supported compression methods ONLY (`STORED=0`, `DEFLATED=8`)
 * - In-flight bounded decompression capped by BOTH per-entry cap (`2 MiB`) and remaining
 *   aggregate archive budget (`10 MiB`), plus zip-bomb ratio limits
 * - Exact actual uncompressed byte length and IEEE CRC-32 verification against headers
 */
export function inspectAndValidateArchiveBuffer(
  zipBuffer: Buffer,
  options: { allowDraftV2?: boolean } = {}
): ArchiveInspectionResult {
  if (zipBuffer.byteLength === 0) {
    throw new Error('Archive file is empty');
  }
  if (zipBuffer.byteLength > PACK_LIMITS.MAX_OUTPUT_ARCHIVE_BYTES) {
    throw new Error(
      `Archive size (${zipBuffer.byteLength} bytes) exceeds maximum allowed size (${PACK_LIMITS.MAX_OUTPUT_ARCHIVE_BYTES} bytes)`
    );
  }

  const archiveSha256 = crypto.createHash('sha256').update(zipBuffer).digest('hex');
  const { totalEntries, cdSize, cdOffset } = findAndValidateEocd(zipBuffer);
  const cdEntries = parseCentralDirectory(zipBuffer, cdOffset, cdSize, totalEntries);

  const occupiedRanges: Array<{ start: number; end: number; path: string }> = [];
  const validFiles = new Set<string>();
  let totalUncompressedBytes = 0;
  let manifestBuffer: Buffer | null = null;
  let hasLegacyManifestJson = false;

  for (const entry of cdEntries) {
    const lfhStart = entry.localHeaderOffset;
    if (lfhStart + 30 > cdOffset) {
      throw new Error(`Malformed ZIP archive: Local File Header out of bounds for "${entry.normalizedPath}"`);
    }
    if (zipBuffer.readUInt32LE(lfhStart) !== ZIP_LFH_SIG) {
      throw new Error(`Malformed ZIP archive: invalid Local File Header signature for "${entry.normalizedPath}"`);
    }

    const lfhFlags = zipBuffer.readUInt16LE(lfhStart + 6);
    const lfhMethod = zipBuffer.readUInt16LE(lfhStart + 8);
    const lfhCrc32 = zipBuffer.readUInt32LE(lfhStart + 14);
    const lfhCompressedSize = zipBuffer.readUInt32LE(lfhStart + 18);
    const lfhUncompressedSize = zipBuffer.readUInt32LE(lfhStart + 22);
    const lfhNameLen = zipBuffer.readUInt16LE(lfhStart + 26);
    const lfhExtraLen = zipBuffer.readUInt16LE(lfhStart + 28);

    const dataStart = lfhStart + 30 + lfhNameLen + lfhExtraLen;
    if (dataStart > cdOffset) {
      throw new Error(`Malformed ZIP archive: Local File Header fields out of bounds for "${entry.normalizedPath}"`);
    }

    const lfhNameBytes = zipBuffer.subarray(lfhStart + 30, lfhStart + 30 + lfhNameLen);
    if (!lfhNameBytes.equals(entry.rawNameBytes)) {
      throw new Error(`ZIP header mismatch: Local File Header name differs from Central Directory for "${entry.normalizedPath}"`);
    }

    const lfhExtraBytes = zipBuffer.subarray(lfhStart + 30 + lfhNameLen, dataStart);
    validateExtraFields(lfhExtraBytes, `Local File Header entry "${entry.normalizedPath}"`);

    if (
      lfhFlags !== entry.flags ||
      lfhMethod !== entry.method ||
      lfhCrc32 !== entry.crc32 ||
      lfhCompressedSize !== entry.compressedSize ||
      lfhUncompressedSize !== entry.uncompressedSize
    ) {
      throw new Error(
        `ZIP header inconsistency between Local File Header and Central Directory for "${entry.normalizedPath}"`
      );
    }

    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > cdOffset) {
      throw new Error(`Malformed ZIP archive: compressed payload overlaps Central Directory for "${entry.normalizedPath}"`);
    }

    // Reject overlapping entry byte ranges (prevents zip-quine / polyglot overlap amplification)
    for (const prev of occupiedRanges) {
      if (lfhStart < prev.end && prev.start < dataEnd) {
        throw new Error(
          `Malformed ZIP archive: overlapping entry byte ranges between "${prev.path}" and "${entry.normalizedPath}"`
        );
      }
    }
    occupiedRanges.push({ start: lfhStart, end: dataEnd, path: entry.normalizedPath });

    if (entry.isDirectory) {
      if (
        entry.method !== ZIP_METHOD_STORED ||
        entry.compressedSize !== 0 ||
        entry.uncompressedSize !== 0 ||
        entry.crc32 !== 0
      ) {
        throw new Error(`Malformed ZIP directory entry "${entry.normalizedPath}" must not carry data payload`);
      }
      continue;
    }

    const remainingAggregateBudget = PACK_LIMITS.MAX_TOTAL_INPUT_BYTES - totalUncompressedBytes;
    const effectiveEntryLimit = Math.min(PACK_LIMITS.MAX_SINGLE_FILE_BYTES, remainingAggregateBudget);

    // Fast-reject declared sizes exceeding per-entry cap or remaining aggregate budget
    if (entry.uncompressedSize > PACK_LIMITS.MAX_SINGLE_FILE_BYTES) {
      throw new Error(
        `ZIP entry "${entry.normalizedPath}" declared size exceeds single-file cap (${PACK_LIMITS.MAX_SINGLE_FILE_BYTES} bytes)`
      );
    }
    if (entry.uncompressedSize > remainingAggregateBudget) {
      throw new Error(
        `ZIP entry "${entry.normalizedPath}" declared size exceeds remaining aggregate budget (${remainingAggregateBudget} bytes)`
      );
    }
    if (
      entry.uncompressedSize >= PACK_LIMITS.MIN_RATIO_CHECK_BYTES &&
      entry.compressedSize > 0 &&
      entry.uncompressedSize / entry.compressedSize > PACK_LIMITS.MAX_COMPRESSION_RATIO
    ) {
      throw new Error(
        `ZIP entry "${entry.normalizedPath}" rejected due to suspicious declared compression ratio (zip-bomb guard)`
      );
    }

    const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
    const data = inflateEntryBounded(compressedSlice, entry, effectiveEntryLimit);

    // Strict post-inflation verification of actual byte length, CRC-32, ratio & aggregate budget
    if (data.byteLength !== entry.uncompressedSize) {
      throw new Error(
        `ZIP entry "${entry.normalizedPath}" actual uncompressed size (${data.byteLength}) does not match declared header size (${entry.uncompressedSize})`
      );
    }

    const actualCrc32 = computeCrc32(data);
    if (actualCrc32 !== entry.crc32) {
      throw new Error(
        `ZIP entry "${entry.normalizedPath}" CRC-32 mismatch (expected 0x${entry.crc32.toString(16)}, got 0x${actualCrc32.toString(16)})`
      );
    }

    if (
      data.byteLength >= PACK_LIMITS.MIN_RATIO_CHECK_BYTES &&
      entry.compressedSize > 0 &&
      data.byteLength / entry.compressedSize > PACK_LIMITS.MAX_COMPRESSION_RATIO
    ) {
      throw new Error(
        `ZIP entry "${entry.normalizedPath}" rejected due to suspicious actual decompressed ratio (zip-bomb guard)`
      );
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
        throw new Error(`ZIP entry "${entry.normalizedPath}" rejected: detected potential secret (${secretHit})`);
      }
    }

    validFiles.add(entry.normalizedPath);
    if (entry.normalizedPath === 'app.manifest.json') {
      manifestBuffer = data;
    } else if (entry.normalizedPath === 'manifest.json') {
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

export function inspectAndValidateArchive(
  zipPath: string,
  options: { allowDraftV2?: boolean } = {}
): ArchiveInspectionResult {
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
  return inspectAndValidateArchiveBuffer(zipBuffer, options);
}

/**
 * Local-only safe archive validator & installation planner.
 *
 * Security invariants (WP-P2-03 / F-R16-01):
 * - Zero disk extraction, zero `npm install`, zero `wrangler` execution, zero `.webbi/config.json`
 *   shared Core D1 binding, zero remote provisioning or live deployment.
 * - Enforces actual output byte bounds DURING decompression (per-entry & remaining aggregate budget),
 *   strict header/length/CRC-32 verification, and supported compression method allowlist with zero
 *   unbounded decompression fallback.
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
