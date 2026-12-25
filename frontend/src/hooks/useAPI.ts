import { 
  useQuery, 
  useMutation, 
  useQueryClient,
  UseQueryOptions,
  UseMutationOptions
} from '@tanstack/react-query'
import type { QueryClient } from '@tanstack/react-query'
import { compareInstants, toInstant } from '@althistory/calendar'
import { apiClient, APIError, type EventPage, type EventSpan, type GraphScope } from '@/services/api'
import { getTabGraphId } from '@/services/activeGraph'
import { isTimelinePage, notePatchedEvent, outsideTimelinePages } from '@/services/timelinePages'
import { eventFilterOfKey, matchesEventFilter, type ServerEventFilter } from '@/services/eventFilter'
import type { TimelineSample, TimelineWindow } from './useTimelineEvents'
import { useActiveGraphId, graphKeys } from './useGraphs'
import { applyMetadataPatch, toMetadataPatch } from '@/offline/metadataPatch'
import { submitMutation, type OfflineWriteOutcome } from '@/offline/offlineSync'
import { sendInTurn } from '@/offline/onTheWay'
import { useGlobalStore } from '@/stores/globalStore'
import { 
  Event, 
  Arc, 
  CausalRelationship, 
  InferredPressure,
  CreateEventRequest,
  UpdateEventRequest,
  CreateArcRequest,
  UpdateArcRequest,
  CausalRelationshipData,
  EventFilters,
  ArcFilters,
  CausalPath,
  CausalSuggestion,
  CopyResult,
  DeletedArc,
  RestoredEvent,
  EntityFilter,
  TimeRange
} from '@/types'

import { CAUSAL_QUERY_KEY } from './causalQueryKey'

/**
 * The entity writes run whatever React Query thinks of the connection. Under
 * its default (`'online'`) a mutation started after the browser fired
 * `offline` was paused before `mutationFn` ran, so an event or arc write never
 * reached `submitMutation` (and the offline queue), and a causal-link write
 * hung instead of failing. Set here as well as in the app's client defaults,
 * so the hooks behave the same under any `QueryClient`.
 */
const WRITE_NETWORK_MODE = 'always' as const

/** A graph as a query key part: the id, or '' for "no graph open". */
type GraphKey = string | null | undefined
const graphPart = (graphId: GraphKey) => graphId ?? ''

// Query keys for React Query.
//
// Every key for a graph's contents carries the graph (#64): the request names
// the same graph (`X-Graph-Id`), so two graphs never share a cache entry, and a
// switch shows the new graph loading rather than the old graph's data.
export const queryKeys = {
  events: {
    all: ['events'] as const,
    lists: () => [...queryKeys.events.all, 'list'] as const,
    list: (graphId: GraphKey, filters?: EventFilters) => [...queryKeys.events.lists(), graphPart(graphId), filters] as const,
    details: () => [...queryKeys.events.all, 'detail'] as const,
    detail: (graphId: GraphKey, id: string) => [...queryKeys.events.details(), graphPart(graphId), id] as const,
    span: (graphId: GraphKey) => [...queryKeys.events.all, 'span', graphPart(graphId)] as const,
    /**
     * Pages spread across all of a graph's events past the first page (the
     * timeline's overview, #106); with a filter (`eventFilterKey`), across
     * the events it matches, from the first.
     */
    sample: (graphId: GraphKey, filter?: string | null) =>
      filter ? ([...queryKeys.events.all, 'sample', graphPart(graphId), filter] as const) : ([...queryKeys.events.all, 'sample', graphPart(graphId)] as const),
    /** The events of a stretch of time (the timeline's window, #106), by the stretch read, and the filter, if any. */
    window: (graphId: GraphKey, stretch: string | null, filter?: string | null) =>
      filter
        ? ([...queryKeys.events.all, 'window', graphPart(graphId), stretch, filter] as const)
        : ([...queryKeys.events.all, 'window', graphPart(graphId), stretch] as const),
    /** How many events each stretch of a history holds, over the whole of it or a stretch, under the filter, if any (#171). */
    periods: (graphId: GraphKey, stretch: string | null, filter?: string | null) =>
      [...queryKeys.events.all, 'periods', graphPart(graphId), stretch ?? 'whole', filter ?? null] as const,
    /** The first of a graph's events that hold a text, for the search field's suggestions (#171). */
    suggestions: (graphId: GraphKey, q: string) => [...queryKeys.events.all, 'suggestions', graphPart(graphId), q] as const,
    /** The names of a graph's events, the most involved first (`GET /events/stats/actors`, #106). */
    actors: (graphId: GraphKey, q?: string) => [...queryKeys.events.all, 'actors', graphPart(graphId), q ?? ''] as const,
    /** One actor's events, oldest first, a page each, under the filters given (#106). */
    involving: (graphId: GraphKey, name: string, filter: string | null) =>
      [...queryKeys.events.all, 'involving', graphPart(graphId), name, filter] as const,
  },
  arcs: {
    all: ['arcs'] as const,
    lists: () => [...queryKeys.arcs.all, 'list'] as const,
    list: (graphId: GraphKey, filters?: ArcFilters) => [...queryKeys.arcs.lists(), graphPart(graphId), filters] as const,
    details: () => [...queryKeys.arcs.all, 'detail'] as const,
    detail: (graphId: GraphKey, id: string) => [...queryKeys.arcs.details(), graphPart(graphId), id] as const,
  },
  causal: {
    all: CAUSAL_QUERY_KEY,
    relationships: (graphId: GraphKey) => [...queryKeys.causal.all, 'relationships', graphPart(graphId)] as const,
    chains: (graphId: GraphKey, startEventId: string, maxDepth?: number) => [...queryKeys.causal.all, 'chains', graphPart(graphId), startEventId, maxDepth] as const,
    suggestions: (graphId: GraphKey, eventId: string) => [...queryKeys.causal.all, 'suggestions', graphPart(graphId), eventId] as const,
  },
  inference: {
    all: ['inference'] as const,
    // The graph is part of the key: the backend scopes the request to the
    // active graph, so two graphs must not share a cache entry.
    pressures: (graphId?: string | null, filters?: unknown) =>
      [...queryKeys.inference.all, 'pressures', graphId ?? '', filters ?? {}] as const,
  },
  graph: {
    all: ['graph'] as const,
    copyStatus: (id: string) => [...queryKeys.graph.all, 'copyStatus', id] as const,
  }
} as const

// Event hooks
export function useEvents(filters?: EventFilters, options?: Omit<UseQueryOptions<Event[], APIError>, 'queryKey' | 'queryFn'>) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: queryKeys.events.list(graphId, filters),
    queryFn: () => apiClient.events.getAll(filters, { graphId }),
    staleTime: 5 * 60 * 1000, // 5 minutes
    ...options
  })
}

/**
 * The open graph's first and last events, and how many it holds: the span the
 * time-range presets cover. Not the event list, which stops at a thousand.
 */
export function useEventSpan(options?: Omit<UseQueryOptions<EventSpan, APIError>, 'queryKey' | 'queryFn'>) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: queryKeys.events.span(graphId),
    queryFn: () => apiClient.events.getSpan({ graphId }),
    staleTime: 5 * 60 * 1000,
    ...options
  })
}

export function useEvent(id: string, options?: Omit<UseQueryOptions<Event, APIError>, 'queryKey' | 'queryFn'>) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: queryKeys.events.detail(graphId, id),
    queryFn: () => apiClient.events.getById(id, { graphId }),
    enabled: !!id,
    ...options
  })
}

/** An event write the app made itself, as the timeline's pages take it. */
export type TimelineEventChange =
  | { kind: 'create' | 'update'; event: Event }
  | { kind: 'delete'; id: string }

const between = (event: Event, start: string, end: string) => {
  const at = toInstant(event.timestamp)
  return compareInstants(toInstant(start), at) <= 0 && compareInstants(at, toInstant(end)) <= 0
}

/**
 * The overview with a write applied. `counted`: its total moves with the
 * write (not for a read made after it, whose total already holds it).
 * `heldBefore`: it held the event before the write, so it keeps it.
 *
 * A filtered overview (`filter`, #106) holds only events the filter matches:
 * an event joins it when the write makes it match, and leaves it when the
 * write makes it stop; its total counts the matches, so it is 'unknown' when
 * nothing says whether an event it does not hold matched before (`before`:
 * where another page held it).
 */
function sampleWith(
  sample: TimelineSample,
  change: TimelineEventChange,
  counted: boolean,
  heldBefore: boolean,
  filter: ServerEventFilter | null = null,
  before?: Event
): TimelineSample | 'unknown' {
  const id = change.kind === 'delete' ? change.id : change.event.id
  const held = sample.events.some((e) => e.id === id)
  const rest = sample.events.filter((e) => e.id !== id)
  if (filter) {
    const after = change.kind === 'delete' ? null : change.event
    const matchesNow = !!after && matchesEventFilter(after, filter)
    // Whether its total counted the event before the write: held (a read of a
    // created event got there first), else never for a new event, else as
    // its last known copy matched.
    const matchedBefore =
      held || heldBefore ? true : change.kind === 'create' ? false : before ? matchesEventFilter(before, filter) : undefined
    if (counted && matchedBefore === undefined) return 'unknown'
    const events = matchesNow && after ? [...rest, after] : rest
    const shift = !counted ? 0 : (matchesNow ? 1 : 0) - (matchedBefore ? 1 : 0)
    return { events, total: sample.total + shift }
  }
  const keeps = change.kind !== 'delete' && (held || heldBefore || change.kind === 'create')
  const events = keeps ? [...rest, change.event] : rest
  const shift = !counted ? 0 : change.kind === 'create' && !held ? 1 : change.kind === 'delete' ? -1 : 0
  return { events, total: sample.total + shift }
}

/**
 * A window with a write applied, by the stretch its key names: null when
 * the write does not touch it, 'unknown' when it is crowded and nothing says
 * whether the event was in its view before (`before`: where another page
 * held it). `counted` as for the overview.
 */
function windowWith(
  window: TimelineWindow,
  stretch: unknown,
  change: TimelineEventChange,
  before: Event | undefined,
  counted: boolean,
  filter: ServerEventFilter | null = null
): TimelineWindow | null | 'unknown' {
  // The key's stretch part is the stretch read: padded start/end, then the view's.
  const [paddedStart, paddedEnd, viewStart, viewEnd] = String(stretch ?? '').split('/')
  if (!paddedStart || !paddedEnd) return null
  const id = change.kind === 'delete' ? change.id : change.event.id
  const after = change.kind === 'delete' ? null : change.event
  // A filtered window (#106) holds, and counts, only the events its filter matches.
  const fits = (e: Event | null | undefined) => !!e && (!filter || matchesEventFilter(e, filter))
  const inStretch = (e: Event | null | undefined) => fits(e) && between(e!, paddedStart, paddedEnd)
  const inView = (e: Event | null | undefined) => fits(e) && !!viewStart && !!viewEnd && between(e!, viewStart, viewEnd)
  const heldCopy = window.events.find((e) => e.id === id)
  // Where it was: as held here; else, for a created event, nowhere yet.
  const was = heldCopy ?? (change.kind === 'create' ? null : before)
  if (counted && window.inView && was === undefined) return 'unknown'
  const joins = inStretch(after)
  const shift = counted && window.inView ? (inView(after) ? 1 : 0) - (inView(was) ? 1 : 0) : 0
  if (!heldCopy && !joins && shift === 0) return null
  const events = [...window.events.filter((e) => e.id !== id), ...(joins && after ? [after] : [])]
  const loadedShift = (joins && inView(after) ? 1 : 0) - (inView(heldCopy) ? 1 : 0)
  const inViewNow = window.inView && { total: window.inView.total + shift, loaded: window.inView.loaded + loadedShift }
  return { ...window, events, inView: inViewNow }
}

/**
 * The timeline's pages past the first (its overview and windows, see
 * useTimelineEvents) take the app's own event writes in place: refetching
 * every one of them for one write cost a dozen requests (#106). A created
 * event joins the overview (so it is drawn at any zoom, the whole history
 * included) and the windows whose stretch holds it; an edited one is
 * replaced where it is held, and leaves or joins a window its new date takes
 * it out of or into; a deleted one leaves. A page already holding a created
 * event (a read got there first) is not counted twice. Only the pages of
 * the graph the write went to, which may no longer be the one open.
 *
 * A page being read as the write lands may have been read before the write,
 * and that read would overwrite the patch: it is called off, the page as it
 * was is patched (so nothing moves back meanwhile), and it is read again.
 * The overview is a sample, so that new read need not hold the event (nor
 * a window its new place): once a read of the page succeeds (this one, or
 * one the live feed's echo started in its stead) the write is applied to it
 * again, its counts left as read. So is a crowded window that cannot tell
 * where an event it never loaded was. The write is noted (so that its echo
 * leaves the pages be) only once every page has taken it.
 */
export function patchTimelineEvents(queryClient: QueryClient, change: TimelineEventChange, graphId: string | null): void {
  const graph = graphPart(graphId)
  const id = change.kind === 'delete' ? change.id : change.event.id
  // This write is the event's latest: one re-applied later must still be.
  const seq = ++writeCount
  const writeKey = `${graph}\u0000${id}`
  latestWrite.set(writeKey, seq)
  const isLatest = () => latestWrite.get(writeKey) === seq
  const cache = queryClient.getQueryCache()
  const pages = cache.findAll({ queryKey: queryKeys.events.all, predicate: (q) => isTimelinePage(q) && q.queryKey[2] === graph })

  // Where the event was before the write, for a window that did not load it.
  let before: Event | undefined
  if (change.kind !== 'create') {
    for (const query of cache.findAll({ queryKey: queryKeys.events.all })) {
      if (query.queryKey[2] !== graph) continue
      const data = query.state.data as Event | Event[] | TimelineSample | TimelineWindow | { pages: EventPage[] } | undefined
      const list = Array.isArray(data)
        ? data
        : !data || typeof data !== 'object'
          ? undefined
          : 'events' in data
            ? data.events
            : 'pages' in data
              ? data.pages.flatMap((page) => page.events) // an actor's pages (useActorEvents)
              : [data as Event]
      before = list?.find((e) => e.id === id)
      if (before) break
    }
  }

  /** The page's data with the write applied, under its filter; undefined when it is unchanged or cannot tell. */
  const applied = (key: readonly unknown[], data: unknown, counted: boolean, heldBefore: boolean) => {
    if (!data) return undefined
    const next =
      key[1] === 'sample'
        ? sampleWith(data as TimelineSample, change, counted, heldBefore, eventFilterOfKey(key[3]), before)
        : windowWith(data as TimelineWindow, key[3], change, before, counted, eventFilterOfKey(key[4]))
    return next === null || next === 'unknown' ? undefined : next
  }

  const rereads: Promise<boolean>[] = []
  for (const query of pages) {
    const key = query.queryKey
    const data = query.state.data
    const heldBefore = key[1] === 'sample' && !!(data as TimelineSample | undefined)?.events.some((e) => e.id === id)
    const unknown =
      !!data &&
      (key[1] === 'window'
        ? windowWith(data as TimelineWindow, key[3], change, before, true, eventFilterOfKey(key[4])) === 'unknown'
        : sampleWith(data as TimelineSample, change, true, heldBefore, eventFilterOfKey(key[3]), before) === 'unknown')
    if (query.state.fetchStatus === 'idle' && !unknown) {
      const next = applied(key, data, true, heldBefore)
      if (next) queryClient.setQueryData(key, next)
      continue
    }
    rereads.push(rereadWith(queryClient, key, () => applied(key, query.state.data, false, heldBefore), () => applied(key, query.state.data, true, heldBefore), isLatest))
  }

  // The live feed's echo of this write need not refetch the pages again.
  if (!graphId) return
  if (rereads.length === 0) {
    notePatchedEvent(graphId, id)
    return
  }
  void Promise.all(rereads).then((took) => {
    if (took.every(Boolean)) notePatchedEvent(graphId, id)
  })
}

/** Each event's latest write the pages took, by graph and id: an older one is never applied over it. */
const latestWrite = new Map<string, number>()
let writeCount = 0

/**
 * Read a page again, after the write: the read under way (begun, perhaps,
 * before the write) is called off and the page as it was is patched
 * (`meanwhile`), then, once a read succeeds, the write is applied to what it
 * read, counts as read (`settle`). True once applied. False if the read
 * failed, was called off with none after it (the timeline closed, another
 * graph opened), or the page went; or if a later write to the event came
 * first, which is then the one the page holds and the one noted.
 */
async function rereadWith(
  queryClient: QueryClient,
  key: readonly unknown[],
  settle: () => unknown,
  meanwhile: () => unknown,
  isLatest: () => boolean
): Promise<boolean> {
  const cache = queryClient.getQueryCache()
  const query = cache.find({ queryKey: key, exact: true })
  if (!query) return false
  await queryClient.cancelQueries({ queryKey: key, exact: true })
  if (!isLatest()) return false
  // Whatever read succeeds from here on began after the write.
  const settled = new Promise<boolean>((resolve) => {
    const stop = cache.subscribe((event) => {
      if (event.query !== query) return
      if (event.type === 'removed') {
        stop()
        resolve(false)
        return
      }
      if (event.type !== 'updated') return
      const { action } = event
      if (action.type === 'success' && !action.manual) {
        stop()
        if (!isLatest()) {
          resolve(false)
          return
        }
        const next = settle()
        if (next) queryClient.setQueryData(key, next)
        resolve(true)
      } else if (action.type === 'error' || (action.type === 'setState' && query.state.fetchStatus === 'idle')) {
        // Failed, or called off with no read after it: a read much later
        // must not bring this write back over whatever came since.
        stop()
        resolve(false)
      }
    })
  })
  const now = meanwhile()
  if (now) queryClient.setQueryData(key, now)
  void queryClient.refetchQueries({ queryKey: key, exact: true, type: 'all' })
  return settled
}

/**
 * The graph each event write went to, by its outcome: the pages patched are
 * that graph's, even if another was opened while the write was on its way.
 */
const graphOfWrite = new WeakMap<object, string | null>()
async function sentTo<T extends object>(graph: GraphKey, write: () => Promise<T>): Promise<T> {
  const graphId = graph ?? getTabGraphId()
  const outcome = await write()
  graphOfWrite.set(outcome, graphId)
  return outcome
}
const writtenGraph = (outcome: object) => (graphOfWrite.has(outcome) ? graphOfWrite.get(outcome) ?? null : getTabGraphId())

/**
 * The graph a write is for: the one its form, drag or undo entry was made on
 * (#156). Left out, the one the tab has open when it is sent, which may have
 * become another since.
 */
export interface WriteScope {
  graphId?: string | null
}
/** What names the graph in the API call: nothing when the write names none. */
const scopeOf = (graphId: GraphKey, calendar?: GraphScope['calendar']): [] | [GraphScope] =>
  graphId ? [{ graphId, ...(calendar === undefined ? {} : { calendar }) }] : []
const queuedFor = (graphId: GraphKey) => (graphId ? { graphId } : {})
/**
 * The name of the event or arc `id`, where any page read so far holds it: a
 * write to it that has to wait offline is then known by it, not by its id.
 */
function labelled(queryClient: QueryClient, root: readonly unknown[], id: string): { label?: string } {
  for (const query of queryClient.getQueryCache().findAll({ queryKey: [...root] })) {
    const data = query.state.data as { events?: unknown; pages?: unknown } | unknown[] | undefined
    const pages = Array.isArray(data) ? [data] : Array.isArray(data?.pages) ? data.pages : [data]
    for (const page of pages) {
      const list: unknown = Array.isArray(page) ? page : ((page as { events?: unknown } | undefined)?.events ?? [page])
      if (!Array.isArray(list)) continue
      const item = (list as ({ id?: unknown; name?: unknown; description?: unknown } | undefined)[]).find((e) => e?.id === id)
      const label = item?.name ?? item?.description
      if (typeof label === 'string' && label) return { label }
    }
  }
  return {}
}
/** What a delete takes: an id, or the id and its graph. */
export type DeleteTarget = string | ({ id: string } & WriteScope)
/** What a restore takes: the same as a delete. */
export type RestoreTarget = DeleteTarget
const targetOf = (target: DeleteTarget) => (typeof target === 'string' ? { id: target, graphId: undefined } : target)

export function useCreateEvent(options?: UseMutationOptions<OfflineWriteOutcome<Event>, Error, CreateEventRequest & WriteScope>) {
  const queryClient = useQueryClient()

  return useMutation({
    // Offline-aware: an event create made while offline is persisted in the
    // durable queue and replayed on reconnect, instead of being lost. See
    // src/offline/README.md.
    mutationFn: ({ graphId, ...data }: CreateEventRequest & WriteScope) =>
      sentTo(graphId, () =>
        submitMutation<Event>(
          { method: 'POST', url: '/events', body: data, ...queuedFor(graphId) },
          { send: () => apiClient.events.create(data, ...scopeOf(graphId)) },
        ),
      ),
    onSuccess: (outcome) => {
      // A queued write has no server entity yet: it must not be shown as if
      // the server had accepted it.
      if (outcome.delivery === 'queued') return

      // The views read the graph's events from these queries alone (#95):
      // the timeline's pages take the event in place, the rest read again.
      patchTimelineEvents(queryClient, { kind: 'create', event: outcome.value }, writtenGraph(outcome))
      queryClient.invalidateQueries({ queryKey: queryKeys.events.all, predicate: outsideTimelinePages })
      // Every write is a new version: refresh the graph's metadata and version head
      queryClient.invalidateQueries({ queryKey: graphKeys.all })
    },
    networkMode: WRITE_NETWORK_MODE,
    ...options
  })
}

/**
 * An event update. The server replaces `metadata` whole, so a change to some
 * of its keys says which in `metadataPatch` (`undefined` removes one): they
 * are put onto the metadata the event has as the write is sent, or as it is
 * replayed if it was made offline. `data.metadata`, made from the copy held, is
 * then never sent; an event that cannot be read refuses the write.
 */
export interface EventUpdate extends WriteScope {
  id: string
  data: UpdateEventRequest
  metadataPatch?: Record<string, unknown>
}

export function useUpdateEvent(options?: UseMutationOptions<OfflineWriteOutcome<Event>, Error, EventUpdate>) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ id, data: given, graphId, metadataPatch }: EventUpdate) => {
      const patch = metadataPatch && toMetadataPatch(metadataPatch)
      const data = { ...given }
      if (patch) delete data.metadata
      const edit = { entityKey: `event:${id}`, graphId: graphId ?? getTabGraphId(), body: data, ...(patch ? { metadataPatch: patch } : {}) }
      return sentTo(graphId, () => sendInTurn(edit, (goesOut, calendar) =>
        submitMutation<Event>(
          {
            method: 'PUT',
            url: `/events/${id}`,
            body: data,
            calendar,
            ...(patch ? { metadataPatch: patch } : {}),
            entityKey: `event:${id}`,
            ...labelled(queryClient, queryKeys.events.all, id),
            ...queuedFor(graphId),
          },
          {
            send: async () => {
              if (!patch) {
                goesOut()
                return apiClient.events.update(id, data, ...scopeOf(graphId, calendar))
              }
              const stored = await apiClient.events.getById(id, ...scopeOf(graphId))
              const metadata = applyMetadataPatch(stored.metadata, patch)
              goesOut()
              return apiClient.events.update(id, { ...data, metadata }, ...scopeOf(graphId, calendar))
            },
          },
        ),
      ))
    },
    onSuccess: (outcome) => {
      if (outcome.delivery === 'queued') return

      // Patch the timeline's pages, read the other event queries again
      patchTimelineEvents(queryClient, { kind: 'update', event: outcome.value }, writtenGraph(outcome))
      queryClient.invalidateQueries({ queryKey: queryKeys.events.all, predicate: outsideTimelinePages })
      queryClient.invalidateQueries({ queryKey: queryKeys.causal.all })

      // Every write is a new version: refresh the graph's metadata and version head
      queryClient.invalidateQueries({ queryKey: graphKeys.all })
    },
    networkMode: WRITE_NETWORK_MODE,
    ...options
  })
}

export function useDeleteEvent(options?: UseMutationOptions<OfflineWriteOutcome<void>, Error, DeleteTarget>) {
  const queryClient = useQueryClient()
  const deselectEvent = useGlobalStore(state => state.deselectEvent)

  return useMutation({
    mutationFn: (target: DeleteTarget) => {
      const { id, graphId } = targetOf(target)
      return sentTo(graphId, () =>
        submitMutation<void>(
          { method: 'DELETE', url: `/events/${id}`, entityKey: `event:${id}`, ...labelled(queryClient, queryKeys.events.all, id), ...queuedFor(graphId) },
          { send: () => apiClient.events.delete(id, ...scopeOf(graphId)) },
        ),
      )
    },
    onSuccess: (outcome, target) => {
      if (outcome.delivery === 'queued') return
      const { id } = targetOf(target)

      // A deleted event is selected nowhere
      deselectEvent(id)

      // Patch the timeline's pages, read the other event queries again
      patchTimelineEvents(queryClient, { kind: 'delete', id }, writtenGraph(outcome))
      queryClient.invalidateQueries({ queryKey: queryKeys.events.all, predicate: outsideTimelinePages })
      queryClient.invalidateQueries({ queryKey: queryKeys.causal.all })

      // Every write is a new version: refresh the graph's metadata and version head
      queryClient.invalidateQueries({ queryKey: graphKeys.all })
    },
    networkMode: WRITE_NETWORK_MODE,
    ...options
  })
}

/**
 * Take back an event's deletion: it returns under the same id, with its links.
 * Not queued offline: what comes back depends on what the graph holds then.
 */
export function useRestoreEvent(options?: UseMutationOptions<RestoredEvent, Error, RestoreTarget>) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: (target: RestoreTarget) => {
      const { id, graphId } = targetOf(target)
      return sentTo(graphId, () => apiClient.events.restore(id, ...scopeOf(graphId)))
    },
    onSuccess: (restored) => {
      patchTimelineEvents(queryClient, { kind: 'create', event: restored.event }, writtenGraph(restored))
      queryClient.invalidateQueries({ queryKey: queryKeys.events.all, predicate: outsideTimelinePages })
      queryClient.invalidateQueries({ queryKey: queryKeys.causal.all })
      queryClient.invalidateQueries({ queryKey: graphKeys.all })
    },
    onError: (error) => {
      // It is in the graph already, so what this page shows is older than that.
      if (!(error instanceof APIError) || error.status !== 409) return
      queryClient.invalidateQueries({ queryKey: queryKeys.events.all })
      queryClient.invalidateQueries({ queryKey: queryKeys.causal.all })
    },
    networkMode: WRITE_NETWORK_MODE,
    ...options
  })
}

// Arc hooks
export function useArcs(filters?: ArcFilters, options?: Omit<UseQueryOptions<Arc[], APIError>, 'queryKey' | 'queryFn'>) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: queryKeys.arcs.list(graphId, filters),
    queryFn: () => apiClient.arcs.getAll(filters, { graphId }),
    staleTime: 5 * 60 * 1000, // 5 minutes
    ...options
  })
}

export function useArc(id: string, options?: Omit<UseQueryOptions<Arc, APIError>, 'queryKey' | 'queryFn'>) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: queryKeys.arcs.detail(graphId, id),
    queryFn: () => apiClient.arcs.getById(id, { graphId }),
    enabled: !!id,
    ...options
  })
}

export function useCreateArc(options?: UseMutationOptions<OfflineWriteOutcome<Arc>, Error, CreateArcRequest & WriteScope>) {
  const queryClient = useQueryClient()

  return useMutation({
    // Offline-aware, like the event hooks above.
    mutationFn: ({ graphId, ...data }: CreateArcRequest & WriteScope) =>
      submitMutation<Arc>(
        { method: 'POST', url: '/arcs', body: data, ...queuedFor(graphId) },
        { send: () => apiClient.arcs.create(data, ...scopeOf(graphId)) },
      ),
    onSuccess: (outcome) => {
      if (outcome.delivery === 'queued') return

      // The views read the graph's arcs from these queries alone (#95)
      queryClient.invalidateQueries({ queryKey: queryKeys.arcs.all })
      // Every write is a new version: refresh the graph's metadata and version head
      queryClient.invalidateQueries({ queryKey: graphKeys.all })
    },
    networkMode: WRITE_NETWORK_MODE,
    ...options
  })
}

export function useUpdateArc(options?: UseMutationOptions<OfflineWriteOutcome<Arc>, Error, { id: string; data: UpdateArcRequest } & WriteScope>) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ id, data, graphId }: { id: string; data: UpdateArcRequest } & WriteScope) =>
      sendInTurn({ entityKey: `arc:${id}`, graphId: graphId ?? getTabGraphId(), body: data }, (goesOut, calendar) =>
        submitMutation<Arc>(
          { method: 'PUT', url: `/arcs/${id}`, body: data, calendar, entityKey: `arc:${id}`, ...labelled(queryClient, queryKeys.arcs.all, id), ...queuedFor(graphId) },
          {
            send: () => {
              goesOut()
              return apiClient.arcs.update(id, data, ...scopeOf(graphId, calendar))
            },
          },
        ),
      ),
    onSuccess: (outcome) => {
      if (outcome.delivery === 'queued') return

      // The arcs are read again
      queryClient.invalidateQueries({ queryKey: queryKeys.arcs.all })
      // Every write is a new version: refresh the graph's metadata and version head
      queryClient.invalidateQueries({ queryKey: graphKeys.all })
    },
    networkMode: WRITE_NETWORK_MODE,
    ...options
  })
}

export function useDeleteArc(options?: UseMutationOptions<OfflineWriteOutcome<DeletedArc>, Error, DeleteTarget>) {
  const queryClient = useQueryClient()
  const deselectArc = useGlobalStore(state => state.deselectArc)

  return useMutation({
    mutationFn: (target: DeleteTarget) => {
      const { id, graphId } = targetOf(target)
      return submitMutation<DeletedArc>(
        { method: 'DELETE', url: `/arcs/${id}`, entityKey: `arc:${id}`, ...labelled(queryClient, queryKeys.arcs.all, id), ...queuedFor(graphId) },
        { send: () => apiClient.arcs.delete(id, ...scopeOf(graphId)) },
      )
    },
    onSuccess: (outcome, target) => {
      if (outcome.delivery === 'queued') return
      const { id } = targetOf(target)

      // A deleted arc is selected nowhere
      deselectArc(id)

      // The arcs are read again
      queryClient.invalidateQueries({ queryKey: queryKeys.arcs.all })
      // The events it held are unassigned from it
      queryClient.invalidateQueries({ queryKey: queryKeys.events.all })
      // Every write is a new version: refresh the graph's metadata and version head
      queryClient.invalidateQueries({ queryKey: graphKeys.all })
    },
    networkMode: WRITE_NETWORK_MODE,
    ...options
  })
}

// Causal relationship hooks.
//
// NOT offline-queued (unlike the event/arc hooks above): these calls post a
// payload the API client transforms (`{causeEventId, effectEventId,
// relationship}` with different field names for create and update). Queueing
// them would mean duplicating that transform outside `services/api.ts`, so an
// offline call fails and is surfaced by the caller instead. It is NOT reported
// as saved. See src/offline/README.md.
export function useCausalRelationships(options?: Omit<UseQueryOptions<CausalRelationship[], APIError>, 'queryKey' | 'queryFn'>) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: queryKeys.causal.relationships(graphId),
    queryFn: () => apiClient.causal.getRelationships({ graphId }),
    staleTime: 5 * 60 * 1000, // 5 minutes
    ...options
  })
}

export function useCausalChain(startEventId: string, maxDepth: number = 3, options?: Omit<UseQueryOptions<CausalPath[], APIError>, 'queryKey' | 'queryFn'>) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: queryKeys.causal.chains(graphId, startEventId, maxDepth),
    queryFn: () => apiClient.causal.findChain(startEventId, maxDepth, undefined, { graphId }),
    enabled: !!startEventId,
    ...options
  })
}

export function useCausalSuggestions(eventId: string, options?: Omit<UseQueryOptions<CausalSuggestion[], APIError>, 'queryKey' | 'queryFn'>) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: queryKeys.causal.suggestions(graphId, eventId),
    queryFn: () => apiClient.causal.getSuggestions(eventId, undefined, { graphId }),
    enabled: !!eventId,
    ...options
  })
}

export function useCreateCausalLink(options?: UseMutationOptions<CausalRelationship, APIError, { causeId: string; effectId: string; relationship: CausalRelationshipData } & WriteScope>) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ causeId, effectId, relationship, graphId }: { causeId: string; effectId: string; relationship: CausalRelationshipData } & WriteScope) =>
      apiClient.causal.createLink(causeId, effectId, relationship, ...scopeOf(graphId)),
    onSuccess: () => {
      // The views read the graph's links from these queries alone (#95)
      queryClient.invalidateQueries({ queryKey: queryKeys.causal.all })
      // Every write is a new version: refresh the graph's metadata and version head
      queryClient.invalidateQueries({ queryKey: graphKeys.all })
    },
    networkMode: WRITE_NETWORK_MODE,
    ...options
  })
}

export function useUpdateCausalLink(options?: UseMutationOptions<CausalRelationship, APIError, { causeEventId: string; effectEventId: string; data: Partial<CausalRelationshipData>; linkId?: string } & WriteScope>) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ causeEventId, effectEventId, data, linkId, graphId }: { causeEventId: string; effectEventId: string; data: Partial<CausalRelationshipData>; linkId?: string } & WriteScope) =>
      apiClient.causal.updateLink(causeEventId, effectEventId, data, linkId, ...scopeOf(graphId)),
    onSuccess: () => {
      // The links are read again
      queryClient.invalidateQueries({ queryKey: queryKeys.causal.all })
      // Every write is a new version: refresh the graph's metadata and version head
      queryClient.invalidateQueries({ queryKey: graphKeys.all })
    },
    networkMode: WRITE_NETWORK_MODE,
    ...options
  })
}

export function useDeleteCausalLink(options?: UseMutationOptions<void, APIError, { causeEventId: string; effectEventId: string; linkId?: string } & WriteScope>) {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: ({ causeEventId, effectEventId, linkId, graphId }: { causeEventId: string; effectEventId: string; linkId?: string } & WriteScope) =>
      apiClient.causal.deleteLink(causeEventId, effectEventId, linkId, ...scopeOf(graphId)),
    onSuccess: () => {
      // The links are read again
      queryClient.invalidateQueries({ queryKey: queryKeys.causal.all })
      // Every write is a new version: refresh the graph's metadata and version head
      queryClient.invalidateQueries({ queryKey: graphKeys.all })
    },
    networkMode: WRITE_NETWORK_MODE,
    ...options
  })
}

// Inference hooks
export function useInferredPressures(
  /**
   * The filters the backend applies. They are sent with the request, because
   * the backend filters on them server-side.
   */
  filters?: {
    type?: string
    minStrength?: number
    minConfidence?: number
    limit?: number
    offset?: number
  },
  options?: Omit<UseQueryOptions<InferredPressure[], APIError>, 'queryKey' | 'queryFn'>
) {
  // The pressures are inferred over the graph, so the key carries the active
  // graph: without it, the pressures of one graph were served for another.
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: queryKeys.inference.pressures(graphId, filters),
    queryFn: () => apiClient.inference.getPressures(filters, { graphId }),
    staleTime: 10 * 60 * 1000, // 10 minutes - inference data changes less frequently
    ...options
  })
}

// Graph copy hooks
export function useCopyStatus(copyId: string, options?: Omit<UseQueryOptions<CopyResult, APIError>, 'queryKey' | 'queryFn'>) {
  return useQuery({
    queryKey: queryKeys.graph.copyStatus(copyId),
    queryFn: () => apiClient.graph.getCopyStatus(copyId),
    enabled: !!copyId,
    refetchInterval: (query) => {
      const data = query.state.data
      return data?.status === 'in_progress' ? 2000 : false
    },
    ...options
  })
}

export function useCopyFullGraph(options?: UseMutationOptions<CopyResult, APIError, string>) {
  return useMutation({
    mutationFn: (targetName: string) => apiClient.graph.copyFull(targetName),
    ...options
  })
}

export function useCopyGraphByTimeRange(options?: UseMutationOptions<CopyResult, APIError, { timeRange: TimeRange; targetName: string }>) {
  return useMutation({
    mutationFn: ({ timeRange, targetName }: { timeRange: TimeRange; targetName: string }) =>
      apiClient.graph.copyByTimeRange(timeRange, targetName),
    ...options
  })
}

export function useCopyGraphByFilter(options?: UseMutationOptions<CopyResult, APIError, { filter: EntityFilter; targetName: string }>) {
  return useMutation({
    mutationFn: ({ filter, targetName }: { filter: EntityFilter; targetName: string }) =>
      apiClient.graph.copyByFilter(filter, targetName),
    ...options
  })
}
