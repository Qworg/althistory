/**
 * Server-side formatting of *historical* dates in text the server writes for
 * people to read: pressure descriptions, version-history summaries.
 *
 * It is the web app's `formatHistoricalDate` (`@althistory/calendar`): a
 * short month, the day and the year, in UTC, because the API stores a date as
 * its UTC midnight, with the era before 1 CE ("Mar 15, 44 BC"). The locale is
 * fixed so the stored text does not depend on the machine that wrote it.
 */

import {
  type DatePrecision,
  type WorldCalendarSet,
  dateCalendarOf,
  datePrecisionOf,
  formatDateEntry,
  formatHistoricalDate as formatInLocale,
  formatHistoricalDateAt,
  formatHistoricalTimestamp,
  readDateEntry,
  toAxisTime,
  toInstant,
} from '@althistory/calendar';

/** "May 31, 1847", or in a world "Thaw 4, 312 AR". An unparseable value yields "an unknown date". */
export function formatHistoricalDate(value: Date | string | number, calendar?: WorldCalendarSet): string {
  const date = toInstant(value);
  if (Number.isNaN(date.getTime())) return 'an unknown date';
  return formatInLocale(date, 'en-US', calendar ?? null);
}

/**
 * "from May 31, 1847 to Jun 3, 1847", or "on May 31, 1847" when both ends fall
 * on the same day.
 */
export function formatHistoricalSpan(
  start: Date | string | number,
  end: Date | string | number,
  calendar?: WorldCalendarSet
): string {
  const from = formatHistoricalDate(start, calendar);
  const to = formatHistoricalDate(end, calendar);
  return from === to ? `on ${from}` : `from ${from} to ${to}`;
}

/**
 * A moment as a refusal names it in a graph with world calendars: in the
 * world's notation, with its time, and the last moment of a day as that day
 * ("Thaw 1, 200 AR", not "Thaw 1, 200 AR, 19:99"), as the app shows an arc's end.
 */
export function formatWorldMoment(value: Date, calendar: WorldCalendarSet): string {
  const at = toAxisTime(value);
  if (at === null) return 'an unknown date';
  const endsDay = (at + 1n) % BigInt(calendar.dayLength * 1000) === 0n;
  return endsDay ? formatInLocale(value, 'en-US', calendar) : formatHistoricalTimestamp(value, 'en-US', calendar);
}

/**
 * A moment as a message names it, in words its reader may type back: with
 * world calendars, as {@link formatWorldMoment}; without, as it was typed
 * (`formatTypedDate`: "1900-01-01", not "1900-01-01T00:00:00.000Z"), the last
 * moment of a day as that day. `metadata` is its event's, which says whether
 * only a month or a year is known ("300 AR", not "Lowtide 1, 300 AR").
 */
export function namedMoment(value: Date, calendar?: WorldCalendarSet | null, metadata?: unknown): string {
  const known = typeof metadata === 'object' && metadata !== null ? (metadata as Record<string, unknown>) : undefined;
  const precision = datePrecisionOf(known) ?? 'day';
  if (calendar) {
    return precision === 'day'
      ? formatWorldMoment(value, calendar)
      : formatHistoricalDateAt(value, precision, 'en-US', calendar, dateCalendarOf(known));
  }
  const at = toAxisTime(value);
  return formatTypedDate(value, precision, at !== null && (at + 1n) % 86_400_000n === 0n ? 'end' : 'start');
}

/**
 * A date in a graph without a world as it was typed, at the precision it is
 * known to, for text a person or a model reads and may give back (an export,
 * a validator's message): "1871", "1871-03", "44-03-15 BCE",
 * "1843-11-20 14:30" (UTC), with seconds and milliseconds when there are any
 * ("1843-11-20 14:30:15.250"). As an end, a day is the whole day. When that
 * text does not name the instant exactly (a month or year whose recorded
 * precision is wrong), the instant follows in brackets.
 */
export function formatTypedDate(
  value: Date,
  precision: DatePrecision = 'day',
  edge: 'start' | 'end' = 'start'
): string {
  const time = toAxisTime(value);
  const text = formatDateEntry(value, precision, null, edge);
  if (time === null || text === '') return 'an unknown date';
  const back = readDateEntry(text, null, edge);
  return back.ok && back.time === time ? text : `${text} (${value.toISOString()})`;
}
