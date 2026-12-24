import { useDeferredValue, useId, useMemo, useState, type ReactNode } from 'react'
import { ModalBase } from '@/components/modals/ModalBase'
import { LoadFailed } from '@/components/ui/LoadFailed'
import { countNoun, joinList, PRIMARY_BUTTON, quoted, SECONDARY_BUTTON } from '@/components/branch/branchUi'
import { describeChanges, describeOtherDifferences, namesOf } from '@/components/branch/differences'
import { useGraphContents } from '@/hooks/useGraphs'
import {
  analyzeArcDivergence,
  analyzeEventDivergence,
  analyzeRelationshipDivergence,
  type EventComparisonItem,
} from '@/utils/divergenceAnalysis'
import { formatEventDate, formatHistoricalEnd, formatHistoricalRange } from '@/utils/historicalTime'
import { compareInstants, toInstant } from '@althistory/calendar'
import type { GraphContents } from '@/types'

/** Rows drawn at a time: a list of thousands is read by filtering it, not by scrolling. */
const PAGE = 200

/** What became of a record since the version: the version is the baseline, the graph now is the other side. */
type Since = Exclude<EventComparisonItem['status'], 'shared'>

const SINCE: Record<Since, { label: string; className: string }> = {
  divergent_added: { label: 'Added since', className: 'border-divergence bg-divergence/10 text-ink' },
  modified: { label: 'Changed since', className: 'border-selected/60 bg-selected/10 text-ink' },
  baseline_only: { label: 'Deleted since', className: 'border-line bg-subtle text-ink-secondary' },
}

interface Row {
  key: string
  date?: string
  status?: Since
  title: string
  /** After the title, quieter: "Peel → Wellington", "arc". */
  note?: string
  detail?: string
}

const rowText = (row: Row): string =>
  [row.date, row.title, row.note, row.detail, row.status && SINCE[row.status].label].filter(Boolean).join(' ').toLowerCase()

const byTime = (a: { timestamp: string }, b: { timestamp: string }): number =>
  compareInstants(toInstant(a.timestamp), toInstant(b.timestamp))

/** What differs between the version and the graph now, as rows: events by date, then arcs, then links. */
function differenceRows(then: GraphContents, now: GraphContents): Row[] {
  const names = namesOf(then, now)
  const events = analyzeEventDivergence(then.events, now.events)
    .items.filter((item): item is EventComparisonItem & { status: Since } => item.status !== 'shared')
    .sort(byTime)
    .map((item): Row => {
      const event = item.counterfactualEvent ?? item.baselineEvent
      const reworded = item.changes?.some((change) => change.field === 'description')
      const others = describeChanges(
        (item.changes ?? []).filter((change) => change.field !== 'description'),
        item.baselineEvent,
        item.counterfactualEvent,
        names,
        {}
      )
      return {
        key: `event:${item.id}`,
        date: formatEventDate(event ?? item),
        status: item.status,
        title: event?.description ?? item.id,
        note: event ? `${event.actor} → ${event.target}` : undefined,
        detail: [reworded && `Was ${quoted(item.baselineEvent?.description ?? '')}`, others].filter(Boolean).join(' · '),
      }
    })
  const others = describeOtherDifferences(
    analyzeArcDivergence(then.arcs, now.arcs),
    analyzeRelationshipDivergence(then.relationships, now.relationships),
    names,
    {}
  ).map(({ key, status, label, kind, changes }): Row => ({ key, status, title: label, note: kind.toLowerCase(), detail: changes }))
  return [...events, ...others]
}

function eventRows({ events }: GraphContents): Row[] {
  return [...events].sort(byTime).map((event) => ({
    key: event.id,
    date: formatEventDate(event),
    title: event.description,
    note: `${event.actor} → ${event.target}`,
  }))
}

function arcRows({ arcs }: GraphContents): Row[] {
  return [...arcs]
    .sort((a, b) => compareInstants(toInstant(a.start_time), toInstant(b.start_time)))
    .map((arc) => ({
      key: arc.id,
      date: arc.end_time
        ? formatHistoricalRange(arc.start_time, arc.end_time)
        : `From ${formatHistoricalEnd(arc.start_time)}`,
      title: arc.name,
    }))
}

function linkRows(contents: GraphContents): Row[] {
  const names = namesOf(contents)
  const nameOf = (id: string) => names.get(id) ?? id
  return contents.relationships.map((link) => ({
    key: link.id,
    title: `${nameOf(link.cause_event_id)} → ${nameOf(link.effect_event_id)}`,
    note: link.relationship_type,
  }))
}

/** Rows with a "Show more" once there are more than a page. */
function RowList({ rows, label }: { rows: Row[]; label: string }) {
  const [limit, setLimit] = useState(PAGE)
  const left = rows.length - limit
  return (
    <>
      <ul aria-label={label} className="divide-y divide-line border-y border-line">
        {rows.slice(0, limit).map((row) => (
          <li key={row.key} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 px-1 py-2">
            {row.status && (
              <span className={`shrink-0 rounded-full border px-2 py-0.5 text-xs font-medium ${SINCE[row.status].className}`}>
                {SINCE[row.status].label}
              </span>
            )}
            {row.date && <span className="shrink-0 font-mono-code text-xs text-ink-secondary">{row.date}</span>}
            <span className="min-w-0 break-words font-medium text-ink">
              {row.title} {row.note && <span className="text-xs font-normal text-ink-muted">({row.note})</span>}
            </span>
            {row.detail && <span className="w-full min-w-0 break-words text-xs text-ink-secondary">{row.detail}</span>}
          </li>
        ))}
      </ul>
      {left > 0 && (
        <button type="button" onClick={() => setLimit((shown) => shown + PAGE)} className={`${SECONDARY_BUTTON} mt-3`}>
          Show {Math.min(PAGE, left)} more of {rows.length}
        </button>
      )}
    </>
  )
}

function Section({ title, rows, total }: { title: string; rows: Row[]; total: number }) {
  if (total === 0) return null
  return (
    <section>
      <h3 className="mb-2 text-sm font-semibold text-ink">
        {title} ({rows.length === total ? total : `${rows.length} of ${total}`})
      </h3>
      {rows.length > 0 && <RowList rows={rows} label={title} />}
    </section>
  )
}

type View = 'differences' | 'contents'

export interface VersionViewDialogProps {
  graphId: string
  graphName: string | undefined
  version: number
  /** The name given to the version, if any. */
  label?: string
  /** The newest version: what the graph holds now. */
  headVersion: number | null
  onClose: () => void
  onRestore: () => void
  onBranch: () => void
}

/**
 * A version as it was, before anything is done with it: what differs from the
 * graph now, and everything it holds. Both sides are read whole from the
 * version store and compared as Compare branches compares two graphs.
 */
export function VersionViewDialog({
  graphId,
  graphName,
  version,
  label,
  headVersion,
  onClose,
  onRestore,
  onBranch,
}: VersionViewDialogProps) {
  const isCurrent = version === headVersion
  const [view, setView] = useState<View>(isCurrent ? 'contents' : 'differences')
  const [query, setQuery] = useState('')
  const needle = useDeferredValue(query.trim().toLowerCase())
  const filterId = useId()

  const then = useGraphContents(graphId, version)
  const now = useGraphContents(graphId, isCurrent ? null : headVersion)

  const differences = useMemo(
    () => (!isCurrent && then.data && now.data ? differenceRows(then.data, now.data) : null),
    [isCurrent, then.data, now.data]
  )
  const contents = useMemo(
    () => (then.data ? { events: eventRows(then.data), arcs: arcRows(then.data), links: linkRows(then.data) } : null),
    [then.data]
  )
  const matching = (rows: Row[]): Row[] => (needle ? rows.filter((row) => rowText(row).includes(needle)) : rows)

  const failed = then.error ? then : view === 'differences' && now.error ? now : null
  const loading = (
    <p role="status" className="py-8 text-center text-ink-muted">
      Reading version {version}…
    </p>
  )

  let body: ReactNode
  if (failed) {
    body = (
      <LoadFailed
        what={failed === then ? `version ${version}` : 'the graph as it is now'}
        error={failed.error}
        onRetry={() => void failed.refetch()}
        isRetrying={failed.isFetching}
      />
    )
  } else if (view === 'differences') {
    if (!differences) body = loading
    else {
      const count = (status: Since, word: string): string[] => {
        const found = differences.filter((row) => row.status === status).length
        return found > 0 ? [`${found} ${word}`] : []
      }
      const shown = matching(differences)
      body = (
        <>
          <p className="text-ink">
            {differences.length === 0
              ? 'Nothing differs: the graph holds now what it held at this version.'
              : `Since version ${version}: ${joinList([
                  ...count('divergent_added', 'added'),
                  ...count('modified', 'changed'),
                  ...count('baseline_only', 'deleted'),
                ])}. Restoring it undoes all of this.`}
          </p>
          {differences.length > 0 &&
            (shown.length > 0 ? (
              <RowList key={needle} rows={shown} label="What differs from now" />
            ) : (
              <p className="text-ink-muted">Nothing matches “{query.trim()}”.</p>
            ))}
        </>
      )
    }
  } else if (!contents) {
    body = loading
  } else {
    const [events, arcs, links] = [matching(contents.events), matching(contents.arcs), matching(contents.links)]
    const total = contents.events.length + contents.arcs.length + contents.links.length
    body = (
      <>
        <p className="text-ink">
          {joinList([
            countNoun(contents.events.length, 'event'),
            countNoun(contents.arcs.length, 'arc'),
            countNoun(contents.links.length, 'causal link'),
          ])}
          .
        </p>
        {total > 0 && events.length + arcs.length + links.length === 0 && (
          <p className="text-ink-muted">Nothing matches “{query.trim()}”.</p>
        )}
        <Section key={`events:${needle}`} title="Events" rows={events} total={contents.events.length} />
        <Section key={`arcs:${needle}`} title="Arcs" rows={arcs} total={contents.arcs.length} />
        <Section key={`links:${needle}`} title="Causal links" rows={links} total={contents.links.length} />
      </>
    )
  }

  return (
    <ModalBase
      isOpen
      graphId={graphId}
      onClose={onClose}
      title={`Version ${version}${label ? `: ${label}` : ''}`}
      size="4xl"
      footer={
        <div className="flex flex-wrap justify-end gap-3">
          <button type="button" onClick={onBranch} className={SECONDARY_BUTTON}>
            Branch from version {version}…
          </button>
          {!isCurrent && (
            <button type="button" onClick={onRestore} className={PRIMARY_BUTTON}>
              Restore version {version}…
            </button>
          )}
        </div>
      }
    >
      <div className="flex max-h-[65vh] min-h-[20rem] flex-col gap-4 overflow-y-auto text-sm max-lg:max-h-none">
        <div className="flex flex-wrap items-center gap-3">
          {!isCurrent && (
            <div role="group" aria-label="Show" className="flex flex-wrap gap-2">
              {([
                ['differences', 'What differs from now'],
                ['contents', 'What it holds'],
              ] as const).map(([id, text]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={view === id}
                  onClick={() => setView(id)}
                  className={`rounded-full border px-3 py-1 text-xs font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-selected ${
                    view === id ? 'border-selected bg-selected/10 text-ink' : 'border-line bg-card text-ink-secondary hover:bg-subtle'
                  }`}
                >
                  {text}
                </button>
              ))}
            </div>
          )}
          <div className="min-w-0 flex-1 basis-48">
            <label htmlFor={filterId} className="sr-only">
              Find in version {version}
            </label>
            <input
              id={filterId}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Find an event, an arc, a link…"
              className="w-full rounded-md border border-line bg-card px-3 py-1.5 text-sm text-ink placeholder:text-ink-placeholder focus:border-selected focus:outline-none focus:ring-2 focus:ring-selected/30"
            />
          </div>
        </div>
        {isCurrent && <p className="text-ink-secondary">This is the current version of {graphName ? quoted(graphName) : 'this graph'}.</p>}
        {body}
      </div>
    </ModalBase>
  )
}
