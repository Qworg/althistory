/**
 * Where a timeline in a world calendar puts its ticks, and what it calls them
 * (docs/specs/world-calendars.md, Req 17); and filter bounds written in a
 * world's notation (Req 15).
 */

import { type AxisTime, MAX_AXIS_MS, MIN_AXIS_MS, inAxisRange, isoOfAxisTime } from '../time'
import type { WorldCalendarSet } from './definition'
import { type CompiledCalendar, type WorldDate, calendarIn, dateAt, joinPosition, positionOf, splitPosition } from './engine'
import { formatWorldFields, formatWorldTime, parseWorldDate, parseWorldText, type WorldPrecision, worldPeriod } from './notation'

export interface WorldTick {
  /** Where on the axis (time.ts). */
  position: AxisTime
  label: string
}

/**
 * The unit an axis is ticked in. A second is the calendar's own (a day's
 * length over its seconds); a millisecond is the axis's, counted from the
 * start of the calendar's second it falls in.
 */
export type TickUnit = 'year' | 'month' | 'day' | 'hour' | 'minute' | 'second' | 'millisecond'
type Unit = TickUnit

/** The units from coarsest to finest. */
const UNITS: readonly Unit[] = ['year', 'month', 'day', 'hour', 'minute', 'second', 'millisecond']

/**
 * Labels for ticks of one unit, one per tick, each different. {@link worldTicks}
 * writes them in the calendar's notation; the Gregorian axis, as the date
 * formatters write dates (gregorianAxis.ts).
 */
export type TickLabeller = (unit: TickUnit, ticks: AxisTime[]) => string[]

const BASE_STEPS: Record<Exclude<Unit, 'year'>, number[]> = {
  month: [1, 2, 3, 6],
  day: [1, 2, 5, 10],
  hour: [1, 2, 3, 6, 12],
  minute: [1, 5, 10, 15, 30],
  second: [1, 5, 10, 15, 30],
  millisecond: [1, 2, 5, 10, 20, 50, 100, 200, 500],
}

/**
 * A unit's round steps: the usual ones, then 1-2-5 steps past them up to the
 * most the calendar has of it (a day of a thousand hours steps by 200). Only
 * those that tick evenly (see {@link evenSteps}), unless `uneven` ones will do.
 */
function stepsOf(calendar: CompiledCalendar, unit: Exclude<Unit, 'year'>, uneven = false): number[] {
  const most =
    unit === 'month'
      ? calendar.definition.parts.length
      : unit === 'day'
        ? Math.max(...calendar.definition.parts.map((part) => part.days)) + 2
        : unit === 'hour'
          ? calendar.time.hoursPerDay
          : unit === 'minute'
            ? calendar.time.minutesPerHour
            : unit === 'second'
              ? calendar.time.secondsPerMinute
              : Math.ceil(secondMs(calendar))
  const steps = roundSteps(BASE_STEPS[unit], most)
  return !uneven && (unit === 'hour' || unit === 'minute' || unit === 'second') ? evenSteps(steps, most) : steps
}

/** The usual steps of a unit there are `most` of, and 1-2-5 steps past them. */
function roundSteps(usual: readonly number[], most: number): number[] {
  const steps = [...usual]
  // Only a unit divided far more finely than Earth's (a thousand hours) needs
  // more: 24 hours stepped by 20, or 12 months by 10, would tick unevenly.
  if (most <= steps[steps.length - 1]! * 4) return steps
  for (let power = 10; power < most; power *= 10) {
    for (const step of [power, 2 * power, 5 * power]) if (step > steps[steps.length - 1]! && step < most) steps.push(step)
  }
  return steps
}

/**
 * The steps of a unit its parent holds `most` of: the usual ones where they
 * all divide it, as they do 24 hours and 60 minutes. Otherwise the numbers
 * that do, so the ticks stay even across midnight (20 hours step by 5 or 10,
 * not 12), where there are enough of them to choose from; and else (22
 * hours, 97 minutes) the usual ones too, but for those whose last step in the
 * parent would be under half of the others.
 */
function evenSteps(usual: readonly number[], most: number): number[] {
  if (usual.every((step) => most % step === 0)) return [...usual]
  const divisors: number[] = []
  for (let step = 1; step * step <= most; step++) if (most % step === 0) divisors.push(...new Set([step, most / step]))
  divisors.sort((a, b) => a - b)
  const steps = divisors.filter((step) => step < most)
  if (steps.length > 0 && steps.every((step, index) => divisors[index + 1]! <= step * 3)) return steps
  const nearlyEven = usual.filter((step) => step < most && (most % step === 0 || (most % step) * 2 >= step))
  return [...new Set([1, ...steps, ...nearlyEven])].sort((a, b) => a - b)
}

/** Year steps of the 1-2-5 series, as far as a span of `years` needs (a calendar's year can be two days long). */
function yearSteps(years: number): number[] {
  const steps: number[] = []
  for (let power = 1; steps.length === 0 || steps[steps.length - 1]! < years; power *= 10) steps.push(power, 2 * power, 5 * power)
  return steps
}

/** A unit a rate can be given per: the tick units, and a week. */
export type RateUnit = TickUnit | 'week'

/**
 * A unit's mean length in the calendar, in milliseconds: its own day, its
 * year over its leap cycle, its month as that year over its parts, its week
 * as its own week's days (seven where it has no week). For a rate, such as
 * events per month in a world whose months are not Gregorian ones.
 */
export function meanUnitMs(calendar: CompiledCalendar, unit: RateUnit): number {
  if (unit === 'week') return (calendar.definition.week?.days.length ?? 7) * calendar.dayMs
  return unitMs(calendar, unit)
}

/** A unit's average length in milliseconds, for estimating how many ticks a step makes. */
function unitMs(calendar: CompiledCalendar, unit: Unit): number {
  const yearDays = calendar.cycleDays / calendar.cycleYears
  if (unit === 'year') return yearDays * calendar.dayMs
  if (unit === 'month') return (yearDays / calendar.definition.parts.length) * calendar.dayMs
  if (unit === 'day') return calendar.dayMs
  if (unit === 'hour') return calendar.dayMs / calendar.time.hoursPerDay
  if (unit === 'minute') return calendar.dayMs / (calendar.time.hoursPerDay * calendar.time.minutesPerHour)
  if (unit === 'second') return secondMs(calendar)
  return 1
}

/** The length of the calendar's second, in milliseconds (a mean: a second starts on a whole millisecond). */
function secondMs(calendar: CompiledCalendar): number {
  return calendar.dayMs / calendar.secondsPerDay
}

/** Milliseconds into its day at which the calendar's second `index` (counted from the day's start) begins, as positionOf puts it. */
function secondStart(calendar: CompiledCalendar, index: number): number {
  // A day is at most 1e9 ms and a second index at most 1e6 per day, so the product is exact.
  return Math.ceil((index * calendar.dayMs) / calendar.secondsPerDay)
}

/** The calendar's second (counted from the day's start) that a millisecond into the day falls in. */
function secondIndexAt(calendar: CompiledCalendar, msInDay: number): number {
  return Math.floor((msInDay * calendar.secondsPerDay) / calendar.dayMs)
}

/** How many of the calendar's seconds a sub-day unit is, and how many of it its parent unit (day, hour, minute) holds. */
function subDayUnit(calendar: CompiledCalendar, unit: 'hour' | 'minute' | 'second'): { seconds: number; perParent: number } {
  const { hoursPerDay, minutesPerHour, secondsPerMinute } = calendar.time
  if (unit === 'hour') return { seconds: minutesPerHour * secondsPerMinute, perParent: hoursPerDay }
  if (unit === 'minute') return { seconds: secondsPerMinute, perParent: minutesPerHour }
  return { seconds: 1, perParent: secondsPerMinute }
}

/**
 * The round line years in [from, to] for a step, in order, computed era by
 * era rather than year by year (a span can hold hundreds of millions of a
 * short calendar's years): in an era, its year 1 (unless `withEraStarts` is
 * false) and the counts that are multiples of the step; before the first
 * era, the counts back that are.
 * Null when there are more than `limit`.
 */
function roundYears(calendar: CompiledCalendar, from: number, to: number, step: number, limit: number, withEraStarts = true): number[] | null {
  const eras = calendar.definition.eras ?? [{ label: '', from: 1 }]
  const years: number[] = []
  const add = (year: number) => {
    if (year >= from && year <= to && years[years.length - 1] !== year) years.push(year)
    return years.length <= limit
  }
  // Before the first era: counts back (first.from - year) that are multiples of the step, latest count first.
  const first = eras[0]!.from
  if (from < first) {
    const highest = first - from
    const lowest = Math.max(1, first - Math.min(to, first - 1))
    for (let count = Math.floor(highest / step) * step; count >= lowest; count -= step) {
      if (count >= 1 && !add(first - count)) return null
    }
  }
  for (const [index, era] of eras.entries()) {
    const end = index + 1 < eras.length ? eras[index + 1]!.from - 1 : Infinity
    const lo = Math.max(from, era.from)
    const hi = Math.min(to, end)
    if (lo > hi) continue
    if (withEraStarts && !add(era.from)) return null
    // Counts (year - from + 1) that are multiples of the step.
    const firstCount = Math.max(step, Math.ceil((lo - era.from + 1) / step) * step)
    for (let count = firstCount; era.from + count - 1 <= hi; count += step) {
      if (!add(era.from + count - 1)) return null
    }
  }
  return years.sort((a, b) => a - b)
}

/** The ticks of one unit and step within [lo, hi], or null when there would be more than `limit`. */
function ticksOf(calendar: CompiledCalendar, unit: Unit, step: number, lo: AxisTime, hi: AxisTime, limit: number): AxisTime[] | null {
  const out: AxisTime[] = []
  const push = (position: AxisTime | null) => {
    if (position !== null && position >= lo && position <= hi) out.push(position)
    return out.length <= limit
  }
  const first = dateAt(calendar, lo)
  const last = dateAt(calendar, hi)
  if (unit === 'year') {
    // Each era's first year is a tick, unless eras are so short that their
    // starts alone would crowd the axis: then only the round counts.
    const startOf = (year: number) => positionOf(calendar, { year, part: 0, day: 1, hour: 0, minute: 0, second: 0 })
    const inDomain = (years: number[] | null) =>
      years && years.map(startOf).filter((position): position is AxisTime => position !== null && position >= lo && position <= hi)
    const withStarts = inDomain(roundYears(calendar, first.year, last.year, step, limit + 2))
    const chosen = withStarts && withStarts.length <= limit ? withStarts : inDomain(roundYears(calendar, first.year, last.year, step, limit + 2, false))
    if (!chosen || chosen.length > limit) return null
    out.push(...chosen)
  } else if (unit === 'month') {
    for (let year = first.year; year <= last.year; year++) {
      for (let part = 0; part < calendar.definition.parts.length; part += step) {
        if (!push(positionOf(calendar, { year, part, day: 1, hour: 0, minute: 0, second: 0 }))) return null
      }
    }
  } else {
    const from = splitPosition(calendar, lo)
    const to = splitPosition(calendar, hi)
    for (let axisDay = from.axisDay; axisDay <= to.axisDay; axisDay++) {
      if (unit === 'day') {
        const date = dateAt(calendar, joinPosition(calendar, axisDay))
        if ((date.day - 1) % step === 0 && !push(joinPosition(calendar, axisDay))) return null
        continue
      }
      // Only the part of the day the domain reaches (a day can have a million seconds).
      const firstSecond = axisDay === from.axisDay ? secondIndexAt(calendar, from.msInDay) : 0
      const lastSecond = axisDay === to.axisDay ? secondIndexAt(calendar, to.msInDay) : calendar.secondsPerDay - 1
      if (unit === 'millisecond') {
        // In each of the calendar's seconds, the milliseconds from its start that are multiples of the step.
        // Only those the domain reaches: a second can last far longer than the domain.
        const fromMs = axisDay === from.axisDay ? from.msInDay : 0
        const toMs = axisDay === to.axisDay ? to.msInDay : calendar.dayMs - 1
        for (let second = firstSecond; second <= lastSecond; second++) {
          const start = secondStart(calendar, second)
          const length = secondStart(calendar, second + 1) - start
          const end = Math.min(start + length - 1, toMs)
          for (let ms = Math.max(0, Math.ceil((fromMs - start) / step) * step); start + ms <= end; ms += step) {
            // Not one closer than a step to the next second's start, where it would crowd that tick
            // (in a 1,250 ms second stepped by 500: 0 and 500, not 1,000).
            if (ms > 0 && ms + step > length) break
            if (!push(joinPosition(calendar, axisDay, start + ms))) return null
          }
        }
        continue
      }
      // An hour, minute or second whose count in its day, hour or minute is a multiple of the step.
      const { seconds, perParent } = subDayUnit(calendar, unit as 'hour' | 'minute' | 'second')
      const lastUnit = Math.floor(lastSecond / seconds)
      for (let index = Math.floor(firstSecond / seconds); index <= lastUnit; ) {
        const inParent = index % perParent
        if (inParent % step === 0 && !push(joinPosition(calendar, axisDay, secondStart(calendar, index * seconds)))) return null
        // The next multiple of the step in this parent, or the next parent's first.
        const next = Math.floor(inParent / step) * step + step
        index += next < perParent ? next - inParent : perParent - inParent
      }
    }
  }
  return out
}

/**
 * Ticks for a timeline over [lo, hi] in a calendar (Req 17): of the round
 * units and steps that give from two to `maxTicks` ticks, the one that gives
 * the most (the coarser on a tie), as a d3 axis fills the room it is given;
 * each labelled in the calendar's notation, distinct.
 */
export function worldTicks(
  calendar: CompiledCalendar,
  domain: readonly [AxisTime | number, AxisTime | number],
  maxTicks: number,
  label: TickLabeller = (unit, ticks) => labelled(calendar, unit, ticks)
): WorldTick[] {
  const [first, last] = domain
  if (first === undefined || last === undefined) return []
  if ((typeof first === 'number' && !Number.isFinite(first)) || (typeof last === 'number' && !Number.isFinite(last))) return []
  const [low, high] = (typeof first === 'bigint' && typeof last === 'bigint' ? first > last : Number(first) > Number(last)) ? [last, first] : [first, last]
  // The whole milliseconds inside the domain: a fractional end is rounded towards the domain, never out of it.
  const whole = (end: AxisTime | number, round: (value: number) => number) => (typeof end === 'bigint' ? end : BigInt(round(end)))
  const clamp = (value: AxisTime) => (value < MIN_AXIS_MS ? MIN_AXIS_MS : value > MAX_AXIS_MS ? MAX_AXIS_MS : value)
  const lo = clamp(whole(low, Math.ceil))
  const hi = clamp(whole(high, Math.floor))
  if (!(hi > lo) || maxTicks < 1) return []
  const span = Number(hi - lo)
  const units = UNITS
  let best: { unit: Unit; ticks: AxisTime[] } | null = null
  // Coarse to fine: once a unit's coarsest step has too many ticks, every finer one does.
  search: for (const unit of units) {
    const length = unitMs(calendar, unit)
    const steps = unit === 'year' ? yearSteps(span / length) : stepsOf(calendar, unit)
    for (const [index, step] of [...steps].reverse().entries()) {
      const tooMany = span / (length * step) > maxTicks * 2
      const ticks = tooMany ? null : ticksOf(calendar, unit, step, lo, hi, maxTicks)
      if (ticks === null) {
        if (index === 0) break search
        break
      }
      if (ticks.length > 0 && (best === null || ticks.length > best.ticks.length)) best = { unit, ticks }
    }
  }
  if (!best) {
    // No round step fits the room exactly (30 days in a 51-day month, with
    // room for two): take the coarsest that overflows least, thinned evenly.
    // Every tick still falls on that unit's boundary. A minute of 61 seconds
    // has no even step but 1, too fine for 20 of them in the room for two: then
    // an uneven one rather than no tick at all.
    for (const [unit, uneven] of [false, true].flatMap((rough) => units.map((each) => [each, rough] as const))) {
      const length = unitMs(calendar, unit)
      const steps = unit === 'year' ? yearSteps(span / length) : stepsOf(calendar, unit, uneven)
      for (const step of [...steps].reverse()) {
        if (span / (length * step) > maxTicks * 8) break
        const ticks = ticksOf(calendar, unit, step, lo, hi, maxTicks * 8)
        if (ticks && ticks.length > 0) {
          const every = Math.ceil(ticks.length / maxTicks)
          best = { unit, ticks: ticks.filter((_tick, index) => index % every === 0) }
          break
        }
      }
      if (best) break
    }
  }
  if (!best) return []
  const chosen = best
  const labels = label(chosen.unit, chosen.ticks)
  return chosen.ticks.map((position, index) => ({ position, label: labels[index]! }))
}

/** Labels for ticks of a unit: as short as the unit allows, made fuller where two would read the same. */
function labelled(calendar: CompiledCalendar, unit: Unit, ticks: AxisTime[]): string[] {
  const dates = ticks.map((position) => dateAt(calendar, position))
  const precision: WorldPrecision = unit === 'year' ? 'year' : unit === 'month' ? 'month' : 'day'
  let labels = dates.map((date) => formatWorldFields(calendar, date, precision))
  // A time to the unit: the notation's for hours and minutes; with the
  // seconds for seconds; and for milliseconds, those into the second after
  // it: as a decimal fraction where a second is 1,000 ms ("14:30:05.250").
  // Where it is not, ".250" of a 1,250 ms second would read as a quarter of
  // it, so the milliseconds are said: the second's start by its time
  // ("14:30:05"), the ticks after it in the same second by the milliseconds
  // alone ("+250ms", short enough for the room a tick has), and a first tick
  // that falls inside its second by both ("14:30:05+250ms").
  const earthSecond = secondMs(calendar) === 1000
  const secondOf = (position: AxisTime) => {
    const { axisDay, msInDay } = splitPosition(calendar, position)
    const index = secondIndexAt(calendar, msInDay)
    return { key: `${axisDay}:${index}`, intoSecond: msInDay - secondStart(calendar, index) }
  }
  const timeOf = (date: WorldDate, position: AxisTime, previous?: AxisTime) => {
    if (unit !== 'second' && unit !== 'millisecond') return formatWorldTime(calendar, date)
    const time = formatWorldTime(calendar, date, true)
    if (unit === 'second') return time
    const { key, intoSecond } = secondOf(position)
    if (earthSecond) return `${time}.${String(intoSecond).padStart(3, '0')}`
    if (intoSecond === 0) return time
    return previous !== undefined && secondOf(previous).key === key ? `+${intoSecond}ms` : `${time}+${intoSecond}ms`
  }
  if (unit !== 'year' && unit !== 'month' && unit !== 'day') {
    // As a d3 axis reads: a day's first moment by its date, the rest by their
    // time. A time belongs to the day the last dated tick names, or before
    // any to the first day in view, so a later day whose first moment is no
    // tick has its first tick say its date too.
    const split = ticks.map((position) => splitPosition(calendar, position))
    const times = dates.map((date, index) => timeOf(date, ticks[index]!, ticks[index - 1]))
    labels = labels.map((day, index) => {
      if (split[index]!.msInDay === 0) return day
      const newDay = index > 0 && split[index - 1]!.axisDay !== split[index]!.axisDay
      return newDay ? `${day}, ${times[index]!}` : times[index]!
    })
    // A time may repeat on another day, which the dates between tell apart.
    const ofDay = (index: number) => labels.filter((_label, other) => split[other]!.axisDay === split[index]!.axisDay)
    if (split.every((_tick, index) => (index > 0 && split[index - 1]!.axisDay === split[index]!.axisDay) || worldLabelsDistinct(ofDay(index)))) return labels
  }
  if (!worldLabelsDistinct(labels)) {
    labels = dates.map((date, index) => `${formatWorldFields(calendar, date, 'day')}, ${timeOf(date, ticks[index]!)}`)
  }
  return labels
}

/**
 * Whether the world tick labels of one day, or of units of a day and longer,
 * tell their ticks apart: every label differs, except that a time into a
 * second ("+250ms") belongs to the labelled tick before it, and may repeat in
 * another second. Over several days, a time may repeat too: it belongs to
 * the dated tick before it.
 */
export function worldLabelsDistinct(labels: readonly string[]): boolean {
  const seen = new Set<string>()
  let owner = ''
  for (const label of labels) {
    if (!label.startsWith('+')) owner = label
    const key = label.startsWith('+') ? `${owner} ${label}` : label
    if (seen.has(key)) return false
    seen.add(key)
  }
  return true
}

/**
 * A filter bound written in a world's notation ("Thaw 312 AR"), as the first
 * (start) or last (end) millisecond of the day, month or year it names, with
 * the precision it was written at. It is read in the calendar shown (the
 * set's primary) first, so the spelling {@link formatWorldBound} gives always
 * reads back as itself; then in the world's other calendars. A bound names a
 * period, not a moment: a time is refused. An error when it names no date.
 */
export function worldBound(
  set: WorldCalendarSet,
  text: string,
  edge: 'start' | 'end'
): { ok: true; position: AxisTime; precision: WorldPrecision; calendar: string } | { ok: false; error: string } {
  const shown = parseWorldDate(calendarIn(set), text)
  const read = shown.ok ? shown : parseWorldText(set, text)
  if (!read.ok) return read
  if (read.timed) {
    return { ok: false, error: 'a bound names a day, a month or a year, not a time of day' }
  }
  const period = worldPeriod(calendarIn(set, read.calendar), read.fields, read.precision)
  if (!period) return { ok: false, error: 'that date is beyond the range the timeline holds' }
  return { ok: true, position: edge === 'start' ? period.start : period.end, precision: read.precision, calendar: read.calendar }
}

/**
 * A position as a filter bound in the calendar shown, the inverse of
 * {@link worldBound}: a start on the first moment of a year reads as the
 * year, of a month as the month, and anything else as its day; an end on the
 * last moment of a year or month likewise. A period the axis holds only part
 * of (the first or last day, month or year of the axis) names no bound, so
 * there the next finer one that it holds whole is written, and on the axis's
 * first and last days, which it holds only in part, the instant itself in ISO
 * 8601, which {@link readDateBound} reads back as itself. '' for a position
 * that is not a finite number.
 */
export function formatWorldBound(set: WorldCalendarSet, position: AxisTime | number, edge: 'start' | 'end'): string {
  if (typeof position === 'number' && !Number.isFinite(position)) return ''
  const at = typeof position === 'bigint' ? position : BigInt(Math.trunc(position))
  if (!inAxisRange(at)) return ''
  const calendar = calendarIn(set)
  // A start is a period's first moment; an end is the moment before the next one's.
  const boundary = edge === 'start' ? at : at + 1n
  const date = dateAt(calendar, at)
  const next = dateAt(calendar, boundary > MAX_AXIS_MS ? MAX_AXIS_MS : boundary)
  const startsAt = (fields: { year: number; part: number }) =>
    positionOf(calendar, { year: fields.year, part: fields.part, day: 1, hour: 0, minute: 0, second: 0 }) === boundary
  // A bound names a period the axis holds whole (worldBound refuses any other).
  const whole = (precision: WorldPrecision) => worldPeriod(calendar, date, precision) !== null
  if (boundary <= MAX_AXIS_MS) {
    if (startsAt({ year: next.year, part: 0 }) && whole('year')) return formatWorldFields(calendar, date, 'year')
    if (startsAt(next) && whole('month')) return formatWorldFields(calendar, date, 'month')
  }
  return whole('day') ? formatWorldFields(calendar, date, 'day') : isoOfAxisTime(at)
}

/**
 * A year, a month and a day as a bound is written in the calendar shown, for
 * a field's hint: the first of each in the calendar's year 1 ("1 AR", "Thaw
 * 1 AR", "Thaw 1, 1 AR"). Each reads back as a bound at its precision.
 */
export function worldBoundExamples(set: WorldCalendarSet): { year: string; month: string; day: string } {
  const calendar = calendarIn(set)
  const first = dateAt(calendar, joinPosition(calendar, calendar.definition.epoch))
  return {
    year: formatWorldFields(calendar, first, 'year'),
    month: formatWorldFields(calendar, first, 'month'),
    day: formatWorldFields(calendar, first, 'day'),
  }
}

/**
 * The day (or the first and last days) an axis shows, in the calendar's
 * notation, for a caption under it when its tick labels alone do not say:
 * null when every tick is a day's first moment, whose label is its date.
 * Ticks at times of day name no day ("20:17:30"), and an axis can have none.
 */
export function worldAxisDays(calendar: CompiledCalendar, domain: readonly [AxisTime, AxisTime], ticks: readonly AxisTime[]): string | null {
  if (ticks.length > 0 && ticks.every((tick) => splitPosition(calendar, tick).msInDay === 0)) return null
  const [first, last] = domain.map((end) => formatWorldFields(calendar, dateAt(calendar, end), 'day'))
  return first === last ? first! : `${first} – ${last}`
}
