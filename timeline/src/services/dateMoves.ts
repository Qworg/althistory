/**
 * How a graph's dates have moved on the timeline when its calendar was changed
 * and they were kept as written (docs/specs/world-calendars.md, Req 19), and a
 * record of another version, or another graph, brought to where its dates are
 * now.
 *
 * A stored date is a moment. Such a change moves every one of them, so the
 * same moment in a version from before it, or in a branch that did not make
 * it, is another date. A change that kept the moments moves nothing, and
 * neither does one whose calendars place each date alike (`calendarsAgree`).
 */

import {
  type WorldCalendarSet,
  calendarsAgree,
  isoOfAxisTime,
  sameCalendarSet,
  sameDateIn,
  shownMoment,
  withDatePrecision,
} from '@althistory/calendar';
import type { VersionRef } from '../models/Graph';
import { CalendarChangeError } from '../utils/errors';
import { shortName } from '../utils/shortName';
import { datesOf } from './calendarChange';

/** Dates moved from where one calendar writes them to where another does. */
export interface DateMove {
  from: WorldCalendarSet;
  to: WorldCalendarSet;
}

/**
 * The moves a version holds, oldest first. A name stands for dates of which
 * some were moved and some not (a merge of two graphs that had moved theirs
 * differently): it is the same as nothing but itself.
 */
export type DateMoves = ReadonlyArray<DateMove | string>;

export const NOT_MOVED: DateMoves = [];

/** The version's own move: a change of calendar that moved the records with it. */
export function moveOf({ calendarChange, changes, operation }: VersionRef): DateMove | null {
  if (!calendarChange?.before || !calendarChange.after || operation === 'rollback') return null;
  // What a kept pressure says of its time is written anew when the moments stay, too.
  return changes.modified.some(({ type }) => type !== 'pressure')
    ? { from: calendarChange.before, to: calendarChange.after }
    : null;
}

const sameMove = (a: DateMove | string, b: DateMove | string): boolean =>
  typeof a === 'string' || typeof b === 'string'
    ? a === b
    : a === b || (sameCalendarSet(a.from, b.from) && sameCalendarSet(a.to, b.to));

/** Moves that follow each other as one, and those that come back to where they began as none. */
function shortened(
  moves: readonly DateMove[],
  same: (a: WorldCalendarSet, b: WorldCalendarSet) => boolean
): DateMove[] {
  const kept: DateMove[] = [];
  for (const move of moves) {
    const before = kept[kept.length - 1];
    const next = before && same(before.to, move.from) ? { from: kept.pop()!.from, to: move.to } : move;
    if (!same(next.from, next.to)) kept.push(next);
  }
  return kept;
}

/** Moves one after the other, as few; none where they end where they began, whatever was in between. */
export const inOneGo = (way: readonly DateMove[]): DateMove[] =>
  shortened(way, calendarsAgree).length === 0 ? [] : shortened(way, sameCalendarSet);

/** The moves that take the dates of `then` to where those of `now` are; null when that cannot be told. */
export function movesBetween(then: DateMoves, now: DateMoves): DateMove[] | null {
  let shared = 0;
  while (shared < then.length && shared < now.length && sameMove(then[shared]!, now[shared]!)) shared += 1;
  const back = then.slice(shared).reverse();
  const on = now.slice(shared);
  const isMove = (move: DateMove | string): move is DateMove => typeof move !== 'string';
  if (!back.every(isMove) || !on.every(isMove)) return null;
  return inOneGo([...back.map(({ from, to }) => ({ from: to, to: from })), ...on]);
}

/** Whether the dates of two versions are where the same calendar puts them. */
export const movedAlike = (a: DateMoves, b: DateMoves): boolean => movesBetween(a, b)?.length === 0;

type Entity = Record<string, unknown>;

/** An event or an arc with the dates it has, at the moments `moves` takes them to; or why one of them has none there. */
export function movedRecord(
  type: 'event' | 'arc',
  id: string,
  stored: Entity,
  moves: readonly DateMove[]
): { ok: true; data: Entity } | { ok: false; reason: string } {
  let data = stored;
  for (const { from, to } of moves) {
    const next: Entity = { ...data };
    for (const date of datesOf(
      type === 'event' ? { events: { [id]: data }, arcs: {} } : { events: {}, arcs: { [id]: data } }
    )) {
      const there = sameDateIn(date, from, to);
      if (!there.ok)
        return { ok: false, reason: `“${shortName(date.name)}” (${shownMoment(date, from)}): ${there.reason}` };
      if (there.at !== date.at) next[date.field] = isoOfAxisTime(there.at);
      if (date.calendar !== undefined && date.calendar !== there.calendar) {
        next.metadata = withDatePrecision(data.metadata as Entity, {
          precision: date.precision ?? 'day',
          calendar: there.calendar,
        });
      }
    }
    data = next;
  }
  return { ok: true, data };
}

/** The moves of each version of one graph, from its versions in any order (those it was branched with count as none). */
export function movesByVersion(versions: readonly VersionRef[]): Map<number, DateMoves> {
  const found = new Map<number, DateMoves>();
  let now = NOT_MOVED;
  for (const ref of [...versions].sort((a, b) => a.version - b.version)) {
    const move = moveOf(ref);
    if (typeof ref.restoredVersion === 'number') now = found.get(ref.restoredVersion) ?? now;
    else if (move) now = [...now, move];
    found.set(ref.version, now);
  }
  return found;
}

/**
 * A record as a version of its graph held it, with its dates where they are
 * now, to put it back into the graph (an undone deletion). Refused (409
 * `CALENDAR_DATES_NOT_KEPT`) when the graph's calendar no longer has one of
 * them: it would come back at another date.
 */
export function recordAsDatedNow(
  versions: readonly VersionRef[],
  version: number,
  type: 'event' | 'arc',
  id: string,
  stored: Entity
): Entity {
  if (!versions.some((ref) => moveOf(ref))) return stored;
  const moves = [...movesByVersion(versions)];
  const then = moves.filter(([at]) => at <= version).pop()?.[1] ?? NOT_MOVED;
  const now = moves.pop()?.[1] ?? NOT_MOVED;
  const between = movesBetween(then, now);
  const moved = between
    ? movedRecord(type, id, stored, between)
    : { ok: false as const, reason: 'its date is not known' };
  if (moved.ok) return moved.data;
  throw new CalendarChangeError(
    'CALENDAR_DATES_NOT_KEPT',
    `It cannot be put back: the graph's calendar has changed since, and does not have its date. ${moved.reason}. ` +
      'Nothing was changed. Add it again with a date of the calendar the graph has now, or restore a version from before the change.',
    { type, id, reason: moved.reason }
  );
}
