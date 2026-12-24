/**
 * Dates as people type them: a filter's bounds ("1843", "1843-11",
 * "44-03-15 BCE") and the values of the app's date fields ("1843-11-20",
 * "1843-11-20T14:30").
 *
 * Like every historical time, each is read as a UTC instant, whatever the
 * host's zone: a field's "1843-11-20T00:00" is midnight UTC, not local
 * midnight.
 */

import type { WorldCalendarSet } from './world/definition'
import type { DatePrecision } from './describe'
import { daysInMonth } from './gregorian'
import { parseIsoInstant, toAxisTime, toInstant } from './instant'
import { type AxisTime, axisOf, axisTimeOfCivil, inAxisRange, instantOfAxisTime, isoOfAxisTime } from './time'
import { formatWorldBound, worldBound } from './world/axis'
import { calendarIn, dateAt } from './world/engine'
import { formatWorldFields } from './world/notation'

// ── Bounds ───────────────────────────────────────────────────────────────
//
// The filter's date bounds are typed, not picked: a native date input shows
// the browser's locale order (mm/dd/yyyy in the US) and cannot reach BCE. A
// bound is a year, a year and month, or a full date, written largest unit
// first -- `1843`, `1843-11`, `1843-11-20` -- with `BCE` for years before
// 1 CE. There is no year 0: 1 BCE is followed by 1 CE.
//
// A minus sign is refused unless it is ISO 8601's expanded six-digit year
// ("-000043", which counts astronomically: 44 BCE). "-0043" or "-43" could
// be 43 BCE (counting back, as "43 BCE" does) or 44 BCE (as ISO 8601 and the
// app's own year labels count, where 0 is 1 BCE): two dates a year apart that
// a person cannot tell apart, so the message names both and asks for one.
//
// A start bound is the first moment of the period it names and an end bound
// the last, so `1843` to `1843` is the whole year.

export type DateBoundEdge = 'start' | 'end'

/** A typed bound: the instant as an axis time and as a Date (an `AxisDate` beyond a Date's range), and its canonical spelling. */
export type HistoricalDateParse = { ok: true; date: Date; time: AxisTime; text: string } | { ok: false; error: string }

/** A minus sign before a year of one to five digits: not ISO 8601's six-digit year, and so either of two years. */
const SIGNED_SHORT_YEAR = /^-\d{1,5}(?!\d)/

/**
 * Whether text starts with a minus sign before a year of one to five digits
 * ("-44", "-0043-03-15"), which every door refuses for naming either of two
 * years (see {@link parseHistoricalDate}). Spaces around it are ignored.
 */
export function isSignedShortYear(text: string): boolean {
  return SIGNED_SHORT_YEAR.test(text.trim())
}

const HISTORICAL_DATE_PATTERN = /^(-)?(\d{1,9})(?:-(\d{1,2})(?:-(\d{1,2}))?)?(?:\s*(BCE|BC|CE|AD))?$/i

/** A UTC axis time from an astronomical year (1 BCE = 0), by arithmetic: exact for every year, 0-99 and beyond a Date's range included. */
function utcTime(astronomicalYear: number, monthIndex: number, day: number): AxisTime {
  return axisTimeOfCivil(astronomicalYear, monthIndex + 1, day)
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** The canonical spelling of a bound: `1843`, `1843-11`, `44-03-15 BCE`. */
function formatBound(astronomicalYear: number, month?: number, day?: number): string {
  const bce = astronomicalYear <= 0
  const year = bce ? 1 - astronomicalYear : astronomicalYear
  let text = String(year)
  if (month !== undefined) text += `-${pad2(month)}`
  if (day !== undefined) text += `-${pad2(day)}`
  return bce ? `${text} BCE` : text
}

/**
 * Why "-43" (a minus sign before fewer than six digits) is refused, naming
 * both dates it could be: 43 BCE counted back, or 44 BCE as ISO 8601 counts
 * (year 0 is 1 BCE), with the spelling of each that is not ambiguous.
 */
function signedYearError(year: number, monthText: string | undefined, dayText: string | undefined): string {
  const rest = `${monthText === undefined ? '' : `-${pad2(Number(monthText))}`}${dayText === undefined ? '' : `-${pad2(Number(dayText))}`}`
  return (
    `A minus sign there could mean ${year} BCE, or ${year + 1} BCE as ISO 8601 counts years (0 is 1 BCE). ` +
    `Write "${year}${rest} BCE" or "${year + 1}${rest} BCE", or ISO 8601's six-digit "-${String(year).padStart(6, '0')}${rest}" (${year + 1} BCE).`
  )
}

/**
 * Read a typed date bound. `edge` decides which end of the named period it
 * stands for. Returns the instant and the canonical spelling, or a message
 * that says what is wrong.
 */
export function parseHistoricalDate(input: string, edge: DateBoundEdge): HistoricalDateParse {
  const read = readHistoricalFields(input, edge)
  if (!read.ok) return read
  const date = instantOfAxisTime(read.time)
  if (!date) {
    return { ok: false, error: 'That date is out of range.' }
  }
  return { ok: true, date, time: read.time, text: read.text }
}

/**
 * {@link parseHistoricalDate} without the range check: the moment a typed
 * bound names, which may lie past the axis's bound (the start of the axis's
 * first day does, though its later hours do not).
 */
function readHistoricalFields(input: string, edge: DateBoundEdge): { ok: true; time: AxisTime; text: string } | { ok: false; error: string } {
  const trimmed = input.trim().replace(/\s+/g, ' ')
  // ISO 8601's own spelling of a year outside 1-9999 (a signed six-digit
  // year, or 0000) counts astronomically, as toISOString writes it and every
  // other reader reads it: "-000043" is 44 BCE, "0000" is 1 BCE.
  const iso = /^(?:([+-]\d{6,9})|(0000))(?:-(\d{1,2})(?:-(\d{1,2}))?)?$/.exec(trimmed)
  let astronomicalYear: number
  let monthText: string | undefined
  let dayText: string | undefined
  if (iso) {
    // ISO 8601 has no negative zero: 1 BCE is "0000" or "+000000".
    if (iso[1] === '-000000') return { ok: false, error: 'ISO 8601 has no year -000000: 1 BCE is 0000 (or +000000), or write "1 BCE".' }
    astronomicalYear = Number(iso[1] ?? 0)
    monthText = iso[3]
    dayText = iso[4]
  } else {
    // "AD 79" is how the era is written before the year.
    const anno = /^(?:AD|A\.D\.) ?(?=\d)/i.exec(trimmed)
    const match = HISTORICAL_DATE_PATTERN.exec(anno ? trimmed.slice(anno[0].length) : trimmed)
    if (!match) {
      return { ok: false, error: 'Write the year first: 1843, 1843-11 or 1843-11-20 (add BCE before 1 CE).' }
    }
    const [, minus, yearText, monthPart, dayPart, era] = match
    const eraUpper = era?.toUpperCase()
    const isBce = eraUpper === 'BCE' || eraUpper === 'BC'
    if (anno && era) {
      return { ok: false, error: 'Write AD before the year or the era after it, not both.' }
    }
    if (minus && era) {
      return { ok: false, error: 'Use a minus sign or an era, not both.' }
    }
    const year = Number(yearText)
    if (year === 0) {
      return { ok: false, error: 'There is no year 0: 1 BCE is followed by 1 CE.' }
    }
    if (minus) return { ok: false, error: signedYearError(year, monthPart, dayPart) }
    astronomicalYear = isBce ? 1 - year : year
    monthText = monthPart
    dayText = dayPart
  }
  const month = monthText === undefined ? undefined : Number(monthText)
  const day = dayText === undefined ? undefined : Number(dayText)
  if (month !== undefined && (month < 1 || month > 12)) {
    return { ok: false, error: 'The month must be 01 to 12.' }
  }
  // By arithmetic, not by a Date: one past the end of what a Date holds is
  // NaN, which would read as a day the month does not have.
  if (month !== undefined && day !== undefined && (day < 1 || day > daysInMonth(astronomicalYear, month))) {
    return { ok: false, error: `That month has no day ${day}.` }
  }

  let time: AxisTime
  if (edge === 'start') {
    time = utcTime(astronomicalYear, (month ?? 1) - 1, day ?? 1)
  } else {
    // The last millisecond of the period: the start of the next one, less 1ms.
    const next =
      day !== undefined
        ? utcTime(astronomicalYear, month! - 1, day + 1)
        : month !== undefined
          ? utcTime(astronomicalYear, month, 1)
          : utcTime(astronomicalYear + 1, 0, 1)
    time = next - 1n
  }
  return { ok: true, time, text: formatBound(astronomicalYear, month, day) }
}

/**
 * The canonical spelling of an instant as a bound, the inverse of
 * {@link parseHistoricalDate}: a start on 1 January reads as the year, on the
 * 1st of a month as the month; an end on the last moment of a year or month
 * likewise. Anything else is the full date. On the axis's first and last
 * days, whose date names a moment past the bound (the first day's start, the
 * last day's end), the instant is written as ISO 8601 instead, which
 * {@link readDateBound} reads back as itself. Invalid -> ''.
 */
export function formatHistoricalDateBound(value: Date | string | null | undefined, edge: DateBoundEdge): string {
  if (value === null || value === undefined || value === '') return ''
  if (typeof value === 'string') {
    // A typed bound (from a link, say) keeps its own precision: `1843` as an
    // end is the whole year, where Date would read it as 1 January.
    const parsed = parseHistoricalDate(value, edge)
    if (parsed.ok) return parsed.text
    // A minus sign before a short year is refused for naming two years; the
    // lenient reader below would make a third of it ("-44" as 2044).
    if (isSignedShortYear(value)) return ''
  }
  const date = toInstant(value)
  const time = axisOf(date)
  if (time === null) return ''
  const text = boundTextOf(date, edge)
  return parseHistoricalDate(text, edge).ok ? text : isoOfAxisTime(time)
}

/** {@link formatHistoricalDateBound}'s spelling of a valid instant, which may name a moment past the axis's bound. */
function boundTextOf(date: Date, edge: DateBoundEdge): string {
  if (edge === 'end') {
    const next = instantOfAxisTime((axisOf(date) ?? 0n) + 1n) ?? date
    const isMidnight = (d: Date) =>
      d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0
    if (isMidnight(next)) {
      if (next.getUTCDate() === 1 && next.getUTCMonth() === 0) return formatBound(next.getUTCFullYear() - 1)
      if (next.getUTCDate() === 1) {
        return formatBound(date.getUTCFullYear(), date.getUTCMonth() + 1)
      }
      return formatBound(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate())
    }
  } else if (
    date.getUTCHours() === 0 &&
    date.getUTCMinutes() === 0 &&
    date.getUTCSeconds() === 0 &&
    date.getUTCMilliseconds() === 0
  ) {
    if (date.getUTCDate() === 1 && date.getUTCMonth() === 0) return formatBound(date.getUTCFullYear())
    if (date.getUTCDate() === 1) return formatBound(date.getUTCFullYear(), date.getUTCMonth() + 1)
  }
  return formatBound(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate())
}

/**
 * An instant as a bound at the precision it is known to: "1871-03-01" for a
 * day (even the 1st, which {@link formatHistoricalDateBound} would widen to
 * the month), "1871-03" for a month, "1871" for a year. What a date field
 * shows, so that saving it unchanged keeps what is known.
 */
export function formatBoundAt(value: Date, precision: DatePrecision): string {
  if (Number.isNaN(value.getTime())) return ''
  const year = value.getUTCFullYear()
  if (precision === 'year') return formatBound(year)
  if (precision === 'month') return formatBound(year, value.getUTCMonth() + 1)
  return formatBound(year, value.getUTCMonth() + 1, value.getUTCDate())
}

/** How much of a date a canonical bound names: `1843` a year, `1843-11` a month, `1843-11-20` a day. */
/** A time after a year-first date, to the minute, second or millisecond: "1843-11-20 14:30", "44-03-15 BCE 9:30:05.250". */
const TIME_SUFFIX = /^(.+?)(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)$/
/** Text that ends in what looks like a time of day ("9:30:5", "14:30:05.1234", "14:30.5"). */
const TIME_LIKE_SUFFIX = /[ T]\d{1,2}:\d[\d:.]*$/
const TIME_FORM_ERROR = 'The time must be HH:MM, HH:MM:SS or HH:MM:SS.mmm after the date (up to 3 digits after the point), from 00:00 to 23:59:59.999, in UTC: 1843-11-20 14:30:05.250.'

/**
 * Year-first text without a world (Req 16): a year, a month or a day, BCE
 * before 1 CE ("1843-11", "44 BCE"), and after a whole date a time in UTC
 * ("1843-11-20 9:30"). As an end, a date without a time is its last moment.
 */
export function readHistoricalText(
  text: string,
  edge: DateBoundEdge
): { ok: true; iso: string; time: AxisTime; precision: DatePrecision } | { ok: false; error: string } {
  const trimmed = String(text).trim()
  const timed = TIME_SUFFIX.exec(trimmed)
  // Something like a time after the date that is not one: the date is read
  // first, so a bad date (or a missing year) is named before the time.
  if (!timed && TIME_LIKE_SUFFIX.test(trimmed)) {
    const dated = readHistoricalFields(trimmed.replace(TIME_LIKE_SUFFIX, ''), 'start')
    if (!dated.ok) return { ok: false, error: dated.error }
    if (boundPrecision(dated.text) !== 'day') return { ok: false, error: 'A time needs a whole date: 1843-11-20 14:30.' }
    return { ok: false, error: TIME_FORM_ERROR }
  }
  // A date with a time is range-checked once the time is added: the axis's
  // first day starts before its bound, and its later hours are inside it.
  const parsed = timed ? readHistoricalFields(timed[1]!, 'start') : parseHistoricalDate(trimmed, edge)
  if (!parsed.ok) return { ok: false, error: parsed.error }
  if (!timed) return { ok: true, iso: isoOfAxisTime(parsed.time), time: parsed.time, precision: boundPrecision(parsed.text) }
  if (boundPrecision(parsed.text) !== 'day') return { ok: false, error: 'A time needs a whole date: 1843-11-20 14:30.' }
  const hours = Number(timed[2])
  const minutes = Number(timed[3])
  const seconds = timed[4] === undefined ? 0 : Number(timed[4])
  // A fraction of a second is its milliseconds: ".5" is 500.
  const ms = timed[5] === undefined ? 0 : Number(timed[5].padEnd(3, '0'))
  if (hours > 23 || minutes > 59 || seconds > 59) return { ok: false, error: TIME_FORM_ERROR }
  const time = parsed.time + BigInt(((hours * 60 + minutes) * 60 + seconds) * 1000 + ms)
  // The last day the axis holds ends before some of its times.
  if (!inAxisRange(time)) return { ok: false, error: 'That date is beyond the range the timeline holds (about 285 million years).' }
  return { ok: true, iso: isoOfAxisTime(time), time, precision: 'day' }
}

export function boundPrecision(text: string): DatePrecision {
  const parts = text.replace(/ BCE$/, '').split('-').length
  return parts === 1 ? 'year' : parts === 2 ? 'month' : 'day'
}

/**
 * A typed bound for a graph. In a world, it is written in the world's
 * notation ("Thaw 312 AR", "312 AR"), read by {@link worldBound}; a link's
 * bound, an ISO 8601 date and time, is the instant it names. Year-first text
 * ("312", "1843-11") is no date of the world's, and is refused. Without a world, {@link parseHistoricalDate}. The text returned is
 * the canonical spelling (in a world, in the calendar shown): what the field
 * shows once it is left. Typed as a bound (a year, a month or a day, in the
 * world's notation or year first, or an ISO date), that text reads back as
 * the same bound: an ISO date whose UTC day is no day of the world's, as
 * where days are 30 hours, keeps its ISO spelling, and so does an instant on
 * the axis's first or last day. An ISO date and time (a link's) is the
 * instant it names, but its text is the bound around it, its day (or the
 * year or month it starts or ends), as a filter field shows a bound.
 */
export function readDateBound(input: string, edge: DateBoundEdge, calendar: WorldCalendarSet | null): HistoricalDateParse {
  if (!calendar) {
    const historical = parseHistoricalDate(input, edge)
    if (historical.ok) return historical
    // A date and time (a link's, or pasted): the instant it names.
    const instant = parseIsoInstant(input.trim())
    if (instant && !instant.dateOnly) return { ok: true, date: instant.date, time: instant.time, text: formatHistoricalDateBound(instant.date, edge) }
    return historical
  }
  const world = worldBound(calendar, input, edge)
  if (world.ok) {
    // Spelled at the precision it was typed, as a stored bound is ("Qaa 4,
    // Year 9" stays a day, though it ends the year); a date in another of
    // the world's calendars, in the one shown.
    const shown = calendarIn(calendar)
    const text =
      world.calendar === shown.definition.id
        ? formatWorldFields(shown, dateAt(shown, world.position), world.precision)
        : formatWorldBound(calendar, world.position, edge)
    return { ok: true, date: instantOfAxisTime(world.position) ?? new Date(NaN), time: world.position, text }
  }
  // ISO 8601, as every door reads it: a date and time (a link's) is that
  // instant, a date its UTC day (as an end, the day's last moment). A
  // Gregorian month or year is no period of the world's, nor is a bare "312".
  const instant = parseIsoInstant(input.trim())
  if (instant && (instant.precision === 'month' || instant.precision === 'year')) {
    return { ok: false, error: `"${input.trim()}" is a Gregorian ${instant.precision}, which is no ${instant.precision} of this world: give it in the world's calendar, or give a day.` }
  }
  if (instant) {
    const at = instant.dateOnly && edge === 'end' ? instant.time + 86_400_000n - 1n : instant.time
    const date = instantOfAxisTime(at)
    if (date) {
      // Spelled as the world's day, month or year when that reads back as
      // this same bound. An ISO date names a UTC day, which in a world of
      // 30-hour days is no day of the world's: it keeps its ISO spelling,
      // or the field would show a world day that reads back as another end.
      const shown = formatWorldBound(calendar, at, edge)
      const back = instant.dateOnly ? worldBound(calendar, shown, edge) : null
      const isoDay = isoOfAxisTime(instant.time).split('T')[0]!
      return { ok: true, date, time: at, text: back && !(back.ok && back.position === at) ? isoDay : shown }
    }
  }
  return world
}

/**
 * An instant (or a typed bound) as a bound for a graph, the inverse of
 * {@link readDateBound}: in a world, in the notation of the calendar shown;
 * otherwise {@link formatHistoricalDateBound}. '' when there is nothing to show.
 */
export function formatDateBound(
  value: Date | string | null | undefined,
  edge: DateBoundEdge,
  calendar: WorldCalendarSet | null
): string {
  if (!calendar) return formatHistoricalDateBound(value, edge)
  if (value === null || value === undefined || value === '') return ''
  if (typeof value === 'string') {
    const read = readDateBound(value, edge, calendar)
    if (read.ok) return read.text
  }
  const time = toAxisTime(value)
  return time === null ? '' : formatWorldBound(calendar, time, edge)
}

// ── Date fields ──────────────────────────────────────────────────────────

/**
 * What a date field holds, as an instant: a `date` value (YYYY-MM-DD) is its
 * UTC midnight, a `datetime-local` value (YYYY-MM-DDTHH:mm) is that UTC
 * wall-clock time, and a full ISO 8601 timestamp is itself. Anything else (a
 * free-text field part-way through "1066", or "March 1066") is null: the
 * host's lenient parser would read "1" as 2001, and a date-time without a
 * zone as local time. So is a date or time that does not exist
 * ("2019-02-31", "T24:00"), which V8 would roll over into the next month or
 * day and other engines refuse. See {@link parseIsoInstant}.
 */
export function readDateField(value: string | null | undefined): { date: Date; dateOnly: boolean } | null {
  // A field holds a whole date, written in full: "1066" or "1066-3-4" is a
  // free-text field part-way through (on its way to "1066-3-14").
  if (!value || !/^[+-]?\d{4,6}-\d{2}-\d{2}(?:$|[Tt ])/.test(value)) return null
  const parsed = parseIsoInstant(value)
  if (!parsed || parsed.precision === 'year' || parsed.precision === 'month') return null
  return { date: parsed.date, dateOnly: parsed.dateOnly }
}
