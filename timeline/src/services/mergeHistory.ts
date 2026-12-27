/**
 * Where two graphs last had the same history: the version a three-way merge
 * compares both sides with.
 *
 * The versions of every graph form one history. A version follows the one
 * before it in its graph; a branch's first version follows its parent's at the
 * branch point; and a merge's version also follows the source version it
 * merged (`VersionRef.mergeParent`). The merge base is the newest version both
 * heads follow. So the first merge of a branch starts from the branch point,
 * the next one from the version the last merge took in, and a branch of a
 * branch, or two branches of one graph, from wherever their lines meet.
 *
 * **A merge that was undone does not count, nor does what was built on it.**
 * Restoring the version from before a merge records a new version (history is
 * never rewritten), and the versions from that merge on are no longer part of
 * the graph's history: it does not follow them, whoever else does. Were they
 * counted, a branch that had already taken one in would find its own work in
 * the common version and missing from the target, and lose it. A restore that
 * undoes no merge is an edit of the graph's own like any other: what it took
 * away is deleted in the next merge, as if each record had been.
 *
 * Two graphs can share more than one newest version (two branches both merged
 * into both of them). All are returned: a record they disagree on has no one
 * original, and is a conflict when the two sides differ.
 */

import type { IGraph, TreeObject, VersionRef } from '../models/Graph';
import { type DateMove, type DateMoves, NOT_MOVED, inOneGo, moveOf, movedAlike, movesBetween } from './dateMoves';

/** One version of one graph; version -1 is the graph before its first version, which is empty. */
export interface HistoryPoint {
  graphId: string;
  version: number;
}

/** The part of `GraphRepository` the walk reads. */
export interface HistoryReader {
  findById(graphId: string): Promise<Pick<IGraph, 'parentGraphId' | 'branchPoint'> | null>;
  getVersionHistory(graphId: string, limit?: number, offset?: number): Promise<{ versions: VersionRef[] }>;
  getTreeAt?(graphId: string, version: number): Promise<TreeObject | null>;
}

export type MergeBase = (
  | {
      found: true;
      /** The newest common versions, usually one. `readFrom` is the version to read each one's content at. */
      points: Array<HistoryPoint & { readFrom: HistoryPoint }>;
      /** The target already follows the source's head, or the source has had no version of its own. */
      upToDate: boolean;
      /**
       * Each side's own versions, newest first, then those of the graph it was
       * branched from up to the branch point, and so on back. A restore that
       * undid a merge is said not to have deleted the links that merge had
       * brought in: nobody deleted those.
       */
      lines: Record<'target' | 'source', VersionRef[]>;
      /** Where both have moved the dates of the common version alike: from where to where. */
      bothMoved: { from: DateMoves; to: DateMoves } | null;
    }
  /** `unrelated`: no version in common. `unreadable`: there is one, but its content cannot be read. */
  | { found: false; reason: 'unrelated' | 'unreadable' }
) & {
  /**
   * Which sides have moved their dates since the two had the same history (a
   * calendar changed with the dates kept as written). Empty where neither
   * did, and where both moved them alike.
   */
  datesMoved: Array<'target' | 'source'>;
  /** Graphs whose history has versions missing: a merge or restore among them would not be known of. */
  gaps: Array<{ graphId: string; missing: number }>;
};

/** A graph's versions, oldest first, and what each follows in the graph itself. */
interface GraphLine {
  refs: VersionRef[];
  /** For each of `refs`, the versions of this graph it follows directly. */
  follows: number[][];
  /** The restores among `refs` that undid merges, each with the links those had brought in. */
  undoings: ReadonlyMap<VersionRef, ReadonlySet<string>>;
}

const EMPTY: ReadonlySet<number> = new Set();
/** The version a merge took in; that of a graph with none yet is the empty one before its first. */
const mergedIn = ({ mergeParent }: VersionRef): HistoryPoint | null =>
  mergeParent ? { graphId: mergeParent.graphId, version: mergeParent.version ?? -1 } : null;
const keyOf = ({ graphId, version }: HistoryPoint): string => `${graphId}@${version}`;

/** What a restore restored: its field, or for one recorded before that, its description. */
function restoredBy(ref: VersionRef): number | undefined {
  if (ref.operation !== 'rollback') return undefined;
  if (typeof ref.restoredVersion === 'number') return ref.restoredVersion;
  const said = /^(?:Restored version|Rollback to version) (\d+)$/.exec(ref.description ?? '');
  return said ? Number(said[1]) : undefined;
}

/** The place in `refs` of the newest version that is not after `version`, or -1. */
function placeOf(refs: readonly VersionRef[], version: number): number {
  let [low, high] = [0, refs.length];
  while (low < high) {
    const middle = (low + high) >> 1;
    if (refs[middle].version <= version) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/** What each version of a graph follows in the graph: the one before it, and for a restore, see the file's comment. */
function followsOf(refs: readonly VersionRef[]): Pick<GraphLine, 'follows' | 'undoings'> {
  const follows: number[][] = [];
  const undoings = new Map<VersionRef, ReadonlySet<string>>();
  // The merges each version holds, as places in `refs`. One that changes none shares the set.
  const merges: Array<ReadonlySet<number>> = [];
  refs.forEach((ref, i) => {
    const restored = restoredBy(ref);
    const place = restored === undefined ? -1 : placeOf(refs, restored);
    const before = i > 0 ? merges[i - 1] : EMPTY;
    let held = before;
    if (restored === undefined || i === 0) {
      follows.push(i > 0 ? [i - 1] : []);
    } else {
      held = place >= 0 ? merges[place] : EMPTY;
      const kept = (at: ReadonlySet<number>): boolean => at === held || [...at].every((merge) => held.has(merge));
      const back = place >= 0 && place < i ? [place] : [];
      if (kept(before)) {
        follows.push([i - 1, ...back]);
      } else {
        const brought = [...before]
          .filter((merge) => !held.has(merge))
          .flatMap((merge) => refs[merge].changes?.added ?? []);
        undoings.set(ref, new Set(brought.filter(({ type }) => type === 'relationship').map(({ id }) => id)));
        // Everything it followed that holds no merge this undoes.
        const verdicts = new Map<ReadonlySet<number>, boolean>();
        const seen = new Set<number>([i - 1]);
        for (const at of seen) for (const older of follows[at]) seen.add(older);
        for (const at of seen) {
          const set = merges[at];
          let verdict = verdicts.get(set);
          if (verdict === undefined) verdicts.set(set, (verdict = kept(set)));
          if (verdict) back.push(at);
        }
        follows.push(back);
      }
    }
    merges.push(mergedIn(ref) ? new Set([...held, i]) : held);
  });
  return { follows: follows.map((places) => places.map((place) => refs[place].version)), undoings };
}

const KINDS = ['events', 'arcs', 'relationships', 'pressures'] as const;

function sameTree(a: TreeObject, b: TreeObject): boolean {
  return KINDS.every((kind) => {
    const ids = Object.keys(a[kind]);
    return ids.length === Object.keys(b[kind]).length && ids.every((id) => a[kind][id] === b[kind][id]);
  });
}

class History {
  private readonly lines = new Map<string, Promise<GraphLine>>();
  private readonly forks = new Map<string, Promise<HistoryPoint | null>>();
  /** A branch whose first version is the content of a parent version, by `graph@version`: it can stand in for it. */
  private readonly copies = new Map<string, HistoryPoint>();

  constructor(private readonly reader: HistoryReader) {}

  private line(graphId: string): Promise<GraphLine> {
    let line = this.lines.get(graphId);
    if (!line) {
      line = (async () => {
        // A graph removed for good has no versions left to read.
        const read = await this.reader.getVersionHistory(graphId, Number.MAX_SAFE_INTEGER, 0);
        const refs = [...(read?.versions ?? [])].sort((a, b) => a.version - b.version);
        return { refs, ...followsOf(refs) };
      })();
      this.lines.set(graphId, line);
    }
    return line;
  }

  /**
   * The parent version a branch was made from, or null for a graph that is not
   * a branch. A branch's first version is a copy of that parent version, which
   * is what checks the recorded number: branches made before the number named
   * a version (it was the graph's edit counter) are placed by their time.
   * With no first version to check by, the number is believed only where the
   * parent was empty, which is when a branch has none; otherwise the branch is
   * taken to start from nothing, so the merge deletes nothing on its word.
   */
  private fork(graphId: string): Promise<HistoryPoint | null> {
    let fork = this.forks.get(graphId);
    if (!fork) {
      fork = this.findFork(graphId);
      this.forks.set(graphId, fork);
    }
    return fork;
  }

  private async findFork(graphId: string): Promise<HistoryPoint | null> {
    const graph = await this.reader.findById(graphId);
    const parentId = graph?.parentGraphId;
    if (!graph || !parentId || parentId === graphId) return null;
    const point = graph.branchPoint;
    const first = (await this.line(graphId)).refs[0];
    const made = first?.version === 0 && first.operation === 'branch' ? first : undefined;
    if (!made) {
      if (point === undefined) return null;
      const at = typeof point === 'number' ? await this.reader.getTreeAt?.(parentId, point) : null;
      const empty = at && KINDS.every((kind) => Object.keys(at[kind]).length === 0);
      return { graphId: parentId, version: empty ? (point as number) : -1 };
    }

    const copy = { graphId, version: made.version };
    const own = await this.reader.getTreeAt?.(graphId, made.version);
    const at = typeof point === 'number' ? await this.reader.getTreeAt?.(parentId, point) : null;
    const parentRefs = (await this.line(parentId)).refs;
    let version: number;
    if (typeof point === 'number' && (parentRefs.length === 0 || (own && at && sameTree(own, at)))) {
      // The number checks out, or the parent is gone and it is all there is.
      version = point;
    } else {
      const before = parentRefs.filter((ref) => ref.timestamp <= made.timestamp);
      version = before.length > 0 ? before[before.length - 1].version : -1;
    }
    this.copies.set(`${parentId}@${version}`, copy);
    return { graphId: parentId, version };
  }

  /** Whether any version read so far moved its graph's dates with its calendar. */
  async anyMoved(): Promise<boolean> {
    for (const line of this.lines.values()) if ((await line).refs.some((ref) => moveOf(ref))) return true;
    return false;
  }

  private readonly moves = new Map<string, Promise<DateMoves>>();

  /** How the dates a version holds have moved with its graph's calendar, those of what it was branched from included. */
  movesOf(point: HistoryPoint): Promise<DateMoves> {
    const key = keyOf(point);
    let moves = this.moves.get(key);
    if (!moves) {
      moves = this.findMoves(point);
      this.moves.set(key, moves);
    }
    return moves;
  }

  private async findMoves({ graphId, version }: HistoryPoint): Promise<DateMoves> {
    const { refs } = await this.line(graphId);
    // Back to the last version that says something of its own.
    let place = placeOf(refs, version);
    while (place >= 0 && !moveOf(refs[place]) && !refs[place].mergeParent && restoredBy(refs[place]) === undefined)
      place--;
    if (place < 0) {
      const fork = await this.fork(graphId);
      return fork ? this.movesOf(fork) : NOT_MOVED;
    }
    const ref = refs[place];
    const restored = restoredBy(ref);
    if (restored !== undefined && restored < ref.version) return this.movesOf({ graphId, version: restored });
    const before = await this.movesOf({ graphId, version: ref.version - 1 });
    const move = moveOf(ref);
    if (move) return [...before, move];
    const from = mergedIn(ref);
    if (!from || movedAlike(before, await this.movesOf(from))) return before;
    // Each side's records where that side had them: no longer all one way.
    return [`${graphId}@${ref.version}`];
  }

  /** Whether the dates of `base`, which `head` follows, are elsewhere in `head`; also when that cannot be told. */
  async movedSince(base: HistoryPoint, head: HistoryPoint): Promise<boolean> {
    return (await this.movesSince(base, head, new Set()))?.length !== 0;
  }

  /**
   * How the dates `base` holds have moved by `head`: since that version, where
   * it is one of the graph's own line; else since the merge that took it in,
   * after what they moved on the way to it, in the graph merged and those that
   * one took in. Null when that cannot be told.
   */
  private async movesSince(base: HistoryPoint, head: HistoryPoint, passed: Set<string>): Promise<DateMove[] | null> {
    const now = await this.movesOf(head);
    const followed = await this.ancestry(head);
    /** The merges the graph still holds (not those undone), newest first: each follows all those after it here. */
    const merges: Array<{ at: HistoryPoint; from: HistoryPoint }> = [];
    const seen = new Set<string>();
    let at: HistoryPoint | null = head;
    while (at && !seen.has(at.graphId)) {
      if (at.graphId === base.graphId && base.version <= at.version) return movesBetween(await this.movesOf(base), now);
      seen.add(at.graphId);
      const { graphId, version }: HistoryPoint = at;
      const { refs } = await this.line(graphId);
      for (let place = placeOf(refs, version); place >= 0; place--) {
        const from = mergedIn(refs[place]);
        const merge = { graphId, version: refs[place].version };
        if (from && followed.has(keyOf(merge))) merges.push({ at: merge, from });
      }
      at = await this.fork(graphId);
    }
    // The oldest that has it is the one that brought it.
    let [low, high] = [0, merges.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if ((await this.ancestry(merges[middle].at)).has(keyOf(base))) low = middle + 1;
      else high = middle;
    }
    const brought = merges[low - 1];
    // Twice through one merge: a damaged history that follows itself.
    if (!brought || passed.has(keyOf(brought.at))) return null;
    passed.add(keyOf(brought.at));
    const before = { graphId: brought.at.graphId, version: brought.at.version - 1 };
    if (!movedAlike(await this.movesOf(before), await this.movesOf(brought.from))) {
      // The graph had some of its dates already, and had moved them another way than the one it merged.
      const had = await this.ancestry(before);
      for (const point of (await this.ancestry(base)).values()) {
        if (point.version >= 0 && had.has(keyOf(point))) return null;
      }
    }
    const onTheWay = await this.movesSince(base, brought.from, passed);
    const since = movesBetween(await this.movesOf(brought.at), now);
    return onTheWay && since && inOneGo([...onTheWay, ...since]);
  }

  /** The versions one follows directly, in its graph and in others. */
  private async before({ graphId, version }: HistoryPoint): Promise<HistoryPoint[]> {
    const start = { graphId, version: -1 };
    if (version < 0) {
      const fork = await this.fork(graphId);
      return fork ? [fork] : [];
    }
    const { refs, follows } = await this.line(graphId);
    // Of a graph removed for good, only the order of its versions is known.
    if (refs.length === 0) return [{ graphId, version: version - 1 }];
    const place = placeOf(refs, version);
    if (place < 0) return [start];
    const ref = refs[place];
    if (ref.version < version) return [{ graphId, version: ref.version }];
    const found = follows[place].map((each) => ({ graphId, version: each }));
    if (place === 0) found.push((version === 0 && ref.operation === 'branch' && (await this.fork(graphId))) || start);
    const from = mergedIn(ref);
    if (from) found.push(from);
    return found;
  }

  /** Whether all that a version holds is among `followed`: it is, or it is the empty start of a branch from one that is. */
  async isIn(followed: ReadonlyMap<string, HistoryPoint>, point: HistoryPoint): Promise<boolean> {
    if (followed.has(keyOf(point))) return true;
    const fork = point.version < 0 ? await this.fork(point.graphId) : null;
    return fork !== null && followed.has(keyOf(fork));
  }

  /** The versions up to one, newest first, as `lines` of {@link MergeBase} says. */
  async lineBack(start: HistoryPoint): Promise<VersionRef[]> {
    const found: VersionRef[] = [];
    const seen = new Set<string>();
    let at: HistoryPoint | null = start;
    while (at && !seen.has(at.graphId)) {
      seen.add(at.graphId);
      const { graphId, version }: HistoryPoint = at;
      const { refs, undoings } = await this.line(graphId);
      for (let place = placeOf(refs, version); place >= 0; place--) {
        const ref = refs[place];
        const brought = undoings.get(ref);
        if (!brought?.size) found.push(ref);
        else {
          const deleted = ref.changes.deleted.filter(({ type, id }) => type !== 'relationship' || !brought.has(id));
          found.push({ ...ref, changes: { ...ref.changes, deleted } });
        }
      }
      at = await this.fork(graphId);
    }
    return found;
  }

  /** Everything a version follows, itself included. */
  async ancestry(start: HistoryPoint): Promise<Map<string, HistoryPoint>> {
    const found = new Map([[keyOf(start), start]]);
    for (const point of found.values()) {
      for (const older of await this.before(point)) if (!found.has(keyOf(older))) found.set(keyOf(older), older);
    }
    return found;
  }

  /** The newest of versions that include all that each of them follows: those no other one follows. */
  async newestOf(points: ReadonlyMap<string, HistoryPoint>): Promise<HistoryPoint[]> {
    const older = new Set<string>();
    for (const point of points.values()) for (const each of await this.before(point)) older.add(keyOf(each));
    return [...points].filter(([key]) => !older.has(key)).map(([, point]) => point);
  }

  /** The versions missing from the histories read: numbered, but lost or not readable. */
  async gaps(): Promise<Array<{ graphId: string; missing: number }>> {
    const found: Array<{ graphId: string; missing: number }> = [];
    for (const [graphId, line] of this.lines) {
      const { refs } = await line;
      const missing = refs.length > 0 ? refs[refs.length - 1].version + 1 - refs.length : 0;
      if (missing > 0) found.push({ graphId, missing });
    }
    return found;
  }

  /** Where to read a version's content: itself, or the branch that began as a copy of it. */
  async readableAt(point: HistoryPoint): Promise<HistoryPoint | null> {
    if (point.version < 0) return point;
    const copy = this.copies.get(`${point.graphId}@${point.version}`);
    for (const at of copy ? [copy, point] : [point]) {
      if (await this.reader.getTreeAt?.(at.graphId, at.version)) return at;
    }
    return null;
  }
}

/**
 * How the dates of a version are brought to where another has them: the moves
 * of the changes of calendar between the two. None when that cannot be told,
 * which is so when a merge brought together dates moved differently.
 */
export function dateMovesIn(reader: HistoryReader): (from: HistoryPoint, to: HistoryPoint) => Promise<DateMove[]> {
  const history = new History(reader);
  return async (from, to) => movesBetween(await history.movesOf(from), await history.movesOf(to)) ?? [];
}

/** The newest versions two versions both follow (see the file's comment). */
export async function findMergeBase(
  reader: HistoryReader,
  target: HistoryPoint,
  source: HistoryPoint
): Promise<MergeBase> {
  const history = new History(reader);
  const [ofTarget, ofSource] = [await history.ancestry(target), await history.ancestry(source)];
  const newest = await history.newestOf(new Map([...ofTarget].filter(([key]) => ofSource.has(key))));
  const gaps = await history.gaps();
  if (newest.length === 0) return { found: false, reason: 'unrelated', datesMoved: [], gaps };

  let unreadable = false;
  const points: Array<HistoryPoint & { readFrom: HistoryPoint }> = [];
  for (const { graphId, version } of newest) {
    const readFrom = await history.readableAt({ graphId, version });
    unreadable ||= !readFrom;
    points.push({ graphId, version, readFrom: readFrom ?? { graphId, version } });
  }
  const datesMoved: Array<'target' | 'source'> = [];
  let bothMoved: { from: DateMoves; to: DateMoves } | null = null;
  if (await history.anyMoved()) {
    const [ofTargets, ofSources] = [await history.movesOf(target), await history.movesOf(source)];
    if (!movedAlike(ofTargets, ofSources)) {
      for (const [side, head] of [['target', target] as const, ['source', source] as const]) {
        for (const base of points) {
          if (!datesMoved.includes(side) && (await history.movedSince(base, head))) datesMoved.push(side);
        }
      }
    } else if (points.length === 1) {
      const from = await history.movesOf(points[0]);
      if (!movedAlike(from, ofTargets)) bothMoved = { from, to: ofTargets };
    }
  }
  if (unreadable) return { found: false, reason: 'unreadable', datesMoved, gaps };
  return {
    found: true,
    points,
    upToDate: await history.isIn(ofTarget, source),
    lines: { target: await history.lineBack(target), source: await history.lineBack(source) },
    bothMoved,
    datesMoved,
    gaps,
  };
}
