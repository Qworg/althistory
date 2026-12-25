import { useDeferredValue, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { SETTLE_MS } from '@/components/a11y/announcer'
import { ModalBase } from '@/components/modals/ModalBase'
import { LoadFailed } from '@/components/ui/LoadFailed'
import { countNoun, joinList, PRIMARY_BUTTON, quoted, SECONDARY_BUTTON } from '@/components/branch/branchUi'
import { describeChanges, describeOtherDifferences, describeUnreadable, namesOf, withoutRecords } from '@/components/branch/differences'
import { useDebounce } from '@/hooks/useDebounce'
import { useGraphContents } from '@/hooks/useGraphs'
import { gated, useKeyAccess, useNewGraphAccess, versionAccess } from '@/hooks/useKeyAccess'
import {
  analyzeArcDivergence,
  analyzeEventDivergence,
  analyzeRelationshipDivergence,
  changesBetween,
  comparisonCalendar,
  type ComparisonCalendars,
  type EventComparisonItem,
} from '@/utils/divergenceAnalysis'
import { formatEventDate, formatHistoricalEnd, formatHistoricalRange } from '@/utils/historicalTime'
import { useViewOfCalendars } from '@/stores/worldCalendarStore'
import { compareInstants, sameCalendarSet, toInstant } from '@althistory/calendar'
import type { GraphCalendar, GraphContents, InferredPressure } from '@/types'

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

/** The pressures that differ. A merge or a rollback can change them alone. */
function pressureRows(
  then: readonly InferredPressure[],
  now: readonly InferredPressure[],
  names: ReadonlyMap<string, string>
): Row[] {
  const before = new Map(then.map((pressure) => [pressure.id, pressure]))
  const after = new Map(now.map((pressure) => [pressure.id, pressure]))
  const row = (status: Since, { id, description }: InferredPressure, detail?: string): Row => ({
    key: `pressure:${id}`,
    status,
    title: description,
    note: 'inferred pressure',
    detail,
  })
  return [
    ...now.flatMap((pressure) => {
      const old = before.get(pressure.id)
      if (!old) return [row('divergent_added', pressure)]
      const changes = changesBetween(old, pressure)
      if (changes.length > 0) return [row('modified', pressure, describeChanges(changes, old, pressure, names, {}))]
      // A field this app has no name for (its period, say).
      return JSON.stringify(old) === JSON.stringify(pressure) ? [] : [row('modified', pressure)]
    }),
    ...then.filter(({ id }) => !after.has(id)).map((pressure) => row('baseline_only', pressure)),
  ]
}

/**
 * What differs between the version and the graph now, as rows: events by date,
 * then arcs, links and pressures. A record that cannot be read on one side is
 * left out of both, rather than shown as added or deleted. Each side's dates
 * are in its own calendars: a date both write the same is no difference.
 */
function differenceRows(thenRead: GraphContents, nowRead: GraphContents, calendars: ComparisonCalendars): Row[] {
  const unreadable = [...(thenRead.unreadable ?? []), ...(nowRead.unreadable ?? [])]
  const names = namesOf(thenRead, nowRead)
  const [then, now] = [withoutRecords(thenRead, unreadable), withoutRecords(nowRead, unreadable)]
  const events = analyzeEventDivergence(then.events, now.events, calendars)
    .items.filter((item): item is EventComparisonItem & { status: Since } => item.status !== 'shared')
    // On one timeline, the version's: a new calendar may have moved the rest.
    .sort((a, b) => byTime({ timestamp: a.place ?? a.timestamp }, { timestamp: b.place ?? b.timestamp }))
    .map((item): Row => {
      const event = item.counterfactualEvent ?? item.baselineEvent
      const reworded = item.changes?.some((change) => change.field === 'description')
      const others = describeChanges(
        (item.changes ?? []).filter((change) => change.field !== 'description'),
        item.baselineEvent,
        item.counterfactualEvent,
        names,
        calendars
      )
      return {
        key: `event:${item.id}`,
        date: formatEventDate(event ?? item, undefined, comparisonCalendar(item.counterfactualEvent ? 'counterfactual' : 'baseline', calendars)),
        status: item.status,
        title: event?.description ?? item.id,
        note: event ? `${event.actor} → ${event.target}` : undefined,
        detail: [reworded && `Was ${quoted(item.baselineEvent?.description ?? '')}`, others].filter(Boolean).join(' · '),
      }
    })
  const others = describeOtherDifferences(
    analyzeArcDivergence(then.arcs, now.arcs, calendars),
    analyzeRelationshipDivergence(then.relationships, now.relationships),
    names,
    calendars
  ).map(({ key, status, label, kind, changes }): Row => ({ key, status, title: label, note: kind.toLowerCase(), detail: changes }))
  return [...events, ...others, ...pressureRows(then.pressures ?? [], now.pressures ?? [], names)]
}

function eventRows({ events }: GraphContents, calendar?: GraphCalendar | null): Row[] {
  return [...events].sort(byTime).map((event) => ({
    key: event.id,
    date: formatEventDate(event, undefined, calendar),
    title: event.description,
    note: `${event.actor} → ${event.target}`,
  }))
}

function arcRows({ arcs }: GraphContents, calendar?: GraphCalendar | null): Row[] {
  return [...arcs]
    .sort((a, b) => compareInstants(toInstant(a.start_time), toInstant(b.start_time)))
    .map((arc) => ({
      key: arc.id,
      date: arc.end_time
        ? formatHistoricalRange(arc.start_time, arc.end_time, undefined, calendar)
        : `From ${formatHistoricalEnd(arc.start_time, undefined, calendar)}`,
      title: arc.name,
    }))
}

const heldPressureRows = ({ pressures = [] }: GraphContents): Row[] =>
  pressures.map(({ id, description }) => ({ key: id, title: description }))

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
  const list = useRef<HTMLUListElement>(null)
  const showMore = () => {
    // The last page takes the button, and the focus on it, away.
    if (left <= PAGE) list.current?.focus({ preventScroll: true })
    setLimit((shown) => shown + PAGE)
  }
  return (
    <>
      <ul ref={list} tabIndex={-1} aria-label={label} className="focus:outline-none divide-y divide-line border-y border-line">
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
        <button type="button" onClick={showMore} className={`${SECONDARY_BUTTON} mt-3`}>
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

/** Said over what is shown when the files of some records are missing or damaged. */
export function DamagedNotice({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="break-words rounded-md border border-danger/40 bg-danger/10 p-3 text-ink">
      {children}
    </p>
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
  const changing = useKeyAccess('write:graphs')
  const making = useNewGraphAccess()
  const [query, setQuery] = useState('')
  const needle = useDeferredValue(query.trim().toLowerCase())
  const filterId = useId()

  const then = useGraphContents(graphId, version)
  const now = useGraphContents(graphId, isCurrent ? null : headVersion)

  // The calendars each side's dates are in; the open graph's, from a server that does not say.
  const viewOf = useViewOfCalendars()
  const [thenIn, nowIn] = [then.data?.calendar, now.data?.calendar]
  const calendars = useMemo<ComparisonCalendars>(
    () =>
      thenIn === undefined || nowIn === undefined
        ? { baseline: thenIn && viewOf(thenIn), counterfactual: nowIn && viewOf(nowIn) }
        : { baseline: viewOf(thenIn), counterfactual: viewOf(nowIn), stored: { baseline: thenIn, counterfactual: nowIn } },
    [thenIn, nowIn, viewOf]
  )
  const newCalendar = !isCurrent && thenIn !== undefined && nowIn !== undefined && !sameCalendarSet(thenIn, nowIn)

  const differences = useMemo(
    () => (!isCurrent && then.data && now.data ? differenceRows(then.data, now.data, calendars) : null),
    [isCurrent, then.data, now.data, calendars]
  )
  const contents = useMemo(
    () => (then.data ? { events: eventRows(then.data, calendars.baseline), arcs: arcRows(then.data, calendars.baseline), links: linkRows(then.data), pressures: heldPressureRows(then.data) } : null),
    [then.data, calendars.baseline]
  )
  const damaged = then.data?.unreadable ?? []
  const damagedNow = (!isCurrent && now.data?.unreadable) || []
  const names = useMemo(() => namesOf(...[then.data, now.data].filter((side) => side !== undefined)), [then.data, now.data])
  const matching = (rows: Row[]): Row[] => (needle ? rows.filter((row) => rowText(row).includes(needle)) : rows)

  // What the filter found, said once typing stops: the rows only change on screen.
  const searched = view === 'differences' ? differences : contents && [contents.events, contents.arcs, contents.links, contents.pressures].flat()
  const found = needle && searched ? matching(searched).length : null
  const foundLine = useDebounce(
    found === null || !searched ? '' : found === 0 ? `Nothing matches “${query.trim()}”.` : `${found} of ${countNoun(searched.length, 'row')} ${found === 1 ? 'matches' : 'match'}.`,
    SETTLE_MS
  )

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
              ? damaged.length + damagedNow.length > 0
                ? 'Nothing differs in what can be read.'
                : newCalendar
                  ? 'Nothing it holds differs, and its dates read the same.'
                  : 'Nothing differs: the graph holds now what it held at this version.'
              : `Since version ${version}: ${joinList([
                  ...count('divergent_added', 'added'),
                  ...count('modified', 'changed'),
                  ...count('baseline_only', 'deleted'),
                ])}.${damaged.length > 0 ? '' : ' Restoring it undoes all of this.'}`}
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
    const [events, arcs, links, pressures] = [contents.events, contents.arcs, contents.links, contents.pressures].map(matching) as [Row[], Row[], Row[], Row[]]
    const total = contents.events.length + contents.arcs.length + contents.links.length + contents.pressures.length
    body = (
      <>
        <p className="text-ink">
          {joinList([
            countNoun(contents.events.length, 'event'),
            countNoun(contents.arcs.length, 'arc'),
            countNoun(contents.links.length, 'causal link'),
            ...(contents.pressures.length > 0 ? [countNoun(contents.pressures.length, 'inferred pressure')] : []),
          ])}
          .
        </p>
        {total > 0 && events.length + arcs.length + links.length + pressures.length === 0 && (
          <p className="text-ink-muted">Nothing matches “{query.trim()}”.</p>
        )}
        <Section key={`events:${needle}`} title="Events" rows={events} total={contents.events.length} />
        <Section key={`arcs:${needle}`} title="Arcs" rows={arcs} total={contents.arcs.length} />
        <Section key={`links:${needle}`} title="Causal links" rows={links} total={contents.links.length} />
        <Section key={`pressures:${needle}`} title="Inferred pressures" rows={pressures} total={contents.pressures.length} />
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
          <button type="button" onClick={onBranch} disabled={damaged.length > 0} className={SECONDARY_BUTTON} {...gated(versionAccess(isCurrent, making))}>
            Branch from version {version}…
          </button>
          {!isCurrent && (
            <button type="button" onClick={onRestore} disabled={damaged.length > 0} className={PRIMARY_BUTTON} {...gated(changing)}>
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
        <p role="status" className="sr-only">
          {foundLine}
        </p>
        {newCalendar && (
          <p className="text-ink-secondary">
            The graph has another calendar now. Each side’s dates are shown in its own, and restoring the version brings its calendar back.
          </p>
        )}
        {isCurrent && <p className="text-ink-secondary">This is the current version of {graphName ? quoted(graphName) : 'this graph'}.</p>}
        {damaged.length > 0 && (
          <DamagedNotice>
            {countNoun(damaged.length, 'record')} of version {version} can’t be read: {describeUnreadable(damaged, names)}.{' '}
            {damaged.length === 1 ? 'It is' : 'They are'} left out below, and the version can’t be {isCurrent ? '' : 'restored or '}
            branched from.
          </DamagedNotice>
        )}
        {damagedNow.length > 0 && (
          <DamagedNotice>
            {countNoun(damagedNow.length, 'record')} of the graph as it is now can’t be read: {describeUnreadable(damagedNow, names)}.{' '}
            {damagedNow.length === 1 ? 'It is' : 'They are'} left out of the differences.
          </DamagedNotice>
        )}
        {body}
      </div>
    </ModalBase>
  )
}
