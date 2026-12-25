import { useEffect, useRef, useState } from 'react'
import { useGlobalStore } from '@/stores/globalStore'
import { RetryCountdown } from '@/components/notifications/RetryCountdown'
import type { ErrorState } from '@/types'

const NONE: ErrorState[] = []

/** How long a notice must have been on screen here to count as read when the dialog closes. */
const READ_AFTER_MS = 2000

/**
 * The notices raised while a dialog is open, inside it. The notification stack
 * lies beneath the dialog's backdrop, and nothing in it can be reached while
 * the dialog holds the keyboard, so a refused save looked like nothing had
 * happened, and the notices then piled up once the dialog was gone.
 *
 * Drawn under the dialog's title, over none of its controls. What was raised
 * before the dialog opened is not its business. A notice read here goes when
 * the dialog closes; one raised as it closes stays in the stack. The stack's
 * live region announces them, so this repeats nothing to assistive technology.
 */
export function DialogNotices({ className = '' }: { className?: string }) {
  const stored = useGlobalStore((state) => state.errors)
  const removeError = useGlobalStore((state) => state.removeError)
  const errors = Array.isArray(stored) ? stored : NONE
  const [before] = useState(() => new Map(errors.map((error) => [error.id, error.retryAt])))
  // A refusal repeated while the dialog is open updates its first notice.
  const shown = errors.filter((error) => !before.has(error.id) || before.get(error.id) !== error.retryAt)

  const shownSince = useRef(new Map<string, number>())
  const remove = useRef(removeError)
  useEffect(() => {
    remove.current = removeError
    for (const { id } of shown) if (!shownSince.current.has(id)) shownSince.current.set(id, Date.now())
  })
  useEffect(() => {
    const since = shownSince.current
    return () => {
      for (const [id, at] of since) if (Date.now() - at >= READ_AFTER_MS) remove.current?.(id)
    }
  }, [])

  if (shown.length === 0) return null
  return (
    <ul data-testid="dialog-notices" aria-label="Notices" className={`max-h-40 space-y-2 overflow-y-auto ${className}`}>
      {shown.map((error) => (
        <li
          key={error.id}
          className={`flex items-start gap-3 rounded-md border px-3 py-2 text-sm text-ink ${
            error.type === 'info' || error.type === 'demo' ? 'border-line bg-subtle' : 'border-danger/40 bg-danger/10'
          }`}
        >
          <div className="min-w-0 flex-1 break-words">
            <p>{error.message}</p>
            {error.refusal !== undefined && <RetryCountdown retryAt={error.retryAt} />}
          </div>
          <button
            type="button"
            onClick={() => removeError(error.id)}
            aria-label="Dismiss this notice"
            className="-mr-1 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </li>
      ))}
    </ul>
  )
}
