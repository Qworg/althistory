/**
 * @vitest-environment node
 */

/**
 * Request-level tests for the graph routes.
 *
 * Unlike the unit-style route tests that mock `@/api/middleware`, these boot the
 * real local container, mount the real API router with `injectContainer`, and
 * authenticate with real API keys. That way the assertions exercise the real
 * auth middleware (401/403), the real route wiring, and the client-facing
 * request paths that the frontend `apiClient` calls.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { formatInWorld, legacyCalendarSet, storedCalendarSet } from '@althistory/calendar';
import request from 'supertest';
import express, { Express } from 'express';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { loadConfig, initializeDatabaseManager } from '@/utils';
import { initializeContainer, cleanupContainer, Container } from '@/container';
import { apiRouter } from '@/api/routes';
import { errorHandler, injectContainer } from '@/api/middleware';
import { IGraph } from '@/models/Graph';
import { ValidationError } from '@/utils/errors';
import type { CopyResult as GraphCopyServiceResult } from '@/services/GraphCopyService';
import { AddressInfo } from 'net';
import { RemoteEngine } from '@/cli/engine/RemoteEngine';
import { ImportService } from '@/services/ImportService';
import {
  findCopyJob,
  recoverInterruptedCopies,
  requestCopyCancel,
  resumeCopies,
  runningCopies,
  startCopyJob,
  stopCopies,
} from '@/services/graphCopyJobs';
import { RequestBudget, checkpoint, runWithBudget } from '@/utils/requestBudget';

describe('Graph routes (request-level)', () => {
  let app: Express;
  let container: Container;
  let testDataDir: string;
  let writeKey: string;
  let readKey: string;
  let sourceGraph: IGraph;

  beforeAll(async () => {
    testDataDir = path.join(os.tmpdir(), `graphs-routes-test-${process.pid}-${Date.now()}`);
    process.env.LOCAL_EXECUTION_ENABLED = 'true';
    process.env.LOCAL_DATA_DIR = testDataDir;
    process.env.LOCAL_GRAPH_FILE = 'graphs-routes-graph.json';
    process.env.LOCAL_BACKUP_ENABLED = 'false';
    // config.ts rejects anything below 64 MB
    process.env.LOCAL_MAX_MEMORY_MB = '64';

    await fs.mkdir(testDataDir, { recursive: true });

    const config = loadConfig();
    const dbManager = initializeDatabaseManager(config.database);
    container = initializeContainer(dbManager, config);
    await container.initialize();

    const writeKeyResponse = await container.authService.createApiKey({
      name: 'Graph Routes Write Key',
      permissions: ['read:graphs', 'write:graphs', 'export'],
    });
    writeKey = writeKeyResponse.key;

    const readKeyResponse = await container.authService.createApiKey({
      name: 'Graph Routes Read Key',
      permissions: ['read:graphs'],
    });
    readKey = readKeyResponse.key;

    sourceGraph = await container.graphService.createGraph({ name: 'Route Test Source' });
    await container.graphService.setActiveGraph(sourceGraph.id);

    app = express();
    app.use(express.json());
    app.use(injectContainer);
    app.use('/api', apiRouter);
    app.use(errorHandler);
  });

  afterAll(async () => {
    await cleanupContainer();

    try {
      await fs.rm(testDataDir, { recursive: true, force: true });
    } catch {
      // Cleanup is best-effort.
    }
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('authentication and permissions', () => {
    it('rejects an unauthenticated graph listing with 401', async () => {
      const response = await request(app).get('/api/graphs').expect(401);
      expect(response.body.error.message).toBe('API key is required');
    });

    it('rejects a write with a read-only key with 403', async () => {
      const response = await request(app)
        .post('/api/graphs')
        .set('X-API-Key', readKey)
        .send({ name: 'Not Allowed' })
        .expect(403);
      expect(response.body.error.message).toContain('write:graphs');
    });

    it('refuses a name or description that is not text with a 400, not a 500 (#86)', async () => {
      for (const body of [
        { name: 'Typed', description: 5 },
        { name: 5 },
        { name: 'Typed', description: { text: 'x' } },
      ]) {
        const response = await request(app).post('/api/graphs').set('X-API-Key', writeKey).send(body).expect(400);
        expect(response.body.error.code).toBe('VALIDATION_ERROR');
      }
      await request(app)
        .post(`/api/graphs/${sourceGraph.id}/branch`)
        .set('X-API-Key', writeKey)
        .send({ name: 'Typed branch', description: 7 })
        .expect(400);
    });

    it('allows a read with a read-only key', async () => {
      const response = await request(app).get('/api/graphs').set('X-API-Key', readKey).expect(200);
      expect(Array.isArray(response.body.data)).toBe(true);
    });
  });

  describe('graph scoping for a restricted key', () => {
    let allowed: IGraph;
    let hidden: IGraph;
    let hiddenBranch: IGraph;
    let scopedKey: string;

    beforeAll(async () => {
      allowed = await container.graphService.createGraph({ name: 'Scoped Allowed' });
      hidden = await container.graphService.createGraph({ name: 'Scoped Hidden' });
      // A branch of the allowed graph is a new graph, outside the key's list.
      hiddenBranch = await container.graphService.branchGraph(allowed.id, { name: 'Scoped Hidden Branch' });
      scopedKey = (
        await container.authService.createApiKey({
          name: 'Graph Routes Scoped Key',
          permissions: ['read:graphs', 'write:graphs'],
          allowedGraphs: [allowed.id],
        })
      ).key;
    });

    afterEach(async () => {
      // The other suites expect the source graph to be the active one.
      await container.graphService.setActiveGraph(sourceGraph.id);
    });

    it('lists and counts only the graphs the key may access', async () => {
      const response = await request(app).get('/api/graphs').set('X-API-Key', scopedKey).expect(200);

      const ids = response.body.data.map((graph: IGraph) => graph.id);
      expect(ids).toEqual([allowed.id]);
      expect(response.body.pagination.total).toBe(1);
    });

    it('lists only the branches the key may access', async () => {
      const response = await request(app)
        .get(`/api/graphs/${allowed.id}/branches`)
        .set('X-API-Key', scopedKey)
        .expect(200);

      expect(response.body.data.map((graph: IGraph) => graph.id)).not.toContain(hiddenBranch.id);
    });

    it('refuses the active graph when the key may not access it, without naming it', async () => {
      await container.graphService.setActiveGraph(hidden.id);

      const response = await request(app).get('/api/graphs/active').set('X-API-Key', scopedKey).expect(403);

      expect(JSON.stringify(response.body)).not.toContain(hidden.id);
      // Told apart from a key without read:graphs, so a client can offer the
      // key's own graphs rather than ask for another key.
      expect(response.body.error.code).toBe('ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE');
    });

    it('refuses to copy when the key could not open the copy, without naming the active graph', async () => {
      await container.graphService.setActiveGraph(hidden.id);
      const copySpy = vi.spyOn(container.graphCopyService, 'copyFullGraph');

      const response = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', scopedKey)
        .send({ targetName: 'Copy Of Something Hidden' })
        .expect(403);

      expect(JSON.stringify(response.body)).not.toContain(hidden.id);
      expect(response.body.error.code).toBe('NEW_GRAPH_OUTSIDE_KEY_SCOPE');
      expect(copySpy).not.toHaveBeenCalled();
    });
  });

  describe('world calendar', () => {
    const calendar = { epochYear: 1000, eraLabel: 'AR', name: 'the Reckoning' };

    it('creates a graph with a calendar and reads it back', async () => {
      const created = await request(app)
        .post('/api/graphs')
        .set('X-API-Key', writeKey)
        .send({ name: 'Vael', calendar })
        .expect(201);
      expect(created.body.data.calendar).toEqual(legacyCalendarSet(calendar));

      const read = await request(app).get(`/api/graphs/${created.body.data.id}`).set('X-API-Key', readKey).expect(200);
      expect(read.body.data.calendar).toEqual(legacyCalendarSet(calendar));
    });

    it('keeps a world of its own shape: festival days outside its months, a leap cycle and a day of twenty hours', async () => {
      const vael = {
        version: 2,
        dayLength: 30 * 3600,
        primary: 'reckoning',
        calendars: [
          {
            id: 'reckoning',
            name: 'the Reckoning of the Rising',
            parts: [
              ...['Lowtide', 'Greywater', 'Thaw', 'Seedtide', 'Brightwater', 'Highsun'].map((name) => ({
                name,
                days: 30,
              })),
              { name: "Midyear's Day", days: 1, intercalary: true },
              ...['Saltreap', 'Panfire', 'Gale', 'Ebb', 'Wrack', 'Longnight'].map((name) => ({ name, days: 30 })),
              { name: 'The Drowned Days', days: 4, intercalary: true },
            ],
            leapRules: [{ every: 6, part: 13, days: 1 }],
            epoch: 0,
            eras: [{ label: 'AR', from: 1 }],
            time: { hoursPerDay: 20, minutesPerHour: 100, secondsPerMinute: 100 },
          },
        ],
      };
      const key = (
        await container.authService.createApiKey({
          name: 'World writer',
          permissions: ['read:graphs', 'write:graphs', 'read:events', 'write:events', 'read:arcs', 'write:arcs'],
        })
      ).key;
      const created = await request(app)
        .post('/api/graphs')
        .set('X-API-Key', key)
        .send({ name: 'Vael', calendar: vael })
        .expect(201);
      const graphId = created.body.data.id;
      expect(created.body.data.calendar.calendars[0].parts).toHaveLength(14);

      const set = storedCalendarSet(created.body.data.calendar)!;
      const shown = (timestamp: string, precision: 'day' | 'month' | 'year' = 'day') =>
        formatInWorld(set, Date.parse(timestamp), precision);
      const post = (path: string, body: Record<string, unknown>, status = 201) =>
        request(app).post(path).set('X-API-Key', key).set('X-Graph-Id', graphId).send(body).expect(status);

      // Text in the world's notation, and fields: the same day both ways.
      const byText = await post('/api/events', {
        description: 'The Tide War',
        actor: 'Tide-folk',
        target: 'Salt-kings',
        timestamp: 'Greywater 4, 312 AR, 13:50',
      });
      expect(shown(byText.body.data.timestamp)).toBe('Greywater 4, 312 AR, 13:50');
      const byFields = await post('/api/events', {
        description: 'The truce',
        actor: 'Salt-kings',
        target: 'Tide-folk',
        timestamp: { era: 'AR', year: 312, month: 'Greywater', day: 4 },
      });
      expect(shown(byFields.body.data.timestamp)).toBe('Greywater 4, 312 AR');

      // A festival, and a month alone, which records its precision.
      const festival = await post('/api/events', {
        description: 'Midyear',
        actor: 'All',
        target: 'All',
        timestamp: "Midyear's Day, 312 AR",
      });
      expect(shown(festival.body.data.timestamp)).toBe("Midyear's Day, 312 AR");
      const month = await post('/api/events', {
        description: 'Some time in Thaw',
        actor: 'A',
        target: 'B',
        timestamp: 'Thaw 312 AR',
      });
      expect(month.body.data.metadata.datePrecision).toBe('month');
      expect(shown(month.body.data.timestamp, 'month')).toBe('Thaw 312 AR');

      // A day the month does not have, and the leap day of a year without one, are refused.
      const refused = await post(
        '/api/events',
        { description: 'x', actor: 'A', target: 'B', timestamp: 'Greywater 31, 312 AR' },
        400
      );
      expect(refused.body.error.message).toContain('Greywater has 30 days');
      await post(
        '/api/events',
        { description: 'x', actor: 'A', target: 'B', timestamp: 'The Drowned Days 5, 313 AR' },
        400
      );
      await post('/api/events', {
        description: 'Leap',
        actor: 'A',
        target: 'B',
        timestamp: 'The Drowned Days 5, 312 AR',
      });

      // An arc ending in a month ends at that month's last moment.
      const arc = await post('/api/arcs', {
        name: 'The war years',
        start_time: 'Lowtide 312 AR',
        end_time: 'Longnight 312 AR',
        level: 0,
      });
      expect(shown(arc.body.data.start_time)).toBe('Lowtide 1, 312 AR');
      expect(shown(arc.body.data.end_time)).toBe('Longnight 30, 312 AR, 19:99');

      // Text that is neither ISO 8601 nor the world's notation is refused, not
      // read as a Gregorian date in the server's zone.
      for (const text of ['Year 312', '312', 'Mar 4, 312']) {
        await post('/api/events', { description: 'x', actor: 'A', target: 'B', timestamp: text }, 400);
        await post('/api/arcs', { name: 'x', start_time: text, end_time: 'Longnight 312 AR', level: 0 }, 400);
      }

      // A new date replaces the old one's precision.
      const put = (id: string, body: Record<string, unknown>) =>
        request(app).put(`/api/events/${id}`).set('X-API-Key', key).set('X-Graph-Id', graphId).send(body).expect(200);
      const toDay = await put(month.body.data.id, { timestamp: 'Thaw 4, 312 AR' });
      expect(toDay.body.data.metadata.datePrecision).toBeUndefined();
      const toYear = await put(month.body.data.id, { timestamp: '313 AR' });
      expect(toYear.body.data.metadata.datePrecision).toBe('year');
      const toIso = await put(month.body.data.id, { timestamp: '2400-01-01T00:00:00Z' });
      expect(toIso.body.data.metadata.datePrecision).toBeUndefined();
      // Unless the request says what it is (the app sends ISO with the precision it read).
      const stated = await put(month.body.data.id, {
        timestamp: '2400-01-01T00:00:00Z',
        metadata: { datePrecision: 'month' },
      });
      expect(stated.body.data.metadata.datePrecision).toBe('month');

      // A batch reads its dates the same way.
      const batch = await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', key)
        .set('X-Graph-Id', graphId)
        .send({ graphId, events: [{ description: 'Batched', actor: 'A', target: 'B', timestamp: 'Thaw 312 AR' }] });
      expect(batch.status).toBeLessThan(300);
      const batched = await request(app)
        .get(`/api/events/${batch.body.data?.created?.[0] ?? batch.body.created?.[0]}`)
        .set('X-API-Key', key)
        .set('X-Graph-Id', graphId)
        .expect(200);
      expect(shown(batched.body.data.timestamp, 'month')).toBe('Thaw 312 AR');
      expect(batched.body.data.metadata.datePrecision).toBe('month');

      // A batch update with a new date keeps the event's other metadata, and replaces its precision.
      const kept = await post('/api/events', {
        description: 'Kept',
        actor: 'A',
        target: 'B',
        timestamp: 'Thaw 4, 312 AR',
        metadata: { source: 'a chronicle', confidence: 0.9 },
      });
      const step = (data: Record<string, unknown>) =>
        request(app)
          .post('/api/batch/transaction')
          .set('X-API-Key', key)
          .set('X-Graph-Id', graphId)
          .send({ graphId, operations: [{ type: 'update_event', data: { id: kept.body.data.id, ...data } }] });
      const monthStep = await step({ timestamp: 'Thaw 312 AR' });
      expect(monthStep.status, JSON.stringify(monthStep.body)).toBeLessThan(300);
      const afterMonth = await request(app)
        .get(`/api/events/${kept.body.data.id}`)
        .set('X-API-Key', key)
        .set('X-Graph-Id', graphId)
        .expect(200);
      expect(afterMonth.body.data.metadata).toMatchObject({
        source: 'a chronicle',
        confidence: 0.9,
        datePrecision: 'month',
        dateCalendar: 'reckoning',
      });
      expect((await step({ timestamp: 'Thaw 4, 312 AR' })).status).toBeLessThan(300);
      const afterDay = await request(app)
        .get(`/api/events/${kept.body.data.id}`)
        .set('X-API-Key', key)
        .set('X-Graph-Id', graphId)
        .expect(200);
      expect(afterDay.body.data.metadata).toMatchObject({ source: 'a chronicle', confidence: 0.9 });
      expect(afterDay.body.data.metadata.datePrecision).toBeUndefined();

      // A lenient batch skips an item whose date names nothing, and keeps the rest.
      const lenient = await request(app)
        .post('/api/batch/events')
        .set('X-API-Key', key)
        .set('X-Graph-Id', graphId)
        .send({
          graphId,
          validation: 'lenient',
          events: [
            { description: 'Good', actor: 'A', target: 'B', timestamp: 'Thaw 5, 312 AR' },
            { description: 'Bad', actor: 'A', target: 'B', timestamp: 'Year 312' },
          ],
        });
      expect(lenient.status).toBeLessThan(300);
      const lenientBody = lenient.body.data ?? lenient.body;
      expect(lenientBody.created).toHaveLength(1);
      expect(JSON.stringify(lenientBody.validationWarnings)).toMatch(/not a date/);

      // A remote CLI with a key for events but not the graph sends world text
      // as written, and the server reads it with the graph's calendars.
      const eventsOnly = (
        await container.authService.createApiKey({
          name: 'Events only',
          permissions: ['read:events', 'write:events', 'read:arcs', 'write:arcs'],
        })
      ).key;
      const server = app.listen(0);
      try {
        const { port } = server.address() as AddressInfo;
        const remote = new RemoteEngine(`http://127.0.0.1:${port}`, eventsOnly);
        const day = await remote.createEvent(graphId, {
          description: 'Remote',
          actor: 'A',
          target: 'B',
          timestamp: 'Thaw 4, 312 AR',
        });
        expect(shown(day.timestamp)).toBe('Thaw 4, 312 AR');
        const inMonth = await remote.createEvent(graphId, {
          description: 'Remote month',
          actor: 'A',
          target: 'B',
          timestamp: 'Thaw 312 AR',
        });
        expect(inMonth.metadata?.datePrecision).toBe('month');
        const remoteArc = await remote.createArc(graphId, {
          name: 'Remote arc',
          startTime: 'Thaw 312 AR',
          endTime: 'Thaw 312 AR',
        });
        expect(shown(remoteArc.endTime)).toBe('Thaw 30, 312 AR, 19:99');
        await expect(
          remote.createEvent(graphId, { description: 'x', actor: 'A', target: 'B', timestamp: 'Year 312' })
        ).rejects.toThrow(/not a date/);
      } finally {
        server.close();
      }
    });

    it('refuses a calendar that does not check out, saying why', async () => {
      const response = await request(app)
        .post('/api/graphs')
        .set('X-API-Key', writeKey)
        .send({ name: 'Bad Calendar', calendar: { epochYear: 'soon' } })
        .expect(400);
      expect(response.body.error.message).toContain('epochYear');
    });

    it('changes the calendar with PUT, keeps it when it is not mentioned, and removes it with null', async () => {
      const graph = await container.graphService.createGraph({ name: 'Calendar Later' });

      const set = await request(app)
        .put(`/api/graphs/${graph.id}`)
        .set('X-API-Key', writeKey)
        .send({ calendar: { epochYear: 1200 } })
        .expect(200);
      expect(set.body.data.calendar).toEqual(legacyCalendarSet({ epochYear: 1200 }));

      const renamed = await request(app)
        .put(`/api/graphs/${graph.id}`)
        .set('X-API-Key', writeKey)
        .send({ name: 'Calendar Kept' })
        .expect(200);
      expect(renamed.body.data.calendar).toEqual(legacyCalendarSet({ epochYear: 1200 }));

      const cleared = await request(app)
        .put(`/api/graphs/${graph.id}`)
        .set('X-API-Key', writeKey)
        .send({ calendar: null })
        .expect(200);
      expect(cleared.body.data.calendar).toBeUndefined();
    });

    it('answers a bad PUT with 400, and leaves deleting to DELETE (#86)', async () => {
      const graph = await container.graphService.createGraph({ name: 'Kept As It Was' });
      for (const body of [
        { status: 'bogus' },
        { status: 'deleted' },
        { name: '   ' },
        { name: 'x'.repeat(256) },
        { name: 7 },
      ]) {
        const response = await request(app)
          .put(`/api/graphs/${graph.id}`)
          .set('X-API-Key', writeKey)
          .send(body)
          .expect(400);
        expect(response.body.error.message).not.toBe('Internal server error');
      }
      const after = await container.graphService.getGraph(graph.id);
      expect(after).toMatchObject({ name: 'Kept As It Was', status: 'active' });

      await request(app)
        .post('/api/graphs')
        .set('X-API-Key', writeKey)
        .send({ name: 'y'.repeat(256) })
        .expect(400);
    });

    it('carries the calendar to a branch and to a copy, which are the same world', async () => {
      const world = await container.graphService.createGraph({ name: 'World To Fork', calendar });
      const branch = await container.graphService.branchGraph(world.id, { name: 'World Branch' });
      expect(branch.calendar).toEqual(legacyCalendarSet(calendar));

      // The Cypher copy needs Neo4j; a copy that failed would leave no graph, so the copy step is answered here.
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockResolvedValue({
        sourceGraphId: world.id,
        targetGraphId: 'resolved-by-route',
        copiedNodes: 0,
        copiedRelationships: 0,
        duration: 1,
        success: true,
        errors: [],
      });
      const copy = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', writeKey)
        .send({ sourceGraphId: world.id, targetName: 'World Copy' })
        .expect(202);
      await Promise.all(runningCopies());
      const copied = await container.graphService.getGraph(copy.body.data.id);
      expect(copied.calendar).toEqual(legacyCalendarSet(calendar));
    });

    it('lets the remote CLI engine create a world, change its calendar, and nest an arc one level down', async () => {
      const authorKey = (
        await container.authService.createApiKey({
          name: 'Graph Routes Author Key',
          permissions: [
            'read:graphs',
            'write:graphs',
            'read:arcs',
            'write:arcs',
            'read:events',
            'write:events',
            'read:relationships',
            'write:relationships',
          ],
        })
      ).key;
      const server = app.listen(0);
      try {
        const { port } = server.address() as AddressInfo;
        const engine = new RemoteEngine(`http://127.0.0.1:${port}`, authorKey);

        const made = await engine.createGraph('Remote World', undefined, calendar);
        expect(made.calendar).toEqual(legacyCalendarSet(calendar));
        const changed = await engine.setGraphCalendar(made.id, { epochYear: 1200 });
        expect(changed.calendar).toEqual(legacyCalendarSet({ epochYear: 1200 }));
        const cleared = await engine.setGraphCalendar(made.id, null);
        expect(cleared.calendar).toBeUndefined();

        const age = await engine.createArc(made.id, {
          name: 'Age',
          startTime: '1000-01-01T00:00:00Z',
          endTime: '1200-01-01T00:00:00Z',
        });
        const reign = await engine.createArc(made.id, {
          name: 'Reign',
          startTime: '1100-01-01T00:00:00Z',
          endTime: '1150-01-01T00:00:00Z',
          parentArcId: age.id,
        });

        // The same choices over HTTP as in process (#177).
        await expect(engine.setGraphCalendar(made.id, calendar)).rejects.toMatchObject({
          code: 'CALENDAR_CHANGES_DATES',
          details: { dates: 4, changed: 4 },
        });
        const dry = await engine.setGraphCalendar(made.id, calendar, { dryRun: true });
        expect(dry).toMatchObject({ dryRun: true, calendarChange: { changed: 4, arcs: 2 } });
        expect(dry.calendar).toBeUndefined();
        expect((await engine.setGraphCalendar(made.id, calendar, { confirmDateChanges: true })).calendar).toEqual(
          legacyCalendarSet(calendar)
        );
        await engine.setGraphCalendar(made.id, null, { confirmDateChanges: true });
        const decade = await engine.createArc(made.id, {
          name: 'Decade',
          startTime: '1100-01-01T00:00:00Z',
          endTime: '1110-01-01T00:00:00Z',
          parentArcId: reign.id,
        });
        expect((await engine.getArc(made.id, decade.id)).level).toBe(2);

        // A link with no reasoning is accepted, as in direct mode: the API
        // requires evidence, so the engine supplies the same default.
        const cause = await engine.createEvent(made.id, { description: 'Cause', timestamp: '1001-01-01T00:00:00Z' });
        const effect = await engine.createEvent(made.id, { description: 'Effect', timestamp: '1002-01-01T00:00:00Z' });
        const link = await engine.createCausalLink(made.id, {
          causeId: cause.id,
          effectId: effect.id,
          reasoning: 'Seen',
        });
        expect(link.reasoning).toBe('Seen');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });

    it('keeps every graph in the index when two repositories over the same store create at once', async () => {
      const { GraphRepository } = await import('@/repositories/GraphRepository');
      const dataDir = path.join(testDataDir, 'two-repositories');
      const first = new GraphRepository({ dataDir });
      const second = new GraphRepository({ dataDir });
      await first.initialize();
      await second.initialize();
      const made = await Promise.all(
        Array.from({ length: 10 }, (_, n) => (n % 2 ? first : second).create({ name: `Concurrent ${n}` }))
      );
      const listed = new Set((await first.findAll({ limit: 100, offset: 0 })).graphs.map((graph) => graph.id));
      for (const graph of made) expect(listed.has(graph.id)).toBe(true);
    });

    it('exports a nested arc with its parent, so the export imports again', async () => {
      const world = await container.graphService.createGraph({ name: 'Nested World', calendar });
      const scoped = await container.graphScopedRepositories(world.id);
      const age = await scoped.arcRepository.create({
        name: 'Age',
        description: '',
        start_time: new Date('1000-01-01T00:00:00Z'),
        end_time: new Date('1200-01-01T00:00:00Z'),
        level: 0,
        metadata: {},
      });
      await container.graphWriteVersioningService.recordArc(world.id, age, 'create');
      // How the CLI, MCP and the generator record a parent: in the metadata.
      const reignArc = await scoped.arcRepository.create({
        name: 'Reign',
        description: '',
        start_time: new Date('1100-01-01T00:00:00Z'),
        end_time: new Date('1150-01-01T00:00:00Z'),
        level: 1,
        metadata: { parentArcId: age.id },
      });
      await container.graphWriteVersioningService.recordArc(world.id, reignArc, 'create');

      const exported = await request(app)
        .get('/api/export')
        .set('X-API-Key', writeKey)
        .set('X-Graph-Id', world.id)
        .expect(200);
      const reign = exported.body.data.arcs.find((arc: { name: string }) => arc.name === 'Reign');
      expect(reign.parent_arc_id).toBe(age.id);

      const importService = new ImportService({ dataDir: testDataDir });
      await importService.initialize();
      const check = await importService.validateFormat(exported.body);
      expect(check.errors.filter((error) => error.code === 'ARC_HIERARCHY_VIOLATION')).toEqual([]);
    });

    it('restores the calendar when an export is imported as a new graph, and drops one that does not check out', async () => {
      const world = await container.graphService.createGraph({ name: 'Imported World', calendar });
      const exported = await request(app)
        .get('/api/export')
        .set('X-API-Key', writeKey)
        .set('X-Graph-Id', world.id)
        .expect(200);

      const importService = new ImportService({ dataDir: testDataDir });
      await importService.initialize();
      const restored = await importService.executeImport(exported.body, {
        mode: 'create-new',
        conflictResolution: 'skip',
      });
      expect(restored.success).toBe(true);
      expect((await container.graphService.getGraph(restored.graphId)).calendar).toEqual(legacyCalendarSet(calendar));

      const tampered = { ...exported.body, metadata: { ...exported.body.metadata, calendar: { epochYear: 'soon' } } };
      const dropped = await importService.executeImport(tampered, { mode: 'create-new', conflictResolution: 'skip' });
      expect(dropped.success).toBe(true);
      expect((await container.graphService.getGraph(dropped.graphId)).calendar).toBeUndefined();
    });

    it('puts the calendar in the export metadata, outside the checksum', async () => {
      const world = await container.graphService.createGraph({ name: 'World To Export', calendar });
      const response = await request(app)
        .get('/api/export')
        .set('X-API-Key', writeKey)
        .set('X-Graph-Id', world.id)
        .expect(200);
      expect(response.body.metadata.calendar).toEqual(legacyCalendarSet(calendar));
      expect(response.body.data.calendar).toBeUndefined();
    });
  });

  describe('copy (frontend apiClient.graph.copy*)', () => {
    // A copy runs as a job (#47): the POST answers 202 in progress, and the copy is polled to its end.
    const settled = async (copyId: string) => {
      for (let i = 0; i < 200; i++) {
        const res = await request(app).get(`/api/graphs/copy/${copyId}`).set('X-API-Key', statusKey);
        // On a busy machine a poll can run out of its time (408): ask again.
        if (res.status !== 408 && res.body.data?.status !== 'in_progress') return res;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`copy ${copyId} did not finish`);
    };
    const copyArgs = { beforeCopy: expect.any(Function), progressCallback: expect.any(Function) };
    let statusKey: string;
    beforeAll(async () => {
      statusKey = (
        await container.authService.createApiKey({ name: 'Copy status polls', permissions: ['read:graphs'] })
      ).key;
    });

    it('POST /api/graphs/copy creates a copy and returns a completed copy result', async () => {
      const copyResult: GraphCopyServiceResult = {
        sourceGraphId: sourceGraph.id,
        targetGraphId: 'resolved-by-route',
        copiedNodes: 2,
        copiedRelationships: 1,
        duration: 3,
        success: true,
        errors: [],
      };
      const copySpy = vi.spyOn(container.graphCopyService, 'copyFullGraph').mockResolvedValue(copyResult);

      const response = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', writeKey)
        .send({ targetName: 'Route Test Copy', copyType: 'full' })
        .expect(202);

      const targetId = response.body.data.id;
      expect(response.body.data).toMatchObject({
        status: 'in_progress',
        targetGraphId: targetId,
        jobId: expect.any(String),
      });
      const done = await settled(targetId);
      expect(done.body.data).toMatchObject({
        id: targetId,
        status: 'completed',
        progress: 100,
        copiedNodes: 2,
        copiedRelationships: 1,
      });
      // The job hands the service the step that records the copy's first version.
      expect(copySpy).toHaveBeenCalledWith(sourceGraph.id, targetId, copyArgs);
      // The target graph really exists, so GET /graphs/copy/:id can resolve it.
      const target = await container.graphService.getGraph(targetId);
      expect(target.name).toBe('Route Test Copy');
    });

    it('POST /api/graphs/copy routes a time_range copy to copyByTimeRange', async () => {
      const copyResult: GraphCopyServiceResult = {
        sourceGraphId: sourceGraph.id,
        targetGraphId: 'resolved-by-route',
        copiedNodes: 1,
        copiedRelationships: 0,
        duration: 1,
        success: true,
        errors: [],
      };
      const rangeSpy = vi.spyOn(container.graphCopyService, 'copyByTimeRange').mockResolvedValue(copyResult);

      const response = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', writeKey)
        .send({
          targetName: 'Route Test Time Range Copy',
          copyType: 'time_range',
          timeRange: { start: '1914-01-01T00:00:00.000Z', end: '1919-01-01T00:00:00.000Z' },
        })
        .expect(202);
      await settled(response.body.data.id);

      expect(rangeSpy).toHaveBeenCalledWith(
        sourceGraph.id,
        {
          start: new Date('1914-01-01T00:00:00.000Z'),
          end: new Date('1919-01-01T00:00:00.000Z'),
        },
        response.body.data.id,
        copyArgs
      );
    });

    it('POST /api/graphs/copy routes a filtered copy to copyByEntityFilter', async () => {
      const copyResult: GraphCopyServiceResult = {
        sourceGraphId: sourceGraph.id,
        targetGraphId: 'resolved-by-route',
        copiedNodes: 1,
        copiedRelationships: 0,
        duration: 1,
        success: true,
        errors: [],
      };
      const filterSpy = vi.spyOn(container.graphCopyService, 'copyByEntityFilter').mockResolvedValue(copyResult);

      const response = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', writeKey)
        .send({
          targetName: 'Route Test Filtered Copy',
          copyType: 'filtered',
          filter: { actors: ['Actor A'], targets: ['Target B'] },
        })
        .expect(202);
      await settled(response.body.data.id);

      expect(filterSpy).toHaveBeenCalledWith(
        sourceGraph.id,
        { actors: ['Actor A'], targets: ['Target B'] },
        response.body.data.id,
        copyArgs
      );
    });

    it('POST /api/graphs/copy refuses a filtered copy without a filter, and makes no graph', async () => {
      const before = (await container.graphService.listGraphs({ limit: 1000 })).graphs.length;
      await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', writeKey)
        .send({ targetName: 'No filter', copyType: 'filtered' })
        .expect(400);
      expect((await container.graphService.listGraphs({ limit: 1000 })).graphs.length).toBe(before);
    });

    it('POST /api/graphs/copy leaves no graph behind when the copy fails, or throws, and says so in the copy status (#35, #47)', async () => {
      const before = (await container.graphService.listGraphs({ limit: 1000 })).graphs.map((g) => g.id).sort();
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockResolvedValueOnce({
        sourceGraphId: sourceGraph.id,
        targetGraphId: 'x',
        copiedNodes: 0,
        copiedRelationships: 0,
        duration: 1,
        success: false,
        errors: ['Node batch copy failed'],
      });
      const started = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', writeKey)
        .send({ targetName: 'Failing Copy' })
        .expect(202);
      const failed = await settled(started.body.data.id);
      expect(failed.body.data.status).toBe('failed');
      // A plain reason: the store's own words are for the server log.
      expect(failed.body.data.error_message).not.toContain('Node batch copy failed');
      expect(failed.body.data.error_message).toContain('removed');
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockRejectedValueOnce(new Error('the store is down'));
      const thrown = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', writeKey)
        .send({ targetName: 'Throwing Copy' })
        .expect(202);
      expect((await settled(thrown.body.data.id)).body.data).toMatchObject({
        status: 'failed',
        error_message: expect.stringContaining('removed'),
      });
      const after = (await container.graphService.listGraphs({ limit: 1000 })).graphs;
      expect(after.map((g) => g.id).sort()).toEqual(before);
    });

    it('runs the copy outside the request: a request whose time runs out does not cancel it (#47)', async () => {
      const budget = new RequestBudget(60_000, () => undefined);
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockImplementationOnce(async (source, target, config) => {
        await held;
        // Both would throw under the request's spent budget.
        checkpoint();
        await config?.beforeCopy?.(null);
        return {
          sourceGraphId: source,
          targetGraphId: target,
          copiedNodes: 0,
          copiedRelationships: 0,
          duration: 1,
          success: true,
          errors: [],
        };
      });
      const target = await container.graphService.createGraph({ name: 'Outlives its request' }, { copying: true });
      const job = await runWithBudget(budget, () =>
        startCopyJob(container, {
          sourceGraphId: sourceGraph.id,
          sourceName: sourceGraph.name,
          target,
          copyType: 'full',
        })
      );
      budget.expireNow();
      release();
      await Promise.all(runningCopies());
      expect((await findCopyJob(container, target.id))?.status).toBe('completed');
      expect(job.id).toBeTruthy();
      await expect(container.graphService.getGraph(target.id)).resolves.toBeTruthy();
    });

    it('removes, on start, a copy a stopped server left unfinished, and fails its job; a copy still running is left alone', async () => {
      // As a stopped server leaves it: a job still processing, and the graph it was filling.
      const stranded = await container.graphService.createGraph({ name: 'Half copied' });
      const job = await container.jobRepository.create({
        type: 'copy',
        parameters: { type: 'copy', sourceGraphId: sourceGraph.id, targetGraphId: stranded.id, copyType: 'full' },
      });
      job.start();
      await container.jobRepository.update(job);

      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockImplementationOnce(async (source, target) => {
        await held;
        return {
          sourceGraphId: source,
          targetGraphId: target,
          copiedNodes: 0,
          copiedRelationships: 0,
          duration: 1,
          success: true,
          errors: [],
        };
      });
      const live = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', writeKey)
        .send({ targetName: 'Still copying' })
        .expect(202);

      expect(await recoverInterruptedCopies(container)).toBe(1);
      await expect(container.graphService.getGraph(stranded.id)).rejects.toThrow();
      const status = await request(app).get(`/api/graphs/copy/${stranded.id}`).set('X-API-Key', readKey).expect(200);
      expect(status.body.data).toMatchObject({
        status: 'failed',
        error_message: expect.stringContaining('server stopped'),
      });

      release();
      expect((await settled(live.body.data.id)).body.data.status).toBe('completed');
    });

    it('records nothing for a copy that ends while the server is stopping; the next start removes it (#47)', async () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockImplementationOnce(async (source, target) => {
        await held;
        return {
          sourceGraphId: source,
          targetGraphId: target,
          copiedNodes: 0,
          copiedRelationships: 0,
          duration: 1,
          success: true,
          errors: [],
        };
      });
      const started = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', writeKey)
        .send({ targetName: 'Cut short' })
        .expect(202);
      const id = started.body.data.id;
      stopCopies();
      try {
        release();
        await Promise.all(runningCopies());
        // Its end was not written: the stores it wrote to were closing.
        expect((await findCopyJob(container, id))?.status).toBe('processing');
      } finally {
        resumeCopies();
      }
      expect(await recoverInterruptedCopies(container)).toBe(1);
      await expect(container.graphService.getGraph(id)).rejects.toThrow();
      expect((await settled(id)).body.data).toMatchObject({
        status: 'failed',
        error_message: expect.stringContaining('server stopped'),
      });
    });

    it('keeps a failed copy whose removal did not finish for the next start to remove (#47)', async () => {
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockRejectedValueOnce(new Error('the store is down'));
      vi.spyOn(container.graphService, 'removeGraph').mockRejectedValueOnce(new Error('the store is still down'));
      const started = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', writeKey)
        .send({ targetName: 'Hard to remove' })
        .expect(202);
      const id = started.body.data.id;
      expect((await settled(id)).body.data.status).toBe('failed');
      // Not removed yet: the graph is still there, still marked as filling, and its job says so.
      expect((await container.graphRepository.findById(id))?.status).toBe('copying');
      expect((await findCopyJob(container, id))?.result?.summary).toMatchObject({ removed: false });
      // The job reads `failed` before its run has left the running set (that
      // happens in the run's `finally`), and recovery skips a running copy.
      await Promise.all(runningCopies());

      expect(await recoverInterruptedCopies(container)).toBe(1);
      await expect(container.graphService.getGraph(id)).rejects.toThrow();
      expect((await findCopyJob(container, id))?.result?.summary).toMatchObject({ removed: true });
      expect(await recoverInterruptedCopies(container)).toBe(0);
    });

    it('reports no end it could not write: a copy whose completion never reached the disk is not offered as finished (#47)', async () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockImplementationOnce(async (source, target) => {
        await held;
        return {
          sourceGraphId: source,
          targetGraphId: target,
          copiedNodes: 0,
          copiedRelationships: 0,
          duration: 1,
          success: true,
          errors: [],
        };
      });
      const started = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', writeKey)
        .send({ targetName: 'Unrecorded end' })
        .expect(202);
      const update = vi.spyOn(container.jobRepository, 'update').mockRejectedValue(new Error('the disk is full'));
      try {
        release();
        await Promise.all(runningCopies());
      } finally {
        update.mockRestore();
      }
      // As on the disk: still processing, which the next start will remove.
      expect((await findCopyJob(container, started.body.data.id))?.status).toBe('processing');
    });

    it('records whether the graph went when a copy cannot even be started, so the next start can finish removing it (#47)', async () => {
      const update = vi.spyOn(container.jobRepository, 'update').mockRejectedValue(new Error('the disk is full'));
      const remove = vi
        .spyOn(container.graphService, 'removeGraph')
        .mockRejectedValueOnce(new Error('the store is down'));
      try {
        await request(app)
          .post('/api/graphs/copy')
          .set('X-API-Key', writeKey)
          .send({ targetName: 'Never started' })
          .expect(500);
      } finally {
        update.mockRestore();
        remove.mockRestore();
      }
      const jobs = (await container.jobRepository.findAll({ type: 'copy' })).filter(
        (job) => (job.parameters as { targetName?: string }).targetName === 'Never started'
      );
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ status: 'failed', result: { summary: { removed: false } } });
      // The startup sweep finishes the removal.
      const target = (jobs[0]!.parameters as { targetGraphId: string }).targetGraphId;
      expect((await container.graphRepository.findById(target))?.status).toBe('copying');
      await recoverInterruptedCopies(container);
      await expect(container.graphService.getGraph(target)).rejects.toThrow();
    });

    it('lets a key limited to some graphs since it started a copy follow it, and no other key so limited (#47)', async () => {
      const allowed = await container.graphService.createGraph({ name: 'Copy scope source' });
      const { key: own, id: ownId } = await container.authService.createApiKey({
        name: 'Copy scope own',
        permissions: ['read:graphs', 'write:graphs'],
      });
      const other = (
        await container.authService.createApiKey({
          name: 'Copy scope other',
          permissions: ['read:graphs', 'write:graphs'],
          allowedGraphs: [allowed.id],
        })
      ).key;
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockResolvedValueOnce({
        sourceGraphId: allowed.id,
        targetGraphId: 'x',
        copiedNodes: 0,
        copiedRelationships: 0,
        duration: 1,
        success: true,
        errors: [],
      });
      const started = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', own)
        .send({ sourceGraphId: allowed.id, targetName: 'Scoped copy' })
        .expect(202);
      const id = started.body.data.id;
      await Promise.all(runningCopies());
      await container.authService.updateApiKey(ownId, { allowedGraphs: [allowed.id] });
      const status = await request(app).get(`/api/graphs/copy/${id}`).set('X-API-Key', own).expect(200);
      expect(status.body.data).toMatchObject({ status: 'completed', name: 'Scoped copy' });
      await request(app).get(`/api/graphs/copy/${id}`).set('X-API-Key', other).expect(403);
    });

    // Keys of their own: these tests make many requests, and the per-key budget is shared with the merge tests.
    let copyWriteKey: string;
    let copyReadKey: string;
    beforeAll(async () => {
      copyWriteKey = (
        await container.authService.createApiKey({
          name: 'Copy tests write',
          permissions: ['read:graphs', 'write:graphs', 'export'],
        })
      ).key;
      copyReadKey = (
        await container.authService.createApiKey({ name: 'Copy tests read', permissions: ['read:graphs'] })
      ).key;
    });

    /** A copy held mid-way: `release` lets it run on; `progress` reports a batch, as the service does after each one. */
    const holdCopy = () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const spy = vi
        .spyOn(container.graphCopyService, 'copyFullGraph')
        .mockImplementationOnce(async (source, target, config) => {
          await config?.beforeCopy?.(null);
          await held;
          config?.progressCallback?.({
            totalNodes: 2,
            copiedNodes: 1,
            totalRelationships: 0,
            copiedRelationships: 0,
            currentBatch: 1,
            totalBatches: 2,
            percentage: 50,
          });
          return {
            sourceGraphId: source,
            targetGraphId: target,
            copiedNodes: 2,
            copiedRelationships: 0,
            duration: 1,
            success: true,
            errors: [],
          };
        });
      return { release, spy };
    };

    it('keeps a copy out of the graph list, and out of reach, until it completes (#47)', async () => {
      const { release } = holdCopy();
      const started = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', copyWriteKey)
        .send({ targetName: 'Still filling' })
        .expect(202);
      const id = started.body.data.id;

      const listed = async () =>
        (await request(app).get('/api/graphs').set('X-API-Key', copyReadKey).expect(200)).body.data.map(
          (g: IGraph) => g.id
        );
      expect(await listed()).not.toContain(id);
      // Every door to it is a 409 while it fills: by id, by X-Graph-Id, and as a copy's or a merge's source (an import's target: import.test.ts).
      const refused = [
        await request(app).get(`/api/graphs/${id}`).set('X-API-Key', copyReadKey),
        await request(app).get(`/api/graphs/${id}/data`).set('X-API-Key', copyReadKey),
        await request(app).get(`/api/graphs/${id}/versions`).set('X-API-Key', copyReadKey),
        await request(app).put(`/api/graphs/${id}`).set('X-API-Key', copyWriteKey).send({ status: 'active' }),
        await request(app).delete(`/api/graphs/${id}`).set('X-API-Key', copyWriteKey),
        await request(app).post(`/api/graphs/${id}/activate`).set('X-API-Key', copyWriteKey),
        await request(app)
          .post(`/api/graphs/${id}/branch`)
          .set('X-API-Key', copyWriteKey)
          .send({ name: 'Branch of a filling copy' }),
        await request(app)
          .post('/api/graphs/copy')
          .set('X-API-Key', copyWriteKey)
          .send({ sourceGraphId: id, targetName: 'Copy of a filling copy' }),
        await request(app)
          .post(`/api/graphs/${sourceGraph.id}/merge`)
          .set('X-API-Key', copyWriteKey)
          .send({ sourceGraphId: id, conflictResolution: 'keep-target', dryRun: true }),
        await request(app).get('/api/events').set('X-API-Key', copyWriteKey).set('X-Graph-Id', id),
      ];
      expect(refused.map((res) => res.status)).toEqual(refused.map(() => 409));
      expect(refused[0]!.body.error.message).toContain('still being copied');
      // Nor is it made the active graph, though it was made while one could be missing.
      expect((await container.graphService.getActiveGraph())?.id).not.toBe(id);

      release();
      await Promise.all(runningCopies());
      expect((await settled(id)).body.data.status).toBe('completed');
      expect(await listed()).toContain(id);
      expect(
        (await request(app).get(`/api/graphs/${id}`).set('X-API-Key', copyReadKey).expect(200)).body.data.status
      ).toBe('active');
    });

    it('cancels a running copy: it stops at its next batch, its graph is removed, and it reads cancelled (#47)', async () => {
      const { release } = holdCopy();
      const started = await request(app)
        .post('/api/graphs/copy')
        .set('X-API-Key', copyWriteKey)
        .send({ targetName: 'To be cancelled' })
        .expect(202);
      const id = started.body.data.id;

      const cancel = await request(app)
        .post(`/api/graphs/copy/${id}/cancel`)
        .set('X-API-Key', copyWriteKey)
        .expect(202);
      expect(cancel.body.data).toMatchObject({ status: 'in_progress', cancelling: true });
      const polled = await request(app).get(`/api/graphs/copy/${id}`).set('X-API-Key', copyReadKey).expect(200);
      expect(polled.body.data).toMatchObject({ status: 'in_progress', cancelling: true });

      release();
      await Promise.all(runningCopies());
      const done = (await settled(id)).body.data;
      expect(done).toMatchObject({ status: 'cancelled' });
      expect(done.cancelling).toBeUndefined();
      expect(done.error_message).toBeUndefined();
      expect(await container.graphRepository.findById(id)).toBeNull();
      expect(await container.graphRepository.exists(id)).toBe(false);
      expect((await findCopyJob(container, id))?.result?.summary).toMatchObject({ removed: true });
      // Ended: a second cancel is refused, saying how it ended.
      const again = await request(app).post(`/api/graphs/copy/${id}/cancel`).set('X-API-Key', copyWriteKey).expect(409);
      expect(again.body.data.status).toBe('cancelled');
    });

    it('cancels a copy before it writes anything when the cancel comes first (#47)', async () => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let versioned = false;
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockImplementationOnce(async (source, target, config) => {
        await held;
        try {
          await config?.beforeCopy?.(null);
          versioned = true;
        } catch (error) {
          return {
            sourceGraphId: source,
            targetGraphId: target,
            copiedNodes: 0,
            copiedRelationships: 0,
            duration: 1,
            success: false,
            errors: [String(error)],
          };
        }
        return {
          sourceGraphId: source,
          targetGraphId: target,
          copiedNodes: 0,
          copiedRelationships: 0,
          duration: 1,
          success: true,
          errors: [],
        };
      });
      const id = (
        await request(app)
          .post('/api/graphs/copy')
          .set('X-API-Key', copyWriteKey)
          .send({ targetName: 'Cancelled early' })
          .expect(202)
      ).body.data.id;
      await request(app).post(`/api/graphs/copy/${id}/cancel`).set('X-API-Key', copyWriteKey).expect(202);
      release();
      await Promise.all(runningCopies());
      expect(versioned).toBe(false);
      expect((await settled(id)).body.data.status).toBe('cancelled');
    });

    it('refuses to cancel a copy that has completed, and one it does not know (#47)', async () => {
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockResolvedValueOnce({
        sourceGraphId: sourceGraph.id,
        targetGraphId: 'x',
        copiedNodes: 0,
        copiedRelationships: 0,
        duration: 1,
        success: true,
        errors: [],
      });
      const id = (
        await request(app)
          .post('/api/graphs/copy')
          .set('X-API-Key', copyWriteKey)
          .send({ targetName: 'Done before the cancel' })
          .expect(202)
      ).body.data.id;
      await Promise.all(runningCopies());
      const refused = await request(app)
        .post(`/api/graphs/copy/${id}/cancel`)
        .set('X-API-Key', copyWriteKey)
        .expect(409);
      expect(refused.body.data.status).toBe('completed');
      expect((await container.graphService.getGraph(id)).status).toBe('active');
      await request(app).post('/api/graphs/copy/graph_never_made/cancel').set('X-API-Key', copyWriteKey).expect(404);
      // Cancelling needs write:graphs.
      await request(app).post(`/api/graphs/copy/${id}/cancel`).set('X-API-Key', copyReadKey).expect(403);
    });

    it('lets a key limited to some graphs since it started a copy cancel it, and no other key so limited (#47)', async () => {
      const allowed = await container.graphService.createGraph({ name: 'Cancel scope source' });
      const create = (name: string, allowedGraphs: string[] | '*') =>
        container.authService.createApiKey({ name, permissions: ['read:graphs', 'write:graphs'], allowedGraphs });
      const { key: own, id: ownId } = await create('Cancel scope own', '*');
      const { key: other } = await create('Cancel scope other', [allowed.id]);
      const { release } = holdCopy();
      const id = (
        await request(app)
          .post('/api/graphs/copy')
          .set('X-API-Key', own)
          .send({ sourceGraphId: allowed.id, targetName: 'Scoped cancel' })
          .expect(202)
      ).body.data.id;
      await container.authService.updateApiKey(ownId, { allowedGraphs: [allowed.id] });
      await request(app).post(`/api/graphs/copy/${id}/cancel`).set('X-API-Key', other).expect(403);
      await request(app).post(`/api/graphs/copy/${id}/cancel`).set('X-API-Key', own).expect(202);
      release();
      await Promise.all(runningCopies());
      expect(
        (await request(app).get(`/api/graphs/copy/${id}`).set('X-API-Key', own).expect(200)).body.data.status
      ).toBe('cancelled');
    });

    it('never makes a copy still filling the active graph, even when the active graph is deleted mid-copy (#47)', async () => {
      const { release } = holdCopy();
      const id = (
        await request(app)
          .post('/api/graphs/copy')
          .set('X-API-Key', copyWriteKey)
          .send({ targetName: 'Filling while the source goes' })
          .expect(202)
      ).body.data.id;
      const original = await container.graphService.getActiveGraph();
      try {
        await container.graphService.deleteGraph(original!.id);
        const next = await container.graphService.getActiveGraph();
        expect(next?.id).not.toBe(id);
        if (next) expect(next.status).toBe('active');
        // A request with no header never reaches the filling copy.
        const res = await request(app).get('/api/graphs/active').set('X-API-Key', copyReadKey).expect(200);
        expect(res.body.data?.id).not.toBe(id);
      } finally {
        await container.graphRepository.update(original!.id, { status: 'active' });
        await container.graphService.setActiveGraph(original!.id);
        release();
        await Promise.all(runningCopies());
      }
    });

    it('records, on start, a copy that finished but whose end was not written as completed, and keeps it (#47)', async () => {
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockResolvedValueOnce({
        sourceGraphId: sourceGraph.id,
        targetGraphId: 'x',
        copiedNodes: 0,
        copiedRelationships: 0,
        duration: 1,
        success: true,
        errors: [],
      });
      const update = vi.spyOn(container.jobRepository, 'update');
      const id = (
        await request(app)
          .post('/api/graphs/copy')
          .set('X-API-Key', copyWriteKey)
          .send({ targetName: 'Unrecorded but done' })
          .expect(202)
      ).body.data.id;
      // Every write after the start fails: the copy finishes, its end is not recorded.
      update.mockRejectedValue(new Error('the disk is full'));
      try {
        await Promise.all(runningCopies());
      } finally {
        update.mockRestore();
      }
      expect((await findCopyJob(container, id))?.status).toBe('processing');
      expect((await container.graphRepository.findById(id))?.status).toBe('active');

      await recoverInterruptedCopies(container);
      expect((await container.graphRepository.findById(id))?.status).toBe('active');
      expect((await settled(id)).body.data.status).toBe('completed');
    });

    it('keeps, on start, a finished copy the user archived before its end was recorded (#47)', async () => {
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockResolvedValueOnce({
        sourceGraphId: sourceGraph.id,
        targetGraphId: 'x',
        copiedNodes: 0,
        copiedRelationships: 0,
        duration: 1,
        success: true,
        errors: [],
      });
      const update = vi.spyOn(container.jobRepository, 'update');
      const id = (
        await request(app)
          .post('/api/graphs/copy')
          .set('X-API-Key', copyWriteKey)
          .send({ targetName: 'Archived before recorded' })
          .expect(202)
      ).body.data.id;
      update.mockRejectedValue(new Error('the disk is full'));
      try {
        await Promise.all(runningCopies());
      } finally {
        update.mockRestore();
      }
      await container.graphService.updateGraph(id, { status: 'archived' });

      expect(await recoverInterruptedCopies(container)).toBe(0);
      expect((await container.graphRepository.findById(id))?.status).toBe('archived');
      expect((await findCopyJob(container, id))?.status).toBe('completed');
    });

    it('neither keeps nor removes, on start, a copy whose graph record cannot be read (#47)', async () => {
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockResolvedValueOnce({
        sourceGraphId: sourceGraph.id,
        targetGraphId: 'x',
        copiedNodes: 0,
        copiedRelationships: 0,
        duration: 1,
        success: true,
        errors: [],
      });
      const update = vi.spyOn(container.jobRepository, 'update');
      const id = (
        await request(app)
          .post('/api/graphs/copy')
          .set('X-API-Key', copyWriteKey)
          .send({ targetName: 'Unreadable for a moment' })
          .expect(202)
      ).body.data.id;
      update.mockRejectedValue(new Error('the disk is full'));
      try {
        await Promise.all(runningCopies());
      } finally {
        update.mockRestore();
      }
      const findById = container.graphRepository.findById.bind(container.graphRepository);
      const read = vi
        .spyOn(container.graphRepository, 'findById')
        .mockImplementation(async (graphId) => (graphId === id ? null : findById(graphId)));
      try {
        await recoverInterruptedCopies(container);
      } finally {
        read.mockRestore();
      }
      expect((await container.graphRepository.findById(id))?.status).toBe('active');
      expect((await findCopyJob(container, id))?.status).toBe('processing');
      // Readable again: the next start records it as completed.
      await recoverInterruptedCopies(container);
      expect((await findCopyJob(container, id))?.status).toBe('completed');
    });

    it('keeps a cancelled copy cancelled when the next start finishes removing it (#47)', async () => {
      const { release } = holdCopy();
      const id = (
        await request(app)
          .post('/api/graphs/copy')
          .set('X-API-Key', copyWriteKey)
          .send({ targetName: 'Cancelled, hard to remove' })
          .expect(202)
      ).body.data.id;
      await request(app).post(`/api/graphs/copy/${id}/cancel`).set('X-API-Key', copyWriteKey).expect(202);
      vi.spyOn(container.graphService, 'removeGraph').mockRejectedValueOnce(new Error('the store is down'));
      release();
      await Promise.all(runningCopies());
      expect(await findCopyJob(container, id)).toMatchObject({
        status: 'cancelled',
        result: { summary: { removed: false } },
      });

      await recoverInterruptedCopies(container);
      expect(await findCopyJob(container, id)).toMatchObject({
        status: 'cancelled',
        result: { summary: { removed: true } },
      });
      expect(await container.graphRepository.findById(id)).toBeNull();
    });

    it('refuses a cancel that comes while a failed copy is being removed (#47)', async () => {
      vi.spyOn(container.graphCopyService, 'copyFullGraph').mockRejectedValueOnce(new Error('the store is down'));
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const remove = container.graphService.removeGraph.bind(container.graphService);
      vi.spyOn(container.graphService, 'removeGraph').mockImplementationOnce(async (graphId) => {
        await held;
        return remove(graphId);
      });
      const id = (
        await request(app)
          .post('/api/graphs/copy')
          .set('X-API-Key', copyWriteKey)
          .send({ targetName: 'Failing' })
          .expect(202)
      ).body.data.id;
      await new Promise((resolve) => setTimeout(resolve, 20));
      await request(app).post(`/api/graphs/copy/${id}/cancel`).set('X-API-Key', copyWriteKey).expect(409);
      release();
      await Promise.all(runningCopies());
      expect((await settled(id)).body.data.status).toBe('failed');
    });

    it('cancels a copy run by the real copy service, which catches what a batch throws (#47)', async () => {
      const target = await container.graphService.createGraph({ name: 'Cancelled for real' }, { copying: true });
      const job = await startCopyJob(container, {
        sourceGraphId: sourceGraph.id,
        sourceName: sourceGraph.name,
        target,
        copyType: 'full',
      });
      expect(requestCopyCancel(job.id)).toBe('cancelling');
      await Promise.all(runningCopies());
      expect((await findCopyJob(container, target.id))?.status).toBe('cancelled');
      expect(await container.graphRepository.findById(target.id)).toBeNull();
    });

    it('reports a filling copy whose job is gone as in progress, not a 409 a client would retry (#47)', async () => {
      const orphan = await container.graphService.createGraph({ name: 'Jobless' }, { copying: true });
      const res = await request(app).get(`/api/graphs/copy/${orphan.id}`).set('X-API-Key', copyReadKey).expect(200);
      expect(res.body.data).toMatchObject({ id: orphan.id, status: 'in_progress' });
      await recoverInterruptedCopies(container);
    });

    it('removes, on start, a graph left marked as a copy in progress that no job names (#47)', async () => {
      const orphan = await container.graphService.createGraph({ name: 'Orphaned copy' }, { copying: true });
      expect(await recoverInterruptedCopies(container)).toBe(1);
      expect(await container.graphRepository.findById(orphan.id)).toBeNull();
      expect(await recoverInterruptedCopies(container)).toBe(0);
    });

    it("does not let the export job routes cancel or show a copy's job (#47)", async () => {
      const { release } = holdCopy();
      const id = (
        await request(app)
          .post('/api/graphs/copy')
          .set('X-API-Key', copyWriteKey)
          .send({ targetName: 'Not an export' })
          .expect(202)
      ).body.data.id;
      const job = await findCopyJob(container, id);
      await request(app).get(`/api/export/jobs/${job!.id}`).set('X-API-Key', copyWriteKey).expect(404);
      await request(app).delete(`/api/export/jobs/${job!.id}`).set('X-API-Key', copyWriteKey).expect(404);
      release();
      await Promise.all(runningCopies());
      expect((await settled(id)).body.data.status).toBe('completed');
    });

    it('POST /api/graphs/copy rejects a copy without a target name', async () => {
      await request(app).post('/api/graphs/copy').set('X-API-Key', writeKey).send({ copyType: 'full' }).expect(400);
    });

    it('GET /api/graphs/copy/:copyId reports the copy as completed', async () => {
      const target = await container.graphService.createGraph({ name: 'Route Test Copy Status' });

      const response = await request(app).get(`/api/graphs/copy/${target.id}`).set('X-API-Key', readKey).expect(200);

      expect(response.body.data).toMatchObject({
        id: target.id,
        name: 'Route Test Copy Status',
        status: 'completed',
        progress: 100,
      });
    });
  });

  describe('branches (frontend apiClient.graphs.getBranches)', () => {
    it('GET /api/graphs/:id/branches lists graphs branched from the source', async () => {
      const branch = await container.graphService.branchGraph(sourceGraph.id, {
        name: 'Route Test Branch',
      });

      const response = await request(app)
        .get(`/api/graphs/${sourceGraph.id}/branches`)
        .set('X-API-Key', readKey)
        .expect(200);

      const branchIds = response.body.data.map((graph: IGraph) => graph.id);
      expect(branchIds).toContain(branch.id);
    });

    it('GET /api/graphs/:id/branches returns 404 for an unknown graph', async () => {
      await request(app).get('/api/graphs/does-not-exist/branches').set('X-API-Key', readKey).expect(404);
    });
  });

  describe('rollback (frontend apiClient.graphs.rollback)', () => {
    it('POST /api/graphs/:id/rollback/:version returns the rolled-back graph', async () => {
      const versionRef = await container.graphService.commitChanges(
        sourceGraph.id,
        { added: [], modified: [], deleted: [] },
        'import',
        'test version for rollback'
      );

      const response = await request(app)
        .post(`/api/graphs/${sourceGraph.id}/rollback/${versionRef.version}`)
        .set('X-API-Key', writeKey)
        .expect(200);

      expect(response.body.data.id).toBe(sourceGraph.id);
      expect(response.body.data.name).toBe('Route Test Source');
    });
  });

  describe('finding a version (GET /api/graphs/:id/versions?q=, #171)', () => {
    it('searches the whole history, and counts and pages what it found', async () => {
      const save = (description: string, operation: 'update' | 'rollback' = 'update') =>
        container.graphService.commitChanges(
          sourceGraph.id,
          { added: [], modified: [], deleted: [] },
          operation,
          description
        );
      const treaty = await save('Edited event “THE SALT TREATY is torn up”');
      for (let edit = 0; edit < 5; edit++) await save(`Edited event “Harvest ${edit}”`);
      const find = (query: Record<string, string | number>) =>
        request(app).get(`/api/graphs/${sourceGraph.id}/versions`).query(query).set('X-API-Key', readKey);

      const found = await find({ q: ' salt treaty ', limit: 2 }).expect(200);
      expect(found.body.data.map((version: { version: number }) => version.version)).toEqual([treaty.version]);
      expect(found.body.pagination).toMatchObject({ total: 1, hasMore: false });

      const second = await find({ q: 'harvest', limit: 2, offset: 2 }).expect(200);
      expect(second.body.data.map((version: { description: string }) => version.description)).toEqual([
        'Edited event “Harvest 2”',
        'Edited event “Harvest 1”',
      ]);
      expect(second.body.pagination).toMatchObject({ total: 5, hasMore: true });

      const whole = await find({ limit: 2 }).expect(200);
      expect((await find({ q: ' ', limit: 2 }).expect(200)).body.data).toEqual(whole.body.data);
      expect((await find({ q: 'x'.repeat(201) }).expect(400)).body.error.code).toBe('VALIDATION_ERROR');
    });
  });

  // A branch's parent is read at its branch point (frontend apiClient.graphs.getEventsAt).
  describe('a graph at a version (GET /api/graphs/:id/data?version=)', () => {
    it('answers a version the graph has, and 404 for one it does not', async () => {
      const versionRef = await container.graphService.commitChanges(
        sourceGraph.id,
        { added: [], modified: [], deleted: [] },
        'import',
        'a version to read'
      );
      const at = (version: string) =>
        request(app).get(`/api/graphs/${sourceGraph.id}/data`).query({ version }).set('X-API-Key', readKey);

      const found = await at(String(versionRef.version)).expect(200);
      expect(found.body.success).toBe(true);
      expect(found.body.data).toHaveProperty('events');

      // Was a 500 INTERNAL_ERROR: the version store threw a plain Error.
      const missing = await at('999999').expect(404);
      expect(missing.body.error.code).toBe('NOT_FOUND');
    });

    it.each(['1.5', '-1', '1e2', '0x1', '+1', 'abc', ''])('refuses version=%j with a 400', async (version) => {
      const response = await request(app)
        .get(`/api/graphs/${sourceGraph.id}/data`)
        .query({ version })
        .set('X-API-Key', readKey)
        .expect(400);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('reads the version of a rollback and of a label as strictly', async () => {
      // `parseInt` took 1.5 as version 1.
      const rollback = await request(app)
        .post(`/api/graphs/${sourceGraph.id}/rollback/1.5`)
        .set('X-API-Key', writeKey)
        .expect(400);
      expect(rollback.body.error.code).toBe('VALIDATION_ERROR');
      const label = await request(app)
        .put(`/api/graphs/${sourceGraph.id}/versions/1.5/label`)
        .send({ label: 'Halfway' })
        .set('X-API-Key', writeKey)
        .expect(400);
      expect(label.body.error.code).toBe('VALIDATION_ERROR');
      await request(app).post(`/api/graphs/${sourceGraph.id}/rollback/999999`).set('X-API-Key', writeKey).expect(404);
    });
  });

  describe('activate (frontend apiClient.graphs.switch)', () => {
    it('POST /api/graphs/:id/activate makes the graph active', async () => {
      const target = await container.graphService.createGraph({ name: 'Route Test Activate' });

      await request(app).post(`/api/graphs/${target.id}/activate`).set('X-API-Key', writeKey).expect(200);

      const active = await container.graphService.getActiveGraph();
      expect(active?.id).toBe(target.id);
    });

    it('refuses a key limited to some graphs, even for a graph it may write (#75)', async () => {
      // The active graph is what every header-less request, from every
      // client, is scoped to: a key limited to one graph must not set it.
      const before = await container.graphService.getActiveGraph();
      const own = await container.graphService.createGraph({ name: 'Route Test Scoped Activate' });
      const scoped = await container.authService.createApiKey({
        name: 'Graph Routes Scoped Write Key',
        permissions: ['read:graphs', 'write:graphs'],
        allowedGraphs: [own.id],
      });

      const refused = await request(app)
        .post(`/api/graphs/${own.id}/activate`)
        .set('X-API-Key', scoped.key)
        .expect(403);
      expect(refused.body.error.message).toMatch(/every client/);
      expect(refused.body.error.code).toBe('ACTIVATION_NEEDS_ALL_GRAPHS');
      expect((await container.graphService.getActiveGraph())?.id).toBe(before?.id);

      // The same key may still write the graph itself.
      await request(app)
        .put(`/api/graphs/${own.id}`)
        .set('X-API-Key', scoped.key)
        .send({ description: 'Still writable' })
        .expect(200);
    });

    it('refuses an admin key limited to some graphs too: it cannot give itself the others', async () => {
      const before = await container.graphService.getActiveGraph();
      const own = await container.graphService.createGraph({ name: 'Route Test Admin Activate' });
      const admin = await container.authService.createApiKey({
        name: 'Graph Routes Scoped Admin Key',
        permissions: ['admin'],
        allowedGraphs: [own.id],
      });

      const refused = await request(app).post(`/api/graphs/${own.id}/activate`).set('X-API-Key', admin.key).expect(403);
      expect(refused.body.error.code).toBe('ACTIVATION_NEEDS_ALL_GRAPHS');
      expect((await container.graphService.getActiveGraph())?.id).toBe(before?.id);
    });
  });

  describe('export authentication', () => {
    it('rejects an unauthenticated export request with 401', async () => {
      await request(app).get('/api/export/stats').expect(401);
    });

    it('rejects a key without the export permission with 403', async () => {
      const response = await request(app).get('/api/export/stats').set('X-API-Key', readKey).expect(403);
      expect(response.body.error.message).toContain('export');
    });

    it('allows an export request with the export permission', async () => {
      const response = await request(app).get('/api/export/stats').set('X-API-Key', writeKey).expect(200);
      expect(response.body.success).toBe(true);
    });
  });

  describe('export graph scoping (X-Graph-Id)', () => {
    it('uses the header as the scope for a sync export with no body graphId', async () => {
      const response = await request(app)
        .post('/api/export/sync')
        .set('X-API-Key', writeKey)
        .set('X-Graph-Id', sourceGraph.id)
        .send({ scope: 'full' })
        .expect(200);
      expect(response.body.success).toBe(true);
    });

    it('uses the header as the scope for an export job with no body graphId', async () => {
      const response = await request(app)
        .post('/api/export/jobs')
        .set('X-API-Key', writeKey)
        .set('X-Graph-Id', sourceGraph.id)
        .send({ scope: 'full' })
        .expect(202);
      expect(response.body.success).toBe(true);
    });

    it('accepts a body graphId that agrees with the header', async () => {
      const response = await request(app)
        .post('/api/export/sync')
        .set('X-API-Key', writeKey)
        .set('X-Graph-Id', sourceGraph.id)
        .send({ graphId: sourceGraph.id, scope: 'full' })
        .expect(200);
      expect(response.body.success).toBe(true);
    });

    it('rejects a sync export whose body graphId contradicts the header', async () => {
      const other = await container.graphService.createGraph({ name: 'Route Test Contradiction Sync' });
      const response = await request(app)
        .post('/api/export/sync')
        .set('X-API-Key', writeKey)
        .set('X-Graph-Id', sourceGraph.id)
        .send({ graphId: other.id, scope: 'full' })
        .expect(400);
      expect(response.body.error.message).toContain('contradicts');
    });

    it('rejects an export job whose body graphId contradicts the header', async () => {
      const other = await container.graphService.createGraph({ name: 'Route Test Contradiction Job' });
      const response = await request(app)
        .post('/api/export/jobs')
        .set('X-API-Key', writeKey)
        .set('X-Graph-Id', sourceGraph.id)
        .send({ graphId: other.id, scope: 'full' })
        .expect(400);
      expect(response.body.error.message).toContain('contradicts');
    });
  });

  describe('what a partial copy goes by (#166, #174)', () => {
    let graphId: string;
    // A key of its own: these poll, and the per-key budget is shared by every test of this file.
    let copyKey: string;

    const copy = (body: object) =>
      request(app)
        .post('/api/graphs/copy')
        .set('Authorization', `Bearer ${copyKey}`)
        .send({ sourceGraphId: graphId, targetName: 'Part of it', ...body });
    const copied = async (body: object) => {
      const { id } = (await copy(body).expect(202)).body.data;
      await vi.waitFor(
        async () => {
          const status = await request(app).get(`/api/graphs/copy/${id}`).set('Authorization', `Bearer ${copyKey}`);
          expect(status.body.data.status).toBe('completed');
        },
        { timeout: 20_000, interval: 20 }
      );
      const { data } = (
        await request(app).get(`/api/graphs/${id}/data`).set('Authorization', `Bearer ${copyKey}`).expect(200)
      ).body;
      const ids = (list: Array<{ id: string }>) => list.map((entity) => entity.id).sort();
      return { events: ids(data.events), arcs: ids(data.arcs), links: ids(data.relationships) };
    };

    beforeAll(async () => {
      copyKey = (
        await container.authService.createApiKey({
          name: 'Partial copies',
          permissions: ['read:graphs', 'write:graphs'],
          rateLimit: { requestsPerMinute: 1000 },
        })
      ).key;
      graphId = (await container.graphService.createGraph({ name: 'Of two actors' })).id;
      const event = (id: string, actor: string, year: number, arcId?: string) => ({
        type: 'event' as const,
        id,
        data: {
          id,
          description: id,
          actor,
          target: 'T',
          timestamp: `${year}-01-01T00:00:00.000Z`,
          ...(arcId ? { metadata: { arcId } } : {}),
        },
      });
      const arc = (id: string, level: number, parent: string | null) => ({
        type: 'arc' as const,
        id,
        data: {
          id,
          name: id,
          description: id,
          start_time: '1800-01-01T00:00:00.000Z',
          end_time: '1900-01-01T00:00:00.000Z',
          level,
          parent_arc_id: parent,
          metadata: parent ? { parentArcId: parent } : {},
        },
      });
      const link = (id: string, cause: string, effect: string, confidence: number) => ({
        type: 'relationship' as const,
        id,
        data: {
          id,
          cause_event_id: cause,
          effect_event_id: effect,
          weight: 0.5,
          confidence,
          evidence: 'x',
          relationship_type: 'direct',
        },
      });
      const added = [
        event('a1', 'Ada', 1840, 'inner'),
        event('a2', 'Ada', 1845, 'inner'),
        event('a3', 'Ada', 1850),
        event('b1', 'Babbage', 1842, 'other'),
        arc('outer', 0, null),
        arc('inner', 1, 'outer'),
        arc('other', 0, null),
        link('sure', 'a1', 'a2', 0.9),
        link('unsure', 'a2', 'a3', 0.3),
      ];
      await container.graphRepository.commitChanges(graphId, { added, modified: [], deleted: [] }, 'import');
      await container.liveStoreSyncService.materialize(graphId, 'import');
    });

    it("brings the arcs an actor's events are in, and the arcs above them", async () => {
      expect(await copied({ copyType: 'filtered', filter: { actors: ['Ada'], targets: [] } })).toEqual({
        events: ['a1', 'a2', 'a3'],
        arcs: ['inner', 'outer'],
        links: ['sure', 'unsure'],
      });
    });

    it('takes the empty eventTypes an app page opened before it was dropped sends', async () => {
      const { events } = await copied({
        copyType: 'filtered',
        filter: { actors: ['Ada'], targets: [], eventTypes: [] },
      });
      expect(events).toEqual(['a1', 'a2', 'a3']);
    });

    it('leaves out the links less sure than asked for', async () => {
      expect(await copied({ copyType: 'filtered', filter: { minConfidence: 0.5 } })).toEqual({
        events: ['a1', 'a2', 'a3', 'b1'],
        arcs: ['inner', 'other', 'outer'],
        links: ['sure'],
      });
    });

    it.each([
      ['a filter it does not know', { copyType: 'filtered', filter: { eventTypes: ['battle'] } }, 'eventTypes'],
      ['the name GET /events uses', { copyType: 'filtered', filter: { involving: ['Ada'] } }, 'involving'],
      ['an unknown filter beside a known one', { copyType: 'filtered', filter: { actors: ['Ada'], x: 1 } }, 'x'],
      ['an empty filter', { copyType: 'filtered', filter: {} }, 'nothing to filter by'],
      [
        'a filter of empty lists',
        { copyType: 'filtered', filter: { actors: [], targets: [] } },
        'nothing to filter by',
      ],
      ['no filter', { copyType: 'filtered' }, 'filter is required'],
      ['a filter that is a list', { copyType: 'filtered', filter: ['Ada'] }, 'must be an object'],
      ['an actor that is no list', { copyType: 'filtered', filter: { actors: 'Ada' } }, 'actors must be an array'],
      ['a level that is no number', { copyType: 'filtered', filter: { arcLevels: ['0'] } }, 'arcLevels must be'],
      ['a confidence past 1', { copyType: 'filtered', filter: { minConfidence: 2 } }, 'minConfidence must be'],
      ['a filter with no copyType', { filter: { actors: ['Ada'] } }, 'copyType \\"filtered\\"'],
      ['a range with no copyType', { timeRange: { start: '1840', end: '1850' } }, 'copyType \\"time_range\\"'],
    ])('refuses %s, and makes no graph', async (_what, body, says) => {
      const graphs = async () => (await container.graphService.listGraphs({ limit: 1000, offset: 0 })).total;
      const before = await graphs();
      const refused = await copy(body).expect(400);
      expect(JSON.stringify(refused.body.error)).toContain(says);
      expect(await graphs()).toBe(before);
    });
  });

  describe('the limit on merges (#173)', () => {
    const merge = (key: string, body: object) =>
      request(app)
        .post(`/api/graphs/${sourceGraph.id}/merge`)
        .set('Authorization', `Bearer ${key}`)
        .send({ sourceGraphId: sourceGraph.id, conflictResolution: 'keep-target', ...body });
    const newKey = async (name: string) =>
      (await container.authService.createApiKey({ name, permissions: ['read:graphs', 'write:graphs'] })).key;

    it('holds each key to ten a minute with a 429, and counts no preview', async () => {
      vi.spyOn(container.graphService, 'mergeGraph').mockResolvedValue({
        success: true,
        conflicts: [],
        anomalies: [],
      } as unknown as Awaited<ReturnType<typeof container.graphService.mergeGraph>>);
      const key = await newKey('Merger');
      for (let i = 0; i < 12; i++) expect((await merge(key, { dryRun: true })).status).toBe(200);
      for (let i = 0; i < 10; i++) expect((await merge(key, {})).status).toBe(200);

      const refused = await merge(key, {});
      expect(refused.status).toBe(429);
      expect(refused.body.error.code).toBe('RATE_LIMITED');
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
      expect(refused.body.error.retryAfter).toBe(Number(refused.headers['retry-after']));

      // A preview still works, and another key has its own ten.
      expect((await merge(key, { dryRun: true })).status).toBe(200);
      expect((await merge(await newKey('Another merger'), {})).status).toBe(200);
    });
  });

  describe("the number of a graph's newest version (#173)", () => {
    it('is in every answer that gives a graph, and is one a rollback takes', async () => {
      const ownKey = (
        await container.authService.createApiKey({ name: 'Versions', permissions: ['read:graphs', 'write:graphs'] })
      ).key;
      const graph = await container.graphService.createGraph({ name: 'Numbered' });
      await container.graphRepository.commitChanges(
        graph.id,
        { added: [{ type: 'event', id: 'e1', data: { id: 'e1', description: 'One' } }], modified: [], deleted: [] },
        'create'
      );
      // Changes to the record move its own counter past the versions.
      await container.graphService.updateGraph(graph.id, { name: 'Numbered again' });
      await container.graphService.updateGraph(graph.id, { name: 'And again' });
      const auth = (req: request.Test) => req.set('Authorization', `Bearer ${ownKey}`);

      const versions = (await auth(request(app).get(`/api/graphs/${graph.id}/versions`)).expect(200)).body.data;
      const newest = Math.max(...versions.map((version: { version: number }) => version.version));
      const read = (await auth(request(app).get(`/api/graphs/${graph.id}`)).expect(200)).body.data;
      expect(read.headVersion).toBe(newest);
      expect(read.version).not.toBe(newest);
      const list = (await auth(request(app).get('/api/graphs?limit=1000')).expect(200)).body.data;
      expect(list.find((entry: IGraph) => entry.id === graph.id).headVersion).toBe(newest);

      const server = app.listen(0);
      try {
        const engine = new RemoteEngine(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, ownKey);
        const info = await engine.getGraph(graph.id);
        expect(info.currentVersion).toBe(`v${newest}`);
        // An update, a create and a branch say it too.
        expect((await engine.setGraphCalendar(graph.id, null)).currentVersion).toBe(`v${newest}`);
        const read = async (id: string) => (await engine.getGraph(id)).currentVersion;
        const created = await engine.createGraph('Numbered from the start');
        expect(created.currentVersion).toBe(await read(created.id));
        expect(created.currentVersion).not.toBe('unknown');
        const branch = await engine.branchGraph(graph.id, 'Numbered branch');
        expect(branch.currentVersion).toMatch(/^v\d+$/);
        expect(branch.currentVersion).toBe(await read(branch.id));
        expect(await engine.rollbackGraph(graph.id, info.currentVersion)).toEqual({
          success: true,
          restoredVersion: `v${newest}`,
          currentVersion: `v${newest + 1}`,
        });
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    });
  });

  describe('merge validation (frontend apiClient.graphs.merge)', () => {
    it.each([null, '', 'garbage'])(
      'POST /api/graphs/:id/merge rejects %j as a manual resolution value',
      async (invalidValue) => {
        // The route owns a value check as well as the service. Mocking the
        // service to succeed means a route that omitted its own check would
        // answer 200 here, so this asserts the route rejects before delegating
        // rather than merely observing that the service also rejects.
        const mergeSpy = vi
          .spyOn(container.graphService, 'mergeGraph')
          .mockResolvedValue({ success: true, newVersion: 1 });

        const response = await request(app)
          .post(`/api/graphs/${sourceGraph.id}/merge`)
          .set('X-API-Key', writeKey)
          .send({
            sourceGraphId: sourceGraph.id,
            conflictResolution: 'manual',
            manualResolutions: { 'event:any': invalidValue },
          })
          .expect(400);

        expect(response.body.error.message).toContain('keep-source');
        expect(mergeSpy).not.toHaveBeenCalled();
      }
    );

    it('refuses a merge whose source graph the key may not access', async () => {
      const otherGraph = await container.graphService.createGraph({ name: 'Merge Source Elsewhere' });
      const scoped = await container.authService.createApiKey({
        name: 'Graph Routes Scoped Write Key',
        permissions: ['read:graphs', 'write:graphs'],
        allowedGraphs: [sourceGraph.id],
      });
      const mergeSpy = vi.spyOn(container.graphService, 'mergeGraph');

      const response = await request(app)
        .post(`/api/graphs/${sourceGraph.id}/merge`)
        .set('X-API-Key', scoped.key)
        .send({ sourceGraphId: otherGraph.id, conflictResolution: 'keep-source', dryRun: true })
        .expect(403);

      expect(response.body.error.message).toContain(otherGraph.id);
      expect(mergeSpy).not.toHaveBeenCalled();
    });

    it('accepts a harmonized compromise payload and passes it to the service', async () => {
      const mergeSpy = vi
        .spyOn(container.graphService, 'mergeGraph')
        .mockResolvedValue({ success: true, newVersion: 1 });

      const mergedValue = {
        description: 'Blended',
        actor: 'Actor 1',
        target: 'Target 1',
        timestamp: '2024-01-01T00:00:00Z',
      };

      const response = await request(app)
        .post(`/api/graphs/${sourceGraph.id}/merge`)
        .set('X-API-Key', writeKey)
        .send({
          sourceGraphId: sourceGraph.id,
          conflictResolution: 'manual',
          manualResolutions: {
            'event:event-1': { strategy: 'merged', value: mergedValue },
          },
        })
        .expect(200);

      expect(mergeSpy).toHaveBeenCalledWith(
        sourceGraph.id,
        expect.objectContaining({
          conflictResolution: 'manual',
          manualResolutions: {
            'event:event-1': { strategy: 'merged', value: mergedValue },
          },
        }),
        // The key that asks.
        expect.any(String)
      );
      expect(response.body.success).toBe(true);
    });

    it.each([
      ['a payload that is not an object', { strategy: 'merged', value: 'everything' }],
      ['a payload that is an array', { strategy: 'merged', value: ['a'] }],
      ['a payload that is null', { strategy: 'merged', value: null }],
      ['an unknown strategy', { strategy: 'blend', value: { description: 'x' } }],
    ])('rejects %s as a harmonized compromise', async (_label, invalidValue) => {
      const mergeSpy = vi
        .spyOn(container.graphService, 'mergeGraph')
        .mockResolvedValue({ success: true, newVersion: 1 });

      const response = await request(app)
        .post(`/api/graphs/${sourceGraph.id}/merge`)
        .set('X-API-Key', writeKey)
        .send({
          sourceGraphId: sourceGraph.id,
          conflictResolution: 'manual',
          manualResolutions: { 'event:any': invalidValue },
        })
        .expect(400);

      expect(response.body.error.message).toContain('manualResolutions');
      expect(mergeSpy).not.toHaveBeenCalled();
    });

    it('returns the anomalies of a refused dry run', async () => {
      // A dry run that finds a causal cycle is refused with 409 and the
      // anomalies, so the caller can see what is wrong before writing.
      vi.spyOn(container.graphService, 'mergeGraph').mockResolvedValue({
        success: false,
        dryRun: true,
        conflicts: [],
        anomalies: [
          {
            type: 'causal_cycle',
            message: 'Causal cycle detected: e1 -> e2 -> e1',
            details: { cycle: ['e1', 'e2', 'e1'] },
          },
        ],
      });

      const response = await request(app)
        .post(`/api/graphs/${sourceGraph.id}/merge`)
        .set('X-API-Key', writeKey)
        .send({ sourceGraphId: sourceGraph.id, conflictResolution: 'keep-target', dryRun: true })
        .expect(409);

      expect(response.body.success).toBe(false);
      expect(response.body.anomalies).toHaveLength(1);
      expect(response.body.anomalies[0].type).toBe('causal_cycle');
      expect(response.body.anomalies[0].message).toContain('Causal cycle');
    });

    it('returns the anomalies of a clean dry run', async () => {
      vi.spyOn(container.graphService, 'mergeGraph').mockResolvedValue({
        success: true,
        dryRun: true,
        conflicts: [],
        anomalies: [],
      });

      const response = await request(app)
        .post(`/api/graphs/${sourceGraph.id}/merge`)
        .set('X-API-Key', writeKey)
        .send({ sourceGraphId: sourceGraph.id, conflictResolution: 'keep-target', dryRun: true })
        .expect(200);

      expect(response.body.success).toBe(true);
      expect(response.body.anomalies).toEqual([]);
      expect(response.body.dryRun).toBe(true);
    });

    it('reports a payload the service refuses as a 400', async () => {
      // The service refuses a payload that would corrupt the entity; the
      // route has to surface that as a client error rather than a 500.
      vi.spyOn(container.graphService, 'mergeGraph').mockRejectedValue(
        new ValidationError(
          "The merge was refused: The merged event 'event1' is not usable: timestamp must stay a string",
          'manualResolutions'
        )
      );

      const response = await request(app)
        .post(`/api/graphs/${sourceGraph.id}/merge`)
        .set('X-API-Key', writeKey)
        .send({
          sourceGraphId: sourceGraph.id,
          conflictResolution: 'manual',
          manualResolutions: {
            'event:event-1': { strategy: 'merged', value: { timestamp: 1 } },
          },
        })
        .expect(400);

      expect(response.body.error.message).toContain('must stay a string');
    });
  });
});
