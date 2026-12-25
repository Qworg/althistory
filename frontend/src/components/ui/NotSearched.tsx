import { describeLoadFailure } from '@/services/failureText'
import type { Unanswered } from '@/hooks/useTimelineEvents'

export interface NotSearchedProps {
  why: NonNullable<Unanswered>
  /** Whether events were being searched or filtered; else they were only being loaded. */
  searched?: boolean
  /** None of the events loaded match. */
  noMatches?: boolean
  error?: unknown
  onRetry: () => void
  className?: string
}

/**
 * Said over events that are only those of a larger graph that are loaded,
 * when the server, which has the rest, did not answer. Offline there is
 * nothing to try: the request waits and goes out with the connection.
 */
export function NotSearched({ why, searched = true, noMatches = false, error, onRetry, className = '' }: NotSearchedProps) {
  const what = searched ? 'The whole graph could not be searched.' : 'The rest of this graph’s events could not be loaded.'
  const shown = !searched
    ? 'These are the first of them.'
    : noMatches
      ? 'None of the events loaded match.'
      : 'These are the matches among the events loaded.'
  return (
    <div
      role="status"
      data-testid="not-searched"
      className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-ink-secondary ${className}`}
    >
      <p className="min-w-0 break-words">
        <span className="font-medium text-ink">{what}</span> {shown}{' '}
        {why === 'offline'
          ? `You are offline: the rest ${searched ? 'is searched' : 'loads'} when you are back online.`
          : describeLoadFailure(error)}
      </p>
      {why === 'failed' && (
        <button
          type="button"
          onClick={onRetry}
          className="rounded-md border border-line bg-card px-2.5 py-1 text-xs font-medium text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
        >
          Try again
        </button>
      )}
    </div>
  )
}
