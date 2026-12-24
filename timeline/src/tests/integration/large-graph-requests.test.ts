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

const QUERY_BUDGET = 250;
const MERGE_BUDGET = 1000;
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

  async function worldWithEvent(name: string): Promise<string> {
    const { id } = await container.graphService.createGraph({ name });
    await post(
      '/events',
      { description: 'The siege', actor: 'Arden', target: 'Lune', timestamp: '1420-01-01T00:00:00Z' },
      { 'X-Graph-Id': id }
    ).expect(201);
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

    it('refuses a key that was sent with another branch, or whose branch is deleted, and one that is no key', async () => {
      const source = await worldWithEvent('Refused');
      const send = (name: string, key = 'key-0003') =>
        post(`/graphs/${source}/branch`, { name }, { 'Idempotency-Key': key });
      const made = await send('First').expect(201);
      expect((await send('Second').expect(409)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      await container.graphService.deleteGraph(made.body.data.id);
      expect((await send('First').expect(409)).body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
      await send('First', 'short').expect(400);
      expect(await branchesOf(source)).toHaveLength(0);
    });

    it('is made whole by a retry after a try that stopped half way', async () => {
      const source = await worldWithEvent('Stopped');
      const send = () => post(`/graphs/${source}/branch`, { name: 'What if' }, { 'Idempotency-Key': 'key-0004' });
      // The service writes through a repository of its own, not the container's.
      const { graphRepository: repository } = container.graphService as unknown as {
        graphRepository: { mutateIndex: (...args: unknown[]) => Promise<void> };
      };
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      // The version is recorded and the graph is not listed: what a stopped server leaves.
      vi.spyOn(repository, 'mutateIndex').mockRejectedValueOnce(new Error('the disk is full'));
      expect((await send()).status).toBe(500);
      expect(await branchesOf(source)).toHaveLength(0);

      const made = await send().expect(201);
      expect(made.body.data.headVersion).toBe(0);
      const listed = await request(app).get('/api/events').set({ 'X-API-Key': KEY, 'X-Graph-Id': made.body.data.id });
      expect(listed.body.data).toHaveLength(1);
      expect(await branchesOf(source)).toHaveLength(1);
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
