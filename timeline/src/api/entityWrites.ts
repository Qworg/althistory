/**
 * What the routes that write one event, arc or link share: their turn on the
 * graph, and the shape of an update's body.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ValidationError } from '@/utils/errors';
import { calendarMark, withGraphWrite } from '@/utils/graphWriteLock';
import { momentText } from '@/services/ArcHierarchyService';
import type { PlacementReaders } from '@/services/entityRules';
import { type RequestWithContainer, requireGraphId } from './middleware';
import { assertCalendarAsRead, givesInstants, requestCalendar } from './worldDates';

type Handler = (req: Request, res: Response, next: NextFunction) => Promise<unknown>;

/**
 * Run a write as the only one on the request's graph, from its first read
 * to its answer (`withGraphWrite`): what it checks is still so when it writes.
 * Where the body gives instants, it is refused if the graph's calendars are
 * not those they were read with: changed while it waited its turn, or since
 * the client read the graph (`X-Graph-Calendar`).
 */
export async function inTurnOnGraph<T>(req: Request, write: () => Promise<T>): Promise<T> {
  const graphId = requireGraphId(req);
  const dated = givesInstants(req.body);
  return withGraphWrite(
    graphId,
    async () => {
      // The graph may have been deleted while the request waited for its turn.
      await (req as RequestWithContainer).container.graphService.requireGraph(graphId);
      if (dated) await assertCalendarAsRead(req);
      return write();
    },
    dated ? { datesReadAt: calendarMark(graphId) } : {}
  );
}

/** A route's handler, run as `inTurnOnGraph` runs a write. */
export function graphWrite(handler: Handler): RequestHandler {
  return (req, res, next) => {
    void (async () => {
      try {
        await inTurnOnGraph(req, () => handler(req, res, next));
      } catch (error) {
        next(error);
      }
    })();
  };
}

/** Fields every read answers with and no update writes: a client may send an entity back as it got it. */
const READ_ONLY = ['id', 'graphId', 'created_at', 'updated_at', 'timestamp_ms', 'start_time_ms', 'end_time_ms'];

/**
 * Refuse an update whose body is not an object, or names none of the fields
 * the entity has: nothing would change, and it used to answer that something
 * had. An empty object, or one of `null`s, is an update of nothing.
 */
export function assertUpdateBody(body: unknown, fields: readonly string[]): void {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ValidationError('The body must be an object of the fields to change', undefined, body);
  }
  const given = Object.keys(body);
  const unknown = given.filter((name) => !fields.includes(name) && !READ_ONLY.includes(name));
  // A misplaced `confidence` is refused by `assertConfidence` with a message
  // saying where it belongs, even when it is the only field in the body.
  if (unknown.length > 0 && !given.some((name) => fields.includes(name) || name === 'confidence')) {
    throw new ValidationError(
      `Nothing to update: ${unknown.join(', ')} ${unknown.length === 1 ? 'is not a field' : 'are not fields'} that can be changed (${fields.join(', ')})`,
      unknown[0]
    );
  }
}

/** What the shared placement rule reads for a request (`assertEventPlacement`). */
export function placementReaders(req: Request, arcRepository: PlacementReaders['arcRepository']): PlacementReaders {
  return { arcRepository, when: async () => momentText(await requestCalendar(req)) };
}
