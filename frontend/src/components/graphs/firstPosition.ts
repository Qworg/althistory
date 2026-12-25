import { type AxisTime, toAxisTime } from '@althistory/calendar'
import type { Graph } from '@/types'

/** Where a graph's history begins on the timeline, for the calendar preview; undefined when it has no events. */
export function firstPosition(graph: Graph): AxisTime | undefined {
  const start = graph.metadata.temporalRange?.start
  if (!start) return undefined
  // Exactly: a deep moment's getTime() is a rounded double, which can name the day before.
  return toAxisTime(start) ?? undefined
}
