/**
 * What a branch's own changes are measured against (#111).
 *
 * A branch departs where it first differs from the history it started from:
 * its parent at the branch point (`Graph.branchPoint`), not the parent as it
 * is now. Measured against the parent now, an event added to the baseline
 * after the branch was made read as the branch's divergence ("diverges
 * 44 BC" for a branch whose own edits were in 1776 and 1800).
 */

import type { UseQueryOptions } from '@tanstack/react-query'
import { apiClient, type APIError, type GraphDivergence } from '@/services/api'
import { analyzeEventDivergence, type PointOfDivergence } from '@/utils/divergenceAnalysis'
import type { Event, Graph } from '@/types'

/** The parent's events at the branch point, and the ids of those it had that the server could not read. */
export interface BranchStart {
  events: Event[]
  unreadable: string[]
}

/** A version does not change, so it is fetched once; it is not under `'events'`, which every write refreshes. */
export const branchStartKey = (parentId: string, branchPoint: number) => ['branch-start', parentId, branchPoint] as const

export function branchStartQuery(
  parentId: string,
  branchPoint: number
): UseQueryOptions<BranchStart, APIError, BranchStart, ReturnType<typeof branchStartKey>> {
  return {
    queryKey: branchStartKey(parentId, branchPoint),
    queryFn: () => apiClient.graphs.getEventsAt(parentId, branchPoint),
    staleTime: Infinity,
    retry: false,
  }
}

/** The parent version a branch was forked at, when it was recorded. */
export function branchPointOf(branch: Pick<Graph, 'branchPoint'> | null | undefined): number | null {
  const point = branch?.branchPoint
  return typeof point === 'number' && Number.isInteger(point) && point >= 0 ? point : null
}

/**
 * The events to measure the branch against: the parent at the branch point
 * once read; the parent now when no branch point was recorded or it cannot be
 * read (a branch made before versions, an older server); null while waiting.
 * `unreadable` counts the events that could not be read. The branch's own copies
 * of those stand in for them, or each would read as one the branch added.
 */
export function divergenceBase(
  branchPoint: number | null,
  start: { data?: BranchStart; isError: boolean },
  parentNow: readonly Event[] | undefined,
  branchEvents: readonly Event[]
): { events: readonly Event[] | null; unreadable: number } {
  if (branchPoint === null || start.isError) return { events: parentNow ?? null, unreadable: 0 }
  if (!start.data) return { events: null, unreadable: 0 }
  const { events, unreadable } = start.data
  if (unreadable.length === 0) return { events, unreadable: 0 }
  const lost = new Set(unreadable)
  return { events: [...events, ...branchEvents.filter((event) => lost.has(event.id))], unreadable: unreadable.length }
}

/**
 * Where a branch departs, as the server finds it over every event of both
 * (#171): for a history of which a page holds only a part. An event that is
 * not in the part may be gone, or only not loaded. Under `'events'`, so every
 * write asks again.
 */
export function wholeDivergenceQuery(branchId: string): UseQueryOptions<GraphDivergence, APIError> {
  return {
    queryKey: ['events', 'divergence', branchId],
    queryFn: ({ signal }) => apiClient.graphs.getDivergence(branchId, signal),
    staleTime: 30_000,
  }
}

/** The point of divergence the server's answer is of, in the words of any other. */
export function wholePointOfDivergence({ first }: GraphDivergence): PointOfDivergence | null {
  if (!first) return null
  return analyzeEventDivergence(first.from ? [first.from] : [], first.to ? [first.to] : []).metrics.pointOfDivergence
}

/** Whether it is known where a branch departs, or that it does not. */
export type DivergenceState = 'known' | 'loading' | 'failed'

/** What the timeline says beside a divergence measured without some of the events. */
export function unreadableStartNote(unreadable: number): string {
  return unreadable === 1
    ? '1 event of the version it started from cannot be read, so a change to it is not shown.'
    : `${unreadable} events of the version it started from cannot be read, so changes to them are not shown.`
}
