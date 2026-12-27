/**
 * Single authoritative client state layer for Core and App lifecycle status.
 *
 * Every badge, banner, card, list row, menu mark, and floating activity bar in the signed-in
 * Dashboard reads strictly from `useLifecycle()`. No screen fetches `/updates/recovery`,
 * `/updates/status`, or `/updates/operations` on its own or maps `op.state` to UI labels.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import {
  getRuntimeConfig,
  isRuntimeConfigInitialized,
  resolveApiUrl,
  webbios,
} from '../api';
import { useAuth, hasRouteAccess } from '../App';
import type { CoreRuntimeStatusData, CoreUpdateCheckData, DiscoveryChannel } from '../hooks/useUpdateChecker';
import {
  executeCoreOneClickFlow,
  resolveAuthorizedDiscoveryChannel,
  resolveSelectedCoreUpdateCandidate,
  type LifecycleOperationRecord,
  type ResolvedCoreUpdateCandidate,
  type SanitizedMaterialSummary,
} from '../utils/lifecycle-policy';
import type { MaterialExecutorPrerequisite } from '../components/lifecycle/MaterialEffectsSummary';
import {
  executeLifecycleRecoveryAction,
  executeLifecycleRedispatch,
  isOpenLifecycleView,
  isProblemLifecycleView,
  normalizeLifecycleSnapshot,
  type LifecycleRecoverySnapshot,
  type RecoveryAction,
  type RecoveryActionExecutionResult,
} from '../utils/recovery-actions';
import { clearLegacyUpdateCaches } from '../utils/security';

const POLL_OPEN_FAST_MS = 3_500;
const POLL_OPEN_SLOW_AFTER_MS = 5 * 60 * 1000;
const POLL_OPEN_SLOW_MS = 15_000;
const POLL_IDLE_VISIBLE_MS = 60_000;
const AUTO_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
const STATUS_REQUEST_TIMEOUT_MS = 10_000;
const ZERO_DEV_DIGEST = '0'.repeat(64);

async function getJsonWithTimeout<T>(path: string, timeoutMs = STATUS_REQUEST_TIMEOUT_MS): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return (await webbios.client.get(path, { signal: controller.signal })) as T;
  } finally {
    window.clearTimeout(timer);
  }
}

export interface AppUpdateCheckState {
  readonly status: 'not_checked' | 'checking' | 'failed' | 'checked';
  readonly checkedAt: string | null;
}

export interface InstalledAppSummary {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly publisher?: string;
  readonly developerName?: string;
  readonly icon?: string;
  readonly iconBgColor?: string;
  readonly description?: string;
  readonly descriptions?: Record<string, string>;
  readonly version: string;
  readonly desiredVersion: string;
  readonly observedVersion: string | null;
  readonly status: string;
  readonly inSync: boolean;
  readonly activeResourcesCount?: number;
  readonly retainedResourcesCount?: number;
}

export interface AppUpdateCandidate {
  readonly slug: string;
  readonly currentVersion: string;
  readonly candidateVersion: string;
  readonly availableVersions: string[];
  readonly channel: string;
  readonly materialPreview: SanitizedMaterialSummary;
  readonly executorPrerequisite: MaterialExecutorPrerequisite | null;
}

export interface ClientPrepState {
  readonly stage: 'idle' | 'creating_plan' | 'approving';
  readonly artifactType: 'core' | 'app' | null;
  readonly targetSlug: string | null;
  readonly fromVersion: string | null;
  readonly targetVersion: string | null;
}

export interface DashboardReloadPrompt {
  readonly needed: boolean;
  readonly liveVersion: string | null;
  readonly liveDigest: string | null;
  readonly loadedDigest: string | null;
}

export interface StartCoreUpdateOutcome {
  readonly status: 'queued' | 'dispatch_pending' | 'requires_explicit_review' | 'failed';
  readonly opId?: string;
  readonly plan?: LifecycleOperationRecord;
  readonly reason?: string;
  readonly message?: string;
}

export interface LifecycleContextValue {
  readonly loading: boolean;
  readonly initialized: boolean;
  readonly canViewUpdates: boolean;
  readonly canEditUpdates: boolean;
  readonly canViewApps: boolean;
  readonly canManageApps: boolean;
  readonly recoveryForbidden: boolean;

  /** Unscoped `GET /updates/recovery` snapshot (most relevant operation across Core & Apps + instance `blockedBy`). */
  readonly globalRecovery: LifecycleRecoverySnapshot | null;
  /** Authoritative Core `LifecycleRecoverySnapshot` (never hidden by a finished App operation). */
  readonly coreRecovery: LifecycleRecoverySnapshot | null;
  /** Per-App authoritative `LifecycleRecoverySnapshot` keyed by slug. */
  readonly appRecoveries: Readonly<Record<string, LifecycleRecoverySnapshot>>;
  /** Per-operation authoritative `LifecycleRecoverySnapshot` keyed by `opId`. */
  readonly snapshotsByOpId: Readonly<Record<string, LifecycleRecoverySnapshot>>;

  /** True ONLY when server `/updates/operations` proves an active `webbios-executor` upgrade is running. */
  readonly executorUpgradeActive: boolean;

  /** Raw Core runtime status for current version & collapsed technical diagnostics ONLY (never maps `versionState`). */
  readonly coreStatus: CoreRuntimeStatusData | null;
  readonly observedCoreVersion: string | null;
  /** True when reading the Core operation failed while the latest global operation is an App (D7). */
  readonly coreReadFailed: boolean;

  /** Joined & separated operation records (for History, dispatch refusal lookup, and latest opId resolution). */
  readonly coreOperations: readonly LifecycleOperationRecord[];
  readonly realCoreOperations: readonly LifecycleOperationRecord[];
  readonly appOperations: readonly LifecycleOperationRecord[];
  readonly allOperations: readonly LifecycleOperationRecord[];
  readonly installedApps: readonly InstalledAppSummary[];
  /** Increments whenever an App operation finishes or installed Apps change (including from another tab). */
  readonly appChangeToken: number;

  /** Update check state (`GET /updates/check` and `GET /apps/check-updates`). */
  readonly channel: DiscoveryChannel;
  readonly coreCheck: CoreUpdateCheckData | null;
  readonly coreCheckError: { readonly code: string; readonly message: string } | null;
  readonly selectedCoreCandidate: ResolvedCoreUpdateCandidate;
  /** Non-null ONLY when an eligible newer Core version exists, is > current version, and is not currently open. */
  readonly offeredCoreVersion: string | null;
  readonly appUpdates: readonly AppUpdateCandidate[];
  readonly appUpdatesError: { readonly code: string; readonly message: string } | null;
  readonly appCheckBySlug: Readonly<Record<string, AppUpdateCheckState>>;
  readonly checkingUpdates: boolean;
  /** Number of genuine new versions (Core + Apps) for Account menu badge & avatar dot. 0 if failed/unchecked. */
  readonly availableUpdateCount: number;

  /** Local step-1 preparation indicator ("Prepare / Chuẩn bị") strictly while creating/approving a plan. */
  readonly clientPrep: ClientPrepState;
  /** True while a recovery/cancel/redispatch mutation is in flight. */
  readonly actionBusy: boolean;
  readonly lastActionError: {
    readonly opId: string | null;
    readonly message: string | null;
    readonly code: string | null;
    readonly detail: string | null;
  } | null;
  readonly clearLastActionError: () => void;

  /** Connection health for polling (Section 3.2 & Test T7). */
  readonly connectionLost: boolean;
  readonly lastSyncedAt: string | null;
  readonly pollingSlowed: boolean;

  /** Reload prompt when `liveDashboard` differs from the loaded Dashboard bundle (Section 5.4). */
  readonly dashboardReload: DashboardReloadPrompt;

  /** Floating activity bar dismissal for terminal operations seen in this session. */
  readonly dismissedTerminalOpIds: ReadonlySet<string>;
  readonly dismissTerminalOp: (opId: string) => void;

  /** Helpers for dispatch refusal, unapproved plan detection, & watched opId lookup. */
  readonly isOperationDispatchRefused: (opId: string | null | undefined) => boolean;
  readonly isOperationDispatchAccepted: (opId: string | null | undefined) => boolean;
  readonly isOperationUnapprovedPlan: (opId: string | null | undefined) => boolean;
  readonly getOperationRecord: (opId: string | null | undefined) => LifecycleOperationRecord | null;
  readonly getProductDisplayName: (slug: string | null | undefined, artifactType?: 'core' | 'app') => string;
  readonly watchOperation: (opId: string | null) => void;
  readonly loadOperationSnapshot: (opId: string) => Promise<LifecycleRecoverySnapshot | null>;
  readonly notifyAppLifecycleChanged: () => void;
  readonly registerDirtyApp: (slug: string, dirty: boolean) => void;
  readonly hasUnsavedWorkForApp: (slug: string) => boolean;

  /** Actions */
  readonly refreshNow: () => Promise<LifecycleRecoverySnapshot | null>;
  readonly checkForUpdates: () => Promise<{ ok: boolean; coreError?: { code: string; message: string } | null }>;
  readonly startCoreUpdate: () => Promise<StartCoreUpdateOutcome>;
  readonly approveReviewedCorePlan: (op: LifecycleOperationRecord) => Promise<StartCoreUpdateOutcome>;
  readonly runRecoveryAction: (
    action: NonNullable<RecoveryAction>,
    snapshot: LifecycleRecoverySnapshot,
    options?: { onOpenReview?: (snap: LifecycleRecoverySnapshot) => Promise<void> | void }
  ) => Promise<RecoveryActionExecutionResult>;
  readonly cancelUnapprovedPlanForTarget: (
    targetSlug: string
  ) => Promise<{ ok: boolean; error?: string; code?: string | null; detail?: string | null }>;
  readonly redispatchOperation: (opId: string, artifactType: 'core' | 'app') => Promise<RecoveryActionExecutionResult>;
}

const DEFAULT_SELECTED_CANDIDATE: ResolvedCoreUpdateCandidate = {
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

const DEFAULT_CLIENT_PREP: ClientPrepState = {
  stage: 'idle',
  artifactType: null,
  targetSlug: null,
  fromVersion: null,
  targetVersion: null,
};

const LifecycleContext = createContext<LifecycleContextValue | null>(null);

function compareSemVerSimple(a: string, b: string): number {
  const parse = (raw: string) => {
    const clean = raw.trim().replace(/^v/i, '');
    const [main, pre = ''] = clean.split('-', 2);
    const nums = main.split('.').map((n) => Number.parseInt(n, 10));
    return {
      major: Number.isFinite(nums[0]) ? nums[0] : 0,
      minor: Number.isFinite(nums[1]) ? nums[1] : 0,
      patch: Number.isFinite(nums[2]) ? nums[2] : 0,
      pre,
    };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  const aParts = pa.pre.split('.');
  const bParts = pb.pre.split('.');
  const maxLen = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < maxLen; i += 1) {
    const ap = aParts[i];
    const bp = bParts[i];
    if (ap === undefined) return -1;
    if (bp === undefined) return 1;
    const an = /^\d+$/.test(ap) ? Number(ap) : NaN;
    const bn = /^\d+$/.test(bp) ? Number(bp) : NaN;
    if (Number.isFinite(an) && Number.isFinite(bn)) {
      if (an !== bn) return an > bn ? 1 : -1;
    } else if (ap !== bp) {
      return ap > bp ? 1 : -1;
    }
  }
  return 0;
}

function getHttpStatus(err: unknown): number | null {
  if (err && typeof err === 'object' && 'status' in err && typeof (err as { status?: unknown }).status === 'number') {
    return (err as { status: number }).status;
  }
  return null;
}

function getErrorCode(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; data?: { error_code?: unknown } };
    if (typeof rec.data?.error_code === 'string' && rec.data.error_code) return rec.data.error_code;
    if (typeof rec.code === 'string' && rec.code) return rec.code;
  }
  return fallback;
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === 'object') {
    const rec = err as { message?: unknown; data?: { error?: unknown } };
    if (typeof rec.data?.error === 'string' && rec.data.error) return rec.data.error;
    if (typeof rec.message === 'string' && rec.message) return rec.message;
  }
  return fallback;
}

export interface LifecycleProviderProps {
  readonly enabled: boolean;
  readonly sessionKey: string | null;
  readonly children: ReactNode;
}

export function LifecycleProvider({ enabled, sessionKey, children }: LifecycleProviderProps) {
  const { i18n } = useTranslation();
  const { user, permissions, token } = useAuth();
  const lang: 'en' | 'vi' = i18n.language?.toLowerCase().startsWith('vi') ? 'vi' : 'en';

  const canViewUpdates = enabled && hasRouteAccess(user, permissions, 'settings:view');
  const canEditUpdates = enabled && hasRouteAccess(user, permissions, 'settings:edit');
  const canViewApps = enabled && hasRouteAccess(user, permissions, 'apps:view');
  const canManageApps = enabled && hasRouteAccess(user, permissions, 'apps:manage');

  const resolvedChannel = resolveAuthorizedDiscoveryChannel(undefined);
  const channel: DiscoveryChannel = resolvedChannel.ok ? resolvedChannel.channel : 'preview';

  const [loading, setLoading] = useState(false);
  const [initialized, setInitialized] = useState(false);
  const [recoveryForbidden, setRecoveryForbidden] = useState(false);
  const [globalRecovery, setGlobalRecovery] = useState<LifecycleRecoverySnapshot | null>(null);
  const [coreRecovery, setCoreRecovery] = useState<LifecycleRecoverySnapshot | null>(null);
  const [appRecoveries, setAppRecoveries] = useState<Record<string, LifecycleRecoverySnapshot>>({});
  const [snapshotsByOpId, setSnapshotsByOpId] = useState<Record<string, LifecycleRecoverySnapshot>>({});
  const [coreStatus, setCoreStatus] = useState<CoreRuntimeStatusData | null>(null);
  const [coreReadFailed, setCoreReadFailed] = useState(false);
  const [coreOperations, setCoreOperations] = useState<LifecycleOperationRecord[]>([]);
  const [appOperations, setAppOperations] = useState<LifecycleOperationRecord[]>([]);
  const [installedApps, setInstalledApps] = useState<InstalledAppSummary[]>([]);
  const [appChangeToken, setAppChangeToken] = useState(0);

  const [coreCheck, setCoreCheck] = useState<CoreUpdateCheckData | null>(null);
  const [coreCheckError, setCoreCheckError] = useState<{ code: string; message: string } | null>(null);
  const [appUpdates, setAppUpdates] = useState<AppUpdateCandidate[]>([]);
  const [appUpdatesError, setAppUpdatesError] = useState<{ code: string; message: string } | null>(null);
  const [appCheckBySlug, setAppCheckBySlug] = useState<Record<string, AppUpdateCheckState>>({});
  const [checkingUpdates, setCheckingUpdates] = useState(false);

  const [clientPrep, setClientPrep] = useState<ClientPrepState>(DEFAULT_CLIENT_PREP);
  const [actionBusy, setActionBusy] = useState(false);
  const [lastActionError, setLastActionError] = useState<{
    opId: string | null;
    message: string | null;
    code: string | null;
    detail: string | null;
  } | null>(null);

  const [connectionLost, setConnectionLost] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [pollingSlowed, setPollingSlowed] = useState(false);
  const [dismissedTerminalOpIds, setDismissedTerminalOpIds] = useState<Set<string>>(() => new Set());
  const [dirtyAppSlugs, setDirtyAppSlugs] = useState<Set<string>>(() => new Set());

  // Concurrency & ordering refs (Section 3.2: single flight, ignore stale out-of-order responses)
  const seqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const queuedRefreshRef = useRef(false);
  const watchedOpIdRef = useRef<string | null>(null);
  const openSinceMsRef = useRef<number | null>(null);
  const hydratedAvailableCheckRef = useRef(false);
  const autoChecked24hRef = useRef(false);
  const autoCheckedAppsRef = useRef(false);
  const appCheckInFlightRef = useRef(false);
  const prevObservedCoreVerRef = useRef<string | null>(null);
  const coreRecoveryRef = useRef<LifecycleRecoverySnapshot | null>(null);
  const snapshotsByOpIdRef = useRef<Record<string, LifecycleRecoverySnapshot>>({});
  const coreOperationsRef = useRef<LifecycleOperationRecord[]>([]);
  const appOperationsRef = useRef<LifecycleOperationRecord[]>([]);
  const installedAppsRef = useRef<InstalledAppSummary[]>([]);
  const appCheckBySlugRef = useRef<Record<string, AppUpdateCheckState>>({});
  const prevInstalledAppsSigRef = useRef<string | null>(null);
  const prevAppOpViewsRef = useRef<Map<string, string>>(new Map());
  const mountedRef = useRef(true);
  const actionBusyRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset all state cleanly on user/session/instance switch or logout
  useEffect(() => {
    clearLegacyUpdateCaches(typeof window !== 'undefined' ? window.localStorage : null);
    seqRef.current += 1;
    appliedSeqRef.current = seqRef.current;
    inFlightRef.current = false;
    queuedRefreshRef.current = false;
    openSinceMsRef.current = null;
    hydratedAvailableCheckRef.current = false;
    autoChecked24hRef.current = false;
    autoCheckedAppsRef.current = false;
    appCheckInFlightRef.current = false;
    prevObservedCoreVerRef.current = null;
    coreRecoveryRef.current = null;
    snapshotsByOpIdRef.current = {};
    coreOperationsRef.current = [];
    appOperationsRef.current = [];
    installedAppsRef.current = [];
    appCheckBySlugRef.current = {};
    prevInstalledAppsSigRef.current = null;
    prevAppOpViewsRef.current = new Map();

    setLoading(false);
    setInitialized(false);
    setRecoveryForbidden(false);
    setGlobalRecovery(null);
    setCoreRecovery(null);
    setAppRecoveries({});
    setSnapshotsByOpId({});
    setCoreStatus(null);
    setCoreReadFailed(false);
    setCoreOperations([]);
    setAppOperations([]);
    setInstalledApps([]);
    setCoreCheck(null);
    setCoreCheckError(null);
    setAppUpdates([]);
    setAppUpdatesError(null);
    setAppCheckBySlug({});
    setCheckingUpdates(false);
    setClientPrep(DEFAULT_CLIENT_PREP);
    setActionBusy(false);
    setLastActionError(null);
    setConnectionLost(false);
    setLastSyncedAt(null);
    setPollingSlowed(false);
    setDismissedTerminalOpIds(new Set());
    setDirtyAppSlugs(new Set());
  }, [sessionKey, enabled]);

  const realCoreOperations = useMemo(
    () => coreOperations.filter((op) => op.targetSlug !== 'webbios-executor'),
    [coreOperations]
  );

  const executorUpgradeActive = useMemo(
    () => coreOperations.some((op) => op.targetSlug === 'webbios-executor' && op.state === 'locked_executing'),
    [coreOperations]
  );

  const allOperations = useMemo(() => {
    const merged = [...coreOperations, ...appOperations];
    merged.sort((a, b) => {
      const ta = Date.parse(b.updatedAt || b.createdAt || '') || 0;
      const tb = Date.parse(a.updatedAt || a.createdAt || '') || 0;
      return ta - tb;
    });
    return merged;
  }, [coreOperations, appOperations]);

  const operationsById = useMemo(() => {
    const map = new Map<string, LifecycleOperationRecord>();
    for (const op of coreOperations) map.set(op.opId, op);
    for (const op of appOperations) map.set(op.opId, op);
    return map;
  }, [coreOperations, appOperations]);

  const getOperationRecord = useCallback(
    (opId: string | null | undefined): LifecycleOperationRecord | null => {
      if (!opId) return null;
      return operationsById.get(opId) ?? null;
    },
    [operationsById]
  );

  const isOperationDispatchRefused = useCallback(
    (opId: string | null | undefined): boolean => {
      if (!opId) return false;
      const rec = operationsById.get(opId);
      return Boolean(rec && rec.dispatch && rec.dispatch.accepted === false);
    },
    [operationsById]
  );

  const isOperationDispatchAccepted = useCallback(
    (opId: string | null | undefined): boolean => {
      if (!opId) return false;
      const rec = operationsById.get(opId);
      return Boolean(rec && rec.state !== 'planned' && rec.dispatch && rec.dispatch.accepted === true);
    },
    [operationsById]
  );

  const isOperationUnapprovedPlan = useCallback(
    (opId: string | null | undefined): boolean => {
      if (!opId) return false;
      const rec = operationsById.get(opId);
      return Boolean(rec && rec.state === 'planned');
    },
    [operationsById]
  );

  const getProductDisplayName = useCallback(
    (slug: string | null | undefined, artifactType?: 'core' | 'app'): string => {
      if (artifactType === 'core' || slug === 'webbios-core') return 'WebbiOS Core';
      if (slug === 'webbios-executor') return lang === 'vi' ? 'Hệ thống cập nhật' : 'Update system';
      if (!slug) return 'App';
      const found = installedApps.find((a) => a.slug === slug);
      return found?.name || slug;
    },
    [installedApps, lang]
  );

  const notifyAppLifecycleChanged = useCallback(() => {
    setAppChangeToken((n) => n + 1);
  }, []);

  const registerDirtyApp = useCallback((slug: string, dirty: boolean) => {
    if (!slug) return;
    setDirtyAppSlugs((prev) => {
      const has = prev.has(slug);
      if (dirty && has) return prev;
      if (!dirty && !has) return prev;
      const next = new Set(prev);
      if (dirty) next.add(slug);
      else next.delete(slug);
      return next;
    });
  }, []);

  const hasUnsavedWorkForApp = useCallback(
    (slug: string): boolean => Boolean(slug && dirtyAppSlugs.has(slug)),
    [dirtyAppSlugs]
  );

  const checkAppUpdatesOnly = useCallback(
    async (appsList?: readonly InstalledAppSummary[]): Promise<{ ok: boolean }> => {
      if (!enabled || !canViewApps) return { ok: false };
      if (appCheckInFlightRef.current) return { ok: false };
      appCheckInFlightRef.current = true;
      const activeSlugs = (appsList ?? installedAppsRef.current)
        .filter((a) => a.status === 'active')
        .map((a) => a.slug);

      if (activeSlugs.length > 0) {
        setAppCheckBySlug((prev) => {
          const next = { ...prev };
          for (const slug of activeSlugs) {
            next[slug] = { status: 'checking', checkedAt: prev[slug]?.checkedAt ?? null };
          }
          appCheckBySlugRef.current = next;
          return next;
        });
      }

      try {
        const res = await getJsonWithTimeout<{
          success?: boolean;
          data?: AppUpdateCandidate[];
          error?: string;
          error_code?: string;
        }>(`/apps/check-updates?channel=${encodeURIComponent(channel)}`, STATUS_REQUEST_TIMEOUT_MS);

        if (!mountedRef.current) return { ok: false };
        const nowIso = new Date().toISOString();
        const latestActiveSlugs = installedAppsRef.current
          .filter((a) => a.status === 'active')
          .map((a) => a.slug);
        const slugsToStamp = Array.from(new Set([...activeSlugs, ...latestActiveSlugs]));

        if (res?.success && Array.isArray(res.data)) {
          setAppUpdates(res.data);
          setAppUpdatesError(null);
          setAppCheckBySlug((prev) => {
            const next = { ...prev };
            for (const slug of slugsToStamp) {
              next[slug] = { status: 'checked', checkedAt: nowIso };
            }
            appCheckBySlugRef.current = next;
            return next;
          });
          return { ok: true };
        }

        setAppUpdates([]);
        setAppUpdatesError({
          code: res?.error_code || 'APP_UPDATE_CHECK_FAILED',
          message: res?.error || 'Could not check for App updates.',
        });
        setAppCheckBySlug((prev) => {
          const next = { ...prev };
          for (const slug of slugsToStamp) {
            next[slug] = { status: 'failed', checkedAt: null };
          }
          appCheckBySlugRef.current = next;
          return next;
        });
        return { ok: false };
      } catch (err: unknown) {
        if (!mountedRef.current) return { ok: false };
        const latestActiveSlugs = installedAppsRef.current
          .filter((a) => a.status === 'active')
          .map((a) => a.slug);
        const slugsToStamp = Array.from(new Set([...activeSlugs, ...latestActiveSlugs]));
        setAppUpdates([]);
        setAppUpdatesError({
          code: getErrorCode(err, 'APP_UPDATE_CHECK_FAILED'),
          message: getErrorMessage(err, 'Could not check for App updates.'),
        });
        setAppCheckBySlug((prev) => {
          const next = { ...prev };
          for (const slug of slugsToStamp) {
            next[slug] = { status: 'failed', checkedAt: null };
          }
          appCheckBySlugRef.current = next;
          return next;
        });
        return { ok: false };
      } finally {
        appCheckInFlightRef.current = false;
      }
    },
    [enabled, canViewApps, channel]
  );

  const checkForUpdatesInternal = useCallback(
    async (options?: { silent?: boolean }): Promise<{ ok: boolean; coreError?: { code: string; message: string } | null }> => {
      if (!enabled || (!canViewUpdates && !canViewApps)) {
        return { ok: false };
      }
      if (!options?.silent) {
        setCheckingUpdates(true);
      }
      let coreErr: { code: string; message: string } | null = null;
      try {
        const [coreCheckOutcome] = await Promise.all([
          canViewUpdates
            ? getJsonWithTimeout<{ success?: boolean; data?: CoreUpdateCheckData; error?: string; error_code?: string }>(
                `/updates/check?channel=${encodeURIComponent(channel)}`,
                STATUS_REQUEST_TIMEOUT_MS
              )
                .then((res) => ({
                  ok: Boolean(res?.success && res.data),
                  data: res?.data ?? null,
                  code: res?.error_code || 'UPDATE_CHECK_FAILED',
                  message: res?.error || 'Could not check for Core updates.',
                }))
                .catch((err: unknown) => ({
                  ok: false,
                  data: null,
                  code: getErrorCode(err, 'UPDATE_CHECK_FAILED'),
                  message: getErrorMessage(err, 'Could not check for Core updates.'),
                }))
            : Promise.resolve(null),
          canViewApps ? checkAppUpdatesOnly() : Promise.resolve(null),
        ]);

        if (!mountedRef.current) return { ok: false };

        if (coreCheckOutcome) {
          if (coreCheckOutcome.ok && coreCheckOutcome.data) {
            setCoreCheck(coreCheckOutcome.data);
            setCoreCheckError(null);
          } else {
            setCoreCheck(null);
            coreErr = { code: coreCheckOutcome.code, message: coreCheckOutcome.message };
            setCoreCheckError(coreErr);
          }
        }

        return { ok: !coreErr, coreError: coreErr };
      } finally {
        if (!options?.silent && mountedRef.current) {
          setCheckingUpdates(false);
        }
      }
    },
    [enabled, canViewUpdates, canViewApps, channel, checkAppUpdatesOnly]
  );

  const performRefresh = useCallback(async (): Promise<LifecycleRecoverySnapshot | null> => {
    if (!enabled || (!canViewUpdates && !canViewApps)) return null;
    if (inFlightRef.current) {
      queuedRefreshRef.current = true;
      return null;
    }

    inFlightRef.current = true;
    const reqSeq = ++seqRef.current;
    if (!initialized) setLoading(true);

    try {
      // 1. Fetch primary authoritative `/updates/recovery` (when user has `settings:view`)
      //    plus operation journals, Core runtime metadata, and installed Apps in parallel.
      type RecoveryFetchOut =
        | { kind: 'ok'; snapshot: LifecycleRecoverySnapshot }
        | { kind: 'forbidden' }
        | { kind: 'error' };

      const [recoveryOut, fetchedCoreOps, fetchedCoreStatus, fetchedAppOps, fetchedApps] = await Promise.all([
        canViewUpdates
          ? getJsonWithTimeout<{ data?: unknown }>('/updates/recovery', STATUS_REQUEST_TIMEOUT_MS)
              .then(
                (res): RecoveryFetchOut => ({
                  kind: 'ok',
                  snapshot:
                    res && 'data' in res
                      ? normalizeLifecycleSnapshot(res.data)
                      : normalizeLifecycleSnapshot(null),
                })
              )
              .catch(
                (err: unknown): RecoveryFetchOut =>
                  getHttpStatus(err) === 403 ? { kind: 'forbidden' } : { kind: 'error' }
              )
          : Promise.resolve<RecoveryFetchOut>({ kind: 'forbidden' }),
        canViewUpdates
          ? getJsonWithTimeout<{ success?: boolean; data?: LifecycleOperationRecord[] }>(
              '/updates/operations',
              STATUS_REQUEST_TIMEOUT_MS
            )
              .then((res) => (res?.success && Array.isArray(res.data) ? res.data : null))
              .catch(() => null)
          : Promise.resolve<LifecycleOperationRecord[] | null>(null),
        canViewUpdates
          ? getJsonWithTimeout<{ success?: boolean; data?: CoreRuntimeStatusData }>(
              '/updates/status',
              STATUS_REQUEST_TIMEOUT_MS
            )
              .then((res) => (res?.success && res.data ? res.data : null))
              .catch(() => null)
          : Promise.resolve<CoreRuntimeStatusData | null>(null),
        canViewApps
          ? getJsonWithTimeout<{ success?: boolean; data?: LifecycleOperationRecord[] }>(
              '/apps/operations',
              STATUS_REQUEST_TIMEOUT_MS
            )
              .then((res) => (res?.success && Array.isArray(res.data) ? res.data : null))
              .catch(() => null)
          : Promise.resolve<LifecycleOperationRecord[] | null>(null),
        canViewApps
          ? getJsonWithTimeout<{ success?: boolean; data?: InstalledAppSummary[] }>(
              '/apps',
              STATUS_REQUEST_TIMEOUT_MS
            )
              .then((res) => (res?.success && Array.isArray(res.data) ? res.data : null))
              .catch(() => null)
          : Promise.resolve<InstalledAppSummary[] | null>(null),
      ]);

      if (!mountedRef.current || reqSeq < appliedSeqRef.current) {
        return null;
      }

      if (recoveryOut.kind === 'error') {
        // Section 3.2 & D2: Keep last known state, show "Connection lost. Showing the state from HH:MM", never flip to failed!
        setConnectionLost(true);
        return null;
      }

      if (recoveryOut.kind === 'forbidden') {
        appliedSeqRef.current = reqSeq;
        setRecoveryForbidden(true);
        setGlobalRecovery(null);
        setCoreRecovery(null);
        coreRecoveryRef.current = null;
        setAppRecoveries({});
        setSnapshotsByOpId({});
        snapshotsByOpIdRef.current = {};
        if (fetchedAppOps !== null) {
          appOperationsRef.current = fetchedAppOps;
          setAppOperations(fetchedAppOps);
        }
        if (fetchedApps !== null) {
          installedAppsRef.current = fetchedApps;
          setInstalledApps(fetchedApps);
          const sig = fetchedApps
            .map((a) => `${a.slug}:${a.status}:${a.version}:${a.observedVersion ?? ''}`)
            .sort()
            .join('|');
          if (prevInstalledAppsSigRef.current !== null && prevInstalledAppsSigRef.current !== sig) {
            setAppChangeToken((n) => n + 1);
          }
          prevInstalledAppsSigRef.current = sig;
        }
        setConnectionLost(false);
        setLastSyncedAt(new Date().toISOString());
        setInitialized(true);
        return null;
      }

      const fetchedGlobal: LifecycleRecoverySnapshot = recoveryOut.snapshot;

      // 2. Resolve authoritative Core snapshot (never hidden by a finished App operation — Section 3.1)
      const effectiveCoreOps: LifecycleOperationRecord[] = fetchedCoreOps ?? coreOperationsRef.current;
      const effectiveAppOps: LifecycleOperationRecord[] = fetchedAppOps ?? appOperationsRef.current;
      if (fetchedCoreOps !== null) coreOperationsRef.current = fetchedCoreOps;
      if (fetchedAppOps !== null) appOperationsRef.current = fetchedAppOps;
      if (fetchedApps !== null) installedAppsRef.current = fetchedApps;
      const nextByOpId: Record<string, LifecycleRecoverySnapshot> = {};

      if (fetchedGlobal?.subject?.opId) {
        nextByOpId[fetchedGlobal.subject.opId] = fetchedGlobal;
      }

      let resolvedCoreSnap: LifecycleRecoverySnapshot | null = fetchedGlobal;
      let nextCoreReadFailed = false;

      // Collect additional `GET /updates/recovery?opId=...` queries needed in this tick
      const opIdsToQuery = new Set<string>();
      const latestRealCoreOp = effectiveCoreOps.find((op) => op.targetSlug !== 'webbios-executor') ?? null;

      if (fetchedGlobal && fetchedGlobal.subject?.artifactType === 'app') {
        if (latestRealCoreOp) {
          opIdsToQuery.add(latestRealCoreOp.opId);
        }
      }

      // Latest operation per App slug (for App Store & Updates list rows)
      const latestOpIdByAppSlug = new Map<string, string>();
      for (const op of effectiveAppOps) {
        if (op.targetSlug && !latestOpIdByAppSlug.has(op.targetSlug)) {
          latestOpIdByAppSlug.set(op.targetSlug, op.opId);
          if (!nextByOpId[op.opId]) {
            opIdsToQuery.add(op.opId);
          }
        }
      }

      // Watched opId (e.g. currently open in `/settings/updates?op=...`)
      if (watchedOpIdRef.current && !nextByOpId[watchedOpIdRef.current]) {
        opIdsToQuery.add(watchedOpIdRef.current);
      }

      if (opIdsToQuery.size > 0) {
        await Promise.all(
          Array.from(opIdsToQuery).map(async (opId) => {
            try {
              const res = await getJsonWithTimeout<{ data?: unknown }>(
                `/updates/recovery?opId=${encodeURIComponent(opId)}`,
                STATUS_REQUEST_TIMEOUT_MS
              );
              if (res && 'data' in res) {
                nextByOpId[opId] = normalizeLifecycleSnapshot(res.data);
              }
            } catch {
              // Secondary per-op failure handled explicitly below (D7: never invent idle Core state)
            }
          })
        );
      }

      if (!mountedRef.current || reqSeq < appliedSeqRef.current) {
        return null;
      }

      if (fetchedGlobal && fetchedGlobal.subject?.artifactType === 'app') {
        if (fetchedCoreOps === null) {
          // D7: Failed to read Core operations list — keep last known Core state or report read failure
          nextCoreReadFailed = true;
          resolvedCoreSnap = coreRecoveryRef.current;
        } else if (latestRealCoreOp) {
          if (nextByOpId[latestRealCoreOp.opId]) {
            const coreIndiv = nextByOpId[latestRealCoreOp.opId];
            resolvedCoreSnap = {
              ...coreIndiv,
              releaseCheck: fetchedGlobal.releaseCheck,
              blockedBy: coreIndiv.blockedBy ?? fetchedGlobal.blockedBy,
              liveDashboard: fetchedGlobal.liveDashboard ?? coreIndiv.liveDashboard,
            };
          } else {
            // D7: Failed to read the Core operation snapshot — never invent idle/update!
            nextCoreReadFailed = true;
            resolvedCoreSnap = coreRecoveryRef.current;
          }
        } else {
          // Server proved zero prior real Core operations exist; global subject is an App while Core is idle
          resolvedCoreSnap = {
            schemaVersion: '1.0.0',
            view: 'idle',
            subject: null,
            progress: null,
            releaseCheck: fetchedGlobal.releaseCheck,
            blockedBy: fetchedGlobal.blockedBy,
            liveDashboard: fetchedGlobal.liveDashboard,
            action: fetchedGlobal.releaseCheck.status === 'available' ? 'update' : null,
            observation: null,
          };
        }
      }

      const nextAppRecs: Record<string, LifecycleRecoverySnapshot> = {};
      let appOpJustEnded = false;
      for (const [slug, opId] of latestOpIdByAppSlug.entries()) {
        const snap = nextByOpId[opId];
        if (snap) {
          nextAppRecs[slug] = {
            ...snap,
            blockedBy: snap.blockedBy ?? fetchedGlobal?.blockedBy ?? null,
          };
          const prevView = prevAppOpViewsRef.current.get(opId);
          const isTerminal =
            snap.view === 'succeeded' ||
            snap.view === 'closed' ||
            snap.view === 'cancelled' ||
            snap.view === 'failed_unchanged';
          if (prevView && prevView !== snap.view && isTerminal) {
            appOpJustEnded = true;
          }
          prevAppOpViewsRef.current.set(opId, snap.view);
        }
      }

      // Detect installed Apps changes across refreshes (including from another tab — Section 7.1)
      let installedAppsChanged = false;
      if (fetchedApps !== null) {
        const sig = fetchedApps
          .map((a) => `${a.slug}:${a.status}:${a.version}:${a.observedVersion ?? ''}`)
          .sort()
          .join('|');
        if (prevInstalledAppsSigRef.current !== null && prevInstalledAppsSigRef.current !== sig) {
          installedAppsChanged = true;
        }
        prevInstalledAppsSigRef.current = sig;
      }

      appliedSeqRef.current = reqSeq;
      coreRecoveryRef.current = resolvedCoreSnap;
      snapshotsByOpIdRef.current = { ...snapshotsByOpIdRef.current, ...nextByOpId };
      setRecoveryForbidden(false);
      setGlobalRecovery(fetchedGlobal);
      setCoreRecovery(resolvedCoreSnap);
      setCoreReadFailed(nextCoreReadFailed);
      setAppRecoveries(nextAppRecs);
      setSnapshotsByOpId(snapshotsByOpIdRef.current);
      if (fetchedCoreOps !== null) setCoreOperations(fetchedCoreOps);
      if (fetchedCoreStatus !== null) setCoreStatus(fetchedCoreStatus);
      if (fetchedAppOps !== null) setAppOperations(fetchedAppOps);
      if (fetchedApps !== null) setInstalledApps(fetchedApps);
      setConnectionLost(nextCoreReadFailed);
      setLastSyncedAt(new Date().toISOString());
      setInitialized(true);

      if (appOpJustEnded || installedAppsChanged) {
        setAppChangeToken((n) => n + 1);
      }

      // Invalidate stale `coreCheck` immediately when observed Core version advances or Core update succeeds
      const newObservedVer =
        fetchedCoreStatus?.coreReleaseVersion ||
        fetchedCoreStatus?.apiVersion ||
        (resolvedCoreSnap?.view === 'succeeded' && resolvedCoreSnap.subject?.artifactType === 'core'
          ? resolvedCoreSnap.subject.toVersion
          : null);
      if (newObservedVer && prevObservedCoreVerRef.current && prevObservedCoreVerRef.current !== newObservedVer) {
        setCoreCheck(null);
        hydratedAvailableCheckRef.current = false;
      }
      if (newObservedVer) {
        prevObservedCoreVerRef.current = newObservedVer;
      }
      if (resolvedCoreSnap?.releaseCheck.status !== 'available') {
        hydratedAvailableCheckRef.current = false;
      }

      // D1(c): Re-read App updates automatically after page load/reload or when a newly active App appears
      const activeApps = (fetchedApps ?? installedAppsRef.current).filter((a) => a.status === 'active');
      const hasUncheckedActiveApp = activeApps.some((a) => !appCheckBySlugRef.current[a.slug]);
      const shouldAutoCheckApps =
        canViewApps &&
        activeApps.length > 0 &&
        (!autoCheckedAppsRef.current || hasUncheckedActiveApp || appOpJustEnded || installedAppsChanged);

      // D6: For users with `settings:edit`, auto-check when never checked (`not_checked`) and at most once
      // every 24 hours (also after `failed` or `up_to_date`). Also hydrate when server says `available`.
      let triggeredCoreCheck = false;
      if (
        fetchedGlobal &&
        fetchedGlobal.releaseCheck.status === 'available' &&
        !hydratedAvailableCheckRef.current
      ) {
        hydratedAvailableCheckRef.current = true;
        triggeredCoreCheck = true;
        autoCheckedAppsRef.current = true;
        void checkForUpdatesInternal({ silent: true });
      } else if (
        fetchedGlobal &&
        canEditUpdates &&
        !autoChecked24hRef.current &&
        !isOpenLifecycleView(fetchedGlobal.view)
      ) {
        const instanceId = isRuntimeConfigInitialized() ? getRuntimeConfig().instanceId : 'default';
        const storageKey = `wb_auto_update_check_ts:${instanceId}`;
        let lastAutoMs = 0;
        try {
          lastAutoMs = Number(localStorage.getItem(storageKey) || '0') || 0;
        } catch {
          lastAutoMs = 0;
        }
        const now = Date.now();
        const serverCheckedMs = fetchedGlobal.releaseCheck.checkedAt
          ? Date.parse(fetchedGlobal.releaseCheck.checkedAt)
          : NaN;
        const staleOrNeverChecked =
          fetchedGlobal.releaseCheck.status === 'not_checked' ||
          !Number.isFinite(serverCheckedMs) ||
          now - serverCheckedMs >= AUTO_CHECK_TTL_MS;

        if (staleOrNeverChecked && now - lastAutoMs >= AUTO_CHECK_TTL_MS) {
          autoChecked24hRef.current = true;
          autoCheckedAppsRef.current = true;
          triggeredCoreCheck = true;
          try {
            localStorage.setItem(storageKey, String(now));
          } catch {
            // ignore
          }
          void checkForUpdatesInternal({ silent: true }).then(() => {
            queuedRefreshRef.current = true;
            if (!inFlightRef.current && mountedRef.current) {
              queuedRefreshRef.current = false;
              void performRefresh();
            }
          });
        }
      }

      if (!triggeredCoreCheck && shouldAutoCheckApps) {
        autoCheckedAppsRef.current = true;
        void checkAppUpdatesOnly(activeApps);
      }

      return resolvedCoreSnap ?? fetchedGlobal;
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) setLoading(false);
      if (queuedRefreshRef.current && mountedRef.current) {
        queuedRefreshRef.current = false;
        void performRefresh();
      }
    }
  }, [
    enabled,
    canViewUpdates,
    canEditUpdates,
    canViewApps,
    initialized,
    checkForUpdatesInternal,
    checkAppUpdatesOnly,
  ]);

  const checkForUpdates = useCallback(async () => {
    const res = await checkForUpdatesInternal({ silent: false });
    await performRefresh();
    return res;
  }, [checkForUpdatesInternal, performRefresh]);

  const loadOperationSnapshot = useCallback(
    async (opId: string): Promise<LifecycleRecoverySnapshot | null> => {
      if (!canViewUpdates || recoveryForbidden || !opId) return null;
      try {
        const res = await getJsonWithTimeout<{ data?: unknown }>(
          `/updates/recovery?opId=${encodeURIComponent(opId)}`,
          STATUS_REQUEST_TIMEOUT_MS
        );
        if (res && 'data' in res) {
          const snap = normalizeLifecycleSnapshot(res.data);
          snapshotsByOpIdRef.current = { ...snapshotsByOpIdRef.current, [opId]: snap };
          setSnapshotsByOpId(snapshotsByOpIdRef.current);
          // Keep globalRecovery and coreRecovery atomically in sync when refreshing the same opId
          setGlobalRecovery((prev) => (prev?.subject?.opId === opId ? snap : prev));
          setCoreRecovery((prev) => {
            const next = prev?.subject?.opId === opId ? snap : prev;
            coreRecoveryRef.current = next;
            return next;
          });
          if (snap.view === 'succeeded' || snap.view === 'closed' || snap.view === 'cancelled') {
            queuedRefreshRef.current = true;
          }
          return snap;
        }
      } catch {
        // ignore transient lookup error
      }
      return null;
    },
    [canViewUpdates, recoveryForbidden]
  );

  const watchOperation = useCallback(
    (opId: string | null) => {
      watchedOpIdRef.current = opId;
      if (opId && !snapshotsByOpIdRef.current[opId]) {
        void loadOperationSnapshot(opId);
      }
    },
    [loadOperationSnapshot]
  );

  // Determine whether any operation is currently open (Section 3.2)
  const hasOpenOperation = useMemo(() => {
    if (executorUpgradeActive) return true;
    if (clientPrep.stage !== 'idle') return true;
    if (globalRecovery && isOpenLifecycleView(globalRecovery.view)) return true;
    if (coreRecovery && isOpenLifecycleView(coreRecovery.view)) return true;
    for (const snap of Object.values(appRecoveries)) {
      if (isOpenLifecycleView(snap.view)) return true;
    }
    return false;
  }, [executorUpgradeActive, clientPrep.stage, globalRecovery, coreRecovery, appRecoveries]);

  // Initial load on sign-in
  useEffect(() => {
    if (!enabled || (!canViewUpdates && !canViewApps)) return;
    void performRefresh();
  }, [enabled, sessionKey, canViewUpdates, canViewApps]);

  // Adaptive polling loop (Section 3.2: 3.5s while open -> 15s after 5m, never stops while open; 60s + visibility when idle)
  useEffect(() => {
    if (!enabled || (!canViewUpdates && !canViewApps)) return;

    if (hasOpenOperation) {
      if (openSinceMsRef.current === null) {
        openSinceMsRef.current = Date.now();
      }
    } else {
      openSinceMsRef.current = null;
      setPollingSlowed(false);
    }

    let timerId = 0;
    let cancelled = false;

    const scheduleNext = () => {
      if (cancelled) return;
      let delay: number;
      if (hasOpenOperation) {
        const elapsed = Date.now() - (openSinceMsRef.current ?? Date.now());
        if (elapsed >= POLL_OPEN_SLOW_AFTER_MS) {
          delay = POLL_OPEN_SLOW_MS;
          setPollingSlowed(true);
        } else {
          delay = POLL_OPEN_FAST_MS;
        }
      } else {
        delay = POLL_IDLE_VISIBLE_MS;
      }

      timerId = window.setTimeout(async () => {
        if (cancelled) return;
        if (hasOpenOperation || document.visibilityState === 'visible') {
          await performRefresh();
        }
        if (!cancelled) scheduleNext();
      }, delay);
    };

    scheduleNext();

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void performRefresh();
      }
    };
    const onFocus = () => {
      void performRefresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);

    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
    };
  }, [enabled, canViewUpdates, canViewApps, hasOpenOperation, performRefresh]);

  const observedCoreVersion = useMemo(() => {
    if (
      coreRecovery?.view === 'succeeded' &&
      coreRecovery.subject?.artifactType === 'core' &&
      coreRecovery.subject.toVersion
    ) {
      return coreRecovery.subject.toVersion;
    }
    if (coreRecovery?.liveDashboard?.version && coreRecovery.view === 'idle') {
      return coreRecovery.liveDashboard.version;
    }
    if (coreStatus?.coreReleaseVersion) return coreStatus.coreReleaseVersion;
    if (coreStatus?.apiVersion) return coreStatus.apiVersion;
    return coreRecovery?.liveDashboard?.version ?? null;
  }, [coreStatus, coreRecovery]);

  const selectedCoreCandidate = useMemo(
    () => (coreCheck ? resolveSelectedCoreUpdateCandidate(coreCheck) : DEFAULT_SELECTED_CANDIDATE),
    [coreCheck]
  );

  // Strict Section 4.6 & 4.7 guard: never offer a version equal to or lower than the current observed version,
  // never offer the version currently being installed/recovered, and never offer when releaseCheck is not `available`.
  const offeredCoreVersion = useMemo(() => {
    if (!coreRecovery || coreRecovery.releaseCheck.status !== 'available') return null;
    const candidate = selectedCoreCandidate.selectedVersion;
    if (!candidate) return null;
    if (observedCoreVersion) {
      if (candidate === observedCoreVersion) return null;
      if (compareSemVerSimple(candidate, observedCoreVersion) <= 0) return null;
    }
    if (
      coreRecovery.subject?.artifactType === 'core' &&
      (isOpenLifecycleView(coreRecovery.view) || isProblemLifecycleView(coreRecovery.view)) &&
      coreRecovery.subject.toVersion === candidate
    ) {
      return null;
    }
    if (
      clientPrep.stage !== 'idle' &&
      clientPrep.artifactType === 'core' &&
      clientPrep.targetVersion === candidate
    ) {
      return null;
    }
    return candidate;
  }, [coreRecovery, selectedCoreCandidate.selectedVersion, observedCoreVersion, clientPrep]);

  // Eligible App updates excluding any App currently installing/updating that same version
  const filteredAppUpdates = useMemo(() => {
    return appUpdates.filter((upd) => {
      if (!upd.candidateVersion) return false;
      if (upd.currentVersion && compareSemVerSimple(upd.candidateVersion, upd.currentVersion) <= 0) {
        return false;
      }
      const appSnap = appRecoveries[upd.slug];
      if (
        appSnap &&
        (isOpenLifecycleView(appSnap.view) || isProblemLifecycleView(appSnap.view)) &&
        appSnap.subject?.toVersion === upd.candidateVersion
      ) {
        return false;
      }
      return true;
    });
  }, [appUpdates, appRecoveries]);

  // Section 4.8: Account menu count; failed or unchecked shows NO number (0).
  const availableUpdateCount = useMemo(() => {
    let count = 0;
    if (offeredCoreVersion) count += 1;
    count += filteredAppUpdates.length;
    return count;
  }, [offeredCoreVersion, filteredAppUpdates]);

  // Section 5.4: Compare server `liveDashboard` with the Dashboard currently loaded in this tab.
  const dashboardReload = useMemo<DashboardReloadPrompt>(() => {
    const loadedDigest = isRuntimeConfigInitialized()
      ? (getRuntimeConfig().dashboardReleaseDigest || '').trim().toLowerCase()
      : null;
    const liveDash = coreRecovery?.liveDashboard ?? globalRecovery?.liveDashboard ?? null;
    const liveDigest = liveDash?.digest ? liveDash.digest.trim().toLowerCase() : null;
    const liveVersion = liveDash?.version ?? observedCoreVersion ?? null;
    const needed = Boolean(
      loadedDigest &&
        loadedDigest !== ZERO_DEV_DIGEST &&
        liveDigest &&
        liveDigest !== loadedDigest &&
        !hasOpenOperation &&
        (!coreRecovery || !isProblemLifecycleView(coreRecovery.view))
    );
    return { needed, liveVersion, liveDigest, loadedDigest };
  }, [coreRecovery, globalRecovery, observedCoreVersion, hasOpenOperation]);

  const dismissTerminalOp = useCallback((opId: string) => {
    setDismissedTerminalOpIds((prev) => {
      const next = new Set(prev);
      next.add(opId);
      return next;
    });
  }, []);

  const clearLastActionError = useCallback(() => setLastActionError(null), []);

  const getAuthHeaders = useCallback((): Record<string, string> => {
    const activeToken =
      token ||
      (typeof window !== 'undefined'
        ? localStorage.getItem('webbios_token') || sessionStorage.getItem('webbios_token')
        : null);
    return activeToken ? { Authorization: `Bearer ${activeToken}` } : {};
  }, [token]);

  // Core update approval flow (Section 4.4 & 4.5 — reuses `executeCoreOneClickFlow` + `verifyMaterialCorePlanBinding`)
  const startCoreUpdate = useCallback(async (): Promise<StartCoreUpdateOutcome> => {
    if (!coreCheck || !canEditUpdates || actionBusy || clientPrep.stage !== 'idle') {
      return { status: 'failed', reason: 'NOT_READY', message: 'Cannot start Core update right now.' };
    }
    const ownPlannedCore = realCoreOperations.find(
      (op) => op.targetSlug === 'webbios-core' && op.state === 'planned'
    );
    const blockedByOtherOrApproved =
      Boolean(globalRecovery?.blockedBy) &&
      !(
        ownPlannedCore &&
        globalRecovery?.blockedBy?.subject.opId === ownPlannedCore.opId
      );
    if (blockedByOtherOrApproved) {
      return { status: 'failed', reason: 'OPERATION_BLOCKED', message: 'Another operation is currently active or awaiting recovery.' };
    }
    const candidate = resolveSelectedCoreUpdateCandidate(coreCheck);
    if (!candidate.canStartOneClick || !candidate.selectedVersion) {
      return { status: 'failed', reason: 'NOT_ELIGIBLE', message: 'This release cannot be approved.' };
    }
    const targetVersion = candidate.selectedVersion;
    const reviewed = {
      version: targetVersion,
      bundleSha256: candidate.bundleSha256,
      signatureVerified: candidate.signatureVerified,
      planEligible: candidate.planEligible,
      allAppsCompatible: candidate.allAppsCompatible,
      isDowngrade: candidate.isDowngrade,
      materialPreview: candidate.materialPreview,
    };

    setLastActionError(null);
    setClientPrep({
      stage: 'creating_plan',
      artifactType: 'core',
      targetSlug: 'webbios-core',
      fromVersion: observedCoreVersion,
      targetVersion,
    });

    try {
      // E2: If an unapproved Core plan (`state === 'planned'`) exists, cancel it first through the existing cancel action.
      if (ownPlannedCore) {
        const snapForCancel: LifecycleRecoverySnapshot = snapshotsByOpIdRef.current[ownPlannedCore.opId] ?? {
          schemaVersion: '1.0.0',
          view: 'waiting',
          subject: {
            opId: ownPlannedCore.opId,
            operationType: ownPlannedCore.operationType || 'core_update',
            artifactType: 'core',
            targetSlug: 'webbios-core',
            fromVersion: observedCoreVersion,
            toVersion: ownPlannedCore.targetVersion ?? '',
            planHash: ownPlannedCore.planHash,
          },
          progress: null,
          releaseCheck: { status: 'not_checked', checkedAt: null },
          blockedBy: null,
          liveDashboard: null,
          action: 'cancel',
          observation: null,
        };
        const cancelRes = await executeLifecycleRecoveryAction({
          action: 'cancel',
          snapshot: snapForCancel,
          apiBaseUrl: resolveApiUrl(),
          getAuthHeaders,
          lang,
          refreshSnapshot: performRefresh,
          onUnauthorized: () => {
            window.dispatchEvent(new Event('auth:logout'));
          },
        });
        if (!cancelRes.ok) {
          setLastActionError({
            opId: ownPlannedCore.opId,
            code: cancelRes.technicalError?.code ?? 'CANCEL_UNAPPROVED_PLAN_FAILED',
            detail: cancelRes.technicalError?.detail ?? null,
            message:
              lang === 'vi'
                ? 'Bản cập nhật chưa chạy. Chưa có gì thay đổi.'
                : 'The update did not start. Nothing changed.',
          });
          return {
            status: 'failed',
            reason: cancelRes.technicalError?.code ?? 'CANCEL_UNAPPROVED_PLAN_FAILED',
            message: cancelRes.statusMessage ?? 'Failed to cancel pending plan.',
          };
        }
      }

      const flow = await executeCoreOneClickFlow({
        reviewed,
        channel: coreCheck.channel,
        createPlan: async (ver, ch) => {
          try {
            const res = (await webbios.client.post('/updates/plans/from-catalog', {
              channel: ch,
              targetVersion: ver,
            })) as {
              success?: boolean;
              data?: {
                opId: string;
                planHash: string;
                targetSlug?: string | null;
                targetVersion?: string | null;
                targetDigest?: string | null;
                targetOriginHost?: string | null;
                expiresAt?: string | null;
                operationType?: string | null;
                materialSummary?: SanitizedMaterialSummary | null;
                state: string;
              };
              error?: string;
              error_code?: string;
            };
            if (!res?.success || !res.data) {
              return {
                ok: false as const,
                code: res?.error_code || 'PLAN_CREATE_FAILED',
                message: res?.error || 'Failed to create signed Core update plan.',
              };
            }
            return {
              ok: true as const,
              data: {
                opId: res.data.opId,
                operationType: res.data.operationType ?? 'core_update',
                targetSlug: res.data.targetSlug ?? 'webbios-core',
                targetVersion: res.data.targetVersion ?? null,
                targetDigest: res.data.targetDigest ?? null,
                targetOriginHost: res.data.targetOriginHost ?? null,
                expiresAt: res.data.expiresAt ?? null,
                materialSummary: res.data.materialSummary ?? null,
                planHash: res.data.planHash,
                state: res.data.state,
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              },
            };
          } catch (err: unknown) {
            return {
              ok: false as const,
              code: getErrorCode(err, 'PLAN_CREATE_FAILED'),
              message: getErrorMessage(err, 'Failed to create signed Core update plan.'),
            };
          }
        },
        approvePlan: async (opId, expectedPlanHash) => {
          const prereq = coreCheck.executorPrerequisite;
          if (prereq?.required) {
            if (prereq.mode === 'self_update') {
              try {
                const upgradeRes = (await webbios.client.post('/updates/executor/prerequisite-upgrade', {
                  channel: coreCheck.channel,
                  targetVersion: prereq.minRequiredVersion ?? undefined,
                })) as { success?: boolean; error?: string };
                if (!upgradeRes?.success) {
                  return { success: false, error: upgradeRes?.error || 'Executor prerequisite upgrade failed.' };
                }
              } catch (err: unknown) {
                return { success: false, error: getErrorMessage(err, 'Executor prerequisite upgrade failed.') };
              }
            } else if (prereq.mode === 'legacy_oauth_bootstrap' && prereq.bootstrapUrl) {
              window.location.assign(prereq.bootstrapUrl);
              return { success: false, error: 'Redirecting for one-time Executor upgrade authorization.' };
            } else if (prereq.mode === 'unreachable') {
              return { success: false, error: 'Executor is unreachable.' };
            }
          }

          setClientPrep({
            stage: 'approving',
            artifactType: 'core',
            targetSlug: 'webbios-core',
            fromVersion: observedCoreVersion,
            targetVersion,
          });
          try {
            return (await webbios.client.post(`/updates/plans/${encodeURIComponent(opId)}/approve`, {
              expectedPlanHash,
            })) as { success?: boolean; dispatch?: { accepted?: boolean; note?: string | null }; error?: string };
          } catch (err: unknown) {
            return { success: false, error: getErrorMessage(err, 'Failed to approve plan.') };
          }
        },
      });

      if (flow.opId) {
        watchedOpIdRef.current = flow.opId;
      }
      await performRefresh();

      if (flow.status === 'queued') {
        return { status: 'queued', opId: flow.opId };
      }
      if (flow.status === 'dispatch_pending') {
        return { status: 'dispatch_pending', opId: flow.opId };
      }
      if (flow.status === 'requires_explicit_review' && flow.plan) {
        return {
          status: 'requires_explicit_review',
          opId: flow.plan.opId,
          plan: flow.plan,
          reason: flow.reason,
          message: flow.message,
        };
      }
      setLastActionError({
        opId: flow.opId ?? null,
        code: flow.reason ?? 'UPDATE_START_FAILED',
        detail: flow.message ?? null,
        message:
          lang === 'vi'
            ? 'Bản cập nhật chưa chạy. Chưa có gì thay đổi.'
            : 'The update did not start. Nothing changed.',
      });
      return { status: 'failed', opId: flow.opId, reason: flow.reason, message: flow.message };
    } finally {
      setClientPrep(DEFAULT_CLIENT_PREP);
    }
  }, [coreCheck, canEditUpdates, actionBusy, clientPrep.stage, realCoreOperations, globalRecovery?.blockedBy, observedCoreVersion, getAuthHeaders, performRefresh, lang]);

  const approveReviewedCorePlan = useCallback(
    async (op: LifecycleOperationRecord): Promise<StartCoreUpdateOutcome> => {
      if (!canEditUpdates || actionBusy) {
        return { status: 'failed', reason: 'BUSY' };
      }
      setLastActionError(null);
      setClientPrep({
        stage: 'approving',
        artifactType: 'core',
        targetSlug: op.targetSlug,
        fromVersion: observedCoreVersion,
        targetVersion: op.targetVersion,
      });
      try {
        const res = (await webbios.client.post(`/updates/plans/${encodeURIComponent(op.opId)}/approve`, {
          expectedPlanHash: op.planHash,
        })) as { success?: boolean; dispatch?: { accepted?: boolean; note?: string | null }; error?: string };
        watchedOpIdRef.current = op.opId;
        await performRefresh();
        if (res?.success) {
          return res.dispatch?.accepted === false
            ? { status: 'dispatch_pending', opId: op.opId }
            : { status: 'queued', opId: op.opId };
        }
        return { status: 'failed', opId: op.opId, message: res?.error };
      } catch (err: unknown) {
        await performRefresh();
        return { status: 'failed', opId: op.opId, message: getErrorMessage(err, 'Approval failed.') };
      } finally {
        setClientPrep(DEFAULT_CLIENT_PREP);
      }
    },
    [canEditUpdates, actionBusy, observedCoreVersion, performRefresh]
  );

  const runRecoveryAction = useCallback(
    async (
      action: NonNullable<RecoveryAction>,
      snapshot: LifecycleRecoverySnapshot,
      options?: { onOpenReview?: (snap: LifecycleRecoverySnapshot) => Promise<void> | void }
    ): Promise<RecoveryActionExecutionResult> => {
      if (actionBusyRef.current || actionBusy) {
        return { ok: false, kind: 'http_error', snapshot };
      }
      actionBusyRef.current = true;
      setActionBusy(true);
      setLastActionError(null);
      try {
        const result = await executeLifecycleRecoveryAction({
          action,
          snapshot,
          apiBaseUrl: resolveApiUrl(),
          getAuthHeaders,
          lang,
          refreshSnapshot: performRefresh,
          onOpenReview: options?.onOpenReview,
          onUnauthorized: () => {
            window.dispatchEvent(new Event('auth:logout'));
          },
        });
        if (!result.ok && result.statusMessage) {
          setLastActionError({
            opId: snapshot.subject?.opId ?? null,
            message: result.statusMessage,
            code: result.technicalError?.code ?? null,
            detail: result.technicalError?.detail ?? null,
          });
        }
        return result;
      } finally {
        actionBusyRef.current = false;
        setActionBusy(false);
      }
    },
    [actionBusy, getAuthHeaders, lang, performRefresh]
  );

  const cancelUnapprovedPlanForTarget = useCallback(
    async (
      targetSlug: string
    ): Promise<{ ok: boolean; error?: string; code?: string | null; detail?: string | null }> => {
      const list = targetSlug === 'webbios-core' ? realCoreOperations : appOperations;
      // E2: ONLY cancel plans that were NEVER approved (`state === 'planned'`). Never cancel an approved plan.
      const planned = list.find((op) => op.targetSlug === targetSlug && op.state === 'planned');
      if (!planned) {
        return { ok: true };
      }
      const artifactType: 'core' | 'app' = targetSlug === 'webbios-core' ? 'core' : 'app';
      const snapForCancel: LifecycleRecoverySnapshot = snapshotsByOpIdRef.current[planned.opId] ?? {
        schemaVersion: '1.0.0',
        view: 'waiting',
        subject: {
          opId: planned.opId,
          operationType: planned.operationType || (artifactType === 'core' ? 'core_update' : 'update'),
          artifactType,
          targetSlug: planned.targetSlug,
          fromVersion: null,
          toVersion: planned.targetVersion ?? '',
          planHash: planned.planHash,
        },
        progress: null,
        releaseCheck: { status: 'not_checked', checkedAt: null },
        blockedBy: null,
        liveDashboard: null,
        action: 'cancel',
        observation: null,
      };
      const result = await runRecoveryAction('cancel', snapForCancel);
      if (!result.ok) {
        return {
          ok: false,
          error: result.statusMessage ?? 'Failed to cancel unapproved plan.',
          code: result.technicalError?.code ?? null,
          detail: result.technicalError?.detail ?? null,
        };
      }
      await performRefresh();
      return { ok: true };
    },
    [realCoreOperations, appOperations, runRecoveryAction, performRefresh]
  );

  const redispatchOperation = useCallback(
    async (opId: string, artifactType: 'core' | 'app'): Promise<RecoveryActionExecutionResult> => {
      if (actionBusyRef.current || actionBusy) {
        return { ok: false, kind: 'http_error' };
      }
      actionBusyRef.current = true;
      setActionBusy(true);
      setLastActionError(null);
      try {
        const result = await executeLifecycleRedispatch({
          opId,
          artifactType,
          apiBaseUrl: resolveApiUrl(),
          getAuthHeaders,
          lang,
          refreshSnapshot: performRefresh,
          onUnauthorized: () => {
            window.dispatchEvent(new Event('auth:logout'));
          },
        });
        if (!result.ok && result.statusMessage) {
          setLastActionError({
            opId,
            message: result.statusMessage,
            code: result.technicalError?.code ?? null,
            detail: result.technicalError?.detail ?? null,
          });
        }
        return result;
      } finally {
        actionBusyRef.current = false;
        setActionBusy(false);
      }
    },
    [actionBusy, getAuthHeaders, lang, performRefresh]
  );

  const value = useMemo<LifecycleContextValue>(
    () => ({
      loading,
      initialized,
      canViewUpdates,
      canEditUpdates,
      canViewApps,
      canManageApps,
      recoveryForbidden,
      globalRecovery,
      coreRecovery,
      appRecoveries,
      snapshotsByOpId,
      executorUpgradeActive,
      coreStatus,
      observedCoreVersion,
      coreReadFailed,
      coreOperations,
      realCoreOperations,
      appOperations,
      allOperations,
      installedApps,
      appChangeToken,
      channel,
      coreCheck,
      coreCheckError,
      selectedCoreCandidate,
      offeredCoreVersion,
      appUpdates: filteredAppUpdates,
      appUpdatesError,
      appCheckBySlug,
      checkingUpdates,
      availableUpdateCount,
      clientPrep,
      actionBusy,
      lastActionError,
      clearLastActionError,
      connectionLost,
      lastSyncedAt,
      pollingSlowed,
      dashboardReload,
      dismissedTerminalOpIds,
      dismissTerminalOp,
      isOperationDispatchRefused,
      isOperationDispatchAccepted,
      isOperationUnapprovedPlan,
      getOperationRecord,
      getProductDisplayName,
      watchOperation,
      loadOperationSnapshot,
      notifyAppLifecycleChanged,
      registerDirtyApp,
      hasUnsavedWorkForApp,
      refreshNow: performRefresh,
      checkForUpdates,
      startCoreUpdate,
      approveReviewedCorePlan,
      runRecoveryAction,
      cancelUnapprovedPlanForTarget,
      redispatchOperation,
    }),
    [
      loading,
      initialized,
      canViewUpdates,
      canEditUpdates,
      canViewApps,
      canManageApps,
      recoveryForbidden,
      globalRecovery,
      coreRecovery,
      appRecoveries,
      snapshotsByOpId,
      executorUpgradeActive,
      coreStatus,
      observedCoreVersion,
      coreReadFailed,
      coreOperations,
      realCoreOperations,
      appOperations,
      allOperations,
      installedApps,
      appChangeToken,
      channel,
      coreCheck,
      coreCheckError,
      selectedCoreCandidate,
      offeredCoreVersion,
      filteredAppUpdates,
      appUpdatesError,
      appCheckBySlug,
      checkingUpdates,
      availableUpdateCount,
      clientPrep,
      actionBusy,
      lastActionError,
      clearLastActionError,
      connectionLost,
      lastSyncedAt,
      pollingSlowed,
      dashboardReload,
      dismissedTerminalOpIds,
      dismissTerminalOp,
      isOperationDispatchRefused,
      isOperationDispatchAccepted,
      isOperationUnapprovedPlan,
      getOperationRecord,
      getProductDisplayName,
      watchOperation,
      loadOperationSnapshot,
      notifyAppLifecycleChanged,
      registerDirtyApp,
      hasUnsavedWorkForApp,
      performRefresh,
      checkForUpdates,
      startCoreUpdate,
      approveReviewedCorePlan,
      runRecoveryAction,
      cancelUnapprovedPlanForTarget,
      redispatchOperation,
    ]
  );

  return <LifecycleContext.Provider value={value}>{children}</LifecycleContext.Provider>;
}

export function useLifecycle(): LifecycleContextValue {
  const ctx = useContext(LifecycleContext);
  if (!ctx) {
    throw new Error('useLifecycle must be used within a LifecycleProvider');
  }
  return ctx;
}

export function useOptionalLifecycle(): LifecycleContextValue | null {
  return useContext(LifecycleContext);
}
