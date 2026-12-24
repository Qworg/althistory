import { useEffect, useRef } from 'react'
import { type QueryClient, useQueryClient } from '@tanstack/react-query'
import { calendarsAgree, storedCalendarSet } from '@althistory/calendar'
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
 * Its new calendars are taken only once its events and arcs have been read
 * again too: until then this app holds moments of the old ones, and says so
 * with every write (`X-Graph-Calendar`), so a date it sends meanwhile is
 * refused rather than read as another day.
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
  /** Counts the calendars heard of, so that only the last is taken. */
  const heard = useRef(0)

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
    const turn = ++heard.current
    void readDatesAgain(queryClient, () => heard.current === turn).then((read) => {
      if (!read) return
      clearEditHistories(graph.id, NO_UNDO_PAST_A_CALENDAR)
      setCalendar(calendar, graph.id)
    })
    return () => {
      // Another graph, another calendar, or the app is gone.
      if (heard.current === turn) heard.current += 1
    }
  }, [activeGraphId, graph, error, graphGone, hasGraph, setCalendar, queryClient])

  useEffect(
    () =>
      onCalendarOutdated((graphId) => {
        void queryClient.invalidateQueries({ queryKey: graphKeys.detail(graphId) })
      }),
    [queryClient]
  )
}

/** How long after a failed read of the events they are read again, and at most. */
const FIRST_RETRY_MS = 1_000
const LAST_RETRY_MS = 30_000

/**
 * Read what is on screen of the graph's events, arcs and links again, until it
 * was read or `wanted` says that nobody waits for it any more; whether it was.
 * What is not on screen is forgotten: it holds moments of the old calendars.
 */
async function readDatesAgain(queryClient: QueryClient, wanted: () => boolean): Promise<boolean> {
  const dated = [queryKeys.events.all, queryKeys.arcs.all, queryKeys.causal.all]
  for (let wait = FIRST_RETRY_MS; wanted(); wait = Math.min(wait * 2, LAST_RETRY_MS)) {
    try {
      await Promise.all(dated.map((queryKey) => queryClient.refetchQueries({ queryKey, type: 'active' }, { throwOnError: true })))
      if (!wanted()) return false
      for (const queryKey of dated) queryClient.removeQueries({ queryKey, type: 'inactive' })
      return true
    } catch {
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
  return false
}

/** Said where the latest edit is told of. */
export const NO_UNDO_PAST_A_CALENDAR =
  'This graph has a new calendar, so earlier edits can no longer be undone here. To take one back, open Versions and restore a version from before it.'

/** Whether a request failed because the graph does not exist (any more): an APIError with status 404. */
function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404
}
