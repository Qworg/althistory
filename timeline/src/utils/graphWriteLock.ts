/**
 * One write to a graph at a time.
 *
 * A write is several steps with awaits between them: it reads what it is
 * judged against (the events a link joins, the parent an arc names), writes
 * the live store, then records a version. Two writes to one graph that ran at
 * once could each pass their check and then undo what the other relied on: a
 * link created while its event was being deleted stayed in the version head
 * with nothing at its end, and the graph's own export could not be imported.
 *
 * `withGraphWrite` runs a whole write -- check, live write, version -- as the
 * only one on its graph; others wait their turn, in the order they came.
 * Different graphs do not wait for each other, and reads never do.
 *
 * It is re-entrant: work a write does inside its turn (a merge that then
 * rebuilds the live store) runs at once. What a write starts and leaves
 * running past its turn (a job) does not count as inside it: it waits like
 * any other.
 *
 * A request does not wait for ever, and its wait is not its work: its time
 * budget stands still while it waits, and after `GRAPH_WRITE_WAIT_MS` it is
 * answered 503 `GRAPH_BUSY` with a `Retry-After`, having saved nothing. A
 * request whose client is gone gives its place up. Work with nobody waiting
 * on it (a job, the CLI) waits as long as it takes, and so does a request that
 * has saved something already (a simulation past its first step): "nothing was
 * saved" would be false, and stopping would leave its work half done.
 *
 * A change of the graph's calendars is a write like any other, and moves what
 * its dates mean: a write that read a date into an instant before its turn
 * says when (`datesReadAt`), and is refused if the calendars changed since.
 *
 * The lock is per process, as the version store's own is; the
 * deployment is one replica (`CLOUD_SINGLE_REPLICA_STATE`).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { loadConfig } from './config';
import { CalendarChangedError, GraphBusyError } from './errors';
import { assertGraphNotGone } from './graphReaders';
import { type RequestBudget, checkpoint, currentBudget } from './requestBudget';

/** A turn on one graph; `active` until the write that holds it ends. */
interface Turn {
  readonly graphId: string;
  active: boolean;
  /** The turn this one was taken within, on another graph. */
  readonly outer?: Turn;
}

const held = new AsyncLocalStorage<Turn>();
/** The end of each graph's queue: settles (never rejects) when the last write in it ends. */
const tails = new Map<string, Promise<void>>();

/** For a test that plays a server killed in the middle of a write: the turns it held end with its process. */
export function forgetGraphWrites(): void {
  tails.clear();
}

/** How many times each graph's calendars have changed in this process. */
const calendarChanges = new Map<string, number>();

/** Where a graph's calendars stand, to tell later whether they changed (`GraphWriteOptions.datesReadAt`). */
export function calendarMark(graphId: string): number {
  return calendarChanges.get(graphId) ?? 0;
}

/** The graph's calendars have changed: what was read with the old ones is refused from here on. */
export function noteCalendarChange(graphId: string): void {
  calendarChanges.set(graphId, calendarMark(graphId) + 1);
}

/** The changes of a graph's calendars under way: each ends when its dates can be read in the new ones. */
const calendarsChanging = new Map<string, Promise<void>>();
/** How many of these have begun, in any graph. */
let changesBegun = 0;

/**
 * Run the part of a change of calendars in which the graph's record, its head
 * and its live store do not all have the same ones yet. Within the graph's
 * turn, so there is one at a time.
 */
export async function whileCalendarsChange<T>(graphId: string, change: () => Promise<T>): Promise<T> {
  let done!: () => void;
  const ended = new Promise<void>((resolve) => (done = resolve));
  calendarsChanging.set(graphId, ended);
  changesBegun++;
  try {
    return await change();
  } finally {
    if (calendarsChanging.get(graphId) === ended) calendarsChanging.delete(graphId);
    done();
  }
}

/** Whether what is read of the graph now may be dates of one calendar beside another. */
export function calendarsAreChanging(graphId: string): boolean {
  return calendarsChanging.has(graphId);
}

/** To tell later whether a graph read since may have got other calendars: changed when a change begins, in any graph. */
export function calendarChangesBegun(): number {
  return changesBegun;
}

/**
 * Wait until the graph's dates and its calendars belong together: for what
 * reads dates outside the graph's turn. A request's time budget stands still.
 */
export async function calendarsSettled(graphId: string): Promise<void> {
  if (!calendarsChanging.has(graphId) || holds(graphId)) return;
  const budget = currentBudget();
  budget?.pause();
  try {
    for (let change = calendarsChanging.get(graphId); change; change = calendarsChanging.get(graphId)) await change;
  } finally {
    budget?.resume();
  }
}

function holds(graphId: string): boolean {
  for (let turn = held.getStore(); turn; turn = turn.outer) {
    if (turn.graphId === graphId && turn.active) return true;
  }
  return false;
}

/** Whether a write to the graph would have to wait now: another is under way, and the caller is not inside it. */
export function graphWriteWaits(graphId: string): boolean {
  return tails.has(graphId) && !holds(graphId);
}

/** How long a request waits for its turn when the configuration does not say. */
const DEFAULT_WAIT_MS = 5000;

function configuredWaitMs(): number {
  return loadConfig().performance.graphWriteWaitMs ?? DEFAULT_WAIT_MS;
}

export interface GraphWriteOptions {
  /** The limit on the wait of a caller that has no request (a stream's message). */
  maxWaitMs?: number;
  /** Aborted to give up the wait (a job that was cancelled): rejects with its reason. A turn that has begun is not ended by it. */
  signal?: AbortSignal;
  /**
   * The `calendarMark` of the graph when the dates `fn` writes were read.
   * Where its calendars have changed by the time the turn comes, the write is
   * refused (`CalendarChangedError`) rather than landing on another date.
   */
  datesReadAt?: number;
}

/** Wait for the writes before this one, within the limits a caller that is waited on has. */
function waitTurn(
  graphId: string,
  previous: Promise<void>,
  budget: RequestBudget | null,
  { maxWaitMs, signal }: GraphWriteOptions
): Promise<void> {
  // Nobody waits for a request that has its answer: what it left running is a
  // job. One that has saved something finishes, whatever becomes of its client.
  const patient = (): boolean => !budget || budget.isAnswered || budget.isCommitted;
  const limit = maxWaitMs ?? (patient() ? undefined : configuredWaitMs());
  if (limit === undefined && !signal) return previous;
  return new Promise<void>((resolve, reject) => {
    const settle = (end: () => void): void => {
      clearTimeout(timer);
      budget?.abandoned.removeEventListener('abort', leave);
      signal?.removeEventListener('abort', stop);
      end();
    };
    const leave = (): void => {
      if (!budget!.isCommitted) settle(() => reject(budget!.abandoned.reason));
    };
    const stop = (): void => settle(() => reject(signal!.reason));
    const timer =
      limit === undefined
        ? undefined
        : setTimeout(() => {
            // Answered since (a 202): it is a job now, and waits on.
            if (maxWaitMs === undefined && patient()) return;
            settle(() => reject(new GraphBusyError(graphId, Math.max(1, Math.ceil(limit / 1000)))));
          }, limit);
    if (budget?.abandoned.aborted && !budget.isCommitted) return leave();
    if (signal?.aborted) return stop();
    signal?.addEventListener('abort', stop, { once: true });
    budget?.abandoned.addEventListener('abort', leave, { once: true });
    void previous.then(() => settle(resolve));
  });
}

/**
 * Run `fn` as the only write on the graph. A request that ran out of time
 * writes nothing (`checkpoint`), as its 408 says.
 */
export async function withGraphWrite<T>(
  graphId: string,
  fn: () => Promise<T>,
  options: GraphWriteOptions = {}
): Promise<T> {
  const refuseOldDates = (): void => {
    const { datesReadAt } = options;
    if (datesReadAt !== undefined && datesReadAt !== calendarMark(graphId)) throw new CalendarChangedError(graphId);
  };
  if (holds(graphId)) {
    refuseOldDates();
    return fn();
  }
  const previous = tails.get(graphId);
  let release!: () => void;
  const tail = new Promise<void>((resolve) => (release = resolve));
  tails.set(graphId, tail);
  const turn: Turn = { graphId, active: true, outer: held.getStore() };
  const end = (): void => {
    turn.active = false;
    if (tails.get(graphId) === tail) tails.delete(graphId);
    release();
  };
  if (previous) {
    const budget = currentBudget();
    budget?.pause();
    try {
      await waitTurn(graphId, previous, budget, options);
    } catch (error) {
      // Its place in the queue goes when the writes before it are done, so the next still waits for them.
      void previous.then(end);
      throw error;
    } finally {
      budget?.resume();
    }
  }
  try {
    checkpoint();
    // Removed for good while this waited: a write would make its files again.
    assertGraphNotGone(graphId);
    refuseOldDates();
    return await held.run(turn, fn);
  } finally {
    end();
  }
}
