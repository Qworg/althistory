/**
 * A graph's calendar replaced by another (docs/specs/world-calendars.md, Req
 * 19): what each stored moment reads as in either, and the moment at which
 * the new calendar writes the date the old one did.
 */

import type { DatePrecision } from '../describe'
import { formatHistoricalDateAt } from '../locale'
import { formatHistoricalEnd } from '../entry'
import { type AxisTime, inAxisRange, instantOfAxisTime } from '../time'
import type { WorldCalendarSet } from './definition'
import { calendarIn, dateAt, eraOf, positionOf, splitPosition } from './engine'
import { formatWorldYearOf, readWorldInput, worldPeriod } from './notation'
import { sameNameKey } from '../text'

/** A moment of a history, with what decides how it is shown. */
export interface ShownMoment {
  at: AxisTime
  /** How much of the date is known (an event's `datePrecision`); a day, with its time, when left out. */
  precision?: DatePrecision
  /** The calendar a month or a year was given in (an event's `dateCalendar`). */
  calendar?: string
  /** An end (an arc's): a day's last moment is written as that day. */
  end?: boolean
}

/** A moment as the app writes it, in a world's calendars or, with none, the Gregorian one. */
export function shownMoment(moment: ShownMoment, set: WorldCalendarSet | null): string {
  const date = instantOfAxisTime(moment.at)
  if (!date) return 'Invalid date'
  if (moment.end) return formatHistoricalEnd(date, 'en-US', set)
  return formatHistoricalDateAt(date, moment.precision ?? 'day', 'en-US', set, moment.calendar)
}

export type MovedMoment =
  | { ok: true; at: AxisTime; /** The calendar the date is one of, in the new set. */ calendar: string }
  | { ok: false; reason: string }

/**
 * The moment whose date in `to` is the one `moment` has in `from`: the same
 * year of the same era, the month of the same name, the day, hour, minute and
 * second. A month or a year stays one, of the calendar it was given in where
 * `to` still has that; a day's last moment, for an end, stays its last. Not
 * ok, with the reason, when `to` has no such date.
 */
export function sameDateIn(moment: ShownMoment, from: WorldCalendarSet, to: WorldCalendarSet): MovedMoment {
  const precision = moment.precision ?? 'day'
  const given = precision === 'day' ? undefined : moment.calendar
  const source = calendarIn(from, from.calendars.some((definition) => definition.id === given) ? given : undefined)
  const target = calendarIn(to, precision !== 'day' && to.calendars.some((definition) => definition.id === source.definition.id) ? source.definition.id : undefined)
  const date = dateAt(source, moment.at)
  const { era, count } = eraOf(source.definition, date.year)
  const written = formatWorldYearOf(source.definition, date.year)
  const input = {
    calendar: target.definition.id,
    era: era === 'before' ? 'before' : (source.definition.eras?.[era]?.label ?? ''),
    year: count,
    ...(precision === 'year' ? {} : { month: source.definition.parts[date.part]!.name }),
    ...(precision === 'day' ? { day: date.day, hour: date.hour, minute: date.minute, second: date.second } : {}),
  }
  const endsDay = moment.end === true && splitPosition(source, moment.at).msInDay === source.dayMs - 1
  // The end of a day is that day's in the new calendar, whatever its hours.
  const read = readWorldInput(to, endsDay ? { ...input, hour: 0, minute: 0, second: 0 } : input)
  if (!read.ok) return { ok: false, reason: read.error }
  if (sameNameKey(formatWorldYearOf(target.definition, read.fields.year)) !== sameNameKey(written)) {
    return { ok: false, reason: `${target.definition.name} has no year "${written}"` }
  }
  const beyond = { ok: false as const, reason: 'that date is beyond the range the timeline holds' }
  if (endsDay) {
    const period = worldPeriod(target, read.fields, 'day')
    return period ? { ok: true, at: period.end, calendar: target.definition.id } : beyond
  }
  if (precision !== 'day') return { ok: true, at: read.position, calendar: target.definition.id }
  // Milliseconds into the second, no more than the new calendar's second has.
  const into = moment.at - (positionOf(source, date) ?? moment.at)
  const { hour, minute, second } = read.fields
  const { minutesPerHour, secondsPerMinute } = target.time
  const index = (hour * minutesPerHour + minute) * secondsPerMinute + second
  const lasts = BigInt(Math.ceil(((index + 1) * target.dayMs) / target.secondsPerDay) - Math.ceil((index * target.dayMs) / target.secondsPerDay))
  let at = read.position + (into < lasts ? into : lasts - 1n)
  // An end with a time must not become its day's last moment, which reads as the day alone.
  if (moment.end && splitPosition(target, at).msInDay === target.dayMs - 1) at -= 1n
  // A day of a few seconds can be too short for each of its times to have a moment.
  const there = dateAt(target, at)
  if (there.hour !== hour || there.minute !== minute || there.second !== second) {
    return { ok: false, reason: `a day of ${to.dayLength} seconds is too short to hold that time` }
  }
  return inAxisRange(at) ? { ok: true, at, calendar: target.definition.id } : beyond
}
