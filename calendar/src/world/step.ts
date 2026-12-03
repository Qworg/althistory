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
 * day; a month with no days that year (a festival kept only in some years)
 * gives the first day after where it would be. Null past the axis's bound.
 */
export function yearBeforeIn(calendar: CompiledCalendar, position: AxisTime): AxisTime | null {
  const date = dateAt(calendar, position)
  const year = date.year - 1
  const length = partLengths(calendar, year)[date.part]!
  const day = length === 0 ? 1 : Math.min(date.day, length)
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
