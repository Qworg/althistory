/**
 * At startup, bring every graph's live store up to its version head where it
 * may have fallen behind (#56).
 *
 * A write lands in the live store and then in the version store, and each is
 * saved before the write is answered; a branch, rollback, merge or import
 * lands in the version store first and is then rebuilt into the live store.
 * A process killed between the two steps of either leaves the live store
 * behind the head. So does a store from before live writes were saved at once,
 * which kept them in memory until a clean shutdown.
 *
 * Each live-store file records the head version it is known to hold
 * (`syncedVersion`, see `LocalGraphStore`). A store that records an older
 * version than the head -- or none, or is rebuilding -- is rebuilt from the
 * head. A file from before the field existed is judged by its time: older than
 * the head's last version means it missed a write, and it is rebuilt; otherwise
 * it is taken to hold the head, and records so.
 *
 * Local mode only: in cloud mode the live entities are in Neo4j.
 */

import { toInstant } from '@althistory/calendar';
import type { VersionRef } from '@/models/Graph';
import { readSyncedVersion, type LocalGraphStore } from '@/utils/LocalGraphStore';
import { createLogger, ILogger } from '@/utils/logger';

export interface LiveStoreRepairDependencies {
  /** Every graph to check (not deleted, not a copy still being made). */
  graphIds(): Promise<string[]>;
  /** The graph's newest version, or null when it has none. */
  latestVersion(graphId: string): Promise<VersionRef | null>;
  /** The file a graph's live store is kept in. */
  liveStoreFile(graphId: string): string;
  /** Rebuild the live store from the head (records the version it then holds). */
  materialize(graphId: string): Promise<unknown>;
  /** Run `use` with the graph's live store, which it may change. */
  withStore<T>(graphId: string, use: (store: LocalGraphStore) => Promise<T> | T): Promise<T>;
  logger?: ILogger;
}

export interface LiveStoreRepairResult {
  /** Graphs whose live store was rebuilt from the head. */
  rebuilt: string[];
  /** Graphs whose store predates the record and was found current: it records the head now. */
  adopted: string[];
  /** Graphs that could not be checked or rebuilt (logged; the server starts regardless). */
  failed: string[];
}

/** Whether a live store must be rebuilt from `head`, and why (for the log). */
export function staleReason(
  head: Pick<VersionRef, 'version' | 'timestamp'>,
  file: { exists: boolean; syncedVersion: number | null | undefined; mtimeMs: number }
): string | null {
  if (!file.exists) return 'it has no file';
  const synced = file.syncedVersion;
  if (synced === null) return 'it holds no version';
  if (synced === -1) return 'a rebuild of it did not finish';
  if (typeof synced === 'number') return synced < head.version ? `it holds version ${synced} of ${head.version}` : null;
  // A file from before the record: judged by when it was last written.
  const headTime = toInstant(head.timestamp).getTime();
  return Number.isFinite(headTime) && file.mtimeMs < headTime ? 'it was last saved before the latest version' : null;
}

export async function repairLiveStores(deps: LiveStoreRepairDependencies): Promise<LiveStoreRepairResult> {
  const logger = deps.logger ?? createLogger('LiveStoreRepair');
  const result: LiveStoreRepairResult = { rebuilt: [], adopted: [], failed: [] };
  for (const graphId of await deps.graphIds()) {
    try {
      const head = await deps.latestVersion(graphId);
      // No version: there is nothing to rebuild from.
      if (!head) continue;
      const file = await readSyncedVersion(deps.liveStoreFile(graphId));
      const reason = staleReason(head, file);
      if (reason) {
        logger.warn('Rebuilding a live store that is behind its version head', { graphId, reason });
        await deps.materialize(graphId);
        result.rebuilt.push(graphId);
      } else if (file.syncedVersion === undefined) {
        await deps.withStore(graphId, async (store) => {
          store.setSyncedVersion(head.version);
          await store.flush();
        });
        result.adopted.push(graphId);
      }
    } catch (error) {
      result.failed.push(graphId);
      logger.error('Could not check or rebuild a live store at startup', error, { graphId });
    }
  }
  return result;
}
