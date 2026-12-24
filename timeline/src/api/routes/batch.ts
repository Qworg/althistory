/**
 * Batch operations API routes
 */

import { type WorldCalendarSet, compareAxisTime, toAxisTime, toInstant } from '@althistory/calendar';
import { newDateMetadata, readRequestTime } from '../worldDates';
import { ValidationError } from '@/utils/errors';
import { Router, Request, Response, RequestHandler } from 'express';
import {
  AuthenticatedRequest,
  authenticate,
  requireAuth,
  authorize,
  rateLimit,
  authorizeGraphAccess,
  requireGraphId,
  resolveGraphContext,
  asyncHandler,
} from '../middleware';
import { Permission } from '@/models/ApiKey';
import { IEvent } from '@/models/Event';
import { IArc } from '@/models/Arc';
import type { EventRepository } from '@/repositories/EventRepository';
import type { ArcRepository } from '@/repositories/ArcRepository';
import { CausalService, StoredCausalRelationship } from '@/services/CausalService';
import { hasLinkEvidence, LINK_EVIDENCE_REQUIRED } from '@/utils/linkEvidence';
import { overTextLimits } from '@/utils/inputLimits';
import { errorBody, requestPath } from '@/api/errorResponse';
import { createLogger } from '@/utils/logger';
import { deferLiveStoreSaves, flushDeferredLiveStoreSaves } from '@/utils/LocalGraphStore';
import {
  ArcHierarchyService,
  type ArcHierarchySession,
  type EventStep,
  type PlanStep,
} from '@/services/ArcHierarchyService';
import { currentSignal } from '@/utils/requestBudget';
import { withGraphWrite } from '@/utils/graphWriteLock';
import {
  type PlacementProblem,
  arcsOf,
  assertEntityFields,
  assertIdNotALinks,
  metadataProblem,
  placedEvent,
  placementMessage,
  readPlacementProblems,
  suppliedIdProblem,
  withoutArcs,
} from '@/services/entityRules';
import type { Event } from '@/models/Event';
import { TemporalConstraintError, errorCodeOf } from '@/utils/errors';
import { momentText } from '@/services/ArcHierarchyService';
import type { BatchLiveState, BatchStep } from '@/services/GraphWriteVersioningService';

const logger = createLogger('BatchRoutes');

/** A link as the batch routes name it: by its two events. */
interface LinkPair {
  cause_event_id: string;
  effect_event_id: string;
}

/** What a batch touched, to read back from the live store once it is done. */
class Touched {
  readonly events = new Set<string>();
  readonly arcs = new Set<string>();
  readonly links = new Map<string, LinkPair>();
  /** An event or a link was deleted: the version must read every head link (`BatchLiveState.deletesLinks`). */
  deletesLinks = false;
  /** The parent the arc hierarchy decided for each arc it wrote (`BatchLiveState.parents`). */
  parents?: ReadonlyMap<string, string | null>;

  link(pair: LinkPair): void {
    this.links.set(JSON.stringify([pair.cause_event_id, pair.effect_event_id]), {
      cause_event_id: pair.cause_event_id,
      effect_event_id: pair.effect_event_id,
    });
  }
}

/** The request graph's live store, as a batch reads back what it touched. */
interface LiveReaders {
  eventRepository?: Pick<EventRepository, 'findById'>;
  arcRepository?: Pick<ArcRepository, 'findById'>;
  causalService?: Pick<CausalService, 'getAllRelationships'>;
}

/**
 * Record a batch as one version of its graph, and announce it on the live feed.
 *
 * Every other entity write goes through the versioning bridge; a batch used to
 * write the live store alone, so a rollback, merge or branch (which rebuild the
 * live store from the version head) deleted what it wrote, and an export never
 * held it. What is recorded is what the live store holds once the batch is done,
 * read back entity by entity, so a step a failure or an atomic rollback undid,
 * or a rollback that itself failed, is versioned as it stands. The bridge also
 * makes the batch's one announcement per kind of change (`steps`).
 *
 * Any failure -- reading the store back, reading the head, committing -- is
 * announced as "(not versioned)" and rethrown, unless `undoOnFailure` says the
 * caller will undo the writes: then nothing is announced, because nothing
 * stays (the caller announces whatever its undo could not remove).
 */
async function versionBatch(
  req: Request,
  live: LiveReaders,
  touched: Touched,
  steps: BatchStep[],
  { undoOnFailure = false }: { undoOnFailure?: boolean } = {}
): Promise<void> {
  const graphId = requireGraphId(req);
  const versioning = req.container.graphWriteVersioningService;
  // A batch saves its live store once, when its handler is done and before
  // it is answered (see `batchHandler`); the version it records first names
  // only writes the live store holds by then, and a crash between the two
  // leaves a store behind its head, which startup rebuilds.
  let state: BatchLiveState;
  try {
    state = await readBack(live, touched);
  } catch (error) {
    if (!undoOnFailure) versioning.announceBatch(graphId, steps, { notVersioned: true });
    throw error;
  }
  await versioning.recordBatch(graphId, state, steps, { announceIfNotVersioned: !undoOnFailure });
}

/** What the live store now holds of what a batch touched. */
async function readBack(live: LiveReaders, touched: Touched): Promise<BatchLiveState> {
  const { eventRepository, arcRepository, causalService } = live;
  const state: BatchLiveState = { deletesLinks: touched.deletesLinks, parents: touched.parents };
  if (touched.events.size > 0 && eventRepository) {
    state.events = new Map();
    for (const id of touched.events) state.events.set(id, await eventRepository.findById(id));
  }
  if (touched.arcs.size > 0 && arcRepository) {
    state.arcs = new Map();
    for (const id of touched.arcs) state.arcs.set(id, await arcRepository.findById(id));
  }
  if (touched.links.size > 0 && causalService) {
    const all = (await causalService.getAllRelationships()) as StoredCausalRelationship[];
    state.links = [...touched.links.values()].map((pair) => ({
      ...pair,
      live: all.filter(
        (link) => link.cause_event_id === pair.cause_event_id && link.effect_event_id === pair.effect_event_id
      ),
    }));
  }
  return state;
}

/**
 * Version what a batch left after it failed and undid itself (an abort, an
 * atomic transaction). The response is the documented 400 whatever happens
 * here: a versioning failure is logged and announced, and does not replace it.
 */
async function versionAfterFailure(
  req: Request,
  live: LiveReaders,
  touched: Touched,
  steps: BatchStep[]
): Promise<void> {
  try {
    await versionBatch(req, live, touched, steps);
  } catch (error) {
    logger.error('Could not version what a failed batch left in the store', error, { graphId: requireGraphId(req) });
  }
}

/**
 * Undo a batch's writes because they could not be versioned. Nothing is
 * announced for what the undo removed; what it could not remove stays in the
 * store, unversioned, and is announced as such.
 */
async function undoUnversioned<T>(
  req: Request,
  type: BatchStep['type'],
  written: T[],
  remove: (entity: T) => Promise<unknown>,
  idOf: (entity: T) => string
): Promise<void> {
  const left: BatchStep[] = [];
  for (const entity of [...written].reverse()) {
    try {
      await remove(entity);
    } catch (rollbackError) {
      const id = idOf(entity);
      logger.error(`Compensating rollback failed for a batch ${type}`, rollbackError, { id });
      left.push({ operation: 'create', type, id });
    }
  }
  await flushDeferredLiveStoreSaves();
  req.container.graphWriteVersioningService.announceBatch(requireGraphId(req), left.reverse(), { notVersioned: true });
}

function touchedOf(kind: 'events' | 'arcs', ids: string[]): Touched {
  const touched = new Touched();
  ids.forEach((id) => touched[kind].add(id));
  return touched;
}

/** The ids the live store still holds. */
async function stillPresent(ids: string[], find: (id: string) => Promise<unknown>): Promise<string[]> {
  const present: string[] = [];
  for (const id of ids) {
    // One it cannot read may still be there: count it, so it is not left unannounced.
    if (await find(id).catch(() => true)) present.push(id);
  }
  return present;
}

/**
 * Version and announce the events or arcs a batch created. As a single create
 * does (`POST /api/events`), a batch that cannot be versioned is undone in the
 * live store, and the error propagates.
 */
async function versionCreated(
  req: Request,
  kind: 'events' | 'arcs',
  created: string[],
  repository: Pick<EventRepository, 'findById' | 'delete'> | Pick<ArcRepository, 'findById' | 'delete'>
): Promise<void> {
  const type = kind === 'events' ? 'event' : 'arc';
  const live: LiveReaders =
    kind === 'events'
      ? { eventRepository: repository as Pick<EventRepository, 'findById'> }
      : { arcRepository: repository as Pick<ArcRepository, 'findById'> };
  try {
    await versionBatch(
      req,
      live,
      touchedOf(kind, created),
      created.map((id) => ({ operation: 'create', type, id })),
      { undoOnFailure: true }
    );
  } catch (versionError) {
    await undoUnversioned(
      req,
      type,
      created,
      (id) => repository.delete(id),
      (id) => id
    );
    throw versionError;
  }
}

/** The writes a transaction's steps made, as the live feed announces them. */
function stepsOf(
  results: Array<{ type: string; success: boolean; id?: string }>,
  liveIds: ReadonlyMap<string, string> = new Map()
): BatchStep[] {
  return results.flatMap((step) => {
    if (!step.success || !step.id) return [];
    const kind = /^(create|update|delete)_(event|arc|relationship)$/.exec(step.type);
    if (!kind) return [];
    const id = kind[2] === 'relationship' ? (liveIds.get(step.id) ?? step.id) : step.id;
    return [{ operation: kind[1] as BatchStep['operation'], type: kind[2] as BatchStep['type'], id }];
  });
}

/**
 * The arc steps of a transaction, as the hierarchy plan runs them. Their dates
 * are read as the steps will read them (a date the plan cannot read is left
 * out of the plan, and the step itself fails on it).
 */
async function arcPlanSteps(
  operations: BatchOperation[],
  calendarOf: ReturnType<typeof calendarLookup>
): Promise<Array<PlanStep | EventStep>> {
  const dated = async (
    data: Record<string, unknown>,
    kind: 'arc' | 'event' = 'arc'
  ): Promise<Record<string, unknown>> => {
    try {
      return await readStepDates(data, calendarOf, kind);
    } catch {
      const { start_time: _s, end_time: _e, timestamp: _t, ...rest } = data;
      return rest;
    }
  };
  const steps: Array<PlanStep | EventStep> = [];
  for (const op of operations) {
    const data = (op.data ?? {}) as Record<string, unknown>;
    if (op.type === 'create_arc') steps.push({ kind: 'create', data: (await dated(data)) as never });
    else if (op.type === 'update_arc') {
      const { id, ...rest } = data;
      if (typeof id === 'string') steps.push({ kind: 'update', id, data: (await dated(rest)) as never });
    } else if (op.type === 'delete_arc' && typeof data.id === 'string') steps.push({ kind: 'delete', id: data.id });
    // The events with them: each is judged against the arc the whole transaction leaves it in.
    else if (op.type === 'create_event') {
      if (!metadataProblem(data.metadata)) steps.push({ kind: 'create-event', data: await dated(data, 'event') });
    } else if (op.type === 'update_event') {
      const { id, metadata, ...rest } = data;
      if (typeof id !== 'string') continue;
      // Its metadata only when the step gives one: a new date alone keeps the arc it is in.
      const read = await dated(rest, 'event');
      const { metadata: _dated, ...fields } = read;
      const given = metadata !== undefined && metadata !== null && !metadataProblem(metadata);
      steps.push({
        kind: 'update-event',
        id,
        data: { ...fields, ...(given ? { metadata: metadata as Record<string, unknown> } : {}) },
      });
    } else if (op.type === 'delete_event' && typeof data.id === 'string')
      steps.push({ kind: 'delete-event', id: data.id });
  }
  return steps;
}

/**
 * What the arc hierarchy wrote beyond the steps the caller named (a subtree
 * that moved, children lifted by a delete, events a deleted arc let go of),
 * to read back for the version and to announce.
 */
function absorbArcMoves(touched: Touched, session: ArcHierarchySession, steps: BatchStep[]): BatchStep[] {
  session.arcIds().forEach((id) => touched.arcs.add(id));
  touched.parents = session.parents();
  session.eventIds().forEach((id) => touched.events.add(id));
  const named = new Set(steps.map((step) => `${step.type}:${step.id}`));
  const extra: BatchStep[] = [];
  for (const id of session.moved()) if (!named.has(`arc:${id}`)) extra.push({ operation: 'update', type: 'arc', id });
  for (const id of session.eventIds())
    if (!named.has(`event:${id}`)) extra.push({ operation: 'update', type: 'event', id });
  return [...steps, ...extra];
}

/**
 * The arc ids each event step that succeeded named (`metadata.arcId` or `arc_id` of its data), by
 * event id: the references the batch itself wrote, which are the only ones undoing an arc clears.
 */
function arcRefsWrittenBy(
  operations: BatchOperation[],
  steps: Array<{ index: number; type: string; id?: string; success: boolean }>
): Map<string, Set<string>> {
  const refs = new Map<string, Set<string>>();
  for (const step of steps) {
    if (!step.success || step.id === undefined || !/_event$/.test(step.type)) continue;
    const metadata = ((operations[step.index]?.data ?? {}) as { metadata?: Record<string, unknown> }).metadata;
    const named = [...arcsOf(metadata), ...(typeof metadata?.arc_id === 'string' ? [metadata.arc_id] : [])];
    if (named.length > 0) refs.set(step.id, new Set([...(refs.get(step.id) ?? []), ...named]));
  }
  return refs;
}

/** Why an arc step that was fine on its own was not applied. */
const ARC_STEPS_TOGETHER = 'not applied: another arc step in this batch failed';

export const batchRoutes = Router();

/**
 * `CausalService` bound to the graph this request resolved to.
 *
 * The container exposes `graphScopedRepositories` but not yet a scoped causal
 * service, so build one from the same cached store those repositories use.
 * Binding it keeps batch relationship reads, writes and caches inside the
 * request's graph instead of the process-wide legacy store.
 */
async function graphScopedCausalService(req: Request): Promise<CausalService> {
  const store = await req.container.graphContextStore.getStore(requireGraphId(req));
  return new CausalService({ graphStore: store, graphId: requireGraphId(req) });
}

// Batch operation types
type ValidationMode = 'strict' | 'lenient' | 'skip';
type ErrorHandlingMode = 'abort' | 'skip' | 'collect';

interface BatchEventRequest {
  /** Optional; when given it must be the graph `X-Graph-Id` scopes the request to. */
  graphId?: string;
  events: Array<Omit<IEvent, 'id' | 'created_at' | 'updated_at'>>;
  validation?: ValidationMode;
  onError?: ErrorHandlingMode;
}

interface BatchArcRequest {
  graphId?: string;
  arcs: Array<Omit<IArc, 'id' | 'created_at' | 'updated_at'>>;
  validation?: ValidationMode;
  onError?: ErrorHandlingMode;
}

interface BatchRelationshipRequest {
  graphId?: string;
  relationships: Array<{
    cause_event_id: string;
    effect_event_id: string;
    weight?: number;
    /** Required: a non-empty string. A link without it is refused with a 400. */
    evidence: string;
    confidence?: number;
    relationship_type?: 'direct' | 'indirect' | 'contributory';
  }>;
  validation?: ValidationMode;
  onError?: ErrorHandlingMode;
}

interface BatchOperation {
  type:
    | 'create_event'
    | 'create_arc'
    | 'update_event'
    | 'update_arc'
    | 'delete_event'
    | 'delete_arc'
    | 'create_relationship'
    | 'update_relationship'
    | 'delete_relationship';
  data: Record<string, unknown>;
}

interface BatchTransactionRequest {
  graphId?: string;
  operations: BatchOperation[];
  atomic?: boolean;
}

interface BatchResult {
  success: boolean;
  created: string[];
  failed: Array<{ index: number; error: string }>;
  validationWarnings?: Array<{ index: number; warning: string }>;
}

interface TransactionResult {
  success: boolean;
  results: Array<{ index: number; type: string; id?: string; success: boolean; error?: string; warning?: string }>;
  rollbackPerformed?: boolean;
  /** What an atomic rollback could not undo (it is versioned as it stands). */
  rollbackFailures?: Array<{ type: string; id: string; error: string }>;
}

const MAX_BATCH_SIZE = 1000;

/**
 * A batch handler, run with its live-store saves held back until it is done
 * (`deferLiveStoreSaves`: one save, not one per entity), and answered only
 * once they are on disk (#56). The answer it gives is held and sent after
 * the save; a save that fails turns it into an error. The timeout's 408 is not
 * the handler's answer: it goes to the client at once.
 */
function batchHandler(handler: (req: AuthenticatedRequest, res: Response) => Promise<unknown>): RequestHandler {
  return asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const send = res.json;
    const signal = currentSignal();
    let answer: { body: unknown } | undefined;
    const hold = ((body: unknown) => {
      // Out of time: this is the 408, sent as the signal fires.
      if (signal?.aborted) return send.call(res, body);
      answer = { body };
      return res;
    }) as Response['json'];
    res.json = hold;
    try {
      // The only write on its graph from its first check to its last save.
      await withGraphWrite(requireGraphId(req), () => deferLiveStoreSaves(() => handler(req, res)));
    } finally {
      // Still ours, unless the 408 went out and silenced the response.
      if (res.json === hold) res.json = send;
    }
    if (answer) res.json(answer.body);
  }) as RequestHandler;
}

/**
 * The most items one batch may carry for this request's key: its own
 * `rateLimit.batchSizeLimit`, never more than the server's `MAX_BATCH_SIZE`.
 * The key's limit was stored and documented but not applied (#75).
 */
function batchSizeLimitOf(req: AuthenticatedRequest): number {
  const keyLimit = req.apiKey?.rateLimit?.batchSizeLimit;
  return typeof keyLimit === 'number' && Number.isInteger(keyLimit) && keyLimit > 0
    ? Math.min(MAX_BATCH_SIZE, keyLimit)
    : MAX_BATCH_SIZE;
}

/**
 * Standard error response format for batch operations
 */
interface BatchErrorResponse {
  error: {
    code: string;
    message: string;
    details?: {
      failedIndex?: number;
      created?: string[];
      rolledBack?: string[];
      path?: string;
    };
    timestamp: string;
    path: string;
    requestId: string;
  };
}

/**
 * A batch error in the envelope every route answers with (#116): batch's own
 * `details` (the failing index, what was rolled back) kept inside it.
 */
function createBatchError(
  req: Request,
  code: string,
  message: string,
  details?: BatchErrorResponse['error']['details']
): BatchErrorResponse {
  return errorBody(
    { path: requestPath(req), requestId: req.requestId },
    code,
    message,
    details ? { details } : {}
  ) as BatchErrorResponse;
}

/**
 * Batch create events
 * POST /api/batch/events
 */
batchRoutes.post(
  '/events',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('write:events') as RequestHandler,
  rateLimit() as RequestHandler,
  resolveGraphContext() as RequestHandler,
  authorizeGraphAccess((req) => requireGraphId(req)) as RequestHandler,
  batchHandler(async (req: AuthenticatedRequest, res: Response) => {
    const request = req.body as BatchEventRequest;

    // Validate request
    const validationError = validateBatchRequest(request, 'events', batchSizeLimitOf(req), requireGraphId(req));
    if (validationError) {
      return res.status(400).json(createBatchError(req, 'VALIDATION_ERROR', validationError));
    }

    const validation = request.validation || 'strict';
    const onError = request.onError || 'abort';
    const { events } = request;
    const graphId = requireGraphId(req);

    const result: BatchResult = {
      success: true,
      created: [],
      failed: [],
      validationWarnings: [],
    };

    const { eventRepository, arcRepository, causalService } = await req.container.graphScopedRepositories(
      requireGraphId(req)
    );

    const calendarOf = calendarLookup(req);
    const readers = placementLookup(arcRepository, causalService, calendarOf);
    for (let i = 0; i < events.length; i++) {
      let eventData = events[i];

      try {
        // Its date read as POST /api/events reads it (in a world, its notation too).
        const dated = await readDates(eventData as Record<string, unknown>, calendarOf, 'event');
        eventData = dated.data as typeof eventData;
        // Nor can one with an id nothing could be reached by, or outside the arc it names.
        if (dated.problems.length === 0)
          dated.problems.push(...(await readers.problemsOf(eventData as Record<string, unknown>, 'event')));
        // A date that names nothing cannot be stored, even without validation.
        const warnings =
          dated.problems.length > 0 ? dated.problems : validation !== 'skip' ? validateEventData(eventData) : [];
        if (warnings.length > 0) {
          result.validationWarnings!.push(...warnings.map((w) => ({ index: i, warning: w })));
          if (validation === 'lenient') {
            continue;
          }
          throw new Error(`Validation failed: ${warnings.join(', ')}`);
        }

        // Create the event
        const createdEvent = await eventRepository.create({
          ...eventData,
          metadata: {
            ...((eventData as Record<string, unknown>).metadata as Record<string, unknown>),
            graphId,
            batchImport: true,
          },
        } as Parameters<typeof eventRepository.create>[0]);

        result.created.push(createdEvent.id);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';

        if (onError === 'abort') {
          const rolledBack = [...result.created];
          for (const createdId of [...result.created].reverse()) {
            try {
              await eventRepository.delete(createdId);
            } catch (rollbackError) {
              logger.error('Batch event rollback failed', rollbackError, { id: createdId });
            }
          }
          // Nothing, unless a rollback failed: then what it left is versioned and announced.
          const left = await stillPresent(rolledBack, (id) => eventRepository.findById(id));
          await versionAfterFailure(
            req,
            { eventRepository },
            touchedOf('events', rolledBack),
            left.map((id) => ({ operation: 'create', type: 'event', id }))
          );
          return res.status(400).json(
            createBatchError(req, 'BATCH_ABORTED', `Batch aborted at index ${i}: ${errorMessage}`, {
              failedIndex: i,
              created: [],
              rolledBack,
            })
          );
        }

        if (onError === 'skip') {
          continue;
        }

        result.failed.push({ index: i, error: errorMessage });
        result.success = false;
      }
    }

    // Set success based on failure count
    result.success = result.failed.length === 0;

    await versionCreated(req, 'events', result.created, eventRepository);
    res.status(result.success ? 201 : 207).json(result);
  })
);

/**
 * Batch create arcs
 * POST /api/batch/arcs
 */
batchRoutes.post(
  '/arcs',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('write:arcs') as RequestHandler,
  rateLimit() as RequestHandler,
  resolveGraphContext() as RequestHandler,
  authorizeGraphAccess((req) => requireGraphId(req)) as RequestHandler,
  batchHandler(async (req: AuthenticatedRequest, res: Response) => {
    const request = req.body as BatchArcRequest;

    // Validate request
    const validationError = validateBatchRequest(request, 'arcs', batchSizeLimitOf(req), requireGraphId(req));
    if (validationError) {
      return res.status(400).json(createBatchError(req, 'VALIDATION_ERROR', validationError));
    }

    const validation = request.validation || 'strict';
    const onError = request.onError || 'abort';
    const { arcs } = request;
    const graphId = requireGraphId(req);

    const result: BatchResult = {
      success: true,
      created: [],
      failed: [],
      validationWarnings: [],
    };

    const { arcRepository, eventRepository, causalService } = await req.container.graphScopedRepositories(
      requireGraphId(req)
    );

    // Every arc's parent and level is judged once, against the state the whole
    // batch ends in (a child may come before its parent), before any is made.
    const arcSession = new ArcHierarchyService(req.container.graphWriteVersioningService).open(requireGraphId(req), {
      arcRepository,
      eventRepository,
    });
    try {
      const calendar = calendarLookup(req);
      const planned: PlanStep[] = [];
      for (const data of arcs) {
        let read: Record<string, unknown> = data as unknown as Record<string, unknown>;
        try {
          read = (await readDates(read, calendar, 'arc')).data;
        } catch {
          // A date that cannot be read fails its own item below.
        }
        planned.push({ kind: 'create', data: read as never });
      }
      await arcSession.preflight(planned);
    } catch (error) {
      if (error instanceof ValidationError || error instanceof TemporalConstraintError)
        return res.status(400).json(createBatchError(req, errorCodeOf(error), error.message));
      throw error;
    }

    const calendarOf = calendarLookup(req);
    const readers = placementLookup(arcRepository, causalService, calendarOf);
    const createdAt = new Map<string, number>();
    /** The arcs that were not made and are not in `failed` yet (skipped, or left out by lenient validation), with why. */
    const notMade = new Map<number, string>();
    for (let i = 0; i < arcs.length; i++) {
      let arcData = arcs[i];

      try {
        // Its dates read as POST /api/arcs reads them (in a world, its notation too).
        const dated = await readDates(arcData as Record<string, unknown>, calendarOf, 'arc');
        arcData = dated.data as typeof arcData;
        if (dated.problems.length === 0)
          dated.problems.push(...(await readers.problemsOf(arcData as Record<string, unknown>, 'arc')));
        // A date that names nothing cannot be stored, even without validation.
        const warnings =
          dated.problems.length > 0 ? dated.problems : validation !== 'skip' ? validateArcData(arcData) : [];
        if (warnings.length > 0) {
          result.validationWarnings!.push(...warnings.map((w) => ({ index: i, warning: w })));
          if (validation === 'lenient') {
            notMade.set(i, `Validation failed: ${warnings.join(', ')}`);
            continue;
          }
          throw new Error(`Validation failed: ${warnings.join(', ')}`);
        }

        // Create the arc
        const createdArc = await arcSession.create({
          ...arcData,
          metadata: {
            ...((arcData as Record<string, unknown>).metadata as Record<string, unknown>),
            graphId,
            batchImport: true,
          },
        } as Parameters<typeof arcSession.create>[0]);

        result.created.push(createdArc.id);
        createdAt.set(createdArc.id, i);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';

        if (onError === 'abort') {
          const rolledBack = [...result.created];
          for (const createdId of [...result.created].reverse()) {
            try {
              await arcRepository.delete(createdId);
            } catch (rollbackError) {
              logger.error('Batch arc rollback failed', rollbackError, { id: createdId });
            }
          }
          // Nothing, unless a rollback failed: then what it left is versioned and announced.
          const left = await stillPresent(rolledBack, (id) => arcRepository.findById(id));
          await versionAfterFailure(
            req,
            { arcRepository },
            touchedOf('arcs', rolledBack),
            left.map((id) => ({ operation: 'create', type: 'arc', id }))
          );
          return res.status(400).json(
            createBatchError(req, 'BATCH_ABORTED', `Batch aborted at index ${i}: ${errorMessage}`, {
              failedIndex: i,
              created: [],
              rolledBack,
            })
          );
        }

        if (onError === 'skip') {
          notMade.set(i, errorMessage);
          continue;
        }

        result.failed.push({ index: i, error: errorMessage });
        result.success = false;
      }
    }

    // The arcs of a batch are judged as one end state, so they land or fail
    // together: if any was not made, none is.
    // An arc left out says why under its own index, whatever onError is.
    for (const [index, error] of notMade) result.failed.push({ index, error });
    if (result.created.length < arcs.length && result.created.length > 0) {
      await arcSession.undo();
      for (const id of result.created)
        result.failed.push({ index: createdAt.get(id) ?? -1, error: ARC_STEPS_TOGETHER });
      result.created = [];
    }
    result.success = result.failed.length === 0 && result.created.length === arcs.length;

    await versionCreated(req, 'arcs', result.created, arcRepository);
    res.status(result.success ? 201 : 207).json(result);
  })
);

/**
 * Batch create relationships
 * POST /api/batch/relationships
 */
batchRoutes.post(
  '/relationships',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('write:relationships') as RequestHandler,
  rateLimit() as RequestHandler,
  resolveGraphContext() as RequestHandler,
  authorizeGraphAccess((req) => requireGraphId(req)) as RequestHandler,
  batchHandler(async (req: AuthenticatedRequest, res: Response) => {
    const request = req.body as BatchRelationshipRequest;

    // Validate request
    const validationError = validateBatchRequest(request, 'relationships', batchSizeLimitOf(req), requireGraphId(req));
    if (validationError) {
      return res.status(400).json(createBatchError(req, 'VALIDATION_ERROR', validationError));
    }

    // Evidence is required of every link and cannot be waived by `validation`
    // or `onError`: the whole batch is refused, with nothing written.
    const evidenceProblems = linksWithoutEvidence(request.relationships);
    if (evidenceProblems.length > 0) {
      return res
        .status(400)
        .json(
          createBatchError(
            req,
            'VALIDATION_ERROR',
            `${LINK_EVIDENCE_REQUIRED} (relationships at index ${evidenceProblems.join(', ')})`,
            { failedIndex: evidenceProblems[0] }
          )
        );
    }
    // Evidence over its length limit, likewise refused whole (#86).
    const overLimit = linksOverTextLimits(request.relationships, (rel) => rel);
    if (overLimit.length > 0) {
      return res
        .status(400)
        .json(
          createBatchError(
            req,
            'VALIDATION_ERROR',
            overLimit.map(({ index, problem }) => `relationships[${index}]: ${problem}`).join('; '),
            { failedIndex: overLimit[0].index }
          )
        );
    }

    const validation = request.validation || 'strict';
    const onError = request.onError || 'abort';
    const { relationships } = request;

    // The links made, by their events and by the id the graph gave them (for
    // the announcement and the rollback; result.created keeps cause_effect keys,
    // which cannot be split again: event ids contain underscores).
    const made: StoredCausalRelationship[] = [];
    const result: BatchResult = {
      success: true,
      created: [],
      failed: [],
      validationWarnings: [],
    };

    const causalService = await graphScopedCausalService(req);
    const { eventRepository } = await req.container.graphScopedRepositories(requireGraphId(req));

    for (let i = 0; i < relationships.length; i++) {
      const relData = relationships[i];

      try {
        // Validate if not skipping
        if (validation !== 'skip') {
          const warnings = validateRelationshipData(relData);
          if (warnings.length > 0) {
            result.validationWarnings!.push(...warnings.map((w) => ({ index: i, warning: w })));

            if (validation === 'strict') {
              throw new Error(`Validation failed: ${warnings.join(', ')}`);
            }
            if (validation === 'lenient') {
              continue;
            }
          }
        }

        // Get cause and effect events
        const causeEvent = await eventRepository.findById(relData.cause_event_id);
        const effectEvent = await eventRepository.findById(relData.effect_event_id);

        if (!causeEvent) {
          throw new Error(`Cause event not found: ${relData.cause_event_id}`);
        }
        if (!effectEvent) {
          throw new Error(`Effect event not found: ${relData.effect_event_id}`);
        }

        // Create the relationship using createCausalLink
        const stored = await causalService.createCausalLink(causeEvent, effectEvent, {
          weight: relData.weight ?? 0.5,
          evidence: relData.evidence,
          confidence: relData.confidence ?? 0.5,
          relationship_type: relData.relationship_type || 'direct',
        });

        // Generate relationship ID
        const relId = `${relData.cause_event_id}_${relData.effect_event_id}`;
        result.created.push(relId);
        // What the graph calls the link, which the response's cause_effect key is not:
        // a watcher matches its highlights on this id.
        made.push(stored);
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';

        if (onError === 'abort') {
          const rolledBack = [...result.created];
          const left: typeof made = [];
          for (const link of [...made].reverse()) {
            try {
              // This link, by its id: another may join the same two events.
              await causalService.deleteCausalLinkById(link);
            } catch (rollbackError) {
              logger.error('Batch relationship rollback failed', rollbackError, { id: link.id });
              left.push(link);
            }
          }
          // Nothing, unless a rollback failed: then what it left is versioned and announced.
          const touched = new Touched();
          made.forEach((link) => touched.link(link));
          await versionAfterFailure(
            req,
            { causalService },
            touched,
            left.map((link) => ({ operation: 'create', type: 'relationship', id: link.id }))
          );
          return res.status(400).json(
            createBatchError(req, 'BATCH_ABORTED', `Batch aborted at index ${i}: ${errorMessage}`, {
              failedIndex: i,
              created: [],
              rolledBack,
            })
          );
        }

        if (onError === 'skip') {
          continue;
        }

        result.failed.push({ index: i, error: errorMessage });
        result.success = false;
      }
    }

    result.success = result.failed.length === 0;

    const touched = new Touched();
    made.forEach((link) => touched.link(link));
    try {
      await versionBatch(
        req,
        { causalService },
        touched,
        made.map((link) => ({ operation: 'create', type: 'relationship', id: link.id })),
        { undoOnFailure: true }
      );
    } catch (versionError) {
      // As a single write does: a batch that cannot be versioned is undone,
      // link by link. Not through a map keyed by id: in Neo4j two links
      // between the same events share the id "cause->effect", and a map kept
      // only the second, so the undo deleted it twice and left the first.
      await undoUnversioned(
        req,
        'relationship',
        made,
        (link) => causalService.deleteCausalLinkById(link),
        (link) => link.id
      );
      throw versionError;
    }
    res.status(result.success ? 201 : 207).json(result);
  })
);

/**
 * Determine required permissions based on operation types in transaction
 */
function getRequiredPermissions(operations: BatchOperation[]): Set<string> {
  const permissions = new Set<string>();

  for (const op of operations) {
    switch (op.type) {
      case 'create_event':
      case 'update_event':
      case 'delete_event':
        permissions.add('write:events');
        break;
      case 'create_arc':
      case 'update_arc':
      case 'delete_arc':
        permissions.add('write:arcs');
        break;
      case 'create_relationship':
      case 'update_relationship':
      case 'delete_relationship':
        permissions.add('write:relationships');
        break;
    }
  }

  return permissions;
}

/**
 * Batch transaction (atomic operations)
 * POST /api/batch/transaction
 *
 * Permissions are checked dynamically based on operation types
 */
batchRoutes.post(
  '/transaction',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  rateLimit() as RequestHandler,
  resolveGraphContext() as RequestHandler,
  authorizeGraphAccess((req) => requireGraphId(req)) as RequestHandler,
  batchHandler(async (req: AuthenticatedRequest, res: Response) => {
    const request = req.body as BatchTransactionRequest;
    const { eventRepository, arcRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
    const causalService = await graphScopedCausalService(req);

    // Dynamic permission check based on operation types
    if (!Array.isArray(request?.operations)) {
      return res.status(400).json(createBatchError(req, 'VALIDATION_ERROR', 'operations array is required'));
    }
    const malformed = request.operations.findIndex((op) => !isObject(op) || !isObject(op.data));
    if (malformed >= 0) {
      return res
        .status(400)
        .json(
          createBatchError(
            req,
            'VALIDATION_ERROR',
            `operations[${malformed}] must be an object with a type and its data (an object)`,
            { failedIndex: malformed }
          )
        );
    }
    const requiredPermissions = getRequiredPermissions(request.operations);

    if (requiredPermissions.size > 0 && req.apiKey) {
      const missingPermissions = Array.from(requiredPermissions).filter(
        (p) => !req.apiKey!.hasPermission(p as Permission)
      );

      if (missingPermissions.length > 0) {
        return res
          .status(403)
          .json(
            createBatchError(
              req,
              'PERMISSION_DENIED',
              `Missing required permissions: ${missingPermissions.join(', ')}`,
              { path: req.path }
            )
          );
      }
    }

    // Validate request
    const graphMismatch = bodyGraphMismatch(request.graphId, requireGraphId(req));
    if (graphMismatch) {
      return res.status(400).json(createBatchError(req, 'VALIDATION_ERROR', graphMismatch));
    }

    const maxOperations = batchSizeLimitOf(req);
    if (request.operations.length > maxOperations) {
      return res
        .status(400)
        .json(createBatchError(req, 'VALIDATION_ERROR', `Maximum ${maxOperations} operations per transaction`));
    }

    // Every link a transaction creates needs evidence: refuse the lot before
    // the first step runs, so nothing is written and nothing needs undoing.
    const evidenceProblems = createLinksWithoutEvidence(request.operations);
    if (evidenceProblems.length > 0) {
      return res
        .status(400)
        .json(
          createBatchError(
            req,
            'VALIDATION_ERROR',
            `${LINK_EVIDENCE_REQUIRED} (create_relationship at operation index ${evidenceProblems.join(', ')})`,
            { failedIndex: evidenceProblems[0] }
          )
        );
    }
    const overLimit = linksOverTextLimits(request.operations, (op) =>
      typeof op === 'object' && op !== null && (op as { type?: unknown }).type === 'create_relationship'
        ? (op as { data?: unknown }).data
        : undefined
    );
    if (overLimit.length > 0) {
      return res
        .status(400)
        .json(
          createBatchError(
            req,
            'VALIDATION_ERROR',
            overLimit.map(({ index, problem }) => `operations[${index}]: ${problem}`).join('; '),
            { failedIndex: overLimit[0].index }
          )
        );
    }

    const atomic = request.atomic !== false; // Default to atomic
    const { operations } = request;

    const result: TransactionResult = {
      success: true,
      results: [],
      rollbackPerformed: false,
    };

    const createdIds: Array<
      { type: 'event' | 'arc'; id: string } | { type: 'relationship'; id: string; stored: StoredCausalRelationship }
    > = [];
    // A link is announced under the id the graph gave it, not the cause_effect key the response uses.
    const liveIds = new Map<string, string>();
    // What a step wrote, read back for the version once the transaction is
    // done. Only a step that succeeded: one that failed wrote nothing, and
    // re-versioning it would write the live model over the head.
    const touched = new Touched();

    const calendarOf = calendarLookup(req);

    // The arc hierarchy is judged once, against the state the whole
    // transaction ends in, and before anything is written: an end state with
    // an impossible parent, or a level that does not fit its parent, refuses
    // the whole transaction, atomic or not.
    const arcSession = new ArcHierarchyService(req.container.graphWriteVersioningService).open(requireGraphId(req), {
      arcRepository,
      eventRepository,
    });
    try {
      await arcSession.preflight(await arcPlanSteps(operations, calendarOf));
    } catch (error) {
      if (error instanceof ValidationError || error instanceof TemporalConstraintError)
        return res.status(400).json(createBatchError(req, errorCodeOf(error), error.message));
      throw error;
    }
    // Every event a step updates, as it was; its date and arc are given back if they end up apart.
    const updatedEvents = new Map<string, Event>();
    const createdEvents = (): string[] => createdIds.flatMap(({ type, id }) => (type === 'event' ? [id] : []));

    for (let i = 0; i < operations.length; i++) {
      const op = operations[i];
      let opResult: { success: boolean; id?: string; error?: string } = { success: false };

      try {
        switch (op.type) {
          case 'create_event': {
            await assertNewEntity(op.data, causalService);
            const event = await eventRepository.create(
              (await readStepDates(op.data as Record<string, unknown>, calendarOf, 'event')) as unknown as Parameters<
                typeof eventRepository.create
              >[0]
            );
            opResult = { success: true, id: event.id };
            createdIds.push({ type: 'event', id: event.id });
            touched.events.add(event.id);
            break;
          }

          case 'create_arc': {
            await assertNewEntity(op.data, causalService);
            const arc = await arcSession.create(
              (await readStepDates(op.data as Record<string, unknown>, calendarOf, 'arc')) as unknown as Parameters<
                typeof arcSession.create
              >[0]
            );
            opResult = { success: true, id: arc.id };
            createdIds.push({ type: 'arc', id: arc.id });
            touched.arcs.add(arc.id);
            break;
          }

          case 'update_event': {
            const { id: eventId, ...eventUpdates } = op.data as { id: string } & Record<string, unknown>;
            // A new date keeps the event's other metadata, replacing only its date's precision (as PUT does).
            const stored = await eventRepository.findById(eventId);
            const current = eventUpdates.timestamp !== undefined ? stored : null;
            const badMetadata = metadataProblem(eventUpdates.metadata, stored?.metadata);
            if (badMetadata) throw new ValidationError(badMetadata, 'metadata');
            const dated = await readStepDates(
              eventUpdates,
              calendarOf,
              'event',
              current ? { metadata: current.metadata } : { metadata: {} }
            );
            // A new date is judged as PUT judges it, against the graph as this
            // step finds it (#59), atomic or not: the rollback does not undo an
            // update, so no step may leave a link out of order. A cause and its
            // effect that both move later go effect first. (Link creation
            // checks its own step.)
            if (current && typeof dated.timestamp === 'string') {
              await causalService.assertRetimingKeepsCausalOrder(current, toInstant(dated.timestamp));
            }
            const updatedEvent = await eventRepository.update(eventId, dated);
            if (updatedEvent) touched.events.add(eventId);
            if (stored && !updatedEvents.has(eventId) && !createdEvents().includes(eventId))
              updatedEvents.set(eventId, stored);
            opResult = { success: !!updatedEvent, id: eventId };
            break;
          }

          case 'update_arc': {
            const { id: arcId, ...arcUpdates } = op.data as { id: string } & Record<string, unknown>;
            const updatedArc = await arcSession.update(
              arcId,
              (await readStepDates(arcUpdates, calendarOf, 'arc')) as Parameters<typeof arcSession.update>[1]
            );
            if (updatedArc) touched.arcs.add(arcId);
            opResult = { success: !!updatedArc, id: arcId };
            break;
          }

          case 'delete_event': {
            const deleteEventId = (op.data as { id: string }).id;
            const deletedEvent = await eventRepository.delete(deleteEventId);
            if (deletedEvent) {
              touched.events.add(deleteEventId);
              // Its links went with it (DETACH DELETE).
              touched.deletesLinks = true;
            }
            opResult = { success: deletedEvent, id: deleteEventId };
            break;
          }

          case 'delete_arc': {
            const deleteArcId = (op.data as { id: string }).id;
            // Its children move up to its parent; its events stay, unassigned.
            const deletedArc = await arcSession.delete(deleteArcId);
            if (deletedArc) touched.arcs.add(deleteArcId);
            opResult = { success: deletedArc, id: deleteArcId };
            break;
          }

          case 'create_relationship': {
            const relData = op.data as {
              cause_event_id: string;
              effect_event_id: string;
              weight?: number;
              evidence: string;
              confidence?: number;
              relationship_type?: 'direct' | 'indirect' | 'contributory';
            };
            const causeEvent = await eventRepository.findById(relData.cause_event_id);
            const effectEvent = await eventRepository.findById(relData.effect_event_id);
            if (!causeEvent) throw new Error(`Cause event not found: ${relData.cause_event_id}`);
            if (!effectEvent) throw new Error(`Effect event not found: ${relData.effect_event_id}`);
            const stored = await causalService.createCausalLink(causeEvent, effectEvent, {
              weight: relData.weight ?? 0.5,
              evidence: relData.evidence,
              confidence: relData.confidence ?? 0.5,
              relationship_type: relData.relationship_type || 'direct',
            });
            const relId = `${relData.cause_event_id}_${relData.effect_event_id}`;
            opResult = { success: true, id: relId };
            const pair = { cause_event_id: relData.cause_event_id, effect_event_id: relData.effect_event_id };
            createdIds.push({ type: 'relationship', id: relId, stored });
            touched.link(pair);
            liveIds.set(relId, stored.id);
            break;
          }

          case 'update_relationship': {
            // Permission accounting above recognises this operation, but the
            // transaction executor has no implementation for it yet.
            throw new Error(`Operation type not supported in transactions: ${op.type}`);
          }

          case 'delete_relationship': {
            const deleteRelData = op.data as { cause_event_id: string; effect_event_id: string };
            const deletedId = await causalService.deleteCausalLink(
              deleteRelData.cause_event_id,
              deleteRelData.effect_event_id
            );
            touched.link(deleteRelData);
            touched.deletesLinks = true;
            const relId = `${deleteRelData.cause_event_id}_${deleteRelData.effect_event_id}`;
            opResult = { success: true, id: relId };
            liveIds.set(relId, deletedId);
            break;
          }

          default:
            throw new Error(`Unknown operation type: ${op.type}`);
        }

        // A step that did not apply (an id that is not there) is a failed step, so an
        // atomic transaction rolls back and the arc steps fail together.
        if (!opResult.success)
          throw new Error(opResult.error ?? `Not found: ${op.type}${opResult.id ? ` ${opResult.id}` : ''}`);
        result.results.push({ index: i, type: op.type, ...opResult });
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        result.results.push({ index: i, type: op.type, success: false, error: errorMessage });
        result.success = false;

        if (atomic) {
          // Rollback all created entities
          const rolledBack = new Set<string>();
          const failures: Array<{ type: string; id: string; error: string }> = [];
          const failed = (type: string, id: string, rollbackError: unknown): void => {
            logger.error('Rollback failed', rollbackError, { type, id });
            failures.push({
              type,
              id,
              error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
            });
          };
          const removeCreated = async (created: (typeof createdIds)[number]): Promise<void> => {
            try {
              switch (created.type) {
                case 'event':
                  await eventRepository.delete(created.id);
                  break;
                case 'arc':
                  await arcRepository.delete(created.id);
                  break;
                case 'relationship':
                  // This link, by its id: by its events would take another
                  // link between the same two (the user's own, older one).
                  await causalService.deleteCausalLinkById(created.stored);
                  break;
              }
              rolledBack.add(created.id);
            } catch (rollbackError) {
              failed(created.type, created.id, rollbackError);
            }
          };
          // The links and events the transaction created go first: an arc it
          // deleted comes back with its id, which an event it created may hold.
          const createdNewestFirst = [...createdIds].reverse();
          for (const created of createdNewestFirst) {
            if (created.type !== 'arc') await removeCreated(created);
          }
          // The arcs go back as they were, whatever the transaction did to them
          // (created, moved, lifted, deleted), so nothing of them lands.
          const arcIds = arcSession.arcIds();
          arcIds.forEach((id) => touched.arcs.add(id));
          let arcsRestored = false;
          try {
            const made = arcSession.createdArcIds();
            const arcFailures = await arcSession.undo();
            arcFailures.forEach(({ id, error }) => failures.push({ type: 'arc', id, error }));
            arcsRestored = arcFailures.length === 0;
            // An event a step of this transaction put in an arc that is now gone no longer names it.
            await arcSession.clearReferences(made, arcRefsWrittenBy(operations, result.results));
            arcSession.clearedEventIds().forEach((id) => touched.events.add(id));
          } catch (rollbackError) {
            failed('arc', '*', rollbackError);
          }
          if (arcsRestored) {
            for (const step of result.results)
              if (/_arc$/.test(step.type) && step.id !== undefined) rolledBack.add(step.id);
            arcIds.forEach((id) => rolledBack.add(id));
          } else {
            for (const created of createdNewestFirst) {
              if (created.type === 'arc') await removeCreated(created);
            }
          }

          // Whether everything the transaction created was undone: what was
          // not is listed, versioned as it stands, and announced.
          result.rollbackPerformed = failures.length === 0;
          if (failures.length > 0) result.rollbackFailures = failures;

          // The updates stay, but an event moved along with an arc that is back
          // where it was would now lie outside it: the events the transaction
          // re-dated go back to their dates and arcs together.
          const displaced = arcsRestored ? await arcSession.displacedEvents(updatedEvents, []) : [];
          if (displaced.length > 0) {
            for (const [id, before] of updatedEvents) {
              try {
                await restorePlace(eventRepository, before);
                touched.events.add(id);
                for (const step of result.results)
                  if (step.success && step.id === id && step.type === 'update_event')
                    step.warning =
                      'its arc was not applied (the transaction failed), so its date and arc are as they were';
              } catch (rollbackError) {
                failed('event', id, rollbackError);
              }
            }
            result.rollbackPerformed = failures.length === 0;
            if (failures.length > 0) result.rollbackFailures = failures;
          }

          // A step that stays (an update_event) and put an event in an arc that is gone says so; an
          // event the rollback has just deleted (made earlier in this transaction) is not one that stays.
          const cleared = new Set(arcSession.clearedEventIds());
          for (const step of result.results) {
            if (
              step.success &&
              step.id !== undefined &&
              step.type === 'update_event' &&
              cleared.has(step.id) &&
              !rolledBack.has(step.id)
            ) {
              step.warning = 'its arc was not applied (the transaction failed), so the event is in no arc';
            }
          }

          // The rollback undoes only what the transaction created. The updates
          // and deletes that ran before the failing step stay in the store, and
          // so does anything whose rollback failed: version them, and tell
          // whoever has the graph open. What was created and removed again nets
          // to nothing.
          await versionAfterFailure(
            req,
            { eventRepository, arcRepository, causalService },
            touched,
            absorbArcMoves(
              touched,
              arcSession,
              stepsOf(
                result.results.filter((step) => !(step.id !== undefined && rolledBack.has(step.id))),
                liveIds
              )
            )
          );

          return res.status(400).json({
            ...createBatchError(req, 'TRANSACTION_FAILED', `Transaction failed at operation ${i}: ${errorMessage}`, {
              failedIndex: i,
            }),
            result,
          });
        }
      }
    }

    // The arc steps are one end state: they land or fail together, atomic or
    // not. If any failed, every arc write is put back and every arc step that
    // had succeeded is reported as not applied (the other steps keep their own
    // results). Otherwise the arcs the steps moved with the ones they named are
    // written now, as the end state has them.
    try {
      const arcStep = (step: { type: string }): boolean => /_arc$/.test(step.type);
      if (result.results.some((step) => arcStep(step) && !step.success)) {
        absorbArcMoves(touched, arcSession, []);
        const made = arcSession.createdArcIds();
        await arcSession.undo();
        // An event a step put in an arc that was not made no longer names it.
        await arcSession.clearReferences(made, arcRefsWrittenBy(operations, result.results));
        const cleared = new Set(arcSession.clearedEventIds());
        cleared.forEach((id) => touched.events.add(id));
        for (const step of result.results) {
          if (step.success && step.id !== undefined && /_event$/.test(step.type) && cleared.has(step.id)) {
            step.warning = 'its arc was not applied (another arc step in this batch failed), so the event is in no arc';
          }
        }
        for (const step of result.results) {
          if (arcStep(step) && step.success) {
            step.success = false;
            step.error = ARC_STEPS_TOGETHER;
          }
        }
        result.success = false;
      } else {
        await arcSession.finish();
        // An event step failed, and the arc it was to follow moved without it: the arcs go back.
        if (
          result.results.some((step) => !step.success) &&
          (await arcSession.displacedEvents(updatedEvents, createdEvents())).length > 0
        ) {
          absorbArcMoves(touched, arcSession, []);
          await arcSession.undo();
          for (const step of result.results) {
            if (arcStep(step) && step.success) {
              step.success = false;
              step.error = 'not applied: a step for an event in it failed, which would leave the event outside the arc';
            }
          }
          result.success = false;
        }
      }
      // An event that moved with an arc which was then put back lies outside it: it leaves the arc.
      for (const { event, arcId } of await placementLeft(arcSession, updatedEvents, createdEvents(), result)) {
        const stored = await eventRepository.findById(event.id);
        if (!stored) continue;
        await eventRepository.update(event.id, {
          metadata: withoutArcs(stored.metadata, (id) => id === arcId) ?? {},
        });
        touched.events.add(event.id);
        for (const step of result.results)
          if (step.success && step.id === event.id && /_event$/.test(step.type))
            step.warning = 'its arc was not applied (another step in this batch failed), so the event is in no arc';
      }
    } catch (error) {
      await arcSession
        .undo()
        .catch((rollbackError) => logger.error('Rollback of the arc hierarchy failed', rollbackError));
      throw error;
    }

    // A transaction whose version cannot be committed is not undone (its
    // updates and deletes have no before-image here): the error propagates and
    // the feed says the change is not versioned, as for a single update.
    await versionBatch(
      req,
      { eventRepository, arcRepository, causalService },
      touched,
      absorbArcMoves(touched, arcSession, stepsOf(result.results, liveIds))
    );
    res.status(result.success ? 200 : 207).json(result);
  })
);

/** The events a transaction with a failed step left outside the arc they name (none when every step landed). */
async function placementLeft(
  session: ArcHierarchySession,
  before: ReadonlyMap<string, Event>,
  created: string[],
  result: TransactionResult
): Promise<PlacementProblem[]> {
  if (result.results.every((step) => step.success)) return [];
  return session.displacedEvents(before, created);
}

/** Give an event back the date and the arc it had, and what its metadata says of them; the rest stays as it is. */
async function restorePlace(eventRepository: EventRepository, before: Event): Promise<void> {
  const current = await eventRepository.findById(before.id);
  if (!current) return;
  const metadata: Record<string, unknown> = { ...(current.metadata ?? {}) };
  for (const key of ['arcId', 'arc_id', 'arc_ids', 'datePrecision', 'dateCalendar']) {
    if (before.metadata?.[key] === undefined) delete metadata[key];
    else metadata[key] = before.metadata[key];
  }
  await eventRepository.update(before.id, { timestamp: before.timestamp, metadata });
}

/** A transaction step's new event or arc: refused for an id or metadata it cannot be stored with. */
async function assertNewEntity(
  data: { id?: unknown; metadata?: unknown },
  links: Pick<CausalService, 'getAllRelationships'>
): Promise<void> {
  assertEntityFields(data, { isNew: true });
  await assertIdNotALinks(data.id, links);
}

// Validation helpers

/**
 * A batch is scoped by `X-Graph-Id` (or the active graph), like every other
 * route; a `graphId` in the body is optional, and when it is given it must name
 * that same graph (#86). It used to be required, never compared, and stamped on
 * every entity, so a body naming another graph wrote into the header's graph
 * with the other graph's id in its metadata.
 */
function bodyGraphMismatch(bodyGraphId: unknown, resolvedGraphId: string): string | null {
  if (bodyGraphId === undefined || bodyGraphId === null || bodyGraphId === resolvedGraphId) return null;
  return `graphId in the body (${JSON.stringify(bodyGraphId)}) does not match the graph the request is scoped to ("${resolvedGraphId}"); send X-Graph-Id, and leave graphId out or make it the same`;
}

function validateBatchRequest(
  request: BatchEventRequest | BatchArcRequest | BatchRelationshipRequest,
  type: 'events' | 'arcs' | 'relationships',
  maxItems: number,
  resolvedGraphId: string
): string | null {
  const graphMismatch = bodyGraphMismatch(request.graphId, resolvedGraphId);
  if (graphMismatch) {
    return graphMismatch;
  }

  const items = (request as unknown as Record<string, unknown[]>)[type];
  if (!items || !Array.isArray(items)) {
    return `${type} array is required`;
  }

  if (items.length === 0) {
    return `${type} array cannot be empty`;
  }

  if (items.length > maxItems) {
    return `Maximum ${maxItems} ${type} per batch`;
  }

  const notObject = items.findIndex((item) => !isObject(item));
  if (notObject >= 0) return `${type}[${notObject}] must be an object`;

  return null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * What a new event or arc of a batch cannot be stored with, whatever
 * `validation` says (`entityRules.ts`): an id nothing could reach it by or
 * that a link holds, metadata that is not an object, an arc the event does
 * not lie in. The arcs and the link ids are read once for the batch.
 */
function placementLookup(
  arcRepository: Pick<ArcRepository, 'findById'>,
  causalService: Pick<CausalService, 'getAllRelationships'>,
  calendarOf: () => Promise<WorldCalendarSet | undefined>
) {
  const arcs = new Map<string, ReturnType<ArcRepository['findById']>>();
  const arcOnce = {
    findById: (id: string) => {
      const known = arcs.get(id) ?? arcRepository.findById(id);
      arcs.set(id, known);
      return known;
    },
  };
  let links: ReturnType<CausalService['getAllRelationships']> | undefined;
  const linksOnce = { getAllRelationships: () => (links ??= causalService.getAllRelationships()) };
  const problemsOf = async (data: Record<string, unknown>, kind: 'event' | 'arc'): Promise<string[]> => {
    const problems = [suppliedIdProblem(data.id), metadataProblem(data.metadata)].filter(
      (problem): problem is string => problem !== undefined
    );
    if (problems.length > 0) return problems;
    try {
      await assertIdNotALinks(data.id, linksOnce);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      return [error.message];
    }
    if (kind === 'arc') return [];
    const found = await readPlacementProblems({ arcRepository: arcOnce }, placedEvent(data));
    if (found.length === 0) return [];
    const when = momentText(await calendarOf().catch(() => undefined));
    return found.map((problem) => placementMessage(problem, when));
  };
  return { problemsOf };
}

/** The graph's world calendars, looked up at most once per request (only a date that is not ISO 8601 needs them). */
function calendarLookup(req: Request): () => Promise<WorldCalendarSet | undefined> {
  let cached: Promise<WorldCalendarSet | undefined> | undefined;
  return () =>
    (cached ??= req.container.graphRepository.findById(requireGraphId(req)).then((graph) => graph?.calendar));
}

/**
 * An event's or an arc's dates read as the event and arc routes read them
 * (worldDates.ts): ISO 8601, and in a world graph its notation or fields,
 * stored as ISO with a month's or year's precision (and calendar) recorded.
 * With `existing` (an update), the event's other metadata is kept and only
 * its date's precision replaced. A date that names nothing is a problem, left
 * as given: the caller fails or skips the item.
 */
async function readDates(
  data: Record<string, unknown>,
  calendarOf: () => Promise<WorldCalendarSet | undefined>,
  kind: 'event' | 'arc',
  existing?: { metadata?: Record<string, unknown> }
): Promise<{ data: Record<string, unknown>; problems: string[] }> {
  const out: Record<string, unknown> = { ...data };
  const problems: string[] = [];
  const read = async (field: string, edge: 'start' | 'end') => {
    try {
      const time = await readRequestTime(out[field], field, calendarOf, edge);
      if (Number.isNaN(time.date.getTime())) {
        problems.push(`${field} is invalid`);
        return undefined;
      }
      out[field] = time.date.toISOString();
      return time;
    } catch (error) {
      problems.push(error instanceof Error ? error.message : `${field} is invalid`);
      return undefined;
    }
  };
  if (kind === 'event' && out.timestamp !== undefined && out.timestamp !== null) {
    const time = await read('timestamp', 'start');
    if (time) {
      const dated = { precision: time.precision ?? ('day' as const), calendar: time.calendar };
      const given =
        typeof out.metadata === 'object' && out.metadata !== null
          ? (out.metadata as Record<string, unknown>)
          : undefined;
      if (existing) out.metadata = newDateMetadata(given, existing.metadata, dated);
      else {
        const created = newDateMetadata(given, undefined, dated);
        if (given !== undefined || Object.keys(created).length > 0) out.metadata = created;
      }
    }
  }
  if (kind === 'arc') {
    for (const [field, edge] of [
      ['start_time', 'start'],
      ['end_time', 'end'],
    ] as const) {
      if (out[field] !== undefined && out[field] !== null) await read(field, edge);
    }
  }
  // The text limits every write door applies (#86); like a date, never skipped.
  problems.push(
    ...overTextLimits(out, kind === 'event' ? ['description', 'actor', 'target'] : ['name', 'description'])
  );
  return { data: out, problems };
}

/** A transaction step's dates, read; a date that names nothing fails the step. */
async function readStepDates(...args: Parameters<typeof readDates>): Promise<Record<string, unknown>> {
  const { data, problems } = await readDates(...args);
  if (problems.length > 0) throw new ValidationError(problems.join('; '));
  return data;
}

function validateEventData(data: Partial<IEvent>): string[] {
  const warnings: string[] = [];

  if (!data.description || typeof data.description !== 'string') {
    warnings.push('description is required');
  }

  if (!data.timestamp) {
    warnings.push('timestamp is required');
  } else if (toAxisTime(data.timestamp) === null) {
    warnings.push('timestamp is invalid');
  }

  return warnings;
}

function validateArcData(data: Partial<IArc>): string[] {
  const warnings: string[] = [];

  if (!data.name || typeof data.name !== 'string') {
    warnings.push('name is required');
  }

  if (!data.start_time) {
    warnings.push('start_time is required');
  }

  if (!data.end_time) {
    warnings.push('end_time is required');
  }

  if (data.start_time && data.end_time) {
    // Exactly, on the axis (docs/specs/deep-time.md, Req 3): `>=` on two Dates
    // compares the nearest doubles, which past about 285,000 years can be one
    // number for two moments.
    const start = toAxisTime(data.start_time);
    const end = toAxisTime(data.end_time);
    if (start !== null && end !== null && compareAxisTime(start, end) >= 0) {
      warnings.push('start_time must be before end_time');
    }
  }

  return warnings;
}

/** The indices of the relationships in a batch that carry no usable evidence. */
function linksWithoutEvidence(relationships: unknown): number[] {
  if (!Array.isArray(relationships)) return [];
  const missing: number[] = [];
  relationships.forEach((rel: unknown, index: number) => {
    const evidence = typeof rel === 'object' && rel !== null ? (rel as { evidence?: unknown }).evidence : undefined;
    if (!hasLinkEvidence(evidence)) missing.push(index);
  });
  return missing;
}

/**
 * The links whose evidence is over its length limit (#86), by index: `pick`
 * says which item is a link and gives its fields.
 */
function linksOverTextLimits(
  items: unknown,
  pick: (item: unknown) => unknown
): Array<{ index: number; problem: string }> {
  if (!Array.isArray(items)) return [];
  const over: Array<{ index: number; problem: string }> = [];
  items.forEach((item: unknown, index: number) => {
    const link = pick(item);
    if (typeof link !== 'object' || link === null) return;
    for (const problem of overTextLimits(link as Record<string, unknown>, ['evidence'])) over.push({ index, problem });
  });
  return over;
}

/** The indices of the `create_relationship` operations of a transaction that carry no usable evidence. */
function createLinksWithoutEvidence(operations: unknown): number[] {
  if (!Array.isArray(operations)) return [];
  const missing: number[] = [];
  operations.forEach((op: unknown, index: number) => {
    if (typeof op !== 'object' || op === null || (op as { type?: unknown }).type !== 'create_relationship') return;
    const data = (op as { data?: unknown }).data;
    const evidence = typeof data === 'object' && data !== null ? (data as { evidence?: unknown }).evidence : undefined;
    if (!hasLinkEvidence(evidence)) missing.push(index);
  });
  return missing;
}

function validateRelationshipData(data: { cause_event_id: string; effect_event_id: string }): string[] {
  const warnings: string[] = [];

  if (!data.cause_event_id) {
    warnings.push('cause_event_id is required');
  }

  if (!data.effect_event_id) {
    warnings.push('effect_event_id is required');
  }

  if (data.cause_event_id === data.effect_event_id) {
    warnings.push('cause_event_id and effect_event_id cannot be the same');
  }

  return warnings;
}
