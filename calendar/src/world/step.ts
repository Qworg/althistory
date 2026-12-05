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

/** A span in a calendar's own units: whole years, then whole months, then whole days. */
export interface CalendarSpan {
  years: number
  months: number
  days: number
}

/** A position's month, counted from the calendar's epoch: a festival period counts as the month before it. */
function monthCount(calendar: CompiledCalendar, position: AxisTime): number {
  const date = dateAt(calendar, position)
  const months = calendar.definition.parts.filter((definition) => !definition.intercalary).length
  const before = calendar.definition.parts.slice(0, date.part + 1).filter((definition) => !definition.intercalary).length
  return date.year * months + before - 1
}

/**
 * How long from `from` to `to` in `calendar`: the most whole months `m` for
 * which the step of `m` months from `from` is not after `to`, as years and
 * months, then the whole days left. A world's year is no fixed number of
 * milliseconds (nor a Gregorian one 365 days), so a span of them is counted
 * in the calendar, never as `ms / 365 days`. Null when `to` is before `from`.
 */
export function calendarSpanIn(calendar: CompiledCalendar, from: AxisTime, to: AxisTime): CalendarSpan | null {
  if (to < from) return null
  const perYear = calendar.definition.parts.filter((definition) => !definition.intercalary).length
  const step = (count: number) => addCalendarStepIn(calendar, from, { unit: 'month', count })
  const within = (count: number) => {
    const moved = step(count)
    return moved !== null && moved <= to
  }
  // The months between the two by their fields, then the step's own rule:
  // a day cut to a short month can make it one fewer.
  let count = Math.max(0, monthCount(calendar, to) - monthCount(calendar, from))
  while (count > 0 && !within(count)) count -= 1
  while (within(count + 1)) count += 1
  const reached = step(count) ?? from
  const days = Number((to - reached) / BigInt(calendar.dayMs))
  const years = Math.floor(count / perYear)
  return { years, months: count - years * perYear, days }
}

/**
 * How long from `start` to `end` in a graph's calendar: the world's primary
 * calendar when it has world calendars, otherwise the Gregorian one (UTC).
 * Null for an invalid Date, or when `end` is before `start`.
 */
export function calendarSpan(start: Date, end: Date, calendars: WorldCalendarSet | null): CalendarSpan | null {
  const from = axisOf(start)
  const to = axisOf(end)
  if (from === null || to === null) return null
  return calendarSpanIn(primaryCalendar(calendars), from, to)
}

/** A graph's calendar, compiled: the world's primary when it has world calendars, otherwise the Gregorian one. */
export function primaryCalendar(calendars: WorldCalendarSet | null): CompiledCalendar {
  return calendars ? calendarIn(calendars) : (gregorian ??= compileCalendar(gregorianDefinition({}), 86_400))
}

/**
 * How many of `calendar`'s years from `from` to `to`: the most whole years
 * whose step from `from` is not after `to`, and the part of the next year
 * (from that step to the one after) that has passed, from 0 up to but not
 * including 1. For a rate per year in the calendar's own years, which a
 * world's are, and a Gregorian one's are of 365 or 366 days (never 365.25).
 * Null when `to` is before `from`.
 */
export function elapsedYearsIn(calendar: CompiledCalendar, from: AxisTime, to: AxisTime): { years: number; fraction: number } | null {
  if (to < from) return null
  const at = (count: number) => addCalendarStepIn(calendar, from, { unit: 'year', count })
  const within = (count: number) => {
    const moved = at(count)
    return moved !== null && moved <= to
  }
  let years = Math.max(0, dateAt(calendar, to).year - dateAt(calendar, from).year)
  while (years > 0 && !within(years)) years -= 1
  while (within(years + 1)) years += 1
  const base = at(years) ?? from
  const next = at(years + 1)
  if (next === null || next <= base) return { years, fraction: 0 }
  return { years, fraction: Math.min(Number(to - base) / Number(next - base), 1 - Number.EPSILON) }
}

/**
 * {@link elapsedYearsIn} in a graph's calendar, for two Dates, as one number
 * (past 2^52 years the part of a year is lost to rounding). Null for an
 * invalid Date, or when `end` is before `start`.
 */
export function elapsedYears(start: Date, end: Date, calendars: WorldCalendarSet | null): number | null {
  const from = axisOf(start)
  const to = axisOf(end)
  if (from === null || to === null) return null
  const elapsed = elapsedYearsIn(primaryCalendar(calendars), from, to)
  return elapsed === null ? null : elapsed.years + elapsed.fraction
}
