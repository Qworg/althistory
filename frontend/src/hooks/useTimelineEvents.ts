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
 *   history and every stretch of it shows some of its events. Its key holds
 *   no count, so a write does not swap it for nothing while it reloads (the
 *   axis would shrink, then grow back);
 * - the window: the events of the stretch in view (`startTime`/`endTime` on
 *   the same route), fetched once zooming and panning pause, with half a
 *   stretch's margin either side so a small pan needs nothing new, and kept
 *   inside the span the timeline draws (an event found past it would widen
 *   the axis). None is fetched while the whole span is in view: that is the
 *   overview's. A stretch that holds more than a page is read as small pages
 *   spread evenly across it, from its first event in view to its last, and
 *   the timeline says how many of its events it draws (all it has loaded in
 *   that stretch: the overview's and the first page's count too);
 * - one wanted event (linked with `?event=`, or selected in another view)
 *   that none of those hold, fetched by its id.
 *
 * The app's own event writes patch the overview and windows in place
 * (`patchTimelineEvents`, in useAPI; a created event joins the overview, so
 * it is drawn at any zoom); anything else that invalidates the events
 * refetches them. The route takes no text search and one actor at a
 * time, so the filters still apply to what is loaded, as before.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { addInstantMs, compareInstants, msApart, toInstant } from '@althistory/calendar'
import { apiClient } from '@/services/api'
import type { Event, TimeRange } from '@/types'
import { queryKeys } from './useAPI'
import { useActiveGraphId } from './useGraphs'
import { useEvents, VIEW_EVENT_LIMIT } from './useEvents'

/** How long zooming and panning must pause before the window is fetched. */
export const WINDOW_SETTLE_MS = 300
/** Pages the overview is sampled with. */
export const SAMPLE_PAGES = 4
/** Pages a crowded stretch in view is sampled with: small, and evenly spread. */
export const CROWDED_PAGES = 10
/** The size of each of them: together, a page's worth. */
export const CROWDED_PAGE_SIZE = Math.ceil(VIEW_EVENT_LIMIT / CROWDED_PAGES)
/** A window's events are dropped this soon after the view leaves it. */
const WINDOW_GC_MS = 30_000

/** The overview: its events, and how many the graph holds. */
export interface TimelineSample {
  events: Event[]
  total: number
}

/** A window's events, and, when the stretch in view held more than were read, how many it held and were read. */
export interface TimelineWindow {
  events: Event[]
  inView: { total: number; loaded: number } | null
}

/** How much of a larger graph the timeline holds. */
export interface TimelineEventsCoverage {
  /** Every event of the graph. */
  total: number
  /** The events loaded (and so drawn, before the filters). */
  loaded: number
  /** The stretch in view, when it holds more events than were read of it: its events, those drawn, and whether the timeline zooms in further. */
  window: { total: number; loaded: number; atMaxZoom: boolean } | null
}

type Bounds = { startTime: string; endTime: string }
const boundsOf = (range: TimeRange): Bounds => ({ startTime: range.start.toISOString(), endTime: range.end.toISOString() })

/**
 * `pages` pages that together read about `budget` events of `[from, total)`
 * (of a window, when bounds are given), spread evenly by count: the first at
 * `from`, the last ending on the last event. `first`, when given, is the
 * page at `from` already read.
 */
async function pagesAcross(
  graphId: string | null,
  bounds: Bounds | null,
  from: number,
  total: number,
  pages: number,
  budget: number,
  signal: AbortSignal | undefined,
  first?: Event[]
): Promise<Event[]> {
  const rest = total - from
  if (rest <= 0) return []
  const size = Math.min(rest, Math.max(1, Math.ceil(budget / pages)))
  const offsets = new Set<number>()
  for (let i = 0; i < pages; i++) {
    offsets.add(from + (pages === 1 ? 0 : Math.round((i * (rest - size)) / (pages - 1))))
  }
  const read = await Promise.all(
    [...offsets].map((offset) =>
      offset === from && first
        ? first.slice(0, size)
        : apiClient.events
            .getPage({ limit: size, offset, ...(bounds ?? {}) }, { graphId: graphId ?? undefined, signal })
            .then((page) => page.events)
    )
  )
  return read.flat()
}

async function readSample(graphId: string | null, signal: AbortSignal | undefined): Promise<TimelineSample> {
  const head = await apiClient.events.getPage({ limit: 1, offset: 0 }, { graphId: graphId ?? undefined, signal })
  if (head.total <= VIEW_EVENT_LIMIT) return { events: [], total: head.total }
  const events = await pagesAcross(graphId, null, VIEW_EVENT_LIMIT, head.total, SAMPLE_PAGES, VIEW_EVENT_LIMIT, signal)
  return { events, total: head.total }
}

/**
 * The events of a window: the padded stretch whole when it holds a page or
 * less; else the stretch in view whole when it does; else small pages spread
 * evenly across the stretch in view. The stretch in view is first read as
 * the small page a crowded stretch starts with, so nothing read is dropped.
 */
async function readWindow(
  graphId: string | null,
  padded: TimeRange,
  view: TimeRange,
  signal: AbortSignal | undefined
): Promise<TimelineWindow> {
  const scope = { graphId: graphId ?? undefined, signal }
  const around = await apiClient.events.getPage({ limit: VIEW_EVENT_LIMIT, offset: 0, ...boundsOf(padded) }, scope)
  if (around.total <= around.events.length) return { events: around.events, inView: null }
  const bounds = boundsOf(view)
  const head = await apiClient.events.getPage({ limit: CROWDED_PAGE_SIZE, offset: 0, ...bounds }, scope)
  if (head.total <= head.events.length) return { events: [...around.events, ...head.events], inView: null }
  if (head.total <= VIEW_EVENT_LIMIT) {
    const rest = await apiClient.events.getPage(
      { limit: head.total - head.events.length, offset: head.events.length, ...bounds },
      scope
    )
    return { events: [...around.events, ...head.events, ...rest.events], inView: null }
  }
  // The padded read is not reused here: it is the oldest thousand of the
  // padded stretch, so what of it falls in view is one clump at the view's
  // start, the very thing the evenly spread pages are there to avoid.
  const events = await pagesAcross(graphId, bounds, 0, head.total, CROWDED_PAGES, VIEW_EVENT_LIMIT, signal, head.events)
  return { events, inView: { total: head.total, loaded: events.length } }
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

interface WindowRequest {
  padded: TimeRange
  view: TimeRange
  atMaxZoom: boolean
}

export function useTimelineEvents(wantedEventId: string | null) {
  const graphId = useActiveGraphId()
  const base = useEvents({ limit: VIEW_EVENT_LIMIT })
  const baseEvents = base.data
  // A full first page: there may be more. The overview says how many.
  const capped = (baseEvents?.length ?? 0) >= VIEW_EVENT_LIMIT

  const overview = useQuery({
    queryKey: queryKeys.events.sample(graphId),
    queryFn: ({ signal }) => readSample(graphId, signal),
    enabled: capped,
  })
  const sample = capped ? overview.data : undefined
  const beyond = sample !== undefined && sample.total > VIEW_EVENT_LIMIT
  const beyondRef = useRef(beyond)
  useEffect(() => {
    beyondRef.current = beyond
  }, [beyond])

  // The window: the visible range once it settles, padded; kept while the
  // visible range stays inside a window that was read whole.
  const [request, setRequest] = useState<WindowRequest | null>(null)
  const fetchedRef = useRef<{ request: WindowRequest; whole: boolean } | null>(null)
  const settleRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    // Another graph: its own history, from its own start, and no move of the
    // last graph's view still waiting to settle.
    if (settleRef.current !== null) clearTimeout(settleRef.current)
    settleRef.current = null
    fetchedRef.current = null
    setRequest(null)
  }, [graphId])
  useEffect(() => () => {
    if (settleRef.current !== null) clearTimeout(settleRef.current)
  }, [])

  const requestKey = request
    ? [request.padded.start, request.padded.end, request.view.start, request.view.end].map((d) => d.toISOString()).join('/')
    : null
  const windowQuery = useQuery({
    queryKey: queryKeys.events.window(graphId, requestKey),
    queryFn: ({ signal }) => readWindow(graphId, request!.padded, request!.view, signal),
    enabled: beyond && request !== null,
    gcTime: WINDOW_GC_MS,
    // The last window stays drawn while the next one loads, within one graph.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === queryKeys.events.window(graphId, null)[2] ? previous : undefined,
  })
  const windowData = beyond && request ? windowQuery.data : undefined
  useEffect(() => {
    if (request && windowData && !windowQuery.isPlaceholderData) {
      fetchedRef.current = { request, whole: windowData.inView === null }
    }
  }, [request, windowData, windowQuery.isPlaceholderData])

  const onVisibleRangeChange = useCallback(
    (range: TimeRange, bounds?: TimeRange | null, view?: { atMaxZoom: boolean }) => {
      if (settleRef.current !== null) clearTimeout(settleRef.current)
      settleRef.current = setTimeout(() => {
        settleRef.current = null
        // Not until the overview says the graph is larger than a page: the
        // span drawn before it is only the first page's.
        if (!beyondRef.current) return
        const visible = clampTo(range, bounds)
        if (!visible) return
        // The whole span in view: what is drawn is the overview's.
        if (bounds && within(bounds, visible)) {
          fetchedRef.current = null
          setRequest(null)
          return
        }
        const fetched = fetchedRef.current
        if (fetched && fetched.whole && within(visible, fetched.request.padded)) return
        setRequest({
          padded: clampTo(padded(visible), bounds) ?? visible,
          view: visible,
          atMaxZoom: view?.atMaxZoom ?? false,
        })
      }, WINDOW_SETTLE_MS)
    },
    []
  )

  const loadedIds = useMemo(() => {
    const ids = new Set<string>()
    for (const list of [baseEvents, sample?.events, windowData?.events]) for (const e of list ?? []) ids.add(e.id)
    return ids
  }, [baseEvents, sample, windowData])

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
    for (const list of [sample?.events, windowData?.events, wantedEvent ? [wantedEvent] : undefined, baseEvents]) {
      for (const event of list ?? []) byId.set(event.id, event)
    }
    return byTime(byId.values())
  }, [beyond, baseEvents, sample, windowData, wantedEvent])

  const coverage: TimelineEventsCoverage | null = useMemo(() => {
    if (!beyond || !sample) return null
    let window: TimelineEventsCoverage['window'] = null
    if (windowData?.inView && request) {
      // Every loaded event of the stretch is drawn, not only the window's.
      let drawn = 0
      for (const event of events ?? []) {
        const at = toInstant(event.timestamp)
        if (compareInstants(request.view.start, at) <= 0 && compareInstants(at, request.view.end) <= 0) drawn++
      }
      window = { total: Math.max(windowData.inView.total, drawn), loaded: drawn, atMaxZoom: request.atMaxZoom }
    }
    return { total: sample.total, loaded: events?.length ?? 0, window }
  }, [beyond, sample, events, windowData, request])

  return {
    /** The shared first page's query: its loading, error and refetch are the view's. */
    query: base,
    events,
    coverage,
    onVisibleRangeChange,
    /** The wanted event is still being looked for (its id is not among those loaded yet). */
    wantedPending: wantedMissing && (overview.isLoading || wanted.isFetching),
  }
}
