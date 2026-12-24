import type { Arc, Event, TimeRange } from '@/types'
import { clampedAddInstantMs, instantExtent } from '@/utils/timeScale'
import { type WorldCalendarSet, datePrecisionOf, msApart, primaryCalendar, spanAroundDate, toAxisTime, toInstant } from '@althistory/calendar'

/** The first and last moment of some events and arcs, with room at each end. Null for none. */
export function paddedExtent(events: readonly Event[], arcs: readonly Arc[], calendar: WorldCalendarSet | null): TimeRange | null {
  const extent = instantExtent([
    ...events.map((e) => toInstant(e.timestamp)),
    ...arcs.flatMap((a) => [toInstant(a.start_time), toInstant(a.end_time)]),
  ])
  if (!extent) return null
  const [first, last] = extent
  const range = msApart(first, last)
  // 2% either side, so that marks spread across about 96% of the width and
  // none sits on the edge (ten seconds at least). One moment alone has no
  // range to take a share of: it gets the years, or the year, around it, by
  // how much of its date is known (it was drawn on an axis of seconds).
  const pad = range > 0 ? Math.max(range * 0.02, 10_000) : spanAroundDate(primaryCalendar(calendar), datePrecisionOf(events[0]?.metadata))
  return { start: clampedAddInstantMs(first, -pad), end: clampedAddInstantMs(last, pad) }
}

/** The least the timeline can always be zoomed in, however sparse the history. */
const BASE_MAX_ZOOM = 20
/** How far apart (px) the two closest events are drawn when the timeline is zoomed in all the way. */
const SEPARATED_PX = 48
/** No further than this: d3's transform is in doubles, and past it a pan would move in steps anyone can see. */
const MAX_ZOOM_LIMIT = 2 ** 44

/** The time between each moment and the next later one, in ms. */
function gaps(moments: Array<bigint | null>): number[] {
  const times = moments.filter((at): at is bigint => at !== null).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  const found: number[] = []
  for (let i = 1; i < times.length; i++) {
    const gap = times[i]! - times[i - 1]!
    if (gap > 0n) found.push(Number(gap))
  }
  return found
}

/**
 * How far the timeline zooms in, from the whole extent (1): until the two
 * closest events (or the ends of the shortest arc) stand apart. A fixed limit
 * left four events of one century a single dot in a history that starts with
 * the dinosaurs.
 */
export function maxZoomFor(events: readonly Event[], arcs: readonly Arc[], extent: TimeRange, innerWidth: number): number {
  const span = msApart(extent.start, extent.end)
  if (!(span > 0) || !(innerWidth > 0)) return BASE_MAX_ZOOM
  let closest = Infinity
  for (const gap of gaps(events.map((e) => toAxisTime(e.timestamp)))) closest = Math.min(closest, gap)
  for (const arc of arcs) {
    const length = msApart(toInstant(arc.start_time), toInstant(arc.end_time))
    if (length > 0) closest = Math.min(closest, length)
  }
  // A second at the closest: the finest a date is written to.
  const narrowest = (Math.max(closest, 1000) * innerWidth) / SEPARATED_PX
  return Math.min(MAX_ZOOM_LIMIT, Math.max(BASE_MAX_ZOOM, span / narrowest))
}

/**
 * The stretch of time to zoom to for one event: wide enough to show the
 * nearest event at another moment, or the event's own year when it is alone.
 */
export function rangeAroundEvent(event: Event, events: readonly Event[], calendar: WorldCalendarSet | null): TimeRange | null {
  const at = toAxisTime(event.timestamp)
  if (at === null) return null
  let nearest: bigint | null = null
  for (const other of events) {
    const time = toAxisTime(other.timestamp)
    if (time === null || time === at) continue
    const gap = time > at ? time - at : at - time
    if (nearest === null || gap < nearest) nearest = gap
  }
  const pad = nearest === null ? spanAroundDate(primaryCalendar(calendar), datePrecisionOf(event.metadata)) : Number(nearest) * 4
  const date = toInstant(event.timestamp)
  return { start: clampedAddInstantMs(date, -pad), end: clampedAddInstantMs(date, pad) }
}
