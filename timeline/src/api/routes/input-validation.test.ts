import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express, { Request, Response, NextFunction } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { eventRoutes } from './events';
import { arcRoutes } from './arcs';
import { causalRoutes } from './causal';
import { errorHandler } from '@/api/middleware';
import { Container } from '@/container';
import { LocalDatabaseManager } from '@/utils/database';
import { LocalGraphStore } from '@/utils/LocalGraphStore';
import { AppConfig } from '@/utils/config';
import { TEXT_LIMITS } from '@/utils/inputLimits';

/**
 * The input gaps of the write and validate routes (#86), against a real local
 * store: each is now a 400 that says what is wrong, and the check route
 * agrees with the write route.
 */
vi.mock('@/api/middleware', async () => {
  const actual = await vi.importActual('@/api/middleware');
  return {
    ...actual,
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

describe('write and validate input (#86)', () => {
  let testDir: string;
  let container: Container;
  let app: express.Express;
  let graphId: string;
  const originalBackupSetting = process.env.LOCAL_BACKUP_ENABLED;

  beforeEach(async () => {
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    testDir = await fs.mkdtemp(path.join(os.tmpdir(), 'input-validation-'));
    container = new Container(
      new LocalDatabaseManager(new LocalGraphStore({ dataFile: path.join(testDir, 'unscoped.json') })),
      createConfig(testDir)
    );
    graphId = (await container.graphRepository.create({ name: 'Inputs' })).id;
    app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use((req: Request, _res: Response, next: NextFunction) => {
      req.requestId = 'test-request-id';
      req.container = container;
      next();
    });
    app.use('/api/events', eventRoutes);
    app.use('/api/arcs', arcRoutes);
    app.use('/api/causal', causalRoutes);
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
  const event = (overrides: Record<string, unknown> = {}) => ({
    description: 'Shots',
    actor: 'A',
    target: 'B',
    timestamp: '1914-06-28',
    ...overrides,
  });

  it('refuses a number as a timestamp, which used to be epoch milliseconds', async () => {
    for (const timestamp of [1776, -6106060800000]) {
      const response = await post('/api/events', event({ timestamp })).expect(400);
      expect(response.body.error.message).toMatch(/a number is not read as a date/);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    }
    await post('/api/arcs', { name: 'Era', start_time: 1776, end_time: '1800' }).expect(400);
    await post('/api/events', event({ timestamp: '1776' })).expect(201);
  });

  it('caps the length of text fields', async () => {
    const response = await post('/api/events', event({ description: 'x'.repeat(2 * 1024 * 1024) })).expect(400);
    expect(response.body.error.message).toMatch(/description is \d+ characters long; the most it may be is/);
    await post('/api/events', event({ actor: 'a'.repeat(TEXT_LIMITS.actor + 1) })).expect(400);
    await post('/api/arcs', { name: 'n'.repeat(TEXT_LIMITS.name + 1), start_time: '1900', end_time: '1950' }).expect(
      400
    );
    await post('/api/events', event({ description: 'x'.repeat(TEXT_LIMITS.description) })).expect(201);

    const created = await post('/api/events', event()).expect(201);
    await request(app)
      .put(`/api/events/${created.body.data.id}`)
      .set('X-Graph-Id', graphId)
      .send({ target: 't'.repeat(TEXT_LIMITS.target + 1) })
      .expect(400);
  });

  it("derives an arc's level from its parent on create, and makes one without a parent a root", async () => {
    const root = await post('/api/arcs', { name: 'Age', start_time: '1900', end_time: '1999' }).expect(201);
    expect(root.body.data.level).toBe(0);
    const child = await post('/api/arcs', {
      name: 'Decade',
      start_time: '1910',
      end_time: '1919',
      parent_arc_id: root.body.data.id,
    }).expect(201);
    expect(child.body.data.level).toBe(1);
    const grandchild = await post('/api/arcs', {
      name: 'Year',
      start_time: '1914',
      end_time: '1914',
      metadata: { parentArcId: child.body.data.id },
    }).expect(201);
    expect(grandchild.body.data.level).toBe(2);
    await post('/api/arcs', {
      name: 'Orphan',
      start_time: '1914',
      end_time: '1914',
      parent_arc_id: 'no-such-arc',
    }).expect(400);
  });

  describe('links', () => {
    let cause: string;
    let effect: string;
    beforeEach(async () => {
      cause = (await post('/api/events', event({ description: 'Cause', timestamp: '1914-06-28' })).expect(201)).body
        .data.id;
      effect = (await post('/api/events', event({ description: 'Effect', timestamp: '1914-07-28' })).expect(201)).body
        .data.id;
    });

    it('refuses an unknown link type rather than storing it as direct', async () => {
      const response = await post('/api/causal/link', {
        causeEventId: cause,
        effectEventId: effect,
        relationship: { type: 'enabling', strength: 0.5, confidence: 0.5, evidence: 'Seen' },
      }).expect(400);
      expect(response.body.error.message).toMatch(/Relationship type must be one of: direct, indirect, contributory/);
      const listed = await request(app).get('/api/causal/relationships').set('X-Graph-Id', graphId).expect(200);
      expect(listed.body.data).toEqual([]);
    });

    it("refuses a new link whose evidence is over its limit (an import's stored text is spared, a request's is not)", async () => {
      const relationship = {
        type: 'direct',
        strength: 0.5,
        confidence: 0.5,
        evidence: 'e'.repeat(TEXT_LIMITS.evidence + 1),
      };
      const response = await post('/api/causal/link', {
        causeEventId: cause,
        effectEventId: effect,
        relationship,
      }).expect(400);
      expect(response.body.error.message).toMatch(/evidence is \d+ characters long/);
    });

    it('checks a link in /causal/validate by the rule /causal/link writes by', async () => {
      const relationship = { type: 'direct', strength: 0.5, confidence: 0.5, evidence: 'Seen' };
      const checked = await post('/api/causal/validate', {
        causeEventId: cause,
        effectEventId: effect,
        relationship,
      }).expect(200);
      expect(checked.body.data.validation).toMatchObject({ isValid: true, errors: [] });
      await post('/api/causal/link', { causeEventId: cause, effectEventId: effect, relationship }).expect(201);

      const stored = { relationship_type: 'indirect', weight: 0.4, confidence: 0.6, evidence: 'Seen' };
      const storedNames = await post('/api/causal/validate', {
        causeEventId: cause,
        effectEventId: effect,
        relationship: stored,
      }).expect(200);
      expect(storedNames.body.data.validation.isValid).toBe(true);

      const bad = await post('/api/causal/validate', {
        causeEventId: cause,
        effectEventId: effect,
        relationship: { type: 'enabling', strength: 2, confidence: 0.5 },
      }).expect(200);
      expect(bad.body.data.validation.isValid).toBe(false);
      expect(bad.body.data.validation.errors.join(' | ')).toMatch(
        /Relationship type must be one of.*strength \(or weight\) must be between 0 and 1.*evidence is required/
      );
    });
  });
});
