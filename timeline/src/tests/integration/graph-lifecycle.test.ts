/**
 * @vitest-environment node
 */

/**
 * Deleting, restoring and permanently deleting a graph (#167), and branching
 * from an earlier version (#184), through the API and the remote CLI engine.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { apiRouter } from '@/api/routes';
import { errorHandler, injectContainer } from '@/api/middleware';
import { OPERATIONS } from '@/api/openapi/operations';
import { RemoteEngine } from '@/cli/engine/RemoteEngine';
import { ExitCode } from '@/cli/utils/exitCodes';

type Body = Record<string, unknown>;

describe('the life of a graph', () => {
  let app: Express;
  let server: Server;
  let container: Container;
  let dir: string;
  // The app's own key: `admin`, and no limit on how often it asks.
  const key = `ak_life_${'x'.repeat(32)}`;
  let count = 0;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'graph-lifecycle-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.ADMIN_API_KEY = key;
    process.env.LOCAL_DATA_DIR = dir;
    process.env.LOCAL_GRAPH_FILE = 'graph-lifecycle.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    app = express();
    app.use(express.json({ limit: '20mb' }));
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
    server = app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await cleanupContainer();
    delete process.env.ADMIN_API_KEY;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  type Method = 'get' | 'post' | 'put' | 'delete';
  async function send(method: Method, url: string, body?: Body, options: { graph?: string; as?: string } = {}) {
    const { [method]: open } = request(app);
    let call = open(`/api${url}`).set('X-API-Key', options.as ?? key);
    if (options.graph) call = call.set('X-Graph-Id', options.graph);
    return body ? call.send(body) : call;
  }
  async function ok(...args: Parameters<typeof send>) {
    const response = await send(...args);
    if (response.status >= 300) throw new Error(`${args[0]} ${args[1]}: ${response.status} ${response.text}`);
    return response.body;
  }
  const newGraph = async (name = `Graph ${(count += 1)}`): Promise<string> =>
    (await ok('post', '/graphs', { name })).data.id;
  const addEvent = async (graph: string, description: string, year = 1850): Promise<string> =>
    (
      await ok(
        'post',
        '/events',
        { description, actor: 'Actor', target: 'Target', timestamp: `${year}-01-01T00:00:00.000Z` },
        { graph }
      )
    ).data.id;
  const branchOf = async (graph: string, body: Body = {}): Promise<{ id: string; branchPoint: number }> =>
    (await ok('post', `/graphs/${graph}/branch`, { name: `Branch ${(count += 1)}`, ...body })).data;
  const headOf = async (graph: string): Promise<number> => (await ok('get', `/graphs/${graph}`)).data.headVersion;
  const live = async (graph: string): Promise<string[]> =>
    ((await ok('get', '/events?limit=500', undefined, { graph })).data as Array<{ description: string }>)
      .map((event) => event.description)
      .sort();
  const listed = async (query = ''): Promise<string[]> =>
    ((await ok('get', `/graphs?limit=1000${query}`)).data as Array<{ id: string }>).map((graph) => graph.id);

  describe('a deleted graph', () => {
    it('is not found by any graph route but those that restore it or remove it for good', async () => {
      const graph = await newGraph();
      await addEvent(graph, 'an event');
      await ok('delete', `/graphs/${graph}`);
      const bodies: Record<string, Body> = {
        'PUT /api/graphs/:id': { name: 'New name' },
        'PUT /api/graphs/:id/versions/:version/label': { label: 'a name' },
        'POST /api/graphs/:id/branch': { name: 'A branch' },
        'POST /api/graphs/:id/merge': { sourceGraphId: await newGraph(), conflictResolution: 'manual' },
      };
      const routes = Object.keys(OPERATIONS).filter(
        (route) => route.includes('/api/graphs/:id') && !/\/(restore|delete-permanently)$/.test(route)
      );
      expect(routes.length).toBeGreaterThan(10);
      for (const route of routes) {
        const [method, template] = route.split(' ') as [string, string];
        const url = template.replace('/api', '').replace(':id', graph).replace(':version', '1');
        const response = await send(method.toLowerCase() as Method, url, bodies[route]);
        expect(response.status, route).toBe(404);
      }
    });

    it('is not found as a merge source, a copy source, an import target or the graph a request names', async () => {
      const graph = await newGraph();
      await addEvent(graph, 'an event');
      const other = await newGraph();
      const document = await ok('get', '/export', undefined, { graph });
      await ok('delete', `/graphs/${graph}`);
      const merge = { sourceGraphId: graph, conflictResolution: 'manual' };
      expect((await send('post', `/graphs/${other}/merge`, merge)).status).toBe(404);
      expect((await send('post', '/graphs/copy', { sourceGraphId: graph, targetName: 'Copy' })).status).toBe(404);
      expect((await send('get', '/events', undefined, { graph })).status).toBe(404);
      expect((await send('get', '/export', undefined, { graph })).status).toBe(404);
      const into = { data: document, targetGraphId: graph, mode: 'merge', conflictResolution: 'skip' };
      expect((await send('post', '/import', into)).status).toBe(404);
      await expect(container.exportService.exportGraph({ graphId: graph, scope: 'full' } as never)).rejects.toThrow(
        /not found/i
      );
      await expect(container.jobService.createExportJob({ graphId: graph } as never)).rejects.toThrow(/not found/i);
      await expect(container.existingGraphRepositories(graph)).rejects.toThrow('Graph not found');
    });

    it('is listed only when asked for, and not among the branches of its original', async () => {
      const graph = await newGraph();
      const branch = await branchOf(graph);
      await ok('delete', `/graphs/${branch.id}`);
      expect(await listed()).not.toContain(branch.id);
      expect(await listed('&status=active')).not.toContain(branch.id);
      expect(await listed('&status=deleted')).toContain(branch.id);
      expect((await ok('get', `/graphs/${graph}/branches`)).data).toEqual([]);
      expect((await send('get', '/graphs?status=gone')).status).toBe(400);
    });

    it('is not brought back by its status, and the refusal names the route that does', async () => {
      const graph = await newGraph();
      await ok('delete', `/graphs/${graph}`);
      const refused = await send('put', `/graphs/${graph}`, { status: 'active' });
      expect(refused.status).toBe(404);
      expect(refused.body.error.message).toContain('POST /api/graphs/:id/restore');
      expect(await listed('&status=deleted')).toContain(graph);
    });

    it('leaves the graph it was branched from active, or else the one changed last', async () => {
      const original = await newGraph();
      const branch = await branchOf(original);
      const latest = await newGraph();
      await ok('put', `/graphs/${latest}`, { description: 'changed last' });
      const active = async () => (await ok('get', '/graphs/active')).data.id;
      await ok('post', `/graphs/${branch.id}/activate`);
      await ok('delete', `/graphs/${branch.id}`);
      expect(await active()).toBe(original);
      await ok('delete', `/graphs/${original}`);
      expect(await active()).toBe(latest);
    });
  });

  describe('a restore', () => {
    it('brings back the events, versions, status, branches and merges, for a key limited to the graph too', async () => {
      const graph = await newGraph('The Engine Age');
      await addEvent(graph, 'before the branch');
      const branch = await branchOf(graph);
      await addEvent(branch.id, 'on the branch');
      const versions = (await ok('get', `/graphs/${graph}/versions`)).data;
      const limited = await container.authService.createApiKey({
        name: 'One graph',
        permissions: ['read:graphs', 'write:graphs', 'read:events'],
        allowedGraphs: [graph],
      });

      await ok('delete', `/graphs/${graph}`);
      expect((await ok('get', `/graphs/${branch.id}`)).data.deletedParent).toEqual({
        id: graph,
        name: 'The Engine Age',
        restorable: true,
      });
      const restored = await ok('post', `/graphs/${graph}/restore`, undefined, { as: limited.key });
      expect(restored.data).toMatchObject({ id: graph, name: 'The Engine Age', status: 'active' });
      expect(restored.data.deleted).toBeUndefined();

      expect(await live(graph)).toEqual(['before the branch']);
      expect((await send('get', '/events', undefined, { graph, as: limited.key })).status).toBe(200);
      expect((await ok('get', `/graphs/${graph}/versions`)).data).toEqual(versions);
      expect((await ok('get', `/graphs/${graph}/branches`)).data.map((each: Body) => each.id)).toEqual([branch.id]);
      expect((await ok('get', `/graphs/${branch.id}`)).data.deletedParent).toBeUndefined();
      await ok('post', `/graphs/${graph}/merge`, { sourceGraphId: branch.id, conflictResolution: 'manual' });
      expect(await live(graph)).toEqual(['before the branch', 'on the branch']);
    });

    it('gives an archived graph back archived', async () => {
      const graph = await newGraph();
      await ok('put', `/graphs/${graph}`, { status: 'archived' });
      await ok('delete', `/graphs/${graph}`);
      expect((await ok('post', `/graphs/${graph}/restore`)).data.status).toBe('archived');
    });

    it('brings a live store that fell behind its versions up to date, as a start does for the others', async () => {
      const graph = await newGraph();
      const event = await addEvent(graph, 'as saved');
      await ok('delete', `/graphs/${graph}`);
      // A process that stopped between the version and the live store left them apart.
      const { events } = await container.graphRepository.checkout(graph);
      await container.graphRepository.commitChanges(
        graph,
        {
          added: [],
          deleted: [],
          modified: [{ type: 'event', id: event, data: { ...events[event], description: 'as versioned' } }],
        } as never,
        'update',
        'Changed an event'
      );
      await ok('post', `/graphs/${graph}/restore`);
      expect(await live(graph)).toEqual(['as versioned']);
    });

    it('is refused for a graph that is not deleted, or not there', async () => {
      const graph = await newGraph();
      const refused = await send('post', `/graphs/${graph}/restore`);
      expect([refused.status, refused.body.error.code]).toEqual([409, 'GRAPH_NOT_DELETED']);
      expect((await send('post', '/graphs/no-such-graph/restore')).status).toBe(404);
    });
  });

  describe('a permanent deletion', () => {
    it('needs an admin key, a deleted graph and its name, and leaves nothing', async () => {
      const graph = await newGraph('A rejected draft');
      await addEvent(graph, 'an event');
      const branch = await branchOf(graph);
      const url = `/graphs/${graph}/delete-permanently`;
      const writer = await container.authService.createApiKey({
        name: 'Writer',
        permissions: ['read:graphs', 'write:graphs'],
      });

      const early = await send('post', url, { name: 'A rejected draft' });
      expect([early.status, early.body.error.code]).toEqual([409, 'GRAPH_NOT_DELETED']);
      await ok('delete', `/graphs/${graph}`);
      expect((await send('post', url, { name: 'A rejected draft' }, { as: writer.key })).status).toBe(403);
      expect((await send('post', url)).status).toBe(400);
      expect((await send('post', url, { name: 'a rejected draft' })).status).toBe(400);
      expect(await listed('&status=deleted')).toContain(graph);

      await ok('post', url, { name: 'A rejected draft' });
      expect(await listed('&status=deleted')).not.toContain(graph);
      expect((await send('post', `/graphs/${graph}/restore`)).status).toBe(404);
      const files = await fs.readdir(dir, { recursive: true });
      expect(files.map(String).filter((file) => file.includes(graph))).toEqual([]);
      expect((await ok('get', `/graphs/${branch.id}`)).data.deletedParent).toEqual({ id: graph, restorable: false });
      expect(await live(branch.id)).toEqual(['an event']);
    });
  });

  it('does not tell a key limited to a branch the name of its deleted original', async () => {
    const graph = await newGraph('A secret');
    const branch = await branchOf(graph);
    await ok('delete', `/graphs/${graph}`);
    const limited = await container.authService.createApiKey({
      name: 'Branch only',
      permissions: ['read:graphs'],
      allowedGraphs: [branch.id],
    });
    const { data } = await ok('get', `/graphs/${branch.id}`, undefined, { as: limited.key });
    expect(data.deletedParent).toEqual({ id: graph, restorable: true });
  });

  describe('a branch from an earlier version', () => {
    /** A graph whose first event was changed, and a second added, after `version`. */
    async function grown() {
      const graph = await newGraph();
      const first = await addEvent(graph, 'first', 1840);
      await addEvent(graph, 'second', 1841);
      const version = await headOf(graph);
      await ok('put', `/events/${first}`, { description: 'first, corrected' }, { graph });
      await addEvent(graph, 'third', 1842);
      return { graph, first, version };
    }

    it('holds that version, and records it as its branch point', async () => {
      const { graph, version } = await grown();
      const branch = await branchOf(graph, { version });
      expect(branch.branchPoint).toBe(version);
      expect(await live(branch.id)).toEqual(['first', 'second']);
      expect(await live(graph)).toEqual(['first, corrected', 'second', 'third']);
      expect((await branchOf(graph)).branchPoint).toBe(await headOf(graph));
    });

    it('merges from that version, both ways: what came after it is not a deletion or a conflict', async () => {
      const { graph, version } = await grown();
      const branch = await branchOf(graph, { version });
      const second = (await ok('get', '/events?q=second', undefined, { graph: branch.id })).data[0].id;
      await ok('put', `/events/${second}`, { description: 'second, rewritten' }, { graph: branch.id });
      await addEvent(branch.id, 'only on the branch', 1850);
      const forward = await branchOf(graph);

      const back = await ok('post', `/graphs/${graph}/merge`, {
        sourceGraphId: branch.id,
        conflictResolution: 'manual',
      });
      expect(back.conflicts).toEqual([]);
      expect(await live(graph)).toEqual(['first, corrected', 'only on the branch', 'second, rewritten', 'third']);

      // The other way, from a graph that holds only what came after the version.
      const taken = await ok('post', `/graphs/${branch.id}/merge`, {
        sourceGraphId: forward.id,
        conflictResolution: 'manual',
      });
      expect(taken.conflicts).toEqual([]);
      expect(await live(branch.id)).toEqual(['first, corrected', 'only on the branch', 'second, rewritten', 'third']);
    });

    it('starts from a version that holds nothing, and merges back what it added', async () => {
      const graph = await newGraph();
      const gone = await addEvent(graph, 'deleted since');
      await ok('delete', `/events/${gone}`, undefined, { graph });
      const version = await headOf(graph);
      await addEvent(graph, 'kept');
      const empty = await branchOf(graph, { version });
      expect(await live(empty.id)).toEqual([]);
      await addEvent(empty.id, 'added');
      await ok('post', `/graphs/${graph}/merge`, { sourceGraphId: empty.id, conflictResolution: 'manual' });
      expect(await live(graph)).toEqual(['added', 'kept']);
    });

    it('names the record files its original has rather than writing them again, and keeps them when that one goes', async () => {
      const { graph, first, version } = await grown();
      const branch = await branchOf(graph, { version });
      const hash = (await container.graphRepository.getTreeAt(graph, version))!.events[first]!;
      const files = (await fs.readdir(dir, { recursive: true }))
        .map(String)
        .filter((file) => file.endsWith(`${hash}.json`));
      expect(files).toHaveLength(2);
      const [a, b] = await Promise.all(files.map((file) => fs.stat(path.join(dir, file))));
      expect(a!.ino).toBe(b!.ino);

      await ok('put', `/events/${first}`, { description: 'changed on the branch' }, { graph: branch.id });
      expect(await live(graph)).toContain('first, corrected');
      const { name } = (await ok('get', `/graphs/${graph}`)).data;
      await ok('delete', `/graphs/${graph}`);
      await ok('post', `/graphs/${graph}/delete-permanently`, { name });
      const start = (await ok('get', `/graphs/${branch.id}/data?version=0`)).data.events as Array<{
        description: string;
      }>;
      expect(start.map((event) => event.description).sort()).toEqual(['first', 'second']);
    });

    it('is refused for a version that does not exist or is not a number, and makes no graph', async () => {
      const { graph } = await grown();
      const before = await listed();
      expect((await send('post', `/graphs/${graph}/branch`, { name: 'B', version: 999 })).status).toBe(404);
      for (const version of ['1', 1.5, -1, null]) {
        const refused = await send('post', `/graphs/${graph}/branch`, { name: 'B', version });
        expect(refused.status, String(version)).toBe(400);
      }
      expect(await listed()).toEqual(before);
    });

    it('is refused when a record of that version cannot be read, rather than leaving it out', async () => {
      const { graph, first, version } = await grown();
      const tree = await container.graphRepository.getTreeAt(graph, version);
      const hash = tree!.events[first];
      const files = (await fs.readdir(dir, { recursive: true })).map(String);
      const object = files.find((file) => file.includes(graph) && file.includes(hash.slice(2)));
      expect(object).toBeDefined();
      await fs.rm(path.join(dir, object!));
      container.versionRepository.forgetGraph?.(graph);
      const before = await listed();
      const refused = await send('post', `/graphs/${graph}/branch`, { name: 'B', version });
      expect(refused.status).toBeGreaterThanOrEqual(400);
      expect(await listed()).toEqual(before);
    });
  });

  it('is the same through the remote CLI engine', async () => {
    const engine = new RemoteEngine(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, key);
    const graph = await newGraph('Remote');
    await addEvent(graph, 'an event');
    const version = await headOf(graph);
    await addEvent(graph, 'another');
    const branch = await engine.branchGraph(graph, 'From before', `v${version}`);
    expect(branch.branchPointVersion).toBe(`v${version}`);

    await engine.deleteGraph(graph);
    await expect(engine.getGraph(graph)).rejects.toMatchObject({ exitCode: ExitCode.NOT_FOUND });
    expect((await engine.listGraphs()).map((each) => each.id)).not.toContain(graph);
    const deleted = (await engine.listGraphs({ deleted: true })).find((each) => each.id === graph);
    expect(deleted).toMatchObject({ status: 'deleted', deletedAt: expect.any(String) });
    expect((await engine.getGraph(branch.id)).parentDeleted).toBe(true);
    expect((await engine.restoreGraph(graph)).status).toBeUndefined();
    await engine.deleteGraph(graph);
    await expect(engine.deleteGraphPermanently(graph, 'Wrong')).rejects.toMatchObject({
      exitCode: ExitCode.VALIDATION_FAILED,
    });
    await engine.deleteGraphPermanently(graph, 'Remote');
    expect((await engine.listGraphs({ deleted: true })).map((each) => each.id)).not.toContain(graph);
  });
});
