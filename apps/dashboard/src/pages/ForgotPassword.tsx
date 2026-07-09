import { Button } from '@webbios/ui';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Shield, Zap } from 'lucide-react';

export default function ForgotPassword() {
  const { t } = useTranslation();
  const [email, setEmail] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const error = '';

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (email) {
      setIsLoading(true);
      // TODO: Connect to real API when ready
      setTimeout(() => {
        setIsLoading(false);
        setSubmitted(true);
      }, 1500);
    }
  };

  return (
    <div className="min-h-screen flex w-full bg-slate-950">
      {/* Left Panel - Form */}
      <div className="w-full lg:w-1/2 flex flex-col justify-center px-8 sm:px-16 xl:px-24 bg-slate-950 relative z-10 shadow-2xl shadow-black/50 overflow-y-auto">
        <div className="mx-auto w-full max-w-md">
          <div className="text-center lg:text-left mb-8">
            <div className="flex items-center justify-center lg:justify-start mb-8 space-x-3">
              <img src="/webbios-logo.svg" alt="WebbiOS Logo" className="w-10 h-10" />
              <span className="text-2xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-[#56C0F8] to-purple-500 tracking-tight">WebbiOS</span>
            </div>
            <h2 className="text-3xl font-bold tracking-tight text-white">
              {t('auth.forgotPassword.title', 'Khôi phục mật khẩu')}
            </h2>
            <p className="text-sm text-slate-400 mt-2">
              {t('auth.forgotPassword.subtitle', 'Nhập email của bạn để nhận liên kết khôi phục')}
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

          {submitted ? (
            <div className="space-y-6">
              <div className="p-6 bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 rounded-xl text-center">
                <div className="w-12 h-12 bg-emerald-500/20 text-emerald-500 rounded-full flex items-center justify-center mx-auto mb-4">
                  <svg className="h-8 w-8 text-emerald-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                </div>
                <h3 className="text-lg font-semibold text-white mb-2">Đã gửi email khôi phục</h3>
                <p className="text-sm text-slate-400">
                  Chúng tôi đã gửi hướng dẫn khôi phục mật khẩu đến <br/>
                  <span className="font-medium text-white">{email}</span>
                </p>
              </div>
              
              <Link 
                to="/login"
                className="block w-full py-3.5 text-center text-base font-semibold rounded-xl bg-slate-800 hover:bg-slate-700 text-white transition-colors border border-slate-700"
              >
                Quay lại trang Đăng nhập
              </Link>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="space-y-5">
              <div>
                <label className="block text-sm font-medium text-slate-300 mb-1.5" htmlFor="email">
                  {t('auth.email', 'Email')}
                </label>
                <input
                  id="email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full px-4 py-3 bg-slate-900 border border-slate-700 rounded-xl text-white placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-500/40 focus:border-blue-500 transition-colors"
                  placeholder="admin@example.com"
                  required
                />
              </div>

              <div className="pt-2">
                <Button
                  type="submit"
                  disabled={isLoading}
                  className="w-full py-3.5 text-base font-semibold rounded-xl bg-blue-600 hover:bg-blue-500 text-white transition-all shadow-lg shadow-blue-500/30"
                >
                  {isLoading ? (
                    <span className="flex items-center justify-center">
                      <svg className="animate-spin -ml-1 mr-3 h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                      </svg>
                      Đang gửi...
                    </span>
                  ) : t('auth.forgotPassword.submit', 'Gửi liên kết khôi phục')}
                </Button>
              </div>

              <div className="text-center mt-6">
                <Link to="/login" className="text-sm font-medium text-blue-500 hover:text-blue-400 transition-colors">
                  &larr; Quay lại trang đăng nhập
                </Link>
              </div>
            </form>
          )}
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
              An toàn &<br />
              <span className="text-transparent bg-clip-text bg-gradient-to-r from-blue-400 to-purple-400">Bảo mật tuyệt đối</span>
            </h1>
            <p className="text-slate-400 text-sm xl:text-base mt-4">
              Tài khoản của bạn được bảo vệ bởi các lớp bảo mật tiên tiến nhất. Khôi phục mật khẩu dễ dàng và an toàn.
            </p>
          </div>

          <div className="space-y-3 xl:space-y-4">
            <div className="bg-slate-800/50 backdrop-blur-sm border border-slate-700/50 rounded-2xl p-4 xl:p-5 flex items-start transition-transform hover:-translate-y-1 hover:bg-slate-800/80 duration-300">
              <div className="bg-blue-500/20 text-blue-400 rounded-full p-2.5 mr-3 xl:mr-4 shrink-0">
                <Shield className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-white font-semibold text-base xl:text-lg mb-1">Mã hóa đa lớp</h3>
                <p className="text-slate-400 text-xs xl:text-sm leading-relaxed">
                  Mật khẩu và thông tin định danh của bạn luôn được mã hóa một chiều an toàn trước khi lưu trữ.
                </p>
              </div>
            </div>
            
            <div className="bg-slate-800/50 backdrop-blur-sm border border-slate-700/50 rounded-2xl p-4 xl:p-5 flex items-start transition-transform hover:-translate-y-1 hover:bg-slate-800/80 duration-300">
              <div className="bg-purple-500/20 text-purple-400 rounded-full p-2.5 mr-3 xl:mr-4 shrink-0">
                <Zap className="w-6 h-6" />
              </div>
              <div>
                <h3 className="text-white font-semibold text-base xl:text-lg mb-1">Nhanh chóng & Tức thời</h3>
                <p className="text-slate-400 text-xs xl:text-sm leading-relaxed">
                  Hệ thống gửi email qua nền tảng Edge toàn cầu giúp bạn nhận được thông tin khôi phục ngay lập tức.
                </p>
              </div>
            </div>
          </div>

          <div className="mt-6 xl:mt-8 flex items-center justify-between text-slate-500 text-xs xl:text-sm">
            <p>&copy; 2026 WebbiOS. All rights reserved.</p>
          </div>
        </div>
      </div>
    </div>
  );
}
