/**
 * Ingestion API routes (spec Req 7-9, design "Ingestion API").
 *
 * Extraction is synchronous: each POST runs the extractor and returns an
 * {@link IngestionPreview} holding the entities and validation issues for
 * review. Approval converts the selected subset into an export and runs the
 * existing `ImportService`, so ingestion is a second front door to the import
 * path rather than a parallel entity-creation path.
 *
 * Authentication follows the batch/keys pattern: `authenticate` + `requireAuth`
 * + `authorize('ingest')` + `rateLimit` on every route. The approve route also
 * resolves the graph context and authorises access to it before importing.
 *
 * Every job is stamped with the id of the API key that created it, and every
 * job read or mutation passes that id to the orchestrator, so one key cannot
 * read another key's preview (which contains their pasted text), approve their
 * job, or delete it. A job belonging to another key answers 404, not 403, so job
 * ids cannot be probed for existence.
 *
 * The extractor registry below is the concrete wiring; the per-source
 * disclosure of what is complete, partial and unimplemented lives at the top of
 * `services/ingestion/index.ts`. It has no separate report file.
 */

import * as path from 'path';
import { Router, Request, RequestHandler, Response, NextFunction } from 'express';
import { getContainer } from '@/container';
import { calendarMark } from '@/utils/graphWriteLock';
import {
  AuthenticatedRequest,
  authenticate,
  requireAuth,
  authorize,
  rateLimit,
  resolveGraphContext,
  authorizeGraphAccess,
  authorizeNewGraph,
  requireGraphId,
  asyncHandler,
  GRAPH_ID_HEADER,
} from '../middleware';
import {
  type GraphCalendar,
  type WorldCalendarSet,
  calendarSetInstructions,
  storedCalendarSet,
} from '@althistory/calendar';
import { ValidationError, NotFoundError, UpstreamServiceError } from '../../utils/errors';
import { readTimeRange } from '../../services/ingestion/timeRange';
import { ImportService, type ImportServiceConfig } from '../../services/ImportService';
import { discardCopy } from '../../services/graphCopyJobs';
import type { HeadReplacedHook } from '../../services/LiveStoreSyncService';
import {
  FetchHttpClient,
  HttpClient,
  HttpRequestError,
  PoliteHttpClient,
  isRateLimited,
  parseRetryAfterMs,
} from '../../services/ingestion/http';
import { TextExtractor } from '../../services/ingestion/TextExtractor';
import { WikipediaExtractor } from '../../services/ingestion/WikipediaExtractor';
import { WikidataExtractor } from '../../services/ingestion/WikidataExtractor';
import {
  ApproveIngestionRequest,
  ExtractedEdit,
  FileIngestionJobStore,
  IngestionJobNotFoundError,
  IngestionOrchestrator,
  IngestionValidationError,
  NewTargetGraph,
} from '../../services/ingestion/IngestionOrchestrator';
import {
  ExtractionContext,
  TextExtractionInput,
  WikidataExtractionInput,
  WikipediaExtractionInput,
} from '../../services/ingestion/types';
import { createLLMClient, LLMClient, LLMClientFactoryConfig } from '../../services/llm';

export interface IngestRouterConfig {
  dataDir: string;
  /** Brings a graph's live store up to its version head after an approved import. */
  onHeadReplaced?: HeadReplacedHook;
  /** Remove every live entity of a graph (a new graph whose import failed). */
  clearLiveStore?: ImportServiceConfig['clearLiveStore'];
  /** Announce a graph an import made. */
  onGraphCreated?: ImportServiceConfig['onGraphCreated'];
  /** Injectable HTTP boundary; defaults to a `fetch`-backed client. */
  httpClient?: HttpClient;
  /**
   * Explicit LLM client. `null` disables LLM extraction. When omitted, a client
   * is built from environment keys (and may still be null).
   */
  llmClient?: LLMClient | null;
  /** Provider/model configuration used when building the LLM client. */
  llm?: LLMClientFactoryConfig;
  /** Test seam: supply a fully wired orchestrator. */
  orchestrator?: IngestionOrchestrator;
  /**
   * The calendar of a graph, for text about an invented world. Defaults to
   * the graph repository's; a test seam.
   */
  graphCalendar?: (graphId: string) => Promise<WorldCalendarSet | GraphCalendar | undefined>;
  /** The graphs approvals write into; a test seam. */
  graphs?: {
    /** A hidden (`copying`) graph for an approval with `graphName`: the next start removes it unless released. */
    create(name: string): Promise<string>;
    /** Show a graph `create` made, now that its import has succeeded. */
    release(graphId: string): Promise<void>;
    remove(graphId: string): Promise<void>;
    /** Whether the graph is there to be opened: not removed, and not one still hidden. */
    kept(graphId: string): Promise<boolean>;
  };
}

const containerGraphs: NonNullable<IngestRouterConfig['graphs']> = {
  create: async (name) => (await getContainer().graphService.createGraph({ name }, { copying: true })).id,
  release: async (graphId) => {
    if (!(await getContainer().graphService.finishCopy(graphId))) {
      throw new Error(`The new graph ${graphId} is gone, so nothing was imported`);
    }
  },
  remove: async (graphId) => {
    await discardCopy(getContainer(), graphId);
  },
  kept: async (graphId) => {
    const graph = await getContainer().graphRepository.findById(graphId);
    return graph !== null && graph.status !== 'copying' && graph.status !== 'deleted';
  },
};

/**
 * Scope a request to the graph its `X-Graph-Id` names, and check the key may
 * read it, but only when it names one: extraction writes nothing, so a request
 * without the header stays unscoped, as it always was.
 */
function scopeToGraphWhenNamed(): RequestHandler[] {
  const resolve = resolveGraphContext();
  const authorizeAccess = authorizeGraphAccess((req) => req.graphId);
  const whenNamed =
    (handler: RequestHandler): RequestHandler =>
    (req, res, next: NextFunction) => {
      if (req.get(GRAPH_ID_HEADER) === undefined) {
        next();
        return;
      }
      handler(req, res, next);
    };
  return [whenNamed(resolve), whenNamed(authorizeAccess as RequestHandler)];
}

async function repositoryCalendar(graphId: string): Promise<WorldCalendarSet | undefined> {
  const graph = await getContainer().graphRepository.findById(graphId);
  return graph?.calendar;
}

/**
 * The extraction context for text bound for a graph: the caller's, plus the
 * graph's world calendars, so the model writes dates in the world's notation
 * ("Thaw 4, 312 AR") and they are read with those calendars. A graph without
 * a calendar leaves the context as it was.
 */
function withCalendar(
  context: ExtractionContext | undefined,
  calendar: WorldCalendarSet | undefined
): ExtractionContext | undefined {
  if (!calendar) return context;
  const calendarLine = calendarSetInstructions(calendar);
  const instructions = context?.instructions ? `${calendarLine}\n${context.instructions}` : calendarLine;
  return { ...context, instructions, calendar };
}

/**
 * The id of the API key making the request. `authorize('ingest')` has already
 * rejected a request without a key, so a missing id here would mean the wiring
 * changed; fail loudly rather than treating the job as unowned.
 */
function ownerKeyId(req: AuthenticatedRequest): string {
  const id = req.apiKey?.id;
  if (!id) {
    throw new Error('Ingest routes require an authenticated API key with an id');
  }
  return id;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const strings = value.filter((entry): entry is string => typeof entry === 'string');
  return strings.length > 0 ? strings : undefined;
}

/**
 * The ids an approval names. A list that is present is what was chosen, even
 * when empty; one that is not a list of ids is refused rather than read as absent.
 */
function idList(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new ValidationError(`${field} must be a list of ids`, field, value);
  }
  return value as string[];
}

function parseTimeRange(value: unknown): { start: string; end: string } | undefined {
  if (!isRecord(value)) return undefined;
  if (typeof value.start !== 'string' || typeof value.end !== 'string') return undefined;
  return { start: value.start, end: value.end };
}

/**
 * The request's extraction context. Its time range is text entering for the
 * first time, read by the one rule with the graph's calendars (`calendar`,
 * when the request names a graph that has them): a range it cannot read is
 * refused with the reason (400), not dropped or read leniently.
 */
function parseExtractionContext(value: unknown, calendar?: WorldCalendarSet): ExtractionContext | undefined {
  if (!isRecord(value)) return undefined;
  const context: ExtractionContext = {};
  if (value.defaultTimeRange !== undefined && value.defaultTimeRange !== null) {
    const range = parseTimeRange(value.defaultTimeRange);
    if (!range) {
      throw new ValidationError(
        'context.defaultTimeRange must be { start, end }, two dates as text',
        'context.defaultTimeRange',
        value.defaultTimeRange
      );
    }
    readTimeRange(range, calendar);
    context.defaultTimeRange = range;
  }
  const actors = stringArray(value.defaultActors);
  if (actors) context.defaultActors = actors;
  const known = stringArray(value.knownEntities);
  if (known) context.knownEntities = known;
  if (typeof value.locale === 'string') context.locale = value.locale;
  if (typeof value.instructions === 'string') context.instructions = value.instructions;
  return context;
}

function parseWikipediaOptions(value: unknown): WikipediaExtractionInput['options'] {
  if (!isRecord(value)) return undefined;
  const options: NonNullable<WikipediaExtractionInput['options']> = {};
  if (typeof value.followLinks === 'boolean') options.followLinks = value.followLinks;
  if (typeof value.linkDepth === 'number') options.linkDepth = value.linkDepth;
  if (typeof value.linkFilter === 'string') options.linkFilter = value.linkFilter;
  if (typeof value.maxPages === 'number') options.maxPages = value.maxPages;
  return options;
}

function parseParameters(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const parameters: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') parameters[key] = entry;
  }
  return Object.keys(parameters).length > 0 ? parameters : undefined;
}

function parseEdits(value: unknown): Record<string, ExtractedEdit> | undefined {
  if (!isRecord(value)) return undefined;
  const edits: Record<string, ExtractedEdit> = {};
  for (const [tempId, rawEdit] of Object.entries(value)) {
    if (!isRecord(rawEdit)) continue;
    const edit: ExtractedEdit = {};
    if (typeof rawEdit.description === 'string') edit.description = rawEdit.description;
    if (typeof rawEdit.actor === 'string') edit.actor = rawEdit.actor;
    if (typeof rawEdit.target === 'string') edit.target = rawEdit.target;
    if (typeof rawEdit.timestamp === 'string') edit.timestamp = rawEdit.timestamp;
    if (typeof rawEdit.name === 'string') edit.name = rawEdit.name;
    if (typeof rawEdit.start_time === 'string') edit.start_time = rawEdit.start_time;
    if (typeof rawEdit.end_time === 'string') edit.end_time = rawEdit.end_time;
    if (typeof rawEdit.level === 'number') edit.level = rawEdit.level;
    if (typeof rawEdit.confidence === 'number') edit.confidence = rawEdit.confidence;
    if (typeof rawEdit.selected === 'boolean') edit.selected = rawEdit.selected;
    edits[tempId] = edit;
  }
  return Object.keys(edits).length > 0 ? edits : undefined;
}

function parseApproveRequest(value: unknown): ApproveIngestionRequest {
  const body = isRecord(value) ? value : {};
  const mode = body.mode;
  const conflictResolution = body.conflictResolution;
  return {
    approvedEventIds: idList(body.approvedEventIds, 'approvedEventIds'),
    approvedArcIds: idList(body.approvedArcIds, 'approvedArcIds'),
    approvedRelationshipIds: idList(body.approvedRelationshipIds, 'approvedRelationshipIds'),
    edits: parseEdits(body.edits),
    targetGraphId: typeof body.targetGraphId === 'string' ? body.targetGraphId : undefined,
    mode: mode === 'merge' || mode === 'replace' || mode === 'create-new' ? mode : undefined,
    conflictResolution:
      conflictResolution === 'skip' || conflictResolution === 'overwrite' || conflictResolution === 'rename'
        ? conflictResolution
        : undefined,
    userId: typeof body.userId === 'string' ? body.userId : undefined,
    confirmReimport: body.confirmReimport === true,
  };
}

/**
 * Run an extraction that fetches from `service`, turning the upstream's HTTP
 * failures into errors the client can act on. Unmapped, a Wikipedia 429 left
 * the error handler as "500 Internal server error", which reads as a bug here
 * rather than "Wikipedia asked us to slow down".
 */
async function withUpstreamErrors<T>(service: string, run: () => Promise<T>, sentQuery = false): Promise<T> {
  try {
    return await run();
  } catch (error) {
    // A request that never got an answer (no network, a timeout) is the upstream's failure, not a fault here.
    if (error instanceof TypeError || (error instanceof Error && error.name === 'AbortError')) {
      if (error instanceof TypeError && error.message !== 'fetch failed') throw error;
      throw new UpstreamServiceError(`${service} could not be reached`, 502, service, 0, undefined, error);
    }
    if (!(error instanceof HttpRequestError)) throw error;
    // Only a query the caller wrote can be the caller's fault; one this server built falls through to 502.
    if (error.status === 400 && sentQuery) {
      throw new ValidationError(`${service} could not read the request (HTTP 400): check the query`, 'customQuery');
    }
    if (error.status === 404) {
      throw new NotFoundError(`${service} has no page at that address`, 'page', error.url);
    }
    if (isRateLimited(error)) {
      const retryAfterMs = parseRetryAfterMs(error.headers['retry-after'], Date.now());
      throw new UpstreamServiceError(
        `${service} is limiting how fast this server may fetch from it, and was still ` +
          'refusing after retries. Wait a minute and try again, or fetch fewer pages.',
        503,
        service,
        error.status,
        retryAfterMs === undefined ? undefined : Math.ceil(retryAfterMs / 1000),
        error
      );
    }
    throw new UpstreamServiceError(
      `${service} returned HTTP ${error.status}`,
      502,
      service,
      error.status,
      undefined,
      error
    );
  }
}

/**
 * Build the ingest router. `config.orchestrator` short-circuits all wiring
 * (used by route tests); otherwise the factory constructs the concrete
 * extractors and a dedicated `ImportService` over `config.dataDir`.
 */
export function createIngestRouter(config: IngestRouterConfig): Router {
  const router = Router();
  let orchestrator: IngestionOrchestrator;

  if (config.orchestrator) {
    orchestrator = config.orchestrator;
  } else {
    // One paced client for the whole router, so its spacing and backoff hold
    // across concurrent ingestions, not just within one crawl.
    const httpClient = config.httpClient ?? new PoliteHttpClient(new FetchHttpClient());
    const llmClient = config.llmClient !== undefined ? config.llmClient : createLLMClient(config.llm);
    const importService = new ImportService({
      dataDir: config.dataDir,
      onHeadReplaced: config.onHeadReplaced,
      clearLiveStore: config.clearLiveStore,
      onGraphCreated: config.onGraphCreated,
    });
    // The extractor registry. See the disclosure at the top of
    // `services/ingestion/index.ts` before assuming a source does more than it
    // does: `wikipedia` and the pattern half of `text` are complete; the
    // `wikidata` historical-events query is a broad heuristic; no source returns
    // arcs; `enrichDescription` is implemented but unwired; relationships come
    // only from the LLM path of `text`.
    orchestrator = new IngestionOrchestrator({
      extractors: {
        wikipedia: new WikipediaExtractor({ httpClient }),
        wikidata: new WikidataExtractor({ httpClient }),
        text: new TextExtractor({ llmClient }),
      },
      importExecutor: importService,
      jobStore: new FileIngestionJobStore(path.join(config.dataDir, 'ingestion-jobs')),
      graphKept: (graphId) => (config.graphs ?? containerGraphs).kept(graphId),
      existingEvents: async (graphId) => {
        const { eventRepository } = await getContainer().graphScopedRepositories(graphId);
        return eventRepository.findAll();
      },
    });
  }

  router.use(
    authenticate as RequestHandler,
    requireAuth as RequestHandler,
    authorize('ingest') as RequestHandler,
    rateLimit() as RequestHandler
  );

  const graphCalendar = config.graphCalendar ?? repositoryCalendar;

  /**
   * A request's extraction context, read with the calendars of the graph its
   * `X-Graph-Id` names (after the graph-access check), on every door alike:
   * its time range is read as every door reads a date, and refused with a
   * 400 naming the field when it cannot be.
   */
  const contextFor = async (req: AuthenticatedRequest, value: unknown): Promise<ExtractionContext | undefined> => {
    // As a set, whatever form it was stored in.
    const calendar = req.graphId ? (storedCalendarSet(await graphCalendar(req.graphId)) ?? undefined) : undefined;
    return withCalendar(parseExtractionContext(value, calendar), calendar);
  };

  /**
   * POST /api/ingest/text — synchronous pattern/LLM extraction.
   *
   * With an `X-Graph-Id` naming a graph that has a world calendar, the model is
   * told how that world's dates are stored. The pattern reader cannot read
   * invented years either way.
   */
  router.post(
    '/text',
    ...scopeToGraphWhenNamed(),
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const body = isRecord(req.body) ? req.body : {};
      if (typeof body.text !== 'string' || body.text.trim().length === 0) {
        throw new ValidationError('text is required', 'text');
      }
      const input: TextExtractionInput = {
        text: body.text,
        useLLM: body.useLLM !== false,
      };
      const preview = await orchestrator.ingest(
        { source: 'text', text: input },
        await contextFor(req, body.context),
        ownerKeyId(req)
      );
      res.status(200).json(preview);
    })
  );

  /** POST /api/ingest/url — Wikipedia extraction. */
  router.post(
    '/url',
    ...scopeToGraphWhenNamed(),
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const body = isRecord(req.body) ? req.body : {};
      if (typeof body.url !== 'string' || body.url.trim().length === 0) {
        throw new ValidationError('url is required', 'url');
      }
      if (body.strategy !== undefined && body.strategy !== 'wikipedia' && body.strategy !== 'auto') {
        throw new ValidationError('strategy must be "wikipedia" or "auto"', 'strategy');
      }
      const url = body.url;
      const context = await contextFor(req, body.context);
      const preview = await withUpstreamErrors('Wikipedia', () =>
        orchestrator.ingest(
          {
            source: 'wikipedia',
            wikipedia: { url, options: parseWikipediaOptions(body.options) },
          },
          context,
          ownerKeyId(req)
        )
      );
      res.status(200).json({ ...preview, estimatedPages: preview.extraction.sources.length });
    })
  );

  /** POST /api/ingest/wikidata — SPARQL extraction. */
  router.post(
    '/wikidata',
    ...scopeToGraphWhenNamed(),
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const body = isRecord(req.body) ? req.body : {};
      const queryType = body.queryType;
      if (queryType !== 'historical-events' && queryType !== 'person-timeline' && queryType !== 'custom') {
        throw new ValidationError('queryType must be "historical-events", "person-timeline" or "custom"', 'queryType');
      }
      const input: WikidataExtractionInput = {
        queryType,
        parameters: parseParameters(body.parameters),
        customQuery: typeof body.customQuery === 'string' ? body.customQuery : undefined,
        limit: typeof body.limit === 'number' ? body.limit : undefined,
      };
      const context = await contextFor(req, body.context);
      const preview = await withUpstreamErrors(
        'Wikidata',
        () => orchestrator.ingest({ source: 'wikidata', wikidata: input }, context, ownerKeyId(req)),
        input.customQuery !== undefined
      );
      res.status(200).json(preview);
    })
  );

  /** GET /api/ingest/jobs — the caller's own jobs, newest first, with what each holds. */
  router.get(
    '/jobs',
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      res.status(200).json({
        jobs: orchestrator.listJobs(ownerKeyId(req)).map((job) => ({
          id: job.id,
          source: job.source,
          status: job.status,
          createdAt: job.createdAt,
          events: job.extraction.events.length,
          arcs: job.extraction.arcs.length,
          relationships: job.extraction.relationships.length,
        })),
      });
    })
  );

  /** GET /api/ingest/jobs/:id — job status. */
  router.get(
    '/jobs/:id',
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const job = orchestrator.getJob(req.params.id, ownerKeyId(req));
      if (!job) throw new NotFoundError('Ingestion job not found', 'ingestionJob', req.params.id);
      res.status(200).json({
        id: job.id,
        source: job.source,
        status: job.status,
        createdAt: job.createdAt,
        updatedAt: job.updatedAt,
        validationIssues: job.validationIssues,
        importResult: job.importResult,
      });
    })
  );

  /**
   * GET /api/ingest/jobs/:id/preview — extracted entities for review. With an
   * `X-Graph-Id`, dated as an approval into that graph would write them.
   */
  const whenGraphNamed =
    (handler: RequestHandler): RequestHandler =>
    (req, res, next: NextFunction) => {
      if (req.get(GRAPH_ID_HEADER)) handler(req, res, next);
      else next();
    };
  router.get(
    '/jobs/:id/preview',
    whenGraphNamed(resolveGraphContext()),
    whenGraphNamed(authorizeGraphAccess((req) => requireGraphId(req)) as RequestHandler),
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      try {
        const target = req.get(GRAPH_ID_HEADER)
          ? { calendar: storedCalendarSet(await graphCalendar(requireGraphId(req))) ?? undefined }
          : undefined;
        res.status(200).json(orchestrator.getPreview(req.params.id, ownerKeyId(req), target));
      } catch (error) {
        if (error instanceof IngestionJobNotFoundError) {
          throw new NotFoundError('Ingestion job not found', 'ingestionJob', req.params.id);
        }
        throw error;
      }
    })
  );

  /**
   * POST /api/ingest/jobs/:id/approve — import the selected entities.
   *
   * The graph context is resolved and authorised first. A `targetGraphId` in
   * the body must match the resolved graph; when absent the resolved graph is
   * the target. This prevents an authenticated caller from importing into a
   * graph the key cannot access.
   */
  const graphs = config.graphs ?? containerGraphs;
  const namesNewGraph = (req: Request): boolean => isRecord(req.body) && req.body.graphName !== undefined;
  /** Scope to the target graph, unless the approval is to make one. */
  const unlessNewGraph =
    (handler: RequestHandler): RequestHandler =>
    (req, res, next: NextFunction) => {
      if (namesNewGraph(req)) {
        next();
        return;
      }
      handler(req, res, next);
    };
  /** Making a graph takes what `POST /api/graphs` takes. */
  const mayCreateGraph: RequestHandler = (req, res, next) => {
    if (namesNewGraph(req)) {
      (authorize('write:graphs') as RequestHandler)(req, res, next);
      return;
    }
    next();
  };

  router.post(
    '/jobs/:id/approve',
    mayCreateGraph,
    authorizeNewGraph((req) => namesNewGraph(req) || (isRecord(req.body) && req.body.mode === 'create-new')),
    unlessNewGraph(resolveGraphContext()),
    unlessNewGraph(authorizeGraphAccess((req) => requireGraphId(req)) as RequestHandler),
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const approve = parseApproveRequest(req.body);
      let newGraph: NewTargetGraph | undefined;
      let target: { calendar?: WorldCalendarSet } | undefined;
      if (namesNewGraph(req)) {
        const { graphName } = req.body as Record<string, unknown>;
        if (typeof graphName !== 'string' || graphName.trim() === '') {
          throw new ValidationError('graphName must be the name of the new graph', 'graphName', graphName);
        }
        if (approve.targetGraphId || req.get(GRAPH_ID_HEADER) !== undefined) {
          throw new ValidationError(
            'Give graphName for a new graph, or X-Graph-Id for one that exists, not both',
            'graphName',
            graphName
          );
        }
        if (approve.mode === 'create-new') {
          // The import would make a second graph beside the empty one.
          throw new ValidationError('graphName makes the new graph: leave mode "create-new" out', 'mode', approve.mode);
        }
        newGraph = {
          create: () => graphs.create(graphName),
          release: (graphId) => graphs.release(graphId),
          remove: (graphId) => graphs.remove(graphId),
        };
        target = { calendar: undefined };
      } else {
        const resolvedGraphId = requireGraphId(req);
        if (approve.targetGraphId && approve.targetGraphId !== resolvedGraphId) {
          throw new ValidationError(
            'targetGraphId does not match the resolved graph context',
            'targetGraphId',
            approve.targetGraphId
          );
        }
        approve.targetGraphId = resolvedGraphId;
        // The reviewer's dates are read with the target graph's calendars; a
        // graph that cannot be read leaves them to the job's (the import then
        // reports the graph itself).
        const readAt = calendarMark(resolvedGraphId);
        target = await graphCalendar(resolvedGraphId).then(
          (calendar) => ({ calendar: storedCalendarSet(calendar) ?? undefined, readAt }),
          () => undefined
        );
      }

      try {
        const result = await orchestrator.approve(req.params.id, approve, ownerKeyId(req), target, newGraph);
        res.status(200).json(result);
      } catch (error) {
        if (error instanceof IngestionJobNotFoundError) {
          throw new NotFoundError('Ingestion job not found', 'ingestionJob', req.params.id);
        }
        if (error instanceof IngestionValidationError) {
          throw new ValidationError(
            error.message,
            'extraction',
            undefined,
            error.issues.map((issue) => `${issue.entityType}:${issue.entityTempId}: ${issue.message}`)
          );
        }
        throw error;
      }
    })
  );

  /** DELETE /api/ingest/jobs/:id — discard a review job. */
  router.delete(
    '/jobs/:id',
    asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
      const deleted = orchestrator.deleteJob(req.params.id, ownerKeyId(req));
      res.status(200).json({ success: deleted });
    })
  );

  return router;
}

export default createIngestRouter;
