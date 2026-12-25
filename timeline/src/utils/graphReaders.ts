/**
 * Who is reading a graph whole, and which graphs are going for good.
 *
 * Reads do not wait for writes (`withGraphWrite`), and need not: a version's
 * records never change. A permanent deletion is the one change that takes
 * them away, so it asks here first. It is refused while a copy, an export, a
 * branch, a merge, a read of the whole graph or a collection of its unused
 * files is under way (`closeForRemoval`), and from the moment it is let through
 * no such read, and no write (`withGraphWrite`), begins on the graph.
 *
 * Per process, as the write lock is.
 */

import { GraphInUseError, NotFoundError } from './errors';

/** What reads a graph whole; named in the refusal. */
export type GraphUse = 'copy' | 'export' | 'branch' | 'merge' | 'read' | 'collection';

/** The reads under way, by graph. */
const readers = new Map<string, Map<symbol, GraphUse>>();
/** The graphs being removed for good, or removed since the process started. */
const gone = new Set<string>();

export function isGraphGone(graphId: string): boolean {
  return gone.has(graphId);
}

/** Refuse a graph that is being, or has been, removed for good. */
export function assertGraphNotGone(graphId: string): void {
  if (isGraphGone(graphId)) throw new NotFoundError('Graph not found', 'Graph', graphId);
}

/** Count a read of the whole graph from now until the function returned is called. */
export function beginGraphRead(graphId: string, use: GraphUse): () => void {
  assertGraphNotGone(graphId);
  const reading = readers.get(graphId) ?? new Map<symbol, GraphUse>();
  readers.set(graphId, reading);
  const mark = Symbol(use);
  reading.set(mark, use);
  return () => {
    reading.delete(mark);
    if (reading.size === 0 && readers.get(graphId) === reading) readers.delete(graphId);
  };
}

/**
 * Run `fn`, which reads the graph whole, counted as a read of it. What it
 * checks of the graph (that it is there, and not deleted) it checks inside.
 */
export async function withGraphRead<T>(graphId: string, use: GraphUse, fn: () => Promise<T>): Promise<T> {
  const end = beginGraphRead(graphId, use);
  try {
    return await fn();
  } finally {
    end();
  }
}

/** Let a removal through: refused while the graph is read, and no read of it begins after. */
export function closeForRemoval(graphId: string): void {
  const [use] = readers.get(graphId)?.values() ?? [];
  if (use) throw new GraphInUseError(graphId, use);
  gone.add(graphId);
}

/** The graph is there after all: its removal did not begin, or one of this id was made. */
export function reopenGraph(graphId: string): void {
  gone.delete(graphId);
}
