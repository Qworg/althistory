import { Router, Request, Response, NextFunction } from 'express';
import { ValidationError, NotFoundError, NotImplementedError } from '@/utils/errors';
import { TimeRange } from '@/models/Event';
import { PressureType } from '@/models/InferredPressure';
import { requireGraphId, resolveGraphContext } from '@/api/middleware';
import { entityPermission, mountEntityAccessGuard, mountEntityGraphAccess } from '@/api/entityAuth';
import type { Event } from '@/models/Event';
import type { InferredPressure } from '@/models/InferredPressure';
import {
  isSimulationDomain,
  SimulationRequest,
  SimulationResult,
  SimulationStep,
} from '@/services/SimulationService';
import type { StoredCausalRelationship } from '@/services/CausalService';
import { requestCalendar, queryInstant } from '../worldDates';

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

/** Pressure types accepted by the inference API. Mirrors `PressureType`. */
const VALID_PRESSURE_TYPES: readonly PressureType[] = ['social', 'economic', 'political', 'environmental'];

/** Type guard for a string arriving from the query string. */
function isPressureType(value: string): value is PressureType {
  return (VALID_PRESSURE_TYPES as readonly string[]).includes(value);
}

/**
 * A time range a body gives: `{ startTime, endTime }` (the inference routes'
 * names) or `{ start, end }` (the export and copy routes'), each an ISO 8601
 * instant (#116).
 */
function bodyRange(value: unknown, field: string): TimeRange {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ValidationError(`${field} must be an object with startTime and endTime (or start and end)`, field, value);
  }
  const range = value as Record<string, unknown>;
  const start = queryInstant(range.startTime ?? range.start);
  const end = queryInstant(range.endTime ?? range.end);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) {
    throw new ValidationError(`Invalid date format in ${field}: give ISO 8601 startTime and endTime (or start and end)`, field, value);
  }
  return { start, end };
}

/**
 * A time range a query gives: `?startTime=&endTime=`, as the event and
 * temporal routes take one, or (as before) `?timeRange=` holding a JSON
 * object. `undefined` when it gives none.
 */
function queryRange(query: Request['query']): TimeRange | undefined {
  if (query.startTime !== undefined || query.endTime !== undefined) {
    return bodyRange({ startTime: query.startTime, endTime: query.endTime }, 'startTime/endTime');
  }
  if (query.timeRange === undefined) return undefined;
  let parsed: unknown = query.timeRange;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      throw new ValidationError('timeRange must be a JSON object with startTime and endTime; or send startTime and endTime as parameters', 'timeRange', query.timeRange);
    }
  }
  return bodyRange(parsed, 'timeRange');
}

/**
 * POST /inference/analyze-clusters - Analyze event clusters to identify patterns
 */
inferenceRoutes.post('/analyze-clusters', ...entityPermission('read:events'), async (req: Request, res: Response, next: NextFunction) => {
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
      events = await eventRepository.findByTimeRange(bodyRange(timeRange, 'timeRange'));
    }

    // Analyze clusters
    const inferenceService = req.container.inferenceService;
    const pressures = inferenceService.analyzeEventClusters(events, await requestCalendar(req));

    res.json({
      success: true,
      data: {
        pressures: pressures.map(p => p.toJSON()),
        eventCount: events.length,
        clustersAnalyzed: true
      },
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /inference/detect-patterns - Detect patterns in event data
 */
inferenceRoutes.post('/detect-patterns', ...entityPermission('read:events'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { 
      timeRange, 
      actors, 
      targets,
      minClusterSize = 2,
      minConfidence = 0.3
    } = req.body;
    
    if (!timeRange) {
      throw new ValidationError('timeRange (startTime, endTime) is required', 'timeRange', timeRange);
    }

    const parsedTimeRange = bodyRange(timeRange, 'timeRange');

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
      events = events.filter(event => actors.includes(event.actor));
    }

    // Filter by targets if specified
    if (targets && Array.isArray(targets)) {
      events = events.filter(event => targets.includes(event.target));
    }

    // Use existing inference service to analyze clusters and suggest causal links
    const inferenceService = req.container.inferenceService;
    const pressures = inferenceService.analyzeEventClusters(events, await requestCalendar(req));
    const causalSuggestions = inferenceService.suggestCausalLinks(events, await requestCalendar(req));
    
    // Confidence lives on the suggested relationship, not on the suggestion wrapper.
    const patterns = {
      pressures: pressures.map(p => p.toJSON()),
      causalSuggestions: causalSuggestions.filter(
        s => s.suggested_relationship.confidence >= minConfidence
      ),
      eventCount: events.length,
      parameters: { minClusterSize, minConfidence }
    };

    res.json({
      success: true,
      data: patterns,
      filters: {
        timeRange,
        actors,
        targets,
        minClusterSize,
        minConfidence
      },
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /inference/pressures - Get inferred pressures
 */
inferenceRoutes.get('/pressures', ...entityPermission('read:events'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const {
      type, // 'social', 'economic', 'political', 'environmental'
      minStrength = '0.1',
      minConfidence = '0.3',
      limit = '50',
      offset = '0'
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
        throw new ValidationError(`Type must be one of: ${VALID_PRESSURE_TYPES.join(', ')}`, 'type', type);
      }
      typeFilter = requestedType;
    }

    // Get all events and analyze clusters to infer pressures
    const { eventRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
    const inferenceService = req.container.inferenceService;
    
    const events = await eventRepository.findAll(1000); // Get sample of events
    let pressures = inferenceService.analyzeEventClusters(events, await requestCalendar(req));
    
    // Filter by type if specified
    if (typeFilter) {
      pressures = pressures.filter(p => p.pressure_type === typeFilter);
    }
    
    // Filter by strength and confidence. InferredPressure carries a single
    // score, `confidence_score`, so both thresholds are applied to it.
    pressures = pressures.filter(
      p => p.confidence_score >= parsedMinStrength && p.confidence_score >= parsedMinConfidence
    );
    
    // Apply pagination
    const paginatedPressures = pressures.slice(parsedOffset, parsedOffset + parsedLimit);

    res.json({
      success: true,
      data: paginatedPressures.map(p => p.toJSON()),
      pagination: {
        limit: parsedLimit,
        offset: parsedOffset,
        total: pressures.length,
        hasMore: parsedOffset + parsedLimit < pressures.length
      },
      filters: {
        type,
        minStrength: parsedMinStrength,
        minConfidence: parsedMinConfidence
      },
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /inference/actor-relationships - Analyze relationships between actors
 */
inferenceRoutes.get('/actor-relationships', ...entityPermission('read:events'), async (req: Request, res: Response, next: NextFunction) => {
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
    const parsedTimeRange = queryRange(req.query);

    // Every event of the range (or of the graph), not the first thousand.
    const { eventRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
    const events = await eventRepository.findMatching(parsedTimeRange ?? {});

    // The events in which a listed actor acts or is acted on...
    const involved = events.filter((e) => actorSet.has(e.actor) || actorSet.has(e.target));
    // ...and, between each pair of listed actors, the events one directs at
    // the other (#83: this used to answer only the first count, with a note).
    const pairCounts = new Map<string, { actors: [string, string]; interactions: number }>();
    for (const event of involved) {
      if (event.actor === event.target || !actorSet.has(event.actor) || !actorSet.has(event.target)) continue;
      const pair: [string, string] = event.actor < event.target ? [event.actor, event.target] : [event.target, event.actor];
      const key = JSON.stringify(pair);
      const entry = pairCounts.get(key) ?? { actors: pair, interactions: 0 };
      entry.interactions += 1;
      pairCounts.set(key, entry);
    }
    const pairs = [...pairCounts.values()]
      .filter((pair) => pair.interactions >= parsedMinInteractions)
      .sort((a, b) => b.interactions - a.interactions || a.actors.join().localeCompare(b.actors.join()))
      .map((pair) => (withStrength ? { ...pair, strength: pair.interactions / involved.length } : pair));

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
        includeStrength: withStrength
      },
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /inference/similarity - Find events similar to a given event
 */
inferenceRoutes.post('/similarity', ...entityPermission('read:events'), async (req: Request, res: Response, next: NextFunction) => {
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
      .filter(e => e.id !== referenceEvent.id)
      .filter(e => e.actor === referenceEvent.actor || e.target === referenceEvent.target)
      .slice(0, limit)
      .map(event => ({
        event,
        similarity: event.actor === referenceEvent.actor ? 0.8 : 0.6,
        factors: ['actor_match', 'temporal_proximity']
      }));

    res.json({
      success: true,
      data: {
        reference: referenceEvent.toJSON(),
        similar: similarEvents.map(result => ({
          event: result.event.toJSON(),
          similarity: result.similarity,
          factors: result.factors
        }))
      },
      parameters: {
        threshold,
        limit
      },
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /inference/anomalies - Detect anomalous events or patterns
 *
 * Not implemented (#83): it answered `success: true` with an empty list and
 * a note, which a client could not tell from a real answer. It now answers
 * 501, and the OpenAPI document marks it `x-not-implemented`.
 */
inferenceRoutes.get('/anomalies', ...entityPermission('read:events'), (_req: Request, _res: Response, next: NextFunction) => {
  next(new NotImplementedError('Anomaly detection', 'Anomaly detection is not implemented; POST /api/inference/detect-patterns and GET /api/temporal/constraints cover what the server can find'));
});

/**
 * POST /inference/predict - Make predictions based on current patterns
 *
 * Not implemented (#83): it answered `success: true` with an empty list and
 * a note, which a client could not tell from a real answer. It now answers
 * 501, and the OpenAPI document marks it `x-not-implemented`.
 */
inferenceRoutes.post('/predict', ...entityPermission('read:events'), (_req: Request, _res: Response, next: NextFunction) => {
  next(new NotImplementedError('Prediction', 'Prediction is not implemented; POST /api/inference/simulate runs a simulation forward from the graph'));
});

/**
 * POST /inference/simulate - Evolve a timeline forward under inferred pressures
 *
 * Each step reads the recent causal window, infers the pressures acting on it,
 * and persists one milestone event plus a causal link to its precursor. Pass
 * `dryRun: true` to get the same plan without writes, or `stream: true` (or an
 * `Accept: text/event-stream` header) to receive each milestone as it lands.
 */
inferenceRoutes.post('/simulate', ...entityPermission('write:events', 'write:relationships'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const graphId = requireGraphId(req);
    const body = isUnknownRecord(req.body) ? req.body : {};
    const request = parseSimulationRequest(graphId, body);

    if (readOptionalBoolean(body, 'dryRun') === true) {
      const preview = await req.container.simulationService.preview(request);
      res.json({
        success: true,
        data: serializeSimulation(preview),
        requestId: req.requestId
      });
      return;
    }

    if (wantsEventStream(req, body)) {
      await streamSimulation(req, res, request);
      return;
    }

    const result = await req.container.simulationService.simulate(request);
    res.json({
      success: true,
      data: serializeSimulation(result),
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/** Read a simulation request out of an untyped body, rejecting bad fields. */
function parseSimulationRequest(graphId: string, body: Record<string, unknown>): SimulationRequest {
  const request: SimulationRequest = { graphId };

  const anchorEventId = readOptionalString(body, 'anchorEventId');
  if (anchorEventId !== undefined) request.anchorEventId = anchorEventId;

  const seedContext = readOptionalString(body, 'seedContext');
  if (seedContext !== undefined) request.seedContext = seedContext;

  const steps = readOptionalNumber(body, 'steps');
  if (steps !== undefined) request.steps = steps;

  const stepDurationMs = readOptionalNumber(body, 'stepDurationMs');
  if (stepDurationMs !== undefined) request.stepDurationMs = stepDurationMs;

  const aggressiveness = readOptionalNumber(body, 'aggressiveness');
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
  if (readOptionalBoolean(body, 'stream') === true) {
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
async function streamSimulation(
  req: Request,
  res: Response,
  request: SimulationRequest
): Promise<void> {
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
    writeFrame('simulation_error', {
      message: error instanceof Error ? error.message : 'Simulation failed'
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
    metadata: event.metadata ?? {}
  };
}

function serializePressure(pressure: InferredPressure): Record<string, unknown> {
  return {
    id: pressure.id,
    description: pressure.description,
    confidence_score: pressure.confidence_score,
    pressure_type: pressure.pressure_type,
    evidence: pressure.evidence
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
    relationship_type: relationship.relationship_type
  };
}

function serializeSimulationStep(step: SimulationStep): Record<string, unknown> {
  return {
    index: step.index,
    event: serializeEvent(step.event),
    pressure: serializePressure(step.pressure),
    causalLink: step.causalLink ? serializeRelationship(step.causalLink) : null
  };
}

function serializeSimulation(result: SimulationResult): Record<string, unknown> {
  return {
    graphId: result.graphId,
    anchorEventId: result.anchorEventId,
    domain: result.domain,
    steps: result.steps,
    stepDurationMs: result.stepDurationMs,
    aggressiveness: result.aggressiveness,
    dryRun: result.dryRun,
    events: result.events.map(serializeEvent),
    relationships: result.relationships.map(serializeRelationship),
    pressures: result.pressures.map(serializePressure)
  };
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function readOptionalNumber(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  return typeof value === 'number' ? value : undefined;
}

function readOptionalBoolean(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key];
  return typeof value === 'boolean' ? value : undefined;
}
