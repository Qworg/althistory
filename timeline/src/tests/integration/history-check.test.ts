/**
 * `GET /api/validate/graph`: the check of a stored graph the app's "Check this
 * history" shows (#186), through the real routes and stores.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { errorHandler, injectContainer } from '@/api/middleware';
import type { Permission } from '@/models/ApiKey';
import { placeInStore } from '@/test/redateInStore';

type Body = Record<string, unknown>;
interface Item {
  entities: Array<{ type: string; id: string; name?: string }>;
}

describe('checking a stored graph', () => {
  let app: Express;
  let container: Container;
  let dir: string;
  let key: string;

  const makeKey = async (permissions: Permission[], allowedGraphs?: string[]): Promise<string> =>
    (await container.authService.createApiKey({ name: 'Check', permissions, allowedGraphs })).key;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'history-check-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = dir;
    process.env.LOCAL_GRAPH_FILE = 'history-check-graph.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    process.env.LOCAL_MAX_MEMORY_MB = '64';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    key = await makeKey([
      'read:events',
      'write:events',
      'read:arcs',
      'write:arcs',
      'read:relationships',
      'write:relationships',
      'read:graphs',
    ]);
    app = express();
    app.use(express.json());
    app.use(injectContainer);
    const { apiRouter } = await import('@/api/routes');
    app.use('/api', apiRouter);
    app.use(errorHandler);
  });

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });

  const newGraph = async (): Promise<string> => (await container.graphService.createGraph({ name: 'Graph' })).id;
  const post = (url: string, graphId: string, body: Body) =>
    request(app).post(url).set('X-API-Key', key).set('X-Graph-Id', graphId).send(body).expect(201);
  const check = (graphId: string, as = key) =>
    request(app).get('/api/validate/graph').set('X-API-Key', as).set('X-Graph-Id', graphId);
  const event = (id: string, timestamp: string, metadata?: Body): Body => ({
    id,
    description: `Event ${id}`,
    actor: 'A',
    target: 'B',
    timestamp,
    ...(metadata ? { metadata } : {}),
  });

  it('answers for the graph the header names, and finds nothing in an empty one', async () => {
    const empty = await newGraph();
    const other = await newGraph();
    await post('/api/events', other, event('elsewhere', '1850-01-01'));
    const { body } = await check(empty).expect(200);
    expect(body).toEqual({
      graphId: empty,
      checked: { events: 0, arcs: 0, relationships: 0 },
      totals: { problem: 0, thin: 0, idea: 0 },
      findings: [],
      notJudged: [],
    });
  });

  it('finds what is stored, whatever wrote it', async () => {
    const graphId = await newGraph();
    await post('/api/arcs', graphId, { id: 'v', name: 'Victorian', start_time: '1850', end_time: '1900', level: 0 });
    await post('/api/events', graphId, event('in', '1851-01-01', { arcId: 'v' }));
    await post('/api/events', graphId, event('loose', '1852-01-01'));
    // Older versions stored such a date: a write refuses it now.
    await post('/api/events', graphId, event('stray', '1950-01-01'));
    await placeInStore(graphId, 'stray', 'v');
    const { body } = await check(graphId).expect(200);
    const of = (kind: string): Item[] =>
      (body.findings as Array<{ kind: string; items: Item[] }>).find((finding) => finding.kind === kind)?.items ?? [];
    const names = (kind: string) => of(kind).map(({ entities }) => entities.map(({ name }) => name));
    expect(body.checked).toEqual({ events: 3, arcs: 1, relationships: 0 });
    expect(names('event_within_arc')).toEqual([['Event stray', 'Victorian']]);
    expect(names('event_without_arc')).toEqual([['Event loose', 'Victorian']]);
    expect(of('no_links')).toHaveLength(1);
  });

  it('refuses a key without all three permissions, or for another graph', async () => {
    const graphId = await newGraph();
    const other = await newGraph();
    await check(graphId, await makeKey(['read:events', 'read:arcs'])).expect(403);
    await check(graphId, await makeKey(['read:events', 'read:arcs', 'read:relationships'], [other])).expect(403);
    await request(app).get('/api/validate/graph').set('X-Graph-Id', graphId).expect(401);
  });
});
