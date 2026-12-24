/**
 * A graph's calendar changed under events that have dates (#177;
 * docs/specs/world-calendars.md, Req 19).
 *
 * A stored date is a moment on the timeline and the calendar only names it,
 * so another calendar writes the same moments as other dates. This works out
 * which dates would read differently, and the other choice: the moments the
 * dates as written name in the new calendar, with what stands in the way of
 * moving to them.
 */

import {
  type AxisTime,
  type ShownMoment,
  type WorldCalendarSet,
  dateCalendarOf,
  datePrecisionOf,
  isoOfAxisTime,
  sameDateIn,
  shownMoment,
  toAxisTime,
  withDatePrecision,
} from '@althistory/calendar';
import { arcSpanProblem } from '@/models/Arc';
import type { EntityChanges, ResolvedGraphData } from '@/repositories/VersionRepository';
import { newlyInvertedLinks } from '@/utils/causalOrder';
import { arcsOf } from './entityRules';
import { parentOf } from './importPlan';
import { shortName } from '@/utils/shortName';

/**
 * What a change of calendar keeps: the `moments`, so that dates read
 * differently, or the dates as `written`, so that events move on the timeline.
 */
export type KeepDates = 'moments' | 'written';

export type DateField = 'timestamp' | 'start_time' | 'end_time';

/** One date, as it reads now and as it would. */
export interface DateChangeExample {
  type: 'event' | 'arc';
  id: string;
  /** An event's description, an arc's name. */
  name: string;
  field: DateField;
  before: string;
  after: string;
}

/** Why a date cannot be kept as written. */
export interface WrittenDateProblem {
  type: 'event' | 'arc' | 'link';
  id: string;
  message: string;
}

export interface CalendarChangeReport {
  /** Stored dates (an event has one, an arc two). */
  dates: number;
  /** How many of them would read differently were the moments kept, and the events and arcs they belong to. */
  changed: number;
  events: number;
  arcs: number;
  /** Up to five of them. */
  examples: DateChangeExample[];
  /** The other choice: keeping the dates as written, which moves the moments. */
  writtenDates: {
    possible: boolean;
    /** How many dates would move on the timeline. */
    moved: number;
    problemCount: number;
    /** Up to five of the reasons it is not possible. */
    problems: WrittenDateProblem[];
  };
}

/**
 * Whether keeping the dates as written is a choice: it can be done, and moves
 * something. Where nothing would move, the two choices are one: the dates are
 * the same dates, only written another way.
 */
export const canKeepWritten = ({ writtenDates }: CalendarChangeReport): boolean =>
  writtenDates.possible && writtenDates.moved > 0;

/**
 * How a refused change can be made after all: `confirm` and `written` are what
 * the reader gives for each choice (a field, a flag). A choice that would be
 * refused, or is none, is not offered.
 */
export function howToAnswer(report: CalendarChangeReport, confirm: string, written: string): string {
  if (canKeepWritten(report))
    return `${confirm} to keep the events where they are on the timeline, or ${written} to keep their dates.`;
  if (report.writtenDates.possible)
    return `They stay the same dates, only written in another way, and no event moves. ${confirm} to go on.`;
  const [problem] = report.writtenDates.problems;
  return (
    `${confirm} to keep the events where they are on the timeline.` +
    (problem ? ` The dates cannot be kept as they are written: ${problem.message.replace(/\.$/, '')}.` : '')
  );
}

export interface CalendarChangePlan {
  report: CalendarChangeReport;
  /** What to commit to keep the dates as written; only when that is possible. */
  moves: EntityChanges['modified'];
}

const MOST_SHOWN = 5;

type Entity = Record<string, unknown>;

export interface StoredDate extends ShownMoment {
  type: 'event' | 'arc';
  id: string;
  name: string;
  field: DateField;
}

const metadataOf = (entity: Entity): Record<string, unknown> | undefined =>
  entity.metadata && typeof entity.metadata === 'object' ? (entity.metadata as Record<string, unknown>) : undefined;

/** Every date of a graph that can be read, with what decides how it is shown. */
export function datesOf({ events, arcs }: Pick<ResolvedGraphData, 'events' | 'arcs'>): StoredDate[] {
  const dates: StoredDate[] = [];
  for (const [id, event] of Object.entries(events)) {
    const at = toAxisTime(event.timestamp);
    if (at === null) continue;
    const metadata = metadataOf(event);
    dates.push({
      type: 'event',
      id,
      name: String(event.description ?? id),
      field: 'timestamp',
      at,
      precision: datePrecisionOf(metadata),
      calendar: dateCalendarOf(metadata),
    });
  }
  for (const [id, arc] of Object.entries(arcs)) {
    const name = String(arc.name ?? id);
    const start = toAxisTime(arc.start_time);
    const end = toAxisTime(arc.end_time);
    if (start !== null) dates.push({ type: 'arc', id, name, field: 'start_time', at: start });
    if (end !== null) dates.push({ type: 'arc', id, name, field: 'end_time', at: end, end: true });
  }
  return dates;
}

const keyOf = (date: Pick<StoredDate, 'type' | 'id' | 'field'>): string =>
  `${date.type}\u0000${date.id}\u0000${date.field}`;

/** What changing a graph's calendars from `before` to `after` does to its dates (null: no calendars, plain Gregorian dates). */
export function planCalendarChange(
  data: Pick<ResolvedGraphData, 'events' | 'arcs' | 'relationships'>,
  before: WorldCalendarSet | null,
  after: WorldCalendarSet | null,
  graphId?: string
): CalendarChangePlan {
  const dates = datesOf(data);
  const changed = dates.flatMap((date) => {
    const [was, is] = [shownMoment(date, before), shownMoment(date, after)];
    const { type, id, name, field } = date;
    return was === is ? [] : [{ type, id, name, field, before: was, after: is }];
  });
  const written =
    changed.length === 0 ? { moves: [], moved: 0, problems: [] } : keepWritten(data, dates, before, after, graphId);
  const count = (type: 'event' | 'arc') =>
    new Set(changed.filter((date) => date.type === type).map((date) => date.id)).size;
  return {
    report: {
      dates: dates.length,
      changed: changed.length,
      events: count('event'),
      arcs: count('arc'),
      examples: changed.slice(0, MOST_SHOWN),
      writtenDates: {
        possible: written.problems.length === 0,
        moved: written.moved,
        problemCount: written.problems.length,
        problems: written.problems.slice(0, MOST_SHOWN),
      },
    },
    moves: written.problems.length === 0 ? written.moves : [],
  };
}

function keepWritten(
  { events, arcs, relationships }: Pick<ResolvedGraphData, 'events' | 'arcs' | 'relationships'>,
  dates: readonly StoredDate[],
  before: WorldCalendarSet | null,
  after: WorldCalendarSet | null,
  graphId: string | undefined
): { moves: EntityChanges['modified']; moved: number; problems: WrittenDateProblem[] } {
  if (!before || !after) {
    const message = before
      ? 'Without a world calendar dates are Gregorian, and the dates of this world are not'
      : "The graph's dates are Gregorian, and the new calendar writes its own";
    return { moves: [], moved: 0, problems: dates.slice(0, 1).map(({ type, id }) => ({ type, id, message })) };
  }

  const problems: WrittenDateProblem[] = [];
  const now = new Map(dates.map((date) => [keyOf(date), date]));
  const then = new Map<string, { at: AxisTime; calendar: string }>();
  for (const date of dates) {
    const to = sameDateIn(date, before, after);
    if (to.ok) then.set(keyOf(date), to);
    else
      problems.push({
        type: date.type,
        id: date.id,
        message: `“${shortName(date.name)}” (${shownMoment(date, before)}): ${to.reason}`,
      });
  }
  // Said first, and alone: what follows is judged on dates that all exist.
  if (problems.length > 0) return { moves: [], moved: 0, problems };

  const reads = (key: string): string => shownMoment(now.get(key)!, before);
  const eventKey = (id: string) => keyOf({ type: 'event', id, field: 'timestamp' });
  const arcKey = (id: string, field: 'start_time' | 'end_time') => keyOf({ type: 'arc', id, field });
  const was = (key: string): AxisTime | undefined => now.get(key)?.at;
  const is = (key: string): AxisTime | undefined => then.get(key)?.at;

  // A cause after its effect. An end in another graph is not judged, as an import does not.
  const elsewhere = (id: unknown) => typeof id === 'string' && id !== '' && id !== graphId;
  const links = Object.entries(relationships).flatMap(([id, link]) =>
    elsewhere(link.causeGraphId) || elsewhere(link.effectGraphId)
      ? []
      : [{ id, cause_event_id: String(link.cause_event_id), effect_event_id: String(link.effect_event_id) }]
  );
  for (const link of newlyInvertedLinks(
    links,
    (id) => was(eventKey(id)),
    (id) => is(eventKey(id))
  )) {
    const [cause, effect] = [eventKey(link.cause_event_id), eventKey(link.effect_event_id)];
    problems.push({
      type: 'link',
      id: link.id,
      message: `“${shortName(now.get(cause)!.name)}” (${reads(cause)}) would come after its effect “${shortName(now.get(effect)!.name)}” (${reads(effect)})`,
    });
  }

  // An arc that would end before it starts, an event outside its arc, an arc outside its parent.
  const span = (id: string, read: typeof was): [AxisTime, AxisTime] | undefined => {
    const [start, end] = [read(arcKey(id, 'start_time')), read(arcKey(id, 'end_time'))];
    return start === undefined || end === undefined ? undefined : [start, end];
  };
  const spanText = (id: string) => `${reads(arcKey(id, 'start_time'))} to ${reads(arcKey(id, 'end_time'))}`;
  const outside = (inner: [AxisTime, AxisTime] | undefined, outer: [AxisTime, AxisTime] | undefined): boolean =>
    inner !== undefined && outer !== undefined && (inner[0] < outer[0] || inner[1] > outer[1]);
  const named = (id: string) => shortName(now.get(arcKey(id, 'start_time'))?.name ?? id);
  for (const [id, arc] of Object.entries(arcs)) {
    const moved = span(id, is);
    const stood = span(id, was);
    if (moved && stood && arcSpanProblem(moved[0] - moved[1]) && !arcSpanProblem(stood[0] - stood[1])) {
      problems.push({
        type: 'arc',
        id,
        message: `The arc “${named(id)}” (${spanText(id)}) would end before it starts`,
      });
      continue;
    }
    const parent = parentOf(arc);
    if (parent && arcs[parent] && outside(moved, span(parent, is)) && !outside(stood, span(parent, was))) {
      problems.push({
        type: 'arc',
        id,
        message: `The arc “${named(id)}” (${spanText(id)}) would lie outside its parent “${named(parent)}” (${spanText(parent)})`,
      });
    }
  }
  for (const [id, event] of Object.entries(events)) {
    const key = eventKey(id);
    const [stood, moved] = [was(key), is(key)];
    if (stood === undefined || moved === undefined) continue;
    for (const arc of arcsOf(metadataOf(event))) {
      if (!outside([moved, moved], span(arc, is)) || outside([stood, stood], span(arc, was))) continue;
      problems.push({
        type: 'event',
        id,
        message: `“${shortName(now.get(key)!.name)}” (${reads(key)}) would lie outside its arc “${named(arc)}” (${spanText(arc)})`,
      });
    }
  }
  if (problems.length > 0) return { moves: [], moved: 0, problems };

  const moves: EntityChanges['modified'] = [];
  let moved = 0;
  const at = (key: string): string | undefined => {
    const [from, to] = [was(key), is(key)];
    if (from === undefined || to === undefined || from === to) return undefined;
    moved += 1;
    return isoOfAxisTime(to);
  };
  for (const [id, event] of Object.entries(events)) {
    const key = eventKey(id);
    const date = now.get(key);
    if (!date) continue;
    const timestamp = at(key);
    // A month or a year is one of the calendar it was moved to, which another may have taken the place of.
    const calendar = then.get(key)!.calendar;
    const renamed = date.calendar !== undefined && date.calendar !== calendar;
    if (timestamp === undefined && !renamed) continue;
    const metadata = renamed
      ? withDatePrecision(metadataOf(event), { precision: date.precision ?? 'day', calendar })
      : event.metadata;
    moves.push({ type: 'event', id, data: { ...event, ...(timestamp ? { timestamp } : {}), metadata } });
  }
  for (const [id, arc] of Object.entries(arcs)) {
    const start = at(arcKey(id, 'start_time'));
    const end = at(arcKey(id, 'end_time'));
    if (start === undefined && end === undefined) continue;
    moves.push({
      type: 'arc',
      id,
      data: { ...arc, ...(start ? { start_time: start } : {}), ...(end ? { end_time: end } : {}) },
    });
  }
  return { moves, moved, problems: [] };
}
