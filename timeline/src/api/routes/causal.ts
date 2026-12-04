import { Router, Request, Response, NextFunction } from 'express';
import { ValidationError, NotFoundError } from '@/utils/errors';
import { CausalRelationship, CausalRelationshipType } from '@/models/relationships';
import { requireGraphId, resolveGraphContext } from '@/api/middleware';
import { entityPermission, mountEntityAccessGuard, mountEntityGraphAccess } from '@/api/entityAuth';
import { EventRepository } from '@/repositories/EventRepository';
import { CausalService } from '@/services/CausalService';
import { createLogger } from '@/utils/logger';
import { isTemporalInversion } from '@/utils/causalOrder';
import { hasLinkEvidence, LINK_EVIDENCE_REQUIRED, readLinkEvidence } from '@/utils/linkEvidence';
import { LINK_TYPE_MESSAGE, checkTextLimits, overTextLimits, readLinkType } from '@/utils/inputLimits';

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
  return new CausalService({ graphStore: store, graphId: requireGraphId(req) });
}

/** A score (strength, weight, confidence): a number from 0 to 1. */
function isScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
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
    errors.push('Relationship must have type (or relationship_type), strength (or weight) as a number, and confidence as a number');
  }
  const type: CausalRelationshipType | undefined = typeInput ? readLinkType(typeInput) : undefined;
  if (typeInput && type === undefined) errors.push(LINK_TYPE_MESSAGE);
  if (typeof strength === 'number' && !isScore(strength)) errors.push('strength (or weight) must be between 0 and 1');
  if (typeof fields.confidence === 'number' && !isScore(fields.confidence)) errors.push('confidence must be between 0 and 1');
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
causalRoutes.post('/link', ...entityPermission('write:relationships'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { causeEventId, effectEventId, relationship } = req.body;
    
    // Validate required fields
    if (!causeEventId || !effectEventId || !relationship) {
      throw new ValidationError(
        'Missing required fields: causeEventId, effectEventId, and relationship are required',
        undefined,
        req.body,
        ['causeEventId', 'effectEventId', 'relationship'].filter(field => !req.body[field])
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
    const storedRelationship = await causalService.createCausalLink(
      causeEvent,
      effectEvent,
      transformedRelationship
    );

    // Mirror the write into the active graph's version store so version history
    // and ExportService see UI-created causal links (not only imported ones).
    try {
      // Undone below if it cannot be versioned, so not announced then.
      await req.container.graphWriteVersioningService.recordRelationship(requireGraphId(req), storedRelationship, 'create', { undoneOnFailure: true });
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
        req.container.graphWriteVersioningService.announceNotVersioned(requireGraphId(req), 'create', 'relationship', storedRelationship.id);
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
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /causal/chain/:eventId - Find causal chain starting from an event
 */
causalRoutes.get('/chain/:eventId', ...entityPermission('read:relationships', 'read:events'), async (req: Request, res: Response, next: NextFunction) => {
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
    const causalPaths = await causalService.findCausalChain(startEvent, parsedMaxDepth);

    res.json({
      success: true,
      data: {
        startEvent: startEvent.toJSON(),
        causalPaths,
        maxDepth: parsedMaxDepth
      },
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /causal/cycles - Detect causal cycles in the graph
 */
causalRoutes.get('/cycles', ...entityPermission('read:relationships'), async (req: Request, res: Response, next: NextFunction) => {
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
    const cycles = await causalService.detectCausalCycles();

    // Apply pagination
    const paginatedCycles = cycles.slice(parsedOffset, parsedOffset + parsedLimit);

    res.json({
      success: true,
      data: paginatedCycles,
      pagination: {
        limit: parsedLimit,
        offset: parsedOffset,
        total: cycles.length,
        hasMore: parsedOffset + parsedLimit < cycles.length
      },
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /causal/suggestions - Get causal relationship suggestions
 */
causalRoutes.get('/suggestions', ...entityPermission('read:relationships'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { 
      minConfidence = '0.5',
      limit = '20',
      offset = '0'
    } = req.query;
    
    const parsedMinConfidence = parseFloat(minConfidence as string);
    const parsedLimit = parseInt(limit as string, 10);
    const parsedOffset = parseInt(offset as string, 10);

    if (isNaN(parsedMinConfidence) || parsedMinConfidence < 0 || parsedMinConfidence > 1) {
      throw new ValidationError('Min confidence must be a number between 0 and 1', 'minConfidence', minConfidence);
    }

    if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
      throw new ValidationError('Limit must be a number between 1 and 100', 'limit', limit);
    }
    
    if (isNaN(parsedOffset) || parsedOffset < 0) {
      throw new ValidationError('Offset must be a non-negative number', 'offset', offset);
    }

    const inferenceService = req.container.inferenceService;
    // Get all events first, then use inference service to suggest causal links
    const eventRepository = await graphScopedEventRepository(req);
    const events = await eventRepository.findAll(100); // Get sample of this graph's events
    // Confidence lives on the suggested relationship, not on the suggestion wrapper.
    const suggestions = inferenceService.suggestCausalLinks(events).filter(
      s => s.suggested_relationship.confidence >= parsedMinConfidence
    );

    // Apply pagination
    const paginatedSuggestions = suggestions.slice(parsedOffset, parsedOffset + parsedLimit);

    res.json({
      success: true,
      data: paginatedSuggestions,
      pagination: {
        limit: parsedLimit,
        offset: parsedOffset,
        total: suggestions.length,
        hasMore: parsedOffset + parsedLimit < suggestions.length
      },
      filters: {
        minConfidence: parsedMinConfidence
      },
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /causal/validate - Validate a proposed causal relationship
 */
// Validation only: it dereferences both event ids and writes nothing, so it
// needs the two read permissions rather than a write one.
causalRoutes.post('/validate', ...entityPermission('read:events', 'read:relationships'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { causeEventId, effectEventId, relationship } = req.body;
    
    // Validate required fields
    if (!causeEventId || !effectEventId || !relationship) {
      throw new ValidationError(
        'Missing required fields: causeEventId, effectEventId, and relationship are required',
        undefined,
        req.body,
        ['causeEventId', 'effectEventId', 'relationship'].filter(field => !req.body[field])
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
      warnings: checked.value ? req.container.validationService.validateCausalRelationship(checked.value).warnings : [],
    };

    // The route's own temporal check: the cause may not follow the effect,
    // but it may happen at the same moment. The rule lives in
    // `@/utils/causalOrder`, which every other path uses too.
    if (isTemporalInversion(causeEvent.timestamp, effectEvent.timestamp)) {
      validation.isValid = false;
      validation.errors.push(
        `Cause event ${causeEventId} occurs after effect event ${effectEventId}`
      );
    }

    res.json({
      success: true,
      data: {
        cause: causeEvent.toJSON(),
        effect: effectEvent.toJSON(),
        relationship,
        validation
      },
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /causal/relationships - Get all causal relationships
 */
causalRoutes.get('/relationships', ...entityPermission('read:relationships'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const causalService = await graphScopedCausalService(req);
    const relationships = await causalService.getAllRelationships();

    res.json({
      success: true,
      data: relationships,
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /causal/relationships/:eventId - Get all causal relationships for an event
 *
 * Needs `read:events` as well as `read:relationships`, like `/chain/:eventId`:
 * the answer carries the event itself (#74).
 */
causalRoutes.get('/relationships/:eventId', ...entityPermission('read:relationships', 'read:events'), async (req: Request, res: Response, next: NextFunction) => {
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
        direction
      },
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/**
 * PUT /causal/link - Update a causal link between two events
 */
causalRoutes.put('/link', ...entityPermission('write:relationships'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { causeEventId, effectEventId, relationship } = req.body;
    const linkId = readLinkId(req.body.id);

    // Validate required fields
    if (!causeEventId || !effectEventId) {
      throw new ValidationError(
        'Missing required fields: causeEventId and effectEventId are required',
        undefined,
        req.body,
        ['causeEventId', 'effectEventId'].filter(field => !req.body[field])
      );
    }

    if (!relationship || typeof relationship !== 'object') {
      throw new ValidationError(
        'Relationship updates must be provided as an object',
        'relationship',
        relationship
      );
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
    const updatedRelationship = await causalService.updateCausalLink(causeEventId, effectEventId, {
      weight: relationship.weight,
      confidence: relationship.confidence,
      evidence: readLinkEvidence(relationship.evidence),
      relationship_type: relationship.type || relationship.relationship_type
    }, linkId);

    await req.container.graphWriteVersioningService.recordRelationship(requireGraphId(req), updatedRelationship, 'update');

    res.json({
      success: true,
      data: {
        cause: causeEvent.toJSON(),
        effect: effectEvent.toJSON(),
        relationship: updatedRelationship
      },
      message: 'Causal link updated successfully',
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /causal/link - Remove a causal link between two events
 */
causalRoutes.delete('/link', ...entityPermission('write:relationships'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { causeEventId, effectEventId } = req.body;
    const linkId = readLinkId(req.body.id);

    // Validate required fields
    if (!causeEventId || !effectEventId) {
      throw new ValidationError(
        'Missing required fields: causeEventId and effectEventId are required',
        undefined,
        req.body,
        ['causeEventId', 'effectEventId'].filter(field => !req.body[field])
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

    // Delete the causal link from the request's graph.
    const causalService = await graphScopedCausalService(req);
    const deletedRelationshipId = await causalService.deleteCausalLink(causeEventId, effectEventId, linkId);

    await req.container.graphWriteVersioningService.recordDeletion(requireGraphId(req), 'relationship', deletedRelationshipId);

    res.json({
      success: true,
      message: 'Causal link removed successfully',
      data: {
        // The link that was removed.
        id: deletedRelationshipId,
        cause: causeEvent.toJSON(),
        effect: effectEvent.toJSON()
      },
      requestId: req.requestId
    });
  } catch (error) {
    next(error);
  }
});