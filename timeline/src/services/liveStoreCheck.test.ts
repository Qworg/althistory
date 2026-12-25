import { describe, expect, it, vi } from 'vitest';
import type { ResolvedGraphData } from '@/repositories/VersionRepository';
import { liveCountsOf } from './LiveStoreSyncService';
import { type LiveCounts, LiveStoreCheck, type LiveStoreCheckDependencies } from './liveStoreCheck';

const count = (events: number, arcs = 0, relationships = 0): LiveCounts => ({ events, arcs, relationships });

/** Graphs as their versions and Neo4j hold them; `live` is what a rebuild would write, when that is less than the head. */
function check(
  graphs: Record<string, { head: LiveCounts; neo4j?: LiveCounts; live?: LiveCounts }>,
  more: Partial<LiveStoreCheckDependencies> = {}
) {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const deps = {
    graphs: async () => Object.entries(graphs).map(([id, { head }]) => ({ id, counts: head })),
    liveCounts: vi.fn(
      async () => new Map(Object.entries(graphs).flatMap(([id, { neo4j }]) => (neo4j ? [[id, neo4j] as const] : [])))
    ),
    headVersion: vi.fn(async () => ({ version: 201, timestamp: '2026-12-20T10:00:00.000Z' })),
    headCounts: vi.fn(async (id: string) => graphs[id]!.live ?? graphs[id]!.head),
    isWriting: vi.fn(() => false),
    logger: logger as unknown as LiveStoreCheckDependencies['logger'],
    limits: { retryMs: 1 },
  };
  const logged = () => logger.warn.mock.calls.map(([message]) => String(message)).join('\n');
  return { check: new LiveStoreCheck({ ...deps, ...more }), deps, logged };
}

describe('the check of Neo4j against the versions', () => {
  it('says nothing when they agree, and reads no head for it', async () => {
    const {
      check: it,
      deps,
      logged,
    } = check({ a: { head: count(3, 1, 2), neo4j: count(3, 1, 2) }, b: { head: count(0) } });
    expect(it.status()).toEqual({ state: 'checking' });
    expect(await it.run()).toEqual([]);
    expect(it.status()).toEqual({ state: 'matches' });
    expect(logged()).toBe('');
    expect(deps.headCounts).not.toHaveBeenCalled();
    expect(deps.liveCounts).toHaveBeenCalledTimes(1);
  });

  it('names a graph that is behind or empty, with the remedy and how to tell when not to use it', async () => {
    const { check: it, logged } = check({
      behind: { head: count(3, 1, 2), neo4j: count(2, 1, 1) },
      empty: { head: count(1) },
      fine: { head: count(5), neo4j: count(5) },
    });
    expect((await it.run()).map(({ graphId }) => graphId)).toEqual(['behind', 'empty']);
    expect(logged()).toContain(
      'Graph behind: its newest version, 201 of 2026-12-20T10:00:00.000Z, holds 3 events, 1 arc and 2 links; Neo4j holds 2 events, 1 arc and 1 link. ' +
        'If the version is the newer: althistory graph rollback behind 201'
    );
    expect(logged()).toMatch(/do not roll back: what only Neo4j holds is in no version, and a rollback deletes it/);
    expect(logged()).not.toContain('Graph fine');
    // Anyone may read /health: it names no graph.
    const { message, ...status } = it.status();
    expect(status).toEqual({ state: 'differs', graphs: 2 });
    expect(message).toMatch(/2 graphs; the server's log names them.*althistory graph rollback <id>/);
    expect(message).not.toMatch(/behind|graph empty/);
    it.settled('behind');
    it.settled('empty');
    expect(it.status()).toEqual({ state: 'matches' });
  });

  it('is not alarmed by what a rebuild would leave out, such as a link to another graph', async () => {
    const { check: it, logged } = check({ a: { head: count(2, 0, 2), live: count(2, 0, 1), neo4j: count(2, 0, 1) } });
    expect(await it.run()).toEqual([]);
    expect(logged()).toBe('');
  });

  it('does not take a write under way for a difference', async () => {
    const graphs = { a: { head: count(2), neo4j: count(3) } };
    const { check: it, deps } = check(graphs);
    // A write is under way, then ends; the next ends while the two are read.
    deps.isWriting.mockReturnValueOnce(true);
    let version = 201;
    deps.headVersion.mockImplementation(async () => ({ version: version < 203 ? ++version : version, timestamp: 't' }));
    deps.headCounts.mockImplementation(async () => count(version === 203 ? 3 : 2));
    expect(await it.run()).toEqual([]);
    expect(it.status()).toEqual({ state: 'matches' });
  });

  it('ends in time, and says how many it could not compare', async () => {
    const busy = check({ a: { head: count(2), neo4j: count(3) } }, { isWriting: () => true });
    expect(await busy.check.run()).toEqual([]);
    expect(busy.check.status()).toEqual({ state: 'unchecked', unchecked: 1 });

    const late = check({ a: { head: count(2) }, b: { head: count(1) } }, { limits: { totalMs: 0 } });
    await late.check.run();
    expect(late.check.status()).toEqual({ state: 'unchecked', unchecked: 2 });
    expect(late.deps.headCounts).not.toHaveBeenCalled();
  });

  it('never rejects: a query that fails is logged, and one graph’s failure leaves the others', async () => {
    const down = check({ a: { head: count(1) } }, { liveCounts: async () => Promise.reject(new Error('timed out')) });
    expect(await down.check.run()).toEqual([]);
    expect(down.check.status()).toEqual({ state: 'unchecked' });
    expect(down.logged()).toMatch(/Could not compare/);

    const one = check({ a: { head: count(1) }, b: { head: count(1) } });
    one.deps.headCounts.mockRejectedValueOnce(new Error('unreadable'));
    expect((await one.check.run()).map(({ graphId }) => graphId)).toEqual(['b']);
    expect(one.check.status()).toMatchObject({ state: 'differs', graphs: 1, unchecked: 1 });
  });

  it('ends without a word when the server stops', async () => {
    const { check: it, logged } = check({ a: { head: count(1) } });
    const run = it.run();
    it.stop();
    expect(await run).toEqual([]);
    expect(logged()).toBe('');
  });
});

it('counts of a head what a rebuild would write', () => {
  const event = { description: 'x', actor: 'a', target: 'b', timestamp: '1841-01-01T00:00:00.000Z' };
  const arc = { name: 'A', start_time: '1830-01-01T00:00:00.000Z', end_time: '1840-01-01T00:00:00.000Z', level: 0 };
  const link = { cause_event_id: 'e1', effect_event_id: 'e2' };
  const head = {
    events: { e1: event, e2: event, undated: { ...event, timestamp: 'soon' }, nobody: { ...event, actor: '' } },
    arcs: { a: arc, unnamed: { ...arc, name: '' }, instant: { ...arc, end_time: arc.start_time } },
    relationships: {
      l: link,
      own: { ...link, causeGraphId: 'g' },
      elsewhere: { ...link, effectGraphId: 'other' },
      dangling: { ...link, effect_event_id: 'gone' },
      toUndated: { ...link, effect_event_id: 'undated' },
    },
    pressures: {},
  } as unknown as ResolvedGraphData;
  expect(liveCountsOf('g', head)).toEqual({ events: 2, arcs: 1, relationships: 2 });
});
