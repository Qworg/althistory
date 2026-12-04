/**
 * Local mode's causal chains and cycles, through the routes (#79).
 *
 * Both were variable-length Cypher that the local store's interpreter could not
 * run: it answered with no rows, so `GET /api/causal/chain/:id` was always
 * empty and `GET /api/causal/cycles` never found a cycle in local mode.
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
import { LocalGraphStore } from '@/utils/LocalGraphStore';

describe('local causal chains and cycles (#79, #85)', () => {
  let app: Express;
  let container: Container;
  let testDataDir: string;
  let graphId: string;

  async function event(description: string, timestamp: string): Promise<string> {
    const response = await request(app)
      .post('/api/events')
      .set('X-Graph-Id', graphId)
      .send({ description, actor: 'Actor', target: 'Target', timestamp })
      .expect(201);
    return response.body.data.id;
  }

  async function link(causeEventId: string, effectEventId: string, strength = 0.8): Promise<void> {
    await request(app)
      .post('/api/causal/link')
      .set('X-Graph-Id', graphId)
      .send({
        causeEventId,
        effectEventId,
        relationship: { type: 'direct', strength, confidence: 0.9, evidence: 'Observed sequence' },
      })
      .expect(201);
  }

  beforeAll(async () => {
    testDataDir = path.join(os.tmpdir(), `local-causal-walks-${process.pid}-${Date.now()}`);
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = testDataDir;
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    process.env.LOCAL_MAX_MEMORY_MB = '64';
    await fs.mkdir(testDataDir, { recursive: true });

    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();

    app = express();
    app.use(express.json());
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);

    graphId = (await container.graphService.createGraph({ name: 'Causal walks' })).id;
  });

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(testDataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('finds the chain W1 -> W2 -> W3', async () => {
    const w1 = await event('W1', '1600-01-01T00:00:00.000Z');
    const w2 = await event('W2', '1601-01-01T00:00:00.000Z');
    const w3 = await event('W3', '1602-01-01T00:00:00.000Z');
    await link(w1, w2, 0.8);
    await link(w2, w3, 0.5);

    const response = await request(app)
      .get(`/api/causal/chain/${w1}?maxDepth=3`)
      .set('X-Graph-Id', graphId)
      .expect(200);

    const paths = response.body.data.causalPaths;
    expect(paths.map((p: { events: string[] }) => p.events)).toEqual([
      [w1, w2],
      [w1, w2, w3],
    ]);
    expect(paths[1]).toMatchObject({
      depth: 2,
      relationship_weights: [0.8, 0.5],
      relationships: [
        { weight: 0.8, confidence: 0.9, evidence: 'Observed sequence', relationship_type: 'direct' },
        { weight: 0.5, confidence: 0.9, evidence: 'Observed sequence', relationship_type: 'direct' },
      ],
    });
    expect(paths[1].total_strength).toBeCloseTo(Math.sqrt(0.8 * 0.5), 10);

    // maxDepth bounds the walk.
    const shallow = await request(app)
      .get(`/api/causal/chain/${w1}?maxDepth=1`)
      .set('X-Graph-Id', graphId)
      .expect(200);
    expect(shallow.body.data.causalPaths.map((p: { events: string[] }) => p.events)).toEqual([[w1, w2]]);
  });

  it('finds a cycle that came back through the version path', async () => {
    const c1 = await event('C1', '1700-01-01T00:00:00.000Z');
    const c2 = await event('C2', '1701-01-01T00:00:00.000Z');
    await link(c1, c2);

    // The link back is refused at the door; a rebuild from a version head
    // (rollback, merge, import) restores links without that check.
    const { causalService } = await container.graphScopedRepositories(graphId);
    await causalService.restoreCausalLink({
      id: 'link_back',
      cause_event_id: c2,
      effect_event_id: c1,
      weight: 0.5,
      confidence: 0.5,
      evidence: 'restored',
      relationship_type: 'direct',
    });

    const response = await request(app).get('/api/causal/cycles').set('X-Graph-Id', graphId).expect(200);
    const [first, second] = [c1, c2].sort();
    expect(response.body.data).toEqual([
      expect.objectContaining({ events: [first, second, first], paradox_severity: 1 }),
    ]);
    expect(response.body.pagination.total).toBe(1);
  });

  it('does not serve a cached chain through an event that was deleted (#85)', async () => {
    const a = await event('A', '1800-01-01T00:00:00.000Z');
    const b = await event('B', '1801-01-01T00:00:00.000Z');
    const c = await event('C', '1802-01-01T00:00:00.000Z');
    await link(a, b);
    await link(b, c);

    const chain = async () =>
      (await request(app).get(`/api/causal/chain/${a}?maxDepth=3`).set('X-Graph-Id', graphId).expect(200)).body.data
        .causalPaths.map((p: { events: string[] }) => p.events);

    // Asked once, the answer is cached.
    expect(await chain()).toEqual([[a, b], [a, b, c]]);

    await request(app).delete(`/api/events/${b}`).set('X-Graph-Id', graphId).expect(200);

    // B's links went with it, so there is no chain left from A.
    expect(await chain()).toEqual([]);
  });

  it('does not serve cached cycles after an event on one changes its date (#85)', async () => {
    const d1 = await event('D1', '1900-01-01T00:00:00.000Z');
    const d2 = await event('D2', '1901-01-01T00:00:00.000Z');
    await link(d1, d2);
    const { causalService } = await container.graphScopedRepositories(graphId);
    await causalService.restoreCausalLink({
      id: 'link_d_back',
      cause_event_id: d2,
      effect_event_id: d1,
      weight: 0.5,
      confidence: 0.5,
      evidence: 'restored',
      relationship_type: 'direct',
    });

    const severityOf = async () => {
      const cycles = (await request(app).get('/api/causal/cycles?limit=100').set('X-Graph-Id', graphId).expect(200)).body.data;
      return cycles.find((cycle: { events: string[] }) => cycle.events.includes(d1))?.paradox_severity;
    };
    expect(await severityOf()).toBe(1);

    // D2 moves to D1's moment: neither link goes backwards any more.
    await request(app)
      .put(`/api/events/${d2}`)
      .set('X-Graph-Id', graphId)
      .send({ timestamp: '1900-01-01T00:00:00.000Z' })
      .expect(200);

    expect(await severityOf()).toBe(0);
  });

  it('refuses a variable-length pattern rather than answering with nothing', async () => {
    const store = new LocalGraphStore({ dataFile: path.join(testDataDir, 'parser-probe.json') });
    try {
      await expect(
        store.executeQuery('MATCH path = (s:Event {id: $id})-[:CAUSES*1..3]->(e:Event) RETURN path', { id: 'x' })
      ).rejects.toThrow(/variable-length/);
    } finally {
      await store.shutdown();
    }
  });
});
