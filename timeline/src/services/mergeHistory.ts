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
 * **A merge that was undone does not count.** Restoring the version from
 * before a merge records a new version (history is never rewritten), which
 * still comes after the merge. Read plainly, everything the branch brought
 * would then look like something the target had and removed, and merging the
 * branch again would quietly bring nothing. So a restore puts back what had
 * been merged as of the version it restores.
 *
 * Two graphs can share more than one newest version (two branches both merged
 * into both of them). All are returned: a record they disagree on has no one
 * original, and is a conflict when the two sides differ.
 */

import type { IGraph, TreeObject, VersionRef } from '../models/Graph';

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

export type MergeBase =
  | {
      found: true;
      /** The newest common versions, usually one. `readFrom` is the version to read each one's content at. */
      points: Array<HistoryPoint & { readFrom: HistoryPoint }>;
      /** The target already follows the source's head. */
      upToDate: boolean;
    }
  /** `unrelated`: no version in common. `unreadable`: there is one, but its content cannot be read. */
  | { found: false; reason: 'unrelated' | 'unreadable' };

/** A graph's versions that matter here: its merges and restores in order, and its first. */
interface GraphLine {
  first: VersionRef | undefined;
  turns: VersionRef[];
  refs: VersionRef[];
}

/** The newest version of each graph that a version follows (itself included). */
type Ancestry = Map<string, number>;

/** What a restore restored: its field, or for one recorded before that, its description. */
function restoredBy(ref: VersionRef): number | undefined {
  if (ref.operation !== 'rollback') return undefined;
  if (typeof ref.restoredVersion === 'number') return ref.restoredVersion;
  const said = /^(?:Restored version|Rollback to version) (\d+)$/.exec(ref.description ?? '');
  return said ? Number(said[1]) : undefined;
}

function sameTree(a: TreeObject, b: TreeObject): boolean {
  return (['events', 'arcs', 'relationships', 'pressures'] as const).every((kind) => {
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
        return {
          refs,
          first: refs[0]?.version === 0 ? refs[0] : undefined,
          turns: refs.filter((ref) => ref.mergeParent !== undefined || ref.operation === 'rollback'),
        };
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
    const { first } = await this.line(graphId);
    const made = first?.operation === 'branch' ? first : undefined;
    // Nothing to copy: the parent had no version, or an empty one.
    if (!made)
      return typeof point === 'number'
        ? { graphId: parentId, version: point }
        : point === null
          ? { graphId: parentId, version: -1 }
          : null;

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

  /** The source versions merged into a graph as of one of its versions, undone merges left out. */
  private async mergedInto({ graphId, version }: HistoryPoint): Promise<HistoryPoint[]> {
    const { turns } = await this.line(graphId);
    // What had been merged after each turn, oldest first.
    const states: Array<{ version: number; merged: HistoryPoint[] }> = [];
    const asOf = (at: number): HistoryPoint[] => {
      for (let i = states.length - 1; i >= 0; i -= 1) if (states[i].version <= at) return states[i].merged;
      return [];
    };
    for (const ref of turns) {
      if (ref.version > version) break;
      const restored = restoredBy(ref);
      const before = restored !== undefined ? asOf(restored) : asOf(ref.version);
      const from = ref.mergeParent;
      const merged =
        from && typeof from.version === 'number'
          ? [...before, { graphId: from.graphId, version: from.version }]
          : before;
      states.push({ version: ref.version, merged });
    }
    return asOf(version);
  }

  async ancestry(start: HistoryPoint): Promise<Ancestry> {
    const newest: Ancestry = new Map();
    const seen = new Set<string>();
    const queue = [start];
    for (let point = queue.pop(); point; point = queue.pop()) {
      const key = `${point.graphId}@${point.version}`;
      if (seen.has(key)) continue;
      seen.add(key);
      newest.set(point.graphId, Math.max(newest.get(point.graphId) ?? -Infinity, point.version));
      queue.push(...(await this.mergedInto(point)));
      const fork = await this.fork(point.graphId);
      if (fork) queue.push(fork);
    }
    return newest;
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

/** The newest versions two versions both follow (see the file's comment). */
export async function findMergeBase(
  reader: HistoryReader,
  target: HistoryPoint,
  source: HistoryPoint
): Promise<MergeBase> {
  const history = new History(reader);
  const [ofTarget, ofSource] = [await history.ancestry(target), await history.ancestry(source)];

  const shared: Array<HistoryPoint & { follows: Ancestry }> = [];
  for (const [graphId, version] of ofTarget) {
    const other = ofSource.get(graphId);
    if (other === undefined) continue;
    const point = { graphId, version: Math.min(version, other) };
    shared.push({ ...point, follows: await history.ancestry(point) });
  }
  // The newest only: a shared version that another shared version follows is older.
  const newest = shared.filter(
    (point) =>
      !shared.some((other) => other !== point && (other.follows.get(point.graphId) ?? -Infinity) >= point.version)
  );
  if (newest.length === 0) return { found: false, reason: 'unrelated' };

  const points: Array<HistoryPoint & { readFrom: HistoryPoint }> = [];
  for (const { graphId, version } of newest) {
    const readFrom = await history.readableAt({ graphId, version });
    if (!readFrom) return { found: false, reason: 'unreadable' };
    points.push({ graphId, version, readFrom });
  }
  return {
    found: true,
    points,
    upToDate: source.version >= 0 && (ofTarget.get(source.graphId) ?? -Infinity) >= source.version,
  };
}
