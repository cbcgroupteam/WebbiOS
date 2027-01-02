/**
 * Authoritative server-derived lifecycle state machine (`view`) and
 * server-verified update recovery engine for WebbiOS Core & Apps.
 *
 * All screens render the single `view` computed here; no client re-derives
 * recovery state or supplies claim/digest/version proof.
 */

import type { Env } from '../bindings';
import { sha256HexString } from './delegation-jwt';
import { compareSemVer, verifySignedReleaseDescriptor } from './manifest-validator';
import {
  canonicalJsonSerialize,
  getObservedCoreState,
  parseOperationEnvelope,
  parseTrustedJwksJson,
  readInstanceTimezoneSetting,
  reconcileStuckExecutorUpgradeLocks,
} from './registry-repo';
import type {
  ActiveExecutorUpgradeLock,
  ImmutableOperationPlanPayload,
  ObservedCoreRuntimeRecord,
  OperationJournalEnvelope,
  OperationJournalRow,
} from './registry-repo';

function newRecoveryOpId(): string {
  return `op_${crypto.randomUUID().replace(/-/g, '').toUpperCase().slice(0, 26)}`;
}

async function verifyDescriptorWithEnv(descriptorJwt: string, env: Env) {
  const jwks = parseTrustedJwksJson(env.RELEASE_PUBLISHER_JWKS_JSON);
  if (!jwks) {
    return { ok: false as const, error: 'RELEASE_PUBLISHER_JWKS_JSON is not configured.' };
  }
  const verified = await verifySignedReleaseDescriptor({
    descriptorJwt,
    resolvePublisherKey: async (kid: string) => {
      const key = jwks.get(kid);
      if (!key) throw new Error(`Unknown publisher key id: ${kid}`);
      return key;
    },
  });
  if (!verified.ok) {
    const err = verified as { ok: false; code: string; error: string };
    return { ok: false as const, error: err.error };
  }
  return { ok: true as const, payload: verified.descriptor };
}

export type LifecycleView =
  | 'idle'
  | 'waiting'
  | 'not_started'
  | 'running'
  | 'finishing'
  | 'not_responding'
  | 'recovery_old'
  | 'recovery_new'
  | 'recovery_mixed'
  | 'recovery_app'
  | 'recovery_unknown'
  | 'succeeded'
  | 'failed_unchanged'
  | 'closed'
  | 'cancelled';

export type RecoveryAction =
  | 'update'
  | 'check_again'
  | 'cancel'
  | 'try_again'
  | 'close_old'
  | 'confirm_new'
  | 'finish_update'
  | 'return_previous'
  | 'close_failed_app'
  | null;

export type ReturnUnavailableReason =
  | 'no_declaration'
  | 'image_storage'
  | 'changed_outside'
  | 'record_missing'
  | 'limit_used_up'
  | 'running'
  | null;

export interface ExecutorReturnRecordSummary {
  readonly state: string;
  readonly previousVersion: string;
  readonly previousDigest: string;
  readonly previousHasR2Binding: boolean;
  readonly hasNewWorkerVersionId: boolean;
  readonly failureCode?: string | null;
  readonly reason: string | null;
  readonly requestedBy: 'automatic' | 'owner' | null;
}

export interface ExecutorLiveReturnEligibility {
  readonly reserveRemainingOk: boolean;
  readonly liveDriftDetected: boolean;
  readonly imageStorageBlocked: boolean;
  readonly liveCheckUnavailable?: boolean;
}

export interface ServerExecutorObservation {
  readonly schemaVersion: '1.0.0';
  readonly opId: string;
  readonly planHash: string;
  readonly execution: 'running' | 'stopped' | 'unknown';
  readonly chainStatus: string;
  readonly claimId: string | null;
  readonly checkedAt: string;
  readonly lastCompletedStep: string | null;
  readonly uncertainStep: string | null;
  readonly stepNumber?: number | null;
  readonly totalSteps?: number | null;
  readonly ledgerRunMatched?: boolean;
  readonly uploadedWorkerVersionId?: string | null;
  readonly returnRecord?: ExecutorReturnRecordSummary | null;
  readonly returnEligibility?: ExecutorLiveReturnEligibility | null;
  readonly addressIntent?: {
    readonly hostname: string;
    readonly state: string;
    readonly conflictKind: string | null;
    readonly failureCode: string | null;
    readonly updatedAt: string;
  } | null;
  readonly live: {
    readonly dashboard: {
      readonly status: 'verified' | 'unknown';
      readonly htmlSha256?: string;
      readonly dashboardReleaseDigest?: string;
      readonly configVersion?: number;
      readonly overlayDigest?: string;
      readonly reason?: string;
    };
  };
}

export interface LifecycleSubject {
  readonly opId: string;
  readonly operationType: string;
  readonly artifactType: 'core' | 'app';
  readonly targetSlug: string;
  readonly fromVersion: string | null;
  readonly toVersion: string;
  readonly planHash: string;
}

export interface LifecycleProgress {
  readonly currentStep: string | null;
  readonly stepNumber: number | null;
  readonly totalSteps: number | null;
  readonly startedAt: string | null;
  readonly lastHeartbeatAt: string | null;
}

export interface ReleaseCheckSummary {
  readonly status: 'up_to_date' | 'available' | 'failed' | 'not_checked';
  readonly checkedAt: string | null;
}

export interface BudgetExhaustedDetail {
  readonly errorCode: 'DAILY_BUDGET_EXHAUSTED';
  readonly resetAtUtc: string | null;
  readonly instanceTimezone: string | null;
}

export interface LifecycleRecoverySnapshot {
  readonly schemaVersion: '1.0.0';
  readonly view: LifecycleView;
  readonly subject: LifecycleSubject | null;
  readonly progress: LifecycleProgress | null;
  readonly budgetExhausted?: BudgetExhaustedDetail | null;
  readonly executorCheckInProgress?: ActiveExecutorUpgradeLock | null;
  readonly releaseCheck: ReleaseCheckSummary;
  readonly blockedBy: { readonly subject: LifecycleSubject; readonly view: LifecycleView } | null;
  readonly liveDashboard: { readonly version: string | null; readonly digest: string | null } | null;
  readonly action: RecoveryAction;
  /** 5.6.1: Additional recovery actions available alongside the primary action (e.g. `return_previous`). */
  readonly furtherActions?: readonly Exclude<RecoveryAction, null>[];
  /** 5.6.1: Plain reason code when `return_previous` is not available on a failed update. */
  readonly returnUnavailableReason?: ReturnUnavailableReason;
  /** 5.7: True when the latest failed update automatically returned to the previous version. */
  readonly returnedToPrevious?: boolean;
  readonly observation: ServerExecutorObservation | null;
}

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

export function actionForView(view: LifecycleView): RecoveryAction {
  switch (view) {
    case 'idle':
      return 'update';
    case 'waiting':
      return 'cancel';
    case 'not_started':
    case 'failed_unchanged':
      return 'try_again';
    case 'not_responding':
    case 'recovery_unknown':
      return 'check_again';
    case 'recovery_old':
      return 'close_old';
    case 'recovery_new':
      return 'confirm_new';
    case 'recovery_mixed':
      return 'finish_update';
    case 'recovery_app':
      return 'close_failed_app';
    case 'running':
    case 'finishing':
    case 'succeeded':
    case 'closed':
    case 'cancelled':
      return null;
  }
}

export interface ComputeViewInput {
  readonly row: OperationJournalRow | null;
  readonly envelope: OperationJournalEnvelope | null;
  readonly observedCore: ObservedCoreRuntimeRecord;
  readonly liveApiDigest: string | null;
  readonly liveOverlayConfigVersion?: number | null;
  readonly liveOverlayDigest?: string | null;
  readonly observation: ServerExecutorObservation | null;
  readonly nowMs: number;
  readonly releaseCheck?: ReleaseCheckSummary;
  readonly instanceTimezone?: string | null;
}

/**
 * Pure authoritative state machine mapping journal row + lease + server observation +
 * live API/Dashboard digests to one of the 15 canonical `LifecycleView` values.
 */
export function computeLifecycleView(input: ComputeViewInput): LifecycleRecoverySnapshot {
  const releaseCheck: ReleaseCheckSummary = input.releaseCheck ?? { status: 'not_checked', checkedAt: null };
  const liveDashFromCore: { version: string | null; digest: string | null } | null =
    input.observedCore.versionState === 'aligned'
      ? {
          version: input.observedCore.dashboardVersion ?? null,
          digest: input.observedCore.dashboardReleaseDigest ?? null,
        }
      : input.observation?.live?.dashboard?.status === 'verified'
        ? {
            version: null,
            digest: input.observation.live.dashboard.dashboardReleaseDigest ?? null,
          }
        : null;

  const row = input.row;
  const env = input.envelope;

  if (!row || !env) {
    if (input.observedCore.versionState === 'aligned') {
      return {
        schemaVersion: '1.0.0',
        view: 'idle',
        subject: null,
        progress: null,
        releaseCheck,
        blockedBy: null,
        liveDashboard: liveDashFromCore,
        action: actionForView('idle'),
        observation: null,
      };
    }
    return {
      schemaVersion: '1.0.0',
      view: 'recovery_unknown',
      subject: null,
      progress: null,
      releaseCheck,
      blockedBy: null,
      liveDashboard: liveDashFromCore,
      action: actionForView('recovery_unknown'),
      observation: input.observation,
    };
  }

  const plan = env.plan;
  const subject: LifecycleSubject = {
    opId: row.op_id,
    operationType: plan.operationType,
    artifactType: plan.artifactType,
    targetSlug: plan.targetSlug,
    fromVersion: plan.expectedObservedVersion ?? plan.expectedCoreReleaseVersion ?? null,
    toVersion: plan.targetVersion,
    planHash: row.plan_hash,
  };

  const progress: LifecycleProgress = {
    currentStep: input.observation?.lastCompletedStep ?? null,
    stepNumber: typeof input.observation?.stepNumber === 'number' ? input.observation.stepNumber : null,
    totalSteps: typeof input.observation?.totalSteps === 'number' ? input.observation.totalSteps : null,
    startedAt: env.claim?.claimedAt ?? null,
    lastHeartbeatAt: env.claim?.lastHeartbeatAt ?? null,
  };

  // Derive liveDashboard.version from stored plan digests when Core is mismatched
  const resolvedLiveDashboard: { version: string | null; digest: string | null } | null = (() => {
    if (input.observedCore.versionState === 'aligned') {
      return liveDashFromCore;
    }
    const dashDig = input.observation?.live?.dashboard?.status === 'verified'
      ? (input.observation.live.dashboard.dashboardReleaseDigest ?? '').trim().toLowerCase()
      : '';
    if (!dashDig) return null;
    const oldDashDig = (plan.expectedPrevCoreDashboardDigest ?? '').trim().toLowerCase();
    const targetDashDig = (plan.coreDashboardReleaseDigest ?? '').trim().toLowerCase();
    let version: string | null = null;
    if (oldDashDig && dashDig === oldDashDig) {
      version = plan.expectedCoreReleaseVersion ?? plan.expectedObservedVersion ?? null;
    } else if (targetDashDig && dashDig === targetDashDig) {
      version = plan.coreDashboardVersion ?? plan.targetVersion ?? null;
    }
    return { version, digest: dashDig };
  })();

  const decodeDescriptorRollbackList = (jwt: string | null | undefined): string[] => {
    if (typeof jwt !== 'string' || !jwt.includes('.')) return [];
    try {
      const seg = jwt.split('.')[1] ?? '';
      const padded = seg.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (seg.length % 4)) % 4);
      const bin = atob(padded);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const payload = JSON.parse(new TextDecoder().decode(bytes)) as { rollbackCompatibleFrom?: unknown };
      if (!Array.isArray(payload.rollbackCompatibleFrom)) return [];
      return payload.rollbackCompatibleFrom.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim());
    } catch {
      return [];
    }
  };

  const evaluateReturnAction = (view: LifecycleView): {
    furtherActions: Exclude<RecoveryAction, null>[];
    returnUnavailableReason: ReturnUnavailableReason;
  } => {
    // Section 4 PO decision: offer return in recovery_mixed, recovery_new, and recovery_app under the same conditions.
    if (view !== 'recovery_mixed' && view !== 'recovery_new' && view !== 'recovery_app') {
      return { furtherActions: [], returnUnavailableReason: null };
    }
    const compatList = decodeDescriptorRollbackList(plan.descriptorJwt);
    const oldVer = subject.fromVersion?.trim() || '';
    if (!oldVer || compatList.length === 0 || !compatList.includes(oldVer)) {
      return { furtherActions: [], returnUnavailableReason: 'no_declaration' };
    }
    const obs = input.observation;
    if (!obs || obs.execution !== 'stopped') {
      return { furtherActions: [], returnUnavailableReason: 'running' };
    }
    const rec = obs.returnRecord ?? null;
    if (!rec || !rec.hasNewWorkerVersionId) {
      return { furtherActions: [], returnUnavailableReason: 'record_missing' };
    }
    // R-8 & F-2: Decide availability strictly from LIVE current facts (live reserve, live Cloudflare state,
    // live R2 binding check), NEVER by searching saved free-text reason strings.
    // When liveCheckUnavailable is true, do not treat saved failureCode as a permanent fact.
    const elig = obs.returnEligibility ?? null;
    if (elig) {
      if (!elig.liveCheckUnavailable) {
        if (elig.imageStorageBlocked) {
          return { furtherActions: [], returnUnavailableReason: 'image_storage' };
        }
        if (elig.liveDriftDetected) {
          return { furtherActions: [], returnUnavailableReason: 'changed_outside' };
        }
      }
      if (!elig.reserveRemainingOk) {
        return { furtherActions: [], returnUnavailableReason: 'limit_used_up' };
      }
      return { furtherActions: ['return_previous'], returnUnavailableReason: null };
    }
    // Fallback if an older Executor omits returnEligibility: check fixed failureCode column only (never free-text reason)
    if (rec.failureCode === 'RETURN_R2_BINDING_INCOMPATIBLE') {
      return { furtherActions: [], returnUnavailableReason: 'image_storage' };
    }
    return { furtherActions: ['return_previous'], returnUnavailableReason: null };
  };

  const isReturnedToPrevious =
    row.state === 'failed' &&
    Array.isArray(env.steps) &&
    env.steps.some((s) => s && typeof s.event === 'string' && s.event === 'RETURNED_TO_PREVIOUS');

  const build = (view: LifecycleView, isBlocking = false): LifecycleRecoverySnapshot => {
    const retEval = evaluateReturnAction(view);
    return {
      schemaVersion: '1.0.0',
      view,
      subject,
      progress,
      releaseCheck,
      blockedBy: isBlocking ? { subject, view } : null,
      liveDashboard: resolvedLiveDashboard,
      action: actionForView(view),
      ...(retEval.furtherActions.length > 0 ? { furtherActions: retEval.furtherActions } : {}),
      ...(retEval.returnUnavailableReason ? { returnUnavailableReason: retEval.returnUnavailableReason } : {}),
      ...(isReturnedToPrevious && view === 'closed' ? { returnedToPrevious: true } : {}),
      observation: input.observation,
    };
  };

  // Helper: resolve effective execution state including Finding 4 (expired workflow record with ledger proof + expired lease/fence)
  const resolveEffectiveExecution = (obs: ServerExecutorObservation): 'running' | 'stopped' | 'unknown' => {
    if (obs.execution === 'running' || obs.execution === 'stopped') {
      return obs.execution;
    }
    if (
      (obs.chainStatus === 'root_absent_or_expired' || obs.chainStatus === 'child_missing_after_start') &&
      obs.ledgerRunMatched === true
    ) {
      const leaseMs = env.claim?.leaseExpiresAt ? Date.parse(env.claim.leaseExpiresAt) : NaN;
      const leaseExpired = Number.isFinite(leaseMs) && leaseMs <= input.nowMs;
      const isFencedOrRecovery = Boolean(env.interruptionFence) || row.state === 'recovery_required' || row.state === 'failed';
      if (leaseExpired || isFencedOrRecovery) {
        return 'stopped';
      }
    }
    return 'unknown';
  };

  // Helper: classify Core recovery state strictly from server-verified observation + live API & Dashboard digests
  const classifyCoreRecovery = (): LifecycleView => {
    const obs = input.observation;
    if (!obs || obs.opId !== row.op_id || obs.planHash !== row.plan_hash) {
      return 'recovery_unknown';
    }
    const effExec = resolveEffectiveExecution(obs);
    if (effExec === 'running') {
      return row.state === 'verifying' ? 'finishing' : 'running';
    }
    if (effExec !== 'stopped') {
      return 'recovery_unknown';
    }
    // Finding 7: if operation was claimed, observation claimId MUST be present AND match Core's journal claimId
    if (env.claim?.claimId) {
      if (!obs.claimId || obs.claimId !== env.claim.claimId) {
        return 'recovery_unknown';
      }
    }
    const dash = obs.live?.dashboard;
    if (!dash || dash.status !== 'verified' || !dash.dashboardReleaseDigest || !dash.htmlSha256) {
      return 'recovery_unknown';
    }
    if (dash.htmlSha256 !== dash.dashboardReleaseDigest) {
      return 'recovery_unknown';
    }

    const liveApiDig = (input.liveApiDigest ?? '').trim().toLowerCase();
    const liveDashDig = dash.dashboardReleaseDigest.trim().toLowerCase();
    const oldApiDig = (plan.expectedPrevCoreApiDigest ?? plan.expectedObservedDigest ?? '').trim().toLowerCase();
    const oldDashDig = (plan.expectedPrevCoreDashboardDigest ?? '').trim().toLowerCase();
    const targetApiDig = (plan.coreApiReleaseDigest ?? '').trim().toLowerCase();
    const targetDashDig = (plan.coreDashboardReleaseDigest ?? '').trim().toLowerCase();

    if (!SHA256_HEX_RE.test(liveApiDig) || !SHA256_HEX_RE.test(liveDashDig)) {
      return 'recovery_unknown';
    }

    const apiIsOld = Boolean(oldApiDig) && liveApiDig === oldApiDig;
    const apiIsTarget = Boolean(targetApiDig) && liveApiDig === targetApiDig;
    const dashIsOld = Boolean(oldDashDig) && liveDashDig === oldDashDig;
    const dashIsTarget = Boolean(targetDashDig) && liveDashDig === targetDashDig;

    // M3: Same-version Core operation (e.g. r2StorageBind where oldApiDig === targetApiDig and oldDashDig === targetDashDig):
    // distinguish old vs target vs mixed strictly by overlay configVersion and overlayDigest!
    if (plan.r2StorageBind === true || (oldApiDig && oldApiDig === targetApiDig && oldDashDig && oldDashDig === targetDashDig)) {
      const prevOvVer = typeof plan.expectedPrevOverlayConfigVersion === 'number' ? plan.expectedPrevOverlayConfigVersion : null;
      const targetOvVer = typeof plan.expectedOverlayConfigVersion === 'number' ? plan.expectedOverlayConfigVersion : null;
      const workerOvVer = typeof input.liveOverlayConfigVersion === 'number' ? input.liveOverlayConfigVersion : null;
      const pagesOvVer = typeof dash.configVersion === 'number' ? dash.configVersion : null;
      const workerOvDig = (input.liveOverlayDigest ?? '').trim().toLowerCase();
      const pagesOvDig = (dash.overlayDigest ?? '').trim().toLowerCase();
      if (prevOvVer !== null && targetOvVer !== null && workerOvVer !== null && pagesOvVer !== null) {
        const workerIsOld = workerOvVer === prevOvVer;
        const workerIsNew = workerOvVer === targetOvVer;
        const pagesIsOld = pagesOvVer === prevOvVer;
        const pagesIsNew = pagesOvVer === targetOvVer;
        if (workerIsOld && pagesIsOld) return 'recovery_old';
        if (workerIsNew && pagesIsNew && (!workerOvDig || !pagesOvDig || workerOvDig === pagesOvDig)) {
          return 'recovery_new';
        }
        if ((workerIsNew && pagesIsOld) || (workerIsOld && pagesIsNew)) return 'recovery_mixed';
        return 'recovery_unknown';
      }
    }

    if (apiIsOld && dashIsOld) return 'recovery_old';
    if (apiIsTarget && dashIsTarget) return 'recovery_new';
    if ((apiIsTarget && dashIsOld) || (apiIsOld && dashIsTarget)) return 'recovery_mixed';
    return 'recovery_unknown';
  };

  // Helper: classify App recovery state strictly from server-verified observation
  const classifyAppRecovery = (): LifecycleView => {
    const obs = input.observation;
    if (!obs || obs.opId !== row.op_id || obs.planHash !== row.plan_hash) {
      return 'recovery_unknown';
    }
    const effExec = resolveEffectiveExecution(obs);
    if (effExec === 'running') {
      return row.state === 'verifying' ? 'finishing' : 'running';
    }
    if (effExec !== 'stopped') {
      return 'recovery_unknown';
    }
    // Finding 7: claimed App op MUST have matching non-null claimId in observation
    if (env.claim?.claimId) {
      if (!obs.claimId || obs.claimId !== env.claim.claimId) {
        return 'recovery_unknown';
      }
    }
    return 'recovery_app';
  };

  // 1. Active claimed states (`locked_executing`, `verifying`)
  if (row.state === 'locked_executing' || row.state === 'verifying') {
    const leaseMs = env.claim?.leaseExpiresAt ? Date.parse(env.claim.leaseExpiresAt) : NaN;
    if (Number.isFinite(leaseMs) && leaseMs > input.nowMs) {
      return build(row.state === 'verifying' ? 'finishing' : 'running', true);
    }
    // Lease expired with no receipt -> if we already have a fresh server observation showing stopped, classify recovery!
    if (input.observation && input.observation.opId === row.op_id && input.observation.planHash === row.plan_hash) {
      const effExec = resolveEffectiveExecution(input.observation);
      if (effExec === 'stopped') {
        const recView = plan.artifactType === 'core' ? classifyCoreRecovery() : classifyAppRecovery();
        return build(recView, true);
      }
      if (effExec === 'running') {
        return build(row.state === 'verifying' ? 'finishing' : 'running', true);
      }
      return build('recovery_unknown', true);
    }
    return build('not_responding', true);
  }

  // 2. Pre-claim states (`planned`, `approved`)
  if (row.state === 'planned' || row.state === 'approved') {
    const planExpMs = Date.parse(plan.expiresAt);
    const appExpMs = env.approval?.approvalExpiresAt ? Date.parse(env.approval.approvalExpiresAt) : Infinity;
    if ((Number.isFinite(planExpMs) && planExpMs <= input.nowMs) || (Number.isFinite(appExpMs) && appExpMs <= input.nowMs)) {
      return build('not_started', false);
    }
    // C2: An unexpired repair plan whose approval or dispatch did not complete stays recoverable
    // via `finish_update` (even after a page reload) rather than trapping the owner in `waiting`!
    if (plan.repair && (row.state === 'planned' || (row.state === 'approved' && env.dispatch?.accepted !== true))) {
      return build('recovery_mixed', true);
    }
    return build('waiting', true);
  }

  // 3. Explicit recovery_required state
  if (row.state === 'recovery_required') {
    const recView = plan.artifactType === 'core' ? classifyCoreRecovery() : classifyAppRecovery();
    return build(recView, true);
  }

  // 4. Terminal states (`succeeded`, `failed`, `compensated`)
  if (row.state === 'succeeded') {
    if (input.observedCore.versionState !== 'aligned' && plan.artifactType === 'core') {
      return build(classifyCoreRecovery(), true);
    }
    // Finding 12: when Core is aligned and a newer release is available, transition to idle so owner can Update
    if (releaseCheck.status === 'available') {
      return {
        schemaVersion: '1.0.0',
        view: 'idle',
        subject: null,
        progress: null,
        releaseCheck,
        blockedBy: null,
        liveDashboard: resolvedLiveDashboard,
        action: actionForView('idle'),
        observation: null,
      };
    }
    return build('succeeded', false);
  }

  if (row.state === 'compensated') {
    if (plan.artifactType === 'core' && input.observedCore.versionState !== 'aligned') {
      return build(classifyCoreRecovery(), true);
    }
    if (!env.claim && !env.reconciliation) {
      return build('cancelled', false);
    }
    return build('closed', false);
  }

  if (row.state === 'failed') {
    // Already-closed Core op while Core is STILL mismatched -> recovery using this latest claimed Core op as source!
    if (plan.artifactType === 'core' && input.observedCore.versionState !== 'aligned') {
      return build(classifyCoreRecovery(), true);
    }
    // F-1: App op superseded by an unclaimed return plan -> keep showing App recovery so owner can retry return_previous
    const failedRec = env.reconciliation as { resolution?: string } | null | undefined;
    if (plan.artifactType === 'app' && failedRec?.resolution === 'superseded_by_return' && !isReturnedToPrevious) {
      return build(classifyAppRecovery(), true);
    }
    // P3 (C1 daily budget): Executor refused dispatch with 429 DAILY_BUDGET_EXHAUSTED before any change ->
    // close as failed_unchanged with explicit budgetExhausted + resetAtUtc (never 'cancelled' and never 'waiting').
    if (!env.claim && !env.receipt && !env.reconciliation && env.dispatch?.errorCode === 'DAILY_BUDGET_EXHAUSTED') {
      return {
        ...build('failed_unchanged', false),
        budgetExhausted: {
          errorCode: 'DAILY_BUDGET_EXHAUSTED',
          resetAtUtc: env.dispatch.resetAtUtc ?? null,
          instanceTimezone: input.instanceTimezone ?? null,
        },
      };
    }
    // Finding 10: cancelled before claim is stored as failed without claim, receipt, or reconciliation
    if (!env.claim && !env.receipt && !env.reconciliation) {
      return build('cancelled', false);
    }
    if (env.reconciliation) {
      return build('closed', false);
    }
    if (env.receipt && env.receipt.sideEffectsStarted === false) {
      return build('failed_unchanged', false);
    }
    return build('closed', false);
  }

  return build('recovery_unknown', true);
}

/**
 * Derive Executor `/v1/operations/observe` URL from Core's `EXECUTOR_DISPATCH_URL`.
 * Uses Core's `EXECUTOR_DISPATCH_TOKEN` (never an operator token).
 */
function resolveExecutorObserveUrl(env: Env): string | null {
  const dispatchUrl = (env.EXECUTOR_DISPATCH_URL ?? '').trim();
  if (!dispatchUrl) return null;
  try {
    const u = new URL(dispatchUrl);
    if (u.protocol !== 'https:') return null;
    return `${u.origin}/v1/operations/observe`;
  } catch {
    return null;
  }
}

/**
 * R-5: Walk `returnToPrevious.sourceOpId` / `repair.sourceOpId` back to the original operation
 * that holds the durable pre-change `wb_exec_returns` record.
 */
async function resolveRootSourceOpId(
  db: D1Database,
  startOpId: string,
  startEnvelope: OperationJournalEnvelope
): Promise<string> {
  let currentOpId = startOpId;
  let currentEnv: OperationJournalEnvelope | null = startEnvelope;
  const visited = new Set<string>([startOpId]);
  for (let hop = 0; hop < 8; hop += 1) {
    const parentOpId = currentEnv?.plan?.returnToPrevious?.sourceOpId ?? currentEnv?.plan?.repair?.sourceOpId ?? null;
    if (!parentOpId || visited.has(parentOpId)) break;
    visited.add(parentOpId);
    const parentRow = (await db
      .prepare(`SELECT steps_json FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
      .bind(parentOpId)
      .first()) as { steps_json?: string } | null;
    if (!parentRow?.steps_json) {
      currentOpId = parentOpId;
      break;
    }
    currentOpId = parentOpId;
    currentEnv = parseOperationEnvelope(parentRow.steps_json);
  }
  return currentOpId;
}

export async function observeOperationFromExecutor(
  env: Env,
  params: { instanceId: string; opId: string; planHash: string; rootSourceOpId?: string | null }
): Promise<
  | { ok: true; observation: ServerExecutorObservation }
  | { ok: false; status: 502 | 503; code: string; error: string }
> {
  const observeUrl = resolveExecutorObserveUrl(env);
  const dispatchToken = (env.EXECUTOR_DISPATCH_TOKEN ?? '').trim();
  if (!observeUrl || !dispatchToken) {
    return {
      ok: false,
      status: 503,
      code: 'EXECUTOR_OBSERVE_UNCONFIGURED',
      error: 'Executor dispatch URL or token is not configured for server-side observation.',
    };
  }
  let res: Response;
  try {
    res = await fetch(observeUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${dispatchToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        schemaVersion: '1.0.0',
        instanceId: params.instanceId,
        opId: params.opId,
        planHash: params.planHash,
        ...(params.rootSourceOpId && params.rootSourceOpId !== params.opId
          ? { rootSourceOpId: params.rootSourceOpId }
          : {}),
      }),
    });
  } catch (err) {
    return {
      ok: false,
      status: 502,
      code: 'EXECUTOR_OBSERVE_UNREACHABLE',
      error: `Executor observation request failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!res.ok) {
    return {
      ok: false,
      status: 502,
      code: 'EXECUTOR_OBSERVE_HTTP_ERROR',
      error: `Executor observation endpoint returned HTTP ${res.status}`,
    };
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (
    !body ||
    body.success !== true ||
    body.opId !== params.opId ||
    body.planHash !== params.planHash ||
    (body.execution !== 'running' && body.execution !== 'stopped' && body.execution !== 'unknown') ||
    typeof body.checkedAt !== 'string'
  ) {
    return {
      ok: false,
      status: 502,
      code: 'EXECUTOR_OBSERVE_MALFORMED',
      error: 'Executor observation response was malformed or mismatched.',
    };
  }
  const liveObj = (body.live && typeof body.live === 'object' ? body.live : {}) as Record<string, unknown>;
  const dashObj = (liveObj.dashboard && typeof liveObj.dashboard === 'object' ? liveObj.dashboard : {}) as Record<
    string,
    unknown
  >;
  const observation: ServerExecutorObservation = {
    schemaVersion: '1.0.0',
    opId: params.opId,
    planHash: params.planHash,
    execution: body.execution,
    chainStatus: typeof body.chainStatus === 'string' ? body.chainStatus : 'unknown',
    claimId: typeof body.claimId === 'string' ? body.claimId : null,
    checkedAt: body.checkedAt,
    lastCompletedStep: typeof body.lastCompletedStep === 'string' ? body.lastCompletedStep : null,
    uncertainStep: typeof body.uncertainStep === 'string' ? body.uncertainStep : null,
    stepNumber: typeof body.stepNumber === 'number' ? body.stepNumber : null,
    totalSteps: typeof body.totalSteps === 'number' ? body.totalSteps : null,
    ledgerRunMatched: body.ledgerRunMatched === true,
    uploadedWorkerVersionId: typeof body.uploadedWorkerVersionId === 'string' ? body.uploadedWorkerVersionId : null,
    returnRecord:
      body.returnRecord && typeof body.returnRecord === 'object' && !Array.isArray(body.returnRecord)
        ? {
            state: String((body.returnRecord as Record<string, unknown>).state ?? ''),
            previousVersion: String((body.returnRecord as Record<string, unknown>).previousVersion ?? ''),
            previousDigest: String((body.returnRecord as Record<string, unknown>).previousDigest ?? ''),
            previousHasR2Binding: (body.returnRecord as Record<string, unknown>).previousHasR2Binding === true,
            hasNewWorkerVersionId: (body.returnRecord as Record<string, unknown>).hasNewWorkerVersionId === true,
            failureCode:
              typeof (body.returnRecord as Record<string, unknown>).failureCode === 'string'
                ? String((body.returnRecord as Record<string, unknown>).failureCode)
                : null,
            reason:
              typeof (body.returnRecord as Record<string, unknown>).reason === 'string'
                ? String((body.returnRecord as Record<string, unknown>).reason)
                : null,
            requestedBy:
              (body.returnRecord as Record<string, unknown>).requestedBy === 'automatic' ||
              (body.returnRecord as Record<string, unknown>).requestedBy === 'owner'
                ? ((body.returnRecord as Record<string, unknown>).requestedBy as 'automatic' | 'owner')
                : null,
          }
        : null,
    returnEligibility:
      body.returnEligibility && typeof body.returnEligibility === 'object' && !Array.isArray(body.returnEligibility)
        ? {
            reserveRemainingOk: (body.returnEligibility as Record<string, unknown>).reserveRemainingOk === true,
            liveDriftDetected: (body.returnEligibility as Record<string, unknown>).liveDriftDetected === true,
            imageStorageBlocked: (body.returnEligibility as Record<string, unknown>).imageStorageBlocked === true,
            ...(typeof (body.returnEligibility as Record<string, unknown>).liveCheckUnavailable === 'boolean'
              ? { liveCheckUnavailable: (body.returnEligibility as Record<string, unknown>).liveCheckUnavailable === true }
              : {}),
          }
        : null,
    addressIntent:
      body.addressIntent && typeof body.addressIntent === 'object' && !Array.isArray(body.addressIntent)
        ? {
            hostname: String((body.addressIntent as Record<string, unknown>).hostname ?? ''),
            state: String((body.addressIntent as Record<string, unknown>).state ?? ''),
            conflictKind:
              typeof (body.addressIntent as Record<string, unknown>).conflictKind === 'string'
                ? String((body.addressIntent as Record<string, unknown>).conflictKind)
                : null,
            failureCode:
              typeof (body.addressIntent as Record<string, unknown>).failureCode === 'string'
                ? String((body.addressIntent as Record<string, unknown>).failureCode)
                : null,
            updatedAt: String((body.addressIntent as Record<string, unknown>).updatedAt ?? ''),
          }
        : null,
    live: {
      dashboard: {
        status: dashObj.status === 'verified' ? 'verified' : 'unknown',
        htmlSha256: typeof dashObj.htmlSha256 === 'string' ? dashObj.htmlSha256 : undefined,
        dashboardReleaseDigest:
          typeof dashObj.dashboardReleaseDigest === 'string' ? dashObj.dashboardReleaseDigest : undefined,
        configVersion: typeof dashObj.configVersion === 'number' ? dashObj.configVersion : undefined,
        overlayDigest: typeof dashObj.overlayDigest === 'string' ? dashObj.overlayDigest : undefined,
        reason: typeof dashObj.reason === 'string' ? dashObj.reason : undefined,
      },
    },
  };
  return { ok: true, observation };
}

function isPlanUnexpired(env: OperationJournalEnvelope | null, nowMs: number): boolean {
  if (!env) return false;
  const planExpMs = Date.parse(env.plan.expiresAt);
  if (Number.isFinite(planExpMs) && planExpMs <= nowMs) return false;
  const appExpMs = env.approval?.approvalExpiresAt ? Date.parse(env.approval.approvalExpiresAt) : Infinity;
  if (Number.isFinite(appExpMs) && appExpMs <= nowMs) return false;
  return true;
}

/**
 * Authoritative source selection rule for mixed Core recovery (Findings 1, 2, 8, 9):
 * The latest Core operation that was actually claimed. Unclaimed plans (abandoned, expired,
 * or cancelled) can never have changed live resources and are never the source.
 */
export async function selectLatestClaimedCoreOp(db: D1Database): Promise<OperationJournalRow | null> {
  return (await db
    .prepare(
      `SELECT * FROM wb_operation_journal
       WHERE operation_type = 'core_update'
         AND json_extract(steps_json, '$.claim') IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`
    )
    .first()) as OperationJournalRow | null;
}

function isAttachAddressJournalRow(
  row: OperationJournalRow | null | undefined,
  env?: OperationJournalEnvelope | null
): boolean {
  if (!row) return false;
  if (row.operation_subtype === 'attach_address') return true;
  const parsed = env ?? parseOperationEnvelope(row.steps_json);
  return parsed?.plan?.operationType === 'attach_address';
}

async function selectRelevantOperationForRecovery(
  db: D1Database,
  observedCore: ObservedCoreRuntimeRecord,
  nowMs: number
): Promise<OperationJournalRow | null> {
  if (observedCore.versionState !== 'aligned') {
    // 1. When Core is mismatched, first check for a really active Core/App code operation (C-1: exclude attach_address)
    const activeClaimed = (await db
      .prepare(
        `SELECT * FROM wb_operation_journal
         WHERE state IN ('locked_executing', 'verifying')
         ORDER BY created_at DESC LIMIT 5`
      )
      .all()) as { results?: OperationJournalRow[] };
    for (const cand of activeClaimed.results ?? []) {
      if (!isAttachAddressJournalRow(cand)) return cand;
    }

    //    (b) any unexpired repair plan (planned / approved with plan.repair)
    const repairCandidates = (await db
      .prepare(
        `SELECT * FROM wb_operation_journal
         WHERE operation_type = 'core_update'
           AND state IN ('planned', 'approved')
           AND json_extract(steps_json, '$.plan.repair') IS NOT NULL
         ORDER BY created_at DESC LIMIT 5`
      )
      .all()) as { results?: OperationJournalRow[] };
    for (const cand of repairCandidates.results ?? []) {
      const env = parseOperationEnvelope(cand.steps_json);
      if (isPlanUnexpired(env, nowMs)) {
        return cand;
      }
    }

    // 2. Otherwise, the source is ALWAYS the latest Core operation that was claimed.
    return selectLatestClaimedCoreOp(db);
  }

  // Core is aligned (C-1: NEVER select attach_address as a general App code recovery op):
  // 1. Prefer any recovery_required or active claimed Core/App code operation
  const urgentRows = (await db
    .prepare(
      `SELECT * FROM wb_operation_journal
       WHERE state IN ('recovery_required', 'locked_executing', 'verifying')
       ORDER BY created_at DESC LIMIT 10`
    )
    .all()) as { results?: OperationJournalRow[] };
  for (const cand of urgentRows.results ?? []) {
    if (!isAttachAddressJournalRow(cand)) return cand;
  }

  // 2. Next prefer any unexpired planned / approved Core/App code operation
  const openPlans = (await db
    .prepare(
      `SELECT * FROM wb_operation_journal
       WHERE state IN ('approved', 'planned')
       ORDER BY created_at DESC LIMIT 10`
    )
    .all()) as { results?: OperationJournalRow[] };
  for (const cand of openPlans.results ?? []) {
    if (isAttachAddressJournalRow(cand)) continue;
    const env = parseOperationEnvelope(cand.steps_json);
    if (isPlanUnexpired(env, nowMs)) {
      return cand;
    }
  }

  // 3. Otherwise return the most recent Core/App code operation (excluding attach_address)
  const latestRows = (await db
    .prepare(`SELECT * FROM wb_operation_journal ORDER BY created_at DESC LIMIT 10`)
    .all()) as { results?: OperationJournalRow[] };
  for (const cand of latestRows.results ?? []) {
    if (!isAttachAddressJournalRow(cand)) return cand;
  }
  return null;
}

async function readStoredReleaseCheck(
  db: D1Database,
  observedCore: ObservedCoreRuntimeRecord
): Promise<ReleaseCheckSummary> {
  try {
    const row = (await db
      .prepare(`SELECT value FROM wb_settings WHERE key = 'instance.updates.last_release_check' LIMIT 1`)
      .first()) as { value?: string } | null;
    if (row?.value) {
      const parsed = JSON.parse(row.value) as {
        status?: unknown;
        checkedAt?: unknown;
        offeredVersion?: unknown;
      };
      const checkedAt = typeof parsed.checkedAt === 'string' ? parsed.checkedAt : null;
      if (parsed.status === 'available') {
        // C3: `available` is valid ONLY while the offered version is strictly higher than the running version.
        const runningVer = observedCore.coreReleaseVersion || observedCore.apiVersion;
        const offeredVer = typeof parsed.offeredVersion === 'string' ? parsed.offeredVersion.trim() : '';
        if (runningVer && offeredVer) {
          try {
            if (compareSemVer(offeredVer, runningVer) === 1) {
              return { status: 'available', checkedAt };
            }
          } catch {
            // fall through to up_to_date
          }
        }
        return { status: 'up_to_date', checkedAt };
      }
      if (parsed.status === 'up_to_date' || parsed.status === 'failed' || parsed.status === 'not_checked') {
        return { status: parsed.status, checkedAt };
      }
    }
  } catch {
    // ignore malformed setting
  }
  return { status: 'not_checked', checkedAt: null };
}

export async function getRecoverySnapshot(
  db: D1Database,
  env: Env,
  opId?: string | null
): Promise<LifecycleRecoverySnapshot> {
  const nowMs = Date.now();
  const instanceId = (env.CORE_INSTANCE_ID ?? '').trim();
  let activeExecutorLock: ActiveExecutorUpgradeLock | null = null;
  if (instanceId) {
    const reconciled = await reconcileStuckExecutorUpgradeLocks(db, {
      lockKey: `instance:${instanceId}`,
      executorDispatchUrl: env.EXECUTOR_DISPATCH_URL,
      nowIso: new Date(nowMs).toISOString(),
    }).catch(() => null);
    activeExecutorLock = reconciled?.activeLock ?? null;
  }
  const observedCore = await getObservedCoreState(db, env);
  const releaseCheck = await readStoredReleaseCheck(db, observedCore);
  const rawRow = opId
    ? ((await db.prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`).bind(opId).first()) as OperationJournalRow | null)
    : await selectRelevantOperationForRecovery(db, observedCore, nowMs);
  // C-1: Never treat an attach_address operation as a general Core/App code recovery subject!
  const row = isAttachAddressJournalRow(rawRow) ? null : rawRow;
  const envelope = row ? parseOperationEnvelope(row.steps_json) : null;
  const storedObs = (envelope as (OperationJournalEnvelope & { serverObservation?: ServerExecutorObservation | null }) | null)
    ?.serverObservation ?? null;
  const instanceTimezone =
    envelope?.dispatch?.errorCode === 'DAILY_BUDGET_EXHAUSTED' ? await readInstanceTimezoneSetting(db) : null;

  let snapshot = computeLifecycleView({
    row,
    envelope,
    observedCore,
    liveApiDigest: env.CORE_API_RELEASE_DIGEST ?? null,
    liveOverlayConfigVersion: env.CORE_OVERLAY_CONFIG_VERSION ? Number(env.CORE_OVERLAY_CONFIG_VERSION) : null,
    liveOverlayDigest: env.CORE_OVERLAY_DIGEST ?? null,
    observation: storedObs,
    nowMs,
    releaseCheck,
    instanceTimezone,
  });
  // C-1: If an attach_address op is currently holding the active site lock, surface it ONLY as `blockedBy`
  // so System Updates explains why it is waiting (with a link to the App's address screen) without offering App recovery actions.
  if (!snapshot.blockedBy) {
    const activeAddrRows = (await db
      .prepare(
        `SELECT * FROM wb_operation_journal
         WHERE state IN ('locked_executing', 'verifying')
         ORDER BY created_at DESC LIMIT 5`
      )
      .all()) as { results?: OperationJournalRow[] };
    const activeAddr = (activeAddrRows.results ?? []).find((r) => isAttachAddressJournalRow(r)) ?? null;
    if (activeAddr) {
      const addrEnv = parseOperationEnvelope(activeAddr.steps_json);
      if (addrEnv) {
        snapshot = {
          ...snapshot,
          blockedBy: {
            subject: {
              opId: activeAddr.op_id,
              operationType: 'attach_address',
              artifactType: 'app',
              targetSlug: activeAddr.target_slug,
              fromVersion: addrEnv.plan.expectedObservedVersion ?? null,
              toVersion: addrEnv.plan.targetVersion,
              planHash: activeAddr.plan_hash,
            },
            view: 'running',
          },
        };
      }
    }
  }
  return activeExecutorLock ? { ...snapshot, executorCheckInProgress: activeExecutorLock } : snapshot;
}

export async function checkRecoveryOperation(
  db: D1Database,
  env: Env,
  params: { instanceId: string; opId: string }
): Promise<
  | { ok: true; snapshot: LifecycleRecoverySnapshot }
  | { ok: false; status: 404 | 409 | 502 | 503; code: string; error: string }
> {
  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(params.opId)
    .first()) as OperationJournalRow | null;
  if (!row) {
    return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: 'Operation not found.' };
  }
  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope || envelope.plan.instanceId !== params.instanceId) {
    return { ok: false, status: 409, code: 'INSTANCE_MISMATCH', error: 'Operation does not belong to this instance.' };
  }
  // C-1: attach_address has its own dedicated recovery path and must NEVER run through general App recovery!
  if (isAttachAddressJournalRow(row, envelope)) {
    return {
      ok: false,
      status: 409,
      code: 'ATTACH_ADDRESS_USE_DEDICATED_RECOVERY',
      error: 'Public address operations use the App public address recovery screen and never modify App installation status.',
    };
  }

  const rootSourceOpId = await resolveRootSourceOpId(db, row.op_id, envelope);
  const obsRes = await observeOperationFromExecutor(env, {
    instanceId: params.instanceId,
    opId: row.op_id,
    planHash: row.plan_hash,
    rootSourceOpId,
  });
  if (!obsRes.ok) {
    const err = obsRes as { ok: false; status: 502 | 503; code: string; error: string };
    return err;
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const observedCore = await getObservedCoreState(db, env);
  const releaseCheck = await readStoredReleaseCheck(db, observedCore);
  const nextEnvelope: Record<string, unknown> = {
    ...envelope,
    serverObservation: obsRes.observation,
  };

  // Compute preview view to detect Finding 11: verified-stopped App op must switch App off immediately!
  const previewSnap = computeLifecycleView({
    row,
    envelope: nextEnvelope as unknown as OperationJournalEnvelope,
    observedCore,
    liveApiDigest: env.CORE_API_RELEASE_DIGEST ?? null,
    liveOverlayConfigVersion: env.CORE_OVERLAY_CONFIG_VERSION ? Number(env.CORE_OVERLAY_CONFIG_VERSION) : null,
    liveOverlayDigest: env.CORE_OVERLAY_DIGEST ?? null,
    observation: obsRes.observation,
    nowMs,
    releaseCheck,
  });

  let nextState = row.state;
  const stmts: D1PreparedStatement[] = [];
  if (
    envelope.plan.artifactType === 'app' &&
    previewSnap.view === 'recovery_app' &&
    (row.state === 'locked_executing' || row.state === 'verifying' || row.state === 'recovery_required')
  ) {
    nextState = 'recovery_required';
    if (row.state !== 'recovery_required') {
      nextEnvelope.steps = [
        ...envelope.steps,
        {
          at: nowIso,
          state: 'recovery_required',
          event: 'RECOVERY_CHECK_VERIFIED_STOPPED_APP',
          detail: 'Server verified Executor stopped; App switched off pending close',
        },
      ];
    }
    stmts.push(
      db
        .prepare(`UPDATE wb_operation_journal SET state = 'recovery_required', steps_json = ?1, updated_at = ?2 WHERE op_id = ?3 AND updated_at = ?4`)
        .bind(JSON.stringify(nextEnvelope), nowIso, row.op_id, row.updated_at),
      db
        .prepare(
          `UPDATE wb_local_installations
           SET status = 'recovery_required', updated_at = ?1
           WHERE slug = ?2 AND status != 'disabled'
             AND EXISTS (SELECT 1 FROM wb_operation_journal WHERE op_id = ?3 AND updated_at = ?1 AND state = 'recovery_required')`
        )
        .bind(nowIso, envelope.plan.targetSlug, row.op_id),
      db
        .prepare(
          `UPDATE wb_provisioned_hosts
           SET status = 'revoked', revoked_at = ?1
           WHERE slug = ?2 AND status IN ('active', 'provisioned')
             AND EXISTS (SELECT 1 FROM wb_operation_journal WHERE op_id = ?3 AND updated_at = ?1 AND state = 'recovery_required')`
        )
        .bind(nowIso, envelope.plan.targetSlug, row.op_id)
    );
    await db.batch(stmts);
  } else {
    await db
      .prepare(`UPDATE wb_operation_journal SET steps_json = ?1, updated_at = ?2 WHERE op_id = ?3 AND updated_at = ?4`)
      .bind(JSON.stringify(nextEnvelope), nowIso, row.op_id, row.updated_at)
      .run();
  }

  const snapshot = computeLifecycleView({
    row: { ...row, state: nextState, steps_json: JSON.stringify(nextEnvelope), updated_at: nowIso },
    envelope: nextEnvelope as unknown as OperationJournalEnvelope,
    observedCore,
    liveApiDigest: env.CORE_API_RELEASE_DIGEST ?? null,
    liveOverlayConfigVersion: env.CORE_OVERLAY_CONFIG_VERSION ? Number(env.CORE_OVERLAY_CONFIG_VERSION) : null,
    liveOverlayDigest: env.CORE_OVERLAY_DIGEST ?? null,
    observation: obsRes.observation,
    nowMs,
    releaseCheck,
  });
  return { ok: true, snapshot };
}

export async function resolveRecoveryOperation(
  db: D1Database,
  env: Env,
  params: {
    instanceId: string;
    opId: string;
    expectedPlanHash: string;
    expectedView: LifecycleView;
    action: string;
    actorSub: string;
    actorSid: string;
  }
): Promise<
  | {
      ok: true;
      snapshot: LifecycleRecoverySnapshot;
      repairPlan?: {
        opId: string;
        planHash: string;
        targetVersion: string;
        expectedOverlayConfigVersion: number;
        alreadyApproved?: boolean;
      };
      returnPlan?: {
        opId: string;
        planHash: string;
        sourceOpId: string;
        sourcePlanHash: string;
        targetSlug: string;
        targetVersion: string;
      };
    }
  | { ok: false; status: 400 | 404 | 409 | 502 | 503; code: string; error: string; view?: LifecycleView }
> {
  const row = (await db
    .prepare(`SELECT * FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
    .bind(params.opId)
    .first()) as OperationJournalRow | null;
  if (!row) {
    return { ok: false, status: 404, code: 'OPERATION_NOT_FOUND', error: 'Operation not found.' };
  }
  const envelope = parseOperationEnvelope(row.steps_json);
  if (!envelope || envelope.plan.instanceId !== params.instanceId) {
    return { ok: false, status: 409, code: 'INSTANCE_MISMATCH', error: 'Operation does not belong to this instance.' };
  }
  // C-1: attach_address has its own dedicated recovery path and must NEVER run through general App recovery!
  if (isAttachAddressJournalRow(row, envelope)) {
    return {
      ok: false,
      status: 409,
      code: 'ATTACH_ADDRESS_USE_DEDICATED_RECOVERY',
      error: 'Public address operations use the App public address recovery screen and never modify App installation status.',
    };
  }
  if (row.plan_hash !== params.expectedPlanHash.trim().toLowerCase()) {
    return { ok: false, status: 409, code: 'PLAN_HASH_MISMATCH', error: 'expectedPlanHash does not match operation.' };
  }

  const nowMs = Date.now();
  const isPendingUnclaimedRepair =
    Boolean(envelope.plan.repair) &&
    (row.state === 'planned' || (row.state === 'approved' && envelope.dispatch?.accepted !== true)) &&
    isPlanUnexpired(envelope, nowMs);

  // Always re-observe live state at the moment of resolve (Section 5.4)!
  // For a pending unclaimed repair plan (C2), observe its claimed source op instead of the unclaimed repair opId.
  const obsTargetOpId = isPendingUnclaimedRepair ? envelope.plan.repair!.sourceOpId : row.op_id;
  const obsTargetPlanHash = isPendingUnclaimedRepair ? envelope.plan.repair!.sourcePlanHash : row.plan_hash;
  const rootSourceOpId = await resolveRootSourceOpId(db, row.op_id, envelope);
  const obsRes = await observeOperationFromExecutor(env, {
    instanceId: params.instanceId,
    opId: obsTargetOpId,
    planHash: obsTargetPlanHash,
    rootSourceOpId,
  });
  if (!obsRes.ok) {
    const err = obsRes as { ok: false; status: 502 | 503; code: string; error: string };
    return err;
  }

  const observedCore = await getObservedCoreState(db, env);
  const nowIso = new Date(nowMs).toISOString();
  const envelopeWithObs = {
    ...envelope,
    serverObservation: obsRes.observation,
  };
  const liveSnapshot = computeLifecycleView({
    row,
    envelope: envelopeWithObs as OperationJournalEnvelope,
    observedCore,
    liveApiDigest: env.CORE_API_RELEASE_DIGEST ?? null,
    liveOverlayConfigVersion: env.CORE_OVERLAY_CONFIG_VERSION ? Number(env.CORE_OVERLAY_CONFIG_VERSION) : null,
    liveOverlayDigest: env.CORE_OVERLAY_DIGEST ?? null,
    observation: obsRes.observation,
    nowMs,
  });

  if (liveSnapshot.view !== params.expectedView) {
    return {
      ok: false,
      status: 409,
      code: 'RECOVERY_VIEW_CHANGED',
      error: `Live recovery view is "${liveSnapshot.view}", not expected "${params.expectedView}".`,
      view: liveSnapshot.view,
    };
  }
  if (liveSnapshot.view === 'recovery_unknown') {
    return {
      ok: false,
      status: 409,
      code: 'RECOVERY_STATE_UNKNOWN',
      error: 'Cannot resolve while Executor or live state is unknown.',
      view: 'recovery_unknown',
    };
  }
  const expectedAction = actionForView(liveSnapshot.view);
  const allowedFurther = Array.isArray(liveSnapshot.furtherActions) && liveSnapshot.furtherActions.includes(params.action as Exclude<RecoveryAction, null>);
  if ((!expectedAction || params.action !== expectedAction) && !allowedFurther) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_RECOVERY_ACTION',
      error: `Action "${params.action}" is not allowed for view "${liveSnapshot.view}" (expected "${expectedAction}").`,
    };
  }

  const plan = envelope.plan;

  // C2: If `finish_update` is requested on an existing unexpired unclaimed repair plan,
  // reuse that SAME repair plan (do NOT create a second plan) after verifying source & no other active op!
  if (isPendingUnclaimedRepair && liveSnapshot.view === 'recovery_mixed' && params.action === 'finish_update') {
    const latestClaimedCore = await selectLatestClaimedCoreOp(db);
    if (!latestClaimedCore || latestClaimedCore.op_id !== plan.repair!.sourceOpId) {
      return {
        ok: false,
        status: 409,
        code: 'SOURCE_NOT_LATEST_CORE_OP',
        error: 'Repair plan source is no longer the latest claimed Core operation.',
      };
    }
    const otherActive = (await db
      .prepare(
        `SELECT op_id FROM wb_operation_journal
         WHERE op_id != ?1 AND state IN ('locked_executing', 'verifying')
         LIMIT 1`
      )
      .bind(row.op_id)
      .first()) as { op_id?: string } | null;
    if (otherActive?.op_id) {
      return {
        ok: false,
        status: 409,
        code: 'ANOTHER_OPERATION_ACTIVE',
        error: `Another operation (${otherActive.op_id}) is currently active.`,
      };
    }
    return {
      ok: true,
      snapshot: liveSnapshot,
      repairPlan: {
        opId: row.op_id,
        planHash: row.plan_hash,
        targetVersion: plan.targetVersion,
        expectedOverlayConfigVersion: plan.expectedOverlayConfigVersion ?? 1,
        alreadyApproved: row.state === 'approved',
      },
    };
  }

  // Findings 1, 2, 8: For ALL Core recovery resolutions, verify row is the latest CLAIMED Core op
  // and no other active claimed operation exists.
  if (
    plan.artifactType === 'core' &&
    (params.action === 'close_old' ||
      params.action === 'confirm_new' ||
      params.action === 'finish_update' ||
      params.action === 'return_previous')
  ) {
    const latestClaimedCore = await selectLatestClaimedCoreOp(db);
    if (!latestClaimedCore || latestClaimedCore.op_id !== row.op_id) {
      return {
        ok: false,
        status: 409,
        code: 'SOURCE_NOT_LATEST_CORE_OP',
        error: 'Core recovery can only be resolved on the latest claimed Core operation.',
      };
    }
    const otherActive = (await db
      .prepare(
        `SELECT op_id FROM wb_operation_journal
         WHERE op_id != ?1 AND state IN ('locked_executing', 'verifying')
         LIMIT 1`
      )
      .bind(row.op_id)
      .first()) as { op_id?: string } | null;
    if (otherActive?.op_id) {
      return {
        ok: false,
        status: 409,
        code: 'ANOTHER_OPERATION_ACTIVE',
        error: `Another operation (${otherActive.op_id}) is currently active.`,
      };
    }
  }

  // Case 1: recovery_old -> restore old aligned baseline from stored plan & close op atomically (Finding 6: WHERE EXISTS on every write)
  if (liveSnapshot.view === 'recovery_old' && params.action === 'close_old') {
    const oldVer = plan.expectedCoreReleaseVersion ?? plan.expectedObservedVersion;
    const oldApiDig = plan.expectedPrevCoreApiDigest ?? plan.expectedObservedDigest;
    const oldDashDig = plan.expectedPrevCoreDashboardDigest;
    const oldOvVer = plan.expectedPrevOverlayConfigVersion ?? 1;
    const oldOvDig = plan.expectedPrevOverlayDigest;
    if (!oldVer || !oldApiDig || !oldDashDig || !oldOvDig) {
      return {
        ok: false,
        status: 409,
        code: 'BASELINE_IDENTITY_INCOMPLETE',
        error: 'Stored plan is missing baseline Core digests required to restore old state.',
      };
    }
    const closedEnv = {
      ...envelopeWithObs,
      reconciliation: {
        reconciledAt: nowIso,
        reconciledBySub: params.actorSub,
        reconciledBySid: params.actorSid,
        resolutionNote: 'Closed via server-verified recovery_old',
        resolution: 'closed_old',
      },
      steps: [
        ...envelope.steps,
        { at: nowIso, state: 'failed' as const, event: 'RECOVERY_CLOSED_OLD', detail: 'Server-verified both API and Dashboard on old version' },
      ],
    };
    const restoredObserved = JSON.stringify({
      coreReleaseVersion: oldVer,
      apiVersion: oldVer,
      apiReleaseDigest: oldApiDig,
      dashboardVersion: oldVer,
      dashboardReleaseDigest: oldDashDig,
      overlayConfigVersion: oldOvVer,
      overlayDigest: oldOvDig,
      versionState: 'aligned',
      source: 'recovery_verified',
      observedAt: nowIso,
    });
    const batchOut = await db.batch([
      db
        .prepare(`UPDATE wb_operation_journal SET state = 'failed', steps_json = ?1, updated_at = ?2 WHERE op_id = ?3 AND updated_at = ?4`)
        .bind(JSON.stringify(closedEnv), nowIso, row.op_id, row.updated_at),
      db
        .prepare(
          `INSERT INTO wb_settings (key, value, group_name, created_at, updated_at)
           SELECT 'instance.runtime.observed_core', ?1, 'system', ?2, ?2
           WHERE EXISTS (
             SELECT 1 FROM wb_operation_journal
             WHERE op_id = ?3 AND state = 'failed' AND updated_at = ?2
           )
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .bind(restoredObserved, nowIso, row.op_id),
    ]);
    if (Number((batchOut[0] as { meta?: { changes?: number } })?.meta?.changes ?? 0) !== 1) {
      return { ok: false, status: 409, code: 'CONCURRENT_RECOVERY_MODIFICATION', error: 'Operation was modified concurrently.' };
    }
    const afterSnap = await getRecoverySnapshot(db, env, row.op_id);
    return { ok: true, snapshot: afterSnap };
  }

  // Case 2: recovery_new -> verify overlay + target migrations, then confirm succeeded atomically (Finding 6: WHERE EXISTS on every write)
  if (liveSnapshot.view === 'recovery_new' && params.action === 'confirm_new') {
    const dash = obsRes.observation.live.dashboard;
    if (!plan.coreApiVersion || !plan.coreApiReleaseDigest || !plan.coreDashboardVersion || !plan.coreDashboardReleaseDigest) {
      return { ok: false, status: 409, code: 'TARGET_IDENTITY_INCOMPLETE', error: 'Stored plan missing target Core identities.' };
    }
    if (
      typeof dash.configVersion !== 'number' ||
      !dash.overlayDigest ||
      !SHA256_HEX_RE.test(dash.overlayDigest) ||
      (plan.expectedOverlayConfigVersion !== null && dash.configVersion !== plan.expectedOverlayConfigVersion)
    ) {
      return { ok: false, status: 409, code: 'OVERLAY_NOT_CONFIRMED', error: 'Live Dashboard overlay version/digest do not match target plan.' };
    }
    // Verify target migrations are present in wb_migration_journal
    const descVerify = await verifyDescriptorWithEnv(plan.descriptorJwt, env);
    if (!descVerify.ok) {
      return { ok: false, status: 409, code: 'DESCRIPTOR_INVALID', error: descVerify.error };
    }
    for (const mig of descVerify.payload.migrationsDigests ?? []) {
      const mRow = (await db
        .prepare(`SELECT sha256, status FROM wb_migration_journal WHERE owner_slug = 'webbios-core' AND migration_id = ?1 LIMIT 1`)
        .bind(mig.id)
        .first()) as { sha256?: string; status?: string } | null;
      if (!mRow || mRow.status !== 'applied' || mRow.sha256 !== mig.sha256) {
        return {
          ok: false,
          status: 409,
          code: 'TARGET_MIGRATION_MISSING',
          error: `Target migration "${mig.id}" is not confirmed in wb_migration_journal.`,
        };
      }
    }
    const succeededEnv = {
      ...envelopeWithObs,
      reconciliation: {
        reconciledAt: nowIso,
        reconciledBySub: params.actorSub,
        reconciledBySid: params.actorSid,
        resolutionNote: 'Confirmed via server-verified recovery_new',
        resolution: 'confirmed_new',
      },
      steps: [
        ...envelope.steps,
        { at: nowIso, state: 'succeeded' as const, event: 'RECOVERY_CONFIRMED_NEW', detail: 'Server-verified both API and Dashboard on target version' },
      ],
    };
    const alignedTarget = JSON.stringify({
      coreReleaseVersion: plan.targetVersion,
      apiVersion: plan.coreApiVersion,
      apiReleaseDigest: plan.coreApiReleaseDigest,
      dashboardVersion: plan.coreDashboardVersion,
      dashboardReleaseDigest: plan.coreDashboardReleaseDigest,
      overlayConfigVersion: dash.configVersion,
      overlayDigest: dash.overlayDigest,
      versionState: 'aligned',
      source: 'recovery_verified',
      observedAt: nowIso,
    });
    const batchOut = await db.batch([
      db
        .prepare(`UPDATE wb_operation_journal SET state = 'succeeded', steps_json = ?1, updated_at = ?2 WHERE op_id = ?3 AND updated_at = ?4`)
        .bind(JSON.stringify(succeededEnv), nowIso, row.op_id, row.updated_at),
      db
        .prepare(
          `INSERT INTO wb_settings (key, value, group_name, created_at, updated_at)
           SELECT 'instance.runtime.observed_core', ?1, 'system', ?2, ?2
           WHERE EXISTS (
             SELECT 1 FROM wb_operation_journal
             WHERE op_id = ?3 AND state = 'succeeded' AND updated_at = ?2
           )
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
        )
        .bind(alignedTarget, nowIso, row.op_id),
    ]);
    if (Number((batchOut[0] as { meta?: { changes?: number } })?.meta?.changes ?? 0) !== 1) {
      return { ok: false, status: 409, code: 'CONCURRENT_RECOVERY_MODIFICATION', error: 'Operation was modified concurrently.' };
    }
    const afterSnap = await getRecoverySnapshot(db, env, row.op_id);
    return { ok: true, snapshot: afterSnap };
  }

  // Case 3: recovery_app -> close failed App op, keep App disabled with data intact, revoke active host, release lock (Finding 6: WHERE EXISTS)
  if (liveSnapshot.view === 'recovery_app' && params.action === 'close_failed_app') {
    const closedEnv = {
      ...envelopeWithObs,
      reconciliation: {
        reconciledAt: nowIso,
        reconciledBySub: params.actorSub,
        reconciledBySid: params.actorSid,
        resolutionNote: 'Closed failed App operation via server-verified recovery_app',
        resolution: 'closed_failed_app',
      },
      steps: [
        ...envelope.steps,
        { at: nowIso, state: 'failed' as const, event: 'RECOVERY_CLOSED_APP', detail: 'App left disabled with data retained' },
      ],
    };
    const batchOut = await db.batch([
      db
        .prepare(`UPDATE wb_operation_journal SET state = 'failed', steps_json = ?1, updated_at = ?2 WHERE op_id = ?3 AND updated_at = ?4`)
        .bind(JSON.stringify(closedEnv), nowIso, row.op_id, row.updated_at),
      db
        .prepare(
          `UPDATE wb_local_installations
           SET status = 'disabled', updated_at = ?1
           WHERE slug = ?2
             AND EXISTS (
               SELECT 1 FROM wb_operation_journal
               WHERE op_id = ?3 AND state = 'failed' AND updated_at = ?1
             )`
        )
        .bind(nowIso, plan.targetSlug, row.op_id),
      db
        .prepare(
          `UPDATE wb_provisioned_hosts
           SET status = 'revoked', revoked_at = ?1
           WHERE slug = ?2 AND status IN ('active', 'provisioned')
             AND EXISTS (
               SELECT 1 FROM wb_operation_journal
               WHERE op_id = ?3 AND state = 'failed' AND updated_at = ?1
             )`
        )
        .bind(nowIso, plan.targetSlug, row.op_id),
    ]);
    if (Number((batchOut[0] as { meta?: { changes?: number } })?.meta?.changes ?? 0) !== 1) {
      return { ok: false, status: 409, code: 'CONCURRENT_RECOVERY_MODIFICATION', error: 'Operation was modified concurrently.' };
    }
    const afterSnap = await getRecoverySnapshot(db, env, row.op_id);
    return { ok: true, snapshot: afterSnap };
  }

  // Case 4: recovery_mixed -> Section 6 Narrow Signed Repair Path!
  if (liveSnapshot.view === 'recovery_mixed' && params.action === 'finish_update') {
    // 1. Re-verify descriptor signature (and revocation if configured)
    const descVerify = await verifyDescriptorWithEnv(plan.descriptorJwt, env);
    if (!descVerify.ok) {
      return { ok: false, status: 409, code: 'DESCRIPTOR_VERIFICATION_FAILED', error: descVerify.error };
    }

    // 2. Compute strictly higher expectedOverlayConfigVersion than both recorded & live overlay versions (Section 6 Item 7)
    const liveOvVer = obsRes.observation.live.dashboard.configVersion ?? 0;
    const storedOvVer = typeof observedCore.overlayConfigVersion === 'number' ? observedCore.overlayConfigVersion : 0;
    const sourceOvVer = typeof plan.expectedOverlayConfigVersion === 'number' ? plan.expectedOverlayConfigVersion : 0;
    const nextOverlayConfigVersion = Math.max(liveOvVer, storedOvVer, sourceOvVer) + 1;

    const observedApiDigest = (env.CORE_API_RELEASE_DIGEST ?? '').trim().toLowerCase();
    const observedDashboardDigest = (obsRes.observation.live.dashboard.dashboardReleaseDigest ?? '').trim().toLowerCase();

    const repairOpId = newRecoveryOpId();
    const createdAtMs = Date.now();
    const createdAtIso = new Date(createdAtMs).toISOString();
    const expiresAtIso = new Date(createdAtMs + 15 * 60 * 1000).toISOString();

    // R-5 & M3: Explicitly strip `returnToPrevious` and `r2StorageBind` when building a `repair` ("Finish the update") plan
    // so an interrupted r2StorageBind or failed owner return can always proceed cleanly to Finish the update.
    const { returnToPrevious: _omitReturn, r2StorageBind: _omitR2Bind, ...basePlanWithoutReturn } = plan;
    const repairPlanPayload: ImmutableOperationPlanPayload & {
      repair: {
        sourceOpId: string;
        sourcePlanHash: string;
        observedApiDigest: string;
        observedDashboardDigest: string;
      };
    } = {
      ...basePlanWithoutReturn,
      opId: repairOpId,
      expectedOverlayConfigVersion: nextOverlayConfigVersion,
      expectedStatus: 'intermediate_mismatch',
      createdBySub: params.actorSub,
      createdBySid: params.actorSid,
      nonce: crypto.randomUUID().replace(/-/g, ''),
      createdAt: createdAtIso,
      expiresAt: expiresAtIso,
      repair: {
        sourceOpId: row.op_id,
        sourcePlanHash: row.plan_hash,
        observedApiDigest,
        observedDashboardDigest,
      },
    };
    const repairPlanHash = await sha256HexString(canonicalJsonSerialize(repairPlanPayload));

    const repairEnvelope: OperationJournalEnvelope = {
      envelopeVersion: '1.0.0',
      plan: repairPlanPayload,
      approval: null,
      approvalHash: null,
      dispatch: null,
      claim: null,
      receiptReservation: null,
      receipt: null,
      reconciliation: null,
      steps: [{ at: createdAtIso, state: 'planned', event: 'REPAIR_PLAN_CREATED', detail: `source=${row.op_id}` }],
    };

    const supersededEnv = {
      ...envelopeWithObs,
      reconciliation: {
        ...(envelope.reconciliation ?? {}),
        reconciledAt: createdAtIso,
        reconciledBySub: params.actorSub,
        reconciledBySid: params.actorSid,
        resolutionNote: `Superseded by narrow repair plan ${repairOpId}`,
        resolution: 'superseded_by_repair',
        supersededByOpId: repairOpId,
      },
      steps: [
        ...envelope.steps,
        { at: createdAtIso, state: 'failed' as const, event: 'SUPERSEDED_BY_REPAIR', detail: repairOpId },
      ],
    };

    // Atomic single D1 batch (Findings 1, 2, 6):
    // 1) Supersede source op
    // 2) Close any unclaimed repair plans for the same source (expired/abandoned/dispatch-refused)
    // 3) Insert new repair plan
    const batchOut = await db.batch([
      db
        .prepare(
          `UPDATE wb_operation_journal
           SET state = 'failed', steps_json = ?1, updated_at = ?2
           WHERE op_id = ?3 AND updated_at = ?4`
        )
        .bind(JSON.stringify(supersededEnv), createdAtIso, row.op_id, row.updated_at),
      db
        .prepare(
          `UPDATE wb_operation_journal
           SET state = 'failed', updated_at = ?1
           WHERE operation_type = 'core_update'
             AND state IN ('planned', 'approved')
             AND json_extract(steps_json, '$.claim') IS NULL
             AND json_extract(steps_json, '$.plan.repair.sourceOpId') = ?2
             AND EXISTS (
               SELECT 1 FROM wb_operation_journal
               WHERE op_id = ?2 AND state = 'failed' AND updated_at = ?1
                 AND json_extract(steps_json, '$.reconciliation.resolution') = 'superseded_by_repair'
             )`
        )
        .bind(createdAtIso, row.op_id),
      db
        .prepare(
          `INSERT INTO wb_operation_journal
            (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
           SELECT ?1, ?2, 'core_update', 'webbios-core', ?3, 'planned', ?4, ?5, ?5
           WHERE EXISTS (
             SELECT 1 FROM wb_operation_journal
             WHERE op_id = ?6 AND state = 'failed' AND updated_at = ?5
               AND json_extract(steps_json, '$.reconciliation.resolution') = 'superseded_by_repair'
           )`
        )
        .bind(
          repairOpId,
          plan.instanceLockKey,
          repairPlanHash,
          JSON.stringify(repairEnvelope),
          createdAtIso,
          row.op_id
        ),
    ]);

    const sourceChanges = Number((batchOut[0] as { meta?: { changes?: number } })?.meta?.changes ?? 0);
    const insertChanges = Number((batchOut[2] as { meta?: { changes?: number } })?.meta?.changes ?? 0);
    if (sourceChanges !== 1 || insertChanges !== 1) {
      return {
        ok: false,
        status: 409,
        code: 'REPAIR_PLAN_ATOMIC_CONFLICT',
        error: 'Could not atomically supersede source operation and create repair plan (concurrent modification).',
      };
    }

    const afterSnap = await getRecoverySnapshot(db, env, repairOpId);
    return {
      ok: true,
      snapshot: afterSnap,
      repairPlan: {
        opId: repairOpId,
        planHash: repairPlanHash,
        targetVersion: plan.targetVersion,
        expectedOverlayConfigVersion: nextOverlayConfigVersion,
      },
    };
  }

  // Case 5 (5.6.2 & Section 4): Owner-initiated `return_previous` for `recovery_mixed`, `recovery_new` (Core), or `recovery_app` (App).
  // Creates a signed `returnToPrevious` plan (never accepting version IDs from the browser) and writes an audit log.
  if (
    (liveSnapshot.view === 'recovery_mixed' ||
      liveSnapshot.view === 'recovery_new' ||
      liveSnapshot.view === 'recovery_app') &&
    params.action === 'return_previous'
  ) {
    // F-1: Idempotency guard for duplicate "Return to the previous version" presses & lost-claim recovery:
    // - Reuse existing return plan ONLY if it is `planned`, unclaimed, and unexpired.
    // - If it was never claimed (`claim` is null — e.g. `approved` with lost claim, or expired `planned`),
    //   close it atomically (guarded on `claim IS NULL` and unchanged state/updated_at) and create a fresh return plan.
    // - If it WAS claimed (`claim` is non-null), keep 409 `RETURN_ALREADY_SUPERSEDED`.
    const existingRec = envelope.reconciliation as { resolution?: string; supersededByOpId?: string } | null | undefined;
    let priorUnclaimedReturnRow: { op_id: string; state: string; updated_at: string } | null = null;
    if (
      existingRec?.resolution === 'superseded_by_return' &&
      typeof existingRec?.supersededByOpId === 'string' &&
      existingRec.supersededByOpId
    ) {
      const existingRet = (await db
        .prepare(`SELECT op_id, plan_hash, state, steps_json, updated_at FROM wb_operation_journal WHERE op_id = ?1 LIMIT 1`)
        .bind(existingRec.supersededByOpId)
        .first()) as { op_id: string; plan_hash: string; state: string; steps_json: string; updated_at: string } | null;
      const existingEnv = existingRet ? parseOperationEnvelope(existingRet.steps_json) : null;
      if (existingRet && existingEnv?.claim) {
        return {
          ok: false,
          status: 409,
          code: 'RETURN_ALREADY_SUPERSEDED',
          error: 'This operation was already superseded by a claimed return plan.',
          view: liveSnapshot.view,
        };
      }
      if (existingRet && existingRet.state === 'planned' && existingEnv && isPlanUnexpired(existingEnv, nowMs)) {
        return {
          ok: true,
          snapshot: liveSnapshot,
          returnPlan: {
            opId: existingRet.op_id,
            planHash: existingRet.plan_hash,
            sourceOpId: row.op_id,
            sourcePlanHash: row.plan_hash,
            targetSlug: plan.targetSlug,
            targetVersion: existingEnv.plan.targetVersion ?? plan.targetVersion,
          },
        };
      }
      if (existingRet && (existingRet.state === 'planned' || existingRet.state === 'approved')) {
        priorUnclaimedReturnRow = {
          op_id: existingRet.op_id,
          state: existingRet.state,
          updated_at: existingRet.updated_at,
        };
      }
    }
    if (!liveSnapshot.furtherActions?.includes('return_previous')) {
      return {
        ok: false,
        status: 409,
        code: 'RETURN_PREVIOUS_NOT_AVAILABLE',
        error: `Return to previous version is not available (${liveSnapshot.returnUnavailableReason ?? 'ineligible'}).`,
        view: liveSnapshot.view,
      };
    }
    const descVerify = await verifyDescriptorWithEnv(plan.descriptorJwt, env);
    if (!descVerify.ok) {
      return { ok: false, status: 409, code: 'DESCRIPTOR_VERIFICATION_FAILED', error: descVerify.error };
    }

    const returnOpId = newRecoveryOpId();
    const createdAtMs = Date.now();
    const createdAtIso = new Date(createdAtMs).toISOString();
    const expiresAtIso = new Date(createdAtMs + 15 * 60 * 1000).toISOString();

    const { repair: _omitRepair, ...basePlanWithoutRepair } = plan;
    const returnPlanPayload: ImmutableOperationPlanPayload = {
      ...basePlanWithoutRepair,
      opId: returnOpId,
      createdBySub: params.actorSub,
      createdBySid: params.actorSid,
      nonce: crypto.randomUUID().replace(/-/g, ''),
      createdAt: createdAtIso,
      expiresAt: expiresAtIso,
      returnToPrevious: {
        sourceOpId: row.op_id,
        sourcePlanHash: row.plan_hash,
      },
    };
    const returnPlanHash = await sha256HexString(canonicalJsonSerialize(returnPlanPayload));

    const returnEnvelope: OperationJournalEnvelope = {
      envelopeVersion: '1.0.0',
      plan: returnPlanPayload,
      approval: null,
      approvalHash: null,
      dispatch: null,
      claim: null,
      receiptReservation: null,
      receipt: null,
      reconciliation: null,
      steps: [{ at: createdAtIso, state: 'planned', event: 'RETURN_PLAN_CREATED', detail: `source=${row.op_id}` }],
    };

    const supersededEnv = {
      ...envelopeWithObs,
      reconciliation: {
        ...(envelope.reconciliation ?? {}),
        reconciledAt: createdAtIso,
        reconciledBySub: params.actorSub,
        reconciledBySid: params.actorSid,
        resolutionNote: `Superseded by owner return-to-previous plan ${returnOpId}`,
        resolution: 'superseded_by_return',
        supersededByOpId: returnOpId,
      },
      steps: [
        ...envelope.steps,
        { at: createdAtIso, state: 'failed' as const, event: 'SUPERSEDED_BY_RETURN', detail: returnOpId },
      ],
    };

    const batchStmts: D1PreparedStatement[] = [];
    if (priorUnclaimedReturnRow) {
      batchStmts.push(
        db
          .prepare(
            `UPDATE wb_operation_journal
             SET state = 'failed', updated_at = ?1
             WHERE op_id = ?2
               AND state = ?3
               AND updated_at = ?4
               AND json_extract(steps_json, '$.claim') IS NULL`
          )
          .bind(
            createdAtIso,
            priorUnclaimedReturnRow.op_id,
            priorUnclaimedReturnRow.state,
            priorUnclaimedReturnRow.updated_at
          )
      );
    }
    const priorCloseGuardSql = priorUnclaimedReturnRow
      ? ` AND EXISTS (SELECT 1 FROM wb_operation_journal WHERE op_id = ?9 AND state = 'failed' AND updated_at = ?7 AND json_extract(steps_json, '$.claim') IS NULL)`
      : '';
    const insertArgs: unknown[] = [
      returnOpId,
      plan.instanceLockKey,
      plan.operationType,
      plan.targetSlug,
      returnPlanHash,
      JSON.stringify(returnEnvelope),
      createdAtIso,
      row.op_id,
    ];
    if (priorUnclaimedReturnRow) {
      insertArgs.push(priorUnclaimedReturnRow.op_id);
    }
    batchStmts.push(
      db
        .prepare(
          `UPDATE wb_operation_journal
           SET state = 'failed', steps_json = ?1, updated_at = ?2
           WHERE op_id = ?3 AND updated_at = ?4`
        )
        .bind(JSON.stringify(supersededEnv), createdAtIso, row.op_id, row.updated_at),
      db
        .prepare(
          `INSERT INTO wb_operation_journal
            (op_id, instance_lock_key, operation_type, target_slug, plan_hash, state, steps_json, created_at, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?5, 'planned', ?6, ?7, ?7
           WHERE EXISTS (
             SELECT 1 FROM wb_operation_journal
             WHERE op_id = ?8 AND state = 'failed' AND updated_at = ?7
               AND json_extract(steps_json, '$.reconciliation.resolution') = 'superseded_by_return'
           )${priorCloseGuardSql}`
        )
        .bind(...insertArgs),
      db
        .prepare(
          `INSERT INTO wb_audit_logs (id, user_id, action, resource_type, resource_id, resource_title, changes, route, created_at)
           VALUES (?1, ?2, 'return_to_previous_requested', ?3, ?4, ?5, ?6, '/v1/admin/updates/recovery/resolve', ?7)`
        )
        .bind(
          `aud_retreq_${returnOpId.slice(-16)}`,
          params.actorSub,
          plan.artifactType === 'core' ? 'core_update' : 'app_installation',
          plan.targetSlug,
          `${plan.targetSlug} -> ${liveSnapshot.subject?.fromVersion ?? 'previous'}`,
          JSON.stringify({
            who: params.actorSub,
            when: createdAtIso,
            from: plan.targetVersion,
            to: liveSnapshot.subject?.fromVersion ?? null,
            why: 'owner_requested_return_previous',
            sourceOpId: row.op_id,
            returnOpId,
          }),
          createdAtIso
        )
    );

    const batchOut = await db.batch(batchStmts);
    const offset = priorUnclaimedReturnRow ? 1 : 0;
    const priorCloseChanges = priorUnclaimedReturnRow
      ? Number((batchOut[0] as { meta?: { changes?: number } })?.meta?.changes ?? 0)
      : 1;
    const sourceChanges = Number((batchOut[offset] as { meta?: { changes?: number } })?.meta?.changes ?? 0);
    const insertChanges = Number((batchOut[offset + 1] as { meta?: { changes?: number } })?.meta?.changes ?? 0);
    if (priorCloseChanges !== 1 || sourceChanges !== 1 || insertChanges !== 1) {
      return {
        ok: false,
        status: 409,
        code: 'RETURN_PLAN_ATOMIC_CONFLICT',
        error: 'Could not atomically supersede source operation and create return plan (concurrent modification).',
      };
    }

    const afterSnap = await getRecoverySnapshot(db, env, returnOpId);
    return {
      ok: true,
      snapshot: afterSnap,
      returnPlan: {
        opId: returnOpId,
        planHash: returnPlanHash,
        sourceOpId: row.op_id,
        sourcePlanHash: row.plan_hash,
        targetSlug: plan.targetSlug,
        targetVersion: plan.targetVersion,
      },
    };
  }

  return {
    ok: false,
    status: 400,
    code: 'UNSUPPORTED_RECOVERY_RESOLUTION',
    error: `Unsupported recovery resolution (${liveSnapshot.view} / ${params.action}).`,
  };
}
