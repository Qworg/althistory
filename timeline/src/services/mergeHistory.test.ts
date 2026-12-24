import { describe, it, expect } from 'vitest';
import type { TreeObject, VersionRef } from '../models/Graph';
import { findMergeBase, type HistoryReader } from './mergeHistory';

type Made = Partial<VersionRef> & { tree?: string };
interface Fixture {
  parentGraphId?: string;
  branchPoint?: number | null;
  versions: Made[];
}

/** Graphs by id; a version's `tree` names its content, and its time is its place in the test unless given. */
function historyOf(graphs: Record<string, Fixture>): HistoryReader {
  const refs = (id: string): VersionRef[] =>
    (graphs[id]?.versions ?? []).map(
      (made, version) =>
        ({
          graphId: id,
          version,
          operation: 'update',
          timestamp: `2026-01-01T00:00:${version}0.000Z`,
          ...made,
        }) as VersionRef
    );
  return {
    findById: async (id) =>
      graphs[id] ? { parentGraphId: graphs[id].parentGraphId, branchPoint: graphs[id].branchPoint } : null,
    getVersionHistory: async (id) => ({ versions: refs(id).reverse() }),
    getTreeAt: async (id, version) => {
      const made = graphs[id]?.versions[version];
      if (!made || made.tree === 'unreadable') return null;
      return {
        events: { e: made.tree ?? `${id}${version}` },
        arcs: {},
        relationships: {},
        pressures: {},
      } as unknown as TreeObject;
    },
  };
}
const baseOf = async (graphs: Record<string, Fixture>, target: [string, number], source: [string, number]) => {
  const found = await findMergeBase(
    historyOf(graphs),
    { graphId: target[0], version: target[1] },
    { graphId: source[0], version: source[1] }
  );
  return found.found ? found.points.map(({ graphId, version }) => `${graphId}@${version}`).sort() : found.reason;
};
const branched = (tree: string, timestamp?: string): Made => ({
  operation: 'branch',
  tree,
  ...(timestamp ? { timestamp } : {}),
});

describe('findMergeBase', () => {
  it('is the branch point for a branch never merged', async () => {
    const graphs = {
      T: { versions: [{ tree: 'x' }, { tree: 'y' }, {}] },
      S: { parentGraphId: 'T', branchPoint: 1, versions: [branched('y'), {}] },
    };
    expect(await baseOf(graphs, ['T', 2], ['S', 1])).toEqual(['T@1']);
    expect(await baseOf(graphs, ['S', 1], ['T', 2])).toEqual(['T@1']);
  });

  it('checks an old branch’s recorded point, which counted edits, by its first version’s time', async () => {
    const graphs = {
      T: { versions: [{ tree: 'x' }, { tree: 'y' }, {}] },
      S: { parentGraphId: 'T', branchPoint: 7, versions: [branched('y', '2026-01-01T00:00:15.000Z'), {}] },
    };
    expect(await baseOf(graphs, ['T', 2], ['S', 1])).toEqual(['T@1']);
  });

  it('is the source version the last merge took in, whichever way it went', async () => {
    const graphs = {
      T: { versions: [{ tree: 'x' }, { operation: 'merge', mergeParent: { graphId: 'S', version: 1 } }, {}] as Made[] },
      S: { parentGraphId: 'T', branchPoint: 0, versions: [branched('x'), {}, {}] },
    };
    expect(await baseOf(graphs, ['T', 2], ['S', 2])).toEqual(['S@1']);
    expect(await baseOf(graphs, ['S', 2], ['T', 2])).toEqual(['S@1']);
  });

  it('does not count a merge that was undone, however the restore was recorded, and counts one put back', async () => {
    for (const restore of [
      { restoredVersion: 0 },
      { description: 'Restored version 0' },
      { description: 'Rollback to version 0' },
    ]) {
      const versions: Made[] = [
        { tree: 'x' },
        { operation: 'merge', mergeParent: { graphId: 'S', version: 1 } },
        { operation: 'rollback', ...restore },
        { operation: 'rollback', restoredVersion: 1 },
      ];
      const graphs = { T: { versions }, S: { parentGraphId: 'T', branchPoint: 0, versions: [branched('x'), {}] } };
      expect(await baseOf(graphs, ['T', 2], ['S', 1])).toEqual(['T@0']);
      expect(await baseOf(graphs, ['T', 3], ['S', 1])).toEqual(['S@1']);
    }
  });

  it('does not count what followed an undone merge, even where the other side has taken it in', async () => {
    // T@1 merges S@1, S@2 merges T@1 back, then T is restored to before its merge.
    const S: Fixture = {
      parentGraphId: 'T',
      branchPoint: 0,
      versions: [branched('x'), {}, { operation: 'merge', mergeParent: { graphId: 'T', version: 1 } }, {}],
    };
    const undone: Made[] = [
      { tree: 'x' },
      { operation: 'merge', mergeParent: { graphId: 'S', version: 1 } },
      { operation: 'rollback', restoredVersion: 0 },
      {},
    ];
    const graphs = { T: { versions: undone }, S };
    expect(await baseOf(graphs, ['T', 3], ['S', 3])).toEqual(['T@0']);
    expect(await baseOf(graphs, ['S', 3], ['T', 3])).toEqual(['T@0']);
  });

  it('counts a restore that undid only edits as an edit of the graph’s own', async () => {
    const graphs = {
      T: {
        versions: [
          { tree: 'x' },
          { tree: 'y' },
          { tree: 'z' },
          { operation: 'rollback', restoredVersion: 0 },
        ] as Made[],
      },
      S: { parentGraphId: 'T', branchPoint: 2, versions: [branched('z'), {}] },
    };
    expect(await baseOf(graphs, ['S', 1], ['T', 3])).toEqual(['T@2']);
  });

  it('believes an old branch with no first version only where the parent was empty, and tells of lost versions', async () => {
    const graphs = {
      T: { versions: [{ tree: 'x' }, { tree: 'y' }, { tree: 'z' }] },
      S: { parentGraphId: 'T', branchPoint: 2, versions: [{ operation: 'create' }] as Made[] },
    };
    expect(await baseOf(graphs, ['T', 2], ['S', 0])).toEqual(['T@-1']);

    const reader = historyOf(graphs);
    const read = reader.getVersionHistory;
    reader.getVersionHistory = async (...args) => ({
      versions: (await read(...args)).versions.filter(({ graphId, version }) => graphId !== 'T' || version !== 1),
    });
    const found = await findMergeBase(reader, { graphId: 'T', version: 2 }, { graphId: 'S', version: 0 });
    expect(found.gaps).toEqual([{ graphId: 'T', missing: 1 }]);
  });

  it('takes a graph with no version for its empty start, in a merge and as the source', async () => {
    const upToDate = async (graphs: Record<string, Fixture>, target: [string, number], source: [string, number]) => {
      const [t, s] = [target, source].map(([graphId, version]) => ({ graphId, version }));
      const found = await findMergeBase(historyOf(graphs), t, s);
      return found.found && found.upToDate;
    };
    // An empty graph's branch, which has no version either.
    const T: Fixture = { versions: [{}, {}] };
    const S: Fixture = { parentGraphId: 'T', branchPoint: null, versions: [] };
    expect(await upToDate({ T, S }, ['T', 1], ['S', -1])).toBe(true);
    // The empty graph itself, into a branch that has versions.
    const empty = { T: { versions: [] }, S: { ...S, versions: [{}] } };
    expect(await upToDate(empty, ['S', 0], ['T', -1])).toBe(true);
    expect(await upToDate(empty, ['T', -1], ['S', 0])).toBe(false);
    // A graph of its own that was merged while it was empty, and nothing since.
    const merged: Fixture = { versions: [{}, { operation: 'merge', mergeParent: { graphId: 'O', version: null } }] };
    expect(await upToDate({ T: merged, O: { versions: [] } }, ['T', 1], ['O', -1])).toBe(true);
    expect(await baseOf({ T: merged, O: { versions: [{}] } }, ['T', 1], ['O', 0])).toEqual(['O@-1']);
  });

  it('returns both newest common versions of two branches merged into each other', async () => {
    const from = (graphId: string): Made => ({ operation: 'merge', mergeParent: { graphId, version: 1 } });
    const graphs = {
      T: { versions: [{ tree: 'x' }] },
      A: { parentGraphId: 'T', branchPoint: 0, versions: [branched('x'), {}, from('B')] },
      B: { parentGraphId: 'T', branchPoint: 0, versions: [branched('x'), {}, from('A')] },
    };
    expect(await baseOf(graphs, ['A', 2], ['B', 2])).toEqual(['A@1', 'B@1']);
  });

  it('says when there is none, or it cannot be read', async () => {
    expect(await baseOf({ T: { versions: [{}] }, S: { versions: [{}] } }, ['T', 0], ['S', 0])).toBe('unrelated');
    const lost = {
      T: { versions: [{ tree: 'unreadable' }, {}] },
      S: { parentGraphId: 'T', branchPoint: 0, versions: [branched('unreadable'), {}] },
    };
    expect(await baseOf(lost, ['T', 1], ['S', 1])).toBe('unreadable');
  });

  it('reads the point from the branch’s own first version, so a lost parent does not matter', async () => {
    const graphs = {
      T: { versions: [{ tree: 'unreadable' }, {}] },
      S: { parentGraphId: 'T', branchPoint: 0, versions: [branched('x'), {}] },
      U: { parentGraphId: 'T', branchPoint: 0, versions: [branched('x'), {}] },
    };
    expect(await baseOf(graphs, ['S', 1], ['U', 1])).toEqual(['T@0']);
  });
});
