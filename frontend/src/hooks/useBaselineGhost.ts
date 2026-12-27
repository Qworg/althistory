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
 *     they are now side by side, lists that event too. Where either is larger
 *     than a page the server compares them (`wholeDivergenceQuery`).
 *  4. The result is shaped as the Timeline's `ghost` prop:
 *     `{ label: '<parent name>', events, divergence }` (Timeline adds "Baseline: "). The caller
 *     filters `events` with the view's active filters so the ghost and the
 *     branch's own marks answer the same question.
 *  5. The parent and the branch may have different world calendars (one was
 *     changed since). A date both write the same is the same date, so the
 *     parent's events are placed where the branch's calendar writes their dates
 *     when the change kept the dates as written (`utils/sameDates.ts`).
 */

import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { apiClient, type EventPeriods } from '@/services/api'
import { eventFilterKey, eventFilterOfKey, matchesEventFilter, type ServerEventFilter } from '@/services/eventFilter'
import { queryKeys } from '@/hooks/useAPI'
import { WHOLE_PERIODS } from '@/hooks/useTimelineEvents'
import { useActiveGraphId, useGraph } from '@/hooks/useGraphs'
import { analyzeEventDivergence, PointOfDivergence } from '@/utils/divergenceAnalysis'
import { alignCounts, alignDates } from '@/utils/sameDates'
import {
  branchPointOf,
  branchStartQuery,
  calendarsOf,
  divergenceBase,
  wholeDivergenceQuery,
  wholePointOfDivergence,
  withStandIns,
  type DivergenceState,
} from './branchStart'
import type { Event, Graph } from '@/types'
import { toInstant } from '@althistory/calendar'

/** The shape of Timeline's `ghost` prop. */
export interface TimelineGhost {
  label: string
  events: Event[]
  divergence?: Date | null
  /** The id of the event the point of divergence names (it may be an event the branch no longer has). */
  divergenceEventId?: string | null
  /** How many events each stretch of the baseline holds, when it is larger than `events`. */
  counts?: EventPeriods | null
  /** The ids of the events only one of the two has, when they are not all loaded (see the Timeline's `TimelineGhost`). */
  differing?: { own: ReadonlySet<string>; dropped: ReadonlySet<string> } | null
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
  /** Whether the server has answered, for a history it has to compare; 'known' for any other. */
  divergenceState: DivergenceState
  /** How many events of the version it started from could not be read, and so are not compared. */
  unreadableAtStart: number
  /** The Timeline's `ghost` prop, or undefined when there is nothing to draw. */
  ghost: TimelineGhost | undefined
}

/**
 * `largerThanPage`: `branchEvents` are only a part of the branch's. `filter`
 * is the one the server applies to them: the baseline's counts follow it.
 */
export function useBaselineGhost(
  branchEvents: readonly Event[],
  { largerThanPage = false, filter = null }: { largerThanPage?: boolean; filter?: ServerEventFilter | null } = {}
): BaselineGhostState {
  const activeGraphId = useActiveGraphId()
  const { data: activeGraph } = useGraph(activeGraphId)
  // A deleted baseline answers no request: there is nothing to draw against.
  const parentId = (!activeGraph?.deletedParent && activeGraph?.parentGraphId) || null

  const { data: baseline } = useGraph(parentId)
  const { data: baselineEvents, isPending: baselinePending } = useQuery({
    queryKey: baselineEventsKey(parentId ?? ''),
    queryFn: () =>
      apiClient.events.getAll({ limit: BASELINE_EVENT_LIMIT }, { graphId: parentId! }),
    enabled: !!parentId,
    staleTime: 30_000,
  })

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

  // Of a branch or a baseline larger than a page only a part is loaded, and a
  // part cannot say what is gone: the server compares the two whole (#171).
  const partial = largerThanPage || baselineCapped
  const whole = useQuery({ ...wholeDivergenceQuery(activeGraphId ?? ''), enabled: !!activeGraphId && !!parentId && partial })
  const wholeData = partial ? whole.data : undefined

  // What the branch started from: its parent at the branch point. Not until
  // the baseline is known to be small: it is the whole of a graph.
  const branchPoint = branchPointOf(activeGraph)
  const start = useQuery({
    ...branchStartQuery(parentId ?? '', branchPoint ?? 0),
    enabled: !!parentId && branchPoint !== null && !baselinePending && !partial,
  })
  const { data: started, isError: startFailed } = start
  const branchCalendar = useMemo(() => calendarsOf(activeGraph), [activeGraph])
  const parentCalendar = useMemo(() => calendarsOf(baseline), [baseline])
  const { base, unreadable } = useMemo(
    () =>
      divergenceBase(
        branchPoint,
        { data: started, isError: startFailed },
        baselineEvents && { events: baselineEvents, calendar: parentCalendar }
      ),
    [branchPoint, started, startFailed, baselineEvents, parentCalendar]
  )

  const pointOfDivergence = useMemo(() => {
    if (partial) return wholeData ? wholePointOfDivergence(wholeData) : null
    if (!parentId || !base) return null
    const events = withStandIns(alignDates(base.events, base.calendar, branchEvents, branchCalendar), unreadable, branchEvents)
    return analyzeEventDivergence(events, branchEvents).metrics.pointOfDivergence
  }, [parentId, base, unreadable, branchCalendar, branchEvents, partial, wholeData])
  const placedEvents = useMemo(
    () => baselineEvents && (alignDates(baselineEvents, parentCalendar, branchEvents, branchCalendar) as Event[]),
    [baselineEvents, parentCalendar, branchEvents, branchCalendar]
  )
  const differing = useMemo(
    () => (partial ? { own: new Set(wholeData?.onlyInBranch), dropped: new Set(wholeData?.onlyInParent) } : null),
    [partial, wholeData]
  )

  // The counts are of the parent's moments, as its events are.
  const placedCounts = useMemo(() => {
    if (!counts || !baselineEvents || !placedEvents) return null
    const only = eventFilterOfKey(filterKey)
    return alignCounts(counts, baselineEvents, placedEvents, parentCalendar, branchCalendar, only ? (event) => matchesEventFilter(event, only) : undefined)
  }, [counts, baselineEvents, placedEvents, parentCalendar, branchCalendar, filterKey])

  const ghost = useMemo<TimelineGhost | undefined>(() => {
    if (!parentId || !baseline || !placedEvents) return undefined
    return {
      // The bare name: Timeline composes "Baseline: <label>" and "Branch of <label>"
      label: baseline.name,
      events: placedEvents,
      divergence: pointOfDivergence ? toInstant(pointOfDivergence.timestamp) : null,
      divergenceEventId: pointOfDivergence?.event?.id ?? null,
      counts: baselineCapped ? placedCounts : null,
      differing,
    }
  }, [parentId, baseline, placedEvents, pointOfDivergence, baselineCapped, placedCounts, differing])

  return {
    branch: activeGraph?.parentGraphId ? activeGraph : null,
    baseline: parentId ? baseline ?? null : null,
    baselineEvents: baselineEvents ?? [],
    pointOfDivergence,
    divergenceState: !partial || wholeData ? 'known' : whole.isError ? 'failed' : 'loading',
    unreadableAtStart: partial ? wholeData?.unreadable.length ?? 0 : unreadable.length,
    ghost,
  }
}
