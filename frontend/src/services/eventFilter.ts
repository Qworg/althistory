/**
 * The app's filters as `GET /api/events` applies them (#106), so that in a
 * graph larger than a page they cover the whole graph rather than the events
 * loaded.
 *
 * Of what the filter panel offers, the search, the actors, the targets and the
 * date range narrow events, and the route takes each of them; the rest apply
 * to arcs and links (levels, weights, confidence) or to nothing yet (event
 * types), and stay with the views. The route's rules are mirrored here
 * (`matchesEventFilter`), so a page of filtered events can take the app's own
 * writes in place: an event joins it, or leaves it, as the route would have
 * listed it.
 */
import { compareInstants, isoOfAxisTime, toAxisTime, toInstant } from '@althistory/calendar'
import type { Event, FilterState } from '@/types'

/** The filters the event list takes; each given narrows it, together. */
export interface ServerEventFilter {
  /** Text the description, the actor or the target holds, in any case (trimmed). */
  q?: string
  /** The event's actor is one of these. */
  actor?: string[]
  /** The event's target is one of these. */
  target?: string[]
  /** The event's actor or its target is one of these. */
  involving?: string[]
  /** Inclusive bounds, as ISO 8601 instants. */
  startTime?: string
  endTime?: string
}

/** A bound of the store's date range as the route takes it, or none when it is open or unreadable. */
function boundOf(value: Date | string | null | undefined): string | undefined {
  if (value === null || value === undefined || value === '') return undefined
  const time = toAxisTime(value)
  return time === null ? undefined : isoOfAxisTime(time)
}

/**
 * The part of the app's filters the event list applies; null when none of
 * them is set. A range whose start is after its end is left to the views
 * (the route refuses it; the views show nothing for it); one whose start is
 * its end is the events at that instant, there as here.
 */
export function serverEventFilter(filters: FilterState): ServerEventFilter | null {
  const filter: ServerEventFilter = {}
  const q = filters.searchQuery.trim()
  if (q) filter.q = q
  if (filters.actors.length > 0) filter.actor = [...filters.actors]
  if (filters.targets.length > 0) filter.target = [...filters.targets]
  if (filters.dateRange) {
    const start = boundOf(filters.dateRange.start)
    const end = boundOf(filters.dateRange.end)
    if (!(start && end && compareInstants(toInstant(start), toInstant(end)) > 0)) {
      if (start) filter.startTime = start
      if (end) filter.endTime = end
    }
  }
  return Object.keys(filter).length > 0 ? filter : null
}

/** A filter as one text, the same for the same filter: what a query key holds. */
export function eventFilterKey(filter: ServerEventFilter | null | undefined): string | null {
  if (!filter) return null
  const sorted = (list?: string[]) => (list && list.length > 0 ? [...new Set(list)].sort() : undefined)
  return JSON.stringify({
    q: filter.q || undefined,
    actor: sorted(filter.actor),
    target: sorted(filter.target),
    involving: sorted(filter.involving),
    startTime: filter.startTime,
    endTime: filter.endTime,
  })
}

/** The filter a key holds (see {@link eventFilterKey}); null for none or a key that is not one. */
export function eventFilterOfKey(key: unknown): ServerEventFilter | null {
  if (typeof key !== 'string') return null
  try {
    const parsed = JSON.parse(key) as ServerEventFilter
    return typeof parsed === 'object' && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

/** Whether the route would list `event` under `filter`. */
export function matchesEventFilter(event: Event, filter: ServerEventFilter): boolean {
  if (filter.actor && filter.actor.length > 0 && !filter.actor.includes(event.actor)) return false
  if (filter.target && filter.target.length > 0 && !filter.target.includes(event.target)) return false
  if (filter.involving && filter.involving.length > 0) {
    if (!filter.involving.includes(event.actor) && !filter.involving.includes(event.target)) return false
  }
  const q = filter.q?.trim().toLowerCase()
  if (q && ![event.description, event.actor, event.target].some((field) => (field ?? '').toLowerCase().includes(q))) {
    return false
  }
  if (filter.startTime || filter.endTime) {
    const at = toInstant(event.timestamp)
    if (filter.startTime && compareInstants(at, toInstant(filter.startTime)) < 0) return false
    if (filter.endTime && compareInstants(at, toInstant(filter.endTime)) > 0) return false
  }
  return true
}
