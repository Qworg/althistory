/**
 * The baseline a branch was forked from, for drawing the branch against it.
 *
 * Plan (Principle 3, "branch without fear": the baseline stays in view while
 * the branch is edited, not only inside the comparison modal):
 *
 *  1. The active graph is a branch when it records a `parentGraphId`. Only then
 *     is anything fetched; on a baseline graph this hook is inert.
 *  2. The parent's metadata (its name, for the label) comes from `useGraph`, and
 *     its events from `GET /events` scoped by the `X-Graph-Id` header
 *     (`apiClient.events.getAll(…, { graphId })`), the same call the comparison
 *     modal makes. The query key starts with `'events'`, so every write and
 *     graph switch that invalidates the event queries refreshes it too.
 *  3. The point of divergence is NOT recomputed here: it is
 *     `analyzeEventDivergence` from `utils/divergenceAnalysis`, the helper
 *     `BranchComparisonModal` and `CounterfactualTimelineCanvas` already use.
 *     It runs over the branch's full (unfiltered) event list, because a filter
 *     that hides the first changed event must not move the divergence, and
 *     against the parent at the branch point (`hooks/branchStart.ts`), so only
 *     the branch's own changes place it: an event the baseline gained after
 *     the fork does not (#111). The comparison, which sets the two graphs as
 *     they are now side by side, lists that event too.
 *  4. The result is shaped as the Timeline's `ghost` prop:
 *     `{ label: '<parent name>', events, divergence }` (Timeline adds "Baseline: "). The caller
 *     filters `events` with the view's active filters so the ghost and the
 *     branch's own marks answer the same question.
 */

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiClient, type EventPeriods } from '@/services/api'
import { eventFilterKey, eventFilterOfKey, type ServerEventFilter } from '@/services/eventFilter'
import { queryKeys } from '@/hooks/useAPI'
import { WHOLE_PERIODS } from '@/hooks/useTimelineEvents'
import { useActiveGraphId, useGraph } from '@/hooks/useGraphs'
import { analyzeEventDivergence, PointOfDivergence } from '@/utils/divergenceAnalysis'
import { branchPointOf, branchStartQuery, divergenceBase } from './branchStart'
import type { Event, Graph } from '@/types'
import { compareInstants, toInstant } from '@althistory/calendar'

/** The shape of Timeline's `ghost` prop. */
export interface TimelineGhost {
  label: string
  events: Event[]
  divergence?: Date | null
  /** The id of the event the point of divergence names (it may be an event the branch no longer has). */
  divergenceEventId?: string | null
  /** How many events each stretch of the baseline holds, when it is larger than `events`. */
  counts?: EventPeriods | null
  /** Set when the baseline or the branch is not all loaded (see the Timeline's `TimelineGhost`). */
  partial?: { start: readonly Event[] | null; until: Date } | null
}

/** The baseline's events, matching the view's own `limit: 1000`. */
const BASELINE_EVENT_LIMIT = 1000

export const baselineEventsKey = (graphId: string) =>
  ['events', 'graph', graphId, { limit: BASELINE_EVENT_LIMIT }] as const

export interface BaselineGhostState {
  /** The active graph, when it is a branch; null otherwise. */
  branch: Graph | null
  /** The graph the branch was forked from, once loaded. */
  baseline: Graph | null
  /** The baseline's events (unfiltered); empty until loaded. */
  baselineEvents: Event[]
  /** The earliest point where the branch departs from its baseline. */
  pointOfDivergence: PointOfDivergence | null
  /** How many events of the version it started from could not be read, and so are not compared. */
  unreadableAtStart: number
  /** The Timeline's `ghost` prop, or undefined when there is nothing to draw. */
  ghost: TimelineGhost | undefined
}

/**
 * `loadedUntil`: up to when the branch's events are loaded whole, when it is
 * larger than what is loaded of it (null when all of it is). Past it, an event
 * of the baseline that is not among `branchEvents` may only not be loaded, so
 * it is no change of the branch's. `filter` is the one the server applies to
 * the branch's events: the baseline's counts follow it.
 */
export function useBaselineGhost(
  branchEvents: readonly Event[],
  { loadedUntil = null, filter = null }: { loadedUntil?: Date | null; filter?: ServerEventFilter | null } = {}
): BaselineGhostState {
  const activeGraphId = useActiveGraphId()
  const { data: activeGraph } = useGraph(activeGraphId)
  // A deleted baseline answers no request: there is nothing to draw against.
  const parentId = (!activeGraph?.deletedParent && activeGraph?.parentGraphId) || null

  const { data: baseline } = useGraph(parentId)
  const { data: baselineEvents } = useQuery({
    queryKey: baselineEventsKey(parentId ?? ''),
    queryFn: () =>
      apiClient.events.getAll({ limit: BASELINE_EVENT_LIMIT }, { graphId: parentId! }),
    enabled: !!parentId,
    staleTime: 30_000,
  })

  // What the branch started from: its parent at the branch point.
  const branchPoint = branchPointOf(activeGraph)
  const start = useQuery({
    ...branchStartQuery(parentId ?? '', branchPoint ?? 0),
    enabled: !!parentId && branchPoint !== null,
  })
  const startData = start.data
  const startFailed = start.isError
  const { events: base, unreadable: unreadableAtStart } = useMemo(
    () => divergenceBase(branchPoint, { data: startData, isError: startFailed }, baselineEvents, branchEvents),
    [branchPoint, startData, startFailed, baselineEvents, branchEvents]
  )

  // A baseline larger than its page: how many events each stretch of it holds (#171).
  const baselineCapped = (baselineEvents?.length ?? 0) >= BASELINE_EVENT_LIMIT
  const filterKey = eventFilterKey(filter)
  const { data: counts } = useQuery({
    queryKey: queryKeys.events.periods(parentId, null, filterKey),
    queryFn: ({ signal }) =>
      apiClient.events.getPeriods({ periods: WHOLE_PERIODS, ...(eventFilterOfKey(filterKey) ?? {}) }, { graphId: parentId!, signal }),
    enabled: !!parentId && baselineCapped,
    staleTime: 30_000,
  })

  const comparedUntil = useMemo(() => {
    const end = baselineCapped ? toInstant(baselineEvents![baselineEvents!.length - 1]!.timestamp) : null
    if (!end || !loadedUntil) return end ?? loadedUntil
    return compareInstants(end, loadedUntil) < 0 ? end : loadedUntil
  }, [baselineCapped, baselineEvents, loadedUntil])

  // The version it started from is read whole. A baseline compared as it is now
  // may be only its first page: nothing past that can be compared.
  const wholeBase = startData ? base : baselineCapped ? null : baselineEvents ?? null
  const pointOfDivergence = useMemo(() => {
    if (!parentId || !base) return null
    if (!comparedUntil || (wholeBase && !loadedUntil)) return analyzeEventDivergence(base, branchEvents).metrics.pointOfDivergence
    const before = (until: Date) => (event: Event) => compareInstants(toInstant(event.timestamp), until) < 0
    if (!wholeBase) {
      const compared = before(comparedUntil)
      return analyzeEventDivergence(base.filter(compared), branchEvents.filter(compared)).metrics.pointOfDivergence
    }
    const loaded = new Set(branchEvents.map((event) => event.id))
    const loadedWhole = before(loadedUntil!)
    return analyzeEventDivergence(base.filter((event) => loaded.has(event.id) || loadedWhole(event)), branchEvents).metrics.pointOfDivergence
  }, [parentId, base, wholeBase, branchEvents, loadedUntil, comparedUntil])

  const ghost = useMemo<TimelineGhost | undefined>(() => {
    if (!parentId || !baseline || !baselineEvents) return undefined
    return {
      // The bare name: Timeline composes "Baseline: <label>" and "Branch of <label>"
      label: baseline.name,
      events: baselineEvents,
      divergence: pointOfDivergence ? toInstant(pointOfDivergence.timestamp) : null,
      divergenceEventId: pointOfDivergence?.event?.id ?? null,
      counts: baselineCapped ? counts ?? null : null,
      partial: comparedUntil ? { start: wholeBase, until: comparedUntil } : null,
    }
  }, [parentId, baseline, baselineEvents, pointOfDivergence, baselineCapped, counts, comparedUntil, wholeBase])

  return {
    branch: activeGraph?.parentGraphId ? activeGraph : null,
    baseline: parentId ? baseline ?? null : null,
    baselineEvents: baselineEvents ?? [],
    pointOfDivergence,
    unreadableAtStart,
    ghost,
  }
}
