/**
 * Where a branch departs from the history it was made from, over all of both
 * (#171): what `GET /api/graphs/:id/divergence` answers. A timeline of
 * thousands of events holds a part of each side, and a part cannot tell an
 * event that is gone from one that is not loaded.
 *
 * Two versions are compared by their trees, which name each record by the hash
 * of its content: what has one hash is the same, and only the records that
 * differ are read. The cost is two trees and the changes, not two graphs.
 *
 * A calendar changed on one side, with the dates kept as they are written,
 * moved every moment there and no date: the other side's events are compared
 * at the moments the same changes take them to (`dateMoves.ts`), so that it
 * reads as no change of the branch's. Every event has then to be read.
 */

import { DataCorruptionError, ValidationError } from '@/utils/errors';
import { checkpoint } from '@/utils/requestBudget';
import {
  type AxisTime,
  calendarStamp,
  compareInstants,
  storedCalendarSet,
  toAxisTime,
  toInstant,
} from '@althistory/calendar';
import type { GraphRepository } from '@/repositories/GraphRepository';
import type { UnreadableRecord, VersionRef } from '@/models/Graph';
import { withGraphRead } from '@/utils/graphReaders';
import { type DateMove, movedRecord } from './dateMoves';
import { dateMovesIn } from './mergeHistory';

type EventRecord = Record<string, unknown>;

/** An event as it was where the branch began (null: the branch added it) and as the branch has it (null: it removed it). */
export interface EventChange {
  from: EventRecord | null;
  to: EventRecord | null;
}

export interface BranchDivergence {
  parentGraphId: string;
  /** The version of the parent the branch is measured against: its branch point, or the head when that is not known or cannot be read. */
  parentVersion: number | null;
  /** The branch's own version. */
  version: number | null;
  /** The earliest event that tells of something else, or at another time; null when every one is as it was. */
  first: EventChange | null;
  /** Events the branch has and its parent, as it is now, does not; and the other way round. */
  onlyInBranch: string[];
  onlyInParent: string[];
  /** Changed events whose records cannot be read, and which are therefore not compared. */
  unreadable: UnreadableRecord[];
}

/** What an event says happened. The rest (its arc, its confidence, any notes) is detail, and splits no history. */
const tellsOfAnother = (from: EventRecord, to: EventRecord): boolean =>
  ['description', 'actor', 'target'].some((field) => from[field] !== to[field]) ||
  compareInstants(toInstant(String(from.timestamp)), toInstant(String(to.timestamp))) !== 0;

/** The event at the moment its date is at after `moves`; as it is when the calendar there has no such date. */
function movedEvent(id: string, event: EventRecord | null, moves: readonly DateMove[]): EventRecord | null {
  if (!event || moves.length === 0) return event;
  const moved = movedRecord('event', id, event, moves);
  return moved.ok ? moved.data : event;
}

type Repository = Pick<
  GraphRepository,
  'getLatestVersion' | 'getVersion' | 'getTreeAt' | 'checkoutSelected' | 'findById' | 'getVersionHistory'
>;

/** Which of the two graphs' calendars the answer's dates are of. */
export type DivergenceDates = 'branch' | 'parent';

/** Answers kept, by the versions they are of: they do not change. */
const KEPT = 32;
const kept = new Map<string, BranchDivergence>();

/** `branch` and its parent are graphs the caller has found to be there. */
export async function branchDivergence(
  repository: Repository,
  branch: { id: string; parentGraphId?: string; branchPoint?: number | null },
  dates: DivergenceDates = 'branch'
): Promise<BranchDivergence> {
  const parentId = branch.parentGraphId;
  if (!parentId) throw new ValidationError(`Graph ${branch.id} is not a branch of another graph`, 'id', branch.id);
  return withGraphRead(branch.id, 'read', () =>
    withGraphRead(parentId, 'read', async () => {
      const [head, parentHead] = await Promise.all([
        repository.getLatestVersion(branch.id),
        repository.getLatestVersion(parentId),
      ]);
      const eventsAt = async (graphId: string, ref: VersionRef | null): Promise<Map<string, string> | null> => {
        if (!ref) return new Map();
        const tree = await repository.getTreeAt(graphId, ref.version);
        return tree && new Map(Object.entries(tree.events));
      };

      const point = branch.branchPoint ?? null;
      const asked = point === null ? null : await repository.getVersion(parentId, point);
      const [own, others] = await Promise.all([repository.findById(branch.id), repository.findById(parentId)]);
      const [ownCalendar, othersCalendar] = [own, others].map((graph) => storedCalendarSet(graph?.calendar));
      const key = [
        ...[branch.id, head?.treeHash, parentId, parentHead?.treeHash, asked?.treeHash, dates],
        ...[ownCalendar, othersCalendar].map((calendar) => calendarStamp(calendar)),
      ].join(' ');
      const known = kept.get(key);
      if (known) {
        kept.delete(key);
        kept.set(key, known);
        return { ...known, version: head?.version ?? null };
      }

      const [now, parentNow] = await Promise.all([eventsAt(branch.id, head), eventsAt(parentId, parentHead)]);
      if (!now || !parentNow) {
        const [id, at] = now ? [parentId, parentHead] : [branch.id, head];
        checkpoint();
        throw new DataCorruptionError(
          `Version ${at?.version} of graph ${id} cannot be read: a file of it is missing or damaged.`
        );
      }
      const atPoint = asked ? await eventsAt(parentId, asked) : null;
      const [start, startRef] = atPoint ? [atPoint, asked] : [parentNow, parentHead];

      const changed = new Set<string>();
      for (const [id, hash] of now) if (start.get(id) !== hash) changed.add(id);
      for (const id of start.keys()) if (!now.has(id)) changed.add(id);
      const lost: UnreadableRecord[] = [];
      const read = async (
        graphId: string,
        ref: VersionRef | null,
        names: Map<string, string>
      ): Promise<Map<string, EventRecord>> => {
        const ids = [...changed].filter((id) => names.has(id));
        if (!ref || ids.length === 0) return new Map();
        const found = await repository.checkoutSelected(graphId, { events: ids }, { unreadable: lost }, ref.version);
        return new Map(Object.entries(found.events));
      };
      const [from, to] = [await read(parentId, startRef, start), await read(branch.id, head, now)];

      const moves = dateMovesIn(repository);
      const at = (graphId: string, ref: VersionRef | null) => ({ graphId, version: ref?.version ?? -1 });
      // Without a calendar of its own a graph's dates are its moments: nothing was kept as written.
      const toBranch = ownCalendar && changed.size > 0 ? await moves(at(parentId, startRef), at(branch.id, head)) : [];

      const skipped = new Set(lost.map(({ id }) => id));
      const unreadable = [...skipped].map((id): UnreadableRecord => ({ type: 'event', id }));
      let first: (EventChange & { at: AxisTime }) | null = null;
      for (const id of changed) {
        checkpoint();
        if (skipped.has(id)) continue;
        const [was, is] = [movedEvent(id, from.get(id) ?? null, toBranch), to.get(id) ?? null];
        if (was && is && !tellsOfAnother(was, is)) continue;
        // A moved event is dated where the branch has it, as Compare branches dates it.
        const when = toAxisTime((is ?? was)?.timestamp);
        if (when === null) continue;
        if (!first || when < first.at) first = { from: was, to: is, at: when };
      }

      const toAsked =
        first && dates === 'parent' && ownCalendar && othersCalendar
          ? await moves(at(branch.id, head), at(parentId, parentHead))
          : [];
      const dated = (event: EventRecord | null) => movedEvent(String(event?.id), event, toAsked);

      const answer: BranchDivergence = {
        parentGraphId: parentId,
        parentVersion: startRef?.version ?? null,
        version: head?.version ?? null,
        first: first && { from: dated(first.from), to: dated(first.to) },
        onlyInBranch: [...now.keys()].filter((id) => !parentNow.has(id)),
        onlyInParent: [...parentNow.keys()].filter((id) => !now.has(id)),
        unreadable,
      };
      // A record that could not be read may be there again later.
      if (unreadable.length === 0) {
        kept.set(key, answer);
        for (const oldest of kept.keys()) {
          if (kept.size <= KEPT) break;
          kept.delete(oldest);
        }
      }
      return answer;
    })
  );
}
