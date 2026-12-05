/**
 * The part of a large graph's causal graph the view draws (#106): past the
 * list route's thousand, not the first thousand events by time but the
 * neighbourhood of the events the view is anchored on, or, anchored on none,
 * an overview of the most-linked events. The server walks the links
 * (`GET /causal/neighbourhood`, `/causal/overview`) over the whole graph.
 *
 * The part lives under the causal links' key, so every write that refreshes
 * the links (a link made, edited or deleted; an event edited or deleted)
 * reads it again.
 */
import { useQuery } from '@tanstack/react-query'
import { apiClient, APIError, type CausalGraphPart } from '@/services/api'
import { eventFilterKey, type ServerEventFilter } from '@/services/eventFilter'
import { CAUSAL_QUERY_KEY } from './causalQueryKey'
import { useActiveGraphId } from './useGraphs'

/** Events in a part, for each event anchored on (as far as the server's 1,000). */
export const CAUSAL_PART_EVENTS = 200
/** The server's own cap on a part. */
export const CAUSAL_PART_MAX_EVENTS = 1000
/** How many links from the anchors a neighbourhood reaches. */
export const CAUSAL_PART_DEPTH = 2
/** The most events a neighbourhood is anchored on (the server takes fifty). */
export const CAUSAL_PART_MAX_ANCHORS = 50

export const causalPartKey = (graphId: string | null, anchors: readonly string[]) =>
  [...CAUSAL_QUERY_KEY, 'part', graphId ?? '', [...anchors].sort().join('\n')] as const

/** The events a part draws for these anchors, at most the server's cap. */
export const causalPartLimit = (anchors: number) =>
  Math.min(CAUSAL_PART_MAX_EVENTS, CAUSAL_PART_EVENTS * Math.max(1, anchors))

async function readPart(
  graphId: string | null,
  anchors: readonly string[],
  signal: AbortSignal | undefined
): Promise<CausalGraphPart> {
  const scope = { graphId: graphId ?? undefined, signal }
  if (anchors.length > 0) {
    try {
      return await apiClient.causal.getNeighbourhood(
        { eventIds: [...anchors], depth: CAUSAL_PART_DEPTH, limit: causalPartLimit(anchors.length) },
        scope
      )
    } catch (error) {
      // Every event anchored on is gone (deleted since): the overview, then.
      if (!(error instanceof APIError && error.status === 404)) throw error
    }
  }
  return apiClient.causal.getOverview({ limit: CAUSAL_PART_EVENTS }, scope)
}

/**
 * The first events the filters match over the whole graph (`GET /events`, as
 * the timeline asks), as many as a neighbourhood takes for its focus, and how
 * many match: what a filtered causal graph is anchored on. It lives under the
 * events' key, so the app's event writes read it again. Asks nothing unless
 * `enabled` and there is a filter.
 */
export function useCausalMatches(enabled: boolean, filter: ServerEventFilter | null) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: ['events', 'causal-matches', graphId ?? '', eventFilterKey(filter)] as const,
    queryFn: ({ signal }) =>
      apiClient.events.getPage(
        { ...(filter ?? {}), limit: CAUSAL_PART_MAX_ANCHORS, offset: 0 },
        { graphId: graphId ?? undefined, signal }
      ),
    enabled: enabled && filter !== null,
    staleTime: 60 * 1000,
  })
}

/** The part anchored on `anchors` (the overview when there are none); asks nothing unless `enabled`. */
export function useCausalGraphPart(enabled: boolean, anchors: readonly string[]) {
  const graphId = useActiveGraphId()
  return useQuery({
    queryKey: causalPartKey(graphId, anchors),
    queryFn: ({ signal }) => readPart(graphId, anchors, signal),
    enabled,
    staleTime: 5 * 60 * 1000,
    // The last part stays drawn while an expanded one loads, within one graph.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[2] === (graphId ?? '') ? previous : undefined,
  })
}
