import { describe, expect, it } from 'vitest';
import { type WorldCalendarSet, readWorldTimestamp } from '@althistory/calendar';
import type { VersionRef } from '../models/Graph';
import {
  type DateMove,
  moveOf,
  movedAlike,
  movedRecord,
  movesBetween,
  movesByVersion,
  recordAsDatedNow,
} from './dateMoves';

const world = (dayLength: number, months = ['Lowtide', 'Greywater', 'Thaw']): WorldCalendarSet => ({
  version: 2,
  dayLength,
  primary: 'vael',
  calendars: [
    {
      id: 'vael',
      name: 'the Reckoning',
      parts: months.map((name) => ({ name, days: 30 })),
      epoch: 0,
      eras: [{ label: 'AR', from: 1 }],
    },
  ],
});
const LONG = world(108_000);
const SHORT = world(86_400);
const MID = world(100_000);
const MELT = world(86_400, ['Lowtide', 'Greywater', 'Melt']);
const move = (from: WorldCalendarSet, to: WorldCalendarSet): DateMove => ({ from, to });
const iso = (set: WorldCalendarSet, date: string) => readWorldTimestamp(set, date)!.iso;

const version = (number: number, more: Partial<VersionRef> = {}): VersionRef =>
  ({ version: number, operation: 'update', changes: { added: [], modified: [], deleted: [] }, ...more }) as VersionRef;
const change = (number: number, before: WorldCalendarSet, after: WorldCalendarSet, moved = true) =>
  version(number, {
    calendarChange: { before, after },
    changes: { added: [], modified: moved ? [{ type: 'event', id: 'e' }] : [], deleted: [] },
  } as unknown as Partial<VersionRef>);

describe('how the dates of a graph moved', () => {
  it('counts a change that moved the dates, and not one that kept the moments', () => {
    expect(moveOf(change(2, LONG, SHORT))).toEqual(move(LONG, SHORT));
    expect(moveOf(change(2, LONG, SHORT, false))).toBeNull();
    expect(moveOf(version(2))).toBeNull();
  });

  it('is nothing from a version to itself, and after a change that was taken back', () => {
    const there = move(LONG, SHORT);
    expect(movesBetween([there], [there])).toEqual([]);
    expect(movedAlike([], [there])).toBe(false);
    expect(movedAlike([], [there, move(SHORT, LONG)])).toBe(true);
    // Two branches that made the same change.
    expect(movedAlike([there], [move(world(108_000), world(86_400))])).toBe(true);
  });

  it('goes back over the one and on over the other, after what they share', () => {
    const shared = move(LONG, SHORT);
    expect(movesBetween([shared, move(SHORT, MID)], [shared])).toEqual([move(MID, SHORT)]);
  });

  it('cannot be told past a version that holds both', () => {
    expect(movesBetween([], ['mixed'])).toBeNull();
    expect(movesBetween(['mixed'], ['mixed'])).toEqual([]);
  });

  it('is that of the version restored, after a rollback', () => {
    const moves = movesByVersion([
      version(1),
      change(2, LONG, SHORT),
      version(3, { operation: 'rollback', restoredVersion: 1 }),
    ]);
    expect(moves.get(2)).toHaveLength(1);
    expect(moves.get(3)).toEqual([]);
  });
});

describe('a record of an earlier version, put back', () => {
  const versions = [version(1), change(2, LONG, SHORT)];

  it('is at the date it had', () => {
    const stored = { description: 'The flood', timestamp: iso(LONG, 'Thaw 4, 312 AR') };
    expect(recordAsDatedNow(versions, 1, 'event', 'e', stored).timestamp).toBe(iso(SHORT, 'Thaw 4, 312 AR'));
    expect(recordAsDatedNow(versions, 2, 'event', 'e', stored)).toEqual(stored);
  });

  it('moves both ends of an arc', () => {
    const arc = { name: 'Salt', start_time: iso(LONG, 'Thaw 4, 300 AR'), end_time: iso(LONG, 'Thaw 4, 312 AR') };
    const moved = movedRecord('arc', 'a', arc, [move(LONG, SHORT)]);
    expect(moved).toMatchObject({
      ok: true,
      data: { start_time: iso(SHORT, 'Thaw 4, 300 AR'), end_time: iso(SHORT, 'Thaw 4, 312 AR') },
    });
  });

  it('is refused when the calendar has no such date', () => {
    const lost = [version(1), change(2, LONG, MELT)];
    const stored = { description: 'The flood', timestamp: iso(LONG, 'Thaw 4, 312 AR') };
    expect(() => recordAsDatedNow(lost, 1, 'event', 'e', stored)).toThrow(
      /does not have its date.*“The flood” \(Thaw 4, 312 AR\)/
    );
  });
});
