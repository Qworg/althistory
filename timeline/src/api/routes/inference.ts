import { Router, Request, Response, NextFunction } from 'express';
import {
  AppError,
  ValidationError,
  NotFoundError,
  NotImplementedError,
  ErrorHandler,
  errorCodeOf,
} from '@/utils/errors';
import { createLogger } from '@/utils/logger';
import { compareInstants } from '@althistory/calendar';

const logger = createLogger('InferenceRoutes');
import { TimeRange } from '@/models/Event';
import { PressureType } from '@/models/InferredPressure';
import { requireGraphId, resolveGraphContext } from '@/api/middleware';
import { entityPermission, mountEntityAccessGuard, mountEntityGraphAccess } from '@/api/entityAuth';
import { graphWrite } from '@/api/entityWrites';
import {
  isPressureType,
  keepPressure,
  PRESSURE_TYPES,
  type PressureRecord,
  readPressures,
  removePressure,
  restoreRemovedPressure,
} from '@/services/keptPressures';
import type { Event } from '@/models/Event';
import type { InferredPressure } from '@/models/InferredPressure';
import { isSimulationDomain, SimulationRequest, SimulationResult, SimulationStep } from '@/services/SimulationService';
import type { StoredCausalRelationship } from '@/services/CausalService';
import { SUGGESTION_PAIR_BUDGET } from '@/services/InferenceService';
import { readTimeBounds, requestBound, requestCalendar } from '../worldDates';

export const inferenceRoutes = Router();

// Authentication first (it mounts nothing in local execution; see
// `api/entityAuth.ts`), then the graph scope. Keeping the guard ahead of the
// lookup means a keyless caller is refused with 401 rather than learning from a
// 404 whether a graph exists.
mountEntityAccessGuard(inferenceRoutes);

// Scope every route in this group to exactly one graph. `resolveGraphContext`
// resolves X-Graph-Id (falling back to the active graph) and attaches the graph
// id; the handlers below read it through the checked `requireGraphId` accessor
// so a routing change that drops the mount fails loudly instead of reading an
// unscoped value.
inferenceRoutes.use(resolveGraphContext());
// The per-key graph restriction, which these groups did not apply: a key
// issued for one graph could name any graph in `X-Graph-Id`.
mountEntityGraphAccess(inferenceRoutes);

/**
 * A time range a body gives: `{ startTime, endTime }` (the inference routes'
 * names) or `{ start, end }` (the export and copy routes'), each read as a
 * query's bound is (`requestBound`): an end without a time is the whole of the
 * day, month or year it names (#116, #169).
 */
async function bodyRange(req: Request, value: unknown, field: string): Promise<TimeRange> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError(`${field} must be an object with startTime and endTime (or start and end)`, field, value);
  }
  const range = value as Record<string, unknown>;
  for (const [bound, short] of [
    ['startTime', 'start'],
    ['endTime', 'end'],
  ] as const) {
    if (range[bound] === undefined && range[short] === undefined) {
      throw new ValidationError(
        `Invalid date format in ${field}: give ISO 8601 startTime and endTime (or start and end)`,
        field,
        value
      );
    }
  }
  const start = await requestBound(req, range.startTime ?? range.start, 'start', `${field}.start`);
  const end = await requestBound(req, range.endTime ?? range.end, 'end', `${field}.end`);
  // As GET /api/events and the query forms judge a range: the start before the end.
  if (compareInstants(start, end) >= 0) {
    throw new ValidationError(`${field}: startTime must be before endTime`, field, value);
  }
  return { start, end };
}

/**
 * A time range a query gives: `?startTime=&endTime=`, as the event and
 * temporal routes take one, or (as before) `?timeRange=` holding a JSON
 * object. `undefined` when it gives none.
 */
async function queryRange(req: Request): Promise<{ start?: Date; end?: Date } | undefined> {
  const { query } = req;
  // Either bound alone, as at GET /api/events, and a reversed range refused.
  if (query.startTime !== undefined || query.endTime !== undefined) return readTimeBounds(req);
  if (query.timeRange === undefined) return undefined;
  let parsed: unknown = query.timeRange;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      throw new ValidationError(
        'timeRange must be a JSON object with startTime and endTime; or send startTime and endTime as parameters',
        'timeRange',
        query.timeRange
      );
    }
  }
  return bodyRange(req, parsed, 'timeRange');
}

/**
 * POST /inference/analyze-clusters - Analyze event clusters to identify patterns
 */
inferenceRoutes.post(
  '/analyze-clusters',
  ...entityPermission('read:events'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { eventIds, timeRange } = req.body;

      if (!eventIds && !timeRange) {
        throw new ValidationError(
          'Either eventIds array or timeRange (startTime, endTime) is required',
          undefined,
          req.body
        );
      }

      let events;
      const { eventRepository } = await req.container.graphScopedRepositories(requireGraphId(req));

      if (eventIds) {
        if (!Array.isArray(eventIds)) {
          throw new ValidationError('eventIds must be an array', 'eventIds', eventIds);
        }

        // Get specific events
        events = await Promise.all(
          eventIds.map(async (eventId: string) => {
            const event = await eventRepository.findById(eventId);
            if (!event) {
              throw new NotFoundError(`Event with ID ${eventId} not found`, 'Event', eventId);
            }
            return event;
          })
        );
      } else {
        // Get events within time range
        events = await eventRepository.findByTimeRange(await bodyRange(req, timeRange, 'timeRange'));
      }

      // Analyze clusters
      const inferenceService = req.container.inferenceService;
      const pressures = inferenceService.analyzeEventClusters(events, await requestCalendar(req));

      res.json({
        success: true,
        data: {
          pressures: pressures.map((p) => p.toJSON()),
          eventCount: events.length,
          clustersAnalyzed: true,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * POST /inference/detect-patterns - Detect patterns in event data
 */
inferenceRoutes.post(
  '/detect-patterns',
  ...entityPermission('read:events'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { timeRange, actors, targets, minClusterSize = 2, minConfidence = 0.3 } = req.body;

      if (!timeRange) {
        throw new ValidationError('timeRange (startTime, endTime) is required', 'timeRange', timeRange);
      }

      const parsedTimeRange = await bodyRange(req, timeRange, 'timeRange');

      // Validate parameters
      if (typeof minClusterSize !== 'number' || minClusterSize < 1) {
        throw new ValidationError('minClusterSize must be a positive number', 'minClusterSize', minClusterSize);
      }

      if (typeof minConfidence !== 'number' || minConfidence < 0 || minConfidence > 1) {
        throw new ValidationError('minConfidence must be a number between 0 and 1', 'minConfidence', minConfidence);
      }

      // Get events within criteria
      const { eventRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
      let events = await eventRepository.findByTimeRange(parsedTimeRange);

      // Filter by actors if specified
      if (actors && Array.isArray(actors)) {
        events = events.filter((event) => actors.includes(event.actor));
      }

      // Filter by targets if specified
      if (targets && Array.isArray(targets)) {
        events = events.filter((event) => targets.includes(event.target));
      }

      // Use existing inference service to analyze clusters and suggest causal links
      const inferenceService = req.container.inferenceService;
      const pressures = inferenceService.analyzeEventClusters(events, await requestCalendar(req));
      // The ten most confident of those at least `minConfidence` sure: the cut
      // comes after the filter, so a high bar still finds ten when there are ten.
      // A dense graph stops at the pair budget, and says so.
      const ranking = inferenceService.rankCausalLinks(events, await requestCalendar(req), {
        minConfidence,
        limit: 10,
        maxPairs: SUGGESTION_PAIR_BUDGET,
      });

      const patterns = {
        pressures: pressures.map((p) => p.toJSON()),
        causalSuggestions: ranking.suggestions,
        causalSuggestionsTruncated: ranking.truncated,
        eventCount: events.length,
        parameters: { minClusterSize, minConfidence },
      };

      res.json({
        success: true,
        data: patterns,
        filters: {
          timeRange,
          actors,
          targets,
          minClusterSize,
          minConfidence,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /inference/pressures - The pressures the graph keeps and those its events
 * suggest, the surest first. Reading stores nothing (see `keptPressures.ts`).
 */
inferenceRoutes.get(
  '/pressures',
  ...entityPermission('read:events'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const {
        type, // 'social', 'economic', 'political', 'environmental'
        status, // 'kept', 'suggested'
        minStrength = '0.1',
        minConfidence = '0.3',
        limit = '50',
        offset = '0',
      } = req.query;

      const parsedMinStrength = parseFloat(minStrength as string);
      const parsedMinConfidence = parseFloat(minConfidence as string);
      const parsedLimit = parseInt(limit as string, 10);
      const parsedOffset = parseInt(offset as string, 10);

      // Validate parameters
      if (isNaN(parsedMinStrength) || parsedMinStrength < 0 || parsedMinStrength > 1) {
        throw new ValidationError('minStrength must be a number between 0 and 1', 'minStrength', minStrength);
      }

      if (isNaN(parsedMinConfidence) || parsedMinConfidence < 0 || parsedMinConfidence > 1) {
        throw new ValidationError('minConfidence must be a number between 0 and 1', 'minConfidence', minConfidence);
      }

      if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
        throw new ValidationError('Limit must be a number between 1 and 1000', 'limit', limit);
      }

      if (isNaN(parsedOffset) || parsedOffset < 0) {
        throw new ValidationError('Offset must be a non-negative number', 'offset', offset);
      }

      // Validate pressure type if specified
      let typeFilter: PressureType | undefined;
      if (type) {
        // A repeated query param arrives as an array; that is never a valid type.
        const requestedType = typeof type === 'string' ? type : '';
        if (!isPressureType(requestedType)) {
          throw new ValidationError(`Type must be one of: ${PRESSURE_TYPES.join(', ')}`, 'type', type);
        }
        typeFilter = requestedType;
      }

      if (status !== undefined && status !== 'kept' && status !== 'suggested') {
        throw new ValidationError('status must be "kept" or "suggested"', 'status', status);
      }

      const all = await readPressures(req.container, requireGraphId(req), await requestCalendar(req), status);

      // A pressure carries a single score, `confidence_score`, so both
      // thresholds are applied to it. The default ones are for suggestions: a
      // kept pressure is left out only when the request sets a bar itself.
      const leastSure = Math.max(parsedMinStrength, parsedMinConfidence);
      const barIsSet = req.query.minStrength !== undefined || req.query.minConfidence !== undefined;
      const passes = (p: PressureRecord): boolean =>
        p.confidence_score >= leastSure || (p.status === 'kept' && !barIsSet);
      const pressures = all.filter((p) => (!typeFilter || p.pressure_type === typeFilter) && passes(p));

      // Apply pagination
      const paginatedPressures = pressures.slice(parsedOffset, parsedOffset + parsedLimit);

      res.json({
        success: true,
        data: paginatedPressures,
        pagination: {
          limit: parsedLimit,
          offset: parsedOffset,
          total: pressures.length,
          hasMore: parsedOffset + parsedLimit < pressures.length,
        },
        filters: {
          type,
          status,
          minStrength: parsedMinStrength,
          minConfidence: parsedMinConfidence,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * POST /inference/pressures - Keep a pressure in the graph.
 */
inferenceRoutes.post(
  '/pressures',
  ...entityPermission('write:events'),
  graphWrite(async (req: Request, res: Response) => {
    const pressure = await keepPressure(req.container, requireGraphId(req), req.body, await requestCalendar(req));
    res.status(201).json({ success: true, data: pressure, requestId: req.requestId });
  })
);

/**
 * DELETE /inference/pressures/:id - Take a kept pressure out of the graph.
 */
inferenceRoutes.delete(
  '/pressures/:id',
  ...entityPermission('write:events'),
  graphWrite(async (req: Request, res: Response) => {
    await removePressure(req.container, requireGraphId(req), req.params.id);
    res.json({ success: true, message: 'Pressure removed', requestId: req.requestId });
  })
);

/**
 * POST /inference/pressures/:id/restore - Take back a pressure's removal, under
 * the same id.
 */
inferenceRoutes.post(
  '/pressures/:id/restore',
  ...entityPermission('write:events'),
  graphWrite(async (req: Request, res: Response) => {
    const restored = await restoreRemovedPressure(
      req.container,
      requireGraphId(req),
      req.params.id,
      await requestCalendar(req)
    );
    res.status(201).json({ success: true, data: restored, requestId: req.requestId });
  })
);

/** The most actors one actor-relationships request may name. */
const MAX_RELATIONSHIP_ACTORS = 100;

/**
 * GET /inference/actor-relationships - Analyze relationships between actors
 */
inferenceRoutes.get(
  '/actor-relationships',
  ...entityPermission('read:events'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { actors, minInteractions = '2', includeStrength = 'true' } = req.query;

      if (!actors) {
        throw new ValidationError('actors parameter is required', 'actors', actors);
      }

      // `?actors=A&actors=B`, or (as before) a JSON array in one parameter.
      let actorList: unknown;
      try {
        actorList = Array.isArray(actors) ? actors : JSON.parse(actors as string);
      } catch {
        throw new ValidationError('actors must be repeated (?actors=A&actors=B) or a JSON array', 'actors', actors);
      }

      if (!Array.isArray(actorList) || actorList.length < 2 || !actorList.every((actor) => typeof actor === 'string')) {
        throw new ValidationError('actors must name at least 2 actors', 'actors', actorList);
      }
      // Each is two reads of the graph; a hundred is far more than a question about relationships names.
      if (actorList.length > MAX_RELATIONSHIP_ACTORS) {
        throw new ValidationError(
          `actors may name at most ${MAX_RELATIONSHIP_ACTORS} actors`,
          'actors',
          actorList.length
        );
      }
      const actorSet = new Set<string>(actorList);

      const parsedMinInteractions = parseInt(minInteractions as string, 10);
      if (isNaN(parsedMinInteractions) || parsedMinInteractions < 1) {
        throw new ValidationError('minInteractions must be a positive number', 'minInteractions', minInteractions);
      }
      if (includeStrength !== 'true' && includeStrength !== 'false') {
        throw new ValidationError('includeStrength must be "true" or "false"', 'includeStrength', includeStrength);
      }
      const withStrength = includeStrength === 'true';

      // `startTime`/`endTime`, as every other query takes a range (#116), or
      // the legacy `timeRange` JSON object.
      const parsedTimeRange = await queryRange(req);

      // Only the events in which a listed actor acts or is acted on are read
      // (by actor and by target, within the range), not the whole graph.
      const { eventRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
      const range = parsedTimeRange ?? {};
      const involved = await eventRepository.findMatching({ ...range, involving: [...actorSet] });

      // How many events each listed actor takes part in...
      const takesPart = (event: { actor: string; target: string }, actor: string) =>
        event.actor === actor || event.target === actor;
      // ...and, between each pair of listed actors, the events one directs at
      // the other (#83: this used to answer only the first count, with a note).
      const pairCounts = new Map<string, { actors: [string, string]; interactions: number }>();
      for (const event of involved) {
        if (event.actor === event.target || !actorSet.has(event.actor) || !actorSet.has(event.target)) continue;
        const pair: [string, string] =
          event.actor < event.target ? [event.actor, event.target] : [event.target, event.actor];
        const key = JSON.stringify(pair);
        const entry = pairCounts.get(key) ?? { actors: pair, interactions: 0 };
        entry.interactions += 1;
        pairCounts.set(key, entry);
      }
      // A pair's strength: its interactions over the events either of the two
      // takes part in, so naming another actor does not change it.
      const pairs = [...pairCounts.values()]
        .filter((pair) => pair.interactions >= parsedMinInteractions)
        .sort((a, b) => b.interactions - a.interactions || a.actors.join().localeCompare(b.actors.join()))
        .map((pair) => {
          if (!withStrength) return pair;
          const either = involved.filter(
            (event) => takesPart(event, pair.actors[0]) || takesPart(event, pair.actors[1])
          ).length;
          return { ...pair, strength: pair.interactions / either };
        });

      res.json({
        success: true,
        data: {
          actors: actorList,
          interactions: involved.length,
          pairs,
          timeRange: parsedTimeRange,
        },
        filters: {
          actors: actorList,
          timeRange: parsedTimeRange,
          minInteractions: parsedMinInteractions,
          includeStrength: withStrength,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * POST /inference/similarity - Find events similar to a given event
 */
inferenceRoutes.post(
  '/similarity',
  ...entityPermission('read:events'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { eventId, threshold = 0.5, limit = 10 } = req.body;

      if (!eventId) {
        throw new ValidationError('eventId is required', 'eventId', eventId);
      }

      if (typeof threshold !== 'number' || threshold < 0 || threshold > 1) {
        throw new ValidationError('threshold must be a number between 0 and 1', 'threshold', threshold);
      }

      if (typeof limit !== 'number' || limit < 1 || limit > 100) {
        throw new ValidationError('limit must be a number between 1 and 100', 'limit', limit);
      }

      // Get the reference event
      const { eventRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
      const referenceEvent = await eventRepository.findById(eventId);

      if (!referenceEvent) {
        throw new NotFoundError(`Event with ID ${eventId} not found`, 'Event', eventId);
      }

      // Basic similarity analysis - would need more sophisticated implementation
      const allEvents = await eventRepository.findAll(1000);

      // Simple similarity based on actor/target matching
      const similarEvents = allEvents
        .filter((e) => e.id !== referenceEvent.id)
        .filter((e) => e.actor === referenceEvent.actor || e.target === referenceEvent.target)
        .slice(0, limit)
        .map((event) => ({
          event,
          similarity: event.actor === referenceEvent.actor ? 0.8 : 0.6,
          factors: ['actor_match', 'temporal_proximity'],
        }));

      res.json({
        success: true,
        data: {
          reference: referenceEvent.toJSON(),
          similar: similarEvents.map((result) => ({
            event: result.event.toJSON(),
            similarity: result.similarity,
            factors: result.factors,
          })),
        },
        parameters: {
          threshold,
          limit,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /inference/anomalies - Detect anomalous events or patterns
 *
 * Not implemented (#83): it answered `success: true` with an empty list and
 * a note, which a client could not tell from a real answer. It now answers
 * 501, and the OpenAPI document marks it `x-not-implemented`.
 */
inferenceRoutes.get(
  '/anomalies',
  ...entityPermission('read:events'),
  (_req: Request, _res: Response, next: NextFunction) => {
    next(
      new NotImplementedError(
        'Anomaly detection',
        'Anomaly detection is not implemented; POST /api/inference/detect-patterns and GET /api/temporal/constraints cover what the server can find'
      )
    );
  }
);

/**
 * POST /inference/predict - Make predictions based on current patterns
 *
 * Not implemented (#83): it answered `success: true` with an empty list and
 * a note, which a client could not tell from a real answer. It now answers
 * 501, and the OpenAPI document marks it `x-not-implemented`.
 */
inferenceRoutes.post(
  '/predict',
  ...entityPermission('read:events'),
  (_req: Request, _res: Response, next: NextFunction) => {
    next(
      new NotImplementedError(
        'Prediction',
        'Prediction is not implemented; POST /api/inference/simulate runs a simulation forward from the graph'
      )
    );
  }
);

/**
 * POST /inference/simulate - Evolve a timeline forward under inferred pressures
 *
 * Each step reads the recent causal window, infers the pressures acting on it,
 * and persists one milestone event plus a causal link to its precursor. Pass
 * `dryRun: true` to get the same plan without writes, or `stream: true` (or an
 * `Accept: text/event-stream` header) to receive each milestone as it lands.
 */
inferenceRoutes.post(
  '/simulate',
  ...entityPermission('write:events', 'write:relationships'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const graphId = requireGraphId(req);
      const body = isUnknownRecord(req.body) ? req.body : {};
      const request = parseSimulationRequest(graphId, body);
      // Both read before either is acted on, so neither is refused only some of
      // the time. A dryRun that is not a boolean (the string "true") is refused:
      // read as false, it would write the run it was meant only to preview.
      const dryRun = readRequestBoolean(body, 'dryRun') === true;
      const stream = wantsEventStream(req, body);

      if (dryRun) {
        const preview = await req.container.simulationService.preview(request);
        res.json({
          success: true,
          data: serializeSimulation(preview),
          requestId: req.requestId,
        });
        return;
      }

      if (stream) {
        await streamSimulation(req, res, request);
        return;
      }

      const result = await req.container.simulationService.simulate(request);
      res.json({
        success: true,
        data: serializeSimulation(result),
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/** Read a simulation request out of an untyped body, rejecting bad fields. */
function parseSimulationRequest(graphId: string, body: Record<string, unknown>): SimulationRequest {
  const request: SimulationRequest = { graphId };

  const anchorEventId = readOptionalString(body, 'anchorEventId');
  if (anchorEventId !== undefined) request.anchorEventId = anchorEventId;

  const seedContext = readOptionalString(body, 'seedContext');
  if (seedContext !== undefined) request.seedContext = seedContext;

  // A value that is not a number (the string "6", or null for a NaN) is
  // refused, not ignored: running the default instead would look like success.
  const steps = readRequestNumber(body, 'steps', 'steps must be a whole number from 1 to 10');
  if (steps !== undefined) request.steps = steps;

  const stepDurationMs = readRequestNumber(
    body,
    'stepDurationMs',
    'stepDurationMs must be a positive number of milliseconds'
  );
  if (stepDurationMs !== undefined) request.stepDurationMs = stepDurationMs;

  // Months of the graph's own calendar (a world's, when it has one), stepped
  // there: not 30.4-day spans. The service refuses it beside stepDurationMs.
  const timeAdvanceMonths = readRequestNumber(
    body,
    'timeAdvanceMonths',
    'timeAdvanceMonths must be a whole number of months, at least 1'
  );
  if (timeAdvanceMonths !== undefined) request.step = { unit: 'month', count: timeAdvanceMonths };

  const aggressiveness = readRequestNumber(body, 'aggressiveness', 'aggressiveness must be a number from 0 to 1');
  if (aggressiveness !== undefined) request.aggressiveness = aggressiveness;

  const domain = readOptionalString(body, 'domain');
  if (domain !== undefined) {
    if (!isSimulationDomain(domain)) {
      throw new ValidationError(
        'domain must be one of: political, military, economic, scientific, social, environmental',
        'domain',
        domain
      );
    }
    request.domain = domain;
  }

  return request;
}

function wantsEventStream(req: Request, body: Record<string, unknown>): boolean {
  if (readRequestBoolean(body, 'stream') === true) {
    return true;
  }
  const accept = req.get('Accept');
  return typeof accept === 'string' && accept.includes('text/event-stream');
}

/**
 * Run a simulation, writing each persisted milestone to the client as an SSE
 * frame before the next hop begins.
 *
 * The response is streamed by hand rather than through the error handler
 * because headers are committed once the first frame is written: a mid-run
 * failure is reported as a `simulation_error` frame instead of a status code,
 * and the stream is always closed.
 */
async function streamSimulation(req: Request, res: Response, request: SimulationRequest): Promise<void> {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const writeFrame = (event: string, data: unknown): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const result = await req.container.simulationService.simulate(request, (step) => {
      writeFrame('event_created', serializeSimulationStep(step));
      if (step.causalLink) {
        writeFrame('causal_link_created', serializeRelationship(step.causalLink));
      }
    });
    writeFrame('simulation_complete', serializeSimulation(result));
  } catch (error) {
    // The error envelope's fields (#116). An application error says what was
    // wrong, with the details the error handler would have sent (a step that
    // could not be versioned says what was kept and what was undone);
    // anything else is the server's own failure, whose text is logged, not
    // sent.
    if (!(error instanceof AppError)) {
      // Under the requestId the frame gives, so a client can quote it (docs/autonomous-simulation-engine.md).
      logger.error('Simulation stream failed', error, { requestId: req.requestId || 'unknown' });
    }
    const details = error instanceof AppError ? ErrorHandler.formatErrorResponse(error).details : undefined;
    writeFrame('simulation_error', {
      code: error instanceof AppError ? errorCodeOf(error) : 'INTERNAL_ERROR',
      message: error instanceof AppError ? error.message : 'The simulation failed',
      ...(details ? { details } : {}),
      requestId: req.requestId || 'unknown',
    });
  } finally {
    res.end();
  }
}

interface SerializedEvent {
  id: string;
  description: string;
  actor: string;
  target: string;
  timestamp: string;
  /** The moment on the axis, a decimal string (deep-time Req 14). */
  timestamp_ms: string;
  metadata: Record<string, unknown>;
}

function serializeEvent(event: Event): SerializedEvent {
  return {
    id: event.id,
    description: event.description,
    actor: event.actor,
    target: event.target,
    timestamp: event.timestamp.toISOString(),
    timestamp_ms: event.timestampMs,
    metadata: event.metadata ?? {},
  };
}

function serializePressure(pressure: InferredPressure): Record<string, unknown> {
  return {
    id: pressure.id,
    description: pressure.description,
    confidence_score: pressure.confidence_score,
    pressure_type: pressure.pressure_type,
    evidence: pressure.evidence,
  };
}

function serializeRelationship(relationship: StoredCausalRelationship): Record<string, unknown> {
  return {
    id: relationship.id,
    cause_event_id: relationship.cause_event_id,
    effect_event_id: relationship.effect_event_id,
    weight: relationship.weight,
    evidence: relationship.evidence,
    confidence: relationship.confidence,
    relationship_type: relationship.relationship_type,
  };
}

function serializeSimulationStep(step: SimulationStep): Record<string, unknown> {
  return {
    index: step.index,
    event: serializeEvent(step.event),
    pressure: serializePressure(step.pressure),
    causalLink: step.causalLink ? serializeRelationship(step.causalLink) : null,
  };
}

function serializeSimulation(result: SimulationResult): Record<string, unknown> {
  return {
    graphId: result.graphId,
    anchorEventId: result.anchorEventId,
    domain: result.domain,
    steps: result.steps,
    stepDurationMs: result.stepDurationMs,
    ...(result.step ? { step: result.step } : {}),
    aggressiveness: result.aggressiveness,
    dryRun: result.dryRun,
    events: result.events.map(serializeEvent),
    relationships: result.relationships.map(serializeRelationship),
    pressures: result.pressures.map(serializePressure),
  };
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** A number the request gives, or undefined when it gives none; anything else is a 400. */
function readRequestNumber(body: Record<string, unknown>, key: string, message: string): number | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number') throw new ValidationError(message, key, value);
  return value;
}

function readRequestBoolean(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new ValidationError(`${key} must be true or false`, key, value);
  return value;
}
