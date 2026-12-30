/**
 * Standalone Recovery Entry (loaded dynamically by `main.tsx` ONLY when Core reports
 * `CORE_INTERMEDIATE_MISMATCH` with all 5 instance identity fields verified).
 *
 * Isolation invariant:
 * - MUST NOT import `App.tsx`, `react-router-dom`, `i18next`, `RemoteAppLoader`, or any remote MFE modules.
 * - Uses `@webbios/ui` primitives, the shared `executeLifecycleRecoveryAction` helper, and `webbios.auth`.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Card, Input } from '@webbios/ui';
import { useUpdateReloadReadiness, refreshInterfaceAssetsBeforeReload, waitForNewAssetsReady } from '../utils/update-reload-guard';
import type { InstanceRuntimeConfig } from '../config/runtime-config';
import { webbios } from '../api';
import {
  RecoveryStatusPanel,
  type LifecycleRecoverySnapshot,
  type RecoveryAction,
} from '../components/lifecycle/RecoveryStatusPanel';
import {
  executeLifecycleRecoveryAction,
  normalizeLifecycleSnapshot,
} from '../utils/recovery-actions';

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
  const [mode, setMode] = useState<'updating' | 'preparing_reload' | 'recovery' | 'aligned_stale_cache'>(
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
  const actionBusyRef = useRef(false);
  const langRef = useRef(lang);

  useEffect(() => {
    langRef.current = lang;
  }, [lang]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [expectedBuildLabel, setExpectedBuildLabel] = useState<string | null>(null);
  const alignedReloadReadiness = useUpdateReloadReadiness(mode === 'aligned_stale_cache', {
    expectedBuildLabel,
  });

  const triggerAlignedReloadOnce = useCallback((targetVersion?: string | null) => {
    const resolvedTarget = targetVersion ?? expectedBuildLabel;
    if (resolvedTarget && resolvedTarget !== expectedBuildLabel) {
      setExpectedBuildLabel(resolvedTarget);
    }
    try {
      const prev = Number(sessionStorage.getItem(RELOAD_GUARD_KEY) || '0');
      const now = Date.now();
      if (Number.isFinite(prev) && prev > 0 && now - prev < RELOAD_GUARD_WINDOW_MS) {
        setMode('aligned_stale_cache');
        return;
      }
    } catch {
      // ignore storage errors
    }
    setMode('preparing_reload');
    void waitForNewAssetsReady({ expectedBuildLabel: resolvedTarget }).then(() => {
      if (!mountedRef.current) return;
      try {
        sessionStorage.setItem(RELOAD_GUARD_KEY, String(Date.now()));
      } catch {
        // ignore storage errors
      }
      void refreshInterfaceAssetsBeforeReload().finally(() => {
        window.location.reload();
      });
    });
  }, [expectedBuildLabel]);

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
        const targetVersion =
          typeof body.dashboardVersion === 'string' && body.dashboardVersion.trim()
            ? body.dashboardVersion.trim()
            : typeof body.coreReleaseVersion === 'string' && body.coreReleaseVersion.trim()
              ? body.coreReleaseVersion.trim()
              : null;
        triggerAlignedReloadOnce(targetVersion);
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
      const json = (await res.json()) as { data?: unknown };
      if (json && 'data' in json) {
        const normalized = normalizeLifecycleSnapshot(json.data);
        setSnapshot(normalized);
        setAuthState('authorized');
        if (normalized.view === 'idle' || normalized.view === 'succeeded' || normalized.view === 'closed') {
          void checkPublicMetadata();
        }
        return normalized;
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

  // Shared recovery action execution (one function shared with Dashboard)
  const runSharedAction = async (action: NonNullable<RecoveryAction>, snap: LifecycleRecoverySnapshot) => {
    if (!token || actionBusyRef.current || actionBusy) return;
    actionBusyRef.current = true;
    setActionBusy(true);
    setStatusMessage(null);
    setTechnicalError(null);
    setPollingNotice(null);
    try {
      const result = await executeLifecycleRecoveryAction({
        action,
        snapshot: snap,
        apiBaseUrl: config.apiBaseUrl,
        getAuthHeaders: () => ({ Authorization: `Bearer ${token}` }),
        lang,
        refreshSnapshot: () => fetchRecoverySnapshot(token),
        onUnauthorized: () => {
          clearStoredTokens();
          setToken(null);
          setAuthState('signed_out');
        },
      });
      if (result.snapshot) {
        setSnapshot(result.snapshot);
      }
      if (!result.ok) {
        if (result.technicalError) setTechnicalError(result.technicalError);
        if (result.statusMessage) setStatusMessage(result.statusMessage);
      }
    } finally {
      actionBusyRef.current = false;
      setActionBusy(false);
    }
  };

  const handleCheckAgain = async () => {
    if (!snapshot) {
      if (token) await fetchRecoverySnapshot(token);
      return;
    }
    await runSharedAction('check_again', snapshot);
  };

  return (
    <div
      className="min-h-screen flex items-center justify-center bg-[var(--ws-bg)] p-6 text-[var(--ws-ink)]"
      data-testid="recovery-app-root"
    >
      <div className="max-w-xl w-full space-y-4">
        <div className="flex items-center justify-between">
          <div className="text-[14px] font-semibold tracking-tight text-[var(--ws-ink)]">WebbiOS</div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setLang((prev) => (prev === 'vi' ? 'en' : 'vi'))}
            data-testid="recovery-lang-toggle"
          >
            {lang === 'vi' ? 'English' : 'Tiếng Việt'}
          </Button>
        </div>

        {mode === 'updating' && (
          <Card
            collapsible={false}
            className="rounded-[12px] bg-[var(--ws-surface)] border border-[var(--ws-line)] shadow-none"
            data-testid="recovery-updating-view"
          >
            <h1 className="text-[18px] font-semibold text-[var(--ws-ink)]">
              {lang === 'vi' ? 'Đang cập nhật hệ thống' : 'Update in progress'}
            </h1>
            <p className="text-[14px] text-[var(--ws-muted)]">
              {lang === 'vi'
                ? 'WebbiOS đang hoàn tất bản cập nhật. Trang sẽ tự động tải lại khi quá trình hoàn thành.'
                : 'WebbiOS is finishing an update. This page will reload once the update completes.'}
            </p>
            {pollError && (
              <div
                data-testid="recovery-updating-error"
                className="rounded-[10px] border border-[var(--ws-warn-border)] bg-[var(--ws-warn-bg)] px-3 py-2 text-[13px] text-[var(--ws-warn)]"
              >
                {pollError}
              </div>
            )}
            <div className="flex items-center gap-3">
              <Button type="button" variant="secondary" onClick={() => void checkPublicMetadata()} data-testid="recovery-updating-check">
                {lang === 'vi' ? 'Kiểm tra lại' : 'Check again'}
              </Button>
            </div>
          </Card>
        )}

        {mode === 'preparing_reload' && (
          <Card
            collapsible={false}
            className="rounded-[12px] bg-[var(--ws-surface)] border border-[var(--ws-line)] shadow-none"
            data-testid="recovery-preparing-reload-view"
          >
            <h1 className="text-[18px] font-semibold text-[var(--ws-ink)]">
              {lang === 'vi' ? 'Cập nhật đã hoàn tất' : 'Update complete'}
            </h1>
            <p className="text-[14px] text-[var(--ws-muted)]">
              {lang === 'vi'
                ? 'Bản cập nhật đã hoàn tất. Hệ thống đang chuẩn bị giao diện mới và sẽ tự động tải lại ngay khi sẵn sàng.'
                : 'The update is finished. Preparing the new interface — this page will reload automatically once ready.'}
            </p>
          </Card>
        )}

        {mode === 'aligned_stale_cache' && (
          <Card
            collapsible={false}
            className="rounded-[12px] bg-[var(--ws-surface)] border border-[var(--ws-line)] shadow-none"
            data-testid="recovery-stale-cache-view"
          >
            <h1 className="text-[18px] font-semibold text-[var(--ws-ink)]">
              {lang === 'vi' ? 'Bản cập nhật đã xong — cần tải lại trang mới' : 'Update complete — refresh required'}
            </h1>
            <p className="text-[14px] text-[var(--ws-muted)]">
              {lang === 'vi'
                ? 'Hệ thống đã đồng bộ nhưng trình duyệt hoặc bộ nhớ đệm vẫn giữ tệp giao diện cũ. Vui lòng tải lại cứng (Ctrl+Shift+R) hoặc bấm nút bên dưới.'
                : 'The system is aligned, but your browser or CDN cache still served an older page. Please hard-refresh or click below.'}
            </p>
            {alignedReloadReadiness.warningMessage && (
              <p className="text-[13px] text-amber-700 dark:text-amber-300" data-testid="recovery-reload-timeout-warning">
                {lang === 'vi' ? alignedReloadReadiness.warningMessage.vi : alignedReloadReadiness.warningMessage.en}
              </p>
            )}
            {alignedReloadReadiness.canReload ? (
              <Button
                type="button"
                variant="primary"
                data-testid="recovery-aligned-reload-btn"
                onClick={() => {
                  try {
                    sessionStorage.removeItem(RELOAD_GUARD_KEY);
                  } catch {
                    // ignore
                  }
                  void refreshInterfaceAssetsBeforeReload().finally(() => {
                    window.location.reload();
                  });
                }}
              >
                {lang === 'vi' ? 'Tải lại trang' : 'Reload page'}
              </Button>
            ) : (
              <p className="text-[13px] text-[var(--ws-muted)]" data-testid="recovery-checking-assets">
                {lang === 'vi' ? 'Đang kiểm tra tệp giao diện mới...' : 'Checking new interface files...'}
              </p>
            )}
          </Card>
        )}

        {mode === 'recovery' && authState === 'signed_out' && (
          <Card
            collapsible={false}
            className="rounded-[12px] bg-[var(--ws-surface)] border border-[var(--ws-line)] shadow-none"
            data-testid="recovery-login-card"
          >
            <div className="space-y-1">
              <h1 className="text-[18px] font-semibold text-[var(--ws-ink)]">
                {lang === 'vi' ? 'Cần khôi phục cập nhật' : 'Recovery needed'}
              </h1>
              <p className="text-[14px] text-[var(--ws-muted)]">
                {lang === 'vi'
                  ? 'Đăng nhập bằng tài khoản chủ sở hữu để kiểm tra và hoàn tất khôi phục.'
                  : 'Sign in with an owner account to inspect and complete recovery.'}
              </p>
            </div>
            {loginError && (
              <div
                role="alert"
                className="rounded-[10px] bg-[var(--ws-danger-bg)] border border-[var(--ws-danger-border)] p-3 text-[13px] text-[var(--ws-danger)]"
              >
                {loginError}
              </div>
            )}
            <form onSubmit={handleLogin} className="space-y-4">
              <div>
                <label htmlFor="recovery-email" className="block text-[13px] font-medium mb-1 text-[var(--ws-ink)]">
                  Email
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
                <label htmlFor="recovery-password" className="block text-[13px] font-medium mb-1 text-[var(--ws-ink)]">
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
          <Card
            collapsible={false}
            className="p-6 space-y-3 rounded-[12px] bg-[var(--ws-surface)] border border-[var(--ws-line)] shadow-none"
            data-testid="recovery-no-permission"
          >
            <h1 className="text-[18px] font-semibold text-[var(--ws-ink)]">
              {lang === 'vi' ? 'Cần quyền chủ sở hữu' : 'Owner action required'}
            </h1>
            <p className="text-[14px] text-[var(--ws-muted)]">
              {lang === 'vi'
                ? 'Hệ thống đang cần khôi phục sau cập nhật. Vui lòng liên hệ chủ sở hữu hệ thống để xử lý.'
                : 'This system requires update recovery. An owner must sign in to continue.'}
            </p>
          </Card>
        )}

        {mode === 'recovery' && authState === 'connection_error' && (
          <Card
            collapsible={false}
            className="rounded-[12px] bg-[var(--ws-surface)] border border-[var(--ws-line)] shadow-none"
            data-testid="recovery-connection-error"
          >
            <h1 className="text-[18px] font-semibold text-[var(--ws-ink)]">
              {lang === 'vi' ? 'Không thể kết nối máy chủ' : 'Connection error'}
            </h1>
            <p className="text-[14px] text-[var(--ws-muted)]">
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
          <Card
            collapsible={false}
            className="p-6 text-[14px] text-[var(--ws-muted)] rounded-[12px] bg-[var(--ws-surface)] border border-[var(--ws-line)] shadow-none"
          >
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
            onAction={runSharedAction}
            onCheckAgain={handleCheckAgain}
          />
        )}
      </div>
    </div>
  );
}
