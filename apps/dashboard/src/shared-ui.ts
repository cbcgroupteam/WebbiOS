import * as WebbiUI from '@webbios/ui';

// Ensure all WebbiOS UI components are retained in shared bundle for micro-frontends
if (typeof window !== 'undefined') {
  (window as any).__WEBBIOS_UI__ = WebbiUI;
}

export { WebbiUI };
