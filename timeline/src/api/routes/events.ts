import { readRequestTime, queryInstant } from '../worldDates';
import { Router, Request, Response, NextFunction } from 'express';
import { compareInstants } from '@althistory/calendar';
import { CreateEventRequest, UpdateEventRequest } from '@/models/Event';
import type { EventFilter } from '@/repositories/EventRepository';
import { checkTextLimits, SEARCH_TEXT_LIMIT } from '@/utils/inputLimits';
import { ValidationError, NotFoundError, DatabaseError } from '@/utils/errors';
import { RequestWithContainer, requireGraphId, resolveGraphContext } from '@/api/middleware';
import { entityPermission, mountEntityAccessGuard, mountEntityGraphAccess } from '@/api/entityAuth';
import { restoreDeletedEvent } from '@/services/restoreDeletedEvent';
import { createLogger } from '@/utils/logger';
import { newDateMetadata } from '../worldDates';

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

/** A query parameter given once, as text; `undefined` when absent or empty. */
function queryText(query: Request['query'], name: string): string | undefined {
  const value = query[name];
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new ValidationError(`${name} must be given once, as text`, name, value);
  }
  return value;
}

/** A time bound of the query (`startTime`, `endTime`): an ISO 8601 instant, or a 400. */
function queryBound(query: Request['query'], name: 'startTime' | 'endTime'): Date | undefined {
  const text = queryText(query, name);
  if (text === undefined) return undefined;
  const at = queryInstant(text);
  if (isNaN(at.getTime())) {
    throw new ValidationError(
      `Invalid date format for ${name}: give an ISO 8601 date or date and time, such as 1843-11-20 or 1843-11-20T14:30:00Z`,
      name,
      text
    );
  }
  return at;
}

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
function readEventFilter(query: Request['query']): EventFilter {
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
    ...readTimeBounds(query, { allowEqual: true }),
  };
}

/**
 * A query's `startTime` and `endTime`, either alone or both, as every route
 * that takes a range in its query reads them: ISO 8601, and a start before
 * the end (or at it, with `allowEqual`: the event list's bounds are
 * inclusive). A date alone is its first moment, at either end.
 */
export function readTimeBounds(
  query: Request['query'],
  options: { allowEqual?: boolean } = {}
): { start?: Date; end?: Date } {
  const start = queryBound(query, 'startTime');
  const end = queryBound(query, 'endTime');
  const order = start && end ? compareInstants(start, end) : -1;
  if (order > 0 || (order === 0 && !options.allowEqual)) {
    throw new ValidationError('startTime must be before endTime', 'timeRange', {
      startTime: query.startTime,
      endTime: query.endTime,
    });
  }
  return { ...(start ? { start } : {}), ...(end ? { end } : {}) };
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
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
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
      const { eventRepository: repository } = await req.container.graphScopedRepositories(requireGraphId(req));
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
  }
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
      const filter = readEventFilter(req.query);
      const events = await repository.findMatching(filter, parsedLimit, parsedOffset);
      const totalCount = await repository.countMatching(filter);

      res.json({
        success: true,
        data: events.map((event) => event.toJSON()),
        pagination: {
          limit: parsedLimit,
          offset: parsedOffset,
          total: totalCount,
          hasMore: parsedOffset + parsedLimit < totalCount,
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
      const count = await repository.countMatching(readEventFilter(req.query));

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
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;
      const updates: UpdateEventRequest = req.body;

      if (!id || id.trim().length === 0) {
        throw new ValidationError('Event ID is required', 'id', id);
      }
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

      const { eventRepository: repository } = await req.container.graphScopedRepositories(requireGraphId(req));

      // Check if event exists first
      const existingEvent = await repository.findById(id);
      if (!existingEvent) {
        throw new NotFoundError(`Event with ID ${id} not found`, 'Event', id);
      }
      // A new date replaces what was known of the old one: its precision is the
      // new date's (a world month or year), the one the request's metadata
      // states, or none (a day).
      if (newTimestamp && read) updates.metadata = newDateMetadata(updates.metadata, existingEvent.metadata, read);

      // A new date must not put a cause after its effect, as a new link may not (#59).
      if (newTimestamp && updates.timestamp) {
        const { causalService } = await req.container.graphScopedRepositories(requireGraphId(req));
        await causalService.assertRetimingKeepsCausalOrder(existingEvent, updates.timestamp);
      }

      const updatedEvent = await repository.update(id, updates);

      if (!updatedEvent) {
        throw new DatabaseError('Failed to update event', 'update');
      }

      try {
        // Undone below if it cannot be versioned, so not announced then.
        await req.container.graphWriteVersioningService.recordEvent(requireGraphId(req), updatedEvent, 'update', {
          undoneOnFailure: true,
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
        requestId: req.requestId,
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes('Event validation failed')) {
        next(new ValidationError(error.message, undefined, req.body));
      } else {
        next(error);
      }
    }
  }
);

/**
 * DELETE /events/:id - Delete an event
 */
eventRoutes.delete(
  '/:id',
  ...entityPermission('write:events'),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const { id } = req.params;

      if (!id || id.trim().length === 0) {
        throw new ValidationError('Event ID is required', 'id', id);
      }

      const { eventRepository: repository } = await req.container.graphScopedRepositories(requireGraphId(req));

      // Check if event exists first
      const existingEvent = await repository.findById(id);
      if (!existingEvent) {
        throw new NotFoundError(`Event with ID ${id} not found`, 'Event', id);
      }

      const deleted = await repository.delete(id);

      // Another request deleted it since it was read above.
      if (!deleted) {
        throw new NotFoundError(`Event with ID ${id} not found`, 'Event', id);
      }

      await req.container.graphWriteVersioningService.recordDeletion(requireGraphId(req), 'event', id);

      res.json({
        success: true,
        message: 'Event deleted successfully',
        data: { id },
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * POST /events/:id/restore - Take back an event's deletion: the same id, with
 * its links (see `restoreDeletedEvent`).
 */
eventRoutes.post(
  '/:id/restore',
  ...entityPermission('write:events'),
  async (req: RequestWithContainer, res: Response, next: NextFunction) => {
    try {
      const restored = await restoreDeletedEvent(req.container, requireGraphId(req), req.params.id);
      res.status(201).json({
        success: true,
        data: { ...restored, event: restored.event.toJSON() },
        message: 'Event restored successfully',
        requestId: req.requestId,
      });
    } catch (error) {
      next(error);
    }
  }
);
