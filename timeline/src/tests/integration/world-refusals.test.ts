/**
 * What a graph with world calendars says when it refuses a date or an order
 * (#177; docs/specs/world-calendars.md, Req 18): the events by what happened
 * and the dates as the world writes them, never an id or a Gregorian instant.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { apiRouter } from '@/api/routes';
import { createImportRouter } from '@/api/routes/import';
import { errorHandler, injectContainer } from '@/api/middleware';

const VAEL = {
  version: 2 as const,
  dayLength: 30 * 3600,
  primary: 'reckoning',
  calendars: [
    {
      id: 'reckoning',
      name: 'the Reckoning of the Rising',
      parts: ['Lowtide', 'Greywater', 'Thaw', 'Seedtide'].map((name) => ({ name, days: 30 })),
      epoch: 0,
      eras: [{ label: 'AR', from: 1 }],
      time: { hoursPerDay: 20, minutesPerHour: 100, secondsPerMinute: 100 },
    },
  ],
};

describe('refusals in a world (#177)', () => {
  let app: Express;
  let container: Container;
  let dataDir: string;
  let key: string;
  let graphId: string;

  beforeAll(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'world-refusals-'));
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = dataDir;
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    process.env.LOCAL_MAX_MEMORY_MB = '64';
    const config = loadConfig();
    container = initializeContainer(initializeDatabaseManager(config.database), config);
    await container.initialize();
    key = (await container.authService.createApiKey({ name: 'World refusals', permissions: ['admin'] })).key;
    app = express();
    app.use(express.json());
    app.use(injectContainer);
    app.use('/api/import', createImportRouter({ dataDir, disableRateLimit: true }));
    app.use('/api', apiRouter);
    app.use(errorHandler);
    graphId = (await container.graphService.createGraph({ name: 'Vael', calendar: VAEL })).id;
  });

  afterAll(async () => {
    await cleanupContainer();
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  const send = (method: 'post' | 'put', url: string, body: object) =>
    request(app)[method](url).set('X-API-Key', key).set('X-Graph-Id', graphId).send(body);
  const event = async (description: string, timestamp: string): Promise<string> =>
    (await send('post', '/api/events', { description, actor: 'A', target: 'B', timestamp }).expect(201)).body.data.id;
  const link = (causeEventId: string, effectEventId: string) =>
    send('post', '/api/causal/link', {
      causeEventId,
      effectEventId,
      relationship: { type: 'direct', strength: 0.8, confidence: 0.9, evidence: 'It led to it' },
    });

  it("names a cause after its effect by what happened, in the world's dates, at every door", async () => {
    const rise = await event('The waters rise', 'Thaw 4, 100 AR');
    const flood = await event('The low city floods', 'Seedtide 100 AR');
    const refusal = (moved: string) =>
      `Causal paradox detected: cause event "The waters rise" at ${moved} cannot occur after effect event "The low city floods" at Seedtide 100 AR`;
    await link(rise, flood).expect(201);

    const put = await send('put', `/api/events/${rise}`, { timestamp: 'Thaw 1, 900 AR' }).expect(400);
    expect(put.body.error.message).toBe(refusal('Thaw 1, 900 AR'));
    const batch = await send('post', '/api/batch/transaction', {
      operations: [{ type: 'update_event', data: { id: rise, timestamp: 'Thaw 1, 900 AR, 06:00' } }],
    });
    expect(JSON.stringify(batch.body)).toContain(JSON.stringify(refusal('Thaw 1, 900 AR, 06:00')).slice(1, -1));

    // A new link the wrong way round, and one that closes a circle.
    const back = await link(flood, rise).expect(400);
    expect(back.body.error.message).toContain('"The low city floods" at Seedtide 100 AR cannot occur after');
    const twin = await event('The bells ring', 'Thaw 4, 100 AR');
    await link(rise, twin).expect(201);
    const circle = await link(twin, rise).expect(400);
    expect(circle.body.error.message).toContain('"The waters rise" already leads to "The bells ring"');
  });

  it("names an arc outside its parent in the world's dates, its last day as that day", async () => {
    const arc = (name: string, start: string, end: string, more: object = {}) =>
      send('post', '/api/arcs', { name, start_time: start, end_time: end, ...more });
    const age = await arc('The Age of Salt', '1 AR', 'Thaw 1, 200 AR', { level: 0 }).expect(201);
    const refused = await arc('The Late Salt', 'Thaw 1, 150 AR', '210 AR', { parent_arc_id: age.body.data.id }).expect(
      400
    );
    const { message } = refused.body.error;
    expect(message).toContain('(Thaw 1, 150 AR to Seedtide 30, 210 AR)');
    expect(message).toContain('"The Age of Salt" (Lowtide 1, 1 AR to Thaw 1, 200 AR)');
    expect(message).not.toMatch(/T\d\d:|19:99/);

    // The repository's own check, which the CLI's direct engine meets.
    const { arcRepository } = await container.graphScopedRepositories(graphId);
    const direct = arcRepository.create({
      name: 'Too late',
      description: '',
      level: 1,
      start_time: new Date(age.body.data.start_time),
      end_time: new Date(Date.parse(age.body.data.end_time) + 1),
      metadata: { parentArcId: age.body.data.id },
    });
    await expect(direct).rejects.toThrow('(Lowtide 1, 1 AR to Thaw 1, 200 AR)');
    await expect(direct).rejects.toThrow('"Too late" (Lowtide 1, 1 AR to Thaw 2, 200 AR)');
  });

  it('names what an import would break as the world does', async () => {
    const document = {
      version: '1.0',
      metadata: {
        graphId: 'x',
        graphName: 'X',
        graphVersion: 1,
        exportedAt: '2026-01-01T00:00:00.000Z',
        calendar: VAEL,
      },
      data: {
        events: [
          { id: 'late', description: 'The dam breaks', actor: 'A', target: 'B', timestamp: 'Thaw 5, 312 AR' },
          { id: 'early', description: 'The valley drowns', actor: 'A', target: 'B', timestamp: 'Thaw 4, 312 AR' },
        ],
        arcs: [],
        causalRelationships: [
          {
            id: 'l',
            cause_event_id: 'late',
            effect_event_id: 'early',
            weight: 0.5,
            confidence: 0.5,
            evidence: 'e',
            relationship_type: 'direct',
          },
        ],
      },
    };
    const preview = await send('post', '/api/import/preview', {
      data: document,
      mode: 'merge',
      targetGraphId: graphId,
    });
    expect(JSON.stringify(preview.body)).toContain(
      'cause event \\"The dam breaks\\" (Thaw 5, 312 AR) occurs after effect event \\"The valley drowns\\" (Thaw 4, 312 AR)'
    );
  });
});
