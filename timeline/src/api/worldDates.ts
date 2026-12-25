/**
 * The time a request gives for an event or an arc, read for the graph it is
 * bound for (docs/specs/world-calendars.md, Req 14-18).
 *
 * Text is read by the package's one rule (`readWorldTimestamp`), as the CLI,
 * the MCP tools, ingestion and the app's forms read it:
 *
 * - ISO 8601: a date and time is that instant; a date, month or year alone
 *   names that UTC period, with its precision, and as an end (`edge: 'end'`)
 *   is its last moment. In a graph with world calendars, a Gregorian month or
 *   year is no period of the world's and is refused.
 * - In a graph with world calendars, a date in the world's notation ("Thaw
 *   4, 312 AR", "Thaw 312 AR") or given as fields ({ calendar, era, year,
 *   month, day, hour, minute, second }), its precision and calendar recorded.
 *   Text that is neither is refused, never read as a Gregorian date.
 * - In a graph without, year-first text too ("312", "44 BCE", "1843-11-20
 *   9:30"), as every door reads it; text that starts with a digit and is not
 *   that is refused, as is prose ("January 1, 2023"): no text is read in
 *   the server's zone.
 */

import {
  type WorldCalendarSet,
  type AxisTime,
  calendarIn,
  calendarStamp,
  calendarsAgree,
  compareInstants,
  instantOfAxisTime,
  isoOfAxisTime,
  parseIsoInstant,
  readWorldInput,
  readWorldTimestamp,
  storedCalendarSet,
  toInstant,
  unreadDateReason,
  withDatePrecision,
  worldPeriod,
} from '@althistory/calendar';
import type { Request } from 'express';
import { CalendarChangedError, ValidationError } from '../utils/errors';
import { rangeBound } from '../utils/rangeBound';

/**
 * The world calendars of the graph a request is scoped to, to describe its
 * dates with: none when it names no graph, has none, or cannot be read (a
 * description then falls back to Gregorian rather than failing the request).
 */
export async function requestCalendar(req: Request): Promise<WorldCalendarSet | undefined> {
  const graphId: unknown = req.graphId;
  if (typeof graphId !== 'string' || graphId.length === 0) return undefined;
  try {
    return storedCalendarSet((await req.container.graphRepository.findById(graphId))?.calendar) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The header with which a client says what calendars it read a body's dates with (`calendarStamp`). */
export const CALENDAR_HEADER = 'X-Graph-Calendar';

const DATE_FIELDS = new Set(['timestamp', 'start_time', 'end_time']);

/**
 * Whether a write's body, or an entity in it, gives a date as an instant
 * (ISO 8601): one its sender may have read from a date of the graph's
 * calendars. A date in the world's own notation is read here, in the
 * calendars the graph has when the write's turn comes.
 */
export function givesInstants(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  if (Array.isArray(body)) return body.some(givesInstants);
  return Object.entries(body).some(([key, value]: [string, unknown]) =>
    DATE_FIELDS.has(key)
      ? typeof value === 'string' && parseIsoInstant(value.trim()) !== null
      : key !== 'metadata' && givesInstants(value)
  );
}

/**
 * Refuse a write whose sender read its dates with calendars the graph does not
 * have now: a tab that has not heard of a change, an edit kept while offline.
 * A sender that does not say is taken at its word. Asked within the write's turn.
 */
export async function assertCalendarAsRead(req: Request): Promise<void> {
  const stamp = req.get(CALENDAR_HEADER);
  if (!stamp || stamp === calendarStamp(await requestCalendar(req))) return;
  if (!(await hadSameDates(req, stamp))) throw new CalendarChangedError(String(req.graphId));
}

/**
 * Whether the calendars named by `stamp` are ones the graph had, and only
 * names or the notation have changed since: each date is then where it was.
 */
async function hadSameDates(req: Request, stamp: string): Promise<boolean> {
  const { versions } = await req.container.graphRepository.getVersionHistory(
    String(req.graphId),
    Number.MAX_SAFE_INTEGER,
    0
  );
  for (const { calendarChange } of versions) {
    if (!calendarChange) continue;
    if (!calendarsAgree(calendarChange.before, calendarChange.after)) return false;
    if (stamp === calendarStamp(calendarChange.before)) return true;
  }
  return false;
}

export interface RequestTime {
  date: Date;
  /** Set when the date named a month or a year rather than a day. */
  precision?: 'month' | 'year';
  /** The world calendar the date was written in (absent for ISO 8601). */
  calendar?: string;
}

function asTime(read: { time: AxisTime; precision: 'day' | 'month' | 'year'; calendar?: string }): RequestTime {
  // A plain Date within a Date's range, an AxisDate (still exact) beyond it.
  const date = instantOfAxisTime(read.time) ?? new Date(NaN);
  const calendar = read.calendar ? { calendar: read.calendar } : {};
  return read.precision === 'day' ? { date, ...calendar } : { date, precision: read.precision, ...calendar };
}

/**
 * A request's time for a graph. `calendarOf` is called only when the graph's
 * calendars matter (text that is not an ISO date or date and time, or
 * fields). Throws a ValidationError naming `field` when the value names no time.
 */
export async function readRequestTime(
  value: unknown,
  field: string,
  calendarOf: () => Promise<WorldCalendarSet | undefined>,
  edge: 'start' | 'end' = 'start'
): Promise<RequestTime> {
  if (value instanceof Date) return { date: value };
  // A number is not a date the API reads (#86): `1776` was taken as 1.776
  // seconds after 1970, and epoch milliseconds slipped past the rule that a
  // date is text. Say which spelling to send instead.
  if (typeof value === 'number') {
    throw new ValidationError(
      `${field}: a number is not read as a date; send text, ISO 8601 ("1776-07-04") or, outside a world, year-first ("1776")`,
      field,
      value
    );
  }
  if (typeof value === 'string') {
    const iso = parseIsoInstant(value.trim());
    // A date, or a date and time: the same instant in any graph.
    if (iso && iso.precision !== 'year' && iso.precision !== 'month') {
      const read = readWorldTimestamp(null, value, edge);
      if (read) return asTime(read);
      // An ISO date whose end is past the last moment a date can hold.
      throw new ValidationError(
        `${field}: "${value.trim()}" reaches beyond the range the timeline holds (about 285 million years)`,
        field,
        value
      );
    }
    // A graph that cannot be read has no calendar to read a date with.
    const calendar = await calendarOf().catch(() => undefined);
    const read = readWorldTimestamp(calendar, value, edge);
    if (read) return asTime(read);
    // Text the one rule cannot read is refused, saying why, in any graph:
    // never guessed at in the server's zone ("312-03-04 14:30", "0", "January
    // 1, 2023").
    throw new ValidationError(`${field}: ${unreadDateReason(calendar, value)}`, field, value);
  }
  if (typeof value === 'object' && value !== null) {
    const calendar = await calendarOf().catch(() => undefined);
    if (!calendar)
      throw new ValidationError(`${field}: a date given as fields needs a graph with a world calendar`, field, value);
    const read = readFields(calendar, value, edge);
    if (!read.ok) throw new ValidationError(`${field}: ${read.error}`, field, value);
    return asTime(read.value);
  }
  return { date: toInstant(value) };
}

/** A date given as fields ({ calendar, era, year, month, day, … }) in a world; as an end without a time, the last moment it names. */
function readFields(
  calendar: WorldCalendarSet,
  value: unknown,
  edge: 'start' | 'end'
):
  | { ok: true; value: { iso: string; time: AxisTime; precision: 'day' | 'month' | 'year'; calendar: string } }
  | { ok: false; error: string } {
  const read = readWorldInput(calendar, value);
  if (!read.ok) return read;
  let at = read.position;
  if (edge === 'end' && !read.timed) {
    const period = worldPeriod(calendarIn(calendar, read.calendar), read.fields, read.precision);
    if (period) at = period.end;
  }
  return { ok: true, value: { iso: isoOfAxisTime(at), time: at, precision: read.precision, calendar: read.calendar } };
}

/**
 * An event's metadata once a request gives it a new date: the old date's
 * precision (and calendar) goes and the new one's comes; the rest is the
 * request's metadata, or the event's when the request sends none. A request
 * whose metadata states a precision itself (the app sends ISO with the
 * precision its form read) keeps it.
 */
export function newDateMetadata(
  requested: Record<string, unknown> | undefined,
  existing: Record<string, unknown> | undefined,
  read: { precision: 'day' | 'month' | 'year'; calendar?: string }
): Record<string, unknown> {
  // The app sends ISO with the precision its form read; a day written in the
  // world's notation states its own (a day), and replaces any old one.
  if (requested && 'datePrecision' in requested && read.precision === 'day' && !read.calendar) return { ...requested };
  return withDatePrecision(requested ?? existing, read);
}

/**
 * A bound of the time range a request gives (`?endTime=`, `timeRange.end`),
 * read by {@link rangeBound} with its graph's calendars: a day, a month or a
 * year alone is the whole of it. A 400 naming `field` when it names no time.
 */
export async function requestBound(req: Request, value: unknown, edge: 'start' | 'end', field: string): Promise<Date> {
  const iso = typeof value === 'string' ? parseIsoInstant(value.trim()) : null;
  // A date, or a date and time: the same instant in any graph.
  const plain = typeof value !== 'string' || (iso !== null && iso.precision !== 'year' && iso.precision !== 'month');
  const calendar = plain ? undefined : await requestCalendar(req);
  const at = rangeBound(value, edge, calendar);
  if (Number.isNaN(at.getTime())) {
    throw new ValidationError(
      calendar
        ? `${field}: ${unreadDateReason(calendar, String(value))}`
        : `Invalid date format for ${field}: give an ISO 8601 date or date and time, such as 1843-11-20 or 1843-11-20T14:30:00Z`,
      field,
      value
    );
  }
  return at;
}

/** A query parameter given once, as text; `undefined` when absent or empty. */
export function queryText(query: Request['query'], name: string): string | undefined {
  const value = query[name];
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new ValidationError(`${name} must be given once, as text`, name, value);
  }
  return value;
}

/**
 * A query's `startTime` and `endTime`, either alone or both, as every route
 * that takes a range in its query reads them ({@link requestBound}), a start
 * before the end (or at it, with `allowEqual`: the event list's bounds are
 * inclusive). One day given as both is that whole day.
 */
export async function readTimeBounds(
  req: Request,
  options: { allowEqual?: boolean } = {}
): Promise<{ start?: Date; end?: Date }> {
  const [startText, endText] = [queryText(req.query, 'startTime'), queryText(req.query, 'endTime')];
  const start = startText === undefined ? undefined : await requestBound(req, startText, 'start', 'startTime');
  const end = endText === undefined ? undefined : await requestBound(req, endText, 'end', 'endTime');
  const order = start && end ? compareInstants(start, end) : -1;
  if (order > 0 || (order === 0 && !options.allowEqual)) {
    throw new ValidationError('startTime must be before endTime', 'timeRange', {
      startTime: req.query.startTime,
      endTime: req.query.endTime,
    });
  }
  return { ...(start ? { start } : {}), ...(end ? { end } : {}) };
}

/**
 * A date a request body gives for checking rather than storing (the
 * validation and suggestion routes, a copy's time range), read by the rule
 * every door applies with the graph's calendars: the instant it names, or an
 * Invalid Date when it names none (prose among it).
 */
export function bodyInstant(
  value: unknown,
  calendar: WorldCalendarSet | undefined,
  edge: 'start' | 'end' = 'start'
): Date {
  if (value instanceof Date) return value;
  // A number names no date, here as at the write routes (`readRequestTime`),
  // so that a check passes exactly what a write would store (#86). It used to
  // be read as milliseconds since 1970.
  if (typeof value === 'number') return new Date(NaN);
  // Fields, in a world, as the event routes take them.
  if (calendar && typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const read = readFields(calendar, value, edge);
    return read.ok ? (instantOfAxisTime(read.value.time) ?? new Date(NaN)) : new Date(NaN);
  }
  if (typeof value !== 'string') return new Date(NaN);
  const read = readWorldTimestamp(calendar, value, edge);
  return read ? (instantOfAxisTime(read.time) ?? new Date(NaN)) : new Date(NaN);
}

/**
 * Entities a request body gives, their dates read by {@link bodyInstant}:
 * each one that names an instant is written as ISO 8601, so what follows
 * compares instants; one that names none is left as written, to be refused.
 */
export function withReadDates<T extends object>(
  items: T[] | undefined,
  calendar: WorldCalendarSet | undefined,
  fields: Array<[keyof T & string, 'start' | 'end']>
): T[] {
  return (items ?? []).map((item) => {
    if (!item || typeof item !== 'object') return item;
    const copy = { ...item } as Record<string, unknown>;
    for (const [field, edge] of fields) {
      const at = bodyInstant(copy[field], calendar, edge);
      if (!Number.isNaN(at.getTime()) && copy[field] !== undefined) copy[field] = at.toISOString();
    }
    return copy as T;
  });
}
