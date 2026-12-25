/**
 * How many whole graphs are read from the version store at once.
 *
 * Such a read opens a file for each record and holds them all in memory, so
 * sixty requests for a large graph's data at once took the server's memory and
 * every other request's time. The next waits its turn, in the order they came.
 * `TaskSlots` says who gives their place in the queue up.
 */

import { TaskSlots } from './taskSlots';

export const WHOLE_READS_AT_ONCE = 4;
/** A read of fewer records than this does not count. */
export const WHOLE_READ_FROM = 200;

const places = new TaskSlots(WHOLE_READS_AT_ONCE);

/** Run a read of `records` records from the version store when there is a place for it. It must not begin another inside. */
export async function withWholeReadSlot<T>(records: number, read: () => Promise<T>): Promise<T> {
  return records < WHOLE_READ_FROM ? read() : places.run(read);
}
