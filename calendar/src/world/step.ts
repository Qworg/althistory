/**
 * Stepping a moment back by one of a calendar's own years: the same month,
 * day and time of day, a year earlier. A world's year is not 365 days of
 * 24 hours (its days may be 20 or 30 hours long, its years festival-ended),
 * so this is done in the calendar, never with a fixed span of milliseconds.
 */

import { type AxisTime, axisOf, inAxisRange, instantOfAxisTime } from '../time'
import { type WorldCalendarSet } from './definition'
import { type CompiledCalendar, axisDayOf, calendarIn, compileCalendar, dateAt, joinPosition, partLengths, splitPosition } from './engine'
import { gregorianDefinition } from './legacy'

/**
 * The position one year of `calendar` before `position`: the same month, day
 * and time of day, in the year before. A day the month does not have that
 * year (the 29th of a February that year has 28) is cut to the month's last
 * day (every part of a valid calendar has at least one day in every year).
 * Null past the axis's bound.
 */
export function yearBeforeIn(calendar: CompiledCalendar, position: AxisTime): AxisTime | null {
  const date = dateAt(calendar, position)
  const year = date.year - 1
  const length = partLengths(calendar, year)[date.part]!
  const day = Math.min(date.day, length)
  const axisDay = axisDayOf(calendar, { year, part: date.part, day })
  if (!Number.isSafeInteger(axisDay)) return null
  const back = joinPosition(calendar, axisDay, splitPosition(calendar, position).msInDay)
  return inAxisRange(back) ? back : null
}

let gregorian: CompiledCalendar | undefined

/**
 * The moment one year before `date`: a year of the world's primary calendar
 * when the graph has world calendars, otherwise a Gregorian year (UTC). An
 * invalid Date when `date` is invalid or the year before is past the bound.
 */
export function yearBefore(date: Date, calendars: WorldCalendarSet | null): Date {
  const time = axisOf(date)
  if (time === null) return new Date(NaN)
  const calendar = calendars ? calendarIn(calendars) : (gregorian ??= compileCalendar(gregorianDefinition({}), 86_400))
  const back = yearBeforeIn(calendar, time)
  return (back === null ? null : instantOfAxisTime(back)) ?? new Date(NaN)
}

/** A span of a calendar's own units: so many of its years, or of its months. */
export interface CalendarStep {
  unit: 'year' | 'month'
  /** A whole number; negative steps back. */
  count: number
}

/**
 * The position `step` after `position` in `calendar`: the same day of the
 * month and time of day, `count` of the calendar's years or months later. A
 * month is a part that is not intercalary (a festival period between months
 * is not one): a moment in a festival period counts from the month before
 * it. A day the target month does not have that year is cut to its last day.
 * A year keeps the part, as {@link yearBeforeIn} does. Null past the axis's
 * bound, or for a count that is not a whole number.
 *
 * For a series of steps, take each from the start (`count × n`), not from the
 * step before: a day cut to a short month is cut again by every later step
 * taken from it (Jan 31, Feb 28, Mar 28...), where from the start it is not
 * (Jan 31, Feb 28, Mar 31).
 */
export function addCalendarStepIn(calendar: CompiledCalendar, position: AxisTime, step: CalendarStep): AxisTime | null {
  if (!Number.isSafeInteger(step.count)) return null
  const date = dateAt(calendar, position)
  let year = date.year
  let part = date.part
  if (step.unit === 'year') {
    year += step.count
  } else {
    // A valid calendar has at least one part that is not intercalary.
    const months = calendar.definition.parts.flatMap((definition, index) => (definition.intercalary ? [] : [index]))
    let month = months.filter((index) => index <= date.part).length - 1
    if (month < 0) {
      year -= 1
      month = months.length - 1
    }
    const total = year * months.length + month + step.count
    if (!Number.isSafeInteger(total)) return null
    year = Math.floor(total / months.length)
    part = months[total - year * months.length]!
  }
  if (!Number.isSafeInteger(year)) return null
  const day = Math.min(date.day, partLengths(calendar, year)[part]!)
  const axisDay = axisDayOf(calendar, { year, part, day })
  if (!Number.isSafeInteger(axisDay)) return null
  const moved = joinPosition(calendar, axisDay, splitPosition(calendar, position).msInDay)
  return inAxisRange(moved) ? moved : null
}

/**
 * The moment `step` after `date` in a graph's calendar: the world's primary
 * calendar when it has world calendars, otherwise the Gregorian one (UTC). A
 * world's month or year is no fixed number of milliseconds, so a step of them
 * is taken here, never as `count × 30.4 days`. An invalid Date when `date` is
 * invalid or the result is past the bound.
 */
export function addCalendarStep(date: Date, calendars: WorldCalendarSet | null, step: CalendarStep): Date {
  const time = axisOf(date)
  if (time === null) return new Date(NaN)
  const calendar = calendars ? calendarIn(calendars) : (gregorian ??= compileCalendar(gregorianDefinition({}), 86_400))
  const moved = addCalendarStepIn(calendar, time, step)
  return (moved === null ? null : instantOfAxisTime(moved)) ?? new Date(NaN)
}
