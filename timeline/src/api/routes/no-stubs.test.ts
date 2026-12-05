import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express, { Request, Response, NextFunction } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { causalRoutes } from './causal';
import { temporalRoutes } from './temporal';
import { inferenceRoutes } from './inference';
import { errorHandler } from '@/api/middleware';
import { Container } from '@/container';
import { LocalDatabaseManager } from '@/utils/database';
import { LocalGraphStore } from '@/utils/LocalGraphStore';
import { AppConfig } from '@/utils/config';
import type { Event } from '@/models/Event';
import type { WorldCalendarSet } from '@althistory/calendar';

/**
 * The documented routes that used to answer `success: true` with empty or
 * placeholder data (#83), against a real local store: each now either does
 * its work or answers 501.
 */
vi.mock('@/api/middleware', async () => {
  const actual = await vi.importActual('@/api/middleware');
  return {
    ...actual,
    resolveGraphContext: () => (req: Request, _res: Response, next: NextFunction) => {
      req.graphId = req.get('X-Graph-Id') ?? 'graph-a';
      next();
    },
  };
});

function createConfig(dataDirectory: string): AppConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    nodeEnv: 'test',
    database: {
      neo4j: { uri: 'bolt://localhost:7687', username: 'neo4j', password: 'password' },
      redis: { host: 'localhost', port: 6379 },
    },
    performance: { queryTimeoutMs: 2000, maxQueryResults: 10000, cacheExpirationMs: 300000 },
    cloudState: { singleReplicaAcknowledged: true },
    apiAuth: { required: false },
    localExecution: {
      enabled: true,
      dataDirectory,
      graphFile: 'unscoped-graph.json',
      cacheSize: 1000,
      persistenceInterval: 30000,
      backupEnabled: false,
      backupInterval: 300000,
      maxMemoryUsage: 512,
    },
  };
}

const link = { weight: 0.6, confidence: 0.8, evidence: 'Recorded', relationship_type: 'direct' as const };

describe('routes that used to be stubs (#83)', () => {
  let testDir: string;
  let container: Container;
  let app: express.Express;
  let first: Event;
  let second: Event;
  let third: Event;
  const originalBackupSetting = process.env.LOCAL_BACKUP_ENABLED;

  beforeEach(async () => {
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'no-stubs-'));
    container = new Container(
      new LocalDatabaseManager(new LocalGraphStore({ dataFile: path.join(testDir, 'unscoped.json') })),
      createConfig(testDir)
    );
    app = express();
    app.use(express.json());
    app.use((req: Request, _res: Response, next: NextFunction) => {
      req.requestId = 'test-request-id';
      req.container = container;
      next();
    });
    app.use('/api/causal', causalRoutes);
    app.use('/api/temporal', temporalRoutes);
    app.use('/api/inference', inferenceRoutes);
    app.use(errorHandler);

    const { eventRepository, causalService } = await container.graphScopedRepositories('graph-a');
    first = await eventRepository.create({
      description: 'First',
      actor: 'Rome',
      target: 'Carthage',
      timestamp: new Date('1900-01-01T00:00:00Z'),
    });
    second = await eventRepository.create({
      description: 'Second',
      actor: 'Carthage',
      target: 'Rome',
      timestamp: new Date('1900-01-08T00:00:00Z'),
    });
    third = await eventRepository.create({
      description: 'Third',
      actor: 'Rome',
      target: 'Carthage',
      timestamp: new Date('1900-01-15T00:00:00Z'),
    });
    await causalService.createCausalLink(first, second, link);
    await causalService.createCausalLink(second, third, link);
  });

  afterEach(async () => {
    await container.cleanup();
    await fs.rm(testDir, { recursive: true, force: true });
    if (originalBackupSetting === undefined) delete process.env.LOCAL_BACKUP_ENABLED;
    else process.env.LOCAL_BACKUP_ENABLED = originalBackupSetting;
  });

  it('GET /causal/relationships/:eventId answers the links the event is in', async () => {
    const both = await request(app).get(`/api/causal/relationships/${second.id}`).expect(200);
    const { asCause, asEffect } = both.body.data.relationships;
    expect(asCause.map((l: { effect_event_id: string }) => l.effect_event_id)).toEqual([third.id]);
    expect(asEffect.map((l: { cause_event_id: string }) => l.cause_event_id)).toEqual([first.id]);
    expect(both.body.data.relationships.note).toBeUndefined();

    const causes = await request(app)
      .get(`/api/causal/relationships/${second.id}`)
      .query({ direction: 'cause' })
      .expect(200);
    expect(causes.body.data.relationships.asCause).toHaveLength(1);
    expect(causes.body.data.relationships.asEffect).toEqual([]);
  });

  it('GET /temporal/constraints finds a link whose cause follows its effect', async () => {
    const clean = await request(app).get('/api/temporal/constraints').expect(200);
    expect(clean.body.data).toMatchObject({ valid: true, violationCount: 0, checked: { events: 3, relationships: 2 } });

    // Moved after its effect: data the write rules would refuse, as a rebuild can keep it.
    const { eventRepository } = await container.graphScopedRepositories('graph-a');
    await eventRepository.update(first.id, { timestamp: new Date('1900-02-01T00:00:00Z') });

    const broken = await request(app).get('/api/temporal/constraints').query({ includeDetails: 'true' }).expect(200);
    expect(broken.body.data.valid).toBe(false);
    expect(broken.body.data.violations).toEqual([
      expect.objectContaining({ rule: 'causal_order', entityType: 'relationship', details: expect.any(Object) }),
    ]);
  });

  it('GET /temporal/density gives the density in the unit asked for', async () => {
    const range = { startTime: '1900-01-01T00:00:00Z', endTime: '1900-01-29T00:00:00Z' };
    const perWeek = await request(app)
      .get('/api/temporal/density')
      .query({ ...range, granularity: 'week' })
      .expect(200);
    expect(perWeek.body.data.eventCount).toBe(3);
    expect(perWeek.body.data.eventDensity).toBeCloseTo(0.75);
    expect(perWeek.body.data.densityUnit).toBe('events per week');
    const perDay = await request(app)
      .get('/api/temporal/density')
      .query({ ...range, granularity: 'day' })
      .expect(200);
    expect(perDay.body.data.eventDensity).toBeCloseTo(3 / 28);
  });

  it("GET /temporal/density counts a world's own days and months in a graph with world calendars", async () => {
    // Days of 30 hours; twelve months of 30 days and five festival days: a year of 365 days of 30 hours.
    const calendar: WorldCalendarSet = {
      version: 2,
      dayLength: 30 * 3600,
      primary: 'reckoning',
      calendars: [
        {
          id: 'reckoning',
          name: 'the Reckoning',
          parts: [
            ...Array.from({ length: 12 }, (_, i) => ({ name: `Month ${i + 1}`, days: 30 })),
            { name: 'The Drowned Days', days: 5, intercalary: true },
          ],
          epoch: 0,
          eras: [{ label: 'AR', from: 1 }],
          time: { hoursPerDay: 20, minutesPerHour: 100, secondsPerMinute: 100 },
        },
      ],
    };
    const world = await container.graphRepository.create({ name: 'A world', calendar });
    const { eventRepository } = await container.graphScopedRepositories(world.id);
    for (const hour of ['01', '20']) {
      await eventRepository.create({
        description: `At ${hour}`,
        actor: 'A',
        target: 'B',
        timestamp: new Date(`1900-01-01T${hour}:00:00Z`),
      });
    }
    // Sixty hours: two of the world's days, not two and a half.
    const range = { startTime: '1900-01-01T00:00:00Z', endTime: '1900-01-03T12:00:00Z' };
    const perDay = await request(app)
      .get('/api/temporal/density')
      .set('X-Graph-Id', world.id)
      .query({ ...range, granularity: 'day' })
      .expect(200);
    expect(perDay.body.data.eventCount).toBe(2);
    expect(perDay.body.data.eventDensity).toBeCloseTo(1);
    const perMonth = await request(app)
      .get('/api/temporal/density')
      .set('X-Graph-Id', world.id)
      .query({ ...range, granularity: 'month' })
      .expect(200);
    expect(perMonth.body.data.eventDensity).toBeCloseTo(365 / 13);
  });

  it('GET /inference/actor-relationships counts the interactions of each pair', async () => {
    const response = await request(app)
      .get('/api/inference/actor-relationships')
      .query({ actors: ['Rome', 'Carthage'], minInteractions: '1' })
      .expect(200);
    expect(response.body.data.interactions).toBe(3);
    expect(response.body.data.pairs).toEqual([{ actors: ['Carthage', 'Rome'], interactions: 3, strength: 1 }]);
    expect(response.body.data.note).toBeUndefined();

    const ranged = await request(app)
      .get('/api/inference/actor-relationships')
      .query({
        actors: JSON.stringify(['Rome', 'Carthage']),
        startTime: '1900-01-05T00:00:00Z',
        endTime: '1900-01-31T00:00:00Z',
      })
      .expect(200);
    expect(ranged.body.data.interactions).toBe(2);
  });

  it('GET /inference/actor-relationships takes either bound alone, and refuses a reversed range', async () => {
    const from = await request(app)
      .get('/api/inference/actor-relationships')
      .query({ actors: ['Rome', 'Carthage'], startTime: '1900-01-05T00:00:00Z' })
      .expect(200);
    expect(from.body.data.interactions).toBe(2);
    const until = await request(app)
      .get('/api/inference/actor-relationships')
      .query({ actors: ['Rome', 'Carthage'], endTime: '1900-01-05T00:00:00Z' })
      .expect(200);
    expect(until.body.data.interactions).toBe(1);
    const reversed = await request(app)
      .get('/api/inference/actor-relationships')
      .query({ actors: ['Rome', 'Carthage'], startTime: '1900-01-31T00:00:00Z', endTime: '1900-01-01T00:00:00Z' })
      .expect(400);
    expect(reversed.body.error.message).toMatch(/startTime must be before endTime/);
    await request(app)
      .get('/api/inference/actor-relationships')
      .query({
        actors: ['Rome', 'Carthage'],
        timeRange: JSON.stringify({ startTime: '1900-01-31', endTime: '1900-01-01' }),
      })
      .expect(400);
    // Equal bounds are an empty range in either form, as at GET /api/events.
    const same = '1900-01-08T00:00:00Z';
    await request(app)
      .get('/api/inference/actor-relationships')
      .query({ actors: ['Rome', 'Carthage'], startTime: same, endTime: same })
      .expect(400);
    const legacy = await request(app)
      .get('/api/inference/actor-relationships')
      .query({ actors: ['Rome', 'Carthage'], timeRange: JSON.stringify({ startTime: same, endTime: same }) })
      .expect(400);
    expect(legacy.body.error.message).toMatch(/startTime must be before endTime/);
  });

  it("GET /inference/actor-relationships gives a pair's strength over the pair's own events, whoever else is named", async () => {
    const { eventRepository } = await container.graphScopedRepositories('graph-a');
    await eventRepository.create({
      description: 'Elsewhere',
      actor: 'Numidia',
      target: 'Gaul',
      timestamp: new Date('1900-01-20T00:00:00Z'),
    });
    const ask = async (actors: string[]) =>
      (await request(app).get('/api/inference/actor-relationships').query({ actors }).expect(200)).body.data;
    const two = await ask(['Rome', 'Carthage']);
    const three = await ask(['Rome', 'Carthage', 'Numidia']);
    expect(two.pairs).toEqual([{ actors: ['Carthage', 'Rome'], interactions: 3, strength: 1 }]);
    // Naming Numidia adds its event to the count, not to the Rome-Carthage pair's denominator.
    expect(three.interactions).toBe(4);
    expect(three.pairs).toEqual(two.pairs);

    // An event of Rome's with someone else does weaken the pair.
    await eventRepository.create({
      description: 'Aside',
      actor: 'Rome',
      target: 'Gaul',
      timestamp: new Date('1900-01-21T00:00:00Z'),
    });
    expect((await ask(['Rome', 'Carthage'])).pairs[0].strength).toBeCloseTo(3 / 4);
  });

  it('answers 501 for anomaly detection and prediction', async () => {
    const anomalies = await request(app).get('/api/inference/anomalies').expect(501);
    expect(anomalies.body.error.message).toMatch(/not implemented/);
    await request(app).post('/api/inference/predict').send({}).expect(501);
  });

  it('POST /inference/analyze-clusters takes { start, end } as well as { startTime, endTime }', async () => {
    const spelled = { start: '1900-01-01T00:00:00Z', end: '1900-01-31T00:00:00Z' };
    const a = await request(app).post('/api/inference/analyze-clusters').send({ timeRange: spelled }).expect(200);
    const b = await request(app)
      .post('/api/inference/analyze-clusters')
      .send({ timeRange: { startTime: spelled.start, endTime: spelled.end } })
      .expect(200);
    expect(a.body.data.eventCount).toBe(3);
    expect(b.body.data.eventCount).toBe(3);
  });

  it('refuses a body time range whose start is not before its end, as the query forms do', async () => {
    const same = '1900-01-08T00:00:00Z';
    for (const route of ['/api/inference/analyze-clusters', '/api/inference/detect-patterns']) {
      for (const timeRange of [
        { startTime: '1900-01-31T00:00:00Z', endTime: '1900-01-01T00:00:00Z' },
        { start: same, end: same },
      ]) {
        const refused = await request(app).post(route).send({ timeRange }).expect(400);
        expect(refused.body.error.message, route).toMatch(/startTime must be before endTime/);
      }
    }
  });
});
