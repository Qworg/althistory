/**
 * What the routes that write one event, arc or link share: their turn on the
 * graph, and the shape of an update's body.
 */

import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ValidationError } from '@/utils/errors';
import { calendarMark, withGraphWrite } from '@/utils/graphWriteLock';
import { momentText } from '@/services/ArcHierarchyService';
import type { PlacementReaders } from '@/services/entityRules';
import { requireGraphId } from './middleware';
import { assertCalendarAsRead, givesInstants, requestCalendar } from './worldDates';

type Handler = (req: Request, res: Response, next: NextFunction) => Promise<unknown>;

/**
 * A request's write as the only one on its graph (`withGraphWrite`). Where its
 * body gives instants, it is refused if the graph's calendars are not those
 * they were read with: changed while it waited its turn, or since the client
 * read the graph (`X-Graph-Calendar`).
 */
export async function dateSafeWrite<T>(req: Request, write: () => Promise<T>): Promise<T> {
  const graphId = requireGraphId(req);
  if (!givesInstants(req.body)) return withGraphWrite(graphId, write);
  const datesReadAt = calendarMark(graphId);
  return withGraphWrite(
    graphId,
    async () => {
      await assertCalendarAsRead(req);
      return write();
    },
    { datesReadAt }
  );
}

/**
 * A handler run as the only write on the request's graph, from its first read
 * to its answer (`withGraphWrite`): what it checks is still so when it writes.
 */
export function graphWrite(handler: Handler): RequestHandler {
  return (req, res, next) => {
    void (async () => {
      try {
        await dateSafeWrite(req, () => handler(req, res, next));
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
  if (unknown.length > 0 && !given.some((name) => fields.includes(name))) {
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
