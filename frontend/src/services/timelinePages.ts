/**
 * The timeline's pages past its first (its overview and windows, see
 * hooks/useTimelineEvents) take the app's own event writes in place
 * (`patchTimelineEvents`, in hooks/useAPI): refetching every one of them for
 * one write cost a dozen requests (#106). What is here is shared by the
 * writes and the live feed, which echoes each of them back.
 */
import type { Query } from '@tanstack/react-query'

/** One of the timeline's pages past the first: the overview or a window. */
export const isTimelinePage = (query: Pick<Query, 'queryKey'>): boolean =>
  query.queryKey[0] === 'events' && (query.queryKey[1] === 'sample' || query.queryKey[1] === 'window')

/** Every events query but the timeline's pages. */
export const outsideTimelinePages = (query: Pick<Query, 'queryKey'>): boolean => !isTimelinePage(query)

/** How long a write the pages took in place answers for the feed's echo of it. */
const PATCHED_KEEP_MS = 60_000

/** Writes the pages took in place: graph and event id, to when. */
const patched = new Map<string, number>()
const keyOf = (graphId: string, eventId: string) => `${graphId}\u0000${eventId}`

/** The pages of `graphId` took this tab's write to `eventId` in place. */
export function notePatchedEvent(graphId: string, eventId: string, now = Date.now()): void {
  for (const [key, at] of patched) if (now - at > PATCHED_KEEP_MS) patched.delete(key)
  patched.set(keyOf(graphId, eventId), now)
}

/** Whether the pages of `graphId` took a write to `eventId` in place lately. */
export function wasPatched(graphId: string, eventId: string, now = Date.now()): boolean {
  const at = patched.get(keyOf(graphId, eventId))
  return at !== undefined && now - at <= PATCHED_KEEP_MS
}

export function resetPatchedForTests(): void {
  patched.clear()
}
