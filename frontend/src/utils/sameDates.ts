/**
 * Dates of two graphs, or of two versions of one, that have different world
 * calendars. When a graph's calendar is changed and its dates are kept as
 * written, every moment moves and no date does; when the moments are kept, it
 * is the other way round. Either way the author changed no event, so an event
 * is at the same date in both when its moment is the same, or when each
 * graph's calendar writes it the same.
 */

import {
  type AxisTime,
  type WorldCalendarSet,
  dateCalendarOf,
  datePrecisionOf,
  isoOfAxisTime,
  sameCalendarSet,
  sameDateIn,
  toAxisTime,
  toInstant,
} from '@althistory/calendar'
import type { EventPeriods } from '@/services/api'
import type { Arc, Event } from '@/types'

/** A record's date, its moment moved to where `to` writes the date it has in `from`; null when `to` has none. */
function movedTo(
  field: 'timestamp' | 'start_time' | 'end_time',
  value: string,
  metadata: Record<string, unknown> | undefined,
  from: WorldCalendarSet,
  to: WorldCalendarSet
): AxisTime | null {
  const at = toAxisTime(toInstant(value))
  if (at === null) return null
  const known = field === 'timestamp' ? { precision: datePrecisionOf(metadata), calendar: dateCalendarOf(metadata) } : { end: field === 'end_time' }
  // Both sets read through one calendar where they share it, whichever each shows first.
  const shared = to.calendars.some(({ id }) => id === from.primary) ? { ...to, primary: from.primary } : to
  const there = sameDateIn({ at, ...known }, from, shared)
  return there.ok ? there.at : null
}

/** Whether a date is the same in both records: at one moment, or written the same in the calendars of each. */
export function isSameDate(
  field: 'timestamp' | 'start_time' | 'end_time',
  a: Event | Arc,
  b: Event | Arc,
  calendars: { a?: WorldCalendarSet | null; b?: WorldCalendarSet | null }
): boolean {
  const [one, other] = [a, b].map((entity) => String((entity as unknown as Record<string, unknown>)[field] ?? '')) as [string, string]
  const [from, to] = [toAxisTime(toInstant(one)), toAxisTime(toInstant(other))]
  const [mine, theirs] = [a.metadata, b.metadata] as Array<Record<string, unknown> | undefined>
  // A month is another date than its first day, and one of another calendar's another month.
  if (field === 'timestamp' && datePrecisionOf(mine) !== datePrecisionOf(theirs)) return false
  if (from === to && (field !== 'timestamp' || dateCalendarOf(mine) === dateCalendarOf(theirs))) return true
  if (from === null || to === null || !calendars.a || !calendars.b || sameCalendarSet(calendars.a, calendars.b)) return false
  return movedTo(field, one, mine, calendars.a, calendars.b) === to
}

/**
 * How many events each stretch of a history holds, for drawing beside its
 * events once those were placed by {@link alignDates} (`events` as they are,
 * `placed` where they were put). A calendar has years of other lengths, so a
 * period's own edges are laid evenly between where the first and the last of
 * them come to lie; what is not loaded of it is worked out before, where the
 * counts are exact. Null when `to` has not those dates.
 */
export function alignCounts(
  counts: EventPeriods,
  events: readonly Event[],
  placed: readonly Event[],
  from: WorldCalendarSet | null | undefined,
  to: WorldCalendarSet | null | undefined,
  /** Whether an event is among those counted. */
  counted: (event: Event) => boolean = () => true
): EventPeriods | null {
  const first = counts.periods[0]
  const final = counts.periods[counts.periods.length - 1]
  if (placed === events || !first || !final || !from || !to) return counts
  const at = (moment: string) => toAxisTime(toInstant(moment))
  const [origin, next, end] = [at(first.start), at(first.end), at(final.end)]
  const [start, stop] = [movedTo('timestamp', first.start, undefined, from, to), movedTo('timestamp', final.end, undefined, from, to)]
  if (origin === null || next === null || end === null || start === null || stop === null || next <= origin) return null
  const width = next - origin
  const places = (end - origin) / width
  // Rounded up, so that the last event falls in the last.
  const wide = places > 0n ? (stop - start + places - 1n) / places : 0n
  if (wide <= 0n) return null
  const loadedIn = (list: readonly Event[], zero: AxisTime, by: AxisTime): Map<bigint, number> => {
    const held = new Map<bigint, number>()
    for (const event of list) {
      const time = counted(event) ? at(event.timestamp) : null
      if (time === null || time < zero) continue
      const place = (time - zero) / by
      held.set(place, (held.get(place) ?? 0) + 1)
    }
    return held
  }
  const [were, are] = [loadedIn(events, origin, width), loadedIn(placed, start, wide)]
  const periods = counts.periods.flatMap((period) => {
    const from = at(period.start)
    if (from === null) return []
    const place = (from - origin) / width
    const missing = Math.max(0, period.count - (were.get(place) ?? 0))
    const count = missing + (are.get(place) ?? 0)
    const opens = start + place * wide
    return count > 0 ? [{ start: isoOfAxisTime(opens), end: isoOfAxisTime(opens + wide), count }] : []
  })
  const last = counts.last && movedTo('timestamp', counts.last, undefined, from, to)
  return { ...counts, first: isoOfAxisTime(start), last: isoOfAxisTime(last || stop), periods }
}

/**
 * `events`, dated in the calendars `from`, for drawing and comparing beside
 * `others`, dated in `to`: at the moments where `to` writes the dates they
 * have, when that is how the events both hold agree (the dates were kept as
 * written); else as they are (the moments were kept, or `to` has no such date).
 */
export function alignDates(
  events: readonly Event[],
  from: WorldCalendarSet | null | undefined,
  others: readonly Event[],
  to: WorldCalendarSet | null | undefined
): readonly Event[] {
  if (!from || !to || sameCalendarSet(from, to)) return events
  const there = new Map(others.map((event) => [event.id, toAxisTime(toInstant(event.timestamp))]))
  let kept = 0
  let written = 0
  const moved = events.map((event) => {
    const at = movedTo('timestamp', event.timestamp, event.metadata, from, to)
    const other = there.get(event.id)
    if (other !== undefined && other !== null) {
      if (other === toAxisTime(toInstant(event.timestamp))) {
        kept += 1
        return event
      }
      if (other === at) written += 1
    }
    return at === null ? event : { ...event, timestamp: isoOfAxisTime(at) }
  })
  return written > kept ? moved : events
}
