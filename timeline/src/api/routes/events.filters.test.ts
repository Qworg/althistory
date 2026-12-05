import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express, { Request, Response, NextFunction } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { eventRoutes } from './events';
import { errorHandler } from '@/api/middleware';
import { Container } from '@/container';
import { LocalDatabaseManager } from '@/utils/database';
import { LocalGraphStore } from '@/utils/LocalGraphStore';
import { AppConfig } from '@/utils/config';

/**
 * `GET /api/events` against a real local store (#77): every filter applies,
 * together, and the total is the count of what the filters match, so a client
 * that follows `pagination.hasMore` stops at the last page.
 */
vi.mock('@/api/middleware', async () => {
  const actual = await vi.importActual('@/api/middleware');
  return {
    ...actual,
    resolveGraphContext: () => (req: Request, res: Response, next: NextFunction) => {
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

describe('GET /api/events filters on a real store', () => {
  let testDir: string;
  let container: Container;
  let app: express.Express;
  const originalBackupSetting = process.env.LOCAL_BACKUP_ENABLED;

  beforeEach(async () => {
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'event-filters-'));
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
    app.use('/api/events', eventRoutes);
    app.use(errorHandler);

    // Four events; one names target T1, one is Solo's.
    const { eventRepository } = await container.graphScopedRepositories('graph-a');
    await eventRepository.create({
      description: 'One',
      actor: 'Solo',
      target: 'T1',
      timestamp: new Date('1901-01-01T00:00:00Z'),
    });
    await eventRepository.create({
      description: 'Two',
      actor: 'Other',
      target: 'T2',
      timestamp: new Date('1902-01-01T00:00:00Z'),
    });
    await eventRepository.create({
      description: 'Three',
      actor: 'Other',
      target: 'T2',
      timestamp: new Date('1903-01-01T00:00:00Z'),
    });
    await eventRepository.create({
      description: 'Four',
      actor: 'Other',
      target: 'T3',
      timestamp: new Date('1904-01-01T00:00:00Z'),
    });
  });

  afterEach(async () => {
    await container.cleanup();
    await fs.rm(testDir, { recursive: true, force: true });
    if (originalBackupSetting === undefined) delete process.env.LOCAL_BACKUP_ENABLED;
    else process.env.LOCAL_BACKUP_ENABLED = originalBackupSetting;
  });

  const descriptions = (body: { data: Array<{ description: string }> }) => body.data.map((e) => e.description);

  it('counts the target filter by its own matches, so hasMore ends', async () => {
    const first = await request(app).get('/api/events').query({ target: 'T1', limit: 1 }).expect(200);
    expect(descriptions(first.body)).toEqual(['One']);
    expect(first.body.pagination).toMatchObject({ total: 1, hasMore: false });

    const second = await request(app).get('/api/events').query({ target: 'T1', limit: 1, offset: 1 }).expect(200);
    expect(second.body.data).toEqual([]);
    expect(second.body.pagination.hasMore).toBe(false);
  });

  it('counts actor plus time range by its own matches', async () => {
    const response = await request(app)
      .get('/api/events')
      .query({ actor: 'Solo', startTime: '1900-01-01', endTime: '1905-01-01' })
      .expect(200);
    expect(descriptions(response.body)).toEqual(['One']);
    expect(response.body.pagination).toMatchObject({ total: 1, hasMore: false });
  });

  it('applies a lone start or end bound, and echoes it', async () => {
    const after = await request(app).get('/api/events').query({ startTime: '1902-06-01' }).expect(200);
    expect(descriptions(after.body)).toEqual(['Three', 'Four']);
    expect(after.body.pagination.total).toBe(2);
    expect(after.body.filters.timeRange).toEqual({ startTime: '1902-06-01', endTime: null });

    const before = await request(app).get('/api/events').query({ endTime: '1902-06-01' }).expect(200);
    expect(descriptions(before.body)).toEqual(['One', 'Two']);
  });

  it('combines actor and target', async () => {
    const none = await request(app).get('/api/events').query({ actor: 'Solo', target: 'T2' }).expect(200);
    expect(none.body.data).toEqual([]);
    expect(none.body.pagination.total).toBe(0);

    const some = await request(app).get('/api/events').query({ actor: 'Other', target: 'T2' }).expect(200);
    expect(descriptions(some.body)).toEqual(['Two', 'Three']);
  });

  it('refuses a bound that is not ISO 8601, alone or in a pair', async () => {
    const alone = await request(app).get('/api/events').query({ startTime: '312' }).expect(400);
    expect(alone.body.error.message).toMatch(/startTime/);
    await request(app).get('/api/events').query({ endTime: 'January 1, 2023' }).expect(400);
    await request(app).get('/api/events/stats/count').query({ startTime: '312' }).expect(400);
  });

  it('refuses a filter given twice', async () => {
    await request(app).get('/api/events?actor=Solo&actor=Other').expect(400);
  });

  it('counts with the same filters in /stats/count', async () => {
    const response = await request(app)
      .get('/api/events/stats/count')
      .query({ target: 'T2', startTime: '1902-06-01' })
      .expect(200);
    expect(response.body.data.count).toBe(1);
  });
});
