export type AuthorizedDiscoveryChannel = 'preview' | 'dev';

export interface MaterialMigrationItem {
  id: string;
  sha256: string;
}

export interface MaterialResourceEffect {
  logicalName: string;
  resourceType: 'worker' | 'pages' | 'd1' | 'r2' | 'kv' | 'custom_domain';
  action: 'create' | 'update' | 'reuse' | 'retain';
}

export interface MaterialCompatibilityItem {
  slug: string;
  status: string;
  requiredRange: string | null;
  compatible: boolean;
}

export interface MaterialCompatibilityReport {
  allCompatible: boolean;
  requiredCoreRange?: string | null;
  activeCoreVersion?: string | null;
  checks: MaterialCompatibilityItem[];
}

export interface SanitizedMaterialSummary {
  complete: boolean;
  reason?: string;
  targetReleaseId: string | null;
  targetDigest: string | null;
  manifestSha256: string | null;
  coreApiReleaseDigest: string | null;
  coreDashboardReleaseDigest: string | null;
  expectedOverlayConfigVersion: number | null;
  targetOriginHost: string | null;
  compatibilityReport: MaterialCompatibilityReport | null;
  resourceDiff: MaterialResourceEffect[] | null;
  migrations: MaterialMigrationItem[] | null;
}

export interface LifecycleOperationStep {
  at: string;
  state: string;
  event: string;
  detail?: string;
}

export interface StoppedExecutorEvidencePayload {
  observedStatus: 'terminated' | 'errored' | 'complete' | 'manual_verified';
  claimId: string;
  verifiedAt: string;
  executorInstanceId?: string | null;
}

export interface LifecycleOperationRecord {
  opId: string;
  operationType: string;
  targetSlug: string;
  targetVersion: string | null;
  targetDigest?: string | null;
  targetOriginHost?: string | null;
  expiresAt?: string | null;
  claimedAt?: string | null;
  materialSummary?: SanitizedMaterialSummary | null;
  planHash: string;
  state: string;
  createdAt: string;
  updatedAt: string;
  dispatch?: {
    accepted?: boolean;
    httpStatus?: number | null;
    externalRef?: string | null;
    note?: string | null;
  } | null;
  interruptionFence?: {
    claimId?: string | null;
    fencedAt?: string | null;
    reason?: string | null;
  } | null;
  receipt?: {
    claimId?: string | null;
    failureCode?: string | null;
    failureMessage?: string | null;
    errorCode?: string | null;
    errorDetail?: string | null;
    deploymentId?: string | null;
    outcome?: string | null;
    readinessCheckedAt?: string | null;
  } | null;
  reconciliation?: {
    reconciledBySub?: string | null;
    reconciledAt?: string | null;
    resolutionNote?: string | null;
    resetAppToDisabled?: boolean;
    stoppedExecutorEvidence?: StoppedExecutorEvidencePayload | null;
  } | null;
  steps?: LifecycleOperationStep[];
}

export type VerifiedStoppedExecutorProofResult =
  | {
      available: true;
      source: 'signed_executor_receipt' | 'interruption_fence';
      evidence: StoppedExecutorEvidencePayload;
      failureSummary: string | null;
      deploymentId: string | null;
    }
  | {
      available: false;
      reason: 'NOT_IN_RECOVERY' | 'NO_VERIFIED_STOPPED_EXECUTOR_PROOF' | 'INVALID_PROOF_TIMESTAMP';
    };

const SAFE_CLAIM_ID_RE = /^[A-Za-z0-9._:-]{4,128}$/;

/**
 * Derives cryptographically/server-backed stopped-executor proof for a `recovery_required`
 * operation (`DEC-RCA-04`). A UI checkbox alone is NEVER accepted as technical proof.
 */
export function extractVerifiedStoppedExecutorProof(
  op: LifecycleOperationRecord | null | undefined
): VerifiedStoppedExecutorProofResult {
  if (!op || op.state !== 'recovery_required') {
    return { available: false, reason: 'NOT_IN_RECOVERY' };
  }

  const claimedAtMs = op.claimedAt ? Date.parse(op.claimedAt) : Number.NaN;
  const failureSummary =
    (op.receipt?.failureMessage || op.receipt?.errorDetail || op.receipt?.errorCode || op.receipt?.failureCode || op.interruptionFence?.reason || '').trim() ||
    null;

  // 1. Preferred proof: signed Executor receipt terminating in `recovery_required` with bound `claimId`
  const receiptClaimId = typeof op.receipt?.claimId === 'string' ? op.receipt.claimId.trim() : '';
  if (op.receipt?.outcome === 'recovery_required' && SAFE_CLAIM_ID_RE.test(receiptClaimId)) {
    const verifiedAt = op.receipt.readinessCheckedAt || op.updatedAt;
    const verifiedAtMs = Date.parse(verifiedAt);
    if (!Number.isFinite(verifiedAtMs) || (Number.isFinite(claimedAtMs) && verifiedAtMs < claimedAtMs)) {
      return { available: false, reason: 'INVALID_PROOF_TIMESTAMP' };
    }
    return {
      available: true,
      source: 'signed_executor_receipt',
      evidence: {
        observedStatus: 'errored',
        claimId: receiptClaimId,
        verifiedAt,
        executorInstanceId: op.dispatch?.externalRef ?? op.receipt.deploymentId ?? null,
      },
      failureSummary,
      deploymentId: op.receipt.deploymentId ?? null,
    };
  }

  // 2. Fallback server-fenced proof: Core interruption fence with bound `claimId` and `fencedAt`
  const fenceClaimId = typeof op.interruptionFence?.claimId === 'string' ? op.interruptionFence.claimId.trim() : '';
  const fencedAt = op.interruptionFence?.fencedAt || '';
  if (SAFE_CLAIM_ID_RE.test(fenceClaimId) && Number.isFinite(Date.parse(fencedAt))) {
    const fencedAtMs = Date.parse(fencedAt);
    if (Number.isFinite(claimedAtMs) && fencedAtMs < claimedAtMs) {
      return { available: false, reason: 'INVALID_PROOF_TIMESTAMP' };
    }
    return {
      available: true,
      source: 'interruption_fence',
      evidence: {
        observedStatus: 'terminated',
        claimId: fenceClaimId,
        verifiedAt: fencedAt,
        executorInstanceId: op.dispatch?.externalRef ?? null,
      },
      failureSummary,
      deploymentId: op.receipt?.deploymentId ?? null,
    };
  }

  return { available: false, reason: 'NO_VERIFIED_STOPPED_EXECUTOR_PROOF' };
}

export function buildOwnerRecoveryReconcilePayload(params: {
  op: LifecycleOperationRecord | null | undefined;
  resolutionNote: string;
  confirmStopped: boolean;
}):
  | {
      ok: true;
      payload: {
        resolutionNote: string;
        resetAppToDisabled: true;
        confirmExternalExecutorStopped: true;
        stoppedExecutorEvidence: StoppedExecutorEvidencePayload;
      };
    }
  | { ok: false; code: string } {
  const proof = extractVerifiedStoppedExecutorProof(params.op);
  if (!proof.available) {
    return { ok: false, code: proof.reason };
  }
  if (params.confirmStopped !== true) {
    return { ok: false, code: 'CONFIRMATION_REQUIRED' };
  }
  const note = params.resolutionNote.trim();
  if (note.length < 8 || note.length > 500) {
    return { ok: false, code: 'INVALID_RESOLUTION_NOTE' };
  }
  return {
    ok: true,
    payload: {
      resolutionNote: note,
      resetAppToDisabled: true,
      confirmExternalExecutorStopped: true,
      stoppedExecutorEvidence: proof.evidence,
    },
  };
}

export type ClientLifecycleStage = 'idle' | 'creating_plan' | 'approving';

export const ACTIVE_LIFECYCLE_POLL_STATES = new Set(['approved', 'locked_executing', 'verifying']);
export const TERMINAL_ERROR_STATES = new Set(['failed', 'recovery_required', 'compensated']);

/**
 * Returns true if an unclaimed `approved` operation has passed its TTL (`RC-7`).
 */
export function isOperationExpiredUnclaimed(op: LifecycleOperationRecord | null | undefined, nowMs: number = Date.now()): boolean {
  if (!op || op.state !== 'approved') return false;
  const expiresAt = (op as { approvalExpiresAt?: string | null }).approvalExpiresAt || op.expiresAt;
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

/**
 * Truthful active polling guard (`RC-7`):
 * - Polls `locked_executing` and `verifying` operations.
 * - Polls `approved` ONLY when dispatch was accepted (or pending initial dispatch) AND TTL has not elapsed.
 * - Stops polling immediately when `dispatch.accepted === false` or TTL expired to prevent 3.5s flicker loops.
 */
export function isOperationActivelyPolling(op: LifecycleOperationRecord | null | undefined, nowMs: number = Date.now()): boolean {
  if (!op || !ACTIVE_LIFECYCLE_POLL_STATES.has(op.state)) return false;
  if (op.state === 'approved') {
    if (op.dispatch && op.dispatch.accepted === false) return false;
    if (isOperationExpiredUnclaimed(op, nowMs)) return false;
  }
  return true;
}

const PLAN_HASH_REGEX = /^[a-f0-9]{64}$/i;

/**
 * Resolves the authorized discovery channel without exposing raw channel selectors
 * in customer UI and without silently switching deferred channels (e.g. stable -> preview).
 */
export function resolveAuthorizedDiscoveryChannel(
  requested?: string | null
): { ok: true; channel: AuthorizedDiscoveryChannel } | { ok: false; code: string } {
  const normalized = (requested ?? '').trim().toLowerCase();
  if (!normalized || normalized === 'preview') {
    return { ok: true, channel: 'preview' };
  }
  if (normalized === 'dev') {
    return { ok: true, channel: 'dev' };
  }
  return { ok: false, code: 'CHANNEL_NOT_AUTHORIZED' };
}

/**
 * Verifies that a server-supplied material summary/preview is authoritatively complete
 * (never treats null/absent legacy fields as empty arrays).
 */
export function isCompleteMaterialSummary(
  summary: SanitizedMaterialSummary | null | undefined
): summary is SanitizedMaterialSummary & {
  complete: true;
  targetDigest: string;
  compatibilityReport: MaterialCompatibilityReport;
  resourceDiff: MaterialResourceEffect[];
  migrations: MaterialMigrationItem[];
} {
  return Boolean(
    summary &&
      summary.complete === true &&
      typeof summary.targetDigest === 'string' &&
      PLAN_HASH_REGEX.test(summary.targetDigest) &&
      summary.compatibilityReport &&
      Array.isArray(summary.compatibilityReport.checks) &&
      Array.isArray(summary.resourceDiff) &&
      Array.isArray(summary.migrations)
  );
}

/**
 * Action-gating helper (IR39-R3-03): an action button may only proceed when
 * the pre-click material preview is authoritatively complete AND compatible.
 */
export function isMaterialPreviewActionable(
  summary: SanitizedMaterialSummary | null | undefined
): boolean {
  return isCompleteMaterialSummary(summary) && summary.compatibilityReport.allCompatible === true;
}

export interface CoreUpdateCandidateCheckInput {
  candidateVersion: string;
  bundleSha256: string | null;
  hasUpdate: boolean;
  isDowngrade: boolean;
  signatureVerified: boolean;
  planEligible?: boolean;
  allAppsCompatible: boolean;
  materialPreview?: SanitizedMaterialSummary | null;
  availableReleases?: Array<{
    version: string;
    bundleSha256: string | null;
    hasUpdate: boolean;
    isDowngrade: boolean;
    signatureVerified: boolean;
    planEligible: boolean;
    materialPreview?: SanitizedMaterialSummary | null;
  }>;
}

export interface ResolvedCoreUpdateCandidate {
  selectedVersion: string | null;
  bundleSha256: string | null;
  signatureVerified: boolean;
  planEligible: boolean;
  allAppsCompatible: boolean;
  isDowngrade: boolean;
  materialPreview: SanitizedMaterialSummary | null;
  materialActionable: boolean;
  canStartOneClick: boolean;
}

/**
 * Resolves compatibility, eligibility, and material preview specifically for the
 * selected Core target version rather than blindly inheriting top-level candidateVersion
 * flags when `availableReleases` selects a different version (IR39-R3-04), while
 * preserving fail-closed `rc.2` backward compatibility.
 */
export function resolveSelectedCoreUpdateCandidate(
  checkResult: CoreUpdateCandidateCheckInput | null | undefined
): ResolvedCoreUpdateCandidate {
  if (!checkResult) {
    return {
      selectedVersion: null,
      bundleSha256: null,
      signatureVerified: false,
      planEligible: false,
      allAppsCompatible: false,
      isDowngrade: false,
      materialPreview: null,
      materialActionable: false,
      canStartOneClick: false,
    };
  }

  const preferredRelease =
    checkResult.availableReleases?.find((item) => item.planEligible) ?? null;
  const selectedVersion =
    preferredRelease?.version || (checkResult.hasUpdate ? checkResult.candidateVersion : null);
  const matchesTopLevel = Boolean(
    preferredRelease && preferredRelease.version === checkResult.candidateVersion
  );
  const materialPreview = preferredRelease
    ? preferredRelease.materialPreview ?? (matchesTopLevel ? checkResult.materialPreview ?? null : null)
    : checkResult.materialPreview ?? null;
  const previewComplete = isCompleteMaterialSummary(materialPreview);

  const allAppsCompatible = preferredRelease
    ? previewComplete
      ? materialPreview.compatibilityReport.allCompatible === true
      : matchesTopLevel
        ? Boolean(checkResult.allAppsCompatible)
        : false
    : previewComplete
      ? Boolean(checkResult.allAppsCompatible && materialPreview.compatibilityReport.allCompatible === true)
      : Boolean(checkResult.allAppsCompatible);

  const signatureVerified = Boolean(
    preferredRelease ? preferredRelease.signatureVerified : checkResult.signatureVerified
  );
  const planEligible = Boolean(
    preferredRelease ? preferredRelease.planEligible : checkResult.planEligible
  );
  const isDowngrade = Boolean(
    preferredRelease ? preferredRelease.isDowngrade : checkResult.isDowngrade
  );
  const bundleSha256 = preferredRelease
    ? preferredRelease.bundleSha256 ?? (matchesTopLevel ? checkResult.bundleSha256 ?? null : null)
    : checkResult.bundleSha256 ?? null;
  const materialActionable = isMaterialPreviewActionable(materialPreview);
  const canStartOneClick = Boolean(
    selectedVersion &&
      planEligible &&
      signatureVerified &&
      allAppsCompatible &&
      materialActionable &&
      !isDowngrade
  );

  return {
    selectedVersion,
    bundleSha256,
    signatureVerified,
    planEligible,
    allAppsCompatible,
    isDowngrade,
    materialPreview,
    materialActionable,
    canStartOneClick,
  };
}

/**
 * Deep deterministic comparison between the reviewed pre-click materialPreview
 * and the immutable created plan's materialSummary. Fails closed on ANY drift
 * in digests, compatibility, resource diff, or migrations.
 */
export function verifyMaterialSummaryExactMatch(
  reviewed: SanitizedMaterialSummary | null | undefined,
  created: SanitizedMaterialSummary | null | undefined
): { ok: true } | { ok: false; reason: string } {
  if (!isCompleteMaterialSummary(reviewed)) {
    return { ok: false, reason: 'MATERIAL_PREVIEW_INCOMPLETE' };
  }
  if (!isCompleteMaterialSummary(created)) {
    return { ok: false, reason: 'MATERIAL_SUMMARY_INCOMPLETE' };
  }
  if (!reviewed.compatibilityReport.allCompatible || !created.compatibilityReport.allCompatible) {
    return { ok: false, reason: 'COMPATIBILITY_NOT_SATISFIED' };
  }
  if (reviewed.targetDigest !== created.targetDigest) {
    return { ok: false, reason: 'TARGET_DIGEST_MISMATCH' };
  }
  if (reviewed.targetReleaseId !== created.targetReleaseId) {
    return { ok: false, reason: 'TARGET_RELEASE_ID_MISMATCH' };
  }
  if (reviewed.manifestSha256 !== created.manifestSha256) {
    return { ok: false, reason: 'MANIFEST_SHA256_MISMATCH' };
  }
  if (reviewed.coreApiReleaseDigest !== created.coreApiReleaseDigest) {
    return { ok: false, reason: 'CORE_API_DIGEST_MISMATCH' };
  }
  if (reviewed.coreDashboardReleaseDigest !== created.coreDashboardReleaseDigest) {
    return { ok: false, reason: 'CORE_DASHBOARD_DIGEST_MISMATCH' };
  }
  if (reviewed.expectedOverlayConfigVersion !== created.expectedOverlayConfigVersion) {
    return { ok: false, reason: 'OVERLAY_VERSION_MISMATCH' };
  }
  if (reviewed.targetOriginHost !== created.targetOriginHost) {
    return { ok: false, reason: 'TARGET_ORIGIN_HOST_MISMATCH' };
  }

  // Exact compatibility metadata & checks comparison (IR39-R3-02)
  if ((reviewed.compatibilityReport.requiredCoreRange ?? null) !== (created.compatibilityReport.requiredCoreRange ?? null)) {
    return { ok: false, reason: 'COMPATIBILITY_REPORT_MISMATCH' };
  }
  if ((reviewed.compatibilityReport.activeCoreVersion ?? null) !== (created.compatibilityReport.activeCoreVersion ?? null)) {
    return { ok: false, reason: 'COMPATIBILITY_REPORT_MISMATCH' };
  }
  const rChecks = reviewed.compatibilityReport.checks;
  const cChecks = created.compatibilityReport.checks;
  if (rChecks.length !== cChecks.length) {
    return { ok: false, reason: 'COMPATIBILITY_REPORT_MISMATCH' };
  }
  for (let i = 0; i < rChecks.length; i += 1) {
    if (
      rChecks[i].slug !== cChecks[i].slug ||
      rChecks[i].status !== cChecks[i].status ||
      rChecks[i].requiredRange !== cChecks[i].requiredRange ||
      rChecks[i].compatible !== cChecks[i].compatible
    ) {
      return { ok: false, reason: 'COMPATIBILITY_REPORT_MISMATCH' };
    }
  }

  // Exact resource diff comparison
  if (reviewed.resourceDiff.length !== created.resourceDiff.length) {
    return { ok: false, reason: 'RESOURCE_DIFF_MISMATCH' };
  }
  for (let i = 0; i < reviewed.resourceDiff.length; i += 1) {
    const a = reviewed.resourceDiff[i];
    const b = created.resourceDiff[i];
    if (a.logicalName !== b.logicalName || a.resourceType !== b.resourceType || a.action !== b.action) {
      return { ok: false, reason: 'RESOURCE_DIFF_MISMATCH' };
    }
  }

  // Exact migration list comparison
  if (reviewed.migrations.length !== created.migrations.length) {
    return { ok: false, reason: 'MIGRATION_LIST_MISMATCH' };
  }
  for (let i = 0; i < reviewed.migrations.length; i += 1) {
    if (
      reviewed.migrations[i].id !== created.migrations[i].id ||
      reviewed.migrations[i].sha256 !== created.migrations[i].sha256
    ) {
      return { ok: false, reason: 'MIGRATION_LIST_MISMATCH' };
    }
  }

  return { ok: true };
}

export interface ReviewedCoreReleaseExpectation {
  version: string;
  bundleSha256: string | null;
  signatureVerified: boolean;
  planEligible: boolean;
  allAppsCompatible: boolean;
  isDowngrade: boolean;
  materialPreview?: SanitizedMaterialSummary | null;
}

export interface CreatedPlanBindingSnapshot {
  opId?: string | null;
  planHash?: string | null;
  state?: string | null;
  targetSlug?: string | null;
  targetVersion?: string | null;
  targetDigest?: string | null;
  operationType?: string | null;
  materialSummary?: SanitizedMaterialSummary | null;
}

/**
 * Fail-closed L3 material binding verification for True One-Click Core Update.
 * Verifies exact match across release digest, API/Dashboard digests, compatibility report,
 * resource diff, and migration list before calling `/approve` with `expectedPlanHash`.
 */
export function verifyMaterialCorePlanBinding(
  reviewed: ReviewedCoreReleaseExpectation,
  created: CreatedPlanBindingSnapshot
): { ok: true; opId: string; planHash: string } | { ok: false; reason: string } {
  if (!reviewed.signatureVerified) return { ok: false, reason: 'SIGNATURE_NOT_VERIFIED' };
  if (!reviewed.planEligible) return { ok: false, reason: 'PLAN_NOT_ELIGIBLE' };
  if (!reviewed.allAppsCompatible) return { ok: false, reason: 'APP_INCOMPATIBLE' };
  if (reviewed.isDowngrade) return { ok: false, reason: 'DOWNGRADE_BLOCKED' };

  const opId = typeof created.opId === 'string' ? created.opId.trim() : '';
  const planHash = typeof created.planHash === 'string' ? created.planHash.trim() : '';
  if (!opId || !PLAN_HASH_REGEX.test(planHash)) {
    return { ok: false, reason: 'INVALID_PLAN_IDENTITY' };
  }
  if (created.state !== 'planned') {
    return { ok: false, reason: 'UNEXPECTED_PLAN_STATE' };
  }
  if (created.targetSlug && created.targetSlug !== 'webbios-core') {
    return { ok: false, reason: 'TARGET_SLUG_MISMATCH' };
  }
  if (created.targetVersion !== reviewed.version) {
    return { ok: false, reason: 'TARGET_VERSION_MISMATCH' };
  }
  const reviewedDigest = typeof reviewed.bundleSha256 === 'string' ? reviewed.bundleSha256.trim() : '';
  const createdDigest = typeof created.targetDigest === 'string' ? created.targetDigest.trim() : '';
  if (!reviewedDigest || !createdDigest || createdDigest !== reviewedDigest) {
    return { ok: false, reason: 'TARGET_DIGEST_UNVERIFIED_OR_MISMATCH' };
  }

  const matMatch = verifyMaterialSummaryExactMatch(reviewed.materialPreview, created.materialSummary);
  if (!matMatch.ok) {
    return matMatch;
  }

  return { ok: true, opId, planHash };
}

export interface ReviewedAppPlanExpectation {
  slug: string;
  operationType: 'install' | 'update' | 'reinstall';
  targetVersion: string;
  bundleSha256?: string | null;
  materialPreview?: SanitizedMaterialSummary | null;
}

/**
 * Fail-closed L3 material binding verification for True One-Click App Install & App Update.
 * Authorizes immediate `/approve` ONLY when pre-click `materialPreview` is complete and matches
 * `created.materialSummary` across digest, compatibility, resourceDiff, and migrations.
 */
export function verifyMaterialAppPlanBinding(
  reviewed: ReviewedAppPlanExpectation,
  created: CreatedPlanBindingSnapshot
): { ok: true; opId: string; planHash: string } | { ok: false; reason: string } {
  const opId = typeof created.opId === 'string' ? created.opId.trim() : '';
  const planHash = typeof created.planHash === 'string' ? created.planHash.trim() : '';
  if (!opId || !PLAN_HASH_REGEX.test(planHash)) {
    return { ok: false, reason: 'INVALID_PLAN_IDENTITY' };
  }
  if (created.state !== 'planned') {
    return { ok: false, reason: 'UNEXPECTED_PLAN_STATE' };
  }
  if (created.targetSlug && created.targetSlug !== reviewed.slug) {
    return { ok: false, reason: 'TARGET_SLUG_MISMATCH' };
  }
  if (created.operationType && created.operationType !== reviewed.operationType) {
    return { ok: false, reason: 'OPERATION_TYPE_MISMATCH' };
  }
  if (created.targetVersion !== reviewed.targetVersion) {
    return { ok: false, reason: 'TARGET_VERSION_MISMATCH' };
  }
  if (!isCompleteMaterialSummary(reviewed.materialPreview)) {
    return { ok: false, reason: 'MATERIAL_PLAN_REQUIRES_EXPLICIT_REVIEW' };
  }
  // Enforce top-level created.targetDigest parity with reviewed digest/preview (IR39-R3-02)
  const createdTopDigest = typeof created.targetDigest === 'string' ? created.targetDigest.trim() : '';
  const reviewedTopDigest =
    typeof reviewed.bundleSha256 === 'string' && reviewed.bundleSha256.trim().length > 0
      ? reviewed.bundleSha256.trim()
      : reviewed.materialPreview.targetDigest;
  if (
    !PLAN_HASH_REGEX.test(createdTopDigest) ||
    createdTopDigest !== reviewed.materialPreview.targetDigest ||
    createdTopDigest !== reviewedTopDigest
  ) {
    return { ok: false, reason: 'TARGET_DIGEST_UNVERIFIED_OR_MISMATCH' };
  }
  const matMatch = verifyMaterialSummaryExactMatch(reviewed.materialPreview, created.materialSummary);
  if (!matMatch.ok) {
    return matMatch;
  }
  return { ok: true, opId, planHash };
}

export interface MappedLifecycleProgress {
  visible: boolean;
  active: boolean;
  indeterminate: boolean;
  percent: number | null;
  stepIndex: number;
  totalSteps: number;
  phaseKey: string;
  variant: 'info' | 'success' | 'warning' | 'error';
}

export function mapOperationToProgress(
  op: LifecycleOperationRecord | null,
  clientStage: ClientLifecycleStage = 'idle'
): MappedLifecycleProgress {
  if (clientStage === 'creating_plan') {
    return {
      visible: true,
      active: true,
      indeterminate: true,
      percent: null,
      stepIndex: 1,
      totalSteps: 4,
      phaseKey: 'lifecycle.progress.creatingPlan',
      variant: 'info',
    };
  }
  if (clientStage === 'approving') {
    return {
      visible: true,
      active: true,
      indeterminate: true,
      percent: null,
      stepIndex: 1,
      totalSteps: 4,
      phaseKey: 'lifecycle.progress.authorizing',
      variant: 'info',
    };
  }
  if (!op) {
    return {
      visible: false,
      active: false,
      indeterminate: false,
      percent: null,
      stepIndex: 0,
      totalSteps: 4,
      phaseKey: 'lifecycle.progress.idle',
      variant: 'info',
    };
  }

  switch (op.state) {
    case 'planned':
      return {
        visible: true,
        active: false,
        indeterminate: false,
        percent: null,
        stepIndex: 1,
        totalSteps: 4,
        phaseKey: 'lifecycle.progress.awaitingApproval',
        variant: 'warning',
      };
    case 'approved':
      if (op.dispatch?.accepted === false) {
        return {
          visible: true,
          active: false,
          indeterminate: false,
          percent: null,
          stepIndex: 2,
          totalSteps: 4,
          phaseKey: 'lifecycle.progress.dispatchPending',
          variant: 'warning',
        };
      }
      return {
        visible: true,
        active: true,
        indeterminate: true,
        percent: null,
        stepIndex: 2,
        totalSteps: 4,
        phaseKey: 'lifecycle.progress.queued',
        variant: 'info',
      };
    case 'locked_executing':
      return {
        visible: true,
        active: true,
        indeterminate: true,
        percent: null,
        stepIndex: 3,
        totalSteps: 4,
        phaseKey: 'lifecycle.progress.deploying',
        variant: 'info',
      };
    case 'verifying':
      return {
        visible: true,
        active: true,
        indeterminate: true,
        percent: null,
        stepIndex: 4,
        totalSteps: 4,
        phaseKey: 'lifecycle.progress.verifying',
        variant: 'info',
      };
    case 'succeeded':
      return {
        visible: true,
        active: false,
        indeterminate: false,
        percent: 100,
        stepIndex: 4,
        totalSteps: 4,
        phaseKey: 'lifecycle.progress.succeeded',
        variant: 'success',
      };
    case 'recovery_required':
      return {
        visible: true,
        active: false,
        indeterminate: false,
        percent: null,
        stepIndex: 0,
        totalSteps: 4,
        phaseKey: 'lifecycle.progress.recoveryRequired',
        variant: 'error',
      };
    case 'compensated':
      return {
        visible: true,
        active: false,
        indeterminate: false,
        percent: null,
        stepIndex: 0,
        totalSteps: 4,
        phaseKey: 'lifecycle.progress.compensated',
        variant: 'warning',
      };
    case 'failed':
    default:
      return {
        visible: true,
        active: false,
        indeterminate: false,
        percent: null,
        stepIndex: 0,
        totalSteps: 4,
        phaseKey: 'lifecycle.progress.failed',
        variant: 'error',
      };
  }
}

export function formatLifecycleDate(iso: string | null | undefined, locale: string): string {
  if (!iso) return '—';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(locale.toLowerCase().startsWith('vi') ? 'vi-VN' : 'en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(dt);
  } catch {
    return iso;
  }
}

export interface MaterialPlanSummaryFields {
  opId: string;
  operationType: string;
  targetSlug: string;
  targetVersion: string;
  targetDigest: string;
  targetOriginHost: string;
  planHash: string;
  expiresAt: string;
  materialComplete: boolean;
}

export function buildMaterialPlanSummary(plan: LifecycleOperationRecord, locale: string): MaterialPlanSummaryFields {
  return {
    opId: plan.opId,
    operationType: plan.operationType,
    targetSlug: plan.targetSlug,
    targetVersion: plan.targetVersion ?? '—',
    targetDigest: plan.targetDigest ? `${plan.targetDigest.slice(0, 16)}…` : '—',
    targetOriginHost: plan.targetOriginHost ?? '—',
    planHash: plan.planHash ? `${plan.planHash.slice(0, 16)}…` : '—',
    expiresAt: plan.expiresAt ? formatLifecycleDate(plan.expiresAt, locale) : '—',
    materialComplete: isCompleteMaterialSummary(plan.materialSummary),
  };
}

export interface CoreOneClickFlowResult {
  status: 'queued' | 'dispatch_pending' | 'requires_explicit_review' | 'error';
  opId?: string;
  plan?: LifecycleOperationRecord;
  reason?: string;
  message?: string;
}

export async function executeCoreOneClickFlow(params: {
  reviewed: ReviewedCoreReleaseExpectation;
  channel: AuthorizedDiscoveryChannel;
  createPlan: (
    targetVersion: string,
    channel: AuthorizedDiscoveryChannel
  ) => Promise<
    | { ok: true; data: LifecycleOperationRecord }
    | { ok: false; code: string; message: string }
  >;
  approvePlan: (
    opId: string,
    expectedPlanHash: string
  ) => Promise<{ success?: boolean; dispatch?: { accepted?: boolean; note?: string | null }; error?: string }>;
}): Promise<CoreOneClickFlowResult> {
  const created = await params.createPlan(params.reviewed.version, params.channel);
  if (!created.ok) {
    return { status: 'error', reason: created.code, message: created.message };
  }

  const binding = verifyMaterialCorePlanBinding(params.reviewed, created.data);
  if (!binding.ok) {
    return {
      status: 'requires_explicit_review',
      opId: created.data.opId,
      plan: created.data,
      reason: binding.reason,
    };
  }

  const approved = await params.approvePlan(binding.opId, binding.planHash);
  if (!approved?.success) {
    return {
      status: 'error',
      opId: binding.opId,
      plan: created.data,
      reason: 'APPROVAL_FAILED',
      message: approved?.error || 'Approval failed',
    };
  }
  if (approved.dispatch?.accepted === false) {
    return { status: 'dispatch_pending', opId: binding.opId, plan: created.data };
  }
  return { status: 'queued', opId: binding.opId, plan: created.data };
}

export interface AppPlanFlowResult {
  status: 'queued' | 'dispatch_pending' | 'requires_explicit_review' | 'error';
  opId?: string;
  plan?: LifecycleOperationRecord;
  reason?: string;
  message?: string;
}

export async function executeAppPlanFlow(params: {
  reviewed: ReviewedAppPlanExpectation;
  channel: AuthorizedDiscoveryChannel;
  createPlan: () => Promise<{
    success?: boolean;
    data?: LifecycleOperationRecord;
    error?: string;
    error_code?: string;
  }>;
  approvePlan: (
    opId: string,
    expectedPlanHash: string
  ) => Promise<{ success?: boolean; dispatch?: { accepted?: boolean; note?: string | null }; error?: string; error_code?: string }>;
}): Promise<AppPlanFlowResult> {
  const created = await params.createPlan();
  if (!created?.success || !created.data) {
    return {
      status: 'error',
      reason: created?.error_code || 'PLAN_CREATE_FAILED',
      message: created?.error || 'Failed to create signed application plan',
    };
  }

  const binding = verifyMaterialAppPlanBinding(params.reviewed, created.data);
  if (!binding.ok) {
    return {
      status: 'requires_explicit_review',
      opId: created.data.opId,
      plan: created.data,
      reason: binding.reason,
    };
  }

  const approved = await params.approvePlan(binding.opId, binding.planHash);
  if (!approved?.success) {
    return {
      status: 'error',
      opId: binding.opId,
      plan: created.data,
      reason: approved?.error_code || 'APPROVAL_FAILED',
      message: approved?.error || 'Approval failed',
    };
  }
  if (approved.dispatch?.accepted === false) {
    return { status: 'dispatch_pending', opId: binding.opId, plan: created.data };
  }
  return { status: 'queued', opId: binding.opId, plan: created.data };
}
