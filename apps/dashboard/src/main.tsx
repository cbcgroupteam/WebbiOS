import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { initializeRuntimeConfig } from './api';

declare const __WEBBIOS_DASHBOARD_BUILD_LABEL__: string | undefined;

declare global {
  interface Window {
    __WEBBIOS_BOOT_OK__?: boolean;
    __WEBBIOS_MARK_BOOT_OK__?: () => void;
    __WEBBIOS_CLEAR_BOOT_OK__?: () => void;
    __WEBBIOS_SHOW_BOOT_ERROR__?: (opts?: { skipAutoReload?: boolean }) => void;
  }
}

const DASHBOARD_BUILD_LABEL =
  typeof __WEBBIOS_DASHBOARD_BUILD_LABEL__ === 'string' && __WEBBIOS_DASHBOARD_BUILD_LABEL__.trim()
    ? __WEBBIOS_DASHBOARD_BUILD_LABEL__.trim()
    : 'unknown';
try {
  document.documentElement.dataset.webbiosBuild = DASHBOARD_BUILD_LABEL;
} catch {
  // non-DOM test guard
}

const rootEl = document.getElementById('root')!;
const root = createRoot(rootEl);

function isVietnameseBrowser(): boolean {
  try {
    const stored =
      window.localStorage?.getItem('webbios_user_language') ||
      window.localStorage?.getItem('i18nextLng') ||
      '';
    if (stored) return stored.toLowerCase().startsWith('vi');
    const lang = (document.documentElement.lang || navigator.language || 'vi').toLowerCase();
    return lang.startsWith('vi');
  } catch {
    return true;
  }
}

function markBootSucceeded() {
  try {
    if (typeof window.__WEBBIOS_MARK_BOOT_OK__ === 'function') {
      window.__WEBBIOS_MARK_BOOT_OK__();
    } else {
      window.__WEBBIOS_BOOT_OK__ = true;
    }
  } catch {
    // ignore
  }
}

function renderAssetLoadFailureFallback() {
  if (typeof window.__WEBBIOS_SHOW_BOOT_ERROR__ === 'function') {
    window.__WEBBIOS_SHOW_BOOT_ERROR__();
    return;
  }
  const isVi = isVietnameseBrowser();
  const message = isVi
    ? 'Giao diện chưa tải xong. Hãy tải lại trang.'
    : 'The interface did not finish loading. Please reload the page.';
  const btnLabel = isVi ? 'Tải lại trang' : 'Reload page';

  root.render(
    <StrictMode>
      <div
        role="alert"
        data-testid="boot-guard-fallback"
        className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6 text-slate-900 dark:text-slate-100"
      >
        <div className="max-w-md w-full rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm p-6 text-center space-y-4">
          <p data-testid="boot-guard-message" className="text-[15px] font-medium">
            {message}
          </p>
          <button
            type="button"
            data-testid="boot-guard-reload-btn"
            onClick={() => window.location.reload()}
            className="px-4 py-2 rounded-md text-sm font-medium bg-primary text-white hover:opacity-95"
          >
            {btnLabel}
          </button>
        </div>
      </div>
    </StrictMode>
  );
}

function renderBootstrapError(code: string, message: string, recoveryRequired?: boolean) {
  // U1-6: Do NOT mark boot succeeded on the config error screen so Retry can still catch failed assets
  const isVi = isVietnameseBrowser();
  const title = isVi
    ? 'Không thể xác minh cấu hình phiên bản WebbiOS'
    : 'Unable to Verify WebbiOS Instance Configuration';
  const subtitle = isVi
    ? 'Quá trình khởi động đã dừng an toàn (fail-closed). Chưa có thông tin đăng nhập hay phiên làm việc nào được đọc hoặc gửi đi.'
    : 'Startup stopped safely (fail-closed). No credentials or session tokens were read or transmitted.';
  const recoveryHint = recoveryRequired
    ? isVi
      ? 'Phát hiện sai lệch giữa Dashboard và Core API (có thể đang ở trạng thái cập nhật dở dang hoặc chuyển tên miền). Vui lòng kiểm tra trạng thái triển khai trước khi thử lại.'
      : 'A mismatch was detected between the Dashboard and Core API (possible partial update or domain transition). Verify deployment alignment before retrying.'
    : isVi
      ? 'Kiểm tra tệp same-origin /webbios-config.json và kết nối HTTPS tới Core API.'
      : 'Verify the same-origin /webbios-config.json overlay and HTTPS connectivity to the Core API.';

  root.render(
    <StrictMode>
      <div
        role="alert"
        className="min-h-screen flex items-center justify-center bg-slate-50 dark:bg-slate-950 p-6 text-slate-900 dark:text-slate-100"
      >
        <div className="max-w-lg w-full rounded-xl border border-red-200 dark:border-red-900/60 bg-white dark:bg-slate-900 shadow-sm p-6 space-y-4">
          <h1 className="text-lg font-semibold text-red-700 dark:text-red-400">{title}</h1>
          <p className="text-sm text-slate-600 dark:text-slate-300">{subtitle}</p>
          <div className="rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/40 p-3 text-xs font-mono text-red-800 dark:text-red-300 break-words">
            <div>Code: {code}</div>
            <div className="mt-1">{message}</div>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400">{recoveryHint}</p>
          <button
            type="button"
            onClick={() => {
              window.__WEBBIOS_CLEAR_BOOT_OK__?.();
              void bootstrap(true);
            }}
            className="px-4 py-2 rounded-md text-sm font-medium bg-primary text-white hover:opacity-95 focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            {isVi ? 'Thử lại' : 'Retry'}
          </button>
        </div>
      </div>
    </StrictMode>
  );
}

async function bootstrap(forceReload = false) {
  try {
    const result = await initializeRuntimeConfig({ forceReload });
    if (!result.ok) {
      if (result.status === 'recovery') {
        const { default: RecoveryApp } = await import('./recovery/RecoveryApp');
        markBootSucceeded();
        root.render(
          <StrictMode>
            <RecoveryApp config={result.config} initialVersionState={result.versionState} />
          </StrictMode>
        );
        return;
      }
      renderBootstrapError(result.code, result.error, result.recoveryRequired);
      return;
    }

    // Import shared UI, i18n, and App strictly AFTER runtime config verification succeeds
    await import('./shared-ui');
    await import('./i18n');
    const { default: App } = await import('./App.tsx');

    markBootSucceeded();
    root.render(
      <StrictMode>
        <App />
      </StrictMode>
    );
  } catch {
    renderAssetLoadFailureFallback();
  }
}

void bootstrap();
