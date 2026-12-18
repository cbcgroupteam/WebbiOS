import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { ShieldCheck, CheckCircle2 } from 'lucide-react';
import { Button, Input } from '@webbios/ui';
import { useTranslation } from 'react-i18next';
import { getRuntimeConfig } from '../api';

export default function SetupOwnerPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();

  const [bootstrapToken, setBootstrapToken] = useState('');
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  useEffect(() => {
    // Read single-use bootstrap token strictly from URL fragment (#bootstrap=...) and scrub immediately
    const hash = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
    const params = new URLSearchParams(hash);
    const tok = (params.get('bootstrap') || '').trim();
    if (tok) {
      setBootstrapToken(tok);
      window.history.replaceState(null, '', window.location.pathname);
    }
  }, []);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError('');

    if (!bootstrapToken) {
      setError(
        t(
          'setupOwner.missingToken',
          'Missing single-use setup token. Re-open the setup link from your WebbiOS installation summary.'
        )
      );
      return;
    }
    if (password.length < 10) {
      setError(t('setupOwner.passwordMin', 'Password must be at least 10 characters.'));
      return;
    }
    if (password !== confirmPassword) {
      setError(t('setupOwner.passwordMismatch', 'Passwords do not match.'));
      return;
    }

    setBusy(true);
    try {
      const apiUrl = `${getRuntimeConfig().apiOrigin}/v1/public/bootstrap-owner`;
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bootstrapToken,
          email: email.trim(),
          password,
          firstName: firstName.trim() || 'Owner',
          lastName: lastName.trim(),
        }),
      });
      const json = (await res.json().catch(() => null)) as { success?: boolean; error?: string } | null;
      if (!res.ok || !json?.success) {
        setError(json?.error || t('setupOwner.failed', 'Could not create owner account.'));
        return;
      }
      setBootstrapToken('');
      setDone(true);
    } catch {
      setError(t('setupOwner.networkError', 'Unable to reach Core API right now. Please try again.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-950 px-4 py-10">
      <div className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900/90 p-7 shadow-2xl space-y-6">
        <div className="space-y-2 text-center">
          <div className="w-12 h-12 mx-auto rounded-xl bg-blue-500/10 border border-blue-500/20 flex items-center justify-center text-blue-400">
            {done ? <CheckCircle2 size={24} className="text-emerald-400" /> : <ShieldCheck size={24} />}
          </div>
          <h1 className="text-2xl font-bold text-white">
            {done
              ? t('setupOwner.successTitle', 'Owner account created')
              : t('setupOwner.title', 'Create Owner Account')}
          </h1>
          <p className="text-sm text-slate-400">
            {done
              ? t('setupOwner.successSubtitle', 'Your WebbiOS workspace is secured. Sign in with your new credentials.')
              : t('setupOwner.subtitle', 'Set up the first administrator account for this new WebbiOS workspace.')}
          </p>
        </div>

        {done ? (
          <Button type="button" className="w-full" onClick={() => navigate('/login', { replace: true })}>
            {t('setupOwner.continueLogin', 'Continue to Login')}
          </Button>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            {error && (
              <div role="alert" className="rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-300">
                {error}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label htmlFor="firstName" className="block text-xs font-medium text-slate-300 mb-1">
                  {t('setupOwner.firstName', 'First name')}
                </label>
                <Input
                  id="firstName"
                  type="text"
                  value={firstName}
                  onChange={(e) => setFirstName(e.target.value)}
                  required
                />
              </div>
              <div>
                <label htmlFor="lastName" className="block text-xs font-medium text-slate-300 mb-1">
                  {t('setupOwner.lastName', 'Last name')}
                </label>
                <Input
                  id="lastName"
                  type="text"
                  value={lastName}
                  onChange={(e) => setLastName(e.target.value)}
                />
              </div>
            </div>

            <div>
              <label htmlFor="ownerEmail" className="block text-xs font-medium text-slate-300 mb-1">
                {t('login.email', 'Email')}
              </label>
              <Input
                id="ownerEmail"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>

            <div>
              <label htmlFor="ownerPassword" className="block text-xs font-medium text-slate-300 mb-1">
                {t('login.password', 'Password')}
              </label>
              <Input
                id="ownerPassword"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                minLength={10}
                required
              />
            </div>

            <div>
              <label htmlFor="confirmPassword" className="block text-xs font-medium text-slate-300 mb-1">
                {t('setupOwner.confirmPassword', 'Confirm password')}
              </label>
              <Input
                id="confirmPassword"
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                minLength={10}
                required
              />
            </div>

            <Button type="submit" disabled={busy} className="w-full">
              {busy ? t('common.actions.saving', 'Saving...') : t('setupOwner.submit', 'Complete Owner Setup')}
            </Button>

            <p className="text-center text-xs text-slate-400">
              <Link to="/login" className="text-blue-400 hover:underline">
                {t('setupOwner.backToLogin', 'Already have an account? Sign in')}
              </Link>
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
