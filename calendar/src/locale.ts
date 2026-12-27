/**
 * Formatting *historical* time for the app: when an event happened, when an
 * arc starts and ends, the range of a pressure, a point of divergence.
 *
 * These are dates in a history, not moments on the viewer's clock, and they
 * are stored as UTC instants (a date is its UTC midnight). Formatting them in
 * the host's time zone moved them: west of Greenwich, 1843-11-20T00:00Z
 * rendered as the 19th, and before standardised time zones the host applies
 * local mean time, so it rendered as "11/19/1843, 4:07:02 PM". Without a
 * world calendar they are formatted in UTC in the viewer's locale, and a
 * midnight is shown as a date alone.
 *
 * In a graph with world calendars (docs/specs/world-calendars.md) a date is
 * written in the world's own notation, by its calendar set's primary calendar
 * ("Greywater 4, 312 AR"): invented months have no place in a locale's date
 * order. Every formatter takes the set explicitly; `null` means none.
 */

import { toAxisTime, toInstant } from './instant'
import { AxisDate, civilOfAxisTime } from './time'
import type { DatePrecision } from './describe'
import type { WorldCalendarSet } from './world/definition'
import { calendarIn, dateAt } from './world/engine'
import { formatWorldFields, formatWorldPosition } from './world/notation'

export type DateInput = Date | string | number

/** A timestamp as a Date; text is read as ISO 8601 in UTC (see instant.ts), never in the host's zone. */
export function toDate(value: DateInput): Date {
  return toInstant(value)
}

export function isUtcMidnight(date: Date): boolean {
  return (
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0
  )
}

/**
 * Always the Gregorian calendar, whatever the locale's default: the dates are
 * stored on it, the axis is drawn on it, and a month or a year (below) can
 * only be named on it. On th-TH's Buddhist calendar 1843-11-20 read "2386"
 * beside a month-precision "1843", and before 1582 ICU's Buddhist calendar
 * is Julian, so 1300-03-03 read as 24 February. The locale still names the
 * months and writes the digits.
 */
const DATE_OPTIONS: Intl.DateTimeFormatOptions = {
  timeZone: 'UTC',
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  calendar: 'gregory',
}

/**
 * The options for a date without a world calendar. A year before 1 CE gets
 * its era: a formatter writes the year of its era, so 44 BCE is "44" and,
 * without "BC", reads as 44 CE.
 */
const formatters = new Map<string, Intl.DateTimeFormat>()

/**
 * One formatter for each locale and way to write a date, kept: making one takes
 * hundreds of times as long as using it, and a graph has thousands of dates.
 */
function formatterOf(locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = JSON.stringify([locale, options])
  let formatter = formatters.get(key)
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options)
    formatters.set(key, formatter)
  }
  return formatter
}

/**
 * A date written as Intl writes it, for a date a Date cannot hold. Within a
 * Date's range this is what `toLocaleDateString` writes, so real history reads as it
 * always did. Beyond it the month, day and time are formatted on a stand-in
 * date in a leap year of the same era (2000 CE, or 401 BCE), and the year
 * the locale put there is replaced by the real one, in the locale's digits.
 */
function intlDate(date: Date, locale: string | undefined, options: Intl.DateTimeFormatOptions): string {
  if (!(date instanceof AxisDate)) return formatterOf(locale, options).format(date)
  return formatBeyondRange(date, locale, options)
}

function intlTime(date: Date, locale: string | undefined, options: Intl.DateTimeFormatOptions): string {
  if (!(date instanceof AxisDate)) return formatterOf(locale, options).format(date)
  return formatBeyondRange(date, locale, options)
}

function formatBeyondRange(date: AxisDate, locale: string | undefined, options: Intl.DateTimeFormatOptions): string {
  const civil = civilOfAxisTime(date.axis)
  const stand = new Date(0)
  stand.setUTCFullYear(civil.year >= 1 ? 2000 : -400, civil.month - 1, civil.day)
  stand.setUTCHours(civil.hour, civil.minute, civil.second, civil.millisecond)
  const yearOfEra = civil.year >= 1 ? civil.year : 1 - civil.year
  const digits = new Intl.NumberFormat(locale, { useGrouping: false })
  return formatterOf(locale, options)
    .formatToParts(stand)
    .map((part) => (part.type === 'year' ? digits.format(yearOfEra) : part.value))
    .join('')
}

function plainOptions(date: Date, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormatOptions {
  return date.getUTCFullYear() <= 0 ? { ...options, era: 'short' } : options
}

/** English Intl writes the era before 1 CE as "BC"; the app writes it as "BCE". */
function bce(text: string): string {
  return text.replace(/\bBC\b/g, 'BCE')
}

/**
 * "Nov 20, 1843" (in the locale), never shifted by the host's time zone; "Mar
 * 15, 44 BCE" before 1 CE. In a world, the date in its notation ("Greywater 4,
 * 312 AR"), without its time.
 */
export function formatHistoricalDate(value: DateInput, locale: string | undefined, calendar: WorldCalendarSet | null): string {
  const date = toDate(value)
  if (Number.isNaN(date.getTime())) return 'Invalid date'
  if (calendar) {
    const primary = calendarIn(calendar)
    return formatWorldFields(primary, dateAt(primary, toAxisTime(date)!), 'day')
  }
  return bce(intlDate(date, locale, plainOptions(date, DATE_OPTIONS)))
}

/**
 * The date alone for a timestamp at midnight UTC (how dates are stored), and
 * the date with the UTC time otherwise: "Nov 20, 1843" or
 * "Nov 20, 1843, 14:30 UTC".
 */
export function formatHistoricalTimestamp(value: DateInput, locale: string | undefined, calendar: WorldCalendarSet | null): string {
  const date = toDate(value)
  if (Number.isNaN(date.getTime())) return 'Invalid date'
  // A world's time is its own hours: "Greywater 4, 312 AR, 13:50".
  if (calendar) return formatWorldPosition(calendarIn(calendar), toAxisTime(date)!)
  if (isUtcMidnight(date)) return formatHistoricalDate(date, locale, calendar)
  const time = intlTime(date, locale, {
    timeZone: 'UTC',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  return `${formatHistoricalDate(date, locale, calendar)}, ${time} UTC`
}

/**
 * How much of a date its source stated. A timestamp needs a day, so "March
 * 1871" is stored as 1871-03-01 with `datePrecision: 'month'` in the event's
 * metadata; showing it as "Mar 1, 1871" would invent the day.
 */
export function datePrecisionOf(metadata: Record<string, unknown> | undefined): DatePrecision {
  const value = metadata?.datePrecision
  return value === 'month' || value === 'year' ? value : 'day'
}

/**
 * The world calendar a month or a year was given in (`metadata.dateCalendar`):
 * "Flooding 312 TC" is a half-year of the Tide-count, not the month of the
 * calendar shown that holds its first day, and is shown as what it is.
 */
export function dateCalendarOf(metadata: Record<string, unknown> | undefined): string | undefined {
  const value = metadata?.dateCalendar
  return datePrecisionOf(metadata) !== 'day' && typeof value === 'string' ? value : undefined
}

/** What a date read with its precision records in an event's metadata: nothing for a day. */
export function datePrecisionMetadata(read: { precision: DatePrecision; calendar?: string }): Record<string, unknown> {
  if (read.precision === 'day') return {}
  return read.calendar ? { datePrecision: read.precision, dateCalendar: read.calendar } : { datePrecision: read.precision }
}

/** An event's metadata once its date is replaced: the old date's precision goes, the new one's comes. */
export function withDatePrecision(
  metadata: Record<string, unknown> | undefined,
  read: { precision: DatePrecision; calendar?: string }
): Record<string, unknown> {
  const { datePrecision: _precision, dateCalendar: _calendar, ...rest } = metadata ?? {}
  return { ...rest, ...datePrecisionMetadata(read) }
}

/** "Nov 20, 1843", "Mar 1871" or "1871", by how much of the date is known. */
export function formatHistoricalDateAt(
  value: DateInput,
  precision: DatePrecision,
  locale: string | undefined,
  calendar: WorldCalendarSet | null,
  /** In a world, the calendar a month or year was given in (see {@link dateCalendarOf}); the one shown otherwise. */
  calendarId?: string
): string {
  if (precision === 'day') return formatHistoricalTimestamp(value, locale, calendar)
  const date = toDate(value)
  if (Number.isNaN(date.getTime())) return 'Invalid date'
  if (calendar) {
    const own = calendarId && calendar.calendars.some((definition) => definition.id === calendarId) ? calendarId : undefined
    const primary = calendarIn(calendar, own)
    return formatWorldFields(primary, dateAt(primary, toAxisTime(date)!), precision)
  }
  // On the Gregorian calendar whatever the locale's own: a day is a day in any
  // calendar, but a Gregorian month or year is not one month or year of
  // another (1969 is parts of 1347 and 1348 in fa-IR's Solar Hijri), so the
  // locale's calendar would name the period that holds its first day only.
  const options: Intl.DateTimeFormatOptions =
    precision === 'month'
      ? { timeZone: 'UTC', year: 'numeric', month: 'short', calendar: 'gregory' }
      : { timeZone: 'UTC', year: 'numeric', calendar: 'gregory' }
  return bce(intlDate(date, locale, plainOptions(date, options)))
}

/** An event's date, at the precision its source gave. */
export function formatEventDate(
  event: { timestamp: string; metadata?: Record<string, unknown> },
  locale: string | undefined,
  calendar: WorldCalendarSet | null
): string {
  return formatHistoricalDateAt(event.timestamp, datePrecisionOf(event.metadata), locale, calendar, dateCalendarOf(event.metadata))
}

/** "Nov 20, 1843 – Jan 9, 1868". */
export function formatHistoricalRange(start: DateInput, end: DateInput, locale: string | undefined, calendar: WorldCalendarSet | null): string {
  return `${formatHistoricalDate(start, locale, calendar)} – ${formatHistoricalDate(end, locale, calendar)}`
}
