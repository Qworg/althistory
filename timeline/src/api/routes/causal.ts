import { Router, Request, Response, NextFunction } from 'express';
import { ValidationError, NotFoundError } from '@/utils/errors';
import { CausalRelationship, CausalRelationshipType } from '@/models/relationships';
import { requireGraphId, resolveGraphContext } from '@/api/middleware';
import { entityPermission, mountEntityAccessGuard, mountEntityGraphAccess } from '@/api/entityAuth';
import { EventRepository } from '@/repositories/EventRepository';
import { CausalService, type StoredCausalRelationship } from '@/services/CausalService';
import { linkToDelete, readLinkName } from '@/services/GraphWriteVersioningService';
import { restoreDeletedLink } from '@/services/restoreDeletedLink';
import { createLogger } from '@/utils/logger';
import { graphWrite } from '@/api/entityWrites';
import { isScore, sameValue } from '@/services/entityRules';
import { hasLinkEvidence, LINK_EVIDENCE_REQUIRED, readLinkEvidence } from '@/utils/linkEvidence';
import { LINK_TYPE_MESSAGE, checkTextLimits, overTextLimits, readLinkType } from '@/utils/inputLimits';
import { requestCalendar } from '@/api/worldDates';
import { SUGGESTION_PAIR_BUDGET } from '@/services/InferenceService';
import {
  type CausalGraphPart,
  DEFAULT_NEIGHBOURHOOD_DEPTH,
  DEFAULT_NEIGHBOURHOOD_EVENTS,
  MAX_NEIGHBOURHOOD_DEPTH,
  MAX_NEIGHBOURHOOD_EVENTS,
  MAX_NEIGHBOURHOOD_FOCUS,
} from '@/services/causalNeighbourhood';
import {
  isSuggestionRating,
  SUGGESTION_FEEDBACK_TEXT_LIMIT,
  SUGGESTION_RATINGS,
} from '@/repositories/SuggestionFeedbackRepository';

const logger = createLogger('CausalRoutes');

export const causalRoutes = Router();

// Authentication first (it mounts nothing in local execution; see
// `api/entityAuth.ts`), then the graph scope. Keeping the guard ahead of the
// lookup means a keyless caller is refused with 401 rather than learning from a
// 404 whether a graph exists.
mountEntityAccessGuard(causalRoutes);

// Resolve exactly one graph for every causal request before any handler runs.
// Mounted on this router rather than globally so routes owned by other
// migrations keep their current behaviour until they are converted in turn.
causalRoutes.use(resolveGraphContext());
// The per-key graph restriction, which these groups did not apply: a key
// issued for one graph could name any graph in `X-Graph-Id`.
mountEntityGraphAccess(causalRoutes);

/**
 * Repository bound to the graph this request resolved to.
 *
 * `container.eventRepository` reads the process-wide legacy store; reaching for
 * it from a handler is the cross-graph leak this migration removes. The scoped
 * repositories come from the container's per-graph store cache, so this costs a
 * map lookup, not a file read.
 */
async function graphScopedEventRepository(req: Request): Promise<EventRepository> {
  const { eventRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
  return eventRepository;
}

/**
 * `CausalService` bound to the graph this request resolved to.
 *
 * The container exposes `graphScopedRepositories`, but not yet a scoped causal
 * service, so the wrapper is built here from the same cached store those
 * repositories use. The store is shared, so the per-request service object is
 * cheap; binding it is what keeps causal reads, writes and caches inside the
 * request's graph.
 */
async function graphScopedCausalService(req: Request): Promise<CausalService> {
  const store = await req.container.graphContextStore.getStore(requireGraphId(req));
  return new CausalService({
    graphStore: store,
    graphId: requireGraphId(req),
    calendarOf: () => requestCalendar(req),
  });
}

/**
 * The pairs not to suggest: those the request's graph links already, either way
 * round, and those rejected.
 */
export async function decidedPairs(req: Request): Promise<(causeId: string, effectId: string) => boolean> {
  const causalService = await graphScopedCausalService(req);
  const linked = new Set<string>();
  for (const link of await causalService.getAllRelationships()) {
    linked.add(pairOf(link.cause_event_id, link.effect_event_id));
    linked.add(pairOf(link.effect_event_id, link.cause_event_id));
  }
  const rejected = await req.container.suggestionFeedbackRepository.rejectedPairs(requireGraphId(req));
  return (causeId, effectId) => linked.has(pairOf(causeId, effectId)) || rejected(causeId, effectId);
}

/**
 * The link a request describes, checked by the one rule `POST /causal/link`
 * writes by and `POST /causal/validate` checks by (#86: the two used to
 * disagree on the field names, so a link the write accepted was invalid to the
 * check). Both spellings are read: `type` and `strength` (what the UI and the
 * CLI send) and `relationship_type` and `weight` (the stored names). An
 * unknown type is an error, not a `direct` link.
 */
function checkLinkFields(relationship: unknown): { errors: string[]; value?: CausalRelationship } {
  if (typeof relationship !== 'object' || relationship === null || Array.isArray(relationship)) {
    return { errors: ['relationship must be an object'] };
  }
  const fields = relationship as Record<string, unknown>;
  const typeInput = fields.type ?? fields.relationship_type;
  const strength = fields.strength ?? fields.weight;
  const errors: string[] = [];
  if (!typeInput || typeof strength !== 'number' || typeof fields.confidence !== 'number') {
    errors.push(
      'Relationship must have type (or relationship_type), strength (or weight) as a number, and confidence as a number'
    );
  }
  const type: CausalRelationshipType | undefined = typeInput ? readLinkType(typeInput) : undefined;
  if (typeInput && type === undefined) errors.push(LINK_TYPE_MESSAGE);
  if (typeof strength === 'number' && !isScore(strength)) errors.push('strength (or weight) must be between 0 and 1');
  if (typeof fields.confidence === 'number' && !isScore(fields.confidence))
    errors.push('confidence must be between 0 and 1');
  const evidence = readLinkEvidence(fields.evidence);
  if (evidence === undefined) errors.push(LINK_EVIDENCE_REQUIRED);
  errors.push(...overTextLimits(fields, ['evidence'], 'relationship.'));
  if (errors.length > 0 || type === undefined || evidence === undefined) return { errors };
  return {
    errors,
    value: { relationship_type: type, weight: strength as number, confidence: fields.confidence as number, evidence },
  };
}

/**
 * The optional `id` of the link a PUT or DELETE names: absent means the oldest
 * link between the two events; present, it must be a non-empty string.
 */
function readLinkId(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError('id must be the id of a link, as a non-empty string', 'id', value);
  }
  return value;
}

/**
 * POST /causal/link - Create a causal link between two events
 */
causalRoutes.post(
  '/link',
  ...entityPermission('write:relationships'),
  graphWrite(async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { causeEventId, effectEventId, relationship } = req.body;

      // Validate required fields
      if (!causeEventId || !effectEventId || !relationship) {
        throw new ValidationError(
          'Missing required fields: causeEventId, effectEventId, and relationship are required',
          undefined,
          req.body,
          ['causeEventId', 'effectEventId', 'relationship'].filter((field) => !req.body[field])
        );
      }

      // The link's fields, checked before anything is looked up or written: by
      // the same rule `POST /causal/validate` applies.
      const checked = checkLinkFields(relationship);
      if (!checked.value) {
        throw new ValidationError(checked.errors.join('; '), 'relationship', relationship, checked.errors);
      }

      // Get events from the request's graph, never the process-wide store.
      const eventRepository = await graphScopedEventRepository(req);
      const causeEvent = await eventRepository.findById(causeEventId);
      const effectEvent = await eventRepository.findById(effectEventId);

      if (!causeEvent) {
        throw new NotFoundError(`Cause event with ID ${causeEventId} not found`, 'Event', causeEventId);
      }
      if (!effectEvent) {
        throw new NotFoundError(`Effect event with ID ${effectEventId} not found`, 'Event', effectEventId);
      }

      const transformedRelationship: CausalRelationship = checked.value;

      // Create causal link in the request's graph.
      const causalService = await graphScopedCausalService(req);
      const storedRelationship = await causalService.createCausalLink(causeEvent, effectEvent, transformedRelationship);

      // Mirror the write into the active graph's version store so version history
      // and ExportService see UI-created causal links (not only imported ones).
      try {
        // Undone below if it cannot be versioned, so not announced then.
        await req.container.graphWriteVersioningService.recordRelationship(
          requireGraphId(req),
          storedRelationship,
          'create',
          { undoneOnFailure: true }
        );
      } catch (versionError) {
        try {
          // This link, by its id: by its two events would take an older link
          // between them, the user's own.
          await causalService.deleteCausalLinkById(storedRelationship);
        } catch (rollbackError) {
          logger.error('Compensating rollback failed for causal relationship', {
            causeEventId,
            effectEventId,
            rollbackError,
          });
          req.container.graphWriteVersioningService.announceNotVersioned(
            requireGraphId(req),
            'create',
            'relationship',
            storedRelationship.id
          );
        }
        throw versionError;
      }

      res.status(201).json({
        success: true,
        data: {
          cause: causeEvent.toJSON(),
          effect: effectEvent.toJSON(),
          // What was stored, with the id the link goes by (the request's own
          // spellings stay, for clients that read them).
          relationship: {
            ...relationship,
            id: storedRelationship.id,
            evidence: storedRelationship.evidence,
            weight: storedRelationship.weight,
            confidence: storedRelationship.confidence,
            relationship_type: storedRelationship.relationship_type,
          },
        },
        message: 'Causal link created successfully',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  })
);

/**
 * GET /causal/chain/:eventId - Find causal chain starting from an event
 */
causalRoutes.get(
  '/chain/:eventId',
  ...entityPermission('read:relationships', 'read:events'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { eventId } = req.params;
      const { maxDepth = '5' } = req.query;

      if (!eventId || eventId.trim().length === 0) {
        throw new ValidationError('Event ID is required', 'eventId', eventId);
      }

      const parsedMaxDepth = parseInt(maxDepth as string, 10);
      if (isNaN(parsedMaxDepth) || parsedMaxDepth < 1 || parsedMaxDepth > 10) {
        throw new ValidationError('Max depth must be a number between 1 and 10', 'maxDepth', maxDepth);
      }

      // Get the starting event from the request's graph.
      const eventRepository = await graphScopedEventRepository(req);
      const startEvent = await eventRepository.findById(eventId);

      if (!startEvent) {
        throw new NotFoundError(`Event with ID ${eventId} not found`, 'Event', eventId);
      }

      // Find causal chain within the request's graph.
      const causalService = await graphScopedCausalService(req);
      const { paths: causalPaths, complete } = await causalService.findCausalChainBounded(startEvent, parsedMaxDepth);

      res.json({
        success: true,
        data: {
          startEvent: startEvent.toJSON(),
          causalPaths,
          maxDepth: parsedMaxDepth,
          // False when the walk stopped at its bounds: the paths are the shortest part of the answer.
          complete,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /causal/cycles - Detect causal cycles in the graph
 */
causalRoutes.get(
  '/cycles',
  ...entityPermission('read:relationships'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { limit = '10', offset = '0' } = req.query;

      const parsedLimit = parseInt(limit as string, 10);
      const parsedOffset = parseInt(offset as string, 10);

      if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new ValidationError('Limit must be a number between 1 and 100', 'limit', limit);
      }

      if (isNaN(parsedOffset) || parsedOffset < 0) {
        throw new ValidationError('Offset must be a non-negative number', 'offset', offset);
      }

      const causalService = await graphScopedCausalService(req);
      const { cycles, complete } = await causalService.detectCausalCyclesBounded();

      // Apply pagination
      const paginatedCycles = cycles.slice(parsedOffset, parsedOffset + parsedLimit);

      res.json({
        success: true,
        data: paginatedCycles,
        // False when the walk stopped at its bounds: `total` then counts the cycles found, not all there are.
        complete,
        pagination: {
          limit: parsedLimit,
          offset: parsedOffset,
          total: cycles.length,
          hasMore: parsedOffset + parsedLimit < cycles.length,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/** The id of the event the suggestions are for, from `eventId` (or `event_id`, the client's older spelling). */
function readSuggestionEventId(query: Request['query']): string | undefined {
  const value = query.eventId ?? query.event_id;
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError('eventId must be the id of an event, as a non-empty string', 'eventId', value);
  }
  return value;
}

/**
 * How deep a page of suggestions can reach (`offset + limit`). Every
 * suggestion above the page is held while the graph is scanned, so a deep
 * page would hold that many.
 */
export const SUGGESTION_PAGE_DEPTH = 1000;

/** The key of an ordered pair of events. */
const pairOf = (causeEventId: string, effectEventId: string): string => `${causeEventId}\u0000${effectEventId}`;

/**
 * GET /causal/suggestions - The causal links the graph suggests but does not have
 *
 * With `eventId`, only the links that event would be in (as cause or effect).
 * Every event of the graph is a candidate, not a sample of it; a pair the graph
 * already links and a pair someone rejected through
 * `POST /causal/suggestions/feedback` are left out, either way round. The
 * filters run before the page is cut, so `total` is the number there are.
 *
 * Only pairs at most 30 days apart (in the world's own days) are considered.
 * Without `eventId` the scan evaluates at most {@link SUGGESTION_PAIR_BUDGET}
 * pairs; a graph dense enough to have more has an even sample of them, spread
 * over its whole timeline, evaluated, answers `truncated: true`, and `total`
 * counts what the scan reached. Only the suggestions down to the page asked
 * for are held, and a page reaches no deeper than {@link SUGGESTION_PAGE_DEPTH}.
 */
causalRoutes.get(
  '/suggestions',
  ...entityPermission('read:relationships'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { minConfidence = '0.5', limit = '20', offset = '0' } = req.query;

      const parsedMinConfidence = parseFloat(minConfidence as string);
      const parsedLimit = parseInt(limit as string, 10);
      const parsedOffset = parseInt(offset as string, 10);
      const eventId = readSuggestionEventId(req.query);

      if (isNaN(parsedMinConfidence) || parsedMinConfidence < 0 || parsedMinConfidence > 1) {
        throw new ValidationError('Min confidence must be a number between 0 and 1', 'minConfidence', minConfidence);
      }

      if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new ValidationError('Limit must be a number between 1 and 100', 'limit', limit);
      }

      if (isNaN(parsedOffset) || parsedOffset < 0) {
        throw new ValidationError('Offset must be a non-negative number', 'offset', offset);
      }

      if (parsedOffset + parsedLimit > SUGGESTION_PAGE_DEPTH) {
        throw new ValidationError(
          `offset + limit must be at most ${SUGGESTION_PAGE_DEPTH}: the suggestions above a page are held while the graph ` +
            'is scanned. Narrow them instead, with eventId or a higher minConfidence.',
          'offset',
          offset
        );
      }

      const eventRepository = await graphScopedEventRepository(req);
      if (eventId !== undefined && !(await eventRepository.findById(eventId))) {
        throw new NotFoundError(`Event with ID ${eventId} not found`, 'Event', eventId);
      }
      const events = await eventRepository.findAll();

      const excluded = await decidedPairs(req);

      // One event's pairs are as many as the events at most; every pair of the
      // graph can be millions, so that scan has a budget.
      const ranking = req.container.inferenceService.rankCausalLinks(events, await requestCalendar(req), {
        focusEventId: eventId,
        minConfidence: parsedMinConfidence,
        exclude: excluded,
        limit: parsedOffset + parsedLimit,
        ...(eventId === undefined ? { maxPairs: SUGGESTION_PAIR_BUDGET } : {}),
      });

      res.json({
        success: true,
        data: ranking.suggestions.slice(parsedOffset, parsedOffset + parsedLimit),
        pagination: {
          limit: parsedLimit,
          offset: parsedOffset,
          total: ranking.total,
          hasMore: parsedOffset + parsedLimit < ranking.total,
        },
        truncated: ranking.truncated,
        filters: {
          minConfidence: parsedMinConfidence,
          ...(eventId !== undefined ? { eventId } : {}),
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/** An optional feedback text: a string of at most the kept length, or nothing. */
function readFeedbackText(
  body: Record<string, unknown>,
  field: 'comment' | 'improvementSuggestion'
): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new ValidationError(`${field} must be a string`, field, value);
  }
  if (value.length > SUGGESTION_FEEDBACK_TEXT_LIMIT) {
    throw new ValidationError(
      `${field} must be at most ${SUGGESTION_FEEDBACK_TEXT_LIMIT} characters`,
      field,
      value.length
    );
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** A required event id from the request body. */
function readFeedbackEventId(body: Record<string, unknown>, field: 'causeEventId' | 'effectEventId'): string {
  const value = body[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ValidationError(`${field} must be the id of an event, as a non-empty string`, field, value);
  }
  return value;
}

/**
 * POST /causal/suggestions/feedback - Say what you think of a suggested link
 *
 * `rejected: true` keeps the pair out of the graph's suggestions from then on;
 * a `rating` and its notes are kept with the pair. Either is required. Both
 * events must be in the request's graph.
 */
causalRoutes.post(
  '/suggestions/feedback',
  ...entityPermission('write:relationships'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body: Record<string, unknown> =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const causeEventId = readFeedbackEventId(body, 'causeEventId');
      const effectEventId = readFeedbackEventId(body, 'effectEventId');
      const { rejected, rating } = body;

      if (rejected !== undefined && typeof rejected !== 'boolean') {
        throw new ValidationError('rejected must be true or false', 'rejected', rejected);
      }
      if (rating !== undefined && !isSuggestionRating(rating)) {
        throw new ValidationError(`rating must be one of ${SUGGESTION_RATINGS.join(', ')}`, 'rating', rating);
      }
      if (rejected !== true && rating === undefined) {
        throw new ValidationError('Feedback needs rejected: true, a rating, or both', 'rating', rating);
      }
      const comment = readFeedbackText(body, 'comment');
      const improvementSuggestion = readFeedbackText(body, 'improvementSuggestion');

      const eventRepository = await graphScopedEventRepository(req);
      for (const id of [causeEventId, effectEventId]) {
        if (!(await eventRepository.findById(id))) {
          throw new NotFoundError(`Event with ID ${id} not found`, 'Event', id);
        }
      }

      const record = await req.container.suggestionFeedbackRepository.record(requireGraphId(req), {
        causeEventId,
        effectEventId,
        ...(rejected !== undefined ? { rejected } : {}),
        ...(rating !== undefined ? { rating } : {}),
        ...(comment !== undefined ? { comment } : {}),
        ...(improvementSuggestion !== undefined ? { improvementSuggestion } : {}),
      });

      res.status(201).json({
        success: true,
        data: record,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /causal/suggestions/feedback - The feedback kept in the graph
 *
 * One record per pair, the most recently changed first, a page at a time.
 */
causalRoutes.get(
  '/suggestions/feedback',
  ...entityPermission('read:relationships'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { limit = '100', offset = '0' } = req.query;
      const parsedLimit = parseInt(limit as string, 10);
      const parsedOffset = parseInt(offset as string, 10);
      if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 1000) {
        throw new ValidationError('Limit must be a number between 1 and 1000', 'limit', limit);
      }
      if (isNaN(parsedOffset) || parsedOffset < 0) {
        throw new ValidationError('Offset must be a non-negative number', 'offset', offset);
      }

      const records = (await req.container.suggestionFeedbackRepository.list(requireGraphId(req))).sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt)
      );
      res.json({
        success: true,
        data: records.slice(parsedOffset, parsedOffset + parsedLimit),
        pagination: {
          limit: parsedLimit,
          offset: parsedOffset,
          total: records.length,
          hasMore: parsedOffset + parsedLimit < records.length,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * DELETE /causal/suggestions/feedback - Take back the feedback on one pair
 *
 * `causeEventId` and `effectEventId` in the query, either way round (both
 * records, if the pair was given feedback both ways). `what=rejection` (the
 * default) takes back the rejection: the pair can be suggested again, and its
 * rating and comments stay. `what=all` forgets the pair. The events need not
 * exist any more.
 */
causalRoutes.delete(
  '/suggestions/feedback',
  ...entityPermission('write:relationships'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = req.query as Record<string, unknown>;
      const causeEventId = readFeedbackEventId(query, 'causeEventId');
      const effectEventId = readFeedbackEventId(query, 'effectEventId');
      const what = query.what ?? 'rejection';
      if (what !== 'rejection' && what !== 'all') {
        throw new ValidationError('what must be rejection or all', 'what', what);
      }
      const { changed, remaining } = await req.container.suggestionFeedbackRepository.remove(
        requireGraphId(req),
        causeEventId,
        effectEventId,
        what
      );
      if (!changed) {
        throw new NotFoundError(
          what === 'all'
            ? `No feedback on the pair ${causeEventId} and ${effectEventId}`
            : `The pair ${causeEventId} and ${effectEventId} is not rejected`,
          'SuggestionFeedback',
          `${causeEventId}->${effectEventId}`
        );
      }
      res.json({
        success: true,
        data: { causeEventId, effectEventId, remaining },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * POST /causal/validate - Validate a proposed causal relationship
 */
// Validation only: it dereferences both event ids and writes nothing, so it
// needs the two read permissions rather than a write one.
causalRoutes.post(
  '/validate',
  ...entityPermission('read:events', 'read:relationships'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { causeEventId, effectEventId, relationship } = req.body;

      // Validate required fields
      if (!causeEventId || !effectEventId || !relationship) {
        throw new ValidationError(
          'Missing required fields: causeEventId, effectEventId, and relationship are required',
          undefined,
          req.body,
          ['causeEventId', 'effectEventId', 'relationship'].filter((field) => !req.body[field])
        );
      }

      // Get events from the request's graph, never the process-wide store.
      const eventRepository = await graphScopedEventRepository(req);
      const causeEvent = await eventRepository.findById(causeEventId);
      const effectEvent = await eventRepository.findById(effectEventId);

      if (!causeEvent) {
        throw new NotFoundError(`Cause event with ID ${causeEventId} not found`, 'Event', causeEventId);
      }
      if (!effectEvent) {
        throw new NotFoundError(`Effect event with ID ${effectEventId} not found`, 'Event', effectEventId);
      }

      // The write route's own rule (`checkLinkFields`), so the check passes
      // exactly what `POST /causal/link` would store; the validation service
      // adds its warnings (a weak weight, a low confidence).
      const checked = checkLinkFields(relationship);
      const validation = {
        isValid: checked.errors.length === 0,
        errors: [...checked.errors],
        warnings: checked.value
          ? req.container.validationService.validateCausalRelationship(checked.value).warnings
          : [],
      };

      // And what the write refuses a link for beyond its fields: an event
      // linked to itself, a cause after its effect, a loop at one moment.
      const causalService = await graphScopedCausalService(req);
      validation.errors.push(...(await causalService.linkProblems(causeEvent, effectEvent)));
      validation.isValid = validation.errors.length === 0;

      res.json({
        success: true,
        data: {
          cause: causeEvent.toJSON(),
          effect: effectEvent.toJSON(),
          relationship,
          validation,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/** A whole number query parameter from `min` to `max`, `fallback` when absent. */
function queryWhole(req: Request, name: string, fallback: number, min: number, max: number): number {
  const raw = req.query[name];
  if (raw === undefined || raw === '') return fallback;
  const value = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ValidationError(`${name} must be a whole number from ${min} to ${max}`, name, raw);
  }
  return value;
}

/** A part of the causal graph as both routes answer it: its events (oldest first) and links, and what it leaves out. */
async function answerGraphPart(
  req: Request,
  res: Response,
  part: CausalGraphPart,
  extra: Record<string, unknown>,
  totals: { events: number; relationships: number }
) {
  const eventRepository = await graphScopedEventRepository(req);
  const events = await eventRepository.findByIds(part.eventIds);
  res.json({
    success: true,
    data: {
      ...extra,
      events: events.map((event) => event.toJSON()),
      relationships: part.links,
      complete: part.complete,
      linksOut: part.linksOut,
      totals,
    },
    requestId: req.requestId,
  });
}

/**
 * GET /causal/neighbourhood - The events within `depth` links of the focus
 * events (`eventId`, once or repeated), either way along each link, at most
 * `limit` of them, with the links between them (#106).
 */
causalRoutes.get(
  '/neighbourhood',
  ...entityPermission('read:relationships', 'read:events'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const raw = req.query.eventId;
      const given = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
      if (!given.every((id): id is string => typeof id === 'string')) {
        throw new ValidationError('eventId must be the id of an event, given once or repeated', 'eventId', raw);
      }
      const ids = [...new Set(given.filter((id) => id.trim() !== ''))];
      if (ids.length === 0) throw new ValidationError('Give the focus as eventId, once or repeated', 'eventId', raw);
      if (ids.length > MAX_NEIGHBOURHOOD_FOCUS) {
        throw new ValidationError(`eventId takes at most ${MAX_NEIGHBOURHOOD_FOCUS} events`, 'eventId', ids.length);
      }
      const depth = queryWhole(req, 'depth', DEFAULT_NEIGHBOURHOOD_DEPTH, 1, MAX_NEIGHBOURHOOD_DEPTH);
      const limit = queryWhole(req, 'limit', DEFAULT_NEIGHBOURHOOD_EVENTS, 1, MAX_NEIGHBOURHOOD_EVENTS);

      const eventRepository = await graphScopedEventRepository(req);
      const found = new Set((await eventRepository.findByIds(ids)).map((event) => event.id));
      const focus = ids.filter((id) => found.has(id));
      if (focus.length === 0) {
        throw new NotFoundError(`No event of this graph has the id ${ids.join(', ')}`, 'Event', ids.join(', '));
      }

      const causalService = await graphScopedCausalService(req);
      const [part, events, relationships] = await Promise.all([
        causalService.neighbourhood(focus, depth, limit),
        eventRepository.count(),
        causalService.countLinks(),
      ]);
      await answerGraphPart(
        req,
        res,
        part,
        { focus, missing: ids.filter((id) => !found.has(id)), depth, limit },
        { events, relationships }
      );
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /causal/overview - The `limit` events with the most links (then the
 * earliest), with the links between them: a large graph's causal graph with
 * nothing in focus (#106).
 */
causalRoutes.get(
  '/overview',
  ...entityPermission('read:relationships', 'read:events'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const limit = queryWhole(req, 'limit', DEFAULT_NEIGHBOURHOOD_EVENTS, 1, MAX_NEIGHBOURHOOD_EVENTS);
      const eventRepository = await graphScopedEventRepository(req);
      const causalService = await graphScopedCausalService(req);
      const [events, relationships] = await Promise.all([eventRepository.count(), causalService.countLinks()]);
      const part = await causalService.overview(limit, events);
      await answerGraphPart(req, res, part, { limit }, { events, relationships });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /causal/relationships - Get all causal relationships
 */
causalRoutes.get(
  '/relationships',
  ...entityPermission('read:relationships'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const causalService = await graphScopedCausalService(req);
      const relationships = await causalService.getAllRelationships();

      res.json({
        success: true,
        data: relationships,
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /causal/relationships/:eventId - Get all causal relationships for an event
 *
 * Needs `read:events` as well as `read:relationships`, like `/chain/:eventId`:
 * the answer carries the event itself (#74).
 */
causalRoutes.get(
  '/relationships/:eventId',
  ...entityPermission('read:relationships', 'read:events'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { eventId } = req.params;
      const { direction = 'both' } = req.query; // 'cause', 'effect', or 'both'

      if (!eventId || eventId.trim().length === 0) {
        throw new ValidationError('Event ID is required', 'eventId', eventId);
      }

      if (!['cause', 'effect', 'both'].includes(direction as string)) {
        throw new ValidationError('Direction must be "cause", "effect", or "both"', 'direction', direction);
      }

      // Get the event from the request's graph.
      const eventRepository = await graphScopedEventRepository(req);
      const event = await eventRepository.findById(eventId);

      if (!event) {
        throw new NotFoundError(`Event with ID ${eventId} not found`, 'Event', eventId);
      }

      // The graph's links in which this event is the cause, the effect, or
      // either: the same records `GET /causal/relationships` lists (#83; this
      // used to answer two empty lists and a "not yet implemented" note).
      const causalService = await graphScopedCausalService(req);
      const all = await causalService.getAllRelationships();
      const relationships = {
        asCause: direction === 'effect' ? [] : all.filter((link) => link.cause_event_id === eventId),
        asEffect: direction === 'cause' ? [] : all.filter((link) => link.effect_event_id === eventId),
      };

      res.json({
        success: true,
        data: {
          event: event.toJSON(),
          relationships,
          direction,
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * The link an edit names, when it already holds every value the edit gives,
 * in the live graph and in its version alike (a score an older version stored
 * as text reads as its default, and is still to be written). Undefined when
 * there is something to write, or the pair has several links and none is named.
 */
async function linkHolding(
  req: Request,
  pairLinks: StoredCausalRelationship[],
  linkId: string | undefined,
  updates: Record<string, unknown>
): Promise<StoredCausalRelationship | undefined> {
  const links = pairLinks.filter((link) => linkId === undefined || link.id === linkId);
  if (links.length !== 1) return undefined;
  const live = links[0]!;
  const versioned = (
    await req.container.graphRepository.getHeadEntities(requireGraphId(req), 'relationship', [live.id])
  )[live.id];
  const holds = (link: object | undefined): boolean =>
    link !== undefined &&
    Object.entries(updates).every(
      ([field, value]) => value === undefined || sameValue((link as Record<string, unknown>)[field], value)
    );
  return holds(live) && holds(versioned) ? live : undefined;
}

/**
 * PUT /causal/link - Update a causal link between two events
 */
causalRoutes.put(
  '/link',
  ...entityPermission('write:relationships'),
  graphWrite(async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { causeEventId, effectEventId, relationship } = req.body;
      const linkId = readLinkId(req.body.id);

      // Validate required fields
      if (!causeEventId || !effectEventId) {
        throw new ValidationError(
          'Missing required fields: causeEventId and effectEventId are required',
          undefined,
          req.body,
          ['causeEventId', 'effectEventId'].filter((field) => !req.body[field])
        );
      }

      if (!relationship || typeof relationship !== 'object') {
        throw new ValidationError('Relationship updates must be provided as an object', 'relationship', relationship);
      }

      // A link's evidence may be changed but not taken away.
      if (relationship.evidence !== undefined && !hasLinkEvidence(relationship.evidence)) {
        throw new ValidationError(LINK_EVIDENCE_REQUIRED, 'relationship.evidence', relationship.evidence);
      }
      checkTextLimits(relationship, ['evidence'], 'relationship.');
      const typeInput = relationship.type ?? relationship.relationship_type;
      if (typeInput !== undefined && readLinkType(typeInput) === undefined) {
        throw new ValidationError(LINK_TYPE_MESSAGE, 'relationship.type', typeInput);
      }
      // Either name, as on create, and the same rule: a number from 0 to 1.
      const strength = relationship.strength ?? relationship.weight ?? undefined;
      const confidence = relationship.confidence ?? undefined;
      if (strength !== undefined && !isScore(strength)) {
        throw new ValidationError(
          'strength (or weight) must be a number between 0 and 1',
          'relationship.strength',
          strength
        );
      }
      if (confidence !== undefined && !isScore(confidence)) {
        throw new ValidationError('confidence must be a number between 0 and 1', 'relationship.confidence', confidence);
      }

      if ([strength, confidence, relationship.evidence, typeInput].every((value) => value === undefined)) {
        throw new ValidationError(
          'Nothing to update: relationship must give a strength (or weight), confidence, evidence or type to change',
          'relationship',
          relationship
        );
      }

      // Get events from the request's graph to verify they exist.
      const eventRepository = await graphScopedEventRepository(req);
      const causeEvent = await eventRepository.findById(causeEventId);
      const effectEvent = await eventRepository.findById(effectEventId);

      if (!causeEvent) {
        throw new NotFoundError(`Cause event with ID ${causeEventId} not found`, 'Event', causeEventId);
      }
      if (!effectEvent) {
        throw new NotFoundError(`Effect event with ID ${effectEventId} not found`, 'Event', effectEventId);
      }

      // Update causal link in the request's graph.
      const causalService = await graphScopedCausalService(req);
      const updates = {
        weight: strength,
        confidence,
        evidence: readLinkEvidence(relationship.evidence),
        relationship_type: relationship.type || relationship.relationship_type,
      };
      // The pair's links as they are, copied: the update may write to the object it read.
      const links = ((await causalService.getAllRelationships()) as StoredCausalRelationship[])
        .filter((link) => link.cause_event_id === causeEventId && link.effect_event_id === effectEventId)
        .map((link) => ({ ...link }));
      const held = await linkHolding(req, links, linkId, updates);
      if (held) {
        // No write, and no version that says one was made.
        res.json({
          success: true,
          data: { cause: causeEvent.toJSON(), effect: effectEvent.toJSON(), relationship: held },
          message: 'Nothing to change: the link already holds these values',
          requestId: req.requestId,
        });
        return;
      }
      const updatedRelationship = await causalService.updateCausalLink(causeEventId, effectEventId, updates, linkId);

      const warnings: string[] = [];
      await req.container.graphWriteVersioningService.recordRelationship(
        requireGraphId(req),
        updatedRelationship,
        'update',
        { before: links.find((link) => link.id === updatedRelationship.id), warnings }
      );

      res.json({
        success: true,
        data: {
          cause: causeEvent.toJSON(),
          effect: effectEvent.toJSON(),
          relationship: updatedRelationship,
        },
        message: 'Causal link updated successfully',
        ...(warnings.length > 0 ? { warnings } : {}),
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  })
);

/**
 * DELETE /causal/link - Remove a causal link between two events
 */
causalRoutes.delete(
  '/link',
  ...entityPermission('write:relationships'),
  graphWrite(async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { causeEventId: cause, effectEventId: effect } = req.body;
      const byId = !cause && !effect && (req.body.id ?? undefined) !== undefined;

      // Validate required fields: the two events, unless the link's id is given alone.
      if (!byId && (!cause || !effect)) {
        throw new ValidationError(
          'Missing required fields: causeEventId and effectEventId are required',
          undefined,
          req.body,
          ['causeEventId', 'effectEventId'].filter((field) => !req.body[field])
        );
      }
      const named = readLinkName(cause, effect, req.body.id);

      // A link one of whose events is gone, or whose record was damaged when
      // the live store was last rebuilt, is in the version head alone (and the
      // first in an export): it is removed from there, rather than not at all.
      const causalService = await graphScopedCausalService(req);
      const versioning = req.container.graphWriteVersioningService;
      const link = await linkToDelete(versioning, causalService, requireGraphId(req), named);
      const pair = named.pair ?? link.pair;

      // Get events from the request's graph to verify they exist.
      const eventRepository = await graphScopedEventRepository(req);
      const causeEvent = pair ? await eventRepository.findById(pair.cause_event_id) : null;
      const effectEvent = pair ? await eventRepository.findById(pair.effect_event_id) : null;
      if (link.headOnly !== undefined) {
        await versioning.recordDeletion(requireGraphId(req), 'relationship', link.headOnly);
        res.json({
          success: true,
          message: 'Causal link removed successfully',
          data: { id: link.headOnly, cause: causeEvent?.toJSON() ?? null, effect: effectEvent?.toJSON() ?? null },
          requestId: req.requestId,
        });
        return;
      }
      const { cause_event_id: causeEventId, effect_event_id: effectEventId } = link.pair;
      if (!causeEvent) {
        throw new NotFoundError(`Cause event with ID ${causeEventId} not found`, 'Event', causeEventId);
      }
      if (!effectEvent) {
        throw new NotFoundError(`Effect event with ID ${effectEventId} not found`, 'Event', effectEventId);
      }

      // Delete the causal link from the request's graph.
      await versioning.requireHead(requireGraphId(req));
      const deletedRelationshipId = await causalService.deleteCausalLink(causeEventId, effectEventId, named.linkId);

      await versioning.recordDeletion(requireGraphId(req), 'relationship', deletedRelationshipId);

      res.json({
        success: true,
        message: 'Causal link removed successfully',
        data: {
          // The link that was removed.
          id: deletedRelationshipId,
          cause: causeEvent.toJSON(),
          effect: effectEvent.toJSON(),
        },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  })
);

/**
 * POST /causal/link/:id/restore - Take back a causal link's deletion, under
 * the same id (see `restoreDeletedLink`).
 */
causalRoutes.post(
  '/link/:id/restore',
  ...entityPermission('write:relationships'),
  graphWrite(async (req: Request, res: Response) => {
    const restored = await restoreDeletedLink(req.container, requireGraphId(req), req.params.id);
    res.status(201).json({
      success: true,
      data: restored,
      message: 'Causal link restored successfully',
      requestId: req.requestId,
    });
  })
);
