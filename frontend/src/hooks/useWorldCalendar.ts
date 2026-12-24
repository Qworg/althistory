import { useEffect } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { sameCalendarSet } from '@althistory/calendar'
import { graphKeys, useActiveGraphId, useGraph } from '@/hooks/useGraphs'
import { onCalendarOutdated } from '@/services/graphCalendar'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { clearEditHistories } from './useEditHistory'
import { queryKeys } from './useAPI'

/**
 * Keeps the active world calendar (stores/worldCalendarStore.ts) equal to the
 * calendar of the graph on screen.
 *
 * It follows the same two things the rest of the app follows: the active graph
 * id (which a switch, here or in another tab, changes) and that graph's detail
 * query, which a calendar edit (`useUpdateGraph`) and the reconciler write
 * into. While a newly chosen graph is still loading, the previous calendar
 * stays, as the previous graph's data does. A graph that is gone (404) or
 * could never be loaded, or no graph at all, has no calendar; a failed
 * refetch of a graph already loaded keeps its calendar.
 *
 * When the open graph's calendars change, here or in another tab or program,
 * the edits made before are forgotten: with the dates kept as written every
 * event has moved, and an undo would write back a place that is now another
 * date. When the server says this tab has old calendars, the graph is read
 * again.
 *
 * Mount once, at the layout.
 */
export function useWorldCalendarSync(): void {
  const activeGraphId = useActiveGraphId()
  const { data: graph, error } = useGraph(activeGraphId)
  const setCalendar = useWorldCalendarStore((state) => state.setCalendar)
  // A failed background refetch (a 429, a 5xx after its retries) leaves the
  // cached graph in place, and so does its calendar: dropping it would
  // relabel every date and remount every view over a transient error. Only a
  // graph that is gone (404) or was never loaded has no calendar.
  const graphGone = error ? isNotFound(error) : false
  const hasGraph = Boolean(graph && graph.id === activeGraphId)

  useEffect(() => {
    if (!activeGraphId || graphGone || (error && !hasGraph)) {
      setCalendar(null, null)
      return
    }
    if (!graph || graph.id !== activeGraphId) return
    const { owner, set } = useWorldCalendarStore.getState()
    if (owner === graph.id && !sameCalendarSet(set, graph.calendar ?? null)) clearEditHistories(graph.id, NO_UNDO_PAST_A_CALENDAR)
    setCalendar(graph.calendar ?? null, graph.id)
  }, [activeGraphId, graph, error, graphGone, hasGraph, setCalendar])

  const queryClient = useQueryClient()
  useEffect(
    () =>
      onCalendarOutdated((graphId) => {
        void queryClient.invalidateQueries({ queryKey: graphKeys.detail(graphId) })
        for (const queryKey of [queryKeys.events.all, queryKeys.arcs.all, queryKeys.causal.all]) {
          void queryClient.invalidateQueries({ queryKey })
        }
      }),
    [queryClient]
  )
}

/** Said where the latest edit is told of. */
export const NO_UNDO_PAST_A_CALENDAR =
  'This graph has a new calendar, so earlier edits can no longer be undone here. To take one back, open Versions and restore a version from before it.'

/** Whether a request failed because the graph does not exist (any more): an APIError with status 404. */
function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404
}
