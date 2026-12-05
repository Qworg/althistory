import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express, { Request, Response, NextFunction } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { batchRoutes } from './batch';
import { errorHandler } from '@/api/middleware';
import { Container } from '@/container';
import { LocalDatabaseManager } from '@/utils/database';
import { LocalGraphStore } from '@/utils/LocalGraphStore';
import { AppConfig } from '@/utils/config';
import { TEXT_LIMITS } from '@/utils/inputLimits';

/**
 * The batch routes against a real local store (batch.test.ts mocks the
 * services): the length limit on a link's evidence, the error envelope, and
 * an arc's level derived from its parent, at both batch doors.
 */
vi.mock('@/api/middleware', async () => {
  const actual = await vi.importActual('@/api/middleware');
  const pass = (_req: Request, _res: Response, next: NextFunction) => next();
  return {
    ...actual,
    authenticate: (req: Request, _res: Response, next: NextFunction) => {
      (req as unknown as { apiKey: unknown }).apiKey = {
        id: 'test-key-id',
        hasPermission: () => true,
        hasAnyPermission: () => true,
        canAccessGraph: () => true,
        rateLimit: { requestsPerMinute: 1000, requestsPerHour: 10000, requestsPerDay: 100000, batchSizeLimit: 1000 },
      };
      next();
    },
    requireAuth: pass,
    authorize: () => pass,
    rateLimit: () => pass,
    authorizeGraphAccess: () => pass,
    resolveGraphContext: () => (req: Request, _res: Response, next: NextFunction) => {
      req.graphId = req.get('X-Graph-Id') ?? '';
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

describe('batch writes against a real store', () => {
  let testDir: string;
  let container: Container;
  let app: express.Express;
  let graphId: string;
  const originalBackupSetting = process.env.LOCAL_BACKUP_ENABLED;

  beforeEach(async () => {
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'batch-store-'));
    container = new Container(
      new LocalDatabaseManager(new LocalGraphStore({ dataFile: path.join(testDir, 'unscoped.json') })),
      createConfig(testDir)
    );
    graphId = (await container.graphRepository.create({ name: 'Batches' })).id;
    app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use((req: Request, _res: Response, next: NextFunction) => {
      req.requestId = 'test-request-id';
      req.container = container;
      next();
    });
    app.use('/api/batch', batchRoutes);
    app.use(errorHandler);
  });

  afterEach(async () => {
    await container.cleanup();
    await fs.rm(testDir, { recursive: true, force: true });
    if (originalBackupSetting === undefined) delete process.env.LOCAL_BACKUP_ENABLED;
    else process.env.LOCAL_BACKUP_ENABLED = originalBackupSetting;
  });

  const post = (url: string, body: unknown) =>
    request(app)
      .post(url)
      .set('X-Graph-Id', graphId)
      .send(body as object);
  const scoped = () => container.graphScopedRepositories(graphId);
  const twoEvents = async () => {
    const { eventRepository } = await scoped();
    const cause = await eventRepository.create({
      description: 'Cause',
      actor: 'A',
      target: 'B',
      timestamp: new Date('1914-06-28T00:00:00Z'),
    });
    const effect = await eventRepository.create({
      description: 'Effect',
      actor: 'B',
      target: 'C',
      timestamp: new Date('1914-07-28T00:00:00Z'),
    });
    return { cause, effect };
  };
  const tooLong = 'e'.repeat(TEXT_LIMITS.evidence + 1);

  it('refuses a batch of links whose evidence is over its limit, whole, in the error envelope (#86, #116)', async () => {
    const { cause, effect } = await twoEvents();
    const link = { cause_event_id: cause.id, effect_event_id: effect.id, weight: 0.5, confidence: 0.5 };
    const refused = await post('/api/batch/relationships', {
      relationships: [
        { ...link, evidence: 'Seen' },
        { ...link, evidence: tooLong },
      ],
    }).expect(400);
    expect(refused.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      path: '/api/batch/relationships',
      requestId: 'test-request-id',
      details: { failedIndex: 1 },
    });
    expect(refused.body.error.message).toMatch(/relationships\[1\]: evidence is \d+ characters long/);
    expect(typeof refused.body.error.timestamp).toBe('string');
    expect(refused.body.error.details.timestamp).toBeUndefined();

    // Nothing was written, not even the first link.
    const { causalService } = await scoped();
    expect(await causalService.getAllRelationships()).toEqual([]);
  });

  it('refuses a transaction whose link evidence is over its limit before any operation runs (#86)', async () => {
    const { cause, effect } = await twoEvents();
    const refused = await post('/api/batch/transaction', {
      operations: [
        {
          type: 'create_event',
          data: { description: 'Made first', actor: 'A', target: 'B', timestamp: '1914-08-01T00:00:00Z' },
        },
        {
          type: 'create_relationship',
          data: {
            cause_event_id: cause.id,
            effect_event_id: effect.id,
            weight: 0.5,
            confidence: 0.5,
            evidence: tooLong,
          },
        },
      ],
    }).expect(400);
    expect(refused.body.error.message).toMatch(/operations\[1\]: evidence is \d+ characters long/);
    expect(refused.body.error.path).toBe('/api/batch/transaction');

    const { eventRepository, causalService } = await scoped();
    expect((await eventRepository.findAll()).map((event) => event.description).sort()).toEqual(['Cause', 'Effect']);
    expect(await causalService.getAllRelationships()).toEqual([]);
  });

  it("derives each arc's level from its parent, a child before its parent, with no level given", async () => {
    const response = await post('/api/batch/arcs', {
      arcs: [
        {
          id: 'arc-decade',
          name: 'Decade',
          start_time: '1910-01-01T00:00:00Z',
          end_time: '1919-12-31T00:00:00Z',
          parent_arc_id: 'arc-age',
        },
        { id: 'arc-age', name: 'Age', start_time: '1900-01-01T00:00:00Z', end_time: '1999-12-31T00:00:00Z' },
        {
          id: 'arc-year',
          name: 'Year',
          start_time: '1914-01-01T00:00:00Z',
          end_time: '1914-12-31T00:00:00Z',
          parent_arc_id: 'arc-decade',
        },
      ],
    }).expect(201);
    expect(response.body.created).toHaveLength(3);

    const { arcRepository } = await scoped();
    const levels = Object.fromEntries((await arcRepository.findAll()).map((arc) => [arc.id, arc.level]));
    expect(levels).toEqual({ 'arc-age': 0, 'arc-decade': 1, 'arc-year': 2 });
  });

  it('gives a child without an id, sent before its parent, the level below it, at both batch doors', async () => {
    const levelsByName = async () => {
      const { arcRepository } = await scoped();
      return Object.fromEntries((await arcRepository.findAll()).map((arc) => [arc.name, arc.level]));
    };
    await post('/api/batch/arcs', {
      arcs: [
        {
          name: 'Decade',
          start_time: '1910-01-01T00:00:00Z',
          end_time: '1919-12-31T00:00:00Z',
          parent_arc_id: 'arc-age',
        },
        { id: 'arc-age', name: 'Age', start_time: '1900-01-01T00:00:00Z', end_time: '1999-12-31T00:00:00Z' },
      ],
    }).expect(201);
    expect(await levelsByName()).toEqual({ Age: 0, Decade: 1 });

    await post('/api/batch/transaction', {
      operations: [
        {
          type: 'create_arc',
          data: {
            name: 'Year',
            start_time: '1914-01-01T00:00:00Z',
            end_time: '1914-12-31T00:00:00Z',
            parent_arc_id: 'arc-war',
          },
        },
        {
          type: 'create_arc',
          data: {
            id: 'arc-war',
            name: 'War',
            start_time: '1914-01-01T00:00:00Z',
            end_time: '1918-12-31T00:00:00Z',
            parent_arc_id: 'arc-age',
          },
        },
      ],
    }).expect(200);
    expect(await levelsByName()).toEqual({ Age: 0, Decade: 1, War: 1, Year: 2 });
  });

  it("derives an arc's level in a transaction too", async () => {
    await post('/api/batch/transaction', {
      operations: [
        {
          type: 'create_arc',
          data: { id: 'arc-age', name: 'Age', start_time: '1900-01-01T00:00:00Z', end_time: '1999-12-31T00:00:00Z' },
        },
        {
          type: 'create_arc',
          data: {
            id: 'arc-decade',
            name: 'Decade',
            start_time: '1910-01-01T00:00:00Z',
            end_time: '1919-12-31T00:00:00Z',
            parent_arc_id: 'arc-age',
          },
        },
      ],
    }).expect(200);
    const { arcRepository } = await scoped();
    expect((await arcRepository.findById('arc-decade'))?.level).toBe(1);
  });
});
