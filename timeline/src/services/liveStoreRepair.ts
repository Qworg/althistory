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
 * head.
 *
 * A store from before the record existed (`syncedVersion` unknown) is compared
 * with the whole history and the head (`planLiveOnly`):
 *
 *   - entities no version ever held (older releases wrote some batches to the
 *     live store alone; a graph from before versions has none at all) are
 *     committed as a new version first. A link among them whose event is in
 *     neither the head nor that commit is left out;
 *   - the store is then rebuilt from the head if it lacks anything the head
 *     holds, holds an entity a version deleted (which is not brought back),
 *     holds an entity whose content differs from the head's, holds a link
 *     left out, or was last saved before the head's latest version. A rebuild drops such content:
 *     an edit the store alone held is lost from the live store, and is listed
 *     (`differsFromHead`) in the log and in the copy taken first;
 *   - otherwise the store holds exactly the head, and records it.
 *
 * Before a rebuild the live-store file is copied to the backups directory
 * (`<graphId>_before-repair_<time>.json`, with a `repair` note of what was
 * found), whatever the backup setting; the newest three copies of each graph
 * are kept. A file already marked as rebuilding (a rebuild that failed
 * before) is not copied again, so repeated failures cannot push the first
 * copy out.
 *
 * One process repairs a data directory at a time (`acquireRepairLock`).
 *
 * Local mode only: in cloud mode the live entities are in Neo4j.
 */

import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { toInstant } from '@althistory/calendar';
import type { VersionRef } from '@/models/Graph';
import { readSyncedVersion, type LocalGraphStore } from '@/utils/LocalGraphStore';
import { writeFileAtomically } from '@/utils/atomicWrite';
import { createLogger, ILogger } from '@/utils/logger';

/** What a store from before the record holds against its history and head (see `LiveStoreRepairDependencies.planLiveOnly`). */
export interface LiveOnlyPlan {
  /** Ids of the store no version of the graph ever held: committed by `commit`. */
  unversioned: string[];
  /** Ids among `unversioned` that `commit` leaves out: links whose event is in neither the head nor the commit. */
  leftOut: string[];
  /** Ids of the store some version held but the head does not: deleted, and not brought back. */
  deletedInHistory: string[];
  /** Ids the head holds that the store lacks. */
  missingFromStore: string[];
  /** Ids both hold, whose content in the store differs from the head's. */
  differsFromHead: string[];
  /** Commit the `unversioned` entities (but `leftOut`) as one new version. */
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
  /** Compare the live store with every version the graph has had and with its head. */
  planLiveOnly(graphId: string): Promise<LiveOnlyPlan>;
  /** Rebuild the live store from the head (records the version it then holds). */
  materialize(graphId: string): Promise<unknown>;
  /** Run `use` with the graph's live store, which it may change. */
  withStore<T>(graphId: string, use: (store: LocalGraphStore) => Promise<T> | T): Promise<T>;
  /** Called before each graph: keeps the repair lock fresh through a long repair. */
  heartbeat?(): Promise<void>;
  logger?: ILogger;
}

export interface LiveStoreRepairResult {
  /** Graphs whose live store was rebuilt from the head. */
  rebuilt: string[];
  /** Graphs whose store predates the record and was found current: it records the head now. */
  adopted: string[];
  /** Graphs whose live store held entities no version did, now committed (by graph, the ids). */
  versioned: Record<string, string[]>;
  /** Graphs that could not be checked or rebuilt (logged; the server starts regardless, refusing writes to them). */
  failed: string[];
}

/**
 * How much earlier than a version a file's time may read and still count as
 * saved after it: a file's mtime comes from a coarser clock than the
 * version's timestamp (`Date.now`). Small, because for a store from before
 * the record the time is only one reason to rebuild among others (see
 * `repairLiveStores`): taking a stale store for current is silent and for
 * good, while the opposite costs a rebuild.
 */
export const MTIME_TOLERANCE_MS = 50;

/** How many ids a log line names; the before-repair note has them all. */
const LOGGED_IDS = 20;

/** A list of ids for a log line: how many, and the first few. */
function idsForLog(ids: string[]): { count: number; ids: string[] } {
  return { count: ids.length, ids: ids.slice(0, LOGGED_IDS) };
}

/** The ids of `plan.unversioned` that its commit keeps (all but `leftOut`). */
function keptOf(plan: LiveOnlyPlan): string[] {
  const leftOut = new Set(plan.leftOut);
  return plan.unversioned.filter((id) => !leftOut.has(id));
}

/** How many before-repair copies of one graph are kept. */
const KEPT_REPAIR_COPIES = 3;

/** Whether a live store must be rebuilt from `head`, judged by its record (or, without one, its time), and why. */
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
  return Number.isFinite(headTime) && file.mtimeMs < headTime - MTIME_TOLERANCE_MS
    ? 'it was last saved before the latest version'
    : null;
}

/** Why a store from before the record must be rebuilt, from what `planLiveOnly` found; null when it holds exactly the head. */
function contentReason(plan: LiveOnlyPlan): string | null {
  if (plan.missingFromStore.length > 0) return `it lacks ${plan.missingFromStore.length} entities the head holds`;
  if (plan.deletedInHistory.length > 0) return 'it holds entities a version deleted';
  if (plan.differsFromHead.length > 0) return `${plan.differsFromHead.length} of its entities differ from the head`;
  if (plan.leftOut.length > 0) return 'it holds links whose event no version holds';
  return null;
}

/**
 * Copy a live-store file aside before it is rebuilt, with a note of what the
 * repair found (`repair`, which loading the copy ignores); the copy's path.
 * Only the newest copies of the graph are kept.
 */
async function backUp(
  file: string,
  graphId: string,
  directory: string,
  note: Record<string, unknown>
): Promise<string> {
  await fs.mkdir(directory, { recursive: true });
  const target = path.join(
    directory,
    `${graphId}_before-repair_${new Date().toISOString().replace(/[:.]/g, '-')}.json`
  );
  const content = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
  await writeFileAtomically(target, JSON.stringify({ ...content, repair: note }, null, 2));
  const copies = (await fs.readdir(directory))
    .filter((name) => name.startsWith(`${graphId}_before-repair_`) && name.endsWith('.json'))
    .sort();
  for (const old of copies.slice(0, Math.max(0, copies.length - KEPT_REPAIR_COPIES))) {
    await fs.unlink(path.join(directory, old)).catch(() => undefined);
  }
  return target;
}

/** `<graphId>_backup_<time>.json` and `<graphId>_before-repair_<time>.json`, the time as an ISO date with dashes. */
const BACKUP_NAME = /^(.+)_(?:backup|before-repair)_\d{4}-\d{2}-\d{2}T[\dZ-]+\.json$/;

/** Remove the backups of a graph's live store and the copies a repair set aside: of this graph, not of one whose id begins with its. */
export async function removeBackupsOf(graphId: string, directory: string): Promise<void> {
  const names = await fs.readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const name of names) {
    if (BACKUP_NAME.exec(name)?.[1] === graphId) await fs.rm(path.join(directory, name), { force: true });
  }
}

export async function repairLiveStores(deps: LiveStoreRepairDependencies): Promise<LiveStoreRepairResult> {
  const logger = deps.logger ?? createLogger('LiveStoreRepair');
  const result: LiveStoreRepairResult = { rebuilt: [], adopted: [], versioned: {}, failed: [] };
  const recordHead = (graphId: string, version: number | null) =>
    deps.withStore(graphId, async (store) => {
      store.setSyncedVersion(version);
      await store.flush();
    });
  const commitUnversioned = async (graphId: string, plan: LiveOnlyPlan): Promise<void> => {
    if (plan.leftOut.length > 0)
      logger.warn('Left out links of the live store whose event no version holds', {
        graphId,
        ...idsForLog(plan.leftOut),
      });
    const kept = keptOf(plan);
    if (kept.length === 0) return;
    await plan.commit();
    result.versioned[graphId] = kept;
    logger.warn('Versioned entities only the live store held', { graphId, ...idsForLog(kept) });
  };

  for (const graphId of await deps.graphIds()) {
    try {
      await deps.heartbeat?.();
      const liveFile = deps.liveStoreFile(graphId);
      const head = await deps.latestVersion(graphId);
      const file = await readSyncedVersion(liveFile);
      if (!head) {
        // No version: the live store is all there is. It becomes the first
        // version, so history and a later rebuild hold what it holds.
        if (!file.exists) continue;
        await commitUnversioned(graphId, await deps.planLiveOnly(graphId));
        // It holds exactly what it just committed (or nothing).
        await recordHead(graphId, (await deps.latestVersion(graphId))?.version ?? null);
        if (file.syncedVersion === undefined) result.adopted.push(graphId);
        continue;
      }

      let reason = staleReason(head, file);
      const legacy = file.exists && file.syncedVersion === undefined;
      if (!reason && !legacy) continue;

      const plan = legacy ? await deps.planLiveOnly(graphId) : null;
      if (plan) reason = contentReason(plan) ?? reason;
      let copy: string | undefined;
      // A store already marked as rebuilding was copied when it was marked.
      if (reason && file.exists && file.syncedVersion !== -1) {
        copy = await backUp(liveFile, graphId, deps.backupDirectory, {
          at: new Date().toISOString(),
          reason,
          headVersion: head.version,
          ...(plan
            ? {
                legacy: true,
                versioned: keptOf(plan),
                leftOut: plan.leftOut,
                notBroughtBack: plan.deletedInHistory,
                missingFromStore: plan.missingFromStore,
                differsFromHead: plan.differsFromHead,
              }
            : {}),
        });
        logger.warn('Copied a live store aside before rebuilding it', { graphId, copy });
      }
      if (plan && plan.deletedInHistory.length > 0) {
        logger.warn('Not bringing back entities a version deleted', {
          graphId,
          ...idsForLog(plan.deletedInHistory),
          copy,
        });
      }
      if (plan && reason && plan.differsFromHead.length > 0) {
        logger.warn('Dropping content of the live store that differs from the head; the copy keeps it', {
          graphId,
          ...idsForLog(plan.differsFromHead),
          copy,
        });
      }
      if (plan) {
        // What only the live store holds is versioned before anything is
        // rebuilt. The store's record stays unknown meanwhile (a commit never
        // advances an unknown record), so a failure from here on leaves it to
        // the next start to repair again; nothing is versioned twice.
        await commitUnversioned(graphId, plan);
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

/** How often the holder of the repair lock touches it. */
const REPAIR_LOCK_HEARTBEAT_MS = 5000;

/** A lock not touched for this long is taken to be left by a process that died, whatever it says. */
export const REPAIR_LOCK_STALE_MS = 30 * 1000;

export interface RepairLockHolder {
  pid: number;
  hostname: string;
  startedAt: string;
}

/** Another process is repairing the live stores of the data directory. */
export class RepairLockHeldError extends Error {
  constructor(
    public readonly lockFile: string,
    public readonly holder: RepairLockHolder | null
  ) {
    super(
      `Another process${holder ? ` (pid ${holder.pid} on ${holder.hostname}, since ${holder.startedAt})` : ''} is repairing the live stores in ` +
        `${path.dirname(lockFile)}: wait for it to finish (usually seconds) and try again. A lock its holder stops refreshing ` +
        `is taken over after ${REPAIR_LOCK_STALE_MS / 1000} seconds.`
    );
    this.name = 'RepairLockHeldError';
  }
}

export interface RepairLock {
  /** Touch the lock now (it is also touched every few seconds while held). */
  heartbeat(): Promise<void>;
  /** Give the lock up. */
  release(): Promise<void>;
}

async function readHolder(lockFile: string): Promise<{ holder: RepairLockHolder | null; ageMs: number } | null> {
  try {
    const stats = await fs.stat(lockFile);
    let holder: RepairLockHolder | null = null;
    try {
      const parsed = JSON.parse(await fs.readFile(lockFile, 'utf8')) as Partial<RepairLockHolder>;
      if (typeof parsed.pid === 'number' && typeof parsed.startedAt === 'string') {
        holder = {
          pid: parsed.pid,
          hostname: String(parsed.hostname ?? 'an unknown host'),
          startedAt: parsed.startedAt,
        };
      }
    } catch {
      // Being written, or gone: its time decides.
    }
    return { holder, ageMs: Date.now() - stats.mtimeMs };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Take the lock on repairing a data directory's live stores: a file made
 * with exclusive create, which its holder touches every few seconds (and
 * before each graph it repairs). A lock not touched for
 * `REPAIR_LOCK_STALE_MS` is taken over, whatever process it names (a pid
 * means nothing across containers or hosts); the pid and host in it are for
 * messages only. Taking over renames the stale file aside first, so of two
 * processes that find it stale only the one whose rename succeeds goes on.
 *
 * When another process holds it, `wait: true` waits for it (polling);
 * otherwise `RepairLockHeldError` is thrown.
 *
 * The lock covers the repair only. The app takes it at startup, before it
 * listens, and the CLI's direct engine takes it when it opens the files, so
 * neither repairs, nor does the CLI write, while the other repairs. It does
 * not make the direct engine safe beside a running app, which stays
 * unsupported: a CLI that started first goes on writing while the app
 * repairs after it.
 */
export async function acquireRepairLock(
  dataDirectory: string,
  { wait, pollMs = 200 }: { wait: boolean; pollMs?: number }
): Promise<RepairLock> {
  const lockFile = path.join(dataDirectory, REPAIR_LOCK_FILE);
  await fs.mkdir(dataDirectory, { recursive: true });
  const mine: RepairLockHolder = { pid: process.pid, hostname: os.hostname(), startedAt: new Date().toISOString() };
  const mineText = JSON.stringify(mine);
  for (;;) {
    try {
      const handle = await fs.open(lockFile, 'wx');
      try {
        await handle.writeFile(mineText);
      } finally {
        await handle.close();
      }
      const ours = async (): Promise<boolean> => (await fs.readFile(lockFile, 'utf8').catch(() => '')) === mineText;
      const heartbeat = async (): Promise<void> => {
        if (!(await ours())) return;
        const now = new Date();
        await fs.utimes(lockFile, now, now).catch(() => undefined);
      };
      const timer = setInterval(() => void heartbeat(), REPAIR_LOCK_HEARTBEAT_MS);
      timer.unref?.();
      return {
        heartbeat,
        release: async () => {
          clearInterval(timer);
          if (await ours()) await fs.unlink(lockFile).catch(() => undefined);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const held = await readHolder(lockFile);
    if (!held) continue;
    if (held.ageMs > REPAIR_LOCK_STALE_MS) {
      // Take it over: only the process whose rename succeeds goes on to create it.
      const aside = `${lockFile}.stale-${process.pid}-${Math.random().toString(36).slice(2)}`;
      try {
        await fs.rename(lockFile, aside);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw renameError;
      }
      const moved = await fs.stat(aside).catch(() => null);
      if (moved && Date.now() - moved.mtimeMs <= REPAIR_LOCK_STALE_MS) {
        // A fresh lock was moved (another process took over in between): put it back.
        await fs.link(aside, lockFile).catch(() => undefined);
      }
      await fs.unlink(aside).catch(() => undefined);
      continue;
    }
    if (!wait) throw new RepairLockHeldError(lockFile, held.holder);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
