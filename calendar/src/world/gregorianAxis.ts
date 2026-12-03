/**
 * Ticks for a timeline without a world calendar, by arithmetic, so that an
 * axis can run past what a Date holds (docs/specs/deep-time.md, Req 12). The
 * app draws the rest of a real history's axis with d3's own ticks, as it
 * always did. The ticks fall on the proleptic Gregorian calendar's round
 * years, months, days and hours.
 *
 * A tick is written as a person types a date, in every locale, so that it
 * reads back where it is typed (`readDateBound`): ASCII digits, `BCE` after a
 * year before 1 CE and nothing after one from 1 CE on, a month or day in the
 * bound syntax ("250000000 BCE", "300000", "44-03-01 BCE"). A time of day
 * after a day's first moment is its UTC hours and minutes ("14:30"), with the
 * seconds on an axis ticked in seconds ("14:30:05") and the milliseconds on
 * one ticked finer ("14:30:05.250").
 */

import { formatBoundAt } from '../bounds'
import { type AxisTime, civilOfAxisTime, instantOfAxisTime } from '../time'
import { type TickLabeller, type TickUnit, type WorldTick, worldTicks } from './axis'
import type { WorldCalendarSet } from './definition'
import { calendarIn } from './engine'
import { gregorianDefinition } from './legacy'

const GREGORIAN_AXIS: WorldCalendarSet = {
  version: 2,
  dayLength: 86_400,
  calendars: [{ ...gregorianDefinition({ id: 'gregorian', name: 'Gregorian', eraLabel: 'CE' }), beforeEra: 'BCE' }],
  primary: 'gregorian',
}

const pad2 = (value: number) => String(value).padStart(2, '0')

/** The UTC time of a moment to a tick unit: "14:30", "14:30:05" for seconds, "14:30:05.250" for milliseconds. */
function timeOf(position: AxisTime, unit: TickUnit): string {
  const { hour, minute, second, millisecond } = civilOfAxisTime(position)
  const time = `${pad2(hour)}:${pad2(minute)}`
  if (unit === 'second') return `${time}:${pad2(second)}`
  if (unit === 'millisecond') return `${time}:${pad2(second)}.${String(millisecond).padStart(3, '0')}`
  return time
}

/** Whether a moment is the first of its UTC day. */
const dayStart = (position: AxisTime) => timeOf(position, 'millisecond') === '00:00:00.000'

/** Tick labels in the typed syntax, at the unit's precision. */
const typedLabels: TickLabeller = (unit, ticks) => {
  const dates = ticks.map((position) => instantOfAxisTime(position) ?? new Date(NaN))
  let labels: string[]
  if (unit === 'year' || unit === 'month' || unit === 'day') {
    labels = dates.map((date) => formatBoundAt(date, unit))
  } else {
    // As a d3 axis reads: a day's first moment by its date, the rest by their time.
    // The day of the rest is the axis's to name, beside them (the app draws it as a caption).
    labels = ticks.map((position, index) => (dayStart(position) ? formatBoundAt(dates[index]!, 'day') : timeOf(position, unit)))
  }
  if (!labelsDistinctPerDay(labels)) labels = ticks.map((position, index) => `${formatBoundAt(dates[index]!, 'day')} ${timeOf(position, unit)}`)
  return labels
}

/**
 * Ticks over a domain on the proleptic Gregorian calendar: at most `maxTicks`,
 * in order, on round units, each labelled differently, in the typed syntax.
 */
export function gregorianTicks(domain: readonly [AxisTime | number, AxisTime | number], maxTicks: number): WorldTick[] {
  return worldTicks(calendarIn(GREGORIAN_AXIS), domain, maxTicks, typedLabels)
}

/** A label that is a time of day alone ("12:00", "11:59:50", "11:59:59.500"): it names no day. */
function isBareTimeLabel(label: string): boolean {
  return /^\d{2}:\d{2}(:\d{2}(\.\d{3})?)?$/.test(label)
}

/**
 * Whether a set of tick labels tells its ticks apart, counting a time of day
 * that repeats on either side of a dated tick as different: a day-long view
 * across midnight ("12:00", "18:00", "44-03-15 BCE", "06:00", "12:00") reads
 * back, because a bare time belongs to the day of the dated tick before it (or,
 * before any, the first day the axis's caption names). Every other label must
 * be unique in the whole set.
 */
export function labelsDistinctPerDay(labels: readonly string[]): boolean {
  const dated = new Set<string>()
  let times = new Set<string>()
  for (const label of labels) {
    if (isBareTimeLabel(label)) {
      if (times.has(label)) return false
      times.add(label)
    } else {
      if (dated.has(label)) return false
      dated.add(label)
      // A day's first moment (its date alone) starts the next day's times.
      if (!/ \d{2}:\d{2}/.test(label)) times = new Set()
    }
  }
  return true
}
