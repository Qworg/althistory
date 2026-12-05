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
import { REPAIR_LOCK_FILE, RepairLockHeldError } from '@/services/liveStoreRepair';
import { ImportService } from '@/services/ImportService';
import { GraphRepairFailedError } from '@/utils/errors';

describe('live store durability', () => {
  let app: Express;
  let container: Container;
  let testDataDir: string;
  let key: string;

  async function boot(
    patch?: (container: Container) => void,
    options?: Parameters<Container['initialize']>[0]
  ): Promise<void> {
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    patch?.(container);
    await container.initialize(options);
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
        permissions: [
          'read:events',
          'write:events',
          'read:arcs',
          'write:arcs',
          'read:relationships',
          'write:relationships',
          'read:graphs',
          'write:graphs',
          'export',
        ],
        rateLimit: {
          requestsPerMinute: 100000,
          requestsPerHour: 1000000,
          requestsPerDay: 10000000,
          batchSizeLimit: 1000,
        },
      })
    ).key;
  });

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(testDataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  const asKey = (req: request.Test, graphId: string): request.Test =>
    req.set('X-API-Key', key).set('X-Graph-Id', graphId);
  const newGraph = async (name: string): Promise<string> => (await container.graphService.createGraph({ name })).id;
  const postEvent = (graphId: string, body: Record<string, unknown>): request.Test =>
    asKey(request(app).post('/api/events'), graphId).send({
      actor: 'Caesar',
      target: 'Rome',
      timestamp: '1900-01-01T00:00:00.000Z',
      ...body,
    });
  const liveDescriptions = async (graphId: string): Promise<Record<string, string>> => {
    const response = await asKey(request(app).get('/api/events'), graphId).expect(200);
    const events = (response.body.data ?? response.body.events ?? response.body) as Array<{
      id: string;
      description: string;
    }>;
    return Object.fromEntries(events.map((event) => [event.id, event.description]));
  };
  const liveFile = (graphId: string): string => container.graphContextStore.getFilePath(graphId);

  describe('a write that was answered survives the process being killed (#56)', () => {
    it('keeps a create and an edit, and the edited event can still be edited', async () => {
      const graphId = await newGraph('Killed');
      const created = await postEvent(graphId, { description: 'DURABILITY PROBE' }).expect(201);
      const id = (created.body.data ?? created.body).id as string;
      await asKey(request(app).put(`/api/events/${id}`), graphId)
        .send({ description: 'Renamed probe' })
        .expect(200);

      kill();
      await boot();

      expect(await liveDescriptions(graphId)).toEqual({ [id]: 'Renamed probe' });
      await asKey(request(app).put(`/api/events/${id}`), graphId)
        .send({ description: 'Edited after the restart' })
        .expect(200);
    });

    it('keeps every event of a batch', async () => {
      const graphId = await newGraph('Killed batch');
      const events = Array.from({ length: 5 }, (_, i) => ({
        description: `Batch ${i}`,
        actor: 'A',
        target: 'B',
        timestamp: `190${i}-01-01T00:00:00.000Z`,
      }));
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

      expect(await liveDescriptions(graphId)).toEqual({
        [`${graphId}-first`]: 'First',
        [`${graphId}-second`]: 'Second',
      });
      expect(JSON.parse(await fs.readFile(liveFile(graphId), 'utf8')).syncedVersion).toBe(
        (await container.graphRepository.getLatestVersion(graphId))!.version
      );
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

    it('keeps, and records the head of, a store saved before it recorded its version that holds the head and more (review 3)', async () => {
      const graphId = await newGraph('Legacy current');
      await postEvent(graphId, { id: `${graphId}-only`, description: 'Only' }).expect(201);
      // An arc and a link, written as the API writes them: their content must read as the head's.
      await postEvent(graphId, { id: `${graphId}-effect`, description: 'Effect' }).expect(201);
      await asKey(request(app).post('/api/arcs'), graphId)
        .send({ name: 'Era', start_time: '1890-01-01T00:00:00.000Z', end_time: '1910-01-01T00:00:00.000Z', level: 0 })
        .expect(201);
      await asKey(request(app).post('/api/causal/link'), graphId)
        .send({
          causeEventId: `${graphId}-only`,
          effectEventId: `${graphId}-effect`,
          relationship: { type: 'direct', strength: 0.8, confidence: 0.9, evidence: 'e' },
        })
        .expect(201);
      // An entity no version holds: versioned, and the store, which then holds exactly the head, is kept.
      const store = await container.graphContextStore.getStore(graphId);
      await store.createNode(['Event'], {
        id: `${graphId}-unversioned`,
        description: 'Unversioned',
        actor: 'A',
        target: 'B',
        timestamp: '1900-01-01T00:00:00.000Z',
        metadata: '{}',
      });
      kill();
      const legacy = JSON.parse(await fs.readFile(liveFile(graphId), 'utf8')) as Record<string, unknown>;
      delete legacy.syncedVersion;
      delete legacy.saveId;
      await fs.writeFile(liveFile(graphId), JSON.stringify(legacy, null, 2));
      const later = new Date(Date.now() + 60 * 1000);
      await fs.utimes(liveFile(graphId), later, later);
      await boot();

      expect(await liveDescriptions(graphId)).toEqual({
        [`${graphId}-effect`]: 'Effect',
        [`${graphId}-only`]: 'Only',
        [`${graphId}-unversioned`]: 'Unversioned',
      });
      expect(Object.keys((await container.graphRepository.checkout(graphId)).events).sort()).toEqual([
        `${graphId}-effect`,
        `${graphId}-only`,
        `${graphId}-unversioned`,
      ]);
      expect(JSON.parse(await fs.readFile(liveFile(graphId), 'utf8')).syncedVersion).toBe(
        (await container.graphRepository.getLatestVersion(graphId))!.version
      );
      expect(await backupsOf(graphId)).toEqual([]);
    });

    it('rebuilds a store from before the record that says something the head does not, and lists it in the copy (review 3)', async () => {
      const graphId = await newGraph('Legacy, edited alone');
      await postEvent(graphId, { id: `${graphId}-only`, description: 'Only' }).expect(201);
      const store = await container.graphContextStore.getStore(graphId);
      await store.updateNode(`${graphId}-only`, { description: 'Only, edited in the store' });
      kill();
      const legacy = JSON.parse(await fs.readFile(liveFile(graphId), 'utf8')) as Record<string, unknown>;
      delete legacy.syncedVersion;
      delete legacy.saveId;
      await fs.writeFile(liveFile(graphId), JSON.stringify(legacy, null, 2));
      const later = new Date(Date.now() + 60 * 1000);
      await fs.utimes(liveFile(graphId), later, later);
      await boot();

      expect(await liveDescriptions(graphId)).toEqual({ [`${graphId}-only`]: 'Only' });
      const [copy] = await backupsOf(graphId);
      const saved = JSON.parse(await fs.readFile(path.join(testDataDir, 'backups', copy), 'utf8')) as {
        repair: Record<string, unknown>;
        nodes: Record<string, { properties: { description: string } }>;
      };
      expect(saved.repair).toMatchObject({ differsFromHead: [`${graphId}-only`] });
      expect(saved.nodes[`${graphId}-only`].properties.description).toBe('Only, edited in the store');
    });

    it('rebuilds a store from before the record that lacks what the head holds, however recently it was saved (review 3)', async () => {
      const graphId = await newGraph('Legacy, lacking');
      await postEvent(graphId, { id: `${graphId}-a`, description: 'A' }).expect(201);
      const snapshot = JSON.parse(await fs.readFile(liveFile(graphId), 'utf8')) as Record<string, unknown>;
      // Versioned, but its live write was lost.
      await postEvent(graphId, { id: `${graphId}-c`, description: 'C' }).expect(201);
      kill();
      delete snapshot.syncedVersion;
      delete snapshot.saveId;
      await fs.writeFile(liveFile(graphId), JSON.stringify(snapshot, null, 2));
      const later = new Date(Date.now() + 60 * 1000);
      await fs.utimes(liveFile(graphId), later, later);
      await boot();

      expect(Object.keys(await liveDescriptions(graphId)).sort()).toEqual([`${graphId}-a`, `${graphId}-c`]);
    });

    const legacyEvent = (id: string, description: string) => ({
      id,
      labels: ['Event'],
      properties: { id, description, actor: 'A', target: 'B', timestamp: '1800-01-01T00:00:00.000Z', metadata: '{}' },
    });
    const backupsOf = async (graphId: string): Promise<string[]> =>
      (await fs.readdir(path.join(testDataDir, 'backups')).catch(() => [] as string[])).filter((name) =>
        name.startsWith(`${graphId}_before-repair_`)
      );

    /**
     * A store an older release left: saved after A and B were made, and
     * before B was deleted and C made (both versioned), then killed.
     */
    async function legacyCrash(name: string): Promise<string> {
      const graphId = await newGraph(name);
      await postEvent(graphId, { id: `${graphId}-a`, description: 'A' }).expect(201);
      await postEvent(graphId, { id: `${graphId}-b`, description: 'B' }).expect(201);
      const snapshot = JSON.parse(await fs.readFile(liveFile(graphId), 'utf8')) as Record<string, unknown>;
      await asKey(request(app).delete(`/api/events/${graphId}-b`), graphId).expect((response) =>
        expect(response.status).toBeLessThan(300)
      );
      await postEvent(graphId, { id: `${graphId}-c`, description: 'C' }).expect(201);
      kill();
      delete snapshot.syncedVersion;
      delete snapshot.saveId;
      await fs.writeFile(liveFile(graphId), JSON.stringify(snapshot, null, 2));
      const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      await fs.utimes(liveFile(graphId), longAgo, longAgo);
      return graphId;
    }
    const failingRebuildOf = (graphId: string) => (booted: Container) => {
      const sync = booted.liveStoreSyncService;
      const materialize = sync.materialize.bind(sync);
      sync.materialize = (async (id: string, ...rest: unknown[]) => {
        if (id === graphId) throw new Error('simulated: the rebuild failed');
        return (materialize as (...args: unknown[]) => Promise<unknown>)(id, ...rest);
      }) as typeof sync.materialize;
    };

    it('does not bring back what a version deleted in a store from before the record (review 2)', async () => {
      const graphId = await legacyCrash('Legacy, deleted since');
      await boot();
      expect(Object.keys(await liveDescriptions(graphId)).sort()).toEqual([`${graphId}-a`, `${graphId}-c`]);
    });

    it('refuses writes to a graph whose repair failed, serves its reads, and repairs it at the next start (review 3)', async () => {
      const graphId = await legacyCrash('Legacy, rebuild failed');
      await boot(failingRebuildOf(graphId));
      // The store may be stale: a write would build on what the head no longer holds.
      const refused = await postEvent(graphId, { id: `${graphId}-d`, description: 'D' });
      expect(refused.status).toBe(503);
      expect(refused.body.error.details).toMatchObject({ code: 'GRAPH_REPAIR_FAILED', graphId });
      const revive = await asKey(request(app).put(`/api/events/${graphId}-b`), graphId).send({
        description: 'B, deleted in the head',
      });
      expect(revive.status).toBe(503);
      // A rollback commits a version before it rebuilds the live store: refused before it records one (review 4).
      const versions = (await container.graphRepository.getVersionHistory(graphId, 1000, 0)).total;
      const rollback = await asKey(request(app).post(`/api/graphs/${graphId}/rollback/1`), graphId).send({});
      expect(rollback.status).toBe(503);
      expect(rollback.body.error.details).toMatchObject({ code: 'GRAPH_REPAIR_FAILED', graphId });
      expect((await container.graphRepository.getVersionHistory(graphId, 1000, 0)).total).toBe(versions);
      // So does an import into it, which would otherwise report the refusal as a bad format (400).
      // (Through the service: the import route keeps the data directory it was loaded with.)
      const exported = await asKey(request(app).get('/api/export'), graphId).expect(200);
      const importer = new ImportService({ dataDir: testDataDir });
      await expect(
        importer.executeImport(exported.body, { graphId, mode: 'merge', conflictResolution: 'skip' })
      ).rejects.toBeInstanceOf(GraphRepairFailedError);
      expect((await container.graphRepository.getVersionHistory(graphId, 1000, 0)).total).toBe(versions);
      expect(Object.keys((await container.graphRepository.checkout(graphId)).events).sort()).toEqual([
        `${graphId}-a`,
        `${graphId}-c`,
      ]);
      await asKey(request(app).get('/api/events'), graphId).expect(200);
      kill();
      await boot();
      expect(Object.keys(await liveDescriptions(graphId)).sort()).toEqual([`${graphId}-a`, `${graphId}-c`]);
      await postEvent(graphId, { id: `${graphId}-d`, description: 'D' }).expect(201);
    });

    it('lets a direct engine write nothing while another process repairs the data directory (review 2)', async () => {
      const lock = path.join(testDataDir, REPAIR_LOCK_FILE);
      kill();
      // Held by a live process other than this one (the parent stands in for an app starting up).
      await fs.writeFile(lock, JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString() }));
      try {
        await expect(boot(undefined, { whenRepairLocked: 'fail' })).rejects.toBeInstanceOf(RepairLockHeldError);
      } finally {
        await fs.rm(lock, { force: true });
      }
      await boot();
    });

    it('makes a store from before the record, of a graph with no version, its first version (review 1)', async () => {
      const graphId = await newGraph('Legacy, no version');
      expect(await container.graphRepository.getLatestVersion(graphId)).toBeNull();
      kill();
      const ids = ['legacy-0', 'legacy-1', 'legacy-2'];
      await fs.mkdir(path.dirname(liveFile(graphId)), { recursive: true });
      await fs.writeFile(
        liveFile(graphId),
        JSON.stringify(
          {
            nodes: Object.fromEntries(ids.map((id) => [id, legacyEvent(id, id)])),
            relationships: {},
            nodesByLabel: { Event: ids },
            relationshipsByType: {},
            backups: [],
          },
          null,
          2
        )
      );
      await boot();
      expect(Object.keys((await container.graphRepository.checkout(graphId)).events).sort()).toEqual(ids);

      // The next write and a kill: the store is rebuilt from a head that holds all of it.
      await postEvent(graphId, { id: `${graphId}-new`, description: 'New' }).expect(201);
      kill();
      await boot();
      expect(Object.keys(await liveDescriptions(graphId)).sort()).toEqual([...ids, `${graphId}-new`].sort());
    });

    it('versions what only a store from before the record holds before rebuilding it, and copies it aside first (review 1)', async () => {
      const { graphId, snapshot } = await behindByOne('Legacy behind, with its own');
      kill();
      const legacy = JSON.parse(snapshot) as {
        syncedVersion?: number;
        saveId?: string;
        nodes: Record<string, unknown>;
        nodesByLabel: Record<string, string[]>;
      };
      delete legacy.syncedVersion;
      delete legacy.saveId;
      legacy.nodes['only-live'] = legacyEvent('only-live', 'Only in the live store');
      legacy.nodesByLabel.Event = [...(legacy.nodesByLabel.Event ?? []), 'only-live'];
      await fs.writeFile(liveFile(graphId), JSON.stringify(legacy, null, 2));
      const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      await fs.utimes(liveFile(graphId), longAgo, longAgo);
      await boot();

      expect(Object.keys(await liveDescriptions(graphId)).sort()).toEqual(
        [`${graphId}-first`, `${graphId}-second`, 'only-live'].sort()
      );
      expect(await backupsOf(graphId)).toHaveLength(1);
    });

    it('copies a store aside before rebuilding it (review 1)', async () => {
      const { graphId, snapshot } = await behindByOne('Behind, copied');
      kill();
      await fs.writeFile(liveFile(graphId), snapshot);
      await boot();
      const copies = await backupsOf(graphId);
      expect(copies).toHaveLength(1);
      // The store as it was, with a note of what the repair found.
      const { repair, ...copy } = JSON.parse(
        await fs.readFile(path.join(testDataDir, 'backups', copies[0]), 'utf8')
      ) as Record<string, unknown>;
      expect(copy).toEqual(JSON.parse(snapshot));
      expect(repair).toMatchObject({ reason: expect.any(String), headVersion: 1 });
    });

    it('leaves a current store alone', async () => {
      const graphId = await newGraph('Current');
      await postEvent(graphId, { id: `${graphId}-only`, description: 'Only' }).expect(201);
      const store = await container.graphContextStore.getStore(graphId);
      await store.updateNode(`${graphId}-only`, { description: 'Unversioned, but the store holds the head' });
      kill();
      await boot();
      expect(await liveDescriptions(graphId)).toEqual({
        [`${graphId}-only`]: 'Unversioned, but the store holds the head',
      });
    });
  });

  describe('an atomic transaction that fails puts everything back (review 1)', () => {
    it('restores an arc it deleted even when a later step reused its id', async () => {
      const graphId = await newGraph('Transaction');
      await asKey(request(app).post('/api/arcs'), graphId)
        .send({
          id: 'A',
          name: 'Era',
          start_time: '1800-01-01T00:00:00.000Z',
          end_time: '2000-01-01T00:00:00.000Z',
          level: 0,
        })
        .expect(201);
      const response = await asKey(request(app).post('/api/batch/transaction'), graphId).send({
        graphId,
        atomic: true,
        operations: [
          { type: 'delete_arc', data: { id: 'A' } },
          {
            type: 'create_event',
            data: { id: 'A', description: 'ev', actor: 'x', target: 'y', timestamp: '1900-01-01T00:00:00.000Z' },
          },
          { type: 'update_event', data: { id: 'missing', description: 'z' } },
        ],
      });
      expect(response.status).toBe(400);
      const result = response.body.result as { rollbackPerformed?: boolean; rollbackFailures?: unknown[] };
      expect(result.rollbackPerformed).toBe(true);
      expect(result.rollbackFailures).toBeUndefined();

      const arcs = await asKey(request(app).get('/api/arcs'), graphId).expect(200);
      const arcList = (arcs.body.data ?? arcs.body.arcs ?? arcs.body) as Array<{ id: string }>;
      expect(arcList.map((arc) => arc.id)).toEqual(['A']);
      expect(await liveDescriptions(graphId)).toEqual({});
      const head = await container.graphRepository.checkout(graphId);
      expect(Object.keys(head.arcs)).toEqual(['A']);
      expect(Object.keys(head.events)).toEqual([]);
    });
  });
});
