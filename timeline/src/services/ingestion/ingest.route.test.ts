/**
 * Route-level tests for the ingestion API.
 *
 * The auth middleware is stubbed only where it needs a live container:
 * `authenticate` injects a real `ApiKey` for the presented key id, and
 * `resolveGraphContext` reads `X-Graph-Id` instead of querying the container.
 * `requireAuth`, `authorize` and `authorizeGraphAccess` are the real
 * implementations, so the 401/403 cases below exercise the real permission and
 * graph-scope checks: the 403 test fails if the route stops asking for `ingest`,
 * and the graph-scope test fails if the scope check is skipped.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import express, { Request, Response, NextFunction } from 'express';
import type { AuthenticatedRequest } from '@/api/middleware';
import { ImportOptions, ImportResult } from '@/services/ImportService';
import { AlthistoryExport } from '@/services/ExportService';
import { ImportExecutor, IngestionOrchestrator } from '@/services/ingestion/IngestionOrchestrator';
import {
  ExtractedEvent,
  ExtractionResult,
  Extractor,
  TextExtractionInput,
  WikidataExtractionInput,
  WikipediaExtractionInput,
} from '@/services/ingestion/types';

vi.mock('@/api/middleware', async () => {
  const actual = await vi.importActual<typeof import('@/api/middleware')>('@/api/middleware');
  const { ApiKey } = await import('@/models/ApiKey');

  // Real keys with real permission lists and real graph scopes. `key-ingest`
  // holds only `ingest`, so the 403 test below cannot pass because the route
  // asked for some other permission it also lacks.
  const keys = new Map([
    [
      'valid-ingest-key',
      new ApiKey({
        id: 'key-ingest',
        name: 'ingest key',
        keyHash: 'hash-ingest',
        keyPrefix: 'ingest-key-',
        permissions: ['ingest'],
        allowedGraphs: ['graph-1'],
      }),
    ],
    [
      'no-ingest-key',
      new ApiKey({
        id: 'key-read',
        name: 'read-only key',
        keyHash: 'hash-read',
        keyPrefix: 'read-only-',
        permissions: ['read:events'],
        allowedGraphs: '*',
      }),
    ],
    [
      'other-graph-key',
      new ApiKey({
        id: 'key-other-graph',
        name: 'other graph key',
        keyHash: 'hash-other',
        keyPrefix: 'other-grap',
        permissions: ['ingest'],
        allowedGraphs: ['graph-9'],
      }),
    ],
  ]);

  return {
    ...actual,
    authenticate: (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
      const presented = req.get('X-API-Key');
      const apiKey = presented ? keys.get(presented) : undefined;
      req.isAuthenticated = apiKey !== undefined;
      req.apiKey = apiKey;
      next();
    },
    // The one stub: graph existence lives in the container, and graph-context
    // resolution has its own suite (`graph-context.test.ts`). The value it
    // writes is what the real `authorizeGraphAccess` then checks.
    resolveGraphContext: () => (req: Request, res: Response, next: NextFunction) => {
      const graphId = req.get('X-Graph-Id');
      if (!graphId) {
        res.status(404).json({ error: { message: 'No graph context available' } });
        return;
      }
      req.graphId = graphId;
      next();
    },
  };
});

// Imported after the mock so the route file picks up the stubbed middleware.
import { createIngestRouter } from '@/api/routes/ingest';
import { HttpRequestError } from '@/services/ingestion/http';
import type { GraphCalendar } from '@althistory/calendar';
import { apiRouter } from '@/api/routes';
import { errorHandler } from '@/api/middleware';

function makeEvent(): ExtractedEvent {
  return {
    tempId: 'event-1',
    description: 'An event',
    actor: 'Actor',
    target: 'Target',
    timestamp: '1066-10-14T00:00:00Z',
    confidence: 0.9,
    source: { type: 'text', extractedAt: '2020-01-01T00:00:00Z' },
    selected: true,
    edited: false,
  };
}

function makeExtraction(): ExtractionResult {
  return {
    events: [makeEvent()],
    arcs: [],
    relationships: [],
    sources: [],
    overallConfidence: 0.9,
  };
}

function makeImportExecutor(): ImportExecutor {
  return {
    initialize: vi.fn().mockResolvedValue(undefined),
    executeImport: vi.fn(
      async (_data: AlthistoryExport, options: ImportOptions): Promise<ImportResult> => ({
        success: true,
        graphId: options.graphId ?? 'graph-1',
        graphVersion: 1,
        imported: { events: 1, arcs: 0, relationships: 0, pressures: 0 },
        created: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
        updated: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
        skipped: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
        deleted: { events: 0, arcs: 0, relationships: 0, pressures: 0 },
        errors: [],
        warnings: [],
      })
    ),
  };
}

function buildApp(
  options: {
    graphCalendar?: (graphId: string) => Promise<GraphCalendar | undefined>;
    textExtract?: ReturnType<typeof vi.fn>;
  } = {}
): express.Application {
  const extraction = makeExtraction();
  const extractors = {
    wikipedia: {
      sourceType: 'wikipedia',
      extract: vi.fn().mockResolvedValue(extraction),
    } as Extractor<WikipediaExtractionInput>,
    wikidata: {
      sourceType: 'wikidata',
      extract: vi.fn().mockResolvedValue(extraction),
    } as Extractor<WikidataExtractionInput>,
    text: {
      sourceType: 'text',
      extract: options.textExtract ?? vi.fn().mockResolvedValue(extraction),
    } as Extractor<TextExtractionInput>,
  };
  const orchestrator = new IngestionOrchestrator({
    extractors,
    importExecutor: makeImportExecutor(),
    idFactory: () => 'job-1',
  });

  const app = express();
  app.use(express.json());
  app.use((req: Request, _res, next) => {
    req.requestId = 'test-request-id';
    req.startTime = Date.now();
    next();
  });
  app.use(
    '/api/ingest',
    createIngestRouter({
      dataDir: '/tmp/unused',
      orchestrator,
      graphCalendar: options.graphCalendar ?? (async () => undefined),
    })
  );
  app.use(errorHandler);
  return app;
}

const INGEST_KEY = 'valid-ingest-key';
const NO_INGEST_KEY = 'no-ingest-key';
const OTHER_GRAPH_KEY = 'other-graph-key';

describe('Ingestion routes', () => {
  let app: express.Application;

  beforeEach(() => {
    app = buildApp();
  });

  it('rejects an unauthenticated ingest request with 401', async () => {
    const response = await request(app).post('/api/ingest/text').send({ text: 'hello' });
    expect(response.status).toBe(401);
  });

  it('rejects an authenticated request without the ingest permission with 403', async () => {
    const response = await request(app)
      .post('/api/ingest/text')
      .set('X-API-Key', NO_INGEST_KEY)
      .send({ text: 'hello' });

    expect(response.status).toBe(403);
    // The refusal names `ingest`: the route asks for that specific permission,
    // not for the one this key happens to hold (`read:events`).
    expect(response.body.error.message).toContain('ingest');

    // And the same request succeeds with a key that holds only `ingest`, so the
    // 403 above is the permission check and not something else.
    const permitted = await request(app).post('/api/ingest/text').set('X-API-Key', INGEST_KEY).send({ text: 'hello' });
    expect(permitted.status).toBe(200);
  });

  it('extracts text and returns a review preview', async () => {
    const response = await request(app)
      .post('/api/ingest/text')
      .set('X-API-Key', INGEST_KEY)
      .send({ text: 'The Battle of Hastings was fought in 1066.' });

    expect(response.status).toBe(200);
    expect(response.body.jobId).toBe('job-1');
    expect(response.body.status).toBe('review');
    expect(response.body.extraction.events).toHaveLength(1);
  });

  it('lists the jobs the key made, so a review can be found again (#168)', async () => {
    await request(app).post('/api/ingest/text').set('X-API-Key', INGEST_KEY).send({ text: 'x' });

    const mine = await request(app).get('/api/ingest/jobs').set('X-API-Key', INGEST_KEY);
    expect(mine.status).toBe(200);
    expect(mine.body.jobs).toMatchObject([{ id: 'job-1', status: 'review', events: 1 }]);
    expect((await request(app).get('/api/ingest/jobs').set('X-API-Key', OTHER_GRAPH_KEY)).body.jobs).toEqual([]);
    expect((await request(app).get('/api/ingest/jobs').set('X-API-Key', NO_INGEST_KEY)).status).toBe(403);
  });

  describe('approving (first review)', () => {
    const approve = (body: Record<string, unknown>) =>
      request(app)
        .post('/api/ingest/jobs/job-1/approve')
        .set('X-API-Key', INGEST_KEY)
        .set('X-Graph-Id', 'graph-1')
        .send(body);
    const status = async () =>
      (await request(app).get('/api/ingest/jobs/job-1').set('X-API-Key', INGEST_KEY)).body.status;

    it.each([[{ approvedEventIds: [] }], [{ approvedEventIds: ['nope'] }], [{ approvedEventIds: 'event-1' }]])(
      'refuses %j and keeps the review',
      async (body) => {
        await request(app).post('/api/ingest/text').set('X-API-Key', INGEST_KEY).send({ text: 'x' });
        expect((await approve(body)).status).toBe(400);
        expect(await status()).toBe('review');
      }
    );
  });

  describe('text bound for a graph with a world calendar', () => {
    const calendars: Record<string, GraphCalendar> = {
      'graph-1': {
        epochYear: 1000,
        eraLabel: 'AR',
        monthNames: ['Thaw', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'],
      },
      'graph-9': { epochYear: 500 },
    };
    const setup = () => {
      const textExtract = vi.fn().mockResolvedValue(makeExtraction());
      const graphCalendar = vi.fn(async (graphId: string) => calendars[graphId]);
      return { textExtract, graphCalendar, app: buildApp({ textExtract, graphCalendar }) };
    };
    const contextOf = (extract: ReturnType<typeof vi.fn>) =>
      extract.mock.calls[0]?.[1] as { instructions?: string } | undefined;

    it("tells the extractor how the named graph's world dates things, before the caller's instructions", async () => {
      const { app: scoped, textExtract } = setup();
      const response = await request(scoped)
        .post('/api/ingest/text')
        .set('X-API-Key', INGEST_KEY)
        .set('X-Graph-Id', 'graph-1')
        .send({ text: 'The Tide War began in Thaw of 141 AR.', context: { instructions: 'Skip the footnotes.' } });

      expect(response.status).toBe(200);
      const instructions = contextOf(textExtract)?.instructions ?? '';
      // The model writes dates in the world's notation; the server reads them with the calendar.
      expect(instructions).toContain('write a date as "Thaw 1, 1 AR"');
      expect(instructions).toContain('its months and festivals, in order, are Thaw, B');
      expect(instructions.indexOf('invented world')).toBeLessThan(instructions.indexOf('Skip the footnotes.'));
    });

    it("reads the reviewer's dates with the calendar of the graph the review goes into", async () => {
      const approveInto = async (graphCalendar: (graphId: string) => Promise<GraphCalendar | undefined>) => {
        const scoped = buildApp({ graphCalendar });
        // Extracted without a graph, so the job itself knows no world.
        await request(scoped).post('/api/ingest/text').set('X-API-Key', INGEST_KEY).send({ text: 'x' });
        return request(scoped)
          .post('/api/ingest/jobs/job-1/approve')
          .set('X-API-Key', INGEST_KEY)
          .set('X-Graph-Id', 'graph-1')
          .send({ edits: { 'event-1': { timestamp: 'Thaw 4, 1010 AR' } } });
      };
      expect((await approveInto(async (graphId) => calendars[graphId])).status).toBe(200);
      // The same date, approved into a graph without a world, is no date.
      expect((await approveInto(async () => undefined)).status).toBe(400);
    });

    it("reads the context's time range with the world's calendars, and refuses what they cannot read, with the reason", async () => {
      const { app: scoped, textExtract } = setup();
      const send = (defaultTimeRange: unknown) =>
        request(scoped)
          .post('/api/ingest/text')
          .set('X-API-Key', INGEST_KEY)
          .set('X-Graph-Id', 'graph-1')
          .send({ text: 'The Tide War began in Thaw of 141 AR.', context: { defaultTimeRange } });

      expect((await send({ start: 'Thaw 141 AR', end: '142 AR' })).status).toBe(200);
      const refused = await send({ start: '1871-03', end: '142 AR' });
      expect(refused.status).toBe(400);
      expect(refused.body.error.message).toContain(
        'context.defaultTimeRange.start: "1871-03" is a Gregorian month, which is no month of this world'
      );
      expect(textExtract).toHaveBeenCalledTimes(1);
    });

    it("reads the time range of a Wikipedia or Wikidata request with the named graph's calendars too", async () => {
      const { app: scoped, graphCalendar } = setup();
      const range = { start: 'Thaw 141 AR', end: '142 AR' };
      const url = await request(scoped)
        .post('/api/ingest/url')
        .set('X-API-Key', INGEST_KEY)
        .set('X-Graph-Id', 'graph-1')
        .send({ url: 'https://en.wikipedia.org/wiki/Tide_War', context: { defaultTimeRange: range } });
      expect(url.status).toBe(200);
      const wikidata = await request(scoped)
        .post('/api/ingest/wikidata')
        .set('X-API-Key', INGEST_KEY)
        .set('X-Graph-Id', 'graph-1')
        .send({ queryType: 'historical-events', context: { defaultTimeRange: range } });
      expect(wikidata.status).toBe(200);
      expect(graphCalendar).toHaveBeenCalledWith('graph-1');

      // Refused with the reason, naming the field, as /text refuses it.
      const refused = await request(scoped)
        .post('/api/ingest/url')
        .set('X-API-Key', INGEST_KEY)
        .set('X-Graph-Id', 'graph-1')
        .send({
          url: 'https://en.wikipedia.org/wiki/Tide_War',
          context: { defaultTimeRange: { start: '1871-03', end: '142 AR' } },
        });
      expect(refused.status).toBe(400);
      expect(refused.body.error.message).toContain('context.defaultTimeRange.start');
    });

    it('refuses a Wikipedia or Wikidata request for a graph the key may not read, without reading its calendar', async () => {
      const { app: scoped, graphCalendar } = setup();
      const url = await request(scoped)
        .post('/api/ingest/url')
        .set('X-API-Key', INGEST_KEY)
        .set('X-Graph-Id', 'graph-9')
        .send({ url: 'https://en.wikipedia.org/wiki/Tide_War' });
      expect(url.status).toBe(403);
      const wikidata = await request(scoped)
        .post('/api/ingest/wikidata')
        .set('X-API-Key', INGEST_KEY)
        .set('X-Graph-Id', 'graph-9')
        .send({ queryType: 'historical-events' });
      expect(wikidata.status).toBe(403);
      expect(graphCalendar).not.toHaveBeenCalled();
    });

    it('leaves the context alone without an X-Graph-Id, as before', async () => {
      const { app: unscoped, textExtract, graphCalendar } = setup();
      const response = await request(unscoped)
        .post('/api/ingest/text')
        .set('X-API-Key', INGEST_KEY)
        .send({ text: 'The Battle of Hastings was fought in 1066.' });

      expect(response.status).toBe(200);
      expect(graphCalendar).not.toHaveBeenCalled();
      expect(contextOf(textExtract)?.instructions).toBeUndefined();
    });

    it("refuses a graph the key may not read, without reading that graph's calendar", async () => {
      const { app: scoped, textExtract, graphCalendar } = setup();
      const response = await request(scoped)
        .post('/api/ingest/text')
        .set('X-API-Key', INGEST_KEY)
        .set('X-Graph-Id', 'graph-9')
        .send({ text: 'x' });

      expect(response.status).toBe(403);
      expect(graphCalendar).not.toHaveBeenCalled();
      expect(textExtract).not.toHaveBeenCalled();
    });
  });

  it('refuses a context time range it cannot read with 400 and the reason, before extracting, rather than reading it leniently', async () => {
    const textExtract = vi.fn().mockResolvedValue(makeExtraction());
    const scoped = buildApp({ textExtract });
    const send = (defaultTimeRange: unknown) =>
      request(scoped)
        .post('/api/ingest/text')
        .set('X-API-Key', INGEST_KEY)
        .send({ text: 'x', context: { defaultTimeRange } });

    // Prose the stored-text reader would have read in the server's zone.
    const prose = await send({ start: 'Feb 14 1870', end: '1871' });
    expect(prose.status).toBe(400);
    expect(prose.body.error.message).toContain('context.defaultTimeRange.start: "Feb 14 1870" is not a date');
    const signed = await send({ start: '1066', end: '-0043' });
    expect(signed.status).toBe(400);
    expect(signed.body.error.message).toContain('43 BCE, or 44 BCE');
    expect((await send({ start: '1066' })).status).toBe(400);
    expect(textExtract).not.toHaveBeenCalled();

    // Year-first text and ISO 8601 are read, as every door reads them.
    expect((await send({ start: '44 BCE', end: '1871-03-04T12:00Z' })).status).toBe(200);
  });

  it('rejects an empty text body with 400', async () => {
    const response = await request(app).post('/api/ingest/text').set('X-API-Key', INGEST_KEY).send({ text: '   ' });
    expect(response.status).toBe(400);
  });

  it('returns the stored preview for a known job and 404 for an unknown one', async () => {
    await request(app).post('/api/ingest/text').set('X-API-Key', INGEST_KEY).send({ text: 'x' });

    const found = await request(app).get('/api/ingest/jobs/job-1/preview').set('X-API-Key', INGEST_KEY);
    expect(found.status).toBe(200);
    expect(found.body.jobId).toBe('job-1');

    const missing = await request(app).get('/api/ingest/jobs/nope/preview').set('X-API-Key', INGEST_KEY);
    expect(missing.status).toBe(404);
  });

  it('requires a graph context to approve', async () => {
    await request(app).post('/api/ingest/text').set('X-API-Key', INGEST_KEY).send({ text: 'x' });

    const response = await request(app).post('/api/ingest/jobs/job-1/approve').set('X-API-Key', INGEST_KEY).send({});
    expect(response.status).toBe(404);
  });

  it('imports approved entities into the resolved graph', async () => {
    await request(app).post('/api/ingest/text').set('X-API-Key', INGEST_KEY).send({ text: 'x' });

    const response = await request(app)
      .post('/api/ingest/jobs/job-1/approve')
      .set('X-API-Key', INGEST_KEY)
      .set('X-Graph-Id', 'graph-1')
      .send({});
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ success: true, graphId: 'graph-1' });
  });

  it('refuses to approve into a graph the key is not scoped to', async () => {
    await request(app).post('/api/ingest/text').set('X-API-Key', INGEST_KEY).send({ text: 'x' });

    const response = await request(app)
      .post('/api/ingest/jobs/job-1/approve')
      .set('X-API-Key', INGEST_KEY)
      .set('X-Graph-Id', 'graph-2')
      .send({});

    expect(response.status).toBe(403);
  });

  it('rejects a second approve of the same job with 409', async () => {
    await request(app).post('/api/ingest/text').set('X-API-Key', INGEST_KEY).send({ text: 'x' });

    const first = await request(app)
      .post('/api/ingest/jobs/job-1/approve')
      .set('X-API-Key', INGEST_KEY)
      .set('X-Graph-Id', 'graph-1')
      .send({});
    expect(first.status).toBe(200);

    const second = await request(app)
      .post('/api/ingest/jobs/job-1/approve')
      .set('X-API-Key', INGEST_KEY)
      .set('X-Graph-Id', 'graph-1')
      .send({});
    expect(second.status).toBe(409);
  });

  it('rejects an approve body whose targetGraphId does not match the resolved graph', async () => {
    await request(app).post('/api/ingest/text').set('X-API-Key', INGEST_KEY).send({ text: 'x' });

    const response = await request(app)
      .post('/api/ingest/jobs/job-1/approve')
      .set('X-API-Key', INGEST_KEY)
      .set('X-Graph-Id', 'graph-1')
      .send({ targetGraphId: 'graph-2' });
    expect(response.status).toBe(400);
  });

  it('does not expose, approve or delete another key job', async () => {
    const created = await request(app)
      .post('/api/ingest/text')
      .set('X-API-Key', INGEST_KEY)
      .send({ text: 'private pasted text' });
    expect(created.status).toBe(200);

    const preview = await request(app).get('/api/ingest/jobs/job-1/preview').set('X-API-Key', OTHER_GRAPH_KEY);
    expect(preview.status).toBe(404);
    expect(JSON.stringify(preview.body)).not.toContain('private pasted text');

    const status = await request(app).get('/api/ingest/jobs/job-1').set('X-API-Key', OTHER_GRAPH_KEY);
    expect(status.status).toBe(404);

    const approve = await request(app)
      .post('/api/ingest/jobs/job-1/approve')
      .set('X-API-Key', OTHER_GRAPH_KEY)
      .set('X-Graph-Id', 'graph-9')
      .send({});
    expect(approve.status).toBe(404);

    const deleted = await request(app).delete('/api/ingest/jobs/job-1').set('X-API-Key', OTHER_GRAPH_KEY);
    expect(deleted.status).toBe(200);
    expect(deleted.body.success).toBe(false);

    // The owner still sees the job: the other key's attempts changed nothing.
    const ownerPreview = await request(app).get('/api/ingest/jobs/job-1/preview').set('X-API-Key', INGEST_KEY);
    expect(ownerPreview.status).toBe(200);
  });

  it('deletes a review job', async () => {
    await request(app).post('/api/ingest/text').set('X-API-Key', INGEST_KEY).send({ text: 'x' });

    const response = await request(app).delete('/api/ingest/jobs/job-1').set('X-API-Key', INGEST_KEY);
    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
  });

  it('is mounted on the main API router at /api/ingest', async () => {
    const mounted = express();
    mounted.use(express.json());
    mounted.use((req: Request, _res, next) => {
      req.requestId = 'mount-test';
      req.startTime = Date.now();
      next();
    });
    mounted.use('/api', apiRouter);
    mounted.use(errorHandler);

    // Unauthenticated: a mounted ingest route answers 401, an unmounted prefix
    // would fall through to the not-found handler instead.
    const response = await request(mounted).get('/api/ingest/jobs/nope');
    expect(response.status).toBe(401);
  });
});

describe('Ingestion routes: upstream failures', () => {
  function appWhoseWikipediaFails(error: Error): express.Application {
    const extraction = makeExtraction();
    const orchestrator = new IngestionOrchestrator({
      extractors: {
        wikipedia: {
          sourceType: 'wikipedia',
          extract: vi.fn().mockRejectedValue(error),
        } as Extractor<WikipediaExtractionInput>,
        wikidata: {
          sourceType: 'wikidata',
          extract: vi.fn().mockResolvedValue(extraction),
        } as Extractor<WikidataExtractionInput>,
        text: { sourceType: 'text', extract: vi.fn().mockResolvedValue(extraction) } as Extractor<TextExtractionInput>,
      },
      importExecutor: makeImportExecutor(),
      idFactory: () => 'job-1',
    });
    const app = express();
    app.use(express.json());
    app.use('/api/ingest', createIngestRouter({ dataDir: '/tmp/unused', orchestrator }));
    app.use(errorHandler);
    return app;
  }

  it('answers a Wikipedia rate limit with 503 and a message that says so, not 500', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = appWhoseWikipediaFails(
      new HttpRequestError(429, 'https://en.wikipedia.org/w/api.php', 'HTTP 429', { 'retry-after': '30' })
    );

    const response = await request(app)
      .post('/api/ingest/url')
      .set('X-API-Key', INGEST_KEY)
      .send({ url: 'https://en.wikipedia.org/wiki/Battle_of_Hastings' });

    expect(response.status).toBe(503);
    expect(response.body.error.message).toContain('Wikipedia is limiting');
    expect(response.body.error.details).toMatchObject({
      service: 'Wikipedia',
      upstreamStatus: 429,
      retryAfterSeconds: 30,
    });
    consoleSpy.mockRestore();
  });

  it.each([
    [new TypeError('fetch failed'), 502, 'could not be reached'],
    [new HttpRequestError(400, 'https://en.wikipedia.org/w/api.php'), 502, 'returned HTTP 400'],
  ])('answers an upstream that fails with %s with %i and a reason', async (failure, status, reason) => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await request(appWhoseWikipediaFails(failure))
      .post('/api/ingest/url')
      .set('X-API-Key', INGEST_KEY)
      .send({ url: 'https://en.wikipedia.org/wiki/Battle_of_Hastings' });

    expect(response.status).toBe(status);
    expect(response.body.error.message).toContain(reason);
    consoleSpy.mockRestore();
  });

  it('blames an upstream 400 on the query only when the caller wrote it', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refuse = vi.fn().mockRejectedValue(new HttpRequestError(400, 'https://query.wikidata.org/sparql'));
    const orchestrator = new IngestionOrchestrator({
      extractors: {
        wikipedia: { sourceType: 'wikipedia', extract: refuse } as Extractor<WikipediaExtractionInput>,
        wikidata: { sourceType: 'wikidata', extract: refuse } as Extractor<WikidataExtractionInput>,
        text: { sourceType: 'text', extract: refuse } as Extractor<TextExtractionInput>,
      },
      importExecutor: makeImportExecutor(),
    });
    const app = express();
    app.use(express.json());
    app.use('/api/ingest', createIngestRouter({ dataDir: '/tmp/unused', orchestrator }));
    app.use(errorHandler);
    const ask = (body: object) => request(app).post('/api/ingest/wikidata').set('X-API-Key', INGEST_KEY).send(body);

    await expect(ask({ queryType: 'custom', customQuery: 'SELECT ...' })).resolves.toMatchObject({ status: 400 });
    await expect(ask({ queryType: 'historical-events' })).resolves.toMatchObject({ status: 502 });
    consoleSpy.mockRestore();
  });

  it('answers a missing Wikipedia page with 404', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = appWhoseWikipediaFails(new HttpRequestError(404, 'https://en.wikipedia.org/w/api.php'));

    const response = await request(app)
      .post('/api/ingest/url')
      .set('X-API-Key', INGEST_KEY)
      .send({ url: 'https://en.wikipedia.org/wiki/No_such_page' });

    expect(response.status).toBe(404);
    consoleSpy.mockRestore();
  });
});

describe('Ingestion routes: Wikidata rows left out (#33)', () => {
  it('puts the count and the reasons in the job preview, from the real extractor', async () => {
    const { WikidataExtractor } = await import('@/services/ingestion/WikidataExtractor');
    const deepTime = (await import('./fixtures/wikidata-deep-time.json')).default;
    const orchestrator = new IngestionOrchestrator({
      extractors: {
        wikipedia: { sourceType: 'wikipedia', extract: vi.fn() } as Extractor<WikipediaExtractionInput>,
        wikidata: new WikidataExtractor({
          httpClient: { request: async () => ({ status: 200, body: JSON.stringify(deepTime), headers: {} }) },
        }),
        text: { sourceType: 'text', extract: vi.fn() } as Extractor<TextExtractionInput>,
      },
      importExecutor: makeImportExecutor(),
      idFactory: () => 'job-1',
    });
    const app = express();
    app.use(express.json());
    app.use('/api/ingest', createIngestRouter({ dataDir: '/tmp/unused', orchestrator }));
    app.use(errorHandler);

    const response = await request(app)
      .post('/api/ingest/wikidata')
      .set('X-API-Key', INGEST_KEY)
      .send({ queryType: 'historical-events' });

    expect(response.status).toBe(200);
    expect(response.body.extraction.events).toHaveLength(7);
    expect(response.body.extraction.droppedRows).toEqual({
      total: 3,
      reasons: [
        {
          reason: 'before-timeline',
          count: 3,
          items: 3,
          itemIds: ['Q678023', 'Q1050953', 'Q1065985'],
          description: 'the date is beyond the timeline (older than about 285 million years)',
        },
      ],
    });
  });
});
