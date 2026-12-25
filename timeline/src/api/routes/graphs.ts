/**
 * Graph Management API Routes
 *
 * Endpoints for managing multiple graphs, versions, branching, and merging.
 * Uses dependency injection via the container pattern.
 */

import { storedCalendarSet } from '@althistory/calendar';
import { stampDatedRead } from '../datedReads';
import { bodyInstant } from '../worldDates';
import { Router, Request, Response, NextFunction, RequestHandler } from 'express';
import {
  RequestWithContainer,
  AuthenticatedRequest,
  authenticate,
  requireAuth,
  authorize,
  rateLimit,
  authorizeGraphAccess,
  authorizeNewGraph,
} from '../middleware';
import {
  CreateGraphRequest,
  UpdateGraphRequest,
  BranchGraphRequest,
  MergeGraphRequest,
  findInvalidManualResolutions,
} from '../../models/Graph';
import type { EntityFilter } from '../../services/GraphCopyService';
import type { AsyncJob, CopyJobParams } from '../../models/AsyncJob';
import { findCopyJob, isCancelling, requestCopyCancel, startCopyJob } from '../../services/graphCopyJobs';
import { NotFoundError, ValidationError } from '../../utils/errors';
import type { RequestContainer } from '../../container';
import type { GraphStatus, IGraph } from '../../models/Graph';
import { sendError } from '../errorResponse';
import { loadConfig } from '../../utils/config';
import { calendarChangesBegun, calendarMark, calendarsSettled } from '../../utils/graphWriteLock';
import { currentBudget } from '../../utils/requestBudget';

export const graphRoutes = Router();

/**
 * Auth/permission middleware shared by the graph routes, mirroring the pattern
 * used by `batch.ts` and `keys.ts`: `authenticate` resolves the API key,
 * `requireAuth` answers 401 for anonymous callers and `authorize` answers 403
 * for authenticated callers that lack the permission.
 */
const readGraphsAuth: RequestHandler[] = [
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('read:graphs') as RequestHandler,
  rateLimit() as RequestHandler,
];

const writeGraphsAuth: RequestHandler[] = [
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('write:graphs') as RequestHandler,
  rateLimit() as RequestHandler,
];

/**
 * Scope a graph-id route to the graphs the API key is allowed to access. The
 * graph id is always the `:id` path parameter, except for the copy-status route
 * which uses `:copyId`.
 */
const graphIdFromParams = (req: AuthenticatedRequest): string | undefined => req.params?.id;
const copyIdFromParams = (req: AuthenticatedRequest): string | undefined => req.params?.copyId;

const readGraphAuth = [...readGraphsAuth, authorizeGraphAccess(graphIdFromParams) as RequestHandler];

/**
 * A version number from a path or query: digits only, so `1.5`, `1e2`, `0x10`
 * and `+1` are refused rather than read as some other version (`parseInt`
 * took `1.5` as 1).
 */
function parseVersion(value: unknown): number {
  const version = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(version)) {
    throw new ValidationError('Version must be a non-negative integer', 'version', value);
  }
  return version;
}

const writeGraphAuth = [...writeGraphsAuth, authorizeGraphAccess(graphIdFromParams) as RequestHandler];

/**
 * A graph as the API answers it, with the number of its newest version: the
 * one Version history, a merge and a rollback speak in. The record's own
 * `version` counts changes to the record, and runs ahead of it. Null for a
 * graph with no version yet; left out when it cannot be read.
 */
async function withHeadVersion(container: RequestContainer, graph: IGraph): Promise<object> {
  const { toJSON } = graph as { toJSON?: () => object };
  const record = toJSON ? toJSON.call(graph) : graph;
  try {
    const head = await container.versionRepository.getLatestVersion(graph.id);
    return { ...record, headVersion: head?.version ?? null };
  } catch {
    return record;
  }
}

/** A key's name for a graph it may not read is not given: only that it was deleted. */
async function deletedParentFor(req: RequestWithContainer, graph: IGraph): Promise<object> {
  const parent = await req.container.graphService.deletedParentOf(graph);
  if (!parent) return {};
  const { name, ...rest } = parent;
  return { deletedParent: name !== undefined && mayAccessGraph(req, parent.id) ? { ...rest, name } : rest };
}

/** A graph as `withHeadVersion` answers it, and whether the graph it was branched from is deleted. */
async function asRead(req: RequestWithContainer, graph: IGraph): Promise<object> {
  return { ...(await withHeadVersion(req.container, graph)), ...(await deletedParentFor(req, graph)) };
}

const GRAPH_STATUSES: readonly GraphStatus[] = ['active', 'archived', 'deleted', 'copying'];

/** Merges one key may ask for in a minute; each reads and writes two whole graphs. */
const MERGES_PER_MINUTE = 10;
const MERGE_WINDOW_MS = 60_000;

/** When each key's merges of the last minute were asked for, per server. */
const mergesAsked = new WeakMap<RequestContainer, Map<string, number[]>>();

/**
 * Hold a key to its merges per minute, answering 429 as every limit does. A
 * preview (`dryRun`) changes nothing and is not counted; nor is the app's own
 * key, which no limit holds.
 */
const limitMerges: RequestHandler = (req, res, next) => {
  const { apiKey, container, body } = req as AuthenticatedRequest & RequestWithContainer;
  if (!apiKey || apiKey.rateLimitExempt || body?.dryRun === true) {
    next();
    return;
  }
  const byKey = mergesAsked.get(container) ?? new Map<string, number[]>();
  mergesAsked.set(container, byKey);
  const now = Date.now();
  for (const [id, times] of byKey) {
    const recent = times.filter((time) => now - time < MERGE_WINDOW_MS);
    if (recent.length > 0) byKey.set(id, recent);
    else byKey.delete(id);
  }
  const asked = byKey.get(apiKey.id) ?? [];
  if (asked.length >= MERGES_PER_MINUTE) {
    const retryAfter = Math.max(1, Math.ceil((asked[0] + MERGE_WINDOW_MS - now) / 1000));
    res.setHeader('Retry-After', String(retryAfter));
    sendError(
      req as RequestWithContainer,
      res,
      429,
      'RATE_LIMITED',
      `Rate limit exceeded: ${MERGES_PER_MINUTE} merges per minute`,
      { retryAfter }
    );
    return;
  }
  byKey.set(apiKey.id, [...asked, now]);
  next();
};

/**
 * Answer 403 for a request that resolved to the active graph when the key may
 * not access it. Same shape as `authorizeGraphAccess`, but without the id: the
 * caller never named this graph, so the refusal should not introduce it.
 */
function refuseActiveGraph(req: RequestWithContainer, res: Response): void {
  // Distinct from a missing permission: the key is fine, and a client can
  // list the graphs it may access and send X-Graph-Id for one of them.
  sendError(req, res, 403, 'ACTIVE_GRAPH_OUTSIDE_KEY_SCOPE', 'The active graph is not one this API key may access');
}

function mayAccessGraph(req: RequestWithContainer, graphId: string): boolean {
  return (req as AuthenticatedRequest).apiKey?.canAccessGraph(graphId) ?? false;
}

/**
 * Request body accepted by POST /graphs/copy. `sourceGraphId` names the graph
 * to copy (the app's copy modal sends the graph the user is looking at); a
 * client that leaves it out copies the active graph.
 */
interface CopyGraphRequest {
  targetName?: string;
  description?: string;
  sourceGraphId?: string;
  copyType?: 'full' | 'time_range' | 'filtered';
  timeRange?: { start?: string; end?: string };
  filter?: unknown;
}

/**
 * What a filtered copy goes by, checked: a filter this server does not know,
 * or one that names nothing, used to copy the whole graph and call it
 * filtered (#166).
 */
function copyFilterOf(value: unknown): EntityFilter {
  if (value === undefined || value === null) {
    throw new ValidationError('filter is required for a filtered copy', 'filter');
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('filter must be an object', 'filter');
  }
  const { actors, targets, arcLevels, minConfidence, ...unknown } = value as Record<string, unknown>;
  // An app page opened before the filter was dropped sends it empty with every filtered copy: it asks for nothing.
  if (Array.isArray(unknown.eventTypes) && unknown.eventTypes.length === 0) delete unknown.eventTypes;
  const unknownKeys = Object.keys(unknown);
  if (unknownKeys.length > 0) {
    throw new ValidationError(
      `Unknown filter: ${unknownKeys.join(', ')}. A copy is filtered by actors, targets, arcLevels and minConfidence`,
      `filter.${unknownKeys[0]}`
    );
  }
  const names = (list: unknown, field: string): string[] | undefined => {
    if (list === undefined) return undefined;
    if (!Array.isArray(list) || !list.every((name) => typeof name === 'string')) {
      throw new ValidationError(`${field} must be an array of strings`, `filter.${field}`);
    }
    return list.length > 0 ? list : undefined;
  };
  if (arcLevels !== undefined && !(Array.isArray(arcLevels) && arcLevels.every((level) => Number.isInteger(level)))) {
    throw new ValidationError('arcLevels must be an array of whole numbers', 'filter.arcLevels');
  }
  if (minConfidence !== undefined && !(typeof minConfidence === 'number' && minConfidence >= 0 && minConfidence <= 1)) {
    throw new ValidationError('minConfidence must be a number from 0 to 1', 'filter.minConfidence', minConfidence);
  }
  const byActor = names(actors, 'actors');
  const byTarget = names(targets, 'targets');
  const filter: EntityFilter = {
    ...(byActor ? { actors: byActor } : {}),
    ...(byTarget ? { targets: byTarget } : {}),
    ...(arcLevels?.length ? { arcLevels } : {}),
    ...(minConfidence ? { minConfidence } : {}),
  };
  if (Object.keys(filter).length === 0) {
    throw new ValidationError(
      'The filter names nothing to filter by: give actors, targets, arcLevels or a minConfidence above 0, or make a full copy',
      'filter'
    );
  }
  return filter;
}

/**
 * A copy job as the app's `CopyResult` reads it. The copy's `id` is the graph
 * it makes (the app switches to a copy by it); `jobId` names the job.
 */
function toCopyResponse(target: { id: string; name: string; createdAt: string }, job: AsyncJob | null) {
  if (!job) {
    // A copy from before copies were jobs, or one whose job has expired: the graph is there, so it finished.
    return {
      id: target.id,
      name: target.name,
      status: 'completed' as const,
      progress: 100,
      created_at: target.createdAt,
      targetGraphId: target.id,
    };
  }
  const parameters = job.parameters as CopyJobParams;
  const summary = (job.result?.summary ?? {}) as {
    copiedNodes?: number;
    copiedRelationships?: number;
    duration?: number;
    skipped?: Array<{ type: string; id: string; reason: string }>;
  };
  const status =
    job.status === 'completed'
      ? ('completed' as const)
      : job.status === 'failed'
        ? ('failed' as const)
        : job.status === 'cancelled'
          ? ('cancelled' as const)
          : ('in_progress' as const);
  return {
    id: target.id,
    jobId: job.id,
    name: target.name,
    status,
    progress: job.progress,
    created_at: job.createdAt,
    ...(job.completedAt ? { completed_at: job.completedAt } : {}),
    ...(status === 'failed' ? { error_message: job.error ?? 'The copy failed' } : {}),
    // A cancel was asked for and the copy has not stopped yet.
    ...(status === 'in_progress' && isCancelling(job.id) ? { cancelling: true } : {}),
    sourceGraphId: parameters.sourceGraphId,
    targetGraphId: target.id,
    ...(summary.copiedNodes !== undefined ? { copiedNodes: summary.copiedNodes } : {}),
    ...(summary.copiedRelationships !== undefined ? { copiedRelationships: summary.copiedRelationships } : {}),
    ...(summary.duration !== undefined ? { duration: summary.duration } : {}),
    // What the copy's version holds that its live store refused, by id and reason.
    ...(summary.skipped && summary.skipped.length > 0 ? { skipped: summary.skipped } : {}),
  };
}

/**
 * GET /graphs - List the graphs (the deleted ones only with `status=deleted`)
 */
graphRoutes.get('/', ...readGraphsAuth, async (req: RequestWithContainer, res: Response, next: NextFunction) => {
  try {
    const service = req.container.graphService;

    const { status, limit = '50', offset = '0' } = req.query;

    const parsedLimit = parseInt(limit as string, 10);
    const parsedOffset = parseInt(offset as string, 10);

    if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
      throw new ValidationError('Limit must be a number between 1 and 1000', 'limit', limit);
    }

    if (isNaN(parsedOffset) || parsedOffset < 0) {
      throw new ValidationError('Offset must be a non-negative number', 'offset', offset);
    }

    // Refused rather than answered with an empty list, which reads as "there are none".
    if (status !== undefined && !GRAPH_STATUSES.includes(status as GraphStatus)) {
      throw new ValidationError(`status must be one of: ${GRAPH_STATUSES.join(', ')}`, 'status', status);
    }

    // A key restricted to some graphs lists only those, and the total and
    // paging count only those too.
    const result = await service.listGraphs({
      status: status as GraphStatus | undefined,
      include: (graphId) => mayAccessGraph(req, graphId),
      limit: parsedLimit,
      offset: parsedOffset,
    });

    res.json({
      success: true,
      data: await Promise.all(result.graphs.map((graph) => asRead(req, graph))),
      pagination: {
        total: result.total,
        limit: parsedLimit,
        offset: parsedOffset,
        hasMore: parsedOffset + result.graphs.length < result.total,
      },
      requestId: req.requestId,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /graphs - Create a new graph
 */
graphRoutes.post(
  '/',
  ...writeGraphsAuth,
  authorizeNewGraph(),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const service = req.container.graphService;

      // The service checks the name and description, by type (#86).
      const request: CreateGraphRequest = req.body;
      const graph = await service.createGraph(request);

      res.status(201).json({
        success: true,
        data: await withHeadVersion(req.container, graph),
        message: 'Graph created successfully',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * POST /graphs/copy - Copy a graph (the active one by default) into a new graph
 *
 * The request is checked and the target graph made here; the copy itself runs
 * as a job (services/graphCopyJobs.ts), so a large graph does not outlast the
 * client's or a proxy's timeout (#47). Answers 202 with the copy in progress;
 * its `id` is the target graph id, which the client polls through
 * GET /graphs/copy/:id. A copy that fails is removed.
 */
graphRoutes.post(
  '/copy',
  ...writeGraphsAuth,
  authorizeNewGraph(),
  authorizeGraphAccess((req) => (req as AuthenticatedRequest).body?.sourceGraphId) as RequestHandler,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const graphService = req.container.graphService;
      const request = req.body as CopyGraphRequest;

      const targetName = typeof request.targetName === 'string' ? request.targetName.trim() : '';
      if (targetName.length === 0) {
        throw new ValidationError('Target graph name is required', 'targetName');
      }

      const copyType = request.copyType ?? 'full';
      if (!['full', 'time_range', 'filtered'].includes(copyType)) {
        throw new ValidationError('Copy type must be one of: full, time_range, filtered', 'copyType', copyType);
      }
      // Part of a graph asked for, and the whole of it copied, is not an answer.
      for (const [field, type] of [
        ['timeRange', 'time_range'],
        ['filter', 'filtered'],
      ] as const) {
        if (request[field] != null && copyType !== type) {
          throw new ValidationError(`${field} is only for a copy with copyType "${type}"`, field);
        }
      }
      const filter = copyType === 'filtered' ? copyFilterOf(request.filter) : undefined;

      let sourceGraphId = request.sourceGraphId;
      if (sourceGraphId) {
        await graphService.getGraph(sourceGraphId);
      } else {
        const activeGraph = await graphService.getActiveGraph();
        if (!activeGraph) {
          throw new ValidationError('No active graph available to copy', 'sourceGraphId');
        }
        // Any key that gets here may open every graph (authorizeNewGraph).
        sourceGraphId = activeGraph.id;
      }

      // A copy is the same world, so it keeps the source's calendar.
      await calendarsSettled(sourceGraphId);
      const datesReadAt = calendarMark(sourceGraphId);
      const sourceGraph = await graphService.getGraph(sourceGraphId);

      // A time range is read before anything is made (a refused one leaves no
      // empty graph behind), by the rule every door applies, in the source's
      // calendars; an end without a time is the last moment it names.
      let range: { start: Date; end: Date } | undefined;
      if (copyType === 'time_range') {
        const start = request.timeRange?.start;
        const end = request.timeRange?.end;
        if (!start || !end) {
          throw new ValidationError(
            'timeRange.start and timeRange.end are required for a time_range copy',
            'timeRange'
          );
        }
        const calendar = storedCalendarSet(sourceGraph.calendar) ?? undefined;
        range = { start: bodyInstant(start, calendar, 'start'), end: bodyInstant(end, calendar, 'end') };
        if (isNaN(range.start.getTime()) || isNaN(range.end.getTime())) {
          throw new ValidationError('timeRange.start and timeRange.end must be valid dates', 'timeRange');
        }
      }

      // Not listed, opened or written until the copy completes (#47).
      const targetGraph = await graphService.createGraph(
        {
          name: targetName,
          description: request.description,
          calendar: sourceGraph.calendar,
        },
        { copying: true }
      );

      // Removes the target graph itself if the job cannot be recorded.
      const job: AsyncJob = await startCopyJob(req.container, {
        sourceGraphId,
        sourceName: sourceGraph.name,
        target: targetGraph,
        datesReadAt,
        copyType,
        range,
        filter,
        requestedBy: (req as AuthenticatedRequest).apiKey?.id,
      });

      res.status(202).json({
        success: true,
        data: toCopyResponse(targetGraph, job),
        message: 'Graph copy started. Poll GET /api/graphs/copy/:id for its status.',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /graphs/copy/:copyId - Report the status of a copy
 *
 * The copy id returned by POST /graphs/copy is the target graph id. Its job
 * says how far the copy is; a failed copy's graph is gone, and the job still
 * says why. A copy with no job (made before copies were jobs, or whose job has
 * expired) is finished when its graph is there.
 */
/**
 * The copy's graph is new, so a key limited to some graphs never lists it. A
 * key that was limited after it started a copy may still follow that copy, of
 * a graph it can read. Any other key is checked against the copy's graph.
 */
const copyRequestedByCaller: RequestHandler = (req, _res, next) => {
  const authed = req as AuthenticatedRequest & RequestWithContainer & { copyRequestedByCaller?: boolean };
  const key = authed.apiKey;
  if (!key || key.canAccessGraph(req.params.copyId)) {
    next();
    return;
  }
  findCopyJob(authed.container, req.params.copyId)
    .then((job) => {
      const parameters = job?.parameters as CopyJobParams | undefined;
      authed.copyRequestedByCaller = Boolean(
        parameters && parameters.requestedBy === key.id && key.canAccessGraph(parameters.sourceGraphId)
      );
      next();
    })
    .catch(next);
};

graphRoutes.get(
  '/copy/:copyId',
  ...readGraphsAuth,
  copyRequestedByCaller,
  authorizeGraphAccess((req) =>
    (req as AuthenticatedRequest & { copyRequestedByCaller?: boolean }).copyRequestedByCaller
      ? undefined
      : copyIdFromParams(req)
  ) as RequestHandler,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const job = await findCopyJob(req.container, req.params.copyId);
      if (job && job.status !== 'completed') {
        // In progress, or failed and removed: the job is all there is to report.
        res.json({
          success: true,
          data: toCopyResponse(
            {
              id: req.params.copyId,
              name: (job.parameters as CopyJobParams).targetName ?? '',
              createdAt: job.createdAt,
            },
            job
          ),
          requestId: req.requestId,
        });
        return;
      }
      if (!job) {
        // A graph still filling whose job is gone: it is in progress until the
        // next start removes it, not a 409 that a client would retry for ever.
        const filling = await req.container.graphRepository.findById(req.params.copyId).catch(() => null);
        if (filling?.status === 'copying') {
          res.json({
            success: true,
            data: {
              id: filling.id,
              name: filling.name,
              status: 'in_progress',
              progress: 0,
              created_at: filling.createdAt,
              targetGraphId: filling.id,
            },
            requestId: req.requestId,
          });
          return;
        }
      }
      const graph = await req.container.graphService.getGraph(req.params.copyId);
      res.json({
        success: true,
        data: toCopyResponse(graph, job),
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * POST /graphs/copy/:copyId/cancel - Stop a running copy
 *
 * The copy stops at its next batch, its graph is removed, and its status
 * becomes `cancelled`; until then it reads `in_progress` with `cancelling`.
 * Answers 202 with the copy's status. A copy that has ended, or is recording
 * its end, can no longer be cancelled: 409, with its status. The same keys
 * may cancel a copy as may follow it.
 */
graphRoutes.post(
  '/copy/:copyId/cancel',
  ...writeGraphsAuth,
  copyRequestedByCaller,
  authorizeGraphAccess((req) =>
    (req as AuthenticatedRequest & { copyRequestedByCaller?: boolean }).copyRequestedByCaller
      ? undefined
      : copyIdFromParams(req)
  ) as RequestHandler,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const job = await findCopyJob(req.container, req.params.copyId);
      if (!job) {
        throw new NotFoundError('Copy not found', 'copy', req.params.copyId);
      }
      const outcome = requestCopyCancel(job.id);
      const target = {
        id: req.params.copyId,
        name: (job.parameters as CopyJobParams).targetName ?? '',
        createdAt: job.createdAt,
      };
      if (outcome === 'not-running') {
        sendError(
          req,
          res,
          409,
          'COPY_NOT_RUNNING',
          job.status === 'pending' || job.status === 'processing'
            ? 'The copy is already ending (finishing, or being removed after a failure) and can no longer be cancelled'
            : `The copy has already ended (${toCopyResponse(target, job).status})`,
          {},
          { success: false, data: toCopyResponse(target, job) }
        );
        return;
      }
      res.status(202).json({
        success: true,
        data: toCopyResponse(target, job),
        message: 'Cancelling the copy. Poll GET /api/graphs/copy/:id until it reads cancelled.',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /graphs/active - Get the currently active graph
 */
graphRoutes.get('/active', ...readGraphsAuth, async (req: RequestWithContainer, res: Response, next: NextFunction) => {
  try {
    const service = req.container.graphService;

    const graph = await service.getActiveGraph();

    if (!graph) {
      res.json({
        success: true,
        data: null,
        message: 'No active graph',
        requestId: req.requestId,
      });
      return;
    }

    if (!mayAccessGraph(req, graph.id)) {
      refuseActiveGraph(req, res);
      return;
    }

    res.json({
      success: true,
      data: await asRead(req, graph),
      requestId: req.requestId,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /graphs/:id - Get a specific graph
 */
graphRoutes.get('/:id', ...readGraphAuth, async (req: RequestWithContainer, res: Response, next: NextFunction) => {
  try {
    const service = req.container.graphService;

    const graph = await service.getGraph(req.params.id);

    res.json({
      success: true,
      data: await asRead(req, graph),
      requestId: req.requestId,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * PUT /graphs/:id - Update a graph
 */
graphRoutes.put('/:id', ...writeGraphAuth, async (req: RequestWithContainer, res: Response, next: NextFunction) => {
  try {
    const service = req.container.graphService;

    const { dryRun, ...request }: UpdateGraphRequest & { dryRun?: unknown } = req.body;
    if (dryRun !== undefined && typeof dryRun !== 'boolean') {
      throw new ValidationError('dryRun must be true or false', 'dryRun', dryRun);
    }
    if (request.calendar !== undefined) {
      // Every date of the graph is read, and perhaps moved: more than a change of a name is given.
      currentBudget()?.extendTo(loadConfig().performance.calendarTimeoutMs ?? 60000);
    }
    if (dryRun) {
      const calendarChange = await service.previewCalendarChange(req.params.id, request);
      res.json({
        success: true,
        data: await withHeadVersion(req.container, await service.getGraph(req.params.id)),
        dryRun: true,
        calendarChange,
        message: 'Nothing was changed: this is what the new calendar would do',
        requestId: req.requestId,
      });
      return;
    }
    const graph = await service.updateGraph(req.params.id, request);

    res.json({
      success: true,
      data: await asRead(req, graph),
      message: 'Graph updated successfully',
      requestId: req.requestId,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /graphs/:id - Delete a graph (it keeps its data, and can be restored)
 */
graphRoutes.delete('/:id', ...writeGraphAuth, async (req: RequestWithContainer, res: Response, next: NextFunction) => {
  try {
    const service = req.container.graphService;

    await service.deleteGraph(req.params.id);

    res.json({
      success: true,
      message: 'Graph deleted successfully',
      requestId: req.requestId,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /graphs/:id/restore - Bring a deleted graph back
 */
graphRoutes.post(
  '/:id/restore',
  ...writeGraphAuth,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const graph = await req.container.graphService.restoreGraph(req.params.id);

      res.json({
        success: true,
        data: await asRead(req, graph),
        message: 'Graph restored successfully',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * POST /graphs/:id/delete-permanently - Remove a deleted graph and its data for good
 *
 * Needs `admin`, as a key's own deletion does, and the graph's name in the
 * body. Only a graph already deleted can be removed.
 */
graphRoutes.post(
  '/:id/delete-permanently',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('admin') as RequestHandler,
  rateLimit() as RequestHandler,
  authorizeGraphAccess(graphIdFromParams) as RequestHandler,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { complete } = await req.container.graphService.deleteGraphPermanently(req.params.id, req.body?.name);

      res.json({
        success: true,
        data: { complete },
        message: complete
          ? 'Graph permanently deleted'
          : 'Graph permanently deleted. Some of its files could not be removed; ask again, or the server removes them when it next starts',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * Refuse a key limited to some graphs a change that applies to every client.
 *
 * The active graph is process-wide: every request without `X-Graph-Id`, from
 * any client, is scoped to it. A key limited to graph X could activate X and so
 * redirect everyone's header-less requests (#75). Only a key that may access
 * every graph (`allowedGraphs: '*'`) may change it: an admin key too, because
 * one limited to some graphs cannot give itself the others (see keys.ts).
 */
function requireServerWideGraphAccess(req: RequestWithContainer, res: Response, next: NextFunction): void {
  const apiKey = (req as AuthenticatedRequest).apiKey;
  if (apiKey?.allowedGraphs === '*') {
    next();
    return;
  }
  // Distinct, so a client can tell this from a missing permission and
  // switch graphs for itself with X-Graph-Id instead.
  sendError(
    req,
    res,
    403,
    'ACTIVATION_NEEDS_ALL_GRAPHS',
    'Changing the active graph affects every client, so it needs a key that may access all graphs'
  );
}

/**
 * POST /graphs/:id/activate - Set a graph as the active graph
 */
graphRoutes.post(
  '/:id/activate',
  ...writeGraphAuth,
  requireServerWideGraphAccess,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const service = req.container.graphService;

      await service.setActiveGraph(req.params.id);

      res.json({
        success: true,
        message: 'Graph activated successfully',
        activeGraphId: req.params.id,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /graphs/:id/versions - Get version history for a graph
 */
graphRoutes.get(
  '/:id/versions',
  ...readGraphAuth,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const service = req.container.graphService;

      const { limit = '50', offset = '0' } = req.query;

      const parsedLimit = parseInt(limit as string, 10);
      const parsedOffset = parseInt(offset as string, 10);

      if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
        throw new ValidationError('Limit must be a number between 1 and 1000', 'limit', limit);
      }

      if (isNaN(parsedOffset) || parsedOffset < 0) {
        throw new ValidationError('Offset must be a non-negative number', 'offset', offset);
      }

      const { q = '' } = req.query;
      if (typeof q !== 'string' || q.length > 200) {
        throw new ValidationError('q must be text of at most 200 characters', 'q', q);
      }

      const result = await service.getVersionHistory(req.params.id, parsedLimit, parsedOffset, q);

      res.json({
        success: true,
        data: result.versions,
        pagination: {
          total: result.total,
          limit: parsedLimit,
          offset: parsedOffset,
          hasMore: parsedOffset + result.versions.length < result.total,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * PUT /graphs/:id/versions/:version/label - Name a version (an empty label clears it)
 */
graphRoutes.put(
  '/:id/versions/:version/label',
  ...writeGraphAuth,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const version = parseVersion(req.params.version);
      const label = req.body?.label;
      if (typeof label !== 'string') {
        throw new ValidationError('label must be a string (empty to clear the name)', 'label', label);
      }
      const versionRef = await req.container.graphService.setVersionLabel(req.params.id, version, label);
      res.json({ success: true, data: versionRef, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * POST /graphs/:id/rollback/:version - Rollback to a specific version
 */
graphRoutes.post(
  '/:id/rollback/:version',
  ...writeGraphAuth,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const service = req.container.graphService;

      const version = parseVersion(req.params.version);

      // It may move every date of the graph back, as a change of calendar moves them.
      currentBudget()?.extendTo(loadConfig().performance.calendarTimeoutMs ?? 60000);

      // A report a rebuild left that nobody collected is not this rollback's.
      req.container.liveStoreSyncService?.takeReport?.(req.params.id);
      const versionRef = await service.rollbackGraph(req.params.id, version);

      // The client stores the response as the graph detail, so return the graph's
      // post-rollback state (plus the version record) rather than the version
      // record alone.
      const graph = await service.getGraph(req.params.id);

      // What the rebuild could not write, or kept against a rule (an arc outside its parent's span).
      const rebuild = req.container.liveStoreSyncService?.takeReport?.(req.params.id);

      res.json({
        success: true,
        data: await withHeadVersion(req.container, graph),
        version: versionRef,
        ...(rebuild ? { rebuild } : {}),
        message: `Rolled back to version ${version}`,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/** The `Idempotency-Key` of a request that may be sent again, if it has one. */
function idempotencyKeyOf(req: Request): string | undefined {
  const key = req.get('Idempotency-Key');
  if (key === undefined) return undefined;
  if (!/^[\x21-\x7e]{8,200}$/.test(key)) {
    throw new ValidationError(
      'Idempotency-Key must be 8 to 200 visible characters: a new UUID for each branch',
      'Idempotency-Key'
    );
  }
  return key;
}

/**
 * POST /graphs/:id/branch - Create a branch from a graph, or from one of its versions
 */
graphRoutes.post(
  '/:id/branch',
  ...writeGraphAuth,
  authorizeNewGraph(),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const service = req.container.graphService;

      // The service checks the name and description, by type (#86).
      const request: BranchGraphRequest = req.body;
      const key = idempotencyKeyOf(req);
      const branchGraph =
        key === undefined
          ? await service.branchGraph(req.params.id, request)
          : await service.branchGraphOnce(
              req.params.id,
              request,
              key,
              (req as RequestWithContainer & AuthenticatedRequest).apiKey?.id
            );

      res.status(201).json({
        success: true,
        data: await withHeadVersion(req.container, branchGraph),
        message: 'Branch created successfully',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /graphs/:id/branches - List graphs created as branches of this graph
 */
graphRoutes.get(
  '/:id/branches',
  ...readGraphAuth,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const service = req.container.graphService;

      // 404 when the source graph does not exist, rather than returning an empty
      // list for an unknown id.
      await service.getGraph(req.params.id);

      // GraphRepository has no parent filter, so list the graphs (the API caps
      // listings at 1000) and select the ones branched from this graph.
      const result = await service.listGraphs({
        include: (graphId) => mayAccessGraph(req, graphId),
        limit: 1000,
        offset: 0,
      });
      const branches = result.graphs.filter((graph) => graph.parentGraphId === req.params.id);

      res.json({
        success: true,
        data: branches,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * POST /graphs/:id/merge - Merge a source graph into this graph
 *
 * A merge reads the source graph (its entities land in the target, and a
 * conflict report quotes them), so the key must be allowed the source as well
 * as the target.
 */
graphRoutes.post(
  '/:id/merge',
  ...writeGraphAuth,
  authorizeGraphAccess((req) => (req as AuthenticatedRequest).body?.sourceGraphId) as RequestHandler,
  limitMerges,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const service = req.container.graphService;

      const request: MergeGraphRequest = req.body;

      if (!request.sourceGraphId) {
        throw new ValidationError('Source graph ID is required', 'sourceGraphId');
      }

      // Without one, a merge that has conflicts is refused with them (409).
      request.conflictResolution ??= 'manual';
      if (!['keep-target', 'keep-source', 'manual'].includes(request.conflictResolution)) {
        throw new ValidationError(
          'Conflict resolution must be one of: keep-target, keep-source, manual',
          'conflictResolution'
        );
      }

      if (request.dryRun !== undefined && typeof request.dryRun !== 'boolean') {
        throw new ValidationError('dryRun must be a boolean', 'dryRun', request.dryRun);
      }
      if (request.afterWrites !== undefined && typeof request.afterWrites !== 'boolean') {
        throw new ValidationError('afterWrites must be a boolean', 'afterWrites', request.afterWrites);
      }

      // The route validates the values as well as the service, because a service
      // that is only safe when its one caller validates is not safe. An invalid
      // value must be rejected here rather than reach the merge's keep-target
      // fallback.
      const invalidManualResolutions = findInvalidManualResolutions(request.manualResolutions);
      if (invalidManualResolutions.length > 0) {
        throw new ValidationError(
          'manualResolutions values must be "keep-source", "keep-target", or { strategy: "merged", value: { ... } }',
          'manualResolutions',
          request.manualResolutions,
          invalidManualResolutions.map((key) => `manualResolutions[${key}] is not a valid resolution`)
        );
      }

      req.container.liveStoreSyncService?.takeReport?.(req.params.id);
      const result = await service.mergeGraph(
        req.params.id,
        request,
        (req as RequestWithContainer & AuthenticatedRequest).apiKey?.id
      );

      // What the merge found and would do, the same in a preview, a refusal and a result.
      const report = {
        conflicts: result.conflicts,
        anomalies: result.anomalies,
        mode: result.mode,
        base: result.base,
        targetVersion: result.targetVersion,
        sourceVersion: result.sourceVersion,
        summary: result.summary,
        changes: result.changes,
        warnings: result.warnings,
        upToDate: result.upToDate === true,
      };

      if (!result.success) {
        const [code, message] = result.stale
          ? ([
              'MERGE_STALE',
              'One of the graphs has changed since the preview, so nothing was merged. Check the new preview and merge again.',
            ] as const)
          : (['MERGE_CONFLICTS', 'Merge has conflicts or validation anomalies that need resolution'] as const);
        // The report beside the error envelope, where clients read it.
        sendError(
          req,
          res,
          409,
          code,
          message,
          {},
          { success: false, ...report, stale: result.stale === true, message, requestId: req.requestId }
        );
        return;
      }

      res.json({
        success: true,
        data: result.mergedGraph,
        newVersion: result.newVersion,
        ...(result.dryRun === true
          ? {}
          : (() => {
              const rebuild = req.container.liveStoreSyncService?.takeReport?.(req.params.id);
              return rebuild ? { rebuild } : {};
            })()),
        ...report,
        // Present (and true) only for a preview, so a client that asked for a dry
        // run can tell it apart from a commit even when there were no conflicts.
        dryRun: result.dryRun === true,
        message:
          result.dryRun === true
            ? 'Merge preview generated'
            : result.newVersion === undefined
              ? 'Already up to date: there was nothing to merge'
              : 'Merge completed successfully',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /graphs/:id/data - Get the full data for a graph, at its head or at `?version=`
 */
graphRoutes.get('/:id/data', ...readGraphAuth, async (req: RequestWithContainer, res: Response, next: NextFunction) => {
  try {
    const service = req.container.graphService;

    // A version the graph does not have is a 404 (the version store's NotFoundError).
    const { version } = req.query;
    const parsedVersion = version === undefined ? undefined : parseVersion(version);

    const { data, calendar } = await service.getDatedGraphData(req.params.id, parsedVersion);

    res.json({
      success: true,
      data: {
        events: Object.values(data.events),
        arcs: Object.values(data.arcs),
        relationships: Object.values(data.relationships),
        pressures: Object.values(data.pressures),
        calendar,
      },
      counts: {
        events: Object.keys(data.events).length,
        arcs: Object.keys(data.arcs).length,
        relationships: Object.keys(data.relationships).length,
        pressures: Object.keys(data.pressures).length,
      },
      // Records the version names whose files are missing or damaged: they are not in the data above.
      ...(data.unreadable.length > 0 ? { unreadable: data.unreadable } : {}),
      requestId: req.requestId,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /graphs/:id/divergence - Where a branch departs from the graph it was made from.
 *
 * It tells of the parent as well, so the key must be allowed both. Its dates
 * are in the calendars of one of them, as `X-Graph-Calendar` says.
 */
graphRoutes.get(
  '/:id/divergence',
  ...readGraphAuth,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      res.locals.parentGraphId = (await req.container.graphService.getGraph(req.params.id)).parentGraphId;
      next();
    } catch (error) {
      next(error);
    }
  },
  authorizeGraphAccess((req) => req.res?.locals.parentGraphId as string | undefined) as RequestHandler,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { dates = 'branch' } = req.query;
      if (dates !== 'branch' && dates !== 'parent') {
        throw new ValidationError("dates must be 'branch' or 'parent'", 'dates', dates);
      }
      const { graphService } = req.container;
      const dated = dates === 'parent' ? (res.locals.parentGraphId as string | undefined) : req.params.id;
      if (dated) {
        const begun = calendarChangesBegun();
        await stampDatedRead(req, res, await graphService.getGraph(dated), begun, () => graphService.getGraph(dated));
      }
      const data = await graphService.getBranchDivergence(req.params.id, dates);
      res.json({ success: true, data, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /graphs/:id/storage - What a graph takes on disk
 */
graphRoutes.get(
  '/:id/storage',
  ...readGraphAuth,
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const data = await req.container.graphService.getStorage(req.params.id);
      res.json({ success: true, data, requestId: req.requestId });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * POST /graphs/:id/gc - Run garbage collection on a graph
 */
graphRoutes.post('/:id/gc', ...writeGraphAuth, async (req: RequestWithContainer, res: Response, next: NextFunction) => {
  try {
    const service = req.container.graphService;

    const result = await service.gcGraph(req.params.id);

    res.json({
      success: true,
      data: result,
      message: `Garbage collection completed: removed ${result.removedObjects} objects, freed ${result.freedBytes} bytes`,
      requestId: req.requestId,
    });
  } catch (error) {
    next(error);
  }
});
