/**
 * @vitest-environment node
 */

/**
 * The remote engine, exercised against a stand-in for the daemon.
 *
 * The stand-in answers the routes the daemon really serves, in the daemon's
 * own response shape, and records every request it receives. That is what
 * makes the two properties this file checks observable: the requests name the
 * graph they are about in the header the daemon reads, and they call the
 * routes that exist.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express, { Express, Request, Response } from 'express';
import { AddressInfo } from 'net';
import { type WorldCalendarSet, legacyCalendarSet } from '@althistory/calendar';
import { RemoteEngine } from './engine/RemoteEngine';
import { unreadableNotice } from './engine/unreadable';
import { ExitCode } from './utils/exitCodes';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

interface RecordedRequest {
  method: string;
  path: string;
  graphId: string | undefined;
  body: unknown;
  query: Request['query'];
}

interface FakeEvent {
  id: string;
  description: string;
  actor: string;
  target: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

interface FakeArc {
  id: string;
  name: string;
  description: string;
  start_time: string;
  end_time: string;
  level: number;
  metadata?: Record<string, unknown>;
  /** The graph the arc lives in. */
  graphId?: string;
}

interface FakeRelationship {
  id: string;
  cause_event_id: string;
  effect_event_id: string;
  weight: number;
  confidence: number;
  evidence: string;
  relationship_type: string;
}

/**
 * A stand-in for the daemon.
 *
 * It serves the routes the CLI is allowed to call, in the shapes the daemon
 * answers in: `{ success, data }` for most routes, the export document for
 * the export route, and the events of the graph the `X-Graph-Id` header
 * names.
 */
function createDaemon(): { app: Express; requests: RecordedRequest[]; state: DaemonState } {
  const requests: RecordedRequest[] = [];
  const state: DaemonState = {
    events: [],
    arcs: [],
    relationships: [],
  };

  const app = express();
  app.use(express.json());
  app.use((req: Request, _res: Response, next: () => void) => {
    requests.push({
      method: req.method,
      path: req.path,
      graphId: req.get('X-Graph-Id') || undefined,
      body: req.body,
      query: req.query,
    });
    next();
  });

  const eventsOf = (req: Request): FakeEvent[] => {
    const graphId = req.get('X-Graph-Id');
    if (!graphId) return state.events;
    return state.events.filter((event) => (event.metadata?.graphId ?? 'g1') === graphId);
  };

  app.get('/health', (_req, res) => {
    res.json(state.health ?? { status: 'healthy', uptime: 12 });
  });

  app.get('/api/graphs', (_req, res) => {
    if (state.failGraphsListAlways) {
      res.status(429).json({ error: { message: 'Too many requests' } });
      return;
    }
    if (state.failGraphsListOnce) {
      state.failGraphsListOnce = false;
      res.status(429).json({ error: { message: 'Too many requests' } });
      return;
    }
    res.json({
      success: true,
      data: state.graphs ?? [
        { id: 'g1', name: 'First', version: 1 },
        { id: 'g2', name: 'Second', version: 1 },
      ],
    });
  });

  app.get('/api/graphs/:id', (_req, res, next) => {
    if (!state.refuseGraph) return next();
    res.status(403).json({ error: { message: 'This key cannot read graphs' } });
  });

  app.get('/api/graphs/:id/data', (req, res) => {
    const graphId = req.params.id;
    const events = state.events.filter((event) => (event.metadata?.graphId ?? 'g1') === graphId);
    const arcs = state.arcs.filter((arc) => (arc.graphId ?? 'g1') === graphId);
    res.json({
      success: true,
      data: {
        events,
        arcs,
        relationships: state.relationships,
        pressures: [],
      },
      counts: { events: events.length, arcs: arcs.length, relationships: state.relationships.length },
    });
  });

  app.get('/api/events', (req, res) => {
    const events = eventsOf(req);
    res.json({
      success: true,
      data: events,
      pagination: { limit: 1000, offset: 0, total: events.length, hasMore: false },
    });
  });

  app.post('/api/events', (req, res) => {
    const created: FakeEvent = {
      id: `event-${state.events.length + 1}`,
      description: String(req.body.description ?? ''),
      actor: String(req.body.actor ?? 'Unknown'),
      target: String(req.body.target ?? 'Unknown'),
      timestamp: String(req.body.timestamp ?? new Date().toISOString()),
      metadata: { graphId: req.get('X-Graph-Id') ?? 'g1', ...(req.body.metadata || {}) },
    };
    state.events.push(created);
    res.status(201).json({ success: true, data: created, message: 'Event created successfully' });
  });

  app.get('/api/events/:id', (req, res) => {
    const event = state.events.find((e) => e.id === req.params.id);
    if (!event) {
      res.status(404).json({ error: { message: 'Event not found' } });
      return;
    }
    res.json({ success: true, data: event });
  });

  app.put('/api/events/:id', (req, res) => {
    const event = state.events.find((e) => e.id === req.params.id);
    if (!event) {
      res.status(404).json({ error: { message: 'Event not found' } });
      return;
    }
    Object.assign(event, req.body);
    res.json({ success: true, data: event, message: 'Event updated successfully' });
  });

  app.get('/api/arcs', (req, res) => {
    const graphId = req.get('X-Graph-Id') ?? 'g1';
    const arcs = state.arcs.filter((arc) => (arc.graphId ?? 'g1') === graphId);
    res.json({
      success: true,
      data: arcs,
      pagination: { limit: 1000, offset: 0, total: arcs.length, hasMore: false },
    });
  });

  app.post('/api/arcs', (req, res) => {
    const created: FakeArc = {
      id: `arc-${state.arcs.length + 1}`,
      name: String(req.body.name ?? ''),
      description: String(req.body.description ?? ''),
      start_time: String(req.body.start_time ?? ''),
      end_time: String(req.body.end_time ?? ''),
      level: Number(req.body.level ?? 0),
      metadata: req.body.metadata,
    };
    state.arcs.push(created);
    res.status(201).json({ success: true, data: created, message: 'Arc created successfully' });
  });

  app.get('/api/arcs/:id', (req, res) => {
    const arc = state.arcs.find((a) => a.id === req.params.id);
    if (!arc) {
      res.status(404).json({ error: { message: 'Arc not found' } });
      return;
    }
    res.json({ success: true, data: arc });
  });

  app.post('/api/causal/link', (req, res) => {
    const { causeEventId, effectEventId, relationship } = req.body as {
      causeEventId: string;
      effectEventId: string;
      relationship: { type: string; strength: number; confidence: number; evidence: string };
    };
    const stored: FakeRelationship = {
      id: `rel-${state.relationships.length + 1}`,
      cause_event_id: causeEventId,
      effect_event_id: effectEventId,
      weight: Number(relationship?.strength ?? 1),
      confidence: Number(relationship?.confidence ?? 1),
      evidence: String(relationship?.evidence ?? ''),
      relationship_type: String(relationship?.type ?? 'direct'),
    };
    state.relationships.push(stored);
    res.status(201).json({
      success: true,
      // The real route answers with the stored link, id included.
      data: {
        cause: { id: causeEventId },
        effect: { id: effectEventId },
        relationship:
          state.echoLinkId === false
            ? relationship
            : {
                ...relationship,
                id: stored.id,
                evidence: stored.evidence,
                weight: stored.weight,
                relationship_type: stored.relationship_type,
              },
      },
      message: 'Causal link created successfully',
    });
  });

  app.get('/api/causal/relationships', (_req, res) => {
    res.json({ success: true, data: state.relationships });
  });

  app.delete('/api/causal/link', (req, res) => {
    const { causeEventId, effectEventId } = req.body as { causeEventId: string; effectEventId: string };
    // The daemon looks its ends up before it deletes a link, and answers 404
    // when one of them is gone.
    const graphId = req.get('X-Graph-Id') ?? 'g1';
    const known = (id: string): boolean =>
      state.events.some((event) => event.id === id && (event.metadata?.graphId ?? 'g1') === graphId);
    if (!known(causeEventId) || !known(effectEventId)) {
      res.status(404).json({ error: { message: 'Event not found' } });
      return;
    }
    const index = state.relationships.findIndex(
      (r) => r.cause_event_id === causeEventId && r.effect_event_id === effectEventId
    );
    if (index >= 0) state.relationships.splice(index, 1);
    res.json({ success: true, message: 'Causal link removed successfully' });
  });

  /**
   * The daemon's ingestion route: it runs the extractor and returns a review
   * job. Nothing is written, and the job holds the entities until a reviewer
   * approves it.
   *
   * The shapes are the ones the daemon really answers in: an event carries
   * the source of the reading that produced it -- `llm` for the model path,
   * `text` for the pattern path -- and the result names the reading as a
   * whole with `llm-generated` or `text-extraction`.
   */
  const importResult = {
    success: true,
    graphId: 'g1',
    graphVersion: 2,
    imported: { events: 1, arcs: 0, relationships: 0, pressures: 0 },
    skipped: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
    errors: [] as unknown[],
    warnings: [{ path: '$.metadata.calendar', code: 'CALENDAR_MISMATCH', message: 'shown as Gregorian dates' }],
  };
  app.post('/api/import', (_req, res) => {
    // Above its threshold the daemon answers 202 and runs the import as a job.
    if (state.importJob) {
      res.status(202).json({ success: true, async: true, jobId: 'import-job-1', message: 'Import started.' });
      return;
    }
    if (state.importRefusal) {
      const rest = { ...importResult, success: false, graphId: '', async: false };
      // As the server answers now (the error envelope, its errors in details), or as an older one did.
      if (state.importRefusalShape === 'flat') res.status(400).json({ ...rest, errors: [state.importRefusal] });
      else {
        const { errors: _errors, ...withoutErrors } = rest;
        void _errors;
        res.status(400).json({
          ...withoutErrors,
          error: {
            code: 'IMPORT_REFUSED',
            message: 'The import was refused',
            details: { errors: [state.importRefusal] },
            timestamp: '',
            path: '/api/import',
            requestId: 'r',
          },
        });
      }
      return;
    }
    res.status(201).json({ ...importResult, async: false });
  });
  app.get('/api/import/jobs/:jobId', (req, res) => {
    const job = state.importJob;
    if (!job || req.params.jobId !== 'import-job-1' || job.lost) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    const failure = job.failReads?.shift();
    if (failure !== undefined && failure !== 0) {
      if (failure === 429) res.setHeader('Retry-After', job.retryAfter ?? '7');
      res.status(failure).json({ error: 'Not now' });
      return;
    }
    if (job.daemonNow) res.setHeader('Date', new Date(job.daemonNow).toUTCString());
    job.polls += 1;
    const done = !job.stuckSince && job.polls >= 2;
    res.json({
      id: 'import-job-1',
      ...(job.stuckSince ? { startedAt: job.stuckSince } : {}),
      status: done ? job.outcome : 'processing',
      progress: done ? 100 : 50,
      createdAt: '2026-01-01T00:00:00.000Z',
      ...(done && job.outcome === 'completed'
        ? {
            result: {
              ...importResult,
              graphId: 'big-graph',
              imported: { events: 120, arcs: 0, relationships: 0, pressures: 0 },
            },
          }
        : {}),
      ...(done && job.outcome === 'failed'
        ? {
            result: {
              ...importResult,
              success: false,
              graphId: '',
              errors: [
                {
                  path: '$.version',
                  code: 'VERSION_MISMATCH',
                  message: "Unsupported version: 9.9. Expected '1.0' or '1.1'",
                },
              ],
            },
          }
        : {}),
    });
  });

  app.post('/api/ingest/text', (req, res) => {
    const useLLM = (req.body as { useLLM?: boolean }).useLLM !== false;
    const modelAnswered = state.ingestSourceType ? state.ingestSourceType === 'llm' : useLLM;
    const eventSourceType = modelAnswered ? 'llm' : 'text';
    const resultSourceType = modelAnswered ? 'llm-generated' : 'text-extraction';
    res.json({
      jobId: 'job-1',
      status: 'review',
      extraction: {
        events: [
          {
            tempId: 'e1',
            description: 'The Congress votes',
            actor: 'Continental Congress',
            target: 'King George III',
            timestamp: '1776-07-04T00:00:00Z',
            ...(state.ingestDate ?? {}),
            confidence: 0.9,
            source: {
              type: eventSourceType,
              extractedAt: '2026-01-01T00:00:00Z',
            },
            selected: true,
            edited: false,
          },
        ],
        arcs: [],
        relationships: [],
        sources: [
          {
            id: `${resultSourceType}-source`,
            type: resultSourceType,
            accessedAt: '2026-01-01T00:00:00Z',
            confidence: 0.9,
            entityIds: ['e1'],
          },
        ],
        overallConfidence: 0.9,
      },
      validationIssues: [],
    });
  });

  app.post('/api/ingest/wikidata', (_req, res) => {
    res.json({
      jobId: 'job-2',
      status: 'review',
      extraction: {
        events: [],
        arcs: [],
        relationships: [],
        sources: [],
        overallConfidence: 0,
        droppedRows: {
          total: 3,
          reasons: [
            {
              reason: 'before-timeline',
              count: 3,
              items: 3,
              itemIds: ['Q1', 'Q2', 'Q3'],
              description: 'the date is beyond the timeline (older than about 285 million years)',
            },
          ],
        },
      },
      validationIssues: [],
    });
  });

  const exportDocument = (): Record<string, unknown> => ({
    version: '1.0',
    metadata: {
      graphId: 'g1',
      graphName: 'First',
      description: '',
      graphVersion: 1,
      ...(state.calendar ? { calendar: state.calendar } : {}),
    },
    data: {
      events: state.events,
      arcs: state.arcs,
      causalRelationships: state.relationships,
      inferredPressures: [],
    },
  });

  app.get('/api/export', (_req, res) => {
    // A graph above the entity threshold is answered with a job instead of
    // the document, exactly as the daemon does.
    if (state.asyncExport) {
      res.status(202).json({
        success: true,
        data: { jobId: 'job-1', type: 'export', status: 'pending', entityCount: 5000 },
        message: 'Export has 5000 entities, above the 1000-entity synchronous limit; an export job was created',
      });
      return;
    }
    res.json(exportDocument());
  });

  app.get('/api/export/jobs/:jobId', (_req, res) => {
    const status = state.exportJobStatus ?? 'completed';
    res.json({
      success: true,
      data: {
        id: 'job-1',
        type: 'export',
        status,
        progress: status === 'completed' ? 100 : 10,
        ...(status === 'failed' ? { error: 'the export ran out of room' } : {}),
      },
    });
  });

  app.get('/api/export/jobs/:jobId/download', (_req, res) => {
    res.json(exportDocument());
  });

  return { app, requests, state };
}

interface DaemonState {
  events: FakeEvent[];
  arcs: FakeArc[];
  relationships: FakeRelationship[];
  /** An older daemon answers a new link with the request's own relationship, no id. */
  echoLinkId?: boolean;
  /**
   * The source the ingestion route records its events with: `llm` when the
   * model answered, `text` when the patterns did.
   */
  ingestSourceType?: 'llm' | 'text';
  /** The date fields the ingestion preview gives its event (a month in a world's other calendar, say). */
  ingestDate?: { timestamp: string; datePrecision?: string; dateCalendar?: string };
  /** Whether `GET /api/graphs/:id` refuses the key (403), as a key allowed events but not graphs. */
  refuseGraph?: boolean;
  /** The world calendars the export document carries in its metadata. */
  calendar?: WorldCalendarSet;
  /** Whether `POST /api/import` answers 202 with a job, and how the job ends (on its second poll). */
  importJob?: {
    outcome: 'completed' | 'failed';
    polls: number;
    /** Statuses the next reads of the job fail with, in order (0: that read succeeds; a 429 carries Retry-After). */
    failReads?: number[];
    /** The Retry-After a 429 carries (default 7 seconds). */
    retryAfter?: string;
    /** The daemon's clock, as its answers' Date header gives it. */
    daemonNow?: string;
    /** The job is gone (a daemon restart). */
    lost?: boolean;
    /** The job stays "processing", having started then. */
    stuckSince?: string;
  };
  /** An error `POST /api/import` refuses the document with (a 400 carrying the result). */
  importRefusal?: { path: string; code: string; message: string };
  /** `flat`: the import's errors beside the result, as a server before the error envelope sent them. */
  importRefusalShape?: 'flat';
  /** Whether `GET /export` answers 202 with a job instead of the document. */
  asyncExport?: boolean;
  /** The status the export job reports while it is being polled. */
  exportJobStatus?: 'pending' | 'completed' | 'failed';
  /** The graphs the daemon lists. */
  graphs?: Array<{ id: string; name: string; version?: number; headVersion?: number | null }>;
  /** Whether the next request for the graphs is rate limited. */
  failGraphsListOnce?: boolean;
  /** Whether every request for the graphs is rate limited. */
  failGraphsListAlways?: boolean;
  /** What `/health` answers, when a test says. */
  health?: Record<string, unknown>;
}

describe('RemoteEngine against a stand-in daemon', () => {
  let daemon: ReturnType<typeof createDaemon>;
  let server: ReturnType<Express['listen']>;
  let baseUrl: string;
  let engine: RemoteEngine;

  beforeEach(async () => {
    daemon = createDaemon();
    server = daemon.app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
    // Polls (an import job's) do not wait in a test.
    engine = new RemoteEngine(baseUrl, undefined, { sleep: async () => undefined });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('reports the storage mode the daemon names in /health (#84)', async () => {
    const database = { neo4j: true, redis: true };
    daemon.state.health = { status: 'healthy', uptime: 3, database, mode: 'cloud' };
    expect((await engine.getHealth()).mode).toBe('cloud');
    daemon.state.health = { status: 'healthy', uptime: 3, database: { neo4j: true, redis: false }, mode: 'local' };
    expect((await engine.getHealth()).mode).toBe('local');
    // A server from before `mode`: only cloud mode runs Redis.
    daemon.state.health = { status: 'healthy', uptime: 3, database };
    expect((await engine.getHealth()).mode).toBe('cloud');
  });

  it('tells a graph with no version from one whose version the daemon did not give', async () => {
    daemon.state.graphs = [
      { id: 'g1', name: 'Numbered', headVersion: 0 },
      { id: 'g2', name: 'Empty', headVersion: null },
      { id: 'g3', name: 'Unread' },
    ];
    expect((await engine.listGraphs()).map((graph) => graph.currentVersion)).toEqual(['v0', 'none', 'unknown']);
  });

  it('names the graph in the header the daemon reads on every graph-scoped request', async () => {
    await engine.createEvent('g1', {
      description: 'The Congress votes',
      timestamp: '1776-07-04T00:00:00Z',
      actor: 'Continental Congress',
      target: 'King George III',
    });
    await engine.listEvents('g1');
    await engine.createArc('g1', {
      name: 'The Revolution',
      startTime: '1775-04-19T00:00:00Z',
      endTime: '1783-09-03T00:00:00Z',
    });
    await engine.listArcs('g1');
    await engine.listCausalLinks('g1');
    await engine.exportGraph('g1', 'json');

    const graphScoped = daemon.requests.filter((request) => /^\/api\/(events|arcs|causal|export)/.test(request.path));

    expect(graphScoped.length).toBeGreaterThan(4);
    for (const request of graphScoped) {
      expect(request.graphId).toBe('g1');
    }
  });

  it("reads an agent's timestamp as the direct engine does, before anything is sent", async () => {
    await engine.createEvent('g1', { description: 'Zoneless', timestamp: '1870-02-14 09:30' });
    await engine.createEvent('g1', { description: 'A month', timestamp: '1871-03' });
    const posted = daemon.requests.filter((request) => request.path === '/api/events' && request.method === 'POST');
    expect(posted.map((request) => (request.body as { timestamp: string }).timestamp)).toEqual([
      '1870-02-14T09:30:00.000Z',
      '1871-03-01T00:00:00.000Z',
    ]);
    expect((posted[1]!.body as { metadata: Record<string, unknown> }).metadata.datePrecision).toBe('month');

    // Prose is refused here, as in direct mode, and never reaches the daemon.
    await expect(engine.createEvent('g1', { description: 'Prose', timestamp: 'Feb 14 1870' })).rejects.toThrow(
      /Invalid timestamp/
    );
    await expect(engine.updateEvent('g1', 'event-1', { timestamp: 'Feb 14 1870' })).rejects.toThrow(
      /Invalid timestamp/
    );
    expect(daemon.requests.filter((request) => request.path.startsWith('/api/events')).length).toBe(2);
  });

  it("sends text that needs the graph's calendars as written when the key cannot read the graph", async () => {
    daemon.state.refuseGraph = true;
    await engine.createEvent('g1', { description: 'A day', timestamp: '1871-03-04' });
    await engine.createEvent('g1', { description: 'A month', timestamp: '1871-03' });
    await engine.createEvent('g1', { description: 'In the world', timestamp: 'Thaw 4, 312 AR' });
    const posted = daemon.requests.filter((request) => request.path === '/api/events' && request.method === 'POST');
    const bodies = posted.map((request) => request.body as { timestamp: string; metadata?: Record<string, unknown> });
    // An ISO day is the same instant in any graph.
    expect(bodies[0]!.timestamp).toBe('1871-03-04T00:00:00.000Z');
    // A month is a period only a plain graph has, and the world's notation
    // reads only with its calendars: the route reads both, and records the precision.
    expect(bodies.slice(1).map((body) => body.timestamp)).toEqual(['1871-03', 'Thaw 4, 312 AR']);
    expect(bodies[1]!.metadata?.datePrecision).toBeUndefined();

    // The event list's filter takes instants only, so such a bound is refused here.
    await expect(engine.listEvents('g1', { from: 'Thaw 312 AR' })).rejects.toThrow(/cannot read the graph/);
  });

  it("shows an ingested date at the precision and in the calendar the server read, and passes on an import's warnings", async () => {
    daemon.state.ingestDate = { timestamp: '2026-01-01T00:00:00.000Z', datePrecision: 'month', dateCalendar: 'tide' };
    const result = await engine.ingestText('g1', 'x', { mode: 'pattern' });
    expect(result.entities.events[0]!.metadata).toEqual({ datePrecision: 'month', dateCalendar: 'tide' });

    const imported = await engine.importGraph(JSON.stringify({ version: '1.0', metadata: {}, data: { events: [] } }), {
      graphId: 'g1',
    });
    expect(imported.warnings).toEqual(['shown as Gregorian dates']);
  });

  it("keeps an event's metadata when its date changes, replacing only the date's precision", async () => {
    const created = await engine.createEvent('g1', {
      description: 'In an arc',
      timestamp: '1871-03',
      metadata: { arcId: 'arc_1', evidence: 'src', confidence: 0.4 },
      importance: 0.7,
    });
    expect(created.metadata?.datePrecision).toBe('month');

    await engine.updateEvent('g1', created.id, { timestamp: '1871-03-15' });
    const after = await engine.getEvent('g1', created.id);
    expect(after.timestamp).toBe('1871-03-15T00:00:00.000Z');
    // Everything else is still there: the arc, the evidence, the importance.
    expect(after.metadata).toMatchObject({ arcId: 'arc_1', evidence: 'src', confidence: 0.4, importance: 0.7 });
    expect(after.metadata?.datePrecision).toBeUndefined();

    // An arc's times are read as an event's are, before anything is sent.
    await expect(engine.createArc('g1', { name: 'Prose', startTime: 'Jan 1 1870', endTime: '1871' })).rejects.toThrow(
      /Invalid timestamp/
    );
    expect(daemon.requests.some((request) => request.path === '/api/arcs' && request.method === 'POST')).toBe(false);
  });

  it('unwraps the response envelope instead of returning it', async () => {
    const created = await engine.createEvent('g1', {
      description: 'The Congress votes',
      timestamp: '1776-07-04T00:00:00Z',
      actor: 'Continental Congress',
      target: 'King George III',
    });

    expect(created.id).toBe('event-1');
    expect(created.description).toBe('The Congress votes');

    const events = await engine.listEvents('g1');
    expect(Array.isArray(events)).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0].id).toBe('event-1');
  });

  it('sends a search to the daemon as the list route reads it (#106)', async () => {
    await engine.listEvents('g1', { search: '  Congress ', actor: 'Continental Congress' });
    const listed = daemon.requests.filter((request) => request.path === '/api/events' && request.method === 'GET');
    expect(listed.at(-1)!.query).toMatchObject({ q: 'Congress', actor: 'Continental Congress' });
  });

  it('calls the causal routes the daemon serves', async () => {
    await engine.createEvent('g1', {
      description: 'First',
      timestamp: '1775-04-19T00:00:00Z',
    });
    await engine.createEvent('g1', {
      description: 'Second',
      timestamp: '1776-07-04T00:00:00Z',
    });

    const link = await engine.createCausalLink('g1', {
      causeId: 'event-1',
      effectId: 'event-2',
      weight: 0.9,
      type: 'direct',
      reasoning: 'Because',
    });
    expect(link.causeId).toBe('event-1');
    expect(link.effectId).toBe('event-2');

    await engine.deleteCausalLink('g1', 'event-1', 'event-2');

    const paths = daemon.requests.map((request) => `${request.method} ${request.path}`);
    expect(paths).toContain('POST /api/causal/link');
    expect(paths).toContain('DELETE /api/causal/link');
    expect(paths).not.toContain('POST /api/causal');
    expect(paths).not.toContain('GET /api/causal');
    expect(paths).not.toContain('GET /api/causal/paths');
    expect(paths).not.toContain('DELETE /api/causal/links');
  });

  it('reports the link it made, not the oldest link of the same two events (#30)', async () => {
    await engine.createEvent('g1', { description: 'First', timestamp: '1775-04-19T00:00:00Z' });
    await engine.createEvent('g1', { description: 'Second', timestamp: '1776-07-04T00:00:00Z' });
    daemon.state.relationships.push({
      id: 'older-link',
      cause_event_id: 'event-1',
      effect_event_id: 'event-2',
      weight: 0.2,
      confidence: 1,
      evidence: 'The older link',
      relationship_type: 'indirect',
    });

    const link = await engine.createCausalLink('g1', {
      causeId: 'event-1',
      effectId: 'event-2',
      weight: 0.9,
      type: 'direct',
      reasoning: 'The new link',
    });

    expect(link.id).not.toBe('older-link');
    expect(link).toMatchObject({ weight: 0.9, type: 'direct', reasoning: 'The new link' });
    expect(daemon.requests.map((r) => `${r.method} ${r.path}`)).not.toContain('GET /api/causal/relationships');
  });

  it('looks the link up by its pair and evidence, newest match, when the daemon does not echo an id', async () => {
    await engine.createEvent('g1', { description: 'First', timestamp: '1775-04-19T00:00:00Z' });
    await engine.createEvent('g1', { description: 'Second', timestamp: '1776-07-04T00:00:00Z' });
    daemon.state.echoLinkId = false;
    const base = { causeId: 'event-1', effectId: 'event-2', weight: 0.9, type: 'direct' };

    const older = await engine.createCausalLink('g1', { ...base, reasoning: 'Same words' });
    const newer = await engine.createCausalLink('g1', { ...base, reasoning: 'Same words' });
    const other = await engine.createCausalLink('g1', { ...base, reasoning: 'Other words' });

    expect(older.id).not.toBe('');
    expect(newer.id).not.toBe(older.id); // the newest of the two matches, not the oldest
    expect(other.id).not.toBe(newer.id);
    expect(other.reasoning).toBe('Other words');
  });

  it('computes the diff from the graph data route, not from a route that does not exist', async () => {
    daemon.state.events.push({
      id: 'event-1',
      description: 'Only in the source',
      actor: 'A',
      target: 'B',
      timestamp: '1775-04-19T00:00:00Z',
      metadata: { graphId: 'g1' },
    });
    daemon.state.events.push({
      id: 'event-2',
      description: 'Only in the target',
      actor: 'A',
      target: 'B',
      timestamp: '1776-07-04T00:00:00Z',
      metadata: { graphId: 'g2' },
    });

    const diff = await engine.diffGraph('g1', 'g2');

    const paths = daemon.requests.map((request) => request.path);
    expect(paths).toContain('/api/graphs/g1/data');
    expect(paths).toContain('/api/graphs/g2/data');
    expect(paths).not.toContain('/api/graphs/diff');
    expect((diff.events as { added: number }).added).toBe(1);
    expect((diff.events as { deleted: number }).deleted).toBe(1);
  });

  it('does not take a record the daemon could not read for a difference', async () => {
    const event = { description: 'In both', actor: 'A', target: 'B', timestamp: '1775-04-19T00:00:00Z' };
    const data = (engine as unknown as { client: { get: (url: string) => Promise<unknown> } }).client;
    const get = vi.spyOn(data, 'get').mockImplementation(async (url) => ({
      data: {
        success: true,
        data: { events: url.includes('g1') ? [{ id: 'e1', ...event }] : [], arcs: [], relationships: [] },
        ...(url.includes('g2') ? { unreadable: [{ type: 'event', id: 'e1' }] } : {}),
      },
    }));
    const diff = await engine.diffGraph('g1', 'g2');
    get.mockRestore();
    expect(diff.events).toMatchObject({ added: 0, deleted: 0, modified: 0 });
    expect(diff.unreadable).toEqual({ source: [], target: [{ type: 'event', id: 'e1' }] });
    expect(unreadableNotice(diff)).toContain('1 of the target graph: event e1');
    expect(unreadableNotice({ events: {} })).toBe('');
  });

  it('finds causal paths from the relationships the daemon serves', async () => {
    daemon.state.relationships.push(
      {
        id: 'rel-1',
        cause_event_id: 'event-1',
        effect_event_id: 'event-2',
        weight: 1,
        confidence: 1,
        evidence: '',
        relationship_type: 'direct',
      },
      {
        id: 'rel-2',
        cause_event_id: 'event-2',
        effect_event_id: 'event-3',
        weight: 1,
        confidence: 1,
        evidence: '',
        relationship_type: 'direct',
      }
    );

    const result = await engine.findCausalPaths('g1', 'event-1', 'event-3');

    expect(result.count).toBe(1);
    expect(result.paths[0]).toEqual(['event-1', 'event-2', 'event-3']);
  });

  it('validates the graph it was asked about instead of always passing', async () => {
    // A link whose cause comes after its effect is a temporal paradox; the
    // validator has to see it.
    daemon.state.events.push(
      {
        id: 'event-1',
        description: 'The later event',
        actor: 'A',
        target: 'B',
        timestamp: '1900-01-01T00:00:00Z',
        metadata: { graphId: 'g1' },
      },
      {
        id: 'event-2',
        description: 'The earlier event',
        actor: 'A',
        target: 'B',
        timestamp: '1800-01-01T00:00:00Z',
        metadata: { graphId: 'g1' },
      }
    );
    daemon.state.relationships.push({
      id: 'rel-1',
      cause_event_id: 'event-1',
      effect_event_id: 'event-2',
      weight: 1,
      confidence: 1,
      evidence: '',
      relationship_type: 'direct',
    });

    const report = await engine.validateGraph('g1');

    expect(report.valid).toBe(false);
    expect(report.errorCount).toBeGreaterThan(0);
    expect(report.issues.some((issue) => issue.type === 'causal_direction')).toBe(true);
  });

  it('refuses to put an event into an arc that the graph does not hold', async () => {
    daemon.state.events.push({
      id: 'event-1',
      description: 'The Congress votes',
      actor: 'Continental Congress',
      target: 'King George III',
      timestamp: '1776-07-04T00:00:00Z',
      metadata: { graphId: 'g1' },
    });

    await expect(engine.assignEventToArc('g1', 'event-1', 'arc-that-is-not-there')).rejects.toThrow(/not found/i);
  });

  it('reports a remote ingestion as a preview, because the daemon writes nothing', async () => {
    const result = await engine.ingestText('g1', 'The Congress votes on 4 July 1776.', {
      mode: 'pattern',
    });

    // Nothing was created: the daemon holds the entities in a review job.
    expect(result.eventsCreated).toBe(0);
    // Not a dry run: the caller did not ask for one (#168).
    expect(result.dryRun).toBe(false);
    expect(result.pendingReview?.jobId).toBe('job-1');
    expect(result.pendingReview?.events).toBe(1);
    expect(result.entities.events).toHaveLength(1);
  });

  it('passes on the Wikidata rows the daemon left out, and why (#33)', async () => {
    const result = await engine.ingestWikidata('g1', { preset: 'historical-events' });

    expect(result.droppedRows).toMatchObject({ total: 3, reasons: [{ reason: 'before-timeline', count: 3 }] });
  });

  it('says that the daemon reads Wikipedia only, instead of failing as a server error', async () => {
    await expect(engine.ingestUrl('g1', 'https://example.org/history', {})).rejects.toThrow(/--direct/);
  });

  it('refuses to report a pattern extraction as a model one in remote mode either', async () => {
    // The stand-in answers with a pattern-made event even when the model was
    // asked for, which is what a daemon without a provider does.
    daemon.state.ingestSourceType = 'text';

    await expect(engine.ingestText('g1', 'The Congress votes on 4 July 1776.', { mode: 'llm' })).rejects.toThrow(
      /LLM extraction produced nothing/
    );
  });

  it('accepts a remote model extraction when the daemon answered with the model', async () => {
    // The daemon marks the events of the model path with the source `llm`,
    // which is what the providers put on the events they return.
    daemon.state.ingestSourceType = 'llm';

    const result = await engine.ingestText('g1', 'The Congress votes on 4 July 1776.', {
      mode: 'llm',
    });

    expect(result.pendingReview?.events).toBe(1);
    expect(result.entities.events[0].description).toBe('The Congress votes');
  });

  it('tries the graph list again after it was rate limited', async () => {
    // A failed list must not be cached: one 429 would otherwise make every
    // later lookup of the run fail, and the reference into the other graph
    // would be reported as a broken one.
    daemon.state.arcs.push({
      id: 'arc-elsewhere',
      name: 'An arc of the other graph',
      description: '',
      start_time: '1900-01-01T00:00:00Z',
      end_time: '1950-01-01T00:00:00Z',
      level: 0,
      graphId: 'g2',
    });
    daemon.state.events.push({
      id: 'event-1',
      description: 'An event that points across graphs',
      actor: 'A',
      target: 'B',
      timestamp: '1910-01-01T00:00:00Z',
      metadata: { graphId: 'g1', arcId: 'arc-elsewhere' },
    });

    // The first request for the graphs is rate limited.
    daemon.state.failGraphsListOnce = true;

    const report = await engine.validateGraph('g1', false, true);

    // The lookup that failed was reported, and the one that followed it
    // found the arc in the other graph.
    const crossGraph = report.issues.find((issue) => issue.type === 'cross_graph_reference');
    expect(crossGraph).toBeDefined();
    expect(crossGraph?.message).toContain('g2');
  });

  it('leaves a reference into another graph alone when the lookup fails', async () => {
    daemon.state.arcs.push({
      id: 'arc-elsewhere',
      name: 'An arc of the other graph',
      description: '',
      start_time: '1900-01-01T00:00:00Z',
      end_time: '1950-01-01T00:00:00Z',
      level: 0,
      graphId: 'g2',
    });
    daemon.state.events.push({
      id: 'event-1',
      description: 'An event that points across graphs',
      actor: 'A',
      target: 'B',
      timestamp: '1910-01-01T00:00:00Z',
      metadata: { graphId: 'g1', arcId: 'arc-elsewhere' },
    });

    // Every request for the graphs is rate limited.
    daemon.state.failGraphsListAlways = true;

    const report = await engine.validateGraph('g1', false, true);

    // The reference was not deleted: the lookup failed, so it could not be
    // checked, and a reference nobody could check is not a dangling one.
    const updated = daemon.requests.filter((request) => request.method === 'PUT');
    expect(updated).toHaveLength(0);
    expect(report.repairsApplied?.some((repair) => repair.includes('Removed orphan arc reference'))).toBe(false);
    expect(report.repairFailures?.some((failure) => failure.includes('arc-elsewhere'))).toBe(true);
  });

  it('does not claim that an orphan link was removed when the daemon refuses the delete', async () => {
    // The daemon looks the ends of a link up before it deletes it, so it
    // refuses to delete a link whose end is gone -- and the link is still
    // there afterwards. The report has to say that, not claim the orphan was
    // removed.
    daemon.state.events.push({
      id: 'event-1',
      description: 'The event that is there',
      actor: 'A',
      target: 'B',
      timestamp: '1900-01-01T00:00:00Z',
      metadata: { graphId: 'g1' },
    });
    daemon.state.relationships.push({
      id: 'rel-1',
      cause_event_id: 'event-that-is-gone',
      effect_event_id: 'event-1',
      weight: 1,
      confidence: 1,
      evidence: '',
      relationship_type: 'direct',
    });

    const report = await engine.validateGraph('g1', false, true);

    // The link is still there.
    expect(daemon.state.relationships).toHaveLength(1);
    // The report does not claim that it was deleted.
    expect(report.repairsApplied?.some((repair) => repair.includes('Deleted orphaned causal relationship'))).toBe(
      false
    );
    const failure = report.repairFailures?.find((entry) => entry.includes('rel-1'));
    expect(failure).toBeDefined();
    expect(failure).toContain('still there');
  });

  it('renders the export formats from the document the daemon serves', async () => {
    daemon.state.events.push({
      id: 'event-1',
      description: 'The Congress votes',
      actor: 'Continental Congress',
      target: 'King George III',
      timestamp: '1776-07-04T00:00:00Z',
      metadata: { graphId: 'g1' },
    });

    const markdown = await engine.exportGraph('g1', 'markdown');
    expect(markdown.content).toContain('# Timeline Context');
    expect(markdown.content).toContain('The Congress votes');

    const graphml = await engine.exportGraph('g1', 'graphml');
    expect(graphml.content).toContain('<graphml');
    expect(graphml.content).toContain('event-1');
  });

  it("dates a world's events in its calendar, at their precision, in every format it renders", async () => {
    daemon.state.calendar = legacyCalendarSet({ epochYear: 1000, eraLabel: 'AR', name: 'Reckoning' });
    daemon.state.events.push(
      {
        id: 'event-1',
        description: 'The tide turns',
        actor: 'A',
        target: 'B',
        timestamp: '1311-03-04T00:00:00.000Z',
        metadata: { graphId: 'g1' },
      },
      {
        id: 'event-2',
        description: 'A year of storms',
        actor: 'A',
        target: 'B',
        timestamp: '1312-01-01T00:00:00.000Z',
        metadata: { graphId: 'g1', datePrecision: 'year' },
      }
    );

    const dot = (await engine.exportGraph('g1', 'dot')).content!;
    expect(dot).toContain('"event-1" [label="Mar 4, 312 AR\\nThe tide turns');
    expect(dot).toContain('"event-2" [label="313 AR\\nA year of storms');
    expect(dot).not.toContain('1311-03-04');

    const graphml = (await engine.exportGraph('g1', 'graphml')).content!;
    expect(graphml).toContain('<data key="d_world_date">Mar 4, 312 AR</data>');
    expect(graphml).toContain('<data key="d_world_date">313 AR</data>');
  });

  it('follows the export job the daemon starts for a large graph', async () => {
    // The daemon answers 202 with a job above its entity threshold. Rendering
    // that answer as a document would write a well-formed, empty graph and
    // report success.
    daemon.state.asyncExport = true;
    daemon.state.exportJobStatus = 'pending';
    daemon.state.events.push({
      id: 'event-1',
      description: 'The Congress votes',
      actor: 'Continental Congress',
      target: 'King George III',
      timestamp: '1776-07-04T00:00:00Z',
      metadata: { graphId: 'g1' },
    });

    // The job finishes on the second poll.
    let polls = 0;
    const originalStatus = daemon.state.exportJobStatus;
    const statusTimer = setInterval(() => {
      polls += 1;
      if (polls >= 2) daemon.state.exportJobStatus = 'completed';
    }, 20);

    try {
      const markdown = await engine.exportGraph('g1', 'markdown');
      expect(markdown.content).toContain('The Congress votes');
    } finally {
      clearInterval(statusTimer);
      daemon.state.exportJobStatus = originalStatus;
    }
  });

  it('reports a failed export job instead of writing an empty graph', async () => {
    daemon.state.asyncExport = true;
    daemon.state.exportJobStatus = 'failed';

    await expect(engine.exportGraph('g1', 'markdown')).rejects.toThrow(/export job job-1 ended as "failed"/);
  });

  it('waits for the import job the daemon starts for a large document and reports its result', async () => {
    // Above 100 entities the daemon answers 202 with a job; the CLI used to
    // read that answer as the result and report graph "imported" with nothing in it.
    daemon.state.importJob = { outcome: 'completed', polls: 0 };
    const result = await engine.importGraph(JSON.stringify({ version: '1.1', metadata: {}, data: { events: [] } }));
    expect(result.graphId).toBe('big-graph');
    expect(result.imported.events).toBe(120);
    expect(daemon.state.importJob.polls).toBe(2);
    expect(daemon.requests.find((request) => request.path === '/api/import')?.body).toMatchObject({
      mode: 'create-new',
    });
  });

  it('rides out failed reads of the job, waiting as long as Retry-After asks', async () => {
    const waits: number[] = [];
    const patient = new RemoteEngine(baseUrl, undefined, { sleep: async (ms: number) => void waits.push(ms) });
    daemon.state.importJob = { outcome: 'completed', polls: 0, failReads: [429, 503, 502] };
    const result = await patient.importGraph(JSON.stringify({ version: '1.1', metadata: {}, data: { events: [] } }));
    expect(result.graphId).toBe('big-graph');
    expect(waits.slice(0, 3)).toEqual([7000, 2000, 2000]);
  });

  it('names the job, and says it may still be running, when the reads keep failing', async () => {
    daemon.state.importJob = { outcome: 'completed', polls: 0, failReads: [500, 500, 500, 500, 500] };
    await expect(
      engine.importGraph(JSON.stringify({ version: '1.1', metadata: {}, data: { events: [] } }))
    ).rejects.toMatchObject({
      code: 'IMPORT_JOB_UNFINISHED',
      message: expect.stringMatching(
        /failed 5 times in a row \(the daemon answered 500\)\. The import job import-job-1 may still be running.*GET \/api\/import\/jobs\/import-job-1/
      ),
    });
  });

  it('waits ten minutes in all, however long the daemon asks it to wait between reads', async () => {
    const waits: number[] = [];
    const patient = new RemoteEngine(baseUrl, undefined, { sleep: async (ms: number) => void waits.push(ms) });
    // Four refusals asking for a minute each, then one read, over and over: the
    // budget of reads alone would let this run for hours.
    daemon.state.importJob = {
      outcome: 'completed',
      polls: 0,
      stuckSince: new Date().toISOString(),
      retryAfter: '60',
      failReads: Array.from({ length: 400 }, () => [429, 429, 429, 429, 0]).flat(),
    };
    await expect(
      patient.importGraph(JSON.stringify({ version: '1.1', metadata: {}, data: { events: [] } }))
    ).rejects.toThrow(/did not finish within 10 minutes/);
    expect(waits.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(10 * 60 * 1000);
  });

  it("judges a job stale by the daemon's clock, not this machine's", async () => {
    // Started five minutes before the daemon's now, which is two hours behind this machine's clock: a healthy job.
    const daemonNow = Date.now() - 2 * 60 * 60 * 1000;
    daemon.state.importJob = {
      outcome: 'completed',
      polls: 0,
      stuckSince: new Date(daemonNow - 5 * 60 * 1000).toISOString(),
      daemonNow: new Date(daemonNow).toISOString(),
    };
    await expect(
      engine.importGraph(JSON.stringify({ version: '1.1', metadata: {}, data: { events: [] } }))
    ).rejects.toThrow(/did not finish within 10 minutes/);
  });

  it('says the daemon lost the job, rather than a bare 404', async () => {
    daemon.state.importJob = { outcome: 'completed', polls: 0, lost: true };
    await expect(
      engine.importGraph(JSON.stringify({ version: '1.1', metadata: {}, data: { events: [] } }))
    ).rejects.toMatchObject({
      code: 'IMPORT_JOB_LOST',
      message: expect.stringMatching(/no longer knows the import job import-job-1: it may have restarted/),
    });
  });

  it('stops waiting for a job left "processing" past the stale-job threshold, and says it was probably lost', async () => {
    daemon.state.importJob = {
      outcome: 'completed',
      polls: 0,
      stuckSince: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
    };
    await expect(
      engine.importGraph(JSON.stringify({ version: '1.1', metadata: {}, data: { events: [] } }))
    ).rejects.toMatchObject({
      code: 'IMPORT_JOB_UNFINISHED',
      message: expect.stringMatching(
        /30-minute threshold for a stale job; it was probably lost when the daemon restarted\. The import job import-job-1 may still be running/
      ),
    });
    expect(daemon.state.importJob.polls).toBe(1);
  });

  it('fails when the import job fails, with the reasons the job recorded', async () => {
    daemon.state.importJob = { outcome: 'failed', polls: 0 };
    await expect(engine.importGraph(JSON.stringify({ version: '9.9', metadata: {}, data: {} }))).rejects.toMatchObject({
      exitCode: ExitCode.VALIDATION_FAILED,
      message: expect.stringMatching(/Import refused: \$\.version: Unsupported version: 9\.9.*\(VERSION_MISMATCH\)/),
    });
  });

  it("reports a refused import with the daemon's reasons, not a bare status code", async () => {
    daemon.state.importRefusal = {
      path: '$.metadata.checksum',
      code: 'CHECKSUM_MISMATCH',
      message: 'Checksum validation failed - data may be corrupted',
    };
    await expect(engine.importGraph(JSON.stringify({ version: '1.1', metadata: {}, data: {} }))).rejects.toThrow(
      /Import refused: \$\.metadata\.checksum: Checksum validation failed.*CHECKSUM_MISMATCH/
    );
    // An older server put them beside the result.
    daemon.state.importRefusalShape = 'flat';
    await expect(engine.importGraph(JSON.stringify({ version: '1.1', metadata: {}, data: {} }))).rejects.toThrow(
      /CHECKSUM_MISMATCH/
    );
  });

  it("reads an import file against the caller's directory, and says when there is no such file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'althistory-cwd-'));
    const previous = process.env.ALTHISTORY_CWD;
    try {
      fs.writeFileSync(
        path.join(dir, 'export.json'),
        JSON.stringify({ version: '1.1', metadata: {}, data: { events: [] } })
      );
      process.env.ALTHISTORY_CWD = dir;
      await expect(engine.importGraph('./export.json')).resolves.toMatchObject({ graphId: 'g1' });
      await expect(engine.importGraph('missing.json')).rejects.toMatchObject({
        exitCode: ExitCode.NOT_FOUND,
        message: `File not found: ${path.join(dir, 'missing.json')}`,
      });
      expect(daemon.requests.filter((request) => request.path === '/api/import')).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.ALTHISTORY_CWD;
      else process.env.ALTHISTORY_CWD = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
