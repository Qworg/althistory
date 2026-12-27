import { useEffect, useRef } from 'react'
import { useLiveChangesStore } from '@/stores/liveChangesStore'
import { useSayGathered } from './useSayGathered'

/**
 * Says, for a few seconds, who changed what: "An agent (Claude) added 3 events
 * to “The Tide War”". The lines come from the live change feed
 * (`describeChanges`) and only for changes other writers made; your own edits
 * are not announced to you. A warning (a graph rebuilt without parts of itself)
 * stays until it is dismissed.
 *
 * Bottom centre: the notification center holds the bottom right, the sidebar's
 * footer the bottom left, and a notice up top covers the graph selector. On a
 * phone it sits above the bottom bar, the inspector's sheet and the other notices.
 * The newest is at the bottom; where they do not all fit, the older ones scroll.
 */
export function LiveChangeNotices() {
  const notices = useLiveChangesStore((state) => state.notices)
  const dismiss = useLiveChangesStore((state) => state.dismissNotice)

  useSayGathered(notices)

  const stack = useRef<HTMLDivElement>(null)
  const newest = notices[notices.length - 1]?.id
  useEffect(() => {
    if (stack.current) stack.current.scrollTop = stack.current.scrollHeight
  }, [newest])

  if (notices.length === 0) return null

  return (
    <div
      ref={stack}
      role="region"
      aria-label="Live changes"
      className="pointer-events-none fixed bottom-4 left-1/2 z-[var(--z-notices)] flex w-[min(28rem,calc(100vw-2rem))] -translate-x-1/2 flex-col gap-2 overflow-y-auto max-h-[calc(100dvh-2rem)] max-lg:max-h-[max(6rem,calc(100dvh-5rem-env(safe-area-inset-bottom,0px)-var(--inspector-sheet-h,0px)-var(--notices-h,0px)))] docked:left-4 docked:right-[18.5rem] docked:w-auto docked:translate-x-0 max-lg:bottom-[calc(4.5rem+env(safe-area-inset-bottom,0px)+var(--inspector-sheet-h,0px)+var(--notices-h,0px))]"
    >
      {notices.map((notice) => (
        <div
          key={notice.id}
          data-testid="live-change-notice"
          className="pointer-events-auto flex items-start gap-3 rounded-lg border border-line bg-card px-4 py-3 text-ink shadow-lg"
        >
          <span aria-hidden="true" className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${notice.warning ? 'bg-warning' : 'bg-success'}`} />
          <p className="min-w-0 flex-1 text-sm break-words">{notice.message}</p>
          <button
            type="button"
            onClick={() => dismiss(notice.id)}
            aria-label="Dismiss notice"
            className="flex-shrink-0 rounded p-1 text-ink-secondary hover:bg-subtle hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
          >
            <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>
      ))}
    </div>
  )
}
