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
import { apiClient } from '@/services/api'
import { useActiveGraphId, useGraph } from '@/hooks/useGraphs'
import { analyzeEventDivergence, PointOfDivergence } from '@/utils/divergenceAnalysis'
import { branchPointOf, branchStartQuery, divergenceBase } from './branchStart'
import type { Event, Graph } from '@/types'
import { toInstant } from '@althistory/calendar'

/** The shape of Timeline's `ghost` prop. */
export interface TimelineGhost {
  label: string
  events: Event[]
  divergence?: Date | null
  /** The id of the event the point of divergence names (it may be an event the branch no longer has). */
  divergenceEventId?: string | null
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

export function useBaselineGhost(branchEvents: readonly Event[]): BaselineGhostState {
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

  const pointOfDivergence = useMemo(() => {
    if (!parentId || !base) return null
    return analyzeEventDivergence(base, branchEvents).metrics.pointOfDivergence
  }, [parentId, base, branchEvents])

  const ghost = useMemo<TimelineGhost | undefined>(() => {
    if (!parentId || !baseline || !baselineEvents) return undefined
    return {
      // The bare name: Timeline composes "Baseline: <label>" and "Branch of <label>"
      label: baseline.name,
      events: baselineEvents,
      divergence: pointOfDivergence ? toInstant(pointOfDivergence.timestamp) : null,
      divergenceEventId: pointOfDivergence?.event?.id ?? null,
    }
  }, [parentId, baseline, baselineEvents, pointOfDivergence])

  return {
    branch: activeGraph?.parentGraphId ? activeGraph : null,
    baseline: parentId ? baseline ?? null : null,
    baselineEvents: baselineEvents ?? [],
    pointOfDivergence,
    unreadableAtStart,
    ghost,
  }
}
