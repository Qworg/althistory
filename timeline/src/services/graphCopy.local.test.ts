/**
 * Partial graph copies in local mode, end to end through `POST /api/graphs/copy`.
 *
 * In local mode every graph has a store of its own, and the copy service's
 * global session reads none of them: a time-range (or filtered) copy selected
 * nothing, versioned nothing, and was reported `completed` with no nodes. It
 * now selects from the source's own store; the copy job builds the live copy
 * from the version that selection records.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { errorHandler, injectContainer, asRequestHandler, authenticate } from '@/api/middleware';
import { AsyncJob } from '@/models/AsyncJob';
import { GraphCopyService } from './GraphCopyService';
import { runningCopies } from './graphCopyJobs';

const ADMIN_KEY = 'ak_graph_copy_local_admin_key';

describe('partial graph copies in local mode', () => {
  let app: Express;
  let container: Container;
  let testDataDir: string;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'graph-copy-local-'));
    const env: Record<string, string> = {
      LOCAL_EXECUTION_ENABLED: 'true',
      LOCAL_DATA_DIR: testDataDir,
      LOCAL_GRAPH_FILE: 'graph-copy-local.json',
      LOCAL_BACKUP_ENABLED: 'false',
      LOCAL_MAX_MEMORY_MB: '64',
      ADMIN_API_KEY: ADMIN_KEY,
    };
    for (const [name, value] of Object.entries(env)) {
      saved[name] = process.env[name];
      process.env[name] = value;
    }
    const { apiRouter } = await import('@/api/routes');

    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();

    app = express();
    app.use(express.json());
    app.use(injectContainer);
    app.use(asRequestHandler(authenticate));
    app.use('/api', apiRouter);
    app.use(errorHandler);
  });

  afterAll(async () => {
    await cleanupContainer();
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await fs.rm(testDataDir, { recursive: true, force: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const api = () => request(app);

  async function makeSource(name: string): Promise<string> {
    const res = await api().post('/api/graphs').set('X-API-Key', ADMIN_KEY).send({ name }).expect(201);
    return res.body.data.id;
  }

  async function addEvent(graphId: string, timestamp: string, actor = 'A'): Promise<string> {
    const res = await api()
      .post('/api/events')
      .set('X-API-Key', ADMIN_KEY)
      .set('X-Graph-Id', graphId)
      .send({ actor, target: 'B', timestamp, description: `event at ${timestamp}` })
      .expect(201);
    return res.body.data.id;
  }

  async function addArc(graphId: string, start: string, end: string): Promise<string> {
    const res = await api()
      .post('/api/arcs')
      .set('X-API-Key', ADMIN_KEY)
      .set('X-Graph-Id', graphId)
      .send({ name: `arc ${start}`, start_time: start, end_time: end })
      .expect(201);
    return res.body.data.id;
  }

  async function link(graphId: string, cause: string, effect: string): Promise<void> {
    await api()
      .post('/api/causal/link')
      .set('X-API-Key', ADMIN_KEY)
      .set('X-Graph-Id', graphId)
      .send({
        causeEventId: cause,
        effectEventId: effect,
        relationship: { type: 'direct', strength: 0.5, confidence: 0.5, evidence: 'because' },
      })
      .expect(201);
  }

  async function copy(body: Record<string, unknown>): Promise<{ id: string; status: Record<string, unknown> }> {
    const started = await api().post('/api/graphs/copy').set('X-API-Key', ADMIN_KEY).send(body).expect(202);
    const id = started.body.data.id as string;
    for (let attempt = 0; attempt < 500; attempt++) {
      const res = await api().get(`/api/graphs/copy/${id}`).set('X-API-Key', ADMIN_KEY);
      if (res.body.data?.status !== 'in_progress') return { id, status: res.body.data };
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`copy ${id} did not finish`);
  }

  async function contents(graphId: string) {
    const { eventRepository, arcRepository, causalService } = await container.graphScopedRepositories(graphId);
    return {
      events: (await eventRepository.findAll()).map((event) => event.id).sort(),
      arcs: (await arcRepository.findAll()).map((arc) => arc.id).sort(),
      links: (await causalService.getAllRelationships())
        .map((rel) => `${rel.cause_event_id}->${rel.effect_event_id}`)
        .sort(),
    };
  }

  it('copies the events in range, the arcs that overlap it and the links between copied events', async () => {
    const source = await makeSource('range source');
    const e1910 = await addEvent(source, '1910-01-01T00:00:00Z');
    const e1920 = await addEvent(source, '1920-01-01T00:00:00Z');
    const e1990 = await addEvent(source, '1990-01-01T00:00:00Z');
    const inside = await addArc(source, '1900-01-01T00:00:00Z', '1950-12-31T00:00:00Z');
    await addArc(source, '1960-01-01T00:00:00Z', '1970-01-01T00:00:00Z');
    await link(source, e1910, e1920);
    await link(source, e1920, e1990);

    const { id, status } = await copy({
      sourceGraphId: source,
      targetName: 'range copy',
      copyType: 'time_range',
      timeRange: { start: '1900-01-01T00:00:00Z', end: '1950-12-31T00:00:00Z' },
    });

    expect(status).toMatchObject({ status: 'completed', copiedNodes: 3, copiedRelationships: 1 });
    expect(await contents(id)).toEqual({
      events: [e1910, e1920].sort(),
      arcs: [inside],
      links: [`${e1910}->${e1920}`],
    });
  });

  it('selects by the exact moment in deep time, beyond what a Date holds', async () => {
    const source = await makeSource('deep source');
    const early = await addEvent(source, '-300000-06-01T00:00:00Z');
    const later = await addEvent(source, '-200000-01-01T00:00:00Z');
    await addEvent(source, '+400000-01-01T00:00:00Z');
    // Just past the range's end, by a millisecond: only an exact comparison leaves it out.
    await addEvent(source, '-100000-01-01T00:00:00.001Z');
    const arc = await addArc(source, '-500000-01-01T00:00:00Z', '-100000-01-01T00:00:00Z');
    await link(source, early, later);

    const { id, status } = await copy({
      sourceGraphId: source,
      targetName: 'deep copy',
      copyType: 'time_range',
      timeRange: { start: '-500000-01-01T00:00:00Z', end: '-100000-01-01T00:00:00.000Z' },
    });

    expect(status).toMatchObject({ status: 'completed', copiedNodes: 3, copiedRelationships: 1 });
    expect(await contents(id)).toEqual({
      events: [early, later].sort(),
      arcs: [arc],
      links: [`${early}->${later}`],
    });
  });

  it('copies what a filtered copy selects', async () => {
    const source = await makeSource('filter source');
    const mine = await addEvent(source, '1910-01-01T00:00:00Z', 'Mine');
    await addEvent(source, '1920-01-01T00:00:00Z', 'Theirs');

    const { id, status } = await copy({
      sourceGraphId: source,
      targetName: 'filtered copy',
      copyType: 'filtered',
      filter: { actors: ['Mine'] },
    });

    expect(status).toMatchObject({ status: 'completed', copiedNodes: 1 });
    expect((await contents(id)).events).toEqual([mine]);
  });

  it('copies a source whose data predates versions (no head), from its live store', async () => {
    const source = await makeSource('unversioned source');
    const { eventRepository } = await container.graphScopedRepositories(source);
    const event = await eventRepository.create({
      actor: 'A',
      target: 'B',
      timestamp: new Date('1915-01-01T00:00:00Z'),
      description: 'written without a version',
    });
    await eventRepository.create({
      actor: 'A',
      target: 'B',
      timestamp: new Date('1999-01-01T00:00:00Z'),
      description: 'out of range',
    });

    const { id, status } = await copy({
      sourceGraphId: source,
      targetName: 'unversioned copy',
      copyType: 'time_range',
      timeRange: { start: '1900-01-01T00:00:00Z', end: '1950-01-01T00:00:00Z' },
    });

    expect(status).toMatchObject({ status: 'completed', copiedNodes: 1 });
    expect((await contents(id)).events).toEqual([event.id]);
  });

  type Built = Awaited<ReturnType<typeof container.liveStoreSyncService.materialize>>;
  const RANGE = { start: '1900-01-01T00:00:00Z', end: '1950-01-01T00:00:00Z' };

  for (const copyType of ['time_range', 'full'] as const) {
    const body = (source: string, name: string) => ({
      sourceGraphId: source,
      targetName: name,
      copyType,
      ...(copyType === 'time_range' ? { timeRange: RANGE } : {}),
    });

    it(`a ${copyType} copy fails, and keeps nothing, when it holds less than its version and nothing says why`, async () => {
      const source = await makeSource(`short ${copyType} source`);
      await addEvent(source, '1910-01-01T00:00:00Z');
      await addEvent(source, '1920-01-01T00:00:00Z');
      vi.spyOn(container.liveStoreSyncService, 'materialize').mockResolvedValue({
        events: 1,
        arcs: 0,
        relationships: 0,
        skipped: [],
      } as Built);
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const { id, status } = await copy(body(source, `short ${copyType} copy`));

      expect(status.status).toBe('failed');
      expect(await container.graphRepository.exists(id)).toBe(false);
    });

    it(`a ${copyType} copy whose rebuild refused part of its version completes and names what it left out`, async () => {
      const source = await makeSource(`refused ${copyType} source`);
      await addEvent(source, '1910-01-01T00:00:00Z');
      const refused = await addEvent(source, '1920-01-01T00:00:00Z');
      const skipped = [
        { type: 'event' as const, id: refused, reason: 'missing description, actor, target or timestamp' },
      ];
      vi.spyOn(container.liveStoreSyncService, 'materialize').mockResolvedValue({
        events: 1,
        arcs: 0,
        relationships: 0,
        skipped,
      } as Built);
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const { status } = await copy(body(source, `refused ${copyType} copy`));

      expect(status).toMatchObject({ status: 'completed', copiedNodes: 1, skipped });
    });
  }

  describe('a large copy, followed and stopped while it runs (#173)', () => {
    let source: string;

    beforeAll(async () => {
      source = await makeSource('Large');
      await container.graphRepository.commitChanges(
        source,
        {
          added: Array.from({ length: 800 }, (_, i) => ({
            type: 'event' as const,
            id: `large-${i}`,
            data: {
              id: `large-${i}`,
              description: `Event ${i}`,
              actor: 'A',
              target: 'B',
              timestamp: '1900-01-01T00:00:00.000Z',
            },
          })),
          modified: [],
          deleted: [],
        },
        'import'
      );
      await container.liveStoreSyncService.materialize(source);
    });

    const start = async (): Promise<string> =>
      (
        await api()
          .post('/api/graphs/copy')
          .set('X-API-Key', ADMIN_KEY)
          .send({ sourceGraphId: source, targetName: 'Copy' })
          .expect(202)
      ).body.data.id;
    const poll = async (id: string) =>
      (await api().get(`/api/graphs/copy/${id}`).set('X-API-Key', ADMIN_KEY).expect(200)).body.data;

    // Both tests follow the copy itself, by each value it reports and by its own end. Asking
    // the API every few milliseconds missed values, and slowed the copy down, on a busy machine.
    it('reports how far it is while it versions and while it builds the copy', async () => {
      const updateProgress = vi.spyOn(AsyncJob.prototype, 'updateProgress');
      const id = await start();
      await Promise.all(runningCopies());
      expect((await poll(id)).status).toBe('completed');
      const seen = updateProgress.mock.calls.map(([progress]) => progress);
      expect(seen.some((progress) => progress > 0 && progress < 50)).toBe(true);
      expect(seen.some((progress) => progress >= 50 && progress < 99)).toBe(true);
      expect(seen).toEqual([...seen].sort((a, b) => a - b));
    }, 120_000);

    it.each([
      ['its version', 10],
      ['its live store', 55],
    ])(
      'stops while it writes %s, and keeps nothing',
      async (_step, at) => {
        const update = AsyncJob.prototype.updateProgress;
        const reached = new Promise<void>((resolve) => {
          vi.spyOn(AsyncJob.prototype, 'updateProgress').mockImplementation(function (this: AsyncJob, progress) {
            update.call(this, progress);
            if (progress >= at) resolve();
          });
        });
        const id = await start();
        await Promise.race([reached, Promise.all(runningCopies())]);
        const status = await poll(id);
        expect(status.status).toBe('in_progress');
        expect(status.progress).toBeGreaterThanOrEqual(at);
        await api().post(`/api/graphs/copy/${id}/cancel`).set('X-API-Key', ADMIN_KEY).expect(202);
        await Promise.all(runningCopies());
        expect((await poll(id)).status).toBe('cancelled');
        expect(await container.graphRepository.exists(id)).toBe(false);
        const files = await fs.readdir(path.join(testDataDir, 'graphs-live'));
        expect(files).toContain(`${source}.json`);
        expect(files.filter((file) => file.startsWith(id))).toEqual([]);
      },
      120_000
    );
  });

  it('a partial copy called with no step to record its version fails rather than report an empty success', async () => {
    const source = await makeSource('direct source');
    await addEvent(source, '1910-01-01T00:00:00Z');
    const service = new GraphCopyService(undefined, {
      liveRepositories: (graphId) => container.graphScopedRepositories(graphId),
    });

    const result = await service.copyByTimeRange(
      source,
      { start: new Date('1900-01-01T00:00:00Z'), end: new Date('1950-01-01T00:00:00Z') },
      'nowhere'
    );

    expect(result.success).toBe(false);
    expect(result.errors?.join(' ')).toContain('beforeCopy');
  });
});
