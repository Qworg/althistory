import { useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { calendarsAgree, storedCalendarSet } from '@althistory/calendar'
import { graphKeys, useActiveGraphId, useGraph } from '@/hooks/useGraphs'
import { onCalendarOutdated, takeCalendars } from '@/services/graphCalendar'
import { useWorldCalendarStore } from '@/stores/worldCalendarStore'
import { readDatesAside } from './readDatesAside'
import { clearEditHistories } from './useEditHistory'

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
 * Its new calendars are taken in one step with its events and arcs, read again
 * aside (`readDatesAside`): until then the screen keeps the old moments in the
 * old calendars, and every write says so (`X-Graph-Calendar`), so a date sent
 * meanwhile is refused rather than read as another day. An answer in the new
 * calendars that comes before the graph's is held back (`datesHeldBack`).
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
  const queryClient = useQueryClient()
  /** Stops the reading for a calendar heard of and not taken yet: only the last is. */
  const reading = useRef<(() => void) | null>(null)

  useEffect(() => {
    if (!activeGraphId || graphGone || (error && !hasGraph)) {
      setCalendar(null, null)
      return
    }
    if (!graph || graph.id !== activeGraphId) return
    const calendar = storedCalendarSet(graph.calendar ?? null)
    const { owner, set } = useWorldCalendarStore.getState()
    // Other names for the same dates move nothing: what was read, and an undo, still hold.
    if (owner !== graph.id || calendarsAgree(set, calendar)) {
      setCalendar(calendar, graph.id)
      return
    }
    const taken = takeCalendars(graph.id, calendar)
    const stop = readDatesAside(queryClient, () => {
      reading.current = null
      clearEditHistories(graph.id, NO_UNDO_PAST_A_CALENDAR)
      setCalendar(calendar, graph.id)
      taken()
    })
    reading.current = stop
    return () => {
      // Another calendar, another graph, or the app is gone.
      if (reading.current === stop) reading.current = null
      taken()
      stop(() => reading.current !== null)
    }
  }, [activeGraphId, graph, error, graphGone, hasGraph, setCalendar, queryClient])

  useEffect(
    () =>
      onCalendarOutdated((graphId) => {
        // Several reads can say so at once: they share one.
        void queryClient.invalidateQueries({ queryKey: graphKeys.detail(graphId) }, { cancelRefetch: false })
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
