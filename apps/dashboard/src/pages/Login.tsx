import { useState } from 'react';
import { useNavigate, Link, useLocation } from 'react-router-dom';
import { useAuth } from '../App';
import { Button, Input, Checkbox } from '@webbios/ui';
import { webbios } from '../api';
import { sanitizeInternalRedirectPath } from '../utils/security';
import { Shield, Zap, Layers } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export default function Login() {
  const navigate = useNavigate();
  const location = useLocation();
  const { login } = useAuth();
  const { t } = useTranslation();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(true);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email || !password) return;

    setError('');
    setIsLoading(true);

    try {
      const data = await webbios.auth.login(email, password);
      // Wait for verified /auth/me user + permission hydration BEFORE navigating (fixes F-FIN-01 race)
      const hydrated = await login(data.accessToken, data.refreshToken, rememberMe);
      if (!hydrated) {
        setError(
          t(
            'login.sessionLoadFailed',
            'Signed in, but failed to load verified user session details. Please try again.'
          )
        );
        return;
      }

      const rawFrom = location.state?.from?.pathname
        ? `${location.state.from.pathname}${location.state.from.search || ''}`
        : '/';
      const safeFrom = sanitizeInternalRedirectPath(rawFrom, '/');
      navigate(safeFrom, { replace: true });
    } catch (err: any) {
      setError(err.message || t('login.failed', 'Login failed. Please check your credentials and try again.'));
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex w-full bg-slate-950">
      {/* Left Panel - Login Form */}
      <div className="w-full lg:w-1/2 flex flex-col justify-center px-8 sm:px-16 xl:px-24 bg-slate-950 relative z-10 shadow-2xl shadow-black/50 min-h-screen overflow-y-auto">
        <div className="mx-auto w-full max-w-sm">
          <div className="text-center lg:text-left mb-8">
            <div className="flex items-center justify-center lg:justify-start mb-8 space-x-3">
              <img src="/webbios-logo.svg" alt="WebbiOS Logo" className="w-10 h-10" />
              <span className="text-2xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-[#56C0F8] to-purple-500 tracking-tight">WebbiOS</span>
            </div>
            <h2 className="text-3xl font-bold tracking-tight text-white">
              {t('login.welcomeBack', 'Welcome back')}
            </h2>
            <p className="text-sm text-slate-400 mt-2">
              {t('login.subtitle', 'Next-Gen Business Growth Platform')}
            </p>
          </div>

          {error && (
            <div className="mb-6 p-4 bg-red-500/10 border border-red-500/20 text-red-400 text-sm rounded-xl flex items-center">
              <svg className="w-5 h-5 mr-3 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
              <span>{error}</span>
            </div>
          )}

          <form onSubmit={handleLogin} className="space-y-5">
            <div>
              <label className="block text-sm font-medium text-slate-300 mb-1.5" htmlFor="email">
                {t('login.email', 'Email')}
              </label>
              <Input
                id="email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full h-12 px-4 rounded-xl text-base"
                required
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-300 mb-1.5" htmlFor="password">
                {t('login.password', 'Password')}
              </label>
              <Input
                id="password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full h-12 px-4 rounded-xl text-base"
                required
              />
            </div>

            <div className="flex items-center justify-between mt-6 mb-6">
              <div className="flex items-center">
                <Checkbox
                  id="remember-me"
                  name="remember-me"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  className="rounded border-slate-700 bg-slate-900 text-blue-600"
                />
                <label htmlFor="remember-me" className="ml-2 block text-sm text-slate-400">
                  {t('login.rememberMe', 'Remember me')}
                </label>
              </div>

              <div className="text-sm">
                <Link to="/forgot-password" className="font-medium text-blue-500 hover:text-blue-400 transition-colors">
                  {t('login.forgotPassword', 'Forgot password?')}
                </Link>
              </div>
            </div>

            <Button
              type="submit"
              disabled={isLoading}
              className="w-full h-12 text-base font-semibold rounded-xl bg-blue-600 hover:bg-blue-500 text-white transition-all shadow-lg shadow-blue-500/30"
            >
              {isLoading ? (
                <span className="flex items-center justify-center">
                  <svg className="animate-spin -ml-1 mr-3 h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                    <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                    <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                  </svg>
                  {t('login.processing', 'Processing...')}
                </span>
              ) : t('login.signIn', 'Sign In')}
            </Button>
          </form>
        </div>
      </div>

      {/* Right Panel - Branding/Info (Hidden on small screens) */}
      <div className="hidden lg:block lg:w-1/2 bg-slate-900 relative overflow-hidden">
        {/* Background Decorative Elements */}
        <div className="absolute top-0 left-0 w-full h-full bg-[radial-gradient(ellipse_at_top_right,_var(--tw-gradient-stops))] from-slate-800 via-slate-900 to-slate-950"></div>
        <div className="absolute top-[-10%] right-[-5%] w-[60%] h-[60%] rounded-full bg-blue-600/10 blur-[120px]"></div>
        <div className="absolute bottom-[-10%] left-[-10%] w-[50%] h-[50%] rounded-full bg-purple-600/10 blur-[100px]"></div>

        <div className="relative z-10 flex flex-col justify-center p-8 xl:p-12 w-full max-w-2xl mx-auto h-full overflow-y-auto no-scrollbar">
          <div className="mb-6 xl:mb-8">
            <h1 className="text-3xl xl:text-4xl font-bold text-white mb-2 xl:mb-3 leading-tight">
              {t('login.heroTitle1', 'Experience')}<br />
              <span className="text-transparent bg-clip-text bg-gradient-to-r from-blue-400 to-purple-400">{t('login.heroTitle2', 'a premium ecosystem')}</span>
            </h1>
            <p className="text-slate-400 text-sm xl:text-base mt-4">
              {t('login.heroSubtitle', 'WebbiOS combines the power of Cloudflare and modern design to deliver a comprehensive enterprise management solution.')}
            </p>
          </div>

          <div className="space-y-3 xl:space-y-4">
            <div className="bg-slate-800/50 backdrop-blur-sm border border-slate-700/50 rounded-2xl p-4 xl:p-5 flex items-start transition-transform hover:-translate-y-1 hover:bg-slate-800/80 duration-300">
              <div className="bg-blue-500/20 text-blue-400 rounded-full p-2.5 mr-3 xl:mr-4 shrink-0">
                <Shield className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-white font-semibold text-base xl:text-lg mb-1">{t('login.feature1.title', 'Secure Identity')}</h3>
                <p className="text-slate-400 text-xs xl:text-sm leading-relaxed">
                  {t('login.feature1.desc', 'WebbiOS is a centralized management system for enterprise customers, ensuring data is always fully encrypted and maximally secure.')}
                </p>
              </div>
            </div>

            <div className="bg-slate-800/50 backdrop-blur-sm border border-slate-700/50 rounded-2xl p-4 xl:p-5 flex items-start transition-transform hover:-translate-y-1 hover:bg-slate-800/80 duration-300">
              <div className="bg-purple-500/20 text-purple-400 rounded-full p-2.5 mr-3 xl:mr-4 shrink-0">
                <Zap className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-white font-semibold text-base xl:text-lg mb-1">{t('login.feature2.title', 'Unmatched Speed')}</h3>
                <p className="text-slate-400 text-xs xl:text-sm leading-relaxed">
                  {t('login.feature2.desc', 'Deployed entirely on Cloudflare\'s global Edge infrastructure, delivering a seamless experience with zero latency anywhere.')}
                </p>
              </div>
            </div>

            <div className="bg-slate-800/50 backdrop-blur-sm border border-slate-700/50 rounded-2xl p-4 xl:p-5 flex items-start transition-transform hover:-translate-y-1 hover:bg-slate-800/80 duration-300">
              <div className="bg-amber-500/20 text-amber-400 rounded-full p-2.5 mr-3 xl:mr-4 shrink-0">
                <Layers className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-white font-semibold text-base xl:text-lg mb-1">{t('login.feature3.title', 'Extensible Ecosystem')}</h3>
                <p className="text-slate-400 text-xs xl:text-sm leading-relaxed">
                  {t('login.feature3.desc', 'Easily install additional apps from the WebbiOS app marketplace to extend your enterprise management capabilities.')}
                </p>
              </div>
            </div>
          </div>

          <div className="mt-6 xl:mt-8 flex items-center justify-between text-slate-500 text-xs xl:text-sm">
            <a href="#" className="hover:text-slate-300 font-medium transition-colors">{t('login.explore', 'Explore the ecosystem')} &rarr;</a>
            <p>&copy; {new Date().getFullYear()} WebbiOS. All rights reserved.</p>
          </div>
        </div>
      </div>
    </div>
  );
}
