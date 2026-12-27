import { useGlobalStore } from '@/stores/globalStore'
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { SayOnce } from '@/components/a11y/AnnouncerRegions'
import { usePhoneLayout } from '@/hooks/useMediaQuery'
import { ErrorState } from '@/types'
import { CalendarHeldPrompt } from '@/offline/CalendarHeldPrompt'
import { NOT_IN_DEMO_TITLE } from '@/demo/flag'
import { DeletedGraphPrompt } from '@/offline/DeletedGraphPrompt'
import { HeldPrompt } from '@/offline/HeldPrompt'
import { UnscopedPrompt } from '@/offline/UnscopedPrompt'
import { OfflineIndicator } from '@/offline/OfflineIndicator'
import { RetryCountdown } from './RetryCountdown'
import { spokenRetryWait } from './retryWait'

type ErrorType = ErrorState['type']

interface NotificationStyle {
  label: string
  container: string
  icon: string
}

const STYLES: Record<ErrorType, NotificationStyle> = {
  network: {
    label: 'Network error',
    container: 'bg-red-50 border-red-200 text-red-800',
    icon: 'text-red-600',
  },
  server: {
    label: 'Server error',
    container: 'bg-red-50 border-red-200 text-red-800',
    icon: 'text-red-600',
  },
  validation: {
    label: 'Validation error',
    container: 'bg-amber-50 border-amber-200 text-amber-800',
    icon: 'text-amber-600',
  },
  request: {
    label: 'Request refused',
    container: 'bg-card border-line text-ink',
    icon: 'text-danger',
  },
  demo: {
    label: NOT_IN_DEMO_TITLE,
    container: 'bg-card border-line text-ink',
    icon: 'text-baseline',
  },
  visualization: {
    label: 'Visualization error',
    container: 'bg-purple-50 border-purple-200 text-purple-800',
    icon: 'text-purple-600',
  },
  general: {
    label: 'Error',
    container: 'bg-card border-line text-ink',
    icon: 'text-ink-secondary',
  },
  info: {
    label: 'Notice',
    container: 'bg-card border-line text-ink',
    icon: 'text-baseline',
  },
}

function errorIcon(className: string) {
  return (
    <svg
      className={`w-5 h-5 flex-shrink-0 ${className}`}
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
  )
}

const STACK_BUTTON =
  'pointer-events-auto rounded-md border border-line bg-card px-3 py-1.5 text-xs font-medium text-ink-secondary shadow-sm hover:bg-subtle hover:text-ink focus:outline-none focus:ring-2 focus:ring-selected'

/** Publishes the stack's height, so that the page below `lg` keeps room to scroll its last controls clear of it. */
function useNoticesHeight() {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const stack = ref.current
    if (!stack || typeof ResizeObserver === 'undefined') return
    const root = document.documentElement
    const observer = new ResizeObserver(() => root.style.setProperty('--notices-h', `${stack.offsetHeight}px`))
    observer.observe(stack)
    return () => {
      observer.disconnect()
      root.style.removeProperty('--notices-h')
    }
  }, [])
  return ref
}

/** How long a passing notice stays: time to read a sentence or two. */
export const PASSING_NOTICE_MS = 8000

/** Takes a passing notice away after a while, but not while it is pointed at or focused. */
function PassingTimer({ onDone, held }: { onDone: () => void; held: boolean }) {
  const done = useRef(onDone)
  done.current = onDone
  useEffect(() => {
    if (held) return
    const timer = setTimeout(() => done.current(), PASSING_NOTICE_MS)
    return () => clearTimeout(timer)
  }, [held])
  return null
}

/** Says a failure with its kind and, for a refusal, its wait: again only if it is refused again. */
function SayFailure({ error }: { error: ErrorState }) {
  const { message, retryAt } = error
  const refused = error.refusal !== undefined
  const wait = useMemo(() => (refused ? ` ${spokenRetryWait(retryAt)}` : ''), [refused, retryAt])
  return <SayOnce text={`${STYLES[error.type].label}: ${message}${wait}`} urgent />
}

/**
 * Non-blocking feedback surface. Renders the global store's `errors` (written
 * by `addError` from every API/validation failure handler) and any in-flight
 * `loadingOperations`, and lets the user dismiss individual entries or clear
 * them all.
 *
 * This is intentionally independent of the routing tree so a failure in a view
 * still surfaces a message. An open dialog covers it, so a failure raised while
 * one is open is shown inside the dialog as well (`DialogNotices`).
 */
export function NotificationCenter() {
  const errors = useGlobalStore((state) => state.errors)
  const loadingOperations = useGlobalStore((state) => state.loadingOperations)
  const removeError = useGlobalStore((state) => state.removeError)
  const clearErrors = useGlobalStore((state) => state.clearErrors)
  // The notice under the pointer or holding focus: its time does not run.
  const [heldId, setHeldId] = useState<string | null>(null)

  // A phone has room for one notice over the page: the newest failure, or else
  // the newest of all. The others wait behind a button that counts them, and
  // are still said when they come.
  const phone = usePhoneLayout()
  const [showAll, setShowAll] = useState(false)
  if (showAll && errors.length <= 1) setShowAll(false)
  const newest = [...errors].reverse()
  const first = newest.find((error) => error.type !== 'info') ?? newest[0]
  const folded = phone && !showAll
  const shown = folded ? errors.filter((error) => error === first || error.id === heldId) : errors

  const stackRef = useNoticesHeight()

  return (
    <div
      ref={stackRef}
      role="region"
      aria-label="Notifications"
      // Bottom right, not top right: up there a notice covered the header's
      // graph selector, often the very control it was about. On a phone it
      // sits above the bottom navigation bar, and above the inspector's sheet
      // where one is up: it covered the sheet's Edit button. Beside a docked
      // inspector it keeps to the canvas's side.
      className="pointer-events-none fixed bottom-4 right-4 z-[var(--z-notices)] flex w-full max-w-md flex-col gap-2 max-lg:inset-x-4 docked:right-[18.5rem] max-lg:bottom-[calc(4rem+env(safe-area-inset-bottom,0px)+var(--inspector-sheet-h,0px))] max-lg:w-auto max-h-[calc(100dvh-var(--app-header-h,7rem)-5rem)] max-lg:max-h-[max(6rem,calc(100dvh-var(--app-header-h,7rem)-5rem-env(safe-area-inset-bottom,0px)-var(--inspector-sheet-h,0px)))]"
    >
      {/* The notices scroll where there is little room (a phone with a sheet
          up); the buttons under them stay in view. */}
      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto">
      {/* Always on the page, so what appears in it is said. Not around the
          notices below, which are each said by themselves. */}
      <div aria-live="polite" className="flex flex-col gap-2">
        <UnscopedPrompt />
        <DeletedGraphPrompt />
        <HeldPrompt />
        <CalendarHeldPrompt />
      </div>
      <OfflineIndicator />

      {loadingOperations.size > 0 && (
        <div
          role="status"
          className="pointer-events-auto flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-800 shadow-lg"
        >
          <svg
            className="h-4 w-4 flex-shrink-0 animate-spin text-baseline"
            fill="none"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v4a4 4 0 00-4 4H4z" />
          </svg>
          <span>Working… {[...loadingOperations].join(', ')}</span>
        </div>
      )}

      {/* Folded or not, a notice is said when it comes, once, and passes in its
          time. Said here and not by what is drawn below, which comes and goes. */}
      {errors.map((error) => (
        <Fragment key={error.id}>
          {error.quiet ? null : error.type === 'info' ? <SayOnce text={error.message} /> : <SayFailure error={error} />}
          {error.passing && <PassingTimer held={heldId === error.id} onDone={() => removeError(error.id)} />}
        </Fragment>
      ))}

      {shown.map((error) => {
        const style = STYLES[error.type]
        return (
          <div
            key={error.id}
            data-testid={`notification-${error.type}`}
            onMouseEnter={() => setHeldId(error.id)}
            onMouseLeave={() => setHeldId(null)}
            onFocus={() => setHeldId(error.id)}
            onBlur={() => setHeldId(null)}
            className={`pointer-events-auto flex items-start gap-3 rounded-lg border px-4 py-3 max-lg:px-3 max-lg:py-2 shadow-lg ${style.container}`}
          >
            {errorIcon(style.icon)}
            <div className="min-w-0 flex-1">
              {/* A phone's notice is short: what kind it is, only of a failure. */}
              <p className={`text-sm font-semibold ${error.type === 'info' ? 'max-lg:sr-only' : ''}`}>{style.label}</p>
              <p className="mt-0.5 text-sm max-lg:text-xs break-words">{error.message}</p>
              {error.refusal !== undefined && (
                <RetryCountdown retryAt={error.retryAt} className="text-sm" />
              )}
            </div>
            <button
              type="button"
              onClick={() => removeError(error.id)}
              aria-label={`Dismiss ${style.label.toLowerCase()}`}
              className="flex-shrink-0 rounded p-1 hover:bg-current/10 focus:outline-none focus:ring-2 focus:ring-current"
            >
              <svg
                className="h-4 w-4"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
                aria-hidden="true"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        )
      })}

      </div>

      {errors.length > 1 && (
        <div className="flex shrink-0 justify-end gap-2">
          {phone && (
            <button type="button" onClick={() => setShowAll((all) => !all)} aria-expanded={showAll} className={STACK_BUTTON}>
              {showAll ? 'Show one' : `Show ${errors.length - shown.length} more`}
            </button>
          )}
          <button type="button" onClick={clearErrors} className={STACK_BUTTON}>
            Dismiss all
          </button>
        </div>
      )}
    </div>
  )
}
