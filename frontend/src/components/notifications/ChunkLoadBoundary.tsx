import { Component, type ReactNode } from 'react'
import { ChunkLoadError } from '@/utils/lazyChunk'
import { chunkRetry, retryChunkLoad } from '@/utils/chunkReload'

export interface ChunkLoadBoundaryProps {
  children: ReactNode
  /** What failed to load, as the message names it: "the import wizard". */
  what: string
  /**
   * Where the message goes. `inline` sits in the panel that was opened;
   * `floating` stands in for a dialog, at the foot of the screen.
   */
  placement?: 'inline' | 'floating'
  /** Closes the dialog that could not load (a floating message offers it). */
  onClose?: () => void
  /** For a dialog that stays mounted while closed: closed, the message is hidden. Default true. */
  open?: boolean
}

interface ChunkLoadBoundaryState {
  error: unknown
}

/**
 * Around a code-split dialog or panel (#103): when its chunk cannot be
 * fetched, says so where it was opened, instead of letting the failure take
 * down the header or the whole app. Try again reloads the page, the one way
 * to load a chunk the browser has seen fail (utils/lazyChunk): online, or
 * offline when the service worker can answer the reload with its cached
 * build. Offline without one, it says this part needs a connection the first
 * time; offline once a reload has landed on the same failure, it says to try
 * again when back online (utils/chunkReload). Any other error goes on to the
 * boundary above.
 */
export class ChunkLoadBoundary extends Component<ChunkLoadBoundaryProps, ChunkLoadBoundaryState> {
  state: ChunkLoadBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): ChunkLoadBoundaryState {
    return { error }
  }

  componentDidMount(): void {
    window.addEventListener('online', this.onConnectivity)
    window.addEventListener('offline', this.onConnectivity)
  }

  componentWillUnmount(): void {
    window.removeEventListener('online', this.onConnectivity)
    window.removeEventListener('offline', this.onConnectivity)
  }

  /** The message says whether the browser is offline: re-read it when that changes. */
  private onConnectivity = (): void => {
    if (this.state.error !== null) this.forceUpdate()
  }

  private retry = (): void => {
    // Offline nothing is reloaded, and the message already says why.
    if (!retryChunkLoad()) this.forceUpdate()
  }

  render(): ReactNode {
    const { children, what, placement = 'inline', onClose, open = true } = this.props
    const { error } = this.state
    if (error === null) return children
    // A failure that is not a chunk's is not this boundary's to explain.
    if (!(error instanceof ChunkLoadError)) throw error
    if (!open) return null

    const retry = chunkRetry()
    const floating = placement === 'floating'
    const button =
      'rounded-md border border-line bg-card px-3 py-1.5 text-sm font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected'
    return (
      <div
        role="alert"
        className={
          floating
            ? 'fixed inset-x-4 bottom-4 z-50 mx-auto max-w-sm rounded-lg border border-line bg-card p-4 shadow-lg'
            : 'px-4 py-6 text-center'
        }
      >
        <p className="text-sm text-ink">Couldn’t load {what}.</p>
        <p className="mt-1 text-xs text-ink-muted">
          {retry === 'needs-connection'
            ? 'You’re offline, and this part of the app needs a connection the first time it opens.'
            : retry === 'when-online'
              ? 'You’re offline, and it could not be loaded from this device either. Try again when you’re back online.'
              : 'Try again reloads the page.'}
        </p>
        <div className={`mt-3 flex gap-2 ${floating ? '' : 'justify-center'}`}>
          <button type="button" className={button} onClick={this.retry}>
            Try again
          </button>
          {floating && onClose && (
            <button type="button" className={button} onClick={onClose}>
              Close
            </button>
          )}
        </div>
      </div>
    )
  }
}
