/**
 * Suggestion API routes for rule-based recommendations
 */

import { Router, Response, RequestHandler } from 'express';
import { sendError } from '@/api/errorResponse';
import {
  AuthenticatedRequest,
  authenticate,
  requireAuth,
  rateLimit,
  requireGraphId,
  resolveGraphContext,
  authorizeGraphAccess,
  authorize,
  asyncHandler,
} from '../middleware';
import { decidedPairs } from './causal';
import { Event } from '@/models/Event';
import type {
  ArcClusterEvent,
  ArcSuggestion,
  CausalRelationshipRef,
  CompletenessEvent,
  CompletenessResponse,
} from '@/services/InferenceService';
import { bodyInstant, requestCalendar } from '../worldDates';
import { type WorldCalendarSet, unreadDateReason } from '@althistory/calendar';
import { ValidationError } from '@/utils/errors';

/** An event's date, read with the graph's calendars as every door reads it; refused (400) when it names none. */
function eventTime(value: unknown, calendar: WorldCalendarSet | undefined): Date {
  const at = bodyInstant(value, calendar);
  if (Number.isNaN(at.getTime())) {
    const reason =
      typeof value === 'string' ? unreadDateReason(calendar, value) : 'a date is text or milliseconds since 1970.';
    throw new ValidationError(`An event's timestamp: ${reason}`, 'timestamp', value);
  }
  return at;
}

export const suggestRoutes = Router();

interface RelationshipSuggestionRequest {
  events?: Array<{
    id: string;
    description: string;
    actor: string;
    target: string;
    timestamp: string;
  }>;
  options?: {
    minConfidence?: number;
    maxSuggestions?: number;
    includeIndirect?: boolean;
  };
}

interface ArcSuggestionRequest {
  events?: Array<{
    id: string;
    description: string;
    actor: string;
    target: string;
    timestamp: string;
  }>;
  options?: {
    minClusterSize?: number;
    temporalWindow?: string; // ISO duration format, e.g., 'P30D' for 30 days
  };
}

/**
 * Get relationship suggestions
 * POST /api/suggest/relationships
 * Requires read:events permission
 */
suggestRoutes.post(
  '/relationships',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('read:events') as RequestHandler,
  rateLimit() as RequestHandler,
  resolveGraphContext(),
  authorizeGraphAccess((req) => requireGraphId(req)) as RequestHandler,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    // The events' dates, read with the graph's calendars as every door reads them.
    const calendar = await requestCalendar(req);
    try {
      const request = req.body as RelationshipSuggestionRequest;
      const options = request.options || {};

      let events: Event[] = [];
      let exclude: ((causeId: string, effectId: string) => boolean) | undefined;

      // Get events from request or from graph
      if (request.events && request.events.length > 0) {
        events = request.events.map(
          (e) =>
            new Event({
              id: e.id,
              description: e.description,
              actor: e.actor,
              target: e.target,
              timestamp: eventTime(e.timestamp, calendar),
            })
        );
      } else {
        const { eventRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
        // What the graph already decided is not suggested again, as in GET /causal/suggestions.
        exclude = await decidedPairs(req);
        const allEvents = await eventRepository.findAll();
        events = allEvents.map(
          (e) =>
            new Event({
              id: e.id,
              description: e.description,
              actor: e.actor,
              target: e.target,
              timestamp: eventTime(e.timestamp, calendar),
            })
        );
      }

      // The filtering and the mapping live in InferenceService; the route
      // passes the options through and returns the result, which is the
      // response body.
      // `truncated`: the graph is dense enough that the scan stopped at its
      // pair budget, so better suggestions may lie among the pairs it skipped.
      const { suggestions, truncated } = req.container.inferenceService.rankRelationships(
        events,
        { ...options, exclude },
        calendar
      );

      res.json({ suggestions, truncated });
    } catch (error) {
      // A date that names no instant is the caller's to fix (400), not a failure here.
      if (error instanceof ValidationError) throw error;
      console.error('[Suggest] Error getting relationship suggestions:', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to get relationship suggestions');
    }
  })
);

/**
 * Get arc suggestions (event clustering)
 * POST /api/suggest/arcs
 * Requires read:events permission
 */
suggestRoutes.post(
  '/arcs',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('read:events') as RequestHandler,
  rateLimit() as RequestHandler,
  resolveGraphContext(),
  authorizeGraphAccess((req) => requireGraphId(req)) as RequestHandler,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    // The events' dates, read with the graph's calendars as every door reads them.
    const calendar = await requestCalendar(req);
    try {
      const request = req.body as ArcSuggestionRequest;
      const options = request.options || {};
      const minClusterSize = options.minClusterSize || 3;
      const temporalWindowDays = parseTemporalWindow(options.temporalWindow) || 30;

      let events: ArcClusterEvent[] = [];

      // Get events from request or from graph
      if (request.events && request.events.length > 0) {
        events = request.events.map((e) => ({
          id: e.id,
          description: e.description,
          actor: e.actor,
          target: e.target,
          timestamp: eventTime(e.timestamp, calendar),
        }));
      } else {
        const { eventRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
        const allEvents = await eventRepository.findAll();
        events = allEvents.map((e) => ({
          id: e.id,
          description: e.description,
          actor: e.actor,
          target: e.target,
          timestamp: eventTime(e.timestamp, calendar),
        }));
      }

      if (events.length < minClusterSize) {
        return res.json({ suggestions: [] });
      }

      // Cluster events by temporal proximity. The algorithm lives in
      // InferenceService, and its result IS the response body for this route
      // (the service's type is the wire format). The route does not map it.
      const suggestions: ArcSuggestion[] = req.container.inferenceService.clusterEventsIntoArcs(
        events,
        temporalWindowDays,
        minClusterSize,
        calendar
      );

      res.json({ suggestions });
    } catch (error) {
      // A date that names no instant is the caller's to fix (400), not a failure here.
      if (error instanceof ValidationError) throw error;
      console.error('[Suggest] Error getting arc suggestions:', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to get arc suggestions');
    }
  })
);

/**
 * Get completeness analysis
 * POST /api/suggest/completeness
 * Requires read:events permission
 */
suggestRoutes.post(
  '/completeness',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('read:events') as RequestHandler,
  rateLimit() as RequestHandler,
  resolveGraphContext(),
  authorizeGraphAccess((req) => requireGraphId(req)) as RequestHandler,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    // The events' dates, read with the graph's calendars as every door reads them.
    const calendar = await requestCalendar(req);
    try {
      // Read from the graph this request is scoped to. The scoped repository
      // is bound to that graph's store, so the read cannot leak across graphs.
      const { eventRepository, causalService } = await req.container.graphScopedRepositories(requireGraphId(req));
      const events = await eventRepository.findAll();

      // Get all causal relationships by checking causal chains
      const relationships: CausalRelationshipRef[] = [];

      // Use findCausalChain to get relationships
      const eventEntities = events.map(
        (e) =>
          new Event({
            id: e.id,
            description: e.description,
            actor: e.actor,
            target: e.target,
            timestamp: eventTime(e.timestamp, calendar),
          })
      );

      for (const event of eventEntities) {
        try {
          const chains = await causalService.findCausalChain(event, 1);
          for (const chain of chains) {
            // chain.events is an array of event IDs (strings)
            if (chain.events.length > 1) {
              relationships.push({
                cause_event_id: chain.events[0],
                effect_event_id: chain.events[1],
              });
            }
          }
        } catch {
          // Ignore errors for individual events
        }
      }

      // Convert events to the format expected by the completeness analysis
      const eventsForAnalysis: CompletenessEvent[] = events.map((e) => ({
        id: e.id,
        description: e.description,
        actor: e.actor,
        target: e.target,
        timestamp: eventTime(e.timestamp, calendar).toISOString(),
      }));

      const response: CompletenessResponse = req.container.inferenceService.analyzeCompleteness(
        eventsForAnalysis,
        relationships,
        calendar
      );

      res.json(response);
    } catch (error) {
      // A date that names no instant is the caller's to fix (400), not a failure here.
      if (error instanceof ValidationError) throw error;
      console.error('[Suggest] Error analyzing completeness:', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to analyze completeness');
    }
  })
);

/**
 * Get pressure analysis for events
 * POST /api/suggest/pressures
 * Requires read:events permission
 */
suggestRoutes.post(
  '/pressures',
  authenticate as RequestHandler,
  requireAuth as RequestHandler,
  authorize('read:events') as RequestHandler,
  rateLimit() as RequestHandler,
  resolveGraphContext(),
  authorizeGraphAccess((req) => requireGraphId(req)) as RequestHandler,
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    // The events' dates, read with the graph's calendars as every door reads them.
    const calendar = await requestCalendar(req);
    try {
      const request = req.body as { events?: unknown[] };

      let events: Event[] = [];

      // Get events from request or from graph
      if (request.events && request.events.length > 0) {
        events = (
          request.events as Array<{
            id: string;
            description: string;
            actor: string;
            target: string;
            timestamp: string;
          }>
        ).map(
          (e) =>
            new Event({
              id: e.id,
              description: e.description,
              actor: e.actor,
              target: e.target,
              timestamp: eventTime(e.timestamp, calendar),
            })
        );
      } else {
        const { eventRepository } = await req.container.graphScopedRepositories(requireGraphId(req));
        const allEvents = await eventRepository.findAll();
        events = allEvents.map(
          (e) =>
            new Event({
              id: e.id,
              description: e.description,
              actor: e.actor,
              target: e.target,
              timestamp: eventTime(e.timestamp, calendar),
            })
        );
      }

      if (events.length < 2) {
        return res.json({ pressures: [] });
      }

      // Use inference service to analyze pressures
      const inferenceService = req.container.inferenceService;
      const pressures = inferenceService.analyzeEventClusters(events, calendar);

      res.json({
        pressures: pressures.map((p) => ({
          description: p.description,
          confidence_score: p.confidence_score,
          pressure_type: p.pressure_type,
          evidence: p.evidence,
        })),
      });
    } catch (error) {
      // A date that names no instant is the caller's to fix (400), not a failure here.
      if (error instanceof ValidationError) throw error;
      console.error('[Suggest] Error analyzing pressures:', error);
      sendError(req, res, 500, 'INTERNAL_ERROR', 'Failed to analyze pressures');
    }
  })
);

// Helper functions

function parseTemporalWindow(window?: string): number | null {
  if (!window) return null;

  // Parse ISO 8601 duration format (e.g., 'P30D' for 30 days)
  const match = window.match(/^P(\d+)D$/i);
  if (match) {
    return parseInt(match[1], 10);
  }

  // Also accept simple number (days)
  const days = parseInt(window, 10);
  if (!isNaN(days)) {
    return days;
  }

  return null;
}
