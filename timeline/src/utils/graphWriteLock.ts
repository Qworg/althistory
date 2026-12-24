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
 * any other. The lock is per process, as the version store's own is; the
 * deployment is one replica (`CLOUD_SINGLE_REPLICA_STATE`).
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { checkpoint } from './requestBudget';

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

function holds(graphId: string): boolean {
  for (let turn = held.getStore(); turn; turn = turn.outer) {
    if (turn.graphId === graphId && turn.active) return true;
  }
  return false;
}

/**
 * Run `fn` as the only write on the graph. A request that ran out of time
 * while it waited writes nothing (`checkpoint`), as its 408 says.
 */
export async function withGraphWrite<T>(graphId: string, fn: () => Promise<T>): Promise<T> {
  if (holds(graphId)) return fn();
  const previous = tails.get(graphId);
  let release!: () => void;
  const tail = new Promise<void>((resolve) => (release = resolve));
  tails.set(graphId, tail);
  const turn: Turn = { graphId, active: true, outer: held.getStore() };
  try {
    if (previous) await previous;
    checkpoint();
    return await held.run(turn, fn);
  } finally {
    turn.active = false;
    if (tails.get(graphId) === tail) tails.delete(graphId);
    release();
  }
}
