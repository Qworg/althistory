/**
 * The bounds of a time range, read one way wherever a filter or a query takes
 * them (docs/specs/world-calendars.md, Req 15): a day, a month or a year alone
 * is the whole of it, so as a start it is its first moment and as an end its
 * last; one with a time is that moment.
 */

import {
  type WorldCalendarSet,
  addInstantMs,
  calendarIn,
  compareInstants,
  dateAt,
  datePrecisionOf,
  dateCalendarOf,
  instantOfAxisTime,
  isoDatePart,
  parseIsoInstant,
  rangeBound,
  toAxisTime,
  worldPeriod,
} from '@althistory/calendar';

export { rangeBound };

/** Whether a range is given by a moment, which its sender may have read from a date of the graph's calendars. */
export function hasInstantBound(filters: { timeRange?: { start?: unknown; end?: unknown } } | undefined): boolean {
  const { start, end } = filters?.timeRange ?? {};
  return [start, end].some((bound) => typeof bound === 'string' && parseIsoInstant(bound.trim()) !== null);
}

/**
 * The first moment after a range that ends at `end`, for measuring it: past
 * the whole period for an end that names one (whose last millisecond is
 * `end`), the moment itself for an end with a time.
 */
export function afterBound(value: unknown, end: Date, calendar?: WorldCalendarSet | null): Date {
  const first = rangeBound(value, 'start', calendar);
  return Number.isNaN(first.getTime()) || compareInstants(first, end) === 0 ? end : addInstantMs(end, 1);
}

/**
 * The first moment after an event: past its month or year when that is all
 * that is known of its date, else its own moment.
 */
export function afterEvent(
  event: { timestamp: Date; metadata?: Record<string, unknown> },
  calendar?: WorldCalendarSet | null
): Date {
  const precision = datePrecisionOf(event.metadata);
  if (precision === 'day') return event.timestamp;
  if (calendar) {
    const position = toAxisTime(event.timestamp);
    const compiled = calendarIn(calendar, dateCalendarOf(event.metadata));
    const end = position === null ? undefined : worldPeriod(compiled, dateAt(compiled, position), precision)?.end;
    const last = end === undefined ? null : instantOfAxisTime(end);
    return last ? addInstantMs(last, 1) : event.timestamp;
  }
  const last = rangeBound(isoDatePart(event.timestamp, precision), 'end');
  return Number.isNaN(last.getTime()) ? event.timestamp : addInstantMs(last, 1);
}
