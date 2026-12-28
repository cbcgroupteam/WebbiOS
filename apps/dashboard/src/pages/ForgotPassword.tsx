import { UI_ICON_STROKE } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { ArrowLeft, KeyRound } from 'lucide-react';

export default function ForgotPassword() {
  const { t } = useTranslation();

  return (
    <div className="min-h-screen flex items-center justify-center px-4 bg-[var(--ws-bg)] text-[var(--ws-ink)]">
      <div className="w-full max-w-[420px] rounded-[16px] border border-[var(--ws-line)] bg-[var(--ws-surface)] p-6 sm:p-8 shadow-[var(--ws-shadow-menu)] space-y-5">
        <div className="flex items-center gap-3">
          <img src="/webbios-logo.svg" alt="WebbiOS" className="w-8 h-8" />
          <span className="text-[18px] font-semibold tracking-[-0.015em]">WebbiOS</span>
        </div>

        <div className="space-y-2">
          <div className="inline-flex items-center justify-center w-10 h-10 rounded-[10px] bg-[var(--ws-fill)] text-[var(--ws-ink)]">
            <KeyRound className="w-5 h-5" strokeWidth={UI_ICON_STROKE} />
          </div>
          <h1 className="text-[20px] font-semibold tracking-[-0.015em]">
            {t('auth.forgotPassword.title', 'Password reset')}
          </h1>
          <p className="text-[14px] text-[var(--ws-muted)] leading-relaxed">
            {t(
              'auth.forgotPassword.contactAdmin',
              'Ask an administrator to reset your password. Self-service email reset is not available on this instance.'
            )}
          </p>
        </div>

        <Link
          to="/login"
          className="inline-flex items-center justify-center gap-2 w-full min-h-[38px] ws-touch-target px-4 py-2 rounded-[8px] bg-[var(--ws-brand)] text-[var(--ws-on-primary)] text-[14px] font-medium hover:brightness-95 transition-all"
        >
          <ArrowLeft className="w-4 h-4" strokeWidth={UI_ICON_STROKE} />
          <span>{t('auth.forgotPassword.backToLogin', 'Back to sign in')}</span>
        </Link>
      </div>
    </div>
  );
}
