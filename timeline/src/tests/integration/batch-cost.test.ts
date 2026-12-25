/**
 * Issue 40: recording a batch as a version costs what the batch changed, not
 * what the graph holds. The tests count the version objects read and the
 * objects written, so they pin the property and not a duration; the last ones
 * check that a batch recorded this way is still in the head for a rollback,
 * a branch and a merge, and that the graph's metadata still describes the head.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { GraphImporter } from '@/cli/export/GraphImporter';

describe('recording a batch', () => {
  let container: Container;
  let testDataDir: string;
  let graphCount = 0;

  beforeAll(async () => {
    testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'batch-cost-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = testDataDir;
    process.env.LOCAL_GRAPH_FILE = 'batch-cost-graph.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    process.env.LOCAL_MAX_MEMORY_MB = '64';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
  });

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(testDataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  const arc = (id: string) => ({
    id,
    name: id,
    description: id,
    start_time: '1800-01-01T00:00:00.000Z',
    end_time: '1900-01-01T00:00:00.000Z',
    level: 0,
    metadata: {},
  });
  const event = (id: string, actor = 'A', timestamp = '1850-01-01T00:00:00.000Z') => ({
    id,
    description: id,
    actor,
    target: 'B',
    timestamp,
    metadata: {},
  });
  const document = (arcs: unknown[], events: unknown[] = []) => ({
    metadata: {},
    data: { arcs, events, causalRelationships: [] },
  });
  const run = (doc: unknown, graphId: string, strategy: 'skip' | 'overwrite' | 'rename' = 'skip') =>
    new GraphImporter().import(JSON.stringify(doc), container as never, { strategy, graphId });

  async function graphOf(arcs: number, events: number): Promise<string> {
    graphCount += 1;
    const id = (await container.graphService.createGraph({ name: `Batch cost ${graphCount}` })).id;
    await run(
      document(
        Array.from({ length: arcs }, (_, i) => arc(`a${i}`)),
        Array.from({ length: events }, (_, i) => event(`e${i}`))
      ),
      id
    );
    return id;
  }

  // The version store's object reads and writes while `work` runs.
  async function counted<T>(work: () => Promise<T>): Promise<{ reads: number; writes: number }> {
    const versions = (
      container.graphRepository as unknown as {
        versionRepository: Record<string, (...args: unknown[]) => Promise<unknown>>;
      }
    ).versionRepository;
    const counts = { reads: 0, writes: 0 };
    const originals = {
      getObject: versions.getObject,
      getObjects: versions.getObjects,
      storeObject: versions.storeObject,
    };
    // Many at once are as many reads.
    versions.getObjects = function (this: unknown, ...args: unknown[]) {
      counts.reads += new Set(args[1] as Iterable<string>).size;
      return originals.getObjects.apply(this, args);
    };
    versions.getObject = function (this: unknown, ...args: unknown[]) {
      counts.reads++;
      return originals.getObject.apply(this, args);
    };
    versions.storeObject = function (this: unknown, ...args: unknown[]) {
      counts.writes++;
      return originals.storeObject.apply(this, args);
    };
    try {
      await work();
    } finally {
      versions.getObject = originals.getObject;
      versions.getObjects = originals.getObjects;
      versions.storeObject = originals.storeObject;
    }
    return counts;
  }

  it('reads and writes no more objects for a small batch in a large graph than in a small one', async () => {
    const small = await graphOf(5, 10);
    const large = await graphOf(300, 600);
    const batch = (prefix: string) => document(Array.from({ length: 5 }, (_, i) => arc(`${prefix}${i}`)));

    const inSmall = await counted(() => run(batch('s'), small));
    const inLarge = await counted(() => run(batch('l'), large));

    expect(inLarge.writes).toBe(5);
    expect(inLarge).toEqual(inSmall);
    // Five new arcs are in no head, so nothing at all is read for them.
    expect(inLarge.reads).toBeLessThanOrEqual(5);
  });

  it('reads only the entities an overwrite touches', async () => {
    const graphId = await graphOf(300, 600);
    const edited = [arc('a1'), arc('a2')].map((a) => ({ ...a, name: `${a.name} (edited)` }));
    const cost = await counted(() => run(document(edited), graphId, 'overwrite'));
    expect(cost.reads).toBeLessThanOrEqual(2 * edited.length);
    expect(cost.writes).toBe(2);
  });

  // Issue 46: an event edit or delete used to recount the metadata from every event in the head.
  it('reads no more objects to edit an event in a large graph than in a small one', async () => {
    const small = await graphOf(5, 10);
    const large = await graphOf(300, 600);
    const edit = () => document([], [event('e3', 'Edited', '1901-01-01T00:00:00.000Z')]);

    const inSmall = await counted(() => run(edit(), small, 'overwrite'));
    const inLarge = await counted(() => run(edit(), large, 'overwrite'));

    expect(inLarge.reads).toBe(inSmall.reads);
    // The event as it was, for the overwrite and for the metadata, and as it is now.
    expect(inLarge.reads).toBeLessThanOrEqual(4);
    expect((await container.graphRepository.findById(large))!.metadata).toEqual(
      await container.graphRepository.calculateMetadata(large)
    );
  });

  it('reads no more objects to delete an event in a large graph than in a small one', async () => {
    const small = await graphOf(5, 10);
    const large = await graphOf(300, 600);
    const remove = async (graphId: string) => {
      const scoped = await container.graphScopedRepositories(graphId);
      await scoped.eventRepository.delete('e3');
      await container.graphWriteVersioningService.recordDeletion(graphId, 'event', 'e3');
    };

    const inSmall = await counted(() => remove(small));
    const inLarge = await counted(() => remove(large));

    expect(inLarge.reads).toBe(inSmall.reads);
    expect(inLarge.reads).toBeLessThanOrEqual(4);
    expect((await container.graphRepository.findById(large))!.metadata).toEqual(
      await container.graphRepository.calculateMetadata(large)
    );
  });

  it('reads no tree from disk for an add, an edit or a delete: the head stays in memory', async () => {
    const graphId = await graphOf(10, 300);
    const versions = (container.graphRepository as unknown as { versionRepository: Record<string, unknown> })
      .versionRepository;
    const kept = versions.headTrees as Map<string, { hash: string }>;
    const getTree = versions.getTree as (graphId: string, hash: string, options?: unknown) => Promise<unknown>;
    let fromDisk = 0;
    versions.getTree = function (this: unknown, id: string, hash: string, options?: unknown) {
      if (kept.get(id)?.hash !== hash) fromDisk++;
      return getTree.call(this, id, hash, options);
    };
    try {
      await run(document([], [event('warm-up')]), graphId);
      fromDisk = 0;
      await run(document([], [event('added', 'New')]), graphId);
      await run(document([], [event('e5', 'Edited')]), graphId, 'overwrite');
      const scoped = await container.graphScopedRepositories(graphId);
      await scoped.eventRepository.delete('e6');
      await container.graphWriteVersioningService.recordDeletion(graphId, 'event', 'e6');
    } finally {
      versions.getTree = getTree;
    }
    expect(fromDisk).toBe(0);
    expect((await container.graphRepository.findById(graphId))!.metadata).toEqual(
      await container.graphRepository.calculateMetadata(graphId)
    );
  });

  it('keeps the graph metadata as a full recount of the head gives it', async () => {
    const graphId = await graphOf(3, 4);
    await run(
      document(
        [arc('x1')],
        [event('x-early', 'Zed', '1700-01-01T00:00:00.000Z'), event('x-late', 'A', '1990-06-01T00:00:00.000Z')]
      ),
      graphId
    );
    const kept = (await container.graphRepository.findById(graphId))!.metadata;
    const recount = await container.graphRepository.calculateMetadata(graphId);
    expect(kept).toEqual(recount);
    expect(kept).toMatchObject({
      eventCount: 6,
      arcCount: 4,
      temporalRange: { start: '1700-01-01T00:00:00.000Z', end: '1990-06-01T00:00:00.000Z' },
    });
    expect(kept?.actors).toContain('Zed');
  });

  it('recounts the metadata when the one kept does not describe the head', async () => {
    const graphId = await graphOf(2, 2);
    await container.graphRepository.update(graphId, {
      metadata: { eventCount: 99, arcCount: 0, relationshipCount: 0, pressureCount: 0, actors: ['Ghost'] },
    });
    await run(document([arc('y1')], [event('y-e', 'Real')]), graphId);
    const kept = (await container.graphRepository.findById(graphId))!.metadata;
    expect(kept).toEqual(await container.graphRepository.calculateMetadata(graphId));
    expect(kept?.actors).not.toContain('Ghost');
  });

  it('keeps the batch for a rollback, a branch and a merge', async () => {
    const graphId = await graphOf(20, 40);
    await run(document([arc('batch1'), arc('batch2')], [event('batch-e', 'Batcher')]), graphId);
    const batchVersion = (await container.graphRepository.getLatestVersion(graphId))!.version;
    await run(document([arc('later')]), graphId);

    const idsOf = async (id: string) => {
      const { arcRepository, eventRepository } = await container.graphScopedRepositories(id);
      return {
        arcs: (await arcRepository.findAll()).map((a) => a.id),
        events: (await eventRepository.findAll()).map((e) => e.id),
      };
    };

    const branch = await container.graphService.branchGraph(graphId, { name: 'Branch of the batch' });
    const branched = await idsOf(branch.id);
    expect(branched.arcs).toEqual(expect.arrayContaining(['batch1', 'batch2', 'later']));
    expect(branched.events).toContain('batch-e');

    const target = await container.graphService.createGraph({ name: 'Merge target' });
    const merged = await container.graphService.mergeGraph(target.id, {
      sourceGraphId: graphId,
      conflictResolution: 'keep-source',
    });
    expect(merged.success).toBe(true);
    expect((await idsOf(target.id)).arcs).toEqual(expect.arrayContaining(['batch1', 'batch2', 'later']));

    await container.graphService.rollbackGraph(graphId, batchVersion);
    const rolled = await idsOf(graphId);
    expect(rolled.arcs).toEqual(expect.arrayContaining(['batch1', 'batch2']));
    expect(rolled.arcs).not.toContain('later');
    expect(rolled.events).toContain('batch-e');
  });

  describe('links', () => {
    const link = (cause: string, effect: string) => ({
      cause_event_id: cause,
      effect_event_id: effect,
      weight: 0.5,
      confidence: 0.5,
      evidence: 'because',
      relationship_type: 'direct',
    });
    async function graphWithLinks(events: number): Promise<string> {
      graphCount += 1;
      const id = (await container.graphService.createGraph({ name: `Batch links ${graphCount}` })).id;
      const doc = {
        metadata: {},
        data: {
          arcs: [],
          events: Array.from({ length: events }, (_, i) => event(`e${i}`)),
          causalRelationships: Array.from({ length: events - 1 }, (_, i) => link(`e${i}`, `e${i + 1}`)),
        },
      };
      await run(doc, id);
      return id;
    }
    const batchWithLink = (prefix: string) => ({
      metadata: {},
      data: {
        arcs: [arc(`${prefix}arc`)],
        events: [event(`${prefix}1`), event(`${prefix}2`)],
        causalRelationships: [link(`${prefix}1`, `${prefix}2`)],
      },
    });

    it('reads no more objects for a batch that carries a link in a graph of many links than in a graph of few', async () => {
      const few = await graphWithLinks(4);
      const many = await graphWithLinks(200);
      const inFew = await counted(() => run(batchWithLink('f'), few));
      const inMany = await counted(() => run(batchWithLink('m'), many));
      expect(inMany).toEqual(inFew);
      expect(inMany.reads).toBeLessThanOrEqual(3);
      expect(inMany.writes).toBe(4);
    });

    it('still reads every link when a batch deletes an event, and records the links that went with it', async () => {
      const graphId = await graphWithLinks(6);
      const scoped = await container.graphScopedRepositories(graphId);
      await scoped.eventRepository.delete('e3');
      const before = await container.graphRepository.checkout(graphId);
      expect(Object.keys(before.relationships)).toHaveLength(5);
      const live = (await scoped.causalService.getAllRelationships()).map((l) => l.id);
      // A direct recordBatch with a deleted event and no `deletesLinks`.
      await container.graphWriteVersioningService.recordBatch(graphId, { events: new Map([['e3', null]]) }, [
        { operation: 'delete', type: 'event', id: 'e3' },
      ]);
      const head = await container.graphRepository.checkout(graphId);
      expect(Object.keys(head.events)).not.toContain('e3');
      expect(Object.keys(head.relationships).sort()).toEqual([...live].sort());
      expect(Object.keys(head.relationships)).toHaveLength(3);
    });
  });

  describe('the kept summary of the metadata', () => {
    const summaryPath = (graphId: string) => path.join(testDataDir, 'graphs', graphId, 'metadata-summary.json');
    const metadataOf = async (graphId: string) => (await container.graphRepository.findById(graphId))!.metadata;
    const recount = (graphId: string) => container.graphRepository.calculateMetadata(graphId);
    // The object file the head holds for an event, which a test can take away and put back.
    const objectOf = async (graphId: string, eventId: string) => {
      const versions = (
        container.graphRepository as unknown as {
          versionRepository: { getTree(g: string, h: string): Promise<{ events: Record<string, string> }> };
        }
      ).versionRepository;
      const head = (await container.graphRepository.getLatestVersion(graphId))!;
      const hash = (await versions.getTree(graphId, head.treeHash)).events[eventId];
      return path.join(testDataDir, 'graphs', graphId, 'objects', `${hash}.json`);
    };
    const editEvent = (graphId: string, id: string, actor: string, timestamp = '1950-01-01T00:00:00.000Z') =>
      run(document([], [event(id, actor, timestamp)]), graphId, 'overwrite');
    // An edit recorded as a version directly: a batch refuses to overlay an event whose object is lost.
    const replaceEvent = (graphId: string, id: string, actor: string, timestamp = '1950-01-01T00:00:00.000Z') =>
      container.graphRepository.commitChanges(
        graphId,
        { added: [], modified: [{ type: 'event', id, data: event(id, actor, timestamp) }], deleted: [] },
        'update'
      );
    const deleteEvent = async (graphId: string, id: string) => {
      const scoped = await container.graphScopedRepositories(graphId);
      await scoped.eventRepository.delete(id);
      await container.graphWriteVersioningService.recordDeletion(graphId, 'event', id);
    };

    it('is advanced from an earlier head it describes, to the head as it now is', async () => {
      const graphId = await graphOf(0, 30);
      const earlier = await fs.readFile(summaryPath(graphId), 'utf-8');
      await editEvent(graphId, 'e1', 'Bea', '1600-01-01T00:00:00.000Z');
      await deleteEvent(graphId, 'e2');
      // As if the last two refreshes had been lost: the summary is two heads behind.
      await fs.writeFile(summaryPath(graphId), earlier);
      await editEvent(graphId, 'e3', 'Cal');
      expect(await metadataOf(graphId)).toEqual(await recount(graphId));
      expect((await metadataOf(graphId))?.actors).toEqual(['A', 'Bea', 'Cal']);
    });

    it('is recounted, not believed, when it is not a summary of its tree', async () => {
      const graphId = await graphOf(0, 30);
      const good = JSON.parse(await fs.readFile(summaryPath(graphId), 'utf-8')) as Record<string, unknown>;
      const bad: Array<[string, string]> = [
        ['truncated', JSON.stringify(good).slice(0, 40)],
        ['another format', JSON.stringify({ ...good, v: 0 })],
        ['more events than its tree', JSON.stringify({ ...good, events: 500 })],
        ['more actors than events', JSON.stringify({ ...good, actors: { A: 30, Ghost: 1 } })],
        ['a moment that is not one', JSON.stringify({ ...good, moments: { '1e3': 1 } })],
        ['a moment past the axis', JSON.stringify({ ...good, moments: { '99999999999999999999999999': 1 } })],
        ['a label that is not a hash', JSON.stringify({ ...good, headTree: '../../index' })],
        ['no list of unread events', JSON.stringify({ ...good, unread: undefined })],
        ['an unread object that is not a hash', JSON.stringify({ ...good, unread: { e1: '../e1' } })],
        ['an unread event that also gave an actor', JSON.stringify({ ...good, unread: { e1: '0'.repeat(64) } })],
      ];
      for (const [i, [label, text]] of bad.entries()) {
        await fs.writeFile(summaryPath(graphId), text);
        await editEvent(graphId, `e${i}`, `Edited ${i}`);
        expect(await metadataOf(graphId), label).toEqual(await recount(graphId));
      }
    });

    it('describes the newest head after edits that finish out of order', async () => {
      const graphId = await graphOf(0, 60);
      await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          editEvent(graphId, `e${i}`, `Racer ${i}`, `${1500 + i}-01-01T00:00:00.000Z`)
        )
      );
      const kept = await metadataOf(graphId);
      expect(kept?.headTree).toBe((await container.graphRepository.getLatestVersion(graphId))!.treeHash);
      expect(kept).toEqual(await recount(graphId));
    });

    it('is recounted when a commit changes more events than a recount would read', async () => {
      const graphId = await graphOf(0, 10);
      await run(
        document(
          [],
          Array.from({ length: 10 }, (_, i) => event(`e${i}`, `New ${i}`, '1777-07-07T00:00:00.000Z'))
        ),
        graphId,
        'overwrite'
      );
      const kept = await metadataOf(graphId);
      expect(kept).toEqual(await recount(graphId));
      expect(kept?.actors).toHaveLength(10);
    });

    it('is recounted when an event it would take out cannot be read', async () => {
      const graphId = await graphOf(0, 30);
      await fs.rm(await objectOf(graphId, 'e4'));
      // A delete needs only the tree entry; the metadata would need the object to take its part out.
      await deleteEvent(graphId, 'e4');
      expect(await metadataOf(graphId)).toEqual(await recount(graphId));
    });

    it('notes an event a recount could not read as unread, and reads it at the next commit, so it cannot lose one for good', async () => {
      const graphId = await graphOf(0, 30);
      await editEvent(graphId, 'e0', 'Only');
      // A recount runs while Only's event cannot be read for a moment.
      const object = await objectOf(graphId, 'e0');
      await fs.rename(object, `${object}.away`);
      await fs.rm(summaryPath(graphId));
      await editEvent(graphId, 'e5', 'Other');
      await fs.rename(`${object}.away`, object);
      // Later commits must not start from a summary that left Only out.
      await editEvent(graphId, 'e6', 'Third');
      await deleteEvent(graphId, 'e7');
      const kept = await metadataOf(graphId);
      expect(kept).toEqual(await recount(graphId));
      expect(kept?.actors).toContain('Only');
    });
    // Issue 46, its known low: an event object lost for good cost every later commit a recount.
    it('notes an event lost for good as unread, so later commits still read only what they change', async () => {
      const prepare = async (events: number) => {
        const graphId = await graphOf(0, events);
        await fs.rm(await objectOf(graphId, 'e1'));
        // A recount while it is lost (here, the summary is gone).
        await fs.rm(summaryPath(graphId));
        await editEvent(graphId, 'e2', 'Start');
        return graphId;
      };
      const small = await prepare(10);
      const large = await prepare(600);
      for (const [i, id] of ['e3', 'e4', 'e5'].entries()) {
        const inSmall = await counted(() => editEvent(small, id, `Edit ${i}`));
        const inLarge = await counted(() => editEvent(large, id, `Edit ${i}`));
        expect(inLarge.reads, `edit ${i}`).toBe(inSmall.reads);
        // The edit's two reads, the event as it was and is, and the lost one tried again.
        expect(inLarge.reads, `edit ${i}`).toBeLessThanOrEqual(5);
        expect(await metadataOf(large), `edit ${i}`).toEqual(await recount(large));
      }
      const summary = JSON.parse(await fs.readFile(summaryPath(large), 'utf-8')) as { unread: Record<string, string> };
      expect(Object.keys(summary.unread)).toEqual(['e1']);
    });

    // Whether the refresh that could not read it advanced the summary or recounted it.
    for (const recounted of [false, true]) {
      it(`reads an event that could not be read for a moment again at the next commit (${recounted ? 'after a recount' : 'advanced'})`, async () => {
        const graphId = await graphOf(0, 600);
        const versions = (
          container.graphRepository as unknown as {
            versionRepository: Record<string, (...args: unknown[]) => Promise<unknown>>;
          }
        ).versionRepository;
        const { getObject, getObjects } = versions;
        let failing = true;
        // The store answers null for an object it cannot read, as it does for a missing file.
        versions.getObject = async function (this: unknown, ...args: unknown[]) {
          const object = (await getObject.apply(this, args)) as { data?: { actor?: unknown } } | null;
          return failing && object?.data?.actor === 'Brief' ? null : object;
        };
        // Read with others, it is left out.
        versions.getObjects = async function (this: unknown, ...args: unknown[]) {
          const objects = (await getObjects.apply(this, args)) as Map<string, { data?: { actor?: unknown } }>;
          for (const [hash, object] of objects) if (failing && object.data?.actor === 'Brief') objects.delete(hash);
          return objects;
        };
        try {
          if (recounted) await fs.rm(summaryPath(graphId));
          await editEvent(graphId, 'e0', 'Brief', '1500-01-01T00:00:00.000Z');
          expect((await metadataOf(graphId))?.actors).not.toContain('Brief');
          failing = false;
          const cost = await counted(() => editEvent(graphId, 'e7', 'Next'));
          // The edit's reads and Brief's: not a recount.
          expect(cost.reads).toBeLessThanOrEqual(5);
        } finally {
          versions.getObject = getObject;
          versions.getObjects = getObjects;
        }
        const kept = await metadataOf(graphId);
        expect(kept).toEqual(await recount(graphId));
        expect(kept?.actors).toContain('Brief');
        expect(kept?.temporalRange?.start).toBe('1500-01-01T00:00:00.000Z');
      });
    }

    it('takes an unread event out, or reads it as edited, without a recount', async () => {
      const graphId = await graphOf(0, 600);
      await fs.rm(await objectOf(graphId, 'e1'));
      await fs.rm(await objectOf(graphId, 'e2'));
      await fs.rm(summaryPath(graphId));
      await editEvent(graphId, 'e3', 'Start');

      const edit = await counted(() => replaceEvent(graphId, 'e1', 'Back', '1400-01-01T00:00:00.000Z'));
      // The event as it is now, and e2 tried again: e1 as it was is not read.
      expect(edit.reads).toBe(2);
      expect(await metadataOf(graphId)).toEqual(await recount(graphId));
      expect((await metadataOf(graphId))?.actors).toContain('Back');

      const removal = await counted(() => deleteEvent(graphId, 'e2'));
      expect(removal.reads).toBeLessThanOrEqual(5);
      expect(await metadataOf(graphId)).toEqual(await recount(graphId));
      const summary = JSON.parse(await fs.readFile(summaryPath(graphId), 'utf-8')) as {
        unread: Record<string, string>;
      };
      expect(summary.unread).toEqual({});
    });

    it('is recounted when what it lists as unread is not what its tree names', async () => {
      const graphId = await graphOf(0, 30);
      await editEvent(graphId, 'e1', 'Bea');
      const good = JSON.parse(await fs.readFile(summaryPath(graphId), 'utf-8')) as { moments: Record<string, number> };
      // Counts that add up, but e1 is listed as unread with an object its tree does not name.
      const moments = Object.fromEntries(Object.entries(good.moments).filter(([, n]) => n !== 1));
      await fs.writeFile(
        summaryPath(graphId),
        JSON.stringify({ ...good, actors: { A: 29 }, moments, unread: { e1: '0'.repeat(64) } })
      );
      await editEvent(graphId, 'e5', 'Other');
      const kept = await metadataOf(graphId);
      expect(kept).toEqual(await recount(graphId));
      expect(kept?.actors).toContain('Bea');

      // An unread event its tree does not name at all.
      const now = JSON.parse(await fs.readFile(summaryPath(graphId), 'utf-8')) as {
        actors: Record<string, number>;
        moments: Record<string, number>;
      };
      const [busiest] = Object.entries(now.moments).sort(([, a], [, b]) => b - a);
      const ghostly = {
        actors: { ...now.actors, A: now.actors.A - 1 },
        moments: { ...now.moments, [busiest[0]]: busiest[1] - 1 },
        unread: { ghost: '0'.repeat(64) },
      };
      await fs.writeFile(summaryPath(graphId), JSON.stringify({ ...now, ...ghostly }));
      await editEvent(graphId, 'e6', 'Later');
      expect(await metadataOf(graphId)).toEqual(await recount(graphId));
      expect(JSON.parse(await fs.readFile(summaryPath(graphId), 'utf-8')).unread).toEqual({});
    });

    it('recounts a summary kept before unread events were listed', async () => {
      const graphId = await graphOf(0, 30);
      const { unread: _unread, ...rest } = JSON.parse(await fs.readFile(summaryPath(graphId), 'utf-8')) as Record<
        string,
        unknown
      >;
      await fs.writeFile(summaryPath(graphId), JSON.stringify({ ...rest, v: 1 }));
      const cost = await counted(() => editEvent(graphId, 'e3', 'Later'));
      // A recount reads every event.
      expect(cost.reads).toBeGreaterThanOrEqual(30);
      expect(await metadataOf(graphId)).toEqual(await recount(graphId));
      expect(JSON.parse(await fs.readFile(summaryPath(graphId), 'utf-8'))).toMatchObject({ v: 2, unread: {} });
    });

    it('is advanced through edits, deletes and adds of a graph with lost events, and still equals a recount', async () => {
      let seed = 777;
      const random = (n: number): number => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
      };
      const actors = ['Ada', 'Bo', 'Cy'];
      const times = ['1700-01-01T00:00:00.000Z', '1850-06-01T00:00:00.000Z', '-100000-01-01T00:00:00.000Z'];
      const graphId = await graphOf(0, 0);
      await run(
        document(
          [],
          Array.from({ length: 30 }, (_, i) => event(`p${i}`, actors[i % 3], times[i % 3]))
        ),
        graphId
      );
      for (const id of ['p3', 'p7', 'p11']) await fs.rm(await objectOf(graphId, id));
      await fs.rm(summaryPath(graphId));
      await run(document([], [event('start', 'Ada')]), graphId);
      let next = 0;
      for (let step = 0; step < 40; step++) {
        const scoped = await container.graphScopedRepositories(graphId);
        const ids = (await scoped.eventRepository.findAll()).map((e) => e.id);
        const roll = random(3);
        const cost = await counted(async () => {
          if (roll === 0 || ids.length < 20) {
            await run(document([], [event(`q${next++}`, actors[random(3)], times[random(3)])]), graphId);
          } else if (roll === 1) {
            await replaceEvent(graphId, ids[random(ids.length)], actors[random(3)], times[random(3)]);
          } else {
            await deleteEvent(graphId, ids[random(ids.length)]);
          }
        });
        // Two reads for the changed event, and one per lost event still unread.
        expect(cost.reads, `reads at step ${step} (roll ${roll})`).toBeLessThanOrEqual(5);
        expect(await metadataOf(graphId), `after step ${step} (roll ${roll})`).toEqual(await recount(graphId));
      }
    }, 120000);
  });

  describe('the graph metadata', () => {
    it('is recounted, not extended, when it describes another head though its counts match', async () => {
      const graphId = await graphOf(1, 2);
      // Counts that add up, but computed from some other head: an actor that is not there.
      const kept = (await container.graphRepository.findById(graphId))!.metadata!;
      await container.graphRepository.update(graphId, {
        metadata: { ...kept, actors: ['Ghost'], headTree: 'not-the-head' },
      });
      await run(document([], [event('later', 'Real')]), graphId);
      const after = (await container.graphRepository.findById(graphId))!.metadata!;
      expect(after.actors).toEqual(['A', 'Real']);
      expect(after).toEqual(await container.graphRepository.calculateMetadata(graphId));
    });

    it('lists the actors in the same order whichever way it was reached', async () => {
      const graphId = await graphOf(0, 0);
      await run(document([], [event('z1', 'Zed')]), graphId);
      await run(document([], [event('a1', 'Abe')]), graphId);
      const kept = (await container.graphRepository.findById(graphId))!.metadata!;
      expect(kept.actors).toEqual(['Abe', 'Zed']);
      expect(kept).toEqual(await container.graphRepository.calculateMetadata(graphId));
    });

    it('is advanced, not recounted, through edits, deletes and adds, and still equals a recount', async () => {
      let seed = 4242;
      const random = (n: number): number => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
      };
      // Few actors and moments, so deletes often take an actor's last event or the earliest or latest one.
      const actors = ['Ada', 'Bo', 'Cy', '__proto__'];
      const times = [
        '1700-01-01T00:00:00.000Z',
        '1850-06-01T00:00:00.000Z',
        '1999-12-31T00:00:00.000Z',
        '-100000-01-01T00:00:00.000Z',
        '+100000-01-01T00:00:00.000Z',
      ];
      const graphId = await graphOf(0, 0);
      await run(
        document(
          [],
          Array.from({ length: 30 }, (_, i) => event(`p${i}`, actors[i % 4], times[i % 5]))
        ),
        graphId
      );
      let next = 0;
      for (let step = 0; step < 60; step++) {
        const scoped = await container.graphScopedRepositories(graphId);
        const ids = (await scoped.eventRepository.findAll()).map((e) => e.id);
        const roll = random(3);
        const cost = await counted(async () => {
          if (roll === 0 || ids.length < 20) {
            await run(document([], [event(`q${next++}`, actors[random(4)], times[random(5)])]), graphId);
          } else if (roll === 1) {
            await run(
              document([], [event(ids[random(ids.length)], actors[random(4)], times[random(5)])]),
              graphId,
              'overwrite'
            );
          } else {
            const id = ids[random(ids.length)];
            await scoped.eventRepository.delete(id);
            await container.graphWriteVersioningService.recordDeletion(graphId, 'event', id);
          }
        });
        // A recount would read every event (20 or more).
        expect(cost.reads, `reads at step ${step} (roll ${roll})`).toBeLessThanOrEqual(4);
        const kept = (await container.graphRepository.findById(graphId))!.metadata;
        expect(kept, `after step ${step} (roll ${roll})`).toEqual(
          await container.graphRepository.calculateMetadata(graphId)
        );
      }
    }, 120000);

    it('equals a full recount after any mix of batches, deletes, rollbacks, branches and merges', async () => {
      let seed = 12345;
      const random = (n: number): number => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed % n;
      };
      const actors = ['Ada', 'Bo', 'Cy', 'Di'];
      const times = [
        '1700-01-01T00:00:00.000Z',
        '1850-06-01T00:00:00.000Z',
        '1999-12-31T00:00:00.000Z',
        '0044-03-15T00:00:00.000Z',
        '-100000-01-01T00:00:00.000Z',
        '+100000-01-01T00:00:00.000Z',
      ];
      const graphId = await graphOf(2, 3);
      let next = 0;
      for (let step = 0; step < 40; step++) {
        const scoped = await container.graphScopedRepositories(graphId);
        const events = (await scoped.eventRepository.findAll()).map((e) => e.id);
        const roll = random(10);
        if (roll < 4) {
          const doc = document(
            [arc(`fa${next}`)],
            [event(`fe${next}`, actors[random(4)], times[random(times.length)])]
          );
          next++;
          await run(doc, graphId);
        } else if (roll < 6 && events.length > 0) {
          const id = events[random(events.length)];
          await run(document([], [event(id, actors[random(4)], times[random(times.length)])]), graphId, 'overwrite');
        } else if (roll < 8 && events.length > 0) {
          const id = events[random(events.length)];
          await scoped.eventRepository.delete(id);
          await container.graphWriteVersioningService.recordDeletion(graphId, 'event', id);
        } else if (roll === 8) {
          const history = await container.graphRepository.getVersionHistory(graphId);
          const target = history.versions[random(history.versions.length)].version;
          await container.graphService.rollbackGraph(graphId, target);
        } else {
          const side = await container.graphService.branchGraph(graphId, { name: `fuzz ${step}` });
          await run(document([], [event(`side${step}`, actors[random(4)], times[random(times.length)])]), side.id);
          await container.graphService.mergeGraph(graphId, {
            sourceGraphId: side.id,
            conflictResolution: 'keep-source',
          });
        }
        const kept = (await container.graphRepository.findById(graphId))!.metadata;
        expect(kept, `after step ${step} (roll ${roll})`).toEqual(
          await container.graphRepository.calculateMetadata(graphId)
        );
      }
    }, 120000);
  });

  describe('reconciling pairs', () => {
    const link = (cause: string, effect: string) => ({
      cause_event_id: cause,
      effect_event_id: effect,
      weight: 0.5,
      confidence: 0.5,
      evidence: 'because',
      relationship_type: 'direct',
    });
    async function graphWithOneLink(): Promise<string> {
      graphCount += 1;
      const id = (await container.graphService.createGraph({ name: `Reconcile ${graphCount}` })).id;
      await run(
        { metadata: {}, data: { arcs: [], events: [event('p'), event('q')], causalRelationships: [link('p', 'q')] } },
        id
      );
      return id;
    }

    it('drops the head links of a pair the store holds none for, when asked to (the link-id migration)', async () => {
      const graphId = await graphWithOneLink();
      const step = { cause_event_id: 'p', effect_event_id: 'q', live: [] };
      // A batch that only writes does not reconcile its pairs...
      await container.graphWriteVersioningService.recordBatch(graphId, { links: [step] }, []);
      expect(Object.keys((await container.graphRepository.checkout(graphId)).relationships)).toHaveLength(1);
      // ...one that asks to does.
      await container.graphWriteVersioningService.recordBatch(graphId, { links: [step] }, [], { reconcilePairs: true });
      expect(Object.keys((await container.graphRepository.checkout(graphId)).relationships)).toHaveLength(0);
    });

    it('drops the link an overwrite import replaced', async () => {
      const graphId = await graphWithOneLink();
      const [old] = Object.keys((await container.graphRepository.checkout(graphId)).relationships);
      await run(
        {
          metadata: {},
          data: { arcs: [], events: [], causalRelationships: [{ ...link('p', 'q'), evidence: 'replaced' }] },
        },
        graphId,
        'overwrite'
      );
      const head = await container.graphRepository.checkout(graphId);
      // A fragment's link without an id is the graph's link between its two
      // events: the replacement takes its id, and nothing of the old one is left.
      expect(Object.keys(head.relationships)).toEqual([old]);
      expect(Object.values(head.relationships)[0].evidence).toBe('replaced');
    });
  });

  describe('the kept trees', () => {
    it('keeps the tree a read used last: a hit counts as recent', async () => {
      const versions = (
        container.graphRepository as unknown as { versionRepository: { keepsTree(id: string): boolean } }
      ).versionRepository;
      const ids: string[] = [];
      for (let i = 0; i < 8; i++) ids.push(await graphOf(1, 1));
      expect(versions.keepsTree(ids[0])).toBe(true);
      await container.graphRepository.getHeadIds(ids[0], 'event'); // a hit on the oldest
      await graphOf(1, 1); // the ninth evicts the least recently used
      expect(versions.keepsTree(ids[0])).toBe(true);
      expect(versions.keepsTree(ids[1])).toBe(false);
    });

    it('are bounded, and a soft-deleted graph is let go', async () => {
      const versions = (container.graphRepository as unknown as { versionRepository: { keptTreeCount(): number } })
        .versionRepository;
      const ids: string[] = [];
      for (let i = 0; i < 12; i++) ids.push(await graphOf(1, 1));
      expect(versions.keptTreeCount()).toBeLessThanOrEqual(8);
      const last = ids[ids.length - 1];
      expect(versions.keptTreeCount()).toBeGreaterThan(0);
      const before = versions.keptTreeCount();
      await container.graphRepository.delete(last);
      expect(versions.keptTreeCount()).toBe(before - 1);
    });
  });
});
