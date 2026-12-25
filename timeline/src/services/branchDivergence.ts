/**
 * Where a branch departs from the history it was made from, over all of both
 * (#171): what `GET /api/graphs/:id/divergence` answers. A timeline of
 * thousands of events holds a part of each side, and a part cannot tell an
 * event that is gone from one that is not loaded.
 *
 * Two versions are compared by their trees, which name each record by the hash
 * of its content: what has one hash is the same, and only the records that
 * differ are read. The cost is two trees and the changes, not two graphs.
 */

import { DataCorruptionError, ValidationError } from '@/utils/errors';
import { checkpoint } from '@/utils/requestBudget';
import { type AxisTime, compareInstants, toAxisTime, toInstant } from '@althistory/calendar';
import type { GraphRepository } from '@/repositories/GraphRepository';
import type { UnreadableRecord, VersionRef } from '@/models/Graph';
import { withGraphRead } from '@/utils/graphReaders';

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

type Repository = Pick<GraphRepository, 'getLatestVersion' | 'getVersion' | 'getTreeAt' | 'checkoutSelected'>;

/** Answers kept, by the versions they are of: they do not change. */
const KEPT = 32;
const kept = new Map<string, BranchDivergence>();

/** `branch` and its parent are graphs the caller has found to be there. */
export async function branchDivergence(
  repository: Repository,
  branch: { id: string; parentGraphId?: string; branchPoint?: number | null }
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
      const key = [branch.id, head?.treeHash, parentId, parentHead?.treeHash, asked?.treeHash].join(' ');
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

      const skipped = new Set(lost.map(({ id }) => id));
      const unreadable = [...skipped].map((id): UnreadableRecord => ({ type: 'event', id }));
      let first: (EventChange & { at: AxisTime }) | null = null;
      for (const id of changed) {
        if (skipped.has(id)) continue;
        const [was, is] = [from.get(id) ?? null, to.get(id) ?? null];
        if (was && is && !tellsOfAnother(was, is)) continue;
        // A moved event is dated where the branch has it, as Compare branches dates it.
        const at = toAxisTime((is ?? was)?.timestamp);
        if (at === null) continue;
        if (!first || at < first.at) first = { from: was, to: is, at };
      }

      const answer: BranchDivergence = {
        parentGraphId: parentId,
        parentVersion: startRef?.version ?? null,
        version: head?.version ?? null,
        first: first && { from: first.from, to: first.to },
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
