import React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';

interface RemoteErrorBoundaryProps {
  appSlug: string;
  resetKey?: string;
  children: React.ReactNode;
}

interface RemoteErrorBoundaryState {
  hasError: boolean;
  errorMessage: string | null;
}

/**
 * Host React Error Boundary isolating render/lifecycle crashes from remote App views
 * so a failing App UI cannot bring down the Dashboard shell.
 *
 * Security notice: An Error Boundary provides UI crash containment ONLY — it is NOT
 * a JavaScript or DOM security sandbox.
 */
export class RemoteErrorBoundary extends React.Component<
  RemoteErrorBoundaryProps,
  RemoteErrorBoundaryState
> {
  constructor(props: RemoteErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: null };
  }

  static getDerivedStateFromError(error: unknown): RemoteErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error instanceof Error ? error.message : 'Unexpected remote application error',
    };
  }

  componentDidUpdate(prevProps: RemoteErrorBoundaryProps) {
    if (
      this.state.hasError &&
      (prevProps.resetKey !== this.props.resetKey || prevProps.appSlug !== this.props.appSlug)
    ) {
      this.setState({ hasError: false, errorMessage: null });
    }
  }

  componentDidCatch(error: unknown) {
    console.error(`[RemoteErrorBoundary:${this.props.appSlug}] Isolated render failure:`, error);
  }

  handleReset = () => {
    this.setState({ hasError: false, errorMessage: null });
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="p-6 max-w-xl mx-auto mt-8" role="alert">
          <div className="border border-red-200 dark:border-red-900/50 rounded-xl bg-red-50 dark:bg-red-950/30 overflow-hidden">
            <div className="px-5 py-4 border-b border-red-200 dark:border-red-900/50 bg-red-100/50 dark:bg-red-900/20 flex items-center gap-3">
              <AlertTriangle size={20} className="text-red-600 dark:text-red-400 flex-shrink-0" />
              <h3 className="text-base font-semibold text-red-800 dark:text-red-300">
                Application Error Isolated ({this.props.appSlug})
              </h3>
            </div>
            <div className="p-5 space-y-4">
              <p className="text-sm text-red-700 dark:text-red-300 leading-relaxed">
                {this.state.errorMessage || 'The remote application encountered an unhandled error.'}
              </p>
              <button
                type="button"
                onClick={this.handleReset}
                className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-red-600 text-white hover:bg-red-700 transition-colors"
              >
                <RefreshCw size={14} />
                Retry
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}

export default RemoteErrorBoundary;
