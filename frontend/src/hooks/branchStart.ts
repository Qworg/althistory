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
import { apiClient, type APIError } from '@/services/api'
import type { Event, Graph } from '@/types'
import { type WorldCalendarSet, storedCalendarSet } from '@althistory/calendar'

/** Events, and the world calendars their dates are in (undefined when that is not known). */
export interface DatedEvents {
  readonly events: readonly Event[]
  readonly calendar?: WorldCalendarSet | null
}

/** A graph's calendars as they are now; undefined while the graph is not read. */
export const calendarsOf = (graph: Pick<Graph, 'calendar'> | null | undefined): WorldCalendarSet | null | undefined =>
  graph ? storedCalendarSet(graph.calendar) : undefined

/** The parent's events at the branch point, and the ids of those it had that the server could not read. */
export interface BranchStart extends DatedEvents {
  readonly unreadable: readonly string[]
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
 * Their dates are in the calendars the parent had then, not those it has now.
 * `unreadable` counts the events that could not be read. The branch's own copies
 * of those are to stand in for them (`withStandIns`), or each would read as one the
 * branch added.
 */
export function divergenceBase(
  branchPoint: number | null,
  start: { data?: BranchStart; isError: boolean },
  parentNow: DatedEvents | undefined
): { base: DatedEvents | null; unreadable: readonly string[] } {
  if (branchPoint === null || start.isError) return { base: parentNow ?? null, unreadable: NONE }
  if (!start.data) return { base: null, unreadable: NONE }
  const { events, calendar, unreadable } = start.data
  // An older server does not say: the parent's calendars now.
  return { base: { events, calendar: calendar === undefined ? parentNow?.calendar : calendar }, unreadable }
}

const NONE: readonly string[] = []

/** The start's events, and the branch's own copies of those that could not be read, both already in the branch's dates. */
export function withStandIns(events: readonly Event[], unreadable: readonly string[], branchEvents: readonly Event[]): readonly Event[] {
  if (unreadable.length === 0) return events
  const lost = new Set(unreadable)
  return [...events, ...branchEvents.filter((event) => lost.has(event.id))]
}

/** What the timeline says beside a divergence measured without some of the events. */
export function unreadableStartNote(unreadable: number): string {
  return unreadable === 1
    ? '1 event of the version it started from cannot be read, so a change to it is not shown.'
    : `${unreadable} events of the version it started from cannot be read, so changes to them are not shown.`
}
