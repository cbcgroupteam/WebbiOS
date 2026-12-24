/**
 * Core Lifecycle Executor Prerequisite Evaluation & Non-Circular Migration Guard (`WP-EX-03`, Alternative D).
 *
 * Invariants:
 * 1. Non-Circular Legacy Compatibility: Standard `core_update` with `minExecutorVersion = null`
 *    is ALWAYS `compatible` on legacy `webbios-executor@0.1.0-rc.7` (whose `/v1/health` reports
 *    `version: "0.1.0-rc.2"` without `capabilities`), so existing instances can cleanly install
 *    transitional Core releases containing `WP-EX-03` without requiring the new Executor first.
 * 2. Automatic Prerequisite Management: When a target operation requires a newer Executor
 *    (e.g. `ai-services` declaring `resources.ai` -> `minExecutorVersion: "0.2.0-rc.1"`):
 *    - If Executor reports `capabilities.includes("executor_self_update")` and `version >= min`:
 *      returns `mode: "compatible"`.
 *    - If Executor reports `capabilities.includes("executor_self_update")` and `version < min`:
 *      returns `mode: "self_update"` (zero OAuth reconnection; runs signed `executor_update`
 *      automatically inside the customer's own Executor before the target operation).
 *    - If Executor lacks `"executor_self_update"` (legacy `0.1.0-rc.7`):
 *      returns `mode: "legacy_oauth_bootstrap"` with a validated HTTPS customer-initiated
 *      one-time bootstrap URL (never exposes tokens/secrets to the browser).
 * 3. Fail-Closed: Unreachable Executor or malformed version strings fail closed without
 *    falsely reporting compatibility.
 */

const SEMVER_RC_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.([1-9]\d*))?$/;

export const MIN_EXECUTOR_VERSION_FOR_AI_BINDING = '0.2.0-rc.1' as const;

export interface ExecutorHealthSnapshot {
  readonly ok: boolean;
  readonly version: string;
  readonly capabilities?: readonly string[];
  readonly oauthVaultBound?: boolean;
  readonly workflowBound?: boolean;
}

export interface ExecutorPrerequisiteEvaluation {
  readonly required: boolean;
  readonly mode: 'compatible' | 'self_update' | 'legacy_oauth_bootstrap' | 'unreachable';
  readonly currentVersion: string | null;
  readonly minRequiredVersion: string | null;
  readonly supportsSelfUpdate: boolean;
  readonly bootstrapUrl?: string;
  readonly reason?: string;
}

export function compareSemverRc(a: string, b: string): -1 | 0 | 1 | null {
  const ma = SEMVER_RC_RE.exec(a.trim());
  const mb = SEMVER_RC_RE.exec(b.trim());
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i++) {
    const na = Number(ma[i]);
    const nb = Number(mb[i]);
    if (na !== nb) return na < nb ? -1 : 1;
  }
  const rca = ma[4] ? Number(ma[4]) : null;
  const rcb = mb[4] ? Number(mb[4]) : null;
  if (rca === rcb) return 0;
  if (rca === null) return 1;
  if (rcb === null) return -1;
  return rca < rcb ? -1 : 1;
}

function isSafeHttpsOrigin(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.origin === raw && !u.username && !u.password;
  } catch {
    return false;
  }
}

export function deriveMinExecutorVersion(params: {
  readonly operationType: 'core_update' | 'install' | 'update' | 'reinstall';
  readonly manifestRequiresAiBinding?: boolean;
  readonly explicitMinExecutorVersion?: string | null;
}): string | null {
  if (params.explicitMinExecutorVersion && SEMVER_RC_RE.test(params.explicitMinExecutorVersion.trim())) {
    return params.explicitMinExecutorVersion.trim();
  }
  // Core updates NEVER require a newer Executor by default (prevents circular legacy rc.7 deadlock)
  if (params.operationType === 'core_update') {
    return null;
  }
  if (params.manifestRequiresAiBinding === true) {
    return MIN_EXECUTOR_VERSION_FOR_AI_BINDING;
  }
  return null;
}

export function evaluateExecutorPrerequisite(params: {
  readonly instanceId: string;
  readonly minRequiredVersion: string | null;
  readonly executorHealth: ExecutorHealthSnapshot | null;
  readonly platformBootstrapOrigin?: string;
  readonly adminReturnOrigin?: string;
}): ExecutorPrerequisiteEvaluation {
  const health = params.executorHealth;
  const currentVersion = health && typeof health.version === 'string' ? health.version.trim() : null;
  const capabilities = Array.isArray(health?.capabilities) ? health.capabilities : [];
  const supportsSelfUpdate = capabilities.includes('executor_self_update');

  // If no minimum Executor version is required (e.g. standard Core Update), legacy rc.7 is compatible!
  if (!params.minRequiredVersion) {
    if (!health || health.ok !== true) {
      return {
        required: true,
        mode: 'unreachable',
        currentVersion,
        minRequiredVersion: null,
        supportsSelfUpdate: false,
        reason: 'EXECUTOR_HEALTH_UNREACHABLE',
      };
    }
    return {
      required: false,
      mode: 'compatible',
      currentVersion,
      minRequiredVersion: null,
      supportsSelfUpdate,
    };
  }

  if (!health || health.ok !== true || !currentVersion) {
    return {
      required: true,
      mode: 'unreachable',
      currentVersion,
      minRequiredVersion: params.minRequiredVersion,
      supportsSelfUpdate: false,
      reason: 'EXECUTOR_HEALTH_UNREACHABLE',
    };
  }

  const cmp = compareSemverRc(currentVersion, params.minRequiredVersion);
  if (cmp !== null && cmp >= 0 && supportsSelfUpdate) {
    return {
      required: false,
      mode: 'compatible',
      currentVersion,
      minRequiredVersion: params.minRequiredVersion,
      supportsSelfUpdate: true,
    };
  }

  if (supportsSelfUpdate) {
    return {
      required: true,
      mode: 'self_update',
      currentVersion,
      minRequiredVersion: params.minRequiredVersion,
      supportsSelfUpdate: true,
      reason: 'EXECUTOR_SELF_UPDATE_REQUIRED',
    };
  }

  // Legacy Executor (e.g. 0.1.0-rc.7) without executor_self_update capability -> one-time UI OAuth bootstrap
  let bootstrapUrl: string | undefined;
  if (
    params.platformBootstrapOrigin &&
    params.adminReturnOrigin &&
    isSafeHttpsOrigin(params.platformBootstrapOrigin) &&
    isSafeHttpsOrigin(params.adminReturnOrigin)
  ) {
    const u = new URL('/v1/onboarding/executor-upgrade/start', params.platformBootstrapOrigin);
    u.searchParams.set('instanceId', params.instanceId);
    u.searchParams.set('returnOrigin', params.adminReturnOrigin);
    bootstrapUrl = u.toString();
  }

  return {
    required: true,
    mode: 'legacy_oauth_bootstrap',
    currentVersion,
    minRequiredVersion: params.minRequiredVersion,
    supportsSelfUpdate: false,
    ...(bootstrapUrl ? { bootstrapUrl } : {}),
    reason: 'LEGACY_EXECUTOR_BOOTSTRAP_REQUIRED',
  };
}
