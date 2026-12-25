import { useEffect, useRef, useState } from 'react'
import { useGraphs, useSwitchGraph } from '@/hooks/useGraphs'
import { getTabGraphId } from '@/services/activeGraph'
import { useShowInTimeline } from '@/components/checks/useShowInTimeline'
import { PRIMARY_BUTTON, QUIET_BUTTON, SECONDARY_BUTTON, quoted } from '@/components/branch/branchUi'
import { cancelRun, dismissRun, isOver, useRuns, type Run } from './generationJobs'
import { forgottenText, goingBackText, outcomeText, runTitle, shortened, sourceText } from './generationText'

/** The runs under way and just ended: progress, Cancel, and a way to what they made. */
export function RunList({ focusId, onLeave }: { focusId: string | null; onLeave: () => void }) {
  const runs = useRuns((state) => state.runs)
  const [all, setAll] = useState(false)
  if (runs.length === 0) return null
  // The form is under these: what ended is folded past the first two.
  const shown = all ? runs : runs.filter((run, index) => index < 2 || !isOver(run.job))
  return (
    <section aria-label="Runs" className="space-y-3">
      {shown.map((run) => (
        <RunCard key={run.job.id} run={run} focus={run.job.id === focusId} onLeave={onLeave} />
      ))}
      {runs.length > shown.length && (
        <button type="button" onClick={() => setAll(true)} className={QUIET_BUTTON}>
          Show {runs.length - shown.length} earlier
        </button>
      )}
    </section>
  )
}

function RunCard({ run, focus, onLeave }: { run: Run; focus: boolean; onLeave: () => void }) {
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

  return (
    <article className="rounded-md border border-line bg-subtle p-3">
      <h3 ref={heading} tabIndex={-1} className="break-words font-semibold text-ink focus:outline-none">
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
            <button type="button" onClick={() => void cancelRun(job.id)} disabled={cancelling} className={SECONDARY_BUTTON}>
              Cancel<span className="sr-only"> {runTitle(run)}</span>
            </button>
          </div>
        </>
      ) : (
        <Ended run={run} onLeave={onLeave} />
      )}
      {run.cancelFailed && <p role="alert" className="mt-2 text-red-700 dark:text-red-300">{run.cancelFailed}</p>}
    </article>
  )
}

function Ended({ run, onLeave }: { run: Run; onLeave: () => void }) {
  const { job, contact } = run
  const switchGraph = useSwitchGraph()
  const show = useShowInTimeline()
  const [failed, setFailed] = useState<string | null>(null)
  const source = sourceText(run)

  const outcome = isOver(job)
    ? outcomeText(run)
    : contact === 'lost'
      ? forgottenText(run)
      : 'This browser’s key may no longer read this run, so how it went isn’t known here.'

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
      if (newArc) show({ type: 'arc', id: newArc.id })
      onLeave()
    } catch (error) {
      setFailed(`It couldn’t be opened. ${error instanceof Error ? error.message : 'The server didn’t answer.'}`)
    }
  }

  return (
    <>
      <p role={job.status === 'failed' ? 'alert' : 'status'} className="mt-1 break-words text-ink-secondary">
        {outcome}
      </p>
      {source && <p className="mt-1 text-ink-secondary">{source}</p>}
      {goingBack && <p className="mt-1 text-ink-secondary">{goingBack}</p>}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        <button type="button" onClick={() => dismissRun(job.id)} className={QUIET_BUTTON}>
          Dismiss<span className="sr-only"> {runTitle(run)}</span>
        </button>
        {canOpen && (
          <button type="button" onClick={() => void open()} disabled={switchGraph.isPending} className={PRIMARY_BUTTON}>
            {switchGraph.isPending ? 'Opening…' : newArc ? `Show on the timeline${inWhich}` : job.kind === 'expand' ? `Open ${graphName ? quoted(shortened(graphName, 40)) : 'the graph'}` : job.kind === 'branch' ? 'Open the branch' : 'Open the history'}
          </button>
        )}
      </div>
      {failed && <p role="alert" className="mt-2 text-red-700 dark:text-red-300">{failed}</p>}
    </>
  )
}
