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
import { toInstant } from '@althistory/calendar';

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

  it('takes a repeated actor or target as any of them, and echoes the list (#106)', async () => {
    const actors = await request(app).get('/api/events?actor=Solo&actor=Other&limit=10').expect(200);
    expect(descriptions(actors.body)).toEqual(['One', 'Two', 'Three', 'Four']);
    expect(actors.body.filters.actor).toEqual(['Solo', 'Other']);

    // The `actor[]=` some clients write reads the same.
    const brackets = await request(app).get('/api/events?target[]=T1&target[]=T3').expect(200);
    expect(descriptions(brackets.body)).toEqual(['One', 'Four']);
    expect(brackets.body.pagination.total).toBe(2);

    const one = await request(app).get('/api/events?actor=Solo').expect(200);
    expect(one.body.filters.actor).toBe('Solo');
  });

  it('finds the events involving a name, on either side (#106)', async () => {
    const response = await request(app).get('/api/events?involving=T2&involving=Solo').expect(200);
    expect(descriptions(response.body)).toEqual(['One', 'Two', 'Three']);
    expect(response.body.pagination.total).toBe(3);
    expect(response.body.filters.involving).toEqual(['T2', 'Solo']);
  });

  it('searches the description, the actor and the target, in any case (#106)', async () => {
    const description = await request(app).get('/api/events').query({ q: 'tHRe' }).expect(200);
    expect(descriptions(description.body)).toEqual(['Three']);
    expect(description.body.filters.q).toBe('tHRe');

    const actor = await request(app).get('/api/events').query({ q: 'solo' }).expect(200);
    expect(descriptions(actor.body)).toEqual(['One']);

    const target = await request(app).get('/api/events').query({ q: ' t3 ' }).expect(200);
    expect(descriptions(target.body)).toEqual(['Four']);

    // With the other filters, together, and counted the same.
    const both = await request(app)
      .get('/api/events')
      .query({ q: 'o', actor: 'Other', endTime: '1903-06-01' })
      .expect(200);
    expect(descriptions(both.body)).toEqual(['Two', 'Three']);
    const count = await request(app).get('/api/events/stats/count').query({ q: 'o', actor: 'Other' }).expect(200);
    expect(count.body.data.count).toBe(3);

    const none = await request(app).get('/api/events').query({ q: 'nowhere' }).expect(200);
    expect(none.body.pagination).toMatchObject({ total: 0, hasMore: false });
  });

  it('refuses a search or a bound given twice, and a list of more than 100 names', async () => {
    await request(app).get('/api/events?q=a&q=b').expect(400);
    await request(app).get('/api/events?startTime=1900-01-01&startTime=1901-01-01').expect(400);
    const many = Array.from({ length: 101 }, (_, i) => `actor=A${i}`).join('&');
    const refused = await request(app).get(`/api/events?${many}`).expect(400);
    expect(refused.body.error.message).toMatch(/at most 100/);
    await request(app).get('/api/events?actor[name]=x').expect(400);
  });

  it('lists the names, the most involved first, with their sides and span (#106)', async () => {
    const response = await request(app).get('/api/events/stats/actors').expect(200);
    expect(response.body.data.map((a: { name: string }) => a.name)).toEqual(['Other', 'T2', 'Solo', 'T1', 'T3']);
    expect(response.body.data[0]).toMatchObject({
      name: 'Other',
      events: 3,
      asActor: 3,
      asTarget: 0,
      first: '1902-01-01T00:00:00.000Z',
      last: '1904-01-01T00:00:00.000Z',
    });
    expect(response.body.pagination).toMatchObject({ total: 5, hasMore: false });

    const page = await request(app).get('/api/events/stats/actors').query({ limit: 2, offset: 1 }).expect(200);
    expect(page.body.data.map((a: { name: string }) => a.name)).toEqual(['T2', 'Solo']);
    expect(page.body.pagination).toMatchObject({ total: 5, hasMore: true });

    const searched = await request(app).get('/api/events/stats/actors').query({ q: 't' }).expect(200);
    expect(searched.body.data.map((a: { name: string }) => a.name)).toEqual(['Other', 'T2', 'T1', 'T3']);
  });

  it('trims the names it is given, as stored names are (#106)', async () => {
    const response = await request(app).get('/api/events').query({ actor: ' Solo ', involving: 'T1 ' }).expect(200);
    expect(descriptions(response.body)).toEqual(['One']);
    expect(response.body.filters.actor).toBe('Solo');
  });

  it('takes a range whose bounds are one instant: the events at it (#106)', async () => {
    const response = await request(app)
      .get('/api/events')
      .query({ startTime: '1902-01-01T00:00:00.000Z', endTime: '1902-01-01T00:00:00.000Z' })
      .expect(200);
    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0].timestamp).toBe('1902-01-01T00:00:00.000Z');
    // A range that runs backwards is still refused.
    await request(app)
      .get('/api/events')
      .query({ startTime: '1902-01-02T00:00:00.000Z', endTime: '1902-01-01T00:00:00.000Z' })
      .expect(400);
  });

  it('looks up names exactly in /stats/actors, however involved they are (#106)', async () => {
    const response = await request(app)
      .get('/api/events/stats/actors')
      .query({ name: ['T3', 'Solo'], limit: 1 })
      .expect(200);
    // Only the exact names (not `Other`, which holds a `t`), the most involved first.
    expect(response.body.data.map((a: { name: string }) => a.name)).toEqual(['Solo']);
    expect(response.body.pagination).toMatchObject({ total: 2, hasMore: true });
    expect(response.body.filters.name).toEqual(['T3', 'Solo']);

    const none = await request(app).get('/api/events/stats/actors').query({ name: 'T' }).expect(200);
    expect(none.body.data).toEqual([]);
  });

  it('counts the events by period with the same filters, from the first match to the last (#171)', async () => {
    const all = await request(app).get('/api/events/stats/periods').query({ periods: 3 }).expect(200);
    // 1901 to 1904 in three: 365 days each, and a millisecond so that the last event falls in the last.
    expect(all.body.data).toEqual({
      total: 4,
      first: '1901-01-01T00:00:00.000Z',
      last: '1904-01-01T00:00:00.000Z',
      periods: [
        { start: '1901-01-01T00:00:00.000Z', end: '1902-01-01T00:00:00.001Z', count: 2 },
        { start: '1902-01-01T00:00:00.001Z', end: '1903-01-01T00:00:00.002Z', count: 1 },
        { start: '1903-01-01T00:00:00.002Z', end: '1904-01-01T00:00:00.003Z', count: 1 },
      ],
    });
    // A period with none is left out; one event is one period of a millisecond.
    const ends = await request(app)
      .get('/api/events/stats/periods')
      .query({ periods: 1000, actor: ['Solo', 'Other'], target: ['T1', 'T3'] })
      .expect(200);
    expect(ends.body.data).toMatchObject({ total: 2, periods: [{ count: 1 }, { count: 1 }] });
    expect(ends.body.filters).toMatchObject({ actor: ['Solo', 'Other'], target: ['T1', 'T3'] });
    const one = await request(app).get('/api/events/stats/periods').query({ q: 'one' }).expect(200);
    expect(one.body.data.periods).toEqual([
      { start: '1901-01-01T00:00:00.000Z', end: '1901-01-01T00:00:00.001Z', count: 1 },
    ]);
    const none = await request(app).get('/api/events/stats/periods').query({ q: 'nothing at all' }).expect(200);
    expect(none.body.data).toEqual({ total: 0, first: null, last: null, periods: [] });
    for (const periods of ['0', '1001', '2.5', 'many']) {
      await request(app).get('/api/events/stats/periods').query({ periods }).expect(400);
    }
  });

  it('counts periods beyond a Date’s range, over the whole of the axis (#171)', async () => {
    const { eventRepository } = await container.graphScopedRepositories('graph-a');
    for (const year of ['-280000000', '+280000000']) {
      await eventRepository.create({
        description: 'Deep',
        actor: 'Deep',
        target: 'Deep',
        timestamp: toInstant(`${year}-01-01T00:00:00.000Z`),
      });
    }
    const { body } = await request(app).get('/api/events/stats/periods').query({ periods: 3 }).expect(200);
    expect(body.data.periods.map((p: { count: number }) => p.count)).toEqual([1, 4, 1]);
    expect(body.data.first).toBe('-280000000-01-01T00:00:00.000Z');
    expect(body.data.periods[2].end >= body.data.last).toBe(true);
  });

  it('answers events spread evenly over all that match, the first and the last among them (#171)', async () => {
    const spread = await request(app).get('/api/events').query({ spread: 'true', limit: 2 }).expect(200);
    expect(descriptions(spread.body)).toEqual(['One', 'Four']);
    expect(spread.body.pagination).toEqual({ limit: 2, offset: 0, total: 4, hasMore: false });
    const three = await request(app).get('/api/events').query({ spread: 'true', limit: 3, actor: 'Other' }).expect(200);
    expect(descriptions(three.body)).toEqual(['Two', 'Three', 'Four']);
    await request(app).get('/api/events').query({ spread: 'true', offset: 1 }).expect(400);
    await request(app).get('/api/events').query({ spread: 'yes' }).expect(400);
  });

  it('counts with the same filters in /stats/count', async () => {
    const response = await request(app)
      .get('/api/events/stats/count')
      .query({ target: 'T2', startTime: '1902-06-01' })
      .expect(200);
    expect(response.body.data.count).toBe(1);
  });
});
