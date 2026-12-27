import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { announce } from '@/components/a11y/announcer'
import { focusWasLost } from '@/components/a11y/lostFocus'
import { useFocusRevealed } from '@/components/a11y/useFocusRevealed'
import { useGraphs, useSwitchGraph } from '@/hooks/useGraphs'
import { getTabGraphId } from '@/services/activeGraph'
import { useShowInTimeline } from '@/components/checks/useShowInTimeline'
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON, quoted } from '@/components/branch/branchUi'
import { cancelRun, dismissRun, isOver, useRuns, type Run } from './generationJobs'
import { forgottenText, goingBackText, outcomeText, runTitle, shortened, sourceText } from './generationText'

/** The runs under way and just ended: progress, Cancel, and a way to what they made. */
export function RunList({ focusId, onLeave, onEmpty }: { focusId: string | null; onLeave: () => void; onEmpty: () => void }) {
  const runs = useRuns((state) => state.runs)
  const [all, setAll] = useState(false)
  const { list, reveal } = useFocusRevealed<HTMLDivElement>()
  // Dismiss goes with its card, and the focus with it: to the card that takes
  // its place, or the form once there is none.
  const dismissedAt = useRef<number | null>(null)
  useLayoutEffect(() => {
    const at = dismissedAt.current
    if (at === null) return
    dismissedAt.current = null
    const cards = list.current?.children
    const next = cards?.[Math.min(at, cards.length - 1)]?.querySelector<HTMLElement>('h3')
    if (next) next.focus()
    else onEmpty()
  }, [runs, list, onEmpty])
  if (runs.length === 0) return null
  // The form is under these: what ended is folded past the first two.
  const shown = all ? runs : runs.filter((run, index) => index < 2 || !isOver(run.job))
  return (
    <section aria-label="Runs" className="space-y-3">
      <div ref={list} className="space-y-3">
        {shown.map((run, index) => (
          <RunCard
            key={run.job.id}
            run={run}
            focus={run.job.id === focusId}
            onLeave={onLeave}
            onDismiss={() => {
              dismissedAt.current = index
              dismissRun(run.job.id)
            }}
          />
        ))}
      </div>
      {runs.length > shown.length && (
        <button
          type="button"
          onClick={() => {
            reveal(runs.findIndex((run) => !shown.includes(run)))
            setAll(true)
          }}
          className={QUIET_BUTTON}
        >
          Show {runs.length - shown.length} earlier
        </button>
      )}
    </section>
  )
}

function RunCard({ run, focus, onLeave, onDismiss }: { run: Run; focus: boolean; onLeave: () => void; onDismiss: () => void }) {
  const { job, contact } = run
  const running = !isOver(job) && (contact === 'ok' || contact === 'unreachable')
  // Taken by the server, but the run has not stopped yet.
  const stopping = job.status === 'cancelled'
  const cancelling = run.cancelling || stopping
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (!focus) return
    heading.current?.focus()
    heading.current?.scrollIntoView?.({ block: 'nearest' })
  }, [focus])
  // It ended while it was shown: said once, and Cancel, which goes, leaves its
  // place to the heading.
  const wasRunning = useRef(running)
  const { title, outcome, failed } = { title: runTitle(run), outcome: endText(run), failed: job.status === 'failed' }
  useEffect(() => {
    const ended = wasRunning.current && !running
    wasRunning.current = running
    if (!ended) return
    // Focus on the heading reads the title.
    const lost = focusWasLost()
    if (lost) heading.current?.focus()
    announce(lost ? outcome : `${title}: ${outcome}`, { urgent: failed })
  }, [running, title, outcome, failed])

  return (
    <article className="rounded-md border border-line bg-subtle p-3">
      <h3 ref={heading} tabIndex={-1} className="break-words rounded-sm font-semibold text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-selected">
        {runTitle(run)}
      </h3>
      {running ? (
        <>
          <div
            role="progressbar"
            aria-label={`Generating ${runTitle(run)}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={job.progress}
            className="mt-2 h-2 overflow-hidden rounded-full border border-line bg-card"
          >
            <div className="h-full bg-baseline transition-[width] duration-300 motion-reduce:transition-none" style={{ width: `${Math.max(job.progress, 2)}%` }} />
          </div>
          <p role="status" className="mt-1.5 text-ink-secondary">
            {cancelling ? 'Cancelling…' : `${job.message}…`}
          </p>
          {contact === 'unreachable' && (
            <p role="alert" className="mt-1 text-ink-secondary">
              The server can’t be reached. The run may still be going; asking again.
            </p>
          )}
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
            <p className="min-w-0 flex-1 text-xs text-ink-muted">
              {stopping
                ? 'It stops once the step it is on has ended, such as the language model’s answer. Until then it counts as one of your runs.'
                : 'You can close this panel: the run goes on.'}
            </p>
            <button type="button" onClick={() => !cancelling && void cancelRun(job.id)} aria-disabled={cancelling || undefined} className={SECONDARY_BUTTON}>
              Cancel<span className="sr-only"> {runTitle(run)}</span>
            </button>
          </div>
        </>
      ) : (
        <Ended run={run} onLeave={onLeave} onDismiss={onDismiss} />
      )}
      {run.cancelFailed && <p role="alert" className="mt-2 text-red-700 dark:text-red-300">{run.cancelFailed}</p>}
    </article>
  )
}

/** How a run that is over, or out of reach for good, came out. */
function endText(run: Run): string {
  if (isOver(run.job)) return outcomeText(run)
  return run.contact === 'lost' ? forgottenText(run) : 'This browser’s key may no longer read this run, so how it went isn’t known here.'
}

function Ended({ run, onLeave, onDismiss }: { run: Run; onLeave: () => void; onDismiss: () => void }) {
  const { job } = run
  const switchGraph = useSwitchGraph()
  const show = useShowInTimeline()
  const [failed, setFailed] = useState<string | null>(null)
  const source = sourceText(run)

  const newArc = job.kind === 'expand' ? job.result?.arcs[0] : undefined
  const isOpen = job.graphId === getTabGraphId()
  const goingBack = goingBackText(run)
  const { data: graphs } = useGraphs()
  const graphName = graphs?.graphs.find(({ id }) => id === job.graphId)?.name
  // Another graph than the one open: which, before the person is taken there.
  const inWhich = isOpen || !graphName ? '' : ` in ${quoted(shortened(graphName, 40))}`
  // Something to go to: the graph it made, or what it added to one.
  const { events, arcs } = job.written
  const madeSomething = job.kind !== 'expand' || events + arcs > 0
  const canOpen = job.graphId !== undefined && madeSomething && (!isOpen || newArc !== undefined)

  const open = async () => {
    setFailed(null)
    try {
      if (!isOpen) await switchGraph.mutateAsync(job.graphId!)
      if (newArc) show({ type: 'arc', id: newArc.id, name: newArc.name })
      onLeave()
    } catch (error) {
      setFailed(`It couldn’t be opened. ${error instanceof Error ? error.message : 'The server didn’t answer.'}`)
    }
  }

  return (
    <>
      <p className="mt-1 break-words text-ink-secondary">{endText(run)}</p>
      {source && <p className="mt-1 text-ink-secondary">{source}</p>}
      {goingBack && <p className="mt-1 text-ink-secondary">{goingBack}</p>}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <button type="button" onClick={onDismiss} className={QUIET_BUTTON}>
          Dismiss<span className="sr-only"> {runTitle(run)}</span>
        </button>
        {canOpen && (
          <button type="button" onClick={() => !switchGraph.isPending && void open()} aria-disabled={switchGraph.isPending || undefined} className={PRIMARY_BUTTON}>
            {switchGraph.isPending ? 'Opening…' : newArc ? `Show on the timeline${inWhich}` : job.kind === 'expand' ? `Open ${graphName ? quoted(shortened(graphName, 40)) : 'the graph'}` : job.kind === 'branch' ? 'Open the branch' : 'Open the history'}
          </button>
        )}
      </div>
      {failed && <p role="alert" className="mt-2 text-red-700 dark:text-red-300">{failed}</p>}
    </>
  )
}
