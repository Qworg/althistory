/**
 * Round moments of a calendar, for a mark put down by hand (a drag, a
 * double-click). A pixel of a timeline stands for days or for centuries, so
 * the moment under it is known no better than that: it is recorded at the
 * nearest year, month, day or time that the view can tell apart, never at the
 * millisecond the pixel works out to.
 */

import { type AxisTime } from '../time'
import type { DatePrecision } from '../describe'
import { meanUnitMs } from './axis'
import { type CompiledCalendar, type WorldDate, dateAt, eraOf, lineYear, partLengths, positionOf } from './engine'

/** Finest first. */
const UNITS = ['second', 'minute', 'hour', 'day', 'month', 'year'] as const
export type SnapUnit = (typeof UNITS)[number]

/** A grid of moments: every second, day or month, or every so many years (a power of ten). */
export interface SnapStep {
  unit: SnapUnit
  count: number
}

/** The finest step at least `ms` long (on average), in the calendar's own units. */
export function snapStepFor(calendar: CompiledCalendar, ms: number): SnapStep {
  for (const unit of UNITS) if (meanUnitMs(calendar, unit) >= ms) return { unit, count: 1 }
  const year = meanUnitMs(calendar, 'year')
  let count = 10
  while (year * count < ms && count < 1e9) count *= 10
  return { unit: 'year', count }
}

const rank = (step: SnapStep) => UNITS.indexOf(step.unit) + (step.count > 1 ? Math.log10(step.count) : 0)

/** The coarser of two steps. */
export function coarserStep(a: SnapStep, b: SnapStep): SnapStep {
  return rank(a) >= rank(b) ? a : b
}

/** The next finer step, no finer than a day; null for a day or finer. */
export function finerStep(step: SnapStep): SnapStep | null {
  if (step.count > 1) return { unit: 'year', count: step.count / 10 }
  if (step.unit === 'year') return { unit: 'month', count: 1 }
  if (step.unit === 'month') return { unit: 'day', count: 1 }
  return null
}

/** How much of a date a moment on the step's grid states. */
export function precisionOfStep(step: SnapStep): DatePrecision {
  return step.unit === 'year' || step.unit === 'month' ? step.unit : 'day'
}

/** The first moment of the unit a date is in. */
function startOf(calendar: CompiledCalendar, date: WorldDate, unit: SnapUnit): AxisTime | null {
  const at = UNITS.indexOf(unit)
  return positionOf(calendar, {
    year: date.year,
    part: at > 4 ? 0 : date.part,
    day: at > 3 ? 1 : date.day,
    hour: at > 2 ? 0 : date.hour,
    minute: at > 1 ? 0 : date.minute,
    second: at > 0 ? 0 : date.second,
  })
}

/** The moments of the grid around a position: some before, some after. */
function candidates(calendar: CompiledCalendar, position: AxisTime, step: SnapStep): Array<AxisTime | null> {
  const date = dateAt(calendar, position)
  if (step.unit === 'year') {
    // Round as the year is written ("1850", "300 BCE"), in its own era; past
    // the era's last year, the next era's first.
    const { era, count } = eraOf(calendar.definition, date.year)
    const nextEra = era === 'before' ? undefined : calendar.definition.eras?.[era + 1]?.from
    const below = Math.floor(count / step.count) * step.count
    return [below, below + step.count].map((written) => {
      const year = lineYear(calendar.definition, era, Math.max(1, written))
      return positionOf(calendar, { year: nextEra === undefined ? year : Math.min(year, nextEra), part: 0, day: 1, hour: 0, minute: 0, second: 0 })
    })
  }
  if (step.unit === 'month') {
    // Not festival days: an event put down by hand is dated to a month.
    const parts = calendar.definition.parts
    const months = parts.some((part) => !part.intercalary)
    return [date.year - 1, date.year, date.year + 1].flatMap((year) => {
      const lengths = partLengths(calendar, year)
      return parts.map((part, index) =>
        lengths[index]! > 0 && (!months || !part.intercalary) ? positionOf(calendar, { year, part: index, day: 1, hour: 0, minute: 0, second: 0 }) : null
      )
    })
  }
  const start = startOf(calendar, date, step.unit)
  if (start === null) return []
  const next = dateAt(calendar, start + BigInt(Math.ceil(meanUnitMs(calendar, step.unit) * 1.5)))
  return [start, startOf(calendar, next, step.unit)]
}

/**
 * The moment of the step's grid nearest to `position` (the earlier of two as
 * near); the position itself where the grid leaves the timeline's range.
 */
export function snapToStep(calendar: CompiledCalendar, position: AxisTime, step: SnapStep): AxisTime {
  let best: AxisTime | null = null
  const distance = (at: AxisTime) => (at < position ? position - at : at - position)
  for (const at of candidates(calendar, position, step)) {
    if (at !== null && (best === null || distance(at) < distance(best))) best = at
  }
  return best ?? position
}

/**
 * How much time to show either side of a date with nothing beside it, in
 * milliseconds: five years around a year, half a year around anything closer,
 * so that the axis under it names its year.
 */
export function spanAroundDate(calendar: CompiledCalendar, precision: DatePrecision): number {
  return meanUnitMs(calendar, 'year') * (precision === 'year' ? 5 : 0.5)
}
