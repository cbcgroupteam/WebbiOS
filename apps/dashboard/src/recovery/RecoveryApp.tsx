/**
 * Standalone Recovery Entry (loaded dynamically by `main.tsx` ONLY when Core reports
 * `CORE_INTERMEDIATE_MISMATCH` with all 5 instance identity fields verified).
 *
 * Isolation invariant (Guide Section 7.2):
 * - MUST NOT import `App.tsx`, `react-router-dom`, `RemoteAppLoader`, or any remote MFE modules.
 * - Uses `@webbios/ui` primitives and the existing `webbios.auth` login/session code.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Card, Input } from '@webbios/ui';
import type { InstanceRuntimeConfig } from '../config/runtime-config';
import { webbios } from '../api';
import {
  RecoveryStatusPanel,
  type LifecycleRecoverySnapshot,
  type RecoveryAction,
} from '../components/lifecycle/RecoveryStatusPanel';

const POLL_BACKOFF_MS = [3000, 5000, 8000, 12000, 15000] as const;
const RELOAD_GUARD_KEY = 'wb_recovery_aligned_reload_ts';
const RELOAD_GUARD_WINDOW_MS = 30_000;

interface RecoveryAppProps {
  readonly config: InstanceRuntimeConfig;
  readonly initialVersionState: 'updating' | 'intermediate_mismatch';
}

function detectLanguage(): 'en' | 'vi' {
  try {
    const lang = (document.documentElement.lang || navigator.language || 'en').toLowerCase();
    return lang.startsWith('vi') ? 'vi' : 'en';
  } catch {
    return 'en';
  }
}

function readStoredToken(): string | null {
  try {
    return localStorage.getItem('webbios_token') || sessionStorage.getItem('webbios_token') || null;
  } catch {
    return null;
  }
}

function saveStoredTokens(accessToken: string, refreshToken?: string): void {
  try {
    sessionStorage.setItem('webbios_token', accessToken);
    if (refreshToken) {
      sessionStorage.setItem('webbios_refresh_token', refreshToken);
    }
  } catch {
    // ignore storage restrictions
  }
}

function clearStoredTokens(): void {
  try {
    localStorage.removeItem('webbios_token');
    localStorage.removeItem('webbios_refresh_token');
    sessionStorage.removeItem('webbios_token');
    sessionStorage.removeItem('webbios_refresh_token');
  } catch {
    // ignore
  }
}

export default function RecoveryApp({ config, initialVersionState }: RecoveryAppProps) {
  const [lang, setLang] = useState<'en' | 'vi'>(detectLanguage);
  const [mode, setMode] = useState<'updating' | 'recovery' | 'aligned_stale_cache'>(
    initialVersionState === 'updating' ? 'updating' : 'recovery'
  );
  const [pollAttempt, setPollAttempt] = useState(0);
  const [pollError, setPollError] = useState<string | null>(null);

  // Auth & permission state (reuses existing webbios.auth endpoints)
  const [token, setToken] = useState<string | null>(readStoredToken);
  const [authState, setAuthState] = useState<'checking' | 'signed_out' | 'authorized' | 'no_permission' | 'connection_error'>('checking');
  const [authCheckNonce, setAuthCheckNonce] = useState(0);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);

  // Server-derived recovery snapshot
  const [snapshot, setSnapshot] = useState<LifecycleRecoverySnapshot | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [technicalError, setTechnicalError] = useState<{ code?: string | null; detail?: string | null } | null>(null);
  const [pollingNotice, setPollingNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const langRef = useRef(lang);
  langRef.current = lang;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const triggerAlignedReloadOnce = useCallback(() => {
    try {
      const prev = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || '0');
      const now = Date.now();
      if (Number.isFinite(prev) && prev > 0 && now - prev < RELOAD_GUARD_WINDOW_MS) {
        // Reload loop protection: browser or CDN still served old index.html after a recent reload
        setMode('aligned_stale_cache');
        return;
      }
      sessionStorage.setItem(RELOAD_GUARD_KEY, String(now));
    } catch {
      // ignore storage errors
    }
    window.location.reload();
  }, []);

  // Section 7.3: "Update in progress" — no sign-in required; polls public metadata at 3..15s backoff
  const checkPublicMetadata = useCallback(async () => {
    try {
      setPollError(null);
      const res = await fetch(`${config.apiOrigin}/v1/public/instance-metadata`, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'manual',
        headers: { Accept: 'application/json' },
      });
      const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!mountedRef.current) return;
      if (res.status === 200 && body?.versionState === 'aligned') {
        triggerAlignedReloadOnce();
        return;
      }
      if (res.status === 503 && body?.versionState === 'intermediate_mismatch') {
        setMode('recovery');
        return;
      }
      setPollAttempt((n) => n + 1);
    } catch {
      if (!mountedRef.current) return;
      setPollError(
        langRef.current === 'vi'
          ? 'Không thể kiểm tra trạng thái cập nhật. Sẽ tiếp tục thử lại hoặc bạn có thể kiểm tra ngay.'
          : 'Could not reach the server to check update progress. Retrying automatically, or check again now.'
      );
      setPollAttempt((n) => n + 1);
    }
  }, [config.apiOrigin, triggerAlignedReloadOnce]);

  useEffect(() => {
    if (mode !== 'updating') return;
    const delay = POLL_BACKOFF_MS[Math.min(pollAttempt, POLL_BACKOFF_MS.length - 1)];
    const timer = window.setTimeout(() => {
      void checkPublicMetadata();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [mode, pollAttempt, checkPublicMetadata]);

  // Helper: fetch authoritative GET /v1/admin/updates/recovery
  const fetchRecoverySnapshot = useCallback(
    async (activeToken: string): Promise<LifecycleRecoverySnapshot | null> => {
      const res = await fetch(`${config.apiBaseUrl}/updates/recovery`, {
        method: 'GET',
        cache: 'no-store',
        headers: {
          Authorization: `Bearer ${activeToken}`,
          Accept: 'application/json',
        },
      });
      if (res.status === 401) {
        clearStoredTokens();
        setToken(null);
        setAuthState('signed_out');
        return null;
      }
      if (res.status === 403) {
        setAuthState('no_permission');
        return null;
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = (await res.json()) as { data?: LifecycleRecoverySnapshot };
      if (json.data) {
        setSnapshot(json.data);
        setAuthState('authorized');
        if (json.data.view === 'idle' || json.data.view === 'succeeded' || json.data.view === 'closed') {
          // Check if Core is now aligned so we can reload into normal Dashboard
          void checkPublicMetadata();
        }
        return json.data;
      }
      return null;
    },
    [config.apiBaseUrl, checkPublicMetadata]
  );

  // Verify existing session when entering recovery mode
  useEffect(() => {
    if (mode !== 'recovery') return;
    if (!token) {
      setAuthState('signed_out');
      return;
    }
    let cancelled = false;
    setAuthState('checking');
    (async () => {
      try {
        const meRes = await fetch(`${config.apiBaseUrl}/auth/me`, {
          method: 'GET',
          cache: 'no-store',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        });
        if (cancelled) return;
        if (meRes.status === 401) {
          clearStoredTokens();
          setToken(null);
          setAuthState('signed_out');
          return;
        }
        if (meRes.status === 403) {
          setAuthState('no_permission');
          return;
        }
        const meJson = (await meRes.json().catch(() => null)) as {
          user?: { role?: string; permissions?: string[] };
          permissions?: string[];
        } | null;
        const perms = meJson?.user?.permissions ?? meJson?.permissions ?? [];
        const isOwner = meJson?.user?.role === 'owner' || perms.includes('*') || perms.includes('settings:edit');
        if (!isOwner) {
          setAuthState('no_permission');
          return;
        }
        await fetchRecoverySnapshot(token);
      } catch {
        // C6: Network error on /auth/me keeps the valid session and shows connection error with "Check again"
        if (!cancelled) {
          setAuthState('connection_error');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mode, token, authCheckNonce, config.apiBaseUrl, fetchRecoverySnapshot]);

  // Poll while an operation is actively running/finishing/waiting inside recovery mode (never stops silently)
  useEffect(() => {
    if (mode !== 'recovery' || authState !== 'authorized' || !token || !snapshot) return;
    if (snapshot.view !== 'running' && snapshot.view !== 'finishing' && snapshot.view !== 'waiting') {
      setPollingNotice(null);
      return;
    }
    let ticks = 0;
    let timerId = 0;
    let stopped = false;
    const schedule = () => {
      const delay = POLL_BACKOFF_MS[Math.min(ticks, POLL_BACKOFF_MS.length - 1)];
      if (ticks >= POLL_BACKOFF_MS.length) {
        setPollingNotice(
          lang === 'vi'
            ? 'Đang tự động kiểm tra chậm hơn (mỗi 15 giây).'
            : 'Polling has slowed down (every 15 seconds).'
        );
      }
      timerId = window.setTimeout(async () => {
        if (stopped) return;
        ticks += 1;
        try {
          await fetchRecoverySnapshot(token);
        } catch {
          if (!stopped) {
            setPollingNotice(
              lang === 'vi'
                ? 'Không thể đọc trạng thái mới nhất. Bấm "Kiểm tra lại" để thử ngay.'
                : 'Could not refresh live status. Click "Check again" to retry now.'
            );
          }
        }
        if (!stopped) schedule();
      }, delay);
    };
    schedule();
    return () => {
      stopped = true;
      window.clearTimeout(timerId);
    };
  }, [mode, authState, token, snapshot?.view, lang, fetchRecoverySnapshot]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email || !password || loginBusy) return;
    setLoginError(null);
    setLoginBusy(true);
    try {
      const data = await webbios.auth.login(email, password);
      saveStoredTokens(data.accessToken, data.refreshToken);
      setToken(data.accessToken);
    } catch (err) {
      setLoginError(
        err instanceof Error && err.message
          ? err.message
          : lang === 'vi'
            ? 'Đăng nhập thất bại. Vui lòng kiểm tra thông tin.'
            : 'Sign-in failed. Please check your credentials.'
      );
    } finally {
      setLoginBusy(false);
    }
  };

  // Section 7.6 & 7.8: Server-verified check & resolve; disable while running; re-read state on unclear network error
  const handleCheckAgain = async () => {
    if (!token || actionBusy) return;
    setActionBusy(true);
    setStatusMessage(null);
    setTechnicalError(null);
    setPollingNotice(null);
    try {
      const opId = snapshot?.subject?.opId;
      if (opId) {
        const res = await fetch(`${config.apiBaseUrl}/updates/recovery/${encodeURIComponent(opId)}/check`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        });
        const json = (await res.json().catch(() => null)) as {
          data?: LifecycleRecoverySnapshot;
          error_code?: string;
          error?: string;
        } | null;
        if (res.ok && json?.data) {
          setSnapshot(json.data);
          return;
        }
        // C7: Plain localized text in main UI, raw error code/detail in Technical details only
        setTechnicalError({ code: json?.error_code ?? `HTTP_${res.status}`, detail: json?.error ?? null });
        setStatusMessage(
          lang === 'vi'
            ? 'Chưa thể kiểm tra trạng thái từ máy chủ triển khai. Vui lòng thử lại sau.'
            : 'Could not verify live status right now. Please try again shortly.'
        );
        return;
      }
      await fetchRecoverySnapshot(token);
    } catch (err) {
      // Section 7.8: re-read state after an unclear network error before allowing retry
      try {
        await fetchRecoverySnapshot(token);
      } catch {
        // keep message below
      }
      setTechnicalError({ code: 'NETWORK_ERROR', detail: err instanceof Error ? err.message : null });
      setStatusMessage(
        lang === 'vi'
          ? 'Lỗi kết nối khi kiểm tra trạng thái. Hệ thống đã đọc lại trạng thái mới nhất.'
          : 'Network error while checking status. State was refreshed before retrying.'
      );
    } finally {
      setActionBusy(false);
    }
  };

  const handleAction = async (action: NonNullable<RecoveryAction>, snap: LifecycleRecoverySnapshot) => {
    if (!token || actionBusy) return;
    if (action === 'check_again') {
      await handleCheckAgain();
      return;
    }
    const opId = snap.subject?.opId;
    const planHash = snap.subject?.planHash;
    if (!opId || !planHash) return;

    setActionBusy(true);
    setStatusMessage(null);
    setTechnicalError(null);
    try {
      // C1: Cancel sends to POST /updates/plans/:opId/cancel with expectedPlanHash, then re-reads /recovery
      if (action === 'cancel') {
        const cancelRes = await fetch(`${config.apiBaseUrl}/updates/plans/${encodeURIComponent(opId)}/cancel`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ expectedPlanHash: planHash }),
        });
        const cancelJson = (await cancelRes.json().catch(() => null)) as { error_code?: string; error?: string } | null;
        await fetchRecoverySnapshot(token);
        if (!cancelRes.ok) {
          setTechnicalError({ code: cancelJson?.error_code ?? `HTTP_${cancelRes.status}`, detail: cancelJson?.error ?? null });
          setStatusMessage(
            lang === 'vi'
              ? 'Không thể hủy kế hoạch vì trạng thái đã thay đổi. Vui lòng xem trạng thái mới nhất.'
              : 'Could not cancel the plan because its status changed. Please review the refreshed status.'
          );
        }
        return;
      }

      const res = await fetch(`${config.apiBaseUrl}/updates/recovery/${encodeURIComponent(opId)}/resolve`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          expectedPlanHash: planHash,
          expectedView: snap.view,
          action,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        data?: {
          snapshot?: LifecycleRecoverySnapshot;
          repairPlan?: { opId: string; planHash: string; alreadyApproved?: boolean };
        };
        error_code?: string;
        error?: string;
      } | null;

      if (!res.ok) {
        await fetchRecoverySnapshot(token);
        setTechnicalError({ code: json?.error_code ?? `HTTP_${res.status}`, detail: json?.error ?? null });
        setStatusMessage(
          lang === 'vi'
            ? 'Không thể thực hiện bước này lúc này. Trạng thái mới nhất đã được cập nhật.'
            : 'This action could not be completed right now. The latest status has been refreshed.'
        );
        return;
      }

      // C2: Approve or redispatch the repair plan and strictly verify HTTP status AND dispatch.accepted!
      if (action === 'finish_update' && json?.data?.repairPlan) {
        const { opId: repOpId, planHash: repPlanHash, alreadyApproved } = json.data.repairPlan;
        const startUrl = alreadyApproved
          ? `${config.apiBaseUrl}/updates/operations/${encodeURIComponent(repOpId)}/redispatch`
          : `${config.apiBaseUrl}/updates/plans/${encodeURIComponent(repOpId)}/approve`;
        const startRes = await fetch(startUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: alreadyApproved ? JSON.stringify({}) : JSON.stringify({ expectedPlanHash: repPlanHash }),
        });
        const startJson = (await startRes.json().catch(() => null)) as {
          dispatch?: { accepted?: boolean; note?: string | null };
          error_code?: string;
          error?: string;
        } | null;
        await fetchRecoverySnapshot(token);
        if (!startRes.ok || startJson?.dispatch?.accepted !== true) {
          setTechnicalError({
            code: startJson?.error_code ?? (startRes.ok ? 'DISPATCH_NOT_ACCEPTED' : `HTTP_${startRes.status}`),
            detail: startJson?.error ?? startJson?.dispatch?.note ?? null,
          });
          setStatusMessage(
            lang === 'vi'
              ? 'Kế hoạch hoàn tất đã được tạo nhưng chưa thể bắt đầu. Hãy bấm "Hoàn tất cập nhật" để thử tiếp tục.'
              : 'The repair plan could not be started yet. Click "Finish the update" to retry starting it.'
          );
          return;
        }
        return;
      }

      await fetchRecoverySnapshot(token);
    } catch (err) {
      // Section 7.8: After an unclear network error, read the state again before allowing a retry
      try {
        await fetchRecoverySnapshot(token);
      } catch {
        // ignore secondary failure
      }
      setTechnicalError({ code: 'NETWORK_ERROR', detail: err instanceof Error ? err.message : null });
      setStatusMessage(
        lang === 'vi'
          ? 'Mất kết nối trong khi gửi yêu cầu. Trạng thái đã được đọc lại trước khi bạn thử lại.'
          : 'Connection lost while submitting. The latest state has been re-read before allowing a retry.'
      );
    } finally {
      setActionBusy(false);
    }
  };

  return (
    <div
      className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6 text-slate-900 dark:text-slate-100"
      data-testid="recovery-app-root"
    >
      <div className="w-full max-w-xl space-y-4">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-lg font-bold tracking-tight">WebbiOS</span>
            <span className="text-xs px-2 py-0.5 rounded-full bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
              {lang === 'vi' ? 'Chế độ khôi phục' : 'Recovery Mode'}
            </span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => setLang((prev) => (prev === 'vi' ? 'en' : 'vi'))}
            data-testid="recovery-lang-toggle"
          >
            {lang === 'vi' ? 'EN' : 'VI'}
          </Button>
        </div>

        {mode === 'updating' && (
          <Card collapsible={false} className="p-6 space-y-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" data-testid="recovery-updating-view">
            <h1 className="text-lg font-semibold">
              {lang === 'vi' ? 'Hệ thống đang cập nhật' : 'Update in progress'}
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              {lang === 'vi'
                ? 'Không cần đăng nhập. Trang này sẽ tự động tải lại một lần ngay khi bản cập nhật hoàn tất.'
                : 'No sign-in is needed. This page will automatically reload once the update finishes.'}
            </p>
            {pollError && (
              <p className="text-xs text-amber-700 dark:text-amber-300" data-testid="recovery-updating-error">
                {pollError}
              </p>
            )}
            <Button type="button" variant="outline" onClick={() => void checkPublicMetadata()} data-testid="recovery-updating-check">
              {lang === 'vi' ? 'Kiểm tra lại' : 'Check again'}
            </Button>
          </Card>
        )}

        {mode === 'aligned_stale_cache' && (
          <Card collapsible={false} className="p-6 space-y-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" data-testid="recovery-stale-cache-view">
            <h1 className="text-lg font-semibold">
              {lang === 'vi' ? 'Cập nhật đã xong — cần tải lại trang mới' : 'Update complete — refresh needed'}
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              {lang === 'vi'
                ? 'Hệ thống đã đồng bộ nhưng trình duyệt hoặc bộ nhớ đệm vẫn giữ tệp giao diện cũ. Vui lòng tải lại cứng (Ctrl+Shift+R) hoặc bấm nút bên dưới.'
                : 'The system is aligned, but your browser or CDN cache still served an older page. Please hard-refresh or click below.'}
            </p>
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                try {
                  sessionStorage.removeItem(RELOAD_GUARD_KEY);
                } catch {
                  // ignore
                }
                window.location.reload();
              }}
            >
              {lang === 'vi' ? 'Tải lại trang' : 'Reload page'}
            </Button>
          </Card>
        )}

        {mode === 'recovery' && authState === 'signed_out' && (
          <Card collapsible={false} className="p-6 space-y-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" data-testid="recovery-login-card">
            <div className="space-y-1">
              <h1 className="text-lg font-semibold">
                {lang === 'vi' ? 'Cần khôi phục cập nhật' : 'Recovery needed'}
              </h1>
              <p className="text-sm text-slate-600 dark:text-slate-300">
                {lang === 'vi'
                  ? 'Đăng nhập bằng tài khoản chủ sở hữu để kiểm tra và hoàn tất khôi phục.'
                  : 'Sign in with an owner account to inspect and complete recovery.'}
              </p>
            </div>
            {loginError && (
              <div role="alert" className="rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/50 p-3 text-xs text-red-700 dark:text-red-300">
                {loginError}
              </div>
            )}
            <form onSubmit={handleLogin} className="space-y-4">
              <div>
                <label htmlFor="recovery-email" className="block text-xs font-medium mb-1">
                  {lang === 'vi' ? 'Email' : 'Email'}
                </label>
                <Input
                  id="recovery-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </div>
              <div>
                <label htmlFor="recovery-password" className="block text-xs font-medium mb-1">
                  {lang === 'vi' ? 'Mật khẩu' : 'Password'}
                </label>
                <Input
                  id="recovery-password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                />
              </div>
              <Button type="submit" variant="primary" disabled={loginBusy} data-testid="recovery-login-submit">
                {loginBusy
                  ? lang === 'vi'
                    ? 'Đang đăng nhập...'
                    : 'Signing in...'
                  : lang === 'vi'
                    ? 'Đăng nhập'
                    : 'Sign in'}
              </Button>
            </form>
          </Card>
        )}

        {mode === 'recovery' && authState === 'no_permission' && (
          <Card collapsible={false} className="p-6 space-y-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" data-testid="recovery-no-permission">
            <h1 className="text-lg font-semibold">
              {lang === 'vi' ? 'Cần quyền chủ sở hữu' : 'Owner action required'}
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              {lang === 'vi'
                ? 'Hệ thống đang cần khôi phục sau cập nhật. Vui lòng liên hệ chủ sở hữu hệ thống để xử lý.'
                : 'This system requires update recovery. An owner must sign in to continue.'}
            </p>
          </Card>
        )}

        {mode === 'recovery' && authState === 'connection_error' && (
          <Card collapsible={false} className="p-6 space-y-4 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800" data-testid="recovery-connection-error">
            <h1 className="text-lg font-semibold">
              {lang === 'vi' ? 'Không thể kết nối máy chủ' : 'Connection error'}
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              {lang === 'vi'
                ? 'Phiên đăng nhập của bạn vẫn được giữ nguyên. Vui lòng kiểm tra kết nối mạng và thử lại.'
                : 'Your session is still active. Please check your connection and try again.'}
            </p>
            <Button
              type="button"
              variant="primary"
              onClick={() => setAuthCheckNonce((n) => n + 1)}
              data-testid="recovery-connection-retry"
            >
              {lang === 'vi' ? 'Kiểm tra lại' : 'Check again'}
            </Button>
          </Card>
        )}

        {mode === 'recovery' && authState === 'checking' && (
          <Card collapsible={false} className="p-6 text-sm text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800">
            {lang === 'vi' ? 'Đang kiểm tra phiên làm việc...' : 'Checking session...'}
          </Card>
        )}

        {mode === 'recovery' && authState === 'authorized' && snapshot && (
          <RecoveryStatusPanel
            snapshot={snapshot}
            lang={lang}
            busy={actionBusy}
            pollingNotice={pollingNotice}
            statusMessage={statusMessage}
            technicalError={technicalError}
            hideActions={['update', 'try_again']}
            onAction={handleAction}
            onCheckAgain={handleCheckAgain}
          />
        )}
      </div>
    </div>
  );
}
