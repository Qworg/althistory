import { describeLoadFailure } from '@/services/failureText'

export interface LoadFailedProps {
  /** What failed to load, as a noun phrase: "the version history". */
  what: string
  error?: unknown
  onRetry: () => void
  isRetrying?: boolean
  className?: string
}

/**
 * Stands where a list or a count would, when it could not be loaded: an empty
 * list there would say there is nothing. A whole view uses `ViewLoadError`.
 */
export function LoadFailed({ what, error, onRetry, isRetrying = false, className = '' }: LoadFailedProps) {
  return (
    <div role="alert" className={`rounded-md border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-ink ${className}`}>
      <p className="break-words">
        <span className="font-medium">Couldn’t load {what}.</span> {describeLoadFailure(error)}
      </p>
      <button
        type="button"
        onClick={onRetry}
        disabled={isRetrying}
        className="mt-1.5 rounded-md border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected disabled:cursor-not-allowed disabled:opacity-60"
      >
        {isRetrying ? 'Trying again…' : 'Try again'}
      </button>
    </div>
  )
}
