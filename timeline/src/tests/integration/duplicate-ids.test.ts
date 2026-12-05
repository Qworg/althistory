/**
 * A create that names an id already in use in the graph (#58), through the
 * HTTP API in local mode: it is refused, never written over what holds the id,
 * whether that is an event or an arc.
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

describe('a create never takes the place of an entity with its id (#58)', () => {
  let app: Express;
  let container: Container;
  let testDataDir: string;
  let key: string;

  beforeAll(async () => {
    testDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'duplicate-ids-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = testDataDir;
    process.env.LOCAL_GRAPH_FILE = 'duplicate-ids-graph.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    app = express();
    app.use(express.json());
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
    key = (
      await container.authService.createApiKey({
        name: 'Duplicate ids',
        permissions: ['read:events', 'write:events', 'read:arcs', 'write:arcs', 'read:graphs', 'write:graphs'],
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

  it('refuses an event with the id of an event, leaving it and its count as they were', async () => {
    const graphId = await newGraph('Duplicate events');
    await postEvent(graphId, { id: 'rubicon', description: 'Caesar crosses the Rubicon' }).expect(201);
    const refused = await postEvent(graphId, {
      id: 'rubicon',
      description: 'dup id',
      timestamp: '1950-01-01T00:00:00.000Z',
    }).expect(400);
    expect(JSON.stringify(refused.body)).toContain('already exists');
    await asKey(request(app).post('/api/batch/events'), graphId).send({
      graphId,
      events: [
        { id: 'rubicon', description: 'dup by batch', actor: 'A', target: 'B', timestamp: '1950-01-01T00:00:00.000Z' },
      ],
    });
    expect(await liveDescriptions(graphId)).toEqual({ rubicon: 'Caesar crosses the Rubicon' });
    expect((await container.graphRepository.getHeadCounts(graphId)).events).toBe(1);
  });

  it('refuses an arc with the id of an event, and the events still read', async () => {
    const graphId = await newGraph('Arc over event');
    await postEvent(graphId, { id: 'shared', description: 'An event' }).expect(201);
    const refused = await asKey(request(app).post('/api/arcs'), graphId)
      .send({
        id: 'shared',
        name: 'An arc',
        start_time: '1800-01-01T00:00:00.000Z',
        end_time: '2000-01-01T00:00:00.000Z',
        level: 0,
      })
      .expect(400);
    expect(JSON.stringify(refused.body)).toContain('An event with the id');
    expect(await liveDescriptions(graphId)).toEqual({ shared: 'An event' });
  });

  it('refuses an event with the id of an arc', async () => {
    const graphId = await newGraph('Event over arc');
    await asKey(request(app).post('/api/arcs'), graphId)
      .send({
        id: 'era',
        name: 'An era',
        start_time: '1800-01-01T00:00:00.000Z',
        end_time: '2000-01-01T00:00:00.000Z',
        level: 0,
      })
      .expect(201);
    const refused = await postEvent(graphId, { id: 'era', description: 'An event' }).expect(400);
    expect(JSON.stringify(refused.body)).toContain('An arc with the id');
    expect(await liveDescriptions(graphId)).toEqual({});
  });
});
