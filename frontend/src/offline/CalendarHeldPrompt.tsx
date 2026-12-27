import { useEffect, useRef, useState } from 'react'
import { storedCalendarSet } from '@althistory/calendar'
import { apiClient } from '@/services/api'
import { describeWriteFailure } from '@/services/failureText'
import { useQuery } from '@tanstack/react-query'
import { graphKeys } from '@/hooks/graphKeys'
import { lostFocusFrom } from '@/components/a11y/lostFocus'
import { useGlobalStore } from '@/stores/globalStore'
import { askAgainForDates, discardHeldDates, settleHeldDates, whyNotAsWritten } from './offlineSync'
import { getHttpStatus } from './mutationReplay'
import { countOfChanges } from './queuedChange'

/**
 * Saved changes that give dates in a calendar their graph no longer has. Sent
 * as they are they could land on other dates without a word, so they wait here
 * for the person to say what they keep. One graph at a time; it renders inside
 * the notification stack, as {@link UnscopedPrompt} does.
 */
export function CalendarHeldPrompt() {
  const dated = useGlobalStore((state) => state.datedMutations)
  const first = dated[0]
  return first ? <PromptBody key={first.graphId} {...first} /> : null
}

// As in UnscopedPrompt: the prompt goes with its decision, so focus goes to the page.
const leave = () => document.getElementById('main-view')?.focus({ preventScroll: true })

function PromptBody({ graphId, count, dated }: { graphId: string; count: number; dated: number }) {
  // Read again now: as last read, the graph may still have the old calendar,
  // and a prompt that then says something else is read out twice.
  const { data: graph, error: unread, isFetching, isFetchedAfterMount, fetchStatus } = useQuery({
    queryKey: graphKeys.detail(graphId),
    queryFn: () => apiClient.graphs.getById(graphId),
    refetchOnMount: 'always',
  })
  const known = isFetchedAfterMount || fetchStatus === 'paused'
  const prompt = useRef<HTMLDivElement>(null)
  // Deleted since: what its changes wait for is its restore (`DeletedGraphPrompt`).
  const gone = !isFetching && getHttpStatus(unread) === 404
  useEffect(() => {
    if (!gone) return
    if (prompt.current?.contains(document.activeElement)) leave()
    askAgainForDates(graphId)
  }, [gone, graphId])
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const one = count === 1
  const now = graph ? storedCalendarSet(graph.calendar) : undefined
  // Where the dates cannot be kept as written, the choice is not offered, and why is said.
  const lost = now === undefined ? null : whyNotAsWritten(graphId, now)

  // "As written" can go while it has the focus: the other choice takes it.
  const momentsButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (lost && lostFocusFrom('[data-testid="calendar-held-prompt"]')) momentsButton.current?.focus()
  }, [lost])

  // Asking about the discard, and going back, each take the button pressed away.
  const cancelButton = useRef<HTMLButtonElement>(null)
  const discardButton = useRef<HTMLButtonElement>(null)
  const asked = useRef(false)
  useEffect(() => {
    if (confirming) cancelButton.current?.focus()
    else if (asked.current) discardButton.current?.focus()
    asked.current = confirming
  }, [confirming])

  const button =
    'rounded-md px-3 py-1.5 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-selected focus-visible:ring-offset-2 disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50'
  const primary = `${button} bg-ink text-canvas hover:opacity-90`
  const quiet = `${button} border border-line text-ink hover:bg-subtle`
  const keep = async (what: 'written' | 'moments') => {
    if (busy) return
    setBusy(true)
    setProblem(null)
    try {
      // The calendar as it is now, not as this tab last read it.
      const { calendar } = await apiClient.graphs.getById(graphId)
      const reason = settleHeldDates(graphId, storedCalendarSet(calendar), what)
      if (reason) setProblem(`The dates can’t be kept as they were written: ${reason}. Nothing was sent.`)
      else leave()
    } catch (error) {
      if (getHttpStatus(error) === 404) {
        askAgainForDates(graphId)
        leave()
        return
      }
      setProblem(`Nothing was sent. ${describeWriteFailure(error)}`.trim())
    } finally {
      setBusy(false)
    }
  }

  if (!known) return null

  return (
    <div
      ref={prompt}
      role="group"
      aria-label="Changes dated in an old calendar"
      data-testid="calendar-held-prompt"
      className="pointer-events-auto rounded-lg border border-line bg-card px-4 py-3 text-sm text-ink shadow-lg"
    >
      <p className="[overflow-wrap:anywhere]">
        {countOfChanges(count)} saved on this device {one ? 'was' : 'were'} not sent. {graph ? `“${graph.name}”` : 'The graph'}{' '}
        {now === null ? 'no longer has the calendar it had' : 'has been given a new calendar since'}, so {one ? 'its date' : 'their dates'}{' '}
        would read differently.{' '}
        {lost ? `The dates can’t be kept as they were written: ${lost}.` : 'What should stay the same?'}
      </p>
      {confirming && count > dated && (
        <p className="mt-2">
          {count - dated === 1 ? 'The other change gives no date and is sent.' : `The other ${count - dated} give no date and are sent.`}
        </p>
      )}
      {problem && (
        // Said by the live region around the prompts.
        <p className="mt-2 text-danger [overflow-wrap:anywhere]">
          {problem}
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {confirming ? (
          <>
            <button
              type="button"
              onClick={() => {
                discardHeldDates(graphId)
                leave()
              }}
              className={`${button} border border-danger bg-danger/10 text-danger hover:bg-danger/20`}
            >
              Discard {countOfChanges(dated)}?
            </button>
            <button ref={cancelButton} type="button" onClick={() => setConfirming(false)} className={quiet}>
              Cancel
            </button>
          </>
        ) : (
          <>
            {/* Not `disabled`: the one pressed holds the focus, and keeps it if that fails. */}
            {!lost && (
              <button type="button" aria-disabled={busy || undefined} onClick={() => void keep('written')} className={primary}>
                The dates as written
              </button>
            )}
            <button ref={momentsButton} type="button" aria-disabled={busy || undefined} onClick={() => void keep('moments')} className={lost ? primary : quiet}>
              {lost ? 'Keep the place on the timeline' : 'The place on the timeline'}
            </button>
            <button ref={discardButton} type="button" disabled={busy} onClick={() => setConfirming(true)} className={quiet}>
              Discard
            </button>
          </>
        )}
      </div>
    </div>
  )
}
