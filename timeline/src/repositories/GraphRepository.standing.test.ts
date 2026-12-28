import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { type LiveCounts, LiveStoreCheck } from '@/services/liveStoreCheck';
import { GraphRepository } from './GraphRepository';

/** What there is of a graph the list leaves out: the startup check of Neo4j must not take it for no graph. */
describe('GraphRepository.standingOf', () => {
  let dir: string;
  let repository: GraphRepository;
  const record = (id: string) => path.join(dir, 'graphs', id, 'graph.json');

  beforeEach(async () => {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'graph-standing-'));
    repository = new GraphRepository({ dataDir: dir });
    await repository.initialize();
  });

  afterEach(async () => {
    await fs.promises.rm(dir, { recursive: true, force: true });
  });

  it('tells a graph from a copy still filling, a deleted one and one removed for good', async () => {
    const graph = await repository.create({ name: 'Here' });
    const copy = await repository.create({ name: 'Filling', status: 'copying' });
    const deleted = await repository.create({ name: 'Deleted' });
    await repository.delete(deleted.id);
    const removed = await repository.create({ name: 'Removed' });
    await repository.hardDelete(removed.id);

    expect(await repository.standingOf(graph.id)).toBe('present');
    expect(await repository.standingOf(copy.id)).toBe('copying');
    expect(await repository.standingOf(deleted.id)).toBe('deleted');
    expect(await repository.standingOf(removed.id)).toBe('removed');
    expect(await repository.standingOf('graph_unknown')).toBe('absent');
  });

  it('says a graph is damaged when its record is cut short or lost, listed or not', async () => {
    const cut = await repository.create({ name: 'Cut short' });
    await fs.promises.writeFile(record(cut.id), '{"id":');
    const lost = await repository.create({ name: 'Lost' });
    await fs.promises.rm(record(lost.id));
    await fs.promises.mkdir(path.dirname(record('graph_unlisted')), { recursive: true });

    for (const id of [cut.id, lost.id, 'graph_unlisted']) expect(await repository.standingOf(id)).toBe('damaged');
  });

  it('takes an id that is no folder name for no graph', async () => {
    for (const id of ['', '.', '..', '../graphs', 'a/b']) expect(await repository.standingOf(id)).toBe('absent');
  });

  it('keeps the startup check from calling a copy or a damaged graph one that only Neo4j has', async () => {
    const copy = await repository.create({ name: 'Filling', status: 'copying' });
    const cut = await repository.create({ name: 'Cut short' });
    await fs.promises.writeFile(record(cut.id), '{"id":');
    const held: LiveCounts = { events: 2, arcs: 0, relationships: 1 };
    const check = new LiveStoreCheck({
      graphs: async () => {
        const { graphs } = await repository.findAll({ includeDeleted: true });
        return graphs.map(({ id }) => ({ id, counts: held }));
      },
      standing: (id) => repository.standingOf(id),
      liveCounts: async () => new Map([copy.id, cut.id, 'graph_unknown'].map((id) => [id, held])),
      headVersion: (id) => repository.getLatestVersion(id),
      headCounts: async () => held,
      isWriting: () => false,
    });

    expect((await check.run()).map(({ graphId, reason }) => ({ graphId, reason }))).toEqual([
      { graphId: 'graph_unknown', reason: 'not-in-data' },
    ]);
    expect(check.status()).toMatchObject({ state: 'differs', graphs: 1, unchecked: 1 });
  });
});
