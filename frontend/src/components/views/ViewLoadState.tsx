import { failureKind } from '@/services/failureText'

function describe(error: unknown): string | null {
  if (error instanceof Error && error.message) return error.message
  return null
}

/** What happened, and that the history itself is safe. */
const EXPLANATION = {
  unanswered:
    'The server didn’t answer. Nothing has been deleted: your history is still there and will reappear once the connection is back.',
  answered: 'The server answered with an error. Nothing has been deleted: your history is still there.',
  refused:
    'The server is refusing requests for now, because too many were sent in a short time. Nothing has been deleted: wait a moment, then try again.',
} as const

interface ViewLoadErrorProps {
  /** What failed to load, as a noun phrase: "this graph's events". */
  what: string
  error: unknown
  onRetry: () => void
  isRetrying?: boolean
}

/**
 * A view's history could not be fetched. Says so plainly, and says that the
 * history itself is untouched: an empty-looking canvas after a failed request
 * otherwise reads as lost work, and invites re-ingesting or rebuilding it.
 */
export function ViewLoadError({ what, error, onRetry, isRetrying = false }: ViewLoadErrorProps) {
  const kind = failureKind(error)
  // The refusal is said whole above; its own message would only repeat it.
  const detail = kind === 'refused' ? null : describe(error)
  return (
    <div role="alert" className="mx-auto max-w-prose py-12 text-center">
      <h3 className="font-display text-xl font-semibold text-ink">Couldn’t load {what}</h3>
      <p className="mt-2 text-sm text-ink-secondary text-pretty">
        {EXPLANATION[kind]}
      </p>
      {detail && (
        <p className="mt-2 font-mono-code text-xs text-ink-muted break-words">{detail}</p>
      )}
      <button
        type="button"
        onClick={onRetry}
        disabled={isRetrying}
        className="mt-5 inline-flex items-center gap-2 rounded-md bg-baseline px-4 py-2 text-sm font-medium text-on-accent hover:bg-baseline/90 focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {isRetrying ? 'Trying again…' : 'Try again'}
      </button>
    </div>
  )
}

interface SlowLoadNoticeProps {
  onRetry: () => void
}

/** Shown under a loading placeholder once the load has run long. */
export function SlowLoadNotice({ onRetry }: SlowLoadNoticeProps) {
  return (
    <p role="status" className="mt-4 text-center text-sm text-ink-secondary">
      Still loading. The server is taking longer than usual.{' '}
      <button
        type="button"
        onClick={onRetry}
        className="font-medium text-baseline underline underline-offset-2 hover:no-underline"
      >
        Try again now
      </button>
    </p>
  )
}
