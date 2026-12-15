import chalk from 'chalk';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { ArchiveInspectionResult, inspectAndValidateArchive } from './install';

const MAX_PLAN_FILE_BYTES = 256 * 1024; // 256 KiB
const MAX_PLAN_JSON_DEPTH = 8;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const ALLOWED_TARGET_KINDS = new Set(['core', 'app']);

export interface ApplyPlanOptions {
  planOnly?: boolean;
  allowDraftV2?: boolean;
  cwd?: string;
}

export interface OperationPlanDocument {
  operationId: string;
  targetKind: 'core' | 'app';
  action: string;
  targetSlug?: string;
  targetVersion?: string;
  planHash: string;
  canonicalPayload: Record<string, unknown>;
  bundleSha256?: string;
}

export interface ApplyPlanResult {
  ok: true;
  exitCode: 0;
  executionStatus: 'PLAN_ONLY_NO_LIVE_EXECUTION';
  planPath: string;
  operationId: string;
  targetKind: 'core' | 'app';
  action: string;
  computedPlanHash: string;
  archiveVerified: boolean;
  archiveSha256: string | null;
  archiveManifest: ArchiveInspectionResult['manifest'] | null;
  safetyInvariants: {
    filesExtracted: false;
    liveExecutorInvoked: false;
    wranglerExecuted: false;
    remoteStateMutated: false;
    receiptSubmitted: false;
  };
}

export function canonicalJsonSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonSerialize(item === undefined ? null : item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${canonicalJsonSerialize(record[key])}`);
  return `{${entries.join(',')}}`;
}

function isWithinDepth(value: unknown, maxDepth: number, depth = 0): boolean {
  if (depth > maxDepth) return false;
  if (value === null || typeof value !== 'object') return true;
  if (Array.isArray(value)) {
    return value.every((item) => isWithinDepth(item, maxDepth, depth + 1));
  }
  return Object.values(value as Record<string, unknown>).every((entry) => isWithinDepth(entry, maxDepth, depth + 1));
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function timingSafeHexEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.byteLength !== b.byteLength) return false;
  return crypto.timingSafeEqual(a, b);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function loadAndVerifyPlanDocument(planPath: string): {
  plan: OperationPlanDocument;
  computedPlanHash: string;
} {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(planPath);
  } catch {
    throw new Error(`Operation plan file not found: ${planPath}`);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('Operation plan path must be a regular local file (symlinks are forbidden)');
  }
  if (stat.size === 0) {
    throw new Error('Operation plan file is empty');
  }
  if (stat.size > MAX_PLAN_FILE_BYTES) {
    throw new Error(`Operation plan file exceeds maximum allowed size (${MAX_PLAN_FILE_BYTES} bytes)`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  } catch {
    throw new Error('Operation plan file is not valid JSON');
  }

  if (!isWithinDepth(parsed, MAX_PLAN_JSON_DEPTH) || !isPlainObject(parsed)) {
    throw new Error('Operation plan must be a bounded JSON object');
  }

  const operationId = typeof parsed.operationId === 'string' ? parsed.operationId.trim() : '';
  if (!operationId || operationId.length > 128) {
    throw new Error('Operation plan requires a non-empty operationId (max 128 chars)');
  }

  const targetKind = typeof parsed.targetKind === 'string' ? parsed.targetKind.trim() : '';
  if (!ALLOWED_TARGET_KINDS.has(targetKind)) {
    throw new Error('Operation plan targetKind must be "core" or "app"');
  }

  const action = typeof parsed.action === 'string' ? parsed.action.trim() : '';
  if (!action || action.length > 64) {
    throw new Error('Operation plan requires a non-empty action (max 64 chars)');
  }

  const planHash = typeof parsed.planHash === 'string' ? parsed.planHash.trim().toLowerCase() : '';
  if (!SHA256_HEX_RE.test(planHash)) {
    throw new Error('Operation plan requires a valid 64-char hex planHash');
  }

  if (!isPlainObject(parsed.canonicalPayload)) {
    throw new Error('Operation plan requires a canonicalPayload JSON object');
  }

  const computedPlanHash = sha256Hex(canonicalJsonSerialize(parsed.canonicalPayload));
  if (!timingSafeHexEqual(computedPlanHash, planHash)) {
    throw new Error('PLAN_HASH_MISMATCH: Operation plan canonicalPayload digest does not match declared planHash');
  }

  const rawBundleSha =
    typeof parsed.bundleSha256 === 'string'
      ? parsed.bundleSha256
      : typeof parsed.canonicalPayload.bundleSha256 === 'string'
        ? parsed.canonicalPayload.bundleSha256
        : undefined;
  const bundleSha256 = rawBundleSha !== undefined ? rawBundleSha.trim().toLowerCase() : undefined;
  if (bundleSha256 !== undefined && !SHA256_HEX_RE.test(bundleSha256)) {
    throw new Error('Operation plan bundleSha256 must be a valid 64-char hex SHA-256 digest');
  }

  const targetSlug =
    typeof parsed.targetSlug === 'string'
      ? parsed.targetSlug.trim()
      : typeof parsed.canonicalPayload.slug === 'string'
        ? parsed.canonicalPayload.slug.trim()
        : undefined;

  const targetVersion =
    typeof parsed.targetVersion === 'string'
      ? parsed.targetVersion.trim()
      : typeof parsed.canonicalPayload.targetVersion === 'string'
        ? parsed.canonicalPayload.targetVersion.trim()
        : typeof parsed.canonicalPayload.version === 'string'
          ? parsed.canonicalPayload.version.trim()
          : undefined;

  return {
    plan: {
      operationId,
      targetKind: targetKind as 'core' | 'app',
      action,
      targetSlug,
      targetVersion,
      planHash,
      canonicalPayload: parsed.canonicalPayload,
      bundleSha256,
    },
    computedPlanHash,
  };
}

/**
 * Provider-neutral offline operation plan & optional archive verifier.
 *
 * - Strictly zero child_process / wrangler spawning, zero network calls, zero disk extraction.
 * - Verifies canonical JSON SHA-256 digest binding (`planHash`) and optional ZIP integrity/digest.
 * - With `--plan-only`: emits verified read-only summary (exit 0).
 * - Without `--plan-only`: fails closed with `LIVE_EXECUTOR_NOT_AUTHORIZED` because live rollout
 *   execution is delegated strictly to an approved external executor with signed receipts.
 */
export const applyPlanCommand = async (
  planFile: string,
  archiveFile?: string,
  options: ApplyPlanOptions = {}
): Promise<ApplyPlanResult> => {
  const baseCwd = path.resolve(options.cwd || process.cwd());
  if (!planFile || !planFile.trim()) {
    throw new Error('Missing required operation plan file path (--plan <file>)');
  }
  const resolvedPlanPath = path.resolve(baseCwd, planFile);
  const { plan, computedPlanHash } = loadAndVerifyPlanDocument(resolvedPlanPath);

  let inspection: ArchiveInspectionResult | null = null;
  if (archiveFile && archiveFile.trim()) {
    const resolvedArchivePath = path.resolve(baseCwd, archiveFile);
    inspection = inspectAndValidateArchive(resolvedArchivePath, {
      allowDraftV2: options.allowDraftV2 === true,
    });

    if (plan.bundleSha256 && !timingSafeHexEqual(inspection.archiveSha256, plan.bundleSha256)) {
      throw new Error('BUNDLE_DIGEST_MISMATCH: Local archive SHA-256 does not match operation plan bundleSha256');
    }
    if (plan.targetKind === 'app' && plan.targetSlug && inspection.manifest.slug !== plan.targetSlug) {
      throw new Error(
        `PLAN_TARGET_MISMATCH: Archive slug "${inspection.manifest.slug}" does not match plan target "${plan.targetSlug}"`
      );
    }
    if (plan.targetKind === 'app' && plan.targetVersion && inspection.manifest.version !== plan.targetVersion) {
      throw new Error(
        `PLAN_VERSION_MISMATCH: Archive version "${inspection.manifest.version}" does not match plan version "${plan.targetVersion}"`
      );
    }
  }

  if (options.planOnly === true) {
    const result: ApplyPlanResult = {
      ok: true,
      exitCode: 0,
      executionStatus: 'PLAN_ONLY_NO_LIVE_EXECUTION',
      planPath: resolvedPlanPath,
      operationId: plan.operationId,
      targetKind: plan.targetKind,
      action: plan.action,
      computedPlanHash,
      archiveVerified: inspection !== null,
      archiveSha256: inspection ? inspection.archiveSha256 : null,
      archiveManifest: inspection ? inspection.manifest : null,
      safetyInvariants: {
        filesExtracted: false,
        liveExecutorInvoked: false,
        wranglerExecuted: false,
        remoteStateMutated: false,
        receiptSubmitted: false,
      },
    };

    console.log(chalk.cyan('=== WebbiOS Operation Plan Verification (Read-Only / Offline) ==='));
    console.log(chalk.green(`Operation: ${plan.operationId} | ${plan.targetKind}:${plan.action}`));
    console.log(chalk.gray(`Verified planHash: ${computedPlanHash}`));
    if (inspection) {
      console.log(
        chalk.gray(
          `Archive verified in memory: ${inspection.manifest.slug}@${inspection.manifest.version} (${inspection.archiveSha256})`
        )
      );
    }
    console.log(
      chalk.yellow(
        'Execution status: PLAN_ONLY_NO_LIVE_EXECUTION (0 files extracted, 0 network calls, 0 remote mutations).'
      )
    );
    return result;
  }

  throw new Error(
    `LIVE_EXECUTOR_NOT_AUTHORIZED: Operation plan "${plan.operationId}" (${plan.targetKind}:${plan.action}) passed local canonical hash verification, ` +
      'but live remote execution is disabled in @webbios/cli. Re-run with --plan-only for offline verification, ' +
      'or execute through an explicitly authorized external executor that submits signed receipts.'
  );
};
