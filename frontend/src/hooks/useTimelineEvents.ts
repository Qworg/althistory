/**
 * The events the timeline draws, past the list route's thousand (#106).
 *
 * The list route sends at most a thousand events a page, oldest first, so a
 * larger graph used to end on the timeline at its thousandth event. Up to a
 * thousand nothing changes: the timeline draws the same list every view
 * shares. Past it, three more sources are merged in:
 *
 * - the overview: a few pages spread evenly (by count) over the rest of the
 *   history, the last ending on the newest event, so the axis spans the whole
 *   history and every stretch of it shows some of its events;
 * - the window: the events the timeline shows now (`startTime`/`endTime` on
 *   the same route), fetched once zooming and panning pause, with half a
 *   window's margin either side so a small pan needs nothing new. It is kept
 *   inside the span the timeline draws (`within`): an event found past that
 *   would widen the axis, and a wider axis resets the zoom. A window that
 *   itself holds more than a page is read as a page from its start and a
 *   sample over the rest, and the timeline says how many it draws;
 * - one wanted event (linked with `?event=`, or selected in another view)
 *   that none of those hold, fetched by its id.
 *
 * Every key is under `['events']`, so a write that invalidates the events
 * refreshes all of them. The route takes no text search and one actor at a
 * time, so the filters still apply to what is loaded, as before.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { addInstantMs, compareInstants, msApart, toInstant } from '@althistory/calendar'
import { apiClient, type EventPage } from '@/services/api'
import type { Event, TimeRange } from '@/types'
import { queryKeys, useEventSpan } from './useAPI'
import { useActiveGraphId } from './useGraphs'
import { useEvents, VIEW_EVENT_LIMIT } from './useEvents'

/** How long zooming and panning must pause before the window is fetched. */
export const WINDOW_SETTLE_MS = 300
/** Pages the overview, or the rest of a crowded window, is sampled with. */
export const SAMPLE_PAGES = 4

/** How much of a crowded part of the history the timeline holds. */
export interface TimelineEventsCoverage {
  /** Every event of the graph. */
  total: number
  /** The events loaded (and so drawn, before the filters). */
  loaded: number
  /** In the window last fetched, when it holds more than were read of it. */
  window: { total: number; loaded: number } | null
}

/**
 * Pages spread by count over the events `[from, total)` (of a window, when
 * one is given): `SAMPLE_PAGES` pages that together read about a page's worth,
 * the last ending on the newest event.
 */
async function samplePages(
  graphId: string | null,
  from: number,
  total: number,
  bounds: { startTime: string; endTime: string } | null
): Promise<Event[]> {
  const rest = total - from
  if (rest <= 0) return []
  const size = Math.min(rest, Math.ceil(VIEW_EVENT_LIMIT / SAMPLE_PAGES))
  const offsets = new Set<number>()
  for (let i = 1; i <= SAMPLE_PAGES; i++) {
    offsets.add(Math.max(from, from + Math.round((i * rest) / SAMPLE_PAGES) - size))
  }
  const pages = await Promise.all(
    [...offsets].map((offset) =>
      apiClient.events.getPage({ limit: size, offset, ...(bounds ?? {}) }, { graphId: graphId ?? undefined })
    )
  )
  return pages.flatMap((page) => page.events)
}

/** A window's events: a page from its start, and a sample over the rest when it holds more. */
async function windowEvents(graphId: string | null, bounds: { startTime: string; endTime: string }): Promise<EventPage> {
  const head = await apiClient.events.getPage(
    { limit: VIEW_EVENT_LIMIT, offset: 0, ...bounds },
    { graphId: graphId ?? undefined }
  )
  if (head.total <= head.events.length) return head
  const rest = await samplePages(graphId, head.events.length, head.total, bounds)
  return { events: [...head.events, ...rest], total: head.total }
}

/** The visible range with half its width either side, kept inside what an instant can be. */
function padded(range: TimeRange): TimeRange {
  const half = msApart(range.start, range.end) / 2
  if (!Number.isFinite(half) || half <= 0) return range
  const start = addInstantMs(range.start, -half)
  const end = addInstantMs(range.end, half)
  return {
    start: Number.isNaN(start.getTime()) ? range.start : start,
    end: Number.isNaN(end.getTime()) ? range.end : end,
  }
}

const within = (inner: TimeRange, outer: TimeRange) =>
  compareInstants(outer.start, inner.start) <= 0 && compareInstants(inner.end, outer.end) <= 0

/** `range` cut to `bounds`; null when the two do not meet. */
function clampTo(range: TimeRange, bounds: TimeRange | null | undefined): TimeRange | null {
  if (!bounds) return range
  const start = compareInstants(range.start, bounds.start) < 0 ? bounds.start : range.start
  const end = compareInstants(range.end, bounds.end) > 0 ? bounds.end : range.end
  return compareInstants(start, end) < 0 ? { start, end } : null
}

/** Oldest first, each timestamp read once. */
function byTime(events: Iterable<Event>): Event[] {
  return [...events]
    .map((event) => ({ event, at: toInstant(event.timestamp) }))
    .sort((a, b) => compareInstants(a.at, b.at))
    .map(({ event }) => event)
}

export function useTimelineEvents(wantedEventId: string | null) {
  const graphId = useActiveGraphId()
  const base = useEvents({ limit: VIEW_EVENT_LIMIT })
  const baseEvents = base.data
  // A full first page: there may be more. The span says how many.
  const capped = (baseEvents?.length ?? 0) >= VIEW_EVENT_LIMIT
  const span = useEventSpan({ enabled: capped })
  const total = capped ? span.data?.total ?? null : null
  const beyond = total !== null && total > VIEW_EVENT_LIMIT

  const overview = useQuery({
    queryKey: queryKeys.events.sample(graphId, total ?? 0),
    queryFn: () => samplePages(graphId, VIEW_EVENT_LIMIT, total ?? 0, null),
    enabled: beyond,
  })

  // The window: the visible range once it settles, padded; kept while the
  // visible range stays inside a window that was read whole.
  const [windowRange, setWindowRange] = useState<TimeRange | null>(null)
  const windowRef = useRef<{ range: TimeRange; whole: boolean } | null>(null)
  const settleRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    // Another graph: its own history, from its own start.
    windowRef.current = null
    setWindowRange(null)
  }, [graphId])
  useEffect(() => () => {
    if (settleRef.current !== null) clearTimeout(settleRef.current)
  }, [])

  const bounds = windowRange
    ? { startTime: windowRange.start.toISOString(), endTime: windowRange.end.toISOString() }
    : null
  const windowQuery = useQuery({
    queryKey: queryKeys.events.window(graphId, bounds?.startTime ?? null, bounds?.endTime ?? null),
    queryFn: () => windowEvents(graphId, bounds!),
    enabled: beyond && bounds !== null,
    // The last window stays drawn while the next one loads, within one graph.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === queryKeys.events.window(graphId, null, null)[2] ? previous : undefined,
  })
  const windowData = beyond && windowRange ? windowQuery.data : undefined
  useEffect(() => {
    if (windowRange && windowData && !windowQuery.isPlaceholderData) {
      windowRef.current = { range: windowRange, whole: windowData.total <= windowData.events.length }
    }
  }, [windowRange, windowData, windowQuery.isPlaceholderData])

  const onVisibleRangeChange = useCallback((range: TimeRange, bounds?: TimeRange | null) => {
    if (settleRef.current !== null) clearTimeout(settleRef.current)
    settleRef.current = setTimeout(() => {
      settleRef.current = null
      const visible = clampTo(range, bounds)
      if (!visible) return
      const fetched = windowRef.current
      if (fetched && fetched.whole && within(visible, fetched.range)) return
      setWindowRange(clampTo(padded(visible), bounds))
    }, WINDOW_SETTLE_MS)
  }, [])

  const loadedIds = useMemo(() => {
    const ids = new Set<string>()
    for (const list of [baseEvents, overview.data, windowData?.events]) for (const e of list ?? []) ids.add(e.id)
    return ids
  }, [baseEvents, overview.data, windowData])

  const wantedMissing = capped && !!wantedEventId && !loadedIds.has(wantedEventId)
  const wanted = useQuery({
    queryKey: queryKeys.events.detail(graphId, wantedEventId ?? ''),
    queryFn: () => apiClient.events.getById(wantedEventId!, { graphId: graphId ?? undefined }),
    enabled: wantedMissing,
    retry: false,
  })
  const wantedEvent = wantedMissing ? wanted.data : undefined

  const events = useMemo(() => {
    if (!beyond && !wantedEvent) return baseEvents
    const byId = new Map<string, Event>()
    // The shared first page last, so its copy of an event wins.
    for (const list of [overview.data, windowData?.events, wantedEvent ? [wantedEvent] : undefined, baseEvents]) {
      for (const event of list ?? []) byId.set(event.id, event)
    }
    return byTime(byId.values())
  }, [beyond, baseEvents, overview.data, windowData, wantedEvent])

  const coverage: TimelineEventsCoverage | null = useMemo(() => {
    if (!capped) return null
    const loaded = events?.length ?? 0
    return {
      total: total ?? loaded,
      loaded,
      window: windowData && windowData.total > windowData.events.length
        ? { total: windowData.total, loaded: windowData.events.length }
        : null,
    }
  }, [capped, events, total, windowData])

  return {
    /** The shared first page's query: its loading, error and refetch are the view's. */
    query: base,
    events,
    coverage,
    onVisibleRangeChange,
    /** The wanted event is still being looked for (its id is not among those loaded yet). */
    wantedPending: wantedMissing && (span.isLoading || wanted.isFetching),
  }
}
