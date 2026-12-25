import { queryText, readRequestTime, readTimeBounds } from '../worldDates';
import { Router, Request, Response, NextFunction } from 'express';
import { CreateEventRequest, UpdateEventRequest } from '@/models/Event';
import type { EventFilter } from '@/repositories/EventRepository';
import { checkTextLimits, SEARCH_TEXT_LIMIT } from '@/utils/inputLimits';
import { ValidationError, NotFoundError, DatabaseError } from '@/utils/errors';
import { RequestWithContainer, requireGraphId, resolveGraphContext } from '@/api/middleware';
import { entityPermission, mountEntityAccessGuard, mountEntityGraphAccess } from '@/api/entityAuth';
import { restoreDeletedEvent } from '@/services/restoreDeletedEvent';
import { createLogger } from '@/utils/logger';
import { newDateMetadata } from '../worldDates';
import { assertUpdateBody, graphWrite, placementReaders } from '../entityWrites';
import {
  assertEntityFields,
  assertEventPlacement,
  assertIdNotALinks,
  placedEvent,
  sameValue,
} from '@/services/entityRules';
import { assertIdNotAPressures, keptPressureIds } from '@/services/keptPressures';

const logger = createLogger('EventRoutes');

export const eventRoutes = Router();

// Authentication first (it mounts nothing in local execution; see
// `api/entityAuth.ts`), then the graph scope. Keeping the guard ahead of the
// lookup means a keyless caller is refused with 401 rather than learning from a
// 404 whether a graph exists.
mountEntityAccessGuard(eventRoutes);

// Scope every route in this group to exactly one graph. `resolveGraphContext`
// resolves X-Graph-Id (falling back to the active graph) and attaches the graph
// id; the handlers below read it through the checked `requireGraphId` accessor
// so a routing change that drops the mount fails loudly instead of reading an
// unscoped value.
eventRoutes.use(resolveGraphContext());
// The per-key graph restriction, which these groups did not apply: a key
// issued for one graph could name any graph in `X-Graph-Id`.
mountEntityGraphAccess(eventRoutes);

/** The most names one list filter (`actor`, `target`, `involving`) takes. */
export const MAX_FILTER_NAMES = 100;
/** The longest text `q` searches for: as long as an actor or a target may be. */
export const MAX_SEARCH_TEXT = SEARCH_TEXT_LIMIT;

/**
 * A list filter: the parameter given once (one name) or repeated
 * (`?actor=a&actor=b`, or `actor[]=` as some clients write it), each name
 * text. Each is trimmed, as a stored name is; an empty name is dropped, so
 * `?actor=` is no filter.
 */
function queryList(query: Request['query'], name: string): string[] | undefined {
  const value = query[name];
  if (value === undefined) return undefined;
  const values = Array.isArray(value) ? value : [value];
  if (!values.every((item): item is string => typeof item === 'string')) {
    throw new ValidationError(`${name} must be text, given once or repeated for each name`, name, value);
  }
  // Trimmed, as the names are stored.
  const names = [...new Set(values.map((item) => item.trim()).filter((item) => item !== ''))];
  if (names.length > MAX_FILTER_NAMES) {
    throw new ValidationError(`${name} takes at most ${MAX_FILTER_NAMES} names`, name, names.length);
  }
  return names.length > 0 ? names : undefined;
}

/** The text search `q`, trimmed; `undefined` when absent or blank. */
function querySearch(query: Request['query']): string | undefined {
  const text = queryText(query, 'q')?.trim();
  if (!text) return undefined;
  if (text.length > MAX_SEARCH_TEXT) {
    throw new ValidationError(`q is at most ${MAX_SEARCH_TEXT} characters`, 'q', text.length);
  }
  return text;
}

/**
 * The filters of `GET /events` and `GET /events/stats/count`. Every one given
 * applies, together: an event is listed when its actor is one of `actor`, its
 * target one of `target`, either one of `involving`, its description, actor
 * or target holds `q` (in any case), and it lies within the bounds, either of
 * which may be given alone.
 */
async function readEventFilter(req: Request): Promise<EventFilter> {
  const { query } = req;
  const actors = queryList(query, 'actor');
  const targets = queryList(query, 'target');
  const involving = queryList(query, 'involving');
  const text = querySearch(query);
  return {
    ...(actors ? { actors } : {}),
    ...(targets ? { targets } : {}),
    ...(involving ? { involving } : {}),
    ...(text !== undefined ? { text } : {}),
    // Bounds are inclusive: equal ones are the events at that instant.
    ...(await readTimeBounds(req, { allowEqual: true })),
  };
}

/** A list filter as the request gave it: null for none, the name given once, or the names. */
function echoList(query: Request['query'], name: string): string | string[] | null {
  const names = queryList(query, name);
  return names === undefined ? null : names.length === 1 ? names[0]! : names;
}

/** The filters a list echoes back, as the request gave them (`null` where it gave none). */
function echoFilters(query: Request['query']) {
  const startTime = queryText(query, 'startTime') ?? null;
  const endTime = queryText(query, 'endTime') ?? null;
  return {
    actor: echoList(query, 'actor'),
    target: echoList(query, 'target'),
    involving: echoList(query, 'involving'),
    q: querySearch(query) ?? null,
    timeRange: startTime !== null || endTime !== null ? { startTime, endTime } : null,
  };
}

/** The most entries a page of `GET /events` or `GET /events/stats/actors` holds. */
const MAX_PAGE = 1000;

/** The most periods `GET /events/stats/periods` counts, and how many when none are asked for. */
export const MAX_PERIODS = 1000;
const DEFAULT_PERIODS = 100;

/** Whether a flag of the query is set; anything but `true` or `false` is refused. */
function queryFlag(query: Request['query'], name: string): boolean {
  const text = queryText(query, name);
  if (text === undefined || text === 'false') return false;
  if (text === 'true') return true;
  throw new ValidationError(`${name} is true or false`, name, text);
}

/** The fields of an event an update can change. */
const EVENT_FIELDS = ['description', 'actor', 'target', 'timestamp', 'metadata'] as const;

/** A page's `limit` (1 to 1000, `fallback` when absent) and `offset` (0 or more). */
function readPage(query: Request['query'], fallback: number): { limit: number; offset: number } {
  const { limit = String(fallback), offset = '0' } = query;
  const parsedLimit = parseInt(limit as string, 10);
  const parsedOffset = parseInt(offset as string, 10);
  if (isNaN(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_PAGE) {
    throw new ValidationError(`Limit must be a number between 1 and ${MAX_PAGE}`, 'limit', limit);
  }
  if (isNaN(parsedOffset) || parsedOffset < 0) {
    throw new ValidationError('Offset must be a non-negative number', 'offset', offset);
  }
  return { limit: parsedLimit, offset: parsedOffset };
}

/**
 * POST /events - Create a new event
 */
eventRoutes.post(
  '/',
  ...entityPermission('write:events'),
  graphWrite(async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const eventData: CreateEventRequest = req.body;

      // Validate required fields
      if (!eventData.description || !eventData.actor || !eventData.target || !eventData.timestamp) {
        throw new ValidationError(
          'Missing required fields: description, actor, target, and timestamp are required',
          undefined,
          eventData,
          ['description', 'actor', 'target', 'timestamp'].filter(
            (field) => !eventData[field as keyof CreateEventRequest]
          )
        );
      }
      checkTextLimits(eventData, ['description', 'actor', 'target']);
      assertEntityFields(eventData, { isNew: true });

      // ISO 8601, or in a graph with world calendars a date in the world's
      // notation or as fields; a month or a year alone records its precision.
      const graphId = requireGraphId(req);
      const calendarOf = async () => (await req.container.graphRepository.findById(graphId))?.calendar;
      const time = await readRequestTime(eventData.timestamp, 'timestamp', calendarOf);
      eventData.timestamp = time.date;
      // As an update reads it: the date's precision (and calendar), or one the
      // request states with an ISO date; a day in the world's notation states its own.
      const dated = newDateMetadata(eventData.metadata, undefined, {
        precision: time.precision ?? 'day',
        calendar: time.calendar,
      });
      if (eventData.metadata !== undefined || Object.keys(dated).length > 0) eventData.metadata = dated;

      // Repositories bound to this request's graph; never the global store.
      const {
        eventRepository: repository,
        arcRepository,
        causalService,
      } = await req.container.graphScopedRepositories(requireGraphId(req));
      await assertIdNotALinks(eventData.id, causalService);
      await assertIdNotAPressures(eventData.id, keptPressureIds(req.container.graphRepository, requireGraphId(req)));
      // An arc it names must be one of the graph's, and hold its date.
      await assertEventPlacement(placementReaders(req, arcRepository), placedEvent(eventData));
      const event = await repository.create(eventData);

      // Mirror the write into the active graph's version store so version history
      // and ExportService see UI-created events (not only imported ones).
      try {
        // Undone below if it cannot be versioned, so not announced then.
        await req.container.graphWriteVersioningService.recordEvent(requireGraphId(req), event, 'create', {
          undoneOnFailure: true,
        });
      } catch (versionError) {
        try {
          await repository.delete(event.id);
        } catch (rollbackError) {
          logger.error('Compensating rollback failed for created event', {
            eventId: event.id,
            rollbackError,
          });
          req.container.graphWriteVersioningService.announceNotVersioned(
            requireGraphId(req),
            'create',
            'event',
            event.id,
            { description: event.description }
          );
        }
        throw versionError;
      }

      res.status(201).json({
        success: true,
        data: event.toJSON(),
        message: 'Event created successfully',
        requestId: req.requestId,
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes('Event validation failed')) {
        next(new ValidationError(error.message, undefined, req.body));
      } else {
        next(error);
      }
    }
  })
);

/**
 * GET /events - Get events with optional filtering
 */
eventRoutes.get(
  '/',
  ...entityPermission('read:events'),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      // Repositories bound to this request's graph; never the global store.
      const { eventRepository: repository } = await req.container.graphScopedRepositories(requireGraphId(req));

      const { limit: parsedLimit, offset: parsedOffset } = readPage(req.query, 50);
      const spread = queryFlag(req.query, 'spread');
      if (spread && parsedOffset > 0) {
        throw new ValidationError('spread takes events from the whole of what matches: it has no offset', 'offset');
      }
      const filter = await readEventFilter(req);
      const { events, total: totalCount } = spread
        ? await repository.findSpread(filter, parsedLimit)
        : {
            events: await repository.findMatching(filter, parsedLimit, parsedOffset),
            total: await repository.countMatching(filter),
          };

      res.json({
        success: true,
        data: events.map((event) => event.toJSON()),
        pagination: {
          limit: parsedLimit,
          offset: parsedOffset,
          total: totalCount,
          // A spread sample is not a page of a list: no offset reads on from it.
          hasMore: !spread && parsedOffset + parsedLimit < totalCount,
        },
        filters: echoFilters(req.query),
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /events/stats/count - Get total count of events with optional filters
 */
eventRoutes.get(
  '/stats/count',
  ...entityPermission('read:events'),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { eventRepository: repository } = await req.container.graphScopedRepositories(requireGraphId(req));
      const count = await repository.countMatching(await readEventFilter(req));

      res.json({
        success: true,
        data: { count },
        filters: echoFilters(req.query),
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /events/stats/periods - How many events each of `periods` equal
 * stretches of the history holds, with the filters of the list: what a
 * timeline draws of a history it has not loaded.
 */
eventRoutes.get(
  '/stats/periods',
  ...entityPermission('read:events'),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const asked = queryText(req.query, 'periods') ?? String(DEFAULT_PERIODS);
      const periods = Number(asked);
      if (!Number.isInteger(periods) || periods < 1 || periods > MAX_PERIODS) {
        throw new ValidationError(`periods must be a whole number between 1 and ${MAX_PERIODS}`, 'periods', asked);
      }
      const { eventRepository: repository } = await req.container.graphScopedRepositories(requireGraphId(req));
      const counted = await repository.periodCounts(await readEventFilter(req), periods);

      res.json({
        success: true,
        data: {
          total: counted.total,
          first: counted.first?.toISOString() ?? null,
          last: counted.last?.toISOString() ?? null,
          periods: counted.periods.map(({ start, end, count }) => ({
            start: start.toISOString(),
            end: end.toISOString(),
            count,
          })),
        },
        filters: echoFilters(req.query),
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /events/stats/actors - The names the graph's events give as actor or
 * target, the most involved first: how many events each is in, on which
 * side, and the first and last of them. `q` keeps the names that hold it,
 * `name` (repeatable) those exactly named: one actor's own entry.
 */
eventRoutes.get(
  '/stats/actors',
  ...entityPermission('read:events'),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { limit, offset } = readPage(req.query, 100);
      const text = querySearch(req.query);
      const names = queryList(req.query, 'name');
      const { eventRepository: repository } = await req.container.graphScopedRepositories(requireGraphId(req));
      const { actors, total } = await repository.actorSummary({
        limit,
        offset,
        ...(text ? { text } : {}),
        ...(names ? { names } : {}),
      });

      res.json({
        success: true,
        data: actors,
        pagination: { limit, offset, total, hasMore: offset + limit < total },
        filters: { q: text ?? null, name: echoList(req.query, 'name') },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /events/:id - Get a specific event by ID
 */
eventRoutes.get(
  '/:id',
  ...entityPermission('read:events'),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;

      if (!id || id.trim().length === 0) {
        throw new ValidationError('Event ID is required', 'id', id);
      }

      const { eventRepository: repository } = await req.container.graphScopedRepositories(requireGraphId(req));
      const event = await repository.findById(id);

      if (!event) {
        throw new NotFoundError(`Event with ID ${id} not found`, 'Event', id);
      }

      res.json({
        success: true,
        data: event.toJSON(),
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * PUT /events/:id - Update an existing event
 */
eventRoutes.put(
  '/:id',
  ...entityPermission('write:events'),
  graphWrite(async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;
      const updates: UpdateEventRequest = req.body;

      if (!id || id.trim().length === 0) {
        throw new ValidationError('Event ID is required', 'id', id);
      }
      assertUpdateBody(updates, EVENT_FIELDS);
      checkTextLimits(updates, ['description', 'actor', 'target']);

      // Read as on create; a world date at month or year precision records it.
      let read: { precision: 'day' | 'month' | 'year'; calendar?: string } | undefined;
      const newTimestamp = updates.timestamp !== undefined && updates.timestamp !== null;
      if (newTimestamp) {
        const graphId = requireGraphId(req);
        const time = await readRequestTime(
          updates.timestamp,
          'timestamp',
          async () => (await req.container.graphRepository.findById(graphId))?.calendar
        );
        updates.timestamp = time.date;
        read = { precision: time.precision ?? 'day', calendar: time.calendar };
      }

      const { eventRepository: repository, arcRepository } = await req.container.graphScopedRepositories(
        requireGraphId(req)
      );

      // Check if event exists first
      const existingEvent = await repository.findById(id);
      if (!existingEvent) {
        throw new NotFoundError(`Event with ID ${id} not found`, 'Event', id);
      }
      assertEntityFields(updates, { isNew: false, existing: existingEvent.metadata });
      // A new date replaces what was known of the old one: its precision is the
      // new date's (a world month or year), the one the request's metadata
      // states, or none (a day).
      if (newTimestamp && read) updates.metadata = newDateMetadata(updates.metadata, existingEvent.metadata, read);

      // A new date must not put a cause after its effect, as a new link may not (#59).
      if (newTimestamp && updates.timestamp) {
        const { causalService } = await req.container.graphScopedRepositories(requireGraphId(req));
        await causalService.assertRetimingKeepsCausalOrder(existingEvent, updates.timestamp, updates.metadata);
      }

      // Nothing it holds would change: no write, and no version that says one was made. Unless its record in the
      // version history is damaged, which an edit writes anew.
      if (
        EVENT_FIELDS.every((field) => sameValue(updates[field] ?? existingEvent[field], existingEvent[field])) &&
        !(await req.container.graphWriteVersioningService.isDamaged(requireGraphId(req), 'event', id))
      ) {
        res.json({
          success: true,
          data: existingEvent.toJSON(),
          message: 'Nothing to change: the event already holds these values',
          requestId: req.requestId,
        });
        return;
      }

      // Nor may a new date, or a new arc, leave it outside the arc it is in.
      await assertEventPlacement(
        placementReaders(req, arcRepository),
        placedEvent({
          id,
          description: updates.description ?? existingEvent.description,
          timestamp: updates.timestamp ?? existingEvent.timestamp,
          metadata: updates.metadata ?? existingEvent.metadata,
        }),
        placedEvent(existingEvent)
      );

      const updatedEvent = await repository.update(id, updates);

      if (!updatedEvent) {
        throw new DatabaseError('Failed to update event', 'update');
      }

      const warnings: string[] = [];
      try {
        // Undone below if it cannot be versioned, so not announced then.
        await req.container.graphWriteVersioningService.recordEvent(requireGraphId(req), updatedEvent, 'update', {
          undoneOnFailure: true,
          before: existingEvent,
          warnings,
        });
      } catch (versionError) {
        try {
          await repository.update(id, existingEvent);
        } catch (rollbackError) {
          logger.error('Compensating rollback failed for updated event', {
            eventId: id,
            rollbackError,
          });
          req.container.graphWriteVersioningService.announceNotVersioned(requireGraphId(req), 'update', 'event', id, {
            description: updatedEvent.description,
          });
        }
        throw versionError;
      }

      res.json({
        success: true,
        data: updatedEvent.toJSON(),
        message: 'Event updated successfully',
        ...(warnings.length > 0 ? { warnings } : {}),
        requestId: req.requestId,
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes('Event validation failed')) {
        next(new ValidationError(error.message, undefined, req.body));
      } else {
        next(error);
      }
    }
  })
);

/**
 * DELETE /events/:id - Delete an event
 */
eventRoutes.delete(
  '/:id',
  ...entityPermission('write:events'),
  graphWrite(async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;

      if (!id || id.trim().length === 0) {
        throw new ValidationError('Event ID is required', 'id', id);
      }

      const { eventRepository: repository, causalService } = await req.container.graphScopedRepositories(
        requireGraphId(req)
      );

      // One that only the version head names (its record was damaged when the live store was last rebuilt) can go too.
      const versioning = req.container.graphWriteVersioningService;
      const headOnly = !(await repository.findById(id));
      if (headOnly && !(await versioning.headNames(requireGraphId(req), 'event', id))) {
        throw new NotFoundError(`Event with ID ${id} not found`, 'Event', id);
      }

      // What the version needs of the head is read before anything is deleted.
      const record = await versioning.planDeletion(requireGraphId(req), 'event', id, {
        liveLinks: async () =>
          (await causalService.getAllRelationships())
            .filter((link) => link.cause_event_id === id || link.effect_event_id === id)
            .flatMap((link) => (link.id ? [link.id] : [])),
      });
      // Another request may have deleted it since it was read above.
      if (!headOnly && !(await repository.delete(id))) {
        throw new NotFoundError(`Event with ID ${id} not found`, 'Event', id);
      }

      await record();

      res.json({
        success: true,
        message: 'Event deleted successfully',
        data: { id },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  })
);

/**
 * POST /events/:id/restore - Take back an event's deletion: the same id, with
 * its links (see `restoreDeletedEvent`).
 */
eventRoutes.post(
  '/:id/restore',
  ...entityPermission('write:events'),
  graphWrite(async (req: RequestWithContainer, res: Response) => {
    const restored = await restoreDeletedEvent(req.container, requireGraphId(req), req.params.id);
    res.status(201).json({
      success: true,
      data: { ...restored, event: restored.event.toJSON() },
      message: 'Event restored successfully',
      requestId: req.requestId,
    });
  })
);
