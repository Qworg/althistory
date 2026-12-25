/**
 * @vitest-environment node
 */

/**
 * Removing a graph for good while something else is going on: what reads it,
 * what writes it, what restores it, and a process that stops half way.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import { refuseVersionWrites, VersionRepository } from '@/repositories/VersionRepository';
import { runningCopies } from '@/services/graphCopyJobs';
import { localApi, type Body, type LocalApi } from '@/test/localApi';
import { GraphRepairFailedError } from '@/utils/errors';

let api: LocalApi;
const admin = `ak_removal_${'x'.repeat(32)}`;

beforeAll(async () => {
  api = await localApi({ ADMIN_API_KEY: admin, LOCAL_GRAPH_FILE: 'graph-removal.json' });
});
afterAll(() => api.close());
afterEach(() => vi.restoreAllMocks());

const event = (description: string): Body => ({
  description,
  actor: 'Actor',
  target: 'Target',
  timestamp: '1850-01-01T00:00:00.000Z',
});
const addEvent = async (graph: string, description: string): Promise<string> => {
  const response = await api.send('post', '/api/events', graph, event(description));
  expect(response.status, response.text).toBe(201);
  return response.body.data.id;
};
/** A graph with `count` events, written as one version. */
async function graphOf(count: number, name = 'A graph'): Promise<string> {
  const graph = await api.newGraph(name);
  const events = Array.from({ length: count }, (_, index) => event(`event ${index}`));
  const response = await api.send('post', '/api/batch/events', graph, { events });
  expect(response.status, response.text).toBe(201);
  return graph;
}
const remove = (graph: string) => api.send('delete', `/api/graphs/${graph}`, null);
const restore = (graph: string) => api.send('post', `/api/graphs/${graph}/restore`, null);
const purge = (graph: string, name = 'A graph') =>
  api.send('post', `/api/graphs/${graph}/delete-permanently`, null, { name }).set('X-API-Key', admin);
const deleted = async (): Promise<string[]> =>
  ((await api.send('get', '/api/graphs?status=deleted&limit=1000', null)).body.data as Array<{ id: string }>).map(
    ({ id }) => id
  );
/** Take away the file of an event as a version has it. */
async function loseEvent(graph: string, id: string, version?: number): Promise<void> {
  const versions = (
    api.container.graphRepository as unknown as {
      versionRepository: { getTree(g: string, h: string): Promise<{ events: Record<string, string> }> };
    }
  ).versionRepository;
  const { versions: all } = await api.container.graphRepository.getVersionHistory(graph, 100);
  const at = version === undefined ? all[0] : all.find((ref) => ref.version === version);
  const hash = (await versions.getTree(graph, at!.treeHash)).events[id]!;
  await fs.rm(path.join(api.dir, 'graphs', graph, 'objects', `${hash}.json`));
}
/** Every file and folder of the data directory whose name holds the graph's id. */
async function leftOf(graph: string): Promise<string[]> {
  const all = (await fs.readdir(api.dir, { recursive: true })) as string[];
  return all.filter((name) => name.split(path.sep).some((part) => part.includes(graph)));
}

it('a collection of a large graph: a request waits its minute for it, writes go on, and the graph stays until it is done', async () => {
  const graph = await graphOf(3);
  const other = await graphOf(1, 'Another');
  const { graphService } = api.container;
  Object.assign(graphService, { collectionWaitMs: 200 });
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const proto = VersionRepository.prototype as unknown as { collect(this: unknown, id: string): Promise<unknown> };
  const original = proto.collect;
  vi.spyOn(proto, 'collect').mockImplementation(function (this: unknown, id) {
    return held.then(() => original.call(this, id));
  });
  const collect = () => api.send('post', `/api/graphs/${graph}/gc`, null);

  const waited = await collect();
  expect(waited.status, waited.text).toBe(503);
  expect(waited.body.error.code).toBe('COLLECTION_IN_PROGRESS');
  expect(waited.headers['retry-after']).toBe('5');
  await addEvent(graph, 'written meanwhile');
  await remove(graph);
  const refused = await purge(graph);
  expect(refused.status).toBe(409);
  expect(refused.body.error).toMatchObject({ code: 'GRAPH_IN_USE', message: expect.stringContaining('nothing uses') });
  await restore(graph);

  Object.assign(graphService, { collectionWaitMs: 60_000 });
  const again = collect().then((answer) => answer);
  release();
  expect((await again).body).toMatchObject({ success: true, data: { removedObjects: expect.any(Number) } });
  await remove(graph);
  expect((await purge(graph)).status).toBe(200);
  await remove(other);
});

describe('while the graph is read whole', () => {
  const reads: Array<[name: string, read: (graph: string) => PromiseLike<number>]> = [
    ['an export', async (graph) => (await api.send('get', '/api/export', graph)).body.data.events.length],
    [
      'a branch',
      async (graph) => {
        const made = await api.send('post', `/api/graphs/${graph}/branch`, null, { name: 'A branch' });
        return (await api.container.graphService.getGraph(made.body.data.id)).metadata.eventCount;
      },
    ],
    [
      'a copy, long after its request was answered',
      async (graph) => {
        const copy = await api.send('post', '/api/graphs/copy', null, { sourceGraphId: graph, targetName: 'The copy' });
        expect(copy.status).toBe(202);
        await Promise.all(runningCopies());
        const { id } = copy.body.data;
        expect((await api.send('get', `/api/graphs/copy/${id}`, null)).body.data).toMatchObject({
          status: 'completed',
        });
        return (await api.container.graphService.getGraph(id)).metadata.eventCount;
      },
    ],
    [
      'a read of its data',
      async (graph) => Object.keys((await api.send('get', `/api/graphs/${graph}/data`, null)).body.data.events).length,
    ],
    [
      'a merge',
      async (graph) => {
        const target = await api.newGraph('A target');
        const merge = { sourceGraphId: graph, conflictResolution: 'keep-source' };
        const merged = await api.send('post', `/api/graphs/${target}/merge`, null, merge);
        expect(merged.status, merged.text).toBe(200);
        return (await api.container.graphService.getGraph(target)).metadata.eventCount;
      },
    ],
  ];

  it.each(reads)('%s: the deletion is refused, and the read is whole', async (_name, read) => {
    const graph = await graphOf(30);
    // The read stops where it takes the records, until the deletion has been asked for.
    // On the prototype: each service has a repository of its own over the same files.
    const { getObjects } = VersionRepository.prototype;
    let reached!: () => void;
    const reading = new Promise<void>((resolve) => (reached = resolve));
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const spy = vi.spyOn(VersionRepository.prototype, 'getObjects').mockImplementation(async function (
      this: VersionRepository,
      graphId,
      hashes
    ) {
      if (graphId === graph) {
        reached();
        await gate;
      }
      return getObjects.call(this, graphId, hashes);
    });
    const result = Promise.resolve(read(graph));
    await reading;
    expect((await remove(graph)).status).toBe(200);
    const refused = await purge(graph);
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('GRAPH_IN_USE');
    open();
    expect(await result).toBe(30);
    spy.mockRestore();
    expect((await purge(graph)).status).toBe(200);
    expect(await leftOf(graph)).toEqual([]);
  });
});

describe('a record that cannot be read', () => {
  it('fails a copy and a branch, which would pass for the whole graph; an export goes through and names it', async () => {
    const graph = await graphOf(3);
    const lost = await addEvent(graph, 'the lost one');
    await loseEvent(graph, lost);
    const before = (await api.container.graphRepository.findAll({ limit: 1000 })).total;

    const exported = await api.send('get', '/api/export', graph);
    expect(exported.status).toBe(200);
    expect(exported.body.data.events).toHaveLength(3);
    expect(exported.body.metadata.adjustments).toMatchObject({
      counts: { unreadable: 1 },
      leftOut: [{ type: 'event', id: lost, record: null }],
    });

    const branched = await api.send('post', `/api/graphs/${graph}/branch`, null, { name: 'A branch' });
    expect(branched.status).toBe(500);
    expect(branched.body.error.message).toContain(lost);

    const copy = await api.send('post', '/api/graphs/copy', null, { sourceGraphId: graph, targetName: 'The copy' });
    await Promise.all(runningCopies());
    const state = await api.send('get', `/api/graphs/copy/${copy.body.data.id}`, null);
    expect(state.body.data).toMatchObject({
      status: 'failed',
      error_message: expect.stringContaining(`event ${lost}`),
    });
    expect((await api.container.graphRepository.findAll({ limit: 1000 })).total).toBe(before);
  });

  it('is named when a version is shown, and the version is not restored without it', async () => {
    const graph = await graphOf(2);
    const lost = await addEvent(graph, 'first words');
    const damaged = (await api.container.graphRepository.getLatestVersion(graph))!.version;
    await api.send('put', `/api/events/${lost}`, graph, { description: 'other words' });
    await loseEvent(graph, lost, damaged);

    const then = await api.send('get', `/api/graphs/${graph}/data?version=${damaged}`, null);
    expect(then.status).toBe(200);
    expect(then.body.unreadable).toEqual([{ type: 'event', id: lost }]);
    expect(Object.keys(then.body.data.events)).toHaveLength(2);
    expect((await api.send('get', `/api/graphs/${graph}/data`, null)).body).not.toHaveProperty('unreadable');

    const head = (await api.container.graphRepository.getLatestVersion(graph))!.version;
    const refused = await api.send('post', `/api/graphs/${graph}/rollback/${damaged}`, null);
    expect(refused.status).toBe(500);
    expect(refused.body.error).toMatchObject({ code: 'DATA_CORRUPTION' });
    expect(refused.body.error.message).toMatch(/was not restored\. .*Nothing was changed\./);
    expect((await api.container.graphRepository.getLatestVersion(graph))!.version).toBe(head);
  });
});

describe('at the same time', () => {
  it('as a restore: one of the two is done, and the other says why not', async () => {
    for (let round = 0; round < 12; round++) {
      const graph = await graphOf(3);
      await remove(graph);
      const calls = round % 2 ? [restore(graph), purge(graph)] : [purge(graph), restore(graph)].reverse();
      const [restored, purged] = await Promise.all(calls);
      expect([restored!.status, purged!.status].filter((status) => status === 200)).toHaveLength(1);
      if (restored!.status === 200) {
        expect(purged!.status).toBe(409);
        expect((await api.send('get', `/api/graphs/${graph}/data`, null)).status).toBe(200);
      } else {
        expect(restored!.status).toBe(404);
        expect(await leftOf(graph)).toEqual([]);
      }
    }
  });

  it('as writes: a deletion stays, and holds every write that was answered', async () => {
    for (let round = 0; round < 6; round++) {
      const graph = await graphOf(1);
      const written: string[] = [];
      let last = 0;
      const writer = async () => {
        for (;;) {
          const response = await api.send('post', '/api/events', graph, event('written'));
          last = response.status;
          if (response.status !== 201) return;
          written.push(response.body.data.id);
        }
      };
      const writers = [writer(), writer(), writer()];
      await new Promise((resolve) => setTimeout(resolve, 15 + round * 7));
      expect((await remove(graph)).status).toBe(200);
      await Promise.all(writers);
      expect(last).toBe(404);
      expect((await api.send('get', `/api/graphs/${graph}`, null)).status).toBe(404);
      expect(await deleted()).toContain(graph);

      expect((await restore(graph)).status).toBe(200);
      const kept = await api.container.graphService.getGraphData(graph);
      expect(Object.keys(kept.events)).toEqual(expect.arrayContaining(written));
      expect(Object.keys(kept.events)).toHaveLength(written.length + 1);
      expect((await api.container.graphService.getGraph(graph)).metadata.eventCount).toBe(written.length + 1);
    }
  });

  it('as other changes to its record: none undoes another', async () => {
    const graph = await graphOf(1);
    const repository = api.container.graphRepository;
    const metadata = { eventCount: 7, arcCount: 0, relationshipCount: 0, pressureCount: 0 };
    await Promise.all([
      repository.update(graph, { description: 'described' }),
      repository.delete(graph),
      repository.update(graph, { metadata }),
    ]);
    expect(await repository.findById(graph)).toMatchObject({ status: 'deleted', description: 'described', metadata });
    // A change made to a graph found before it was deleted.
    vi.spyOn(repository, 'findById').mockResolvedValueOnce(
      (await repository.findById(graph))!.update({ status: 'active' })
    );
    await expect(api.container.graphService.updateGraph(graph, { name: 'Renamed' })).rejects.toThrow('not found');
    expect(await deleted()).toContain(graph);
  });
});

describe('a removal that stops half way', () => {
  it('leaves nothing that can be opened, and the next start finishes it', async () => {
    const graph = await graphOf(3);
    const branch = (await api.send('post', `/api/graphs/${graph}/branch`, null, { name: 'A branch' })).body.data.id;
    await remove(graph);
    // The process stops after the first step.
    await api.container.graphRepository.beginRemoval(graph);
    expect(await deleted()).not.toContain(graph);
    expect((await restore(graph)).status).toBe(404);
    // Asked for again it would be finished, but only by its name.
    expect((await purge(graph, 'Another')).status).toBe(400);
    const { parentGraphId } = await api.container.graphService.getGraph(branch);
    expect(await api.container.graphService.deletedParentOf({ parentGraphId })).toEqual({
      id: graph,
      restorable: false,
    });
    expect((await leftOf(graph)).length).toBeGreaterThan(0);

    expect(await api.container.graphService.finishRemovals()).toEqual([graph]);
    expect(await leftOf(graph)).toEqual([]);
    expect(await api.container.graphService.finishRemovals()).toEqual([]);
  });

  it('is finished too when it stopped before the list of graphs was written', async () => {
    const graph = await graphOf(3);
    await remove(graph);
    await fs.mkdir(path.join(api.dir, 'graphs-removing'), { recursive: true });
    await fs.rename(path.join(api.dir, 'graphs', graph), path.join(api.dir, 'graphs-removing', graph));
    expect(await api.container.graphRepository.exists(graph)).toBe(false);
    expect((await restore(graph)).status).toBe(404);
    expect(await api.container.graphService.finishRemovals()).toEqual([graph]);
    expect(await leftOf(graph)).toEqual([]);
    expect(await fs.readFile(path.join(api.dir, 'graphs', 'index.json'), 'utf-8')).not.toContain(graph);
  });

  it('says so, and is finished later, when some of the files would not go', async () => {
    const graph = await graphOf(3);
    await remove(graph);
    vi.spyOn(api.container.jobService, 'removeExportsOf').mockRejectedValueOnce(new Error('EBUSY'));
    const answer = await purge(graph);
    expect(answer.status).toBe(200);
    expect(answer.body.message).toMatch(/when it next starts/);
    expect(answer.body.data).toEqual({ complete: false });
    expect(await deleted()).not.toContain(graph);
    expect(await api.container.graphService.finishRemovals()).toEqual([graph]);
    expect(await leftOf(graph)).toEqual([]);
  });

  it('is finished when it is asked for again, by one call of two at once', async () => {
    const graph = await graphOf(3);
    await remove(graph);
    vi.spyOn(api.container.jobService, 'removeExportsOf').mockRejectedValueOnce(new Error('EBUSY'));
    const answers = await Promise.all([purge(graph), purge(graph)]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 404]);
    expect((await leftOf(graph)).length).toBeGreaterThan(0);
    const again = await purge(graph);
    expect(again.body.data).toEqual({ complete: true });
    expect(await leftOf(graph)).toEqual([]);
    expect((await purge(graph)).status).toBe(404);
  });
});

describe('what goes with it', () => {
  it('its backups, the copies a repair set aside and its exports go, and those of a graph with a longer id stay', async () => {
    const graph = await graphOf(3);
    const other = `${graph}_2`;
    const time = '2026-01-02T03-04-05-678Z';
    const names = (id: string) => [`backups/${id}_backup_${time}.json`, `backups/${id}_before-repair_${time}.json`];
    for (const name of [
      ...names(graph),
      ...names(other),
      `exports/export_${graph}_1.json`,
      `exports/export_${other}_1.json`,
    ]) {
      await fs.mkdir(path.dirname(path.join(api.dir, name)), { recursive: true });
      await fs.writeFile(path.join(api.dir, name), '{}');
    }
    const job = await api.send('post', '/api/export/jobs', graph, { graphId: graph, scope: 'full' });
    expect(job.status, job.text).toBe(202);
    const jobId = job.body.data?.jobId ?? job.body.data?.id;
    // The server takes jobs up; here only this one is waiting.
    api.container.jobService.start();
    await vi.waitFor(async () => expect((await api.container.jobService.getJob(jobId))?.status).toBe('completed'), {
      timeout: 10_000,
    });
    await remove(graph);
    expect((await purge(graph)).status).toBe(200);
    expect(await api.container.jobService.getJob(jobId)).toBeNull();
    expect((await leftOf(graph)).sort()).toEqual([...names(other), `exports/export_${other}_1.json`].sort());
  });

  it('is asked for by the name as it can be typed: a run of spaces is one', async () => {
    const graph = await graphOf(1, 'Two  worlds   apart');
    await remove(graph);
    expect((await purge(graph, 'Two worlds')).status).toBe(400);
    expect((await purge(graph, ' Two worlds apart ')).status).toBe(200);
  });
});

it('a restored graph takes writes again once its repair succeeds, though an earlier one had failed', async () => {
  const graph = await graphOf(2);
  const refusal = new GraphRepairFailedError(graph);
  await api.container.graphContextStore.refuseWrites(graph, refusal);
  refuseVersionWrites(api.dir, graph, refusal);
  expect((await api.send('post', '/api/events', graph, event('refused'))).status).toBeGreaterThanOrEqual(500);
  await remove(graph);
  expect((await restore(graph)).status).toBe(200);
  await addEvent(graph, 'taken');
});
