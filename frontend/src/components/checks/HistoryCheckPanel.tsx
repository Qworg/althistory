import { useId, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import { describeLoadFailure } from '@/services/failureText'
import { refusalMessage } from '@/services/keyRefusals'
import { useWorldCalendar } from '@/stores/worldCalendarStore'
import { useFocusRevealed } from '@/components/a11y/useFocusRevealed'
import { SECONDARY_BUTTON, countNoun, joinList } from '@/components/branch/branchUi'
import type { Finding, FindingItem, FindingRef, HistoryCheck } from '@/types/historyCheck'
import { LEVELS, itemText, notJudgedText, refDate, refName, wordsFor } from './findingText'
import { useShowInTimeline } from './useShowInTimeline'

export interface HistoryCheckPanelProps {
  /** The graph the panel was opened on. */
  readonly graphId: string
  readonly graphName: string
  /** Called once the person has gone to an event or arc: the panel would cover it. */
  readonly onLeave: () => void
}

/** How many of a kind are listed before "Show more". */
const FIRST_SHOWN = 5

/**
 * "Check this history" (#186): what the server finds wrong, thin or unfinished
 * in the open graph, by name and date, each with a way to go to it.
 */
export function HistoryCheckPanel({ graphId, graphName, onLeave }: HistoryCheckPanelProps) {
  const show = useShowInTimeline()
  const check = useQuery({
    queryKey: ['history-check', graphId],
    queryFn: ({ signal }) => apiClient.checks.ofGraph(graphId, signal),
    // Asked each time the panel opens: the history may have changed since.
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  })
  const { data, error, isFetching, refetch } = check

  const goTo = (ref: FindingRef) => {
    show({ ...ref, name: refName(ref) })
    onLeave()
  }

  return (
    <div className="space-y-5 text-sm text-ink">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p role="status" className="min-w-0 flex-1 text-ink-secondary">
          {isFetching ? <>Checking <span className="font-semibold text-ink">{graphName}</span>…</> : data ? <Summary check={data} graphName={graphName} /> : null}
        </p>
        {/* Not `disabled`: the focus would go with it. */}
        <button type="button" onClick={() => !isFetching && void refetch()} aria-disabled={isFetching || undefined} className={SECONDARY_BUTTON}>
          Check again
        </button>
      </div>

      {error && !isFetching && (
        <p role="alert" className="rounded-md border border-red-200 bg-red-50 p-3 text-red-800 dark:border-red-400/40 dark:bg-red-500/10 dark:text-red-200">
          The history couldn’t be checked. {refusalMessage(error) ?? describeLoadFailure(error)}
          {data ? ' What is listed is from the check before.' : ''}
        </p>
      )}

      {data &&
        LEVELS.map(({ level, title, about }) => {
          const findings = data.findings.filter((finding) => finding.level === level)
          if (findings.length === 0) return null
          return (
            <section key={level} aria-label={title}>
              <h3 className="font-display text-lg font-semibold text-ink">{title}</h3>
              <p className="text-xs text-ink-muted">{about}</p>
              <div className="mt-2 divide-y divide-line border-y border-line">
                {findings.map((finding) => (
                  <FindingGroup key={finding.kind} finding={finding} onGoTo={goTo} />
                ))}
              </div>
            </section>
          )
        })}

      {data && data.checked.events > 0 && (
        <p className="text-xs text-ink-muted">
          Checked: dates against arcs and against causes, loops of causes, missing pieces, long silences, and events and
          arcs left on their own. The check reads dates and links, not whether something really happened.
        </p>
      )}
    </div>
  )
}

function Summary({ check, graphName }: { check: HistoryCheck; graphName: string }) {
  const { checked, totals } = check
  const name = <span className="font-semibold text-ink">{graphName}</span>
  if (checked.events === 0 && checked.arcs === 0) return <>{name} is empty, so there is nothing to check yet.</>
  const what = joinList([
    countNoun(checked.events, 'event'),
    countNoun(checked.arcs, 'arc'),
    countNoun(checked.relationships, 'link'),
  ])
  const found = [
    ...(totals.problem > 0 ? [countNoun(totals.problem, 'problem')] : []),
    ...(totals.thin > 0 ? [countNoun(totals.thin, 'thin place')] : []),
    ...(totals.idea > 0 ? [countNoun(totals.idea, 'idea')] : []),
  ]
  const unsure = notJudgedText(check)
  return (
    <>
      {found.length === 0 ? (unsure ? 'Nothing found by what could be checked' : 'Nothing found') : joinList(found)} in {name} ({what}).
      {unsure && ` ${unsure}`}
    </>
  )
}

function FindingGroup({ finding, onGoTo }: { finding: Finding; onGoTo: (ref: FindingRef) => void }) {
  const { kind, total, items } = finding
  const words = wordsFor(kind)
  const [all, setAll] = useState(false)
  const headingId = useId()
  const { list, reveal } = useFocusRevealed<HTMLUListElement>()
  const shown = all ? items : items.slice(0, FIRST_SHOWN)
  const unlisted = total - items.length

  return (
    <section aria-labelledby={headingId} className="py-3">
      <h4 id={headingId} className="flex items-baseline justify-between gap-3 font-semibold text-ink">
        {words.title}
        <span className="font-mono-code text-xs font-normal text-ink-secondary">{total.toLocaleString()}</span>
      </h4>
      {words.about && <p className="mt-0.5 text-xs text-ink-secondary">{words.about}</p>}
      <ul ref={list} className="mt-2 space-y-2">
        {shown.map((item, index) => (
          <FoundItem key={index} kind={kind} item={item} roles={words.roles} onGoTo={onGoTo} />
        ))}
      </ul>
      {items.length > shown.length && (
        <button
          type="button"
          onClick={() => {
            reveal(shown.length)
            setAll(true)
          }}
          className="mt-2 min-h-11 text-sm font-medium text-baseline underline hover:no-underline lg:min-h-0"
        >
          Show {items.length - shown.length} more
        </button>
      )}
      {(all || items.length <= FIRST_SHOWN) && unlisted > 0 && (
        <p className="mt-2 text-xs text-ink-muted">
          And {unlisted.toLocaleString()} more like these. Check again once some are dealt with.
        </p>
      )}
    </section>
  )
}

function FoundItem({
  kind,
  item,
  roles,
  onGoTo,
}: {
  kind: string
  item: FindingItem
  roles?: readonly string[]
  onGoTo: (ref: FindingRef) => void
}) {
  const calendar = useWorldCalendar()
  const said = itemText(kind, item, calendar)
  if (!said && item.entities.length === 0) return <li className="text-ink-secondary">{item.message}</li>
  return (
    <li className="rounded-md border border-line bg-subtle p-2">
      {said && <p className="px-1 pb-1 text-ink-secondary">{said}</p>}
      {item.entities.map((ref, index) => (
        <Named key={`${ref.type}:${ref.id}:${index}`} refTo={ref} role={roles?.[index]} onGoTo={onGoTo} />
      ))}
    </li>
  )
}

/** One event or arc: a button that goes to it, or plain text when there is nothing to go to. */
function Named({ refTo, role, onGoTo }: { refTo: FindingRef; role?: string; onGoTo: (ref: FindingRef) => void }) {
  const calendar = useWorldCalendar()
  const date = refDate(refTo, calendar)
  const label = role ?? (refTo.type === 'arc' ? 'Arc' : '')
  const text = (
    <>
      <span className="block text-xs text-ink-muted">
        {label}
        {label && date ? ' · ' : ''}
        {date && <span className="font-mono-code">{date}</span>}
      </span>
      <span className="block break-words text-ink">{refName(refTo)}</span>
    </>
  )
  if (refTo.missing) return <div className="px-1 py-1.5">{text}</div>
  return (
    <button
      type="button"
      onClick={() => onGoTo(refTo)}
      className="group flex min-h-11 w-full items-center justify-between gap-3 rounded-md px-1 py-1.5 text-left hover:bg-card focus:outline-none focus-visible:ring-2 focus-visible:ring-selected"
    >
      <span className="min-w-0">{text}</span>
      <span className="shrink-0 text-xs font-medium text-baseline group-hover:underline">
        Show<span className="sr-only"> on the timeline</span>
      </span>
    </button>
  )
}
