/**
 * Where a graph's version history took something out, for giving it back
 * (`restoreDeletedArc.ts`, `restoreDeletedLink.ts`).
 */

import type { GraphRepository } from '../repositories/GraphRepository';
import type { EntityType, VersionRef } from '../models/Graph';
import { DataCorruptionError, NotFoundError } from '../utils/errors';

export interface Deletion {
  /** The version that deleted it. */
  version: number;
  /** The version before it: the last to hold it. */
  from: number;
  /** Every version of the graph, newest first. */
  versions: VersionRef[];
}

/**
 * The newest deletion of an entity. Each version records what it deleted, so
 * no tree is read. A 404 when the graph's history has none: an id the graph
 * never deleted (or another graph's) is never given to anything.
 */
export async function findDeletion(
  graphRepository: GraphRepository,
  graphId: string,
  type: EntityType,
  id: string,
  what: { a: string; resource: string }
): Promise<Deletion> {
  const { versions } = await graphRepository.getVersionHistory(graphId, Number.MAX_SAFE_INTEGER, 0);
  const deletion = versions.find(({ changes }) => changes.deleted.some((it) => it.type === type && it.id === id));
  if (!deletion) {
    throw new NotFoundError(
      `No deletion of ${what.a} with ID ${id} was found in the graph's history`,
      what.resource,
      id
    );
  }
  return { version: deletion.version, from: deletion.version - 1, versions };
}

/** The deletion can be named but not taken back: never answered with an older state. */
export function unreadableDeletion(
  graphId: string,
  what: string,
  version: number,
  cause?: unknown
): DataCorruptionError {
  return new DataCorruptionError(
    `${what} cannot be restored: version ${version} of the graph, the last to hold it, cannot be read`,
    `graphs/${graphId}/versions/${version}.json`,
    'unreadable_version',
    undefined,
    undefined,
    cause instanceof Error ? cause : undefined
  );
}

/** An entity by id, where an id such as "constructor" must not find what every object has. */
export function entry<T>(entities: Record<string, T> | undefined, id: string): T | undefined {
  return entities && Object.prototype.hasOwnProperty.call(entities, id) ? entities[id] : undefined;
}
