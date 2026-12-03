/**
 * The live store against a process that dies (#56), through the HTTP API in
 * local mode.
 *
 * A "kill" here is a second container started on the same data directory while
 * the first is abandoned, never cleaned up: nothing of the first one runs again,
 * so whatever it had not written to disk by then is lost, exactly as it would be
 * after `kill -9`.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { apiRouter } from '@/api/routes';
import { errorHandler, injectContainer } from '@/api/middleware';

describe('live store durability', () => {
  let app: Express;
  let container: Container;
  let testDataDir: string;
  let key: string;

  async function boot(): Promise<void> {
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    app = express();
    app.use(express.json());
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
  }

  /** Stop the abandoned container's timers, and nothing else: its stores are never saved again. */
  function kill(): void {
    container.jobService.stop();
    container.jobRepository.stop();
    container.rateLimitService.stop();
  }

  beforeAll(async () => {
    testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'live-store-durability-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = testDataDir;
    process.env.LOCAL_GRAPH_FILE = 'live-store-durability-graph.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    await boot();
    key = (
      await container.authService.createApiKey({
        name: 'Durability',
        permissions: ['read:events', 'write:events', 'read:arcs', 'write:arcs', 'read:graphs', 'write:graphs'],
        rateLimit: { requestsPerMinute: 100000, requestsPerHour: 1000000, requestsPerDay: 10000000, batchSizeLimit: 1000 },
      })
    ).key;
  });

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(testDataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  const asKey = (req: request.Test, graphId: string): request.Test => req.set('X-API-Key', key).set('X-Graph-Id', graphId);
  const newGraph = async (name: string): Promise<string> => (await container.graphService.createGraph({ name })).id;
  const postEvent = (graphId: string, body: Record<string, unknown>): request.Test =>
    asKey(request(app).post('/api/events'), graphId).send({ actor: 'Caesar', target: 'Rome', timestamp: '1900-01-01T00:00:00.000Z', ...body });
  const liveDescriptions = async (graphId: string): Promise<Record<string, string>> => {
    const response = await asKey(request(app).get('/api/events'), graphId).expect(200);
    const events = (response.body.data ?? response.body.events ?? response.body) as Array<{ id: string; description: string }>;
    return Object.fromEntries(events.map((event) => [event.id, event.description]));
  };
  const liveFile = (graphId: string): string => container.graphContextStore.getFilePath(graphId);

  describe('a write that was answered survives the process being killed (#56)', () => {
    it('keeps a create and an edit, and the edited event can still be edited', async () => {
      const graphId = await newGraph('Killed');
      const created = await postEvent(graphId, { description: 'DURABILITY PROBE' }).expect(201);
      const id = (created.body.data ?? created.body).id as string;
      await asKey(request(app).put(`/api/events/${id}`), graphId).send({ description: 'Renamed probe' }).expect(200);

      kill();
      await boot();

      expect(await liveDescriptions(graphId)).toEqual({ [id]: 'Renamed probe' });
      await asKey(request(app).put(`/api/events/${id}`), graphId).send({ description: 'Edited after the restart' }).expect(200);
    });

    it('keeps every event of a batch', async () => {
      const graphId = await newGraph('Killed batch');
      const events = Array.from({ length: 5 }, (_, i) => ({ description: `Batch ${i}`, actor: 'A', target: 'B', timestamp: `190${i}-01-01T00:00:00.000Z` }));
      await asKey(request(app).post('/api/batch/events'), graphId).send({ graphId, events }).expect(201);

      kill();
      await boot();

      expect(Object.values(await liveDescriptions(graphId)).sort()).toEqual(events.map((event) => event.description));
    });
  });

  describe('a live store behind its version head is rebuilt at startup (#56)', () => {
    async function behindByOne(name: string): Promise<{ graphId: string; snapshot: string }> {
      const graphId = await newGraph(name);
      await postEvent(graphId, { id: `${graphId}-first`, description: 'First' }).expect(201);
      const snapshot = await fs.readFile(liveFile(graphId), 'utf8');
      await postEvent(graphId, { id: `${graphId}-second`, description: 'Second' }).expect(201);
      return { graphId, snapshot };
    }

    it('rebuilds a store that records an older version than the head', async () => {
      const { graphId, snapshot } = await behindByOne('Behind');
      kill();
      // What a process killed between its two saves left: the live store as it was a write ago.
      await fs.writeFile(liveFile(graphId), snapshot);
      await boot();

      expect(await liveDescriptions(graphId)).toEqual({ [`${graphId}-first`]: 'First', [`${graphId}-second`]: 'Second' });
      expect(JSON.parse(await fs.readFile(liveFile(graphId), 'utf8')).syncedVersion).toBe((await container.graphRepository.getLatestVersion(graphId))!.version);
    });

    it('rebuilds a store saved before it recorded its version, when it is older than the head', async () => {
      const { graphId, snapshot } = await behindByOne('Legacy behind');
      kill();
      const legacy = JSON.parse(snapshot) as Record<string, unknown>;
      delete legacy.syncedVersion;
      await fs.writeFile(liveFile(graphId), JSON.stringify(legacy, null, 2));
      const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      await fs.utimes(liveFile(graphId), longAgo, longAgo);
      await boot();

      expect(Object.keys(await liveDescriptions(graphId)).sort()).toEqual([`${graphId}-first`, `${graphId}-second`]);
    });

    it('keeps, and records the head of, a store saved before it recorded its version that is newer than the head', async () => {
      const graphId = await newGraph('Legacy current');
      await postEvent(graphId, { id: `${graphId}-only`, description: 'Only' }).expect(201);
      // An unversioned change, which a rebuild would drop: kept, as a store saved after the head is trusted.
      const store = await container.graphContextStore.getStore(graphId);
      await store.updateNode(`${graphId}-only`, { description: 'Only, edited in the store' });
      kill();
      const legacy = JSON.parse(await fs.readFile(liveFile(graphId), 'utf8')) as Record<string, unknown>;
      delete legacy.syncedVersion;
      await fs.writeFile(liveFile(graphId), JSON.stringify(legacy, null, 2));
      await boot();

      expect(await liveDescriptions(graphId)).toEqual({ [`${graphId}-only`]: 'Only, edited in the store' });
      expect(JSON.parse(await fs.readFile(liveFile(graphId), 'utf8')).syncedVersion).toBe((await container.graphRepository.getLatestVersion(graphId))!.version);
    });

    it('leaves a current store alone', async () => {
      const graphId = await newGraph('Current');
      await postEvent(graphId, { id: `${graphId}-only`, description: 'Only' }).expect(201);
      const store = await container.graphContextStore.getStore(graphId);
      await store.updateNode(`${graphId}-only`, { description: 'Unversioned, but the store holds the head' });
      kill();
      await boot();
      expect(await liveDescriptions(graphId)).toEqual({ [`${graphId}-only`]: 'Unversioned, but the store holds the head' });
    });
  });
});
