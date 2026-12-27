/**
 * Where each branch of the open graph departs from it.
 *
 * The divergence of a branch used to be visible only from inside the branch
 * (the ghost lane) or the comparison modal; on the baseline itself nothing
 * said "a what-if splits off here". This lists the open graph's direct
 * branches with their point of divergence, measured by the same
 * `analyzeEventDivergence` the ghost lane uses, against the same base: the
 * open graph as each branch found it, at its branch point
 * (`hooks/branchStart.ts`), so an event added here after the fork is not read
 * as the branch's divergence (#111). Where a branch has other world calendars,
 * its dates are placed where this graph writes them (`utils/sameDates.ts`).
 *
 * Each branch's events are one `GET /events` scoped by `X-Graph-Id`, keyed
 * under `'events'` like the ghost's, so writes and graph switches refresh them.
 * Only the first few branches are measured: a marker per branch is the point,
 * and a graph forked dozens of times needs the Graph Manager, not a crowd of
 * diamonds.
 */

import { useMemo } from 'react'
import { useQueries } from '@tanstack/react-query'
import { apiClient } from '@/services/api'
import { useActiveGraphId, useGraphs } from '@/hooks/useGraphs'
import { analyzeEventDivergence, type PointOfDivergence } from '@/utils/divergenceAnalysis'
import { alignDates } from '@/utils/sameDates'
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
import { branchLabel } from '@/components/graphs/graphTree'
import type { Event, Graph } from '@/types'
import { toInstant } from '@althistory/calendar'

const MAX_MEASURED_BRANCHES = 6
const BRANCH_EVENT_LIMIT = 1000

export interface BranchDivergence {
  branch: Graph
  /** The part of the branch's name that is its own ("Clerks Prevail"). */
  label: string
  /** Where it departs; null while loading or when it has not departed yet. */
  date: Date | null
  /** The point of divergence the date is of (its event says how precisely the date is known). */
  point: PointOfDivergence | null
  /** How many events of the version it started from could not be read, and so are not compared. */
  unreadableAtStart: number
  /** Whether the server has answered, for a history it has to compare; 'known' for any other. */
  state: DivergenceState
}

/** `baselinePartial`: `baselineEvents` are only a part of the open graph's. */
export function useBranchDivergences(baselineEvents: readonly Event[], baselinePartial = false): BranchDivergence[] {
  const activeGraphId = useActiveGraphId()
  const { data } = useGraphs()
  const graphs = useMemo(() => data?.graphs ?? [], [data])

  const active = useMemo(() => graphs.find((graph) => graph.id === activeGraphId) ?? null, [graphs, activeGraphId])
  const branches = useMemo(
    () =>
      activeGraphId
        ? graphs
            .filter((graph) => graph.parentGraphId === activeGraphId && graph.status !== 'deleted')
            .slice(0, MAX_MEASURED_BRANCHES)
        : [],
    [graphs, activeGraphId]
  )

  const results = useQueries({
    queries: branches.map((branch) => ({
      queryKey: ['events', 'graph', branch.id, { limit: BRANCH_EVENT_LIMIT }] as const,
      queryFn: () => apiClient.events.getAll({ limit: BRANCH_EVENT_LIMIT }, { graphId: branch.id }),
      staleTime: 30_000,
    })),
  })

  // A page that is full may be a part of the branch, which cannot say what is
  // gone from it: the server compares the two whole (#171).
  const isCapped = (index: number) => (results[index]?.data?.length ?? 0) >= BRANCH_EVENT_LIMIT

  // The open graph at each branch's branch point (none for a branch that did not record one).
  const starts = useQueries({
    queries: branches.map((branch, index) => ({
      ...branchStartQuery(activeGraphId ?? '', branchPointOf(branch) ?? 0),
      // Not until it is known to be needed: it is the whole of a graph.
      enabled: !!activeGraphId && branchPointOf(branch) !== null && results[index]?.data !== undefined && !isCapped(index),
    })),
  })

  const needsWhole = branches.map(
    (branch, index) =>
      isCapped(index) || (baselinePartial && (branchPointOf(branch) === null || starts[index]?.isError === true))
  )
  const wholes = useQueries({
    queries: branches.map((branch, index) => ({ ...wholeDivergenceQuery(branch.id, activeGraphId ?? ''), enabled: needsWhole[index] === true })),
  })

  // `results` is a new array every render; when its data last changed is what matters.
  const dataKey = [...results, ...starts, ...wholes].map((result) => `${result.dataUpdatedAt}:${result.errorUpdatedAt}`).join('|') + needsWhole.join()

  return useMemo(
    () =>
      branches.map((branch, index): BranchDivergence => {
        const named = { branch, label: active ? branchLabel(branch, active) : branch.name }
        if (needsWhole[index]) {
          const whole = wholes[index]
          const point = whole?.data ? wholePointOfDivergence(whole.data) : null
          return {
            ...named,
            date: point ? toInstant(point.timestamp) : null,
            point,
            unreadableAtStart: whole?.data?.unreadable.length ?? 0,
            state: whole?.data ? 'known' : whole?.isError ? 'failed' : 'loading',
          }
        }
        const events = results[index]?.data
        const start = starts[index]
        const here = calendarsOf(active)
        const parentNow = { events: baselineEvents, calendar: here }
        const { base, unreadable } = start
          ? divergenceBase(branchPointOf(branch), start, parentNow)
          : { base: parentNow, unreadable: [] }
        const placed = events && alignDates(events, calendarsOf(branch), baselineEvents, here)
        const point =
          placed && base
            ? analyzeEventDivergence(
                withStandIns(alignDates(base.events, base.calendar, baselineEvents, here), unreadable, placed),
                placed
              ).metrics.pointOfDivergence
            : null
        return {
          ...named,
          date: point ? toInstant(point.timestamp) : null,
          point,
          unreadableAtStart: unreadable.length,
          state: 'known',
        }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- dataKey stands for `results`, `starts` and `wholes`
    [branches, active, baselineEvents, dataKey]
  )
}
