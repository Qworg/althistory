/**
 * At startup, bring every graph's live store up to its version head where it
 * may have fallen behind (#56), without losing what only the live store holds.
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
 * head.
 *
 * A store from before the record existed (`syncedVersion` unknown) may hold
 * entities no version does: older releases wrote some batches to the live
 * store alone, and a graph from before versions has none at all. Those are
 * committed as a new version first, so nothing the store holds is lost; then,
 * if the file was last saved before the head's latest version, it is rebuilt
 * from the (new) head, and otherwise it records the head it holds.
 *
 * Before any rebuild the live-store file is copied to the backups directory
 * (`<graphId>_before-repair_<time>.json`), whatever the backup setting.
 *
 * Local mode only: in cloud mode the live entities are in Neo4j.
 */

import * as fs from 'fs/promises';
import * as path from 'path';
import { toInstant } from '@althistory/calendar';
import type { VersionRef } from '@/models/Graph';
import { readSyncedVersion, type LocalGraphStore } from '@/utils/LocalGraphStore';
import { writeFileAtomically } from '@/utils/atomicWrite';
import { createLogger, ILogger } from '@/utils/logger';

export interface LiveStoreRepairDependencies {
  /** Every graph to check (not deleted, not a copy still being made). */
  graphIds(): Promise<string[]>;
  /** The graph's newest version, or null when it has none. */
  latestVersion(graphId: string): Promise<VersionRef | null>;
  /** The file a graph's live store is kept in. */
  liveStoreFile(graphId: string): string;
  /** Where the copy taken before a rebuild goes. */
  backupDirectory: string;
  /**
   * Commit, as one new version, every entity of the live store the head does
   * not hold; the ids it committed. The commit records, in the store, the
   * version it then holds.
   */
  versionLiveOnly(graphId: string): Promise<string[]>;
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
  /** Graphs whose live store held entities no version did, now committed (by graph, the ids). */
  versioned: Record<string, string[]>;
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

/** Copy a live-store file aside before it is rebuilt; the copy's path. */
async function backUp(file: string, graphId: string, directory: string): Promise<string> {
  await fs.mkdir(directory, { recursive: true });
  const target = path.join(directory, `${graphId}_before-repair_${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  await writeFileAtomically(target, await fs.readFile(file, 'utf8'));
  return target;
}

export async function repairLiveStores(deps: LiveStoreRepairDependencies): Promise<LiveStoreRepairResult> {
  const logger = deps.logger ?? createLogger('LiveStoreRepair');
  const result: LiveStoreRepairResult = { rebuilt: [], adopted: [], versioned: {}, failed: [] };
  for (const graphId of await deps.graphIds()) {
    try {
      const liveFile = deps.liveStoreFile(graphId);
      const head = await deps.latestVersion(graphId);
      const file = await readSyncedVersion(liveFile);
      if (!head) {
        // No version: the live store is all there is. It becomes the first
        // version, so history and a later rebuild hold what it holds.
        if (!file.exists) continue;
        const kept = await deps.versionLiveOnly(graphId);
        if (kept.length > 0) {
          result.versioned[graphId] = kept;
          logger.warn('Versioned a live store that had no version', { graphId, entities: kept.length });
        } else if (file.syncedVersion === undefined) {
          await deps.withStore(graphId, async (store) => {
            store.setSyncedVersion(null);
            await store.flush();
          });
        }
        if (file.syncedVersion === undefined) result.adopted.push(graphId);
        continue;
      }

      const reason = staleReason(head, file);
      const legacy = file.exists && file.syncedVersion === undefined;
      if (!reason && !legacy) continue;

      if (reason && file.exists) {
        const copy = await backUp(liveFile, graphId, deps.backupDirectory);
        logger.warn('Copied a live store aside before rebuilding it', { graphId, copy });
      }
      if (legacy) {
        // What only the live store holds is versioned before anything is rebuilt.
        const kept = await deps.versionLiveOnly(graphId);
        if (kept.length > 0) {
          result.versioned[graphId] = kept;
          logger.warn('Versioned entities only the live store held', { graphId, ids: kept });
        }
      }
      if (reason) {
        logger.warn('Rebuilding a live store that is behind its version head', { graphId, reason });
        await deps.materialize(graphId);
        result.rebuilt.push(graphId);
      } else {
        const latest = (await deps.latestVersion(graphId)) ?? head;
        await deps.withStore(graphId, async (store) => {
          store.setSyncedVersion(latest.version);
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
