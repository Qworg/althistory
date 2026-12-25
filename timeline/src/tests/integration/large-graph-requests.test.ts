/**
 * What a request may do on a graph of thousands of events (#171), against the
 * app as it is served, with its real time budgets.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import type express from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { Application } from '@/index';
import { cleanupContainer, getContainer, type Container } from '@/container';
import { reopenGraph } from '@/utils/graphReaders';
import { RequestBudget, RequestCancelledError, runWithBudget } from '@/utils/requestBudget';

// Short, but not so short that a busy machine takes longer to set a test up.
const QUERY_BUDGET = 1500;
const MERGE_BUDGET = 4000;
const KEY = `ak_${'7'.repeat(64)}`;

describe('requests on a large graph (#171)', () => {
  let app: express.Application;
  let container: Container;
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'large-graph-'));
    const env = {
      LOCAL_EXECUTION_ENABLED: 'true',
      LOCAL_DATA_DIR: dir,
      LOCAL_GRAPH_FILE: 'large.json',
      LOCAL_BACKUP_ENABLED: 'false',
      LOCAL_MAX_MEMORY_MB: '64',
      ADMIN_API_KEY: KEY,
      QUERY_TIMEOUT_MS: String(QUERY_BUDGET),
      MERGE_TIMEOUT_MS: String(MERGE_BUDGET),
    };
    for (const [name, value] of Object.entries(env)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
    const application = new Application();
    await application.initialize();
    app = (application as unknown as { app: express.Application }).app;
    container = getContainer();
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    await cleanupContainer();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  const post = (url: string, body: object, headers: Record<string, string> = {}) =>
    request(app)
      .post(`/api${url}`)
      .set({ 'X-API-Key': KEY, ...headers })
      .send(body);

  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const graphFolders = async () => (await fs.readdir(path.join(dir, 'graphs'))).sort();

  async function worldWithEvent(name: string): Promise<string> {
    const { id } = await container.graphService.createGraph({ name });
    const siege = { description: 'The siege', actor: 'Arden', target: 'Lune', timestamp: '1420-01-01T00:00:00Z' };
    const add = () => post('/events', siege, { 'X-Graph-Id': id });
    let added = await add();
    // A busy machine may take longer than the short budget; a 408 has saved nothing.
    for (let tries = 1; added.status === 408 && tries < 5; tries++) added = await add();
    expect(added.status, added.text).toBe(201);
    return id;
  }

  describe('a branch', () => {
    const named = (id: string) => (graph: { parentGraphId?: string }) => graph.parentGraphId === id;
    const branchesOf = async (id: string) =>
      (await container.graphService.listGraphs({ limit: 1000 })).graphs.filter(named(id));

    it('is one branch however often its request is sent, a retry while it is being made included', async () => {
      const source = await worldWithEvent('Retried');
      const send = () => post(`/graphs/${source}/branch`, { name: 'What if' }, { 'Idempotency-Key': 'key-0001' });

      const answers = await Promise.all([send(), send(), send()]);
      expect(answers.map((answer) => answer.status)).toEqual([201, 201, 201]);
      expect(new Set(answers.map((answer) => answer.body.data.id as string)).size).toBe(1);
      expect((await send()).body.data).toMatchObject({ id: answers[0].body.data.id, name: 'What if' });
      expect(await branchesOf(source)).toHaveLength(1);

      // Another key, or none, is another branch.
      await post(`/graphs/${source}/branch`, { name: 'What if' }, { 'Idempotency-Key': 'key-0002' }).expect(201);
      await post(`/graphs/${source}/branch`, { name: 'What if' }).expect(201);
      expect(await branchesOf(source)).toHaveLength(3);
    });

    /** The first try is held once its version is recorded, as a slow disk holds it. */
    const heldBranch = () => {
      const { graphRepository: repository } = container.graphService as unknown as {
        graphRepository: { mutateIndex: (...args: unknown[]) => Promise<void> };
      };
      const mutate = repository.mutateIndex.bind(repository);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const spy = vi.spyOn(repository, 'mutateIndex').mockImplementationOnce(async (...args) => {
        await held;
        return mutate(...args);
      });
      return { release, begun: () => vi.waitFor(() => expect(spy).toHaveBeenCalled(), 15_000) };
    };

    it('is waited for by a retry for longer than a request may work, which never says that nothing was made', async () => {
      const source = await worldWithEvent('Waited for');
      const service = container.graphService;
      const { release, begun } = heldBranch();
      const first = service.branchGraphOnce(source, { name: 'What if' }, 'key-0005');
      await begun();
      // The retry has a budget of a second, and the first try takes longer.
      const expired = vi.fn();
      const budget = new RequestBudget(1000, expired);
      budget.start();
      const retry = runWithBudget(budget, () => service.branchGraphOnce(source, { name: 'What if' }, 'key-0005'));
      await pause(1400);
      expect(expired).not.toHaveBeenCalled();
      release();
      expect((await retry).id).toBe((await first).id);
      budget.dispose();
      expect(await branchesOf(source)).toHaveLength(1);
    });

    it('is said to be still being made, not timed out, when a retry has waited long enough', async () => {
      const source = await worldWithEvent('Still being made');
      const service = container.graphService as unknown as { branchWaitMs: number };
      const usual = service.branchWaitMs;
      service.branchWaitMs = 50;
      try {
        const { release, begun } = heldBranch();
        const send = () => post(`/graphs/${source}/branch`, { name: 'What if' }, { 'Idempotency-Key': 'key-0006' });
        const first = send().then((answer) => answer);
        await begun();
        const early = await send();
        expect(early.status).toBe(503);
        expect(early.body.error.code).toBe('BRANCH_IN_PROGRESS');
        expect(early.headers['retry-after']).toBe('5');
        release();
        const made = await first;
        expect(made.status).toBe(201);
        expect((await send()).body.data.id).toBe(made.body.data.id);
        expect(await branchesOf(source)).toHaveLength(1);
      } finally {
        service.branchWaitMs = usual;
      }
    });

    it('refuses a key that was sent with another description', async () => {
      const source = await worldWithEvent('Described');
      const send = (description?: string) =>
        post(`/graphs/${source}/branch`, { name: 'What if', description }, { 'Idempotency-Key': 'key-0007' });
      const made = await send(' The siege fails ').expect(201);
      expect((await send('The siege fails').expect(201)).body.data.id).toBe(made.body.data.id);
      expect((await send('The siege holds').expect(409)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect((await send().expect(409)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('refuses a key that was sent with another branch, or whose branch is deleted, and one that is no key', async () => {
      const source = await worldWithEvent('Refused');
      const send = (name: string, key = 'key-0003') =>
        post(`/graphs/${source}/branch`, { name }, { 'Idempotency-Key': key });
      const made = await send('First').expect(201);
      expect((await send('Second').expect(409)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      // It names the branch the key made, as it is now.
      const { id } = made.body.data;
      await container.graphService.updateGraph(id, { name: 'Renamed' });
      expect((await send('First').expect(409)).body.error.details.branch).toEqual({
        id,
        name: 'Renamed',
        deleted: false,
      });
      await container.graphService.deleteGraph(id);
      const refused = (await send('First').expect(409)).body.error;
      expect(refused.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(refused.details.branch).toEqual({ id, name: 'Renamed', deleted: true });
      await send('First', 'short').expect(400);
      expect(await branchesOf(source)).toHaveLength(0);
    });

    it('is made whole by a retry after a try that stopped half way', async () => {
      const source = await worldWithEvent('Stopped');
      const send = () => post(`/graphs/${source}/branch`, { name: 'What if' }, { 'Idempotency-Key': 'key-0004' });
      // The service writes through a repository of its own, not the container's.
      const { graphRepository: repository } = container.graphService as unknown as {
        graphRepository: {
          mutateIndex: (...args: unknown[]) => Promise<void>;
          versionRepository: { clearUnlisted(id: string): Promise<void> };
        };
      };
      // Stopped before it could tidy up.
      vi.spyOn(repository.versionRepository, 'clearUnlisted').mockResolvedValueOnce().mockResolvedValueOnce();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      // The version is recorded and the graph is not listed: what a stopped server leaves.
      vi.spyOn(repository, 'mutateIndex').mockRejectedValueOnce(new Error('the disk is full'));
      const before = await graphFolders();
      expect((await send()).status).toBe(500);
      expect(await branchesOf(source)).toHaveLength(0);
      expect(await graphFolders()).toHaveLength(before.length + 1);

      const made = await send().expect(201);
      expect(made.body.data.headVersion).toBe(0);
      const listed = await request(app).get('/api/events').set({ 'X-API-Key': KEY, 'X-Graph-Id': made.body.data.id });
      expect(listed.body.data).toHaveLength(1);
      expect(await branchesOf(source)).toHaveLength(1);
    });
  });

  describe('a branch beside what else happens to its graphs', () => {
    const service = () => container.graphService;
    const purge = async (id: string, name: string) => {
      await service().deleteGraph(id);
      expect(await service().deleteGraphPermanently(id, name)).toEqual({ complete: true });
    };
    const branch = (source: string, key?: string) =>
      post(`/graphs/${source}/branch`, { name: 'What if' }, key ? { 'Idempotency-Key': key } : {});

    it('leaves nothing when it cannot be written, or runs out of time while its graph is read', async () => {
      const source = await worldWithEvent('Fails');
      const { graphRepository: repository } = service() as unknown as {
        graphRepository: {
          mutateIndex: (...args: unknown[]) => Promise<void>;
          versionRepository: { getObjects(...args: unknown[]): Promise<unknown> };
        };
      };
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const before = await graphFolders();
      vi.spyOn(repository, 'mutateIndex').mockRejectedValueOnce(new Error('the disk is full'));
      await branch(source).expect(500);
      expect(await graphFolders()).toEqual(before);

      const budget = new RequestBudget(60_000, () => undefined);
      const { versionRepository: versions } = repository;
      const getObjects = versions.getObjects.bind(versions);
      const read = vi.spyOn(versions, 'getObjects').mockImplementationOnce(async (...args) => {
        budget.expireNow();
        return getObjects(...args);
      });
      const late = runWithBudget(budget, () => service().branchGraphOnce(source, { name: 'What if' }, 'key-0010'));
      await expect(late).rejects.toBeInstanceOf(RequestCancelledError);
      expect(read).toHaveBeenCalled();
      expect(await graphFolders()).toEqual(before);
    });

    it('is refused, and none is made, when a record cannot be read', async () => {
      const source = await worldWithEvent('Damaged');
      const objects = path.join(dir, 'graphs', source, 'objects');
      const before = await graphFolders();
      for (const file of await fs.readdir(objects)) {
        const { type } = JSON.parse(await fs.readFile(path.join(objects, file), 'utf-8')) as { type?: string };
        if (type === 'event') await fs.writeFile(path.join(objects, file), 'not json');
      }
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const refused = await branch(source, 'key-0011').expect(500);
      expect(refused.body.error).toMatchObject({
        code: 'DATA_CORRUPTION',
        message: expect.stringMatching(/^No branch was made\. A record of the graph cannot be read: event /),
      });
      expect(await graphFolders()).toEqual(before);
      // Nor a hidden one, which a generation fills.
      const fill = { onProgress: () => undefined };
      const hidden = service().branchGraph(source, { name: 'What if' }, 'graph_hidden', fill);
      await expect(hidden).rejects.toThrow(/^No branch was made\./);
      expect(await graphFolders()).toEqual(before);
    });

    it('keeps its graph from being permanently deleted while it is made, and stays when the graph goes after', async () => {
      const source = await worldWithEvent('Original');
      const { versionRepository } = (
        service() as unknown as { graphRepository: { versionRepository: { flushObjects(id: string): Promise<void> } } }
      ).graphRepository;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const flush = vi.spyOn(versionRepository, 'flushObjects').mockImplementationOnce(() => held);
      const first = branch(source, 'key-0012').then((answer) => answer);
      await vi.waitFor(() => expect(flush).toHaveBeenCalled(), 15_000);
      const retry = branch(source, 'key-0012').then((answer) => answer);
      await service().deleteGraph(source);
      await expect(service().deleteGraphPermanently(source, 'Original')).rejects.toMatchObject({ use: 'branch' });
      release();
      const { id } = (await first).body.data;
      expect((await retry).body.data.id).toBe(id);

      expect(await service().deleteGraphPermanently(source, 'Original')).toEqual({ complete: true });
      expect((await branch(source, 'key-0012').expect(201)).body.data.id).toBe(id);
      await branch(source, 'key-0013').expect(404);
      const listed = await request(app).get('/api/events').set({ 'X-API-Key': KEY, 'X-Graph-Id': id });
      expect(listed.body.data).toHaveLength(1);
    });

    it('is not made again by its old key once it is permanently deleted', async () => {
      const source = await worldWithEvent('Purged branch');
      const { id } = (await branch(source, 'key-0014').expect(201)).body.data;
      await purge(id, 'What if');
      const before = await graphFolders();
      const refused = (await branch(source, 'key-0014').expect(409)).body.error;
      expect(refused.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(refused.details.branch).toEqual({ id, name: 'What if', deleted: true });
      expect(await graphFolders()).toEqual(before);
      await branch(source, 'key-0015').expect(201);

      // Known to a new process too, while some of its files would not go.
      reopenGraph(id);
      const left = path.join(dir, 'graphs-removing', id);
      await fs.mkdir(left, { recursive: true });
      await branch(source, 'key-0014').expect(409);
      await fs.rm(left, { recursive: true });
      expect((await branch(source, 'key-0014').expect(201)).body.data.id).toBe(id);
    });
  });

  describe('a merge', () => {
    it('has its own time budget: a preview slower than any other request may be is still answered', async () => {
      const target = await worldWithEvent('Merged into');
      const branch = await container.graphService.branchGraph(target, { name: 'Merged from' });
      const merge = container.graphService.mergeGraph.bind(container.graphService);
      vi.spyOn(container.graphService, 'mergeGraph').mockImplementation(async (id, body) => {
        await pause(QUERY_BUDGET + 150);
        return merge(id, body);
      });
      const preview = { sourceGraphId: branch.id, conflictResolution: 'manual', dryRun: true };
      const answered = await post(`/graphs/${target}/merge`, preview);
      expect(answered.status).toBe(200);
      expect(answered.body.dryRun).toBe(true);
    });

    it('is found out about after its answer was lost: the preview asked for waits until it is over', async () => {
      const target = await worldWithEvent('Lost answer');
      const branch = await container.graphService.branchGraph(target, { name: 'Lost branch' });
      await post(
        '/events',
        { description: 'The relief', actor: 'Lune', target: 'Arden', timestamp: '1421-01-01T00:00:00Z' },
        { 'X-Graph-Id': branch.id }
      ).expect(201);
      const service = container.graphService as unknown as {
        planMerge: (...args: unknown[]) => Promise<unknown>;
      };
      const plan = service.planMerge.bind(service);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const planned = vi.spyOn(service, 'planMerge').mockImplementationOnce(async (...args) => {
        await held;
        return plan(...args);
      });
      const merge = { sourceGraphId: branch.id, conflictResolution: 'manual' as const };
      const running = container.graphService.mergeGraph(target, merge);
      await vi.waitFor(() => expect(planned).toHaveBeenCalled(), 15_000);

      // A plain preview answers at once, and sees no merge.
      expect((await post(`/graphs/${target}/merge`, { ...merge, dryRun: true })).body.upToDate).toBe(false);
      let answered = false;
      const look = post(`/graphs/${target}/merge`, { ...merge, dryRun: true, afterWrites: true }).then((answer) => {
        answered = true;
        return answer;
      });
      await pause(200);
      expect(answered).toBe(false);
      release();
      expect((await running).success).toBe(true);
      expect((await look).body).toMatchObject({ upToDate: true, dryRun: true });

      await post(`/graphs/${target}/merge`, { ...merge, dryRun: true, afterWrites: 'yes' }).expect(400);
    });

    it('is previewed three at a time, however many ask', async () => {
      const target = await worldWithEvent('Previewed');
      const branch = await container.graphService.branchGraph(target, { name: 'Preview source' });
      const service = container.graphService as unknown as { mergeGraphNow: (...args: unknown[]) => Promise<unknown> };
      const now = service.mergeGraphNow.bind(service);
      let running = 0;
      let most = 0;
      vi.spyOn(service, 'mergeGraphNow').mockImplementation(async (...args) => {
        most = Math.max(most, ++running);
        await pause(20);
        try {
          return await now(...args);
        } finally {
          running--;
        }
      });
      const answers = await Promise.all(
        Array.from({ length: 10 }, () =>
          container.graphService.mergeGraph(target, {
            sourceGraphId: branch.id,
            conflictResolution: 'manual',
            dryRun: true,
          })
        )
      );
      expect(answers.every((answer) => answer.dryRun)).toBe(true);
      expect(most).toBe(3);
    });

    it('is previewed two at a time for one key, which leaves room for another', async () => {
      const target = await worldWithEvent('Previewed by key');
      const branch = await container.graphService.branchGraph(target, { name: 'Preview source of a key' });
      const service = container.graphService as unknown as { mergeGraphNow: (...args: unknown[]) => Promise<unknown> };
      const now = service.mergeGraphNow.bind(service);
      let running = 0;
      let most = 0;
      vi.spyOn(service, 'mergeGraphNow').mockImplementation(async (...args) => {
        most = Math.max(most, ++running);
        await pause(20);
        return now(...args).finally(() => running--);
      });
      const preview = { sourceGraphId: branch.id, conflictResolution: 'manual', dryRun: true };
      const answers = await Promise.all(
        Array.from({ length: 6 }, () => post(`/graphs/${target}/merge`, preview).then((answer) => answer.status))
      );
      expect(answers).toEqual(Array(6).fill(200));
      expect(most).toBe(2);
    });

    it.each([
      ['runs out of time while it reads the first graph', 1],
      ['is left by its client while it waits to read the common version', 3],
    ])('that %s is cancelled: not called damaged, and nothing is merged', async (_how, at) => {
      const target = await worldWithEvent('Cut short');
      const branch = await container.graphService.branchGraph(target, { name: 'Cut short source' });
      const extra = { description: 'The relief', actor: 'Arden', target: 'Lune', timestamp: '1421-01-01T00:00:00Z' };
      expect((await post('/events', extra, { 'X-Graph-Id': branch.id })).status).toBe(201);
      const { graphRepository: repository } = container.graphService as unknown as {
        graphRepository: { checkoutSharing(...args: unknown[]): Promise<unknown> };
      };
      const checkout = repository.checkoutSharing.bind(repository);
      const budget = new RequestBudget(60_000, () => undefined);
      let reads = 0;
      vi.spyOn(repository, 'checkoutSharing').mockImplementation(async (...args) => {
        if (++reads === at) {
          if (at === 1) budget.expireNow();
          else budget.abandon();
          budget.signal.throwIfAborted();
          budget.abandoned.throwIfAborted();
        }
        return checkout(...args);
      });
      const before = await container.graphRepository.getLatestVersion(target);
      const merge = runWithBudget(budget, () =>
        container.graphService.mergeGraph(target, { sourceGraphId: branch.id, conflictResolution: 'keep-source' })
      );
      await expect(merge).rejects.toBeInstanceOf(RequestCancelledError);
      expect(reads).toBe(at);
      expect(await container.graphRepository.getLatestVersion(target)).toEqual(before);
    });

    it('is answered 408 past that budget, naming it', async () => {
      const target = await worldWithEvent('Slow target');
      const branch = await container.graphService.branchGraph(target, { name: 'Slow source' });
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.spyOn(container.graphService, 'mergeGraph').mockImplementation(async () => {
        await pause(MERGE_BUDGET + 300);
        throw new Error('too late to be seen');
      });
      const answered = await post(`/graphs/${target}/merge`, {
        sourceGraphId: branch.id,
        conflictResolution: 'manual',
        dryRun: true,
      });
      expect(answered.status).toBe(408);
      expect(answered.body.error).toMatchObject({ code: 'REQUEST_TIMEOUT', timeout: MERGE_BUDGET });
    });
  });
});
