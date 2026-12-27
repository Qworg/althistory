/**
 * @vitest-environment node
 */

/**
 * Where a branch departs from its parent (#171): `GET /api/graphs/:id/divergence`,
 * over all events of both, at the cost of the changes.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { apiRouter } from '@/api/routes';
import { errorHandler, injectContainer } from '@/api/middleware';
import { GraphRepository } from '@/repositories/GraphRepository';
import { branchDivergence } from '@/services/branchDivergence';

type Body = Record<string, unknown>;

describe('where a branch departs from its parent', () => {
  let app: Express;
  let container: Container;
  let dir: string;
  const key = `ak_diverge_${'x'.repeat(32)}`;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'branch-divergence-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.ADMIN_API_KEY = key;
    process.env.LOCAL_DATA_DIR = dir;
    process.env.LOCAL_GRAPH_FILE = 'branch-divergence.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    app = express();
    app.use(express.json({ limit: '20mb' }));
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
  });

  afterAll(async () => {
    await cleanupContainer();
    delete process.env.ADMIN_API_KEY;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function send(method: 'get' | 'post' | 'put' | 'delete', url: string, body?: Body, graph?: string, as = key) {
    const { [method]: open } = request(app);
    let call = open(`/api${url}`).set('X-API-Key', as);
    if (graph) call = call.set('X-Graph-Id', graph);
    return body ? call.send(body) : call;
  }
  async function ok(...args: Parameters<typeof send>) {
    const response = await send(...args);
    if (response.status >= 300) throw new Error(`${args[0]} ${args[1]}: ${response.status} ${response.text}`);
    return response.body.data;
  }
  const event = (n: number): Body & { id: string } => ({
    id: `e${n}`,
    description: `Event ${n}`,
    actor: 'A',
    target: 'B',
    timestamp: `${1000 + n}-01-01T00:00:00.000Z`,
  });
  /** A graph of `count` events, one a year from 1000, and a branch of it. */
  async function branched(count: number): Promise<{ parent: string; branch: string }> {
    const parent = (await ok('post', '/graphs', { name: 'Parent' })).id as string;
    for (let n = 0; n < count; n++) await ok('post', '/events', event(n), parent);
    const branch = (await ok('post', `/graphs/${parent}/branch`, { name: 'Branch' })).id as string;
    return { parent, branch };
  }
  const divergence = (graph: string) => ok('get', `/graphs/${graph}/divergence`);
  const ids = async (graph: string): Promise<string[]> =>
    ((await ok('get', '/events?limit=1000', undefined, graph)) as Array<{ id: string }>).map(({ id }) => id);

  it('is nowhere for a branch that changed nothing, whatever its parent did since', async () => {
    const { parent, branch } = await branched(3);
    const own = await ids(parent);
    await ok('delete', `/events/${own[0]}`, undefined, parent);
    await ok('put', `/events/${own[1]}`, { description: 'Told otherwise since' }, parent);
    const later = (await ok('post', '/events', event(9), parent)).id;
    expect(await divergence(branch)).toMatchObject({
      parentGraphId: parent,
      first: null,
      onlyInBranch: [own[0]],
      onlyInParent: [later],
      unreadable: [],
    });
  });

  it('is at the earliest event added, removed, moved or told otherwise, and not at one with other details', async () => {
    const { parent, branch } = await branched(6);
    const [, e1, , e3, e4, e5] = await ids(parent);
    const change = (id: string, body: Body) => ok('put', `/events/${id}`, body, branch);

    await change(e1!, { metadata: { confidence: 0.2 } });
    expect((await divergence(branch)).first).toBeNull();

    const added = (await ok('post', '/events', { ...event(7), timestamp: '1900-01-01T00:00:00.000Z' }, branch)).id;
    expect(await divergence(branch)).toMatchObject({ first: { from: null, to: { id: added } }, onlyInBranch: [added] });

    await ok('delete', `/events/${e5}`, undefined, branch);
    expect(await divergence(branch)).toMatchObject({ first: { from: { id: e5 }, to: null }, onlyInParent: [e5] });

    await change(e4!, { description: 'It went otherwise' });
    expect((await divergence(branch)).first).toMatchObject({
      from: { description: 'Event 4' },
      to: { id: e4, description: 'It went otherwise' },
    });

    // Dated where the branch has it: past the others, a moved event is not the first.
    await change(e3!, { timestamp: '1950-01-01T00:00:00.000Z' });
    expect((await divergence(branch)).first.to.id).toBe(e4);
    await change(e3!, { timestamp: '1001-06-01T00:00:00.000Z' });
    expect((await divergence(branch)).first).toMatchObject({
      from: { timestamp: '1003-01-01T00:00:00.000Z' },
      to: { timestamp: '1001-06-01T00:00:00.000Z' },
    });
  });

  it('reads only the records that differ, and nothing for versions compared before', async () => {
    const { parent, branch } = await branched(30);
    const [first] = await ids(parent);
    await ok('put', `/events/${first}`, { description: 'Otherwise' }, branch);
    const read = vi.spyOn(GraphRepository.prototype, 'checkoutSelected');
    const trees = vi.spyOn(GraphRepository.prototype, 'getTreeAt');
    try {
      await divergence(branch);
      expect(read.mock.calls.map(([, selection]) => selection)).toEqual([{ events: [first] }, { events: [first] }]);
      read.mockClear();
      trees.mockClear();
      await divergence(branch);
      expect(read).not.toHaveBeenCalled();
      expect(trees).not.toHaveBeenCalled();
      await ok('delete', `/events/${first}`, undefined, branch);
      read.mockClear();
      expect((await divergence(branch)).first.to).toBeNull();
    } finally {
      read.mockRestore();
      trees.mockRestore();
    }
  });

  it('names a changed event it cannot read, and compares the rest', async () => {
    const { parent, branch } = await branched(3);
    const [e0, e1] = await ids(parent);
    await ok('put', `/events/${e0}`, { description: 'Lost' }, branch);
    await ok('put', `/events/${e1}`, { description: 'Otherwise' }, branch);
    const head = await container.graphRepository.getLatestVersion(branch);
    const hash = (await container.graphRepository.getTreeAt(branch, head!.version))!.events[e0!]!;
    const files = (await fs.readdir(dir, { recursive: true })).map(String);
    await fs.rm(path.join(dir, files.find((file) => file.includes(branch) && file.includes(hash.slice(2)))!));
    expect(await divergence(branch)).toMatchObject({
      unreadable: [{ type: 'event', id: e0 }],
      first: { to: { id: e1 } },
    });
  });

  it('names the version when the branch cannot be read at all', async () => {
    const { branch } = await branched(2);
    await ok('post', '/events', event(9), branch);
    const { version } = (await container.graphRepository.getLatestVersion(branch))!;
    const trees = vi.spyOn(GraphRepository.prototype, 'getTreeAt').mockResolvedValue(null);
    try {
      const { status, body } = await send('get', `/graphs/${branch}/divergence`);
      expect(status).toBe(500);
      expect(body.error).toMatchObject({ code: 'DATA_CORRUPTION' });
      expect(body.error.message).toContain(`Version ${version} of graph ${branch} cannot be read`);
    } finally {
      trees.mockRestore();
    }
  });

  it('is measured against the parent as it is now where no branch point was recorded', async () => {
    const { parent, branch } = await branched(2);
    const later = (await ok('post', '/events', event(9), parent)).id;
    const recorded = await ok('get', `/graphs/${branch}`);
    const unrecorded = await branchDivergence(container.graphRepository, { ...recorded, branchPoint: null });
    expect(unrecorded.first).toMatchObject({ from: { id: later }, to: null });
  });

  it('is told only to a key that may read graphs, and both of these', async () => {
    const { parent, branch } = await branched(1);
    const answer = async (permissions: string[], allowedGraphs: string[]) => {
      const { body: made } = await send('post', '/keys', { name: 'A reader', permissions, allowedGraphs });
      // Not the admin key by mistake: that one is let in everywhere.
      expect(made.key).toMatch(/^ak_/);
      expect(made.key).not.toBe(key);
      return (await send('get', `/graphs/${branch}/divergence`, undefined, undefined, made.key)).status;
    };
    expect(await answer(['read:graphs'], [branch, parent])).toBe(200);
    expect(await answer(['read:graphs'], [branch])).toBe(403);
    expect(await answer(['read:graphs'], [parent])).toBe(403);
    expect(await answer(['read:events'], [branch, parent])).toBe(403);
    expect((await request(app).get(`/api/graphs/${branch}/divergence`)).status).toBe(401);
  });

  it('is refused for a graph that is no branch, one without its parent, and a key that may not read the parent', async () => {
    const { parent, branch } = await branched(1);
    expect((await send('get', `/graphs/${parent}/divergence`)).status).toBe(400);
    const made = await send('post', '/keys', {
      name: 'One graph',
      permissions: ['read:graphs'],
      allowedGraphs: [branch],
    });
    const refused = await send('get', `/graphs/${branch}/divergence`, undefined, undefined, made.body.key);
    expect(refused.status).toBe(403);
    await ok('delete', `/graphs/${parent}`);
    expect((await send('get', `/graphs/${branch}/divergence`)).status).toBe(404);
  });
});
