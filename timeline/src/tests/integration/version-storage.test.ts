/**
 * What reads and writes a graph's version files, on a graph large enough for
 * its trees to be stored as differences: branch, merge, rollback, restore of a
 * deleted event, copy, export of a version, import, collection, deletion, and
 * the size on disk (issue 171).
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { apiRouter } from '@/api/routes';
import { errorHandler, injectContainer } from '@/api/middleware';
import { DirectEngine } from '@/cli/engine/DirectEngine';
import { adjustmentNotice } from '@/cli/export/GraphExporter';
import { ImportService } from '@/services/ImportService';
import type { ExportAdjustments } from '@/services/exportable';
import type { GraphStorage } from '@/models/Graph';

type Body = Record<string, unknown>;

describe('version files stored as differences', () => {
  let app: Express;
  let container: Container;
  let dir: string;
  let graph: string;
  const key = `ak_storage_${'x'.repeat(32)}`;
  const SIZE = 80;
  /** Descriptions by event id, as each version holds them. */
  const versions: Array<Record<string, string>> = [];
  const ids: string[] = [];

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'version-storage-api-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.ADMIN_API_KEY = key;
    process.env.LOCAL_DATA_DIR = dir;
    process.env.LOCAL_GRAPH_FILE = 'version-storage.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    app = express();
    app.use(express.json({ limit: '20mb' }));
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);

    graph = (await container.graphService.createGraph({ name: 'Large enough' } as never)).id;
    const said: Record<string, string> = {};
    for (let i = 0; i < SIZE; i++) {
      const description = `Event ${i}`;
      const { body } = await send('post', '/events', graph, {
        description,
        actor: 'Actor',
        target: 'Target',
        timestamp: `${1800 + i}-01-01T00:00:00.000Z`,
      });
      ids.push(body.data.id as string);
      said[body.data.id as string] = description;
      versions.push({ ...said });
    }
    for (let i = 0; i < 130; i++) {
      const id = ids[(i * 7) % 5];
      await send('put', `/events/${id}`, graph, { description: `Edit ${i}` });
      said[id] = `Edit ${i}`;
      versions.push({ ...said });
    }
    await container.versionRepository.waitForPacking(graph);
  }, 120_000);

  afterAll(async () => {
    await cleanupContainer();
    delete process.env.ADMIN_API_KEY;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function send(method: 'get' | 'post' | 'put' | 'delete', url: string, on: string, body?: Body) {
    const call = request(app)[method](`/api${url}`).set('X-API-Key', key).set('X-Graph-Id', on);
    const response = await (body ? call.send(body) : call);
    if (response.status >= 300) throw new Error(`${method} ${url}: ${response.status} ${response.text}`);
    return response;
  }
  const saidBy = (events: Array<{ id: string; description: string }>) =>
    Object.fromEntries(events.map(({ id, description }) => [id, description]));
  const at = async (on: string, version?: number) =>
    saidBy(
      (await send('get', `/graphs/${on}/data${version === undefined ? '' : `?version=${version}`}`, on)).body.data
        .events
    );
  const filesOf = (on: string, folder: string) => fs.readdir(path.join(dir, 'graphs', on, folder));

  it('keeps differences and a pack, and reads and exports any version', async () => {
    expect((await filesOf(graph, 'objects')).some((file) => file.endsWith('.tree'))).toBe(true);
    expect(await filesOf(graph, 'packs')).not.toHaveLength(0);
    for (const version of [0, 1, 60, SIZE, 100, 101, 150, versions.length - 1]) {
      expect(await at(graph, version)).toEqual(versions[version]);
      const { body } = await send('post', '/export/sync', graph, { graphId: graph, scope: 'full', version });
      const document = (body.data?.data ? body.data : body) as { data: { events: never[] } };
      expect(saidBy(document.data.events)).toEqual(versions[version]);
    }
  });

  it('branches, edits both, merges back, and rolls back', async () => {
    const branch = (await send('post', `/graphs/${graph}/branch`, graph, { name: 'Branch' })).body.data.id as string;
    expect(await at(branch)).toEqual(versions[versions.length - 1]);
    await send('put', `/events/${ids[50]}`, branch, { description: 'Edited in the branch' });
    await send('put', `/events/${ids[51]}`, graph, { description: 'Edited in the original' });
    await send('post', `/graphs/${graph}/merge`, graph, { sourceGraphId: branch, conflictResolution: 'manual' });
    const merged = {
      ...versions[versions.length - 1],
      [ids[50]]: 'Edited in the branch',
      [ids[51]]: 'Edited in the original',
    };
    expect(await at(graph)).toEqual(merged);

    await send('post', `/graphs/${graph}/rollback/90`, graph);
    expect(await at(graph)).toEqual(versions[90]);

    // The original gone, the branch is whole.
    const copy = (await send('post', `/graphs/${graph}/branch`, graph, { name: 'Second' })).body.data.id as string;
    await container.graphRepository.hardDelete(branch);
    await expect(filesOf(branch, 'objects')).rejects.toThrow('ENOENT');
    expect(await at(copy)).toEqual(versions[90]);
    expect(await at(graph, 150)).toEqual(versions[150]);
  });

  it('restores a deleted event as it was', async () => {
    const before = await at(graph);
    await send('delete', `/events/${ids[70]}`, graph);
    expect(await at(graph)).not.toHaveProperty(ids[70]);
    await send('post', `/events/${ids[70]}/restore`, graph);
    expect(await at(graph)).toEqual(before);
  });

  it('collects garbage without losing a version', async () => {
    await send('post', `/graphs/${graph}/gc`, graph);
    for (const version of [0, 79, 101, 170, versions.length - 1])
      expect(await at(graph, version)).toEqual(versions[version]);
  });

  it('makes every lost tree again from the version records: edits, a branch, a merge, rollbacks and a restore', async () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const objects = path.join(dir, 'graphs', graph, 'objects');
    const { versions: refs } = await container.versionRepository.getVersionHistory(graph, 1000);
    expect(new Set(refs.map(({ operation }) => operation))).toContain('merge');
    expect(new Set(refs.map(({ operation }) => operation))).toContain('rollback');
    const before = new Map<number, unknown>();
    for (const { version } of refs) before.set(version, await at(graph, version));
    for (const { treeHash } of refs) {
      await fs.rm(path.join(objects, `${treeHash}.tree`), { force: true });
      await fs.rm(path.join(objects, `${treeHash}.json`), { force: true });
    }
    for (const { version, treeHash } of refs) {
      expect(await at(graph, version)).toEqual(before.get(version));
      const tree = await container.versionRepository.getTree(graph, treeHash);
      expect(crypto.createHash('sha256').update(JSON.stringify(tree)).digest('hex')).toBe(treeHash);
    }
    expect(warnings).toHaveBeenCalled();
    warnings.mockRestore();
  }, 180_000);

  it('names a record it cannot read, and makes no branch without it', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { versions: refs } = await container.versionRepository.getVersionHistory(graph, 1);
    const { events } = await container.versionRepository.getTree(graph, refs[0].treeHash);
    const file = path.join(dir, 'graphs', graph, 'objects', `${events[ids[60]]}.json`);
    const saved = await fs.readFile(file);
    const packs = path.join(dir, 'graphs', graph, 'packs');
    await fs.rename(packs, `${packs}-away`);
    await fs.mkdir(packs);
    await fs.rm(file);

    const { body } = await send('get', `/graphs/${graph}/data?version=${refs[0].version}`, graph);
    expect(body.unreadable).toEqual([{ type: 'event', id: ids[60] }]);
    expect(saidBy(body.data.events)).not.toHaveProperty(ids[60]);

    const graphs = await fs.readdir(path.join(dir, 'graphs'));
    const branch = () =>
      request(app)
        .post(`/api/graphs/${graph}/branch`)
        .set('X-API-Key', key)
        .set('X-Graph-Id', graph)
        .send({ name: 'Short' });
    const refused = await branch();
    expect(refused.status).toBe(500);
    expect(refused.text).toContain(`event ${ids[60]}`);
    expect(await fs.readdir(path.join(dir, 'graphs'))).toEqual(graphs);

    await fs.writeFile(file, saved);
    await fs.rm(packs, { recursive: true });
    await fs.rename(`${packs}-away`, packs);
    expect((await send('get', `/graphs/${graph}/data`, graph)).body).not.toHaveProperty('unreadable');
    expect((await branch()).status).toBeLessThan(300);
    errors.mockRestore();
  });

  /** Run something while a graph has lost the records of some events, packs and all, then put them back. */
  async function losing<T>(on: string, events: string[], run: () => Promise<T>): Promise<T> {
    const { tree } = (await container.versionRepository.getHeadTree(on))!;
    const folder = path.join(dir, 'graphs', on);
    const files = events.map((id) => path.join(folder, 'objects', `${tree.events[id]}.json`));
    const saved = await Promise.all(files.map((file) => fs.readFile(file)));
    await fs.rename(path.join(folder, 'packs'), path.join(folder, 'packs-away'));
    await fs.mkdir(path.join(folder, 'packs'));
    for (const file of files) await fs.rm(file);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      return await run();
    } finally {
      errors.mockRestore();
      for (const [index, file] of files.entries()) await fs.writeFile(file, saved[index]);
      await fs.rm(path.join(folder, 'packs'), { recursive: true });
      await fs.rename(path.join(folder, 'packs-away'), path.join(folder, 'packs'));
    }
  }

  it('names in every export the records it cannot read, and leaves the file of a whole graph as it was', async () => {
    type Document = { metadata: Body & { adjustments?: ExportAdjustments }; data: { events: Array<{ id: string }> } };
    const now = (await container.versionRepository.getLatestVersion(graph))!.version;
    const direct = async (extra: Body = {}) =>
      (await container.exportService.exportGraph({ graphId: graph, scope: 'full', ...extra } as never))
        .export as unknown as Document;
    const file = async () =>
      JSON.parse(
        await fs.readFile(
          await container.exportService.exportToFile({ graphId: graph, scope: 'full' } as never),
          'utf-8'
        )
      ) as Document;
    const textOf = (document: Document) =>
      JSON.stringify({ ...document, metadata: { ...document.metadata, exportedAt: '' } });
    const before = [textOf(await direct()), textOf(await file())];
    expect(before[0]).not.toContain('adjustments');

    const lost = [ids[60], ids[61]];
    await losing(graph, lost, async () => {
      const job = (await send('post', '/export/jobs', graph, { graphId: graph, scope: 'full' })).body.data;
      let done = job;
      for (let i = 0; i < 100 && done.status !== 'completed' && done.status !== 'failed'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        done = (await send('get', `/export/jobs/${job.jobId ?? job.id}`, graph)).body.data;
      }
      expect(done.result.summary.adjustments).toEqual({ unreadable: 2 });

      for (const document of [await direct(), await direct({ version: now }), await file()]) {
        expect(document.metadata.adjustments!.counts).toEqual({ unreadable: 2 });
        expect(document.metadata.adjustments!.leftOut).toEqual(
          lost.map((id) => ({
            type: 'event',
            id,
            reasons: [`The event ${id} could not be read: its file is damaged or missing`],
            record: null,
          }))
        );
        expect(document.data.events).toHaveLength(SIZE - 2);
        const { valid, warnings } = await new ImportService({ dataDir: dir }).validateFormat(document);
        expect(valid).toBe(true);
        expect(warnings[0].message).toContain('could not read 2 of the records');
      }

      const engine = new DirectEngine();
      for (const format of ['json', 'markdown'] as const) {
        const { adjustments } = await engine.exportGraph(graph, format);
        expect(adjustments).toEqual({ unreadable: 2 });
        const said = adjustmentNotice(adjustments!, format);
        expect(said).toContain('2 records of the graph could not be read');
        expect(said).not.toContain('nothing');
      }
    });
    expect([textOf(await direct()), textOf(await file())]).toEqual(before);
  });

  it('refuses a merge that cannot read all of either graph, and takes no missing record for a deleted one', async () => {
    const branch = (await send('post', `/graphs/${graph}/branch`, graph, { name: 'To merge' })).body.data.id as string;
    await send('put', `/events/${ids[20]}`, branch, { description: 'Changed in the branch' });
    const head = async () => (await container.versionRepository.getLatestVersion(graph))!.version;
    const before = await head();
    const contents = await at(graph);
    // (A record the two share is read from either: the source must lose one of its own.)
    for (const [damaged, lost] of [
      [branch, ids[20]],
      [graph, ids[62]],
    ]) {
      await losing(damaged, [lost], async () => {
        for (const dryRun of [true, false]) {
          const refused = await request(app)
            .post(`/api/graphs/${graph}/merge`)
            .set('X-API-Key', key)
            .set('X-Graph-Id', graph)
            .send({ sourceGraphId: branch, conflictResolution: 'keep-source', dryRun });
          expect(refused.status).toBe(500);
          expect(refused.text).toContain('The merge was refused');
          expect(refused.text).toContain(lost);
        }
        const diff = await new DirectEngine().diffGraph(graph, branch);
        expect(diff.events).toMatchObject({ added: 0, deleted: 0, modified: damaged === graph ? 1 : 0 });
        const named = [{ type: 'event', id: lost }];
        expect(diff.unreadable).toEqual(
          damaged === graph ? { source: named, target: [] } : { source: [], target: named }
        );
        expect(await head()).toBe(before);
      });
    }
    expect(await at(graph)).toEqual(contents);
    await send('post', `/graphs/${graph}/merge`, graph, { sourceGraphId: branch, conflictResolution: 'keep-source' });
    expect(await at(graph)).toEqual({ ...contents, [ids[20]]: 'Changed in the branch' });
    expect(await new DirectEngine().diffGraph(graph, branch)).not.toHaveProperty('unreadable');
  });

  it('answers a collection, a write and an import with the version that is damaged and what to do', async () => {
    const own = (await send('post', '/graphs', graph, { name: 'Damaged' })).body.data.id as string;
    const event = { actor: 'A', target: 'B', timestamp: '1900-01-01T00:00:00.000Z' };
    for (const description of ['One', 'Two', 'Three']) await send('post', '/events', own, { ...event, description });
    const newest = (await container.versionRepository.getLatestVersion(own))!.version;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refused = async (url: string, body: Body = {}) => {
      const answer = await request(app)
        .post(`/api${url}`)
        .set('X-API-Key', key)
        .set('X-Graph-Id', own)
        .send(body)
        .expect(500);
      expect(answer.body.error.code).toBe('DATA_CORRUPTION');
      return answer.body.error.message as string;
    };
    try {
      for (const version of [newest - 1, newest]) {
        const file = path.join(dir, 'graphs', own, 'versions', `${version}.json`);
        const good = await fs.readFile(file);
        await fs.writeFile(file, '{"torn');
        const said = [await refused(`/graphs/${own}/gc`)];
        if (version === newest) {
          said.push(await refused('/events', { ...event, description: 'Four' }));
          await expect(new ImportService({ dataDir: dir }).graphState(own)).rejects.toThrow(`Version ${newest}`);
        }
        for (const message of said) {
          expect(message).toContain(`put graphs/${own}/versions/${version}.json back from a backup`);
          expect(message.indexOf('back from a backup')).toBeLessThan(message.search(/mov(e|ing) it out/i));
        }
        await fs.writeFile(file, good);
      }
    } finally {
      errors.mockRestore();
    }
    await send('post', `/graphs/${own}/gc`, own);
  });

  it('says what the graph takes on disk, in the API and the CLI', async () => {
    const { data } = (await send('get', `/graphs/${graph}/storage`, graph)).body as { data: GraphStorage };
    const parts = Object.values(data.parts);
    expect(data.files).toBe(parts.reduce((sum, { files }) => sum + files, 0));
    expect(data.bytes).toBe(parts.reduce((sum, { bytes }) => sum + bytes, 0));
    expect(data.parts.objects.files).toBe((await filesOf(graph, 'objects')).length);
    expect(data.parts.packs.files).toBe((await filesOf(graph, 'packs')).length);
    expect(data.parts.live.files).toBeGreaterThan(0);
    expect(data.parts.packs.bytes).toBeGreaterThan(0);

    // A file with two names is on disk once: it is counted as shared, whoever made the link.
    // (One the branch does not share already.)
    const files = (await filesOf(graph, 'objects')).map((name) => path.join(dir, 'graphs', graph, 'objects', name));
    const links = await Promise.all(files.map(async (name) => (await fs.stat(name)).nlink));
    const file = files[links.indexOf(1)];
    await fs.link(file, path.join(dir, 'also-here.json'));
    const { blocks } = await fs.stat(file);
    const engine = new DirectEngine();
    const said = await engine.getGraphStorage(graph);
    expect(said.sharedBytes).toBe(data.sharedBytes + blocks * 512);
    expect(said.bytes).toBe(data.bytes);

    const missing = await request(app).get('/api/graphs/graph_none/storage').set('X-API-Key', key);
    expect(missing.status).toBe(404);
  });
});
