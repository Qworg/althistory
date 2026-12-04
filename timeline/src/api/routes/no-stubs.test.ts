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
      req.graphId = 'graph-a';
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
    first = await eventRepository.create({ description: 'First', actor: 'Rome', target: 'Carthage', timestamp: new Date('1900-01-01T00:00:00Z') });
    second = await eventRepository.create({ description: 'Second', actor: 'Carthage', target: 'Rome', timestamp: new Date('1900-01-08T00:00:00Z') });
    third = await eventRepository.create({ description: 'Third', actor: 'Rome', target: 'Carthage', timestamp: new Date('1900-01-15T00:00:00Z') });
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

    const causes = await request(app).get(`/api/causal/relationships/${second.id}`).query({ direction: 'cause' }).expect(200);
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
    const perWeek = await request(app).get('/api/temporal/density').query({ ...range, granularity: 'week' }).expect(200);
    expect(perWeek.body.data.eventCount).toBe(3);
    expect(perWeek.body.data.eventDensity).toBeCloseTo(0.75);
    expect(perWeek.body.data.densityUnit).toBe('events per week');
    const perDay = await request(app).get('/api/temporal/density').query({ ...range, granularity: 'day' }).expect(200);
    expect(perDay.body.data.eventDensity).toBeCloseTo(3 / 28);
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
      .query({ actors: JSON.stringify(['Rome', 'Carthage']), startTime: '1900-01-05T00:00:00Z', endTime: '1900-01-31T00:00:00Z' })
      .expect(200);
    expect(ranged.body.data.interactions).toBe(2);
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
});
