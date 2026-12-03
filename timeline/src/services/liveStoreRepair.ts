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
 * entities no version ever did: older releases wrote some batches to the live
 * store alone, and a graph from before versions has none at all. Those are
 * committed as a new version first, so nothing the store holds is lost. An
 * entity some version held but the head does not was deleted, and is not
 * brought back: a store that still holds one is rebuilt. Otherwise the store
 * is rebuilt if it was last saved before the head's latest version, and
 * records the head it holds if not.
 *
 * Before any rebuild the live-store file is copied to the backups directory
 * (`<graphId>_before-repair_<time>.json`, the newest three of each graph
 * kept), whatever the backup setting, with what the repair found in it.
 *
 * One process repairs a data directory at a time (`acquireRepairLock`).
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

/** What a store from before the record holds that its head does not (see `LiveStoreRepairDependencies.planLiveOnly`). */
export interface LiveOnlyPlan {
  /** Ids of the store no version of the graph ever held: committed by `commit`. */
  unversioned: string[];
  /** Ids of the store some version held but the head does not: deleted, and not brought back. */
  deletedInHistory: string[];
  /** Commit the `unversioned` entities as one new version. */
  commit(): Promise<void>;
}

export interface LiveStoreRepairDependencies {
  /** Every graph to check (not deleted, not a copy still being made). */
  graphIds(): Promise<string[]>;
  /** The graph's newest version, or null when it has none. */
  latestVersion(graphId: string): Promise<VersionRef | null>;
  /** The file a graph's live store is kept in. */
  liveStoreFile(graphId: string): string;
  /** Where the copy taken before a rebuild goes. */
  backupDirectory: string;
  /** Compare the live store with every version the graph has had. */
  planLiveOnly(graphId: string): Promise<LiveOnlyPlan>;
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

/**
 * How much earlier than a version a file's time may read and still count as
 * saved after it. A file's mtime comes from a coarser clock than the
 * version's timestamp (`Date.now`), so a file saved a moment after a commit
 * can read as a few milliseconds before it.
 */
export const MTIME_TOLERANCE_MS = 2000;

/** How many before-repair copies of one graph are kept. */
const KEPT_REPAIR_COPIES = 3;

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
  // A file from before the record: judged by when it was last saved (see `MTIME_TOLERANCE_MS`).
  const headTime = toInstant(head.timestamp).getTime();
  return Number.isFinite(headTime) && file.mtimeMs < headTime - MTIME_TOLERANCE_MS ? 'it was last saved before the latest version' : null;
}

/**
 * Copy a live-store file aside before it is rebuilt, with a note of what the
 * repair found (`repair`, which loading the copy ignores); the copy's path.
 * Only the newest copies of the graph are kept.
 */
async function backUp(file: string, graphId: string, directory: string, note: Record<string, unknown>): Promise<string> {
  await fs.mkdir(directory, { recursive: true });
  const target = path.join(directory, `${graphId}_before-repair_${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  const content = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
  await writeFileAtomically(target, JSON.stringify({ ...content, repair: note }, null, 2));
  const copies = (await fs.readdir(directory)).filter((name) => name.startsWith(`${graphId}_before-repair_`) && name.endsWith('.json')).sort();
  for (const old of copies.slice(0, Math.max(0, copies.length - KEPT_REPAIR_COPIES))) {
    await fs.unlink(path.join(directory, old)).catch(() => undefined);
  }
  return target;
}

export async function repairLiveStores(deps: LiveStoreRepairDependencies): Promise<LiveStoreRepairResult> {
  const logger = deps.logger ?? createLogger('LiveStoreRepair');
  const result: LiveStoreRepairResult = { rebuilt: [], adopted: [], versioned: {}, failed: [] };
  const recordHead = (graphId: string, version: number | null) =>
    deps.withStore(graphId, async (store) => {
      store.setSyncedVersion(version);
      await store.flush();
    });

  for (const graphId of await deps.graphIds()) {
    try {
      const liveFile = deps.liveStoreFile(graphId);
      const head = await deps.latestVersion(graphId);
      const file = await readSyncedVersion(liveFile);
      if (!head) {
        // No version: the live store is all there is. It becomes the first
        // version, so history and a later rebuild hold what it holds.
        if (!file.exists) continue;
        const plan = await deps.planLiveOnly(graphId);
        if (plan.unversioned.length > 0) {
          await plan.commit();
          result.versioned[graphId] = plan.unversioned;
          logger.warn('Versioned a live store that had no version', { graphId, entities: plan.unversioned.length });
        }
        // It holds exactly what it just committed (or nothing).
        await recordHead(graphId, (await deps.latestVersion(graphId))?.version ?? null);
        if (file.syncedVersion === undefined) result.adopted.push(graphId);
        continue;
      }

      let reason = staleReason(head, file);
      const legacy = file.exists && file.syncedVersion === undefined;
      if (!reason && !legacy) continue;

      const plan = legacy ? await deps.planLiveOnly(graphId) : null;
      if (plan && plan.deletedInHistory.length > 0) {
        reason ??= 'it holds entities a version deleted';
        logger.warn('Not bringing back entities a version deleted', { graphId, ids: plan.deletedInHistory });
      }
      if (reason && file.exists) {
        const copy = await backUp(liveFile, graphId, deps.backupDirectory, {
          at: new Date().toISOString(),
          reason,
          headVersion: head.version,
          ...(plan ? { versioned: plan.unversioned, notBroughtBack: plan.deletedInHistory } : {}),
        });
        logger.warn('Copied a live store aside before rebuilding it', { graphId, copy });
      }
      if (plan && plan.unversioned.length > 0) {
        // What only the live store holds is versioned before anything is
        // rebuilt. The store's record stays unknown meanwhile (a commit never
        // advances an unknown record), so a failure from here on leaves it to
        // the next start to repair again; nothing is versioned twice.
        await plan.commit();
        result.versioned[graphId] = plan.unversioned;
        logger.warn('Versioned entities only the live store held', { graphId, ids: plan.unversioned });
      }
      if (reason) {
        logger.warn('Rebuilding a live store that is behind its version head', { graphId, reason });
        // From here the file says "rebuilding": a rebuild that fails or is cut
        // short is done again at the next start.
        if (file.exists) await recordHead(graphId, -1);
        await deps.materialize(graphId);
        result.rebuilt.push(graphId);
      } else {
        const latest = (await deps.latestVersion(graphId)) ?? head;
        await recordHead(graphId, latest.version);
        result.adopted.push(graphId);
      }
    } catch (error) {
      result.failed.push(graphId);
      logger.error('Could not check or rebuild a live store at startup', error, { graphId });
    }
  }
  return result;
}

/** The lock file one repair of a data directory's live stores holds (see `acquireRepairLock`). */
export const REPAIR_LOCK_FILE = '.live-store-repair.lock';

/** A lock older than this is taken to be left by a process that died, whatever its pid. */
const REPAIR_LOCK_STALE_MS = 10 * 60 * 1000;

export interface RepairLockHolder {
  pid: number;
  startedAt: string;
}

/** Another process is repairing the live stores of the data directory. */
export class RepairLockHeldError extends Error {
  constructor(public readonly lockFile: string, public readonly holder: RepairLockHolder | null) {
    super(
      `Another process${holder ? ` (pid ${holder.pid}, since ${holder.startedAt})` : ''} is repairing the live stores in ` +
        `${path.dirname(lockFile)}: wait for it to finish (usually seconds) and try again. If no such process is running, ` +
        `delete ${lockFile}.`
    );
    this.name = 'RepairLockHeldError';
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readHolder(lockFile: string): Promise<{ holder: RepairLockHolder | null; ageMs: number } | null> {
  try {
    const [content, stats] = await Promise.all([fs.readFile(lockFile, 'utf8'), fs.stat(lockFile)]);
    let holder: RepairLockHolder | null = null;
    try {
      const parsed = JSON.parse(content) as Partial<RepairLockHolder>;
      if (typeof parsed.pid === 'number' && typeof parsed.startedAt === 'string') holder = { pid: parsed.pid, startedAt: parsed.startedAt };
    } catch {
      // Being written, or torn: judged by its age.
    }
    return { holder, ageMs: Date.now() - stats.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Take the lock on repairing a data directory's live stores: a file made with
 * exclusive create, holding this process's pid and the time. A lock whose
 * process is gone, or older than ten minutes, is taken over. When another
 * process holds it, `wait: true` waits for it (polling); otherwise
 * `RepairLockHeldError` is thrown. Resolves to the release.
 *
 * The app's startup and the CLI's direct engine both take it, so neither
 * repairs (or, for the CLI, writes) while the other is repairing: the app
 * repairs before it listens, when a CLI looking for it finds none.
 */
export async function acquireRepairLock(
  dataDirectory: string,
  { wait, pollMs = 200 }: { wait: boolean; pollMs?: number }
): Promise<() => Promise<void>> {
  const lockFile = path.join(dataDirectory, REPAIR_LOCK_FILE);
  await fs.mkdir(dataDirectory, { recursive: true });
  const mine: RepairLockHolder = { pid: process.pid, startedAt: new Date().toISOString() };
  for (;;) {
    try {
      const handle = await fs.open(lockFile, 'wx');
      try {
        await handle.writeFile(JSON.stringify(mine));
      } finally {
        await handle.close();
      }
      return async () => {
        const current = await readHolder(lockFile).catch(() => null);
        if (current?.holder?.pid === mine.pid && current.holder.startedAt === mine.startedAt) {
          await fs.unlink(lockFile).catch(() => undefined);
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const held = await readHolder(lockFile);
    if (!held) continue;
    const stale =
      held.ageMs > REPAIR_LOCK_STALE_MS ||
      (held.holder ? held.holder.pid !== process.pid && !isAlive(held.holder.pid) : held.ageMs > 5000);
    if (stale) {
      await fs.unlink(lockFile).catch(() => undefined);
      continue;
    }
    if (!wait) throw new RepairLockHeldError(lockFile, held.holder);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
