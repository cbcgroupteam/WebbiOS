import * as React from 'react';
import { cn } from '../lib/utils';
import { CheckCircle2, XCircle, Info, X } from 'lucide-react';

export type ToastType = 'success' | 'error' | 'info';

export interface ToastMessage {
  id: string;
  type: ToastType;
  message: string;
}

interface ToastContextType {
  toasts: ToastMessage[];
  showToast: (type: ToastType, message: string) => void;
  removeToast: (id: string) => void;
}

const ToastContext = React.createContext<ToastContextType | undefined>(undefined);

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [toasts, setToasts] = React.useState<ToastMessage[]>([]);

  const removeToast = React.useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const showToast = React.useCallback((type: ToastType, message: string) => {
    const id = Math.random().toString(36).slice(2, 11);
    setToasts((prev) => [...prev, { id, type, message }]);

    window.setTimeout(() => {
      removeToast(id);
    }, 4000);
  }, [removeToast]);

  return (
    <ToastContext.Provider value={{ toasts, showToast, removeToast }}>
      {children}
      <div
        role="status"
        aria-live="polite"
        className="fixed bottom-7 left-1/2 -translate-x-1/2 z-[200] flex flex-col items-center gap-2 pointer-events-none max-w-[min(420px,calc(100vw-32px))] px-2"
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={cn(
              "flex items-center gap-2.5 px-4 py-2 rounded-[10px] shadow-[var(--ws-shadow-menu)] pointer-events-auto text-[14px] text-white bg-[#1a1a1a] dark:bg-[#2c2c2c] dark:border dark:border-[var(--ws-line)]",
              toast.type === 'error' && "bg-[#b3261e] dark:bg-[#5c1914] dark:border-[#ff9d94]/30"
            )}
          >
            <span className="flex-none">
              {toast.type === 'success' && <CheckCircle2 className="w-4 h-4 text-[#7fd6a0]" />}
              {toast.type === 'error' && <XCircle className="w-4 h-4 text-white" />}
              {toast.type === 'info' && <Info className="w-4 h-4 text-[#83c5ff]" />}
            </span>
            <p className="flex-1 leading-snug">{toast.message}</p>
            <button
              type="button"
              onClick={() => removeToast(toast.id)}
              aria-label="Dismiss"
              className="flex-none opacity-70 hover:opacity-100 transition-opacity p-0.5"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast() {
  const context = React.useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return context;
}
