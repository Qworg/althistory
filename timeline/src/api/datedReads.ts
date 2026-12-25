/**
 * What calendars the dates of an answer are in.
 *
 * A date is answered as an instant, which a reader shows in the calendars it
 * has for the graph. After a change that kept the dates as they are written,
 * the same event is at another instant: shown in the calendars from before, it
 * would be another date. So every scoped read says which calendars its
 * instants are of (`X-Graph-Calendar`, the header a write names them with),
 * and a reader that has others reads the graph again.
 */

import type { Request, Response } from 'express';
import { calendarStamp, storedCalendarSet } from '@althistory/calendar';
import { calendarMark, calendarsAreChanging, calendarsSettled } from '@/utils/graphWriteLock';
import { CALENDAR_HEADER } from './worldDates';

/** Said when the calendars changed while the answer was made: its dates may be of either. */
export const CALENDARS_CHANGING = 'changing';

/**
 * Name the calendars of the dates a read is about to give. A read that comes
 * while they are changed waits until the dates have followed.
 */
export async function stampDatedRead(
  req: Request,
  res: Response,
  graphId: string,
  calendarOf: () => Promise<unknown>
): Promise<void> {
  // A version keeps the calendars it had, and says them itself.
  if (req.method !== 'GET' || req.query.version !== undefined) return;
  await calendarsSettled(graphId);
  const mark = calendarMark(graphId);
  const stamp = calendarStamp(storedCalendarSet(await calendarOf()));
  const writeHead = res.writeHead.bind(res) as (...args: unknown[]) => Response;
  // As the answer leaves: the change may have come while it was made.
  res.writeHead = ((...args: unknown[]) => {
    const changed = calendarMark(graphId) !== mark || calendarsAreChanging(graphId);
    if (!res.headersSent) res.setHeader(CALENDAR_HEADER, changed ? CALENDARS_CHANGING : stamp);
    return writeHead(...args);
  }) as typeof res.writeHead;
}
