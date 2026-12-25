/**
 * How many whole graphs are read from the version store at once.
 *
 * Such a read opens a file for each record and holds them all in memory, so
 * sixty requests for a large graph's data at once took the server's memory and
 * every other request's time. The next waits its turn, in the order they came.
 * A request that runs out of time gives its place in the queue up.
 */

import { currentSignal } from './requestBudget';

export const WHOLE_READS_AT_ONCE = 4;
/** A read of fewer records than this does not count. */
export const WHOLE_READ_FROM = 200;

let reading = 0;
const waiting: Array<() => void> = [];

function release(): void {
  reading--;
  waiting.shift()?.();
}

async function takePlace(): Promise<void> {
  if (reading < WHOLE_READS_AT_ONCE) {
    reading++;
    return;
  }
  const signal = currentSignal();
  await new Promise<void>((resolve, reject) => {
    const begin = (): void => {
      signal?.removeEventListener('abort', leave);
      reading++;
      resolve();
    };
    const leave = (): void => {
      waiting.splice(waiting.indexOf(begin), 1);
      reject(signal!.reason);
    };
    if (signal?.aborted) return reject(signal.reason);
    signal?.addEventListener('abort', leave, { once: true });
    waiting.push(begin);
  });
}

/** Run a read of `records` records from the version store when there is a place for it. It must not begin another inside. */
export async function withWholeReadSlot<T>(records: number, read: () => Promise<T>): Promise<T> {
  if (records < WHOLE_READ_FROM) return read();
  await takePlace();
  try {
    return await read();
  } finally {
    release();
  }
}
