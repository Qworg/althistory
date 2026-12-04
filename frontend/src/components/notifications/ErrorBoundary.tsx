import { Component, ErrorInfo, ReactNode } from 'react'
import { recordBoundaryError } from '@/components/feedback/diagnostics'
import { ViewCrashNote } from './ViewCrashNote'
import { ChunkLoadError } from '@/utils/lazyChunk'
import { chunkRetry, retryChunkLoad } from '@/utils/chunkReload'

export interface ErrorBoundaryProps {
  children: ReactNode
  /**
   * Optional custom fallback. When omitted the boundary renders its built-in
   * recovery screen with a reload affordance.
   */
  fallback?: ReactNode
  /**
   * Overrides the reload action used by the default fallback. Defaults to a
   * full page reload; injectable so the recovery path can be exercised in tests
   * where jsdom does not allow `window.location.reload` to be replaced.
   */
  onReload?: () => void
  /**
   * What the boundary guards. `app` (the default) is the last resort around
   * the whole shell, and its fallback fills the screen. `view` guards one
   * view inside the shell: its fallback sits where the view was, so the
   * header, the graph switcher, the navigation and Feedback stay usable.
   */
  scope?: 'app' | 'view'
}

interface ErrorBoundaryState {
  hasError: boolean
  error: Error | null
}

/**
 * Catches render/lifecycle errors in the subtree below it so a single broken
 * view cannot blank the whole application. The layout puts a `view` boundary
 * around the routed view (keyed on the route and the graph, so moving to
 * either starts it afresh) and App keeps an `app` one around everything as
 * the last resort. The default fallback has a "Reload page" affordance and a
 * "Try again" reset that retries rendering without a full navigation (for a
 * view whose chunk failed to load, a reload: see utils/lazyChunk).
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error }
  }

  componentDidMount(): void {
    window.addEventListener('online', this.onConnectivity)
    window.addEventListener('offline', this.onConnectivity)
  }

  componentWillUnmount(): void {
    window.removeEventListener('online', this.onConnectivity)
    window.removeEventListener('offline', this.onConnectivity)
  }

  /** A chunk's failure says whether the app can be reloaded: re-read it when the connection changes. */
  private onConnectivity = (): void => {
    if (this.state.error instanceof ChunkLoadError) this.forceUpdate()
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    // Keep the original stack visible for debugging; React only forwards it here.
    console.error('ErrorBoundary caught an error:', error, errorInfo)
    recordBoundaryError(error)
  }

  private handleReload = (): void => {
    const { onReload } = this.props
    if (onReload) {
      onReload()
      return
    }
    if (typeof window !== 'undefined') {
      window.location.reload()
    }
  }

  private handleRetry = (): void => {
    // A view whose chunk failed to load needs a new page (utils/lazyChunk):
    // rendering again would fail again. When a reload cannot load the app
    // (offline, no service worker), the message says why not.
    if (this.state.error instanceof ChunkLoadError) {
      if (!retryChunkLoad()) this.forceUpdate()
      return
    }
    this.setState({ hasError: false, error: null })
  }

  render(): ReactNode {
    const { hasError, error } = this.state
    const { children, fallback, scope = 'app' } = this.props
    const isView = scope === 'view'

    if (!hasError) {
      return children
    }

    if (fallback !== undefined) {
      return fallback
    }

    return (
      <div
        role="alert"
        className={
          isView
            ? 'flex items-start justify-center px-4 py-12'
            : 'min-h-screen flex items-center justify-center bg-canvas px-4 py-12'
        }
      >
        <div className="max-w-md w-full bg-card border border-red-200 rounded-lg shadow-sm p-6">
          <div className="flex items-start gap-3">
            <svg
              className="w-6 h-6 flex-shrink-0 text-red-600"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
              />
            </svg>
            <div>
              {isView ? (
                <>
                  <h2 className="font-display text-xl font-semibold text-ink">This view could not be shown</h2>
                  <ViewCrashNote />
                </>
              ) : (
                <>
                  <h1 className="font-display text-xl font-semibold text-ink">Something went wrong</h1>
                  <p className="mt-1 text-sm text-ink-secondary">
                    An unexpected error stopped this part of the interface from rendering.
                  </p>
                </>
              )}
              {error instanceof ChunkLoadError && chunkRetry() === 'needs-connection' && (
                <p className="mt-1 text-sm text-ink-secondary">
                  You’re offline, and {isView ? 'this view' : 'this part of the app'} needs a connection the first
                  time it opens.
                </p>
              )}
              {error instanceof ChunkLoadError && chunkRetry() === 'when-online' && (
                <p className="mt-1 text-sm text-ink-secondary">
                  You’re offline, and {isView ? 'this view' : 'this part of the app'} could not be loaded from this
                  device either. Try again when you’re back online.
                </p>
              )}
              {error?.message && (
                <pre className="font-mono-code mt-3 overflow-x-auto rounded bg-subtle p-2 text-xs text-ink-secondary">
                  {error.message}
                </pre>
              )}
            </div>
          </div>

          <div className="mt-5 flex gap-3">
            <button
              type="button"
              onClick={this.handleReload}
              className="inline-flex items-center rounded-md bg-danger px-3 py-2 text-sm font-medium text-on-accent hover:bg-danger/90 focus:outline-none focus:ring-2 focus:ring-danger focus:ring-offset-2"
            >
              Reload page
            </button>
            <button
              type="button"
              onClick={this.handleRetry}
              className="inline-flex items-center rounded-md border border-line bg-card px-3 py-2 text-sm font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus:ring-2 focus:ring-danger focus:ring-offset-2"
            >
              Try again
            </button>
          </div>
        </div>
      </div>
    )
  }
}
