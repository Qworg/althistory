import {
  type DatePrecision,
  type SnapStep,
  type WorldCalendarSet,
  coarserStep,
  finerStep,
  instantOfAxisTime,
  meanUnitMs,
  msApart,
  precisionOfStep,
  primaryCalendar,
  snapStepFor,
  snapToStep,
  toAxisTime,
} from '@althistory/calendar'

/** The least a unit of time must measure on screen for a hand to pick one from the next. */
const AIMABLE_PX = 2

/** A moment picked by hand, and how much of its date the view could tell. */
export interface PickedMoment {
  date: Date
  precision: DatePrecision
}

/** The units a pointer can pick in a view of `spanMs` across `widthPx`: years over a century, days over a year. */
export function stepOfView(spanMs: number, widthPx: number, calendar: WorldCalendarSet | null): SnapStep {
  return snapStepFor(primaryCalendar(calendar), widthPx > 0 ? (spanMs / widthPx) * AIMABLE_PX : 0)
}

/** A step no finer than what is known of a date: an event dated to a year moves by years. */
export function atLeast(step: SnapStep, precision: DatePrecision): SnapStep {
  return precision === 'day' ? step : coarserStep(step, { unit: precision, count: 1 })
}

function pick(date: Date, step: SnapStep, calendar: WorldCalendarSet | null, endOfUnit: boolean): PickedMoment | null {
  const at = toAxisTime(date)
  if (at === null) return null
  const start = snapToStep(primaryCalendar(calendar), at, step)
  // An end names the unit it closes: the last moment before the next one starts.
  const whole = step.unit === 'year' || step.unit === 'month' || step.unit === 'day'
  const snapped = instantOfAxisTime(endOfUnit && whole ? start - 1n : start)
  return snapped && { date: snapped, precision: precisionOfStep(step) }
}

/**
 * The round moment nearest to the one under the pointer. Where a rule refuses
 * it (the year's start is before its arc's), the next finer unit it allows,
 * down to a day; where it refuses all of them, the first.
 */
export function pickMoment(
  raw: Date,
  step: SnapStep,
  calendar: WorldCalendarSet | null,
  options: { end?: boolean; refused?: (date: Date) => boolean } = {}
): PickedMoment {
  let first: PickedMoment | null = null
  for (let current: SnapStep | null = step; current; current = finerStep(current)) {
    const picked = pick(raw, current, calendar, options.end ?? false)
    if (!picked) break
    first ??= picked
    if (!options.refused?.(picked.date)) return picked
  }
  return first ?? { date: raw, precision: 'day' }
}

/** Whether a pointer moved a date by too little to say it was moved: less than half a unit. */
export function withinHalfStep(from: Date, raw: Date, step: SnapStep, calendar: WorldCalendarSet | null): boolean {
  return Math.abs(msApart(from, raw)) * 2 < meanUnitMs(primaryCalendar(calendar), step.unit) * step.count
}
