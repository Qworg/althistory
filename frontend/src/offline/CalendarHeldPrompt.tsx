import { useState } from 'react'
import { storedCalendarSet } from '@althistory/calendar'
import { apiClient } from '@/services/api'
import { describeWriteFailure } from '@/services/failureText'
import { useGraph } from '@/hooks/useGraphs'
import { useGlobalStore } from '@/stores/globalStore'
import { discardHeldDates, settleHeldDates } from './offlineSync'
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

function PromptBody({ graphId, count }: { graphId: string; count: number }) {
  const { data: graph } = useGraph(graphId)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const one = count === 1

  const button =
    'rounded-md px-3 py-1.5 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-selected focus-visible:ring-offset-2 disabled:opacity-50'
  const quiet = `${button} border border-line text-ink hover:bg-subtle`
  // As in UnscopedPrompt: the prompt goes with its decision, so focus goes to the page.
  const leave = () => document.getElementById('main-view')?.focus({ preventScroll: true })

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
      setProblem(`Nothing was sent. ${describeWriteFailure(error)}`.trim())
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      role="group"
      aria-label="Changes dated in an old calendar"
      data-testid="calendar-held-prompt"
      className="pointer-events-auto rounded-lg border border-line bg-card px-4 py-3 text-sm text-ink shadow-lg"
    >
      <p className="[overflow-wrap:anywhere]">
        {countOfChanges(count)} saved on this device {one ? 'was' : 'were'} not sent. {graph ? `“${graph.name}”` : 'The graph'} has been given
        a new calendar since, so {one ? 'its date' : 'their dates'} would read differently. What should stay the same?
      </p>
      {problem && (
        <p role="alert" className="mt-2 text-danger [overflow-wrap:anywhere]">
          {problem}
        </p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        {confirming ? (
          <>
            <button
              type="button"
              onClick={() => {
                setConfirming(false)
                discardHeldDates(graphId)
                leave()
              }}
              className={`${button} border border-danger bg-danger/10 text-danger hover:bg-danger/20`}
            >
              Discard {countOfChanges(count)}?
            </button>
            <button type="button" onClick={() => setConfirming(false)} className={quiet}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <button type="button" disabled={busy} onClick={() => void keep('written')} className={`${button} bg-ink text-canvas hover:opacity-90`}>
              The dates as written
            </button>
            <button type="button" disabled={busy} onClick={() => void keep('moments')} className={quiet}>
              The place on the timeline
            </button>
            <button type="button" disabled={busy} onClick={() => setConfirming(true)} className={quiet}>
              Discard
            </button>
          </>
        )}
      </div>
    </div>
  )
}
