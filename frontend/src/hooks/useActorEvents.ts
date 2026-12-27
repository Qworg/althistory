/**
 * The actor perspective of a graph past the list route's thousand (#106):
 * its actors from the server's summary of every event
 * (`GET /events/stats/actors`), and one actor's events, oldest first, a page
 * at a time (`GET /events?involving=<name>`), rather than what the first
 * thousand events hold of them.
 *
 * Both live under the events' key, so the app's own event writes (which
 * refresh every events query but the timeline's pages) read them again.
 */
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { apiClient, type EventPage } from '@/services/api'
import { eventFilterKey, type ServerEventFilter } from '@/services/eventFilter'
import { queryKeys } from './useAPI'
import { useActiveGraphId } from './useGraphs'

/** The actors the picker holds, most involved first (the route's largest page). */
export const ACTOR_SUMMARY_LIMIT = 1000
/** An actor's events read at a time. */
export const ACTOR_EVENTS_PAGE = 500

/** The graph's actors (and targets), most involved first; asks nothing unless `enabled`. */
export function useActorSummary(enabled: boolean) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: queryKeys.events.actors(graphId),
    queryFn: ({ signal }) =>
      apiClient.events.getActors({ limit: ACTOR_SUMMARY_LIMIT, offset: 0 }, { graphId: graphId ?? undefined, signal }),
    enabled,
    staleTime: 60 * 1000,
  })
}

/** The actors whose name holds `text`, asked of the server: for a graph with more than the summary holds. */
export function useActorSearch(enabled: boolean, text: string) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: [...queryKeys.events.all, 'actor-search', graphId ?? '', text] as const,
    queryFn: ({ signal }) =>
      apiClient.events.getActors({ limit: 50, offset: 0, q: text }, { graphId: graphId ?? undefined, signal }),
    enabled: enabled && text !== '',
    staleTime: 60 * 1000,
  })
}

/**
 * One name's own entry in the summary (its events, sides and span over the
 * whole graph), looked up by the exact name: for an actor past the summary's
 * first thousand. Null when no event names it. Asks nothing unless `enabled`.
 */
export function useActorEntry(enabled: boolean, name: string) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: [...queryKeys.events.all, 'actor', graphId ?? '', name] as const,
    queryFn: async ({ signal }) => {
      const { actors } = await apiClient.events.getActors(
        { limit: 1, offset: 0, name: [name] },
        { graphId: graphId ?? undefined, signal }
      )
      return actors[0] ?? null
    },
    enabled: enabled && name !== '',
    staleTime: 60 * 1000,
  })
}

/**
 * The events `name` is the actor or target of, under the filters, oldest
 * first, a page at a time (`fetchNextPage` reads the next); asks nothing
 * unless `enabled` and an actor is named.
 */
export function useActorEvents(enabled: boolean, name: string, filter: ServerEventFilter | null) {
  const graphId = useActiveGraphId()
  return useInfiniteQuery({
    queryKey: queryKeys.events.involving(graphId, name, eventFilterKey(filter)),
    queryFn: ({ pageParam, signal }) =>
      apiClient.events.getPage(
        { ...(filter ?? {}), involving: [name], limit: ACTOR_EVENTS_PAGE, offset: pageParam },
        { graphId: graphId ?? undefined, signal }
      ),
    initialPageParam: 0,
    getNextPageParam: (last: EventPage, pages: EventPage[]) => {
      const loaded = pages.reduce((sum, page) => sum + page.events.length, 0)
      return last.events.length > 0 && loaded < last.total ? loaded : undefined
    },
    enabled: enabled && name !== '',
  })
}
